/**
 * Step definitions of `features/transfer.feature`: undoing that does not undo, or whose command fails, after a timeout or
 * an abort. The Host is example-host-2, the Docker sshd, with the real script and the real record of its process group.
 *
 * Where undoing does not undo, the Login user's shell files print lines that name another case and other paths before undoing starts.
 * FORGES_ON_STDERR prints them on stderr too, and starts a line on stdout. To read stdout and stderr in one go, the MCP
 * server's process then waits from each start of undoing until it ended on the Host.
 * The 30 s of the command that undoes the write run out on fake timers, while a shell script runs in place of the local
 * ssh client.
 */
import { join } from "node:path";
import { Given, Then, When } from "quickpickle";
import { expect, vi } from "vitest";
import { shQuote } from "../../src/shell.ts";
import type { DockerSshd } from "../docker-sshd.ts";
import { onLocal, textOf } from "../fixture.ts";
import { HOST } from "./connect-hosts.ts";
import { alive } from "./credentials.ts";
import { CREDENTIAL, type DocString, exists } from "./example-hosts.ts";
import { NO_FAKE_TIME_PER_POLL, useFakeTimeouts } from "./fake-time.ts";
import { endsOnSigterm } from "./run.ts";
import type { DataTable } from "./tools.ts";
import {
  BACKUPS,
  backupsOf,
  eachStop,
  filledIn,
  type HeldPut,
  type How,
  idOf,
  isUndoOf,
  isWriteOf,
  type Kind,
  OPENED,
  preparePut,
  PUT_TOOLS,
  type PutTool,
  put,
  remoteFile,
  sha256,
  startTransfers,
  type Step,
  step,
  STEPS,
  stopPuts,
  type StoppedPut,
  warningsOf,
  workFolderOf,
} from "./transfer-calls.ts";
import {
  backupOf,
  damageRecord,
  exitsInUndo,
  groupOf,
  isRunning,
  keptBackupsOf,
  oldContents,
  outlivesItsKill,
  RESTORING_FAILS,
  shortenWaitsOfUndoing,
  SLEEPS,
  startBystander,
  startOf,
  type UndoWorld,
  waitsOfUndoing,
  written,
} from "./transfer-undo.ts";

type Case = "killed" | "record" | "leader";

interface Damaged {
  readonly is: Case;
  readonly at: Step;
  readonly damage: (docker: DockerSshd, held: HeldPut) => void;
}

type Named = Pick<StoppedPut, "tool" | "target" | "id" | "contents">;

/** An upload whose error says that nobody knows what the remote file is. */
export interface UnknownPut extends Named {
  readonly error: string;
  /** What the error gives as the reason. */
  readonly reason: string;
}

/** The world of a scenario with such errors. */
export interface UnknownWorld extends UndoWorld {
  failed: ReadonlyArray<UnknownPut>;
}

interface World extends UnknownWorld {
  damaged: ReadonlyArray<Damaged>;
  bystanders: ReadonlyArray<number>;
  expectText: (text: string) => void;
}

const POLL = { interval: NO_FAKE_TIME_PER_POLL, timeout: 20_000 };

const OTHER_FOLDERS = PUT_TOOLS.map((tool, n) => ({ tool, folder: `/tmp/ssh-secrets-mcp-put-${`${n}`.repeat(16)}` }));

/** The path that a forged line of the Host names. */
export const FORGED = "/forged/backup";
/** Lines that look like those of the scripts. */
export const FORGED_LINES = [
  ...["backup", "earlier-backup", "temporary-backup-left"].map((name) => `${name} ${FORGED}`),
  "ssh-secrets-mcp-restoring-failed",
  ...["leader", "record", "killed"].map((name) => `ssh-secrets-mcp-not-undone-${name}`),
].join("\n");

