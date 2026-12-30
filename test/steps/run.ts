/**
 * Step definitions of `features/run.feature`. The Hosts are those of `example-hosts.ts`; the commands run on example-host-2,
 * the Docker sshd, unless a step says otherwise.
 *
 * - Timeouts of 60 s and 120 s run out on fake timers, while a shell script runs in place of the local ssh client: it
 *   prints, and exits with 255 on SIGTERM, as ssh does. Shorter timeouts are real, on the real ssh.
 * - The commands of 51 sizes around 8 KB run on the machine's own ssh, some of which macOS's ssh fails to start. On every
 *   system, a script that prints ssh's lines and exits with 255 takes the place of the first try of a command, and the
 *   real ssh runs the next one.
 * - `/usr/bin/ssh` is missing, and no file descriptor is free, in a process of `src/main.ts` on example-host-4. ssh is
 *   started from a folder that is not there: the OS gives the same error for that as for a missing `/usr/bin/ssh`.
 * - No input gives a limit below 0 on the output kept in memory, so those steps use the MCP server's buffer and its text for
 *   the agent without a call.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { type CallToolResult, CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { Given, Then, When } from "quickpickle";
import { expect, vi } from "vitest";
import { shQuote } from "../../src/shell.ts";
import { TailBuffer } from "../../src/tail-buffer.ts";
import { onLocal, textOf } from "../fixture.ts";
import { importing, MAIN, onMachine } from "../main-process.ts";
import { type ConnectWorld, HOST, recordCommands, takeCommands } from "./connect-hosts.ts";
import { accountOf } from "./control-sockets.ts";
import { alive } from "./credentials.ts";
import {
  connected,
  type DocString,
  exists,
  expectNothingKept,
  expectText,
  onlyOne,
  type Server,
  startWithOwnPrograms,
  type Tried,
} from "./example-hosts.ts";
import { NO_FAKE_TIME_PER_POLL, useFakeTimeouts } from "./fake-time.ts";
import { localSshd } from "./servers.ts";
import { EXIT_255, localClients, localClientsOf, STOPPED_BY_SIGNAL, timedOut } from "./sudo.ts";
import { neededArguments, watchPrograms } from "./tool-calls.ts";
import { expectStillOpen, killMasters, realSsh, vanishedText } from "./tools-control-socket.ts";

interface World extends ConnectWorld {
  server: Server;
  tried: ReadonlyArray<Tried>;
  runOutTheTimeout: () => Promise<void>;
  signalTheClient: () => Promise<void>;
  exitWith255: () => Promise<void>;
  sendFdsFailures: ReadonlyArray<string>;
  kept: TailBuffer;
}

const REMOTE = "/var/tmp/sst-run";
const LONG_SLEEP = "sleep 47";
const SHORT = 3;

const start = async (world: World): Promise<Server> => {
  const { server } = await startWithOwnPrograms(world, {});
  const { docker } = server;
  world.server = server;
  world.docker = docker;
  world.context.onTestFinished(() => {
    docker.exec(`pkill -f '[s]${LONG_SLEEP.slice(1)}'; rm -rf ${REMOTE} /tmp/ssh-secrets-mcp-*`);
  });
  docker.exec(`install -d -o example-user ${REMOTE}`);
  recordCommands(world, docker);
  world.watch = watchPrograms(world);
  await connected(server, HOST);
  takeCommands(docker);
  return server;
};

const run = ({ server }: World, command: string, more: Record<string, unknown>): Promise<CallToolResult> =>
  server.f.callTool("ssh_run", { host: HOST, command, ...more });

const expectResult = (result: CallToolResult, text: string, isError: boolean, name: string) => {
  expect(textOf(result), name).toBe(text);
  expect(result.isError ?? false, name).toBe(isError);
};

const expectUsable = async (world: World) => {
  expectResult(await run(world, "echo again", {}), "again\n[exit 0]", false, "the Connection is still open");
};

/** Whether these are the arguments of a local ssh client that runs a command on a Host. */
export const isRemoteCommand = (args: ReadonlyArray<string>) => args.includes("-T");

const commandIn = (args: ReadonlyArray<string>) => String(args.at(-1));

const UNTIL_KILLED = `echo so far; touch ${REMOTE}/begun; ${LONG_SLEEP}`;

const begin = async (world: World, more: Record<string, unknown>) => {
  const { docker } = world;
  docker.exec(`rm -f ${REMOTE}/begun`);
  const ends = run(world, UNTIL_KILLED, more);
  ends.catch(() => undefined);
  await expect.poll(() => docker.exec(`ls ${REMOTE}`), { timeout: 10_000 }).toMatch(/^begun$/m);
  return { ends };
};

const signalClient = ({ server: { f } }: World, signal: "KILL" | "TERM" | "STOP") => {
  expect(localClients(f), "the local ssh client").toMatch(/^\d+\n$/);
  expect(spawnSync("pkill", [`-${signal}`, "-f", localClientsOf(f)]).status, signal).toBe(0);
};

const stoppedBy = async (world: World, signal: "KILL" | "TERM"): Promise<CallToolResult> => {
  const { ends } = await begin(world, {});
  signalClient(world, signal);
  return ends;
};

