import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema, SchemaIssue } from "effect";
import { afterEach, beforeEach, expect, test } from "vitest";
import { stableNodePath } from "../scripts/install-shared.ts";
import { runsAsRoot } from "./fixture.ts";
import { refusedBy } from "./guardrails.ts";
import { copyRepo } from "./repo-copy.ts";

const repo = join(import.meta.dirname, "..");

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "install-pi-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** Runs the installer of the repository at `from` with a temp HOME, so the real ~/.pi is never touched. */
function install(env: Record<string, string> = {}, from = repo) {
  const { PI_CODING_AGENT_DIR: _, ...rest } = process.env;
  const script = join(from, "scripts", "install-pi.ts");
  return spawnSync(process.execPath, [script], { encoding: "utf8", env: { ...rest, HOME: home, ...env } });
}

const extensions = () => join(home, ".pi", "agent", "extensions");
const guardrailsFile = () => join(extensions(), "guardrails.json");
const Pattern = Schema.Struct({ pattern: Schema.String, regex: Schema.optionalKey(Schema.Boolean) });
const Patterns = Schema.mutable(Schema.Array(Pattern));
const Rule = Schema.Struct({
  id: Schema.String,
  protection: Schema.Literals(["none", "readOnly", "noAccess"]),
  patterns: Patterns,
  allowedPatterns: Schema.optionalKey(Patterns),
  enabled: Schema.optionalKey(Schema.Boolean),
});

/**
 * The parts of guardrails.json that the tests and `refusedBy` read. The installer writes every one but
 * `applyBuiltinDefaults` and `permissionGate.requireConfirmation`.
 */
const Installed = Schema.Struct({
  enabled: Schema.Boolean,
  applyBuiltinDefaults: Schema.optionalKey(Schema.Boolean),
  features: Schema.Struct({ policies: Schema.Boolean, permissionGate: Schema.Boolean }),
  policies: Schema.Struct({ rules: Schema.mutable(Schema.Array(Rule)) }),
  permissionGate: Schema.Struct({ requireConfirmation: Schema.optionalKey(Schema.Boolean), autoDenyPatterns: Patterns }),
});

/** The guardrails config in `file`, checked against `Installed` but not decoded, so the keys it does not name stay for `toEqual`. */
async function guardrailsAt(file: string): Promise<typeof Installed.Type> {
  const config: unknown = JSON.parse(await readFile(file, "utf8"));
  try {
    Schema.asserts(Installed, config);
  } catch (error) {
    const issue = error instanceof Error ? error.cause : undefined;
    if (!SchemaIssue.isIssue(issue)) throw error;
    throw new Error(`${file}: ${SchemaIssue.makeFormatterDefault()(issue)}`);
  }
  return config;
}
const installed = () => guardrailsAt(guardrailsFile());
const shipped = () => guardrailsAt(join(repo, "harness", "pi", "guardrails.json"));

test("with no pi settings and no config file, installs the extension and the shipped guardrails rules at user level", async () => {
  const result = install();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(await readFile(join(extensions(), "ssh-secrets-mcp-approvals.ts"), "utf8")).toBe(
    await readFile(join(repo, "harness", "pi", "ssh-secrets-mcp-approvals.ts"), "utf8"),
  );
  expect(await installed()).toEqual(await shipped());
});

test("prints the commands that install guardrails and register the MCP server at user level as ssh-secrets-mcp", async () => {
  const result = install();
  expect(result.stdout).toContain("pi install npm:@aliou/pi-guardrails");
  expect(result.stdout).toContain(`pi mcp add ssh-secrets-mcp -- ${await stableNodePath(process.execPath)} ${join(repo, "src", "main.ts")}`);
});

test("installs in the folder that PI_CODING_AGENT_DIR names, where pi and guardrails then read it", async () => {
  const agentDir = join(home, "elsewhere");
  expect(install({ PI_CODING_AGENT_DIR: agentDir }).status).toBe(0);
  const config = await guardrailsAt(join(agentDir, "extensions", "guardrails.json"));
  const ship = await shipped();
  expect(config.policies.rules.map((r) => r.id)).toEqual(ship.policies.rules.map((r) => r.id));
  expect(config.permissionGate).toEqual(ship.permissionGate);
  await expect(readFile(join(agentDir, "extensions", "ssh-secrets-mcp-approvals.ts"), "utf8")).resolves.toBeTruthy();
});

