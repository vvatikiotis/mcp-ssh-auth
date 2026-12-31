/**
 * Step definitions of the scenarios of `features/tools.feature` on the control socket: the MCP server's `ssh -O`
 * commands, a Connection that vanished, and what the MCP server does when ssh exits with 255.
 *
 * The scenarios on the `ssh -O` commands run on example-host-4, whose sshd logs each connection. The others run on
 * example-host-2. There a call's `step` is text that only the command of that step on the Host holds, or nothing for its
 * first step, and the Login user's ~/.bashrc, which bash reads before each command that ssh sends, exits with 255
 * or holds the command, as the files in HOOK say. The API profiles of example-host-2 have no API behind them: only
 * their forwards count.
 *
 * What no real master does on demand comes from a shell script run in place of the local ssh client: an answer of
 * `ssh -O check` that ssh does not give, or a socket that goes away between two checks. Such a script runs the real ssh
 * wherever ssh gives the answer. `EACCES` for the control socket comes from `failing-file-system.ts`.
 */
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { Given, Then, When } from "quickpickle";
import { expect } from "vitest";
import { shQuote } from "../../src/shell.ts";
import { connectExampleHost4 } from "../api-server.ts";
import { failingFileSystem } from "../failing-file-system.ts";
import { type Fixture, onLocal, runsAsRoot, textOf } from "../fixture.ts";
import { configOf } from "./config-include.ts";
import {
  connected,
  type DocString,
  exists,
  listHosts,
  mastersIn,
  onlyOne,
  type ProgramsWorld,
  type Server,
  startWithOwnPrograms,
} from "./example-hosts.ts";
import { localSshd, type ScenarioWorld } from "./servers.ts";
import { addToShellFile, EXIT_255 } from "./sudo.ts";
import {
  type LocalServer,
  loginsSeen,
  neededArguments,
  notOpen,
  type ProgramWatch,
  replaceInSshConfig,
  type Started,
  startOnLocalSshd,
  TOOLS_ON_A_CONNECTION,
  watchPrograms,
} from "./tool-calls.ts";

interface ControlCommand extends Started {
  readonly line: string;
  readonly command: string;
  readonly socket: string;
  readonly masterAlive: boolean;
  /** The ssh config that the block is in. */
  readonly configFile: string;
}

interface OnBlock extends LocalServer {
  readonly line: string;
}

interface Call {
  readonly tool: (typeof TOOLS_ON_A_CONNECTION)[number];
  readonly step: string;
}

interface Outcome extends Call {
  readonly text: string;
  readonly isError: boolean;
}

interface World extends ProgramsWorld {
  watch: ProgramWatch;
  commands: ReadonlyArray<ControlCommand>;
  connections: { readonly opened: number; readonly seen: number };
  blocks: ReadonlyArray<OnBlock>;
  before: Awaited<ReturnType<LocalServer["local"]["authCount"]>>;
  results: ReadonlyArray<string>;
  server: Server;
  socket: string;
  uncheckedFrom: number | undefined;
  outcomes: ReadonlyArray<Outcome>;
  expectCallFailed: () => void;
  logins: number;
  openedNow: number;
  mastersBefore: number;
}

/** The world of a step on the error of a socket that cannot be checked. */
export type UncheckedSocketWorld = Pick<World, "server" | "socket" | "outcomes">;

/** The world of a step on a Connection that must still work. */
export type UsableWorld = Pick<World, "server" | "openedNow" | "logins">;

const HOST = "example-host-2";
const SSH = "/usr/bin/ssh";
/** No `ControlMaster` line, and one with each of its values. */
export const CONTROL_MASTERS = ["none", "no", "yes", "ask", "auto", "autoask"].map((value) => (value === "none" ? "" : `ControlMaster ${value}`));
const LOG_LEVELS = ["QUIET", "FATAL", "ERROR", "INFO"].map((value) => `LogLevel ${value}`);
const REFUSED = "Connection refused";
const NO_SUCH_FILE = "No such file or directory";

const connectLine = (socket: string, reason: string) => `Control socket connect(${socket}): ${reason}`;

/** The error of `ssh_run` when the Connection to `host` vanished. */
export const vanishedText = (host: string) =>
  `The Connection to '${host}' vanished; the command may not have run, and ssh did not log in again. Call ssh_connect to open a new Connection.`;

/** Kill the masters of the MCP server, and wait until they are gone. */
export const killMasters = async (f: Fixture) => {
  const pids = mastersIn(f);
  expect(pids.length, "masters to kill").toBeGreaterThan(0);
  for (const pid of pids) process.kill(Number(pid), "SIGKILL");
  await expect.poll(() => mastersIn(f), { timeout: 10_000 }).toEqual([]);
};

/** The path of the MCP server's only control socket. */
export const controlSocketOf = async (f: Fixture) =>
  join(f.socketDir, onlyOne((await f.sockets()).filter((name) => name.startsWith("ctl-")), "control sockets"));

const optionAfter = (args: ReadonlyArray<string>, name: string) => args[args.indexOf(name) + 1];

const linesOf = ({ stderr }: Started) => stderr().split(/\r?\n/).filter(Boolean).join("\n");

/** Whether these are the arguments of an `ssh -O`, or of an `ssh -O <command>`. */
export const isControl = (args: ReadonlyArray<string>, command?: string) =>
  args.includes("-O") && (command === undefined || optionAfter(args, "-O") === command);

/** The control socket that the arguments of an ssh name. */
export const socketIn = (args: ReadonlyArray<string>) =>
  onlyOne(args.filter((arg) => arg.startsWith("ControlPath=")), "ControlPath options").replace("ControlPath=", "");

