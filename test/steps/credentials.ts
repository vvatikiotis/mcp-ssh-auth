/**
 * Step definitions of `features/credentials.feature`.
 *
 * The Hosts: example-host-2 asks for the password of its entry; example-host-5 is key-only; example-host-6 accepts the
 * key of the `Host *` block; example-host-7 asks for root's password. All four are the Docker sshd. The API profile `app` is on example-host-4, the local test
 * sshd. The fake `pass` prints CREDENTIAL for every entry, so each use of it shows which program was run, and how.
 */
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Effect } from "effect";
import { Given, Then, When } from "quickpickle";
import { expect, vi } from "vitest";
import { connectExampleHost4, GUI_PINENTRY, type TestApi } from "../api-server.ts";
import { type DockerSshd, PWUSER_PASSWORD } from "../docker-sshd.ts";
import { type FakePrograms, type ProgramRun, startFakePrograms } from "../fake-programs.ts";
import { type FailingCode, failingFileSystem } from "../failing-file-system.ts";
import { addPassEntry, type Fixture, type FixtureOptions, onLocal, runsAsRoot, startFixture, textOf } from "../fixture.ts";
import { ACCOUNT_HOME_IS_HOME, MAIN } from "../main-process.ts";
import type { TestSshd } from "../sshd.ts";
import { dockerSshd, localSshd, realPassStore, type ScenarioWorld, testApi } from "./servers.ts";

interface Server {
  readonly f: Fixture;
  readonly docker: DockerSshd;
  readonly local: TestSshd;
  readonly api: TestApi;
}

type Secret = "login password" | "sudo password" | "API profile secret";

interface Read {
  readonly secret: Secret;
  readonly run: ProgramRun;
  readonly outcome: string;
}

interface Reads {
  readonly server: Server;
  readonly gpgFolder: string;
  readonly reads: ReadonlyArray<Read>;
  readonly pass: string;
  readonly gpg: string;
}

interface Call {
  readonly name: string;
  readonly entry: string;
}

interface Tried {
  readonly name: string;
  readonly result: CallToolResult;
}

interface World extends ScenarioWorld {
  programs?: FakePrograms;
  server: Server;
  tried: ReadonlyArray<Tried>;
  triedEntries: ReadonlyArray<Tried & Call>;
  readsBefore: number;
  hosts: string;
  reads: ReadonlyArray<Read>;
  servers: ReadonlyArray<Reads>;
  store: string;
  listed: { readonly withoutEntry: string; readonly withEntry: string };
  searched: ReadonlyArray<string>;
  missing: ReadonlyArray<Tried & { readonly message: string }>;
  entries: ReadonlyArray<{ readonly entry: string; readonly connected: string; readonly runs: ReadonlyArray<ProgramRun> }>;
  listings: ReadonlyArray<Tried & { readonly code: string; readonly store: string }>;
  unreadable: ReadonlyArray<Tried & { readonly code: string; readonly store: string }>;
  privateFolders: ReadonlyArray<ReadonlyArray<string>>;
  changes: ReadonlyArray<{ readonly name: string; readonly make: () => Promise<void> }>;
  calls: ReadonlyArray<Call & { readonly result: Promise<CallToolResult> }>;
  abort: () => void;
  otherGpg2: FakePrograms;
  logBefore: string;
}

const CREDENTIAL = PWUSER_PASSWORD;
const LOGIN_ENTRY = "example-host-2/example-user";
const KEY_ONLY_ENTRY = "example-host-5/keyuser";
const ROOT_ENTRY = "example-host-7/root";
const API_ENTRY = "api/app";
const DEFAULT_FOLDERS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
const LINK_IN_PROGRESS = ".gpg2-0123456789abcdef";

const programsOf = async (world: World): Promise<FakePrograms> => {
  if (world.programs !== undefined) return world.programs;
  const programs = await startFakePrograms();
  world.context.onTestFinished(() => programs.remove());
  await programs.answer(`${CREDENTIAL}\nsecond line\n`, 0);
  world.programs = programs;
  return programs;
};

const startServer = async (world: World, config: string, options: Partial<FixtureOptions>): Promise<Server> => {
  const docker = await dockerSshd(world);
  const [local, api] = await Promise.all([localSshd(), testApi()]);
  api.reset();
  const f = await startFixture({
    config:
      "hosts:\n  example-host-2: { sudo: true }\n  example-host-4: { sudo: false }\n  example-host-5: { sudo: true }\n  example-host-6: { sudo: true }\n  example-host-7: { sudo: false }\n" +
      `${config}api:\n  app:\n    host: example-host-4\n    base_url: http://localhost:${api.port}\n    auth: { type: bearer, entry: ${API_ENTRY} }\n    deny_paths: []\n`,
    sshConfig:
      docker.hostBlock("example-host-2", "example-user") +
      docker.hostBlock("example-host-5", "keyuser", `  IdentityFile ${docker.clientKey}`) +
      docker.hostBlock("example-host-6", "keyuser") +
      docker.hostBlock("example-host-7", "root", "  PubkeyAuthentication no") +
      local.hostBlock("example-host-4") +
      `Host *\n  IdentityFile ${docker.clientKey}\n  IdentitiesOnly yes\n`,
    passEntries: [LOGIN_ENTRY, KEY_ONLY_ENTRY, ROOT_ENTRY],
    gpgAgentConf: GUI_PINENTRY,
    ...options,
  });
  world.context.onTestFinished(() => f.close());
  return { f, docker, local, api };
};

const startWithOwnPrograms = async (world: World, options: Partial<FixtureOptions>) => {
  const programs = await programsOf(world);
  const [pass, gpg] = [await programs.add("own-pass", "pass"), await programs.add("own-gpg", "gpg")];
  const server = await startServer(world, `pass_path: ${pass}\ngpg_path: ${gpg}\n`, options);
  return { server, pass, gpg, programs };
};

