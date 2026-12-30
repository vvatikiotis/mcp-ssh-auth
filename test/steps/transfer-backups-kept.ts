/**
 * Step definitions of `features/transfer.feature`: a file that a Connection changed or created before, and something that is
 * already at the path of its first backup. The Host is example-host-2, the Docker sshd, with the real scripts.
 *
 * - Where both tools upload one file, it is in the folder of the Login user, and belongs to them.
 * - A later upload is held once the file is written, to see its temporary backup. What a symlink at the path of a backup points
 *   to is `pointsTo`.
 * - Each aborted upload with a tool serves one check: its own next upload, one after the backup got another owner, and one with
 *   the other tool.
 */
import { dirname } from "node:path";
import { Given, Then, When } from "quickpickle";
import { expect } from "vitest";
import { textOf } from "../fixture.ts";
import { HOST } from "./connect-hosts.ts";
import {
  APP_CONF,
  backedUpFiles,
  BACKUPS,
  earlierBackupText,
  eachStop,
  expectNothingLeft,
  expectRefused,
  filledIn,
  firstBackupPath,
  firstBackupText,
  folderOf,
  hook,
  idOf,
  makeExisting,
  NEVER_ABORTED,
  openConnectionAt,
  OWNER_WORDS,
  type PreparedPut,
  preparePut,
  put,
  PUT_TOOLS,
  type PutTool,
  putWithFaults,
  putWorks,
  type RemoteFile,
  remoteFile,
  runOutOfTime,
  startTransfers,
  step,
  STEPS,
  stopPuts,
  type TransferWorld,
  uploadedText,
} from "./transfer-calls.ts";
import { FORGED_LINES } from "./transfer-undo-fails.ts";
import { failsToWrite, oldContents, temporaryName } from "./transfer-undo.ts";

interface First extends PreparedPut {
  readonly name: string;
  readonly failed: boolean;
}

interface Later extends Pick<PreparedPut, "tool" | "target" | "contents" | "before"> {
  readonly name: string;
  readonly first: First;
  readonly temporaryFolder: string;
  readonly temporary: RemoteFile | undefined;
  readonly text: string;
}

interface AtBackupPath extends PreparedPut {
  readonly name: string;
  readonly backup: string;
  readonly pointsTo: string;
}

interface World extends TransferWorld {
  firsts: ReadonlyArray<First>;
  backupsOfFirsts: ReadonlyArray<string>;
  laters: ReadonlyArray<Later>;
  aborted: ReadonlyArray<PreparedPut>;
  atBackupPath: ReadonlyArray<AtBackupPath>;
}

const ROOTS = Object.values(BACKUPS);

const OTHER_TOOL = { ssh_put: "ssh_put_sudo", ssh_put_sudo: "ssh_put" } as const;

const PRINTS_FALSE_LINES = step(STEPS.backupCopied.pattern, `"$real" "$@"; printf '%s\\n' '${FORGED_LINES}'; struck; exit 0`);

const PRINTS_FALSE_LINE = step(STEPS.backupCopied.pattern, "echo 'backup /forged'; struck; exit 1");

const prepareFirst = async (world: World, tool: PutTool, how: string, kind: "existing" | "new", failed: boolean): Promise<First> => ({
  ...(await preparePut(world, { tool: "ssh_put", kind })),
  tool,
  failed,
  name: `${tool} ${how}`,
});

const expectRestored = ({ docker }: World, { name, target, before }: First) => {
  expect(before?.type, name).toBe("regular file");
  expect(remoteFile(docker, target), name).toEqual(before);
};

const changeFirst = async (world: World, tool: PutTool): Promise<First> => {
  const first = await prepareFirst(world, tool, "changed the file", "existing", false);
  await putWorks(world, tool, first.target, first.contents);
  return first;
};

