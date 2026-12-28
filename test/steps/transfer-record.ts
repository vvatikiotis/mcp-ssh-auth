/**
 * Step definitions of `features/transfer.feature`: the first step of the script that writes the file, which creates its work
 * folder and records its process group from `/proc`. The Host is example-host-2, the Docker sshd, with the real script.
 *
 * Docker lets nothing be mounted over `/proc`. So where the script must not read it, sshd puts example-user in a jail
 * (`ChrootDirectory`), a copy of the Host whose `/proc` is an ordinary folder; `mkdir`, the script's first program, then
 * writes there what a scenario wants the script to read: `line <pid> <group> <start time>` prints a `/proc/<pid>/stat`, `$g`
 * is the group of the script, and `$PPID` is its process id.
 *
 * While the file FIRST_LINE exists, sudo runs the line of sh in it before its command.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { shQuote } from "../../src/shell.ts";
import type { DockerSshd } from "../docker-sshd.ts";
import { textOf } from "../fixture.ts";
import { HOST } from "./connect-hosts.ts";
import { reloadSshd, SSHD_CONFIG } from "./connect-login.ts";
import { connected } from "./example-hosts.ts";
import { wrapPrograms } from "./sudo.ts";
import {
  BACKUPS,
  backupsOf,
  expectNothingLeft,
  eachStop,
  filledIn,
  folderOf,
  hook,
  idOf,
  preparePut,
  PUT_TOOLS,
  type PutTool,
  put,
  type RemoteFile,
  remoteFile,
  startTransfers,
  step,
  STEPS,
  stopPuts,
  type TransferWorld,
  workFolderOf,
} from "./transfer-calls.ts";
import { groupOf, isRunning, processesIn, startOf } from "./transfer-undo.ts";

interface FailedPut {
  readonly name: string;
  readonly tool: PutTool;
  readonly target: string;
  readonly id: string;
  readonly result: CallToolResult;
  readonly before: RemoteFile | undefined;
  readonly after: RemoteFile | undefined;
  readonly backups: ReadonlyArray<string>;
}

interface World extends TransferWorld {
  failedPuts: ReadonlyArray<FailedPut>;
  tryBadLeaders: () => Promise<ReadonlyArray<FailedPut>>;
}

interface Refusal {
  readonly name: string;
  readonly tools: ReadonlyArray<PutTool>;
  readonly path: string;
  readonly make: string;
  readonly mode?: string;
  readonly owner?: string;
  readonly text: (tool: PutTool, folder: string) => string;
}

const LOGIN_USER_ONLY: ReadonlyArray<PutTool> = ["ssh_put"];

const REFUSALS: ReadonlyArray<Refusal> = [
  {
    name: "a symlink",
    tools: PUT_TOOLS,
    path: "link",
    make: "echo old > real && ln -s real link",
    text: (_, folder) => `REFUSED: ${folder}/link is a symlink to ${folder}/real. Give the real path.`,
  },
  {
    name: "a directory",
    tools: PUT_TOOLS,
    path: "directory",
    make: "mkdir directory",
    text: (_, folder) => `${folder}/directory is a directory. File transfers copy single files only: pack a folder into an archive with ssh_run and tar.`,
  },
  {
    name: "a missing folder",
    tools: PUT_TOOLS,
    path: "missing/file",
    make: "true",
    text: (tool, folder) =>
      `The remote folder ${folder}/missing does not exist; ${tool} does not create folders. Create it first (mkdir -p, with ssh_run or ssh_run_sudo).`,
  },
  {
    name: "a FIFO",
    tools: PUT_TOOLS,
    path: "fifo",
    make: "mkfifo fifo",
    text: (_, folder) => `REFUSED: ${folder}/fifo is not a regular file (a FIFO, device or socket).`,
  },
  {
    name: "an existing file, with mode",
    tools: PUT_TOOLS,
    path: "existing",
    make: "echo old > existing && chown example-user:adm existing && chmod 0640 existing",
    mode: "0600",
    text: (_, folder) =>
      `REFUSED: ${folder}/existing exists (owner example-user, group adm, mode 0640). mode is only for a new file: an existing file keeps its owner, group and mode. Nothing was written; leave out mode to overwrite it.`,
  },
  {
    name: "an existing file, with owner",
    tools: ["ssh_put_sudo"],
    path: "owned",
    make: "echo old > owned && chown example-user:adm owned && chmod 0640 owned",
    owner: "www-data",
    text: (_, folder) =>
      `REFUSED: ${folder}/owned exists (owner example-user, group adm, mode 0640). owner is only for a new file: an existing file keeps its owner, group and mode. Nothing was written; leave out owner to overwrite it.`,
  },
  {
    name: "a file whose mode the write would lose",
    tools: LOGIN_USER_ONLY,
    path: "setuid",
    make: "echo old > setuid && chown www-data:www-data setuid && chmod 4777 setuid",
    text: (_, folder) =>
      `${folder}/setuid (owner www-data, group www-data, mode 4777) would lose its mode when the Login user example-user writes it. ssh_put_sudo writes through sudo.`,
  },
  {
    name: "a closed folder",
    tools: LOGIN_USER_ONLY,
    path: "closed/file",
    make: "install -d -m 0700 -o root closed",
    text: (_, folder) =>
      `The Login user example-user cannot open the folder ${folder}/closed, so it is not known if ${folder}/closed/file exists. ssh_put_sudo writes through sudo.`,
  },
  {
    name: "a file that is not writable",
    tools: LOGIN_USER_ONLY,
    path: "root-file",
    make: "install -m 0644 /dev/null root-file",
    text: (_, folder) =>
      `${folder}/root-file (owner root, group root, mode 0644) is not writable by the Login user example-user. ssh_put_sudo writes through sudo.`,
  },
  {
    name: "a folder that is not writable",
    tools: LOGIN_USER_ONLY,
    path: "root-folder/file",
    make: "install -d -m 0755 -o root root-folder",
    text: (_, folder) => `The Login user example-user cannot create files in ${folder}/root-folder. ssh_put_sudo writes through sudo.`,
  },
];

const makeRefused = (docker: DockerSshd) => {
  for (const tool of PUT_TOOLS) {
    docker.exec(`cd ${folderOf(tool)} && ${REFUSALS.map(({ make }) => make).join(" && ")}`);
  }
};

const callOf = async ({ server: { f } }: TransferWorld, { path, mode, owner }: Pick<Refusal, "path" | "mode" | "owner">, tool: PutTool) =>
  f.callTool(tool, {
    host: HOST,
    local_path: "refused",
    remote_path: `${folderOf(tool)}/${path}`,
    ...(mode === undefined ? {} : { mode }),
    ...(owner === undefined ? {} : { owner }),
  });

const expectEachRefused = async (world: TransferWorld, what: string, text: (refusal: Refusal, tool: PutTool) => string) => {
  const cases = REFUSALS.flatMap((refusal) => refusal.tools.map((tool) => ({ refusal, tool })));
  const results = await Promise.all(cases.map(async (one) => ({ ...one, result: await callOf(world, one.refusal, one.tool) })));
  expect(results).toHaveLength(15);
  for (const { refusal, tool, result } of results) {
    expect(result.isError, `${tool}, ${refusal.name}`).toBe(true);
    const target = `${folderOf(tool)}/${refusal.path}`;
    expect(textOf(result), `${tool}, ${refusal.name}, ${what}`).toBe(`${tool} to ${HOST}:${target} failed: ${text(refusal, tool)}`);
  }
};

const usualText = ({ text }: Refusal, tool: PutTool) => text(tool, folderOf(tool));

/** Make a remote path for each check of the script, which refuses it. */
export const makeRefusedPaths = async (world: TransferWorld) => {
  makeRefused(world.docker);
  await putLocal(world);
};