Given("a command starting with `-`", async (world: World) => {
  await start(world);
});

Then("it is the remote command, never an ssh option", async (world: World) => {
  const { f, docker } = world.server;
  const log = join(f.dir, "written-by-ssh");
  for (const command of ["-V", "-G", "-N", "-F/dev/null", `-E${log}`, "-- echo ran"]) {
    const fromTheShell = docker.exec(`bash -c ${shQuote(command)} 2>&1; printf '[exit %s]' $?`);
    expect(fromTheShell, `bash -c ${command}`).toMatch(/^bash: [^]+\n\[exit [1-9]\d*\]$/);
    expectResult(await run(world, command, {}), fromTheShell, true, command);
    const [firstWord] = command.split(" ");
    const throughSudo = await f.callTool("ssh_run_sudo", { host: HOST, command });
    expectResult(throughSudo, `/bin/sh: 1: ${firstWord}: not found\n[exit 127]`, true, `${command} through sudo`);
  }
  expect(await exists(log), "a file that an ssh option writes").toBe(false);
  await expectUsable(world);
});

Given("`ssh_run` runs a command", async (world: World) => {
  await start(world);
  world.runOutTheTimeout = () => runOutShortTimeouts(world);
  world.signalTheClient = () => stopWithSignals(world);
  world.exitWith255 = () => endWith255(world);
});

Then("the result is the combined stdout and stderr, then `[exit N]`", async (world: World) => {
  const cases = [
    { command: "echo out; sleep 0.5; echo err >&2; sleep 0.5; echo out again", text: "out\nerr\nout again\n[exit 0]", isError: false },
    { command: "echo out; exit 3", text: "out\n[exit 3]", isError: true },
    { command: "echo err >&2; exit 254", text: "err\n[exit 254]", isError: true },
    { command: "printf 'no final newline'", text: "no final newline\n[exit 0]", isError: false },
    { command: "true", text: "[exit 0]", isError: false },
  ];
  for (const { command, text, isError } of cases) expectResult(await run(world, command, {}), text, isError, command);
});

Then(
  /^another line replaces `\[exit N\]` after a timeout \(`id-run-timeout-line`\), when a signal stopped the local ssh client \(`id-run-signal`\), or after exit 255 \(`id-run-exit-255`\)$/,
  async (world: World) => {
    const timeout = await run(world, `echo so far; ${LONG_SLEEP}`, { timeout: SHORT });
    expectResult(timeout, `so far\n${timedOut(SHORT)}`, true, "a timeout");
    expectResult(await stoppedBy(world, "KILL"), `so far\n${STOPPED_BY_SIGNAL}`, true, "a signal");
    expectResult(await run(world, "echo so far; exit 255", {}), `so far\n${EXIT_255}`, true, "exit 255");
  },
);

Given("the command exits with a non-zero status, or times out", async (world: World) => {
  const tried: Tried[] = [];
  for (const status of [1, 2, 126, 254, 255]) tried.push({ name: `exit ${status}`, result: await run(world, `exit ${status}`, {}) });
  tried.push({ name: "a timeout", result: await run(world, LONG_SLEEP, { timeout: 1 }) });
  expect(tried.map(({ result }) => textOf(result))).toEqual(["[exit 1]", "[exit 2]", "[exit 126]", "[exit 254]", EXIT_255, timedOut(1)]);
  expectResult(await run(world, "exit 0", {}), "[exit 0]", false, "exit 0");
  world.tried = tried;
});

Then("the result is an error result", (world: World) => {
  expect(world.tried.length).toBeGreaterThan(0);
  for (const { name, result } of world.tried) expect(result.isError, name).toBe(true);
});

Given("an `ssh_run` call", async (world: World) => {
  await start(world);
});

const POLL = { interval: NO_FAKE_TIME_PER_POLL, timeout: 20_000 };

interface LongRun {
  readonly args: Record<string, unknown>;
  readonly seconds: number;
}

/** A shell script in place of the local ssh client: it writes its process id to `pidFile`, and exits with 255 on SIGTERM, as ssh does. */
export const endsOnSigterm = (pidFile: string) => {
  const file = shQuote(pidFile);
  return `trap 'exit 255' TERM; echo so far; echo $$ > ${file}.new; mv ${file}.new ${file}; while :; do sleep 1; done 2>/dev/null`;
};

