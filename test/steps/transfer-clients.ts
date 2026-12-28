/**
 * Step definitions of `features/transfer.feature`: the local ssh client of a transfer that is stopped, exits with 255 or
 * cannot start, and a Connection that vanishes. The Host is example-host-2, the Docker sshd, with the real scripts;
 * `transfer-calls.ts` holds them at a step.
 *
 * - An hour passes on the clock of the MCP server before an upload that the Connection's vanishing stops, so the time of
 *   the call is not the time at which the Connection opened.
 * - PRINTS_FORGED: the Host prints lines that look like those of the script, with another path, among the script's own.
 * - The Login user's sh runs the program of its last command in its own place, so a removal of the upload folder by the MCP
 *   server shows as `rm` alone.
 */
import { spawnSync } from "node:child_process";
import { basename, join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Effect } from "effect";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import type { DockerSshd } from "../docker-sshd.ts";
import { failingFileSystem } from "../failing-file-system.ts";
import { textOf } from "../fixture.ts";
import { HOST, takeCommands } from "./connect-hosts.ts";
import type { DocString, ServerOptions } from "./example-hosts.ts";
import { isRemoteCommand } from "./run.ts";
import { localClientsOf } from "./sudo.ts";
import type { RefusalCode } from "./tool-calls.ts";
import { controlSocketOf, expectStillOpen, isControl, realSsh } from "./tools-control-socket.ts";
import {
  backupsOf,
  expectNothingLeft,
  expectRefused,
  filledIn,
  folderOf,
  GET_TOOLS,
  type HeldCall,
  HOLD,
  type Hold,
  holdPuts,
  hook,
  idOf,
  isPut,
  isWriteOf,
  NEVER_ABORTED,
  OPENED,
  preparePut,
  put,
  PUT_TOOLS,
  type PutTool,
  randomPartIn,
  readLocal,
  remoteFile,
  REMOVAL_FAILS,
  sha256,
  startTransfers,
  step,
  STEPS,
  type Tool,
  TOOLS,
  transfer,
  type TransferWorld,
  writeLocal,
} from "./transfer-calls.ts";
import { APP_CONF_DAY, holdAppConf, vanish } from "./transfer-exits.ts";
import { holdDownloads, isUploadStep, localState } from "./transfer-limits.ts";
import {
  copyLeft,
  FORGED,
  FORGED_LINES,
  type UnknownPut,
  type UnknownWorld,
  uploadFolderLeft,
  valuesOf,
} from "./transfer-undo-fails.ts";
import { oldContents, temporaryName } from "./transfer-undo.ts";

/** The world of a scenario on the local ssh client of a transfer. */
export interface ClientsWorld extends TransferWorld {
  signalTheClient: () => Promise<void>;
  endedDownloads: ReadonlyArray<EndedDownload>;
}

interface EndedDownload {
  readonly name: string;
  readonly tool: Tool;
  readonly remote: string;
  readonly unchanged: boolean;
  readonly result: CallToolResult;
}

interface NotStarted {
  readonly tool: Tool;
  readonly code: RefusalCode;
  readonly remote: string;
  readonly unchanged: boolean;
  readonly result: CallToolResult;
}

/** The world of a scenario where the control socket cannot be checked. */
export interface UncheckableWorld extends TransferWorld {
  /** After this many programs that the MCP server started, a check fails once a write of a file started. */
  uncheckableFrom: number;
}

interface World extends ClientsWorld, UnknownWorld, UncheckableWorld {
  exitWith255: () => Promise<void>;
  stoppedUploads: ReadonlyArray<CallToolResult>;
  notStarted: ReadonlyArray<NotStarted>;
  refusedCommands: ReadonlyArray<string>;
  target: string;
}

const PRINTS_FORGED = step(STEPS.backupCopied.pattern, `"$real" "$@"; struck; printf '%s\\n' '${FORGED_LINES}'; exit 0`);

const holdsOf = (tools: ReadonlyArray<PutTool>): ReadonlyArray<Hold> =>
  tools.flatMap((tool) => [
    { tool, kind: "existing", at: STEPS.written, faults: [PRINTS_FORGED] },
    { tool, kind: "changed before", at: STEPS.beforeChecks, faults: [] },
    { tool, kind: "new", at: STEPS.lastLinePrinted, faults: [] },
  ]);