const connect = ({ f, docker }: Server, host: string, signal?: AbortSignal) =>
  f.callTool("ssh_connect", { host, address: docker.address }, signal);

const connected = async (server: Server, host: string) => {
  const text = textOf(await connect(server, host));
  expect(text).toMatch(new RegExp(`^Connected to '${host}'`));
  return text;
};

const openWithoutCredential = async (server: Server) => {
  await connected(server, "example-host-5");
  await connectExampleHost4(server.f, server.local);
  await onLocal((fs) => fs.writeFileString(join(server.f.workDir, "upload"), "uploaded"));
};

const SUDO_MARKER = "/tmp/credentials-steps-sudo-ran";

const callsNeedingACredential = (server: Server, signal?: AbortSignal) => {
  const { f } = server;
  const host = "example-host-5";
  return [
    { name: "ssh_connect", entry: LOGIN_ENTRY, call: () => connect(server, "example-host-2", signal) },
    {
      name: "ssh_connect_root",
      entry: ROOT_ENTRY,
      call: () => f.callTool("ssh_connect_root", { host: "example-host-7", address: server.docker.address }, signal),
    },
    {
      name: "ssh_run_sudo",
      entry: KEY_ONLY_ENTRY,
      call: () => f.callTool("ssh_run_sudo", { host, command: `touch ${SUDO_MARKER}` }, signal),
    },
    {
      name: "ssh_put_sudo",
      entry: KEY_ONLY_ENTRY,
      call: () => f.callTool("ssh_put_sudo", { host, local_path: "upload", remote_path: SUDO_MARKER }, signal),
    },
    {
      name: "ssh_get_sudo",
      entry: KEY_ONLY_ENTRY,
      call: () => f.callTool("ssh_get_sudo", { host, remote_path: "/etc/shadow", local_path: "shadow" }, signal),
    },
    { name: "api_get", entry: API_ENTRY, call: () => f.callTool("api_get", { profile: "app", path: "/a" }, signal) },
    {
      name: "api_write",
      entry: API_ENTRY,
      call: () => f.callTool("api_write", { profile: "app", method: "POST", path: "/a", body: "{}" }, signal),
    },
  ];
};

const tryEach = async (server: Server): Promise<(Tried & Call)[]> => {
  const tried: (Tried & Call)[] = [];
  for (const { name, entry, call } of callsNeedingACredential(server)) tried.push({ name, entry, result: await call() });
  return tried;
};

const nothingRanWithSudo = ({ docker }: Server) => {
  expect(docker.exec(`test -e ${SUDO_MARKER} && echo written || echo nothing`)).toBe("nothing\n");
};

const expectFailure = ({ name, result }: Tried, text: string | RegExp) => {
  expect(result.isError, name).toBe(true);
  expect(textOf(result), name).toMatch(text);
};

const onlyOne = <A>(values: ReadonlyArray<A>, what: string): A => {
  const [only, ...others] = values;
  if (only === undefined || others.length > 0) throw new Error(`${what}: ${values.length}, not 1`);
  return only;
};

const readEach = async (programs: FakePrograms, server: Server, beforeRead: () => Promise<void>): Promise<Read[]> => {
  const { f, local, api } = server;
  await connectExampleHost4(f, local);
  const read = async (secret: Secret, use: () => Promise<string>): Promise<Read> => {
    await beforeRead();
    const before = (await programs.runs()).length;
    const outcome = await use();
    return { secret, outcome, run: onlyOne((await programs.runs()).slice(before), `runs for the ${secret} (${outcome})`) };
  };
  return [
    await read("login password", async () => connected(server, "example-host-2")),
    await read("sudo password", async () => textOf(await f.callTool("ssh_run_sudo", { host: "example-host-2", command: "id -u" }))),
    await read("API profile secret", async () => {
      await f.callTool("api_get", { profile: "app", path: "/a" });
      return api.seen.at(-1)?.headers.authorization ?? "nothing sent";
    }),
  ];
};

const unchanged = () => Promise.resolve();

const gpgFolderOf = (f: Fixture) => join(f.socketDir, "gpg");

const readWith = async (world: World, config: string, options: Partial<FixtureOptions>, chosen: { pass: string; gpg: string }): Promise<Reads> => {
  const programs = await programsOf(world);
  const server = await startServer(world, config, options);
  const reads = await readEach(programs, server, unchanged);
  return { server, gpgFolder: gpgFolderOf(server.f), reads, ...chosen };
};

const link = (name: string, target: string) => `${name} -> ${target}`;

const linksTo = (gpg: string) => [link("gpg", gpg), link("gpg2", gpg)];

const changeAsAnotherProcess = (gpgFolder: string) =>
  onLocal((fs) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(join(gpgFolder, "folder"), { recursive: true });
      yield* fs.writeFileString(join(gpgFolder, "folder", "head"), "#!/bin/sh\n", { mode: 0o755 });
      yield* fs.writeFileString(join(gpgFolder, "getopt"), "#!/bin/sh\n", { mode: 0o755 });
      for (const name of ["gpg", "gpg2", LINK_IN_PROGRESS]) {
        yield* fs.remove(join(gpgFolder, name), { force: true });
        yield* fs.symlink("/bin/sh", join(gpgFolder, name));
      }
    }),
  );

