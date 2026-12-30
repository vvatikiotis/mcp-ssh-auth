/**
 * Step definitions of `features/hosts.feature`.
 *
 * The scenarios on a key-only Host start `src/main.ts` as a harness does, on an account of their own
 * (`control-sockets.ts`), so that the files are `~/.ssh/config` and those it includes. Most others start the MCP server in
 * the test process, which lets a step choose the program run as `ssh -G`, the clock and the file system. An open Connection
 * is one to example-host-4, the local test sshd. A Host at 192.0.2.x is never reached.
 *
 * An `ssh -G` that fails is a script that prints lines as ssh prints them, ending with a carriage return.
 */
import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { Effect } from "effect";
import { Given, Then, When } from "quickpickle";
import { expect } from "vitest";
import { shQuote } from "../../src/shell.ts";
import { connectExampleHost4 } from "../api-server.ts";
import { type FailingCode, failingFileSystem } from "../failing-file-system.ts";
import { addPassEntry, type Fixture, isWaiting, onLocal, testClock, textOf } from "../fixture.ts";
import { start } from "./config.ts";
import { configOf, fakeSsh, write } from "./config-include.ts";
import { accountOf, startProcess } from "./control-sockets.ts";
import { expectNoEntry } from "./credentials.ts";
import {
  API_ENTRY,
  connected,
  decodeHosts,
  type DocString,
  exists,
  expectFailure,
  KEY_ONLY_ENTRY,
  listHosts,
  LOGIN_ENTRY,
  mastersIn,
  onlyOne,
  type ProgramsWorld,
  programsOf,
  ROOT_ENTRY,
  type Server,
  startWithOwnPrograms,
  temporaryFolder,
  unreadableStores,
} from "./example-hosts.ts";
import { localSshd } from "./servers.ts";

type Entry = Readonly<Record<string, unknown>>;
type Entries = ReadonlyArray<Entry>;

interface Source {
  readonly hosts: ReadonlyArray<string>;
  readonly store: string;
  readonly list: () => Promise<Entries>;
}

interface Listed extends Pick<Source, "store"> {
  readonly host: string;
  readonly entry: Entry;
}

interface Setup {
  readonly allowlist: ReadonlyArray<string>;
  readonly sshConfig: string;
  readonly files?: Readonly<Record<string, string>>;
  readonly passEntries?: ReadonlyArray<string>;
}

interface AccountServer extends Omit<Source, "hosts"> {
  readonly home: string;
  readonly call: (name: string, args: Record<string, unknown>) => Promise<string>;
}

interface Change {
  readonly name: string;
  readonly before: Entries;
  readonly after: Entries;
}

interface Affected {
  readonly name: string;
  readonly code: string;
  readonly store: string;
  readonly before: Entry;
  readonly after: Entry;
}

interface Unchecked extends Change {
  readonly code: string;
  readonly socket: string;
  readonly callError: string;
}

interface Unresolved {
  readonly name: string;
  readonly value: string;
  readonly entry: Entry;
}

interface Failure {
  readonly name: string;
  readonly start: () => Promise<Fixture>;
  readonly reason: (f: Fixture) => string | RegExp;
}

interface World extends ProgramsWorld {
  sources?: ReadonlyArray<Source>;
  listed: ReadonlyArray<Listed>;
  everyHost: Fixture;
  withSeveralEntries: Fixture;
  account: AccountServer;
  setBy: Readonly<Record<string, string>>;
  noteSays: ReadonlyArray<string | RegExp>;
  followNote: () => Promise<void>;
  server: Server;
  changes: ReadonlyArray<Change>;
  affected: ReadonlyArray<Affected>;
  unchecked: ReadonlyArray<Unchecked>;
  leftOut: ReadonlyArray<ReadonlyArray<string>>;
  unresolved: ReadonlyArray<Unresolved>;
  failures: ReadonlyArray<Failure>;
  reasons: ReadonlyArray<{ readonly name: string; readonly reason: string; readonly expected: string | RegExp }>;
}

const HOST = "example-host-2";
const ME = userInfo().username;
const EXAMPLE_STORE = "/Users/example-user/.password-store";
const KEY = "  IdentityFile ~/.ssh/id_own\n";
const PROBLEM_FIELDS = ["problem", "pass_entry", "pass_entries"];
const EVERY_HOST_KEY = "Host *\n  IdentityFile ~/.ssh/id_every_host\n";

const block = (header: string, address = "192.0.2.10") => `${header}\n  HostName ${address}\n  User example-user\n`;

const EXAMPLE_BLOCK = block(`Host ${HOST}`);

const SUDO_ALLOWED = [HOST, "unresolved"];

const allowlistOf = (hosts: ReadonlyArray<string>) =>
  `hosts:\n${hosts.map((host) => `  ${host}: { sudo: ${SUDO_ALLOWED.includes(host)} }\n`).join("")}`;

const entryOf = (entries: Entries, host: string): Entry => onlyOne(entries.filter((entry) => entry["host"] === host), `entries of ${host}`);

const without = (entry: Entry, ...fields: ReadonlyArray<string>): Entry =>
  Object.fromEntries(Object.entries(entry).filter(([field]) => !fields.includes(field)));

const sourceOf = (f: Fixture, hosts: ReadonlyArray<string>): Source => ({ hosts, store: f.passStore, list: () => listHosts(f) });

