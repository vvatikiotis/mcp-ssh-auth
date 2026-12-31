/**
 * What the step files of `features/transfer.feature` share: how a scenario starts a transfer on example-host-2, stops it
 * at a chosen step of the real script, and reads the state of the Host.
 *
 * Until a scenario ends, each program that the scripts use on the Host is a wrapper that looks for a hook, then runs the
 * program. A hook matches the text that the wrapper builds from the program, its arguments, its stdin and stdout, and the
 * command line of its parent; so it can name the program, the file that it reads, and the remote path of the call. The
 * Login user's ~/.bashrc, which bash reads before each command that ssh sends, looks for a hook too: there the text is
 * `shell` and that command. A hook strikes once.
 *
 * At the end, the folder of the hooks is renamed before the scripts are killed: a script that writes in it while it is
 * deleted could leave a part of it, and then no wrapper could run its program any more.
 *
 * A held script and the command that undoes it each take a session of the Connection, so the sshd allows 100 of them, not 10.
 *
 * The clock of the MCP server stands still at 0, so a Connection opens at OPENED, unless a step moves the clock. The time
 * limit of one program is a real timeout, of the whole TIME_LIMIT_S as that clock stands still: `runOutOfTime` ends it.
 *
 * Undoing after an abort ended when its ssh client did, or when the MCP server wrote a line on it. That line can come after
 * the client's end, as the MCP server first waits up to 0.5 s for the rest of the output: hence WARNS_WITHIN_MS.
 */
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { DateTime, Effect } from "effect";
import type { TestClock } from "effect/testing";
import { expect } from "vitest";
import { shQuote } from "../../src/shell.ts";
import type { DockerSshd } from "../docker-sshd.ts";
import { type Fixture, onLocal, testClock, textOf } from "../fixture.ts";
import { type ConnectWorld, HOST, recordCommands, takeCommands } from "./connect-hosts.ts";
import { reloadSshd, SSHD_CONFIG } from "./connect-login.ts";
import { connected, type Server, type ServerOptions, startWithOwnPrograms, type Tried } from "./example-hosts.ts";
import { useEndableTimeouts } from "./fake-time.ts";
import { addToShellFile, wrapPrograms } from "./sudo.ts";
import { type Started, watchPrograms } from "./tool-calls.ts";

export type PutTool = "ssh_put" | "ssh_put_sudo";
export type GetTool = "ssh_get" | "ssh_get_sudo";

export const PUT_TOOLS: ReadonlyArray<PutTool> = ["ssh_put", "ssh_put_sudo"];
export const GET_TOOLS: ReadonlyArray<GetTool> = ["ssh_get", "ssh_get_sudo"];

export type Tool = PutTool | GetTool;
export const TOOLS: ReadonlyArray<Tool> = [...PUT_TOOLS, ...GET_TOOLS];

/** The world of a scenario on transfers. */
export interface TransferWorld extends ConnectWorld {
  server: Server;
  /** The clock of the MCP server, at 0 until a step moves it. */
  clock: TestClock.TestClock;
  /** End at once the timeouts of exactly `ms` that still run; returns how many. */
  endTimeouts: (ms: number) => number;
  /** How many remote files the scenario made so far. */
  remoteFiles: number;
}

/** The time limit of a transfer, in seconds. */
const TIME_LIMIT_S = 120;

/** The time limit of the `calls` transfers that run runs out now. */
export const runOutOfTime = ({ endTimeouts }: TransferWorld, calls: number) => {
  expect(endTimeouts(TIME_LIMIT_S * 1000), "the time limits that ran out").toBe(calls);
};

/** The name of the backup folder of every Connection: its clock stands at 0. */
export const OPENED = "1970-01-01T00-00-00-000Z";

const REMOTE = "/srv/sst-transfer";
const HOOKS = "/var/tmp/sst-hooks";
const HOOKED_PROGRAMS = ["cat", "cp", "dd", "mkdir", "mv", "rm", "sha256sum", "stat"];

/** Where each tool keeps its backups on the Host. */
export const BACKUPS: Readonly<Record<PutTool, string>> = {
  ssh_put: "/home/example-user/.ssh-secrets-mcp-backups",
  ssh_put_sudo: "/var/backups/ssh-secrets-mcp",
};

/** The folder of the Host in which the files of this tool are: the Login user's, or one that only root can open. */
export const folderOf = (tool: Tool) => `${REMOTE}/${tool.endsWith("_sudo") ? "root" : "login-user"}`;