/** Each check of the remote path gives its own error, also when `what` is wrong on the Host. */
export const expectUsualRefusals = (world: TransferWorld, what: string) => expectEachRefused(world, what, usualText);

const connectAgain = async ({ server }: TransferWorld) => {
  await server.f.callTool("ssh_close", { host: HOST });
  await connected(server, HOST);
};

const JAIL = "/srv/jail";

/** Let sshd put example-user in a jail, a copy of the Host as it is now, whose /proc is an empty folder, and connect again. */
export const enterJail = async (world: TransferWorld) => {
  const { docker } = world;
  world.context.onTestFinished(() => {
    docker.exec(`rm.real -rf ${JAIL}`);
  });
  docker.exec(
    `install -d -m 0755 ${JAIL} && cd / && cp -a bin sbin lib* usr etc home root ${JAIL}/ && ` +
      `mkdir -p ${JAIL}/dev ${JAIL}/run ${JAIL}/var/backups ${JAIL}/srv && cp -a /srv/sst-transfer ${JAIL}/srv/ && ` +
      `install -d -m 0777 ${JAIL}/proc ${JAIL}/var/tmp/sst-connect/commands && install -d -m 1777 ${JAIL}/tmp && mknod -m 0666 ${JAIL}/dev/null c 1 3`,
  );
  const jail = `Match User example-user\\n  ChrootDirectory ${JAIL}\\n`;
  await reloadSshd(docker, `printf 'MaxSessions 100\\n${jail}' > ${SSHD_CONFIG}`);
  await connectAgain(world);
};

