/**
 * Step definitions of `features/process.feature`.
 *
 * The scenarios on starting and ending run `src/main.ts` as a harness does, on a machine of their own: a temporary
 * folder is the account's home folder, and a user id that no account has names the control socket folder. Where the MCP
 * server must not read the config file, that file is a FIFO: a process that opens it hangs, and never exits. An MCP
 * server that gives no MCP answer opens no Connection, because only a tool call opens one.
 *
 * The other scenarios run the MCP server in the test's own process, where its file system and its clock can be chosen.
 * There, `EACCES` for a socket or a folder comes from `failing-file-system.ts`, and the local ssh client cannot start
 * because the environment is too long for the OS.
 *
 * A secret on disk is searched for in the files that were removed too: the MCP server's file system and the Host's `rm`
 * keep a copy of each file they remove.
 */
import { spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import net, { createServer, type Server as SocketServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Cause, Effect, FileSystem, Layer } from "effect";
import type { TestClock } from "effect/testing";
import { Given, Then, When } from "quickpickle";
import { expect, vi } from "vitest";
import { ALIVE_SOCKET, controlDirPath } from "../../src/control-dir.ts";
import { GUI_PINENTRY } from "../api-server.ts";
import type { DockerSshd } from "../docker-sshd.ts";
import { failingFileSystem } from "../failing-file-system.ts";
import { addPassEntry, type Fixture, isWaiting, onLocal, runsAsRoot, startFixture, testClock, textOf } from "../fixture.ts";
import { type HarnessProcess, startHarnessProcess } from "../harness-process.ts";
import { CRASHES_ON_SIGUSR2, type Machine, MAIN, NO_PROGRAM_STARTS, onMachine, wrongJsonSchema } from "../main-process.ts";
import { copyRepo } from "../repo-copy.ts";
import type { TestSshd } from "../sshd.ts";
import {
  API_ENTRY,
  apiProfile,
  connect,
  connected,
  CREDENTIAL,
  type DocString,
  exists,
  expectFailure,
  mastersIn,
  onlyOne,
  openWithoutCredential,
  type ProgramsWorld,
  programsOf,
  type Server,
  startServer,
  startWithOwnPrograms,
  temporaryFolder,
} from "./example-hosts.ts";
import { localSshd, type ScenarioWorld, testApi } from "./servers.ts";

interface Case {
  readonly name: string;
  readonly machine: Machine;
  readonly home: string | undefined;
  readonly main: string;
  readonly faults: ReadonlyArray<string>;
}

interface Run extends Case {
  readonly process: HarnessProcess;
}

interface Account {
  readonly machine: Machine;
  readonly controlDir: string;
}

interface Session extends HarnessProcess {
  readonly account: Account;
  readonly subfolder: string;
}

interface Checked {
  readonly folder: string;
  readonly clock: TestClock.TestClock;
  readonly starting: Promise<Fixture>;
  readonly started: () => boolean;
}

interface Written {
  readonly name: string;
  readonly lines: ReadonlyArray<string>;
  readonly path: string;
}

interface Kept extends Written {
  readonly result: string;
  readonly usualResult: string;
}

interface Faults {
  readonly socketUnchecked: boolean;
  readonly removeFails: boolean;
  readonly clientCannotStart: boolean;
}

interface World extends ProgramsWorld {
  account: string;
  cases?: ReadonlyArray<Case>;
  setupProblems: ReadonlyArray<SetupProblem>;
  runs: ReadonlyArray<Run>;
  sessions: ReadonlyArray<Session>;
  local: TestSshd;
  endedSessions: ReadonlyArray<Session>;
  endedSockets: ReadonlyArray<string>;
  running: Session;
  next: HarnessProcess;
  configWasRead: boolean;
  connectionsToHost: { readonly before: number; readonly after: number };
  checked: ReadonlyArray<Checked>;
  written: ReadonlyArray<Written>;
  kept: ReadonlyArray<Kept>;
  faults: Faults;
  server: Server;
  removedFiles: { readonly temporary: string; readonly kept: string; readonly notKept: ReadonlyArray<string> };
}

const EXAMPLE_HOME = "/Users/example-user";

const processesNaming = (text: string) => spawnSync("pgrep", ["-f", "--", text], { encoding: "utf8" }).stdout;

const controlDirOf = ({ uid }: Machine) => controlDirPath(uid ?? -1);

const newMachine = async (world: ScenarioWorld, accountHome: string): Promise<Machine> => {
  const uid = randomInt(3_000_000_000, 4_000_000_000);
  const controlDir = controlDirPath(uid);
  world.context.onTestFinished(async () => {
    spawnSync("pkill", ["-f", "--", controlDir]);
    await onLocal((fs) => fs.remove(controlDir, { recursive: true, force: true }));
  });
  return { accountHome, uid, platform: process.platform, sshRuns: join(await temporaryFolder(world, "sst-ssh-runs-"), "runs") };
};

const start = (world: ScenarioWorld, { machine, home, main, faults }: Omit<Case, "name">): HarnessProcess => {
  const environment = { PATH: "/usr/bin:/bin", TMPDIR: tmpdir(), ...(home === undefined ? {} : { HOME: home }) };
  const started = startHarnessProcess([...onMachine(machine), ...faults, main], environment);
  world.context.onTestFinished(() => started.stop());
  return started;
};

const configOf = (home: string) => join(home, ".config", "ssh-secrets-mcp", "config.yaml");

const homeWithConfig = async (world: ScenarioWorld, name: string, config: string) => {
  const home = join(await temporaryFolder(world, "sst-home-"), name);
  await onLocal((fs) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(dirname(configOf(home)), { recursive: true });
      yield* fs.writeFileString(configOf(home), config);
    }),
  );
  return home;
};

const homeWithUnreadConfig = async (world: ScenarioWorld, name: string) => {
  const home = await homeWithConfig(world, name, "");
  await onLocal((fs) => fs.remove(configOf(home)));
  expect(spawnSync("mkfifo", [configOf(home)]).status).toBe(0);
  return home;
};

interface CaseOptions {
  readonly platform?: string;
  readonly noUserId?: boolean;
  readonly main?: string;
  readonly faults?: ReadonlyArray<string>;
}

const caseOf = async (
  world: ScenarioWorld,
  name: string,
  homes: { readonly home: string | undefined; readonly accountHome: string },
  { platform = process.platform, noUserId = false, main = MAIN, faults = [] }: CaseOptions = {},
): Promise<Case> => {
  const machine = await newMachine(world, homes.accountHome);
  return { name, home: homes.home, main, faults, machine: { ...machine, platform, uid: noUserId ? undefined : machine.uid } };
};

const runOne = async (world: World, one: Case): Promise<Run> => {
  const run = { ...one, process: start(world, one) };
  await run.process.started;
  return run;
};

/** `use` on each case, four at a time; the results are in the order of the cases. */
export const fourAtATime = <A extends { readonly name: string }, B>(cases: ReadonlyArray<A>, use: (one: A) => Promise<B>): Promise<B[]> =>
  Effect.runPromise(
    Effect.forEach(
      cases,
      (one) => Effect.tryPromise({ try: () => use(one), catch: (cause) => new Cause.UnknownError(cause, `${one.name}: it could not be run`) }),
      { concurrency: 4 },
    ),
  );

const runEach = (world: World, cases: ReadonlyArray<Case>) => fourAtATime(cases, (one) => runOne(world, one));

const sameHome = (home: string) => ({ home, accountHome: home });

const expectNotStarted = async ({ name, machine, process: { started, ended, output } }: Run) => {
  expect(await started, name).toBe(false);
  const status = await ended;
  expect(status, `${name}: it ended by itself: ${output.stderr}`).not.toBeNull();
  expect(status, `${name}: ${output.stderr}`).not.toBe(0);
  expect(output.stdout, name).toBe("");
  expect(await exists(`/tmp/ssh-secrets-mcp-${String(machine.uid)}`), `${name}: the control socket folder`).toBe(false);
};

const expectEachNotStarted = async (runs: ReadonlyArray<Run>) => {
  expect(runs.length).toBeGreaterThan(0);
  for (const run of runs) await expectNotStarted(run);
};

const NO_USER_ID = /^ssh-secrets-mcp cannot run on (\S+): the operating system gives it no user id, [^\n]*\n$/;

const REFUSED_CHARACTER =
  /^ssh-secrets-mcp cannot run with the home folder ([^\n]+): its path holds '(.)', ([^\n]*), which ssh may expand differently from platform to platform\. [^\n]*\n$/u;