/** The SHA-256 of `contents`, in hex. */
export const sha256 = (contents: string | Uint8Array) => createHash("sha256").update(contents).digest("hex");

const PROGRAM_TEXT = `"$$ \${0##*/} $* <$(readlink /proc/$$/fd/0 2>/dev/null) >$(readlink /proc/$$/fd/1 2>/dev/null) by $(tr '\\0\\n' '  ' 2>/dev/null < /proc/$PPID/cmdline)"`;

const SHELL_LINE = `if [ -d ${HOOKS}/rules ]; then here="$$ shell $BASH_EXECUTION_STRING"; . ${HOOKS}/hook; fi`;

const HOOK_SCRIPT = `struck() { printf '%s .\\n' "$here" > "$rule/struck"; }
hold() { struck; while [ -d "$rule" ] && [ ! -e "$rule/released" ]; do sleep 0.05; done; }
for rule in ${HOOKS}/rules/*; do
  [ -f "$rule/pattern" ] || continue
  IFS= read -r pattern < "$rule/pattern"
  case $here in $pattern) ;; *) continue;; esac
  (set -C; : > "$rule/taken") 2>/dev/null || continue
  . "$rule/action"
done`;

const wrapperLine = (name: string) => `real=/usr/bin/${name}.real; if [ -d ${HOOKS}/rules ]; then here=${PROGRAM_TEXT}; . ${HOOKS}/hook; fi`;

const PROCESSES_OF_TRANSFERS = "[s]sh-secrets-mcp-(put|up)-|^/bin/sh /usr/bin/|^/usr/bin/[a-z0-9]+[.]real ";

const cleanUp = (docker: DockerSshd) => {
  docker.exec(
    `mv.real ${HOOKS} ${HOOKS}.old; pkill -KILL -f '${PROCESSES_OF_TRANSFERS}'; pkill -KILL -x "sleep|perl"; ` +
      `rm.real -rf ${HOOKS}.old ${REMOTE} ${Object.values(BACKUPS).join(" ")} /tmp/ssh-secrets-mcp-* /srv/app.conf`,
  );
};

const prepareHost = async (world: TransferWorld, docker: DockerSshd) => {
  world.context.onTestFinished(() => reloadSshd(docker, `rm -f ${SSHD_CONFIG}`));
  await reloadSshd(docker, `echo 'MaxSessions 100' > ${SSHD_CONFIG}`);
  recordCommands(world, docker);
  wrapPrograms(world, docker, Object.fromEntries(HOOKED_PROGRAMS.map((name) => [name, wrapperLine(name)])));
  world.context.onTestFinished(() => {
    cleanUp(docker);
  });
  docker.exec(
    `install -d -m 0777 ${HOOKS} ${HOOKS}/rules && printf '%s\\n' ${shQuote(HOOK_SCRIPT)} > ${HOOKS}/hook && ` +
      `install -d ${REMOTE} && install -d -o example-user ${folderOf("ssh_put")} && install -d -m 0700 ${folderOf("ssh_put_sudo")}`,
  );
  addToShellFile(world, docker, SHELL_LINE);
};

/** From now on, every command of the Login user on example-host-2 has this TMPDIR, a new folder. */
export const setTmpdir = (docker: DockerSshd, folder: string) => {
  docker.exec(`install -d -m 1777 ${folder} && echo 'export TMPDIR=${folder}' >> ${HOOKS}/hook`);
};

/** An MCP server with an open Connection to example-host-2, whose programs can be hooked. Once in a scenario. */
export const startTransfers = async (world: TransferWorld, options: ServerOptions): Promise<Server> => {
  world.clock = testClock();
  world.endTimeouts = useEndableTimeouts(world).end;
  const { server } = await startWithOwnPrograms(world, { clock: world.clock, ...options });
  world.server = server;
  world.docker = server.docker;
  world.remoteFiles = 0;
  await prepareHost(world, server.docker);
  world.watch = watchPrograms(world);
  await connected(server, HOST);
  takeCommands(server.docker);
  return server;
};

/** The file of the examples in `features/transfer.feature`. */
export const APP_CONF = "/srv/app.conf";

/** Close the Connection to example-host-2. */
export const closeConnection = async ({ server: { f } }: TransferWorld) => {
  expect(textOf(await f.callTool("ssh_close", { host: HOST }))).toBe(`Closed the Connection to '${HOST}'.`);
};