/** Let sshd put example-user in no jail, and connect again. */
export const leaveJail = async (world: TransferWorld) => {
  await reloadSshd(world.docker, `echo 'MaxSessions 100' > ${SSHD_CONFIG}`);
  await connectAgain(world);
};

/** The error, up to the remote path, of a script that cannot read its process group from /proc. */
export const PROC_ERROR = (tool: string) =>
  `Cannot read the process group of the script on the Host from /proc, which ${tool} needs to stop the script after a timeout; `;

Given("the Host's script of `ssh_put` or `ssh_put_sudo` starts", async (world: World) => {
  await startTransfers(world, {});
  await makeRefusedPaths(world);
});

const putLocal = async (world: TransferWorld) => {
  const target = `${folderOf("ssh_put")}/refused`;
  const result = await put(world, "ssh_put", target, "refused\n", new AbortController().signal);
  expect(result.isError ?? false, textOf(result)).toBe(false);
};

Then(
  "it creates its private work folder and records its process group as its first step, before the checks of the remote path, so undoing can stop it at any point",
  async (world: World) => {
    const { docker } = world;
    const scripts: { readonly name: string; readonly pids: ReadonlyArray<number> }[] = [];
    const stops = [STEPS.beforeChecks, STEPS.uploadChecked, STEPS.backupCopied, STEPS.written].flatMap((at) => eachStop("abort", ["existing"], at, []));
    const stopped = await stopPuts(world, stops, (held) => {
      const group = groupOf(docker, held.pid);
      expect(docker.exec(`stat.real -c '%F %a' ${workFolderOf(held)}`)).toBe("directory 700\n");
      expect(docker.exec(`cat.real ${workFolderOf(held)}/group`)).toBe(`${group} ${startOf(docker, group)}\n`);
      scripts.push({ name: held.tool, pids: processesIn(docker, group).map(({ pid }) => pid) });
    });
    for (const one of stopped) expect(one.after, one.name).toEqual(one.before);
    for (const { name, pids } of scripts) {
      expect(pids.length, name).toBeGreaterThan(0);
      for (const pid of pids) expect(isRunning(docker, pid), name).toBe(false);
    }
    await expectNothingLeft(docker);
  },
);

const makesNoFolder = step(STEPS.workFolderMade.pattern, "struck; exit 1");

Then(
  /^so "(Cannot create the private temporary folder )<work folder>( on the Host\.)" and the `\/proc` error of `id-transfer-proc-unreadable` come before the error on `stat`, and before every refusal of the remote path$/,
  async (world: World, before: string, after: string) => {
    const { docker } = world;
    docker.exec("cp -p /usr/bin/stat /usr/bin/stat.hooked");
    world.context.onTestFinished(() => {
      docker.exec("rm.real -f /usr/bin/stat.hooked");
    });
    docker.exec("printf '#!/bin/sh\\nexit 1\\n' > /usr/bin/stat");
    await expectEachRefused(world, "stat is broken", (refusal, tool) => {
      const target = `${folderOf(tool)}/${refusal.path}`;
      return `Cannot read the owner, group and mode of files on the Host: its stat takes neither -c (GNU) nor -f (BSD). ${target} was not changed.`;
    });
    const faults = REFUSALS.flatMap(({ path, tools }) => tools.map((tool) => hook(docker, makesNoFolder, `${folderOf(tool)}/${path}`)));
    await expectEachRefused(world, "the work folder cannot be made", ({ path }, tool) => {
      return `${before}/tmp/ssh-secrets-mcp-put-${idOf(world, `${folderOf(tool)}/${path}'`)}${after}`;
    });
    for (const fault of faults) await fault.struck();
    await enterJail(world);
    await expectEachRefused(world, "/proc is unreadable", ({ path }, tool) => `${PROC_ERROR(tool)}${folderOf(tool)}/${path} was not changed.`);
    await leaveJail(world);
    docker.exec("mv.real -f /usr/bin/stat.hooked /usr/bin/stat");
  },
);

