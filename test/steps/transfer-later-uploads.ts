/**
 * Step definitions of `features/transfer.feature`: a later upload of a file on the same Connection that fails, and its temporary
 * backup. The Host is example-host-2, the Docker sshd, with the real scripts.
 *
 * - The write fails once a part of the file is written. The checksum does not match because something adds a byte to the file
 *   after the write. A call is stopped once the file is written.
 * - An aborted call has no result: only a restore that failed writes a line on the MCP server's stderr.
 * - Undoing prints on stdout and rm on stderr, so the order of their lines in an error is not fixed.
 */
import { Given, Then, When } from "quickpickle";
import { expect } from "vitest";
import { textOf } from "../fixture.ts";
import { HOST } from "./connect-hosts.ts";
import type { DocString } from "./example-hosts.ts";
import {
  APP_CONF,
  backedUpFiles,
  BACKUPS,
  backupsOf,
  earlierBackupText,
  eachStop,
  expectNothingLeft,
  filledIn,
  firstBackupPath,
  hook,
  idOf,
  type Kind,
  NEVER_ABORTED,
  OPENED,
  openConnectionAt,
  type PreparedPut,
  preparePut,
  put,
  PUT_TOOLS,
  type PutTool,
  putWithFaults,
  putWorks,
  type RemoteFile,
  remoteFile,
  RM_FAILS,
  runOutOfTime,
  sha256,
  startTransfers,
  type Step,
  step,
  STEPS,
  stopPuts,
  type StoppedPut,
  type TransferWorld,
  uploadedText,
} from "./transfer-calls.ts";
import { valuesOf } from "./transfer-undo-fails.ts";
import { backupOf, failsToWrite, oldContents, RESTORING_FAILS, temporaryName } from "./transfer-undo.ts";

type Way = "the write fails" | "the checksum does not match" | "the call times out" | "the call is aborted";

/** An upload that changed the file, and then failed. */
export interface FailedPut extends PreparedPut {
  readonly name: string;
  readonly way: Way;
  readonly id: string;
  readonly after: RemoteFile | undefined;
  /** The text of the error; an aborted call has none. */
  readonly error: string | undefined;
}

interface World extends TransferWorld {
  failWith: (faults: ReadonlyArray<Step>) => Promise<ReadonlyArray<FailedPut>>;
  failed: ReadonlyArray<FailedPut>;
  notDeleted: ReadonlyArray<NotDeleted>;
}

const ADDS_A_BYTE = step(STEPS.written.pattern, 'printf x >> "$(readlink /proc/$$/fd/0)"; struck');

const ON_THE_HOST = [
  { way: "the write fails", at: failsToWrite },
  { way: "the checksum does not match", at: ADDS_A_BYTE },
] as const;

const failOnTheHost = async (
  world: TransferWorld,
  tool: PutTool,
  kind: Kind,
  { way, at }: (typeof ON_THE_HOST)[number],
  faults: ReadonlyArray<Step>,
): Promise<FailedPut> => {
  const { docker } = world;
  const prepared = await preparePut(world, { tool, kind });
  const { target } = prepared;
  const result = await putWithFaults(world, prepared, [at, ...faults]);
  expect(result.isError, `${tool}, ${way}`).toBe(true);
  return {
    ...prepared,
    name: `${tool}, ${kind}, ${way}`,
    way,
    id: idOf(world, target),
    after: remoteFile(docker, target),
    error: textOf(result),
  };
};

const asFailed = (one: StoppedPut): FailedPut => ({ ...one, way: one.how === "abort" ? "the call is aborted" : "the call times out" });

/** With both tools, make an upload of a file of this kind fail in each way, while `faults` strike too. */
export const failEachWay = async (world: TransferWorld, kind: Kind, faults: ReadonlyArray<Step>): Promise<ReadonlyArray<FailedPut>> => {
  const failed: FailedPut[] = [];
  for (const tool of PUT_TOOLS) for (const way of ON_THE_HOST) failed.push(await failOnTheHost(world, tool, kind, way, faults));
  const stops = (["abort", "timeout"] as const).flatMap((how) => eachStop(how, [kind], STEPS.written, faults));
  const stopped = await stopPuts(world, stops, (held) => {
    expect(remoteFile(world.docker, held.target)?.contents, held.target).toBe(held.contents);
  });
  const all = [...failed, ...stopped.map(asFailed)];
  expect(all).toHaveLength(4 * PUT_TOOLS.length);
  return all;
};

/**
 * The error of an upload that failed: `onTheHost` when the Host's script says it, with the reason in place of `<why>`; `undone` when
 * the MCP server undid the write after a timeout.
 */
export const failedPutError = ({ way, tool, target, contents }: FailedPut, onTheHost: string, undone: string) => {
  switch (way) {
    case "the write fails":
      return `${tool} to ${HOST}:${target} failed: ${onTheHost.replace("<why>", `Writing ${target} failed`)}`;
    case "the checksum does not match":
      return `${tool} to ${HOST}:${target} failed: ${onTheHost.replace("<why>", `The SHA-256 of ${target} after writing is ${sha256(`${contents}x`)}, not ${sha256(contents)}`)}`;
    case "the call times out":
      return `${tool} to ${HOST}:${target} timed out after 120 s. ${undone}`;
    case "the call is aborted":
      return undefined;
  }
};