/** Start `src/main.ts` as a harness does, on an account of its own with this Allowlist and `~/.ssh/config`. */
export const startOnAccount = async (world: ProgramsWorld, { allowlist, sshConfig, files = {}, passEntries = [] }: Setup): Promise<AccountServer> => {
  const account = await accountOf(world);
  const home = account.machine.accountHome;
  const store = join(home, ".password-store");
  await write(join(home, ".config", "ssh-secrets-mcp", "config.yaml"), allowlistOf(allowlist));
  await write(join(home, ".ssh", "config"), sshConfig.replaceAll("<home>", home));
  for (const [name, text] of Object.entries(files)) await write(isAbsolute(name) ? name : join(home, ".ssh", name), text);
  for (const entry of passEntries) await addPassEntry(store, entry);
  const { call } = await startProcess(world, account, []);
  return { home, store, call, list: async () => decodeHosts(await call("ssh_hosts", {})) };
};

const startWithSsh = (world: World, sshGBin: string) => start(world, { config: allowlistOf([HOST]), sshConfig: EXAMPLE_BLOCK, sshGBin });

const EVERY_HOST = [
  { host: "example-host-4", sudo_allowed: false, login_method: "key-only" },
  { host: HOST, sudo_allowed: true, login_method: "keys then password", login_user: "example-user", address: "192.0.2.10:22", via: "jump@bastion:2200,other" },
  { host: "example-host", sudo_allowed: false, login_method: "keys", login_user: "example-user", address: "192.0.2.11:2222", via: "nc -x proxy %h %p" },
  { host: "example-host-3", sudo_allowed: true, login_method: "keys", login_user: "every-user", address: "example-host-3.example.test:22" },
  { host: "example-host-6", sudo_allowed: false, login_method: "keys", login_user: "example-user", address: "192.0.2.13:22" },
];

const startEveryHost = async (world: World): Promise<Source> => {
  const sshd = await localSshd();
  const f = await start(world, {
    config: `hosts:\n${EVERY_HOST.map(({ host, sudo_allowed }) => `  ${host}: { sudo: ${sudo_allowed} }\n`).join("")}`,
    sshConfig:
      `${block("Host example-host-6", "192.0.2.13")}  ProxyCommand none\n` +
      "Host example-host-3\n  HostName %h.example.test\n  ProxyJump none\n" +
      block("Host not-in-the-allowlist") +
      `${block("Host example-host", "192.0.2.11")}  Port 2222\n  ProxyCommand nc -x proxy %h %p\n` +
      `${block(`Host ${HOST}`)}  ProxyJump jump@bastion:2200,other\n` +
      sshd.hostBlock("example-host-4") +
      "Host *\n  User every-user\n",
    passEntries: [LOGIN_ENTRY],
  });
  await connectExampleHost4(f, sshd);
  world.everyHost = f;
  return sourceOf(f, EVERY_HOST.map(({ host }) => host));
};

When("`ssh_hosts` is called", async (world: World) => {
  const listed: Listed[] = [];
  world.sources ??= [await startEveryHost(world)];
  for (const { hosts, store, list } of world.sources) {
    const entries = await list();
    expect(entries.map((entry) => entry["host"])).toEqual(hosts);
    for (const host of hosts) listed.push({ host, store, entry: entryOf(entries, host) });
  }
  expect(listed.length).toBeGreaterThan(0);
  world.listed = listed;
});

Then(
  /^it returns one entry per Allowlist alias, with the values `ssh -G` reports: the Login user, `address` as `hostname:port`, and `via` \(the `ProxyJump` or `ProxyCommand`, absent when unset or `none`\)$/,
  async (world: World) => {
    const { user, address } = await localSshd();
    const expected = EVERY_HOST.map((host) => (host.host === "example-host-4" ? { ...host, login_user: user, address } : host));
    expect(world.listed.map(({ entry }) => without(entry, "sudo_allowed", "login_method", "login_note", "connection_open"))).toEqual(
      expected.map((host) => without(host, "sudo_allowed", "login_method")),
    );

    const vias: Entry[] = [];
    for (const line of ["proxyjump bastion", "proxyjump none", "proxycommand none"]) {
      const f = await startWithSsh(world, await fakeSsh(world, `/usr/bin/ssh "$@" && echo '${line}'`));
      vias.push({ line, via: onlyOne(await listHosts(f), "Hosts")["via"] });
    }
    expect(vias, "an ssh that reports none").toEqual([{ line: "proxyjump bastion", via: "bastion" }, { line: "proxyjump none" }, { line: "proxycommand none" }]);
  },
);

const openHosts = async (f: Fixture) => (await listHosts(f)).filter((entry) => entry["connection_open"] !== false);

Then(
  /^each entry says whether sudo is allowed \(from the Allowlist\), the login method, and whether a Connection is open$/,
  async (world: World) => {
    expect(world.listed.map(({ entry: { host, sudo_allowed, login_method, connection_open } }) => ({ host, sudo_allowed, login_method, connection_open }))).toEqual(
      EVERY_HOST.map(({ host, sudo_allowed, login_method }) => ({ host, sudo_allowed, login_method, connection_open: host === "example-host-4" })),
    );

    const { everyHost: f } = world;
    const openEntry = { host: "example-host-4", connection_open: true };
    const run = () => f.callTool("ssh_run", { host: "example-host-4", command: "true" });
    process.kill(Number(onlyOne(mastersIn(f), "masters")), "SIGKILL");
    await expect.poll(() => mastersIn(f), { timeout: 10_000 }).toEqual([]);
    expect(await openHosts(f), "its master alone was killed").toMatchObject([openEntry]);
    expectFailure({ name: "the next call", result: await run() }, /^The Connection to 'example-host-4' vanished/);
    expect(await openHosts(f), "the next call found it gone").toEqual([]);

    await connectExampleHost4(f, await localSshd());
    expect(await openHosts(f), "a new Connection").toMatchObject([openEntry]);
    await f.callTool("ssh_close", { host: "example-host-4" });
    expect(await openHosts(f), "after ssh_close").toEqual([]);
  },
);

