/**
 * Step definitions of `features/transfer.feature`: the signals that the script which writes the file handles, and what
 * it does when it exits early. The Host is example-host-2, the Docker sshd, with the real script; `transfer-calls.ts` holds
 * it at a step.
 *
 * - `scriptOf` finds the script itself, not one of its subshells, which have the same command line.
 * - A shell runs its trap for a signal only once the program that it waits for ended. So a held script gets the signal
 *   first, and its program is released after that.
 * - The script marks that the write starts with a file in its work folder. With a folder of that name in its place, the
 *   script exits by itself there, after it recorded its backup.
 * - After a kill of the local master, the script cannot print once the Host's sshd ended the session: until then a line
 *   still goes into the pipe.
 * - An unchanged file also keeps its times, so a script that writes the same contents again shows: `touched` says whether
 *   the times differ from those while the script was held.
 * - LINES: each line that the script prints before its last one, with the last step before it, and the next step after it,
 *   which a script that exits at that line does not reach.
 */
import { Effect } from "effect";
import { Given, Then, When } from "quickpickle";
import { expect } from "vitest";
import type { DockerSshd } from "../docker-sshd.ts";
import { textOf } from "../fixture.ts";
import { HOST, takeCommands } from "./connect-hosts.ts";
import { connected, type DocString, onlyOne } from "./example-hosts.ts";
import { expectStillOpen, killMasters } from "./tools-control-socket.ts";
import {
  APP_CONF,
  BACKUPS,
  backupsOf,
  expectNothingLeft,
  filledIn,
  type HeldCall,
  type HeldPut,
  HOLD,
  type Hold,
  holdPrepared,
  holdPuts,
  isUndoOf,
  type Kind,
  OPENED,
  PUT_TOOLS,
  type PutTool,
  type RemoteFile,
  remoteFile,
  startTransfers,
  type Step,
  step,
  STEPS,
  timesOf,
  type TransferWorld,
  workFolderOf,
} from "./transfer-calls.ts";
import { backupOf, expectFirstBackup, groupOf, keptBackupsOf, KINDS, temporaryName, written } from "./transfer-undo.ts";
import { eachHold, putFailed } from "./transfer-write.ts";

interface Ended extends HeldPut {
  readonly name: string;
  readonly text: string;
  readonly after: RemoteFile | undefined;
  readonly touched: boolean;
}

const SIGNALS = ["HUP", "INT", "TERM"] as const;

/** An upload whose script gets this signal. */
interface Signalled {
  readonly signal: (typeof SIGNALS)[number];
}

interface World extends TransferWorld {
  ended: ReadonlyArray<Ended>;
  held: ReadonlyArray<HeldCall & Signalled>;
  leftWritten: ReadonlyArray<HeldCall>;
  holdAfterTheLastLine: () => Promise<ReadonlyArray<HeldCall & Signalled>>;
}

const readsAbout = (path: string) => `stat -c * -- ${path} *`;

const RUNS_AS: Readonly<Record<PutTool, string>> = { ssh_put: "example-user", ssh_put_sudo: "root" };

const scriptOf = (docker: DockerSshd, { tool, id }: HeldPut) => {
  const processes = docker
    .exec(`ps -ww -eo pid=,ppid=,user:32=,args= | grep -F ${id} | awk '$3 == "${RUNS_AS[tool]}" && $4 == "/bin/sh" && $5 == "-c" { print $1, $2 }'`)
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" "));
  const pids = processes.map(([pid]) => pid);
  return Number(onlyOne(processes.filter(([, parent]) => !pids.includes(parent)), `scripts of ${tool}`)[0]);
};

const signal = (docker: DockerSshd, one: HeldPut, name: (typeof SIGNALS)[number] | "PIPE") => {
  docker.exec(`kill -${name} ${scriptOf(docker, one)}`);
};

/** Kill the local master, and wait until the Host ended the Connection. */
export const vanish = async ({ server: { f }, docker }: TransferWorld) => {
  await killMasters(f);
  await expect.poll(() => docker.exec("pgrep -f '^sshd: example-user' || true"), { timeout: 15_000 }).toBe("");
};

type End<H extends HeldCall> = (held: ReadonlyArray<H>) => Promise<void> | void;