const failFirst = async (world: World, tool: PutTool): Promise<First> => {
  const first = await prepareFirst(world, tool, "failed and restored the file", "existing", true);
  const failing = hook(world.docker, failsToWrite, first.target);
  const result = await put(world, tool, first.target, first.contents, NEVER_ABORTED);
  await failing.struck();
  const restored = `Writing ${first.target} failed; restored the old file from the backup ${firstBackupPath(first)}.`;
  expectRefused(result, first.name, `${tool} to ${HOST}:${first.target} failed: ${restored}`);
  expectRestored(world, first);
  return first;
};

const timeOutFirsts = async (world: World): Promise<ReadonlyArray<First>> => {
  const firsts: First[] = [];
  for (const tool of PUT_TOOLS) firsts.push(await prepareFirst(world, tool, "timed out and restored the file", "existing", true));
  const held = firsts.map(({ target }) => hook(world.docker, STEPS.written, target));
  const calls = Promise.all(firsts.map(({ tool, target, contents }) => put(world, tool, target, contents, NEVER_ABORTED)));
  calls.catch(() => undefined);
  for (const { struck } of held) await struck();
  runOutOfTime(world, firsts.length);
  for (const result of await calls) expect(textOf(result)).toMatch(/ timed out after .* Restored \S+ from the backup \S+\.$/);
  for (const first of firsts) expectRestored(world, first);
  return firsts;
};

const createFirst = async (world: World, tool: PutTool): Promise<First> => {
  const first = await prepareFirst(world, tool, "created the file", "new", false);
  await putWorks(world, tool, first.target, first.contents);
  const { user, group, mode } = OWNER_WORDS.ssh_put;
  world.docker.exec(`chown ${user}:${group} ${first.target} && chmod ${mode} ${first.target}`);
  return first;
};

const createWithEach = async (world: World) => {
  const created: First[] = [];
  for (const tool of PUT_TOOLS) created.push(await createFirst(world, tool));
  return created;
};

const setFirsts = (world: World, firsts: ReadonlyArray<First>) => {
  world.firsts = firsts;
  world.backupsOfFirsts = backedUpFiles(world.docker, ROOTS);
};

Given(
  "`ssh_put` or `ssh_put_sudo` already made the first backup of a file on this Connection, also in a call that then failed and restored the file from it, or created the file in a call that succeeded",
  async (world: World) => {
    await startTransfers(world, {});
    const firsts: First[] = [];
    for (const tool of PUT_TOOLS) firsts.push(await changeFirst(world, tool), await failFirst(world, tool));
    setFirsts(world, [...firsts, ...(await timeOutFirsts(world)), ...(await createWithEach(world))]);
  },
);

Given("this Connection created the file", async (world: World) => {
  await startTransfers(world, {});
  setFirsts(world, await createWithEach(world));
});

const namesItsBackup = ({ failed, tool }: First, next: PutTool) => !failed || tool === next;

const uploadAgain = async (world: World, tool: PutTool): Promise<ReadonlyArray<Later>> => {
  const { docker, firsts } = world;
  const uploads = firsts.filter((first) => namesItsBackup(first, tool)).map((first) => {
    const contents = `again with ${tool}: ${first.name}\n`;
    const { target } = first;
    const [before, written] = [remoteFile(docker, target), hook(docker, STEPS.written, target)];
    const call = put(world, tool, target, contents, NEVER_ABORTED);
    call.catch(() => undefined);
    return { first, name: `${first.name}, then ${tool}`, tool, target, contents, before, written, call };
  });
  const held = [];
  for (const { written, ...one } of uploads) {
    await written.struck();
    const temporaryFolder = `${BACKUPS[tool]}/${temporaryName({ id: idOf(world, one.target) })}`;
    held.push({ ...one, temporaryFolder, temporary: remoteFile(docker, `${temporaryFolder}${one.target}`) });
  }
  for (const { written } of uploads) written.release();
  const laters: Later[] = [];
  for (const { call, ...one } of held) {
    const result = await call;
    expect(result.isError ?? false, `${one.name}: ${textOf(result)}`).toBe(false);
    expect(remoteFile(docker, one.target), one.name).toEqual({ ...one.before, contents: one.contents });
    laters.push({ ...one, text: textOf(result) });
  }
  return laters;
};

