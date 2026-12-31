/**
 * Step definitions of `features/transfer.feature`: undoing an upload that timed out or was aborted. The Host is
 * example-host-2, the Docker sshd, with the real script; `transfer-calls.ts` holds it at a step.
 *
 * - "Existing" files belong to another owner and group than a new file would, with mode 0640. A file is as before only with
 *   the same contents, owner, group, mode and inode.
 * - A process group that outlives its SIGKILL is made with perl: a process outside the group, in the same session, does not
 *   reap a killed child that is in the group, and then starts another process in the group.
 * - Undoing waits up to 5 s for that group. `shortenWaitsOfUndoing` makes it 1 s, and records the 5 s. A group that must end in
 *   time takes 0.3 s.
 * - The script marks that the write starts with a file in its work folder. A FIFO in its place holds the script there, after
 *   it recorded its backup.
 * - A script that is held starts one short `sleep` after another. These children of the held program end by themselves.
 * - OUTPUT_STAYS_OPEN: a process outside the group holds the error output open, so the local ssh client outlives the script.
 */
import { Given, Then, When } from "quickpickle";
import { expect } from "vitest";
import { shQuote } from "../../src/shell.ts";
import type { DockerSshd } from "../docker-sshd.ts";
import { textOf } from "../fixture.ts";
import { HOST } from "./connect-hosts.ts";
import { wrapPrograms } from "./sudo.ts";
import {
  BACKUPS,
  backupsOf,
  eachStop,
  expectNothingLeft,
  filledIn,
  folderOf,
  type HeldPut,
  hook,
  type How,
  type Kind,
  leftOnTheHost,
  NEVER_ABORTED,
  OPENED,
  preparePut,
  PUT_TOOLS,
  type PutTool,
  put,
  putWorks,
  type RemoteFile,
  remoteFile,
  startTransfers,
  type Step,
  type Stop,
  step,
  STEPS,
  stopPuts,
  type StoppedPut,
  type TransferWorld,
  type WhileHeld,
  workFolderOf,
} from "./transfer-calls.ts";

/** The world of a scenario on undoing an upload. */
export interface UndoWorld extends TransferWorld {
  stopped: ReadonlyArray<StoppedPut>;
  /** What each remote file is when undoing undid nothing. */
  untouched: (put: StoppedPut) => RemoteFile | undefined;
  runUndoing: () => Promise<void>;
  observed: ReadonlyArray<Observed>;
}

/** Every kind of upload. */
export const KINDS: ReadonlyArray<Kind> = ["existing", "changed before", "new"];

/** The name of the folder of the call's temporary backup. */
export const temporaryName = ({ id }: Pick<HeldPut, "id">) => `${OPENED}-temporary-${id}`;

/** The names of the folders that hold this file's backups after a write that was not undone. */
export const keptBackupsOf = ({ kind, id }: Pick<HeldPut, "kind" | "id">) =>
  ({ existing: [OPENED], "changed before": [OPENED, temporaryName({ id })], new: [] })[kind];

/** The backup from which a write of this file is undone. */
export const backupOf = ({ tool, kind, target, id }: Pick<HeldPut, "tool" | "kind" | "target" | "id">) =>
  `${BACKUPS[tool]}/${kind === "changed before" ? temporaryName({ id }) : OPENED}${target}`;

/** The owner and group that each tool gives a new file. */
export const NEW_OWNERS = { ssh_put: "example-user:example-user", ssh_put_sudo: "root:root" };

/** The file as the script wrote it. */
export const written = ({ tool, before, after, contents }: Pick<StoppedPut, "tool" | "before" | "after" | "contents">): RemoteFile =>
  before === undefined
    ? { type: "regular file", owner: NEW_OWNERS[tool], mode: "644", inode: String(after?.inode), contents }
    : { ...before, contents };

const isWritten = ({ docker }: UndoWorld) => ({ target, contents }: HeldPut) => {
  expect(remoteFile(docker, target)?.contents, target).toBe(contents);
};

const errorOf = ({ tool, target }: Pick<StoppedPut, "tool" | "target">, rest: string) =>
  `${tool} to ${HOST}:${target} timed out after 120 s. ${rest}`;