const inTurn = (holds: ReadonlyArray<Hold>): ReadonlyArray<Hold & Signalled> => {
  const turnOf = (n: number) => (n + Math.floor(n / SIGNALS.length)) % SIGNALS.length;
  return SIGNALS.flatMap((name, nth) => holds.filter((_, n) => turnOf(n) === nth).map((hold) => ({ ...hold, signal: name })));
};

const signalEach =
  ({ docker }: World): End<HeldCall & Signalled> =>
  (held) => {
    for (const one of held) signal(docker, one, one.signal);
  };

const withEachSignal = (holds: ReadonlyArray<Hold>): ReadonlyArray<Hold & Signalled> =>
  SIGNALS.flatMap((name) => holds.map((hold) => ({ ...hold, signal: name })));

const vanishAll = (world: World): End<HeldCall> => async (held) => {
  await vanish(world);
  await Promise.all(held.map(({ call }) => call));
  await connected(world.server, HOST);
};

const end = async <H extends HeldCall>({ docker }: World, held: ReadonlyArray<H>, how: End<H>): Promise<ReadonlyArray<Ended>> => {
  const timed = held.map((one) => ({ one, times: timesOf(docker, one.target) }));
  await how(held);
  for (const one of held) one.hook.release();
  const ended = await Promise.all(timed.map(async ({ one, times }) => ({ one, times, text: textOf(await one.call) })));
  await expectNothingLeft(docker);
  return ended.map(({ one, times, text }) => ({
    ...one,
    name: `${one.tool}, ${one.kind}, at ${one.at.pattern(one.target)}: ${text}`,
    text,
    after: remoteFile(docker, one.target),
    touched: timesOf(docker, one.target) !== times,
  }));
};

const undoneText = (one: HeldPut) => {
  switch (one.kind) {
    case "existing":
      return `Restored ${one.target} from the backup ${backupOf(one)}.`;
    case "changed before":
      return `Restored ${one.target} from the temporary backup ${backupOf(one)}, then deleted it.`;
    case "new":
      return `Removed the new file ${one.target}.`;
  }
};

const VANISHED = new RegExp(`^The Connection to '${HOST}' vanished while `);

const expectUndone = (world: World, ended: ReadonlyArray<Ended>) => {
  expect(ended.length).toBeGreaterThan(0);
  for (const one of ended) {
    expect(one.after, one.name).toEqual(one.before);
    expectFirstBackup(world, one);
    if (!VANISHED.test(one.text)) expect(one.text).toBe(putFailed(one, undoneText(one)));
  }
};

Given("the Host's script that writes the file \\(all of `ssh_put`; the write step of `ssh_put_sudo`)", async (world: World) => {
  await startTransfers(world, {});
});

Then("it ignores SIGPIPE", async (world: World) => {
  const { docker } = world;
  const steps = [STEPS.beforeChecks, STEPS.uploadChecked, STEPS.written];
  const held = await holdPuts(world, steps.flatMap((at) => eachHold(["existing"], at)));
  for (const one of await end(world, held, () => held.forEach((script) => signal(docker, script, "PIPE")))) {
    expect(one.text, one.name).toMatch(/^Uploaded /);
    expect(one.after, one.name).toEqual(written(one));
  }
});

interface Line {
  readonly line: string;
  readonly kind: Kind;
  readonly at: Step;
  readonly next: Step;
}

const NEXT = "struck";

const LINES: ReadonlyArray<Line> = [
  { line: "ssh-secrets-mcp-put-started", kind: "existing", at: STEPS.beforeChecks, next: step(readsAbout, NEXT) },
  { line: "backup", kind: "existing", at: STEPS.backupCopied, next: step(STEPS.writing.pattern, NEXT) },
  {
    line: "earlier-backup",
    kind: "existing",
    at: step(STEPS.uploadChecked.pattern, STEPS.uploadChecked.action),
    next: step((path) => `mkdir -p -- *-temporary-* by *${path}*`, NEXT),
  },
  { line: "existing-file", kind: "changed before", at: STEPS.backupCopied, next: step(STEPS.writing.pattern, NEXT) },
  { line: "new-file", kind: "new", at: step(readsAbout, HOLD), next: step(STEPS.written.pattern, NEXT) },
];