const HOME_MISMATCH = /^ssh-secrets-mcp cannot run with HOME=([^\n]+): the home folder of the Operator's account is ([^\n]+)\. ssh, [^\n]*\n$/;

const errorParts = ({ name, process: { output } }: Run, error: RegExp) => {
  expect(output.stderr, name).toMatch(error);
  return error.exec(output.stderr)?.slice(1);
};

When("a harness starts the MCP server", async (world: World) => {
  if (world.cases === undefined) world.sessions = [await startSession(world, await accountWithHosts(world), [])];
  else world.runs = await runEach(world, world.cases);
});

Given(/^the operating system gives the MCP server no user id \(as on Windows\)$/, async (world: World) => {
  const [home, other] = [await homeWithUnreadConfig(world, "home"), await homeWithUnreadConfig(world, "other")];
  world.cases = [
    await caseOf(world, "this operating system", sameHome(home), { noUserId: true }),
    await caseOf(world, "win32", sameHome(home), { noUserId: true, platform: "win32" }),
    await caseOf(world, "HOME names another folder", { home: other, accountHome: home }, { noUserId: true }),
  ];
});

Then(
  "it does not start: it writes one error to stderr naming the operating system, and exits with a non-zero status, before it checks the home folder, reads the config file or opens a Connection",
  async (world: World) => {
    await expectEachNotStarted(world.runs);
    for (const run of world.runs) expect(errorParts(run, NO_USER_ID), run.name).toEqual([run.machine.platform]);
  },
);

Then("on win32 the error is:", (world: World, error: DocString) => {
  const run = onlyOne(world.runs.filter(({ machine }) => machine.platform === "win32"), "runs on win32");
  expect(run.process.output.stderr).toBe(`${error.toString()}\n`);
});

Given(
  /^the home folder path also holds a character that `id-process-home-folder-characters` refuses \(`(.*)` holds a backslash\)$/,
  async (world: World, home: string) => {
    world.cases = [
      await caseOf(world, "win32", sameHome(home), { noUserId: true, platform: "win32" }),
      await caseOf(world, "a glob character", sameHome(await homeWithUnreadConfig(world, "home[x]")), { noUserId: true }),
    ];
  },
);

Then("only the error that names the operating system is written", async (world: World) => {
  await expectEachNotStarted(world.runs);
  for (const run of world.runs) expect(errorParts(run, NO_USER_ID), run.name).toEqual([run.machine.platform]);
});

const KINDS_OF_CHARACTER: ReadonlyArray<readonly [string, string]> = [
  ["*", "a glob character"],
  ["?", "a glob character"],
  ["[", "a glob character"],
  ["\\", "a backslash"],
  ["é", "a character outside ASCII"],
];

Given(
  "the path of `$HOME`, or of the home folder of the Operator's account, holds `*`, `?`, `[`, a backslash, or a character outside ASCII",
  async (world: World) => {
    const good = await homeWithUnreadConfig(world, "home");
    const cases: Case[] = [];
    for (const [char] of KINDS_OF_CHARACTER) {
      const bad = await homeWithUnreadConfig(world, `ho${char}me`);
      cases.push(
        await caseOf(world, `${char} in both`, sameHome(bad)),
        await caseOf(world, `${char} in HOME`, { home: bad, accountHome: good }),
        await caseOf(world, `${char} in the account's home folder`, { home: good, accountHome: bad }),
      );
    }
    world.cases = cases;
  },
);

const refusedFolder = ({ name, home = "", machine: { accountHome } }: Case) => {
  for (const folder of [home, accountHome]) {
    const refused = KINDS_OF_CHARACTER.find(([char]) => folder.includes(char));
    if (refused !== undefined) return [folder, ...refused];
  }
  throw new Error(`${name}: no folder with a refused character`);
};

const expectOnlyCharacterError = async (runs: ReadonlyArray<Run>) => {
  await expectEachNotStarted(runs);
  for (const run of runs) expect(errorParts(run, REFUSED_CHARACTER), run.name).toEqual(refusedFolder(run));
};

Then(
  "it does not start: it writes one error to stderr naming the folder and the character, and exits with a non-zero status, before it reads the config file or opens a Connection",
  async (world: World) => {
    expect(world.runs).toHaveLength(3 * KINDS_OF_CHARACTER.length);
    await expectOnlyCharacterError(world.runs);
  },
);

Then(/^with `HOME=(.*)` the error is:$/, async (world: World, home: string, error: DocString) => {
  const runs = await runEach(world, [await caseOf(world, home, { home, accountHome: EXAMPLE_HOME })]);
  await expectEachNotStarted(runs);
  for (const { process: { output } } of runs) expect(output.stderr).toBe(`${error.toString()}\n`);
});

Given("`$HOME` is set and names another folder than the home folder of the Operator's account", async (world: World) => {
  const homes = { home: await homeWithUnreadConfig(world, "other"), accountHome: await homeWithUnreadConfig(world, "home") };
  world.cases = [await caseOf(world, "HOME names another folder", homes)];
});

const expectMismatch = async (runs: ReadonlyArray<Run>) => {
  await expectEachNotStarted(runs);
  for (const run of runs) expect(errorParts(run, HOME_MISMATCH), run.name).toEqual([run.home, run.machine.accountHome]);
};

Then(
  "it does not start: it writes one error to stderr naming both folders, and exits with a non-zero status, before it reads the config file or opens a Connection",
  (world: World) => expectMismatch(world.runs),
);

Given(/^the home folder of the Operator's account is `(.*)`$/, (world: World, home: string) => {
  world.account = home;
});

Given(/^`HOME=(.*)`$/, async (world: World, home: string) => {
  world.cases = [await caseOf(world, home, { home, accountHome: world.account })];
});

const expectStarted = async (runs: ReadonlyArray<Run>) => {
  expect(runs.length).toBeGreaterThan(0);
  for (const { name, process: { started, client, output } } of runs) {
    expect(await started, `${name}: ${output.stderr}`).toBe(true);
    expect((await client.listTools()).tools, name).not.toEqual([]);
  }
};

Then("it starts", async (world: World) => {
  await expectStarted(world.runs);
  for (const { name, process: { output } } of world.runs) expect(output.stderr, name).toBe("");
});

Given("`$HOME` is a link to the account's home folder", async (world: World) => {
  const accountHome = await homeWithUnreadConfig(world, "home");
  const link = join(dirname(accountHome), "link");
  await onLocal((fs) => fs.symlink(accountHome, link));
  world.cases = [await caseOf(world, "a link", { home: link, accountHome })];
});

Given("`HOME` is a relative path", async (world: World) => {
  const accountHome = await homeWithUnreadConfig(world, "home");
  world.cases = [
    await caseOf(world, "the account's home folder, from the working directory", { home: relative(process.cwd(), accountHome), accountHome }),
    await caseOf(world, "the account's home folder without its first slash", { home: accountHome.slice(1), accountHome }),
  ];
});

Then("it does not start", (world: World) => expectMismatch(world.runs));

const accountWithHosts = async (world: World): Promise<Account> => {
  const [local, api, programs] = await Promise.all([localSshd(), testApi(), programsOf(world)]);
  api.reset();
  world.local = local;
  const [pass, gpg] = [await programs.add("own-pass", "pass"), await programs.add("own-gpg", "gpg")];
  const home = await homeWithConfig(
    world,
    "home",
    `hosts:\n  example-host-4: { sudo: false }\n  example-host-9: { sudo: false }\npass_path: ${pass}\ngpg_path: ${gpg}\n` +
      `api:\n${apiProfile(api.port)}`,
  );
  await onLocal((fs) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(join(home, ".ssh"), { mode: 0o700 });
      yield* fs.makeDirectory(join(home, ".gnupg"), { mode: 0o700 });
      yield* fs.writeFileString(join(home, ".gnupg", "gpg-agent.conf"), GUI_PINENTRY);
    }),
  );
  const machine = await newMachine(world, home);
  await writeSshConfig(machine, sshConfigOf(local));
  return { machine, controlDir: controlDirOf(machine) };
};

const sshConfigOf = (local: TestSshd) => local.hostBlock("example-host-4") + local.hostBlock("example-host-9");

const writeSshConfig = ({ accountHome }: Machine, text: string) =>
  onLocal((fs) => fs.writeFileString(join(accountHome, ".ssh", "config"), text));

