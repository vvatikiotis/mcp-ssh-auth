/**
 * The shipped settings, as the real installers write them for an Operator whose home folder is a temporary one. An
 * installer never runs unless every folder it writes in is temporary. The Operator's config file sets `pass_store`,
 * `pass_path` and `gpg_path`. Keys that the schemas do not name are kept, so that a step can see that one is not set.
 */
import { spawnSync } from "node:child_process";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Schema } from "effect";
import { expect } from "vitest";
import { onLocal } from "../fixture.ts";
import { ACCOUNT_HOME_IS_HOME } from "../main-process.ts";
import { temporaryFolder } from "./example-hosts.ts";
import type { ScenarioWorld } from "./servers.ts";

const Strings = Schema.Array(Schema.String);

const ClaudeCodeSettings = Schema.Struct({
  permissions: Schema.Struct({ allow: Strings, ask: Strings, deny: Strings }),
  sandbox: Schema.Struct({
    enabled: Schema.Boolean,
    allowUnsandboxedCommands: Schema.Boolean,
    failIfUnavailable: Schema.Boolean,
    filesystem: Schema.Struct({ denyRead: Strings, denyWrite: Strings }),
  }),
});

const Patterns = Schema.Array(
  Schema.Struct({ pattern: Schema.String, regex: Schema.Literal(true), description: Schema.optionalKey(Schema.String) }),
);

const GuardrailsSettings = Schema.Struct({
  enabled: Schema.Literal(true),
  features: Schema.Struct({ policies: Schema.Literal(true), permissionGate: Schema.Literal(true) }),
  policies: Schema.Struct({
    rules: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        protection: Schema.Literals(["none", "readOnly", "noAccess"]),
        patterns: Patterns,
        allowedPatterns: Schema.optionalKey(Patterns),
        onlyIfExists: Schema.Literal(false),
        respectCwd: Schema.Literal(false),
      }),
    ),
  }),
  permissionGate: Schema.Struct({ autoDenyPatterns: Patterns }),
});

interface Installed {
  readonly home: string;
  /** What the installer printed. */
  readonly printed: string;
}

export interface InstalledForPi extends Installed {
  /** The folder of pi's extensions, `guardrails.json` included. */
  readonly extensions: string;
  readonly guardrails: typeof GuardrailsSettings.Type;
}

export interface InstalledForClaudeCode extends Installed {
  readonly settings: typeof ClaudeCodeSettings.Type;
}

/** The programs and the `pass` store that the config file of the Operator with this home folder names. */
export const configured = (home: string) => ({
  pass_store: join(home, "vaults", "pass"),
  pass_path: "/opt/sst-tools/pass/bin/pass",
  gpg_path: join(home, "gnupg", "bin", "gpg"),
});

const newHome = async (world: ScenarioWorld) => {
  const home = await temporaryFolder(world, "sst-operator-");
  const file = join(home, ".config", "ssh-secrets-mcp", "config.yaml");
  const lines = Object.entries(configured(home)).map(([key, path]) => `${key}: ${path}\n`);
  await onLocal((fs) => Effect.andThen(fs.makeDirectory(dirname(file), { recursive: true }), fs.writeFileString(file, `hosts: {}\n${lines.join("")}`)));
  return home;
};

const expectTemporary = async (folder: string) => {
  const [temporary, real] = await Promise.all([tmpdir(), userInfo().homedir].map((path) => onLocal((fs) => fs.realPath(path))));
  if (!folder.startsWith(`${temporary}/`) || folder === real || `${real}/`.startsWith(`${folder}/`)) {
    throw new Error(`${folder} is not a temporary folder: no installer runs there`);
  }
};

const runInstaller = async (script: string, home: string, environment: Readonly<Record<string, string>>) => {
  for (const folder of [home, ...Object.values(environment)]) await expectTemporary(folder);
  const file = join(import.meta.dirname, "..", "..", "scripts", script);
  const env = { PATH: "/usr/bin:/bin", HOME: home, ...environment };
  const { status, stdout, stderr } = spawnSync(process.execPath, [...ACCOUNT_HOME_IS_HOME, file], { encoding: "utf8", env, timeout: 30_000 });
  expect(stderr, script).toBe("");
  expect(status, script).toBe(0);
  return stdout;
};

const read = async <A>(file: string, schema: Schema.Schema<A>): Promise<A> => {
  const settings: unknown = JSON.parse(await onLocal((fs) => fs.readFileString(file)));
  Schema.asserts(schema, settings);
  return settings;
};

/** Run the Claude Code installer for a new Operator. */
export const installForClaudeCode = async (world: ScenarioWorld): Promise<InstalledForClaudeCode> => {
  const home = await newHome(world);
  const printed = await runInstaller("install-claude-code.ts", home, {});
  return { home, printed, settings: await read(join(home, ".claude", "settings.json"), ClaudeCodeSettings) };
};

const installPi = async (home: string, agentDir: string, environment: Readonly<Record<string, string>>): Promise<InstalledForPi> => {
  const printed = await runInstaller("install-pi.ts", home, environment);
  const extensions = join(agentDir, "extensions");
  return { home, printed, extensions, guardrails: await read(join(extensions, "guardrails.json"), GuardrailsSettings) };
};

/** Run the pi installer for a new Operator. */
export const installForPi = async (world: ScenarioWorld): Promise<InstalledForPi> => {
  const home = await newHome(world);
  return installPi(home, join(home, ".pi", "agent"), {});
};

/** Run the pi installer for a new Operator with `PI_CODING_AGENT_DIR` set to the folder that `agentDirOf` gives. */
export const installForPiIn = async (world: ScenarioWorld, agentDirOf: (home: string) => string | Promise<string>): Promise<InstalledForPi> => {
  const home = await newHome(world);
  const agentDir = await agentDirOf(home);
  return installPi(home, agentDir, { PI_CODING_AGENT_DIR: agentDir });
};
