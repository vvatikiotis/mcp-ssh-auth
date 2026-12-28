/**
 * Step definitions of `features/connect.feature` on whether a Connection opens at all: the root check, the calls that
 * fail before the login, and one Connection per Host. Those on the login itself are in `connect-login.ts`; the Hosts are
 * those of `connect-hosts.ts`.
 */
import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Deferred, Effect, FileSystem, Layer } from "effect";
import { Given, Then, When } from "quickpickle";
import { expect } from "vitest";
import { type FailingCode, failingFileSystem } from "../failing-file-system.ts";
import { textOf } from "../fixture.ts";
import { fakeSsh } from "./config-include.ts";
import {
  type Attempts,
  COMMANDED,
  connectTo,
  type ConnectWorld,
  everyHostKey,
  EXAMPLE_ADDRESS,
  expectLogins,
  expectNoneOpen,
  expectNotConnected,
  HOST,
  indented,
  isMasterLogin,
  JUMP,
  JUMPED,
  type Login,
  LOGINS,
  ME,
  ON_A_ROUTE,
  opened,
  profileOn,
  recordCommands,
  type Refused,
  type Route,
  routeOf,
  type Side,
  SSH,
  startRoutes,
  startSide,
  startSides,
  startUsers,
  takeCommands,
  whileIdURuns,
  withoutUser,
} from "./connect-hosts.ts";
import { type DocString, listHosts, mastersIn, onlyOne } from "./example-hosts.ts";
import { dockerSshd } from "./servers.ts";
import { loginsSeen, neededArguments, notOpen, TOOLS_ON_A_CONNECTION, watchPrograms } from "./tool-calls.ts";
import { controlSocketOf, socketIn } from "./tools-control-socket.ts";

interface RefusedWith extends Refused {
  readonly error: string;
}

interface Checked extends Login {
  readonly loginUser: string;
  readonly result: CallToolResult;
  readonly logins: number;
  readonly commands: ReadonlyArray<string>;
}

interface Unchecked extends Refused {
  readonly code: string;
  readonly socket: string;
}

interface Together {
  readonly name: string;
  readonly side: Side;
  readonly results: ReadonlyArray<CallToolResult>;
  readonly opens: number;
}

interface World extends ConnectWorld {
  checked: ReadonlyArray<Checked>;
  side: Side;
  closed: CallToolResult;
  sides: ReadonlyArray<Side>;
  attempts: Attempts;
  refused: ReadonlyArray<RefusedWith>;
  unchecked: ReadonlyArray<Unchecked>;
  failsWith: FailingCode | undefined;
  server: Side;
  outcomes: ReadonlyArray<{ readonly tool: string; readonly step: string; readonly text: string }>;
  check: HeldCheck;
  together: ReadonlyArray<Together>;
}

const ROOT_BY_SSH_G = "named-by-ssh-g";

Given("`ssh_connect` or `ssh_connect_root` opens a Connection", async (world: World) => {
  const docker = await startUsers(world);
  recordCommands(world, docker);
  const sshGBin = await fakeSsh(world, `/usr/bin/ssh "$@" | sed 's/^user ${ROOT_BY_SSH_G}$/user root/'\nexit "\${PIPESTATUS[0]}"`);
  const users = ["example-user", "toor", ROOT_BY_SSH_G];
  const aliasOf = (user: string) => `host-of-${user}`;
  const sshConfig = users.map((user) => docker.hostBlock(aliasOf(user), user)).join("") + everyHostKey(docker.clientKey);
  const checked: Checked[] = [];
  for (const login of LOGINS) {
    const side = await startSide(world, login, users.map(aliasOf), sshConfig, { sshGBin });
    for (const loginUser of users) {
      const before = loginsSeen(docker);
      const result = await connectTo(side, aliasOf(loginUser));
      await expectLogins(docker, before, textOf(result).includes("Not connecting") ? 0 : 1);
      const commands = takeCommands(docker).filter((command) => command !== "keyuser: true");
      checked.push({ ...login, loginUser, result, logins: loginsSeen(docker) - before - 1, commands });
    }
  }
  world.checked = checked;
});