const runOutLongTimeouts = async (world: World, runs: ReadonlyArray<LongRun>): Promise<ReadonlyArray<Tried>> => {
  const { f } = world.server;
  const pidFile = (n: string) => join(f.dir, `client-${n}`);
  world.watch.replace((args) => (isRemoteCommand(args) ? endsOnSigterm(pidFile(commandIn(args))) : undefined));
  const { advanceTo } = useFakeTimeouts(world);
  const calls = runs.map(({ args }, n) =>
    f.client.callTool({ name: "ssh_run", arguments: { host: HOST, command: String(n), ...args } }, CallToolResultSchema, { timeout: 600_000 }),
  );
  void Promise.allSettled(calls);
  const tried: Tried[] = [];
  for (const n of runs.keys()) await expect.poll(() => exists(pidFile(String(n))), POLL).toBe(true);
  for (const [n, { args, seconds }] of runs.entries()) {
    const name = `${JSON.stringify(args)}: ${seconds} s`;
    const pid = Number(await onLocal((fs) => fs.readFileString(pidFile(String(n)))));
    advanceTo(seconds * 1000 - 1);
    await f.callTool("ssh_hosts");
    expect(alive(pid), `${name}: the local client, 1 ms before`).toBe(true);
    advanceTo(seconds * 1000);
    await expect.poll(() => alive(pid), { ...POLL, message: `${name}: the local client` }).toBe(false);
    tried.push({ name, result: CallToolResultSchema.parse(await calls[n]) });
  }
  vi.useRealTimers();
  world.watch.replace(() => undefined);
  return tried;
};

Then("`timeout` is in seconds, {int} by default, up to {int}", async (world: World, byDefault: number, most: number) => {
  const started = performance.now();
  expectResult(await run(world, "sleep 1; echo ran", { timeout: 10 }), "ran\n[exit 0]", false, "1 s of 10 s");
  const between = performance.now();
  expect(between - started).toBeGreaterThan(900);
  expectResult(await run(world, LONG_SLEEP, { timeout: 2 }), timedOut(2), true, "2 s");
  const untilTimeout = performance.now() - between;
  expect(untilTimeout).toBeGreaterThan(1_900);
  expect(untilTimeout).toBeLessThan(30_000);
  expectResult(await run(world, "echo ran", { timeout: most }), "ran\n[exit 0]", false, `timeout ${most}`);

  const tried = await runOutLongTimeouts(world, [
    { args: {}, seconds: byDefault },
    { args: { timeout: most }, seconds: most },
  ]);
  expect(tried.map(({ result }) => textOf(result))).toEqual([`so far\n${timedOut(byDefault)}`, `so far\n${timedOut(most)}`]);
});

Given("an `ssh_run` call with a `timeout` above 120, or one that is not a positive whole number", async (world: World) => {
  await start(world);
  const before = world.watch.count();
  const tried: Tried[] = [];
  for (const timeout of [121, 120.5, 60_000, 0, -5, 1.5, "60", null]) {
    tried.push({ name: JSON.stringify(timeout), result: await run(world, `touch ${REMOTE}/ran`, { timeout }) });
  }
  world.tried = tried;
  expect(world.watch.count(), "programs started").toBe(before);
});

Then("the call fails without running, naming the allowed range", async (world: World) => {
  expect(world.tried).toHaveLength(8);
  for (const { name, result } of world.tried) {
    expectResult(result, `timeout must be a whole number of seconds from 1 to 120; got ${name}. Nothing was run.`, true, name);
  }
  expect(takeCommands(world.docker), "commands on the Host").toEqual([]);
  await expectUsable(world);
  expect(takeCommands(world.docker), "commands on the Host").toEqual(["example-user: echo again"]);
});

const STUBBORN = 8;

const runOutShortTimeouts = async (world: World) => {
  const { f } = world.server;
  world.context.onTestFinished(() => {
    spawnSync("pkill", ["-KILL", "-f", localClientsOf(f)]);
  });
  const stubborn = await begin(world, { timeout: STUBBORN });
  signalClient(world, "STOP");
  const usual = await begin(world, { timeout: SHORT });
  const job = await run(world, `nohup sh -c 'sleep ${SHORT + 1}; echo done > ${REMOTE}/job' >/dev/null 2>&1 &`, { timeout: SHORT });
  expectResult(job, "[exit 0]", false, "a job in the background");
  world.tried = [
    { name: "a client that ends on SIGTERM", result: await usual.ends },
    { name: "a client that does not", result: await stubborn.ends },
  ];
};

Given("`ssh_run` runs a command with a timeout of 60 s", async (world: World) => {
  await start(world);
  world.runOutTheTimeout = async () => {
    world.tried = await runOutLongTimeouts(world, [{ args: { timeout: 60 }, seconds: 60 }]);
  };
});

When("its timeout runs out", async (world: World) => {
  await world.runOutTheTimeout();
});

Then("the local client is killed", async (world: World) => {
  expect(world.tried.map(({ result }) => textOf(result))).toEqual([`so far\n${timedOut(SHORT)}`, `so far\n${timedOut(STUBBORN)}`]);
  expect(localClients(world.server.f)).toBe("");
  expect(world.docker.exec(`pgrep -xf '${LONG_SLEEP}' || true`), "the remote process, which would have ended the client").not.toBe("");
  await expect
    .poll(async () => textOf(await run(world, `cat ${REMOTE}/job 2>/dev/null || echo not yet`, {})), { timeout: 15_000, interval: 200 })
    .toBe("done\n[exit 0]");
});

Then("the result is the output so far, then this line in place of `[exit N]`:", async (world: World, line: DocString) => {
  expectText(world.tried, `so far\n${line.toString()}`);
  const onRealSsh = await run(world, `echo so far; ${LONG_SLEEP}`, { timeout: SHORT });
  expectResult(onRealSsh, `so far\n${line.toString().replace("60 s", `${SHORT} s`)}`, true, "on the real ssh");
});

