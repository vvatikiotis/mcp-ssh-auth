/**
 * Step definitions of `features/transfer.feature`: the size limit, what a Host needs, and the time limits. The Host is
 * example-host-2, the Docker sshd, with the real scripts. 120 s run out on fake timers and a test clock, while a shell
 * script runs in place of the local ssh client.
 *
 * The 120 s of a sudo upload start once `pass` ended and just before it waits for another upload of its remote path. No event
 * shows that moment. So `expectTotal`, before it moves the clocks, makes a whole upload of another path, which starts later and
 * does more.
 */
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Effect, Option } from "effect";
import { Given, Then, When } from "quickpickle";
import { expect, vi } from "vitest";
import { onLocal, textOf } from "../fixture.ts";
import { HOST, takeCommands } from "./connect-hosts.ts";
import { alive } from "./credentials.ts";
import { CREDENTIAL, type DocString, exists, LOGIN_ENTRY } from "./example-hosts.ts";
import { NO_FAKE_TIME_PER_POLL, useFakeTimeouts } from "./fake-time.ts";
import { endsOnSigterm } from "./run.ts";
import {
  APP_CONF,
  expectEachWorks,
  expectNothingLeft,
  expectRefused,
  folderOf,
  GET_TOOLS,
  type GetTool,
  HOLD,
  HOLD_AFTER,
  hook,
  type How,
  isPut,
  isWriteOf,
  NEVER_ABORTED,
  preparePut,
  put,
  PUT_TOOLS,
  type PutTool,
  putWorks,
  readLocal,
  remoteFile,
  runOutOfTime,
  sha256,
  startTransfers,
  step,
  STEPS,
  type Tool,
  TOOLS,
  transfer,
  type TransferWorld,
  UPLOAD_STEP,
  worked,
  writeLocal,
} from "./transfer-calls.ts";
import { enterJail, leaveJail, PROC_ERROR } from "./transfer-record.ts";
import { stopWrittenPuts, type UndoWorld } from "./transfer-undo.ts";

/** The world of a scenario whose calls time out or are aborted. */
export interface StoppedWorld extends TransferWorld {
  timeOutOrAbort: () => Promise<void>;
  downloads: ReadonlyArray<StoppedDownload>;
}

interface World extends StoppedWorld {
  appConfErrors: ReadonlyArray<string>;
}

const SIZE_LIMIT = 104_857_600;
const POLL = { interval: NO_FAKE_TIME_PER_POLL, timeout: 20_000 };

const makeLarge = async (path: string, size: number) => {
  await onLocal((fs) => Effect.andThen(fs.writeFileString(path, ""), fs.truncate(path, size - 1)));
  await onLocal((fs) => fs.writeFileString(path, "x", { flag: "a" }));
  const contents = Buffer.alloc(size);
  contents.write("x", size - 1);
  return sha256(contents);
};

Then(/^the size limit is 100 MB \(104,857,600 bytes; a file of exactly that size is allowed\)$/, async (world: World) => {
  const { docker, server } = world;
  const { f } = server;
  const largest = await makeLarge(join(f.workDir, "largest"), SIZE_LIMIT);
  await makeLarge(join(f.workDir, "too-large"), SIZE_LIMIT + 1);
  const sumOnTheHost = (path: string) => docker.exec(`sha256sum.real ${path}`).split(" ")[0];
  for (const tool of PUT_TOOLS) {
    const remote = `${folderOf(tool)}/large`;
    worked(await transfer(f, tool, "largest", remote), `${tool}, 104,857,600 bytes`);
    expect(sumOnTheHost(remote), tool).toBe(largest);
    expectRefused(
      await transfer(f, tool, "too-large", remote),
      tool,
      `${join(f.workDir, "too-large")} is 104857601 bytes, over the 100 MB limit of ${tool}. Split or compress it and upload the parts.`,
    );
    expect(sumOnTheHost(remote), `${tool}, after the refusal`).toBe(largest);
  }
  for (const tool of GET_TOOLS) {
    const remote = `${folderOf(tool)}/large`;
    worked(await transfer(f, tool, "got", remote), `${tool}, 104,857,600 bytes`);
    expect(sha256(await onLocal((fs) => fs.readFile(join(f.workDir, "got")))), tool).toBe(largest);
    docker.exec(`printf x >> ${remote}`);
    expectRefused(
      await transfer(f, tool, "got", remote),
      tool,
      `${tool} from ${HOST}:${remote} failed: ${remote} is 104857601 bytes, over the 100 MB limit of ${tool}. Split it with ssh_run (split) and get the parts. The local file was not changed.`,
    );
    expect(sha256(await onLocal((fs) => fs.readFile(join(f.workDir, "got")))), `${tool}, after the refusal`).toBe(largest);
  }
});