Given(/^a Host whose own block \(see `features\/connect\.feature`\) sets `IdentityFile`$/, async (world: World) => {
  const outside = join(await temporaryFolder(world, "sst-outside-"), "example-host-3.conf");
  const hosts = [HOST, "example-host-3", "example-host-4", "example-host-5", "example-host-6"];
  const included = `${HOST}.conf`;
  const account = await startOnAccount(world, {
    allowlist: hosts,
    sshConfig:
      `Include <home>/.ssh/conf.d/*.conf\nInclude ${outside}\n` +
      `${block("Host example-host-4")}${KEY}` +
      `${block("Host other example-host-5")}${KEY}` +
      `${block("Match originalhost example-host-6")}${KEY}` +
      EVERY_HOST_KEY,
    files: { [`conf.d/${included}`]: `${block(`Host ${HOST}`)}${KEY}`, [outside]: `${block("Host example-host-3")}${KEY}` },
    passEntries: hosts.filter((host) => host !== "example-host-5").map((host) => `${host}/example-user`),
  });
  world.sources = [{ ...account, hosts }];
  world.setBy = {
    [HOST]: `Host block in ~/.ssh/conf.d/${included} sets`,
    "example-host-3": `Host block in ${outside} sets`,
    "example-host-4": "Host block in ~/.ssh/config sets",
    "example-host-5": "Host block in ~/.ssh/config sets",
    "example-host-6": "Host block in ~/.ssh/config sets",
  };
  world.noteSays = [/^Its own Host block in \S+ sets IdentityFile: password login is off/, /For password login, take IdentityFile out of that block/];
  world.followNote = async () => {
    const files = [join(account.home, ".ssh", "config"), join(account.home, ".ssh", "conf.d", included), outside];
    for (const file of files) {
      const text = await onLocal((fs) => fs.readFileString(file));
      expect(text).toContain(KEY);
      await write(file, text.replaceAll(KEY, ""));
    }
    for (const entry of await account.list()) {
      expect(entry["login_method"], String(entry["host"])).toBe(entry["host"] === "example-host-5" ? "keys" : "keys then password");
    }
  };
});

Then(/^its login method \(`login_method`\) is `(key-only|keys then password)`$/, (world: World, method: string) => {
  const absent = [...PROBLEM_FIELDS, ...(method === "key-only" ? [] : ["login_note"])];
  for (const { host, entry } of world.listed) {
    expect(entry["login_method"], host).toBe(method);
    for (const field of absent) expect(entry, host).not.toHaveProperty(field);
  }
});

Then("a `login_note` says why, and what the Operator changes for password login", async (world: World) => {
  expect(world.noteSays).toHaveLength(2);
  for (const { host, entry } of world.listed) {
    for (const says of world.noteSays) expect(entry["login_note"], host).toMatch(says);
  }
  await world.followNote();
});

const expectNamesFiles = (world: World) => {
  for (const { host, entry } of world.listed) {
    const setBy = world.setBy[host];
    if (setBy === undefined) throw new Error(`no files for ${host}`);
    expect(entry["login_note"], host).toMatch(/^Its own /);
    expect(entry["login_note"], host).toContain(`Its own ${setBy} IdentityFile: `);
  }
};

Then(
  /^the `login_note` names the file that holds the `IdentityFile` line of the Host's own block \(`~\/\.ssh\/config`, or a file it includes; see `features\/config\.feature`\), written with `~\/` for the home folder \(a file outside it by its full path\)$/,
  expectNamesFiles,
);

Then(/^for example-host-2, .*, the `login_note` is:$/, (world: World, note: DocString) => {
  const onHost = world.listed.filter(({ host }) => host === HOST);
  expect(onHost.length).toBeGreaterThan(0);
  for (const { entry, store } of onHost) expect(entry["login_note"]).toBe(note.toString().replace(EXAMPLE_STORE, store));
});

Given("a Host whose own blocks in several files set `IdentityFile`", async (world: World) => {
  const hosts = [HOST, "example-host-3"];
  const account = await startOnAccount(world, {
    allowlist: hosts,
    sshConfig:
      "Include <home>/.ssh/conf.d/first.conf\n" +
      `${block(`Host ${HOST}`)}${KEY}` +
      `${block("Host example-host-3")}${KEY}` +
      `Host *\n  Include <home>/.ssh/conf.d/${HOST}.conf\n`,
    files: {
      "conf.d/first.conf": `Host ${HOST}\n  Port 22\nHost example-host-3\n${KEY}Host other\nHost example-host-3\n${KEY}`,
      [`conf.d/${HOST}.conf`]: `Host ${HOST}\n${KEY}`,
    },
  });
  world.sources = [{ ...account, hosts }];
  world.setBy = {
    [HOST]: `Host blocks in ~/.ssh/config and ~/.ssh/conf.d/${HOST}.conf set`,
    "example-host-3": "Host blocks in ~/.ssh/conf.d/first.conf and ~/.ssh/config set",
  };
});

Then("its `login_note` names every such file", expectNamesFiles);