const runOnBlock = async (world: World, { f, local, line }: OnBlock) => {
  const run = (command: string) => f.callTool("ssh_run", { host: "example-host-4", command });
  const get = () => f.callTool("api_get", { profile: "app", path: "/a" });
  const close = async () => textOf(await f.callTool("ssh_close", { host: "example-host-4" }));
  const connectTo = async () => {
    await connectExampleHost4(f, local);
    return controlSocketOf(f);
  };
  const withoutMaster: string[] = [];
  const connectAndKillMaster = async () => {
    withoutMaster.push(await connectTo());
    await killMasters(f);
  };
  const closed = "Closed the Connection to 'example-host-4'.";

  const withMaster = await connectTo();
  expect(textOf(await get()), line).toBe("HTTP 200 OK\nok");
  expect(textOf(await run("exit 255")), line).toBe(EXIT_255);
  expect(await close(), line).toBe(closed);
  expect(mastersIn(f), line).toEqual([]);

  await connectAndKillMaster();
  expect(textOf(await run("true")), line).toBe(vanishedText("example-host-4"));
  await connectAndKillMaster();
  expect(textOf(await get()), line).toBe(vanishedText("example-host-4"));
  await connectAndKillMaster();
  expect(await close(), line).toBe(closed);

  const commands: ReadonlyArray<ControlCommand> = world.watch.started
    .filter(({ args }) => isControl(args) && [withMaster, ...withoutMaster].includes(socketIn(args)))
    .map((started) => {
      const socket = socketIn(started.args);
      return { ...started, line, command: String(optionAfter(started.args, "-O")), socket, masterAlive: socket === withMaster, configFile: configOf(f) };
    });
  for (const masterAlive of [true, false]) {
    const ran = commands.filter((command) => command.masterAlive === masterAlive).map(({ command }) => command);
    expect(new Set(ran), `ssh -O commands with '${line}', master alive: ${masterAlive}`).toEqual(new Set(["check", "exit", "forward"]));
  }
  return commands;
};

const startBlocks = async (world: World, lines: ReadonlyArray<string>) => {
  const blocks: OnBlock[] = [];
  for (const line of lines) blocks.push({ line, ...(await startOnLocalSshd(world, [line])) });
  world.blocks = blocks;
  return blocks;
};

const runControlCommands = async (world: World, lines: ReadonlyArray<string>) => {
  const blocks = await startBlocks(world, lines);
  const local = await localSshd();
  world.watch = watchPrograms(world);
  const before = await local.authCount();
  const commands = await Promise.all(blocks.map((block) => runOnBlock(world, block)));
  world.commands = commands.flat();
  world.connections = { opened: 4 * lines.length, seen: (await local.authCount()).connections - before.connections };
};

const withoutOption = (args: ReadonlyArray<string>, name: string) => {
  const at = args.indexOf(name);
  return at === -1 ? args : args.toSpliced(at, 2);
};

const asLogin = (args: ReadonlyArray<string>) => withoutOption(withoutOption(args, "-O"), "-L");

/** What `ssh -G` says of the options that the arguments of an ssh give. */
export const effectiveOptions = (args: ReadonlyArray<string>) => {
  const { status, stdout } = spawnSync(SSH, ["-G", ...asLogin(args)], { encoding: "utf8" });
  expect(status).toBe(0);
  return stdout.split("\n");
};

const expectNoLoginWith = async ({ args: started, configFile }: ControlCommand, local: LocalServer["local"]) => {
  expect(started.slice(0, 2)).toEqual(["-F", "/dev/null"]);
  const args = started.with(1, configFile);
  const login = (options: ReadonlyArray<string>) => spawnSync(SSH, [...options, "true"], { encoding: "utf8", timeout: 20_000 }).status;
  const before = await local.authCount();
  expect(login(asLogin(args))).toBe(255);
  expect(await local.authCount(), "the Host is not reached").toEqual(before);

  const proxyCommand = args.indexOf("ProxyCommand=/usr/bin/false");
  expect(args[proxyCommand - 1]).toBe("-o");
  expect(login(asLogin(args.toSpliced(proxyCommand - 1, 2)))).toBe(255);
  const reached = await local.authCount();
  expect(reached.connections).toBe(before.connections + 1);
  expect(reached.logins, "no login, also when the Host is reached").toBe(before.logins);

  expect(login(["-F", configFile, "-o", "BatchMode=yes", "-o", "LogLevel=ERROR", "example-host-4"])).toBe(0);
  expect((await local.authCount()).logins, "a login without these options").toBeGreaterThan(reached.logins);
};

Given(/^the MCP server runs an `ssh -O` command: `ssh -O check` on .*, `ssh -O exit` when .*, or `ssh -O forward` when .*$/, async (world: World) => {
  await runControlCommands(world, CONTROL_MASTERS);
});

const expectOnlyTheControlSocket = (world: World) => {
  expect(world.commands.length).toBeGreaterThan(0);
  for (const ran of world.commands.filter(({ masterAlive }) => !masterAlive)) {
    expect(linesOf(ran), `${ran.command} with '${ran.line}'`).toBe(connectLine(ran.socket, REFUSED));
  }
};

Then("it reaches only the control socket", (world: World) => {
  expectOnlyTheControlSocket(world);
});

Then("it never connects to the Host, whatever `ControlMaster` `~\\/.ssh\\/config` sets", (world: World) => {
  expect(world.connections.seen, "connections that the Host saw").toBe(world.connections.opened);
});

Then("it runs with `ControlMaster=no`, and with the options that stop any login should one still be tried", async (world: World) => {
  for (const { line, command, args } of world.commands) {
    const effective = effectiveOptions(args);
    expect(effective, `${command} with '${line}'`).toEqual(
      expect.arrayContaining(["controlmaster false", "batchmode yes", "preferredauthentications none", "proxycommand /usr/bin/false"]),
    );
    expect(effective.filter((option) => /^(password|kbdinteractive|pubkey|gssapi|hostbased)authentication (?!no$|false$)/.test(option))).toEqual([]);
    expect(effective.filter((option) => /^(password|kbdinteractive|pubkey)authentication (no|false)$/.test(option))).toHaveLength(3);
  }
  const local = await localSshd();
  for (const command of ["check", "exit", "forward"]) {
    const [ran] = world.commands.filter((one) => one.command === command);
    if (ran === undefined) throw new Error(`no ssh -O ${command} ran`);
    await expectNoLoginWith(ran, local);
  }
});