const subfoldersOf = async ({ controlDir }: Account) => ((await exists(controlDir)) ? await onLocal((fs) => fs.readDirectory(controlDir)) : []);

const startSession = async (world: World, account: Account, faults: ReadonlyArray<string>): Promise<Session> => {
  const before = await subfoldersOf(account);
  const session = start(world, { machine: account.machine, home: account.machine.accountHome, main: MAIN, faults });
  expect(await session.started, session.output.stderr).toBe(true);
  const own = (await subfoldersOf(account)).filter((name) => !before.includes(name));
  return { ...session, account, subfolder: join(account.controlDir, onlyOne(own, "new subfolders")) };
};

const open = async (world: World, session: Session, host: string) => {
  const result = await session.callTool("ssh_connect", { host, address: world.local.address });
  expect(textOf(result)).toMatch(new RegExp(`^Connected to '${host}'`));
};

const callApi = async (session: Session) => {
  expect(textOf(await session.callTool("api_get", { profile: "app", path: "/a" }))).toBe("HTTP 200 OK\nok");
};

const echo = async (session: Session, host = "example-host-4") =>
  textOf(await session.callTool("ssh_run", { host, command: "echo open" }));

const OPEN = "open\n[exit 0]";
const NOT_OPEN = "No Connection to 'example-host-4' is open. Call ssh_connect (or ssh_connect_root for a root Login user) first.";

const socketsIn = async (session: Session, prefix: string) =>
  (await onLocal((fs) => fs.readDirectory(session.subfolder))).filter((name) => name.startsWith(prefix)).map((name) => join(session.subfolder, name));

const masterAnswers = (socket: string) =>
  spawnSync("/usr/bin/ssh", ["-F", "/dev/null", "-O", "check", "-o", `ControlPath=${socket}`, "x"]).status === 0;

Given("`HOME` is not set", async (world: World) => {
  const { machine } = await accountWithHosts(world);
  await addPassEntry(join(machine.accountHome, ".password-store"), "example-host-9/nobody");
  world.cases = [{ name: "HOME is not set", machine, home: undefined, main: MAIN, faults: [] }];
});

Then("it starts, and every file is under the account's home folder", async (world: World) => {
  await expectStarted(world.runs);
  const { machine: { accountHome }, process: { callTool } } = onlyOne(world.runs, "runs");
  const unknownUser = world.local.hostBlock("example-host-9", { identityFile: false, user: "nobody" });
  await onLocal((fs) => fs.writeFileString(join(accountHome, ".ssh", "config"), world.local.hostBlock("example-host-4") + unknownUser));
  const hosts: unknown = JSON.parse(textOf(await callTool("ssh_hosts")));
  expect(hosts).toEqual([
    expect.objectContaining({ host: "example-host-4", address: world.local.address, login_method: "key-only" }),
    expect.objectContaining({ host: "example-host-9", login_user: "nobody", login_method: "keys then password" }),
  ]);
  const agentConf = join(accountHome, ".gnupg", "gpg-agent.conf");
  await onLocal((fs) => fs.writeFileString(agentConf, "pinentry-program /usr/bin/pinentry-tty\n"));
  const connection = await callTool("ssh_connect", { host: "example-host-4", address: world.local.address });
  expect(textOf(connection)).toMatch(/^Connected to 'example-host-4'/);
  expectFailure({ name: "gpg-agent.conf", result: await callTool("api_get", { profile: "app", path: "/a" }) }, `set in ${agentConf}`);
  await onLocal((fs) => fs.writeFileString(agentConf, GUI_PINENTRY));
  expect(textOf(await callTool("api_get", { profile: "app", path: "/a" }))).toBe("HTTP 200 OK\nok");
  const run = onlyOne((await world.programs?.runs()) ?? [], "runs of pass");
  expect(run.env).toMatchObject({ HOME: accountHome, PASSWORD_STORE_DIR: join(accountHome, ".password-store") });
});

Given("either folder also holds a character that `id-process-home-folder-characters` refuses", async (world: World) => {
  const good = await homeWithUnreadConfig(world, "home");
  const [bad, otherBad] = [await homeWithUnreadConfig(world, "ho[me"), await homeWithUnreadConfig(world, "homé")];
  world.cases = [
    await caseOf(world, "HOME", { home: bad, accountHome: good }),
    await caseOf(world, "the account's home folder", { home: good, accountHome: bad }),
    await caseOf(world, "both", { home: bad, accountHome: otherBad }),
  ];
});

Then("only the error of `id-process-home-folder-characters` is written", (world: World) => expectOnlyCharacterError(world.runs));

const GOOD_CONFIG = "hosts: {}\n";

interface SetupProblem extends Case {
  readonly problem: string;
}

const badConfigCase = async (world: World, name: string, home: string): Promise<SetupProblem> => ({
  ...(await caseOf(world, name, sameHome(home))),
  problem: `${configOf(home)}: `,
});

const caseWithControlDir = async (world: World, name: string, make: (path: string) => Promise<void>): Promise<SetupProblem> => {
  const one = await caseOf(world, name, sameHome(await homeWithConfig(world, "home", GOOD_CONFIG)));
  await make(controlDirOf(one.machine));
  return { ...one, problem: `Control socket folder ${controlDirOf(one.machine)} is ` };
};

Given(
  /^a problem in the Operator's setup other than these three \(a bad config file, an unusable control socket folder\)$/,
  async (world: World) => {
    const noConfig = await temporaryFolder(world, "sst-home-");
    const elsewhere = await temporaryFolder(world, "sst-elsewhere-");
    world.setupProblems = [
      await badConfigCase(world, "no config file", noConfig),
      await badConfigCase(world, "a config file that is not YAML", await homeWithConfig(world, "home", "hosts: {")),
      await badConfigCase(world, "a config file with an unknown key", await homeWithConfig(world, "home", `${GOOD_CONFIG}pass_stor: /x\n`)),
      await caseWithControlDir(world, "a control socket folder that is a file", (path) => onLocal((fs) => fs.writeFileString(path, ""))),
      await caseWithControlDir(world, "a control socket folder that is a link", (path) => onLocal((fs) => fs.symlink(elsewhere, path))),
    ];
    world.cases = world.setupProblems;
  },
);

Then("it starts, and each tool call fails", async (world: World) => {
  await expectStarted(world.runs);
  for (const [i, { name, problem }] of world.setupProblems.entries()) {
    const { client, callTool } = onlyOne(world.runs.slice(i, i + 1), `runs with ${name}`).process;
    const { tools } = await client.listTools();
    for (const tool of tools) {
      const result = await callTool(tool.name);
      expect(result.isError, `${name}, ${tool.name}`).toBe(true);
      expect(textOf(result).startsWith(problem), `${name}, ${tool.name}: ${textOf(result)}`).toBe(true);
    }
  }
});

const WRONG_SCHEMAS = [
  { name: "a property that is a text", wrong: { properties: { host: "wrong-schema" } } },
  { name: "a property that is a list", wrong: { properties: { host: [], command: {} } } },
  { name: "a property that is null", wrong: { properties: { host: null, command: {} } } },
  { name: "a required that is a text", wrong: { required: "wrong-schema" } },
  { name: "a required that holds a number", wrong: { required: ["host", 77] } },
];

Given(
  /^the JSON Schema made from a tool's arguments has a property that is not a schema object, or a `required` that is not a list of names \(a bug in the MCP server; no tool has one\)$/,
  async (world: World) => {
    const home = await homeWithConfig(world, "home", GOOD_CONFIG);
    world.cases = await Promise.all(
      WRONG_SCHEMAS.map(({ name, wrong }) => caseOf(world, name, sameHome(home), { faults: wrongJsonSchema(wrong) })),
    );
  },
);

Then(
  "it does not start either: it exits with a non-zero status and an error on stderr that shows that JSON Schema",
  async (world: World) => {
    await expectEachNotStarted(world.runs);
    for (const [i, { name, wrong }] of WRONG_SCHEMAS.entries()) {
      const shown = JSON.stringify(wrong).slice(1, -1);
      expect(world.runs[i]?.process.output.stderr, name).toContain(shown);
    }
  },
);

Then("it never lists the tool with arguments it has not checked", (world: World) => {
  for (const { name, process: { output } } of world.runs) expect(output.stdout, name).toBe("");
});