test("with PI_CODING_AGENT_DIR set, its extensions folder, settings.json and mcp.json are read-only too", async () => {
  const agentDir = join(home, "elsewhere");
  expect(install({ PI_CODING_AGENT_DIR: agentDir }).status).toBe(0);
  const config = await guardrailsAt(join(agentDir, "extensions", "guardrails.json"));
  const targets = [
    join(agentDir, "extensions"),
    join(agentDir, "extensions", "guardrails.json"),
    join(agentDir, "extensions", "ssh-secrets-mcp-approvals.ts"),
    join(agentDir, "settings.json"),
    join(agentDir, "mcp.json"),
    "~/elsewhere/extensions/guardrails.json",
    "~/elsewhere/settings.json",
  ];
  for (const target of targets) {
    expect(refusedBy(config, "write", target, home), target).toBeDefined();
    expect(refusedBy(config, "read", target, home), target).toBeUndefined();
  }
  for (const target of [join(agentDir, "sessions", "x.jsonl"), join(agentDir, "settings.json.tmp"), `${agentDir}-other/settings.json`]) {
    expect(refusedBy(config, "write", target, home), target).toBeUndefined();
  }
});

async function writeGuardrails(config: unknown) {
  await mkdir(extensions(), { recursive: true });
  await writeFile(guardrailsFile(), JSON.stringify(config));
}

test("keeps the Operator's other guardrails settings and rules, replaces older copies of the shipped ones, and keeps a backup", async () => {
  const theirs = { id: "project-env", protection: "noAccess", patterns: [{ pattern: ".env" }] };
  const before = {
    enabled: false,
    applyBuiltinDefaults: true,
    features: { policies: false, pathAccess: true },
    policies: { rules: [theirs, { id: "ssh-secrets-mcp-ssh", protection: "none", patterns: [{ pattern: "old" }] }] },
    permissionGate: { requireConfirmation: true, autoDenyPatterns: [{ pattern: "rm -rf /" }] },
  };
  await writeGuardrails(before);
  expect(install().status).toBe(0);
  const after = await installed();
  const ship = await shipped();
  expect(after.enabled).toBe(true);
  expect(after.applyBuiltinDefaults).toBe(true);
  expect(after.features).toEqual({ policies: true, permissionGate: true, pathAccess: true });
  expect(after.policies.rules).toEqual([theirs, ...ship.policies.rules]);
  expect(after.permissionGate.requireConfirmation).toBe(true);
  expect(after.permissionGate.autoDenyPatterns).toEqual([{ pattern: "rm -rf /" }, ...ship.permissionGate.autoDenyPatterns]);
  expect(JSON.parse(await readFile(`${guardrailsFile()}.bak`, "utf8"))).toEqual(before);
});

test("running it twice changes nothing the second time", async () => {
  install();
  const first = await installed();
  expect(install().status).toBe(0);
  expect(await installed()).toEqual(first);
});

async function writeConfig(yaml: string) {
  await mkdir(join(home, ".config", "ssh-secrets-mcp"), { recursive: true });
  await writeFile(join(home, ".config", "ssh-secrets-mcp", "config.yaml"), yaml);
}

test("a pass_store from the config file gets no access, like ~/.password-store, whether or not it is under the home folder", async () => {
  for (const store of ["/Volumes/keys/store", "HOME/vaults/pass"]) {
    const path = store.replace("HOME", home);
    await writeConfig(`pass_store: ${path}/\nhosts: {}\n`);
    expect(install().status).toBe(0);
    const config = await installed();
    for (const target of [path, `${path}/example-user/example-host-2/example-user.gpg`, `${path}/.git/config`]) {
      expect(refusedBy(config, "read", target, home), target).toBeDefined();
    }
    if (store.startsWith("HOME")) expect(refusedBy(config, "read", "~/vaults/pass/a.gpg", home)).toBeDefined();
    expect(refusedBy(config, "read", `${path}-other/a`, home)).toBeUndefined();
  }
});

test("the folders of pass_path and gpg_path from the config file are not locked: the Operator keeps the OS's programs safe", async () => {
  await writeConfig(`pass_path: /opt/local/bin/pass\ngpg_path: ${home}/bin/gpg\nhosts: {}\n`);
  expect(install().status).toBe(0);
  const config = await installed();
  for (const target of ["/opt/local/bin/pass", "/opt/local/bin/new-program", `${home}/bin/gpg`, "~/bin/gpg", "/opt/homebrew/bin/gpg", "/usr/local/bin/pass"]) {
    expect(refusedBy(config, "write", target, home), target).toBeUndefined();
  }
});