const FORGES = step((path) => `shell *${path}*not_undone*`, `echo ${shQuote(FORGED_LINES)}; struck`);
const FORGES_ON_STDERR = step(FORGES.pattern, `echo ${shQuote(FORGED_LINES)}; echo ${shQuote(FORGED_LINES)} >&2; printf 'no end of line'; struck`);

const SHOWN_ROOTS: Readonly<Record<PutTool, string>> = { ssh_put: "~/.ssh-secrets-mcp-backups", ssh_put_sudo: BACKUPS.ssh_put_sudo };

/** The values of the placeholders in the errors of `features/transfer.feature`. */
export const valuesOf = ({ tool, target, id, contents }: Named) => ({
  tool,
  host: HOST,
  path: target,
  sha256: sha256(contents),
  root: SHOWN_ROOTS[tool],
  stamp: OPENED,
  id,
});

const heldAtWritten = (action: string) => step(STEPS.written.pattern, action);

const killed = (): Damaged => ({ is: "killed", at: heldAtWritten(outlivesItsKill(10, SLEEPS)), damage: () => undefined });

const leader = (): Damaged => ({
  is: "leader",
  at: heldAtWritten(STEPS.written.action),
  damage: (docker, { pid }) => {
    const group = groupOf(docker, pid);
    docker.exec(`kill -KILL ${group}`);
    expect(isRunning(docker, pid), "a process of the group").toBe(true);
  },
});

type BadRecord = (group: number, start: string) => string;

const record = (bad: BadRecord): Damaged => ({
  is: "record",
  at: heldAtWritten(STEPS.written.action),
  damage: (docker, held) => {
    damageRecord(docker, held, bad(groupOf(docker, held.pid), String(startOf(docker, 1))));
  },
});

const GROUP_1: BadRecord = (_, start) => `1 ${start}`;

const BAD_RECORDS: ReadonlyArray<BadRecord> = [
  (_, start) => `0 ${start}`,
  (_, start) => `-1 ${start}`,
  (_, start) => `x ${start}`,
  (_, start) => `99999999999999999999 ${start}`,
  () => "",
  (group) => `${group}`,
  (group) => `${group} x`,
];

const damagedBy = ({ damaged }: World, at: Step) => {
  const [found] = damaged.filter((one) => one.at === at);
  if (found === undefined) throw new Error("no upload was damaged at this step");
  return found;
};

type Batch = ReadonlyArray<readonly [Damaged, ReadonlyArray<Kind>]>;

const stopDamaged = async (world: World, how: How, batch: Batch, faults: ReadonlyArray<Step>) => {
  world.damaged = [...world.damaged, ...batch.map(([damaged]) => damaged)];
  const stops = batch.flatMap(([damaged, kinds]) => eachStop(how, kinds, damaged.at, faults));
  return stopPuts(world, stops, (held) => {
    expect(remoteFile(world.docker, held.target)?.contents).toBe(held.contents);
    damagedBy(world, held.at).damage(world.docker, held);
  });
};

const startOtherProcesses = (world: World) => {
  const { docker } = world;
  world.bystanders = PUT_TOOLS.map((tool) => startBystander(docker, tool));
  for (const { tool, folder } of OTHER_FOLDERS) {
    docker.exec(`install -d -m 0700 ${tool === "ssh_put" ? "-o example-user" : ""} ${folder} && echo other > ${folder}/data`);
  }
};

const runDamaged = async (world: World) => {
  startOtherProcesses(world);
  world.damaged = [];
  const kinds: ReadonlyArray<Kind> = ["existing", "changed before"];
  const records = BAD_RECORDS.map((bad, n) => [record(bad), kinds.filter((_, i) => i === n % 2)] as const);
  world.stopped = [
    ...(await stopDamaged(world, "abort", [
      [killed(), ["existing", "new"]],
      [leader(), ["changed before", "new"]],
    ], [FORGES])),
    ...(await stopDamaged(world, "abort", records.slice(0, 4), [FORGES])),
    ...(await stopDamaged(world, "abort", records.slice(4), [FORGES])),
    ...(await stopDamaged(world, "timeout", [
      [killed(), ["changed before"]],
      [record(GROUP_1), ["new"]],
      [leader(), ["existing"]],
    ], [FORGES])),
  ];
  const outlived = world.stopped.filter(({ at }) => damagedBy(world, at).is === "killed");
  const longest = waitsOfUndoing(world.docker).filter((seconds) => seconds >= 5);
  expect(longest, "how long undoing waited for each group that still ran").toEqual(outlived.map(() => 5));
};