const brokenInstall = async (world: World, breakHelper: (helper: string) => Promise<void>) => {
  const repo = await copyRepo(join(await temporaryFolder(world, "sst-install-"), "repo"));
  await breakHelper(join(repo, "src", "askpass.sh"));
  return join(repo, "src", "main.ts");
};

Given(/^the askpass helper that ships with the MCP server cannot be read \(a broken install\)$/, async (world: World) => {
  const home = await homeWithConfig(world, "home", GOOD_CONFIG);
  const missing = await brokenInstall(world, (helper) => onLocal((fs) => fs.remove(helper)));
  const locked = await brokenInstall(world, (helper) => onLocal((fs) => fs.chmod(helper, 0o000)));
  world.cases = [
    await caseOf(world, "ENOENT", sameHome(home), { main: missing }),
    ...(runsAsRoot ? [] : [await caseOf(world, "EACCES", sameHome(home), { main: locked })]),
  ];
});

Then(
  "it does not start: it exits with a non-zero status and the error on stderr, after the user id and home folder checks",
  async (world: World) => {
    await expectEachNotStarted(world.runs);
    for (const { name, main, process: { output } } of world.runs) {
      expect(output.stderr, name).toContain(`${name}: `);
      expect(output.stderr, name).toContain(join(dirname(main), "askpass.sh"));
    }
    const [first] = world.runs;
    if (first === undefined) throw new Error("no broken install");
    const [home, bad] = [first.machine.accountHome, await homeWithConfig(world, "ho[me", GOOD_CONFIG)];
    const [noUserId, characters, mismatch] = await runEach(world, [
      await caseOf(world, "no user id", sameHome(home), { main: first.main, noUserId: true }),
      await caseOf(world, "a refused character", sameHome(bad), { main: first.main }),
      await caseOf(world, "another HOME", { home: EXAMPLE_HOME, accountHome: home }, { main: first.main }),
    ]);
    if (noUserId === undefined || characters === undefined || mismatch === undefined) throw new Error("three runs");
    await expectEachNotStarted([noUserId, characters, mismatch]);
    errorParts(noUserId, NO_USER_ID);
    errorParts(characters, REFUSED_CHARACTER);
    errorParts(mismatch, HOME_MISMATCH);
  },
);

const LINUX_TCP_STATES: Readonly<Record<string, string>> = { "01": "ESTABLISHED", "0A": "LISTEN" };

const linuxInetSockets = (pid: number) =>
  onLocal((fs) =>
    Effect.gen(function* () {
      const folder = `/proc/${pid}/fd`;
      const links = yield* Effect.forEach(yield* fs.readDirectory(folder), (fd) =>
        fs.readLink(join(folder, fd)).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(""))),
      );
      const own = links.flatMap((link) => /^socket:\[(\d+)\]$/.exec(link)?.[1] ?? []);
      const found: string[] = [];
      for (const table of ["tcp", "tcp6", "udp", "udp6"]) {
        const rows = (yield* fs.readFileString(`/proc/net/${table}`)).split("\n").slice(1).map((row) => row.trim().split(/\s+/));
        for (const row of rows.filter((fields) => own.includes(fields[9] ?? ""))) {
          found.push(table.startsWith("tcp") ? `TCP ${LINUX_TCP_STATES[row[3] ?? ""] ?? row[3]}` : "UDP");
        }
      }
      return found;
    }),
  );

const macInetSockets = (pid: number) =>
  spawnSync("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-i"], { encoding: "utf8" })
    .stdout.split("\n")
    .slice(1)
    .filter(Boolean)
    .map((line) => (/ TCP /.test(line) ? `TCP ${/\((\w+)\)$/.exec(line)?.[1] ?? "?"}` : "UDP"));

/** The TCP and UDP sockets of a process, such as `TCP LISTEN`. */
export const inetSockets = async (pid: number) => (process.platform === "linux" ? await linuxInetSockets(pid) : macInetSockets(pid));

Then("it runs as a local process on the Operator's machine and talks to the harness over stdio", async (world: World) => {
  const session = onlyOne(world.sessions, "sessions");
  const { stdout } = spawnSync("ps", ["-o", "ppid=", "-o", "uid=", "-p", String(session.pid)], { encoding: "utf8" });
  expect(stdout.trim().split(/\s+/).map(Number)).toEqual([process.pid, process.getuid?.()]);
  const before = session.output.stdout.length;
  const hosts = textOf(await session.callTool("ssh_hosts"));
  expect(hosts).toContain('"host": "example-host-4"');
  expect(JSON.parse(session.output.stdout.slice(before))).toMatchObject({ jsonrpc: "2.0", result: { content: [{ type: "text", text: hosts }] } });
});

Then("it opens no network port", async (world: World) => {
  const session = onlyOne(world.sessions, "sessions");
  expect(await inetSockets(session.pid), "before a Connection").toEqual([]);
  await open(world, session, "example-host-4");
  await callApi(session);
  expect(await socketsIn(session, "fwd-"), "API forwards").toHaveLength(1);
  expect(await inetSockets(session.pid), "with a Connection and an API forward").toEqual([]);
  process.kill(session.pid, "SIGUSR1");
  await expectOpenHosts(session, ["example-host-4"]);
  expect(await inetSockets(session.pid), "after SIGUSR1, which opens Node's debugger").toEqual([]);
  expect(session.output.stderr).not.toMatch(/debugger|inspector/i);
  const master = Number(onlyOne(processesNaming(session.subfolder).split("\n").filter(Boolean), "masters"));
  expect(await inetSockets(master), "the master, whose only socket goes to the Host").toEqual(["TCP ESTABLISHED"]);
});

Given(/^two harnesses \(or two windows\) use the MCP server$/, async (world: World) => {
  const account = await accountWithHosts(world);
  world.sessions = [await startSession(world, account, []), await startSession(world, account, [])];
});

const twoSessions = ({ sessions: [first, second] }: World): [Session, Session] => {
  if (first === undefined || second === undefined) throw new Error("two sessions");
  return [first, second];
};

const expectOpenHosts = async (session: Session, hosts: ReadonlyArray<string>) => {
  const listed = textOf(await session.callTool("ssh_hosts"));
  for (const host of ["example-host-4", "example-host-9"]) {
    const entry = new RegExp(`"host": "${host}"[^}]*"connection_open": ${hosts.includes(host)}`);
    expect(listed).toMatch(entry);
  }
};

Then("each process has its own Connections and its own approvals", async (world: World) => {
  const [first, second] = twoSessions(world);
  expect(first.pid).not.toBe(second.pid);
  expect(first.subfolder).not.toBe(second.subfolder);
  const before = (await world.local.authCount()).connections;
  await open(world, first, "example-host-4");
  await expectOpenHosts(first, ["example-host-4"]);
  await expectOpenHosts(second, []);
  expect(await echo(second), "what the Operator approved in the first harness").toBe(NOT_OPEN);
  await open(world, second, "example-host-4");
  expect((await world.local.authCount()).connections - before).toBe(2);
  expect(await socketsIn(first, "ctl-")).toHaveLength(1);
  expect(await socketsIn(second, "ctl-")).toHaveLength(1);
});

Then("while both run, neither can use or close the other's Connections", async (world: World) => {
  const sessions = twoSessions(world);
  const close = async (session: Session) => textOf(await session.callTool("ssh_close", { host: "example-host-4" }));
  for (const [own, other] of [sessions, sessions.toReversed()]) {
    if (own === undefined || other === undefined) throw new Error("two sessions");
    expect(await close(other)).toBe("Closed the Connection to 'example-host-4'.");
    expect(await echo(own), "after the other closed its own").toBe(OPEN);
    expect(await echo(other), "the other uses it").toBe(NOT_OPEN);
    expect(await close(other)).toBe("No Connection to 'example-host-4' is open; nothing to close.");
    expect(await echo(own), "after the other tried to close it").toBe(OPEN);
    await open(world, other, "example-host-4");
  }
  const [first, second] = sessions;
  second.closeStdin();
  expect(await second.ended).toBe(0);
  expect(await echo(first), "after the other process ended").toBe(OPEN);
});

const ENDINGS: ReadonlyArray<{ readonly name: string; readonly end: (session: Session) => void }> = [
  { name: "the harness closes stdin", end: (session) => session.closeStdin() },
  { name: "SIGTERM", end: (session) => session.signal("SIGTERM") },
  { name: "SIGINT", end: (session) => session.signal("SIGINT") },
  { name: "SIGHUP", end: (session) => session.signal("SIGHUP") },
];

