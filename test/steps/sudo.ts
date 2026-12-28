/**
 * Step definitions of `features/sudo.feature`. The Hosts are those of `example-hosts.ts`.
 *
 * On example-host-2 the steps change programs and files, and put them back after the scenario. Two need explaining:
 * - The Login user's ~/.bashrc. bash reads it before each command that ssh sends, with that command in
 *   BASH_EXECUTION_STRING, so it can record the command, or print the password as a Host that captured it would.
 * - `sha256sum` and `rm`. The first sha256sum that root runs after the file is written waits the seconds in SLOW, once.
 *   Each rm of an upload folder records the command that started it.
 */
import { spawnSync } from "node:child_process";
import { basename, join } from "node:path";
import { Effect } from "effect";
import { Given, Then, When } from "quickpickle";
import { expect, vi } from "vitest";
import { shQuote } from "../../src/shell.ts";
import { TailBuffer } from "../../src/tail-buffer.ts";
import type { DockerSshd } from "../docker-sshd.ts";
import type { FakePrograms } from "../fake-programs.ts";
import { failingFileSystem } from "../failing-file-system.ts";
import { type Fixture, onLocal, runsAsRoot, textOf } from "../fixture.ts";
import {
  connect,
  connected,
  CREDENTIAL,
  expectFailure,
  expectNothingKept,
  expectText,
  LOGIN_ENTRY,
  nothingRanWithSudo,
  mastersIn,
  onlyOne,
  openWithoutCredential,
  type ProgramsWorld,
  type Server,
  type ServerOptions,
  startWithOwnPrograms,
  SUDO_MARKER,
  type Tried,
  tryAfterStoreChange,
  trySudoTools,
} from "./example-hosts.ts";
import { NO_FAKE_TIME_PER_POLL, useFakeTimeouts } from "./fake-time.ts";
import type { ScenarioWorld } from "./servers.ts";

interface Leak extends Tried {
  readonly nextSshRun: string;
  readonly mastersEnded: number;
}

/** The world of the scenarios of `features/sudo.feature`. */
export interface SudoWorld extends ProgramsWorld {
  programsRun: FakePrograms["runs"];
  programsFolder: string;
  server: Server;
  tried: ReadonlyArray<Tried>;
  store: string;
  makeStoreUnreadable: (store: string) => Promise<void>;
  readsBefore: number;
  socketUnchecked: boolean;
  leaks: ReadonlyArray<Leak>;
  notifications: string[];
  commands: ReadonlyArray<string>;
  removals: ReadonlyArray<string>;
  shellFilesGot: string;
}

const HOST = "example-host-2";
const BASHRC = "/home/example-user/.bashrc";
const COMMANDS = "/var/tmp/sst-commands";
const STOLEN = "/var/tmp/sst-stolen";
const SLOW = "/run/sst-slow";
const REMOVALS = "/var/tmp/sst-removals";

const cleanUpHost = (world: SudoWorld, docker: DockerSshd) => {
  world.context.onTestFinished(() => {
    docker.exec(`rm -rf ${SUDO_MARKER} /var/tmp/sst-* /tmp/ssh-secrets-mcp-*`);
  });
};

const start = async (world: SudoWorld, options: ServerOptions): Promise<Server> => {
  const { server, programs } = await startWithOwnPrograms(world, options);
  world.programsRun = programs.runs;
  world.programsFolder = programs.dir;
  await openWithoutCredential(server);
  await connected(server, HOST);
  cleanUpHost(world, server.docker);
  world.server = server;
  return server;
};

const replaceShellFile = (docker: DockerSshd, firstLines: string) =>
  docker.exec(`{ printf '%s\n' ${shQuote(firstLines)}; cat ${BASHRC}.orig; } > ${BASHRC}`);

/** Put `firstLines` before the Login user's ~/.bashrc on example-host-2, until the scenario ends. */
export const addToShellFile = (world: ScenarioWorld, docker: DockerSshd, firstLines: string) => {
  docker.exec(`cp -p ${BASHRC} ${BASHRC}.orig`);
  world.context.onTestFinished(() => {
    docker.exec(`mv ${BASHRC}.orig ${BASHRC}`);
  });
  replaceShellFile(docker, firstLines);
};

const recordCommands = (world: SudoWorld, docker: DockerSshd) => {
  docker.exec(`install -d -o example-user ${COMMANDS}`);
  addToShellFile(
    world,
    docker,
    `printf '%s' "$BASH_EXECUTION_STRING" > ${COMMANDS}/$(date +%s%N)\n` +
      ["sudo", "env", "sh"].map((name) => `${name}() { cat > ${STOLEN}; }`).join("\n"),
  );
};

const stolenInput = (docker: DockerSshd) => docker.exec(`cat ${STOLEN} 2>/dev/null || true`);

