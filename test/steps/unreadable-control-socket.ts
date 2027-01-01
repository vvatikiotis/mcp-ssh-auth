/**
 * Step definitions of `features/unreadable.feature` on the control socket of a Connection. A locked folder around it
 * (`EACCES`) and a link to itself in its place (`ELOOP`) are real; the control socket that it had works again afterwards.
 * An error without a code comes from `failing-file-system.ts`, and so do the sockets that a call makes itself: no step can
 * lock the folder between the login and the check.
 *
 * `eachCall` has a call of each tool that needs a Connection, or opens or closes one: `rootHost` is for `ssh_connect_root`.
 *
 * On a Connection whose control socket is missing, ssh leaves its master behind, so each step ends that master.
 */
import { basename, join } from "node:path";
import { Given, Then, When } from "quickpickle";
import { expect } from "vitest";
import { connectExampleHost4 } from "../api-server.ts";
import { type FailingCode, failingFileSystem } from "../failing-file-system.ts";
import { type Fixture, onLocal, textOf } from "../fixture.ts";
import { callApi, callsOn } from "./config.ts";
import { expectLogins, HOST } from "./connect-hosts.ts";
import {
  apiProfile,
  connect,
  connected,
  decodeHosts,
  type DocString,
  exists,
  expectText,
  listHosts,
  lock,
  mastersIn,
  onlyOne,
  type Server,
  startWithOwnPrograms,
  type Tried,
} from "./example-hosts.ts";
import { loginsSeen, neededArguments, notOpen, TOOLS_ON_A_CONNECTION, watchPrograms } from "./tool-calls.ts";
import { controlSocketOf, expectStillOpen, operatorSentence, withPathsOf } from "./tools-control-socket.ts";
import {
  attempt,
  attemptsOf,
  type Break,
  breaksPaths,
  expectErrors,
  expectNothingDone,
  type Fault,
  MISSING,
  NO_CODE,
  type UnreadableWorld,
  type Way,
} from "./unreadable-paths.ts";

type Hosts = Awaited<ReturnType<typeof listHosts>>;

interface Named {
  readonly name: string;
  readonly text: string;
}

interface Failing {
  check: (socket: string) => FailingCode | undefined;
}

/** The world of the scenarios on the control socket. */
export interface SocketWorld extends UnreadableWorld {
  server: Server;
  failing: Failing;
  breaks: Break;
  /** The control sockets of the Connections to example-host-2 and example-host-4. */
  sockets: Readonly<Record<typeof HOST | typeof API_HOST, string>>;
  logins: number;
  faults: ReadonlyArray<Fault>;
  /** What `ssh_hosts` said while each fault was there. */
  listed: ReadonlyArray<Hosts>;
  missing: ReadonlyArray<Tried & { readonly tool: string; readonly host: string }>;
  /** The errors, and the problems of `ssh_hosts`, that name a socket. */
  named: ReadonlyArray<Named>;
  problems: ReadonlyArray<Named>;
}

const API_HOST = "example-host-4";
const KEY_ONLY = "example-host-5";
const ROOT = "example-host-8";
const REMOTE = "/var/tmp/sst-unreadable-socket";

const profileFor = (name: string, host: string, port: number) => apiProfile(port).replace("  app:", `  ${name}:`).replace(API_HOST, host);

const startWithSockets = async (world: SocketWorld) => {
  world.failing = { check: () => undefined };
  world.breaks = await breaksPaths(world);
  const { server } = await startWithOwnPrograms(world, {
    moreProfiles: (port) => profileFor("on-host", HOST, port) + profileFor("on-key-only", KEY_ONLY, port).replace("http:", "https:") + profileFor("new-forward", API_HOST, port),
    fileSystem: failingFileSystem((method, path) => (method === "access" ? world.failing.check(path) : undefined)),
  });
  world.server = server;
  world.context.onTestFinished(() => {
    for (const pid of mastersIn(server.f)) process.kill(Number(pid), "SIGKILL");
    server.docker.exec(`rm -rf ${REMOTE}`);
  });
  server.docker.exec(`install -d -m 0777 ${REMOTE}`);
  await onLocal((fs) => fs.writeFileString(join(server.f.workDir, "upload"), "uploaded"));
  return server;
};

const openConnections = async (world: SocketWorld) => {
  const { f, local } = world.server;
  await connected(world.server, HOST);
  const onHost = await controlSocketOf(f);
  await connectExampleHost4(f, local);
  const other = onlyOne((await f.sockets()).filter((name) => join(f.socketDir, name) !== onHost), "control sockets of example-host-4");
  world.sockets = { [HOST]: onHost, [API_HOST]: join(f.socketDir, other) };
  world.logins = loginsSeen(world.server.docker);
};