When("the harness exits and the MCP server process ends", async (world: World) => {
  const sessions: Session[] = [];
  for (const { name, end } of ENDINGS) {
    const session = await startSession(world, await accountWithHosts(world), []);
    sessions.push(session);
    await open(world, session, "example-host-4");
    await open(world, session, "example-host-9");
    await callApi(session);
    expect(await socketsIn(session, "ctl-"), name).toHaveLength(2);
    const sleep = `sleep 20.${randomInt(1_000_000)}`;
    world.context.onTestFinished(() => {
      spawnSync("pkill", ["-f", "--", `^${sleep}$`]);
    });
    const running = session.callTool("ssh_run", { host: "example-host-9", command: sleep });
    void running.catch(() => undefined);
    await expect.poll(() => processesNaming(`ControlMaster=no.*${session.subfolder}/`), { timeout: 10_000 }).not.toBe("");
    end(session);
    expect(await session.ended, `${name}: ${session.output.stderr}`).toBe(0);
    expect(session.output.stderr, name).toBe("");
  }
  world.sessions = sessions;
});

const noProcessNames = (text: string, what: string) => expect.poll(() => processesNaming(text), { timeout: 10_000, message: what }).toBe("");

Then("all its Connections close", async (world: World) => {
  expect(world.sessions).toHaveLength(ENDINGS.length);
  for (const { subfolder } of world.sessions) {
    await noProcessNames(`${subfolder}/ctl-`, "masters");
    expect(await exists(subfolder)).toBe(false);
  }
});

Then("nothing keeps running in the background", async (world: World) => {
  for (const { account } of world.sessions) {
    await noProcessNames(account.controlDir, "processes with a socket of the MCP server");
    await noProcessNames(account.machine.accountHome, "processes with a file of the account");
  }
});

Given(
  /^an MCP server process ended without closing its Connections \(it was killed with `SIGKILL`, or crashed\)$/,
  async (world: World) => {
    const account = await accountWithHosts(world);
    const killed = await startSession(world, account, []);
    const crashed = await startSession(world, account, CRASHES_ON_SIGUSR2);
    world.running = await startSession(world, account, []);
    for (const session of [killed, crashed, world.running]) {
      await open(world, session, "example-host-4");
      await open(world, session, "example-host-9");
    }
    killed.signal("SIGKILL");
    crashed.signal("SIGUSR2");
    expect(await killed.ended).toBe(null);
    expect(await crashed.ended).toBeGreaterThan(0);
    expect(crashed.output.stderr).toContain("a bug in the MCP server");
    world.endedSessions = [killed, crashed];
    world.endedSockets = [...(await socketsIn(killed, "ctl-")), ...(await socketsIn(crashed, "ctl-"))];
    expect(world.endedSockets).toHaveLength(4);
    for (const socket of world.endedSockets) expect(masterAnswers(socket), socket).toBe(true);
    world.faults = NO_FAULTS;
  },
);

Given("its subfolder cannot be listed", async ({ context, endedSessions }: World) => {
  context.skip(runsAsRoot, "root can list every folder");
  for (const { subfolder } of endedSessions) {
    const setMode = (mode: number) => onLocal((fs) => fs.chmod(subfolder, mode));
    context.onTestFinished(() => setMode(0o700));
    await setMode(0o300);
  }
});

When("an MCP server process next starts", async (world: World) => {
  const { account } = world.running;
  const { machine } = account;
  const configRead = join(machine.accountHome, "config-was-read");
  await writeSshConfig(
    machine,
    `Match exec "touch ${configRead}"\n  ControlMaster yes\n\nHost *\n  HostName 127.0.0.1\n  Port ${world.local.port}\n  ControlMaster yes\n`,
  );
  await onLocal((fs) => fs.writeFileString(machine.sshRuns, ""));
  const before = (await world.local.authCount()).connections;
  world.next = await startSession(world, account, world.faults.clientCannotStart ? NO_PROGRAM_STARTS : []);
  world.connectionsToHost = { before, after: (await world.local.authCount()).connections };
  world.configWasRead = await exists(configRead);
  await writeSshConfig(machine, sshConfigOf(world.local));
});

Then("it closes those Connections and removes their sockets", async (world: World) => {
  expect(world.endedSessions).toHaveLength(2);
  for (const { subfolder } of world.endedSessions) {
    await noProcessNames(`${subfolder}/`, "masters of an ended process");
    expect(await exists(subfolder)).toBe(false);
  }
  expect(world.next.output.stderr).toBe("");
});

Then("it never closes the Connections of a process that is still running", async ({ running }: World) => {
  const sockets = await socketsIn(running, "ctl-");
  expect(sockets).toHaveLength(2);
  for (const socket of sockets) expect(masterAnswers(socket), socket).toBe(true);
  for (const host of ["example-host-4", "example-host-9"]) expect(await echo(running, host), host).toBe(OPEN);
});

Then("it writes the same line to stderr as `id-process-close-client-not-started`", ({ next, endedSockets }: World) => {
  const lines = endedSockets.map(
    (socket) => `ssh-secrets-mcp: could not close the master of ${socket}: the local ssh client did not start: ${TOO_LONG_ENVIRONMENT}`,
  );
  expect(next.output.stderr.trimEnd().split("\n").toSorted()).toEqual(lines.toSorted());
});

Then("the socket is still removed, and the MCP server still starts", async ({ next, endedSessions }: World) => {
  expect(endedSessions).toHaveLength(2);
  for (const { subfolder } of endedSessions) expect(await exists(subfolder), subfolder).toBe(false);
  expect((await next.client.listTools()).tools).not.toEqual([]);
});

Then(
  "it leaves that subfolder alone, writes one line to stderr naming the path and the error code, and still starts",
  async (world: World) => {
    const { endedSessions, endedSockets, next } = world;
    expect(endedSessions).toHaveLength(2);
    const lines = endedSessions.map(({ subfolder }) => `ssh-secrets-mcp: could not list ${subfolder}: EACCES`);
    expect(next.output.stderr.trimEnd().split("\n").toSorted()).toEqual(lines.toSorted());
    expect(await sshRunsAtNextStart(world)).toEqual([]);
    for (const socket of endedSockets) expect(masterAnswers(socket), socket).toBe(true);
    expect((await next.client.listTools()).tools).not.toEqual([]);
  },
);

const sshRunsAtNextStart = async ({ running: { account } }: World) => {
  const lines = (await onLocal((fs) => fs.readFileString(account.machine.sshRuns))).split("\n");
  return lines.filter((line) => line.includes('"-O"'));
};

Then(/^it closes each one with `ssh (-O) (exit)` and no config file \(`(-F) (\/dev\/null)`\)$/, async (world: World, ...options: string[]) => {
  const [command, exit, configFile, none] = options;
  const closes = await sshRunsAtNextStart(world);
  expect(closes).toHaveLength(4);
  for (const { subfolder } of world.endedSessions) {
    expect(closes.filter((line) => line.includes(`"ControlPath=${subfolder}/ctl-`))).toHaveLength(2);
  }
  for (const line of closes) {
    expect(line).toContain(`"${command}","${exit}"`);
    expect(line).toContain(`"${configFile}","${none}"`);
  }
});

Then(/^`~\/\.ssh\/config` is never read, so ssh cannot connect to the Host, whatever `ControlMaster` it sets$/, (world: World) => {
  expect(world.configWasRead).toBe(false);
  expect(world.connectionsToHost.after).toBe(world.connectionsToHost.before);
});

const RETRY_MS = 100;
const NO_ANSWER_MS = 2_000;
const START_LIMIT_MS = 20_000;

const listening = (path: string) =>
  new Promise<SocketServer>((resolve) => {
    const server = createServer((socket) => socket.destroy());
    server.listen(path, () => resolve(server));
  });

const closeSocket = (server: SocketServer) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
  });

const refuseChecks = async (folder: string) => {
  const server = await listening(join(folder, "bound"));
  await onLocal((fs) => fs.rename(join(folder, "bound"), join(folder, ALIVE_SOCKET)));
  await closeSocket(server);
};

const answerChecks = async (world: World, folder: string) => {
  const server = await listening(join(folder, "bound"));
  world.context.onTestFinished(() => closeSocket(server));
  await onLocal((fs) => fs.rename(join(folder, "bound"), join(folder, ALIVE_SOCKET)));
};

const advance = (clock: TestClock.TestClock, ms: number) => Effect.runPromise(clock.adjust(ms));

