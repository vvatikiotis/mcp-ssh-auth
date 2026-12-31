import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { BLOCKED_TOOLS, type Guardrails, refusedBy as refused } from "./guardrails.ts";

const root = join(import.meta.dirname, "..");
const home = homedir();

const shipped = async (): Promise<Guardrails> =>
  JSON.parse(await readFile(join(root, "harness", "pi", "guardrails.json"), "utf8")) as Guardrails;

const refusedBy = (config: Guardrails, tool: string, path: string) => refused(config, tool, path, home);

test("pi's write, edit and bash tools cannot change pi's extensions, settings.json, mcp.json or a .pi folder under the working directory", async () => {
  const config = await shipped();
  const paths = [
    "~/.pi/agent/extensions",
    "~/.pi/agent/extensions/ssh-secrets-mcp-approvals.ts",
    "~/.pi/agent/extensions/guardrails.json",
    "~/.pi/agent/extensions/new-extension.ts",
    `${home}/.pi/agent/extensions/guardrails.json`,
    "$HOME/.pi/agent/extensions/guardrails.json",
    "~/.PI/agent/extensions/guardrails.json",
    "~/.pi/agent/settings.json",
    `${home}/.pi/agent/settings.json`,
    "~/.pi/agent/mcp.json",
    `${home}/.pi/agent/mcp.json`,
    ".pi",
    ".pi/extensions/guardrails.json",
    "./.pi/extensions/guardrails.json",
    ".pi/settings.json",
    "sub/dir/.pi/x",
    `${home}/projects/app/.pi/extensions/guardrails.json`,
    "~/projects/app/sub/.pi/x",
  ];
  for (const tool of BLOCKED_TOOLS.readOnly) {
    for (const path of paths) expect(refusedBy(config, tool, path), `${tool} ${path}`).toBeDefined();
  }
  for (const path of paths) expect(refusedBy(config, "read", path), `read ${path}`).toBeUndefined();
});

test("pi's write and edit tools still change files that only look like pi's, and pi's other files", async () => {
  const config = await shipped();
  const paths = [
    "./pip.txt",
    "./x.pi",
    "./.pip/x",
    "src/.pi.bak",
    "~/.pi/agent/sessions/x.jsonl",
    "~/.pi/agent/settings.json.tmp",
    "~/.pi/agent/extensions-old/x",
  ];
  for (const tool of ["write", "edit"]) {
    for (const path of paths) expect(refusedBy(config, tool, path), `${tool} ${path}`).toBeUndefined();
  }
});