const stopWithSignals = async (world: World) => {
  world.tried = [{ name: "SIGKILL", result: await stoppedBy(world, "KILL") }];
  expectResult(await stoppedBy(world, "TERM"), `so far\n${EXIT_255}`, true, "SIGTERM");
};

When("a signal that the MCP server did not send stops the local ssh client", async (world: World) => {
  await world.signalTheClient();
});

const MAX_SESSIONS = 10;

const expectNoMoreSessions = async (world: World) => {
  const { docker, watch } = world;
  docker.exec(`install -d -o example-user ${REMOTE}/held`);
  const holding = Array.from({ length: MAX_SESSIONS }, (_, n) =>
    run(world, `touch ${REMOTE}/held/${n}; while [ -d ${REMOTE}/held ]; do sleep 0.1; done; echo held`, {}),
  );
  void Promise.allSettled(holding);
  await expect.poll(() => docker.exec(`ls ${REMOTE}/held | wc -l`).trim(), { timeout: 10_000 }).toBe(String(MAX_SESSIONS));
  const before = watch.started.length;
  const refused = await run(world, "echo ran", {});
  const client = onlyOne(watch.started.slice(before).filter(({ args }) => isRemoteCommand(args)), "local ssh clients");
  docker.exec(`rm -r ${REMOTE}/held`);
  for (const [n, held] of holding.entries()) expectResult(await held, "held\n[exit 0]", false, `session ${n}`);
  expect(client.stderr()).toMatch(/session request failed: Session open refused by peer/);
  expectResult(refused, `${client.stderr()}${EXIT_255}`, true, "no session");
};

const endWith255 = async (world: World) => {
  await expectNoMoreSessions(world);
  world.tried = [
    { name: "the remote command", result: await run(world, "echo so far; exit 255", {}) },
    { name: "SIGTERM", result: await stoppedBy(world, "TERM") },
  ];
};

When(/^ssh exits with 255, and the Connection is still open \(see `id-tools-check-open`\)$/, async (world: World) => {
  await world.exitWith255();
  await expectStillOpen(world);
});

Then("the result is an error result: the output so far, then this line in place of `[exit N]`:", (world: World, line: DocString) => {
  expectText(world.tried, `so far\n${line.toString()}`);
  for (const { name, result } of world.tried) expect(result.isError, name).toBe(true);
});

const REASONS = { missing: "spawn /usr/bin/ssh ENOENT", "no-file-descriptor": "spawn /usr/bin/ssh EMFILE" };

const SSH_CANNOT_START = importing(`
  import childProcess from "node:child_process";
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  const { spawn } = childProcess;
  const withoutFileDescriptors = (start) => {
    const taken = [];
    try {
      for (;;) taken.push(fs.openSync("/dev/null"));
    } catch {}
    try {
      return start();
    } finally {
      for (const one of taken) fs.closeSync(one);
    }
  };
  childProcess.spawn = (file, args, options) => {
    const reason = args.at(-1).split(" # ")[1];
    if (reason === "missing") return spawn(file, args, { ...options, cwd: "/nonexistent" });
    if (reason === "no-file-descriptor") return withoutFileDescriptors(() => spawn(file, args, options));
    return spawn(file, args, options);
  };
  syncBuiltinESMExports();
`);

const startWhereSshCannotStart = async (world: World) => {
  const { machine, folder } = await accountOf(world);
  world.context.onTestFinished(() => {
    spawnSync("pkill", ["-f", "--", `${folder}/`]);
  });
  const client = new Client({ name: "test", version: "0" });
  world.context.onTestFinished(() => client.close());
  const nodeArgs = [...SSH_CANNOT_START, ...onMachine(machine), MAIN];
  await client.connect(
    new StdioClientTransport({
      command: "/bin/sh",
      args: ["-c", 'ulimit -n 256; exec "$0" "$@"', process.execPath, ...nodeArgs],
      env: { HOME: machine.accountHome },
      stderr: "ignore",
    }),
  );
  const call = async (name: string, args: Record<string, unknown>) =>
    CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  const host = "example-host-4";
  expect(textOf(await call("ssh_connect", { host, address: (await localSshd()).address }))).toMatch(/^Connected to /);
  return { home: machine.accountHome, run: (command: string) => call("ssh_run", { host, command }) };
};

Given("the local ssh client cannot start", async (world: World) => {
  const command = `touch ${REMOTE}/ran; : ${"x".repeat(3_000_000)}`;
  world.tried = [{ name: "too long", result: await run(world, command, {}) }];
});