const temporaryFolder = ({ tool, id }: Pick<FailedPut, "tool" | "id">) => `${BACKUPS[tool]}/${temporaryName({ id })}`;

const temporaryBackup = (one: Pick<FailedPut, "tool" | "id" | "target">) => backupOf({ ...one, kind: "changed before" });

const expectFirstBackupUnchanged = ({ docker }: TransferWorld, one: FailedPut) => {
  const path = firstBackupPath(one);
  expect(one.firstBackup, one.name).toHaveLength(1);
  expect(backedUpFiles(docker, [path]), one.name).toEqual(one.firstBackup);
  expect(remoteFile(docker, path), one.name).toMatchObject({ type: "regular file", contents: oldContents(one), owner: one.before?.owner, mode: "640" });
};

const expectTemporaryKept = ({ docker }: TransferWorld, one: Pick<FailedPut, "name" | "tool" | "id" | "target" | "before">) => {
  const { type, owner, mode, contents } = one.before ?? { type: "no file" };
  expect(remoteFile(docker, temporaryBackup(one)), `${one.name}: the temporary backup`).toMatchObject({ type, owner, mode, contents });
};

Given("a later upload of a file on the same Connection", async (world: World) => {
  await startTransfers(world, {});
});

When("the write fails, the checksum does not match, the call times out or it is aborted", (world: World) => {
  world.failWith = (faults) => failEachWay(world, "changed before", faults);
});

Then(
  "the file is restored from the temporary backup to its state before that upload, the temporary backup is deleted, and the first backup is unchanged",
  async (world: World) => {
    const { docker, server } = world;
    for (const one of await world.failWith([])) {
      expect(one.before?.contents, one.name).toMatch(/^changed /);
      expect(one.after, one.name).toEqual(one.before);
      expect(backupsOf(docker, one.tool, one.target), one.name).toEqual([OPENED]);
      expect(remoteFile(docker, temporaryFolder(one)), `${one.name}: the folder of the temporary backup`).toBeUndefined();
      expectFirstBackupUnchanged(world, one);
      const from = `the temporary backup ${temporaryBackup(one)}, then deleted it.`;
      expect(one.error, one.name).toBe(failedPutError(one, `<why>; restored the old file from ${from}`, `Restored ${one.target} from ${from}`));
    }
    expect(server.f.warnings).toEqual([]);
    await expectNothingLeft(docker);
  },
);

Then(/^for `ssh_put` to example-host-2:\/srv\/app\.conf that timed out, the error is:$/, async (world: World, text: DocString) => {
  const { docker } = world;
  await openConnectionAt(world, "2026-03-05T09:30:05.123Z");
  const target = APP_CONF;
  docker.exec(`echo old > ${target} && chown example-user ${target}`);
  await putWorks(world, "ssh_put", target, "first\n");
  const before = remoteFile(docker, target);
  const held = hook(docker, STEPS.written, target);
  const call = put(world, "ssh_put", target, "second\n", NEVER_ABORTED);
  call.catch(() => undefined);
  await held.struck();
  runOutOfTime(world, 1);
  const result = await call;
  const values = { YYYY: "2026", MM: "03", DD: "05", random: idOf(world, target) };
  expect(textOf(result)).toBe(filledIn(String(text), values));
  expect(remoteFile(docker, target)).toEqual(before);
});

const RESTORES_OTHER_BYTES = step(RESTORING_FAILS.pattern, "printf other; struck; exit 0");

Given("restoring fails", async (world: World) => {
  world.failed = await world.failWith([RESTORING_FAILS]);
});

Then("the temporary backup is kept, and the error names it, as it names a kept backup", async (world: World) => {
  for (const one of world.failed) {
    expect(one.after?.contents, `${one.name}: the file that was not restored`).toBe("part");
    expectTemporaryKept(world, one);
    expectFirstBackupUnchanged(world, one);
    const damaged = `RESTORING FAILED: ${one.target} may be damaged. The old file is in ${temporaryBackup(one)}.`;
    expect(one.error, one.name).toBe(failedPutError(one, `<why>; ${damaged}`, damaged));
  }
  for (const tool of PUT_TOOLS) {
    for (const fault of [RESTORING_FAILS, RESTORES_OTHER_BYTES]) {
      const kept = await failOnTheHost(world, tool, "existing", ON_THE_HOST[0], [fault]);
      const damaged = `RESTORING FAILED: ${kept.target} may be damaged. The old file is in ${firstBackupPath(kept)}.`;
      expect(kept.error, `a kept backup: ${fault.action}`).toBe(failedPutError(kept, `<why>; ${damaged}`, damaged));
      expect(remoteFile(world.docker, firstBackupPath(kept))?.contents).toBe(oldContents(kept));
    }
  }
  await expectNothingLeft(world.docker);
});