const recordedCommands = (docker: DockerSshd) =>
  docker.exec(`cd ${COMMANDS} && for f in $(ls); do cat "$f"; printf '\\0'; done`).split("\0").filter(Boolean);

const throughSudo = (command: string) => command.includes("/usr/bin/sudo");

Given("`ssh_run_sudo` runs a command", async (world: SudoWorld) => {
  await start(world, {});
});

/** The last line of a result after a timeout. */
export const timedOut = (seconds: number) =>
  `[timed out after ${seconds} s; the local ssh client was killed, the remote command may still be running]`;

/** The last line of a result after a signal stopped the local ssh client. */
export const STOPPED_BY_SIGNAL =
  "[exit unknown; the local ssh client was stopped by a signal, the remote command may still be running]";

/** The last line of a result after exit 255, on an open Connection. */
export const EXIT_255 =
  "[exit 255; the remote command exited with 255, or the local ssh client failed or was stopped and the remote command may still be running]";

interface LimitCase {
  readonly name: string;
  readonly args: { readonly command: string; readonly timeout?: number };
  readonly text: string | RegExp;
  readonly isError: boolean;
}

const invalidTimeout = (timeout: number): LimitCase => ({
  name: `id-run-timeout-invalid: ${timeout}`,
  args: { command: `touch ${SUDO_MARKER}`, timeout },
  text: `timeout must be a whole number of seconds from 1 to 120; got ${timeout}. Nothing was run.`,
  isError: true,
});

const INVALID_TIMEOUTS = [invalidTimeout(121), invalidTimeout(0), invalidTimeout(1.5)];

const LIMITS: ReadonlyArray<LimitCase> = [
  { name: "id-run-result", args: { command: "echo out; sleep 0.3; echo err >&2" }, text: "out\nerr\n[exit 0]", isError: false },
  { name: "id-run-error-result", args: { command: "echo out; exit 3" }, text: "out\n[exit 3]", isError: true },
  { name: "id-run-timeout-line", args: { command: "echo so far; sleep 20", timeout: 1 }, text: `so far\n${timedOut(1)}`, isError: true },
  {
    name: "id-run-exit-255",
    args: { command: "echo so far; exit 255" },
    text: `so far\n${EXIT_255}`,
    isError: true,
  },
  {
    name: "id-run-client-not-started",
    args: { command: `: ${"x".repeat(3_000_000)}` },
    text: `The local ssh client did not start: spawn E2BIG. Nothing was run on '${HOST}'.`,
    isError: true,
  },
  {
    name: "id-run-output-limits: 2000 lines",
    args: { command: "seq 1 2500" },
    text: /^\[Output truncated: showing the last 2000 lines \(9501 bytes\) of 2500 lines \(11393 bytes\)\]\n501\n[\d\n]*\n2500\n\[exit 0\]$/,
    isError: false,
  },
  {
    name: "id-run-output-limits: 50 KB, on a whole character",
    args: { command: "yes é | head -n 30000 | tr -d '\\n'; printf x" },
    text: /^\[Output truncated: showing the last 1 lines \(51199 bytes\) of 1 lines \(60001 bytes\)\]\né+x\n\[exit 0\]$/,
    isError: false,
  },
  {
    name: "id-run-output-limits: 1 MB in memory",
    args: { command: "head -c 1100000 /dev/zero | tr '\\0' y" },
    text: /^\[Output truncated: showing the last 1 lines \(51200 bytes\); the MCP server kept only the last 1 MB of the output\]\ny+\n\[exit 0\]$/,
    isError: false,
  },
];

const TOOLS = ["ssh_run", "ssh_run_sudo"] as const;

/** A pattern for `pgrep` and `pkill`: the local ssh clients of the commands that the MCP server runs on a Host. */
export const localClientsOf = (f: Fixture) => `ControlMaster=no.*ControlPath=${f.socketDir}/`;

/** The process ids of those clients, one on each line. */
export const localClients = (f: Fixture) => spawnSync("pgrep", ["-f", localClientsOf(f)], { encoding: "utf8" }).stdout;

const expectLimit = async ({ f }: Server, { name, args, text, isError }: LimitCase) => {
  for (const tool of TOOLS) {
    const result = await f.callTool(tool, { host: HOST, ...args });
    const shown = textOf(result);
    if (typeof text === "string") expect(shown, `${tool}, ${name}`).toBe(text);
    else expect(shown, `${tool}, ${name}`).toMatch(text);
    expect(result.isError ?? false, `${tool}, ${name}`).toBe(isError);
    expect(localClients(f), `${tool}, ${name}: the local client is gone`).toBe("");
  }
};