Then(
  /^nothing runs on the Host, and the call fails with "(The local ssh client did not start: )<reason>(\. Nothing was run on ')<host>('\.)"$/,
  async (world: World, before: string, between: string, after: string) => {
    expectText(world.tried, `${before}spawn E2BIG${between}${HOST}${after}`);
    expect(takeCommands(world.docker), "commands on the Host").toEqual([]);
    await expectUsable(world);

    const { home, run: runOnExampleHost4 } = await startWhereSshCannotStart(world);
    const marker = join(home, "ran");
    for (const [name, reason] of Object.entries(REASONS)) {
      const failed = await runOnExampleHost4(`touch ${marker} # ${name}`);
      expectResult(failed, `${before}${reason}${between}example-host-4${after}`, true, name);
      expect(await exists(marker), `${name}: the command ran`).toBe(false);
      expectResult(await runOnExampleHost4("echo again"), "again\n[exit 0]", false, `after ${name}`);
    }
    expectResult(await runOnExampleHost4(`touch ${marker}`), "[exit 0]", false, "ssh starts");
    expect(await exists(marker)).toBe(true);
  },
);

Then("on example-host-2, for a command that is too long for the operating system, the error is:", (world: World, error: DocString) => {
  expectText(world.tried, error.toString());
  for (const { result } of world.tried) expect(result.isError).toBe(true);
});

/** The numbers `from` to `to`, one in a line. */
export const linesUpTo = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `${from + i}\n`).join("");

/** The numbers `from` to `to`, each in a line of 101 bytes. */
export const longLines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `${String(from + i).padStart(100, "0")}\n`).join("");

/** The line that says that output was cut: what the agent gets, and of how much. */
export const notice = (shown: string, of: string) => `[Output truncated: showing the last ${shown}${of}]\n`;

/** The end of `notice` when the output was more than 1 MB. */
export const KEPT_1_MB = "; the MCP server kept only the last 1 MB of the output";

const bytesOf = (count: number) => `head -c ${count} /dev/zero | tr '\\0' y`;

/** The most bytes of output that the agent gets. */
export const KB_50 = 51_200;
/** The most bytes of output that the MCP server keeps. */
export const MB_1 = 1_048_576;

interface Cut {
  readonly name: string;
  readonly command: string;
  readonly text: string;
}

Then("the agent gets the last 2000 lines or the last 50 KB of the output, whichever is smaller", async (world: World) => {
  const last50Kb = (text: string) => text.slice(-KB_50);
  const cases: ReadonlyArray<Cut> = [
    { name: "2000 lines", command: "seq 1 2000", text: linesUpTo(1, 2000) },
    { name: "2001 lines", command: "seq 1 2001", text: notice("2000 lines (8896 bytes)", " of 2001 lines (8898 bytes)") + linesUpTo(2, 2001) },
    {
      name: "2500 lines on both streams",
      command: "seq 1 1500; sleep 0.5; seq 1501 2500 >&2",
      text: notice("2000 lines (9501 bytes)", " of 2500 lines (11393 bytes)") + linesUpTo(501, 2500),
    },
    { name: "50 KB", command: bytesOf(KB_50), text: `${"y".repeat(KB_50)}\n` },
    { name: "50 KB and a byte", command: bytesOf(KB_50 + 1), text: `${notice("1 lines (51200 bytes)", " of 1 lines (51201 bytes)")}${"y".repeat(KB_50)}\n` },
    {
      name: "more than 50 KB in fewer than 2000 lines",
      command: "seq -f '%0100.0f' 1 1000",
      text: notice("507 lines (51200 bytes)", " of 1000 lines (101000 bytes)") + last50Kb(longLines(1, 1000)),
    },
    {
      name: "more than 50 KB in the last 2000 lines",
      command: "seq -f '%0100.0f' 1 3000",
      text: notice("507 lines (51200 bytes)", " of 3000 lines (303000 bytes)") + last50Kb(longLines(1, 3000)),
    },
  ];
  for (const { name, command, text } of cases) expectResult(await run(world, command, {}), `${text}[exit 0]`, false, name);
});

/** The most memory that the buffers of this process, so of the MCP server too, take until `call` ends. */
export const mostBufferMemoryDuring = async (call: Promise<unknown>) => {
  let most = 0;
  let ended = false;
  const watched = call.finally(() => (ended = true));
  watched.catch(() => undefined);
  const look = () => {
    most = Math.max(most, process.memoryUsage().arrayBuffers);
    return ended;
  };
  await expect.poll(look, { interval: 5, timeout: 55_000 }).toBe(true);
  return most;
};

Then("the MCP server keeps at most the last 1 MB in memory", async (world: World) => {
  const all = `${notice("1 lines (51200 bytes)", " of 1 lines (1048576 bytes)")}${"y".repeat(KB_50)}\n[exit 0]`;
  expectResult(await run(world, bytesOf(MB_1), {}), all, false, "1 MB");
  const kept = `${notice("1 lines (51200 bytes)", KEPT_1_MB)}${"y".repeat(KB_50)}\n[exit 0]`;
  expectResult(await run(world, bytesOf(MB_1 + 1), {}), kept, false, "1 MB and a byte");
  for (const [stream, redirect] of [["stdout", ""], ["stderr", " >&2"]] as const) {
    const large = run(world, `${bytesOf(400 * MB_1)}${redirect}`, {});
    const most = await mostBufferMemoryDuring(large);
    expectResult(await large, kept, false, `400 MB on ${stream}`);
    expect(most, `memory for 400 MB on ${stream}`).toBeLessThan(90 * MB_1);
  }
});

