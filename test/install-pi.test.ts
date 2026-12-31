import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema, SchemaIssue } from "effect";
import { afterEach, beforeEach, expect, test } from "vitest";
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

/** The parts of guardrails.json that the tests and `refusedBy` read. */
const Installed = Schema.Struct({
  enabled: Schema.Boolean,
  features: Schema.Struct({ policies: Schema.Boolean, permissionGate: Schema.Boolean }),
  policies: Schema.Struct({ rules: Schema.mutable(Schema.Array(Rule)) }),
  permissionGate: Schema.Struct({ autoDenyPatterns: Patterns }),
});

/** The guardrails config in `file`, checked against `Installed`. */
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

test("prints the command that installs guardrails", () => {
  expect(install().stdout).toContain("pi install npm:@aliou/pi-guardrails");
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