Given("the MCP server runs an `ssh -O` command, as in `id-tools-ssh-o-control-socket-only`", async (world: World) => {
  await runControlCommands(world, LOG_LEVELS);
});

const closeWithDebugLines = async (world: World) => {
  const { f, local } = await startOnLocalSshd(world, ["LogLevel INFO"]);
  await connectExampleHost4(f, local);
  const socket = await controlSocketOf(f);
  await replaceInSshConfig(f, "LogLevel INFO", "LogLevel DEBUG3");
  expect(textOf(await f.callTool("ssh_run", { host: "example-host-4", command: "true" })), "LogLevel DEBUG3 is read").toContain("debug3: ");
  await killMasters(f);
  await f.callTool("ssh_close", { host: "example-host-4" });
  const exit = onlyOne(world.watch.started.filter(({ args }) => isControl(args) && socketIn(args) === socket), "ssh -O commands");
  expect(linesOf(exit)).toBe(connectLine(socket, REFUSED));
};

Then("it runs with `LogLevel=ERROR`, whatever `~\\/.ssh\\/config` sets, so ssh always prints its line", async (world: World) => {
  await closeWithDebugLines(world);
  expectOnlyTheControlSocket(world);
  for (const { line, command, args } of world.commands) expect(effectiveOptions(args), `${command} with '${line}'`).toContain("loglevel ERROR");
});

Given("the MCP server's `ssh -O` commands reach only the control socket, as in `id-tools-ssh-o-control-socket-only`", (world: World) => {
  world.watch = watchPrograms(world);
});

const openOnBlocks = async (world: World, lines: ReadonlyArray<string>) => {
  const blocks = await startBlocks(world, lines);
  const local = await localSshd();
  const { connections } = await local.authCount();
  for (const { f } of blocks) {
    await connectExampleHost4(f, local);
    expect(mastersIn(f)).toHaveLength(1);
  }
  world.before = await local.authCount();
  expect(world.before.connections, "one connection for each server").toBe(connections + blocks.length);
};

const ASKS_OR_MAKES_A_MASTER = ["ControlMaster yes", "ControlMaster ask"];

Given("`ControlMaster yes` or `ControlMaster ask` in the Host's block of `~\\/.ssh\\/config`", async (world: World) => {
  await openOnBlocks(world, ASKS_OR_MAKES_A_MASTER);
});

Given("`ControlMaster yes` or `ControlMaster ask` in the Host's block", async (world: World) => {
  await openOnBlocks(world, ASKS_OR_MAKES_A_MASTER);
});

const onBlocks = async (world: World, tool: string, args: Record<string, unknown>) => {
  const results: string[] = [];
  for (const { f } of world.blocks) results.push(textOf(await f.callTool(tool, args)));
  world.results = results;
};

const expectNoNewConnection = async (world: World) => {
  const local = await localSshd();
  expect(await local.authCount()).toEqual(world.before);
};

const expectRanOnEachBlock = (world: World, command: string) => {
  const sockets = world.watch.started.filter(({ args }) => isControl(args, command)).map(({ args }) => socketIn(args));
  for (const { f, line } of world.blocks) {
    expect(sockets.some((socket) => socket.startsWith(`${f.socketDir}/`)), `ssh -O ${command} with '${line}'`).toBe(true);
  }
};

When("`ssh_close` closes the Connection", async (world: World) => {
  await onBlocks(world, "ssh_close", { host: "example-host-4" });
});

Then("the master exits, and ssh makes no new connection to the Host", async (world: World) => {
  expect(world.results).toEqual(world.blocks.map(() => "Closed the Connection to 'example-host-4'."));
  expectRanOnEachBlock(world, "exit");
  for (const { f, line } of world.blocks) expect(mastersIn(f), line).toEqual([]);
  await expectNoNewConnection(world);
});

When("the first `api_get` call of a profile opens its forward", async (world: World) => {
  await onBlocks(world, "api_get", { profile: "app", path: "/a" });
});

Then("the forward is added to the master, and ssh makes no new connection to the Host", async (world: World) => {
  expect(world.results).toEqual(world.blocks.map(() => "HTTP 200 OK\nok"));
  expectRanOnEachBlock(world, "forward");
  await expectNoNewConnection(world);
  for (const { f, line } of world.blocks) {
    expect((await f.sockets()).map((name) => name.slice(0, 4)).sort(), line).toEqual(["ctl-", "fwd-"]);
    await killMasters(f);
    const again = await f.callTool("api_get", { profile: "app", path: "/a" });
    expect(again.isError, `${line}: the forward ends with the master`).toBe(true);
  }
});

Given("the MCP server's `ssh -O` commands run with `LogLevel=ERROR`, as in `id-tools-ssh-o-log-level`", (world: World) => {
  world.context.skip(runsAsRoot, "root writes to a folder of any mode, so the master could bind the forward's socket");
  world.watch = watchPrograms(world);
});

Given("`LogLevel QUIET` in the Host's block", async (world: World) => {
  await openOnBlocks(world, ["LogLevel QUIET"]);
});

When("`ssh -O forward` fails", async (world: World) => {
  const { f } = onlyOne(world.blocks, "servers");
  await onLocal((fs) => fs.chmod(f.socketDir, 0o500));
  world.context.onTestFinished(() => onLocal((fs) => fs.chmod(f.socketDir, 0o700)));
  await onBlocks(world, "api_get", { profile: "app", path: "/a" });
});