const startBesideOther = async (world: World, prepare: (folder: string) => Promise<void>): Promise<Checked> => {
  const clock = testClock();
  let prepared = (_folder: string) => {};
  const other = new Promise<string>((resolve) => {
    prepared = resolve;
  });
  let ended = false;
  const starting = startFixture({
    config: GOOD_CONFIG,
    clock,
    beforeStart: async ({ controlDir }) => {
      const folder = join(controlDir, "otherProcess0001");
      await onLocal((fs) => fs.makeDirectory(folder, { recursive: true, mode: 0o700 }));
      await prepare(folder);
      prepared(folder);
    },
  }).finally(() => {
    ended = true;
  });
  world.context.onTestFinished(async () => {
    const endStart = async () => {
      await advance(clock, NO_ANSWER_MS);
      return ended;
    };
    await expect.poll(endStart, { timeout: START_LIMIT_MS }).toBe(true);
    await starting.then((f) => f.close(), () => undefined);
  });
  const startedFirst = starting.then(() => Promise.reject(new Error("it started without its beforeStart")));
  return { folder: await Promise.race([other, startedFirst]), clock, starting, started: () => ended };
};

const untilRetryWaits = ({ clock }: Checked) => expect.poll(() => isWaiting(clock, RETRY_MS), { interval: 5, timeout: START_LIMIT_MS }).toBe(true);

const expectCountsAsRunning = async ({ folder, starting }: Checked) => {
  expect((await starting).warnings).toEqual([]);
  expect(await exists(folder)).toBe(true);
};

const expectCountsAsEnded = async ({ folder, starting }: Checked) => {
  expect((await starting).warnings).toEqual([]);
  expect(await exists(folder)).toBe(false);
};

const untilStarted = ({ started }: Checked, message: string) => expect.poll(started, { interval: 5, timeout: START_LIMIT_MS, message }).toBe(true);

Given(
  "a process that starts checks the socket in another process's subfolder, to tell a running process from an ended one",
  (world: World) => {
    world.checked = [];
  },
);

Given("the check of another process's subfolder is refused", async (world: World) => {
  const checked = await startBesideOther(world, refuseChecks);
  await untilRetryWaits(checked);
  world.checked = [checked];
});

Then("the MCP server process checks again {int} ms later, {int} checks in all", async (world: World, ms: number, checks: number) => {
  const checked = onlyOne(world.checked, "starts");
  for (let check = 2; check <= checks; check++) {
    expect(isWaiting(checked.clock, ms), `before check ${check}`).toBe(true);
    expect(await exists(checked.folder), `before check ${check}`).toBe(true);
    expect(checked.started(), `before check ${check}`).toBe(false);
    await advance(checked.clock, ms);
    if (check < checks) await untilRetryWaits(checked);
  }
  await untilStarted(checked, `no check after ${checks}`);
});

Then("the subfolder counts as ended only when all {int} are refused", async (world: World) => {
  await expectCountsAsEnded(onlyOne(world.checked, "starts"));
});

Given("one of the 3 checks is answered", async (world: World) => {
  const second = onlyOne(world.checked, "starts");
  const first = await startBesideOther(world, (folder) => answerChecks(world, folder));
  const third = await startBesideOther(world, refuseChecks);
  await untilRetryWaits(third);
  await advance(third.clock, RETRY_MS);
  await untilRetryWaits(third);
  for (const checked of [second, third]) {
    await answerChecks(world, checked.folder);
    await advance(checked.clock, RETRY_MS);
  }
  world.checked = [first, second, third];
});

Then("it counts as running", async (world: World) => {
  expect(world.checked).toHaveLength(3);
  for (const [i, checked] of world.checked.entries()) {
    await untilStarted(checked, `check ${i + 1} answered`);
    await expectCountsAsRunning(checked);
  }
});

Given("the socket is gone", async (world: World) => {
  const atFirst = await startBesideOther(world, () => Promise.resolve());
  const later = await startBesideOther(world, refuseChecks);
  await untilRetryWaits(later);
  await onLocal((fs) => fs.remove(join(later.folder, ALIVE_SOCKET)));
  await advance(later.clock, RETRY_MS);
  world.checked = [atFirst, later];
});

Then("the subfolder counts as ended at once, without checking again", async (world: World) => {
  for (const checked of world.checked) {
    await untilStarted(checked, "without another wait");
    await expectCountsAsEnded(checked);
  }
});

const neverConnects = (world: World) => {
  const restore = () => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  };
  world.context.onTestFinished(restore);
  vi.spyOn(net, "connect").mockImplementation(() => new net.Socket());
  syncBuiltinESMExports();
  return restore;
};

Given(/^any other result \(no answer in time, another error\)$/, async (world: World) => {
  world.context.skip(runsAsRoot, "root can connect to every socket");
  const lockSocket = async (folder: string) => {
    await answerChecks(world, folder);
    await onLocal((fs) => fs.chmod(join(folder, ALIVE_SOCKET), 0o000));
  };
  const anotherError = await startBesideOther(world, lockSocket);
  await untilStarted(anotherError, "after another error");
  const restore = neverConnects(world);
  const noAnswer = await startBesideOther(world, refuseChecks);
  await expect.poll(() => isWaiting(noAnswer.clock, NO_ANSWER_MS), { interval: 5, timeout: START_LIMIT_MS }).toBe(true);
  await advance(noAnswer.clock, NO_ANSWER_MS - 1);
  expect(noAnswer.started(), "it waits until the time is over").toBe(false);
  await advance(noAnswer.clock, 1);
  await untilStarted(noAnswer, "after no answer");
  restore();
  world.checked = [anotherError, noAnswer];
});

Then("the subfolder counts as running and is left alone", async (world: World) => {
  expect(world.checked).toHaveLength(2);
  for (const checked of world.checked) {
    await expectCountsAsRunning(checked);
    expect(await exists(join(checked.folder, ALIVE_SOCKET))).toBe(true);
  }
});

/** A new folder that is the temporary folder (`TMPDIR`) until the scenario ends. */
export const ownTemporaryFolder = async (world: ScenarioWorld) => {
  const folder = await temporaryFolder(world, "sst-tmp-");
  vi.stubEnv("TMPDIR", folder);
  world.context.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  return folder;
};

const callApp = (f: Fixture) => f.callTool("api_get", { profile: "app", path: "/a" });

interface CleanUp {
  readonly name: string;
  readonly removes: (path: string) => boolean;
  readonly call: (server: Server) => Promise<CallToolResult>;
}

const CLEAN_UPS: ReadonlyArray<CleanUp> = [
  {
    name: "an ended process's subfolder",
    removes: (path) => basename(path) === "endedProcess0001",
    call: (server) => connect(server, "example-host-5"),
  },
  {
    name: "a control socket",
    removes: (path) => basename(path).startsWith("ctl-"),
    call: async (server) => {
      await connected(server, "example-host-5");
      return server.f.callTool("ssh_close", { host: "example-host-5" });
    },
  },
  {
    name: "a forward socket",
    removes: (path) => basename(path).startsWith("fwd-"),
    call: async (server) => {
      await openWithoutCredential(server);
      expect(textOf(await callApp(server.f))).toBe("HTTP 200 OK\nok");
      return server.f.callTool("ssh_close", { host: "example-host-4" });
    },
  },
  {
    name: "the askpass helper's temporary folder",
    removes: (path) => basename(path).startsWith("ssh-secrets-mcp-askpass-"),
    call: (server) => connect(server, "example-host-2"),
  },
];

const cleanUpWith = async (world: World, { name, removes, call }: CleanUp, fails: boolean) => {
  const paths: string[] = [];
  const fileSystem = failingFileSystem((method, path) => {
    if (method !== "remove" || !removes(path)) return undefined;
    paths.push(path);
    return fails ? "EACCES" : undefined;
  });
  const endedProcess = ({ controlDir }: { readonly controlDir: string }) =>
    onLocal((fs) => fs.makeDirectory(join(controlDir, "endedProcess0001"), { recursive: true, mode: 0o700 }));
  const { server } = await startWithOwnPrograms(world, { fileSystem, beforeStart: endedProcess });
  const result = await call(server);
  expect(result.isError ?? false, `${name}: ${textOf(result)}`).toBe(false);
  return { server, result: textOf(result), lines: [...server.f.warnings], path: onlyOne(paths, `removals of ${name}`) };
};