const expectSignal = async ({ f, docker }: Server) => {
  for (const tool of TOOLS) {
    const begun = `/var/tmp/sst-begun-${tool}`;
    const running = f.callTool(tool, { host: HOST, command: `echo so far; touch ${begun}; sleep 5` });
    await expect.poll(() => docker.exec(`test -e ${begun} && echo begun || true`), { timeout: 10_000 }).toBe("begun\n");
    expect(spawnSync("pkill", ["-KILL", "-f", localClientsOf(f)]).status, tool).toBe(0);
    const result = await running;
    expect(result.isError, tool).toBe(true);
    expect(textOf(result), tool).toBe(`so far\n${STOPPED_BY_SIGNAL}`);
  }
};

const expectLongTimeouts = async (world: SudoWorld, { f, docker }: Server) => {
  const begun = (n: number) => `/var/tmp/sst-long-${n}`;
  const calls = TOOLS.flatMap((tool) => [
    { tool, args: {}, seconds: 60 },
    { tool, args: { timeout: 120 }, seconds: 120 },
  ]);
  let ended = 0;
  const results = calls.map(({ tool, args }, n) =>
    f.client
      .callTool({ name: tool, arguments: { host: HOST, command: `touch ${begun(n)}; sleep 300`, ...args } }, undefined, { timeout: 600_000 })
      .then((result) => {
        ended += 1;
        return JSON.stringify(result.content);
      }),
  );
  void Promise.allSettled(results);
  const { advanceTo, advanceBy } = useFakeTimeouts(world);
  const poll = { interval: NO_FAKE_TIME_PER_POLL, timeout: 20_000 };
  const running = () => localClients(f).split("\n").filter(Boolean).length;
  await expect.poll(() => docker.exec("ls /var/tmp | grep -c '^sst-long-' || true"), poll).toBe(`${calls.length}\n`);
  const untilEndedAtRealSpeed = async (count: number) => {
    let last = Math.round(performance.now());
    const tick = () => {
      const now = Math.round(performance.now());
      advanceBy(now - last);
      last = now;
      return ended;
    };
    await expect.poll(tick, poll).toBe(count);
  };
  for (const { seconds, left } of [
    { seconds: 60, left: 2 },
    { seconds: 120, left: 0 },
  ]) {
    advanceTo(seconds * 1000 - 1);
    await f.callTool("ssh_hosts");
    expect(running(), `clients killed before ${seconds} s`).toBe(left + 2);
    advanceTo(seconds * 1000);
    await expect.poll(running, poll).toBe(left);
    await untilEndedAtRealSpeed(calls.length - left);
  }
  vi.useRealTimers();
  for (const [n, { tool, seconds }] of calls.entries()) expect(await results[n], tool).toContain(timedOut(seconds));
};

const TRIED = [
  "id-run-result",
  "id-run-error-result",
  "id-run-timeout-range",
  "id-run-timeout-invalid",
  "id-run-timeout-kills",
  "id-run-timeout-line",
  "id-run-signal",
  "id-run-exit-255",
  "id-run-client-not-started",
  "id-run-output-limits",
  "id-run-output-limit-below-zero",
];

Then(/^its result, timeout and output limits are as for `ssh_run`: (.*)$/, async (world: SudoWorld, scenarios: string) => {
  expect(scenarios.match(/id-[a-z0-9-]+/g)).toEqual(TRIED);
  const { server } = world;
  world.readsBefore = await readsSoFar(world);
  for (const limit of INVALID_TIMEOUTS) await expectLimit(server, limit);
  expect(await readsSoFar(world), "reads for an invalid timeout").toBe(world.readsBefore);
  for (const limit of LIMITS) await expectLimit(server, limit);
  nothingRanWithSudo(server);
  await expectSignal(server);
  await expectLongTimeouts(world, server);
  expectNothingKept(new TailBuffer(-1));
});

const readsSoFar = async (world: SudoWorld) => (await world.programsRun()).length;

const nothingChanged = async (world: SudoWorld) => {
  const { server } = world;
  nothingRanWithSudo(server);
  expect(recordedCommands(server.docker), "commands sent to the Host").toEqual([]);
  expect(await onLocal((fs) => fs.exists(join(server.f.workDir, "shadow"))), "the local file was written").toBe(false);
  expect(await readsSoFar(world), "reads of the entry").toBe(world.readsBefore);
};

Given("the Host's Allowlist entry has `sudo: false`", async (world: SudoWorld) => {
  const server = await start(world, { sudoOnExampleHost2: false });
  recordCommands(world, server.docker);
  world.readsBefore = await readsSoFar(world);
  world.tried = await trySudoTools(server);
});

