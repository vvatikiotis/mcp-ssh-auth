import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema, SchemaIssue } from "effect";
import { afterEach, beforeEach, expect, test } from "vitest";
import { stableNodePath } from "../scripts/install-shared.ts";
import { runsAsRoot } from "./fixture.ts";
import { copyRepo } from "./repo-copy.ts";

const repo = join(import.meta.dirname, "..");

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "install-claude-code-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** Runs the installer of the repository at `from` with a temp HOME, so the real ~/.claude is never touched. */
function install(from = repo) {
  const script = join(from, "scripts", "install-claude-code.ts");
  return spawnSync(process.execPath, [script], { encoding: "utf8", env: { ...process.env, HOME: home } });
}

const settingsFile = () => join(home, ".claude", "settings.json");

const Strings = Schema.mutable(Schema.Array(Schema.String));

/** The parts of the settings that the tests read; the installer writes every one but `theme` and `sandbox.network`. */
const Settings = Schema.Struct({
  theme: Schema.optionalKey(Schema.String),
  permissions: Schema.Struct({ allow: Strings, ask: Strings, deny: Strings }),
  sandbox: Schema.Struct({
    enabled: Schema.Boolean,
    allowUnsandboxedCommands: Schema.Boolean,
    failIfUnavailable: Schema.Boolean,
    network: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    filesystem: Schema.Struct({ denyRead: Strings, denyWrite: Strings }),
  }),
});

/** The settings in `file`, checked against `Settings` but not decoded, so the keys it does not name stay for `toEqual`. */
async function settingsAt(file: string): Promise<typeof Settings.Type> {
  const settings: unknown = JSON.parse(await readFile(file, "utf8"));
  try {
    Schema.asserts(Settings, settings);
  } catch (error) {
    const issue = error instanceof Error ? error.cause : undefined;
    if (!SchemaIssue.isIssue(issue)) throw error;
    throw new Error(`${file}: ${SchemaIssue.makeFormatterDefault()(issue)}`);
  }
  return settings;
}
const installed = () => settingsAt(settingsFile());
const shipped = () => settingsAt(join(repo, "harness", "claude-code", "settings.json"));

async function writeConfig(yaml: string) {
  await mkdir(join(home, ".config", "ssh-secrets-mcp"), { recursive: true });
  await writeFile(join(home, ".config", "ssh-secrets-mcp", "config.yaml"), yaml);
}

async function writeSettings(settings: unknown) {
  await mkdir(join(home, ".claude"), { recursive: true });
  await writeFile(settingsFile(), JSON.stringify(settings));
}

/** This user's control socket folder, in both spellings: the installer adds them to the shipped sandbox.denyWrite. */
const controlSocketFolders = () => [`/tmp/ssh-secrets-mcp-${process.getuid!()}`, `/private/tmp/ssh-secrets-mcp-${process.getuid!()}`];

test("with no user settings and no config file, installs the shipped settings at user level", async () => {
  const result = install();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  const ship = await shipped();
  ship.sandbox.filesystem.denyWrite.push(...controlSocketFolders());
  expect(await installed()).toEqual(ship);
});

test("this user's control socket folder is read-only: for sandboxed commands, and for the file tools in every user's", async () => {
  expect(install().status).toBe(0);
  const after = await installed();
  expect(after.sandbox.filesystem.denyWrite).toEqual(expect.arrayContaining(controlSocketFolders()));
  expect(after.permissions.deny).toEqual(
    expect.arrayContaining(["Edit(//tmp/ssh-secrets-mcp-*/**)", "Edit(//private/tmp/ssh-secrets-mcp-*/**)"]),
  );
});

test("prints the command that registers the MCP server at user level as ssh-secrets-mcp", async () => {
  const result = install();
  expect(result.stdout).toContain(
    `claude mcp add --scope user ssh-secrets-mcp -- ${await stableNodePath(process.execPath)} ${join(repo, "src", "main.ts")}`,
  );
});

