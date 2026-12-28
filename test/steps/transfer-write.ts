/**
 * Step definitions of `features/transfer.feature`: the steps of the script that writes the file, a write that fails, and
 * a call that the script refuses. The Host is example-host-2, the Docker sshd, with the real script;
 * `transfer-calls.ts` holds it at a step.
 */
import { Given, Then, When } from "quickpickle";
import { expect } from "vitest";
import { textOf } from "../fixture.ts";
import { HOST } from "./connect-hosts.ts";
import {
  backupsOf,
  expectNothingLeft,
  expectRefused,
  folderOf,
  type HeldPut,
  type Hold,
  holdPrepared,
  holdPuts,
  hook,
  idOf,
  type Kind,
  NEVER_ABORTED,
  OPENED,
  type PreparedPut,
  preparePut,
  put,
  PUT_TOOLS,
  type PutTool,
  type RemoteFile,
  remoteFile,
  sha256,
  startTransfers,
  type Step,
  step,
  STEPS,
  timesOf,
  type TransferWorld,
  worked,
  workFolderOf,
} from "./transfer-calls.ts";
import { backupOf, expectFirstBackup, failsToWrite, KINDS, NEW_OWNERS, written } from "./transfer-undo.ts";

interface World extends TransferWorld {
  failures: ReadonlyArray<Failed>;
}

/** Hold these kinds of upload, for both tools, at this step. */
export const eachHold = (kinds: ReadonlyArray<Kind>, at: Step): ReadonlyArray<Hold> =>
  PUT_TOOLS.flatMap((tool) => kinds.map((kind) => ({ tool, kind, at, faults: [] })));

Then(
  /^it uploads to a private temporary file on the Host, backs up an existing file \(see `id-transfer-backup-first-change`\), overwrites it in place \(same inode, owner, mode\), and checks the SHA-256$/,
  async (world: World) => {
    const { docker } = world;
    const uploaded = await holdPuts(world, eachHold(KINDS, STEPS.uploadChecked));
    const hooked = uploaded.map((one) => ({
      one,
      name: `${one.tool}, ${one.kind}`,
      writing: hook(docker, STEPS.writing, one.target),
      checking: hook(docker, step(STEPS.written.pattern, "struck"), one.target),
    }));
    for (const { one, name } of hooked) {
      const { target, before, contents, tool, kind } = one;
      const onlyItsOwner = { type: "directory", mode: "700", owner: NEW_OWNERS[tool] };
      expect(remoteFile(docker, workFolderOf(one)), `${name}: its folder`).toMatchObject(onlyItsOwner);
      const data = remoteFile(docker, `${workFolderOf(one)}/data`);
      expect(data, `${name}: the temporary file`).toMatchObject({ type: "regular file", owner: NEW_OWNERS[tool], contents });
      expect(remoteFile(docker, target), `${name}: before the upload is checked`).toEqual(before);
      expect(backupsOf(docker, tool, target)).toEqual(kind === "changed before" ? [OPENED] : []);
      one.hook.release();
    }
    for (const { one, name, writing } of hooked) {
      await writing.struck();
      if (one.before !== undefined) {
        const { contents, mode, owner } = one.before;
        expect(remoteFile(docker, backupOf(one)), `${name}: the backup, before the write`).toMatchObject({ contents, mode, owner });
      }
      writing.release();
    }
    for (const { one, name, checking } of hooked) {
      const result = await one.call;
      worked(result, name);
      await checking.struck();
      expect(textOf(result), name).toContain(`SHA-256: ${sha256(one.contents)} (checked on the Host).\n`);
      const after = remoteFile(docker, one.target);
      expect(after, name).toEqual(written({ ...one, after }));
      expectFirstBackup(world, { ...one, name });
    }
    await expectNothingLeft(docker);
  },
);

interface Failure {
  readonly fault: Step;
  readonly why: (put: PreparedPut) => string;
}

interface Failed extends PreparedPut, Failure {
  readonly name: string;
  readonly id: string;
  readonly text: string;
  readonly after: RemoteFile | undefined;
}

const FAILURES: ReadonlyArray<Failure> = [
  { fault: failsToWrite, why: ({ target }) => `Writing ${target} failed` },
  {
    fault: step(STEPS.written.pattern, `echo damaged >> "$(readlink /proc/$$/fd/0)"; struck`),
    why: ({ target, contents }) =>
      `The SHA-256 of ${target} after writing is ${sha256(`${contents}damaged\n`)}, not ${sha256(contents)}`,
  },
  {
    fault: step(STEPS.written.pattern, "struck; exit 1"),
    why: ({ target, contents }) => `The SHA-256 of ${target} after writing is unknown, not ${sha256(contents)}`,
  },
];

const failEach = async (world: World, { fault, why }: Failure): Promise<ReadonlyArray<Failed>> => {
  const prepared: PreparedPut[] = [];
  for (const { tool, kind } of eachHold(KINDS, fault)) prepared.push(await preparePut(world, { tool, kind }));
  return Promise.all(
    prepared.map(async (one) => {
      const failing = hook(world.docker, fault, one.target);
      const result = await put(world, one.tool, one.target, one.contents, NEVER_ABORTED);
      const name = `${one.tool}, ${one.kind}: ${textOf(result)}`;
      await failing.struck();
      expect(result.isError, name).toBe(true);
      return { ...one, fault, why, name, id: idOf(world, one.target), text: textOf(result), after: remoteFile(world.docker, one.target) };
    }),
  );
};