/** Set the clock of the MCP server to `time`, a UTC time as `2026-03-05T09:30:05.123Z`. */
export const setClock = ({ clock }: TransferWorld, time: string) =>
  Effect.runPromise(clock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(time))));

/** Close the Connection to example-host-2, and open one at `time`, a UTC time as `2026-03-05T09:30:05.123Z`. */
export const openConnectionAt = async (world: TransferWorld, time: string) => {
  await closeConnection(world);
  await setClock(world, time);
  await connected(world.server, HOST);
};

/** Where a hook strikes, and what it does then, in sh. */
export interface Step {
  /**
   * For the remote path of the call, a pattern of `case` for `<program> <arguments> <<stdin> ><stdout> by <the parent's
   * command line>`, or for `shell <the command that ssh sent>`.
   */
  readonly pattern: (remotePath: string) => string;
  readonly action: string;
}

/** Hold the program before it runs. */
export const HOLD = "hold";
/** Run the program, then hold it before it ends. */
export const HOLD_AFTER = `"$real" "$@"; status=$?; hold; exit $status`;

/** `rm -rf -- <path>` fails, and says so as the real one does. */
export const RM_FAILS = `echo "rm: cannot remove '$3': Operation not permitted" >&2; struck; exit 1`;

/** A step of a call. */
export const step = (pattern: Step["pattern"], action: string): Step => ({ pattern, action });

/** Steps of the script that writes the file, for both tools, in their order. */
export const STEPS = {
  beforeScript: step((path) => `shell *${path}*group.new*`, HOLD),
  workFolderMade: step((path) => `mkdir -- /tmp/ssh-secrets-mcp-put-* by *${path}*`, HOLD_AFTER),
  beforeRecord: step((path) => `mv -f -- /tmp/ssh-secrets-mcp-put-*/group.new * by *${path}*`, HOLD),
  beforeChecks: step((path) => `stat -c * by *${path}*`, HOLD),
  /** `ssh_put` only: its script gets the file on stdin. */
  uploading: step((path) => `cat * >/tmp/ssh-secrets-mcp-put-*/data by *${path}*`, HOLD),
  uploadChecked: step((path) => `sha256sum *</tmp/ssh-secrets-mcp-put-*/data * by *${path}*`, HOLD),
  backupCopied: step((path) => `cp -p -- ${path} *`, HOLD_AFTER),
  /** The shell emptied the file; nothing is written yet. */
  writing: step((path) => `cat -- /tmp/ssh-secrets-mcp-put-*/data * >${path} by *`, HOLD),
  written: step((path) => `sha256sum *<${path} *`, HOLD),
  temporaryBackupDeleted: step((path) => `rm -rf -- *${OPENED}-temporary-* by *${path}*`, HOLD_AFTER),
  lastLinePrinted: step((path) => `rm -rf -- */ssh-secrets-mcp-put-* by *${path}*`, HOLD),
  workFolderRemoved: step((path) => `rm -rf -- /tmp/ssh-secrets-mcp-put-* by *${path}*`, HOLD_AFTER),
} as const satisfies Readonly<Record<string, Step>>;

/** The upload step of `ssh_put_sudo`, for any remote path: the Host has the whole file, and checks it. */
export const UPLOAD_STEP = step(() => "sha256sum *</tmp/ssh-secrets-mcp-up-*/data *", HOLD);

/** The MCP server's own command that removes the upload folder fails. */
export const REMOVAL_FAILS = step(
  () => "shell *-c 'rm -rf -- *ssh-secrets-mcp-up-*",
  "echo 'rm: cannot remove it: Operation not permitted' >&2; struck; exit 1",
);

interface Hook {
  readonly struck: () => Promise<string>;
  readonly hasStruck: () => boolean;
  readonly release: () => void;
}

/** Hook the next program that comes to this step of a call for `remotePath`. */
export const hook = (docker: DockerSshd, { pattern, action }: Step, remotePath: string): Hook => {
  const line = `* ${pattern(remotePath)}`;
  const rule = docker
    .exec(
      `rule=$(mktemp -d ${HOOKS}/rules/XXXXXX) && chmod 0777 $rule && printf '%s\\n' ${shQuote(action)} > $rule/action && ` +
        `printf '%s\\n' ${shQuote(line)} > $rule/pattern && echo $rule`,
    )
    .trim();
  const read = () => docker.exec(`cat.real ${rule}/struck 2>/dev/null || true`);
  return {
    struck: async () => {
      let matched = "";
      await expect.poll(() => (matched = read()), { timeout: 20_000, message: `the step ${line}` }).toMatch(/ \.\n$/);
      return matched;
    },
    hasStruck: () => read() !== "",
    release: () => {
      docker.exec(`touch ${rule}/released`);
    },
  };
};