test("keeps the Operator's other settings and rules, adds the shipped ones once, and keeps a backup", async () => {
  const before = {
    theme: "dark",
    permissions: { allow: ["Bash(git status)", "mcp__ssh-secrets-mcp__ssh_hosts"], deny: ["Bash(rm -rf *)"] },
    sandbox: { enabled: false, filesystem: { denyRead: ["~/secrets"] }, network: { allowedDomains: ["example.com"] } },
  };
  await writeSettings(before);
  expect(install().status).toBe(0);
  const after = await installed();
  const ship = await shipped();
  expect(after.theme).toBe("dark");
  expect(after.permissions.allow).toEqual(["Bash(git status)", ...ship.permissions.allow]);
  expect(after.permissions.ask).toEqual(ship.permissions.ask);
  expect(after.permissions.deny).toEqual(["Bash(rm -rf *)", ...ship.permissions.deny]);
  expect(after.sandbox.enabled).toBe(true);
  expect(after.sandbox.allowUnsandboxedCommands).toBe(false);
  expect(after.sandbox.failIfUnavailable).toBe(true);
  expect(after.sandbox.filesystem.denyRead).toEqual(["~/secrets", ...ship.sandbox.filesystem.denyRead]);
  expect(after.sandbox.network).toEqual({ allowedDomains: ["example.com"] });
  expect(JSON.parse(await readFile(`${settingsFile()}.bak`, "utf8"))).toEqual(before);
});

test("running it twice changes nothing the second time", async () => {
  install();
  const first = await installed();
  expect(install().status).toBe(0);
  expect(await installed()).toEqual(first);
});

test("a pass_store in the config file is denied like ~/.password-store", async () => {
  await writeConfig("hosts: {}\npass_store: /Volumes/keys/store\n");
  expect(install().status).toBe(0);
  const after = await installed();
  expect(after.sandbox.filesystem.denyRead).toContain("/Volumes/keys/store");
  expect(after.permissions.deny).toEqual(
    expect.arrayContaining(["Read(//Volumes/keys/store/**)", "Edit(//Volumes/keys/store/**)"]),
  );
});

test("the folders of pass_path and gpg_path in the config file are not locked: the Operator keeps the OS's programs safe", async () => {
  await writeConfig("hosts: {}\npass_path: /opt/tools/pass/bin/pass\ngpg_path: /Users/op/gnupg/bin/gpg\n");
  expect(install().status).toBe(0);
  const after = await installed();
  const all = [...after.permissions.deny, ...after.sandbox.filesystem.denyWrite];
  expect(all.filter((rule) => rule.includes("/opt/tools") || rule.includes("/Users/op/gnupg"))).toEqual([]);
});

test("refuses a pass_store, pass_path or gpg_path that is not an absolute path, and writes nothing", async () => {
  await writeConfig("hosts: {}\npass_path: bin/pass\n");
  const result = install();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("config.yaml: pass_path: must be an absolute path. Fix the file and run this again.");
  await expect(readFile(settingsFile(), "utf8")).rejects.toThrow();
});

test.each([
  ["a top-level key", "hosts: {}\npass_stor: /x\n", "config.yaml: pass_stor: unknown field. Fix the file and run this again."],
  ["a field in a Host entry", "hosts:\n  example-host-2: { sudo: true, sudo_user: x }\n", "config.yaml: hosts.example-host-2.sudo_user: unknown field."],
])("refuses a config file with %s the MCP server does not know, naming it, and leaves the settings as they were", async (_, yaml, named) => {
  const before = { theme: "dark" };
  await writeSettings(before);
  await writeConfig(yaml);
  const result = install();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(named);
  expect(JSON.parse(await readFile(settingsFile(), "utf8"))).toEqual(before);
  await expect(readFile(`${settingsFile()}.bak`, "utf8")).rejects.toThrow();
});

test("a config file with only keys the MCP server knows installs", async () => {
  await writeConfig("hosts:\n  example-host-2: { sudo: true }\napi: {}\npass_store: /x\npass_path: /y/pass\ngpg_path: /z/gpg\n");
  const result = install();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect((await installed()).sandbox.filesystem.denyRead).toContain("/x");
});

