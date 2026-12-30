/**
 * Step definitions of `features/transfer.feature`: the backup folder of a Connection, and which upload makes the first backup of a
 * file. The Host is example-host-2, the Docker sshd, with the real scripts; `ssh_connect_root` logs in to it as toor, through
 * example-host-8.
 *
 * - A Connection opens at the time that the clock of the MCP server shows, and the clock moves only when a step moves it.
 * - The process of the MCP server is in the time zone of Tokyo where a scenario is about UTC.
 */
import { join } from "node:path";
import { Effect } from "effect";
import { Given, Then, When } from "quickpickle";
import { expect, vi } from "vitest";
import { textOf } from "../fixture.ts";
import { HOST } from "./connect-hosts.ts";
import { connected, mastersIn } from "./example-hosts.ts";
import { killMasters, vanishedText } from "./tools-control-socket.ts";
import {
  APP_CONF,
  backedUpFiles,
  BACKUPS,
  backupsOf,
  closeConnection,
  eachStop,
  expectNothingLeft,
  filledIn,
  firstBackupPath,
  firstBackupText,
  folderOf,
  HOLD,
  hook,
  makeExisting,
  NEVER_ABORTED,
  openConnectionAt,
  OWNER_WORDS,
  type PreparedPut,
  preparePut,
  put,
  PUT_TOOLS,
  putWorks,
  type RemoteFile,
  remoteFile,
  runOutOfTime,
  setClock,
  startTransfers,
  STEPS,
  stopPuts,
  type TransferWorld,
  uploadedText,
  writeLocal,
} from "./transfer-calls.ts";
import { failEachWay, type FailedPut, failedPutError } from "./transfer-later-uploads.ts";
import { oldContents } from "./transfer-undo.ts";
import { prepareSudoPut, UPLOAD_STEPS } from "./transfer-upload.ts";

interface FirstChange extends PreparedPut {
  readonly text: string;
}

interface OnNewConnection {
  readonly name: string;
  readonly stamp: string;
  readonly roots: ReadonlyArray<string>;
  readonly contents: string;
  readonly backupsBefore: ReadonlyArray<string>;
  readonly backupsAfter: ReadonlyArray<string>;
}

interface World extends TransferWorld {
  changed: ReadonlyArray<FirstChange>;
  ended: ReadonlyArray<Pick<PreparedPut, "tool" | "target" | "before">>;
  createdThenFailed: ReadonlyArray<FailedPut>;
  newConnections: ReadonlyArray<OnNewConnection>;
}

const homeOf = ({ docker }: TransferWorld, user: string) => docker.exec(`getent passwd ${user} | cut -d: -f6`).trim();

const foldersNamed = ({ docker }: TransferWorld, stamp: string) => docker.exec(`find / -xdev -type d -name '${stamp}*' | sort`).split("\n").filter(Boolean);

Given("an upload", async (world: World) => {
  await startTransfers(world, {});
});