Given("a Host whose own blocks in three or more files set `IdentityFile`", async (world: World) => {
  const sshd = await localSshd();
  const outside = join(await temporaryFolder(world, "sst-outside-"), "d.conf");
  const refused = { identityFile: sshd.otherKey };
  const setsKey = (...hosts: ReadonlyArray<string>) => hosts.map((host) => `Host ${host}\n  IdentityFile ${sshd.otherKey}\n`).join("");
  const hosts = [HOST, "example-host-3"];
  world.account = await startOnAccount(world, {
    allowlist: hosts,
    sshConfig:
      sshd.hostBlock(HOST, refused) +
      sshd.hostBlock("example-host-3", refused) +
      `Host *\n  Include <home>/.ssh/conf.d/*.conf\n  Include ${outside}\n`,
    files: { "conf.d/b.conf": setsKey(...hosts), "conf.d/c.conf": setsKey(...hosts), [outside]: setsKey("example-host-3") },
  });
  world.sources = [{ ...world.account, hosts }];
  world.setBy = {
    [HOST]: "Host blocks in ~/.ssh/config, ~/.ssh/conf.d/b.conf and ~/.ssh/conf.d/c.conf set",
    "example-host-3": `Host blocks in ~/.ssh/config, ~/.ssh/conf.d/b.conf, ~/.ssh/conf.d/c.conf and ${outside} set`,
  };
});

Then(
  /^the list of files reads `<a>, <b> and <c>`, in both its `login_note` and the error of a refused key-only login \(see `features\/connect\.feature`\)$/,
  async (world: World) => {
    expectNamesFiles(world);
    const { address } = await localSshd();
    for (const [host, setBy] of Object.entries(world.setBy)) {
      const error = await world.account.call("ssh_connect", { host, address });
      expect(error).toContain(`'${host}' is key-only (its ${setBy} IdentityFile): password login is off, and the key was refused.`);
    }
  },
);

Given("a Host that is not key-only and has no `pass` entry", async (world: World) => {
  const { server, programs } = await startWithOwnPrograms(world, {
    passEntries: [KEY_ONLY_ENTRY, "other-example-host-2/example-user", `${HOST}/root`, `${LOGIN_ENTRY}/old`],
  });
  const f = await start(world, { config: allowlistOf([HOST]), sshConfig: EXAMPLE_BLOCK });
  await onLocal((fs) => fs.remove(f.passStore, { recursive: true }));
  const withoutEntry = [HOST, "example-host-6"];
  const listWithoutEntry = async () => {
    const entries = await listHosts(server.f);
    return withoutEntry.map((host) => entryOf(entries, host));
  };
  world.server = server;
  world.sources = [{ hosts: withoutEntry, store: server.f.passStore, list: listWithoutEntry }, sourceOf(f, [HOST])];
  world.noteSays = [/^No pass entry named \S+, or ending with \S+, exists: /, /For password login or sudo, the Operator adds that entry: /];
  world.followNote = async () => {
    const note = String(entryOf(await listWithoutEntry(), HOST)["login_note"]);
    const command = /adds that entry: (.*)\.$/.exec(note)?.[1];
    if (command === undefined) throw new Error(`no command in: ${note}`);
    const pass = await programs.add("operator", "pass");
    const before = (await programs.runs()).length;
    execFileSync("/bin/sh", ["-c", command], { env: { PATH: `${dirname(pass)}:/usr/bin:/bin` } });
    const run = onlyOne((await programs.runs()).slice(before), "runs of the command");
    expect(run.args).toBe(`insert ${LOGIN_ENTRY}`);
    expect(run.env["PASSWORD_STORE_DIR"]).toBe(server.f.passStore);
    await addPassEntry(server.f.passStore, LOGIN_ENTRY);
    expect((await listWithoutEntry()).map((entry) => entry["login_method"])).toEqual(["keys then password", "keys"]);
  };
});

Then(
  /^its login method \(`login_method`\) is `keys`: no password is offered and sudo is unavailable$/,
  async (world: World) => {
    expect(world.listed).toHaveLength(3);
    for (const { host, entry } of world.listed) {
      expect(entry["login_method"], host).toBe("keys");
      for (const field of PROBLEM_FIELDS) expect(entry, host).not.toHaveProperty(field);
    }
    await expectNoEntry(world);
  },
);

Then("the `login_note` gives the `pass insert` command for the missing entry", (world: World) => {
  for (const { host, entry, store } of world.listed) {
    const user = host === HOST ? "example-user" : "keyuser";
    expect(String(entry["login_note"]).split("that entry: ")[1], host).toBe(`PASSWORD_STORE_DIR=${store} pass insert ${host}/${user}.`);
  }
});

const NOT_KEY_ONLY = ["example-host-2", "example-host-3", "example-host-4", "example-host-5"];

Given("a Host that is not key-only and has its `pass` entry", async (world: World) => {
  const account = await startOnAccount(world, {
    allowlist: NOT_KEY_ONLY,
    sshConfig:
      NOT_KEY_ONLY.map((host) => block(`Host ${host}`)).join("") +
      `Host example-host-3*\n${KEY}` +
      `Match originalhost example-host,example-host-4\n${KEY}` +
      `Host other\n${KEY}` +
      EVERY_HOST_KEY,
    passEntries: [LOGIN_ENTRY, `${HOST}/root`, "work/example-host-3/example-user", "team/work/example-host-4/example-user", "example-host-5/example-user"],
  });
  world.sources = [{ ...account, hosts: NOT_KEY_ONLY }];
});

const CANNOT_RESOLVE = "  HostName %Z\n  User example-user\n";
const LOCAL_USER_IN_PATTERN_BLOCK = `Host pattern-user*\n  User ${ME}\n`;