When("either tool uploads it again", async (world: World) => {
  const laters: Later[] = [];
  for (const tool of PUT_TOOLS) laters.push(...(await uploadAgain(world, tool)));
  world.laters = laters;
});

const madeABackup = ({ kind }: PreparedPut) => kind === "existing";

const expectOnlyFirstBackups = ({ docker, firsts, backupsOfFirsts, laters }: World) => {
  expect(laters).toHaveLength(PUT_TOOLS.flatMap((tool) => firsts.filter((first) => namesItsBackup(first, tool))).length);
  expect(backedUpFiles(docker, ROOTS)).toEqual(backupsOfFirsts);
  const paths = backupsOfFirsts.map((line) => line.slice(0, line.indexOf(" ")));
  expect(paths.sort()).toEqual(firsts.filter(madeABackup).map(firstBackupPath).sort());
};

Then(
  "only the first backup is kept: it shows the file as it was before this Connection first changed it, and it stays where that upload put it, also when the other tool made it in a call that succeeded",
  async (world: World) => {
    const { docker, firsts } = world;
    expect(firsts).toHaveLength(4 * PUT_TOOLS.length);
    expectOnlyFirstBackups(world);
    for (const first of firsts.filter(madeABackup)) {
      const backup = remoteFile(docker, firstBackupPath(first));
      expect(first.before?.contents).toBe(oldContents(first));
      expect(backup, first.name).toEqual({ ...first.before, inode: backup?.inode });
    }

    for (const [tool, time, folder] of [
      ["ssh_put", "2026-03-05T09:30:05.123Z", "2026-03-05T09-30-05-123Z"],
      ["ssh_put_sudo", "2026-03-06T09:30:05.123Z", "2026-03-06T09-30-05-123Z"],
    ] as const) {
      await openConnectionAt(world, time);
      makeExisting(docker, "ssh_put", APP_CONF, `before ${tool}`);
      for (const contents of ["first\n", "second\n"]) await putWorks(world, tool, APP_CONF, contents);
      const backup = `${BACKUPS[tool]}/${folder}${APP_CONF}`;
      expect(docker.exec(`find ${ROOTS.join(" ")} -path '*${folder}*' ! -type d`)).toBe(`${backup}\n`);
      expect(remoteFile(docker, backup)?.contents).toBe(`before ${tool}\n`);
    }
  },
);

Then(
  "the upload makes a temporary backup instead, at `<root>\\/<the time the Connection opened>-temporary-<random>\\/<remote path>`, used only to restore the file, and deletes it when the call succeeds",
  async ({ docker, laters }: World) => {
    expect(laters.length).toBeGreaterThan(0);
    for (const { name, before, temporary, temporaryFolder } of laters) {
      expect(before?.type, name).toBe("regular file");
      expect(temporary, name).toEqual({ ...before, inode: temporary?.inode });
      expect(remoteFile(docker, temporaryFolder), name).toBeUndefined();
    }
    await expectNothingLeft(docker);
  },
);

const resultWith = (line: string, one: Later) => filledIn(line, { ...OWNER_WORDS.ssh_put, path: firstBackupPath(one.first) });

Then(/^the result names the first backup: "([^"]+)"$/, async (world: World, line: string) => {
  const ofBackups = world.laters.filter(({ first }) => madeABackup(first));
  expect(ofBackups).toHaveLength(8);
  for (const one of ofBackups) expect(one.text, one.name).toBe(uploadedText(world, one, resultWith(line, one)));

  await openConnectionAt(world, "1970-01-01T00:00:00.000Z");
  for (const tool of PUT_TOOLS) {
    const first = await prepareFirst(world, tool, "changed the file, with false lines", "existing", false);
    const path = firstBackupPath(first);
    expect(textOf(await putWithFaults(world, first, [PRINTS_FALSE_LINES]))).toBe(uploadedText(world, first, firstBackupText("ssh_put", path)));
    const again = { ...first, contents: "again\n" };
    const names = filledIn(line, { ...OWNER_WORDS.ssh_put, path });
    expect(textOf(await putWithFaults(world, again, [PRINTS_FALSE_LINES]))).toBe(uploadedText(world, again, names));
  }
});