Then("a cut never splits a character", async (world: World) => {
  for (const character of ["é", "€", "😀"]) {
    const width = Buffer.byteLength(character);
    const count = 30_000;
    for (let after = 0; after < width; after++) {
      const command = `yes ${character} | head -n ${count} | tr -d '\\n'; printf %s ${shQuote("x".repeat(after))}`;
      const shown = Math.floor((KB_50 - after) / width);
      const header = notice(`1 lines (${shown * width + after} bytes)`, ` of 1 lines (${count * width + after} bytes)`);
      const text = `${header}${character.repeat(shown)}${"x".repeat(after)}\n[exit 0]`;
      expectResult(await run(world, command, {}), text, false, `${character}, then ${after} bytes`);
    }
  }
});

Then("truncation is stated at the start of the result", async (world: World) => {
  const cut = notice("2000 lines (9501 bytes)", " of 2500 lines (11393 bytes)") + linesUpTo(501, 2500);
  expectResult(await run(world, "seq 1 2500; exit 3", {}), `${cut}[exit 3]`, true, "a non-zero exit");
  expectResult(await run(world, `seq 1 2500; ${LONG_SLEEP}`, { timeout: SHORT }), `${cut}${timedOut(SHORT)}`, true, "a timeout");
  const keptOnly = await run(world, `${bytesOf(MB_1)}; echo; seq 1 60000; seq 1 3`, {});
  expect(textOf(keptOnly)).toMatch(/^\[Output truncated: showing the last 2000 lines \(\d+ bytes\); the MCP server kept only the last 1 MB of the output\]\n/);
  expect(textOf(keptOnly)).toMatch(/\n59999\n60000\n1\n2\n3\n\[exit 0\]$/);
});

Given(
  /^the limit on output kept in memory is below 0 \(a bug in the MCP server: every such limit is the fixed 1 MB\)$/,
  (world: World) => {
    world.kept = new TailBuffer(-1);
  },
);

Then("none of the output is kept and the result states that it was truncated", (world: World) => {
  expectNothingKept(world.kept);
});

Then("the call does not crash", (world: World) => {
  for (const size of [0, 1, 2 * MB_1]) expect(() => world.kept.push(Buffer.alloc(size)), `${size} bytes`).not.toThrow();
});

const SPACES = " ".repeat(256);

const TOOLS = ["ssh_connect", "ssh_connect_root", "ssh_run", "ssh_run_sudo", "ssh_put", "ssh_get", "ssh_put_sudo", "ssh_get_sudo"] as const;
type Tool = (typeof TOOLS)[number];

const ROOT_HOST = "example-host-8";

type Fault = (args: ReadonlyArray<string>) => string | undefined;

interface Ran {
  readonly tool: Tool;
  readonly text: string;
  readonly isError: boolean;
  readonly commands: ReadonlyArray<string>;
  readonly clients: number;
}

const comparable = (text: string) => text.replace(/[0-9a-f]{16}/g, "<id>").replace(/\d{4}-\d\d-\d\dT[\d-]+Z/g, "<time>");

const startOver = async ({ server, docker }: World, tools: ReadonlyArray<Tool>) => {
  const { f } = server;
  for (const host of [HOST, ROOT_HOST]) await f.callTool("ssh_close", { host });
  docker.exec(`rm -rf ${REMOTE}/*`);
  await onLocal((fs) => fs.writeFileString(join(f.workDir, "upload"), "uploaded"));
  for (const file of ["got", "got-sudo"]) await onLocal((fs) => fs.remove(join(f.workDir, file), { force: true }));
  if (!tools.includes("ssh_connect")) await connected(server, HOST);
};

const callEach = async (world: World, tools: ReadonlyArray<Tool>, fault: Fault): Promise<ReadonlyArray<Ran>> => {
  const { server, docker, watch } = world;
  const { f } = server;
  await startOver(world, tools);
  const all = neededArguments({ host: HOST, address: docker.address, rootHost: ROOT_HOST, profile: "", remote: REMOTE });
  const ran: Ran[] = [];
  for (const tool of tools) {
    takeCommands(docker);
    const before = watch.started.length;
    watch.replace((args) => (isRemoteCommand(args) ? fault(args) : undefined));
    const result = await f.callTool(tool, all[tool]);
    watch.replace(() => undefined);
    const clients = watch.started.slice(before).filter(({ args }) => isRemoteCommand(args)).length;
    ran.push({ tool, text: comparable(textOf(result)), isError: result.isError ?? false, commands: takeCommands(docker).map(comparable), clients });
    if (tool === "ssh_connect" && result.isError) await connected(server, HOST);
  }
  return ran;
};

const callEachWithoutFault = async (world: World) => {
  const usual = await callEach(world, TOOLS, () => undefined);
  for (const { tool, text, isError, commands, clients } of usual) {
    expect(isError, `${tool}: ${text}`).toBe(false);
    expect(commands, tool).toHaveLength(tool === "ssh_put_sudo" ? 3 : 1);
    expect(clients, tool).toBe(commands.length);
  }
  return usual;
};

const printed = (lines: string) => `printf %s ${shQuote(lines)} >&2`;

