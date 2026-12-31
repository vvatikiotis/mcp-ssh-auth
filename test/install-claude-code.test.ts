import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema, SchemaIssue } from "effect";
import { afterEach, beforeEach, expect, test } from "vitest";

const repo = join(import.meta.dirname, "..");

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "install-claude-code-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** Runs the installer with a temp HOME, so the real ~/.claude is never touched. */
function install() {
  const script = join(repo, "scripts", "install-claude-code.ts");
  return spawnSync(process.execPath, [script], { encoding: "utf8", env: { ...process.env, HOME: home } });
}

const settingsFile = () => join(home, ".claude", "settings.json");

const Strings = Schema.mutable(Schema.Array(Schema.String));

/** The parts of the settings that the tests read. */
const Settings = Schema.Struct({
  permissions: Schema.Struct({ allow: Strings, ask: Strings, deny: Strings }),
  sandbox: Schema.Struct({
    enabled: Schema.Boolean,
    allowUnsandboxedCommands: Schema.Boolean,
    failIfUnavailable: Schema.Boolean,
    filesystem: Schema.Struct({ denyRead: Strings, denyWrite: Strings }),
  }),
});

/** The installed settings, checked against `Settings`. */
async function installed(): Promise<typeof Settings.Type> {
  const settings: unknown = JSON.parse(await readFile(settingsFile(), "utf8"));
  try {
    Schema.asserts(Settings, settings);
  } catch (error) {
    const issue = error instanceof Error ? error.cause : undefined;
    if (!SchemaIssue.isIssue(issue)) throw error;
    throw new Error(`${settingsFile()}: ${SchemaIssue.makeFormatterDefault()(issue)}`);
  }
  return settings;
}

async function writeConfig(yaml: string) {
  await mkdir(join(home, ".config", "ssh-secrets-mcp"), { recursive: true });
  await writeFile(join(home, ".config", "ssh-secrets-mcp", "config.yaml"), yaml);
}

/** This user's control socket folder, in both spellings: the installer adds them to the shipped sandbox.denyWrite. */
const controlSocketFolders = () => [`/tmp/ssh-secrets-mcp-${process.getuid!()}`, `/private/tmp/ssh-secrets-mcp-${process.getuid!()}`];

test("this user's control socket folder is read-only: for sandboxed commands, and for the file tools in every user's", async () => {
  expect(install().status).toBe(0);
  const after = await installed();
  expect(after.sandbox.filesystem.denyWrite).toEqual(expect.arrayContaining(controlSocketFolders()));
  expect(after.permissions.deny).toEqual(
    expect.arrayContaining(["Edit(//tmp/ssh-secrets-mcp-*/**)", "Edit(//private/tmp/ssh-secrets-mcp-*/**)"]),
  );
});

test("the folders of pass_path and gpg_path in the config file are not locked: the Operator keeps the OS's programs safe", async () => {
  await writeConfig("hosts: {}\npass_path: /opt/tools/pass/bin/pass\ngpg_path: /Users/op/gnupg/bin/gpg\n");
  expect(install().status).toBe(0);
  const after = await installed();
  const all = [...after.permissions.deny, ...after.sandbox.filesystem.denyWrite];
  expect(all.filter((rule) => rule.includes("/opt/tools") || rule.includes("/Users/op/gnupg"))).toEqual([]);
});