Then(
  "when the other tool made the first backup in a call that failed, the upload makes a backup of its own instead: the MCP server records no backup path from a call that failed",
  async (world: World) => {
    const { docker } = world;
    await openConnectionAt(world, "1970-01-01T00:00:00.000Z");
    for (const tool of PUT_TOOLS) {
      const first = await failFirst(world, tool);
      const next = { tool: OTHER_TOOL[tool], target: first.target, contents: "with the other tool\n" };
      expect(await putWorks(world, next.tool, next.target, next.contents)).toBe(uploadedText(world, next, firstBackupText("ssh_put", firstBackupPath(next))));
      for (const one of [first, next]) expect(remoteFile(docker, firstBackupPath(one))?.contents, one.tool).toBe(oldContents(first));
    }

    for (const tool of PUT_TOOLS) {
      const first = await prepareFirst(world, tool, "failed, with a false line", "existing", true);
      const falseLine = hook(docker, PRINTS_FALSE_LINE, first.target);
      const failed = await put(world, tool, first.target, first.contents, NEVER_ABORTED);
      await falseLine.struck();
      expect(failed.isError, tool).toBe(true);
      const again = { ...first, contents: "again\n" };
      expect(await putWorks(world, tool, again.target, again.contents)).toBe(uploadedText(world, again, firstBackupText("ssh_put", firstBackupPath(first))));
      expect(remoteFile(docker, firstBackupPath(first))?.contents, tool).toBe(oldContents(first));
    }
  },
);

Then(/^it has no first backup, and the result reads "([^"]+)"$/, (world: World, line: string) => {
  expect(world.backupsOfFirsts).toEqual([]);
  expectOnlyFirstBackups(world);
  for (const one of world.laters) expect(one.text, one.name).toBe(uploadedText(world, one, resultWith(line, one)));
});

Given(/^a backup of the file is already in the Connection's folder \(an aborted upload made it\)$/, async (world: World) => {
  const { docker } = await startTransfers(world, {});
  world.aborted = await stopPuts(world, eachStop("abort", ["existing", "existing", "existing"], STEPS.written, []), () => undefined);
  expect(world.aborted).toHaveLength(3 * PUT_TOOLS.length);
  for (const one of world.aborted) {
    makeExisting(docker, one.tool, one.target, "changed by hand");
    expect(remoteFile(docker, firstBackupPath(one)), one.target).toMatchObject({ type: "regular file", contents: oldContents(one) });
  }
});

const abortedOf = ({ aborted }: World, tool: PutTool) => {
  const [plain, otherOwner, forOtherTool] = aborted.filter((one) => one.tool === tool);
  if (plain === undefined || otherOwner === undefined || forOtherTool === undefined) throw new Error(`too few aborted uploads of ${tool}`);
  return { plain, otherOwner, forOtherTool };
};

const uploadsAfterAbort = async (world: World, { tool, target }: PreparedPut, contents: string) => {
  const text = await putWorks(world, tool, target, contents);
  expect(text).toBe(uploadedText(world, { tool, target, contents }, earlierBackupText(tool, firstBackupPath({ tool, target }))));
};

Then("it counts as the first backup", async (world: World) => {
  for (const tool of PUT_TOOLS) {
    const { plain, otherOwner } = abortedOf(world, tool);
    world.docker.exec(`chown nobody ${firstBackupPath(otherOwner)}`);
    const backups = backedUpFiles(world.docker, ROOTS);
    for (const one of [plain, otherOwner]) await uploadsAfterAbort(world, one, "after the abort\n");
    expect(backedUpFiles(world.docker, ROOTS), tool).toEqual(backups);
  }
});