const firstBackup = ({ kind }: Pick<HeldPut, "kind">) => (kind === "new" ? [] : [OPENED]);

/** What `preparePut` first writes to this file. */
export const oldContents = ({ target }: Pick<HeldPut, "target">) => `old ${target.slice(target.lastIndexOf("/") + 1)}\n`;

/** The only backup of the file on the Host is the one from before this Connection first changed it. */
export const expectFirstBackup = ({ docker }: Pick<UndoWorld, "docker">, one: Pick<StoppedPut, "tool" | "kind" | "target" | "id" | "name">) => {
  expect(backupsOf(docker, one.tool, one.target), one.name).toEqual(firstBackup(one));
  expect(remoteFile(docker, `${BACKUPS[one.tool]}/${temporaryName(one)}`), `${one.name}: its temporary folder`).toBeUndefined();
  if (one.kind === "new") return;
  const backup = remoteFile(docker, `${BACKUPS[one.tool]}/${OPENED}${one.target}`);
  expect(backup, one.name).toMatchObject({ type: "regular file", contents: oldContents(one), mode: "640" });
};

const expectErrors = ({ stopped, server }: UndoWorld, text: (put: StoppedPut) => string) => {
  expect(stopped.filter(({ how }) => how === "timeout").length).toBeGreaterThanOrEqual(PUT_TOOLS.length);
  expect(stopped.filter(({ how }) => how === "abort").length).toBeGreaterThanOrEqual(PUT_TOOLS.length);
  for (const one of stopped) expect(one.error, one.name).toBe(one.how === "timeout" ? text(one) : undefined);
  expect(server.f.warnings).toEqual([]);
};

const expectUntouched = ({ stopped, untouched }: UndoWorld) => {
  expect(stopped.length).toBeGreaterThan(0);
  for (const one of stopped) expect(one.after, one.name).toEqual(untouched(one));
};

/** Restoring the file from its backup fails halfway. */
export const RESTORING_FAILS = step((path) => `cat -- /*backups/*${path} * >${path} by *`, "printf part; struck; exit 1");

/** Writing the file fails halfway. */
export const failsToWrite = step(STEPS.writing.pattern, "printf part; struck; exit 1");

const expectAsOnAFailedWrite = async (world: UndoWorld) => {
  const { docker } = world;
  for (const tool of PUT_TOOLS) {
    for (const kind of KINDS) {
      const { target, before, contents } = await preparePut(world, { tool, kind });
      const failing = hook(docker, failsToWrite, target);
      const result = await put(world, tool, target, contents, NEVER_ABORTED);
      await failing.struck();
      expect(textOf(result), kind).toMatch(kind === "new" ? /; removed the new file\.$/ : /; restored the old file from the /);
      expect(remoteFile(docker, target), `${tool}, ${kind}: a failed write`).toEqual(before);
      expect(backupsOf(docker, tool, target)).toEqual(firstBackup({ kind }));
    }
  }
};

const restoredText = (one: StoppedPut) => {
  switch (one.kind) {
    case "existing":
      return errorOf(one, `Restored ${one.target} from the backup ${backupOf(one)}.`);
    case "changed before":
      return errorOf(one, `Restored ${one.target} from the temporary backup ${backupOf(one)}, then deleted it.`);
    case "new":
      return errorOf(one, `Removed the new file ${one.target}.`);
  }
};

const expectUndone = async (world: UndoWorld) => {
  for (const one of world.stopped) {
    expect(one.after, one.name).toEqual(one.before);
    expectFirstBackup(world, one);
  }
  expectErrors(world, restoredText);
  await expectNothingLeft(world.docker);
};

const stopEachWay = async (world: UndoWorld, kinds: ReadonlyArray<Kind>, at: Step, whileHeld: WhileHeld) => {
  const aborted = await stopPuts(world, eachStop("abort", kinds, at, []), whileHeld);
  return [...aborted, ...(await stopPuts(world, eachStop("timeout", kinds, at, []), whileHeld))];
};

const stopInTwo = async (world: UndoWorld, stops: ReadonlyArray<Stop>, whileHeld: WhileHeld) => {
  const half = Math.ceil(stops.length / 2);
  return [...(await stopPuts(world, stops.slice(0, half), whileHeld)), ...(await stopPuts(world, stops.slice(half), whileHeld))];
};