Then("the texts of those refusals do not change, and the script still removes its work folder after them", async (world: World) => {
  await expectEachRefused(world, "nothing is broken", usualText);
  await expectNothingLeft(world.docker);
});

const FIRST_LINE = "/run/sst-sudo-first-line";

const RUNS_FIRST_LINE = `if [ -e ${FIRST_LINE} ]; then n=$#; i=0; for a; do i=$((i + 1)); if [ $i -eq $n ]; then set -- "$@" "$(cat.real ${FIRST_LINE}); $a"; else set -- "$@" "$a"; fi; done; shift $n; fi`;

/** Wrap sudo until the scenario ends. The function that it returns gives the line of sh that sudo runs before its command from then on. */
export const hookSudo = (world: TransferWorld) => {
  const { docker } = world;
  world.context.onTestFinished(() => {
    docker.exec(`rm.real -f ${FIRST_LINE}`);
  });
  wrapPrograms(world, docker, { sudo: RUNS_FIRST_LINE });
  return (line: string) => {
    docker.exec(`printf '%s\\n' ${shQuote(line)} > ${FIRST_LINE}`);
  };
};

Then(/^through sudo, the `SUDO_UID`\/`SUDO_GID` and `\/usr\/sbin\/chroot` errors still come after the checks of the remote path$/, async (world: World) => {
  const { docker } = world;
  world.context.onTestFinished(() => {
    docker.exec("if [ -e /usr/sbin/chroot.away ]; then mv /usr/sbin/chroot.away /usr/sbin/chroot; fi");
  });
  const sudoFirstRuns = hookSudo(world);
  const expectError = async (text: string) => {
    await expectEachRefused(world, text, usualText);
    const { target, contents, before } = await preparePut(world, { tool: "ssh_put_sudo", kind: "existing" });
    const result = await put(world, "ssh_put_sudo", target, contents, new AbortController().signal);
    expect(textOf(result)).toBe(`ssh_put_sudo to ${HOST}:${target} failed: ${text}; ${target} was not changed.`);
    expect(remoteFile(docker, target)).toEqual(before);
    expect(backupsOf(docker, "ssh_put_sudo", target)).toEqual([]);
  };
  docker.exec("mv /usr/sbin/chroot /usr/sbin/chroot.away");
  await expectError("The Host has no /usr/sbin/chroot (GNU coreutils), which ssh_put_sudo needs to read the upload as the Login user");
  for (const name of ["SUDO_UID", "SUDO_GID"]) {
    sudoFirstRuns(`unset ${name}`);
    await expectError(
      "Cannot tell which user ran sudo on the Host (SUDO_UID or SUDO_GID is not set), and ssh_put_sudo reads the upload as that user",
    );
  }
  await expectNothingLeft(docker);
});

const failedPut = async (world: World, name: string, tool: PutTool, root: string): Promise<FailedPut> => {
  const { docker } = world;
  const { target, contents } = await preparePut(world, { tool, kind: "existing" });
  if (root !== "") docker.exec(`cp -a ${target} ${root}${target}`);
  const before = remoteFile(docker, `${root}${target}`);
  const result = await put(world, tool, target, contents, new AbortController().signal);
  const backups = root === "" ? backupsOf(docker, tool, target) : jailBackups(docker, tool, target);
  return { name: `${tool}, ${name}`, tool, target, id: idOf(world, target), result, before, after: remoteFile(docker, `${root}${target}`), backups };
};

const jailBackups = (docker: DockerSshd, tool: PutTool, target: string) =>
  docker.exec(`find ${JAIL}${BACKUPS[tool]} -path '*${target}' 2>/dev/null; true`).split("\n").filter(Boolean);

Given("the Host's script of `ssh_put` or `ssh_put_sudo` cannot write the record into its work folder", async (world: World) => {
  const { docker } = await startTransfers(world, {});
  const failed: FailedPut[] = [];
  for (const tool of PUT_TOOLS) {
    const target = `${folderOf(tool)}/app-${world.remoteFiles + 1}.conf`;
    const inTheWay = hook(docker, step(STEPS.workFolderMade.pattern, RECORD_IS_A_FOLDER), target);
    failed.push(await failedPut(world, "a folder is in the way of the record", tool, ""));
    await inTheWay.struck();
  }
  world.failedPuts = failed;
  await expectNothingLeft(docker);
});

const RECORD_IS_A_FOLDER = `"$real" "$@" && "$real" "$2/group.new"; status=$?; struck; exit $status`;