const failsFirst = (lines: string): Fault => (args) => (commandIn(args).startsWith(SPACES) ? undefined : `${printed(lines)}; exit 255`);

const TRANSFER_TIMEOUT_S = 120;

const expectUndoRetried = async (world: World, tool: "ssh_put" | "ssh_put_sudo", writeStep: number, undoing: number) => {
  const { server, docker, watch, sendFdsFailures } = world;
  const { f } = server;
  await startOver(world, [tool]);
  takeCommands(docker);
  const pidFile = join(f.dir, `${tool}-write`);
  let clients = 0;
  watch.replace((args) => {
    if (!isRemoteCommand(args)) return undefined;
    clients += 1;
    if (clients < writeStep) return undefined;
    return clients === writeStep ? endsOnSigterm(pidFile) : failsFirst(String(sendFdsFailures[0]))(args);
  });
  const { advanceTo } = useFakeTimeouts(world);
  const target = `${REMOTE}/undone`;
  const undone = `The remote step had already ended, or had not started, so there was nothing to undo; check ${target}.`;
  const call = f.client.callTool({ name: tool, arguments: { host: HOST, local_path: "upload", remote_path: target } }, CallToolResultSchema, {
    timeout: 600_000,
  });
  call.catch(() => undefined);
  await expect.poll(() => exists(pidFile), POLL).toBe(true);
  advanceTo(TRANSFER_TIMEOUT_S * 1000);
  const result = CallToolResultSchema.parse(await call);
  vi.useRealTimers();
  watch.replace(() => undefined);
  expectResult(result, `${tool} to ${HOST}:${target} timed out after ${TRANSFER_TIMEOUT_S} s. ${undone}`, true, tool);
  expect(clients, `${tool}: starts of the local ssh client`).toBe(writeStep + 2 * undoing);
  const undoingCommands = takeCommands(docker).slice(writeStep - 1);
  expect(undoingCommands, tool).toHaveLength(undoing);
  for (const command of undoingCommands) expect(command, tool).toMatch(new RegExp(`^example-user: ${SPACES}\\S`));
};

Given(
  /^macOS's own `ssh` cannot hand its stdin, stdout and stderr to the master of the Connection \(this happens for commands of some sizes around 8 KB\)$/,
  async (world: World) => {
    await start(world);
  },
);

Given(
  /^it exits with 255, and its error output holds only the line `(mux_client_request_session: send fds failed)`, with or without the line `(mm_send_fd: sendmsg\()<n>(\): )<reason>` before it$/,
  (world: World, last: string, before: string, after: string) => {
    world.sendFdsFailures = [`${last}\r\n`, `${before}2${after}Message too long\r\n${last}\r\n`, `${before}13${after}No buffer space available\n${last}\n`];
  },
);

Then("the master started no session, so nothing ran on the Host", async (world: World) => {
  const { docker, watch } = world;
  for (const lines of world.sendFdsFailures) {
    watch.replace((args) => (isRemoteCommand(args) ? failsFirst(lines)(args) : undefined));
    expectResult(await run(world, `echo x >> ${REMOTE}/tried; echo ok`, {}), "ok\n[exit 0]", false, lines);
    watch.replace(() => undefined);
  }
  expect(docker.exec(`cat ${REMOTE}/tried`)).toBe("x\n".repeat(world.sendFdsFailures.length));

  const sizes = Array.from({ length: 51 }, (_, i) => 7990 + 4 * i);
  for (const size of sizes) {
    expectResult(await run(world, `echo x >> ${REMOTE}/sizes; : ${"x".repeat(size)}; echo ok`, {}), "ok\n[exit 0]", false, `${size}`);
  }
  expect(docker.exec(`cat ${REMOTE}/sizes`)).toBe("x\n".repeat(sizes.length));
});

Then("the MCP server runs the command once more, with 256 spaces in front of it", async (world: World) => {
  const { docker, watch, sendFdsFailures } = world;
  for (const lines of world.sendFdsFailures) {
    takeCommands(docker);
    const command = `${printed(lines)}; exit 255`;
    expectResult(await run(world, command, {}), `${lines}${EXIT_255}`, true, "a remote command that prints these lines");
    expect(takeCommands(docker)).toEqual([`example-user: ${command}`, `example-user: ${SPACES}${command}`]);
  }
  watch.replace((args) => (isRemoteCommand(args) ? failsFirst(String(sendFdsFailures[0]))(args) : undefined));
  expectResult(await run(world, LONG_SLEEP, { timeout: SHORT }), timedOut(SHORT), true, "the second try times out");
  watch.replace(() => undefined);
});

Then(
  /^this holds for every command the MCP server runs on a Host through a Connection: `ssh_run`, `ssh_run_sudo`, the transfer tools, and `id -u` after login \(see `id-connect-root-check`\)$/,
  async (world: World) => {
    const usual = await callEachWithoutFault(world);
    const again = (command: string) => command.replace(": ", `: ${SPACES}`);
    for (const lines of world.sendFdsFailures.slice(0, 2)) {
      const retried = await callEach(world, TOOLS, failsFirst(lines));
      expect(retried).toEqual(usual.map((ran) => ({ ...ran, commands: ran.commands.map(again), clients: 2 * ran.clients })));
    }
    await expectUndoRetried(world, "ssh_put", 1, 1);
    await expectUndoRetried(world, "ssh_put_sudo", 2, 2);
  },
);