/** Stop uploads by a timeout or an abort once their file is written, before the script ends. */
export const stopWrittenPuts = async (world: UndoWorld) => {
  world.stopped = await stopEachWay(world, KINDS, STEPS.written, isWritten(world));
};

Then("it restores the backup or removes a new file, as on a failed write", async (world: UndoWorld) => {
  await expectUndone(world);
  await expectAsOnAFailedWrite(world);
});

/** The Login user's shell runs these lines and exits with 7 in place of the command that undoes the write. */
export const exitsInUndo = (lines: string) => step((path) => `shell *${path}*not_undone*`, `struck; ${lines}exit 7`);

Then("`id-transfer-not-undone` and `id-transfer-undo-fails` say what happens when it cannot", async (world: UndoWorld) => {
  const { docker, server } = world;
  const [notUndone, failed] = [
    await stopPuts(world, eachStop("abort", ["existing"], STEPS.written, []), (held) => {
      damageRecord(docker, held, "none");
    }),
    await stopPuts(world, eachStop("abort", ["existing"], STEPS.written, [exitsInUndo("")]), isWritten(world)),
  ];
  for (const one of [...notUndone, ...failed]) expect(one.after, one.name).toEqual(written(one));
  const outcomes = () => server.f.warnings.map((line) => /aborted\. (Not undone|Undoing the write failed)/.exec(line)?.[1]);
  await expect.poll(outcomes, { timeout: 10_000 }).toEqual([
    ...PUT_TOOLS.map(() => "Not undone"),
    ...PUT_TOOLS.map(() => "Undoing the write failed"),
  ]);
});

const WAITS = "/var/tmp/sst-waits";

/** Until the scenario ends, each `sleep` of a script that undoes is recorded, and takes a fifth of its time. */
export const shortenWaitsOfUndoing = (world: UndoWorld) => {
  const { context, docker } = world;
  docker.exec(`install -m 0666 /dev/null ${WAITS}`);
  context.onTestFinished(() => {
    docker.exec(`rm -f ${WAITS}`);
  });
  wrapPrograms(world, docker, {
    sleep: `if grep -q not_undone /proc/$PPID/cmdline; then echo "$PPID $1" >> ${WAITS}; set -- "$(echo "$1" | awk '{ print $1 / 5 }')"; fi`,
  });
};

/** For each script that undid and waited: how many seconds in all, without `shortenWaitsOfUndoing`. */
export const waitsOfUndoing = (docker: DockerSshd) => {
  const seconds = new Map<string, number>();
  for (const line of docker.exec(`cat.real ${WAITS}`).split("\n").filter(Boolean)) {
    const [script = "", wait] = line.split(" ");
    seconds.set(script, (seconds.get(script) ?? 0) + Number(wait));
  }
  return [...seconds.values()].map((sum) => Number(sum.toFixed(3)));
};

Given("a timeout or abort of `ssh_put` or `ssh_put_sudo`", async (world: UndoWorld) => {
  await startTransfers(world, {});
  shortenWaitsOfUndoing(world);
  world.runUndoing = () => stopWrittenPutsWithWriters(world);
});

When("undoing runs after the Host's script deleted its temporary backup", async (world: UndoWorld) => {
  const { docker } = world;
  world.stopped = await stopEachWay(world, ["changed before"], STEPS.temporaryBackupDeleted, (held) => {
    isWritten(world)(held);
    expect(backupsOf(docker, held.tool, held.target), "the temporary backup is gone").toEqual([OPENED]);
  });
});

Then("the file is not restored from it, and stays as the script wrote and checked it", async (world: UndoWorld) => {
  for (const one of world.stopped) {
    expect(one.after, one.name).toEqual(written(one));
    expectFirstBackup(world, one);
  }
  await expectNothingLeft(world.docker);

  const before = step(STEPS.temporaryBackupDeleted.pattern, "hold");
  const marked = await stopPuts(world, eachStop("abort", ["changed before"], before, []), isWritten(world));
  for (const one of marked) expect(one.after, `${one.name}, before the backup is deleted`).toEqual(written(one));
});