Then("the MCP server checks the name of the Login user from `ssh -G` before connecting", (world: World) => {
  const named = world.checked.filter(({ loginUser }) => loginUser === ROOT_BY_SSH_G);
  expect(named.map(({ tool, result, logins }) => ({ tool, text: textOf(result), logins }))).toEqual([
    {
      tool: "ssh_connect",
      text: `'host-of-${ROOT_BY_SSH_G}' logs in as root. Not connecting: use ssh_connect_root for a root Login user.`,
      logins: 0,
    },
    {
      tool: "ssh_connect_root",
      text: `Connected to 'host-of-${ROOT_BY_SSH_G}' as root (address ${world.docker.address}; login: keys).`,
      logins: 1,
    },
  ]);
  expect(named.flatMap(({ commands }) => commands), "commands on the Host").toEqual([]);
});

Then("when that name is not `root`, it runs `id -u` right after login", (world: World) => {
  const others = world.checked.filter(({ loginUser }) => loginUser !== ROOT_BY_SSH_G);
  expect(others.map(({ tool, loginUser, logins, commands }) => ({ tool, loginUser, logins, commands }))).toEqual(
    LOGINS.flatMap(({ tool }) => ["example-user", "toor"].map((loginUser) => ({ tool, loginUser, logins: 1, commands: [`${loginUser}: id -u`] }))),
  );
});

const NAMED_ROOT = [HOST, "example-host-3", "example-host-6"];

Given("a Login user named `root`", async (world: World) => {
  const docker = await startUsers(world);
  const sshConfig =
    docker.hostBlock(HOST, "root") +
    `${withoutUser(docker, "example-host-3")}Host example-host-3*\n  User root\n` +
    `${withoutUser(docker, "example-host-6")}${everyHostKey(docker.clientKey)}  User root\n`;
  world.side = await startSide(world, { tool: "ssh_connect_root", user: "root" }, NAMED_ROOT, sshConfig, {});
});

Then("`ssh_connect` fails and tells the agent to use `ssh_connect_root`, without connecting", async ({ side, docker }: World) => {
  const before = loginsSeen(docker);
  for (const host of NAMED_ROOT) {
    const result = await side.f.callTool("ssh_connect", { host, ...routeOf(side, host) });
    expect(result.isError, host).toBe(true);
    expect(textOf(result)).toBe(`'${host}' logs in as root. Not connecting: use ssh_connect_root for a root Login user.`);
  }
  await expectNoneOpen(side.f, "ssh_connect");
  await expectLogins(docker, before, 0);
  for (const host of NAMED_ROOT) await opened(side, host);
});

const startForUser = async (world: World, login: Login) => {
  const docker = await startUsers(world);
  recordCommands(world, docker);
  world.side = await startSide(world, login, [HOST], docker.hostBlock(HOST, login.user) + everyHostKey(docker.clientKey), {});
};

const expectNoCallCanUseIt = async ({ f, docker }: Side) => {
  const args = neededArguments({ host: HOST, address: docker.address, rootHost: HOST, profile: profileOn(HOST), remote: "/var/tmp" });
  for (const tool of TOOLS_ON_A_CONNECTION) {
    const result = await f.callTool(tool, args[tool]);
    expect(result.isError, tool).toBe(true);
    expect(textOf(result), tool).toBe(notOpen(HOST));
  }
  expect(textOf(await f.callTool("ssh_close", { host: HOST }))).toBe(`No Connection to '${HOST}' is open; nothing to close.`);
  expect(onlyOne(await listHosts(f), "Hosts")).toMatchObject({ host: HOST, connection_open: false });
};

const closesTheNewConnection = async ({ side, docker }: World) => {
  const before = loginsSeen(docker);
  const result = await whileIdURuns(
    docker,
    () => connectTo(side, HOST),
    async () => {
      expect(mastersIn(side.f), "the new Connection").toHaveLength(1);
      await expectNoCallCanUseIt(side);
    },
  );
  await expectNoneOpen(side.f, side.tool);
  await expectNoCallCanUseIt(side);
  expect(result.isError).toBe(true);
  expect(takeCommands(docker), "commands on the Host").toEqual([`${side.user}: id -u`]);
  await expectLogins(docker, before, 1);
  return result;
};

