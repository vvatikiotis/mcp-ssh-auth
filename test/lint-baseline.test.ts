import { describe, expect, test } from "vitest";
import { compare, countFindings, dropAllowedImports, processEnvFindings, riseDetails, shrink } from "../scripts/lint.ts";

const rule = "typescript(no-non-null-assertion)";

describe("lint baseline", () => {
  test("findings are counted per file and rule", () => {
    const diagnostics = [
      { filename: "src/a.ts", code: rule },
      { filename: "src/a.ts", code: rule },
      { filename: "src/b.ts", code: rule },
    ];
    expect(countFindings(diagnostics)).toEqual({ "src/a.ts": { [rule]: 2 }, "src/b.ts": { [rule]: 1 } });
  });

  test("a new finding, in a new file or above a file's baseline, fails", () => {
    const { rose } = compare({ "src/a.ts": { [rule]: 3 }, "src/new.ts": { [rule]: 1 } }, { "src/a.ts": { [rule]: 2 } });
    expect(rose).toEqual([`src/a.ts: ${rule}: 3 (baseline 2)`, `src/new.ts: ${rule}: 1 (baseline 0)`]);
  });

  test("a fixed finding is reported, so the baseline is lowered with the fix", () => {
    const { rose, fell } = compare({}, { "src/a.ts": { [rule]: 1 } });
    expect(rose).toEqual([]);
    expect(fell).toEqual([`src/a.ts: ${rule}: 0 (baseline 1)`]);
  });

  test("the update lowers entries and drops cleared ones, but never raises or adds one", () => {
    const baseline = { "src/a.ts": { [rule]: 2 }, "src/b.ts": { [rule]: 1 } };
    const current = { "src/a.ts": { [rule]: 5 }, "src/new.ts": { [rule]: 1 } };
    expect(shrink(baseline, current)).toEqual({ "src/a.ts": { [rule]: 2 } });
  });

  test("process.env in src/ is a finding, spread, member access or bracketed", () => {
    const text = [
      "const env = { ...process.env, PATH: SAFE_PATH };",
      "const home = process.env.HOME;",
      'const user = process["env"]["USER"];',
    ].join("\n");
    expect(countFindings(processEnvFindings([{ filename: "src/connections.ts", text }]))).toEqual({
      "src/connections.ts": { "lint(process-env-outside-main)": 3 },
    });
  });

  test("process.env destructured off process in src/ is a finding", () => {
    const text = [
      "const { env } = process;",
      "const { env: e, argv } = process",
      "let {\n  argv,\n  env,\n} = process;",
      "const { env: { HOME } } = process;",
    ].join("\n");
    expect(countFindings(processEnvFindings([{ filename: "src/connections.ts", text }]))).toEqual({
      "src/connections.ts": { "lint(process-env-outside-main)": 4 },
    });
  });

  test("process.env is no finding in src/main.ts, nor outside src/", () => {
    const text = "const env = { ...process.env };";
    const files = ["src/main.ts", "test/fixture.ts", "scripts/install-pi.ts"].map((filename) => ({ filename, text }));
    expect(processEnvFindings(files)).toEqual([]);
  });

  test("a rise of a lint(...) rule names the file and line of each of its findings, without the oxlint hint", () => {
    const text = "const a = 1;\nconst home = process.env.HOME;\nconst {\n  env,\n} = process;\n";
    const own = processEnvFindings([{ filename: "src/x.ts", text }]);
    expect(riseDetails(countFindings(own), {}, own)).toEqual([
      "src/x.ts:2: lint(process-env-outside-main)",
      "src/x.ts:3: lint(process-env-outside-main)",
    ]);
  });

  test("the oxlint hint appears only when an oxlint rule rose, and lint(...) findings at their baseline are not listed", () => {
    const own = processEnvFindings([{ filename: "src/x.ts", text: "const home = process.env.HOME;" }]);
    const current = { ...countFindings(own), "src/a.ts": { [rule]: 2 } };
    const baseline = { "src/x.ts": { "lint(process-env-outside-main)": 1 }, "src/a.ts": { [rule]: 1 } };
    expect(riseDetails(current, baseline, own)).toEqual([
      "Run `pnpm exec effect-tsgo oxlint --type-aware <file>` to see each oxlint finding.",
    ]);
  });

  test("a node-builtin-import finding is dropped for a Node module kept on purpose, and kept for any other", () => {
    const text = 'import { join } from "node:path";\nimport { readFile } from "node:fs/promises";\n';
    const finding = (offset: number, length: number) => ({
      filename: "src/a.ts",
      code: "effecttsgo(node-builtin-import)",
      labels: [{ span: { offset, length } }],
    });
    expect(dropAllowedImports([finding(21, 11), finding(59, 18)], { "src/a.ts": text })).toEqual([finding(59, 18)]);
  });

  test("the module of a node-builtin-import finding is read at oxlint's byte offset, after a non-ASCII comment", () => {
    const text = '// Lint … the kept modules\nimport { join } from "node:path";\n';
    const finding = {
      filename: "src/a.ts",
      code: "effecttsgo(node-builtin-import)",
      labels: [{ span: { offset: 50, length: 11 } }],
    };
    expect(dropAllowedImports([finding], { "src/a.ts": text })).toEqual([]);
  });
});