Given(
  "the group still runs 5 s after the `SIGKILL`, or the recorded process group is not a number of 2 or more, or the leader has ended and the group is not empty",
  (world: World) => {
    world.runUndoing = () => runDamaged(world);
    world.expectText = (text) => {
      const ones = world.stopped.filter(({ how }) => how === "timeout");
      expect(ones).toHaveLength(3 * PUT_TOOLS.length);
      for (const one of ones) {
        expect(one.error, one.name).toBe(filledIn(text, { ...valuesOf(one), "Not undone text": caseTextOf(world, one) }));
      }
    };
  },
);

const expectNotUndone = ({ docker, stopped }: World) => {
  expect(stopped.length).toBeGreaterThan(0);
  for (const one of stopped) {
    expect(one.after, one.name).toEqual(written(one));
    const kept = keptBackupsOf(one);
    expect(backupsOf(docker, one.tool, one.target), one.name).toEqual(kept);
    for (const folder of kept) {
      const contents = folder === OPENED ? oldContents(one) : one.before?.contents;
      expect(remoteFile(docker, `${BACKUPS[one.tool]}/${folder}${one.target}`)?.contents, `${one.name}: ${folder}`).toBe(contents);
    }
  }
};

Then(
  "undoing does not undo: it does not restore the file, does not remove a new file, and keeps the temporary backup",
  (world: World) => {
    expectNotUndone(world);
  },
);

Then("it removes only its own work folder", ({ docker, stopped }: World) => {
  for (const one of stopped) expect(remoteFile(docker, workFolderOf(one)), one.name).toBeUndefined();
  for (const { folder } of OTHER_FOLDERS) expect(remoteFile(docker, `${folder}/data`)?.contents, folder).toBe("other\n");
});

Then("undoing never sends a signal to `-1` or `0`", async (world: World) => {
  const { docker, stopped, bystanders } = world;
  expect(bystanders).toHaveLength(PUT_TOOLS.length);
  for (const pid of bystanders) expect(isRunning(docker, pid), `the process ${pid}, outside the group`).toBe(true);
  const spared = stopped.filter(({ at }) => damagedBy(world, at).is !== "killed");
  expect(spared.length).toBeGreaterThan(0);
  for (const { name, pid } of spared) expect(isRunning(docker, pid), `${name}: the script`).toBe(true);
  expect(textOf(await world.server.f.callTool("ssh_run", { host: HOST, command: "echo open" }))).toBe("open\n[exit 0]");
});

const NOT_UNDONE_TEXT = / (Not undone: [^:]+?\.) \/srv\/\S+ may be unchanged, /;

const saidOf = (world: World, one: StoppedPut) => (one.how === "timeout" ? String(one.error) : warningsOf(world, one.target).join("\n"));

const caseTextOf = (world: World, one: StoppedPut) => String(NOT_UNDONE_TEXT.exec(saidOf(world, one))?.[1]);

Then("the error reads:", (world: World, text: DocString) => {
  world.expectText(String(text));
});

Then("the MCP server builds every path in it, never from what the Host printed", (world: World) => {
  for (const one of world.stopped) {
    expect(one.faults, one.name).toEqual([FORGES]);
    expect(saidOf(world, one), one.name).toContain(one.target);
    expect(saidOf(world, one), one.name).not.toContain(FORGED);
  }
});