/** The errors of these uploads, once their local ssh clients or the Connection ended. */
export const errorsOf = async (held: ReadonlyArray<HeldCall>, reason: string): Promise<ReadonlyArray<UnknownPut>> => {
  const failed: UnknownPut[] = [];
  for (const { tool, target, id, contents, call, faulted } of held) {
    for (const fault of faulted) await fault.struck();
    const result = await call;
    expect(result.isError, textOf(result)).toBe(true);
    failed.push({ tool, target, id, contents, error: textOf(result), reason });
  }
  return failed;
};

/** Send a signal to every local ssh client that runs a command on the Host. */
export const signalClients = ({ server: { f } }: TransferWorld, signal: "KILL" | "TERM") => {
  expect(spawnSync("pkill", [`-${signal}`, "-f", localClientsOf(f)]).status, "local ssh clients to signal").toBe(0);
};

const releaseAll = async (docker: DockerSshd, held: ReadonlyArray<HeldCall>) => {
  for (const one of held) one.hook.release();
  await expectNothingLeft(docker);
};

/** Hold these uploads, and kill their local ssh clients. */
export const signalWrites = async (world: TransferWorld, holds: ReadonlyArray<Hold>) => {
  const held = await holdPuts(world, holds);
  signalClients(world, "KILL");
  const failed = await errorsOf(held, "");
  await releaseAll(world.docker, held);
  return failed;
};

const failPut = async (world: TransferWorld, tool: PutTool, reason: string): Promise<UnknownPut> => {
  const { target, contents } = await preparePut(world, { tool, kind: "existing" });
  const result = await put(world, tool, target, contents, NEVER_ABORTED);
  expect(result.isError, textOf(result)).toBe(true);
  return { tool, target, contents, id: idOf(world, target), error: textOf(result), reason };
};

const SHELL_EXITS = [
  { prints: "", reason: "exit 255" },
  { prints: "echo 'The first line.' >&2; echo 'The last line.' >&2; ", reason: "The first line.\nThe last line" },
];

/** Uploads whose local ssh client exits with 255 on an open Connection. */
export const exit255Writes = async (world: TransferWorld, tools: ReadonlyArray<PutTool>) => {
  const held = await holdPuts(world, holdsOf(tools));
  signalClients(world, "TERM");
  const failed = [...(await errorsOf(held, "exit 255"))];
  await releaseAll(world.docker, held);
  for (const tool of tools) {
    for (const { prints, reason } of SHELL_EXITS) {
      const exiting = hook(world.docker, step(() => "shell *group.new*", `struck; echo '${FORGED_LINES}'; ${prints}exit 255`), "");
      failed.push(await failPut(world, tool, reason));
      await exiting.struck();
    }
  }
  return failed;
};

/** Hold these uploads, and end the Connection. */
export const vanishWrites = async (world: TransferWorld, holds: ReadonlyArray<Hold>) => {
  const held = await holdPuts(world, holds);
  await vanish(world);
  const failed = await errorsOf(held, "");
  await releaseAll(world.docker, held);
  return failed;
};

Given("the Connection vanishes during `ssh_put`, or during the write step of `ssh_put_sudo`", async (world: World) => {
  await startTransfers(world, {});
  const { clock, docker } = world;
  const held = await holdPuts(world, holdsOf(PUT_TOOLS));
  await Effect.runPromise(clock.adjust(3_600_000));
  const later = await holdPuts(world, [
    ...PUT_TOOLS.map((tool) => ({ tool, kind: "changed before", at: STEPS.written, faults: [] }) as const),
    { tool: "ssh_put", kind: "existing", at: STEPS.uploading, faults: [] },
  ]);
  for (const one of later.filter(({ kind }) => kind === "changed before")) {
    expect(backupsOf(docker, one.tool, one.target), "the folders that the errors name").toEqual([OPENED, temporaryName(one)]);
  }
  await vanish(world);
  world.failed = await errorsOf([...held, ...later], "");
  await releaseAll(docker, [...held, ...later]);
});

Then("the call fails with:", ({ failed }: World, text: DocString) => {
  for (const tool of PUT_TOOLS) expect(failed.filter((one) => one.tool === tool).length, tool).toBeGreaterThan(2);
  for (const one of failed) {
    const whole = filledIn(String(text), { ...valuesOf(one), reason: one.reason });
    expect(one.error.slice(0, whole.length + 1), one.tool).toBe(`${whole}\n`);
  }
});

