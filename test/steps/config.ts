/**
 * Step definitions of `features/config.feature` on the config file itself; those on `~/.ssh/config` and the files it
 * includes are in `config-include.ts`. The Host of the API profiles is the local test sshd.
 *
 * A check of the MCP server that fails without naming a problem is made with JavaScript's own `RegExp.test`: in that
 * scenario it throws on one value, from the start of the MCP server to the last call.
 */
import { generateKeyPairSync } from "node:crypto";
import { dirname, join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Effect } from "effect";
import { Given, Then } from "quickpickle";
import { expect, vi } from "vitest";
import { connectExampleHost4, GUI_PINENTRY, type TestApi } from "../api-server.ts";
import { type Fixture, type FixtureOptions, onLocal, runsAsRoot, startFixture, textOf } from "../fixture.ts";
import { type Account, accountOf, startProcess, type Process } from "./control-sockets.ts";
import {
  apiProfile,
  callEveryTool,
  CREDENTIAL,
  type DocString,
  expectFailure,
  expectText,
  listHosts,
  type ProgramsWorld,
  programsOf,
  readsSoFar,
  type Tried,
} from "./example-hosts.ts";
import { httpsApi, localSshd, type ScenarioWorld, testApi } from "./servers.ts";

interface Problem {
  readonly name: string;
  readonly field?: string;
  readonly problem: string | RegExp;
}

interface BadFile extends Problem {
  readonly config: string | null;
}

/** The fields of an API profile, in YAML; undefined: left out. */
export type Fields = Readonly<Record<string, string | undefined>>;

/** An API profile with one bad field, and what the MCP server says of it. */
export interface BadProfile {
  readonly name: string;
  readonly fields: Fields;
  readonly field: string;
  readonly problem: string;
}

interface Refused extends Tried {
  readonly file: string;
}

interface RefusedProfile extends Refused {
  readonly profileName: string;
  readonly profile: BadProfile;
}

/** The MCP server's tools that call an API. */
export const API_TOOLS = ["api_get", "api_write"] as const;
export type ApiTool = (typeof API_TOOLS)[number];

/** An MCP server, and the API behind its good profiles. */
export interface ApiServer {
  readonly f: Fixture;
  readonly api: TestApi;
}

interface Change {
  readonly name: string;
  readonly make: () => Promise<void>;
  readonly account: Account;
  readonly running: Process;
  readonly whileRunning: ReadonlyArray<Answer>;
  readonly afterRestart: Answer;
}

interface Answer {
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly text: RegExp;
}

/** The world of a scenario on bad API profiles. */
export interface BadProfilesWorld extends ProgramsWorld {
  badProfiles: ReadonlyArray<BadProfile>;
  /** The calls that failed, once a step tried them. */
  refused: ReadonlyArray<Refused>;
}

/** The errors that the step "the error is:" compares with its text. */
export interface ErrorsWorld extends ScenarioWorld {
  /** Each with the config file that it names. */
  errors: ReadonlyArray<{ readonly name: string; readonly file: string; readonly text: string }>;
}

interface World extends BadProfilesWorld, ErrorsWorld {
  changes: ReadonlyArray<Change>;
  badFiles: ReadonlyArray<BadFile>;
  apiSections: ReadonlyArray<string>;
  exampleConfig: string;
  server: ApiServer;
}

const EXAMPLE_CONFIG_FILE = "/Users/example-user/.config/ssh-secrets-mcp/config.yaml";
/** The API profile in the error texts of `features/`. */
export const EXAMPLE_PROFILE = "example-host-2-app";
/** An Allowlist with example-host-4 only. */
export const EXAMPLE_HOST_4 = "hosts:\n  example-host-4: { sudo: false }\n";
const API_PATH = "/a";

/** An MCP server that stops after the scenario. */
export const start = async (world: ScenarioWorld, options: FixtureOptions): Promise<Fixture> => {
  const f = await startFixture(options);
  world.context.onTestFinished(() => f.close());
  return f;
};

const write = (file: string, text: string) => onLocal((fs) => fs.writeFileString(file, text));

/** The `~/.config/ssh-secrets-mcp/` of an account. */
export const configFolderOf = ({ machine }: Account) => join(machine.accountHome, ".config", "ssh-secrets-mcp");

/** Write the config file of `account`, whose `pass` is the fake one. `profiles`: its `api:` section. */
export const writeConfig = async (world: ProgramsWorld, account: Account, hosts: string, profiles: string) => {
  const pass = await (await programsOf(world)).add("own-pass", "pass");
  await write(join(configFolderOf(account), "config.yaml"), `${hosts}pass_path: ${pass}\napi:\n${profiles}`);
};