const CASES: Readonly<Record<string, Case>> = {
  "the group still runs 5 s after the `SIGKILL`": "killed",
  "the record is not a process group of 2 or more": "record",
  "the leader has ended and the group is not empty": "leader",
};

Then("the Not undone text names the case:", (world: World, table: DataTable) => {
  const rows = table.rows();
  expect(rows.map(([name]) => CASES[String(name)]).sort()).toEqual(["killed", "leader", "record"]);
  for (const [name, text] of rows) {
    const these = world.stopped.filter(({ at }) => damagedBy(world, at).is === CASES[String(name)]);
    expect(these.filter(({ how }) => how === "timeout")).toHaveLength(PUT_TOOLS.length);
    expect(these.filter(({ how }) => how === "abort").length).toBeGreaterThanOrEqual(PUT_TOOLS.length);
    for (const one of these) expect(caseTextOf(world, one), `${name}: ${one.name}`).toBe(filledIn(String(text), valuesOf(one)));
  }
});

const keepBusyWhileUndoing = ({ docker, watch }: World) => {
  watch.replace((args) => {
    const work = isUndoOf("/srv/")(args) ? /ssh-secrets-mcp-put-[0-9a-f]{16}/.exec(String(args.at(-1)))?.[0] : undefined;
    if (work !== undefined) {
      setImmediate(() => docker.exec(`n=0; while [ -d /tmp/${work} ] && [ $n -lt 100 ]; do sleep 0.05; n=$((n + 1)); done; sleep 0.5`));
    }
    return undefined;
  });
};

Then(
  "undoing tells the MCP server the case only on the last line of its output, so a line the Login user's shell files print cannot fake it",
  async (world: World) => {
    const undone = await stopPuts(world, eachStop("timeout", ["existing"], STEPS.written, [FORGES]), () => undefined);
    for (const one of undone) {
      expect(one.after, one.name).toEqual(one.before);
      const restored = `Restored ${one.target} from the backup ${BACKUPS[one.tool]}/${OPENED}${one.target}.`;
      expect(one.error, one.name).toBe(
        `${one.tool} to ${HOST}:${one.target} timed out after 120 s. ${FORGED_LINES}\n${restored}`,
      );
    }
    keepBusyWhileUndoing(world);
    for (const one of await stopPuts(world, eachStop("abort", ["existing"], STEPS.written, [FORGES_ON_STDERR]), () => undefined)) {
      expect(one.after, one.name).toEqual(one.before);
      expect(warningsOf(world, one.target), `${one.name}, undone, with lines on stderr`).toEqual([]);
    }
    for (const one of await stopDamaged(world, "abort", [[record(GROUP_1), ["existing"]]], [FORGES_ON_STDERR])) {
      await expect.poll(() => caseTextOf(world, one), { timeout: 10_000, message: `${one.name}, with a line on stderr` }).toMatch(/^Not undone: the record /);
    }
  },
);

const REMOVING_FAILS = step(
  (path) => `rm -rf -- /tmp/ssh-secrets-mcp-put-* by *${path}*not_undone*`,
  `echo "rm: cannot remove '${FORGED}'" >&2; echo 'rm: Read-only file system' >&2; echo '${FORGED}'; struck; exit 1`,
);
const REMOVING_FAILS_WITH = `rm: cannot remove '${FORGED}'\nrm: Read-only file system`;

const EXITS = exitsInUndo(`echo 'Restored ${FORGED}'; `);