const expectUploadFails = async (world: World, tool: PutTool, text: string) => {
  const { target, contents, before } = await preparePut(world, { tool, kind: "existing" });
  const result = await put(world, tool, target, contents, NEVER_ABORTED);
  expectRefused(result, tool, `${tool} to ${HOST}:${target} failed: ${text}${target} was not changed.`);
  expect(before).toBeDefined();
  expect(remoteFile(world.docker, target), tool).toEqual(before);
};

/** Take a program away from the Host while `during` runs. */
export const without = async ({ context, docker }: TransferWorld, program: string, during: () => Promise<void>) => {
  const putBack = `if [ -e ${program}.away ]; then mv.real ${program}.away ${program}; fi`;
  context.onTestFinished(() => {
    docker.exec(putBack);
  });
  docker.exec(`mv.real ${program} ${program}.away`);
  await during();
  docker.exec(putBack);
};

const replaceStat = ({ docker }: World, lines: string) => {
  docker.exec(`printf '%s\\n' '#!/bin/sh' '${lines}' > /usr/bin/stat`);
};

Then(
  /^it needs a Linux Host with GNU coreutils \(`sha256sum`, `readlink -f`, `stat -c`; for `ssh_put_sudo`, `chroot --userspec` at `\/usr\/sbin\/chroot`\) and a readable `\/proc`$/,
  async (world: World) => {
    const { docker, server } = world;
    await expectEachWorks(world, (tool) => `works-${tool}`);
    await without(world, "/usr/bin/sha256sum", async () => {
      const { target, contents, before } = await preparePut(world, { tool: "ssh_put", kind: "existing" });
      const result = await put(world, "ssh_put", target, contents, NEVER_ABORTED);
      expect(textOf(result)).toMatch(/sha256sum: not found\nThe upload arrived incomplete or changed \(SHA-256 mismatch\); \S+ was not changed\.$/);
      expect(remoteFile(docker, target)).toEqual(before);
      const throughSudo = await preparePut(world, { tool: "ssh_put_sudo", kind: "existing" });
      const failed = await put(world, "ssh_put_sudo", throughSudo.target, contents, NEVER_ABORTED);
      expect(textOf(failed)).toMatch(/sha256sum: not found\nThe upload to \S+ arrived incomplete or changed \(SHA-256 mismatch\)\. \S+ was not changed\.$/);
      expect(remoteFile(docker, throughSudo.target)).toEqual(throughSudo.before);
    });
    for (const folder of [folderOf("ssh_put"), folderOf("ssh_put_sudo")]) docker.exec(`cd ${folder} && echo real > real && ln -s real link`);
    const refuseLinks = async (real: (tool: Tool) => string) => {
      for (const tool of TOOLS) {
        expect(textOf(await transfer(server.f, tool, `works-${tool}`, `${folderOf(tool)}/link`)), tool).toContain(
          `REFUSED: ${folderOf(tool)}/link is a symlink to ${real(tool)}. Give the real path.`,
        );
      }
    };
    await refuseLinks((tool) => `${folderOf(tool)}/real`);
    await without(world, "/usr/bin/readlink", () => refuseLinks((tool) => `${folderOf(tool)}/link`));
    await without(world, "/usr/sbin/chroot", () =>
      expectUploadFails(
        world,
        "ssh_put_sudo",
        "The Host has no /usr/sbin/chroot (GNU coreutils), which ssh_put_sudo needs to read the upload as the Login user; ",
      ),
    );
    await enterJail(world);
    for (const tool of PUT_TOOLS) await expectUploadFails(world, tool, PROC_ERROR(tool));
  },
);