Given(
  /^an Allowlist alias that `ssh -G` cannot resolve, or that has no explicit `User` \(see `id-connect-no-user`\)$/,
  async (world: World) => {
    const others = `${block("Host example-host-3")}${KEY}${block("Host example-host-4", "192.0.2.14")}`;
    const faulty = ["unresolved", HOST, "pattern-user"];
    const f = await start(world, {
      config: allowlistOf(["unresolved", "example-host-3", HOST, "pattern-user", "example-host-4"]),
      sshConfig: others + block("Host *"),
    });
    const onOthers = (entries: Entries) => entries.filter(({ host }) => !faulty.includes(String(host)));
    const before = await listHosts(f);
    expect(before.filter((entry) => "problem" in entry)).toEqual([]);
    await write(configOf(f), `Host unresolved\n${CANNOT_RESOLVE}Host ${HOST} pattern-user\n  HostName 192.0.2.10\n${LOCAL_USER_IN_PATTERN_BLOCK}${others}`);
    const after = await listHosts(f);
    world.listed = faulty.map((host) => ({ host, store: f.passStore, entry: entryOf(after, host) }));
    world.changes = [{ name: "beside faulty aliases", before: onOthers(before), after: onOthers(after) }];
  },
);

Then("its entry says so", (world: World) => {
  const [unresolved, ...withoutUser] = world.listed;
  expect(unresolved && without(unresolved.entry, "problem")).toEqual({ host: "unresolved", sudo_allowed: true, connection_open: false });
  expect(unresolved?.entry["problem"]).toMatch(/^ssh -G cannot resolve 'unresolved': .*unknown key %Z/);
  expect(withoutUser).toHaveLength(2);
  for (const { host, entry } of withoutUser) {
    expect(without(entry, "problem")).toEqual({ host, address: "192.0.2.10:22", sudo_allowed: host === HOST, connection_open: false });
    expect(entry["problem"], host).toMatch(new RegExp(`^~/\\.ssh/config sets no User for '${host}' `));
  }
});

Then("the other entries are still returned", (world: World) => {
  expect(world.changes.length).toBeGreaterThan(0);
  for (const { name, before, after } of world.changes) {
    expect(before.length, name).toBeGreaterThan(0);
    expect(after, name).toEqual(before);
  }
});

Then(/^for example-host-2.*, the `problem` is:$/, (world: World, problem: DocString) => {
  const onHost = world.listed.filter(({ host }) => host === HOST);
  expect(onHost.length).toBeGreaterThan(0);
  for (const { entry } of onHost) expect(entry["problem"]).toBe(problem.toString());
});

const VERSION = "OpenSSH_9.9p2, LibreSSL 3.3.6";
const DEBIAN_VERSION = "OpenSSH_9.2p1 Debian-2+deb12u10, OpenSSL 3.0.22 25 Aug 2026";
const READS_CONFIG = "debug1: Reading configuration data /etc/ssh/ssh_config";
const DEBUG = [READS_CONFIG, "debug2: resolve_canonicalize: hostname 192.0.2.10 is address", "debug3: kex names ok: [curve25519-sha256]"];
const NOTICE = "Pseudo-terminal will not be allocated because stdin is not a terminal.";

/** Error outputs of `ssh -G` that give no reason: each holds only lines that `id-hosts-unresolved-problem` leaves out. */
export const LEFT_OUT: ReadonlyArray<ReadonlyArray<string>> = [
  [],
  [VERSION],
  [DEBIAN_VERSION],
  [VERSION, ...DEBUG.filter((line) => line.startsWith("debug1:"))],
  [VERSION, ...DEBUG, NOTICE],
];

/** A shell command that prints these lines as ssh prints them: on stderr, each ending with a carriage return. */
export const print = (lines: ReadonlyArray<string>) => (lines.length === 0 ? "" : `printf '%s\\r\\n' ${lines.map(shQuote).join(" ")} >&2\n`);

const MIB = 1024 * 1024;
const DEBUG_LINE = "debug3:\n";
const debugLines = (bytes: number) => `yes 'debug3:' | head -c ${bytes} >&2`;

const failureOf = (world: World, name: string, script: string, reason: string): Failure => ({
  name,
  start: async () => startWithSsh(world, await fakeSsh(world, script)),
  reason: () => reason,
});

const realFailure = (world: World, sshConfig: string, reason: Failure["reason"]): Failure => ({
  name: sshConfig,
  start: async () => {
    const f = await start(world, { config: allowlistOf([HOST]) });
    await write(configOf(f), sshConfig.replace("<config>", configOf(f)));
    return f;
  },
  reason,
});

Given("an Allowlist alias that `ssh -G` cannot resolve", (world: World) => {
  const first = "/etc/ssh/ssh_config: line 7: Bad configuration option: bogus";
  const second = "/etc/ssh/ssh_config: terminating, 1 bad configuration options";
  const lines = [first, second];
  const mixed = (version: string) => print([version, READS_CONFIG, first, ...DEBUG, NOTICE, second, ...DEBUG]);
  const reason = lines.join("; ");
  world.failures = [
    ...[VERSION, "OpenSSH_10.2p1, OpenSSL 3.5.4 30 Sep 2025", DEBIAN_VERSION].map((version) => failureOf(world, version, `${mixed(version)}exit 255`, reason)),
    failureOf(world, "a version line only before the error", `${print([VERSION, ...lines])}exit 255`, reason),
    failureOf(world, "no line to leave out", `${print(lines)}exit 1`, reason),
    failureOf(world, "before too much error output", `${print([VERSION, ...lines])}${debugLines(MIB + 1)}`, reason),
    failureOf(world, "before too much output", `${print([VERSION, ...lines])}yes | head -c ${MIB + 1}`, reason),
    failureOf(world, "stopped by a signal", `${mixed(VERSION)}kill -KILL $$`, reason),
    realFailure(world, `Host ${HOST}\n${CANNOT_RESOLVE}`, () => /^[^;]*unknown key %Z(; percent_expand: failed)?$/),
    realFailure(world, `${EXAMPLE_BLOCK}  bogus yes\n`, (f) => {
      const config = configOf(f);
      return `${config}: line 4: Bad configuration option: bogus; ${config}: terminating, 1 bad configuration options`;
    }),
    realFailure(world, `${EXAMPLE_BLOCK}  Include <config>\n`, () => "Too many recursive configuration includes"),
  ];
});