Then("the error does not name the deleted backup", (world: UndoWorld) => {
  expectErrors(world, (one) => errorOf(one, `The remote step had already ended, so there was nothing to undo; check ${one.target}.`));
  for (const { error, how } of world.stopped) if (how === "timeout") expect(error).not.toMatch(/temporary|backup/);
});

When("undoing runs after the script printed its last line, and the script's work folder still exists", async (world: UndoWorld) => {
  const { docker } = world;
  world.untouched = written;
  world.stopped = await stopEachWay(world, KINDS, STEPS.lastLinePrinted, (held) => {
    isWritten(world)(held);
    expect(remoteFile(docker, workFolderOf(held))?.type).toBe("directory");
  });
});

Then("it undoes nothing", async (world: UndoWorld) => {
  expectUntouched(world);
  for (const one of world.stopped) if (one.at !== STEPS.beforeScript) expectFirstBackup(world, one);
  expect(leftOnTheHost(world.docker).filter((line) => line.startsWith("ssh-secrets-mcp-"))).toEqual([]);
});

const quotedError = (world: UndoWorld, text: string) => {
  expectErrors(world, (one) => filledIn(text, { tool: one.tool, host: HOST, path: one.target, backup: backupOf(one) }));
};

Then(
  /^after a timeout the error is "(<tool> to <host>:<path> timed out after 120 s\. (?:The remote step had already ended|Not restored)[^"]*)"$/,
  quotedError,
);

When("undoing finds no work folder of the call", async (world: UndoWorld) => {
  const { docker } = world;
  world.untouched = (one) => (one.at === STEPS.beforeScript ? one.before : written(one));
  const noWorkFolder = (held: HeldPut) => {
    expect(remoteFile(docker, workFolderOf(held)), "the work folder").toBeUndefined();
  };
  const kinds: ReadonlyArray<Kind> = ["existing", "new"];
  const both = (how: How) => [STEPS.beforeScript, STEPS.workFolderRemoved].flatMap((at) => eachStop(how, kinds, at, []));
  world.stopped = [...(await stopPuts(world, both("abort"), noWorkFolder)), ...(await stopPuts(world, both("timeout"), noWorkFolder))];
});

When("undoing finds the recorded backup gone, and the script had not printed its last line", async (world: UndoWorld) => {
  const { docker } = world;
  world.stopped = await stopEachWay(world, ["existing", "changed before"], STEPS.written, (held) => {
    isWritten(world)(held);
    docker.exec(`rm.real ${backupOf(held)}`);
  });
});

Then("the file is not touched", async (world: UndoWorld) => {
  world.untouched = written;
  expectUntouched(world);
  expect(world.server.f.warnings).toEqual([]);
  for (const { name, error } of world.stopped) expect(error ?? "", name).not.toContain("Undoing the write failed");
  await expectNothingLeft(world.docker);
});

const holdBeforeTheWrite = async (docker: DockerSshd, held: HeldPut) => {
  const work = workFolderOf(held);
  docker.exec(`mkfifo -m 0600 ${work}/writing && chown --reference=${work} ${work}/writing`);
  held.hook.release();
  await expect.poll(() => remoteFile(docker, `${work}/backup`)?.contents, { timeout: 10_000 }).toBe(`${backupOf(held)}\n`);
};

const backupRecorded = step(STEPS.backupCopied.pattern, STEPS.backupCopied.action);

const beforeTheWrite = (how: How) => [
  ...eachStop(how, ["existing"], STEPS.beforeScript, []),
  ...eachStop(how, ["existing", "new"], STEPS.beforeChecks, []),
  ...eachStop(how, ["existing"], STEPS.uploading, []).filter(({ tool }) => tool === "ssh_put"),
  ...eachStop(how, ["changed before"], STEPS.uploadChecked, []),
  ...eachStop(how, ["existing"], STEPS.backupCopied, []),
  ...eachStop(how, ["existing"], backupRecorded, []),
];

Given("a timeout or abort of `ssh_put` or `ssh_put_sudo` before the write of the file started", async (world: UndoWorld) => {
  const { docker } = await startTransfers(world, {});
  const whileHeld = async (held: HeldPut) => {
    if (held.at === backupRecorded) await holdBeforeTheWrite(docker, held);
    expect(remoteFile(docker, held.target), "the write has not started").toEqual(held.before);
  };
  world.stopped = [...(await stopInTwo(world, beforeTheWrite("abort"), whileHeld)), ...(await stopInTwo(world, beforeTheWrite("timeout"), whileHeld))];
});

