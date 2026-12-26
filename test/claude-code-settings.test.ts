import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { approvalsTable } from "./approvals-table.ts";

const root = join(import.meta.dirname, "..");

interface Settings {
  permissions?: { allow?: string[]; ask?: string[]; deny?: string[] };
  sandbox?: {
    enabled?: boolean;
    allowUnsandboxedCommands?: boolean;
    failIfUnavailable?: boolean;
    network?: Record<string, unknown>;
    filesystem?: { denyRead?: string[]; allowRead?: string[]; denyWrite?: string[] };
  };
}

const shipped = async (): Promise<Settings> =>
  JSON.parse(await readFile(join(root, "harness", "claude-code", "settings.json"), "utf8")) as Settings;

const ruleFor = (tool: string) => `mcp__ssh-secrets-mcp__${tool}`;
const ours = (rules: string[] | undefined) => (rules ?? []).filter((r) => r.startsWith("mcp__ssh-secrets-mcp"));

test("the approvals table of features/tools.feature lists the twelve tools", async () => {
  // Guards the parser: if the table's layout changes, this fails instead of the next test passing on nothing.
  expect((await approvalsTable()).length).toBe(12);
});

test("each tool has exactly the allow or ask rule that the approvals table gives it", async () => {
  const table = await approvalsTable();
  const { permissions } = await shipped();
  expect(ours(permissions?.allow).sort()).toEqual(table.filter((r) => r.approval === "allow").map((r) => ruleFor(r.tool)).sort());
  expect(ours(permissions?.ask).sort()).toEqual(table.filter((r) => r.approval === "ask").map((r) => ruleFor(r.tool)).sort());
  expect(ours(permissions?.deny)).toEqual([]);
});

test("the sandbox is on and keeps sandboxed commands away from the pass store, gpg and private SSH keys", async () => {
  const { sandbox } = await shipped();
  expect(sandbox?.enabled).toBe(true);
  expect(sandbox?.filesystem?.denyRead).toEqual(expect.arrayContaining(["~/.password-store", "~/.gnupg", "~/.ssh"]));
  expect(sandbox?.filesystem ?? {}).not.toHaveProperty("allowRead");
});

test("the agent cannot ask to run a Bash command outside the sandbox, and Bash fails when the sandbox cannot start", async () => {
  const { sandbox } = await shipped();
  expect(sandbox?.allowUnsandboxedCommands).toBe(false);
  expect(sandbox?.failIfUnavailable).toBe(true);
});

test("Unix sockets are not opened: allowUnixSockets and allowAllUnixSockets are unset", async () => {
  const { sandbox } = await shipped();
  expect(sandbox?.network ?? {}).not.toHaveProperty("allowUnixSockets");
  expect(sandbox?.network ?? {}).not.toHaveProperty("allowAllUnixSockets");
});

test("the config folder and ~/.ssh/config are read-only for sandboxed commands", async () => {
  const { sandbox } = await shipped();
  expect(sandbox?.filesystem?.denyWrite).toEqual(expect.arrayContaining(["~/.config/ssh-secrets-mcp", "~/.ssh/config"]));
});

test("the Homebrew folders are not locked: the Operator keeps the OS's programs safe", async () => {
  const { permissions, sandbox } = await shipped();
  const all = [...(permissions?.deny ?? []), ...(sandbox?.filesystem?.denyWrite ?? [])];
  expect(all.filter((rule) => /\/opt\/homebrew|\/usr\/local/.test(rule))).toEqual([]);
});

test("the file tools cannot write the read-only places, nor read or write the denied read places", async () => {
  const { permissions } = await shipped();
  expect(permissions?.deny).toEqual(
    expect.arrayContaining([
      "Edit(//tmp/ssh-secrets-mcp-*/**)",
      "Edit(//private/tmp/ssh-secrets-mcp-*/**)",
      "Edit(~/.config/ssh-secrets-mcp/**)",
      "Edit(~/.ssh/config)",
      "Read(~/.password-store/**)",
      "Edit(~/.password-store/**)",
      "Read(~/.gnupg/**)",
      "Edit(~/.gnupg/**)",
      "Read(~/.ssh/**)",
      "Edit(~/.ssh/**)",
    ]),
  );
});