/** A file of the Host. */
export interface RemoteFile {
  readonly type: string;
  readonly owner: string;
  readonly mode: string;
  readonly inode: string;
  readonly contents: string;
}

/** The file of the Host at `path`, or `undefined` when nothing is there. A symlink is not followed. */
export const remoteFile = (docker: DockerSshd, path: string): RemoteFile | undefined => {
  const text = docker.exec(
    `if [ -e ${path} ] || [ -L ${path} ]; then stat.real -c '%F|%U:%G|%a|%i' -- ${path}; if [ -f ${path} ]; then cat.real -- ${path}; fi; fi`,
  );
  if (text === "") return undefined;
  const [about = "", ...contents] = text.split("\n");
  const [type = "", owner = "", mode = "", inode = ""] = about.split("|");
  return { type, owner, mode, inode, contents: contents.join("\n") };
};

/** When the file of the Host at `path` was last written and last changed in any way. */
export const timesOf = (docker: DockerSshd, path: string) => docker.exec(`if [ -e ${path} ]; then stat.real -c '%y %z' ${path}; fi`);

/** The backups on the Host of the file at `remotePath`, without the backup folder of the tool. */
export const backupsOf = (docker: DockerSshd, tool: PutTool, remotePath: string) =>
  docker
    .exec(`if [ -d ${BACKUPS[tool]} ]; then find ${BACKUPS[tool]} -type f; fi`)
    .split("\n")
    .filter((path) => path.endsWith(remotePath))
    .map((path) => path.slice(BACKUPS[tool].length + 1, -remotePath.length))
    .sort();

/** What the scripts of transfers left on the Host outside their backup folders: private folders in /tmp, and processes. */
export const leftOnTheHost = (docker: DockerSshd) =>
  docker
    .exec(`ls -A /tmp | grep '^ssh-secrets-mcp-'; ps -ww -eo pid=,user=,args= | grep -E '${PROCESSES_OF_TRANSFERS}' | cut -c1-200; true`)
    .split("\n")
    .filter(Boolean);

/** Wait until the scripts of transfers left nothing on the Host. */
export const expectNothingLeft = (docker: DockerSshd) => expect.poll(() => leftOnTheHost(docker), { timeout: 15_000 }).toEqual([]);

/** What a remote file is before a call: there, there and changed before by the same Connection, or not there. */
export type Kind = "existing" | "changed before" | "new";

/** An upload that a scenario makes. */
export interface Put {
  readonly tool: PutTool;
  readonly kind: Kind;
}

/** An upload whose remote file is made. */
export interface PreparedPut extends Put {
  readonly target: string;
  readonly before: RemoteFile | undefined;
  /** The first backup that this Connection already made of the file, as `backedUpFiles` gives it. */
  readonly firstBackup: ReadonlyArray<string>;
  readonly contents: string;
}

/** What an upload writes, and where. */
export type Uploaded = Pick<PreparedPut, "tool" | "target" | "contents">;

/** The owner, group and mode of an existing file that `preparePut` makes, as a result names them. */
export const OWNER_WORDS = {
  ssh_put: { user: "example-user", group: "sudo", mode: "0640" },
  ssh_put_sudo: { user: "www-data", group: "adm", mode: "0640" },
} as const satisfies Readonly<Record<PutTool, Readonly<Record<string, string>>>>;

/** Make a remote file as `preparePut` does. */
export const makeExisting = (docker: DockerSshd, tool: PutTool, target: string, contents: string) => {
  const { user, group, mode } = OWNER_WORDS[tool];
  docker.exec(`echo ${shQuote(contents)} > ${target} && chown ${user}:${group} ${target} && chmod ${mode} ${target}`);
};

const ownerKept = (tool: PutTool) => {
  const { user, group, mode } = OWNER_WORDS[tool];
  return `The file kept its owner ${user}, group ${group}, mode ${mode}.`;
};