Then("the call's error still gives ssh's line", (world: World) => {
  const { api } = onlyOne(world.blocks, "servers");
  const forward = onlyOne(world.watch.started.filter(({ args }) => isControl(args, "forward")), "ssh -O forward");
  const line = linesOf(forward).replace(/\.$/, "");
  expect(line).toMatch(/^mux_client_forward: forwarding request failed: \S/);
  expect(world.results).toEqual([
    `Could not add the forward to localhost:${api.port} on the Connection to 'example-host-4': ${line}. Nothing was sent.`,
  ]);
});

const HOOK = "/var/tmp/sst-hook";
const REMOTE = "/var/tmp/sst-tools-remote";
const WRITE_STEP = "/usr/bin/sudo";
const BASHRC_HOOK = `if [ -e ${HOOK}/step ]; then case "$BASH_EXECUTION_STRING" in *"$(cat ${HOOK}/step)"*) . ${HOOK}/run;; esac; fi`;

const CALLS: ReadonlyArray<Call> = [...TOOLS_ON_A_CONNECTION.map((tool) => ({ tool, step: "" })), { tool: "ssh_put_sudo", step: WRITE_STEP }];

const PROFILES = ["read", "written", "earlier"];

const moreProfiles = () =>
  PROFILES.map(
    (name) => `  ${name}:\n    host: ${HOST}\n    base_url: http://localhost:1\n    auth: { type: bearer, entry: api/app }\n    deny_paths: []\n`,
  ).join("");

const argumentsFor = ({ tool }: Call): Record<string, unknown> => {
  const profile = tool === "api_get" ? "read" : "written";
  const all = neededArguments({ host: HOST, address: "", rootHost: "", profile, remote: REMOTE });
  return all[tool];
};

const openConnection = async (world: World) => {
  await connected(world.server, HOST);
  world.openedNow += 1;
  world.socket = await controlSocketOf(world.server.f);
};

const startOnExampleHost2 = async (world: World) => {
  const fileSystem = failingFileSystem((method, path) =>
    method === "access" && path === world.socket && world.uncheckedFrom !== undefined && world.watch.started.slice(world.uncheckedFrom).some(isSshCall)
      ? "EACCES"
      : undefined,
  );
  const { server } = await startWithOwnPrograms(world, { moreProfiles, fileSystem });
  const { f, docker } = server;
  world.server = server;
  world.context.onTestFinished(() => {
    for (const pid of mastersIn(f)) process.kill(Number(pid), "SIGKILL");
  });
  docker.exec(`install -d -o example-user ${REMOTE} ${HOOK}`);
  world.context.onTestFinished(() => {
    docker.exec(`rm -rf ${REMOTE} ${HOOK} /tmp/ssh-secrets-mcp-*; pkill -f '[s]leep 41' || true`);
  });
  addToShellFile(world, docker, BASHRC_HOOK);
  await onLocal((fs) => fs.writeFileString(join(f.workDir, "upload"), "uploaded"));
  world.watch = watchPrograms(world);
  world.logins = loginsSeen(docker);
  world.openedNow = 0;
};

const isSshCall = ({ args }: Started) => args.includes("-T") || isControl(args, "forward");

const setHook = ({ server: { docker } }: World, step: string, run: string) =>
  docker.exec(`printf %s ${shQuote(run)} > ${HOOK}/run; printf %s ${shQuote(step)} > ${HOOK}/step`);

const clearHook = ({ server: { docker } }: World) => docker.exec(`rm -f ${HOOK}/step`);

type Script = (args: ReadonlyArray<string>) => string;

/** The shell command that runs the real ssh with these arguments. */
export const realSsh: Script = (args) => [SSH, ...args].map(shQuote).join(" ");

const outcomeOf = async (world: World, call: Call): Promise<Outcome> => {
  const result = await world.server.f.callTool(call.tool, argumentsFor(call));
  return { ...call, text: textOf(result), isError: result.isError ?? false };
};

const nameOf = ({ tool, step }: Call) => (step === "" ? tool : `${tool}, the write step`);

const exitsWith255 = async (world: World, call: Call, check: Script = realSsh) => {
  setHook(world, call.step, "exit 255");
  world.watch.replace((args) => (isControl(args, "forward") ? "exit 255" : isControl(args, "check") ? check(args) : undefined));
  const outcome = await outcomeOf(world, call);
  clearHook(world);
  world.watch.replace(() => undefined);
  expect(outcome.isError, nameOf(call)).toBe(true);
  return outcome;
};

const checksSoFar = (world: World) => world.watch.started.filter(({ args }) => isControl(args, "check"));

/** The Connection to example-host-2 is open. */
export const expectStillOpen = async ({ server: { f } }: Pick<World, "server">) => {
  const [entry] = await listHosts(f);
  expect(entry).toMatchObject({ host: HOST, connection_open: true });
};

/** The Connection to example-host-2 is open and works, and ssh did not log in again. */
export const expectUsable = async (world: UsableWorld) => {
  await expectStillOpen(world);
  const { f } = world.server;
  expect(textOf(await f.callTool("ssh_run", { host: HOST, command: "echo ran" }))).toBe("ran\n[exit 0]");
  expect(world.openedNow).toBe(1);
  await expectNoOtherLogin(world);
};

const expectForgotten = async ({ server: { f } }: World) => {
  const [entry] = await listHosts(f);
  expect(entry).toMatchObject({ host: HOST, connection_open: false });
  expect(await f.sockets()).toEqual([]);
  expect(textOf(await f.callTool("ssh_run", { host: HOST, command: "true" }))).toBe(notOpen(HOST));
};