Then("`<sha256>` is the SHA-256 of the local file", async ({ server: { f }, failed }: World) => {
  expect(failed.length).toBeGreaterThan(0);
  for (const { error, target } of failed) {
    const local = await readLocal(join(f.workDir, basename(target)));
    expect(error.match(/[0-9a-f]{64}/g), target).toEqual([sha256(local)]);
  }
});

const NAMED_BACKUPS = / its old content is in the backup (\S+) or (\S+)\. /;

const namedBackups = (error: string) => {
  const [, first, temporary] = NAMED_BACKUPS.exec(error) ?? [];
  if (first === undefined || temporary === undefined) throw new Error(`no backups are named in: ${error}`);
  return { first, temporary };
};

const onTheHost = (path: string) => path.replace(/^~/, "/home/example-user");

Then(
  /^`<root>` is the call's backup folder \(see `id-transfer-backup-root`\), `<stamp>` the time the Connection opened, and `<id>` the call's own random part, the `<random>` of its temporary backup$/,
  ({ docker, failed }: World) => {
    const roots = { ssh_put: "/home/example-user/.ssh-secrets-mcp-backups", ssh_put_sudo: "/var/backups/ssh-secrets-mcp" };
    const backedUp = failed.filter(({ target }) => backupsOf(docker, "ssh_put", target).length + backupsOf(docker, "ssh_put_sudo", target).length > 0);
    expect(backedUp.length).toBeGreaterThan(PUT_TOOLS.length);
    for (const one of failed) {
      const { first, temporary } = namedBackups(one.error);
      expect(onTheHost(first)).toBe(`${roots[one.tool]}/${OPENED}${one.target}`);
      expect(onTheHost(temporary)).toBe(`${roots[one.tool]}/${temporaryName(one)}${one.target}`);
    }
    for (const one of backedUp) expect(remoteFile(docker, onTheHost(namedBackups(one.error).first))?.contents).toBe(oldContents(one));
  },
);

Then("the MCP server builds every part of these paths itself, never from a path the Host printed", ({ failed }: World) => {
  expect(failed.length).toBeGreaterThan(0);
  for (const { error } of failed) expect(error).not.toContain(FORGED);
});

Then("for `ssh_put`, `<root>` is shown as `~\\/.ssh-secrets-mcp-backups`", ({ failed }: World) => {
  const throughSsh = failed.filter(({ tool }) => tool === "ssh_put");
  expect(throughSsh.length).toBeGreaterThan(0);
  for (const { error } of throughSsh) {
    const { first, temporary } = namedBackups(error);
    for (const path of [first, temporary]) expect(path).toMatch(/^~\/\.ssh-secrets-mcp-backups\/1970-/);
  }
});

Then("for `ssh_put` to example-host-2:\\/srv\\/app.conf the error is:", async (world: World, text: DocString) => {
  const held = await holdAppConf(world, "ssh_put", STEPS.written);
  await vanish(world);
  const { id, contents } = held;
  const whole = filledIn(String(text), { ...APP_CONF_DAY, id, sha256: sha256(contents) });
  expect(textOf(await held.call)).toBe(`${whole}\n${copyLeft(held)}`);
  await releaseAll(world.docker, [held]);
});

const MAY_HAVE_RUN = "The command may or may not have run.";

interface CannotTell {
  readonly reason: string;
  readonly put: (tool: PutTool) => Promise<UnknownPut>;
  /** The error of `ssh_run` in the same state. */
  readonly ofRun: string;
}

/** The ways in which the MCP server cannot tell whether the Connection vanished. */
export const cannotTellCases = async (world: UncheckableWorld): Promise<ReadonlyArray<CannotTell>> => {
  const { f } = world.server;
  const socket = await controlSocketOf(f);
  const cannotTell = `Cannot tell whether the Connection to '${HOST}' vanished: ssh exited with 255, and`;
  const failWith255 = async (tool: PutTool, answer: (args: ReadonlyArray<string>) => string | undefined) => {
    world.watch.replace((args) => (isWriteOf("/srv/")(args) ? `${realSsh(args)}; exit 255` : answer(args)));
    const failed = await failPut(world, tool, "");
    world.watch.replace(() => undefined);
    expect(remoteFile(world.docker, failed.target)?.contents, "the write is done").toBe(failed.contents);
    return failed;
  };
  return [
    {
      reason: "the control socket cannot be checked",
      ofRun:
        `${cannotTell} its control socket ${socket} cannot be checked: EACCES. ${MAY_HAVE_RUN} ` +
        `The Operator checks the control socket folder and the MCP server's subfolder with 'ls -ld ${f.controlDir} ${f.socketDir}' (Operator-Guide.md, "A control socket cannot be checked").`,
      put: async (tool) => {
        world.uncheckableFrom = world.watch.started.length;
        const failed = await failWith255(tool, () => undefined);
        world.uncheckableFrom = Infinity;
        return failed;
      },
    },
    {
      reason: "ssh -O check gives another answer",
      ofRun: `${cannotTell} ssh -O check on its control socket ${socket} failed: A line of ssh. ${MAY_HAVE_RUN}`,
      put: (tool) => failWith255(tool, (args) => (isControl(args, "check") ? "echo 'A line of ssh.' >&2; exit 255" : undefined)),
    },
  ];
};