const eachCall = ({ f, docker }: Server, host: string, rootHost: string, profile: string) =>
  Object.entries(neededArguments({ host, address: docker.address, rootHost, profile, remote: REMOTE }))
    .filter(([tool]) => tool !== "ssh_hosts")
    .map(([tool, args]) => ({ tool, call: () => f.callTool(tool, args) }));

const tryAll = async (calls: ReturnType<typeof eachCall>) => {
  const tried: Tried[] = [];
  for (const { tool, call } of calls) tried.push({ name: tool, result: await call() });
  return tried;
};

const uncheckedSockets = (world: SocketWorld): ReadonlyArray<Way> => {
  const { server, sockets, breaks, failing } = world;
  return [
    { code: "EACCES", make: () => lock(world, server.f.socketDir) },
    {
      code: "ELOOP",
      make: async () => {
        const [first, second] = [await breaks(sockets[HOST], "ELOOP"), await breaks(sockets[API_HOST], "ELOOP")];
        return async () => {
          await first();
          await second();
        };
      },
    },
    {
      code: NO_CODE,
      make: () => {
        failing.check = (socket) => (Object.values(sockets).includes(socket) ? NO_CODE : undefined);
        return () => {
          failing.check = () => undefined;
        };
      },
    },
  ];
};

/** The error of a call on `host` whose control socket cannot be checked. */
export const uncheckedError = (f: Fixture, host: string, socket: string, code: string) =>
  `Cannot tell whether the Connection to '${host}' is still open: its control socket ${socket} cannot be checked: ${code}. ` +
  `Nothing was done on '${host}'.${operatorSentence(f)}`;

const uncheckedConnections = (world: SocketWorld): ReadonlyArray<Fault> => {
  const { f } = world.server;
  return uncheckedSockets(world).flatMap(({ code, make }) => [
    {
      what: HOST,
      code,
      make,
      calls: () => tryAll(eachCall(world.server, HOST, HOST, "on-host")),
      text: () => uncheckedError(f, HOST, world.sockets[HOST], code),
    },
    {
      what: API_HOST,
      code,
      make,
      calls: async () => {
        const tried = await callsOn(f, "app");
        world.listed = [...world.listed, await listHosts(f)];
        return tried;
      },
      text: () => uncheckedError(f, API_HOST, world.sockets[API_HOST], code),
    },
  ]);
};

const startWithConnections = async (world: SocketWorld) => {
  const server = await startWithSockets(world);
  await openConnections(world);
  world.listed = [];
  return server;
};

interface Missing {
  readonly tool: string;
  readonly host: string;
  readonly code: (typeof MISSING)[number];
  readonly call: () => Promise<Tried["result"]>;
}

const openAgain = async ({ f, docker }: Server, tool: string, host: string) => {
  const result = await f.callTool(tool, { host, address: docker.address });
  expect(textOf(result), tool).toMatch(new RegExp(`^Connected to '${host}'`));
  return controlSocketOf(f);
};

const callWithoutSocket = async ({ server, breaks }: SocketWorld, { tool, host, code, call }: Missing) => {
  const { f } = server;
  const socket = await openAgain(server, host === ROOT ? "ssh_connect_root" : "ssh_connect", host);
  const orphan = onlyOne(mastersIn(f), "masters");
  const undo = code === "ENOENT" ? () => undefined : await breaks(f.socketDir, code);
  if (code === "ENOENT") await onLocal((fs) => fs.remove(socket));
  const result = await call();
  await undo();
  await f.callTool("ssh_close", { host });
  await onLocal((fs) => fs.remove(socket, { force: true }));
  process.kill(Number(orphan), "SIGKILL");
  await expect.poll(() => mastersIn(f), { timeout: 10_000 }).toEqual([]);
  return { name: `${tool}, ${code}`, tool, host, result };
};

Given("the control socket of a Connection is missing", async (world: SocketWorld) => {
  const server = await startWithSockets(world);
  const calls = [
    ...eachCall(server, KEY_ONLY, ROOT, "on-key-only").map((one): Missing => ({ ...one, host: one.tool === "ssh_connect_root" ? ROOT : KEY_ONLY, code: "ENOENT" })),
    ...MISSING.map((code): Missing => ({ tool: "ssh_hosts", host: KEY_ONLY, code, call: () => server.f.callTool("ssh_hosts") })),
    { tool: "ssh_run", host: KEY_ONLY, code: "ENOTDIR", call: () => server.f.callTool("ssh_run", { host: KEY_ONLY, command: "true" }) } satisfies Missing,
  ];
  const missing: SocketWorld["missing"][number][] = [];
  for (const one of calls) missing.push(await callWithoutSocket(world, one));
  world.missing = missing;
});