test("running it again drops a lock on the Homebrew folders that an earlier version installed", async () => {
  const earlier = {
    policies: {
      rules: [{ id: "ssh-secrets-mcp-read-only", protection: "readOnly", patterns: [{ pattern: "^/opt/homebrew(/|$)", regex: true }] }],
    },
  };
  await mkdir(extensions(), { recursive: true });
  await writeFile(guardrailsFile(), JSON.stringify(earlier));
  expect(install().status).toBe(0);
  const config = await installed();
  expect(refusedBy(config, "write", "/opt/homebrew/bin/gpg", home)).toBeUndefined();
  expect(refusedBy(config, "write", `${home}/.ssh/config`, home)).toBeDefined();
});

test("running it again after a config key changes drops the rule for the old path", async () => {
  await writeConfig("pass_store: /opt/a/store\nhosts: {}\n");
  install();
  await writeConfig("pass_store: /opt/b/store\nhosts: {}\n");
  expect(install().status).toBe(0);
  const config = await installed();
  expect(refusedBy(config, "read", "/opt/a/store/x.gpg", home)).toBeUndefined();
  expect(refusedBy(config, "read", "/opt/b/store/x.gpg", home)).toBeDefined();
});

/** Expects the installer to refuse, saying why, and to leave ~/.pi untouched. */
async function expectRefusal(why: string) {
  const before = await readFile(guardrailsFile(), "utf8").catch(() => undefined);
  const result = install();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Nothing installed.");
  expect(result.stderr).toContain(why);
  expect(await readFile(guardrailsFile(), "utf8").catch(() => undefined)).toBe(before);
  await expect(readFile(join(extensions(), "ssh-secrets-mcp-approvals.ts"))).rejects.toThrow();
}

test("refuses, writing nothing, when the config file is not valid YAML", async () => {
  await writeConfig("pass_store: [unclosed\n");
  await expectRefusal("config.yaml: not valid YAML");
});

test("refuses, writing nothing, when the config file is not a YAML mapping", async () => {
  await writeConfig("- example-host-2\n");
  await expectRefusal("config.yaml: the file must be a YAML mapping. Fix the file and run this again.\n");
});

test("refuses, writing nothing, when pass_store, pass_path or gpg_path is not an absolute path", async () => {
  await writeConfig("gpg_path: bin/gpg\nhosts: {}\n");
  await expectRefusal("config.yaml: gpg_path: must be an absolute path. Fix the file and run this again.");
});

test.each([
  ["a top-level key", "hosts: {}\npass_stor: /x\n", "config.yaml: pass_stor: unknown field. Fix the file and run this again."],
  ["a field in a Host entry", "hosts:\n  example-host-2: { sudo: true, sudo_user: x }\n", "config.yaml: hosts.example-host-2.sudo_user: unknown field."],
])("refuses, writing nothing, when the config file has %s the MCP server does not know", async (_, yaml, named) => {
  await writeGuardrails({ enabled: false });
  await writeConfig(yaml);
  await expectRefusal(named);
  await expect(readFile(`${guardrailsFile()}.bak`, "utf8")).rejects.toThrow();
});

test("a config file with only keys the MCP server knows installs", async () => {
  await writeConfig("hosts:\n  example-host-2: { sudo: true }\napi: {}\npass_store: /x\npass_path: /y/pass\ngpg_path: /z/gpg\n");
  const result = install();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(refusedBy(await installed(), "read", "/x/a.gpg", home)).toBeDefined();
});

test("refuses, writing nothing, when guardrails.json is not valid JSON", async () => {
  await mkdir(extensions(), { recursive: true });
  await writeFile(guardrailsFile(), "{ not json");
  await expectRefusal("guardrails.json: not valid JSON");
});

test("refuses, writing nothing, when guardrails.json is not a JSON object", async () => {
  await writeGuardrails([]);
  await expectRefusal(`${guardrailsFile()}: not a JSON object. Fix the file and run this again.\n`);
  await expect(readFile(`${guardrailsFile()}.bak`, "utf8")).rejects.toThrow();
});

test("refuses, writing nothing, when guardrails.json has allowed command patterns, which skip the auto-deny patterns", async () => {
  await writeGuardrails({ permissionGate: { allowedPatterns: [{ pattern: "git" }] } });
  await expectRefusal("permissionGate.allowedPatterns");
});