const expectNoOtherLogin = async (world: UsableWorld) => {
  const { docker } = world.server;
  await expect.poll(() => loginsSeen(docker) - world.logins, { timeout: 10_000 }).toBe(world.openedNow);
};

const CALL_CONNECT = "Call ssh_connect to open a new Connection.";

const COPY_LEFT = {
  put: /^A copy of the file may be left on the Host, in a folder only the Login user and root can read\. Remove it with ssh_run: rm -rf -- "\$\{TMPDIR:-\/tmp\}"\/ssh-secrets-mcp-put-[0-9a-f-]+$/,
  putSudo: /^A copy of the file may be left on the Host, in a folder only root can read\. Remove it with ssh_run_sudo: rm -rf -- \/tmp\/ssh-secrets-mcp-put-[0-9a-f-]+$/,
  uploadFolder:
    /^A copy of the file may be left on the Host, in a folder only the Login user and root can read\. Remove it with ssh_run: rm -rf -- "\$\{TMPDIR:-\/tmp\}"\/ssh-secrets-mcp-up-[0-9a-f-]+$/,
};

/** After its first line, an error names only the copies of the file that `features/transfer.feature` lets it name. */
const expectOnlyCopiesAfterTheError = (outcome: Outcome, uploadFolderRemoved: boolean) => {
  const { tool, step, text } = outcome;
  const uploadFolder = uploadFolderRemoved ? [] : [COPY_LEFT.uploadFolder];
  const ofPutSudo = step === "" ? uploadFolder : [COPY_LEFT.putSudo, ...uploadFolder];
  const expected = tool === "ssh_put" ? [COPY_LEFT.put] : tool === "ssh_put_sudo" ? ofPutSudo : [];
  const lines = text.split("\n").slice(1);
  expect(lines, nameOf(outcome)).toHaveLength(expected.length);
  for (const [index, copy] of expected.entries()) expect(lines[index], nameOf(outcome)).toMatch(copy);
};

const expectVanishedError = (outcome: Outcome) => {
  const { text, ...call } = outcome;
  const { tool, step } = call;
  if (tool === "ssh_get" || tool === "ssh_get_sudo") {
    expect(text, nameOf(call)).toBe(`The Connection to '${HOST}' vanished during the transfer, and ssh did not log in again. ${CALL_CONNECT}`);
  } else if (tool === "ssh_put_sudo" && step === "") {
    const target = `${REMOTE}/put-sudo`;
    expect(text.split("\n")[0], nameOf(call)).toBe(
      `The Connection to '${HOST}' vanished during the upload to a temporary folder, before ${target} was written: ${target} was not changed, and ssh did not log in again. ${CALL_CONNECT}`,
    );
  } else if (tool === "ssh_put" || tool === "ssh_put_sudo") {
    const target = `${REMOTE}/${tool === "ssh_put" ? "put" : "put-sudo"}`;
    const [error] = text.split("\n");
    expect(error, nameOf(call)).toContain(`The Connection to '${HOST}' vanished while ${target} was being written, and ssh did not log in again. ${target} may be unchanged`);
    expect(error, nameOf(call)).toMatch(/ Call ssh_connect to open a new Connection\.$/);
  } else {
    expect(text, nameOf(call)).toBe(vanishedText(HOST));
  }
  expectOnlyCopiesAfterTheError(outcome, false);
};

/** Let the master of this control socket exit. */
export const exitMaster = ({ socket }: Pick<World, "socket">) => {
  expect(spawnSync(SSH, ["-F", "/dev/null", "-O", "exit", "-o", `ControlPath=${socket}`, "x"]).status).toBe(0);
};

const vanishDuring = async (world: World, call: Call, vanish: () => Promise<void> | void) => {
  const { f, docker } = world.server;
  docker.exec(`rm -f ${HOOK}/held`);
  setHook(world, call.step, `touch ${HOOK}/held; exec sleep 41`);
  const running = outcomeOf(world, call);
  running.catch(() => undefined);
  await expect.poll(() => docker.exec(`ls ${HOOK}`), { timeout: 10_000 }).toContain("held");
  await vanish();
  const outcome = await running;
  clearHook(world);
  expect(mastersIn(f)).toEqual([]);
  return outcome;
};

const RUN_CALL: Call = { tool: "ssh_run", step: "" };

const ON_THE_HOST = CALLS.filter(({ tool }) => !tool.startsWith("api_"));

const vanishDuringRequest = async ({ server: { f, local, api } }: World, tool: "api_get" | "api_write") => {
  await connectExampleHost4(f, local);
  const before = await local.authCount();
  api.reset();
  api.respond = () => undefined;
  const args = neededArguments({ host: "", address: "", rootHost: "", profile: "app", remote: "" })[tool];
  const running = f.callTool(tool, args);
  running.catch(() => undefined);
  await expect.poll(() => api.seen.length, { timeout: 10_000 }).toBe(1);
  await killMasters(f);
  const result = await running;
  expect(result.isError, tool).toBe(true);
  expect(textOf(result), tool).toMatch(/^The Connection to 'example-host-4' vanished; the request to API profile 'app' may not have been sent, and ssh did not log in again\. /);
  await f.callTool("ssh_close", { host: "example-host-4" });
  expect(await local.authCount(), tool).toEqual(before);
};

Given("the Connection vanished during or before a call", async (world: World) => {
  await startOnExampleHost2(world);
  const { f } = world.server;
  const outcomes: Outcome[] = [];
  for (const call of TOOLS_ON_A_CONNECTION.map((tool) => ({ tool, step: "" }))) {
    await openConnection(world);
    await killMasters(f);
    outcomes.push(await outcomeOf(world, call));
  }
  await openConnection(world);
  exitMaster(world);
  const afterExit = await outcomeOf(world, RUN_CALL);
  expect(afterExit.isError).toBe(true);
  expect(afterExit.text).toBe(notOpen(HOST));
  for (const call of ON_THE_HOST) {
    await openConnection(world);
    outcomes.push(await vanishDuring(world, call, () => killMasters(f)));
  }
  world.expectCallFailed = () => {
    expect(outcomes).toHaveLength(TOOLS_ON_A_CONNECTION.length + ON_THE_HOST.length);
    for (const outcome of outcomes) {
      expect(outcome.isError, nameOf(outcome)).toBe(true);
      expectVanishedError(outcome);
    }
  };
});