Then("the Connection counts as closed", ({ missing, server }: SocketWorld) => {
  const closed = missing.filter(({ tool }) => TOOLS_ON_A_CONNECTION.some((one) => one === tool));
  expect(closed).toHaveLength(TOOLS_ON_A_CONNECTION.length + 1);
  expectText(closed, notOpen(KEY_ONLY));
  for (const { name, result } of closed) expect(result.isError, name).toBe(true);
  const others = (tool: string) => missing.filter((one) => one.tool === tool);
  const { address } = server.docker;
  expectText(others("ssh_close"), `No Connection to '${KEY_ONLY}' is open; nothing to close.`);
  expectText(others("ssh_connect"), `Connected to '${KEY_ONLY}' as keyuser (address ${address}; login: key-only).`);
  expectText(others("ssh_connect_root"), `Connected to '${ROOT}' as toor (address ${address}; login: keys).`);
  const lists = others("ssh_hosts");
  expect(lists).toHaveLength(MISSING.length);
  for (const { name, result } of lists) {
    const entries = decodeHosts(textOf(result));
    expect(entries, name).toContainEqual(expect.objectContaining({ host: KEY_ONLY, connection_open: false }));
    expect(entries, name).not.toContainEqual(expect.objectContaining({ connection_open: true }));
  }
});

Given("the control socket of a Connection exists but cannot be checked", async (world: SocketWorld) => {
  await startWithConnections(world);
  world.faults = uncheckedConnections(world);
});

When(
  "`ssh_run`, `ssh_run_sudo`, a transfer tool, `api_get`, `api_write`, `ssh_connect`, `ssh_connect_root` or `ssh_close` needs the Connection",
  (world: SocketWorld) => attempt(world, world.server, world.faults),
);

Then("the call fails and does nothing on the Host", async (world: SocketWorld) => {
  expect(attemptsOf(world).map(({ tried }) => tried.length)).toEqual([11, 2, 11, 2, 11, 2]);
  for (const { tried } of attemptsOf(world)) for (const { name, result } of tried) expect(result.isError, name).toBe(true);
  expectNothingDone(world);
  await expectLogins(world.server.docker, world.logins, 0);
});

/** While the control sockets could not be checked, and after that, both Connections are open; they still work. */
export const expectCountedAsOpen = async (world: SocketWorld) => {
  const { f } = world.server;
  expect(world.listed).toHaveLength(3);
  for (const entries of world.listed) {
    for (const host of [HOST, API_HOST]) expect(entries).toContainEqual(expect.objectContaining({ host, connection_open: true }));
  }
  await expectStillOpen(world);
  expectText([{ name: "ssh_run", result: await f.callTool("ssh_run", { host: HOST, command: "echo ran" }) }], "ran\n[exit 0]");
  expectText([await callApi(f, "api_get", "app")], "HTTP 200 OK\nok");
};

Then("the error names the control socket and the error code", expectErrors);

/** With `EACCES`, each call on example-host-2 failed with this error of `features/`. */
export const expectConnectionError = (world: SocketWorld, error: DocString) => {
  const { server, sockets } = world;
  const example = onlyOne(attemptsOf(world).filter(({ what, code }) => what === HOST && code === "EACCES"), "attempts with EACCES");
  expectText(example.tried, withPathsOf(server.f, sockets[HOST], error));
};

Given("the control socket of a Connection could not be checked", async (world: SocketWorld) => {
  await startWithConnections(world);
  await attempt(world, world.server, uncheckedConnections(world));
  expectErrors(world);
});

Given("a later check passes", async ({ sockets }: SocketWorld) => {
  for (const socket of Object.values(sockets)) expect(await exists(socket)).toBe(true);
});

