/**
 * Step definitions of `features/run.feature` and `features/transfer.feature`: the timeout of a call runs out, and its
 * Connection to example-host-2 is broken too. The local ssh client then exits with 255, as it does when the Connection vanished.
 *
 * The Connection breaks while the calls run, in these ways:
 * - Its control socket cannot be checked: `EACCES`, from `failing-file-system.ts`. The master still works.
 * - The master is stopped, so `ssh -O check` gives no answer. Undoing an upload would then wait its whole 30 s, so only
 *   downloads and commands are tried.
 * - The control socket is gone, while the master still serves the clients that it has. Undoing an upload then fails, and
 *   ssh gives one of two reasons: CLOSED, or CLOSED_EARLIER when its ProxyCommand ends before ssh writes to it.
 * - The master is gone. That ends a real client at once, so a shell script runs in place of the client of a command.
 */
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Given, Then, When } from "quickpickle";
import { expect } from "vitest";
import { failingFileSystem } from "../failing-file-system.ts";
import { onLocal, textOf } from "../fixture.ts";
import { HOST } from "./connect-hosts.ts";
import { connected, exists, expectText, mastersIn, type Tried } from "./example-hosts.ts";
import { endsOnSigterm, isRemoteCommand } from "./run.ts";
import { timedOut } from "./sudo.ts";
import { notOpen } from "./tool-calls.ts";
import { controlSocketOf, killMasters, RUN_TOOLS, vanishedText } from "./tools-control-socket.ts";
import {
  BACKUPS,
  filledIn,
  folderOf,
  GET_TOOLS,
  HOLD,
  hook,
  NEVER_ABORTED,
  OPENED,
  preparePut,
  put,
  PUT_TOOLS,
  readLocal,
  runOutOfTime,
  startTransfers,
  step,
  STEPS,
  type Tool,
  transfer,
  type TransferWorld,
  UPLOAD_STEP,
  writeLocal,
} from "./transfer-calls.ts";

interface TimedOutTransfer {
  readonly name: string;
  readonly tool: Tool;
  readonly target: string;
  readonly result: CallToolResult;
  /** What the error says after "timed out after 120 s. ", on its first line. */
  readonly rest: string;
}

interface World extends TransferWorld {
  /** Whether each check of a control socket fails with `EACCES`. */
  uncheckable: boolean;
  socket: string;
  tried: ReadonlyArray<Tried>;
  timedOut: ReadonlyArray<TimedOutTransfer>;
}

/** A way to break the Connection, and then to have a Connection that works. */
interface Way {
  readonly name: string;
  readonly breaks: (world: World) => Promise<void> | void;
  readonly heals: (world: World) => Promise<void> | void;
}

const signalMasters = ({ server: { f } }: World, signal: "SIGSTOP" | "SIGCONT" | "SIGKILL") => {
  for (const pid of mastersIn(f)) process.kill(Number(pid), signal);
};

const connectAgain = async (world: World, nextCall: string) => {
  const { f } = world.server;
  expect(textOf(await f.callTool("ssh_run", { host: HOST, command: "true" })), "the next call").toBe(nextCall);
  signalMasters(world, "SIGKILL");
  await connected(world.server, HOST);
  world.socket = await controlSocketOf(f);
};

const UNCHECKABLE: Way = {
  name: "the control socket cannot be checked",
  breaks: (world) => {
    world.uncheckable = true;
  },
  heals: (world) => {
    world.uncheckable = false;
  },
};

const NO_ANSWER: Way = {
  name: "ssh -O check gives no answer",
  breaks: (world) => {
    expect(mastersIn(world.server.f)).toHaveLength(1);
    signalMasters(world, "SIGSTOP");
  },
  heals: (world) => {
    signalMasters(world, "SIGCONT");
  },
};

const SOCKET_GONE: Way = {
  name: "the control socket is gone",
  breaks: ({ socket }) => onLocal((fs) => fs.remove(socket)),
  heals: (world) => connectAgain(world, notOpen(HOST)),
};