const outlastUndoing = async (world: World, tool: PutTool, how: How): Promise<Named & { readonly error: string | undefined }> => {
  const { server, watch } = world;
  const { target, contents } = await preparePut(world, { tool, kind: "existing" });
  const pidFile = (step: string) => join(server.f.dir, `${step}-${world.remoteFiles}`);
  const scriptFor = (args: ReadonlyArray<string>) => (isUndoOf(target)(args) ? endsOnSigterm(pidFile("undo")) : endsOnSigterm(pidFile("write")));
  watch.replace((args) => (isUndoOf(target)(args) || isWriteOf(target)(args) ? scriptFor(args) : undefined));
  const { advanceBy } = useFakeTimeouts(world);
  const controller = new AbortController();
  const call = put(world, tool, target, contents, controller.signal);
  call.catch(() => undefined);
  await expect.poll(() => exists(pidFile("write")), POLL).toBe(true);
  if (how === "abort") controller.abort();
  else advanceBy(120_000);
  await expect.poll(() => exists(pidFile("undo")), POLL).toBe(true);
  const pid = Number(await onLocal((fs) => fs.readFileString(pidFile("undo"))));
  advanceBy(29_999);
  await server.f.callTool("ssh_hosts");
  expect(alive(pid), "undoing, 1 ms before its 30 s are over").toBe(true);
  advanceBy(1);
  await expect.poll(() => alive(pid), POLL).toBe(false);
  if (how === "abort") await expect(call).rejects.toThrow();
  const error = how === "abort" ? undefined : textOf(await call);
  if (how === "abort") await expect.poll(() => warningsOf(world, target), POLL).not.toEqual([]);
  vi.useRealTimers();
  watch.replace(() => undefined);
  return { tool, target, contents, error, id: idOf(world, target) };
};

Given("a timeout of `ssh_put` or `ssh_put_sudo`", async (world: World) => {
  await startTransfers(world, {});
});

When("the command that undoes the write fails or times out itself", async (world: World) => {
  const reasons = new Map([
    [REMOVING_FAILS, REMOVING_FAILS_WITH],
    [EXITS, "exit 7"],
  ]);
  const stops = [...reasons.keys()].flatMap((fault) => eachStop("timeout", ["existing"], STEPS.written, [fault]));
  const failed = await stopPuts(world, stops, () => undefined);
  const outlasted = [await outlastUndoing(world, "ssh_put", "timeout"), await outlastUndoing(world, "ssh_put_sudo", "timeout")];
  world.failed = [
    ...failed.map((one) => ({ ...one, error: String(one.error), reason: one.faults.map((fault) => String(reasons.get(fault))).join("") })),
    ...outlasted.map((one) => ({ ...one, error: String(one.error), reason: "timed out" })),
  ];
  world.expectText = (text) => {
    for (const one of world.failed) {
      const whole = filledIn(text, { ...valuesOf(one), reason: one.reason });
      expect(one.error.slice(0, whole.length + 1), `${one.tool}, ${one.reason}`).toBe(`${whole}\n`);
    }
  };
});