const makeEarlierBackup = (docker: DockerSshd, { tool, target }: HeldPut) => {
  const backup = `${BACKUPS[tool]}/${OPENED}${target}`;
  docker.exec(`mkdir -p "$(dirname ${backup})" && cp.real -p ${target} ${backup} && chown -R ${RUNS_AS[tool]} ${BACKUPS[tool]}`);
};

const holdBeforeEachLine = async (world: World) => {
  const held = await holdPuts(
    world,
    PUT_TOOLS.flatMap((tool) => LINES.map(({ line, kind, at, next }) => ({ tool, kind, at, faults: [next], line }))),
  );
  for (const one of held) if (one.line === "earlier-backup") makeEarlierBackup(world.docker, one);
  return held;
};

Then("it exits on SIGHUP, SIGINT and SIGTERM, and when it cannot print a line of output, as after the Connection vanished", async (world: World) => {
  const held = await holdPuts(world, withEachSignal(eachHold(["existing"], STEPS.written)));
  expectUndone(world, await end(world, held, signalEach(world)));

  const goOn = await holdBeforeEachLine(world);
  for (const one of await end(world, goOn, () => undefined)) expect(one.text, one.name).toMatch(/^Uploaded /);
  for (const { faulted, line, tool } of goOn) for (const next of faulted) expect(next.hasStruck(), `${tool} after ${line}, when it can print`).toBe(true);

  const cannotPrint = await holdBeforeEachLine(world);
  const lastLine = await holdPuts(world, eachHold(["existing"], STEPS.written));
  for (const one of await end(world, [...cannotPrint, ...lastLine], vanishAll(world))) expect(one.after, one.name).toEqual(one.before);
  for (const { faulted, line, tool } of cannotPrint) for (const next of faulted) expect(next.hasStruck(), `${tool} after ${line}`).toBe(false);
});

Given("the script exits before it has printed its last line, the SHA-256 of the written file", async (world: World) => {
  await startTransfers(world, {});
});

const writesPart = step(STEPS.writing.pattern, "printf part; hold; exit 0");

const NO_MARKER = /\/bin\/sh: \d+: cannot create \S+\/writing: Is a directory\n/;

const cannotStartTheWrite = step(STEPS.backupCopied.pattern, STEPS.backupCopied.action);

const BACKED_UP = eachHold(["existing", "changed before"], STEPS.backupCopied);
const BEFORE_THE_WRITE = [
  ...eachHold(["existing", "new"], STEPS.beforeChecks),
  ...eachHold(["existing"], STEPS.uploading).filter(({ tool }) => tool === "ssh_put"),
  ...eachHold(["changed before"], STEPS.uploadChecked),
  ...BACKED_UP,
];

const endBeforeTheWrite = async (world: World, holds: ReadonlyArray<Hold>): Promise<ReadonlyArray<Ended>> => {
  const { docker } = world;
  const expectNotWritten = (held: ReadonlyArray<HeldPut>) => {
    for (const one of held) {
      expect(remoteFile(docker, one.target), "the write has not started").toEqual(one.before);
      const copied = one.kind === "changed before" && one.at === STEPS.backupCopied ? [temporaryName(one)] : [];
      expect(backupsOf(docker, one.tool, one.target)).toEqual(expect.arrayContaining(copied));
    }
  };
  const signalled = await holdPuts(world, inTurn(holds));
  expectNotWritten(signalled);
  const ended = [...(await end(world, signalled, signalEach(world)))];
  const recorded = await holdPuts(world, eachHold(["existing"], cannotStartTheWrite));
  for (const one of recorded) docker.exec(`mkdir ${workFolderOf(one)}/writing`);
  ended.push(...(await end(world, recorded, () => undefined)));
  const cannotPrint = await holdPuts(world, holds);
  expectNotWritten(cannotPrint);
  return [...ended, ...(await end(world, cannotPrint, vanishAll(world)))];
};

const expectUnchanged = ({ docker }: World, ended: ReadonlyArray<Ended>) => {
  expect(ended.length).toBeGreaterThan(0);
  for (const one of ended) {
    expect(one.after, one.name).toEqual(one.before);
    expect(one.touched, `${one.name}: written`).toBe(false);
    const finished = one.kind === "changed before" || one.at === cannotStartTheWrite;
    expect(backupsOf(docker, one.tool, one.target), one.name).toEqual(finished ? [OPENED] : []);
    if (one.at === cannotStartTheWrite) expect(one.text).toMatch(NO_MARKER);
    if (!VANISHED.test(one.text)) expect(one.text.replace(NO_MARKER, "")).toBe(putFailed(one, `${one.target} was not changed.`));
  }
  expect(ended.filter(({ text }) => VANISHED.test(text)).length).toBeGreaterThan(0);
  expect(ended.filter(({ text }) => !VANISHED.test(text)).length).toBeGreaterThan(0);
};