Given(
  /^a clean-up fails \(removing a control socket, a forward socket, the askpass helper's temporary folder, or an ended process's subfolder\)$/,
  async (world: World) => {
    await programsOf(world);
    await ownTemporaryFolder(world);
    const kept: Kept[] = [];
    for (const cleanUp of CLEAN_UPS) {
      const usual = await cleanUpWith(world, cleanUp, false);
      expect(usual.lines, cleanUp.name).toEqual([]);
      const { server, ...failed } = await cleanUpWith(world, cleanUp, true);
      kept.push({ name: cleanUp.name, ...failed, usualResult: usual.result });
      expect((await server.f.callTool("ssh_hosts")).isError ?? false, `${cleanUp.name}: the MCP server runs`).toBe(false);
      expect(await connected(server, "example-host-6"), `${cleanUp.name}: the MCP server runs`).toContain("example-host-6");
    }
    world.kept = kept;
    world.written = kept;
  },
);

Then("the call's result does not change, and the MCP server keeps running", (world: World) => {
  expect(world.kept).toHaveLength(CLEAN_UPS.length);
  for (const { name, result, usualResult } of world.kept) expect(result, name).toBe(usualResult);
});

const lineFor = (path: string, example: DocString) => example.toString().replace(/\/\S+(?=: )/, path);

Then("it writes one line to stderr naming the path and the error code:", (world: World, example: DocString) => {
  expect(world.written.length).toBeGreaterThan(0);
  for (const { name, lines, path } of world.written) expect(lines, name).toEqual([lineFor(path, example)]);
});

interface Closing {
  readonly name: string;
  readonly usualResult: RegExp;
  readonly earlierChecks: number;
  readonly prepare: (server: Server) => Promise<unknown>;
  readonly close: (server: Server) => Promise<string>;
}

const nothing = () => Promise.resolve();

const openKeyOnly = (server: Server) => connected(server, "example-host-5");

const CLOSINGS: ReadonlyArray<Closing> = [
  {
    name: "ssh_close",
    usualResult: /^Closed the Connection to 'example-host-5'\.$/,
    earlierChecks: 1,
    prepare: openKeyOnly,
    close: async ({ f }) => textOf(await f.callTool("ssh_close", { host: "example-host-5" })),
  },
  {
    name: "a failed ssh_connect",
    usualResult: /^'example-host-8' logs in as 'toor', whose user id is 0 \(root\)\. Closed the new Connection: /,
    earlierChecks: 1,
    prepare: nothing,
    close: async (server) => textOf(await connect(server, "example-host-8")),
  },
  {
    name: "a failed ssh_connect_root",
    usualResult: /^'example-host-5' logs in as 'keyuser', whose user id is not 0, so it is not root\. Closed the new Connection: /,
    earlierChecks: 1,
    prepare: nothing,
    close: async ({ f, docker }) => textOf(await f.callTool("ssh_connect_root", { host: "example-host-5", address: docker.address })),
  },
  {
    name: "a sudo leak",
    usualResult: /^SUDO PASSWORD EXPOSED: /,
    earlierChecks: 1,
    prepare: (server) => connected(server, "example-host-2"),
    close: async ({ f }) => textOf(await f.callTool("ssh_run_sudo", { host: "example-host-2", command: `echo ${CREDENTIAL}` })),
  },
  {
    name: "exit",
    usualResult: /^$/,
    earlierChecks: 0,
    prepare: openKeyOnly,
    close: async ({ f }) => {
      await f.close();
      return "";
    },
  },
];

const NO_FAULTS: Faults = { socketUnchecked: false, removeFails: false, clientCannotStart: false };

const expectNoConnectionOpen = async (f: Fixture, name: string) => {
  const hosts: unknown = JSON.parse(textOf(await f.callTool("ssh_hosts")));
  expect(hosts, name).toContainEqual(expect.objectContaining({ connection_open: false }));
  expect(hosts, name).not.toContainEqual(expect.objectContaining({ connection_open: true }));
};

const closeEach = async (world: World, faults: Faults): Promise<Omit<Kept, "usualResult">[]> => {
  let checksThatPass = Number.POSITIVE_INFINITY;
  let closedSocket = "";
  const fileSystem = failingFileSystem((method, path) => {
    if (!basename(path).startsWith("ctl-")) return undefined;
    if (method === "remove") return checksThatPass === 0 && faults.removeFails ? "EACCES" : undefined;
    if (method !== "access") return undefined;
    if (checksThatPass > 0) {
      checksThatPass -= 1;
      return undefined;
    }
    closedSocket = path;
    if (faults.clientCannotStart) vi.stubEnv("SST_TOO_LONG", "x".repeat(3_000_000));
    return faults.socketUnchecked ? "EACCES" : undefined;
  });
  const { server } = await startWithOwnPrograms(world, { fileSystem });
  const { f } = server;
  world.context.onTestFinished(() => {
    vi.unstubAllEnvs();
    spawnSync("pkill", ["-f", "--", f.socketDir]);
  });
  const closed: Omit<Kept, "usualResult">[] = [];
  for (const { name, usualResult, earlierChecks, prepare, close } of CLOSINGS) {
    await prepare(server);
    const before = f.warnings.length;
    checksThatPass = earlierChecks;
    const result = await close(server);
    expect(result, name).toMatch(usualResult);
    checksThatPass = Number.POSITIVE_INFINITY;
    vi.unstubAllEnvs();
    expect(dirname(closedSocket), name).toBe(f.socketDir);
    closed.push({ name, result, path: closedSocket, lines: f.warnings.slice(before) });
    if (!faults.removeFails) expect(await exists(closedSocket), `${name}: its control socket`).toBe(false);
    if (name !== "exit") await expectNoConnectionOpen(f, name);
    if (faults.clientCannotStart) {
      expect(mastersIn(f), `${name}: no ssh -O exit`).not.toEqual([]);
      spawnSync("pkill", ["-f", "--", f.socketDir]);
    }
    await expect.poll(() => mastersIn(f), { timeout: 10_000, message: `${name}: masters that got no ssh -O exit` }).toEqual([]);
    closedSocket = "";
  }
  return closed;
};

const closings = async (world: World): Promise<ReadonlyArray<Kept>> => {
  const usual = await closeEach(world, NO_FAULTS);
  for (const { name, lines } of usual) expect(lines, name).toEqual([]);
  const faulty = await closeEach(world, world.faults);
  return faulty.map((one, i) => ({ ...one, usualResult: usual[i]?.result ?? "" }));
};

Given(
  /^the MCP server closes a master \(after `ssh_close`(?:, whose earlier check of the control socket passed)?, after a failed `ssh_connect` or `ssh_connect_root`, after a sudo leak, or when it exits\)$/,
  (world: World) => {
    world.faults = NO_FAULTS;
  },
);

Given("the master's control socket exists but cannot be checked", (world: World) => {
  world.faults = { ...world.faults, socketUnchecked: true };
});

Given("removing that control socket then fails too", (world: World) => {
  world.faults = { ...world.faults, removeFails: true };
});

Given("the local ssh client cannot start for `ssh -O exit`", (world: World) => {
  world.faults = { ...world.faults, clientCannotStart: true };
});

const expectSameResults = (closed: ReadonlyArray<Kept>) => {
  expect(closed).toHaveLength(CLOSINGS.length);
  for (const { name, result, usualResult } of closed) expect(result, name).toBe(usualResult);
};

Then("it still sends `ssh -O exit`, the call's result does not change", async (world: World) => {
  const closed = await closings(world);
  expectSameResults(closed);
  world.written = closed;
});

Then("a second line names it, as `id-process-clean-up-fails` does", async (world: World) => {
  const closed = await closings(world);
  expectSameResults(closed);
  for (const { name, path, lines } of closed) {
    expect(lines, name).toEqual([`ssh-secrets-mcp: could not check ${path}: EACCES`, `ssh-secrets-mcp: could not remove ${path}: EACCES`]);
  }
});

Then("the call's result does not change", async (world: World) => {
  const closed = await closings(world);
  expectSameResults(closed);
  world.written = closed;
});

const TOO_LONG_ENVIRONMENT = "spawn E2BIG";

const lineForClient = (path: string, example: DocString) => {
  const line = lineFor(path, example);
  expect(line).toContain("spawn /usr/bin/ssh EAGAIN");
  return line.replace("spawn /usr/bin/ssh EAGAIN", TOO_LONG_ENVIRONMENT);
};