Given("a Login user not named `root`, whose user id is 0", async (world: World) => {
  await startForUser(world, { tool: "ssh_connect", user: "toor" });
});

Then(
  "`ssh_connect` fails and tells the agent to use `ssh_connect_root`, by closing the new Connection at once, before any other call can use it",
  async (world: World) => {
    expect(textOf(await closesTheNewConnection(world))).toBe(
      `'${HOST}' logs in as 'toor', whose user id is 0 (root). Closed the new Connection: use ssh_connect_root for a root Login user.`,
    );
    await opened({ ...world.side, tool: "ssh_connect_root" }, HOST);
  },
);

Given("a Login user that is not root", async (world: World) => {
  await startForUser(world, { tool: "ssh_connect_root", user: "example-user" });
});

Then(
  "`ssh_connect_root` logs in and runs `id -u`, then closes the new Connection at once, before any other call can use it",
  async (world: World) => {
    const result = await closesTheNewConnection(world);
    world.closed = result;
  },
);

const errorOfTheClosed = ({ closed }: World) => {
  expect(closed.isError).toBe(true);
  return textOf(closed);
};

Then("it fails and tells the agent to use `ssh_connect`", async (world: World) => {
  expect(errorOfTheClosed(world)).toMatch(/: use ssh_connect for a Login user that is not root\.$/);
  await opened({ ...world.side, tool: "ssh_connect" }, HOST);
});

Then("the error does not hold the user id, which comes from the Host \\(see `id-connect-id-u-output`)", (world: World) => {
  const uid = world.docker.exec("id -u example-user").trim();
  expect(uid).toMatch(/^[1-9]\d+$/);
  expect(errorOfTheClosed(world)).not.toContain(uid);
});

Then("for example-host-2, Login user example-user, the error is:", (world: World, error: DocString) => {
  expect(errorOfTheClosed(world)).toBe(error.toString());
});

const NOT_ALLOWLISTED = ["example-host-9", "EXAMPLE-HOST-2", "example-host", `${HOST} `, `${HOST},example-host-9`, "*", "", "constructor"];

Given("`host` is not in the Allowlist", async (world: World) => {
  const docker = await startUsers(world);
  const tried: Refused[] = [];
  const before = loginsSeen(docker);
  for (const login of LOGINS) {
    const everyHost = docker.hostBlock("*", login.user, indented(`IdentityFile ${docker.clientKey}`, "IdentitiesOnly yes"));
    const side = await startSide(world, login, [HOST], everyHost, {});
    for (const host of NOT_ALLOWLISTED) {
      tried.push({ name: `${login.tool} to '${host}'`, host, side, result: await side.f.callTool(login.tool, { host, address: docker.address }) });
    }
  }
  world.attempts = { tried, before };
});

Then("`ssh_connect` fails without connecting", async ({ attempts, docker }: World) => {
  await expectNotConnected(attempts, docker);
});

Then("for `example-host-9` the error is:", async ({ attempts }: World, error: DocString) => {
  for (const { name, host, side, result } of attempts.tried) {
    const expected = error.toString().replace("example-host-9", host).replace("/Users/example-user/.config/ssh-secrets-mcp/config.yaml", side.f.configFile);
    expect(textOf(result), name).toBe(expected);
  }
  expect(attempts.tried.filter(({ host }) => host === "example-host-9")).toHaveLength(LOGINS.length);
  for (const side of new Set(attempts.tried.map((one) => one.side))) await opened(side, HOST);
});

const LOCAL_USER_THAT_DOES_NOT_COUNT = {
  [HOST]: "",
  "example-host-3": `Host example-host-3*\n  User ${ME}\n`,
  "example-host-6": `Match originalhost example-host,example-host-6\n  User ${ME}\n`,
  "example-host-7": `Host other\n  User ${ME}\n`,
};