Given(
  /^the MCP server reads a Credential \(an SSH password, a sudo password or an API profile secret\)$/,
  async (world: World) => {
    const programs = await programsOf(world);
    await programs.answer(`${CREDENTIAL}\r\nsecond line\n`, 0);
    const own = { pass: await programs.add("own-pass", "pass"), gpg: await programs.add("own-gpg", "gpg") };
    await programs.add("own-gpg", "pass");
    const found = { pass: await programs.add("found", "pass"), gpg: await programs.add("found", "gpg") };
    const searchFolders = [join(programs.dir, "found"), "/usr/bin"];
    world.servers = [
      await readWith(world, `pass_path: ${own.pass}\ngpg_path: ${own.gpg}\n`, {}, own),
      await readWith(world, "", { searchFolders }, found),
    ];
  },
);

Then(
  /^it reads it from the `pass` store with the `pass` CLI, called by absolute path with a fixed `PATH`: first a private folder of the MCP server .*, then the folder of `gpg_path`, then the folder of `pass_path` \(each if set\), then the folders of `id-credentials-search-folders`, in their order$/,
  (world: World) => {
    const [bothSet, neitherSet] = world.servers;
    if (bothSet === undefined || neitherSet === undefined) throw new Error("two servers read");
    const paths = [
      { ...bothSet, path: [bothSet.gpgFolder, dirname(bothSet.gpg), dirname(bothSet.pass), ...DEFAULT_FOLDERS] },
      { ...neitherSet, path: [neitherSet.gpgFolder, dirname(neitherSet.pass), "/usr/bin"] },
    ];
    for (const { reads, pass, path, server } of paths) {
      expect(reads.map(({ run }) => run.args)).toEqual([`show -- ${LOGIN_ENTRY}`, `show -- ${LOGIN_ENTRY}`, `show -- ${API_ENTRY}`]);
      for (const { secret, run } of reads) {
        expect(run.calledAs, secret).toBe(pass);
        expect(run.env["PATH"]?.split(":"), secret).toEqual(path);
        expect(run.env["PASSWORD_STORE_DIR"], secret).toBe(server.f.passStore);
      }
    }
  },
);

Then(/^only the first line of the entry is used, without one trailing `\\r`$/, (world: World) => {
  for (const { reads, server } of world.servers) {
    expect(reads.map(({ outcome }) => outcome)).toEqual([
      `Connected to 'example-host-2' as example-user (address ${server.docker.address}; login: password from pass entry ${LOGIN_ENTRY}).`,
      "0\n[exit 0]",
      `Bearer ${CREDENTIAL}`,
    ]);
  }
});

Given("the MCP server reads a Credential", async (world: World) => {
  const { server, pass, gpg, programs } = await startWithOwnPrograms(world, {});
  const gpgFolder = gpgFolderOf(server.f);
  world.reads = await readEach(programs, server, () => changeAsAnotherProcess(gpgFolder));
  world.servers = [{ server, gpgFolder, reads: world.reads, pass, gpg }];
});

Given("the Credential is the login password", (world: World) => {
  world.reads = world.reads.filter(({ secret }) => secret === "login password");
});

Then(
  "the askpass helper that ssh runs also reads it with `pass`, not by decrypting with `gpg` itself",
  async (world: World) => {
    const { run } = onlyOne(world.reads, "reads of the login password");
    const { pass } = onlyOne(world.servers, "servers");
    expect(run).toMatchObject({ calledAs: pass, args: `show -- ${LOGIN_ENTRY}` });
    const runs = (await world.programs?.runs()) ?? [];
    expect(runs.filter(({ calledAs }) => calledAs !== pass)).toEqual([]);
  },
);

Given("the config file does not set `pass_store`", async (world: World) => {
  const home = await onLocal((fs) => fs.makeTempDirectory({ prefix: "sst-home-" }));
  world.context.onTestFinished(() => onLocal((fs) => fs.remove(home, { recursive: true, force: true })));
  await onLocal((fs) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(join(home, ".config", "ssh-secrets-mcp"), { recursive: true });
      yield* fs.makeDirectory(join(home, ".ssh"));
      yield* fs.writeFileString(join(home, ".config", "ssh-secrets-mcp", "config.yaml"), "hosts:\n  example-host-2: { sudo: true }\n");
      yield* fs.writeFileString(join(home, ".ssh", "config"), "Host example-host-2\n  HostName 192.0.2.10\n  User example-user\n");
    }),
  );
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [...ACCOUNT_HOME_IS_HOME, MAIN], env: { HOME: home } }));
  world.context.onTestFinished(() => client.close());
  const hosts = async () => JSON.stringify(await client.callTool({ name: "ssh_hosts", arguments: {} }));
  const withoutEntry = await hosts();
  await addPassEntry(join(home, ".password-store"), LOGIN_ENTRY);
  world.listed = { withoutEntry, withEntry: await hosts() };
});

Then("the `pass` store is `~\\/.password-store`", (world: World) => {
  expect(world.listed.withoutEntry).toMatch(/No pass entry named example-host-2\/example-user/);
  expect(world.listed.withEntry).toMatch(/keys then password/);
});

Given(/^the config file sets the optional key `pass_store` to a folder \(an absolute path\)$/, async (world: World) => {
  const programs = await programsOf(world);
  const pass = await programs.add("own-pass", "pass");
  const gpg = await programs.add("own-gpg", "gpg");
  world.store = join(programs.dir, "store");
  await addPassEntry(world.store, `elsewhere/${LOGIN_ENTRY}`);
  const config = `pass_store: ${world.store}\npass_path: ${pass}\ngpg_path: ${gpg}\n`;
  const inTheDefaultStore = { passEntries: ["default/example-host-6/keyuser"] };
  const read = await readWith(world, config, inTheDefaultStore, { pass, gpg });
  world.servers = [read];
  world.hosts = textOf(await read.server.f.callTool("ssh_hosts"));
});