/** The options of an MCP server whose control socket `cannotTellCases` can make uncheckable. */
export const optionsWithUncheckableSocket = (world: UncheckableWorld): ServerOptions => {
  world.uncheckableFrom = Infinity;
  return {
    fileSystem: failingFileSystem((method, path) => {
      const isSocket = method === "access" && basename(path).startsWith("ctl-") && Number.isFinite(world.uncheckableFrom);
      return isSocket && world.watch.started.slice(world.uncheckableFrom).some(({ args }) => isWriteOf("/srv/")(args)) ? "EACCES" : undefined;
    }),
  };
};

Given(
  /^ssh exits with 255 after the write, and the MCP server cannot tell whether the Connection vanished \(see `id-tools-exit-255-socket-unchecked` and `id-tools-check-other-answer`\)$/,
  async (world: World) => {
    await startTransfers(world, optionsWithUncheckableSocket(world));
  },
);

Then(
  /^the error's sentence "(The command may or may not have run\.)" becomes the two sentences "(<path> may be .*)" and "(If it existed .*)" of `id-transfer-vanished-during-write`, placed before the sentence on what the Operator checks when the error has one$/,
  async (world: World, sentence: string, first: string, second: string) => {
    const cases = await cannotTellCases(world);
    expect(cases).toHaveLength(2);
    for (const { ofRun, put: fail, reason } of cases) {
      expect(ofRun.split(sentence), reason).toHaveLength(2);
      for (const tool of PUT_TOOLS) {
        const failed = await fail(tool);
        const sentences = filledIn(`${first} ${second}`, valuesOf(failed));
        expect(failed.error, `${tool}: ${reason}`).toBe(`${ofRun.replace(sentence, () => sentences)}\n${copyLeft(failed)}`);
        await expectStillOpen(world);
      }
    }
  },
);

Given("`ssh_put`, or the write step of `ssh_put_sudo`, runs", async (world: World) => {
  await startTransfers(world, {});
  world.signalTheClient = async () => {
    world.failed = await signalWrites(world, holdsOf(PUT_TOOLS));
  };
  world.exitWith255 = async () => {
    world.failed = await exit255Writes(world, PUT_TOOLS);
  };
});