Given("the user name that `ssh -G` gives for the alias is the local username", async (world: World) => {
  const docker = await startUsers(world);
  world.context.onTestFinished(() => {
    docker.exec(`pkill -KILL -u ${ME}; userdel -rf ${ME}`);
  });
  docker.exec(
    `useradd -m -s /bin/bash -p '*' ${ME} && install -d -o ${ME} -m 0700 /home/${ME}/.ssh && ` +
      `install -o ${ME} -m 0600 /home/keyuser/.ssh/authorized_keys /home/${ME}/.ssh/authorized_keys`,
  );
});

Given("neither the Host's own block nor a `Host *` block sets `User`", async (world: World) => {
  const { docker } = world;
  const tried: Refused[] = [];
  const before = loginsSeen(docker);
  const hosts = Object.keys(LOCAL_USER_THAT_DOES_NOT_COUNT);
  const sshConfig =
    Object.entries(LOCAL_USER_THAT_DOES_NOT_COUNT)
      .map(([alias, elsewhere]) => withoutUser(docker, alias) + elsewhere)
      .join("") + everyHostKey(docker.clientKey);
  for (const login of LOGINS) {
    const side = await startSide(world, login, hosts, sshConfig, {});
    for (const host of hosts) tried.push({ name: `${login.tool} to ${host}`, host, side, result: await connectTo(side, host) });
  }
  world.attempts = { tried, before };
});

Then("it never falls back to the local username", async (world: World) => {
  const { docker } = world;
  expect(docker.log()).not.toContain(` for ${ME} from `);
  const accepted = (user: string): ReadonlyArray<string> => [
    `${docker.hostBlock(HOST, user)}${everyHostKey(docker.clientKey)}`,
    `${withoutUser(docker, HOST)}${everyHostKey(docker.clientKey)}  User ${user}\n`,
  ];
  const acceptedUnlessLocal = (user: string): ReadonlyArray<string> => [
    `${withoutUser(docker, HOST)}Host example-host-*\n  User ${user}\n${everyHostKey(docker.clientKey)}`,
    `${withoutUser(docker, HOST)}Match originalhost example-host,${HOST}\n  User ${user}\n${everyHostKey(docker.clientKey)}`,
    `User ${user}\n${withoutUser(docker, HOST)}${everyHostKey(docker.clientKey)}`,
  ];
  const configs = [
    ...accepted(ME).map((sshConfig) => ({ tool: "ssh_connect" as const, user: ME, sshConfig })),
    ...LOGINS.flatMap((login) => [...accepted(login.user), ...acceptedUnlessLocal(login.user)].map((sshConfig) => ({ ...login, sshConfig }))),
  ];
  for (const { sshConfig, ...login } of configs) await opened(await startSide(world, login, [HOST], sshConfig, {}), HOST);
  expect(docker.log()).toContain(`Accepted publickey for ${ME} from `);
});

Then("for example-host-2, with the local username `example-user`, the error is:", ({ attempts }: World, error: DocString) => {
  expect(attempts.tried).toHaveLength(8);
  for (const { name, host, result } of attempts.tried) {
    expect(textOf(result), name).toBe(error.toString().replace(HOST, host).replace("'example-user'", `'${ME}'`));
  }
});

const said = (via: string | undefined) => (via === undefined ? "absent" : `'${via}'`);