/** What a result says of an existing file that `preparePut` made, when the upload made its first backup at `backup`. */
export const firstBackupText = (tool: PutTool, backup: string) => `Backup of the old file: ${backup}. ${ownerKept(tool)}`;

/** What a result says of an existing file that `preparePut` made, when an earlier upload made its first backup at `backup`. */
export const earlierBackupText = (tool: PutTool, backup: string) =>
  `The backup from before this Connection first changed the file stays in ${backup}. ${ownerKept(tool)}`;

/** The path on the Host of the first backup of a file on the Connection that `startTransfers` opened. */
export const firstBackupPath = ({ tool, target }: Pick<PreparedPut, "tool" | "target">) => `${BACKUPS[tool]}/${OPENED}${target}`;

/**
 * Every file at or below the paths `roots`: its path, type, owner, mode, inode, and the time when anything of it last changed.
 * So a backup that was written again differs, also with the same contents.
 */
export const backedUpFiles = (docker: DockerSshd, roots: ReadonlyArray<string>) =>
  roots.flatMap((root) =>
    docker
      .exec(`if [ -e ${root} ]; then find ${root} ! -type d -printf '%p %y %u:%g %m %i %C@\\n'; fi`)
      .split("\n")
      .filter(Boolean)
      .sort(),
  );

/** Upload `contents` to `target` on example-host-2. */
export const put = async ({ server: { f } }: TransferWorld, tool: PutTool, target: string, contents: string, signal: AbortSignal) => {
  const local = basename(target);
  await onLocal((fs) => fs.writeFileString(join(f.workDir, local), contents));
  return f.callTool(tool, { host: HOST, local_path: local, remote_path: target }, signal);
};

/** The signal of a call that is never aborted. */
export const NEVER_ABORTED = new AbortController().signal;

/** The result of an upload that worked; `ending` is about the file and its backup. */
export const uploadedText = ({ server: { f } }: TransferWorld, { tool, target, contents }: Uploaded, ending: string) =>
  `Uploaded ${join(f.workDir, basename(target))} to ${HOST}:${target} as ${tool === "ssh_put" ? "example-user" : "root through sudo"}.\n` +
  `Size: ${Buffer.byteLength(contents)} bytes. SHA-256: ${sha256(contents)} (checked on the Host).\n${ending}`;

/** An upload that must work. */
export const putWorks = async (world: TransferWorld, tool: PutTool, target: string, contents: string) => {
  const result = await put(world, tool, target, contents, NEVER_ABORTED);
  expect(result.isError ?? false, textOf(result)).toBe(false);
  expect(remoteFile(world.docker, target)?.contents).toBe(contents);
  return textOf(result);
};

/** Make the remote file of an upload, with a name of its own. */
export const preparePut = async (world: TransferWorld, { tool, kind }: Put): Promise<PreparedPut> => {
  const { docker } = world;
  world.remoteFiles += 1;
  const name = `app-${world.remoteFiles}.conf`;
  const target = `${folderOf(tool)}/${name}`;
  if (kind !== "new") makeExisting(docker, tool, target, `old ${name}`);
  if (kind === "changed before") await putWorks(world, tool, target, `changed ${name}\n`);
  const firstBackup = kind === "changed before" ? backedUpFiles(docker, [firstBackupPath({ tool, target })]) : [];
  return { tool, kind, target, before: remoteFile(docker, target), firstBackup, contents: `new ${name}\n` };
};

/** Make this upload while each of these steps goes wrong, and wait until each did. */
export const putWithFaults = async (world: TransferWorld, { tool, target, contents }: PreparedPut, faults: ReadonlyArray<Step>) => {
  const hooks = faults.map((fault) => hook(world.docker, fault, target));
  const result = await put(world, tool, target, contents, NEVER_ABORTED);
  for (const one of hooks) await one.struck();
  return result;
};

/** How an upload is stopped. */
export type How = "timeout" | "abort";

/** An upload to hold. */
export interface Hold extends Put {
  /** The step at which the script is held. */
  readonly at: Step;
  /** Other steps to hook for the call. */
  readonly faults: ReadonlyArray<Step>;
}

/** An upload to stop while it is held. Each of its `faults` must strike before undoing ends. */
export interface Stop extends Hold {
  readonly how: How;
}