Then(
  /^on a Host whose `stat` takes neither `-c` \(GNU\) nor `-f` \(BSD\), `ssh_put` to `\/srv\/app\.conf` on example-host-2 fails before writing, with:$/,
  async (world: World, text: DocString) => {
    await leaveJail(world);
    const { docker } = world;
    docker.exec("echo old > /srv/app.conf && chown example-user /srv/app.conf");
    const before = remoteFile(docker, "/srv/app.conf");
    replaceStat(world, 'case $1 in -c|-f) echo "stat: unknown option" >&2; exit 1;; esac');
    expectRefused(await put(world, "ssh_put", "/srv/app.conf", "new\n", NEVER_ABORTED), "ssh_put", String(text));
    expect(before?.contents).toBe("old\n");
    expect(remoteFile(docker, "/srv/app.conf")).toEqual(before);

    const { target } = await preparePut(world, { tool: "ssh_put", kind: "existing" });
    replaceStat(world, '[ "$1" = -f ] || exit 1; shift 3; exec stat.real -c "%U %G %a" -- "$1"');
    await putWorks(world, "ssh_put", target, "through -f\n");
    replaceStat(world, '[ "$1" = -c ] || exit 1; exec stat.real "$@"');
    await putWorks(world, "ssh_put", target, "through -c\n");
  },
);

const pidIn = async (file: string) => Number(await readLocal(file));

const isTransferStep = (args: ReadonlyArray<string>) => args.includes("ControlMaster=no") && !args.includes("-O");
const commandOf = (args: ReadonlyArray<string>) => String(args.at(-1));
/** Whether these are the arguments of the local ssh client of an upload step of `ssh_put_sudo`. */
export const isUploadStep = (args: ReadonlyArray<string>) => isTransferStep(args) && commandOf(args).includes("mkdir -- \"$u\"");

/** The local programs `pids` run until `seconds` passed on fake timers, and end then. */
export const expectEndsAfter = async ({ server: { f } }: TransferWorld, pids: ReadonlyArray<number>, seconds: number, advanceTo: (ms: number) => void) => {
  advanceTo(seconds * 1000 - 1);
  await f.callTool("ssh_hosts");
  for (const pid of pids) expect(alive(pid), `1 ms before ${seconds} s`).toBe(true);
  advanceTo(seconds * 1000);
  for (const pid of pids) await expect.poll(() => alive(pid), POLL).toBe(false);
};

Then("its timeout is 120 s", async (world: World) => {
  const { server, watch, docker } = world;
  const { f } = server;
  await writeLocal(join(f.workDir, "local"), "local\n");
  const remote = (tool: Tool) => `${folderOf(tool)}/slow-${tool}`;
  for (const tool of TOOLS) docker.exec(`echo old > ${remote(tool)}`);
  const running = (tool: Tool) => join(f.dir, `running-${tool}`);
  watch.replace((args) => {
    const tool = TOOLS.find((one) => (isPut(one) ? isWriteOf(remote(one))(args) : isTransferStep(args) && commandOf(args).includes(remote(one))));
    return tool === undefined ? undefined : endsOnSigterm(running(tool));
  });
  const { advanceTo } = useFakeTimeouts(world);
  const calls = TOOLS.map((tool) => {
    const call = f.callTool(tool, { host: HOST, local_path: isPut(tool) ? "local" : `got-${tool}`, remote_path: remote(tool) });
    call.catch(() => undefined);
    return { tool, call };
  });
  for (const tool of TOOLS) await expect.poll(() => exists(running(tool)), { ...POLL, message: tool }).toBe(true);
  await expectEndsAfter(world, await Promise.all(TOOLS.map((tool) => pidIn(running(tool)))), 120, advanceTo);
  for (const { tool, call } of calls) {
    const nothingToUndo = `The remote step had already ended, or had not started, so there was nothing to undo; check ${remote(tool)}.`;
    const text = isPut(tool)
      ? `${tool} to ${HOST}:${remote(tool)} timed out after 120 s. ${nothingToUndo}`
      : `${tool} from ${HOST}:${remote(tool)} timed out after 120 s. The local file was not changed.`;
    expectRefused(await call, tool, text);
  }
  vi.useRealTimers();
  watch.replace(() => undefined);
});