Given(
  /^`address` differs from `hostname:port` of `ssh -G`, or `via` differs from its `ProxyJump`\/`ProxyCommand` \(including one given and the other absent\)$/,
  async (world: World) => {
    const sides = await startRoutes(world);
    const before = loginsSeen(world.docker);
    const tried: RefusedWith[] = [];
    for (const side of sides) {
      const command = String(routeOf(side, COMMANDED).via);
      const addresses = ["192.0.2.11:22", "192.0.2.10:2222", "192.0.2.10", `${HOST}:22`, world.docker.address, ""];
      const cases: ReadonlyArray<{ readonly host: string; readonly stated: Partial<Route> }> = [
        ...addresses.map((address) => ({ host: HOST, stated: { address } })),
        { host: JUMPED, stated: { address: world.docker.address } },
        { host: HOST, stated: { via: JUMP } },
        { host: HOST, stated: { via: "none" } },
        ...[undefined, "example-host-9", `${JUMP}:22`, `keyuser@${JUMP}`, command].map((via) => ({ host: JUMPED, stated: { via } })),
        ...[undefined, JUMP, `${command} `, command.replace(SSH, "ssh")].map((via) => ({ host: COMMANDED, stated: { via } })),
      ];
      for (const { host, stated } of cases) {
        const right = routeOf(side, host);
        const error =
          stated.address === undefined
            ? `REFUSED: via ${said(stated.via)} differs from ~/.ssh/config, where ssh -G gives ${said(right.via)} (ProxyJump or ProxyCommand) for '${host}'. Not connecting. State the via that ssh_hosts reports, or leave it out when it reports none.`
            : `REFUSED: address '${stated.address}' differs from ~/.ssh/config, where ssh -G gives '${right.address}' for '${host}'. Not connecting. State the address that ssh_hosts reports.`;
        const args = Object.entries({ host, ...right, ...stated }).filter(([, value]) => value !== undefined);
        const result = await side.f.callTool(side.tool, Object.fromEntries(args));
        tried.push({ name: `${side.tool} to ${host} with ${JSON.stringify(stated)}`, side, host, error, result });
      }
    }
    world.refused = tried;
    world.attempts = { tried, before };
  },
);

Then("`ssh_connect` fails, naming both values, without connecting", async ({ refused, attempts, docker }: World) => {
  expect(refused).toHaveLength(2 * 18);
  for (const { name, result, error } of refused) expect(textOf(result), name).toBe(error);
  await expectNotConnected(attempts, docker);
  for (const side of new Set(refused.map((one) => one.side))) {
    expect(routeOf(side, HOST)).toEqual({ address: EXAMPLE_ADDRESS });
    for (const host of ON_A_ROUTE) await opened(side, host);
  }
});

Given("`address` and `via` match the values of `ssh -G`", async (world: World) => {
  world.docker = await dockerSshd(world);
});

Then("the MCP server opens one master connection for that Host and Login user", async (world: World) => {
  const sides = await startRoutes(world);
  for (const side of sides) {
    const { f, docker, user, tool } = side;
    for (const [index, host] of ON_A_ROUTE.entries()) {
      const before = loginsSeen(docker);
      const { address, via } = routeOf(side, host);
      const route = via === undefined ? `address ${address}` : `address ${address}, via ${via}`;
      expect(await opened(side, host), tool).toBe(`Connected to '${host}' as ${user} (${route}; login: keys).`);
      const masters = mastersIn(f);
      expect(masters, `${tool} to ${host}`).toHaveLength(index + 1);
      const run = () => f.callTool("ssh_run", { host, command: 'echo "$LOGNAME"' });
      for (const result of [await run(), ...(await Promise.all([run(), run()]))]) expect(textOf(result)).toBe(`${user}\n[exit 0]`);
      expect(mastersIn(f), `${tool} to ${host}, after three commands`).toEqual(masters);
      await expectLogins(docker, before, via === undefined ? 1 : 2);
    }
  }
});

const EXAMPLE_SOCKET = "/tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/ctl-Ij90Kl12Mn34Op56";

Given("the login succeeded", async (world: World) => {
  world.watch = watchPrograms(world);
  const fileSystem = failingFileSystem((method, path) => (method === "access" && basename(path).startsWith("ctl-") ? world.failsWith : undefined));
  world.sides = await startSides(world, { fileSystem });
  world.context.onTestFinished(() => {
    for (const { f } of world.sides) spawnSync("pkill", ["-f", "--", f.socketDir]);
  });
});