Then("undoing restores nothing", (world: UndoWorld) => {
  world.untouched = ({ before }) => before;
  expectUntouched(world);
});

Then(
  /^after a timeout the error is "(<tool> to <host>:<path> timed out after 120 s\. <path> was not changed\.)", or the error of `id-transfer-undo-no-work-folder` when the work folder does not exist$/,
  (world: UndoWorld, text: string) => {
    expectErrors(world, (one) =>
      one.at === STEPS.beforeScript
        ? errorOf(one, `The remote step had already ended, or had not started, so there was nothing to undo; check ${one.target}.`)
        : filledIn(text, { tool: one.tool, host: HOST, path: one.target }),
    );
  },
);

Then("a finished first backup stays in the Connection's folder as its first backup", async (world: UndoWorld) => {
  const { docker } = world;
  const finished = world.stopped.filter(({ at }) => at === backupRecorded);
  expect(finished).toHaveLength(2 * PUT_TOOLS.length);
  for (const one of finished) {
    expectFirstBackup(world, one);
    const again = await putWorks(world, one.tool, one.target, "again\n");
    expect(again, one.name).toContain(`\nThe backup from before this Connection first changed the file stays in ${backupOf(one)}. The file kept its owner `);
    expectFirstBackup(world, one);
  }
  for (const one of world.stopped.filter(({ at }) => at !== backupRecorded)) {
    const kept = one.kind === "changed before" ? [OPENED] : [];
    expect(backupsOf(docker, one.tool, one.target), `${one.name}: no unfinished backup`).toEqual(kept);
  }
  docker.exec("pkill -KILL -f '[g]roup.new'; true");
  await expectNothingLeft(docker);
});

const KEEPS_WRITING = `target=$(readlink /proc/$$/fd/0); trap '' HUP INT TERM; struck; while [ -d "$rule" ]; do echo 'still writing' > "$target"; sleep 0.02; done`;

const WRITES = 'open(my $out, ">", $path); print $out "outlived\\n"; close $out;';
/** What a process that outlives the SIGKILL does, in perl: nothing. */
export const SLEEPS = "";

/**
 * A process outside the group that keeps the group of the script running for `seconds` after its SIGKILL: once the first
 * process that it put in the group is dead, and not reaped, it puts another one there, which does `does` until it ends.
 */
export const outlivesItsKill = (seconds: number, does: string) => `perl -e '
  my $path = $ARGV[0]; my $group = getpgrp(); setpgrp(0, 0);
  my $first = fork(); if (!$first) { setpgrp(0, $group); sleep 100; exit }
  sub ended { open(my $stat, "<", "/proc/$first/stat") or return 1; return <$stat> =~ /\\) Z/ }
  select(undef, undef, undef, 0.02) while !ended();
  my $second = fork();
  if (!$second) { setpgrp(0, $group) or exit 1; for (1 .. ${seconds * 20}) { ${does} select(undef, undef, undef, 0.05) } exit }
  waitpid($second, 0); waitpid($first, 0);
' "$(readlink /proc/$$/fd/0)" >/dev/null 2>&1 &
sleep 0.3; hold`;

/** The processes of this group of the Host. */
export const processesIn = (docker: DockerSshd, group: number) =>
  docker
    .exec(`ps -ww -eo pid=,pgid=,ppid=,user:32=,args= | awk '$2 == ${group}'`)
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [pid = "", , parent = "", user = "", ...args] = line.trim().split(/ +/);
      return { pid: Number(pid), parent: Number(parent), user, args: args.join(" ") };
    });

/** The process group of this process of the Host. */
export const groupOf = (docker: DockerSshd, pid: number) => Number(docker.exec(`ps -o pgid= -p ${pid}`));

/** The start time of this process of the Host, from its `/proc/<pid>/stat`. */
export const startOf = (docker: DockerSshd, pid: number) => docker.exec(`cut -d ')' -f 2 /proc/${pid}/stat`).trim().split(" ")[19];

