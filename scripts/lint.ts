/**
 * Lint with a shrink-only baseline: runs type-aware oxlint (`.oxlintrc.json`), drops its `node-builtin-import`
 * findings for the Node modules kept on purpose (`KEPT_NODE_MODULES`, an allow list that rule has no option for),
 * adds its own check for `process.env` in `src/` (see `processEnvFindings`), and compares the findings, counted per
 * file and rule, with `lint-baseline.json`. CODING_STANDARDS.md says what the rules are for; the Effect correctness
 * rules run in `pnpm typecheck` instead.
 *
 * Usage: node scripts/lint.ts [--update]. Fails when a file has more findings of a rule than its baseline allows,
 * and when it has fewer, so the baseline is lowered in the same commit. On a rise, names the file and line of each
 * finding of a `lint(…)` rule that rose, and tells how to see oxlint's own (see `riseDetails`). `--update` rewrites
 * the baseline, but never raises an entry or adds one: new findings are fixed, not recorded.
 */

import { join, resolve } from "node:path";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Data, Effect, FileSystem, Stdio } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** Findings per `file` then per rule `code`, e.g. `{ "src/api.ts": { "typescript(no-non-null-assertion)": 1 } }`. */
export type Counts = Record<string, Record<string, number>>;

interface Diagnostic {
  readonly filename: string;
  readonly code: string;
}

/** An oxlint finding, as its JSON report gives it: `labels` point into the file, `offset` and `length` in UTF-8 bytes. */
export interface OxlintDiagnostic extends Diagnostic {
  readonly labels: ReadonlyArray<{ readonly span: { readonly offset: number; readonly length: number } }>;
}

/** A finding of a `lint(…)` rule of this script, with the 1-based `line` it starts on. */
export interface Finding extends Diagnostic {
  readonly line: number;
}

/** The lint run itself failed: oxlint printed no report, or the baseline file is not one. */
export class LintError extends Data.TaggedError("LintError")<{ readonly message: string; readonly cause: unknown }> {}

const isCounts = (value: unknown): value is Counts =>
  typeof value === "object" &&
  value !== null &&
  Object.values(value).every(
    (perRule: unknown) =>
      typeof perRule === "object" && perRule !== null && Object.values(perRule).every((n) => Number.isInteger(n)),
  );

const isLabel = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  "span" in value &&
  typeof value.span === "object" &&
  value.span !== null &&
  "offset" in value.span &&
  typeof value.span.offset === "number" &&
  "length" in value.span &&
  typeof value.span.length === "number";

const isDiagnostic = (value: unknown): value is OxlintDiagnostic =>
  typeof value === "object" &&
  value !== null &&
  "filename" in value &&
  typeof value.filename === "string" &&
  "code" in value &&
  typeof value.code === "string" &&
  "labels" in value &&
  Array.isArray(value.labels) &&
  value.labels.every(isLabel);

const isDiagnostics = (value: unknown): value is { diagnostics: ReadonlyArray<OxlintDiagnostic> } =>
  typeof value === "object" &&
  value !== null &&
  "diagnostics" in value &&
  Array.isArray(value.diagnostics) &&
  value.diagnostics.every(isDiagnostic);

/** Counts `diagnostics` per file and rule. */
export const countFindings = (diagnostics: ReadonlyArray<Diagnostic>): Counts => {
  const counts: Counts = {};
  for (const { filename, code } of diagnostics) {
    const perRule = (counts[filename] ??= {});
    perRule[code] = (perRule[code] ?? 0) + 1;
  }
  return counts;
};

const NODE_BUILTIN_IMPORT = "effecttsgo(node-builtin-import)";

/**
 * The Node modules kept on purpose, each with its reason: `pnpm lint` drops the `node-builtin-import` findings for
 * them, in every file it covers. Lint does not decide a design choice (CODING_STANDARDS.md "Checks").
 */
const KEPT_NODE_MODULES: Readonly<Record<string, string>> = {
  "node:path": "Path math. On Node, Effect's `Path` is `node:path` itself, and adds no typed errors.",
  "node:crypto":
    "`createHash` is a pure, synchronous hash, and Effect has no X.509 parser to replace `X509Certificate`.",
  "node:http":
    "The HTTP client in `src/http-client.ts` sends exactly the given headers over the forward's Unix socket, " +
    "with a per-call CA list, and keeps only the tail of the body; `src/api.ts` checks header values with " +
    "`validateHeaderValue`.",
  "node:https": "As `node:http`: the HTTP client in `src/http-client.ts`.",
  "node:child_process":
    "Effect's `ChildProcess` sends SIGTERM to the process group when the child exits non-zero and again when its " +
    "scope closes. On an interrupt it waits for the child to exit, so an abort would wait. When a group signal " +
    "fails, it signals the leader alone and does not report it. `src/run-process.ts` signals the group only on a " +
    "timeout or an abort, returns at once with a SIGKILL timer, and warns instead. `src/ssh-config.ts` runs " +
    "`ssh -G` with `execFile`, whose timeout, output limit and error texts would have to be copied by hand.",
  "node:stream": "The stream types of the child that `src/run-process.ts` starts.",
};