const untilThere = (file: string) => `while [ ! -e '${file}' ]; do sleep 0.05; done`;

/**
 * The 120 s of an upload with `tool` run from the start of the call: 50 s pass while it waits for another upload of the file, `uploadS`
 * in its upload step, or none when that step does not end, and its last step ends after the other `leftS`.
 */
export const expectTotal = async (world: TransferWorld, tool: PutTool, uploadS: number | undefined, leftS: number) => {
  const { clock, docker, server, watch } = world;
  const { f } = server;
  const pass = (seconds: number) => Effect.runPromise(clock.adjust(seconds * 1000));
  const { target } = await preparePut(world, { tool, kind: "existing" });
  const other = await preparePut(world, { tool, kind: "new" });
  const first = hook(docker, STEPS.written, target);
  const firstUpload = put(world, tool, target, "first\n", NEVER_ABORTED);
  firstUpload.catch(() => undefined);
  await first.struck();

  await writeLocal(join(f.workDir, "second"), "second\n");
  const [uploading, uploaded, writing] = ["uploading", "uploaded", "writing"].map((step) => join(f.dir, `${step}-${tool}-${leftS}`));
  const firstStep = String(tool === "ssh_put" ? writing : uploading);
  const before = watch.started.length;
  const secondUpload = f.callTool(tool, { host: HOST, local_path: "second", remote_path: target });
  secondUpload.catch(() => undefined);
  const passEnded = () => watch.started.slice(before).map((program) => program.ended());
  await expect.poll(passEnded, { timeout: 10_000, message: "the read of the sudo password, which is not counted" }).toEqual(tool === "ssh_put" ? [] : [true]);
  await putWorks(world, tool, other.target, other.contents);
  watch.replace((args) => {
    if (isWriteOf(target)(args)) return endsOnSigterm(String(writing));
    if (!isUploadStep(args)) return undefined;
    if (uploadS === undefined) return endsOnSigterm(String(uploading));
    const folder = /ssh-secrets-mcp-up-[0-9a-f]{16}/.exec(commandOf(args))?.[0];
    return `touch '${uploading}'; ${untilThere(String(uploaded))}; echo 'upload /tmp/${folder}'`;
  });
  const { advanceTo } = useFakeTimeouts(world);
  await pass(50);
  expect(await exists(firstStep), "the upload waits for the first one").toBe(false);
  first.release();
  worked(await firstUpload, "the first upload");
  await expect.poll(() => exists(firstStep), POLL).toBe(true);
  if (uploadS !== undefined) {
    await pass(uploadS);
    await writeLocal(String(uploaded), "");
    await expect.poll(() => exists(String(writing)), POLL).toBe(true);
  }
  await expectEndsAfter(world, [await pidIn(uploadS === undefined ? firstStep : String(writing))], leftS, advanceTo);
  expect(textOf(await secondUpload)).toMatch(new RegExp(`^${tool} to ${HOST}:${target} timed out after 120 s\\. `));
  vi.useRealTimers();
  watch.replace(() => undefined);
};

Then(
  /^for `ssh_put_sudo` the 120 s are the total for the wait for another upload \(see `id-transfer-wait-abort`\) and both steps$/,
  async (world: World) => {
    await expectTotal(world, "ssh_put_sudo", undefined, 70);
    await expectTotal(world, "ssh_put_sudo", 30, 40);
  },
);