const MASTER_GONE: Way = {
  name: "the master is gone",
  breaks: ({ server: { f } }) => killMasters(f),
  heals: (world) => connectAgain(world, vanishedText(HOST)),
};

const start = async (world: World) => {
  world.uncheckable = false;
  const fileSystem = failingFileSystem((method, path) => (method === "access" && world.uncheckable && path === world.socket ? "EACCES" : undefined));
  const { f } = await startTransfers(world, { fileSystem });
  world.context.onTestFinished(() => {
    signalMasters(world, "SIGKILL");
  });
  world.socket = await controlSocketOf(f);
};

const RUN_LIMIT_S = 6;

const runUntilTimeout = async (world: World, way: Way): Promise<ReadonlyArray<Tried>> => {
  const { docker, server, watch } = world;
  const { f } = server;
  const begun = `${folderOf("ssh_put")}/begun`;
  docker.exec(`rm -f ${begun}-*`);
  const clientOf = (args: ReadonlyArray<string>) => join(f.dir, String(args.at(-1)).includes("/usr/bin/sudo") ? "ssh_run_sudo" : "ssh_run");
  if (way === MASTER_GONE) watch.replace((args) => (isRemoteCommand(args) ? endsOnSigterm(clientOf(args)) : undefined));
  const calls = RUN_TOOLS.map((tool) => {
    const command = `echo so far; sleep 1; touch ${begun}-${tool}; sleep 47`;
    const call = f.callTool(tool, { host: HOST, command, timeout: RUN_LIMIT_S });
    call.catch(() => undefined);
    return { tool, call };
  });
  for (const { tool } of calls) {
    const runs = () => (way === MASTER_GONE ? exists(join(f.dir, tool)) : docker.exec(`ls ${folderOf("ssh_put")}`).includes(`begun-${tool}\n`));
    await expect.poll(runs, { timeout: 10_000, message: `${tool} runs` }).toBe(true);
  }
  await way.breaks(world);
  expect(world.endTimeouts(RUN_LIMIT_S * 1000), "the timeouts that ran out").toBe(calls.length);
  const tried: Tried[] = [];
  for (const { tool, call } of calls) tried.push({ name: `${tool}, ${way.name}`, result: await call });
  watch.replace(() => undefined);
  await way.heals(world);
  return tried;
};

Given("`ssh_run` or `ssh_run_sudo` runs a command", async (world: World) => {
  await start(world);
});

When(
  /^its timeout runs out, and the Connection vanished or it is not known whether it did \(see `id-tools-exit-255-socket-unchecked` and `id-tools-check-other-answer`\)$/,
  async (world: World) => {
    const tried: Tried[] = [];
    for (const way of [UNCHECKABLE, NO_ANSWER, SOCKET_GONE, MASTER_GONE]) tried.push(...(await runUntilTimeout(world, way)));
    world.tried = tried;
  },
);

Then("the result is as in `id-run-timeout-line`: the output so far, then the line on the timeout", ({ tried }: World) => {
  expect(tried).toHaveLength(4 * RUN_TOOLS.length);
  expectText(tried, `so far\n${timedOut(RUN_LIMIT_S)}`);
  for (const { name, result } of tried) expect(result.isError, name).toBe(true);
});

Given("`ssh_put`, `ssh_put_sudo`, `ssh_get` or `ssh_get_sudo` runs on a Connection", async (world: World) => {
  await start(world);
  await writeLocal(join(world.server.f.workDir, "got"), "old\n");
});

const CLOSED = "Connection closed by UNKNOWN port 65535";
const CLOSED_EARLIER = "banner exchange: Connection to UNKNOWN port 65535: Broken pipe";