Then("the `pass` store is that folder", (world: World) => {
  const { reads } = onlyOne(world.servers, "servers");
  const entry = `show -- elsewhere/${LOGIN_ENTRY}`;
  expect(reads.map(({ run }) => run.args)).toEqual([entry, entry, `show -- ${API_ENTRY}`]);
  for (const { secret, run } of reads) expect(run.env["PASSWORD_STORE_DIR"], secret).toBe(world.store);
  expect(world.hosts).not.toMatch(/No pass entry named example-host-2\/example-user/);
  expect(world.hosts).toMatch(/No pass entry named example-host-6\/keyuser/);
});

const FROM_THE_HARNESS = "/nonexistent/from-the-harness";

Given("the MCP server runs `pass`", async (world: World) => {
  world.context.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  for (const name of ["GNUPGHOME", "GPG_AGENT_INFO", "PASSWORD_STORE_DIR", "PASSWORD_STORE_GPG_OPTS", "SOMETHING_ELSE"]) {
    vi.stubEnv(name, FROM_THE_HARNESS);
  }
  const { server, pass, gpg, programs } = await startWithOwnPrograms(world, {});
  const reads = await readEach(programs, server, unchanged);
  world.servers = [{ server, gpgFolder: gpgFolderOf(server.f), reads, pass, gpg }];
});

Then(
  /^`pass` runs with only `HOME`, the fixed `PATH` and `PASSWORD_STORE_DIR` \(the `pass` store\) in its environment$/,
  (world: World) => {
    const { server, reads, gpgFolder, gpg, pass } = onlyOne(world.servers, "servers");
    const path = [gpgFolder, dirname(gpg), dirname(pass), ...DEFAULT_FOLDERS].join(":");
    for (const { secret, run } of reads) {
      expect(run.env, secret).toEqual({ HOME: server.f.home, PATH: path, PASSWORD_STORE_DIR: server.f.passStore });
    }
  },
);

Then("nothing else from the harness's environment reaches it, so gpg always uses `~\\/.gnupg`", (world: World) => {
  const { server, reads } = onlyOne(world.servers, "servers");
  for (const { secret, run } of reads) {
    expect(Object.values(run.env), secret).not.toContain(FROM_THE_HARNESS);
    expect(run.env["GNUPGHOME"], secret).toBeUndefined();
    expect(run.env["HOME"], secret).toBe(server.f.home);
  }
});

Given(/^gpg-agent uses a terminal pinentry \(`(pinentry-tty)`, `(pinentry-curses)`\)$/, async (world: World, ...pinentries: string[]) => {
  const tried: Tried[] = [];
  for (const pinentry of pinentries.filter((name) => typeof name === "string")) {
    const { server } = await startWithOwnPrograms(world, { gpgAgentConf: `pinentry-program /usr/bin/${pinentry}\n` });
    await openWithoutCredential(server);
    tried.push(...(await tryEach(server)).map(({ name, result }) => ({ name: `${name} with ${pinentry}`, result })));
  }
  world.tried = tried;
});

Then(
  "reading an entry fails at once with an error saying a GUI pinentry is required, rather than waiting for the timeout",
  async (world: World) => {
    expect(world.tried).toHaveLength(14);
    for (const tried of world.tried) {
      expectFailure(tried, /gpg-agent uses a terminal pinentry .* A GUI pinentry is required: set pinentry-program to pinentry-mac in .*\/\.gnupg\/gpg-agent\.conf\./);
    }
    expect(await world.programs?.runs()).toEqual([]);
  },
);

Given("the MCP server looks for `pass` and `gpg`", async (world: World) => {
  await programsOf(world);
});

const OPERATOR_PATH = "operator-path";

Given("the config file does not set `pass_path` or `gpg_path`", async (world: World) => {
  const programs = await programsOf(world);
  await programs.add(OPERATOR_PATH, "pass");
  await programs.add(OPERATOR_PATH, "gpg");
  const pass = await programs.add("second", "pass");
  const gpg = await programs.add("third", "gpg");
  for (const name of ["pass", "gpg"] as const) await programs.add("fourth", name);
  world.context.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv("PATH", [join(programs.dir, OPERATOR_PATH), ...DEFAULT_FOLDERS].join(":"));
  world.searched = ["first", "second", "third", "fourth"].map((folder) => join(programs.dir, folder));
  const ownPass = await programs.add("own-pass", "pass");
  const gpgFound = await onLocal((fs) => Effect.filter(DEFAULT_FOLDERS.map((folder) => join(folder, "gpg")), (path) => fs.exists(path)));
  world.servers = [
    await readWith(world, "", { searchFolders: world.searched }, { pass, gpg }),
    await readWith(world, `pass_path: ${ownPass}\n`, {}, { pass: ownPass, gpg: gpgFound[0] ?? "gpg is not installed" }),
  ];
});