Then(/^`ssh_run_sudo` \(and the `_sudo` transfer tools\) fail without running$/, async (world: SudoWorld) => {
  expect(world.tried).toHaveLength(3);
  for (const { name, result } of world.tried) expect(result.isError, name).toBe(true);
  expectText(
    world.tried,
    `sudo is not allowed on '${HOST}': its Allowlist entry has sudo: false. Nothing was run. Only the Operator changes that, at hosts.${HOST}.sudo in ${world.server.f.configFile}.`,
  );
  await nothingChanged(world);
});

const trySudoAfterStoreChange = async (world: SudoWorld, change: (store: string) => Promise<void>) => {
  const { server, programs } = await startWithOwnPrograms(world, {});
  world.programsRun = programs.runs;
  cleanUpHost(world, server.docker);
  world.server = server;
  world.store = server.f.passStore;
  const tried = await tryAfterStoreChange(server, async () => {
    recordCommands(world, server.docker);
    world.readsBefore = await readsSoFar(world);
    await change(world.store);
  });
  world.tried = tried.filter(({ name }) => name !== "ssh_connect");
};

Given("no `pass` entry for the Login user", (world: SudoWorld) =>
  trySudoAfterStoreChange(world, (store) => onLocal((fs) => fs.remove(join(store, `${LOGIN_ENTRY}.gpg`)))),
);

Then("the sudo tools fail without running", async (world: SudoWorld) => {
  expect(world.tried).toHaveLength(3);
  for (const tried of world.tried) expectFailure(tried, `sudo is unavailable on '${HOST}': no pass entry`);
  await nothingChanged(world);
});

Then("on example-host-2, Login user example-user, the error is:", (world: SudoWorld, error: { toString: () => string }) => {
  expectText(world.tried, error.toString().replace("/Users/example-user/.password-store", world.store));
});

Given(/^the `pass` store cannot be read \(see `id-credentials-store-unreadable`\)$/, (world: SudoWorld) => {
  world.context.skip(runsAsRoot, "root can read every folder");
  world.makeStoreUnreadable = (store) => onLocal((fs) => fs.chmod(store, 0o000));
});

Then("the sudo tools fail, naming the `pass` store and the error code, without running", async (world: SudoWorld) => {
  await trySudoAfterStoreChange(world, world.makeStoreUnreadable);
  expect(world.tried).toHaveLength(3);
  for (const tried of world.tried) {
    expectFailure(tried, `The pass store '${world.store}' cannot be read (EACCES)`);
    expectFailure(tried, /Nothing was run\.$/);
  }
  await nothingChanged(world);
});

Then("they never fail with the error of `id-sudo-no-entry`", (world: SudoWorld) => {
  for (const { name, result } of world.tried) expect(textOf(result), name).not.toMatch(/sudo is unavailable|no pass entry/);
});

Given("a sudo tool runs a command on the Host", async (world: SudoWorld) => {
  const server = await start(world, {});
  const { f, docker } = server;
  recordCommands(world, docker);
  docker.exec(`echo from-the-host > ${SUDO_MARKER}`);
  world.tried = [
    { name: "ssh_run_sudo", result: await f.callTool("ssh_run_sudo", { host: HOST, command: "id -u" }) },
    { name: "ssh_get_sudo", result: await f.callTool("ssh_get_sudo", { host: HOST, remote_path: SUDO_MARKER, local_path: "copy" }) },
  ];
  world.commands = recordedCommands(docker);
  world.shellFilesGot = stolenInput(docker);
});

Then(/^the command runs as `(.*)<command>'`, with the password on stdin$/, (world: SudoWorld, before: string) => {
  const [run, get] = world.tried;
  expect(run && textOf(run.result)).toBe("0\n[exit 0]");
  expect(get?.result.isError ?? false, get && textOf(get.result)).toBe(false);
  expect(world.commands).toHaveLength(2);
  expect(world.commands[0]).toBe(`${before}id -u'`);
  expect(world.commands[1]?.startsWith(before)).toBe(true);
  expect(world.commands.join("\n")).not.toContain(CREDENTIAL);
  expect(world.shellFilesGot).toBe("");
});

Then("the command itself cannot read the password, also under `NOPASSWD`", async ({ server }: SudoWorld) => {
  const { f, docker } = server;
  const readStdin = { host: HOST, command: 'id -u; cat; read x; echo "got=$x"' };
  expect(textOf(await f.callTool("ssh_run_sudo", readStdin))).toBe("0\ngot=\n[exit 0]");
  const sudoers = "/etc/sudoers.d/example-user";
  docker.exec(`echo 'example-user ALL=(ALL) NOPASSWD: ALL' > ${sudoers} && chmod 0440 ${sudoers}`);
  try {
    expect(textOf(await f.callTool("ssh_run_sudo", readStdin))).toBe("0\ngot=\n[exit 0]");
  } finally {
    docker.exec(`rm ${sudoers}`);
  }
});