const holdUploads = async (world: World, way: Way) => {
  const inUploadStep = await preparePut(world, { tool: "ssh_put_sudo", kind: "existing" });
  const writing = [];
  for (const tool of PUT_TOOLS) writing.push(await preparePut(world, { tool, kind: "existing" }));
  const prepared = [
    { ...inUploadStep, at: UPLOAD_STEP, rest: `${inUploadStep.target} was not changed.` },
    ...writing.map((one) => ({
      ...one,
      at: STEPS.written,
      rest:
        way === UNCHECKABLE
          ? `Restored ${one.target} from the backup ${BACKUPS[one.tool]}/${OPENED}${one.target}.`
          : `Undoing the write failed (${CLOSED}). ${one.target} may be unchanged, `,
    })),
  ];
  const held = [];
  for (const { tool, target, contents, at, rest } of prepared) {
    const hooked = hook(world.docker, at, target);
    const call = put(world, tool, target, contents, NEVER_ABORTED);
    call.catch(() => undefined);
    await hooked.struck();
    held.push({ tool, target, call, rest });
  }
  return held;
};

const holdDownloads = async (world: World) => {
  const { docker, server } = world;
  const held = [];
  for (const tool of GET_TOOLS) {
    const target = `${folderOf(tool)}/held`;
    docker.exec(`echo 'from the Host' > ${target}`);
    const hooked = hook(docker, step((path) => `cat -- ${path} *`, HOLD), target);
    const call = transfer(server.f, tool, "got", target);
    call.catch(() => undefined);
    await hooked.struck();
    held.push({ tool, target, call, rest: "The local file was not changed." });
  }
  return held;
};

When(
  /^its 120 s run out, and the Connection vanished or it is not known whether it did \(see `id-tools-exit-255-socket-unchecked` and `id-tools-check-other-answer`\)$/,
  async (world: World) => {
    const ended: TimedOutTransfer[] = [];
    for (const way of [UNCHECKABLE, NO_ANSWER, SOCKET_GONE]) {
      const held = [...(way === NO_ANSWER ? [] : await holdUploads(world, way)), ...(await holdDownloads(world))];
      await way.breaks(world);
      runOutOfTime(world, held.length);
      for (const { call, ...one } of held) ended.push({ ...one, name: `${one.tool}, ${way.name}`, result: await call });
      await way.heals(world);
    }
    world.timedOut = ended;
  },
);

const isDownload = ({ tool }: TimedOutTransfer) => tool === "ssh_get" || tool === "ssh_get_sudo";

Then("the error is the one after a timeout, never the one of a lost Connection", (world: World) => {
  expect(world.timedOut).toHaveLength(2 * 3 + 3 * GET_TOOLS.length);
  for (const one of world.timedOut) {
    expect(one.result.isError, one.name).toBe(true);
    expect(textOf(one.result), one.name).toContain(` ${HOST}:${one.target} timed out after 120 s. `);
    expect(textOf(one.result), one.name).not.toMatch(/vanished|Cannot tell/);
  }
});

Then("after an upload it says what undoing did, or that undoing failed \\(see `id-transfer-undo-fails`)", (world: World) => {
  const uploads = world.timedOut.filter((one) => !isDownload(one));
  expect(uploads).toHaveLength(2 * 3);
  for (const { name, tool, target, result, rest } of uploads) {
    const start = `${tool} to ${HOST}:${target} timed out after 120 s. ${rest}`;
    expect(textOf(result).replace(`(${CLOSED_EARLIER})`, `(${CLOSED})`).slice(0, start.length), name).toBe(start);
  }
});

Then(/^after a download it is "(<tool> from <host>:<path> timed out after 120 s\. The local file was not changed\.)"$/, async (world: World, text: string) => {
  const downloads = world.timedOut.filter(isDownload);
  expect(downloads).toHaveLength(3 * GET_TOOLS.length);
  for (const { name, tool, target, result } of downloads) expect(textOf(result), name).toBe(filledIn(text, { tool, host: HOST, path: target }));
  expect(await readLocal(join(world.server.f.workDir, "got"))).toBe("old\n");
});