/** The module a `node-builtin-import` finding is about: the string literal its first label spans in the file's `text`. */
const importedModule = ({ labels }: OxlintDiagnostic, text: string): string | undefined => {
  const span = labels[0]?.span;
  if (span === undefined) return undefined;
  const bytes = new TextEncoder().encode(text).subarray(span.offset, span.offset + span.length);
  return /^(["'`])(.*)\1$/s.exec(new TextDecoder().decode(bytes))?.[2];
};

/**
 * `diagnostics` without the `node-builtin-import` findings for a module of `KEPT_NODE_MODULES`. `sources` maps each
 * file of such a finding, by its path from the repo root, to its text; a finding whose module cannot be read is kept.
 */
export const dropAllowedImports = (
  diagnostics: ReadonlyArray<OxlintDiagnostic>,
  sources: Readonly<Record<string, string>>,
): OxlintDiagnostic[] =>
  diagnostics.filter((diagnostic) => {
    const text = sources[diagnostic.filename];
    if (diagnostic.code !== NODE_BUILTIN_IMPORT || text === undefined) return true;
    const module = importedModule(diagnostic, text);
    return module === undefined || !Object.hasOwn(KEPT_NODE_MODULES, module);
  });

/** `process.env` however it is reached: `process.env`, `process?.env` or `process["env"]`, spread or not. */
const PROCESS_ENV = /\bprocess\s*(?:\??\.\s*env\b|\[\s*["'`]env["'`]\s*\])/g;

/**
 * `env` destructured off `process`: `const { env } = process`, `let { env: e, argv } = process`, and one level
 * deeper, `const { env: { HOME } } = process`.
 */
const PROCESS_ENV_DESTRUCTURED = /\{(?:[^{}]|\{[^{}]*\})*?\benv\b(?:[^{}]|\{[^{}]*\})*\}\s*=\s*process\b/g;

/**
 * The findings oxlint's `effecttsgo(process-env)` misses, such as a spread `...process.env` or a `{ env } = process`:
 * one per `process.env` reached or destructured in `src/` outside `src/main.ts`, its owner. `files` are paths from the
 * repo root, with their text.
 */
export const processEnvFindings = (files: ReadonlyArray<{ readonly filename: string; readonly text: string }>): Finding[] =>
  files.flatMap(({ filename, text }) =>
    !filename.startsWith("src/") || filename === "src/main.ts"
      ? []
      : [...text.matchAll(PROCESS_ENV), ...text.matchAll(PROCESS_ENV_DESTRUCTURED)]
          .map(({ index }) => ({
            filename,
            line: text.slice(0, index).split("\n").length,
            code: "lint(process-env-outside-main)",
          }))
          .sort((a, b) => a.line - b.line),
  );

interface Difference {
  readonly file: string;
  readonly code: string;
  readonly n: number;
  readonly max: number;
}

/** Each file and rule, sorted, whose count `n` in `current` differs from `max`, its count in `baseline`. */
const differences = (current: Counts, baseline: Counts): Difference[] => {
  const found: Difference[] = [];
  const files = new Set([...Object.keys(current), ...Object.keys(baseline)]);
  for (const file of [...files].sort()) {
    const now = current[file] ?? {};
    const allowed = baseline[file] ?? {};
    for (const code of [...new Set([...Object.keys(now), ...Object.keys(allowed)])].sort()) {
      const n = now[code] ?? 0;
      const max = allowed[code] ?? 0;
      if (n !== max) found.push({ file, code, n, max });
    }
  }
  return found;
};

/** One line per file and rule whose count differs from `baseline`: `rose` above it, or `fell` below it. */
export const compare = (current: Counts, baseline: Counts): { rose: string[]; fell: string[] } => {
  const line = ({ file, code, n, max }: Difference) => `${file}: ${code}: ${n} (baseline ${max})`;
  const found = differences(current, baseline);
  return { rose: found.filter(({ n, max }) => n > max).map(line), fell: found.filter(({ n, max }) => n < max).map(line) };
};

/**
 * Where to look for the findings that rose above `baseline`: for a `lint(…)` rule, one `<file>:<line>: <rule>` per
 * finding of it in `own` (this script's findings), in a file where it rose; for an oxlint rule, which `own` lacks,
 * one hint to run oxlint, printed once whichever and however many oxlint rules rose.
 */
export const riseDetails = (current: Counts, baseline: Counts, own: ReadonlyArray<Finding>): string[] => {
  const rose = differences(current, baseline).filter(({ n, max }) => n > max);
  const isOwn = (code: string) => code.startsWith("lint(");
  const located = rose
    .filter(({ code }) => isOwn(code))
    .flatMap(({ file, code }) => own.filter((f) => f.filename === file && f.code === code))
    .map(({ filename, line, code }) => `${filename}:${line}: ${code}`);
  const oxlintRose = rose.some(({ code }) => !isOwn(code));
  return oxlintRose ? [...located, "Run `pnpm exec effect-tsgo oxlint --type-aware <file>` to see each oxlint finding."] : located;
};

/** `baseline` lowered to `current` wherever `current` is lower; never raised, never extended. */
export const shrink = (baseline: Counts, current: Counts): Counts => {
  const next: Counts = {};
  for (const file of Object.keys(baseline).sort()) {
    const perRule: Record<string, number> = {};
    for (const [code, max] of Object.entries(baseline[file] ?? {}).sort()) {
      const n = Math.min(max, current[file]?.[code] ?? 0);
      if (n > 0) perRule[code] = n;
    }
    if (Object.keys(perRule).length > 0) next[file] = perRule;
  }
  return next;
};

const parseJson = (text: string, what: string) =>
  Effect.try({
    try: (): unknown => JSON.parse(text),
    catch: (cause) => new LintError({ message: `${what} is not JSON.`, cause }),
  });

const runOxlint = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const output = yield* spawner.string(
    ChildProcess.make("pnpm", ["exec", "effect-tsgo", "oxlint", "--type-aware", "--format", "json"]),
  );
  const report = yield* parseJson(output, "oxlint's report");
  if (!isDiagnostics(report)) {
    return yield* new LintError({ message: `oxlint did not print its JSON report:\n${output}`, cause: undefined });
  }
  return report.diagnostics;
});

/** The text of each file, given as a path from the repo root `root`, that has a `node-builtin-import` finding. */
const readImportingFiles = (root: string, diagnostics: ReadonlyArray<OxlintDiagnostic>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const importing = diagnostics.filter(({ code }) => code === NODE_BUILTIN_IMPORT);
    const files = [...new Set(importing.map(({ filename }) => filename))];
    const texts = yield* Effect.forEach(files, (file) =>
      Effect.map(fs.readFileString(join(root, file)), (text) => [file, text] as const),
    );
    return Object.fromEntries(texts);
  });

/** The `.ts` files of `src/`, as paths from the repo root `root`, with their text. */
const readSrc = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const names = yield* fs.readDirectory(join(root, "src"), { recursive: true });
    return yield* Effect.forEach(
      names.filter((name) => name.endsWith(".ts")).sort(),
      (name) => Effect.map(fs.readFileString(join(root, "src", name)), (text) => ({ filename: join("src", name), text })),
    );
  });