Then(
  /^the MCP server takes the first one found in `([^`]+)`, `([^`]+)`, `([^`]+)`, `([^`]+)`, in that order$/,
  (world: World, ...folders: string[]) => {
    const [inSearchFolders, inDefaultFolders] = world.servers;
    if (inSearchFolders === undefined || inDefaultFolders === undefined) throw new Error("two servers read");
    const listed = folders.filter((folder) => typeof folder === "string");
    const searches = [
      { ...inSearchFolders, searched: world.searched },
      { ...inDefaultFolders, searched: [dirname(inDefaultFolders.pass), ...listed] },
    ];
    for (const { reads, pass, gpg, gpgFolder, searched } of searches) {
      for (const { secret, run } of reads) {
        expect(run.calledAs, secret).toBe(pass);
        expect(run.firstPathFolder, secret).toEqual(linksTo(gpg));
        expect(run.env["PATH"], secret).toBe([gpgFolder, ...searched].join(":"));
      }
    }
  },
);

Then("it never uses the Operator's `PATH`", async (world: World) => {
  const programs = await programsOf(world);
  const runs = await programs.runs();
  expect(runs.filter(({ calledAs }) => calledAs.includes(OPERATOR_PATH))).toEqual([]);
  for (const { env } of runs) expect(env["PATH"]).not.toContain(OPERATOR_PATH);
  const server = await startServer(world, "", { searchFolders: [join(programs.dir, "empty")] });
  await openWithoutCredential(server);
  for (const tried of await tryEach(server)) expectFailure(tried, /pass was not found in/);
});

Given(/^the config file sets the optional key `pass_path` or `gpg_path` \(an absolute path\)$/, async (world: World) => {
  const programs = await programsOf(world);
  const own = { pass: await programs.add("own-pass", "pass"), gpg: await programs.add("own-gpg", "gpg") };
  const found = { pass: await programs.add("found", "pass"), gpg: await programs.add("found", "gpg") };
  const searchFolders = [join(programs.dir, "found")];
  world.servers = [
    await readWith(world, `pass_path: ${own.pass}\n`, { searchFolders }, { pass: own.pass, gpg: found.gpg }),
    await readWith(world, `gpg_path: ${own.gpg}\n`, { searchFolders }, { pass: found.pass, gpg: own.gpg }),
  ];
});

Then("the key replaces the search of `id-credentials-search-folders` for its program", (world: World) => {
  expect(world.servers).toHaveLength(2);
  for (const { reads, pass, gpg } of world.servers) {
    for (const { secret, run } of reads) {
      expect(run.calledAs, secret).toBe(pass);
      expect(run.firstPathFolder, secret).toEqual(linksTo(gpg));
    }
  }
});

Then(
  "the fixed `PATH` starts with a private folder of the MCP server, inside its subfolder of the control socket folder",
  async (world: World) => {
    const programs = await programsOf(world);
    const ownGpg = await programs.add("own-gpg", "gpg");
    const found = { pass: await programs.add("found", "pass"), gpg: await programs.add("found", "gpg") };
    const searchFolders = [join(programs.dir, "found")];
    world.servers = [
      await readWith(world, `gpg_path: ${ownGpg}\n`, { searchFolders }, { pass: found.pass, gpg: ownGpg }),
      await readWith(world, "", { searchFolders }, found),
    ];
    for (const { server, reads } of world.servers) {
      for (const { secret, run } of reads) expect(dirname(run.env["PATH"]?.split(":")[0] ?? ""), secret).toBe(server.f.socketDir);
    }
  },
);

Then(
  /^in that folder `gpg` and `gpg2` both lead to the chosen `gpg` \(`gpg_path`, or else the first one found\)$/,
  (world: World) => {
    expect(world.servers).toHaveLength(2);
    for (const { reads, gpg } of world.servers) {
      for (const { secret, run } of reads) expect(run.firstPathFolder, secret).toEqual(linksTo(gpg));
    }
  },
);

const leadsTo = (entry: string) => entry.split(" -> ")[1];

Then(
  "before the read it deletes anything else in the private folder of `id-credentials-private-gpg-folder`, except a link that another read is making there",
  (world: World) => {
    for (const { secret, run } of world.reads) {
      expect(run.firstPathFolder.map((entry) => entry.split(" -> ")[0]), secret).toEqual([LINK_IN_PROGRESS, "gpg", "gpg2"]);
    }
  },
);

Then("it remakes each link there that leads elsewhere than the chosen `gpg`", (world: World) => {
  const { gpg } = onlyOne(world.servers, "servers");
  expect(world.reads).toHaveLength(3);
  for (const { secret, run } of world.reads) {
    expect(run.firstPathFolder.filter((entry) => !entry.startsWith(LINK_IN_PROGRESS)).map(leadsTo), secret).toEqual([gpg, gpg]);
  }
});

Given("a `gpg2` from another install in a folder on the fixed `PATH`", async (world: World) => {
  const real = await realPassStore();
  real.insert(LOGIN_ENTRY, `${CREDENTIAL}\nsecond line\n`);
  world.otherGpg2 = await programsOf(world);
  const otherInstall = dirname(await world.otherGpg2.add("other-install", "gpg2"));
  const passFolders = [dirname(real.passPath), "/usr/bin", "/bin"];
  const store = `pass_store: ${real.store}\n`;
  const servers = [
    { name: "gpg_path", config: `${store}pass_path: ${real.passPath}\ngpg_path: ${real.gpgPath}\n`, searchFolders: [otherInstall, ...passFolders] },
    { name: "the first gpg found", config: store, searchFolders: [dirname(real.gpgPath), otherInstall, ...passFolders] },
  ];
  const tried: Tried[] = [];
  for (const { name, config, searchFolders } of servers) {
    const server = await startServer(world, config, { searchFolders });
    tried.push({ name: `login with ${name}`, result: await connect(server, "example-host-2") });
    tried.push({ name: `sudo with ${name}`, result: await server.f.callTool("ssh_run_sudo", { host: "example-host-2", command: "id -u" }) });
  }
  world.tried = tried;
});

Then("`pass` still runs the chosen `gpg`", async (world: World) => {
  expect(world.tried).toHaveLength(4);
  for (const { name, result } of world.tried) {
    expect(textOf(result), name).toMatch(name.startsWith("login") ? /login: password from pass entry/ : /^0\n\[exit 0\]$/);
  }
  expect(await world.otherGpg2.runs()).toEqual([]);
});

Given("a file was added to the private folder, or its `gpg2` link was changed, since the last read", async (world: World) => {
  const { server, pass, gpg, programs } = await startWithOwnPrograms(world, {});
  const gpgFolder = gpgFolderOf(server.f);
  const reads = await readEach(programs, server, unchanged);
  world.server = server;
  world.servers = [{ server, gpgFolder, reads, pass, gpg }];
  const relink = (name: string) =>
    onLocal((fs) => Effect.andThen(fs.remove(join(gpgFolder, name), { force: true }), fs.symlink("/bin/sh", join(gpgFolder, name))));
  world.changes = [
    { name: "a file was added", make: () => onLocal((fs) => fs.writeFileString(join(gpgFolder, "getopt"), "#!/bin/sh\n", { mode: 0o755 })) },
    { name: "the gpg2 link was changed", make: () => relink("gpg2") },
    { name: "another read is making a link", make: () => relink(LINK_IN_PROGRESS) },
  ];
});

When("the MCP server next reads a Credential", async (world: World) => {
  const programs = await programsOf(world);
  const privateFolders: ReadonlyArray<string>[] = [];
  for (const { name, make } of world.changes) {
    await make();
    const result = await world.server.f.callTool("ssh_run_sudo", { host: "example-host-2", command: "id -u" });
    expect(textOf(result), name).toBe("0\n[exit 0]");
    privateFolders.push((await programs.runs()).at(-1)?.firstPathFolder ?? []);
  }
  world.privateFolders = privateFolders;
});

Then(
  "the folder again holds only `gpg` and `gpg2`, both leading to the chosen `gpg`, before `pass` runs, and any link that another read is making there",
  (world: World) => {
    const { gpg } = onlyOne(world.servers, "servers");
    expect(world.privateFolders).toEqual([linksTo(gpg), linksTo(gpg), [link(LINK_IN_PROGRESS, "/bin/sh"), ...linksTo(gpg)]]);
  },
);

Given("`pass` or `gpg` is not found", async (world: World) => {
  const programs = await programsOf(world);
  const missing: World["missing"][number][] = [];
  for (const name of ["pass", "gpg"] as const) {
    const searchFolders = [join(programs.dir, `no-${name}`), join(programs.dir, `no-${name}-either`)];
    await programs.add(`no-${name}`, name === "pass" ? "gpg" : "pass");
    const server = await startServer(world, "", { searchFolders });
    await openWithoutCredential(server);
    const message = `${name} was not found in ${searchFolders.join(", ")}. Install it there, or set ${name}_path in the config file.`;
    missing.push(...(await tryEach(server)).map((tried) => ({ ...tried, name: `${tried.name} without ${name}`, message })));
  }
  world.missing = missing;
});

Then("every tool that needs a Credential fails, naming the folders searched", async (world: World) => {
  expect(world.missing).toHaveLength(14);
  for (const { message, ...tried } of world.missing) {
    expect(tried.result.isError, tried.name).toBe(true);
    expect(textOf(tried.result), tried.name).toContain(message);
  }
  expect(await world.programs?.runs()).toEqual([]);
});

Given("an entry whose first line is empty", async (world: World) => {
  const { server, programs } = await startWithOwnPrograms(world, {});
  await programs.answer(`\n${CREDENTIAL}\n`, 0);
  await openWithoutCredential(server);
  world.server = server;
  world.logBefore = server.docker.log();
  world.triedEntries = await tryEach(server);
});

Then("the call fails with an error naming the entry", (world: World) => {
  expect(world.triedEntries).toHaveLength(7);
  for (const tried of world.triedEntries) expectFailure(tried, new RegExp(`pass entry ${tried.entry} has an empty first line`));
});

Then("nothing is sent", (world: World) => {
  const { docker, api } = world.server;
  expect(api.seen).toEqual([]);
  nothingRanWithSudo(world.server);
  expect(docker.log().slice(world.logBefore.length)).not.toMatch(/Failed password/);
});

const NOT_THE_ENTRY = ["other-example-host-2/example-user", "example-host-2/root", "example-host-2/example-user/old"];

Given(
  /^an entry in the `pass` store whose name is `<alias>\/<login-user>` or ends with `\/<alias>\/<login-user>`$/,
  async (world: World) => {
    const entries = [];
    for (const entry of [LOGIN_ENTRY, `example-user/${LOGIN_ENTRY}`]) {
      const { server, programs } = await startWithOwnPrograms(world, { passEntries: [entry, ...NOT_THE_ENTRY] });
      const before = (await programs.runs()).length;
      const text = await connected(server, "example-host-2");
      expect(textOf(await server.f.callTool("ssh_run_sudo", { host: "example-host-2", command: "id -u" }))).toBe("0\n[exit 0]");
      entries.push({ entry, connected: text, runs: (await programs.runs()).slice(before) });
    }
    world.entries = entries;
  },
);

Then(
  /^it is the SSH\/sudo entry of that Host \(for example `([^`]+)` or `([^`]+)`\)$/,
  (world: World, ...examples: string[]) => {
    expect(world.entries.map(({ entry }) => entry)).toEqual(examples.filter((example) => typeof example === "string"));
    for (const { entry, connected: text, runs } of world.entries) {
      expect(text).toContain(`login: password from pass entry ${entry})`);
      expect(runs.map(({ args }) => args)).toEqual([`show -- ${entry}`, `show -- ${entry}`]);
    }
  },
);

const sudoOnExampleHost2 = async ({ f }: Server): Promise<Tried[]> => {
  const host = "example-host-2";
  return [
    { name: "ssh_run_sudo", result: await f.callTool("ssh_run_sudo", { host, command: `touch ${SUDO_MARKER}` }) },
    { name: "ssh_put_sudo", result: await f.callTool("ssh_put_sudo", { host, local_path: "upload", remote_path: SUDO_MARKER }) },
    { name: "ssh_get_sudo", result: await f.callTool("ssh_get_sudo", { host, remote_path: "/etc/shadow", local_path: "shadow" }) },
  ];
};

const tryAfterStoreChange = async (server: Server, change: () => Promise<void>): Promise<Tried[]> => {
  await openWithoutCredential(server);
  await connected(server, "example-host-2");
  await change();
  const sudo = await sudoOnExampleHost2(server);
  await server.f.callTool("ssh_close", { host: "example-host-2" });
  return [...sudo, { name: "ssh_connect", result: await connect(server, "example-host-2") }];
};

Given("two or more SSH\\/sudo entries of a Host, as in `id-credentials-host-entry`", async (world: World) => {
  const { server, programs } = await startWithOwnPrograms(world, {});
  world.server = server;
  world.tried = await tryAfterStoreChange(server, async () => {
    world.readsBefore = (await programs.runs()).length;
    await addPassEntry(server.f.passStore, `work/${LOGIN_ENTRY}`);
  });
});

Then("`ssh_connect` and the sudo tools fail, listing them", async (world: World) => {
  expect(world.tried).toHaveLength(4);
  for (const tried of world.tried) expectFailure(tried, `ambiguous: ${LOGIN_ENTRY}, work/${LOGIN_ENTRY} (`);
  expect(await world.programs?.runs()).toHaveLength(world.readsBefore);
  nothingRanWithSudo(world.server);
});

const expectText = (tried: ReadonlyArray<Tried>, text: string) => {
  expect(tried.length).toBeGreaterThan(0);
  for (const { name, result } of tried) expect(textOf(result), name).toBe(text);
};

Then(
  /^for example-host-2 as example-user, with the entries `example-host-2\/example-user` and `work\/example-host-2\/example-user`, the error of `ssh_connect` is:$/,
  (world: World, error: { toString: () => string }) => {
    expectText(world.tried.filter(({ name }) => name === "ssh_connect"), error.toString());
  },
);

Then("the error of a sudo tool is:", (world: World, error: { toString: () => string }) => {
  expectText(world.tried.filter(({ name }) => name !== "ssh_connect"), error.toString());
});

Given("two or more SSH\\/sudo entries of a key-only Host, as in `id-credentials-host-entry`", async (world: World) => {
  const { server } = await startWithOwnPrograms(world, { passEntries: [KEY_ONLY_ENTRY, `work/${KEY_ONLY_ENTRY}`] });
  world.server = server;
});

Then("`ssh_connect` to it connects as usual", async (world: World) => {
  expect(await connected(world.server, "example-host-5")).toMatch(/login: key-only\)\.$/);
});