test.skipIf(runsAsRoot)("refuses, writing nothing and without a stack trace, when guardrails.json cannot be read", async () => {
  await writeGuardrails({ enabled: false });
  await chmod(guardrailsFile(), 0o000);
  const result = install();
  await chmod(guardrailsFile(), 0o600);
  expect(result.status).toBe(1);
  expect(result.stderr).toBe(
    `Nothing installed. ${guardrailsFile()}: cannot be read (EACCES). Make it readable by this OS user and run this again.\n`,
  );
  expect(JSON.parse(await readFile(guardrailsFile(), "utf8"))).toEqual({ enabled: false });
  await expect(readFile(`${guardrailsFile()}.bak`, "utf8")).rejects.toThrow();
  await expect(readFile(join(extensions(), "ssh-secrets-mcp-approvals.ts"))).rejects.toThrow();
});

/** The temp files the installer left in the extensions folder. */
const tempFiles = async () => (await readdir(extensions())).filter((name) => name.includes(".tmp-"));

test.skipIf(runsAsRoot)("refuses, without a stack trace, when the extensions folder cannot be written, and leaves guardrails.json as it was", async () => {
  await writeGuardrails({ enabled: false });
  await writeFile(`${guardrailsFile()}.bak`, "{}");
  await chmod(extensions(), 0o555);
  const result = install();
  await chmod(extensions(), 0o755);
  expect(result.status).toBe(1);
  expect(result.stderr).toBe(
    `Nothing installed. ${guardrailsFile()}: cannot be written (EACCES). Make its folder writable by this OS user and run this again.\n`,
  );
  expect(JSON.parse(await readFile(guardrailsFile(), "utf8"))).toEqual({ enabled: false });
  expect(await tempFiles()).toEqual([]);
  await expect(readFile(join(extensions(), "ssh-secrets-mcp-approvals.ts"))).rejects.toThrow();
});

test("when only the approval extension cannot be written, says the guardrails rules are installed without it and the MCP server must not be used in pi", async () => {
  const extension = join(extensions(), "ssh-secrets-mcp-approvals.ts");
  await mkdir(extension, { recursive: true });
  await writeFile(join(extension, "keep"), "x");
  const result = install();
  expect(result.status).toBe(1);
  expect(result.stderr).toBe(
    `Installed the guardrails rules in ${guardrailsFile()}, but not the approval extension. ${extension}: cannot be written (EISDIR). Fix that and run this again. ` +
      "Do not register or use the MCP server in pi until this installer succeeds: without the approval extension, pi does not ask the Operator before the MCP server's tools run. " +
      "An approval extension installed earlier, if any, is still in place, unchanged.\n",
  );
  expect(await installed()).toEqual(await shipped());
  expect(await tempFiles()).toEqual([]);
  expect(await readFile(join(extension, "keep"), "utf8")).toBe("x");
});

test("installs the approval extension with the shipped file's text and permission bits", async () => {
  const copy = await copyRepo(join(home, "repo"));
  const shippedFile = join(copy, "harness", "pi", "ssh-secrets-mcp-approvals.ts");
  await chmod(shippedFile, 0o640);
  const result = install({}, copy);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  const extension = join(extensions(), "ssh-secrets-mcp-approvals.ts");
  expect(await readFile(extension, "utf8")).toBe(await readFile(shippedFile, "utf8"));
  expect((await stat(extension)).mode & 0o777).toBe(0o640);
});

test.each([
  ["guardrails.json is missing", "guardrails.json", undefined, "cannot be read (ENOENT)"],
  ["guardrails.json is not valid JSON", "guardrails.json", "{ not json", "not valid JSON"],
  ["approval extension is missing", "ssh-secrets-mcp-approvals.ts", undefined, "cannot be read (ENOENT)"],
])("refuses, writing nothing and without a stack trace, when the shipped %s, and says how to restore it", async (_, name, text, problem) => {
  const copy = await copyRepo(join(home, "repo"));
  const shippedFile = join(copy, "harness", "pi", name);
  if (text === undefined) await rm(shippedFile);
  else await writeFile(shippedFile, text);
  await writeGuardrails({ enabled: false });
  const result = install({}, copy);
  expect(result.status).toBe(1);
  expect(result.stderr).toBe(
    `Nothing installed. ${shippedFile}: ${problem}. This repository ships that file, so this checkout is incomplete or changed. ` +
      `Restore it with "git -C ${copy} checkout -- harness/pi/${name}" ("git -C ${copy} status" shows what else changed) and run this again.\n`,
  );
  expect(JSON.parse(await readFile(guardrailsFile(), "utf8"))).toEqual({ enabled: false });
  await expect(readFile(`${guardrailsFile()}.bak`, "utf8")).rejects.toThrow();
  await expect(readFile(join(extensions(), "ssh-secrets-mcp-approvals.ts"))).rejects.toThrow();
});