Then(/^the time spent reading the `pass` entry is not counted \(see `id-credentials-read-time-not-counted`\)$/, async (world: World) => {
  const { clock, docker, server, watch } = world;
  const { f } = server;
  await writeLocal(join(f.workDir, "local"), "local\n");
  docker.exec(`echo remote > ${folderOf("ssh_get_sudo")}/read-slowly`);
  const answered = join(f.dir, "answered");
  const isRead = (args: ReadonlyArray<string>) => args.includes(LOGIN_ENTRY);
  watch.replace((args) => (isRead(args) ? `${untilThere(answered)}; echo '${CREDENTIAL}'` : undefined));
  const before = watch.started.length;
  const transfers = Promise.all([
    transfer(f, "ssh_put_sudo", "local", `${folderOf("ssh_put_sudo")}/put-slowly`),
    transfer(f, "ssh_get_sudo", "got", `${folderOf("ssh_get_sudo")}/read-slowly`),
  ]);
  const readsEnded = () => watch.started.slice(before).filter(({ args }) => isRead(args)).map(({ ended }) => ended());
  await expect.poll(readsEnded, { timeout: 10_000, message: "both transfers read the entry" }).toEqual([false, false]);
  await Effect.runPromise(clock.adjust(120_000));
  runOutOfTime(world, 0);
  await writeLocal(answered, "");
  const [uploaded, downloaded] = await transfers;
  watch.replace(() => undefined);
  worked(uploaded, "ssh_put_sudo");
  worked(downloaded, "ssh_get_sudo");
  expect(remoteFile(docker, `${folderOf("ssh_put_sudo")}/put-slowly`)?.contents).toBe("local\n");
  expect(await readLocal(join(f.workDir, "got"))).toBe("remote\n");
});

Given("an `ssh_put_sudo` call", async (world: World) => {
  const { docker } = await startTransfers(world, {});
  docker.exec("echo old > /srv/app.conf");
});

const outlastUploadStep = async (world: World) => {
  const { f } = world.server;
  const uploading = join(f.dir, "uploading");
  world.watch.replace((args) => (isUploadStep(args) ? endsOnSigterm(uploading) : undefined));
  const { advanceTo } = useFakeTimeouts(world);
  await writeLocal(join(f.workDir, "app.conf"), "new\n");
  const call = f.callTool("ssh_put_sudo", { host: HOST, local_path: "app.conf", remote_path: APP_CONF });
  call.catch(() => undefined);
  await expect.poll(() => exists(uploading), POLL).toBe(true);
  await expectEndsAfter(world, [await pidIn(uploading)], 120, advanceTo);
  const result = await call;
  vi.useRealTimers();
  world.watch.replace(() => undefined);
  return textOf(result);
};

const endUploadStepLate = async (world: World) => {
  const { clock, docker } = world;
  const checking = hook(docker, UPLOAD_STEP, APP_CONF);
  const call = put(world, "ssh_put_sudo", APP_CONF, "new\n", NEVER_ABORTED);
  call.catch(() => undefined);
  await checking.struck();
  await Effect.runPromise(clock.adjust(120_000));
  checking.release();
  const text = textOf(await call);
  await expectNothingLeft(docker);
  return text;
};

const expectNoWriteStep = ({ docker, watch }: World) => {
  expect(watch.started.filter(({ args }) => isUploadStep(args)).length).toBeGreaterThan(0);
  expect(watch.started.filter(({ args }) => isWriteOf(APP_CONF)(args))).toEqual([]);
  expect(takeCommands(docker).filter((command) => command.includes(APP_CONF))).toEqual([]);
  expect(remoteFile(docker, APP_CONF)?.contents).toBe("old\n");
};

When("its 120 s run out before the upload step ends", async (world: World) => {
  const outlasted = await outlastUploadStep(world);
  expectNoWriteStep(world);
  world.appConfErrors = [outlasted, await endUploadStepLate(world)];
});

Then("the write step does not start", (world: World) => {
  expectNoWriteStep(world);
});

Then(/^for example-host-2:\/srv\/app\.conf the error is:$/, ({ appConfErrors }: World, text: DocString) => {
  expect(appConfErrors.length).toBeGreaterThan(0);
  for (const error of appConfErrors) expect(error).toBe(String(text));
});

/** Uploads on an open Connection. */
export const givenPutCalls = async (world: StoppedWorld & UndoWorld) => {
  await startTransfers(world, {});
  world.timeOutOrAbort = () => stopWrittenPuts(world);
};