Then(
  "on its way out it does what undoing after a timeout does: it restores the file from its backup, or removes a new file; it deletes the temporary backup; and it removes its private work folder",
  async (world: World) => {
    const { docker } = world;
    const signalled = [
      ...(await holdPuts(world, inTurn(eachHold(KINDS, writesPart)))),
      ...(await holdPuts(world, inTurn(eachHold(KINDS, STEPS.written)))),
    ];
    for (const one of signalled) {
      const contents = one.at === writesPart ? "part" : one.contents;
      expect(remoteFile(docker, one.target)?.contents, `${one.tool}, ${one.kind}`).toBe(contents);
    }
    expectUndone(world, await end(world, signalled, signalEach(world)));
    const cannotPrint = await holdPuts(world, eachHold(KINDS, STEPS.written));
    for (const { target, contents } of cannotPrint) expect(remoteFile(docker, target)?.contents).toBe(contents);
    expectUndone(world, await end(world, cannotPrint, vanishAll(world)));
  },
);

Then("it restores the file only once the write of the file has started", async (world: World) => {
  expectUnchanged(world, await endBeforeTheWrite(world, BACKED_UP));
});

Given("the write of the file had not started", async (world: World) => {
  world.ended = await endBeforeTheWrite(world, BEFORE_THE_WRITE);
});

Then("the file is unchanged, and the script only deletes the temporary backup, or a first backup that it had not finished, and removes its work folder", (world: World) => {
  expectUnchanged(world, world.ended);
});

const beforeTemporaryBackupIsDeleted = step(STEPS.temporaryBackupDeleted.pattern, HOLD);

Given("the script has printed its last line", async (world: World) => {
  const { docker } = await startTransfers(world, {});
  world.holdAfterTheLastLine = async () => {
    const held = await holdPuts(
      world,
      inTurn([
        ...eachHold(["changed before"], beforeTemporaryBackupIsDeleted),
        ...eachHold(["existing", "new"], STEPS.lastLinePrinted),
      ]),
    );
    for (const one of held) {
      expect(remoteFile(docker, one.target)?.contents, `${one.tool}, ${one.kind}`).toBe(one.contents);
      const kept = keptBackupsOf(one);
      expect(backupsOf(docker, one.tool, one.target), `${one.tool}, ${one.kind}`).toEqual(kept);
    }
    return held;
  };
});

When("it exits", async (world: World) => {
  const ended: Ended[] = [];
  const itself: End<HeldCall> = () => undefined;
  for (const how of [itself, signalEach(world), vanishAll(world)]) ended.push(...(await end(world, await world.holdAfterTheLastLine(), how)));
  world.ended = ended;
});

Then("it undoes nothing, and then deletes the temporary backup", (world: World) => {
  expect(world.ended).toHaveLength(3 * KINDS.length * PUT_TOOLS.length);
  for (const one of world.ended) {
    expect(one.after, one.name).toEqual(written(one));
    expect(one.touched, `${one.name}: written again`).toBe(false);
    expectFirstBackup(world, one);
    expect(one.text).not.toMatch(/Restored|Removed|not changed/);
  }
});

const restoring = step((path) => `cat -- *ssh-secrets-mcp*${path} * >${path} by *`, HOLD);
const removing = step((path) => `rm -f -- ${path} *`, HOLD);

Given("the script gets SIGHUP, SIGINT or SIGTERM during the write, and undoes it", async (world: World) => {
  await startTransfers(world, {});
  world.held = await holdPuts(
    world,
    withEachSignal(eachHold(KINDS, writesPart)).map((one) => ({ ...one, faults: [one.kind === "new" ? removing : restoring] })),
  );
});

