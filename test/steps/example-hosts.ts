/**
 * The MCP server that the steps on Credentials and sudo call, and its Hosts: example-host-2 asks for the password of its
 * entry; example-host-5 is key-only; example-host-6 accepts the key of the `Host *` block; example-host-7 asks for root's
 * password; example-host-8 logs in as toor, whose user id is 0. All five are the Docker sshd. The API profile `app` is on
 * example-host-4, the local test sshd. The fake `pass` prints CREDENTIAL for every entry, so each use of it shows which
 * program was run, and how.
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Effect, Schema } from "effect";
import { expect } from "vitest";
import { outputForAgent } from "../../src/output.ts";
import type { TailBuffer } from "../../src/tail-buffer.ts";
import { connectExampleHost4, GUI_PINENTRY, type TestApi } from "../api-server.ts";
import { type DockerSshd, PWUSER_PASSWORD } from "../docker-sshd.ts";
import { type FailingCode, failingFileSystem } from "../failing-file-system.ts";
import { type FakePrograms, startFakePrograms } from "../fake-programs.ts";
import { type Fixture, type FixtureOptions, onLocal, startFixture, textOf } from "../fixture.ts";
import type { TestSshd } from "../sshd.ts";
import { dockerSshd, localSshd, type ScenarioWorld, testApi } from "./servers.ts";

export interface Server {
  readonly f: Fixture;
  readonly docker: DockerSshd;
  readonly local: TestSshd;
  readonly api: TestApi;
}

export interface Tried {
  readonly name: string;
  readonly result: CallToolResult;
}

/** The text block under a step. */
export interface DocString {
  readonly toString: () => string;
}

/** A world whose fake programs `programsOf` makes at their first use. */
export interface ProgramsWorld extends ScenarioWorld {
  programs?: FakePrograms;
}

export const CREDENTIAL = PWUSER_PASSWORD;
export const LOGIN_ENTRY = "example-host-2/example-user";
export const KEY_ONLY_ENTRY = "example-host-5/keyuser";
export const ROOT_ENTRY = "example-host-7/root";
export const API_ENTRY = "api/app";

/** The API profile `app` on example-host-4, whose Credential is API_ENTRY. */
export const apiProfile = (port: number) =>
  `  app:\n    host: example-host-4\n    base_url: http://localhost:${port}\n    auth: { type: bearer, entry: ${API_ENTRY} }\n    deny_paths: []\n`;

export interface ServerOptions extends Partial<FixtureOptions> {
  /** The Allowlist's `sudo` of example-host-2, instead of true. */
  readonly sudoOnExampleHost2?: boolean;
  /** More API profiles after `app`, given the port of the test API. */
  readonly moreProfiles?: (port: number) => string;
}

/** `kept`, whose limit is below 0, keeps none of the output, and the text for the agent says that it was cut. */
export const expectNothingKept = (kept: TailBuffer) => {
  kept.push(Buffer.from("out\n"));
  kept.push(Buffer.from("err\n"));
  expect(outputForAgent(kept.text(), kept.truncated)).toBe(
    "[Output truncated: showing the last 0 lines (0 bytes); the MCP server kept only the last 1 MB of the output]\n",
  );
};

export const exists = (path: string) => onLocal((fs) => fs.exists(path));

/** A new temporary folder, removed after the scenario. */
export const temporaryFolder = async (world: ScenarioWorld, prefix: string) => {
  const folder = await onLocal((fs) => Effect.flatMap(fs.makeTempDirectory({ prefix }), fs.realPath));
  world.context.onTestFinished(() => onLocal((fs) => fs.remove(folder, { recursive: true, force: true })));
  return folder;
};

/** Take every permission on the folder `path` away, until the function that it returns has run, or the scenario ends. */
export const lock = async (world: ScenarioWorld, path: string) => {
  const { mode } = await onLocal((fs) => fs.stat(path));
  const unlock = () => onLocal((fs) => fs.chmod(path, mode & 0o777));
  world.context.onTestFinished(unlock);
  await onLocal((fs) => fs.chmod(path, 0o000));
  return unlock;
};

export const programsOf = async (world: ProgramsWorld): Promise<FakePrograms> => {
  if (world.programs !== undefined) return world.programs;
  const programs = await startFakePrograms();
  world.context.onTestFinished(() => programs.remove());
  await programs.answer(`${CREDENTIAL}\nsecond line\n`, 0);
  world.programs = programs;
  return programs;
};

/** How often `pass` ran so far, so how often the MCP server read an entry. */
export const readsSoFar = async (world: ProgramsWorld) => (await (await programsOf(world)).runs()).length;

export const startServer = async (world: ProgramsWorld, config: string, options: ServerOptions): Promise<Server> => {
  const docker = await dockerSshd(world);
  const [local, api] = await Promise.all([localSshd(), testApi()]);
  api.reset();
  const { sudoOnExampleHost2: sudo = true, moreProfiles = () => "", ...fixtureOptions } = options;
  const f = await startFixture({
    config:
      `hosts:\n  example-host-2: { sudo: ${sudo} }\n` +
      "  example-host-4: { sudo: false }\n  example-host-5: { sudo: true }\n  example-host-6: { sudo: true }\n  example-host-7: { sudo: false }\n  example-host-8: { sudo: false }\n" +
      `${config}api:\n${apiProfile(api.port)}${moreProfiles(api.port)}`,
    sshConfig:
      docker.hostBlock("example-host-2", "example-user") +
      docker.hostBlock("example-host-5", "keyuser", `  IdentityFile ${docker.clientKey}`) +
      docker.hostBlock("example-host-6", "keyuser") +
      docker.hostBlock("example-host-7", "root", "  PubkeyAuthentication no") +
      docker.hostBlock("example-host-8", "toor") +
      local.hostBlock("example-host-4") +
      `Host *\n  IdentityFile ${docker.clientKey}\n  IdentitiesOnly yes\n`,
    passEntries: [LOGIN_ENTRY, KEY_ONLY_ENTRY, ROOT_ENTRY],
    gpgAgentConf: GUI_PINENTRY,
    ...fixtureOptions,
  });
  world.context.onTestFinished(() => f.close());
  return { f, docker, local, api };
};