interface StoppedDownload {
  readonly name: string;
  readonly local: string;
  readonly before: string | undefined;
}

/** The mode, inode and contents of a local file, or `undefined` when nothing is there. */
export const localState = async (path: string) => {
  if (!(await exists(path))) return undefined;
  const { mode, ino } = await onLocal((fs) => fs.lstat(path));
  return `${mode} ${Option.getOrThrow(ino)} ${await readLocal(path)}`;
};

const GET_STEPS = [
  { at: "before the file is read", action: HOLD },
  { at: "once the whole file is sent", action: HOLD_AFTER },
];

interface HeldDownload extends StoppedDownload {
  readonly tool: GetTool;
  readonly remote: string;
  readonly controller: AbortController;
  readonly call: Promise<CallToolResult>;
}

/** Download with each tool, to a new file and over one, and hold it before the file is read and once it is all sent. */
export const holdDownloads = async ({ docker, server: { f } }: TransferWorld, batch: string): Promise<ReadonlyArray<HeldDownload>> => {
  const cases = GET_TOOLS.flatMap((tool) => GET_STEPS.flatMap(({ at, action }) => [true, false].map((there) => ({ tool, at, action, there }))));
  const prepared = [];
  for (const [n, { tool, at, action, there }] of cases.entries()) {
    const [remote, local] = [`${folderOf(tool)}/get-${batch}-${n}`, join(f.workDir, `got-${batch}-${n}`)];
    docker.exec(`echo 'from the Host' > ${remote}`);
    if (there) await writeLocal(local, "old\n");
    const hooked = hook(docker, step((path) => `cat -- ${path} *`, action), remote);
    const name = `${tool}, ${batch}, ${at}, ${there ? "over a file" : "a new file"}`;
    prepared.push({ name, tool, remote, local, there, hooked, before: await localState(local) });
  }
  const calls = prepared.map((one) => {
    const controller = new AbortController();
    const args = { host: HOST, remote_path: one.remote, local_path: one.local, overwrite: one.there };
    const call = f.callTool(one.tool, args, controller.signal);
    call.catch(() => undefined);
    return { ...one, controller, call };
  });
  for (const { hooked } of calls) await hooked.struck();
  return calls;
};

const stopDownloads = async (world: StoppedWorld, how: How): Promise<ReadonlyArray<StoppedDownload>> => {
  const { watch } = world;
  const calls = await holdDownloads(world, how);
  if (how === "abort") for (const { controller } of calls) controller.abort();
  else runOutOfTime(world, calls.length);
  for (const { name, tool, remote, call } of calls) {
    if (how === "abort") await expect(call, name).rejects.toThrow();
    else expectRefused(await call, name, `${tool} from ${HOST}:${remote} timed out after 120 s. The local file was not changed.`);
    const clients = () => watch.started.filter(({ args }) => commandOf(args).includes(`${remote}'`));
    await expect.poll(() => clients().map(({ ended }) => ended()).every(Boolean), { timeout: 10_000 }).toBe(true);
    expect(clients().length, name).toBeGreaterThan(0);
  }
  return calls;
};

/** Downloads on an open Connection. */
export const givenGetCalls = async (world: StoppedWorld) => {
  await startTransfers(world, {});
  world.timeOutOrAbort = async () => {
    world.downloads = [...(await stopDownloads(world, "abort")), ...(await stopDownloads(world, "timeout"))];
  };
};

When("it times out, or the tool call is aborted", async (world: StoppedWorld) => {
  await world.timeOutOrAbort();
});

Then("the local file is left unchanged", async ({ server: { f }, downloads }: StoppedWorld) => {
  expect(downloads).toHaveLength(2 * GET_TOOLS.length * GET_STEPS.length * 2);
  for (const { name, local, before } of downloads) expect(await localState(local), name).toBe(before);
  const names = await onLocal((fs) => fs.readDirectory(f.workDir));
  expect(names.sort()).toEqual(downloads.filter(({ before }) => before !== undefined).map(({ local }) => local.slice(f.workDir.length + 1)).sort());
});