const expectNoEntry = async (world: World) => {
  const { server } = world;
  const refused = await connect(server, "example-host-2");
  expectFailure({ name: "ssh_connect to a Host that refuses the keys", result: refused }, /no pass entry <…>\/example-host-2\/example-user exists, so no password was offered/);
  expect(await connected(server, "example-host-6")).toMatch(/login: keys\)\.$/);
  const sudo = await server.f.callTool("ssh_run_sudo", { host: "example-host-6", command: "id -u" });
  expectFailure({ name: "ssh_run_sudo", result: sudo }, /^sudo is unavailable on 'example-host-6': no pass entry/);
  expect(await world.programs?.runs()).toEqual([]);
};

Given("no SSH\\/sudo entry of a Host, as in `id-credentials-host-entry`", async (world: World) => {
  world.server = (await startWithOwnPrograms(world, { passEntries: NOT_THE_ENTRY })).server;
});

Then("login uses keys only, and sudo is unavailable", expectNoEntry);

Given("the `pass` store folder does not exist", async (world: World) => {
  const { server } = await startWithOwnPrograms(world, { passEntries: [] });
  await onLocal((fs) => fs.remove(server.f.passStore, { recursive: true }));
  world.server = server;
});

Then("it holds no entries, as in `id-credentials-host-entry-none`", expectNoEntry);