const reasonIn = (problem: unknown, template: string): string => {
  const [before = "", after = ""] = template.replaceAll("<alias>", HOST).split("<reason>");
  const text = String(problem);
  expect(text.slice(0, before.length)).toBe(before);
  expect(text.slice(-after.length)).toBe(after);
  return text.slice(before.length, -after.length);
};

Then(/^the `problem` reads `(ssh -G cannot resolve '<alias>': <reason> \(.*\)\.)`$/, async (world: World, template: string) => {
  const reasons: World["reasons"][number][] = [];
  for (const failure of world.failures) {
    const f = await failure.start();
    const entry = onlyOne(await listHosts(f), "Hosts");
    reasons.push({ name: failure.name, reason: reasonIn(entry["problem"], template), expected: failure.reason(f) });
  }
  world.reasons = reasons;
});

Then(
  /^the reason is ssh's own error output, without its debug lines, its version line \(such as `OpenSSH_9\.9p2, LibreSSL 3\.3\.6`, which `ssh -vvv` prints first, and macOS's ssh prints before a config error\), and the notice OpenSSH prints when its input is not a terminal$/,
  (world: World) => {
    expect(world.reasons.length).toBeGreaterThan(0);
    for (const { name, reason, expected } of world.reasons) {
      if (typeof expected === "string") expect(reason, name).toBe(expected);
      else expect(reason, name).toMatch(expected);
    }
  },
);

Then("it holds no debug line and no `Command failed: …` text", (world: World) => {
  for (const { name, reason } of world.reasons) expect(reason, name).not.toMatch(/debug\d|Command failed/);
});

Given("ssh's error output holds only the lines that `id-hosts-unresolved-problem` leaves out of the reason", (world: World) => {
  world.leftOut = LEFT_OUT;
});

const listUnresolved = async (world: World, outcomes: Readonly<Record<string, string>>): Promise<ReadonlyArray<Unresolved>> => {
  const unresolved: Unresolved[] = [];
  for (const lines of world.leftOut) {
    for (const [value, script] of Object.entries(outcomes)) {
      const f = await startWithSsh(world, await fakeSsh(world, print(lines) + script));
      const entry = onlyOne(await listHosts(f), "Hosts");
      unresolved.push({ name: `${value}, after ${lines.join("; ")}`, value, entry });
    }
  }
  return unresolved;
};

Given("`ssh -G` ran past its time limit of {int} s", async (world: World, seconds: number) => {
  const unresolved: Unresolved[] = [];
  for (const lines of world.leftOut) {
    const clock = testClock();
    const sshGBin = await fakeSsh(world, `${print(lines)}: > "$0.printed"\nexec sleep 60`);
    const f = await start(world, { config: allowlistOf([HOST]), sshConfig: EXAMPLE_BLOCK, sshGBin, clock });
    const listing = listHosts(f);
    listing.catch(() => undefined);
    await expect.poll(() => exists(`${sshGBin}.printed`), { timeout: 10_000 }).toBe(true);
    await expect.poll(() => isWaiting(clock, seconds * 1000), { timeout: 10_000 }).toBe(true);
    await Effect.runPromise(clock.adjust(seconds * 1000));
    unresolved.push({ name: `after ${lines.join("; ")}`, value: "", entry: onlyOne(await listing, "Hosts") });
  }
  world.unresolved = unresolved;
});

Given("a signal stopped `ssh -G`", async (world: World) => {
  world.unresolved = await listUnresolved(world, { SIGKILL: "kill -KILL $$", SIGTERM: "kill -TERM $$", SIGHUP: "kill -HUP $$" });
});

Given("`ssh -G` exited with a non-zero code", async (world: World) => {
  world.unresolved = await listUnresolved(world, { "255": "exit 255", "1": "exit 1" });
  world.listed = world.unresolved.filter(({ value }) => value === "255").map(({ entry }) => ({ host: HOST, store: "", entry }));
});

const expectReason = ({ name, entry }: Unresolved, reason: string) => {
  expect(entry, name).toEqual({
    host: HOST,
    sudo_allowed: true,
    connection_open: false,
    problem: `ssh -G cannot resolve '${HOST}': ${reason} ('ssh -G ${HOST}' shows the same error; Operator-Guide.md, "Error messages").`,
  });
};