const reasonIn = (text: string) => String(/ Undoing the write failed \((.*?)\)\. \//s.exec(text)?.[1]);

Then("`<reason>` is `timed out`, or the error output of that command, or `exit <n>` when it printed none", ({ failed }: World) => {
  for (const tool of PUT_TOOLS) {
    const reasons = failed.filter((one) => one.tool === tool).map(({ error }) => reasonIn(error));
    expect(reasons, tool).toEqual([REMOVING_FAILS_WITH, "exit 7", "timed out"]);
  }
});

Then(
  "the MCP server builds every path in it, as in `id-transfer-vanished-during-write`, never from what the Host printed",
  ({ failed }: World) => {
    expect(failed.length).toBeGreaterThan(0);
    for (const { error, target, reason } of failed) {
      expect(error).toContain(`${OPENED}${target}`);
      expect(error.replace(reason, "")).not.toContain(FORGED);
    }
  },
);

/** The sentence on the copy of the file that the script may leave. */
export const copyLeft = ({ tool, id }: Named) =>
  tool === "ssh_put"
    ? `A copy of the file may be left on the Host, in a folder only the Login user and root can read. Remove it with ssh_run: rm -rf -- "\${TMPDIR:-/tmp}"/ssh-secrets-mcp-put-${id}`
    : `A copy of the file may be left on the Host, in a folder only root can read. Remove it with ssh_run_sudo: rm -rf -- /tmp/ssh-secrets-mcp-put-${id}`;

/** The sentence on the upload folder of `ssh_put_sudo`. */
export const uploadFolderLeft = ({ id }: Pick<Named, "id">) =>
  `A copy of the file may be left on the Host, in a folder only the Login user and root can read. Remove it with ssh_run: rm -rf -- "\${TMPDIR:-/tmp}"/ssh-secrets-mcp-up-${id}`;

Then(
  /^the error ends with the copy that may be left on the Host \(see `id-transfer-copy-left-put` and `id-transfer-copy-left-put-sudo`\)$/,
  ({ failed }: World) => {
    for (const one of failed) expect(one.error.split("\n").at(-1), `${one.tool}, ${one.reason}`).toBe(copyLeft(one));
    for (const one of failed) expect(one.error.split("A copy of the file")).toHaveLength(2);
  },
);

Given(
  /^the tool call of `ssh_put` or `ssh_put_sudo` was aborted, and undoing does not undo \(see `id-transfer-not-undone`\)$/,
  async (world: World) => {
    await startTransfers(world, {});
    shortenWaitsOfUndoing(world);
    world.damaged = [];
    world.stopped = await stopDamaged(world, "abort", [
      [killed(), ["changed before"]],
      [record(GROUP_1), ["existing"]],
      [leader(), ["existing", "new"]],
    ], [FORGES]);
    expectNotUndone(world);
  },
);

const NOT_UNDONE_TEXTS: Readonly<Record<Case, string>> = {
  killed: "Not undone: a process of the write on the Host still ran 5 s after undoing killed it, so it could still change <path>.",
  record:
    "Not undone: the record of the write's process group on the Host is damaged, so undoing could not stop the write, and it could still change <path>.",
  leader:
    "Not undone: the process that started the write on the Host ended while other processes of the write still run, so they could still change <path>.",
};

Then(/^the MCP server writes one line to stderr, as for a failed clean-up \(see `id-process-clean-up-fails`\):$/, async (world: World, text: DocString) => {
  const lines = world.stopped.map((one) => {
    const values = valuesOf(one);
    const notUndone = filledIn(NOT_UNDONE_TEXTS[damagedBy(world, one.at).is], values);
    return filledIn(String(text), { ...values, "Not undone text": notUndone });
  });
  expect(lines).toHaveLength(4 * PUT_TOOLS.length);
  await expect.poll(() => [...world.server.f.warnings].sort(), { timeout: 10_000 }).toEqual(lines.sort());
});

const failAfterAborts = async (world: World): Promise<ReadonlyArray<Named & { readonly reason: string }>> => {
  const { watch } = world;
  const abortEach = (faults: ReadonlyArray<Step>) => stopPuts(world, eachStop("abort", ["existing"], STEPS.written, faults), () => undefined);
  const undoes = (args: ReadonlyArray<string>) => isUndoOf("/srv/")(args);
  const exited = await abortEach([exitsInUndo(`echo ${CREDENTIAL}; echo ${CREDENTIAL} >&2; `)]);
  watch.refuse((args) => (undoes(args) ? "EMFILE" : undefined));
  const refused = await abortEach([]);
  watch.refuse(() => undefined);
  watch.replace((args) => (undoes(args) ? `echo ${CREDENTIAL} >&2; kill -KILL $$` : undefined));
  const signalled = await abortEach([]);
  watch.replace(() => undefined);
  const outlasted = [await outlastUndoing(world, "ssh_put", "abort"), await outlastUndoing(world, "ssh_put_sudo", "abort")];
  return [
    ...exited.map((one) => ({ ...one, reason: "exit 7" })),
    ...refused.map((one) => ({ ...one, reason: "the local ssh client did not start" })),
    ...signalled.map((one) => ({ ...one, reason: "the local ssh client was stopped by a signal" })),
    ...outlasted.map((one) => ({ ...one, reason: "timed out" })),
  ];
};

Then("when the command that undoes the write fails instead, the line is:", async (world: World, text: DocString) => {
  const failed = await failAfterAborts(world);
  expect(failed).toHaveLength(4 * PUT_TOOLS.length);
  for (const one of failed) {
    const line = filledIn(String(text), { ...valuesOf(one), reason: one.reason });
    await expect.poll(() => warningsOf(world, one.target), { timeout: 10_000, message: `${one.tool}, ${one.reason}` }).toEqual([line]);
  }
});

const linesOnFailures = ({ server: { f } }: World) => f.warnings.filter((line) => line.includes(" Undoing the write failed "));

Then(
  "there `<reason>` is only `timed out`, `exit <n>`, `the local ssh client did not start` or `the local ssh client was stopped by a signal`: the line never holds text that the Host printed, so no sudo password can reach the harness's log",
  (world: World) => {
    const lines = linesOnFailures(world);
    expect(new Set(lines.map(reasonIn))).toEqual(
      new Set(["timed out", "exit 7", "the local ssh client did not start", "the local ssh client was stopped by a signal"]),
    );
    for (const line of world.server.f.warnings) {
      expect(line).not.toContain(CREDENTIAL);
      expect(line).not.toContain(FORGED);
    }
  },
);

Then("the line does not name the copy that may be left on the Host", ({ server: { f } }: World) => {
  expect(f.warnings).toHaveLength(8 * PUT_TOOLS.length);
  for (const line of f.warnings) expect(line).not.toMatch(/copy|ssh-secrets-mcp-put-/);
});

Then("every other text of undoing after an abort is dropped, as the call returns no result, except for `id-transfer-aborted-restore-fails`", async (world: World) => {
  const before = [...world.server.f.warnings];
  const undone = await stopPuts(world, eachStop("abort", ["existing", "changed before", "new"], STEPS.written, []), () => undefined);
  const notStarted = await stopPuts(world, eachStop("abort", ["existing"], STEPS.beforeScript, []), () => undefined);
  const ended = await stopPuts(world, eachStop("abort", ["existing"], STEPS.lastLinePrinted, []), () => undefined);
  for (const one of [...undone, ...notStarted]) expect(one.after, one.name).toEqual(one.before);
  for (const one of ended) expect(one.after, one.name).toEqual(written(one));
  expect(world.server.f.warnings).toEqual(before);
});

Given("the tool call of `ssh_put` or `ssh_put_sudo` was aborted, and restoring the file from its backup fails", async (world: World) => {
  await startTransfers(world, {});
  const saysTheCredential = step(RESTORING_FAILS.pattern, `echo ${CREDENTIAL} >&2; ${RESTORING_FAILS.action}`);
  world.stopped = await stopPuts(world, eachStop("abort", ["existing", "changed before"], STEPS.written, [saysTheCredential]), () => undefined);
  for (const { name, after } of world.stopped) expect(after?.contents, name).toBe("part");
});

Then("the MCP server writes one line to stderr:", async (world: World, text: DocString) => {
  expect(world.stopped).toHaveLength(2 * PUT_TOOLS.length);
  for (const one of world.stopped) {
    const line = filledIn(String(text), valuesOf(one));
    await expect.poll(() => warningsOf(world, one.target), { timeout: 10_000, message: one.name }).toEqual([line]);
    expect(remoteFile(world.docker, backupOf(one))?.contents, one.name).toBe(one.before?.contents);
  }
});

Then("the line never holds text that the Host printed", ({ server: { f }, stopped }: World) => {
  expect(f.warnings).toHaveLength(stopped.length);
  for (const line of f.warnings) expect(line).not.toContain(CREDENTIAL);
});