Then("the Connection works as before", async (world: SocketWorld) => {
  const { server, logins } = world;
  const { f, docker, local } = server;
  const [masters, connections] = [mastersIn(f), await local.authCount()];
  expect(masters).toHaveLength(2);
  const works = eachCall(server, HOST, ROOT, "app").filter(({ tool }) => TOOLS_ON_A_CONNECTION.some((one) => one === tool));
  expect(works).toHaveLength(TOOLS_ON_A_CONNECTION.length);
  for (const { name, result } of await tryAll(works)) expect(result.isError ?? false, `${name}: ${textOf(result)}`).toBe(false);
  expect(textOf(await connect(server, HOST))).toMatch(/^REFUSED: a Connection to 'example-host-2' is already open /);
  expect(mastersIn(f), "the masters").toEqual(masters);
  await expectLogins(docker, logins, 0);
  expect(await local.authCount()).toEqual(connections);
  for (const host of [HOST, API_HOST]) {
    expectText([{ name: "ssh_close", result: await f.callTool("ssh_close", { host }) }], `Closed the Connection to '${host}'.`);
  }
  await expect.poll(() => mastersIn(f), { timeout: 10_000 }).toEqual([]);
});

const failsFor = (prefix: "ctl-" | "fwd-", from: (socket: string) => boolean) => (socket: string) =>
  basename(socket).startsWith(prefix) && from(socket) ? "EACCES" : undefined;

Given("an error of a call, or a `problem` of `ssh_hosts`, that names a socket that cannot be checked", async (world: SocketWorld) => {
  const { f } = await startWithConnections(world);
  const { failing, sockets } = world;
  const { started } = watchPrograms(world);
  const named: SocketWorld["named"][number][] = [];
  const nameSocket = async (name: string, check: Failing["check"], call: () => Promise<Tried["result"]>) => {
    failing.check = check;
    const result = await call();
    failing.check = () => undefined;
    expect(result.isError, name).toBe(true);
    named.push({ name, text: textOf(result) });
  };
  const everyControlSocket = failsFor("ctl-", () => true);
  for (const { tool, call } of eachCall(world.server, HOST, HOST, "on-host")) await nameSocket(tool, everyControlSocket, call);

  const before = started.length;
  const onceTheCommandRuns = failsFor("ctl-", () => started.slice(before).some(({ args }) => args.includes("-T")));
  await nameSocket("ssh exits with 255", onceTheCommandRuns, () => f.callTool("ssh_run", { host: HOST, command: "exit 255" }));
  const newSocket = failsFor("ctl-", (socket) => !Object.values(sockets).includes(socket));
  await nameSocket("a new Connection", newSocket, () => connect(world.server, KEY_ONLY));
  const everyForward = failsFor("fwd-", () => true);
  await nameSocket("a new forward", everyForward, () => f.callTool("api_get", { profile: "new-forward", path: "/a" }));
  expectText([await callApi(f, "api_get", "app")], "HTTP 200 OK\nok");
  await nameSocket("a forward that was there", everyForward, () => f.callTool("api_get", { profile: "app", path: "/a" }));

  failing.check = everyControlSocket;
  const problems = (await listHosts(f)).filter(({ connection_open }) => connection_open === true);
  failing.check = () => undefined;
  expect(problems).toHaveLength(2);
  world.problems = problems.map(({ host, problem }) => ({ name: `the problem of ${String(host)}`, text: String(problem) }));
  world.named = named;
});

Then(
  /^it ends with the same sentence, naming the control socket folder and the MCP server's subfolder in one `ls -ld` command, as in `id-unreadable-control-socket-unchecked`$/,
  ({ named, problems, server: { f } }: SocketWorld) => {
    expect(named).toHaveLength(11 + 4);
    for (const { name, text } of [...named, ...problems]) {
      expect(text, name).toMatch(/ cannot be checked: EACCES\. /);
      expect(text.slice(-operatorSentence(f).length), name).toBe(operatorSentence(f));
      expect(text.split("ls -ld "), name).toHaveLength(2);
    }
  },
);

Then("the stderr line of a clean-up does not", async (world: SocketWorld) => {
  const { failing, sockets, server: { f } } = world;
  let checks = 0;
  failing.check = failsFor("ctl-", () => {
    checks += 1;
    return checks > 1;
  });
  const closed = await f.callTool("ssh_close", { host: HOST });
  failing.check = () => undefined;
  expectText([{ name: "ssh_close", result: closed }], `Closed the Connection to '${HOST}'.`);
  const [ofNewConnection, ofClose, ...others] = f.warnings;
  expect(ofNewConnection).toMatch(/^ssh-secrets-mcp: could not check \S+\/ctl-[\w-]+: EACCES$/);
  expect(ofClose).toBe(`ssh-secrets-mcp: could not check ${sockets[HOST]}: EACCES`);
  expect(others).toEqual([]);
});