Then(/^the reason is `(ssh -G [^`]+)`$/, (world: World, reason: string) => {
  expect(world.unresolved.length).toBeGreaterThanOrEqual(world.leftOut.length);
  for (const one of world.unresolved) expectReason(one, reason.replace(/<\w+>/, one.value));
});

const REAL_SSH = '/usr/bin/ssh "$@" 2>/dev/null';
const CUT = "debu";
const DEBUG_LINE_CUT = `${debugLines(MIB - DEBUG_LINE.length)}\nprintf '%s' ${shQuote("\n".repeat(DEBUG_LINE.length - CUT.length))}'debug3: kex names ok' >&2`;

Given("`ssh -G` did not start or printed more than {int} MiB on its output or its error output", async (world: World, limit: number) => {
  const bytes = limit * MIB;
  const output = (size: number) => `{ ${REAL_SSH}; yes 'filler line'; } | head -c ${size}`;
  for (const script of [output(bytes), `${debugLines(bytes)}\n${REAL_SSH}`]) {
    const entry = onlyOne(await listHosts(await startWithSsh(world, await fakeSsh(world, script))), "Hosts");
    expect(entry, `exactly ${limit} MiB`).toMatchObject({ login_user: "example-user", address: "192.0.2.10:22", login_method: "keys" });
    expect(entry).not.toHaveProperty("problem");
  }

  const longDebugLine = `{ printf 'debug3: '; yes | tr -d '\\n' | head -c ${bytes}; } >&2`;
  const afterTooMuch = await listUnresolved(world, { "stdout maxBuffer length exceeded": output(bytes + 1), "stderr maxBuffer length exceeded": longDebugLine });

  const folder = await temporaryFolder(world, "sst-ssh-");
  const [missing, notAProgram] = [join(folder, "missing"), join(folder, "not-a-program")];
  await write(notAProgram, "");
  const more = [
    { name: "a missing program", path: missing, value: `spawn ${missing} ENOENT` },
    { name: "a file that is no program", path: notAProgram, value: `spawn ${notAProgram} EACCES` },
    { name: `a debug line cut after '${CUT}'`, path: await fakeSsh(world, DEBUG_LINE_CUT), value: "stderr maxBuffer length exceeded" },
  ];
  const unresolved: Unresolved[] = [];
  for (const { name, path, value } of more) {
    unresolved.push({ name, value, entry: onlyOne(await listHosts(await startWithSsh(world, path)), "Hosts") });
  }
  world.unresolved = [...afterTooMuch, ...unresolved];
});

Then("the reason is Node's error message, which holds no output of ssh", (world: World) => {
  expect(world.unresolved).toHaveLength(2 * world.leftOut.length + 3);
  for (const one of world.unresolved) expectReason(one, one.value);
});

Given(/^two or more matching `pass` entries of a Host \(see `id-credentials-host-entry`\)$/, async (world: World) => {
  const f = await start(world, {
    config: allowlistOf([HOST, "example-host-3", "example-host-5", "example-host-6"]),
    sshConfig:
      block(`Host ${HOST} example-host-3 example-host-6`) + `Host example-host-5\n  HostName 192.0.2.15\n  User keyuser\n${KEY}`,
    passEntries: [
      ...[`work/${LOGIN_ENTRY}`, LOGIN_ENTRY, `${HOST}/root`, `other-${LOGIN_ENTRY}`],
      ...["example-host-3/example-user", "a/example-host-3/example-user", "a/b/example-host-3/example-user"],
      ...[KEY_ONLY_ENTRY, `work/${KEY_ONLY_ENTRY}`],
      "example-host-6/example-user",
    ],
  });
  world.withSeveralEntries = f;
});

Then("that Host's entry in the result of `ssh_hosts` says \"ambiguous\" and lists them", async (world: World) => {
  const entries = await listHosts(world.withSeveralEntries);
  const ambiguous = entries.map(({ host, pass_entry, pass_entries }) => ({ host, pass_entry, pass_entries }));
  expect(ambiguous).toEqual([
    { host: HOST, pass_entry: "ambiguous", pass_entries: [LOGIN_ENTRY, `work/${LOGIN_ENTRY}`] },
    {
      host: "example-host-3",
      pass_entry: "ambiguous",
      pass_entries: ["a/b/example-host-3/example-user", "a/example-host-3/example-user", "example-host-3/example-user"],
    },
    { host: "example-host-5", pass_entry: "ambiguous", pass_entries: [KEY_ONLY_ENTRY, `work/${KEY_ONLY_ENTRY}`] },
    { host: "example-host-6" },
  ]);
});

const NOT_AFFECTED = ["unresolved", "no-user"];

Then("each entry it affects says so in its `problem`, naming the `pass` store and the error code", async (world: World) => {
  const { fileSystem, cases } = unreadableStores(world);
  const hosts = ["unresolved", HOST, "example-host-3", "no-user", "example-host-5"];
  const [affected, changes]: [Affected[], Change[]] = [[], []];
  for (const { name, code, make } of cases) {
    const f = await start(world, {
      config: allowlistOf(hosts),
      sshConfig:
        `Host unresolved\n${CANNOT_RESOLVE}Host no-user\n  HostName 192.0.2.14\n` +
        `${block(`Host ${HOST} example-host-3`)}${block("Host example-host-5")}${KEY}  ProxyJump bastion\n`,
      passEntries: [LOGIN_ENTRY],
      fileSystem,
    });
    const before = await listHosts(f);
    await make(f.passStore);
    const after = await listHosts(f);
    const notAffected = (entries: Entries) => entries.filter(({ host }) => NOT_AFFECTED.includes(String(host)));
    changes.push({ name, before: notAffected(before), after: notAffected(after) });
    for (const host of hosts.filter((one) => !NOT_AFFECTED.includes(one))) {
      affected.push({ name: `${host}, ${name}`, code, store: f.passStore, before: entryOf(before, host), after: entryOf(after, host) });
    }
  }
  expect(affected).toHaveLength(12);
  for (const { name, code, store, before, after } of affected) {
    expect(before, name).not.toHaveProperty("problem");
    expect(after["problem"], name).toBe(
      `The pass store '${store}' cannot be read (${code}), so the pass entry of '${String(before["host"])}' as 'example-user' cannot be looked up. ` +
        (code === "EACCES" ? "The Operator makes it, and every folder in it, readable by this OS user. " : "") +
        "ssh_connect (unless the Host is key-only) and the sudo tools will fail rather than act as if there were none.",
    );
  }
  world.affected = affected;
  world.changes = changes;
});

Then("it gives the login method, with its `login_note`, only for a key-only Host", (world: World) => {
  const methods = world.affected.map(({ before }) => before["login_method"]);
  expect(new Set(methods)).toEqual(new Set(["keys then password", "keys", "key-only"]));
  for (const { name, before, after } of world.affected) {
    const keyOnly = before["login_method"] === "key-only";
    if (keyOnly) expect(before["login_note"], name).toMatch(/^Its own Host block in /);
    expect(without(after, "problem"), name).toEqual(keyOnly ? before : without(before, "login_method", "login_note"));
  }
});

interface OtherProblem {
  readonly name: string;
  readonly sshConfig?: string;
  readonly storeFails?: boolean;
  readonly problem: RegExp | undefined;
}

const OPEN_HOST = "example-host-4";

const OTHER_PROBLEMS: ReadonlyArray<OtherProblem> = [
  { name: "no other problem", problem: undefined },
  { name: "a store that cannot be read", storeFails: true, problem: /^The pass store '.*' cannot be read \(EACCES\)/ },
  { name: "an alias that ssh -G cannot resolve", sshConfig: `Host ${OPEN_HOST}\n${CANNOT_RESOLVE}`, problem: /^ssh -G cannot resolve/ },
  { name: "no User", sshConfig: `Host ${OPEN_HOST}\n  HostName 192.0.2.14\n`, problem: /^~\/\.ssh\/config sets no User/ },
];

const uncheckedSocket = async (world: World, code: FailingCode, other: OtherProblem): Promise<Unchecked> => {
  const sshd = await localSshd();
  const failing = { socket: "", store: false };
  const fileSystem = failingFileSystem((method, path) => {
    if (method === "access" && path === failing.socket) return code;
    return method === "readDirectory" && path.endsWith("/password-store") && failing.store ? "EACCES" : undefined;
  });
  const sshConfig = EXAMPLE_BLOCK + sshd.hostBlock(OPEN_HOST);
  const f = await start(world, { config: allowlistOf([OPEN_HOST, HOST]), sshConfig, fileSystem });
  await connectExampleHost4(f, sshd);
  const socket = join(f.socketDir, onlyOne(await f.sockets(), "control sockets"));
  try {
    if (other.sshConfig !== undefined) await write(configOf(f), EXAMPLE_BLOCK + other.sshConfig);
    failing.store = other.storeFails ?? false;
    const before = await listHosts(f);
    const problem = entryOf(before, OPEN_HOST)["problem"];
    if (other.problem === undefined) expect(problem).toBeUndefined();
    else expect(problem, other.name).toMatch(other.problem);
    failing.socket = socket;
    const call = await f.callTool("ssh_run", { host: OPEN_HOST, command: "true" });
    expect(call.isError, other.name).toBe(true);
    return { name: `${code}, ${other.name}`, code, socket, before, after: await listHosts(f), callError: textOf(call) };
  } finally {
    failing.socket = "";
    await write(configOf(f), sshConfig);
  }
};

Given("the MCP server counts a Connection to the Host as open and its control socket exists but cannot be checked", async (world: World) => {
  const unchecked: Unchecked[] = [];
  for (const code of ["EACCES", "no error code"] as const) {
    for (const other of OTHER_PROBLEMS) unchecked.push(await uncheckedSocket(world, code, other));
  }
  world.unchecked = unchecked;
  const onOthers = (entries: Entries) => entries.filter(({ host }) => host !== OPEN_HOST);
  world.changes = unchecked.map(({ name, before, after }) => ({ name, before: onOthers(before), after: onOthers(after) }));
});

Then(
  /^its entry says the Connection is open, and its `problem` names the control socket and the error code, as the error of a call on that Connection does \(see `features\/unreadable\.feature`\)$/,
  (world: World) => {
    expect(world.unchecked).toHaveLength(2 * OTHER_PROBLEMS.length);
    for (const { name, code, socket, after, callError } of world.unchecked) {
      const entry = entryOf(after, OPEN_HOST);
      expect(entry["connection_open"], name).toBe(true);
      expect(callError, name).toContain(`its control socket ${socket} cannot be checked: ${code}. `);
      expect(entry["problem"], name).toContain(callError);
    }
  },
);

Then("that text comes after any other problem of the entry", (world: World) => {
  for (const { name, before, after, callError } of world.unchecked) {
    const { problem, ...entry } = entryOf(before, OPEN_HOST);
    expect(entryOf(after, OPEN_HOST), name).toEqual({ ...entry, problem: problem === undefined ? callError : `${String(problem)} ${callError}` });
  }
});

Given("a call of `ssh_hosts`", async (world: World) => {
  const passEntries = [LOGIN_ENTRY, KEY_ONLY_ENTRY, ROOT_ENTRY, `work/${ROOT_ENTRY}`, API_ENTRY];
  const { server } = await startWithOwnPrograms(world, { passEntries });
  world.server = server;
  const entries = await listHosts(server.f);
  world.listed = entries.map((entry) => ({ host: String(entry["host"]), store: server.f.passStore, entry }));
});

Then("no Credential is read", async (world: World) => {
  const programs = await programsOf(world);
  expect(world.listed).toHaveLength(6);
  expect(await programs.runs()).toEqual([]);
});

Then("whether a `pass` entry exists is checked without decrypting it", async (world: World) => {
  const methods = world.listed.map(({ host, entry }) => [host, entry["pass_entry"] ?? entry["login_method"]]);
  expect(Object.fromEntries(methods)).toEqual({
    [HOST]: "keys then password",
    "example-host-4": "key-only",
    "example-host-5": "key-only",
    "example-host-6": "keys",
    "example-host-7": "ambiguous",
    "example-host-8": "keys",
  });

  const programs = await programsOf(world);
  await connected(world.server, HOST);
  expect((await programs.runs()).map(({ args }) => args), "a read shows").toEqual([`show -- ${LOGIN_ENTRY}`]);
});