const failWrites = async (world: World) => {
  const failures: Failed[] = [];
  for (const failure of FAILURES) failures.push(...(await failEach(world, failure)));
  world.failures = failures;
};

const rolledBack = (one: Failed) => {
  switch (one.kind) {
    case "existing":
      return `restored the old file from the backup ${backupOf(one)}.`;
    case "changed before":
      return `restored the old file from the temporary backup ${backupOf(one)}, then deleted it.`;
    case "new":
      return "removed the new file.";
  }
};

/** The error of an upload that failed for this reason. */
export const putFailed = ({ tool, target }: Pick<HeldPut, "tool" | "target">, why: string) => `${tool} to ${HOST}:${target} failed: ${why}`;

const expectRolledBack = (world: World) => {
  expect(world.failures).toHaveLength(FAILURES.length * KINDS.length * PUT_TOOLS.length);
  for (const one of world.failures) {
    expect(one.after, one.name).toEqual(one.before);
    expectFirstBackup(world, one);
    expect(one.text).toBe(putFailed(one, `${one.why(one)}; ${rolledBack(one)}`));
  }
};

When("the write fails, or the checksum does not match", failWrites);

Then("it restores the file from its backup, or removes a new file", async (world: World) => {
  expectRolledBack(world);
  await expectNothingLeft(world.docker);
});

const missingFolderText = (tool: PutTool, folder: string) =>
  `The remote folder ${folder} does not exist; ${tool} does not create folders. Create it first (mkdir -p, with ssh_run or ssh_run_sudo).`;

Given("an `ssh_put` or `ssh_put_sudo` call to a remote folder that is missing", async (world: World) => {
  await startTransfers(world, {});
  for (const tool of PUT_TOOLS) {
    for (const folder of [`${folderOf(tool)}/missing`, `${folderOf(tool)}/missing/deeper`]) {
      const target = `${folder}/app.conf`;
      expectRefused(await put(world, tool, target, "new\n", NEVER_ABORTED), target, putFailed({ tool, target }, missingFolderText(tool, folder)));
    }
  }
});

Then("the folder is not created", async (world: World) => {
  const { docker } = world;
  for (const tool of PUT_TOOLS) expect(remoteFile(docker, `${folderOf(tool)}/missing`), tool).toBeUndefined();

  const prepared = PUT_TOOLS.map((tool) => {
    const folder = `${folderOf(tool)}/removed`;
    const owner = tool === "ssh_put" ? "example-user" : "root";
    docker.exec(`install -d -o ${owner} ${folder}`);
    const target = `${folder}/app.conf`;
    return { tool, kind: "new", target, before: undefined, contents: "new\n", at: STEPS.uploadChecked, faults: [], folder } as const;
  });
  for (const one of await holdPrepared(world, prepared)) {
    docker.exec(`rmdir ${one.folder}`);
    one.hook.release();
    const text = textOf(await one.call);
    expect(text.split("\n").at(-1), `${one.tool}: its folder is removed during the call`).toBe(`Cannot create ${one.target}; it was not changed.`);
    expect(remoteFile(docker, one.folder), one.tool).toBeUndefined();
  }
  await expectNothingLeft(docker);
});

const REFUSALS: ReadonlyArray<{ readonly make: (target: string) => string; readonly why: (tool: PutTool, target: string) => string }> = [
  { make: (target) => `mkdir ${target}`, why: (_, target) => `${target} is a directory. File transfers copy single files only: pack a folder into an archive with ssh_run and tar.` },
  { make: (target) => `ln -s other ${target}`, why: (_, target) => `REFUSED: ${target} is a symlink to ${target.replace(/[^/]+$/, "other")}. Give the real path.` },
  { make: (target) => `mkfifo ${target}`, why: (_, target) => `REFUSED: ${target} is not a regular file (a FIFO, device or socket).` },
];

Given(/^the script failed with an error of its own \(it rolled back a failed write, or refused the call\)$/, async (world: World) => {
  await startTransfers(world, {});
  await failWrites(world);
});

Then("it undoes nothing more, and only removes its work folder", async (world: World) => {
  const { docker } = world;
  expectRolledBack(world);
  for (const tool of PUT_TOOLS) {
    for (const [n, { make, why }] of REFUSALS.entries()) {
      const target = `${folderOf(tool)}/refused-${n}`;
      docker.exec(make(target));
      const before = [remoteFile(docker, target), timesOf(docker, target)];
      expectRefused(await put(world, tool, target, "new\n", NEVER_ABORTED), target, putFailed({ tool, target }, why(tool, target)));
      expect([remoteFile(docker, target), timesOf(docker, target)], target).toEqual(before);
      expect(backupsOf(docker, tool, target)).toEqual([]);
    }
  }
  await expectNothingLeft(docker);
});