Then("it is never replaced", async (world: World) => {
  const { docker } = world;
  for (const tool of PUT_TOOLS) {
    const { plain, otherOwner, forOtherTool } = abortedOf(world, tool);
    const backups = backedUpFiles(docker, ROOTS);
    for (const { target } of [plain, otherOwner]) {
      const failing = hook(docker, failsToWrite, target);
      const failed = await put(world, tool, target, "fails\n", NEVER_ABORTED);
      await failing.struck();
      expect(textOf(failed)).toMatch(/; restored the old file from the temporary backup \S+, then deleted it\.$/);
      await uploadsAfterAbort(world, { ...plain, target }, "once more\n");
    }
    expect(backedUpFiles(docker, ROOTS), tool).toEqual(backups);

    const other = OTHER_TOOL[tool];
    docker.exec(`chmod 0711 ${folderOf("ssh_put_sudo")} && chown example-user ${forOtherTool.target}`);
    const second = { tool: other, target: forOtherTool.target };
    expect(await putWorks(world, other, second.target, "with the other tool\n")).toContain(`\nBackup of the old file: ${firstBackupPath(second)}. `);
    expect(remoteFile(docker, firstBackupPath(second))?.contents, `the second backup, of ${other}`).toBe("changed by hand\n");
    const added = backedUpFiles(docker, ROOTS).filter((line) => !backups.includes(line));
    expect(added.map((line) => line.slice(0, line.indexOf(" ")))).toEqual([firstBackupPath(second)]);
    expect(remoteFile(docker, firstBackupPath(forOtherTool))?.contents).toBe(oldContents(forOtherTool));
  }
});

const NOT_REGULAR = [
  { name: "a folder", make: (backup: string) => `mkdir ${backup} && echo inside > ${backup}/file` },
  { name: "a symlink to a file", make: (backup: string, pointsTo: string) => `echo elsewhere > ${pointsTo} && ln -s ${pointsTo} ${backup}` },
  { name: "a symlink that points nowhere", make: (backup: string, pointsTo: string) => `ln -s ${pointsTo} ${backup}` },
  { name: "a FIFO", make: (backup: string) => `mkfifo ${backup}` },
];

Given(
  /^something other than a regular file is at the path of the first backup \(a folder, or a symlink, also one that points nowhere\)$/,
  async (world: World) => {
    const { docker } = await startTransfers(world, {});
    const all: AtBackupPath[] = [];
    for (const tool of PUT_TOOLS) {
      for (const { name, make } of NOT_REGULAR) {
        const prepared = await preparePut(world, { tool, kind: "existing" });
        const [backup, pointsTo] = [firstBackupPath(prepared), `${prepared.target}.elsewhere`];
        docker.exec(`mkdir -p ${dirname(backup)} && ${make(backup, pointsTo)} && chown -hR ${OWNER_WORDS[tool].user} ${BACKUPS[tool]}`);
        all.push({ ...prepared, name: `${tool}, ${name}`, backup, pointsTo });
      }
    }
    world.atBackupPath = all;
  },
);

const everythingAt = ({ docker }: World) => docker.exec(`find ${ROOTS.join(" ")} -printf '%p %y %l %u:%g %m %i %C@\\n' | sort`);

Then(/^the call fails without writing: "(<tool> to <host>:<path> failed: The backup to [^"]+)"$/, async (world: World, text: string) => {
  const { docker, atBackupPath } = world;
  expect(atBackupPath).toHaveLength(NOT_REGULAR.length * PUT_TOOLS.length);
  const everything = everythingAt(world);
  for (const { name, tool, target, contents, before, backup, pointsTo } of atBackupPath) {
    const elsewhere = remoteFile(docker, pointsTo);
    const result = await put(world, tool, target, contents, NEVER_ABORTED);
    expectRefused(result, name, filledIn(text, { tool, host: HOST, path: target, backup }));
    expect(before?.contents, name).toBe(oldContents({ target }));
    expect(remoteFile(docker, target), name).toEqual(before);
    expect(remoteFile(docker, pointsTo), `${name}: what the symlink points to`).toEqual(elsewhere);
  }
  expect(everythingAt(world)).toBe(everything);
  await expectNothingLeft(docker);
});
