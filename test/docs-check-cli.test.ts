import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

const script = join(import.meta.dirname, "..", "scripts", "docs-check.ts");

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "docs-check-"));
  await mkdir(join(root, "docs", "adr"), { recursive: true });
  await mkdir(join(root, "docs", "agents"), { recursive: true });
  await mkdir(join(root, "features"), { recursive: true });
  await mkdir(join(root, "harness", "claude-code"), { recursive: true });
  await mkdir(join(root, "harness", "pi"), { recursive: true });
  await writeFile(join(root, "GLOSSARY.md"), "# Glossary\n\n**Host**:\nA Host.\n_Avoid_: server\n");
  await writeFile(join(root, "AGENTS.md"), "# Agents\n\nA **Host**.\n");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function run() {
  return spawnSync(process.execPath, [script, root], { encoding: "utf8" });
}

test("prints one line per finding, with file, line and reason, and exits non-zero", async () => {
  await writeFile(join(root, "features", "run.feature"), "Feature: Run\n\n  A Host (see \"Nowhere\").\n");
  await writeFile(join(root, "Operator-Guide.md"), "# Operator guide\n\nAsk the daemon.\n");
  await writeFile(join(root, "CODING_STANDARDS.md"), "# Coding standards\n\nA **rule**.\n");
  await writeFile(join(root, "IMPLEMENTATION_STANDARDS.md"), "# Implementation standards\n\nAsk the daemon.\n");
  await writeFile(join(root, "docs", "TESTING_STANDARDS.md"), "# Testing standards\n\nAsk the daemon.\n");
  await writeFile(join(root, "harness", "claude-code", "README.md"), "# Claude Code\n\nAsk the daemon.\n");
  await writeFile(join(root, "harness", "pi", "README.md"), "# pi\n\nA **rule**.\n");
  await writeFile(join(root, "docs", "adr", "0001-x.md"), "# X\n\nThe server is **local**.\n");
  await writeFile(join(root, "docs", "macos-checks.md"), "# Checks\n\nThe server (`id-run-gone`).\n");
  // Not a checked doc: only features/, GLOSSARY.md, AGENTS.md, Operator-Guide.md, the three standards files,
  // docs/macos-checks.md, the two harness READMEs and docs/adr/ are.
  await writeFile(join(root, "docs", "agents", "notes.md"), "The server.\n");
  const result = run();
  expect(result.stdout.trim().split("\n")).toEqual([
    `features/run.feature:3: section "Nowhere" does not exist`,
    `Operator-Guide.md:3: banned phrase "daemon": say "MCP server"`,
    `CODING_STANDARDS.md:3: bold "rule" is not a GLOSSARY.md term`,
    `IMPLEMENTATION_STANDARDS.md:3: banned phrase "daemon": say "MCP server"`,
    `docs/TESTING_STANDARDS.md:3: banned phrase "daemon": say "MCP server"`,
    "docs/macos-checks.md:3: scenario `id-run-gone` does not exist",
    `harness/claude-code/README.md:3: banned phrase "daemon": say "MCP server"`,
    `harness/pi/README.md:3: bold "rule" is not a GLOSSARY.md term`,
    `docs/adr/0001-x.md:3: banned phrase "server": say "MCP server"`,
    `docs/adr/0001-x.md:3: bold "local" is not a GLOSSARY.md term`,
  ]);
  expect(result.status).toBe(1);
});

test("exits zero when the docs are clean", async () => {
  await writeFile(join(root, "Operator-Guide.md"), "# Guide\n\n## Connecting\n\nA **Host** (see `id-run-host`).\n");
  await writeFile(
    join(root, "features", "run.feature"),
    "Feature: Run\n\n  @id-run-host @approved\n  Scenario: A Host (see \"Connecting\")\n",
  );
  const result = run();
  expect(result.stdout).toBe("");
  expect(result.status).toBe(0);
});