Then("the call fails", (world: World) => {
  world.expectCallFailed();
});

Then("ssh does not log in again by any method", async (world: World) => {
  await expectNoOtherLogin(world);
  for (const tool of ["api_get", "api_write"] as const) await vanishDuringRequest(world, tool);
  await openConnection(world);
  await expectNoOtherLogin(world);
});

Given("ssh exits with 255 after a call on a Connection", async (world: World) => {
  await startOnExampleHost2(world);
  await openConnection(world);
});

Given("its control socket exists but cannot be checked", async (world: World) => {
  const outcomes: Outcome[] = [];
  for (const call of CALLS) {
    world.uncheckedFrom = world.watch.started.length;
    outcomes.push(await exitsWith255(world, call));
    world.uncheckedFrom = undefined;
  }
  world.outcomes = outcomes;
});

const mayHaveRun = ({ tool, step }: Call) => {
  if (tool === "ssh_put_sudo" && step === "") return `The upload to a temporary folder may or may not have run; ${REMOTE}/put-sudo was not changed.`;
  if (tool === "ssh_put") return `${REMOTE}/put may be unchanged, fully written`;
  if (tool === "ssh_put_sudo") return `${REMOTE}/put-sudo may be unchanged, fully written`;
  return "The command may or may not have run.";
};

Then("the call fails, saying the command may or may not have run", (world: World) => {
  expect(new Set(world.outcomes.map(({ tool }) => tool))).toEqual(new Set(TOOLS_ON_A_CONNECTION));
  for (const outcome of world.outcomes) {
    expect(outcome.isError, nameOf(outcome)).toBe(true);
    expect(outcome.text, nameOf(outcome)).toContain(`Cannot tell whether the Connection to '${HOST}' vanished: ssh exited with 255, and `);
    expect(outcome.text, nameOf(outcome)).toContain(mayHaveRun(outcome));
    expectOnlyCopiesAfterTheError(outcome, outcome.step === WRITE_STEP);
  }
});

Then("the MCP server still counts the Connection as open: it never counts as vanished", async (world: World) => {
  for (const outcome of world.outcomes) expect(outcome.text, nameOf(outcome)).not.toContain(`The Connection to '${HOST}' vanished`);
  expect(checksSoFar(world)).toEqual([]);
  await expectUsable(world);
});

/** An error of `features/`, with the paths of the MCP server of `f` and its `socket` for the example paths. */
export const withPathsOf = (f: Fixture, socket: string, error: DocString) =>
  error
    .toString()
    .replaceAll(/\/tmp\/ssh-secrets-mcp-501\/Ab12Cd34Ef56Gh78\/(ctl-Ij90Kl12Mn34Op56|fwd-Qr78St90Uv12Wx34)/g, socket)
    .replaceAll("/tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78", f.socketDir)
    .replaceAll("/tmp/ssh-secrets-mcp-501", f.controlDir);

const isPut = ({ tool }: Call) => tool === "ssh_put" || tool === "ssh_put_sudo";

/** The calls that read nothing from a local file failed with this error of `features/`. */
export const expectExampleError = (world: UncheckedSocketWorld, error: DocString) => {
  const others = world.outcomes.filter((outcome) => !isPut(outcome));
  expect(others).toHaveLength(6);
  for (const outcome of others) expect(outcome.text, nameOf(outcome)).toBe(withPathsOf(world.server.f, world.socket, error));
};

/** The end of an error that names a socket that cannot be checked. */
export const operatorSentence = (f: Fixture) =>
  ` The Operator checks the control socket folder and the MCP server's subfolder with 'ls -ld ${f.controlDir} ${f.socketDir}' (Operator-Guide.md, "A control socket cannot be checked").`;

Then(/^it ends with the sentence on what the Operator checks \(see `id-unreadable-operator-check-sentence`\)$/, (world: World) => {
  const sentence = operatorSentence(world.server.f);
  for (const outcome of world.outcomes) expect(outcome.text.split("\n")[0]?.endsWith(sentence), nameOf(outcome)).toBe(true);
});

const removesTheSocketFirst = (socket: string) => (args: ReadonlyArray<string>) =>
  args.includes("-T") ? `${realSsh(args)}; code=$?; rm -f ${shQuote(socket)}; exit $code` : undefined;

const endOrphans = (world: World) => {
  const pids = mastersIn(world.server.f);
  expect(pids, "the master whose socket was removed").toHaveLength(1);
  for (const pid of pids) process.kill(Number(pid), "SIGKILL");
};

Given("its control socket is gone", async (world: World) => {
  const outcomes: Outcome[] = [];
  for (const [index, call] of ON_THE_HOST.entries()) {
    if (index > 0) await openConnection(world);
    outcomes.push(await vanishDuring(world, call, () => exitMaster(world)));
    expect(checksSoFar(world), `ssh -O check for ${nameOf(call)}`).toEqual([]);
    await expectForgotten(world);
  }
  await openConnection(world);
  setHook(world, "", "exit 255");
  world.watch.replace(removesTheSocketFirst(world.socket));
  outcomes.push(await outcomeOf(world, RUN_CALL));
  world.watch.replace(() => undefined);
  clearHook(world);
  endOrphans(world);
  for (const tool of ["api_get", "api_write"] as const) {
    await openConnection(world);
    const { socket } = world;
    world.watch.replace((args) => (isControl(args, "forward") ? `rm -f ${shQuote(socket)}; exit 255` : undefined));
    outcomes.push(await outcomeOf(world, { tool, step: "" }));
    world.watch.replace(() => undefined);
    endOrphans(world);
  }
  world.outcomes = outcomes;
});