Given(
  /^the `pass` store folder exists but cannot be read \(for example its permissions refuse it, or a folder inside it cannot be read\)$/,
  async (world: World) => {
    world.context.skip(runsAsRoot, "root can read every folder");
    let failsWith: FailingCode | undefined;
    const fileSystem = failingFileSystem((method, path) => (method === "readDirectory" && path.endsWith("/password-store") ? failsWith : undefined));
    const lock = (folder: string) => {
      world.context.onTestFinished(() => onLocal((fs) => fs.chmod(folder, 0o700)));
      return onLocal((fs) => fs.chmod(folder, 0o000));
    };
    const cases: ReadonlyArray<{ readonly name: string; readonly code: string; readonly make: (store: string) => Promise<void> }> = [
      { name: "its permissions refuse it", code: "EACCES", make: (store) => lock(store) },
      { name: "a folder inside it cannot be read", code: "EACCES", make: (store) => lock(join(store, "example-host-2")) },
      {
        name: "an error without a code",
        code: "no error code",
        make: () => {
          failsWith = "no error code";
          return Promise.resolve();
        },
      },
    ];
    const unreadable: World["unreadable"][number][] = [];
    const listings: World["listings"][number][] = [];
    for (const { name, code, make } of cases) {
      const { server } = await startWithOwnPrograms(world, { fileSystem });
      const { passStore } = server.f;
      const tried = await tryAfterStoreChange(server, () => make(passStore));
      tried.push({ name: "ssh_connect to a Host that accepts the keys", result: await connect(server, "example-host-6") });
      unreadable.push(...tried.map((one) => ({ ...one, name: `${one.name}, ${name}`, code, store: passStore })));
      listings.push({ name, code, store: passStore, result: await server.f.callTool("ssh_hosts") });
      nothingRanWithSudo(server);
    }
    world.unreadable = unreadable;
    world.listings = listings;
  },
);