When("the control socket of the new Connection exists but cannot be checked", async (world: World) => {
  const before = loginsSeen(world.docker);
  const unchecked: Unchecked[] = [];
  for (const side of world.sides) {
    for (const code of ["EACCES", "EPERM", "no error code"] as const) {
      const started = world.watch.started.length;
      world.failsWith = code;
      const result = await connectTo(side, HOST);
      world.failsWith = undefined;
      const programs = world.watch.started.slice(started);
      const socket = socketIn(onlyOne(programs.filter(({ args }) => isMasterLogin(args)), "logins").args);
      const { stderr } = onlyOne(programs.filter(({ args }) => args.includes("-O") && args.includes("exit") && socketIn(args) === socket), "ssh -O exit");
      expect(stderr(), "the master's answer to ssh -O exit").toContain("Exit request sent.");
      unchecked.push({ name: `${side.tool}, ${code}`, side, host: HOST, result, code, socket });
    }
  }
  expect(unchecked).toHaveLength(6);
  world.unchecked = unchecked;
  const [server] = world.sides;
  if (server === undefined) throw new Error("no server of ssh_connect");
  world.server = server;
  world.outcomes = unchecked.filter(({ side }) => side === server).map(({ side, result }) => ({ tool: side.tool, step: "", text: textOf(result) }));
  expect(world.outcomes).toHaveLength(3);
  await expectLogins(world.docker, before, unchecked.length);
});

Then(
  "`ssh_connect` fails, the MCP server does not count the Connection as open, and it sends the new master `ssh -O exit`",
  async (world: World) => {
    for (const { name, result } of world.unchecked) expect(result.isError, name).toBe(true);
    for (const side of world.sides) {
      await expectNoneOpen(side.f, side.tool);
      const ownSockets = world.unchecked.filter((one) => one.side === side);
      const lineOf = ({ socket, code }: Unchecked) => `ssh-secrets-mcp: could not check ${socket}: ${code}`;
      expect(side.f.warnings.map((line) => line.replace(/(: no error code): access '.*'$/, "$1"))).toEqual(ownSockets.map(lineOf));
      expect(textOf(await side.f.callTool("ssh_run", { host: HOST, command: "true" }))).toBe(notOpen(HOST));
      await opened(side, HOST);
    }
  },
);

Then("the error says the login succeeded, and names the control socket and the error code", (world: World) => {
  for (const { name, result, side, socket, code } of world.unchecked) {
    expect(textOf(result), name).toContain(`Login to '${HOST}' as '${side.user}' succeeded, but the control socket ${socket} of the new Connection cannot be checked: ${code}.`);
  }
});

Then("for example-host-2 as example-user, with the error code `EACCES`, the error is:", (world: World, error: DocString) => {
  const withCode = world.unchecked.filter(({ code }) => code === "EACCES");
  expect(withCode).toHaveLength(LOGINS.length);
  for (const { name, result, side, socket } of withCode) {
    const expected = error
      .toString()
      .replaceAll("example-user", side.user)
      .replaceAll(EXAMPLE_SOCKET, socket)
      .replaceAll("/tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78", side.f.socketDir)
      .replaceAll("/tmp/ssh-secrets-mcp-501", side.f.controlDir);
    expect(textOf(result), name).toBe(expected);
  }
});

const alreadyOpen = (host: string, user: string, { address, via }: Route) =>
  `REFUSED: a Connection to '${host}' is already open (Login user ${user}, address ${address}${via === undefined ? "" : `, via ${via}`}). Only one Connection per Host: use it, or close it with ssh_close first. Nothing was opened.`;

const beingOpened = (host: string) =>
  `REFUSED: a Connection to '${host}' is being opened by another call. Only one Connection per Host; retry after it completes.`;

Given("a Connection to the Host is already open", async (world: World) => {
  world.sides = await startRoutes(world);
  for (const side of world.sides) for (const host of ON_A_ROUTE) await opened(side, host);
  await expect.poll(() => new Set(world.sides.map(({ f }) => mastersIn(f).length)), { timeout: 10_000 }).toEqual(new Set([ON_A_ROUTE.length]));
});