/** An upload whose script is held on the Host. */
export interface HeldPut extends PreparedPut, Hold {
  /** The random part of the names that the call uses on the Host. */
  readonly id: string;
  /** The process id of the held program on the Host. */
  readonly pid: number;
  readonly hook: Hook;
}

/** An upload that runs while its script is held. */
export interface HeldCall extends HeldPut {
  readonly call: Promise<CallToolResult>;
  readonly controller: AbortController;
  readonly faulted: ReadonlyArray<Hook>;
}

/** What to do while an upload is held, before it is stopped. */
export type WhileHeld = (put: HeldPut & Stop) => Promise<void> | void;

/** An upload that timed out or was aborted while its script was held. */
export interface StoppedPut extends HeldPut, Stop {
  readonly name: string;
  readonly after: RemoteFile | undefined;
  /** The text of the error after a timeout; an aborted call has none. */
  readonly error: string | undefined;
}

/** The private work folder of the script that writes the file. */
export const workFolderOf = ({ id }: Pick<HeldPut, "id">) => `/tmp/ssh-secrets-mcp-put-${id}`;

/** Whether these are the arguments of the local ssh client that writes `target` on the Host. */
export const isWriteOf = (target: string) => (args: ReadonlyArray<string>) => {
  const command = String(args.at(-1));
  return command.includes("group.new") && command.includes(target);
};

/** Whether these are the arguments of the local ssh client that undoes the write of `target`. */
export const isUndoOf = (target: string) => (args: ReadonlyArray<string>) => {
  const command = String(args.at(-1));
  return command.includes("not_undone") && command.includes(target);
};

const startedNothing = ({ stderr }: Started) => stderr().includes("mux_client_request_session: send fds failed");

/** The random part of the names of a call, from a text that names its work folder. */
export const randomPartIn = (text: string) => {
  const found = /ssh-secrets-mcp-put-([0-9a-f]{16})/.exec(text)?.[1];
  if (found === undefined) throw new Error(`no work folder is named in: ${text}`);
  return found;
};

/** The random part of the names that the call which writes `target` uses on the Host, from its last command. */
export const idOf = ({ watch }: TransferWorld, target: string) => {
  const commands = watch.started.filter(({ args }) => isWriteOf(target)(args)).map(({ args }) => String(args.at(-1)));
  return randomPartIn(String(commands.at(-1)));
};

/** The lines on the MCP server's stderr that name `target`. */
export const warningsOf = ({ server: { f } }: TransferWorld, target: string) => f.warnings.filter((line) => line.includes(target));

const untilUndoEnded = async (world: TransferWorld, target: string) => {
  const undoing = () => world.watch.started.filter((client) => isUndoOf(target)(client.args) && !startedNothing(client));
  const ended = () => warningsOf(world, target).length > 0 || undoing().some((client) => client.ended());
  await expect.poll(ended, { timeout: 20_000, message: `undoing for ${target} ended` }).toBe(true);
};

const WARNS_WITHIN_MS = 1000;

const errorAfter = async (world: TransferWorld, { how, target }: PreparedPut & Stop, call: Promise<CallToolResult>) => {
  if (how === "abort") {
    await expect(call).rejects.toThrow();
    await untilUndoEnded(world, target);
    if (warningsOf(world, target).length === 0) await Effect.runPromise(Effect.sleep(WARNS_WITHIN_MS));
    return undefined;
  }
  const result = await call;
  expect(result.isError, textOf(result)).toBe(true);
  await untilUndoEnded(world, target);
  return textOf(result);
};

/** Start each of these uploads, whose remote files are made, and wait until its script is held at its step. */
export const holdPrepared = async <H extends Hold & PreparedPut>(
  world: TransferWorld,
  prepared: ReadonlyArray<H>,
): Promise<ReadonlyArray<H & HeldCall>> => {
  const { docker } = world;
  const hooked = prepared.map((one) => ({
    one,
    faulted: one.faults.map((fault) => hook(docker, fault, one.target)),
    holding: hook(docker, one.at, one.target),
  }));
  const calls = hooked.map(({ one, faulted, holding }) => {
    const controller = new AbortController();
    const call = put(world, one.tool, one.target, one.contents, controller.signal);
    call.catch(() => undefined);
    return { one, holding, running: { faulted, call, controller } };
  });
  const held: (H & HeldCall)[] = [];
  for (const { one, holding, running } of calls) {
    const line = await holding.struck();
    held.push({ ...one, ...running, id: randomPartIn(line), pid: Number.parseInt(line, 10), hook: holding });
  }
  return held;
};