Given(
  "a command the MCP server runs on a Host through a Connection fails in any other way than `id-run-send-fds-retry`",
  async (world: World) => {
    await start(world);
  },
);

const SEND_FD = "mm_send_fd: sendmsg(2): Message too long\r\n";
const SEND_FDS_FAILED = "mux_client_request_session: send fds failed\r\n";

const NEAR_MISSES = [
  { name: "other error output before them", lines: `warning\n${SEND_FD}${SEND_FDS_FAILED}`, status: 255 },
  { name: "other error output between them", lines: `${SEND_FD}warning\n${SEND_FDS_FAILED}`, status: 255 },
  { name: "other error output after them", lines: `${SEND_FD}${SEND_FDS_FAILED}more\n`, status: 255 },
  { name: "the last line inside a longer one", lines: `grep: ${SEND_FDS_FAILED}`, status: 255 },
  { name: "the last line twice", lines: `${SEND_FDS_FAILED}${SEND_FDS_FAILED}`, status: 255 },
  { name: "the first line alone", lines: SEND_FD, status: 255 },
  { name: "no error output", lines: "", status: 255 },
  { name: "exit 1", lines: `${SEND_FD}${SEND_FDS_FAILED}`, status: 1 },
  { name: "exit 0", lines: `${SEND_FD}${SEND_FDS_FAILED}`, status: 0 },
];

const OTHER_ENDS = [
  `${printed(`warning\n${SEND_FD}${SEND_FDS_FAILED}`)}; exit 255`,
  "kill -KILL $$",
];

interface OneTry {
  readonly name: string;
  readonly call: () => Promise<CallToolResult>;
  readonly text: string;
  readonly commands: ReadonlyArray<string>;
}

const expectOneTry = async ({ docker, watch }: World, { name, call, text, commands }: OneTry) => {
  takeCommands(docker);
  let tries = 0;
  watch.replace((args) => {
    if (isRemoteCommand(args)) tries += 1;
    return undefined;
  });
  expectResult(await call(), text, !text.endsWith("[exit 0]"), name);
  expect(tries, `${name}: starts of the local ssh client`).toBe(1);
  expect(takeCommands(docker), name).toEqual(commands.map((command) => `example-user: ${command}`));
};

const expectOneTryOfEachTool = async (world: World) => {
  const usual = await callEachWithoutFault(world);
  for (const end of OTHER_ENDS) {
    const endsSo: Fault = (args) => `${realSsh(args)}; ${end}`;
    const inWriteStep: Fault = (args) => (commandIn(args).includes("/usr/bin/sudo") ? endsSo(args) : undefined);
    const failed = [...(await callEach(world, TOOLS, endsSo)), ...(await callEach(world, ["ssh_put_sudo"], inWriteStep))];
    for (const { tool, text, isError, commands, clients } of failed) {
      const name = `${tool}, then ${end}: ${text}`;
      expect(isError, name).toBe(true);
      expect(commands.length, name).toBeGreaterThan(0);
      expect(new Set(commands).size, name).toBe(commands.length);
      expect(clients, name).toBe(commands.length);
      const whenNothingFails = onlyOne(usual.filter((one) => one.tool === tool), tool);
      expect(whenNothingFails.commands, name).toEqual(expect.arrayContaining([...commands]));
    }
  }
};

Then("it is not run again", async (world: World) => {
  for (const { name, lines, status } of NEAR_MISSES) {
    const command = `${printed(lines)}; exit ${status}`;
    const text = `${lines}${status === 255 ? EXIT_255 : `[exit ${status}]`}`;
    await expectOneTry(world, { name, call: () => run(world, command, {}), text, commands: [command] });
  }
  const lines = `${SEND_FD}${SEND_FDS_FAILED}`;
  const thenSleeps = `${printed(lines)}; ${LONG_SLEEP}`;
  await expectOneTry(world, {
    name: "a timeout after only the lines",
    call: () => run(world, thenSleeps, { timeout: SHORT }),
    text: `${lines}${timedOut(SHORT)}`,
    commands: [thenSleeps],
  });
  for (const [signal, end] of [["KILL", STOPPED_BY_SIGNAL], ["TERM", EXIT_255]] as const) {
    await expectOneTry(world, { name: signal, call: () => stoppedBy(world, signal), text: `so far\n${end}`, commands: [UNTIL_KILLED] });
  }
  await expectOneTry(world, {
    name: "the local ssh client cannot start",
    call: () => run(world, `: ${"x".repeat(3_000_000)}`, {}),
    text: `The local ssh client did not start: spawn E2BIG. Nothing was run on '${HOST}'.`,
    commands: [],
  });
  await expectOneTryOfEachTool(world);
  await killMasters(world.server.f);
  await expectOneTry(world, { name: "the Connection vanished", call: () => run(world, "echo ran", {}), text: vanishedText(HOST), commands: [] });
});