/** Whether this process of the Host runs; a zombie does not. */
export const isRunning = (docker: DockerSshd, pid: number) => docker.exec(`ps -o stat= -p ${pid}; true`).trim().replace(/^Z.*/, "") !== "";

interface Observed {
  readonly target: string;
  readonly record: string;
  readonly leader: string;
  readonly processes: ReturnType<typeof processesIn>;
}

const observe = (docker: DockerSshd, held: HeldPut): Observed => {
  const group = groupOf(docker, held.pid);
  return {
    target: held.target,
    record: docker.exec(`cat.real ${workFolderOf(held)}/group`),
    leader: `${group} ${startOf(docker, group)}\n`,
    processes: processesIn(docker, group),
  };
};

const KEEPS_WRITING_STEP = step(STEPS.written.pattern, KEEPS_WRITING);
const OUTLIVES_ITS_KILL = step(STEPS.written.pattern, outlivesItsKill(0.3, WRITES));

const stopWrittenPutsWithWriters = async (world: UndoWorld) => {
  const observed: Observed[] = [];
  const whileHeld = (held: HeldPut) => {
    observed.push(observe(world.docker, held));
  };
  const both = (how: How) => [KEEPS_WRITING_STEP, OUTLIVES_ITS_KILL].flatMap((at) => eachStop(how, ["existing"], at, []));
  world.stopped = [...(await stopPuts(world, both("abort"), whileHeld)), ...(await stopPuts(world, both("timeout"), whileHeld))];
  world.observed = observed;
};

When("undoing runs", async (world: UndoWorld) => {
  await world.runUndoing();
});

const expectRestoredAt = ({ stopped }: UndoWorld, step: Step) => {
  const these = stopped.filter(({ at }) => at === step);
  expect(these).toHaveLength(2 * PUT_TOOLS.length);
  for (const one of these) expect(one.after, one.name).toEqual(one.before);
};

Then("it first stops every process of the Host's script", async (world: UndoWorld) => {
  const { docker, observed, stopped } = world;
  expect(observed).toHaveLength(stopped.length);
  for (const { target, record, leader, processes } of observed) {
    expect(record, `${target}: the record`).toBe(leader);
    expect(processes.length, target).toBeGreaterThan(2);
    for (const { pid, args } of processes) expect(isRunning(docker, pid), `${target}: ${args}`).toBe(false);
  }
  expectRestoredAt(world, KEEPS_WRITING_STEP);
  expectErrors(world, restoredText);
  await expectNothingLeft(docker);
});

Then("undoing sends `SIGKILL` to that whole group, then waits up to 5 s for the group to end", async (world: UndoWorld) => {
  const { docker, observed, stopped } = world;
  for (const { target, leader } of observed) {
    const group = Number(leader.split(" ")[0]);
    await expect.poll(() => processesIn(docker, group), { timeout: 10_000, message: `the group that wrote ${target}` }).toEqual([]);
  }
  expectRestoredAt(world, OUTLIVES_ITS_KILL);
  for (const { name, target, before } of stopped) expect(remoteFile(docker, target), `${name}, once the group ended`).toEqual(before);
});

Then("through sudo, the group also holds sudo and the Login user's `\\/bin\\/sh` that started it, and they stop too", (world: UndoWorld) => {
  const throughSudo = world.observed.filter(({ target }) => target.startsWith(folderOf("ssh_put_sudo")));
  expect(throughSudo).toHaveLength(world.stopped.length / 2);
  for (const { record, processes } of throughSudo) {
    const [leader] = processes.filter(({ pid }) => pid === Number(record.split(" ")[0]));
    expect(leader?.user).toBe("example-user");
    expect(leader?.args).toMatch(/^\/bin\/sh -c \/usr\/bin\/env -i .*\/usr\/bin\/sudo /);
    expect(processes.filter(({ user, args }) => user === "root" && args.startsWith("/usr/bin/sudo -S -k "))).not.toEqual([]);
    expect(processes.filter(({ user, args }) => user === "root" && args.startsWith("/bin/sh -c "))).not.toEqual([]);
    for (const { pid } of processes) expect(isRunning(world.docker, pid)).toBe(false);
  }
});

