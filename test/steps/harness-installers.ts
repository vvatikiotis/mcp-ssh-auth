/**
 * How the steps of `features/harness-setup.feature` run the installers: as the Operator does, with the command that
 * `package.json` gives the script (`pnpm setup:claude-code`, `pnpm setup:pi`), in a process of its own.
 *
 * The installers find the Operator's files through `os.homedir()`, which reads HOME, and through `PI_CODING_AGENT_DIR`.
 * Here both always name a folder in a temporary folder, and nothing else of the test's environment reaches an installer.
 * Node's permission model is the second guard: an installer can write in that temporary folder only.
 *
 * `claude` and `pi` are first in the PATH of an installer: programs that only record how they were run.
 */
import { execFile } from "node:child_process";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Option, Schema } from "effect";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { onLocal } from "../fixture.ts";
import { type DocString, exists, temporaryFolder } from "./example-hosts.ts";
import { fourAtATime } from "./process.ts";
import type { ScenarioWorld } from "./servers.ts";

/** Files by their path from a folder, with their text. */
export type Files = Readonly<Record<string, string>>;

/** An installer, and what it installs; paths of the Operator's files are relative to the home folder. */
export interface Installer {
  readonly name: string;
  /** Its script in `package.json`. */
  readonly script: string;
  /** The file of the Operator's settings that it adds to. */
  readonly settings: string;
  /** The files that this repository ships for it, relative to the clone. The first holds the settings, in JSON. */
  readonly shipped: readonly [string, ...string[]];
  /** The files it writes in the home folder, sorted; besides them, only a backup of the settings. */
  readonly installs: ReadonlyArray<string>;
  /** Settings of the Operator that it accepts. */
  readonly operatorSettings: string;
  /** The start of the command that registers the MCP server in the harness. */
  readonly register: string;
}

export const CLAUDE_CODE: Installer = {
  name: "Claude Code",
  script: "setup:claude-code",
  settings: ".claude/settings.json",
  shipped: ["harness/claude-code/settings.json"],
  installs: [".claude/settings.json"],
  operatorSettings: '{ "theme":   "dark" }',
  register: "claude mcp add --scope user ssh-secrets-mcp -- ",
};

/** pi's approval extension, as the installer writes it. */
export const EXTENSION = ".pi/agent/extensions/ssh-secrets-mcp-approvals.ts";

/** pi's rules, as this repository ships them, relative to the clone. */
export const SHIPPED_GUARDRAILS = "harness/pi/guardrails.json";
/** pi's approval extension, as this repository ships it, relative to the clone. */
export const SHIPPED_EXTENSION = "harness/pi/ssh-secrets-mcp-approvals.ts";

export const PI: Installer = {
  name: "pi",
  script: "setup:pi",
  settings: ".pi/agent/extensions/guardrails.json",
  shipped: [SHIPPED_GUARDRAILS, SHIPPED_EXTENSION],
  installs: [".pi/agent/extensions/guardrails.json", EXTENSION],
  operatorSettings: '{ "applyBuiltinDefaults":   true }',
  register: "pi mcp add ssh-secrets-mcp -- ",
};

export const INSTALLERS: ReadonlyArray<Installer> = [CLAUDE_CODE, PI];

/** The MCP server's config file. */
export const CONFIG = ".config/ssh-secrets-mcp/config.yaml";

/** An Operator's account. */
export interface Account {
  /** A temporary folder, with everything of the account: an installer can write nowhere else. */
  readonly root: string;
  readonly home: string;
}

/** How an installer is started. */
export interface Start {
  /** The clone of this repository that it runs in. */
  readonly clone: string;
  readonly node: string;
  /** Node arguments before the installer, such as `importing` makes. */
  readonly nodeArgs: ReadonlyArray<string>;
  readonly workingDirectory: string;
}

/** This repository. */
export const REPO = join(import.meta.dirname, "..", "..");

