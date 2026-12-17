/**
 * Lint with a shrink-only baseline: runs type-aware oxlint (`.oxlintrc.json`), adds its own check for `process.env`
 * in `src/` (see `processEnvFindings`), and compares the findings, counted per file and rule, with `lint-baseline.json`. CODING_STANDARDS.md says what the rules are for; the Effect correctness
 * rules run in `pnpm typecheck` instead.
 *
 * Usage: node scripts/lint.ts [--update]. Fails when a file has more findings of a rule than its baseline allows,
 * and when it has fewer, so the baseline is lowered in the same commit. `--update` rewrites the baseline, but never
 * raises an entry or adds one: new findings are fixed, not recorded.
 */

import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Data, Effect, FileSystem, Path, Stdio } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** Findings per `file` then per rule `code`, e.g. `{ "src/api.ts": { "typescript(no-non-null-assertion)": 1 } }`. */
export type Counts = Record<string, Record<string, number>>;

interface Diagnostic {
  readonly filename: string;
  readonly code: string;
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

const isDiagnostics = (value: unknown): value is { diagnostics: ReadonlyArray<Diagnostic> } =>
  typeof value === "object" && value !== null && "diagnostics" in value && Array.isArray(value.diagnostics);

/** Counts `diagnostics` per file and rule. */
export const countFindings = (diagnostics: ReadonlyArray<Diagnostic>): Counts => {
  const counts: Counts = {};
  for (const { filename, code } of diagnostics) {
    const perRule = (counts[filename] ??= {});
    perRule[code] = (perRule[code] ?? 0) + 1;
  }
  return counts;
};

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
export const processEnvFindings = (files: ReadonlyArray<{ readonly filename: string; readonly text: string }>): Diagnostic[] =>
  files.flatMap(({ filename, text }) =>
    !filename.startsWith("src/") || filename === "src/main.ts"
      ? []
      : [...text.matchAll(PROCESS_ENV), ...text.matchAll(PROCESS_ENV_DESTRUCTURED)].map(() => ({
          filename,
          code: "lint(process-env-outside-main)",
        })),
  );

/** One line per file and rule whose count differs from `baseline`: `rose` above it, or `fell` below it. */
export const compare = (current: Counts, baseline: Counts): { rose: string[]; fell: string[] } => {
  const rose: string[] = [];
  const fell: string[] = [];
  const files = new Set([...Object.keys(current), ...Object.keys(baseline)]);
  for (const file of [...files].sort()) {
    const now = current[file] ?? {};
    const allowed = baseline[file] ?? {};
    for (const code of [...new Set([...Object.keys(now), ...Object.keys(allowed)])].sort()) {
      const n = now[code] ?? 0;
      const max = allowed[code] ?? 0;
      if (n > max) rose.push(`${file}: ${code}: ${n} (baseline ${max})`);
      if (n < max) fell.push(`${file}: ${code}: ${n} (baseline ${max})`);
    }
  }
  return { rose, fell };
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

/** The `.ts` files of `src/`, as paths from the repo root `root`, with their text. */
const readSrc = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const names = yield* fs.readDirectory(path.join(root, "src"), { recursive: true });
    return yield* Effect.forEach(
      names.filter((name) => name.endsWith(".ts")).sort(),
      (name) => Effect.map(fs.readFileString(path.join(root, "src", name)), (text) => ({ filename: path.join("src", name), text })),
    );
  });

const main = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const args = yield* (yield* Stdio.Stdio).args;
  const root = path.resolve(import.meta.dirname, "..");
  const baselinePath = path.join(root, "lint-baseline.json");
  const baseline = yield* parseJson(yield* fs.readFileString(baselinePath), baselinePath);
  if (!isCounts(baseline)) {
    return yield* new LintError({ message: `${baselinePath} is not a map of file to rule to count.`, cause: undefined });
  }
  const current = countFindings([...(yield* runOxlint), ...processEnvFindings(yield* readSrc(root))]);
  const { rose, fell } = compare(current, baseline);
  if (args.includes("--update")) {
    yield* fs.writeFileString(baselinePath, `${JSON.stringify(shrink(baseline, current), null, 2)}\n`);
    for (const line of rose) yield* Console.error(`not recorded, fix it: ${line}`);
  } else {
    for (const line of rose) yield* Console.error(`new finding: ${line}`);
    for (const line of fell) yield* Console.error(`fixed, lower the baseline with \`pnpm lint --update\`: ${line}`);
    if (rose.length > 0) yield* Console.error("Run `pnpm exec effect-tsgo oxlint --type-aware <file>` to see each finding.");
  }
  const failed = rose.length > 0 || (fell.length > 0 && !args.includes("--update"));
  if (failed) return yield* new LintError({ message: "The lint baseline does not match.", cause: undefined });
});

if (import.meta.main) {
  main.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain({ disableErrorReporting: true }));
}