/** Make the remote file of each of these uploads, start it, and wait until its script is held at its step. */
export const holdPuts = async <H extends Hold>(world: TransferWorld, holds: ReadonlyArray<H>) => {
  const prepared: (H & PreparedPut)[] = [];
  for (const hold of holds) prepared.push({ ...hold, ...(await preparePut(world, hold)) });
  return holdPrepared(world, prepared);
};

/**
 * Hold the script of each upload at its step, run `whileHeld` for it, then stop it: first abort the ones to abort, then let
 * the time of the others run out. Returns them in that order.
 * Each script is held until the scenario ends, unless undoing kills it, or its hook is released.
 */
export const stopPuts = async (world: TransferWorld, stops: ReadonlyArray<Stop>, whileHeld: WhileHeld): Promise<ReadonlyArray<StoppedPut>> => {
  const held = await holdPuts(world, stops);
  for (const one of held) await whileHeld(one);
  const stopped = (how: How) =>
    held.filter((one) => one.how === how).map(async (one) => {
      const error = await errorAfter(world, one, one.call);
      for (const fault of one.faulted) await fault.struck();
      return { ...one, name: `${one.tool}, ${one.kind}, ${one.how}`, error, after: remoteFile(world.docker, one.target) };
    });
  for (const { how, controller } of held) if (how === "abort") controller.abort();
  const aborted = await Promise.all(stopped("abort"));
  runOutOfTime(world, held.length - aborted.length);
  return [...aborted, ...(await Promise.all(stopped("timeout")))];
};

/** Each of these kinds of upload, for both tools, stopped at this step. */
export const eachStop = (how: How, kinds: ReadonlyArray<Kind>, at: Step, faults: ReadonlyArray<Step>): ReadonlyArray<Stop> =>
  PUT_TOOLS.flatMap((tool) => kinds.map((kind) => ({ tool, kind, how, at, faults })));

/** `text` of a scenario with `values` in place of its `<placeholders>`. */
export const filledIn = (text: string, values: Readonly<Record<string, string>>) =>
  text.replace(/<([A-Za-z0-9 ]+)>/g, (_, name: string) => String(values[name]));

/** Whether the tool uploads. */
export const isPut = (tool: Tool): tool is PutTool => tool === "ssh_put" || tool === "ssh_put_sudo";

/** Write a local file, and its folder. */
export const writeLocal = (path: string, contents: string) =>
  onLocal((fs) => Effect.andThen(fs.makeDirectory(dirname(path), { recursive: true }), fs.writeFileString(path, contents)));

/** The contents of a local file. */
export const readLocal = (path: string) => onLocal((fs) => fs.readFileString(path));

/** Transfer between `local` and `remote`; a download may replace the local file. */
export const transfer = (f: Fixture, tool: Tool, local: string, remote: string) => {
  const args = { host: HOST, local_path: local, remote_path: remote };
  return f.callTool(tool, isPut(tool) ? args : { ...args, overwrite: true });
};

/** The call failed with exactly this text. */
export const expectRefused = (result: CallToolResult, name: string, text: string) => {
  expect(result.isError, name).toBe(true);
  expect(textOf(result), name).toBe(text);
};

/** The call did not fail. */
export const worked = (result: CallToolResult, name: string) => {
  expect(result.isError ?? false, `${name}: ${textOf(result)}`).toBe(false);
};

/** A transfer of a small file with each tool, through the local path that `localPath` gives for the tool, must work. Returns the results. */
export const expectEachWorks = async (world: TransferWorld, localPath: (tool: Tool) => string): Promise<ReadonlyArray<Tried>> => {
  const { f } = world.server;
  const results: Tried[] = [];
  for (const tool of TOOLS) {
    const [remote, local, contents] = [`${folderOf(tool)}/works-${tool}`, localPath(tool), `contents of ${tool}\n`];
    if (isPut(tool)) await writeLocal(join(f.workDir, local), contents);
    else world.docker.exec(`printf '%s\\n' 'contents of ${tool}' > ${remote}`);
    const result = await transfer(f, tool, local, remote);
    worked(result, tool);
    results.push({ name: tool, result });
    expect(remoteFile(world.docker, remote)?.contents, tool).toBe(contents);
    expect(await readLocal(join(f.workDir, local)), tool).toBe(contents);
  }
  return results;
};