/** With this repository and the node of the tests, as `pnpm` does. */
export const AS_USUAL: Start = { clone: REPO, node: process.execPath, nodeArgs: [], workingDirectory: REPO };

/** How a program ended; `status` is null when a signal ended it. */
export interface Ran {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const RUN_LIMIT_MS = 30_000;

/** Run a program to its end, with exactly this environment. */
export const execute = (
  file: string,
  args: ReadonlyArray<string>,
  options: { readonly env: Readonly<Record<string, string>>; readonly cwd: string },
): Promise<Ran> =>
  new Promise((resolve) => {
    const child = execFile(file, args, { ...options, timeout: RUN_LIMIT_MS, killSignal: "SIGKILL" }, (_, stdout, stderr) => {
      resolve({ status: child.exitCode, stdout, stderr });
    });
  });

/** Write each file, with the folders it is in. */
export const writeFiles = (folder: string, files: Files) =>
  onLocal((fs) =>
    Effect.forEach(
      Object.entries(files),
      ([path, text]) =>
        Effect.andThen(fs.makeDirectory(dirname(join(folder, path)), { recursive: true }), fs.writeFileString(join(folder, path), text)),
      { discard: true },
    ),
  );

/** The text of a file. */
export const readText = (path: string) => onLocal((fs) => fs.readFileString(path));

/** The JSON in a file. */
export const readJson = async (path: string): Promise<unknown> => JSON.parse(await readText(path));

/** What is at a path. */
export interface Entry {
  readonly type: string;
  /** Its permission bits, in octal. */
  readonly permissions: string;
  /** The text of a file, or where a link leads; empty for anything else. */
  readonly text: string;
  /** When a file was written. */
  readonly written: Option.Option<Date>;
}

/** Everything in a folder, by its path from there. */
export type Tree = Readonly<Record<string, Entry>>;

/** Everything that is now in a folder. Links are not followed: the clone has one to node_modules. */
export const treeOf = (folder: string): Promise<Tree> =>
  onLocal((fs) =>
    Effect.gen(function* () {
      const tree: Record<string, Entry> = {};
      const left = [""];
      for (let inside = left.pop(); inside !== undefined; inside = left.pop()) {
        for (const child of yield* fs.readDirectory(join(folder, inside))) {
          const name = join(inside, child);
          const path = join(folder, name);
          const { type, mode, mtime } = yield* fs.lstat(path);
          const text = type === "File" ? yield* fs.readFileString(path) : type === "SymbolicLink" ? yield* fs.readLink(path) : "";
          tree[name] = { type, permissions: (mode & 0o7777).toString(8), text, written: type === "File" ? mtime : Option.none() };
          if (type === "Directory") left.push(name);
        }
      }
      return tree;
    }),
  );

/** The paths of the files that are now in a folder, from there, sorted. */
export const filesIn = async (folder: string) =>
  Object.entries(await treeOf(folder))
    .filter(([, { type }]) => type === "File")
    .map(([path]) => path)
    .sort();

const RECORDER = `#!/bin/sh
printf '%s\\n' "\${0##*/}" "$@" >> "\${0%/*}/../programs-run"
`;

/** A new account whose home folder holds these files; `<home>` in a text is the home folder. */
export const newAccount = async (world: ScenarioWorld, files: Files): Promise<Account> => {
  const root = await temporaryFolder(world, "sst-install-");
  const home = join(root, "home");
  await onLocal((fs) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(home);
      yield* fs.makeDirectory(join(root, "programs"));
      for (const name of ["claude", "pi"]) yield* fs.writeFileString(join(root, "programs", name), RECORDER, { mode: 0o755 });
    }),
  );
  await writeFiles(home, Object.fromEntries(Object.entries(files).map(([path, text]) => [path, text.replaceAll("<home>", home)])));
  return { root, home };
};

const environmentOf = ({ root, home }: Account) => ({ HOME: home, PATH: `${join(root, "programs")}:/usr/bin:/bin`, TMPDIR: root });