const LOGIN_USERS = { ssh_put: "example-user", ssh_put_sudo: "root" };

/** A process that leads a group of its own, and that a signal of this tool's undoing can reach. */
export const startBystander = (docker: DockerSshd, tool: PutTool) =>
  Number(docker.exec(`setsid runuser -u ${LOGIN_USERS[tool]} -- sh -c 'setsid sleep 1000 >/dev/null 2>&1 & echo $!'`));

/** Put `record` in place of what the script recorded of its process group. */
export const damageRecord = (docker: DockerSshd, held: HeldPut, record: string) => {
  docker.exec(`printf '%s\\n' ${shQuote(record)} > ${workFolderOf(held)}/group`);
};

Then(
  "it sends `SIGKILL` only when the leader still runs with that start time, so a process group number that the Host gave out again is never killed",
  async (world: UndoWorld) => {
    const { docker } = world;
    expectRestoredAt(world, KEEPS_WRITING_STEP);
    const spared: { readonly name: string; readonly pid: number }[] = [];
    const ownGroup = step(STEPS.written.pattern, STEPS.written.action);
    const otherGroup = step(STEPS.written.pattern, STEPS.written.action);
    const giveOutAgain = (held: HeldPut & Stop) => {
      const leader = held.at === ownGroup ? groupOf(docker, held.pid) : startBystander(docker, held.tool);
      expect(groupOf(docker, leader), "it leads its group").toBe(leader);
      for (const { pid, parent, args } of processesIn(docker, leader)) if (parent !== held.pid) spared.push({ name: `${held.tool}, ${held.how}: ${args}`, pid });
      damageRecord(docker, held, `${leader} ${Number(startOf(docker, leader)) - 1}`);
    };
    const both = (how: How) => [ownGroup, otherGroup].flatMap((at) => eachStop(how, ["existing"], at, []));
    await stopInTwo(world, both("abort"), giveOutAgain);
    await stopInTwo(world, both("timeout"), giveOutAgain);
    expect(spared.length).toBeGreaterThan(8);
    for (const { name, pid } of spared) expect(isRunning(docker, pid), name).toBe(true);
  },
);

const OUTPUT_STAYS_OPEN = step(STEPS.written.pattern, "setsid sleep 1000 </dev/null >&2 & hold");

Given("the leader of the script's process group has ended and the group is empty", (world: UndoWorld) => {
  const { docker } = world;
  const endGroup = async (held: HeldPut) => {
    isWritten(world)(held);
    const group = groupOf(docker, held.pid);
    docker.exec(`kill -KILL -${group}`);
    await expect.poll(() => processesIn(docker, group), { timeout: 10_000 }).toEqual([]);
  };
  world.runUndoing = async () => {
    world.stopped = await stopEachWay(world, KINDS, OUTPUT_STAYS_OPEN, endGroup);
  };
});

Then("undoing undoes as usual", async (world: UndoWorld) => {
  await expectUndone(world);
});

Given("the work folder holds no record \\(the script stopped before it wrote one)", (world: UndoWorld) => {
  const { docker } = world;
  world.runUndoing = async () => {
    world.stopped = await stopEachWay(world, ["existing", "new"], STEPS.beforeRecord, (held) => {
      expect(remoteFile(docker, workFolderOf(held))?.type).toBe("directory");
      expect(remoteFile(docker, `${workFolderOf(held)}/group`), "the record").toBeUndefined();
    });
  };
});

Then("undoing signals no process, and undoes as usual", async (world: UndoWorld) => {
  const { docker, stopped } = world;
  for (const { name, pid } of stopped) expect(isRunning(docker, pid), `${name}: the script`).toBe(true);
  for (const one of stopped) expect(remoteFile(docker, workFolderOf(one)), one.name).toBeUndefined();
  world.untouched = ({ before }) => before;
  expectUntouched(world);
  expectErrors(world, (one) => errorOf(one, `${one.target} was not changed.`));
  for (const one of stopped) one.hook.release();
  await expectNothingLeft(docker);
  for (const one of stopped) {
    expect(remoteFile(docker, one.target), `${one.name}: once the script went on`).toEqual(one.before);
    expect(backupsOf(docker, one.tool, one.target)).toEqual([]);
  }
});