When("a second such signal comes before the undoing ends", async (world: World) => {
  const { docker, held } = world;
  world.ended = await end(world, held, async () => {
    for (const one of held) signal(docker, one, one.signal);
    for (const one of held) one.hook.release();
    for (const one of held) {
      const undoing = onlyOne(one.faulted, "steps of undoing");
      const pid = Number.parseInt(await undoing.struck(), 10);
      expect(remoteFile(docker, one.target)?.contents).toBe(one.kind === "new" ? "part" : "");
      docker.exec(`kill -${one.signal} ${pid} ${scriptOf(docker, one)}`);
      undoing.release();
    }
  });
});

Then(
  "the script still undoes the write to the end: the file is restored in full from its backup, or a new file is removed",
  (world: World) => {
    expect(world.ended).toHaveLength(SIGNALS.length * KINDS.length * PUT_TOOLS.length);
    expectUndone(world, world.ended);
  },
);

const AT_09_30_05_123 = 34_205_123;

/** Open the Connection of those examples, at 09:30:05.123, and hold this upload to APP_CONF. */
export const holdAppConf = async (world: TransferWorld, tool: PutTool, at: Step): Promise<HeldCall> => {
  const { server, clock, docker } = world;
  await server.f.callTool("ssh_close", { host: HOST });
  await Effect.runPromise(clock.setTime(AT_09_30_05_123));
  await connected(server, HOST);
  docker.exec(`echo old > ${APP_CONF} && chown example-user ${APP_CONF}`);
  const app = { tool, kind: "existing", target: APP_CONF, before: remoteFile(docker, APP_CONF), firstBackup: [], contents: "new\n", at, faults: [] } as const;
  return onlyOne(await holdPrepared(world, [app]), "uploads");
};

/** The values in those examples that the clock of the scenario decides. */
export const APP_CONF_DAY = { YYYY: "1970", MM: "01", DD: "01" };

Given("the script gets SIGTERM during the write, and the Connection stays open", async (world: World) => {
  const { docker } = await startTransfers(world, {});
  const held = [...(await holdPuts(world, eachHold(KINDS, writesPart))), ...(await holdPuts(world, eachHold(KINDS, STEPS.written)))];
  world.ended = await end(world, held, () => held.forEach((one) => signal(docker, one, "TERM")));
  await expectStillOpen(world);
});

Then("the file is restored from its backup, or a new file is removed, and the call fails with what undoing did", (world: World) => {
  expect(world.ended).toHaveLength(2 * KINDS.length * PUT_TOOLS.length);
  expectUndone(world, world.ended);
});

Then("the error does not name the signal", ({ ended }: World) => {
  for (const { text } of ended) expect(text).not.toMatch(/SIG|signal|TERM|143/i);
});

Then("for `ssh_put_sudo` to example-host-2:\\/srv\\/app.conf the error is:", async (world: World, text: DocString) => {
  const held = await holdAppConf(world, "ssh_put_sudo", STEPS.written);
  const [ended] = await end(world, [held], () => signal(world.docker, held, "TERM"));
  expect(ended?.text).toBe(filledIn(String(text), APP_CONF_DAY));
  expect(ended?.after).toEqual(held.before);
});

Given("the Connection vanished during a write", async (world: World) => {
  const { docker } = await startTransfers(world, {});
  const held = await holdPuts(world, eachHold(KINDS, STEPS.written));
  await vanish(world);
  for (const { pid } of held) docker.exec(`kill -KILL -${groupOf(docker, pid)}`);
  for (const { call } of held) expect(textOf(await call)).toMatch(VANISHED);
  world.leftWritten = held;
});

When("the next `ssh_connect` runs", async (world: World) => {
  takeCommands(world.docker);
  await connected(world.server, HOST);
  expect(textOf(await world.server.f.callTool("ssh_run", { host: HOST, command: "echo open" }))).toBe("open\n[exit 0]");
});

Then("it does not restore the file", (world: World) => {
  const { docker, watch, leftWritten } = world;
  expect(leftWritten).toHaveLength(KINDS.length * PUT_TOOLS.length);
  for (const one of leftWritten) {
    const after = remoteFile(docker, one.target);
    expect(after, `${one.tool}, ${one.kind}`).toEqual(written({ ...one, after }));
    const kept = keptBackupsOf(one);
    expect(backupsOf(docker, one.tool, one.target)).toEqual(kept);
    expect(watch.started.filter(({ args }) => isUndoOf(one.target)(args))).toEqual([]);
  }
  expect(takeCommands(docker).filter((command) => command.includes("ssh-secrets-mcp-"))).toEqual([]);
});