/** What `claude` and `pi` were run with so far, one line for each word; empty when neither was run. */
export const programsRun = async ({ root }: Account) => {
  const record = join(root, "programs-run");
  return (await exists(record)) ? (await readText(record)).trimEnd().split("\n") : [];
};

/** Run a shell command on the account, as the Operator does in a terminal. */
export const runInShell = (account: Account, command: string) =>
  execute("/bin/sh", ["-c", command], { env: environmentOf(account), cwd: account.home });

const refuseUnlessTemporary = async (account: Account, folders: ReadonlyArray<string>) => {
  const temporary = await onLocal((fs) => fs.realPath(tmpdir()));
  const root = await onLocal((fs) => fs.realPath(account.root));
  for (const folder of folders) {
    if (!root.startsWith(`${temporary}/`) || !folder.startsWith(`${root}/`) || folder === userInfo().homedir) {
      throw new Error(`${folder} is not in a temporary folder of the test: the installer is not run`);
    }
  }
};

const decodePackage = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) })));

const scriptFileOf = async ({ script }: Installer, clone: string) => {
  const command = decodePackage(await readText(join(clone, "package.json"))).scripts[script];
  const file = /^node (\S+)$/.exec(command ?? "")?.[1];
  if (file === undefined) throw new Error(`package.json: ${script} is not \`node <file>\`: ${String(command)}`);
  return join(clone, file);
};

const runWith = async (account: Account, installer: Installer, start: Start, environment: Readonly<Record<string, string>>) => {
  const args = [
    "--permission",
    "--allow-fs-read=*",
    `--allow-fs-write=${account.root}/*`,
    "--allow-child-process",
    "--disable-warning=SecurityWarning",
    ...start.nodeArgs,
    await scriptFileOf(installer, start.clone),
  ];
  return execute(start.node, args, { env: { ...environmentOf(account), ...environment }, cwd: start.workingDirectory });
};

/** Run the installer on the account; refuses when its home folder is not a temporary one. */
export const runInstaller = async (account: Account, installer: Installer, start: Start): Promise<Ran> => {
  await refuseUnlessTemporary(account, [account.home]);
  return runWith(account, installer, start, {});
};

/** As `runInstaller`, for pi, with `PI_CODING_AGENT_DIR` at `folder`, which must be a temporary one too. */
export const runPiInstallerIn = async (account: Account, folder: string): Promise<Ran> => {
  await refuseUnlessTemporary(account, [account.home, folder]);
  return runWith(account, PI, AS_USUAL, { PI_CODING_AGENT_DIR: folder });
};

/** Run the installer on the account; it must succeed. Returns what it printed. */
export const install = async (account: Account, installer: Installer, start: Start): Promise<string> => {
  const { status, stdout, stderr } = await runInstaller(account, installer, start);
  expect({ status, stderr }, installer.name).toEqual({ status: 0, stderr: "" });
  return stdout;
};

/** An installer to run on an account of its own. */
export interface Case {
  readonly name: string;
  readonly installer: Installer;
  readonly start: Start;
  /** The files in the home folder, as for `newAccount`. */
  readonly files: Files;
  /** Changes the account before the installer runs. */
  readonly prepare: (account: Account) => Promise<void>;
  /** The mode of paths in the home folder while the installer runs. */
  readonly locked: Readonly<Record<string, number>>;
}

/** An installer that runs as usual, on an account with the Operator's settings, a config file and `files`, which can replace either. */
export const caseOf = (name: string, installer: Installer, files: Files): Case => ({
  name: `${installer.name}: ${name}`,
  installer,
  start: AS_USUAL,
  files: { [installer.settings]: installer.operatorSettings, [CONFIG]: "hosts: {}\n", ...files },
  prepare: () => Promise.resolve(),
  locked: {},
});

/** What one run did to the account. */
export interface Outcome<C extends Case> {
  readonly one: C;
  readonly account: Account;
  readonly before: Tree;
  readonly after: Tree;
  readonly ran: Ran;
}