const main = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const args = yield* (yield* Stdio.Stdio).args;
  const root = resolve(import.meta.dirname, "..");
  const baselinePath = join(root, "lint-baseline.json");
  const baseline = yield* parseJson(yield* fs.readFileString(baselinePath), baselinePath);
  if (!isCounts(baseline)) {
    return yield* new LintError({ message: `${baselinePath} is not a map of file to rule to count.`, cause: undefined });
  }
  const own = processEnvFindings(yield* readSrc(root));
  const oxlint = yield* runOxlint;
  const current = countFindings([...dropAllowedImports(oxlint, yield* readImportingFiles(root, oxlint)), ...own]);
  const { rose, fell } = compare(current, baseline);
  if (args.includes("--update")) {
    yield* fs.writeFileString(baselinePath, `${JSON.stringify(shrink(baseline, current), null, 2)}\n`);
    for (const line of rose) yield* Console.error(`not recorded, fix it: ${line}`);
  } else {
    for (const line of rose) yield* Console.error(`new finding: ${line}`);
    for (const line of fell) yield* Console.error(`fixed, lower the baseline with \`pnpm lint --update\`: ${line}`);
    for (const line of riseDetails(current, baseline, own)) yield* Console.error(line);
  }
  const failed = rose.length > 0 || (fell.length > 0 && !args.includes("--update"));
  if (failed) return yield* new LintError({ message: "The lint baseline does not match.", cause: undefined });
});

if (import.meta.main) {
  main.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain({ disableErrorReporting: true }));
}