Then("the Connection vanished", async (world: World) => {
  expect(new Set(world.outcomes.map(({ tool }) => tool))).toEqual(new Set(TOOLS_ON_A_CONNECTION));
  for (const outcome of world.outcomes) expectVanishedError(outcome);
  expect(checksSoFar(world)).toEqual([]);
  await expectForgotten(world);
  await openConnection(world);
  await expectNoOtherLogin(world);
});

Given("its control socket exists and can be checked", async (world: World) => {
  expect(await exists(world.socket)).toBe(true);
});

Then("the MCP server asks the master with `ssh -O check` on that control socket", async (world: World) => {
  for (const call of CALLS) {
    const before = checksSoFar(world).length;
    await exitsWith255(world, call);
    const { args, stderr } = onlyOne(checksSoFar(world).slice(before), `ssh -O check for ${nameOf(call)}`);
    expect(socketIn(args), nameOf(call)).toBe(world.socket);
    expect(stderr(), nameOf(call)).toContain(`Master running (pid=${onlyOne(mastersIn(world.server.f), "masters")})`);
  }
  await expectUsable(world);
});

/** The tools that run a command on a Host. */
export const RUN_TOOLS = ["ssh_run", "ssh_run_sudo"] as const;

const printsAndExits255 = (world: World, tool: (typeof RUN_TOOLS)[number], line: string) =>
  world.server.f.callTool(tool, { host: HOST, command: `echo '${line}' >&2; exit 255` });

const expectOwnResult = async (world: World) => {
  for (const tool of RUN_TOOLS) {
    for (const reason of [REFUSED, NO_SUCH_FILE]) {
      const line = connectLine(world.socket, reason);
      const result = await printsAndExits255(world, tool, line);
      expect(result.isError, tool).toBe(true);
      expect(textOf(result), tool).toBe(`${line}\n${EXIT_255}`);
      await expectStillOpen(world);
    }
  }
};

Then("it ignores any `Control socket connect` line in the call's output", async (world: World) => {
  await expectOwnResult(world);
  await expectUsable(world);
});

Then(/^`ssh -O check` reaches only the control socket, and ssh always prints its line, as for every `ssh -O` command \(.*\)$/, async (world: World) => {
  const { f, local } = await startOnLocalSshd(world, ["ControlMaster yes", "LogLevel QUIET"]);
  await connectExampleHost4(f, local);
  const socket = await controlSocketOf(f);
  await killMasters(f);
  const connections = await local.authCount();
  const before = checksSoFar(world).length;
  expect(textOf(await f.callTool("ssh_run", { host: "example-host-4", command: "true" }))).toBe(vanishedText("example-host-4"));
  const check = onlyOne(checksSoFar(world).slice(before), "ssh -O check");
  expect(linesOf(check)).toBe(connectLine(socket, REFUSED));
  expect(await local.authCount()).toEqual(connections);
});

const prints = (lines: ReadonlyArray<string>, end: string): Script => () => `printf '%s\\r\\n' ${lines.map(shQuote).join(" ")} >&2; ${end}`;

const NOTICE = "Pseudo-terminal will not be allocated because stdin is not a terminal.";

Given("`ssh -O check` answers", async (world: World) => {
  await expectStillOpen(world);
});

const cannotTell = ({ socket }: World, why: string) =>
  `Cannot tell whether the Connection to '${HOST}' vanished: ssh exited with 255, and ssh -O check on its control socket ${socket} failed: ${why}. The command may or may not have run.`;

Then(
  "ssh's line is its error output without empty lines and without the notice OpenSSH prints when its input is not a terminal",
  async (world: World) => {
    const around = (line: string) => prints(["", NOTICE, "", line, "", NOTICE], "exit 255");
    expect((await exitsWith255(world, RUN_CALL, around("another line"))).text).toBe(cannotTell(world, "another line"));
    expect((await exitsWith255(world, RUN_CALL, prints(["", NOTICE], "exit 255"))).text).toBe(cannotTell(world, "ssh exited with 255"));
    await expectUsable(world);
    for (const reason of [REFUSED, NO_SUCH_FILE]) {
      expectVanishedError(await exitsWith255(world, RUN_CALL, around(connectLine(world.socket, reason))));
      await expectForgotten(world);
      endOrphans(world);
      await openConnection(world);
    }
  },
);

Then("an extra line counts as any other answer, as in `id-tools-check-other-answer`", async (world: World) => {
  const line = connectLine(world.socket, REFUSED);
  for (const lines of [
    [line, "an extra line"],
    ["an extra line", line],
    [line, line],
  ]) {
    expect((await exitsWith255(world, RUN_CALL, prints(lines, "exit 255"))).text).toBe(cannotTell(world, lines.join("\n")));
    await expectStillOpen(world);
  }
});

Given("`ssh -O check` exits with 0", async (world: World) => {
  expect(spawnSync(SSH, ["-F", "/dev/null", "-O", "check", "-o", `ControlPath=${world.socket}`, "x"]).status).toBe(0);
});

Then(
  "the Connection is open, and the agent gets only the command's own result: its output, then the line of `id-run-exit-255`",
  async (world: World) => {
    await expectOwnResult(world);
    await expectUsable(world);
  },
);

Then("nothing else is added", async (world: World) => {
  const { f } = world.server;
  for (const tool of RUN_TOOLS) {
    expect(textOf(await f.callTool(tool, { host: HOST, command: "exit 255" })), tool).toBe(EXIT_255);
    expect(textOf(await f.callTool(tool, { host: HOST, command: "echo out; echo err >&2; exit 255" })), tool).toBe(`out\nerr\n${EXIT_255}`);
  }
});