test.each([
  ["allowAllUnixSockets", { sandbox: { network: { allowAllUnixSockets: true } } }, "sandbox.network.allowAllUnixSockets"],
  ["allowUnixSockets", { sandbox: { network: { allowUnixSockets: ["/tmp/x.sock"] } } }, "sandbox.network.allowUnixSockets"],
  ["an allowRead that re-opens ~/.gnupg", { sandbox: { filesystem: { allowRead: ["~/.gnupg/pubring.kbx"] } } }, "~/.gnupg/pubring.kbx"],
  ["an allowRead of the home folder", { sandbox: { filesystem: { allowRead: ["~"] } } }, `"~"`],
  ["an allowRead that re-opens ~/.ssh/config", { sandbox: { filesystem: { allowRead: ["~/.ssh/config"] } } }, "~/.ssh/config"],
])("refuses user settings with %s, naming it, and leaves the file as it was", async (_, before, named) => {
  await writeSettings(before);
  const result = install();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(named);
  expect(JSON.parse(await readFile(settingsFile(), "utf8"))).toEqual(before);
});

test("user settings that already forbid unsandboxed commands and require the sandbox are installed over", async () => {
  await writeSettings({ sandbox: { allowUnsandboxedCommands: false, failIfUnavailable: true } });
  const result = install();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  const after = await installed();
  expect(after.sandbox.allowUnsandboxedCommands).toBe(false);
  expect(after.sandbox.failIfUnavailable).toBe(true);
});

test.each([
  [
    "allowUnsandboxedCommands: true",
    { sandbox: { allowUnsandboxedCommands: true } },
    "sandbox.allowUnsandboxedCommands must be false, so that the agent cannot ask to run a Bash command outside the sandbox. Change it and run this again.",
  ],
  ["failIfUnavailable: false", { sandbox: { failIfUnavailable: false } }, "sandbox.failIfUnavailable"],
])("refuses user settings with sandbox %s, naming the setting, and leaves the file as it was", async (_, before, named) => {
  await writeSettings(before);
  const result = install();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(named);
  expect(JSON.parse(await readFile(settingsFile(), "utf8"))).toEqual(before);
});

test("refuses user settings with entries in sandbox.excludedCommands, and leaves the file as it was", async () => {
  const before = { sandbox: { excludedCommands: ["docker *"] } };
  await writeSettings(before);
  const result = install();
  expect(result.status).toBe(1);
  expect(result.stderr).toBe(
    `Nothing installed. ${settingsFile()}: sandbox.excludedCommands must be empty: Claude Code runs the commands in it outside the sandbox. Remove its entries and run this again.\n`,
  );
  expect(JSON.parse(await readFile(settingsFile(), "utf8"))).toEqual(before);
  await expect(readFile(`${settingsFile()}.bak`, "utf8")).rejects.toThrow();
});

test("user settings with an empty sandbox.excludedCommands are installed over", async () => {
  await writeSettings({ sandbox: { excludedCommands: [] } });
  const result = install();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
});

test("refuses a user settings file that is not valid JSON, and leaves it as it was", async () => {
  await mkdir(join(home, ".claude"), { recursive: true });
  await writeFile(settingsFile(), "{ not json");
  const result = install();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`${settingsFile()}: not valid JSON`);
  expect(await readFile(settingsFile(), "utf8")).toBe("{ not json");
});

test("refuses a user settings file that is not a JSON object, and leaves it as it was", async () => {
  await writeSettings(["theme"]);
  const result = install();
  expect(result.status).toBe(1);
  expect(result.stderr).toBe(`Nothing installed. ${settingsFile()}: not a JSON object. Fix the file and run this again.\n`);
  expect(JSON.parse(await readFile(settingsFile(), "utf8"))).toEqual(["theme"]);
  await expect(readFile(`${settingsFile()}.bak`, "utf8")).rejects.toThrow();
});

test("refuses a config file that is not valid YAML, and writes nothing", async () => {
  await writeConfig("pass_store: [\n");
  const result = install();
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/config\.yaml: not valid YAML: .+ at line 2, column 1\. Fix the file and run this again\./);
  await expect(readFile(settingsFile(), "utf8")).rejects.toThrow();
});

test("refuses a config file that is not a YAML mapping, and leaves the settings as they were", async () => {
  await writeSettings({ theme: "dark" });
  await writeConfig("- example-host-2\n");
  const result = install();
  expect(result.status).toBe(1);
  expect(result.stderr).toBe(
    `Nothing installed. ${join(home, ".config", "ssh-secrets-mcp", "config.yaml")}: the file must be a YAML mapping. Fix the file and run this again.\n`,
  );
  expect(JSON.parse(await readFile(settingsFile(), "utf8"))).toEqual({ theme: "dark" });
  await expect(readFile(`${settingsFile()}.bak`, "utf8")).rejects.toThrow();
});