Then("the MCP server writes one line to stderr naming the control socket and the reason:", (world: World, example: DocString) => {
  expect(world.written.length).toBeGreaterThan(0);
  for (const { name, lines, path } of world.written) expect(lines, name).toEqual([lineForClient(path, example)]);
});

const ACCESS_TOKEN = "Access-Token-On-Disk-1";
const CLIENT_ID = "ssh-secrets-mcp";
const ENCODED_CREDENTIAL = Buffer.from(`${CLIENT_ID}:${CREDENTIAL}`).toString("base64");
const SECRETS = [CREDENTIAL, ENCODED_CREDENTIAL, ACCESS_TOKEN];

/** Node's file system, which copies each file to `folder` before it removes it. A file that it could not copy is in `notKept`. */
export const keepingRemoved = (folder: string, notKept: string[]): Layer.Layer<FileSystem.FileSystem> => {
  let removed = 0;
  const keep = (fs: FileSystem.FileSystem, path: string) =>
    Effect.gen(function* () {
      if (!(yield* fs.exists(path)) || (yield* fs.stat(path)).type === "Socket") return;
      yield* fs.copy(path, join(folder, String(++removed)));
    }).pipe(Effect.catch(({ message }) => Effect.sync(() => notKept.push(message))));
  return Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (fs) =>
      FileSystem.FileSystem.of({
        ...fs,
        remove: (path, options) => Effect.andThen(keep(fs, path), fs.remove(path, options)),
      }),
    ),
  ).pipe(Layer.provide(NodeFileSystem.layer));
};

const KEPT_ON_HOST = "/var/tmp/sst-kept";

const keepRemovedOnHost = (world: World, docker: DockerSshd) => {
  const script = `#!/bin/sh\\nfor f in "$@"; do [ -e "$f" ] && cp -a -- "$f" "$(mktemp -d ${KEPT_ON_HOST}/XXXXXX)"; done 2>/dev/null\\nexec /usr/bin/rm.real "$@"\\n`;
  docker.exec(`install -d -m 1777 ${KEPT_ON_HOST} && mv /usr/bin/rm /usr/bin/rm.real && printf '${script}' > /usr/bin/rm && chmod 0755 /usr/bin/rm`);
  world.context.onTestFinished(() => {
    docker.exec(`mv /usr/bin/rm.real /usr/bin/rm; rm -rf ${KEPT_ON_HOST} /srv/kept /root/.ssh-secrets-mcp-backups /home/*/.ssh-secrets-mcp-backups /var/backups/ssh-secrets-mcp /tmp/ssh-secrets-mcp-*`);
  });
};

/** The files in `folders`, but for those in `skipped`, that hold one of `secrets`. */
export const filesHolding = (folders: ReadonlyArray<string>, secrets: ReadonlyArray<string>, skipped: string) =>
  onLocal((fs) =>
    Effect.gen(function* () {
      const found: string[] = [];
      for (const folder of folders) {
        for (const name of yield* fs.readDirectory(folder, { recursive: true })) {
          const path = join(folder, name);
          if (path.startsWith(`${skipped}/`)) continue;
          const info = yield* fs.stat(path);
          if (info.type !== "File") continue;
          const text = Buffer.from(yield* fs.readFile(path)).toString("latin1");
          if (secrets.some((secret) => text.includes(secret))) found.push(path);
        }
      }
      return found;
    }),
  );

/** The files on the Host that hold one of `secrets`, one on each line. */
export const hostFilesHolding = (docker: DockerSshd, secrets: ReadonlyArray<string>) =>
  docker.exec(
    `grep -rlFs --devices=skip --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev ${secrets.map((secret) => `-e '${secret}'`).join(" ")} / || true`,
  );

const expectSearchesFind = async (docker: DockerSshd, folders: ReadonlyArray<string>, passStore: string) => {
  for (const secret of SECRETS) {
    const written = folders.map((folder) => join(folder, "search-check"));
    const onHost = `${KEPT_ON_HOST}/search-check`;
    for (const path of written) await onLocal((fs) => fs.writeFileString(path, `before ${secret} after`));
    docker.exec(`printf 'before %s after' '${secret}' > ${onHost}`);
    expect(await filesHolding(folders, SECRETS, passStore)).toEqual(written);
    expect(hostFilesHolding(docker, SECRETS).trim()).toBe(onHost);
    for (const path of written) await onLocal((fs) => fs.remove(path));
    docker.exec(`/usr/bin/rm.real ${onHost}`);
  }
};

const useEachSecret = async (server: Server) => {
  const { f, docker, api } = server;
  const host = "example-host-2";
  await openWithoutCredential(server);
  expect(await connected(server, host)).toMatch(/login: password from pass entry/);
  await onLocal((fs) => fs.writeFileString(join(f.workDir, "newer"), "newer"));
  const target = "/srv/kept/file";
  docker.exec("mkdir -p /srv/kept");
  const calls = [
    await f.callTool("ssh_run_sudo", { host, command: "id -u" }),
    await f.callTool("ssh_put_sudo", { host, local_path: "upload", remote_path: target }),
    await f.callTool("ssh_put_sudo", { host, local_path: "newer", remote_path: target }),
    await f.callTool("ssh_get_sudo", { host, remote_path: target, local_path: "copy" }),
  ];
  for (const profile of ["bearer", "basic", "granted"]) calls.push(await f.callTool("api_get", { profile, path: "/a" }));
  for (const result of calls) expect(result.isError ?? false, textOf(result)).toBe(false);
  expect(api.seen.map(({ headers }) => headers.authorization)).toEqual([
    `Bearer ${CREDENTIAL}`,
    `Basic ${ENCODED_CREDENTIAL}`,
    `Basic ${ENCODED_CREDENTIAL}`,
    `Bearer ${ACCESS_TOKEN}`,
  ]);
  expect((await f.callTool("ssh_close", { host })).isError ?? false).toBe(false);
};

const configWithEachAuth = (port: number, pass: string, gpg: string) => {
  const profile = (name: string, auth: string) =>
    `  ${name}:\n    host: example-host-4\n    base_url: http://localhost:${port}\n    auth: { ${auth}, entry: ${API_ENTRY} }\n    deny_paths: []\n`;
  return (
    "hosts:\n  example-host-2: { sudo: true }\n  example-host-4: { sudo: false }\n  example-host-5: { sudo: true }\n  example-host-8: { sudo: false }\n" +
    `pass_path: ${pass}\ngpg_path: ${gpg}\napi:\n` +
    profile("bearer", "type: bearer") +
    profile("basic", `type: basic, user: ${CLIENT_ID}`) +
    profile("granted", `type: client_credentials, token_path: /token, client_id: ${CLIENT_ID}`)
  );
};

Given("the MCP server runs", async (world: World) => {
  const programs = await programsOf(world);
  const [pass, gpg] = [await programs.add("own-pass", "pass"), await programs.add("own-gpg", "gpg")];
  const kept = await temporaryFolder(world, "sst-removed-");
  const temporary = await ownTemporaryFolder(world);
  const { port } = await testApi();
  const notKept: string[] = [];
  world.removedFiles = { temporary, kept, notKept };
  world.server = await startServer(world, "", { fileSystem: keepingRemoved(kept, notKept), config: configWithEachAuth(port, pass, gpg) });
  world.server.api.respond = (request, response) => {
    if (request.url !== "/token") return response.end("ok");
    response.setHeader("Content-Type", "application/json");
    return response.end(JSON.stringify({ access_token: ACCESS_TOKEN, token_type: "Bearer", expires_in: 3600 }));
  };
});

Then("no Credential and no Access token is ever written to disk, locally or on a Host", async (world: World) => {
  const { f, docker } = world.server;
  const { temporary, kept, notKept } = world.removedFiles;
  keepRemovedOnHost(world, docker);
  await useEachSecret(world.server);
  expect((await onLocal((fs) => fs.readDirectory(kept, { recursive: true }))).filter((name) => name.endsWith("askpass.sh"))).toHaveLength(1);
  expect(docker.exec(`ls ${KEPT_ON_HOST}`), "files removed on the Host").not.toBe("");
  expect(notKept, "removed files with no copy").toEqual([]);
  const folders = [f.dir, temporary, kept];
  const secretsOnDisk = { locally: await filesHolding(folders, SECRETS, f.passStore), onHost: hostFilesHolding(docker, SECRETS) };
  await expectSearchesFind(docker, folders, f.passStore);
  expect(secretsOnDisk).toEqual({ locally: [], onHost: "" });
});