Then(
  /^every call that needs a Host's entry fails, naming the `pass` store and the error code \("no error code" when the error has none\)$/,
  (world: World) => {
    expect(world.unreadable).toHaveLength(15);
    for (const { code, store, ...tried } of world.unreadable) expectFailure(tried, `The pass store '${store}' cannot be read (${code})`);
  },
);

Then("it never acts as if the store held no entries", (world: World) => {
  for (const { name, result } of world.unreadable) expect(textOf(result), name).not.toMatch(/no pass entry|^Connected to/i);
});

Then("`ssh_hosts` does not fail, and reports it as `id-hosts-store-unreadable` says", (world: World) => {
  expect(world.listings).toHaveLength(3);
  for (const { name, result, code, store } of world.listings) {
    expect(result.isError ?? false, name).toBe(false);
    for (const host of ["example-host-2 as example-user", "example-host-5 as keyuser", "example-host-6 as keyuser"]) {
      const [alias, user] = host.split(" as ");
      const problem = `The pass store '${store}' cannot be read (${code}), so the pass entry of '${alias}' as '${user}' cannot be looked up.`;
      expect(textOf(result), name).toContain(problem);
    }
  }
});

Then(
  "for the entry of `example-host-2` as `example-user`, with the error code `EACCES`, the error of a sudo tool is:",
  (world: World, error: { toString: () => string }) => {
    const sudo = world.unreadable.filter(({ name, code }) => name.includes("_sudo") && code === "EACCES");
    expect(sudo).toHaveLength(6);
    for (const { name, result, store } of sudo) {
      expect(textOf(result), name).toBe(error.toString().replace("/Users/example-user/.password-store", store));
    }
  },
);

const SLOW_READ_S = 300;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const pidsReading = async (world: World) => ((await world.programs?.runs()) ?? []).map(({ pid }) => pid).filter(alive);

const startSlowReads = async (world: World, signal: AbortSignal) => {
  const { server, programs } = await startWithOwnPrograms(world, {});
  await programs.answer(`${CREDENTIAL}\n`, SLOW_READ_S);
  await openWithoutCredential(server);
  world.server = server;
  world.calls = callsNeedingACredential(server, signal).map(({ name, entry, call }) => ({ name, entry, result: call() }));
  for (const { result } of world.calls) result.catch(() => undefined);
};

const NO_FAKE_TIME_PER_POLL = 0;

const everyCallReads = (world: World) =>
  expect.poll(async () => (await pidsReading(world)).length, { interval: NO_FAKE_TIME_PER_POLL, timeout: 20_000 }).toBe(world.calls.length);

const everyReadStops = (world: World) => expect.poll(() => pidsReading(world), { timeout: 10_000 }).toEqual([]);

Given("reading an entry has not finished after {int} s", async (world: World, seconds: number) => {
  await startSlowReads(world, new AbortController().signal);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  world.context.onTestFinished(() => {
    vi.useRealTimers();
  });
  await everyCallReads(world);
  vi.advanceTimersByTime(seconds * 1000 - 1);
  await world.server.f.callTool("ssh_hosts");
  expect(await pidsReading(world), "every read goes on until the last moment").toHaveLength(world.calls.length);
  vi.advanceTimersByTime(1);
  vi.useRealTimers();
});

Then("it times out", async (world: World) => {
  for (const { name, entry, result } of world.calls) {
    expectFailure({ name, result: await result }, new RegExp(`reading pass entry ${entry} timed out after 60 s`, "i"));
  }
  await everyReadStops(world);
});

Given("the MCP server reads an entry", async (world: World) => {
  const controller = new AbortController();
  world.abort = () => controller.abort();
  await startSlowReads(world, controller.signal);
  await everyCallReads(world);
});

When("the tool call is aborted", (world: World) => {
  world.abort();
});

Then("reading the entry is cancelled", async (world: World) => {
  for (const { name, result } of world.calls) await expect(result, name).rejects.toThrow();
  await everyReadStops(world);
});

Given("a tool with its own timeout reads an entry", async (world: World) => {
  const { server, programs } = await startWithOwnPrograms(world, { transferTimeoutMs: 5_000, apiTimeoutMs: 5_000 });
  const { f } = server;
  await openWithoutCredential(server);
  await programs.answer(`${CREDENTIAL}\n`, 12);
  const login = await connect(server, "example-host-2");
  await programs.answer(`${CREDENTIAL}\n`, 6);
  const host = "example-host-2";
  const others = [
    { name: "ssh_run_sudo", call: f.callTool("ssh_run_sudo", { host, command: "id -u", timeout: 5 }) },
    { name: "ssh_put_sudo", call: f.callTool("ssh_put_sudo", { host, local_path: "upload", remote_path: "/root/slow-entry" }) },
    { name: "ssh_get_sudo", call: f.callTool("ssh_get_sudo", { host, remote_path: "/etc/shadow", local_path: "shadow" }) },
    { name: "api_get", call: f.callTool("api_get", { profile: "app", path: "/a" }) },
    { name: "api_write", call: f.callTool("api_write", { profile: "app", method: "POST", path: "/a", body: "{}" }) },
  ];
  world.tried = [
    { name: "ssh_connect", result: login },
    ...(await Promise.all(others.map(async ({ name, call }) => ({ name, result: await call })))),
  ];
});

Then("the time spent reading the entry is never counted in the tool's own timeout", (world: World) => {
  expect(world.tried).toHaveLength(6);
  for (const { name, result } of world.tried) expect(result.isError ?? false, `${name}: ${textOf(result)}`).toBe(false);
});