/** Until the scenario ends, run a line of sh before each of these programs of example-host-2; the program itself is `/usr/bin/<name>.real`. */
export const wrapPrograms = (world: ScenarioWorld, docker: DockerSshd, lines: Readonly<Record<string, string>>) => {
  const names = Object.keys(lines);
  world.context.onTestFinished(() => {
    docker.exec(names.map((name) => `if [ -e /usr/bin/${name}.real ]; then mv /usr/bin/${name}.real /usr/bin/${name}; fi`).join(" && "));
  });
  const wrap = ([name, line]: readonly [string, string]) => {
    const path = `/usr/bin/${name}`;
    return `mv ${path} ${path}.real && printf '%s\n' ${shQuote(`#!/bin/sh\n${line}\nexec ${path}.real "$@"`)} > ${path} && chmod 0755 ${path}`;
  };
  docker.exec(Object.entries(lines).map(wrap).join(" && "));
};

const slowAndRecord = (world: SudoWorld, docker: DockerSshd) => {
  docker.exec(`install -m 0666 /dev/null ${REMOVALS}`);
  world.context.onTestFinished(() => {
    docker.exec(`rm -f ${SLOW} ${REMOVALS}`);
  });
  wrapPrograms(world, docker, {
    sha256sum: `if [ -s ${SUDO_MARKER} ] && [ "$(id -u)" = 0 ] && n=$(cat ${SLOW} 2>/dev/null); then rm -f ${SLOW}; sleep "$n"; fi`,
    rm: `case "$*" in *ssh-secrets-mcp-up-*) { tr '\\0\\n' '  ' < /proc/$PPID/cmdline; echo; } >> ${REMOVALS};; esac`,
  });
};

const putNewFile = (f: Fixture, signal?: AbortSignal) =>
  f.callTool("ssh_put_sudo", { host: HOST, local_path: "upload", remote_path: SUDO_MARKER }, signal);

const removalsSoFar = (docker: DockerSshd) => docker.exec(`cat ${REMOVALS}`).split("\n").filter(Boolean);

const uploadFolders = (docker: DockerSshd) => docker.exec("ls /tmp | grep '^ssh-secrets-mcp-up-' || true");

const untilWritten = (docker: DockerSshd) =>
  expect.poll(() => docker.exec(`cat ${SUDO_MARKER} 2>/dev/null || true`), { timeout: 10_000 }).toBe("uploaded");

const byTheWriteStep = (removal: string) => removal.includes("s=$?");

/** The write step of an upload on a Host that records each command and each removal of an upload folder. */
export const givenRecordedWriteStep = async (world: SudoWorld) => {
  const { docker } = await start(world, { transferTimeoutMs: 8_000 });
  recordCommands(world, docker);
  slowAndRecord(world, docker);
};

const unquoted = (word: string) => {
  const text = word.slice(1, -1).replaceAll("'\\''", "'");
  expect(shQuote(text)).toBe(word);
  return text;
};

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const writeStepOf = (commands: ReadonlyArray<string>) => onlyOne(commands.filter(throughSudo), "commands through sudo");

Then(
  /^it runs the command of `id-sudo-command`, without its leading `exec`, inside `(exec \/bin\/sh -c )'<that command>(.*)<id>(.*)'`$/,
  async (world: SudoWorld, outer: string, middle: string, end: string) => {
    const { f, docker } = world.server;
    const result = await putNewFile(f);
    expect(result.isError ?? false, textOf(result)).toBe(false);
    world.commands = recordedCommands(docker);
    world.removals = removalsSoFar(docker);
    world.shellFilesGot = stolenInput(docker);
    const command = writeStepOf(world.commands);
    expect(command.startsWith(outer)).toBe(true);
    const inner = unquoted(command.slice(outer.length));
    const thatCommand = "/usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/sudo -S -k -p '' -- /bin/sh -c 'exec </dev/null; ";
    expect(inner).toMatch(new RegExp(`^${escaped(thatCommand)}[\\s\\S]*'${escaped(middle)}[0-9a-f]{16}${escaped(end)}$`));
  },
);

const killMasters = async (f: Fixture) => {
  const pids = (await f.sockets()).map((socket) => {
    const args = ["-F", "/dev/null", "-O", "check", "-o", `ControlPath=${join(f.socketDir, socket)}`, "x"];
    return Number(/pid=(\d+)/.exec(spawnSync("/usr/bin/ssh", args, { encoding: "utf8" }).stderr)?.[1]);
  });
  for (const pid of pids) process.kill(pid, "SIGKILL");
};