Then(
  /^`ssh_connect` fails and opens nothing, whatever the Login user of the open Connection \(root or not\), and whatever the call's `address` and `via`, even when they match the open Connection$/,
  async (world: World) => {
    const before = loginsSeen(world.docker);
    const refused: RefusedWith[] = [];
    for (const side of world.sides) {
      const masters = mastersIn(side.f);
      const programs = world.watch.count();
      for (const host of ON_A_ROUTE) {
        const right = routeOf(side, host);
        const error = alreadyOpen(host, side.user, right);
        for (const { tool } of LOGINS) {
          for (const route of [right, { ...right, address: "192.0.2.11:22" }, { ...right, via: "example-host-9" }, { address: right.address }]) {
            const result = await side.f.callTool(tool, { host, ...route });
            expect(result.isError, `${tool} to ${host}`).toBe(true);
            refused.push({ name: `${tool} to ${host} with ${JSON.stringify(route)}`, side, host, error, result });
          }
        }
      }
      expect(world.watch.count(), "programs started").toBe(programs);
      expect(mastersIn(side.f)).toEqual(masters);
    }
    await expectLogins(world.docker, before, 0);
    world.refused = refused;
  },
);

Then("the error names the open Connection's Login user and Route", ({ refused }: World) => {
  expect(refused).toHaveLength(2 * 3 * 2 * 4);
  for (const { name, error, result } of refused) expect(textOf(result), name).toBe(error);
});

Then("the open Connection stays open and usable", async (world: World) => {
  const before = loginsSeen(world.docker);
  for (const { f, user } of world.sides) {
    expect((await listHosts(f)).map((entry) => entry["connection_open"])).toEqual(ON_A_ROUTE.map(() => true));
    for (const host of ON_A_ROUTE) {
      expect(textOf(await f.callTool("ssh_run", { host, command: 'echo "$LOGNAME"' }))).toBe(`${user}\n[exit 0]`);
    }
  }
  await expectLogins(world.docker, before, 0);
});

Then("for example-host-2, open as example-user at the address 192.0.2.10:22, the error is:", ({ refused }: World, error: DocString) => {
  const onExample = refused.filter(({ host, side }) => host === HOST && side.user === "example-user");
  expect(onExample).toHaveLength(8);
  for (const { name, result } of onExample) expect(textOf(result), name).toBe(error.toString());
});

Given("a Connection to the Host is being opened by another call", async (world: World) => {
  world.sides = await startSides(world, {});
  const { docker } = world;
  const refused: RefusedWith[] = [];
  for (const side of world.sides) {
    const before = loginsSeen(docker);
    const first = await whileIdURuns(
      docker,
      () => connectTo(side, HOST),
      async () => {
        for (const { tool } of LOGINS) {
          for (const address of [docker.address, "192.0.2.11:22"]) {
            const result = await side.f.callTool(tool, { host: HOST, address });
            refused.push({ name: `${tool} at ${address}, during ${side.tool}`, side, host: HOST, error: beingOpened(HOST), result });
          }
        }
        expect(mastersIn(side.f)).toHaveLength(1);
      },
    );
    expect(first.isError ?? false, textOf(first)).toBe(false);
    expect(mastersIn(side.f)).toHaveLength(1);
    await expectLogins(docker, before, 1);
  }
  world.refused = refused;
});

Then("the call fails and opens nothing", ({ refused }: World) => {
  expect(refused).toHaveLength(8);
  for (const { name, error, result } of refused) {
    expect(result.isError, name).toBe(true);
    expect(textOf(result), name).toBe(error);
  }
});

Then("for example-host-2 the error is:", ({ refused }: World, error: DocString) => {
  expect(refused.length).toBeGreaterThan(0);
  for (const { name, result } of refused) expect(textOf(result), name).toBe(error.toString());
});

interface HeldCheck {
  socket: string | undefined;
  isHeld: boolean;
  readonly release: Deferred.Deferred<void>;
}

const holdsOneCheck = (held: () => HeldCheck) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return FileSystem.FileSystem.of({
        ...fs,
        access: (path, options) =>
          Effect.suspend(() => {
            const check = held();
            if (path !== check.socket) return fs.access(path, options);
            check.socket = undefined;
            check.isHeld = true;
            return Effect.andThen(Deferred.await(check.release), fs.access(path, options));
          }),
      });
    }),
  ).pipe(Layer.provide(NodeFileSystem.layer));