const goneBeforeTheCheck: Script = (args) => `rm -f ${shQuote(socketIn(args))}; ${realSsh(args)}`;

Given(
  /^`ssh -O check` exits with 255, and ssh's line is exactly `Control socket connect\(<control socket path>\): Connection refused` or `Control socket connect\(<control socket path>\): No such file or directory`$/,
  async (world: World) => {
    const { f } = world.server;
    const outcomes: Outcome[] = [];
    const answers = [
      { reason: REFUSED, script: realSsh, tools: TOOLS_ON_A_CONNECTION },
      { reason: NO_SUCH_FILE, script: goneBeforeTheCheck, tools: [RUN_CALL.tool] },
    ];
    for (const { reason, script, tools } of answers) {
      for (const tool of tools) {
        if (outcomes.length > 0) await openConnection(world);
        await f.callTool("api_get", { profile: "earlier", path: "/a" });
        expect((await f.sockets()).map((name) => name.slice(0, 4)).sort(), tool).toEqual(["ctl-", "fwd-"]);
        await killMasters(f);
        world.watch.replace((args) => (isControl(args, "check") ? script(args) : undefined));
        const before = checksSoFar(world).length;
        outcomes.push(await outcomeOf(world, { tool, step: "" }));
        world.watch.replace(() => undefined);
        const check = onlyOne(checksSoFar(world).slice(before), `ssh -O check for ${tool}`);
        expect(linesOf(check), tool).toBe(connectLine(world.socket, reason));
        await expectForgotten(world);
      }
    }
    world.outcomes = outcomes;
  },
);

Then("the Connection vanished: the MCP server forgets it and removes its stale control socket and its forward sockets", async (world: World) => {
  await expectForgotten(world);
  expect(world.server.f.warnings).toEqual([]);
  await openConnection(world);
  await expectNoOtherLogin(world);
});

Then("the call fails with the vanished error of its tool", (world: World) => {
  expect(world.outcomes).toHaveLength(TOOLS_ON_A_CONNECTION.length + 1);
  for (const outcome of world.outcomes) {
    expect(outcome.isError, outcome.tool).toBe(true);
    expectVanishedError(outcome);
  }
});

const silentSocket = async (world: ScenarioWorld, folder: string) => {
  const path = join(folder, "silent");
  const accepted: Array<() => void> = [];
  const server = createServer((client) => accepted.push(() => client.destroy()));
  await new Promise<void>((resolve) => server.listen(path, resolve));
  world.context.onTestFinished(() => {
    for (const end of accepted) end();
    server.close();
  });
  return { path, accepted };
};

Given("`ssh -O check` gives any other answer, or none within 10 s", async (world: World) => {
  const { path, accepted } = await silentSocket(world, world.server.f.dir);
  setHook(world, "", "exit 255");
  world.watch.replace((args) => {
    if (isControl(args, "forward")) return "exit 255";
    return isControl(args, "check") ? realSsh(args.map((arg) => (arg.startsWith("ControlPath=") ? `ControlPath=${path}` : arg))) : undefined;
  });
  const started = performance.now();
  world.outcomes = await Promise.all(TOOLS_ON_A_CONNECTION.map((tool) => outcomeOf(world, { tool, step: "" })));
  expect(performance.now() - started).toBeGreaterThan(10_000);
  expect(accepted).toHaveLength(TOOLS_ON_A_CONNECTION.length);
  world.watch.replace(() => undefined);
  clearHook(world);
});

Then("the error has no sentence on what to do next", (world: World) => {
  for (const outcome of world.outcomes) {
    const [error] = outcome.text.split("\n");
    expect(error, nameOf(outcome)).not.toMatch(/The Operator|Call ssh_connect|Operator-Guide/);
    if (!isPut(outcome)) expect(outcome.text, nameOf(outcome)).toMatch(/failed: timed out after 10 s\. The command may or may not have run\.$/);
  }
});

Then("on example-host-2, when `ssh -O check` gives no answer within 10 s, the error is:", (world: World, error: DocString) => {
  expectExampleError(world, error);
});

/** Answers of `ssh -O check` from which the MCP server cannot tell whether the Connection vanished, and what it says of each. */
export const otherAnswers = (socket: string): ReadonlyArray<{ readonly script: Script; readonly why: string }> => [
  ...(runsAsRoot
    ? []
    : [
        {
          script: (args: ReadonlyArray<string>) =>
            `chmod 000 ${shQuote(socket)}; ${realSsh(args)}; code=$?; chmod 600 ${shQuote(socket)}; exit $code`,
          why: connectLine(socket, "Permission denied"),
        },
      ]),
  { script: prints(["A line of ssh."], "exit 255"), why: "A line of ssh" },
  { script: prints([connectLine(socket, REFUSED)], "exit 1"), why: connectLine(socket, REFUSED) },
  { script: prints([connectLine(`${socket}x`, REFUSED)], "exit 255"), why: connectLine(`${socket}x`, REFUSED) },
  { script: () => "exit 3", why: "ssh exited with 3" },
  { script: () => "exit 255", why: "ssh exited with 255" },
  { script: () => "kill -KILL $$", why: "ssh was stopped by a signal" },
];

Then(
  /^in place of `timed out after 10 s`, the error gives ssh's line, without a closing period, when `ssh -O check` answered, or `ssh exited with <n>` \(`ssh was stopped by a signal` when it has no exit code\) when it printed no line$/,
  async (world: World) => {
    for (const { script, why } of otherAnswers(world.socket)) {
      expect((await exitsWith255(world, RUN_CALL, script)).text).toBe(cannotTell(world, why));
      await expectStillOpen(world);
    }
    await expectUsable(world);
  },
);