export const startWithOwnPrograms = async (world: ProgramsWorld, options: ServerOptions) => {
  const programs = await programsOf(world);
  const [pass, gpg] = [await programs.add("own-pass", "pass"), await programs.add("own-gpg", "gpg")];
  const server = await startServer(world, `pass_path: ${pass}\ngpg_path: ${gpg}\n`, options);
  return { server, pass, gpg, programs };
};

export const connect = ({ f, docker }: Server, host: string, signal?: AbortSignal) =>
  f.callTool("ssh_connect", { host, address: docker.address }, signal);

export const connected = async (server: Server, host: string) => {
  const text = textOf(await connect(server, host));
  expect(text).toMatch(new RegExp(`^Connected to '${host}'`));
  return text;
};

export const openWithoutCredential = async (server: Server) => {
  await connected(server, "example-host-5");
  await connectExampleHost4(server.f, server.local);
  await onLocal((fs) => fs.writeFileString(join(server.f.workDir, "upload"), "uploaded"));
};

export const SUDO_MARKER = "/srv/written-with-sudo";

export const nothingRanWithSudo = ({ docker }: Server) => {
  expect(docker.exec(`test -e ${SUDO_MARKER} && echo written || echo nothing`)).toBe("nothing\n");
};

export const onlyOne = <A>(values: ReadonlyArray<A>, what: string): A => {
  const [only, ...others] = values;
  if (only === undefined || others.length > 0) throw new Error(`${what}: ${values.length}, not 1`);
  return only;
};

export const expectFailure = ({ name, result }: Tried, text: string | RegExp) => {
  expect(result.isError, name).toBe(true);
  expect(textOf(result), name).toMatch(text);
};

export const expectText = (tried: ReadonlyArray<Tried>, text: string) => {
  expect(tried.length).toBeGreaterThan(0);
  for (const { name, result } of tried) expect(textOf(result), name).toBe(text);
};

export const trySudoTools = async ({ f }: Server): Promise<Tried[]> => {
  const host = "example-host-2";
  return [
    { name: "ssh_run_sudo", result: await f.callTool("ssh_run_sudo", { host, command: `touch ${SUDO_MARKER}` }) },
    { name: "ssh_put_sudo", result: await f.callTool("ssh_put_sudo", { host, local_path: "upload", remote_path: SUDO_MARKER }) },
    { name: "ssh_get_sudo", result: await f.callTool("ssh_get_sudo", { host, remote_path: "/etc/shadow", local_path: "shadow" }) },
  ];
};

export const tryAfterStoreChange = async (server: Server, change: () => Promise<void>): Promise<Tried[]> => {
  await openWithoutCredential(server);
  await connected(server, "example-host-2");
  await change();
  const sudo = await trySudoTools(server);
  await server.f.callTool("ssh_close", { host: "example-host-2" });
  return [...sudo, { name: "ssh_connect", result: await connect(server, "example-host-2") }];
};

interface UnreadableStore {
  readonly name: string;
  readonly code: string;
  readonly make: (store: string) => Promise<void>;
}

/**
 * The ways in which the `pass` store of an MCP server on `fileSystem` cannot be read. It holds LOGIN_ENTRY. After
 * `make` of the last one, no store on `fileSystem` can be read.
 */
export const unreadableStores = (world: ScenarioWorld) => {
  let failsWith: FailingCode | undefined;
  const lockFolder = async (folder: string) => {
    await lock(world, folder);
  };
  const cases: ReadonlyArray<UnreadableStore> = [
    { name: "its permissions refuse it", code: "EACCES", make: lockFolder },
    { name: "a folder inside it cannot be read", code: "EACCES", make: (store) => lockFolder(join(store, dirname(LOGIN_ENTRY))) },
    {
      name: "it is a file",
      code: "ENOTDIR",
      make: (store) => onLocal((fs) => Effect.andThen(fs.remove(store, { recursive: true }), fs.writeFileString(store, ""))),
    },
    {
      name: "an error without a code",
      code: "no error code",
      make: () => {
        failsWith = "no error code";
        return Promise.resolve();
      },
    },
  ];
  return {
    fileSystem: failingFileSystem((method, path) => (method === "readDirectory" && path.endsWith("/password-store") ? failsWith : undefined)),
    cases,
  };
};

/** The process ids of the masters whose control sockets are in the MCP server's subfolder. */
export const mastersIn = ({ socketDir }: Fixture) =>
  spawnSync("pgrep", ["-f", `^ssh: ${socketDir}/.*\\[mux\\]|ControlMaster=yes.*${socketDir}/`], { encoding: "utf8" })
    .stdout.split("\n")
    .filter(Boolean);

/** Call every tool that the MCP server lists, without arguments. */
export const callEveryTool = async (f: Fixture): Promise<Tried[]> => {
  const { tools } = await f.client.listTools();
  const tried: Tried[] = [];
  for (const { name } of tools) tried.push({ name, result: await f.callTool(name) });
  return tried;
};

/** The entries in the text of a result of `ssh_hosts`. */
export const decodeHosts = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))));

/** The entries that `ssh_hosts` lists. */
export const listHosts = async (f: Fixture) => {
  const result = await f.callTool("ssh_hosts");
  expect(result.isError ?? false, textOf(result)).toBe(false);
  return decodeHosts(textOf(result));
};