const newCheck = (): HeldCheck => ({ socket: undefined, isHeld: false, release: Deferred.makeUnsafe<void>() });

const closeTheConnection = async ({ f }: Side) => {
  await f.callTool("ssh_close", { host: HOST });
  await expectNoneOpen(f, "after ssh_close");
};

const atTheSameTime = async (side: Side): Promise<ReadonlyArray<Together>> => {
  const together: Together[] = [];
  for (const { tool: first } of LOGINS) {
    for (const { tool: second } of LOGINS) {
      const before = loginsSeen(side.docker);
      const results = await Promise.all([first, second].map((tool) => connectTo({ ...side, tool }, HOST)));
      await expectLogins(side.docker, before, 1);
      together.push({ name: `${first} and ${second} as ${side.user}`, side, results, opens: mastersIn(side.f).length });
      await closeTheConnection(side);
    }
  }
  return together;
};

const whileOneWaits = async (world: World, side: Side, releasedAt: "during the login" | "after the login"): Promise<Together> => {
  const { f, docker } = side;
  await opened(side, HOST);
  const socket = await controlSocketOf(f);
  process.kill(Number(onlyOne(mastersIn(f), "masters")), "SIGTERM");
  await expect.poll(() => f.sockets(), { timeout: 10_000 }).toEqual([]);
  const before = loginsSeen(docker);
  const check = newCheck();
  check.socket = socket;
  world.check = check;
  world.context.onTestFinished(async () => {
    await Effect.runPromise(Deferred.succeed(check.release, undefined));
  });
  const waits = connectTo(side, HOST);
  waits.catch(() => undefined);
  await expect.poll(() => check.isHeld, { timeout: 10_000 }).toBe(true);
  const release = async () => {
    await Effect.runPromise(Deferred.succeed(check.release, undefined));
    await waits;
  };
  const other = await whileIdURuns(docker, () => connectTo(side, HOST), releasedAt === "during the login" ? release : () => Promise.resolve());
  await release();
  await expectLogins(docker, before, 1);
  const together = { name: `${side.tool}, one waits until ${releasedAt}`, side, results: [await waits, other], opens: mastersIn(f).length };
  await closeTheConnection(side);
  return together;
};

Given("two `ssh_connect` calls for one Host run at the same time", async (world: World) => {
  world.check = newCheck();
  world.sides = await startSides(world, { fileSystem: holdsOneCheck(() => world.check) });
  const together: Together[] = [];
  for (const side of world.sides) {
    together.push(...(await atTheSameTime(side)));
    for (const releasedAt of ["during the login", "after the login"] as const) together.push(await whileOneWaits(world, side, releasedAt));
  }
  world.together = together;
});

const connectedResults = (results: ReadonlyArray<CallToolResult>) => results.filter((result) => textOf(result).startsWith(`Connected to '${HOST}'`));

Then("at most one opens a Connection, also when one waits on the check of an earlier Connection's control socket", ({ together }: World) => {
  expect(together).toHaveLength(12);
  for (const { name, results, opens } of together) {
    expect(results, name).toHaveLength(2);
    expect(connectedResults(results).length, name).toBe(opens);
    expect(opens, name).toBeLessThanOrEqual(1);
  }
  expect(together.filter(({ opens }) => opens === 1)).toHaveLength(8);
});

Then("the other fails with the error of `id-connect-already-open` or of `id-connect-being-opened`", ({ together, docker }: World) => {
  for (const { name, side, results } of together) {
    const errors = [alreadyOpen(HOST, side.user, { address: side.docker.address }), beingOpened(HOST)];
    const others = results.filter((result) => errors.includes(textOf(result)));
    expect(others, `${name}: ${results.map(textOf).join(" | ")}`).toHaveLength(1);
    expect(others[0]?.isError, name).toBe(true);
  }
  const waited = together.filter(({ name }) => name.includes("one waits")).map(({ results: [waits] }) => waits && textOf(waits));
  expect(waited).toEqual(
    LOGINS.flatMap(({ user }) => [beingOpened(HOST), alreadyOpen(HOST, user, { address: docker.address })]),
  );
});
