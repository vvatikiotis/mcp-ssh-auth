/**
 * Step definitions of `features/connect.feature` on a login that fails, and on what its error shows of ssh's output. Each
 * case is tried with both tools, `ssh_connect` and `ssh_connect_root`.
 *
 * The lines of ssh's error output come from the real ssh where it prints them on demand: a Host that refuses the login, a
 * local port that is closed or closes each connection, an unknown host key. The other lines come from a shell script that
 * runs in place of the local ssh client and prints them as ssh does; no connection is made then. A Host that resets the
 * connection at once is tried on macOS only: on Linux, the moment of the reset decides whether ssh prints a line. A line
 * that quotes the Host is printed alone, and last: the MCP server shows no line after it.
 */
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Given, Then, When } from "quickpickle";
import { expect } from "vitest";
import { type Fixture, onLocal, runsAsRoot, textOf } from "../fixture.ts";
import type { TestSshd } from "../sshd.ts";
import { start } from "./config.ts";
import { configOf, fakeSsh, write } from "./config-include.ts";
import { everyHostKey, EXAMPLE_ADDRESS, expectNoneOpen, HOST, indented, isMasterLogin, LOGINS } from "./connect-hosts.ts";
import {
  connected,
  type DocString,
  expectText,
  KEY_ONLY_ENTRY,
  LOGIN_ENTRY,
  mastersIn,
  onlyOne,
  type ProgramsWorld,
  programsOf,
  readsSoFar,
  type Server,
  startWithOwnPrograms,
  temporaryFolder,
  type Tried,
} from "./example-hosts.ts";
import { print, startOnAccount } from "./hosts.ts";
import { dockerSshd, localSshd, type ScenarioWorld } from "./servers.ts";
import { type ProgramWatch, type RefusalCode, watchPrograms } from "./tool-calls.ts";
import type { DataTable } from "./tools.ts";

/** The calls while the OS refused to start a program with this code. */
export interface Refused {
  readonly code: RefusalCode;
  readonly tried: ReadonlyArray<Tried>;
}

interface KeyOnlyHosts {
  readonly list: () => Promise<ReadonlyArray<Readonly<Record<string, unknown>>>>;
  readonly call: (name: string, args: Record<string, unknown>) => Promise<string>;
  readonly address: string;
  readonly setBy: Readonly<Record<string, string>>;
}

interface TcpHost {
  readonly port: number;
  readonly address: string;
  readonly reached: () => number;
}

interface Failing {
  readonly host: string;
  readonly address: string;
  readonly user: string;
  readonly why: string;
}

interface World extends ProgramsWorld {
  logBefore: number;
  servers: ReadonlyArray<Server>;
  watch: ProgramWatch;
  tried: ReadonlyArray<Tried>;
  f: Fixture;
  keyOnly: KeyOnlyHosts;
  refused: ReadonlyArray<{ readonly host: string; readonly text: string }>;
  withLines: ReadonlyArray<Tried>;
  failures: ReadonlyArray<{ readonly tried: Tried; readonly expected: string }>;
  refusals: ReadonlyArray<Refused>;
  /** The failed logins without a prompt that is answered; unset in the other scenarios. */
  unprompted?: ReadonlyArray<Tried>;
  counted: ReadonlyArray<{ readonly count: string; readonly known: string; readonly tried: ReadonlyArray<Tried> }>;
  folder: string;
}

/** The two tools that open a Connection. */
export const TOOLS = LOGINS.map(({ tool }) => tool);

/** The Login user of the Hosts that no login reaches. */
export const USER = "example-user";
const EXAMPLE_NAME = "192.0.2.10";
/** Text that only the Host sends. */
export const MARKER = "Text-Of-The-Host-9";

/** The start of the error of a login that failed. */
export const loginFailed = (host: string, user: string) => `Login to '${host}' as '${user}' failed: `;

/** What the error says of the lines that it does not show. */
export const otherLines = (count: string, host: string) =>
  `(ssh printed ${count}, not shown: they can come from the Host. The Operator sees them with 'ssh ${host}' by hand.)`;

