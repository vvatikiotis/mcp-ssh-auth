/**
 * Lint with a shrink-only baseline: runs type-aware oxlint with the Effect rules (`.oxlintrc.json`) and compares
 * the findings, counted per file and rule, with `lint-baseline.json`. CODING_STANDARDS.md says what the rules are for.
 *
 * Usage: node scripts/lint.ts [--update]. Fails when a file has more findings of a rule than its baseline allows,
 * and when it has fewer, so the baseline is lowered in the same commit. `--update` rewrites the baseline, but never
 * raises an entry or adds one: new findings are fixed, not recorded.
 */

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

/** Findings per `file` then per rule `code`, e.g. `{ "src/api.ts": { "typescript(no-non-null-assertion)": 1 } }`. */
export type Counts = Record<string, Record<string, number>>;

interface Diagnostic {
  readonly filename: string;
  readonly code: string;
}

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

const runOxlint = (): Counts => {
  const result = spawnSync("pnpm", ["exec", "effect-tsgo", "oxlint", "--type-aware", "--format", "json"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    parsed = undefined;
  }
  if (!isDiagnostics(parsed)) {
    throw new Error(`oxlint did not print its JSON report (exit ${result.status}):\n${result.stderr}${result.stdout}`);
  }
  return countFindings(parsed.diagnostics);
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  const baselinePath = resolve(import.meta.dirname, "..", "lint-baseline.json");
  const baseline: unknown = JSON.parse(readFileSync(baselinePath, "utf8"));
  if (!isCounts(baseline)) throw new Error(`${baselinePath} is not a map of file to rule to count.`);
  const current = runOxlint();
  const { rose, fell } = compare(current, baseline);
  if (process.argv.includes("--update")) {
    writeFileSync(baselinePath, `${JSON.stringify(shrink(baseline, current), null, 2)}\n`);
    for (const line of rose) console.error(`not recorded, fix it: ${line}`);
    process.exit(rose.length > 0 ? 1 : 0);
  }
  for (const line of rose) console.error(`new finding: ${line}`);
  for (const line of fell) console.error(`fixed, lower the baseline with \`pnpm lint --update\`: ${line}`);
  if (rose.length > 0) console.error("Run `pnpm exec effect-tsgo oxlint --type-aware <file>` to see each finding.");
  process.exit(rose.length + fell.length > 0 ? 1 : 0);
}