Then(/^it fails before any write with "(<tool> to <host>:<path> failed: [^"]+)"$/, ({ failedPuts }: World, text: string) => {
  expect(failedPuts.length).toBeGreaterThanOrEqual(PUT_TOOLS.length);
  expectFailedBeforeAnyWrite(failedPuts, text);
});

const expectFailedBeforeAnyWrite = (failedPuts: ReadonlyArray<FailedPut>, text: string) => {
  for (const { name, tool, target, id, result, before, after, backups } of failedPuts) {
    expect(before, name).toBeDefined();
    expect(after, name).toEqual(before);
    expect(backups, name).toEqual([]);
    expect(result.isError, name).toBe(true);
    const values = { tool, host: HOST, path: target, "work folder": workFolderOf({ id }) };
    expect(textOf(result), name).toBe(filledIn(text, values));
  }
};

const PROC_FILES = `g=$(perl -e 'print getpgrp($ARGV[0])' "$PPID")
line() { echo "$1 (sh) S 1 $2 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 $3 0 0"; }
stat_of() { /usr/bin/mkdir.real -p "/proc/$1"; cat.real > "/proc/$1/stat"; }`;

const readInProc = (docker: DockerSshd, lines: string) => {
  docker.exec(`rm.real -rf ${JAIL}/proc/* && printf '%s\\n' ${shQuote(`${PROC_FILES}\n${lines}`)} > ${JAIL}/proc/files`);
};

const FILLS_PROC = `#!/bin/sh
/usr/bin/mkdir.real "$@"; status=$?
case "$*" in *ssh-secrets-mcp-put-*) . /proc/files;; esac
exit $status`;

const OTHER_GROUP = "line $PPID 999999 555 | stat_of $PPID";

const UNREADABLE = [
  { name: "the script's own /proc file is missing", lines: ":" },
  { name: "the script's own process group is no number", lines: "line $PPID x 555 | stat_of $PPID" },
  { name: "the script's own /proc file is cut", lines: `echo "$PPID (sh) S 1 $g" | stat_of $PPID` },
];

const BAD_LEADERS = [
  { name: "the /proc file of the leader is missing", lines: OTHER_GROUP },
  { name: "the /proc file of the leader is cut", lines: `${OTHER_GROUP}; echo "999999 (sh) S 1 999999 1" | stat_of 999999` },
  { name: "the start time of the leader is no number", lines: `${OTHER_GROUP}; line 999999 999999 x | stat_of 999999` },
  { name: "process group 0", lines: "line $PPID 0 555 | stat_of $PPID; line 0 0 555 | stat_of 0" },
  { name: "process group 1", lines: "line $PPID 1 555 | stat_of $PPID; line 1 1 555 | stat_of 1" },
];

const eachInJail = async (world: World, files: ReadonlyArray<{ readonly name: string; readonly lines: string }>) => {
  const failed: FailedPut[] = [];
  for (const { name, lines } of files) {
    readInProc(world.docker, lines);
    for (const tool of PUT_TOOLS) failed.push(await failedPut(world, name, tool, JAIL));
  }
  return failed;
};

Given(/^the Host's script of `ssh_put` or `ssh_put_sudo` cannot read its process group from `\/proc`$/, async (world: World) => {
  const { docker } = await startTransfers(world, {});
  await enterJail(world);
  docker.exec(`printf '%s\\n' ${shQuote(FILLS_PROC)} > ${JAIL}/usr/bin/mkdir`);
  const readable = await eachInJail(world, [{ name: "a readable /proc", lines: "line $PPID $g 555 | stat_of $PPID; line $g $g 555 | stat_of $g" }]);
  for (const { name, result, before, after } of readable) {
    expect(result.isError ?? false, `${name}: ${textOf(result)}`).toBe(false);
    expect(after?.contents, name).not.toBe(before?.contents);
  }
  world.failedPuts = await eachInJail(world, UNREADABLE);
  world.tryBadLeaders = () => eachInJail(world, BAD_LEADERS);
});

Then(
  "the same error covers a start time of the group's leader that cannot be read, and a process group below 2",
  async (world: World) => {
    const failed = await world.tryBadLeaders();
    expect(failed).toHaveLength(BAD_LEADERS.length * PUT_TOOLS.length);
    expectFailedBeforeAnyWrite(failed, `<tool> to <host>:<path> failed: ${PROC_ERROR("<tool>")}<path> was not changed.`);
    expect(world.docker.exec(`ls ${JAIL}/tmp`)).toBe("");
  },
);