const ABORTED_LINE =
  "ssh-secrets-mcp: <tool> to <host>:<path> was aborted. Restoring the old file failed: <path> may be damaged. " +
  "Its old content is in the backup <root>/<stamp><path> or <root>/<stamp>-temporary-<id><path>.";

Then(
  "after an abort, which returns no error, the line of `id-transfer-aborted-restore-fails` names it",
  ({ failed, server }: World) => {
    const aborted = failed.filter(({ way }) => way === "the call is aborted");
    expect(aborted).toHaveLength(PUT_TOOLS.length);
    expect([...server.f.warnings].sort()).toEqual(aborted.map((one) => filledIn(ABORTED_LINE, valuesOf(one))).sort());
  },
);

interface NotDeleted extends Pick<FailedPut, "name" | "tool" | "target" | "id" | "before" | "after"> {
  readonly text: string | undefined;
  readonly expected: string | undefined;
  readonly left: Partial<RemoteFile> | undefined;
}

/** Deleting a temporary backup fails. */
export const DELETING_FAILS = step((path) => `rm -rf -- *-temporary-* by *${path}*`, RM_FAILS);

const notDeletedAfterSuccess = async (world: TransferWorld, tool: PutTool): Promise<NotDeleted> => {
  const { docker } = world;
  const prepared = await preparePut(world, { tool, kind: "changed before" });
  const { target, contents, before } = prepared;
  const deleting = hook(docker, DELETING_FAILS, target);
  const text = await putWorks(world, tool, target, contents);
  await deleting.struck();
  const id = idOf(world, target);
  const lines =
    `${earlierBackupText(tool, firstBackupPath(prepared))}\n` +
    `The temporary backup ${temporaryFolder({ tool, id })} could not be deleted.`;
  return {
    name: `${tool}, the upload works`,
    ...{ tool, target, id, before, text, after: remoteFile(docker, target) },
    expected: uploadedText(world, prepared, lines),
    left: { ...before, contents },
  };
};

const saidByRm = (one: Pick<FailedPut, "tool" | "id">) => `rm: cannot remove '${temporaryFolder(one)}': Operation not permitted`;

const NO_SPACE = "cp: error writing the backup: No space left on device";

const copyingFails = async (world: TransferWorld, tool: PutTool): Promise<NotDeleted> => {
  const { docker } = world;
  const prepared = await preparePut(world, { tool, kind: "changed before" });
  const { target, before } = prepared;
  const fails = step(STEPS.backupCopied.pattern, `"$real" "$@"; echo '${NO_SPACE}' >&2; struck; exit 1`);
  const text = textOf(await putWithFaults(world, prepared, [fails, DELETING_FAILS]));
  const one = { name: `${tool}, the temporary backup fails`, tool, target, before, id: idOf(world, target), after: remoteFile(docker, target) };
  const expected =
    `${tool} to ${HOST}:${target} failed: ${NO_SPACE}\n${saidByRm(one)}\n` +
    `The temporary backup to ${temporaryBackup(one)} failed; ${target} was not changed.`;
  return { ...one, text, expected, left: before };
};

Given("the temporary backup cannot be deleted", async (world: World) => {
  const notDeleted: NotDeleted[] = [];
  for (const tool of PUT_TOOLS) notDeleted.push(await notDeletedAfterSuccess(world, tool), await copyingFails(world, tool));
  const failed = await failEachWay(world, "changed before", [DELETING_FAILS]);
  const beforeTheWrite = await stopPuts(world, eachStop("timeout", ["changed before"], STEPS.backupCopied, [DELETING_FAILS]), () => undefined);
  for (const one of failed) {
    const from = `the temporary backup ${temporaryBackup(one)}; deleting it failed.`;
    const expected = failedPutError(one, `${saidByRm(one)}\n<why>; restored the old file from ${from}`, `Restored ${one.target} from ${from}\n${saidByRm(one)}`);
    notDeleted.push({ ...one, text: one.error, expected, left: one.before });
  }
  for (const one of beforeTheWrite) {
    const expected = failedPutError(asFailed(one), "", `${one.target} was not changed.\n${saidByRm(one)}`);
    notDeleted.push({ ...one, name: `${one.name}, before the write`, text: one.error, expected, left: one.before });
  }
  world.notDeleted = notDeleted;
});

const linesOf = (text: string | undefined, start: string) => text?.replace(start, `${start}\n`).split("\n").sort();

Then("the result or the error says so, naming it", async (world: World) => {
  expect(world.notDeleted).toHaveLength(7 * PUT_TOOLS.length);
  for (const one of world.notDeleted) {
    const start = `${one.tool} to ${HOST}:${one.target} timed out after 120 s. `;
    expect(linesOf(one.text, start), one.name).toEqual(linesOf(one.expected, start));
    expect(one.after, one.name).toEqual(one.left);
    expectTemporaryKept(world, one);
  }
  await expectNothingLeft(world.docker);
});