const tryOne = async <C extends Case>(world: ScenarioWorld, one: C): Promise<Outcome<C>> => {
  const { installer, files, start, locked } = one;
  const account = await newAccount(world, files);
  await one.prepare(account);
  const before = await treeOf(account.home);
  const unlocks: (() => Promise<void>)[] = [];
  for (const [path, mode] of Object.entries(locked)) {
    const target = join(account.home, path);
    const usual = await onLocal((fs) => Effect.map(fs.stat(target), (stats) => stats.mode & 0o7777));
    const unlock = () => onLocal((fs) => fs.chmod(target, usual));
    world.context.onTestFinished(unlock);
    unlocks.push(unlock);
    await onLocal((fs) => fs.chmod(target, mode));
  }
  const ran = await runInstaller(account, installer, start);
  for (const unlock of unlocks) await unlock();
  return { one, account, before, after: await treeOf(account.home), ran };
};

/** Run each case. */
export const tryEach = <C extends Case>(world: ScenarioWorld, cases: ReadonlyArray<C>): Promise<Outcome<C>[]> =>
  fourAtATime(cases, (one) => tryOne(world, one));

/** An installer that must refuse with an error. */
export interface Refusal extends Case {
  /** The error text after "Nothing installed. "; `<home>` in it is the home folder, and `<problem>` as in `errorOf`. */
  readonly error: string;
}

const PROBLEM_IN_YAML = /(?<=: not valid YAML: )[A-Z][^\n]* at line \d+, column \d+(?=\. )/;

/** What an installer wrote to stderr; in the error on a file that is not YAML, `<problem>` for what the YAML parser says of it. */
export const errorOf = ({ stderr }: Ran) => stderr.replace(PROBLEM_IN_YAML, "<problem>");

/** Every installer stopped with its error, and the home folder is as it was. */
export const expectRefused = (outcomes: ReadonlyArray<Outcome<Refusal>>) => {
  expect(outcomes.length).toBeGreaterThan(0);
  for (const { one, account, before, after, ran } of outcomes) {
    const stderr = `Nothing installed. ${one.error.replaceAll("<home>", account.home)}\n`;
    expect({ ...ran, stderr: errorOf(ran) }, one.name).toEqual({ status: 1, stdout: "", stderr });
    expect(after, one.name).toEqual(before);
  }
};

/** Every installer installed its settings, and changed the file they go in. */
export const expectInstalled = (outcomes: ReadonlyArray<Outcome<Case>>) => {
  expect(outcomes.length).toBeGreaterThan(0);
  for (const { one, before, after, ran } of outcomes) {
    expect({ status: ran.status, stderr: ran.stderr }, one.name).toEqual({ status: 0, stderr: "" });
    expect(after[one.installer.settings], one.name).not.toEqual(before[one.installer.settings]);
  }
};

/** Every installer wrote this error text of `features/`, whose home folder is `/Users/example-user`. */
export const expectExampleError = (outcomes: ReadonlyArray<Outcome<Case>>, error: DocString) => {
  expect(outcomes.length).toBeGreaterThan(0);
  for (const { one, account, ran } of outcomes) {
    expect(ran.stderr, one.name).toBe(`${error.toString().replaceAll("/Users/example-user", account.home)}\n`);
  }
};

/** The world of a scenario on the installers. */
export interface InstallersWorld extends ScenarioWorld {
  installers: ReadonlyArray<Installer>;
  /** The runs that had to be refused. */
  refused: ReadonlyArray<Outcome<Refusal>>;
}

Given("an installer runs", (world: InstallersWorld) => {
  world.installers = INSTALLERS;
});

Given("the Claude Code installer runs", (world: InstallersWorld) => {
  world.installers = [CLAUDE_CODE];
});

Given("the pi installer runs", (world: InstallersWorld) => {
  world.installers = [PI];
});

Then("the installer stops and writes nothing", ({ refused }: InstallersWorld) => {
  expectRefused(refused);
});