Then("`<reason>` is the error output, without a closing period, or `exit 255` when there is none", ({ failed }: World) => {
  for (const tool of PUT_TOOLS) {
    const reasons = failed.filter((one) => one.tool === tool).map(({ error }) => / failed: (.*?)\. \/srv\//s.exec(error)?.[1]);
    expect(new Set(reasons), tool).toEqual(new Set(["exit 255", "The first line.\nThe last line"]));
  }
});

const uploadStep = (pattern: string) => step(() => `${pattern}/tmp/ssh-secrets-mcp-up-*/data *`, HOLD);

Given("the upload step of `ssh_put_sudo` runs", async (world: World) => {
  const { docker } = await startTransfers(world, {});
  const { target, before, contents } = await preparePut(world, { tool: "ssh_put_sudo", kind: "existing" });
  world.target = target;
  world.signalTheClient = async () => {
    const uploads: CallToolResult[] = [];
    for (const at of [uploadStep("cat *>"), uploadStep("sha256sum *<")]) {
      const uploading = hook(docker, at, target);
      const call = put(world, "ssh_put_sudo", target, contents, NEVER_ABORTED);
      call.catch(() => undefined);
      await uploading.struck();
      signalClients(world, "KILL");
      uploads.push(await call);
      uploading.release();
      await expectNothingLeft(docker);
      expect(before).toBeDefined();
      expect(remoteFile(docker, target)).toEqual(before);
    }
    world.stoppedUploads = uploads;
  };
});

Then(
  /^the write step does not run, and the call fails with "(ssh_put_sudo to <host>:<path> failed: the local ssh client was stopped by a signal\. <path> was not changed\.)"$/,
  ({ watch, docker, target, stoppedUploads: uploads }: World, text: string) => {
    expect(uploads).toHaveLength(2);
    for (const result of uploads) expectRefused(result, target, filledIn(text, { host: HOST, path: target }));
    expect(watch.started.filter(({ args }) => isUploadStep(args)).length).toBeGreaterThanOrEqual(2);
    expect(watch.started.filter(({ args }) => isWriteOf(target)(args))).toEqual([]);
    expect(takeCommands(docker).filter((command) => command.includes(target))).toEqual([]);
  },
);

const endDownloads = async (world: ClientsWorld, batch: string, stop: () => Promise<void> | void) => {
  const held = await holdDownloads(world, batch);
  await stop();
  const ended: EndedDownload[] = [];
  for (const { name, tool, remote, local, before, call } of held) {
    const result = await call;
    ended.push({ name, tool, remote, result, unchanged: (await localState(local)) === before });
  }
  world.endedDownloads = ended;
};

/** Downloads on an open Connection, whose local ssh clients the scenario can signal. */
export const givenHeldDownloads = async (world: ClientsWorld) => {
  await startTransfers(world, {});
  world.signalTheClient = async () => {
    await endDownloads(world, "signal", () => {
      signalClients(world, "KILL");
    });
  };
};

const expectDownloadsFail = ({ endedDownloads: downloads }: World, text: string) => {
  expect(new Set(downloads.map(({ tool }) => tool))).toEqual(new Set(GET_TOOLS));
  for (const { name, tool, remote, unchanged, result } of downloads) {
    expectRefused(result, name, filledIn(text, { tool, host: HOST, path: remote }));
    expect(unchanged, `${name}: the local file`).toBe(true);
  }
};

Then(
  /^the call fails with "(<tool> from <host>:<path> failed: the local ssh client was stopped by a signal\. The local file was not changed\.)"$/,
  expectDownloadsFail,
);

Given("the Connection vanishes during `ssh_get` or `ssh_get_sudo`", async (world: World) => {
  await startTransfers(world, {});
  await endDownloads(world, "vanished", () => vanish(world));
});

Then(
  /^the call fails with "(The Connection to '<host>' vanished during the transfer, .*)", the vanished error of every transfer$/,
  expectDownloadsFail,
);

const CODES: ReadonlyArray<RefusalCode> = ["E2BIG", "EAGAIN", "EMFILE"];

const reasonOf = (code: RefusalCode) => (code === "E2BIG" ? "spawn E2BIG" : `spawn /usr/bin/ssh ${code}`);

Given(
  /^the local ssh client of `ssh_put`, of the upload step of `ssh_put_sudo`, of `ssh_get` or of `ssh_get_sudo` cannot start \(see `id-run-client-not-started`\)$/,
  async (world: World) => {
    const { docker, f } = await startTransfers(world, {});
    const refused: string[] = [];
    const notStarted: NotStarted[] = [];
    for (const code of CODES) {
      world.watch.refuse((args) => {
        if (!isRemoteCommand(args)) return undefined;
        refused.push(String(args.at(-1)));
        return code;
      });
      for (const tool of TOOLS) {
        const [remote, local] = [`${folderOf(tool)}/${tool}-${code}`, `${tool}-${code}`];
        docker.exec(`echo old > ${remote}`);
        await writeLocal(join(f.workDir, local), "local\n");
        const before = [remoteFile(docker, remote), await localState(join(f.workDir, local))];
        const result = await transfer(f, tool, local, remote);
        const after = [remoteFile(docker, remote), await localState(join(f.workDir, local))];
        notStarted.push({ tool, code, remote, result, unchanged: JSON.stringify(after) === JSON.stringify(before) });
      }
    }
    world.watch.refuse(() => undefined);
    world.notStarted = notStarted;
    world.refusedCommands = refused;
  },
);

Then("nothing runs on the Host", ({ docker, notStarted }: World) => {
  expect(takeCommands(docker)).toEqual([]);
  expect(notStarted).toHaveLength(CODES.length * TOOLS.length);
  for (const { tool, code, unchanged } of notStarted) expect(unchanged, `${tool}, ${code}`).toBe(true);
});

const expectNotStarted = (ones: ReadonlyArray<NotStarted>, text: string) => {
  expect(ones).toHaveLength((CODES.length * TOOLS.length) / 2);
  for (const { tool, code, remote, result } of ones) {
    expectRefused(result, `${tool}, ${code}`, filledIn(text, { reason: reasonOf(code), host: HOST, path: remote }));
  }
};

Then(/^an upload fails with "(The local ssh client did not start: .*)"$/, ({ notStarted }: World, text: string) => {
  expectNotStarted(notStarted.filter(({ tool }) => isPut(tool)), text);
});

Then(/^a download fails with "(The local ssh client did not start: .*)"$/, ({ notStarted }: World, text: string) => {
  expectNotStarted(notStarted.filter(({ tool }) => !isPut(tool)), text);
});

Then(
  "after an upload step that did not start, the MCP server does not try to remove the upload folder, and the error names no copy",
  ({ notStarted, refusedCommands }: World) => {
    expect(refusedCommands).toHaveLength(notStarted.length);
    expect(refusedCommands.filter((command) => command.includes('mkdir -- "$u"'))).toHaveLength(CODES.length);
    expect(refusedCommands.filter((command) => command.includes("rm -rf") && !command.includes("mkdir"))).toEqual([]);
    const errors = notStarted.filter(({ tool }) => tool === "ssh_put_sudo").map(({ result }) => textOf(result));
    expect(errors).toHaveLength(CODES.length);
    for (const error of errors) expect(error).not.toMatch(/copy|ssh-secrets-mcp-/);
  },
);

Given("the upload step of `ssh_put_sudo` succeeded", async (world: World) => {
  await startTransfers(world, {});
});

const failWriteSteps = async (world: World) => {
  const { docker, watch } = world;
  const failed: UnknownPut[] = [];
  for (const code of CODES) {
    let id = "";
    watch.refuse((args) => {
      if (!isWriteOf("/srv/")(args)) return undefined;
      id = randomPartIn(String(args.at(-1)));
      return code;
    });
    const { target, before, contents } = await preparePut(world, { tool: "ssh_put_sudo", kind: "existing" });
    const result = await put(world, "ssh_put_sudo", target, contents, NEVER_ABORTED);
    watch.refuse(() => undefined);
    expect(result.isError, code).toBe(true);
    failed.push({ tool: "ssh_put_sudo", target, contents, id, error: textOf(result), reason: reasonOf(code) });
    expect(before).toBeDefined();
    expect(remoteFile(docker, target), code).toEqual(before);
    const commands = takeCommands(docker);
    expect(commands, code).toHaveLength(2);
    expect(commands[0], "the upload step").toContain(`ssh-secrets-mcp-up-${id}; want=`);
    expect(commands[1], "the removal").toContain(`rm -rf -- "\${TMPDIR:-/tmp}"/ssh-secrets-mcp-up-${id}`);
  }
  return failed;
};

Given("the local ssh client of the write step cannot start \\(see `id-run-client-not-started`)", async (world: World) => {
  world.failed = await failWriteSteps(world);
  await expectNothingLeft(world.docker);
});

const NOT_STARTED = "The local ssh client did not start: <reason>. sudo did not run on '<host>'. <path> was not changed.";

Then(
  /^the call fails with "(The local ssh client did not start: <reason>\. sudo did not run on '<host>'\. <path> was not changed\.)"$/,
  ({ failed }: World, text: string) => {
    expect(text).toBe(NOT_STARTED);
    expect(failed).toHaveLength(CODES.length);
    for (const one of failed) expect(one.error).toBe(filledIn(text, { ...valuesOf(one), reason: one.reason }));
  },
);

Then(
  "the sentence of `id-transfer-upload-folder-not-removed` follows on its own line when removing the upload folder did not work",
  async (world: World) => {
    const removals = CODES.map(() => hook(world.docker, REMOVAL_FAILS, ""));
    const failed = await failWriteSteps(world);
    for (const removal of removals) await removal.struck();
    expect(failed).toHaveLength(CODES.length);
    for (const one of failed) {
      expect(one.error).toBe(`${filledIn(NOT_STARTED, { ...valuesOf(one), reason: one.reason })}\n${uploadFolderLeft(one)}`);
      expect(remoteFile(world.docker, `/tmp/ssh-secrets-mcp-up-${one.id}/data`)?.contents, "the copy").toBe(one.contents);
    }
  },
);