Then(/^`<root>` is `([^`]+)` for `ssh_put` and `([^`]+)` for `ssh_put_sudo`$/, async (world: World, ofLogin: string, ofSudo: string) => {
  const roots = { ssh_put: ofLogin.replace(/^~/, homeOf(world, "example-user")), ssh_put_sudo: ofSudo };
  for (const tool of PUT_TOOLS) {
    const prepared = await preparePut(world, { tool, kind: "existing" });
    const text = await putWorks(world, tool, prepared.target, prepared.contents);
    const backup = `${roots[tool]}/1970-01-01T00-00-00-000Z${prepared.target}`;
    expect(remoteFile(world.docker, backup)?.contents, tool).toBe(oldContents(prepared));
    expect(text).toBe(uploadedText(world, prepared, firstBackupText(tool, backup)));
  }
  const folders = Object.values(roots).map((root) => `${root}/1970-01-01T00-00-00-000Z`);
  expect(foldersNamed(world, "1970-01-01T")).toEqual(folders.sort());
});

const OPENED_AT = "2026-03-05T09:30:05.123Z";
const FOLDER = "2026-03-05T09-30-05-123Z";

const MS_PER_MINUTE = 60_000;

const wait = ({ clock }: TransferWorld, minutes: number) => Effect.runPromise(clock.adjust(minutes * MS_PER_MINUTE));

Given("`ssh_connect` opens a Connection", async (world: World) => {
  world.context.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv("TZ", "Asia/Tokyo");
  expect(new Intl.DateTimeFormat().resolvedOptions().timeZone).toBe("Asia/Tokyo");
  await startTransfers(world, {});
  await openConnectionAt(world, OPENED_AT);
});

Then("it reads the time once, when the Connection opens, and keeps it with the Connection", async (world: World) => {
  const { docker } = world;
  await wait(world, 11);
  makeExisting(docker, "ssh_put", APP_CONF, "old");
  await putWorks(world, "ssh_put", APP_CONF, "new\n");
  expect(remoteFile(docker, `/home/example-user/.ssh-secrets-mcp-backups/${FOLDER}/srv/app.conf`)?.contents).toBe("old\n");
  await wait(world, 24 * 60);
  for (const tool of PUT_TOOLS) {
    const { target, contents } = await preparePut(world, { tool, kind: "existing" });
    await putWorks(world, tool, target, contents);
    expect(backupsOf(docker, tool, target), tool).toEqual([FOLDER]);
  }
  expect(foldersNamed(world, "20??-??-??T")).toEqual(PUT_TOOLS.map((tool) => `${BACKUPS[tool]}/${FOLDER}`));
});

const OWNERS_AND_MODES = [
  { owner: "example-user:example-user", mode: "600", asLoginUser: "example-user:example-user" },
  { owner: "example-user:sudo", mode: "664", asLoginUser: "example-user:sudo" },
  { owner: "www-data:sudo", mode: "660", asLoginUser: "example-user:sudo" },
  { owner: "root:adm", mode: "666", asLoginUser: "example-user:example-user" },
];

Then(
  "every `ssh_put` and `ssh_put_sudo` on that Connection backs up into `<root>\\/<the time the Connection opened>\\/<remote path>`",
  async (world: World) => {
    for (const tool of PUT_TOOLS) {
      const { target, contents, before } = await preparePut(world, { tool, kind: "existing" });
      await putWorks(world, tool, target, contents);
      expect(remoteFile(world.docker, `${BACKUPS[tool]}/${FOLDER}${target}`)?.contents, tool).toBe(before?.contents);
    }
  },
);

Then(
  "a backup of `ssh_put_sudo` keeps the owner, group and mode of the file, and one of `ssh_put` keeps them as far as the Login user can set them",
  async (world: World) => {
    const { docker } = world;
    for (const tool of PUT_TOOLS) {
      for (const { owner, mode, asLoginUser } of OWNERS_AND_MODES) {
        const { target, contents } = await preparePut(world, { tool, kind: "existing" });
        docker.exec(`chown ${owner} ${target} && chmod ${mode} ${target}`);
        const before = remoteFile(docker, target);
        await putWorks(world, tool, target, contents);
        const backup = remoteFile(docker, `${BACKUPS[tool]}/${FOLDER}${target}`);
        const kept = { owner: tool === "ssh_put" ? asLoginUser : owner, mode };
        expect(backup, `${tool}, ${owner}, ${mode}`).toEqual({ ...before, ...kept, inode: backup?.inode });
        expect(remoteFile(docker, target), `${tool}, ${owner}, ${mode}: the file`).toEqual({ ...before, contents });
      }
    }
  },
);

Then("the folders that a backup makes have mode 0700", ({ docker }: World) => {
  for (const tool of PUT_TOOLS) {
    const modes = docker.exec(`find ${BACKUPS[tool]} -type d -printf '%m %p\\n'`).split("\n").filter(Boolean);
    expect(modes.length, tool).toBeGreaterThan(2);
    for (const line of modes) expect(line, tool).toMatch(/^700 /);
  }
});

Then("the time is in UTC, to the millisecond, with `-` in place of `:` and `.`", async (world: World) => {
  await openConnectionAt(world, "2027-12-31T23:59:59.007Z");
  for (const tool of PUT_TOOLS) {
    const { target, contents } = await preparePut(world, { tool, kind: "existing" });
    await putWorks(world, tool, target, contents);
    expect(backupsOf(world.docker, tool, target), tool).toEqual(["2027-12-31T23-59-59-007Z"]);
  }
});

When("`ssh_put` or `ssh_put_sudo` first changes an existing file on it", async (world: World) => {
  const changed: FirstChange[] = [];
  for (const tool of [...PUT_TOOLS, ...PUT_TOOLS]) {
    const prepared = await preparePut(world, { tool, kind: "existing" });
    changed.push({ ...prepared, text: await putWorks(world, tool, prepared.target, prepared.contents) });
  }
  world.changed = changed;
});

const expectFirstBackup = ({ docker }: TransferWorld, one: Pick<PreparedPut, "tool" | "target">, before: RemoteFile | undefined) => {
  const backup = remoteFile(docker, firstBackupPath(one));
  expect(before?.type, one.target).toBe("regular file");
  expect(backup, one.target).toEqual({ ...before, inode: backup?.inode });
  expect(backup?.inode, `${one.target}: a file of its own`).not.toBe(before?.inode);
};

Then(
  /^the file is backed up into the Connection's folder, the backup is kept, and the result reads "([^"]+)"$/,
  async (world: World, line: string) => {
    const { docker, changed } = world;
    expect(changed).toHaveLength(2 * PUT_TOOLS.length);
    for (const one of changed) {
      expect(one.before?.contents).toBe(oldContents(one));
      expectFirstBackup(world, one, one.before);
      expect(remoteFile(docker, one.target), one.target).toEqual({ ...one.before, contents: one.contents });
      expect(one.text).toBe(uploadedText(world, one, filledIn(line, { path: firstBackupPath(one), ...OWNER_WORDS[one.tool] })));
    }
    expect(backedUpFiles(docker, Object.values(BACKUPS))).toHaveLength(changed.length);
    await expectNothingLeft(docker);
  },
);

const refuseFirst = async (world: World) => {
  const { f } = world.server;
  const refused = [];
  for (const tool of PUT_TOOLS) {
    const { target, before } = await preparePut(world, { tool, kind: "existing" });
    await writeLocal(join(f.workDir, "refused"), "refused\n");
    const result = await f.callTool(tool, { host: HOST, local_path: "refused", remote_path: target, mode: "0600" });
    expect(result.isError, tool).toBe(true);
    expect(textOf(result)).toContain(`REFUSED: ${target} exists `);
    refused.push({ tool, target, before });
  }
  return refused;
};

const timeOutFirst = async (world: World) => {
  const what = await prepareSudoPut(world, "existing");
  const receiving = hook(world.docker, UPLOAD_STEPS.receiving(HOLD), what.target);
  const inUploadStep = put(world, what.tool, what.target, what.contents, NEVER_ABORTED);
  inUploadStep.catch(() => undefined);
  await receiving.struck();
  runOutOfTime(world, 1);
  const inUploadStepError = textOf(await inUploadStep);
  const stops = [...eachStop("timeout", ["existing"], STEPS.uploading, []).slice(0, 1), ...eachStop("timeout", ["existing"], STEPS.uploadChecked, [])];
  const stopped = await stopPuts(world, stops, () => undefined);
  expect(stopped.map(({ tool }) => tool)).toEqual(["ssh_put", ...PUT_TOOLS]);
  const all = [...stopped.map((one) => ({ ...one, text: one.error })), { ...what, text: inUploadStepError }];
  receiving.release();
  for (const { text, tool, target } of all) expect(text).toBe(`${tool} to ${HOST}:${target} timed out after 120 s. ${target} was not changed.`);
  return all;
};

Given(
  /^a first upload of a file on a Connection that ended before it backed the file up \(it was refused, or timed out during the upload\)$/,
  async (world: World) => {
    const { docker } = await startTransfers(world, {});
    world.ended = [...(await refuseFirst(world)), ...(await timeOutFirst(world))];
    expect(backedUpFiles(docker, Object.values(BACKUPS))).toEqual([]);
    for (const { target, before } of world.ended) expect(remoteFile(docker, target), target).toEqual(before);
    await expectNothingLeft(docker);
  },
);

const expectNextMakesFirstBackup = async (world: World, tool: PreparedPut["tool"], target: string) => {
  const { docker } = world;
  const before = remoteFile(docker, target);
  const one = { tool, target, contents: "the next upload\n" };
  const text = await putWorks(world, tool, target, one.contents);
  expect(before?.contents).toMatch(/^changed by hand/);
  expectFirstBackup(world, one, before);
  expect(backupsOf(docker, tool, target)).toHaveLength(1);
  expect(text).toBe(uploadedText(world, one, firstBackupText(tool, firstBackupPath(one))));
};

Then("the file counts as not changed: the next upload of it makes the first backup", async (world: World) => {
  expect(world.ended).toHaveLength(6);
  for (const { tool, target } of world.ended) {
    world.docker.exec(`echo 'changed by hand' > ${target}`);
    await expectNextMakesFirstBackup(world, tool, target);
  }
});

Given("an upload created a file and then failed, removing the new file", async (world: World) => {
  const { docker } = await startTransfers(world, {});
  world.createdThenFailed = await failEachWay(world, "new", []);
  for (const one of world.createdThenFailed) {
    expect([one.before, one.after], one.name).toEqual([undefined, undefined]);
    expect(one.error, one.name).toBe(failedPutError(one, "<why>; removed the new file.", `Removed the new file ${one.target}.`));
  }
  expect(backedUpFiles(docker, Object.values(BACKUPS))).toEqual([]);
});

Then(
  "the file counts as not created by this Connection: when it exists at the next upload, that upload makes the first backup",
  async (world: World) => {
    for (const { tool, target } of world.createdThenFailed) {
      makeExisting(world.docker, tool, target, "changed by hand");
      await expectNextMakesFirstBackup(world, tool, target);
    }
  },
);

const IDLE_S = 8;
const ROOT_BACKUPS = "/root/.ssh-secrets-mcp-backups";
const EVERY_ROOT = [...Object.values(BACKUPS), ROOT_BACKUPS];
const LOGIN_FILE = `${folderOf("ssh_put")}/on-each`;
const SUDO_FILE = `${folderOf("ssh_put_sudo")}/on-each`;

const uploadOnNew = async (world: World, name: string, time: string, open: () => Promise<unknown>, host: string): Promise<OnNewConnection> => {
  const { docker, server } = world;
  const { f } = server;
  await setClock(world, time);
  const contents = `before: ${name}\n`;
  docker.exec(`for file in ${LOGIN_FILE} ${SUDO_FILE}; do echo '${contents.trim()}' > $file; done && chown example-user ${LOGIN_FILE}`);
  const backupsBefore = backedUpFiles(docker, EVERY_ROOT);
  await writeLocal(join(f.workDir, "on-each"), `after: ${name}\n`);
  await open();
  await wait(world, 1);
  const asRoot = host !== HOST;
  const uploads = asRoot
    ? [{ tool: "ssh_put", file: SUDO_FILE }]
    : [
        { tool: "ssh_put", file: LOGIN_FILE },
        { tool: "ssh_put_sudo", file: SUDO_FILE },
      ];
  for (const { tool, file } of uploads) {
    const result = await f.callTool(tool, { host, local_path: "on-each", remote_path: file });
    expect(textOf(result), `${name}, ${tool}`).toMatch(/^Backup of the old file: /m);
  }
  const stamp = time.replace(/[:.]/g, "-");
  return { name, stamp, roots: asRoot ? [ROOT_BACKUPS] : Object.values(BACKUPS), contents, backupsBefore, backupsAfter: backedUpFiles(docker, EVERY_ROOT) };
};

Given(
  /^a new Connection to the Host \(after `ssh_close`, after the Connection closed when idle or vanished, or through `ssh_connect_root`\)$/,
  async (world: World) => {
    const { docker, f } = await startTransfers(world, { idleTimeout: `${IDLE_S}s` });
    world.context.onTestFinished(() => {
      docker.exec(`rm.real -rf ${ROOT_BACKUPS}`);
    });
    await closeConnection(world);
    const open = () => connected(world.server, HOST);
    const openAsRoot = async () => {
      const result = await f.callTool("ssh_connect_root", { host: "example-host-8", address: docker.address });
      expect(textOf(result)).toMatch(/^Connected to 'example-host-8'/);
    };
    const first = await uploadOnNew(world, "the first", "2026-03-05T09:30:05.123Z", open, HOST);
    await closeConnection(world);
    const afterClose = await uploadOnNew(world, "after ssh_close", "2026-03-05T09:30:05.124Z", open, HOST);
    await expect.poll(() => mastersIn(f), { timeout: (IDLE_S + 15) * 1000, message: "the idle Connection closed" }).toEqual([]);
    const afterIdle = await uploadOnNew(world, "after it closed when idle", "2026-03-05T10:00:00.000Z", open, HOST);
    await killMasters(f);
    expect(textOf(await f.callTool("ssh_run", { host: HOST, command: "true" }))).toBe(vanishedText(HOST));
    const afterVanish = await uploadOnNew(world, "after it vanished", "2026-03-06T09:30:05.123Z", open, HOST);
    const asRoot = await uploadOnNew(world, "through ssh_connect_root", "2026-04-05T09:30:05.123Z", openAsRoot, "example-host-8");
    world.newConnections = [first, afterClose, afterIdle, afterVanish, asRoot];
  },
);

Then("its uploads back up into a new folder, named after the time it opened", ({ docker, newConnections }: World) => {
  expect(newConnections).toHaveLength(5);
  for (const { name, stamp, roots, contents, backupsBefore, backupsAfter } of newConnections) {
    const added = backupsAfter.filter((line) => !backupsBefore.includes(line)).map((line) => line.slice(0, line.indexOf(" ")));
    const expected = roots.map((root) => `${root}/${stamp}${root === BACKUPS.ssh_put ? LOGIN_FILE : SUDO_FILE}`);
    expect(added, name).toEqual(expected);
    for (const path of expected) expect(remoteFile(docker, path)?.contents, path).toBe(contents);
  }
});

Then("the folders of earlier Connections stay as they are", ({ docker, newConnections }: World) => {
  const atTheEnd = backedUpFiles(docker, EVERY_ROOT);
  expect(atTheEnd).toHaveLength(9);
  for (const { name, backupsAfter } of newConnections) expect(atTheEnd, name).toEqual(expect.arrayContaining([...backupsAfter]));
});