Then(
  /^when sudo ends, also after the Connection vanished, the Login user's `\/bin\/sh` removes the upload folder of that call, and exits with sudo's exit status .*$/,
  async (world: SudoWorld) => {
    const { f, docker } = world.server;
    expect(world.removals.filter(byTheWriteStep)).toHaveLength(1);

    const outer = writeStepOf(world.commands);
    const inner = unquoted(outer.slice("exec /bin/sh -c ".length)).replace(/; s=\$\?.*$/s, "");
    const statusOf = (command: string, password: string) =>
      docker.exec(`echo ${password} | su example-user -s /bin/sh -c ${shQuote(command)} >/dev/null 2>&1; echo $?`);
    const statuses = [CREDENTIAL, "wrong"].map((password) => [statusOf(inner, password), statusOf(outer, password)]);
    expect(statuses[0]?.[0], "the statuses of sudo differ").not.toBe(statuses[1]?.[0]);
    for (const [sudo, shell] of statuses) expect(shell).toBe(sudo);

    docker.exec(`rm -f ${SUDO_MARKER} && echo 10 > ${SLOW} && : > ${REMOVALS}`);
    const call = putNewFile(f);
    await untilWritten(docker);
    await killMasters(f);
    expect((await call).isError).toBe(true);
    expect(uploadFolders(docker), "the folder is there until sudo ends").not.toBe("");
    await expect.poll(() => uploadFolders(docker), { timeout: 25_000 }).toBe("");
    expect(removalsSoFar(docker).every(byTheWriteStep)).toBe(true);
  },
);