const startOnHttpsApi = async (world: World, hosts: string) => {
  const [account, { port, ca }] = [await accountOf(world), await httpsApi()];
  const folder = configFolderOf(account);
  const files = { config: join(folder, "config.yaml"), ca: join(folder, "ca.pem") };
  const profile = `  app:\n    host: example-host-4\n    base_url: https://localhost:${port}\n    auth: { type: bearer, entry: api/app }\n    deny_paths: []\n    ca_file: ca.pem\n`;
  await writeConfig(world, account, hosts, profile);
  await write(files.ca, ca);
  return { account, files, running: await startProcess(world, account, []) };
};

Given(
  "the MCP server read `~\\/.config\\/ssh-secrets-mcp\\/config.yaml`, and every `ca_file` it names, at start",
  async (world: World) => {
    const listsHosts = (text: RegExp): Answer => ({ tool: "ssh_hosts", args: {}, text });
    const getsFromApi = (text: RegExp): Answer => ({ tool: "api_get", args: { profile: "app", path: API_PATH }, text });
    const connects: Answer = {
      tool: "ssh_connect",
      args: { host: "example-host-4", address: (await localSshd()).address },
      text: /Connected to 'example-host-4'/,
    };
    const everythingWorks = [listsHosts(/example-host-4/), connects, getsFromApi(/HTTP 200 OK\nsecure ok/)];
    const [config, badConfig, ca] = [
      await startOnHttpsApi(world, EXAMPLE_HOST_4),
      await startOnHttpsApi(world, "hosts:\n  example-host-4: {}\n"),
      await startOnHttpsApi(world, EXAMPLE_HOST_4),
    ];
    world.changes = [
      {
        ...config,
        name: "the config file",
        make: () => write(config.files.config, "hosts: {}\n"),
        whileRunning: everythingWorks,
        afterRestart: listsHosts(/^\[\]$/),
      },
      {
        ...badConfig,
        name: "a bad config file, now good",
        make: () => write(badConfig.files.config, EXAMPLE_HOST_4),
        whileRunning: [listsHosts(/hosts\.example-host-4\.sudo: missing/)],
        afterRestart: listsHosts(/"sudo_allowed": false/),
      },
      {
        ...ca,
        name: "the ca_file",
        make: () => write(ca.files.ca, "not a certificate\n"),
        whileRunning: everythingWorks,
        afterRestart: getsFromApi(/ca\.pem' is not a valid PEM certificate/),
      },
    ];
  },
);

Given("one of them changes while the MCP server runs", async (world: World) => {
  for (const { make } of world.changes) await make();
});

Then("nothing changes until the MCP server restarts", async (world: World) => {
  for (const { name, account, running, whileRunning, afterRestart } of world.changes) {
    for (const { tool, args, text } of whileRunning) expect(await running.call(tool, args), name).toMatch(text);
    const restarted = await startProcess(world, account, []);
    expect(await restarted.call(afterRestart.tool, afterRestart.args), name).toMatch(afterRestart.text);
  }
});

const WITH_FIELD = "<file>: <field>: <problem>. Fix the file and restart the MCP server.";
const WITHOUT_FIELD = "<file>: <problem>. Fix the file and restart the MCP server.";

const expectProblem = ({ file, ...tried }: Refused, { field, problem }: Problem) => {
  const form = field === undefined ? WITHOUT_FIELD : WITH_FIELD.replace("<field>", field);
  const [before = "", after = ""] = form.replace("<file>", file).split("<problem>");
  const text = textOf(tried.result);
  expect(tried.result.isError, tried.name).toBe(true);
  expect(text.slice(0, before.length), tried.name).toBe(before);
  expect(text.slice(-after.length), tried.name).toBe(after);
  const found = text.slice(before.length, -after.length);
  if (typeof problem === "string") expect(found, tried.name).toBe(problem);
  else expect(found, tried.name).toMatch(problem);
};

const errorsOf = (refused: ReadonlyArray<Refused>) => refused.map(({ name, file, result }) => ({ name, file, text: textOf(result) }));

const refusedByEveryTool = async (world: World, name: string, config: string | null): Promise<Refused[]> => {
  const f = await start(world, { config });
  const tried = await callEveryTool(f);
  expect(tried.map((one) => one.name)).toContain("ssh_hosts");
  return tried.map((one) => ({ ...one, name: `${one.name}, ${name}`, file: f.configFile }));
};

const expectBadFiles = async (world: World) => {
  const refused: Refused[] = [];
  expect(world.badFiles.length).toBeGreaterThan(0);
  for (const badFile of world.badFiles) {
    const byEveryTool = await refusedByEveryTool(world, badFile.name, badFile.config);
    for (const one of byEveryTool) expectProblem(one, badFile);
    refused.push(...byEveryTool);
  }
  world.refused = refused;
  world.errors = errorsOf(refused);
};

const HOSTS = "hosts:\n  example-host-2: { sudo: true }\n";

const badPaths = async (world: World): Promise<BadFile[]> => {
  const { dir } = await programsOf(world);
  const [file, loop] = [join(dir, "file"), join(dir, "loop")];
  await onLocal((fs) => Effect.andThen(fs.writeFileString(file, "#!/bin/sh\n", { mode: 0o644 }), fs.symlink(loop, loop)));
  const locked = join(dir, "locked");
  await onLocal((fs) => fs.makeDirectory(locked, { mode: 0o000 }));
  const inLocked = join(locked, "path");
  const refusedByPermissions = (field: string) => (runsAsRoot ? [] : [bad(field, inLocked, `'${inLocked}' cannot be checked (EACCES)`)]);
  const bad = (field: string, path: string, problem: string): BadFile => ({
    name: `${field}: ${path}`,
    config: `${HOSTS}${field}: ${path}\n`,
    field,
    problem,
  });
  const missing = join(dir, "missing");
  const programs = ["pass_path", "gpg_path"].flatMap((field) => [
    bad(field, "bin/program", "must be an absolute path"),
    bad(field, missing, `'${missing}' does not exist`),
    bad(field, loop, `'${loop}' cannot be checked (ELOOP)`),
    ...refusedByPermissions(field),
    bad(field, file, `'${file}' is not an executable file`),
    bad(field, dir, `'${dir}' is not an executable file`),
  ]);
  return [
    bad("pass_store", "store", "must be an absolute path"),
    bad("pass_store", "5", "must be an absolute path"),
    bad("pass_store", missing, `'${missing}' does not exist or is not a folder`),
    bad("pass_store", file, `'${file}' does not exist or is not a folder`),
    bad("pass_store", loop, `'${loop}' cannot be checked (ELOOP)`),
    ...refusedByPermissions("pass_store"),
    ...programs,
  ];
};

const BAD_FILES: ReadonlyArray<BadFile> = [
  { name: "a missing file", config: null, problem: "the file is missing; create it with a hosts: section (the Allowlist)" },
  { name: "not valid YAML", config: "hosts:\n  example-host-2: { sudo: true\n", problem: /^not valid YAML: .*line 3/ },
  { name: "a key given twice", config: `${HOSTS}  example-host-2: { sudo: false }\n`, problem: /^not valid YAML: / },
  { name: "a file that is a list", config: "- example-host-2\n", problem: "the file must be a YAML mapping" },
  { name: "no hosts: section", config: "api: {}\n", field: "hosts", problem: "missing" },
  { name: "an empty file", config: "", field: "hosts", problem: "missing" },
  { name: "hosts: is a list", config: "hosts: [example-host-2]\n", field: "hosts", problem: "must be a mapping" },
  { name: "an entry that is no mapping", config: "hosts:\n  example-host-2: true\n", field: "hosts.example-host-2", problem: "must be a mapping" },
  {
    name: "a sudo that is no boolean",
    config: "hosts:\n  example-host-2: { sudo: yes please }\n",
    field: "hosts.example-host-2.sudo",
    problem: "must be true or false",
  },
];

Given(
  /^the file is missing, is not valid YAML, its `hosts:` section is bad, or `pass_store`, `pass_path` or `gpg_path` is set but bad \(not absolute, missing, cannot be checked \(see `features\/unreadable\.feature`\), or for `pass_path` and `gpg_path` not executable\)$/,
  async (world: World) => {
    world.badFiles = [...BAD_FILES, ...(await badPaths(world))];
  },
);

Then(
  /^the MCP server still starts, and every tool call fails with one error naming the file, the field \(if any\) and the problem: "([^"]+)", or "([^"]+)" when it names no field$/,
  async (world: World, withField: string, withoutField: string) => {
    expect([withField, withoutField]).toEqual([WITH_FIELD, WITHOUT_FIELD]);
    await expectBadFiles(world);
  },
);

Given(
  "the file is bad, as in `id-config-bad-file`, with more than one problem, the first one found being that `hosts.example-host.sudo` is missing",
  (world: World) => {
    const others =
      "  example-host-3: { sudo: maybe }\npass_store: store\ngpg_path: /nonexistent/gpg\napi:\n  bad-profile: { timeout: 5 }\n";
    const first = { field: "hosts.example-host.sudo", problem: "missing" };
    world.badFiles = [
      { ...first, name: "first in the file", config: `hosts:\n  example-host: {}\n${others}` },
      { ...first, name: "last in the file", config: "gpg_path: /nonexistent/gpg\npass_store: store\nhosts:\n  example-host: {}\n" },
    ];
  },
);

Then("only the first problem found is reported", expectBadFiles);

Then("the error is:", ({ errors }: ErrorsWorld, example: DocString) => {
  expect(errors.length).toBeGreaterThan(0);
  for (const { name, file, text } of errors) expect(text, name).toBe(example.toString().replace(EXAMPLE_CONFIG_FILE, file));
});

Given(
  /^the file has a key the MCP server does not know, at the top level or in a Host entry \(for example a typo such as `([^`]+)`\)$/,
  (world: World, typo: string) => {
    const problem = "unknown field; the known ones are hosts, api, pass_store, pass_path and gpg_path";
    world.badFiles = [
      { name: "a typo of pass_store", config: `${HOSTS}${typo}: /\n`, field: typo, problem },
      { name: "a key beside good ones", config: `${HOSTS}api: {}\ntimeout: 30\n`, field: "timeout", problem },
      {
        name: "a key in a Host entry",
        config: "hosts:\n  example-host-2: { sudo: true, address: 192.0.2.15 }\n",
        field: "hosts.example-host-2.address",
        problem: "unknown field; an Allowlist entry has only sudo",
      },
    ];
  },
);

Then("that is a bad file, as in `id-config-bad-file`; it is never ignored", expectBadFiles);

const BAD_ALIASES = ["-example-host-2", "-oProxyCommand=x", "*example", "example*", "example-host-?", "example[12]", "!example", "a@example-host-2", "example 2", ".example", "a,b", "a/b", "é", ""];

Given(
  /^an Allowlist alias that does not match `([^`]+)` \(it starts with `-`, or holds a wildcard, `@` or a space\)$/,
  (world: World, allowed: string) => {
    expect(BAD_ALIASES.filter((alias) => new RegExp(allowed).test(alias))).toEqual([]);
    world.badFiles = BAD_ALIASES.map((alias) => ({
      name: `the alias '${alias}'`,
      config: `${HOSTS}  "${alias}": { sudo: true }\n`,
      field: `hosts.${alias}`,
      problem: "not a valid Host alias (letters, digits, ., _ and -, not starting with - or .)",
    }));
  },
);

Given("an Allowlist entry without `sudo`", (world: World) => {
  world.badFiles = [
    { name: "an empty entry", config: "hosts:\n  example-host: {}\n", field: "hosts.example-host.sudo", problem: "missing" },
    { name: "beside a good entry", config: `${HOSTS}  example-host: {}\n`, field: "hosts.example-host.sudo", problem: "missing" },
  ];
});

Then("the `hosts:` section is bad", expectBadFiles);

const GOOD_AUTH = "{ type: bearer, entry: api/bad }";
/** What the error says of a field that no API profile has. */
export const UNKNOWN_FIELD = "unknown field; an API profile has host, base_url, auth, deny_paths and ca_file";

const TOKEN_AUTH_FIELDS = "type: client_credentials, token_path: /token, client_id: c, entry: api/bad";

const withoutField = (field: string, problem = "missing"): BadProfile => ({ name: `no ${field}`, fields: { [field]: undefined }, field, problem });

/** A profile whose `auth` is bad at `field`, or as a whole when that is empty. */
export const badAuth = (auth: string, field: string, problem: string): BadProfile => ({
  name: `auth: ${auth}`,
  fields: { auth },
  field: field === "" ? "auth" : `auth.${field}`,
  problem,
});

/** A profile that is bad at `field`. */
export const badField = (field: string, value: string, problem: string): BadProfile => ({
  name: `${field}: ${value}`,
  fields: { [field]: value },
  field,
  problem,
});

/** A profile on an https base URL whose `ca_file` is bad. */
export const badCaFile = (value: string, problem: string): BadProfile => ({
  name: `ca_file: ${value}`,
  fields: { base_url: "https://localhost:8443", ca_file: value },
  field: "ca_file",
  problem,
});

/** How the error on a `ca_file` names its three forms. */
export const THREE_FORMS = "write ca_file as an absolute path, a path starting with ~/, or a path relative to <folder>";
/** What is wrong with a `ca_file` that has no value. */
export const EMPTY_CA_FILE =
  "is empty (YAML reads a bare ~ as empty); write it as an absolute path, a path starting with ~/, or a path relative to <folder>";
/** What is wrong with a `ca_file` outside the config folder. */
export const outside = (path: string) => `'${path}' is outside the folder <folder>, where ca_file must be`;

const AUTHORIZATION: BadProfile = {
  ...badAuth("{ type: header, name: Authorization, entry: api/bad }", "name", "'Authorization' is not allowed for type header"),
  name: EXAMPLE_PROFILE,
};

const WITHOUT_DENY_PATHS = withoutField("deny_paths", "missing (use [] when nothing is blocked)");

const BAD_PROFILES: ReadonlyArray<BadProfile> = [
  AUTHORIZATION,
  badAuth("{ type: magic, entry: api/bad }", "type", "unknown type 'magic'; supported: bearer, header, basic, client_credentials"),
  withoutField("host"),
  withoutField("base_url"),
  withoutField("auth"),
  WITHOUT_DENY_PATHS,
  badAuth("{ entry: api/bad }", "type", "missing"),
  badAuth("{ type: bearer }", "entry", "missing"),
  badAuth("{ type: header, entry: api/bad }", "name", "missing"),
  badAuth("{ type: header, name: X-Key }", "entry", "missing"),
  badAuth("{ type: basic, entry: api/bad }", "user", "missing"),
  badAuth("{ type: basic, user: svc }", "entry", "missing"),
  badAuth("{ type: client_credentials, client_id: c, entry: api/bad }", "token_path", "missing"),
  badAuth("{ type: client_credentials, token_path: /token, entry: api/bad }", "client_id", "missing"),
  badAuth("{ type: client_credentials, token_path: /token, client_id: c }", "entry", "missing"),
  badAuth("bearer", "", "must be a mapping"),
  badAuth('{ type: bearer, entry: "" }', "entry", "must be a non-empty string"),
  badAuth("{ type: bearer, entry: api/bad, name: X-Key }", "name", "not a field of type bearer, which takes entry"),
  badAuth('{ type: header, name: "X API Key", entry: api/bad }', "name", "'X API Key' is not an HTTP header name"),
  badAuth('{ type: basic, user: "svc:reader", entry: api/bad }', "user", "must not contain ':'"),
  badAuth(`{ ${TOKEN_AUTH_FIELDS.replace("/token", "token")} }`, "token_path", "must start with '/'"),
  badAuth(`{ ${TOKEN_AUTH_FIELDS.replace("/token", '"/to ken"')} }`, "token_path", "must not contain a space or control character"),
  badField("host", "[example-host-4]", "must be a non-empty string"),
  badField("host", "example-host-3", "'example-host-3' is not in the Allowlist"),
  badField("base_url", "localhost", "'localhost' is not a valid URL"),
  badField("base_url", "ftp://localhost/", "must be an http or https URL"),
  badField("deny_paths", "/admin", "must be a list of strings"),
  badField("timeout", "5", UNKNOWN_FIELD),
  badField("ca_file", "good.pem", "is only for an https base_url"),
  badField("ca_file", "", EMPTY_CA_FILE),
  badCaFile("", EMPTY_CA_FILE),
  badCaFile("~", EMPTY_CA_FILE),
  badCaFile('""', "must be a non-empty string"),
  badCaFile('"~"', `'~' starts with ~ but not ~/; ${THREE_FORMS}`),
  badCaFile("~other/ca.pem", `'~other/ca.pem' starts with ~ but not ~/; ${THREE_FORMS}`),
  badCaFile("/nonexistent/ca.pem", outside("/nonexistent/ca.pem")),
  badCaFile("../ca.pem", outside("<parent>/ca.pem")),
  badCaFile("~/ca.pem", outside("<home>/ca.pem")),
  badCaFile("link.pem", outside("<folder>/link.pem")),
  badCaFile("gone.pem", "'<folder>/gone.pem' does not exist"),
  badCaFile("junk.pem/gone.pem", "'<folder>/junk.pem/gone.pem' does not exist"),
  badCaFile("loop.pem", "'<folder>/loop.pem' cannot be read (ELOOP)"),
  ...(runsAsRoot ? [] : [badCaFile("locked.pem", "'<folder>/locked.pem' cannot be read (EACCES)")]),
  badCaFile("certs", "'<folder>/certs' cannot be read (EISDIR)"),
  badCaFile("junk.pem", "'<folder>/junk.pem' is not a valid PEM certificate"),
  badCaFile("key.pem", "'<folder>/key.pem' is not a valid PEM certificate"),
  badCaFile("broken.pem", "'<folder>/broken.pem' is not a valid PEM certificate"),
];

const makeCaFiles = async (folder: string) => {
  const { ca } = await httpsApi();
  const key = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  await onLocal((fs) =>
    Effect.gen(function* () {
      const writeIn = (name: string, text: string) => fs.writeFileString(join(folder, name), text);
      yield* writeIn("good.pem", ca);
      yield* writeIn("../outside.pem", ca);
      yield* fs.symlink("../outside.pem", join(folder, "link.pem"));
      yield* fs.symlink("..", join(folder, "linked-folder"));
      yield* fs.symlink("loop.pem", join(folder, "loop.pem"));
      yield* fs.makeDirectory(join(folder, "certs"));
      yield* writeIn("junk.pem", "just some text\n");
      yield* writeIn("key.pem", key);
      yield* writeIn("broken.pem", "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n");
      yield* writeIn("locked.pem", ca);
      yield* fs.chmod(join(folder, "locked.pem"), 0o000);
    }),
  );
};

/** The API profile `name` in the config file. */
export const profileText = (name: string, fields: Fields) => {
  const lines = Object.entries(fields).flatMap(([field, value]) => (value === undefined ? [] : [`    ${field}: ${value}\n`]));
  return `  ${name}:\n${lines.join("")}`;
};

/** An MCP server whose Hosts example-host-2 and example-host-4 are the local test sshd. `config`: its `api:` section. */
export const startWithApi = async (world: ProgramsWorld, config: string, options: Partial<FixtureOptions> = {}): Promise<ApiServer> => {
  const [sshd, api] = [await localSshd(), await testApi()];
  const pass = await (await programsOf(world)).add("own-pass", "pass");
  api.reset();
  const f = await start(world, {
    config: `${EXAMPLE_HOST_4}  example-host-2: { sudo: true }\npass_path: ${pass}\n${config}`,
    sshConfig: sshd.hostBlock("example-host-2") + sshd.hostBlock("example-host-4"),
    gpgAgentConf: GUI_PINENTRY,
    ...options,
  });
  return { f, api };
};

/** The arguments of a call of `tool` on `profile`: a `GET` or a `POST` of API_PATH. */
export const apiArguments = (tool: ApiTool, profile: string): Record<string, unknown> => ({
  profile,
  path: API_PATH,
  ...(tool === "api_write" ? { method: "POST", body: "{}" } : {}),
});

/** Call `tool` on `profile`. */
export const callApi = async (f: Fixture, tool: ApiTool, profile: string): Promise<Tried> => ({
  name: `${tool} on ${profile}`,
  result: await f.callTool(tool, apiArguments(tool, profile)),
});

/** Call `api_get`, then `api_write`, on `profile`. */
export const callsOn = async (f: Fixture, profile: string): Promise<Tried[]> => [
  await callApi(f, "api_get", profile),
  await callApi(f, "api_write", profile),
];

const expectSshToolsWork = async ({ f }: ApiServer) => {
  const host = "example-host-4";
  expect(await listHosts(f)).toContainEqual(expect.objectContaining({ host, connection_open: false }));
  await connectExampleHost4(f, await localSshd());
  expect(textOf(await f.callTool("ssh_run", { host, command: "echo hi" }))).toBe("hi\n[exit 0]");
  expect(textOf(await f.callTool("ssh_close", { host }))).toMatch(/^Closed/);
};

const nameIn = ({ name }: BadProfile, i: number) => (name === EXAMPLE_PROFILE ? name : `bad-${i}`);

const refusedProfileCalls = async (world: BadProfilesWorld, bad: ReadonlyArray<BadProfile>): Promise<RefusedProfile[]> => {
  const { port } = await testApi();
  const good = { host: "example-host-4", base_url: `http://localhost:${port}`, auth: GOOD_AUTH, deny_paths: "[]" };
  const profiles = bad.map((profile, i) => profileText(nameIn(profile, i), { ...good, ...profile.fields }));
  const server = await startWithApi(world, `api:\n${profiles.join("")}${apiProfile(port)}`, {
    beforeStart: ({ configDir }) => makeCaFiles(configDir),
  });
  const { f, api } = server;
  await connectExampleHost4(f, await localSshd());
  const reads = await readsSoFar(world);
  const refused: RefusedProfile[] = [];
  for (const [i, profile] of bad.entries()) {
    const profileName = nameIn(profile, i);
    for (const tried of await callsOn(f, profileName)) refused.push({ ...tried, file: f.configFile, profileName, profile });
  }
  expect(api.seen).toEqual([]);
  expect(await readsSoFar(world)).toBe(reads);

  for (const { name, result } of await callsOn(f, "app")) expect(textOf(result), name).toBe("HTTP 200 OK\nok");
  await f.callTool("ssh_close", { host: "example-host-4" });
  await expectSshToolsWork(server);
  return refused;
};

/** Every call on each of the world's `badProfiles` fails and sends nothing, and the rest works as usual. */
export const expectBadProfiles = async (world: BadProfilesWorld) => {
  expect(world.badProfiles.length).toBeGreaterThan(0);
  const refused = await refusedProfileCalls(world, world.badProfiles);
  for (const { profile, profileName, file, name, result } of refused) {
    const folder = dirname(file);
    const problem = profile.problem
      .replaceAll("<folder>", folder)
      .replace("<parent>", dirname(folder))
      .replace("<home>", dirname(dirname(folder)));
    expect(result.isError, `${name}, ${profile.name}`).toBe(true);
    expect(textOf(result), profile.name).toBe(
      `API profile '${profileName}' is not usable: ${file}: api.${profileName}.${profile.field}: ${problem}. Fix the file and restart the MCP server.`,
    );
  }
  world.refused = refused;
};

Given(
  /^the `hosts:` section is good but an API profile is bad \(an unknown `auth\.type`, a missing or wrong field, a `host` not in the Allowlist, a `ca_file` on an `http` base URL, or a `ca_file` that is empty, written in none of the forms in `features\/api\.feature`, outside `~\/\.config\/ssh-secrets-mcp\/`, missing, unreadable or not a valid PEM certificate\)$/,
  (world: World) => {
    world.badProfiles = BAD_PROFILES;
  },
);

Then(
  "the SSH tools and the other API profiles work as usual, and every call on that profile fails with an error naming the profile, the field and the problem",
  expectBadProfiles,
);

/** The two calls on EXAMPLE_PROFILE gave this error. */
export const expectExampleProfileError = (world: BadProfilesWorld, error: DocString) => {
  const onExample = world.refused.filter(({ name }) => name.endsWith(` on ${EXAMPLE_PROFILE}`));
  expect(onExample).toHaveLength(2);
  for (const { file, ...tried } of onExample) expectText([tried], error.toString().replaceAll(dirname(EXAMPLE_CONFIG_FILE), dirname(file)));
};

Then("for a `header` profile whose `name` is `Authorization` the error is:", expectExampleProfileError);

Given("an API profile without the `deny_paths` key", (world: World) => {
  world.badProfiles = [WITHOUT_DENY_PATHS];
});

Then("the profile is bad", expectBadProfiles);

Given(/^the `hosts:` section is good but the `api:` section is not a mapping \(for example a list\)$/, (world: World) => {
  world.apiSections = ["\n  - app\n", " app\n", " 5\n", " true\n"];
});

Then("the SSH tools work as usual, and every API call fails with one error naming the file and the field", async (world: World) => {
  const refused: Refused[] = [];
  for (const section of world.apiSections) {
    const server = await startWithApi(world, `api:${section}`);
    await expectSshToolsWork(server);
    for (const tried of await callsOn(server.f, "app")) refused.push({ ...tried, name: `${tried.name}, api:${section}`, file: server.f.configFile });
  }
  for (const one of refused) expectProblem(one, { name: one.name, field: "api", problem: "must be a mapping" });
  world.refused = refused;
  world.errors = errorsOf(refused);
});

const FAILS_THE_CHECK = "X-Fails-The-Check";

const whileACheckThrows = async <A>(use: () => Promise<A>): Promise<A> => {
  const test = vi.spyOn(RegExp.prototype, "test").mockImplementation(function (this: RegExp, value: string) {
    if (value === FAILS_THE_CHECK) throw new Error("a bug in the MCP server");
    return this.exec(value) !== null;
  });
  try {
    return await use();
  } finally {
    test.mockRestore();
  }
};

const NO_PROBLEM_NAMED = "could not be checked. This is a bug in the MCP server, not a problem in the file: report it.";

Given(
  /^a check of the file, or of an API profile, fails without naming a problem \(a bug in the MCP server, not a problem in the file\)$/,
  async (world: World) => {
    const auth = `{ type: header, name: "${FAILS_THE_CHECK}", entry: api/bad }`;
    const profile = { ...badAuth(auth, "", NO_PROBLEM_NAMED), name: EXAMPLE_PROFILE };
    world.refused = await whileACheckThrows(async () => [
      ...(await refusedByEveryTool(world, "the file", `hosts:\n  "${FAILS_THE_CHECK}": { sudo: true }\n`)),
      ...(await refusedProfileCalls(world, [profile])),
    ]);
  },
);

Then(
  /^the calls fail as for a bad file \(`id-config-bad-file`\), or a bad profile \(`id-config-bad-profile`\), but the error names the file and the field \(if any\), says it could not be checked, and says to report the bug rather than to fix the file$/,
  (world: World) => {
    const onProfile = world.refused.filter(({ name }) => name.endsWith(EXAMPLE_PROFILE));
    const onFile = world.refused.filter((one) => !onProfile.includes(one));
    expect(onProfile).toHaveLength(2);
    expect(onFile.length).toBeGreaterThan(2);
    for (const { file, ...tried } of onFile) expectFailure(tried, new RegExp(`^${file}: ${NO_PROBLEM_NAMED}$`));
    for (const { file, ...tried } of onProfile) {
      expectFailure(tried, new RegExp(`^API profile '${EXAMPLE_PROFILE}' is not usable: ${file}: api.${EXAMPLE_PROFILE}.auth: ${NO_PROBLEM_NAMED}$`));
    }
  },
);

Then("for the `auth` of the API profile `example-host-2-app` the error is:", expectExampleProfileError);

Given("the config file holds:", (world: World, config: DocString) => {
  world.exampleConfig = config.toString();
});

Then(
  "the Allowlist holds `example-host-2`, with sudo allowed, and `example-host`, with sudo not allowed",
  async (world: World) => {
    const block = (host: string) => `Host ${host}\n  HostName 192.0.2.10\n  User example-user\n`;
    const f = await start(world, { config: world.exampleConfig, sshConfig: block("example-host-2") + block("example-host") });
    expect((await listHosts(f)).map(({ host, sudo_allowed }) => ({ host, sudo_allowed }))).toEqual([
      { host: "example-host-2", sudo_allowed: true },
      { host: "example-host", sudo_allowed: false },
    ]);
    const sudoOn = async (host: string) => ({ name: host, result: await f.callTool("ssh_run_sudo", { host, command: "id -u" }) });
    expectFailure(await sudoOn("example-host-2"), /^No Connection to 'example-host-2' is open/);
    expectFailure(await sudoOn("example-host"), /^sudo is not allowed on 'example-host'/);
  },
);

const EXAMPLE_PORT = "localhost:8080";

const startOnExampleConfig = async (world: World): Promise<ApiServer> => {
  const { port } = await testApi();
  expect(world.exampleConfig).toContain(EXAMPLE_PORT);
  return startWithApi(world, world.exampleConfig.replace(EXAMPLE_PORT, `localhost:${port}`));
};

/** Open the Connection to example-host-2, the local test sshd. */
export const connectExampleHost2 = async (f: Fixture) => {
  const { address } = await localSshd();
  expect(textOf(await f.callTool("ssh_connect", { host: "example-host-2", address }))).toMatch(/^Connected to 'example-host-2'/);
};

/** The arguments of each run of `pass` so far. */
export const passRuns = async (world: ProgramsWorld) => (await (await programsOf(world)).runs()).map(({ args }) => args);

Then(
  /^the API profile `([^`]+)` is reached from `example-host-2`, with the base URL `http:\/\/localhost:8080` as seen from that Host, a `bearer` Credential in the `pass` entry `([^`]+)`, and `\/admin\/secrets\/\*\*` blocked$/,
  async (world: World, profile: string, entry: string) => {
    const { f, api } = await startOnExampleConfig(world);
    const get = (path: string): Promise<CallToolResult> => f.callTool("api_get", { profile, path });
    await connectExampleHost4(f, await localSshd());
    expectFailure({ name: "with a Connection to another Host only", result: await get(API_PATH) }, /^No Connection to 'example-host-2' is open/);
    await connectExampleHost2(f);
    for (const path of ["/admin/secrets", "/admin/secrets/a/b"]) {
      expectFailure({ name: path, result: await get(path) }, "is blocked by deny_paths entry '/admin/secrets/**'");
    }
    expect(api.seen).toEqual([]);
    expect(await passRuns(world)).toEqual([]);

    expect(textOf(await get("/admin/users"))).toBe("HTTP 200 OK\nok");
    expect(api.seen).toMatchObject([
      { method: "GET", url: "/admin/users", headers: { host: `localhost:${api.port}`, authorization: `Bearer ${CREDENTIAL}` } },
    ]);
    expect(await passRuns(world)).toEqual([`show -- ${entry}`]);
  },
);

Given("an API profile with `deny_paths: []`", async (world: World) => {
  const { port } = await testApi();
  world.server = await startWithApi(world, `api:\n${apiProfile(port)}`);
  await connectExampleHost4(world.server.f, await localSshd());
});

Then("nothing is blocked", async (world: World) => {
  const { f, api } = world.server;
  const paths = ["/", "/admin", "/admin/secrets/a", "/admin/realms/master/clients/a/client-secret", "/a?b=/admin/secrets"];
  for (const path of paths) {
    expect(textOf(await f.callTool("api_get", { profile: "app", path })), path).toBe("HTTP 200 OK\nok");
    expect(textOf(await f.callTool("api_write", { profile: "app", method: "DELETE", path })), path).toBe("HTTP 200 OK\nok");
  }
  expect(api.seen.map(({ method, url }) => `${method} ${url}`)).toEqual(paths.flatMap((path) => [`GET ${path}`, `DELETE ${path}`]));
});

const TOKEN_PATH = "/realms/master/protocol/openid-connect/token";
const CLIENT_ID = "ssh-secrets-mcp";

Then("the token endpoint is the path `token_path` on the profile's own `base_url`", async (world: World) => {
  const server = await startOnExampleConfig(world);
  const { f, api } = server;
  api.respond = ({ url }, res) => {
    const token = { access_token: "Access-Token-1", token_type: "Bearer", expires_in: 3600 };
    res.end(url === TOKEN_PATH ? JSON.stringify(token) : `client ${CLIENT_ID}`);
  };
  await connectExampleHost2(f);
  const result = await f.callTool("api_get", { profile: "example-host-2-keycloak", path: "/admin/realms" });
  world.server = server;
  world.refused = [{ name: "api_get", result, file: f.configFile }];
  const host = `localhost:${api.port}`;
  expect(api.seen).toMatchObject([
    { method: "POST", url: TOKEN_PATH, headers: { host } },
    { method: "GET", url: "/admin/realms", headers: { host, authorization: "Bearer Access-Token-1" } },
  ]);
});

const clientOf = ({ api }: ApiServer) => {
  const sent = api.seen[0]?.headers.authorization?.replace(/^Basic /, "") ?? "";
  const [id, secret] = Buffer.from(sent, "base64").toString().split(":");
  return { id, secret };
};

Then("the client id is not secret and stays in the config file", (world: World) => {
  expect(world.exampleConfig).toContain(`client_id: ${CLIENT_ID}`);
  expect(clientOf(world.server).id).toBe(CLIENT_ID);
  expectText(world.refused, `HTTP 200 OK\nclient ${CLIENT_ID}`);
});

Then("the client secret is in `pass`", async (world: World) => {
  expect(await passRuns(world)).toEqual(["show -- example-user/example-host-2/api/example-host-2-keycloak"]);
  expect(clientOf(world.server).secret).toBe(new URLSearchParams({ secret: CREDENTIAL }).toString().replace("secret=", ""));
});