test("an empty config file installs", async () => {
  await writeConfig("");
  const result = install();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
});

test.skipIf(runsAsRoot)("refuses, without a stack trace, a user settings file it cannot read, and leaves it as it was", async () => {
  await writeSettings({ theme: "dark" });
  await chmod(settingsFile(), 0o000);
  const result = install();
  await chmod(settingsFile(), 0o600);
  expect(result.status).toBe(1);
  expect(result.stderr).toBe(
    `Nothing installed. ${settingsFile()}: cannot be read (EACCES). Make it readable by this OS user and run this again.\n`,
  );
  expect(JSON.parse(await readFile(settingsFile(), "utf8"))).toEqual({ theme: "dark" });
  await expect(readFile(`${settingsFile()}.bak`, "utf8")).rejects.toThrow();
});

test.skipIf(runsAsRoot)("refuses, without a stack trace, a config file it cannot read, and leaves the settings as they were", async () => {
  await writeSettings({ theme: "dark" });
  await writeConfig("hosts: {}\n");
  const config = join(home, ".config", "ssh-secrets-mcp", "config.yaml");
  await chmod(config, 0o000);
  const result = install();
  expect(result.status).toBe(1);
  expect(result.stderr).toBe(`Nothing installed. ${config}: cannot be read (EACCES). Make it readable by this OS user and run this again.\n`);
  expect(JSON.parse(await readFile(settingsFile(), "utf8"))).toEqual({ theme: "dark" });
  await expect(readFile(`${settingsFile()}.bak`, "utf8")).rejects.toThrow();
});

/** The temp files the installer left in `dir`. */
const tempFilesIn = async (dir: string) => (await readdir(dir)).filter((name) => name.includes(".tmp-"));

test.skipIf(runsAsRoot)("refuses, without a stack trace, when ~/.claude cannot be written, and leaves the settings as they were", async () => {
  await writeSettings({ theme: "dark" });
  await chmod(join(home, ".claude"), 0o555);
  const result = install();
  await chmod(join(home, ".claude"), 0o755);
  expect(result.status).toBe(1);
  expect(result.stderr).toBe(
    `Nothing installed. ${settingsFile()}.bak: cannot be written (EACCES). Make its folder writable by this OS user and run this again.\n`,
  );
  expect(JSON.parse(await readFile(settingsFile(), "utf8"))).toEqual({ theme: "dark" });
  expect(await tempFilesIn(join(home, ".claude"))).toEqual([]);
});

test.skipIf(runsAsRoot)("refuses, without a stack trace, when ~/.claude cannot be created", async () => {
  await chmod(home, 0o555);
  const result = install();
  await chmod(home, 0o755);
  expect(result.status).toBe(1);
  expect(result.stderr).toBe(
    `Nothing installed. ${join(home, ".claude")}: cannot be created (EACCES). Make its folder writable by this OS user and run this again.\n`,
  );
});

test.each([
  ["missing", undefined, "cannot be read (ENOENT)"],
  ["not valid JSON", "{ not json", "not valid JSON"],
  ["not a JSON object", "[]", "not a JSON object"],
])("refuses, writing nothing and without a stack trace, when the shipped settings file is %s, and says how to restore it", async (_, text, problem) => {
  const copy = await copyRepo(join(home, "repo"));
  const shippedFile = join(copy, "harness", "claude-code", "settings.json");
  if (text === undefined) await rm(shippedFile);
  else await writeFile(shippedFile, text);
  await writeSettings({ theme: "dark" });
  const result = install(copy);
  expect(result.status).toBe(1);
  expect(result.stderr).toBe(
    `Nothing installed. ${shippedFile}: ${problem}. This repository ships that file, so this checkout is incomplete or changed. ` +
      `Restore it with "git -C ${copy} checkout -- harness/claude-code/settings.json" ("git -C ${copy} status" shows what else changed) and run this again.\n`,
  );
  expect(JSON.parse(await readFile(settingsFile(), "utf8"))).toEqual({ theme: "dark" });
  await expect(readFile(`${settingsFile()}.bak`, "utf8")).rejects.toThrow();
});