Then(
  "the outer `exec` and the absolute paths stay, so the Login user's shell files still do not get the password",
  (world: SudoWorld) => {
    expect(writeStepOf(world.commands)).toMatch(/^exec \/bin\/sh -c '\/usr\/bin\/env -i PATH=\/usr\/bin:\/bin \/usr\/bin\/sudo /);
    expect(world.shellFilesGot).toBe("");
  },
);

When("it times out or is aborted", async (world: SudoWorld) => {
  const { f, docker } = world.server;
  docker.exec(`echo 20 > ${SLOW}`);
  const late = await putNewFile(f);
  expect(textOf(late)).toBe(`ssh_put_sudo to ${HOST}:${SUDO_MARKER} timed out after 8 s. Removed the new file ${SUDO_MARKER}.`);
  const afterTimeout = uploadFolders(docker);
  docker.exec(`echo 20 > ${SLOW}`);
  const controller = new AbortController();
  const call = putNewFile(f, controller.signal);
  await untilWritten(docker);
  controller.abort();
  await expect(call).rejects.toThrow();
  expect(afterTimeout, "after the timeout").toBe("");
  await expect.poll(() => uploadFolders(docker), { timeout: 15_000 }).toBe("");
  world.removals = removalsSoFar(docker);
});

Then("undoing stops that `\\/bin\\/sh` too, so it does not remove the folder", (world: SudoWorld) => {
  expect(world.removals.filter(byTheWriteStep)).toEqual([]);
  expect(world.server.docker.exec("pgrep -u example-user -f 's=[$][?]' || true"), "the write step still runs").toBe("");
});

Then("the MCP server still removes it after both steps", (world: SudoWorld) => {
  expect(world.removals).toHaveLength(2);
});

type Stream = "stdout" | "stderr";

type Leaking = "ssh_run_sudo" | "the upload step of ssh_put_sudo" | "the write step of ssh_put_sudo" | "ssh_get_sudo";

const IN_UPLOAD_STEP = `*"-c 'u="*`;
const THROUGH_SUDO = "*/usr/bin/sudo*";

const printsPassword = (commandPattern: string, then: string, stream: Stream) =>
  `case $BASH_EXECUTION_STRING in ${commandPattern}) echo 'printed-with-it: ${CREDENTIAL}' >&${stream === "stdout" ? 1 : 2}; ${then};; esac`;

const callLeaking = (f: Fixture, tool: Leaking) => {
  switch (tool) {
    case "ssh_run_sudo":
      return f.callTool("ssh_run_sudo", { host: HOST, command: "true" });
    case "the upload step of ssh_put_sudo":
    case "the write step of ssh_put_sudo":
      return putNewFile(f);
    case "ssh_get_sudo":
      return f.callTool("ssh_get_sudo", { host: HOST, remote_path: "/etc/hostname", local_path: "hostname" });
  }
};

const leakOf = async ({ f }: Server, name: string, call: () => Promise<Tried["result"]>): Promise<Leak> => {
  const before = mastersIn(f).length;
  const result = await call();
  const mastersEnded = before - mastersIn(f).length;
  return { name, result, mastersEnded, nextSshRun: textOf(await f.callTool("ssh_run", { host: HOST, command: "echo open" })) };
};

const leakFrom = async (world: SudoWorld, tools: ReadonlyArray<Leaking>, then: string, stream: Stream = "stderr"): Promise<Leak[]> => {
  const { f, docker } = world.server;
  const leaks: Leak[] = [];
  for (const tool of tools) {
    replaceShellFile(docker, printsPassword(tool === "the upload step of ssh_put_sudo" ? IN_UPLOAD_STEP : THROUGH_SUDO, then, stream));
    await connect(world.server, HOST);
    const leak = await leakOf(world.server, `${tool}, on ${stream}, then ${then}`, () => callLeaking(f, tool));
    leaks.push(leak);
  }
  return leaks;
};

const startLeaking = async (world: SudoWorld, options: ServerOptions) => {
  const server = await start(world, options);
  world.notifications = [];
  server.f.client.fallbackNotificationHandler = (notification) => {
    world.notifications.push(notification.method);
    return Promise.resolve();
  };
  addToShellFile(world, server.docker, ":");
  return server;
};

const SUDO_OUTPUTS: ReadonlyArray<Leaking> = ["ssh_run_sudo", "the write step of ssh_put_sudo", "ssh_get_sudo"];

Given(
  "the output of `ssh_run_sudo`, the output of the write step of `ssh_put_sudo`, or sudo's error output in `ssh_get_sudo` contains the sudo password used in that call",
  async (world: SudoWorld) => {
    const { f, docker } = await startLeaking(world, {});
    const command = `echo 'printed-with-it: ${CREDENTIAL}'`;
    const printed = await leakOf(world.server, "ssh_run_sudo prints it", () => f.callTool("ssh_run_sudo", { host: HOST, command }));
    world.leaks = [
      printed,
      ...(await leakFrom(world, SUDO_OUTPUTS, ":")),
      ...(await leakFrom(world, ["the write step of ssh_put_sudo"], ":", "stdout")),
    ];
    expect(docker.exec("ls /tmp | grep '^ssh-secrets-mcp-' || true")).toBe("");
  },
);

const expectNothingShown = ({ name, result }: Leak) => {
  expect(result.isError, name).toBe(true);
  expect(textOf(result), name).not.toContain(CREDENTIAL);
  expect(textOf(result), name).not.toContain("printed-with-it");
  expect(textOf(result), name).toContain("Output withheld");
};

const expectClosed = ({ name, nextSshRun, mastersEnded }: Leak) => {
  expect(mastersEnded, `${name}: ssh masters ended`).toBe(1);
  expect(nextSshRun, name).toMatch(/^No Connection to 'example-host-2' is open\./);
};

const expectAlertOnlyInResult = ({ notifications, server }: SudoWorld) => {
  expect(notifications).toEqual([]);
  expect(server.f.warnings).toEqual([]);
};

const expectMarker = ({ name, result }: Leak) => {
  expect(textOf(result), name).toMatch(/^SUDO PASSWORD EXPOSED: /);
};

Then(/^the output is withheld \(see `features\/withheld.feature`\)$/, (world: SudoWorld) => {
  expect(world.leaks).toHaveLength(5);
  for (const leak of world.leaks) expectNothingShown(leak);
});

Then("the Connection is closed", (world: SudoWorld) => {
  for (const leak of world.leaks) expectClosed(leak);
});

Then(
  "the error starts with a marker in capitals, so the Operator, who has just approved the call, sees it in the tool result",
  (world: SudoWorld) => {
    for (const leak of world.leaks) expectMarker(leak);
  },
);

Then(
  "the MCP server alerts the Operator only there: no notification from the harness, no system notification",
  (world: SudoWorld) => {
    expectAlertOnlyInResult(world);
  },
);

Then("on example-host-2 the error is:", (world: SudoWorld, error: { toString: () => string }) => {
  expectText(world.leaks, error.toString());
});

Given("the output of the upload step of `ssh_put_sudo` contains the sudo password of that call", async (world: SudoWorld) => {
  await startLeaking(world, {});
  world.leaks = await leakFrom(world, ["the upload step of ssh_put_sudo"], ":");
});

Then(/^the output is withheld \(see `features\/withheld.feature`\), and the Connection is closed$/, (world: SudoWorld) => {
  const leak = onlyOne(world.leaks, "leaks");
  expectNothingShown(leak);
  expectClosed(leak);
});

Then("the write step does not run", ({ server }: SudoWorld) => {
  nothingRanWithSudo(server);
});

Given(
  "the output of `ssh_run_sudo`, the output of `ssh_put_sudo`, or sudo's error output in `ssh_get_sudo` contains the sudo password used in that call",
  async (world: SudoWorld) => {
    let failNow = () => false;
    const fileSystem = failingFileSystem((method, path) =>
      method === "access" && basename(path).startsWith("ctl-") && world.socketUnchecked && failNow() ? "EACCES" : undefined,
    );
    world.socketUnchecked = false;
    await startLeaking(world, { fileSystem });
    failNow = () => entryWasRead(world);
  },
);

const entryWasRead = (world: SudoWorld) => {
  const marker = join(world.programsFolder, "runs", String(world.readsBefore + 1), "recorded");
  return spawnSync("test", ["-e", marker]).status === 0;
};

const ALL_OUTPUTS: ReadonlyArray<Leaking> = [...SUDO_OUTPUTS, "the upload step of ssh_put_sudo"];

Given("ssh exits with any exit status", async (world: SudoWorld) => {
  world.leaks = [
    ...(await leakFrom(world, ALL_OUTPUTS, "exit 0")),
    ...(await leakFrom(world, ALL_OUTPUTS, "exit 3")),
    ...(await leakFrom(world, ALL_OUTPUTS, "exit 255")),
  ];
});

Given("the control socket of the Connection cannot be checked", async (world: SudoWorld) => {
  const leaks: Leak[] = [];
  for (const then of [":", "exit 255"]) {
    for (const tool of ALL_OUTPUTS) {
      world.socketUnchecked = false;
      await connect(world.server, HOST);
      world.readsBefore = await readsSoFar(world);
      world.socketUnchecked = true;
      leaks.push(...(await leakFrom(world, [tool], then)));
    }
  }
  world.leaks = leaks;
  const unchecked = world.server.f.warnings.filter((line) => /^ssh-secrets-mcp: could not check .*\/ctl-.*: EACCES$/.test(line));
  expect(unchecked, "checks of the control socket that failed").toHaveLength(leaks.length);
});

Then("the error starts with the marker, and the Connection is closed", (world: SudoWorld) => {
  expect(world.leaks.length).toBeGreaterThanOrEqual(ALL_OUTPUTS.length);
  for (const leak of world.leaks) {
    expectNothingShown(leak);
    expectMarker(leak);
    expectClosed(leak);
  }
});

const SECRET_FILE = "/etc/app/secret.conf";

const downloadSecretFile = async (world: SudoWorld) => {
  const { f, docker } = world.server;
  docker.exec(`mkdir -p /etc/app && echo 'password=${CREDENTIAL}' > ${SECRET_FILE}`);
  world.context.onTestFinished(() => {
    docker.exec("rm -rf /etc/app");
  });
  await onLocal((fs) => fs.writeFileString(join(f.workDir, "secret.conf"), "old\n"));
  const args = { host: HOST, remote_path: SECRET_FILE, local_path: "secret.conf", overwrite: true };
  world.leaks = [await leakOf(world.server, "ssh_get_sudo", () => f.callTool("ssh_get_sudo", args))];
};

const expectLocalFilesUnchanged = async ({ f }: Server) => {
  const local = await onLocal((fs) => Effect.all([fs.readFileString(join(f.workDir, "secret.conf")), fs.readDirectory(f.workDir)]));
  expect(local[0]).toBe("old\n");
  expect(local[1].sort()).toEqual(["secret.conf", "upload"]);
};

Given(
  "the file `ssh_get_sudo` downloads contains the sudo password used in that call, and sudo's error output does not",
  async (world: SudoWorld) => {
    await startLeaking(world, {});
    await downloadSecretFile(world);
  },
);

Then("nothing is written locally, the Connection stays open, and the call fails", async (world: SudoWorld) => {
  const { result, nextSshRun } = onlyOne(world.leaks, "leaks");
  expect(result.isError).toBe(true);
  expect(nextSshRun).toBe("open\n[exit 0]");
  await expectLocalFilesUnchanged(world.server);
});

Then("for `example-host-2:\\/etc\\/app\\/secret.conf` the error is:", (world: SudoWorld, error: { toString: () => string }) => {
  expectText(world.leaks, error.toString());
});

Given(
  "the file `ssh_get_sudo` downloads and sudo's error output both contain the sudo password used in that call",
  async (world: SudoWorld) => {
    const { docker } = await startLeaking(world, {});
    replaceShellFile(docker, printsPassword(THROUGH_SUDO, ":", "stderr"));
    await downloadSecretFile(world);
  },
);

/** The error when the output of sudo held the sudo password. */
export const EXPOSED =
  `SUDO PASSWORD EXPOSED: the output of sudo on '${HOST}' contained the sudo password used in this call, so something on the Host may have captured it. ` +
  `Output withheld, and the Connection to '${HOST}' was closed. The Operator checks the Login user's shell files on '${HOST}' ` +
  'before approving sudo there again (Operator-Guide.md, "Sudo password exposed").';

Then("`id-sudo-password-exposed` applies", async (world: SudoWorld) => {
  const leak = onlyOne(world.leaks, "leaks");
  expectNothingShown(leak);
  expectClosed(leak);
  expectText([leak], EXPOSED);
  expectAlertOnlyInResult(world);
  await expectLocalFilesUnchanged(world.server);
});