/** A Host on a port of this machine that is no sshd: `onConnection` gets each connection. */
export const tcpHost = async (world: ScenarioWorld, onConnection: (socket: Socket) => void): Promise<TcpHost> => {
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => undefined);
    onConnection(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  world.context.onTestFinished(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return { port: address.port, address: `127.0.0.1:${address.port}`, reached: () => sockets.length };
};

const NO_KNOWN_HOSTS = ["UserKnownHostsFile /dev/null", "GlobalKnownHostsFile /dev/null"];

/** The block of a key-only Host that is reached at `port` of this machine, with `lines` too. */
export const blockAt = (host: string, port: number, lines: ReadonlyArray<string> = []) =>
  `Host ${host}\n${indented("HostName 127.0.0.1", `Port ${port}`, `User ${USER}`, "IdentityFile /nonexistent/key", "IdentitiesOnly yes", ...NO_KNOWN_HOSTS, ...lines)}`;

/** An Allowlist of these Hosts, without sudo. */
export const allowlist = (...hosts: ReadonlyArray<string>) => `hosts:\n${hosts.map((host) => `  ${host}: { sudo: false }\n`).join("")}`;

const EXAMPLE_BLOCK = `Host ${HOST}\n${indented(`HostName ${EXAMPLE_NAME}`, `User ${USER}`)}`;

const startExample = (world: ScenarioWorld, lines = "") => start(world, { config: allowlist(HOST), sshConfig: EXAMPLE_BLOCK + lines });

/** Call each tool that opens a Connection, one after the other. */
export const withEachTool = async (call: (tool: string) => Promise<CallToolResult>, name: string): Promise<Tried[]> => {
  const tried: Tried[] = [];
  for (const tool of TOOLS) tried.push({ name: `${tool} ${name}`, result: await call(tool) });
  return tried;
};

const connectToExample = (f: Fixture, name: string, via: Readonly<Record<string, unknown>> = {}) =>
  withEachTool((tool) => f.callTool(tool, { host: HOST, address: EXAMPLE_ADDRESS, ...via }), name);

const loginPrints = (world: World, lines: ReadonlyArray<string>) => {
  world.watch.replace((args) => (isMasterLogin(args) ? `${print(lines)}exit 255` : undefined));
};

const errorsAfter = async (world: World, f: Fixture, lines: ReadonlyArray<string>, via: Readonly<Record<string, unknown>> = {}) => {
  loginPrints(world, lines);
  const tried = await connectToExample(f, `after ${lines.length} lines`, via);
  await expectNoneOpen(f, "after the calls");
  for (const { name, result } of tried) expect(result.isError, name).toBe(true);
  return tried;
};

const NOT_THE_PASSWORD = "Not-The-Password-7";
const SILENT_HOST = "example-host-7";
/** On the servers of `startWithOwnPrograms`, a Host without a `pass` entry. */
export const NO_ENTRY_HOST = "example-host-6";
/** On the servers of `startWithOwnPrograms`, a key-only Host. */
export const KEY_ONLY_HOST = "example-host-5";

/** The end of the error when a key-only Host refused the key. */
export const keyRefused = (host: string, user: string, blocks: string) =>
  `'${host}' is key-only (its Host ${blocks} IdentityFile): password login is off, and the key was refused. The Operator checks that the Host accepts that key for '${user}'.`;

const refusals = ({ f, docker }: Server): ReadonlyArray<Failing> => {
  const denied = (user: string) => `${user}@127.0.0.1: Permission denied (publickey,password).`;
  const { address } = docker;
  return [
    { host: KEY_ONLY_HOST, address, user: "keyuser", why: `${denied("keyuser")}\n${keyRefused(KEY_ONLY_HOST, "keyuser", `block in ${configOf(f)} sets`)}` },
    {
      host: NO_ENTRY_HOST,
      address,
      user: "keyuser",
      why:
        `${denied("keyuser")}\nThe keys were refused, and no pass entry <…>/${NO_ENTRY_HOST}/keyuser exists, so no password was offered. ` +
        `For password login, the Operator adds it: PASSWORD_STORE_DIR=${f.passStore} pass insert ${NO_ENTRY_HOST}/keyuser.`,
    },
    {
      host: HOST,
      address,
      user: USER,
      why: `${denied(USER)}\nThe keys and the password from pass entry ${LOGIN_ENTRY} were refused. The Operator checks that its first line is the current password of '${USER}' on '${HOST}'.`,
    },
  ];
};

Given("the login fails", async (world: World) => {
  const [docker, local, silent] = [await dockerSshd(world), await localSshd(), await tcpHost(world, () => undefined)];
  const wrongKey = indented(`IdentityFile ${local.otherKey}`, "IdentitiesOnly yes");
  const sshConfig =
    docker.hostBlock(HOST, USER) +
    docker.hostBlock(KEY_ONLY_HOST, "keyuser", wrongKey) +
    docker.hostBlock(NO_ENTRY_HOST, "keyuser") +
    `Host ${SILENT_HOST}\n${indented("HostName 127.0.0.1", `Port ${silent.port}`, `User ${USER}`, ...NO_KNOWN_HOSTS)}` +
    `Host *\n${wrongKey}`;
  const passEntries = [LOGIN_ENTRY, KEY_ONLY_ENTRY, `${SILENT_HOST}/${USER}`];
  await (await programsOf(world)).answer(`${NOT_THE_PASSWORD}\n`, 0);
  world.logBefore = docker.log().length;
  const servers = await Promise.all(TOOLS.map(async (tool) => ({ tool, server: (await startWithOwnPrograms(world, { sshConfig, passEntries })).server })));
  const failWith = async (tool: string, { f }: Server, { host, address, user, why }: Failing) => ({
    tried: { name: `${tool}, ${host}`, result: await f.callTool(tool, { host, address }) },
    expected: `${loginFailed(host, user)}${why}`,
  });
  const unanswered = { host: SILENT_HOST, address: silent.address, user: USER, why: "timed out after 10 s.\nConnection timed out during banner exchange" };
  const timedOut = await Promise.all(servers.map(({ tool, server }) => failWith(tool, server, unanswered)));
  const refused = await Promise.all(servers.flatMap(({ tool, server }) => refusals(server).map((failing) => failWith(tool, server, failing))));
  world.failures = [...timedOut, ...refused];
  world.servers = servers.map(({ server }) => server);
});

Then(
  /^the error says why \(timed out, key-only and key refused, no entry so no password offered\), without any Credential$/,
  async (world: World) => {
    const { failures, servers, logBefore } = world;
    expect(failures).toHaveLength(4 * TOOLS.length);
    for (const { tried: { name, result }, expected } of failures) {
      expect(result.isError, name).toBe(true);
      expect(textOf(result), name).toBe(expected);
      expect(textOf(result), name).not.toContain(NOT_THE_PASSWORD);
    }
    expect(servers).toHaveLength(TOOLS.length);
    for (const { f, docker } of servers) {
      await expectNoneOpen(f, "after the calls");
      expect(f.warnings).toEqual([]);
      const refused = () => docker.log().slice(logBefore).split(`Failed password for ${USER} `).length - 1;
      await expect.poll(refused, { timeout: 10_000, message: "the Credential was sent to the Host once for each tool" }).toBe(TOOLS.length);
    }
    expect((await (await programsOf(world)).runs()).map(({ args }) => args)).toEqual(TOOLS.map(() => `show -- ${LOGIN_ENTRY}`));
  },
);

Given("`ssh_connect` logs in to a Host", (world: World) => {
  world.watch = watchPrograms(world);
});

/** What the error says when the OS refuses to start the local ssh client. */
export const reasonOf = (code: RefusalCode) => (code === "E2BIG" ? "spawn E2BIG" : `spawn /usr/bin/ssh ${code}`);

/** Connect while the OS refuses to start the programs that `which` picks, for each of `codes`. */
export const whileRefused = async (
  { watch }: Pick<World, "watch">,
  codes: ReadonlyArray<RefusalCode>,
  which: (args: ReadonlyArray<string>) => boolean,
  connect: (name: string) => Promise<Tried[]>,
  f: Fixture,
): Promise<ReadonlyArray<Refused>> => {
  const byCode: Refused[] = [];
  for (const code of codes) {
    watch.refuse((args) => (which(args) ? code : undefined));
    byCode.push({ code, tried: await connect(code) });
    await expectNoneOpen(f, "after the calls");
  }
  expect(f.warnings).toEqual([]);
  return byCode;
};

/** Each error is `error`, with the reason of its own code. */
export const expectReasons = ({ refusals }: Pick<World, "refusals">, error: DocString) => {
  expect(refusals.length).toBeGreaterThan(0);
  expect(error.toString()).toContain(reasonOf("EAGAIN"));
  for (const { code, tried } of refusals) expectText(tried, error.toString().replace(reasonOf("EAGAIN"), reasonOf(code)));
};

Given("the local ssh client cannot start for the login", async (world: World) => {
  const f = await startExample(world);
  world.refusals = await whileRefused(world, ["EAGAIN", "E2BIG", "EMFILE"], isMasterLogin, (code) => connectToExample(f, code), f);
});

Then("the error gives the reason and says that nothing was opened", ({ refusals }: World) => {
  expect(refusals).toHaveLength(3);
  for (const { code, tried } of refusals) {
    for (const { name, result } of tried) {
      expect(result.isError, name).toBe(true);
      expect(textOf(result), name).toContain(`the local ssh client did not start: ${reasonOf(code)}.`);
      expect(textOf(result), name).toMatch(/ Nothing was opened\.$/);
    }
  }
});

Then("for example-host-2 as example-user, the error is:", (world: World, error: DocString) => {
  if (world.unprompted === undefined) {
    expectReasons(world, error);
    return;
  }
  expect(error.toString()).toContain(`${USER}@${EXAMPLE_NAME}: `);
  expectText(world.unprompted, error.toString().replace(EXAMPLE_NAME, "127.0.0.1"));
});

When(
  "the login fails because the Host refused the keys, and ssh showed no password prompt that the password is answered for",
  async (world: World) => {
    const [docker, { otherKey }] = [await dockerSshd(world), await localSshd()];
    const startWith = async (ownLines: string) => {
      const sshConfig = docker.hostBlock(HOST, USER, ownLines) + everyHostKey(otherKey);
      return (await startWithOwnPrograms(world, { sshConfig, passEntries: [LOGIN_ENTRY] })).server;
    };
    const { f } = await startWith(`  HostKeyAlias [127.0.0.1]:${docker.port}`);
    world.unprompted = await withEachTool((tool) => f.callTool(tool, { host: HOST, address: docker.address }), "with HostKeyAlias");
    await expectNoneOpen(f, "after the calls");
    for (const { name, result } of world.unprompted) expect(result.isError, name).toBe(true);
    expect(await readsSoFar(world)).toBe(0);
    expect(await connected(await startWith(""), HOST), "without HostKeyAlias").toContain(`login: password from pass entry ${LOGIN_ENTRY})`);
  },
);

/** A known error message of ssh. */
export const KNOWN_LINE = `ssh: connect to host ${HOST} port 22: Connection refused`;

/** A `Match exec` block for the start of `~/.ssh/config`, which runs this bash script each time ssh reads the file. */
export const matchExec = async (world: ScenarioWorld, script: string) => `Match exec ${await fakeSsh(world, `${script}\nexit 1`)}\n  ServerAliveInterval 0\n`;

const stopDuringLogin = async (world: World, tool: string, signal: NodeJS.Signals, lines: ReadonlyArray<string>): Promise<Tried> => {
  const silent = await tcpHost(world, () => undefined);
  const f = await start(world, { config: allowlist(HOST), sshConfig: (await matchExec(world, print(lines))) + blockAt(HOST, silent.port) });
  const connecting = f.callTool(tool, { host: HOST, address: silent.address });
  connecting.catch(() => undefined);
  await expect.poll(silent.reached, { timeout: 10_000 }).toBe(1);
  process.kill(Number(onlyOne(mastersIn(f), "logins")), signal);
  const result = await connecting;
  await expectNoneOpen(f, "after the calls");
  return { name: `${tool}, ${signal}, ${lines.length} lines`, result };
};

When("a signal that the MCP server did not send stops the local ssh client during the login", async (world: World) => {
  const tried: Tried[] = [];
  const withLines: Tried[] = [];
  for (const tool of TOOLS) {
    for (const signal of ["SIGTERM", "SIGKILL", "SIGHUP"] as const) tried.push(await stopDuringLogin(world, tool, signal, []));
    withLines.push(await stopDuringLogin(world, tool, "SIGTERM", [MARKER, KNOWN_LINE]));
  }
  world.tried = tried;
  world.withLines = withLines;
});

Then(
  "the error says so, followed by ssh's lines as in `id-connect-known-errors` and `id-connect-other-lines` when ssh printed any",
  ({ tried, withLines }: World) => {
    for (const { name, result } of [...tried, ...withLines]) expect(result.isError, name).toBe(true);
    expect(withLines).toHaveLength(TOOLS.length);
    const says = `${loginFailed(HOST, USER)}the local ssh client was stopped by a signal.`;
    expectText(withLines, `${says}\n${KNOWN_LINE}\n${otherLines("1 other line", HOST)}`);
  },
);

Then("for example-host-2 as example-user, when ssh printed no line, the error is:", ({ tried }: World, error: DocString) => {
  expectText(tried, error.toString());
});

const refusedBlock = (local: TestSshd, host: string) => local.hostBlock(host, { identityFile: local.otherKey, user: USER });

Given("a key-only Host", async (world: World) => {
  const local = await localSshd();
  const outside = join(await temporaryFolder(world, "sst-outside-"), "example-host-3.conf");
  const { list, call } = await startOnAccount(world, {
    allowlist: [HOST, "example-host-3", "example-host-4"],
    sshConfig: `Include <home>/.ssh/conf.d/*.conf\nInclude ${outside}\n${refusedBlock(local, "example-host-4")}`,
    files: { [`conf.d/${HOST}.conf`]: refusedBlock(local, HOST), [outside]: refusedBlock(local, "example-host-3") },
  });
  const setBy = {
    [HOST]: `block in ~/.ssh/conf.d/${HOST}.conf sets`,
    "example-host-3": `block in ${outside} sets`,
    "example-host-4": "block in ~/.ssh/config sets",
  };
  world.keyOnly = { list, call, address: local.address, setBy };
});

Given("a key-only Host whose own blocks in several files set `IdentityFile`", async (world: World) => {
  const local = await localSshd();
  const setsKey = (host: string) => `Host ${host}\n  IdentityFile ${local.otherKey}\n`;
  const folder = await temporaryFolder(world, "sst-outside-");
  const outside = [join(folder, "first.conf"), join(folder, "second.conf")] as const;
  const [first, second] = outside;
  const { list, call } = await startOnAccount(world, {
    allowlist: [HOST, "example-host-3"],
    sshConfig: `${refusedBlock(local, HOST)}Include <home>/.ssh/conf.d/*.conf\n${refusedBlock(local, "example-host-3")}  Include ${first}\n  Include ${second}\n`,
    files: { [`conf.d/${HOST}.conf`]: setsKey(HOST), [first]: setsKey("example-host-3"), [second]: `  IdentityFile ${local.otherKey}\n` },
  });
  const setBy = {
    [HOST]: `blocks in ~/.ssh/config and ~/.ssh/conf.d/${HOST}.conf set`,
    "example-host-3": `blocks in ~/.ssh/config, ${first} and ${second} set`,
  };
  world.keyOnly = { list, call, address: local.address, setBy };
});

When("the login fails because the Host refused the key", async (world: World) => {
  const { call, address, setBy } = world.keyOnly;
  const refused: World["refused"][number][] = [];
  for (const host of Object.keys(setBy)) {
    for (const tool of TOOLS) refused.push({ host, text: await call(tool, { host, address }) });
  }
  world.refused = refused;
});

const expectNamesFiles = async ({ refused, keyOnly: { setBy, list } }: World) => {
  const hosts = await list();
  expect(hosts).toHaveLength(Object.keys(setBy).length);
  for (const [host, blocks] of Object.entries(setBy)) {
    const texts = refused.filter((one) => one.host === host).map(({ text }) => text);
    const expected = `${loginFailed(host, USER)}${USER}@127.0.0.1: Permission denied (publickey).\n${keyRefused(host, USER, blocks)}`;
    expect(texts).toEqual(TOOLS.map(() => expected));
    const { login_note: note, connection_open: isOpen } = onlyOne(hosts.filter((one) => one["host"] === host), `entries of ${host}`);
    expect(note, host).toContain(`Its own Host ${blocks} IdentityFile: `);
    expect(isOpen, host).toBe(false);
  }
};

Then(
  /^the error names the file that holds the `IdentityFile` line of the Host's own block, as the `login_note` of `ssh_hosts` does \(see `id-hosts-login-method-key-only`\): written with `~\/` for the home folder, a file outside it by its full path$/,
  expectNamesFiles,
);

Then("the error names every such file", expectNamesFiles);

Then(/^for example-host-2, its own blocks? in .+ setting `IdentityFile`, the error is:$/, ({ refused }: World, error: DocString) => {
  const texts = refused.filter(({ host }) => host === HOST).map(({ text }) => text);
  expect(error.toString()).toContain(`${USER}@${EXAMPLE_NAME}: `);
  expect(texts).toEqual(TOOLS.map(() => error.toString().replace(EXAMPLE_NAME, "127.0.0.1")));
});

const AT_EXAMPLE = `ssh: connect to host ${EXAMPLE_NAME} port 22: `;

const CONNECTION_ERRORS = [
  "Connection refused",
  "Connection timed out",
  "Operation timed out",
  "No route to host",
  "Network is unreachable",
  "Connection reset by peer",
];

const KEY_TYPES = ["RSA", "DSA", "ECDSA", "ED25519", "ECDSA-SK", "ED25519-SK", "ED25519-CERT"];

const RESOLVE_ERRORS = ["Name or service not known", "Temporary failure in name resolution", "nodename nor servname provided, or not known"];

const LOCAL_PATH = "/etc/hosts";

const KNOWN_LINES: Readonly<Record<string, ReadonlyArray<string>>> = {
  "Permission denied (…)": [
    "Permission denied (publickey).",
    `${USER}@${EXAMPLE_NAME}: Permission denied (publickey,password,keyboard-interactive).`,
    `${USER}@${HOST}: Permission denied (hostbased,gssapi-with-mic,gssapi-keyex,none).`,
  ],
  "Host key verification failed.": ["Host key verification failed."],
  "No <key type> host key is known for <host> and you have requested strict checking.": KEY_TYPES.map(
    (type) => `No ${type} host key is known for ${EXAMPLE_NAME} and you have requested strict checking.`,
  ),
  ...Object.fromEntries(CONNECTION_ERRORS.map((error) => [error, [error]])),
  "Connection timed out during banner exchange": ["Connection timed out during banner exchange"],
  "Connection to <host> port <port> timed out": [`Connection to ${EXAMPLE_NAME} port 22 timed out`],
  "Connection reset by <host> port <port>": [`Connection reset by ${EXAMPLE_NAME} port 22`],
  "Could not resolve hostname …": RESOLVE_ERRORS.flatMap((why) => [`ssh: Could not resolve hostname ${HOST}: ${why}`, `Could not resolve hostname ${HOST}: ${why}`]),
  "Connection closed by <host> port <port>": [`Connection closed by ${EXAMPLE_NAME} port 22`],
  "kex_exchange_identification: Connection closed by remote host": ["kex_exchange_identification: Connection closed by remote host"],
  "kex_exchange_identification: read: Connection reset by peer": ["kex_exchange_identification: read: Connection reset by peer"],
  "Bad owner or permissions on <local path>": [`Bad owner or permissions on ${LOCAL_PATH}`],
};

const NOT_KNOWN_LINES = [
  `Permission denied (publickey,${MARKER}).`,
  "Permission denied ().",
  "Permission denied (publickey,publickey).",
  `${USER}@${EXAMPLE_NAME}: Permission denied (publickey,password,publickey).`,
  "Permission denied, please try again.",
  `No ${MARKER} host key is known for ${EXAMPLE_NAME} and you have requested strict checking.`,
  ...Object.values(KNOWN_LINES).flatMap(([line = ""]) => [`${MARKER} ${line}`, `${line} ${MARKER}`]),
  `kex_exchange_identification: ${MARKER}`,
  `Connection to ${EXAMPLE_NAME} closed.`,
  `Received disconnect from ${EXAMPLE_NAME} port 22:2: ${MARKER}`,
  `ssh: connect to host ${EXAMPLE_NAME} port 22: ${MARKER}`,
  MARKER,
];

interface RealFailure {
  readonly host: string;
  readonly block: string;
  readonly address: string;
  readonly prints: string;
}

const realFailures = async (world: World): Promise<ReadonlyArray<RealFailure>> => {
  const local = await localSshd();
  const closes = await tcpHost(world, (socket) => socket.once("data", () => socket.end()));
  const resets = await tcpHost(world, (socket) => socket.once("data", () => socket.resetAndDestroy()));
  const resetsAtOnce = await tcpHost(world, (socket) => socket.resetAndDestroy());
  const at = ({ port, address }: TcpHost, host: string) => ({ host, block: blockAt(host, port), address });
  const [unresolved, why] = process.platform === "darwin" ? ["no-such-host.invalid", RESOLVE_ERRORS[2]] : ["no-such-host..invalid", RESOLVE_ERRORS[0]];
  return [
    { ...at({ ...closes, port: 1, address: "127.0.0.1:1" }, "closed-port"), prints: "ssh: connect to host 127.0.0.1 port 1: Connection refused" },
    { ...at(closes, "closes"), prints: "ssh exited with 255" },
    { ...at(resets, "resets"), prints: "kex_exchange_identification: read: Connection reset by peer" },
    ...(process.platform === "darwin"
      ? [{ ...at(resetsAtOnce, "resets-at-once"), prints: `ssh: connect to host 127.0.0.1 port ${resetsAtOnce.port}: Connection reset by peer` }]
      : []),
    {
      host: "unknown-key",
      block: local.hostBlock("unknown-key", { user: USER, knownHosts: local.emptyKnownHosts }),
      address: local.address,
      prints: `No ED25519 host key is known for [127.0.0.1]:${local.port} and you have requested strict checking.\nHost key verification failed.`,
    },
    {
      host: "unresolved",
      block: blockAt("unresolved", 22).replace("127.0.0.1", unresolved),
      address: `${unresolved}:22`,
      prints: `ssh: Could not resolve hostname ${unresolved}: ${why}`,
    },
  ];
};

Given("ssh prints error output", async (world: World) => {
  world.f = await startExample(world);
});

const TIMED_OUT = "Connection timed out";

const quotesTheHost = (line: string) => line.includes("Received disconnect from ") || line.includes("Permission denied (");

const inSeparateRuns = (lines: ReadonlyArray<string>) => [lines.filter((line) => !quotesTheHost(line)), ...lines.filter(quotesTheHost).map((line) => [line])];

const expectShown = async (world: World, f: Fixture, lines: ReadonlyArray<string>, via: Readonly<Record<string, unknown>> = {}) => {
  for (const printed of inSeparateRuns(lines)) {
    expectText(await errorsAfter(world, f, [TIMED_OUT, ...printed], via), returned([TIMED_OUT, ...printed]));
  }
};

const expectNotShown = async (world: World, f: Fixture, lines: ReadonlyArray<string>, via: Readonly<Record<string, unknown>> = {}) => {
  for (const printed of inSeparateRuns(lines)) {
    const count = printed.length === 1 ? "1 other line" : `${printed.length} other lines`;
    expectText(await errorsAfter(world, f, [KNOWN_LINE, ...printed], via), `${returned([KNOWN_LINE])}\n${otherLines(count, HOST)}`);
  }
};

const isTimeOut = (line: string) => / timed out/.test(line);

const returned = (lines: ReadonlyArray<string>) => loginFailed(HOST, USER) + [...(lines.some(isTimeOut) ? ["timed out after 10 s."] : []), ...lines].join("\n");

const expectKnownLines = async (world: World) => {
  const known = Object.values(KNOWN_LINES).flat();
  await expectShown(world, world.f, known);
  const timeOuts = known.filter(isTimeOut);
  expect(timeOuts).toHaveLength(4);
  for (const line of timeOuts) expectText(await errorsAfter(world, world.f, [line]), returned([line]));
  const others = known.filter((line) => !isTimeOut(line) && !line.includes("Permission denied"));
  expectText(await errorsAfter(world, world.f, others), returned(others));
};

const expectOtherLinesNotShown = async (world: World) => {
  await expectNotShown(world, world.f, NOT_KNOWN_LINES);
};

const expectRealFailures = async (world: World) => {
  world.watch.replace(() => undefined);
  const failures = await realFailures(world);
  const f = await start(world, { config: allowlist(...failures.map(({ host }) => host)), sshConfig: failures.map(({ block }) => block).join("") });
  for (const { host, address, prints } of failures) {
    expectText(await withEachTool((tool) => f.callTool(tool, { host, address }), host), loginFailed(host, USER) + prints);
  }
  await expectNoneOpen(f, "after the real failures");
};

Then("of ssh's own error output, only whole lines matching one of ssh's known error messages, listed here, are returned:", async (world: World, table: DataTable) => {
  const listed = table.rows().map(([cell = ""]) => /^`([^`]+)`/.exec(cell)?.[1]);
  expect(listed.toSorted()).toEqual(Object.keys(KNOWN_LINES).toSorted());
  await expectKnownLines(world);
  await expectOtherLinesNotShown(world);
  await expectRealFailures(world);
});

Then("a connection error still matches with `ssh: connect to host <host> port <port>: ` before it, as ssh may print it", async (world: World) => {
  const lines = CONNECTION_ERRORS.map((error) => AT_EXAMPLE + error);
  expectText(await errorsAfter(world, world.f, lines), returned(lines));
});

const JUMPS = "jumper@Jump.example:2222,[2001:db8::7]:22,other-jump";

const PROXIES: ReadonlyArray<{ readonly name: string; readonly via?: string; readonly known: ReadonlyArray<string>; readonly unknown: ReadonlyArray<string> }> = [
  { name: "", known: [], unknown: ["jump.example", "other-jump"] },
  { name: "ProxyJump", via: JUMPS, known: ["jump.example", "other-jump", "2001:db8::7"], unknown: ["jumper", "jump.example.org"] },
  { name: "ProxyCommand", via: "nc proxy.example 22", known: [], unknown: ["proxy.example", "nc"] },
];

const ofPeer = (host: string, port = "22") => [
  `Connection to ${host} port ${port} timed out`,
  `Connection reset by ${host} port ${port}`,
  `Connection closed by ${host} port ${port}`,
];

const namingHost = (host: string) => [
  `${USER}@${host}: Permission denied (publickey).`,
  `No ED25519 host key is known for ${host} and you have requested strict checking.`,
  `No ED25519 host key is known for [${host}]:2222 and you have requested strict checking.`,
  `ssh: connect to host ${host} port 22: Connection refused`,
  ...ofPeer(host),
  `ssh: Could not resolve hostname ${host}: Name or service not known`,
];

const namingPort = (port: string) => [
  `ssh: connect to host ${HOST} port ${port}: Connection refused`,
  ...ofPeer(EXAMPLE_NAME, port),
  `No ED25519 host key is known for [${EXAMPLE_NAME}]:${port} and you have requested strict checking.`,
];

const namingUser = (user: string) => `${user}@${EXAMPLE_NAME}: Permission denied (publickey).`;

const namingPath = (path: string) => `Bad owner or permissions on ${path}`;

const UNKNOWN_HOSTS = [MARKER.toLowerCase(), "192.0.2.11", "192x0x2x10", "example-host-3", `x${HOST}`, `${HOST}x`, USER];

Given("ssh prints a line in the shape of one of ssh's known error messages, as in `id-connect-known-errors`", async (world: World) => {
  world.folder = await temporaryFolder(world, "sst-paths-");
  await write(join(world.folder, "config"), "");
});

Then(
  /^its variable parts are checked against what is known, not only their shape: a user name must be the Login user; a host must be the alias, the `HostName` that `ssh -G` reports, or a jump host from `via` \(or ssh's literal `UNKNOWN`, which it prints for a proxied connection\); a port must be a number from 0 to 65535; a local path must exist$/,
  async (world: World) => {
    const { folder } = world;
    for (const { name, via, known, unknown } of PROXIES) {
      const f = await startExample(world, via === undefined ? "" : `  ${name} ${via}\n`);
      const stated = via === undefined ? {} : { via };
      const shown = [
        ...[HOST, EXAMPLE_NAME, ...known].flatMap(namingHost),
        ...(via === undefined ? [] : ofPeer("UNKNOWN", "65535")),
        ...["0", "22", "65535"].flatMap(namingPort),
        ...[folder, join(folder, "config")].map(namingPath),
        namingUser(USER),
      ];
      const notShown = [
        ...[...UNKNOWN_HOSTS, ...unknown].flatMap(namingHost),
        ...(via === undefined ? ofPeer("UNKNOWN", "65535") : []),
        ...["65536", "99999", "100000", "-1", MARKER].flatMap(namingPort),
        ...[join(folder, MARKER), join(folder, "config", MARKER), "config", MARKER].map(namingPath),
        ...["root", MARKER, `${USER}x`, `x${USER}`, "Example-User"].map(namingUser),
      ];
      await expectShown(world, f, shown, stated);
      await expectNotShown(world, f, notShown, stated);
    }
  },
);

Then("a path that cannot be checked counts as not known, so its line is not shown and is counted with the other lines", async (world: World) => {
  world.context.skip(runsAsRoot, "root can check every path");
  const locked = join(world.folder, "locked");
  const line = namingPath(join(locked, "config"));
  await write(join(locked, "config"), "");
  const f = await startExample(world);
  expectText(await errorsAfter(world, f, [line, KNOWN_LINE]), returned([line, KNOWN_LINE]));
  world.context.onTestFinished(() => onLocal((fs) => fs.chmod(locked, 0o700)));
  await onLocal((fs) => fs.chmod(locked, 0o000));
  expectText(await errorsAfter(world, f, [line, MARKER, KNOWN_LINE]), `${returned([KNOWN_LINE])}\n${otherLines("2 other lines", HOST)}`);
});

Given("ssh printed other lines", async (world: World) => {
  const f = await startExample(world);
  const unknownHost = `ssh: connect to host ${MARKER} port 22: Connection refused`;
  const cases = [
    { count: "1 other line", lines: [unknownHost] },
    { count: "2 other lines", lines: [unknownHost, unknownHost] },
    { count: "12 other lines", lines: Array.from({ length: 12 }, (_, i) => `${MARKER} ${i}`) },
  ];
  const counted: World["counted"][number][] = [];
  for (const { count, lines } of cases) {
    counted.push({ count, tried: await errorsAfter(world, f, lines), known: "ssh exited with 255" });
    counted.push({ count, tried: await errorsAfter(world, f, [...lines, KNOWN_LINE]), known: KNOWN_LINE });
  }
  world.counted = counted;
});

Then(
  "the error says how many, that they are not shown because they can come from the Host, and that the Operator sees them by running `ssh <alias>` by hand",
  ({ counted }: World) => {
    expect(counted).toHaveLength(6);
    for (const { count, tried, known } of counted) expectText(tried, `${loginFailed(HOST, USER)}${known}\n${otherLines(count, HOST)}`);
  },
);

