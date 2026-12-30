/**
 * Step definitions of `features/unreadable.feature` on `~/.ssh/config` and the files it includes. The real `ssh -G` reads
 * the same files. The tests name `~/.ssh/config` with `-F`. ssh then refuses a file that it cannot read, but without `-F`
 * it goes on without that file, as SSH_WITHOUT_F does.
 *
 * Each path is good at first, and the check then finds the Host's `User`. So a check that fails, or that finds something
 * else, does so because of the path.
 *
 * An `Unread` names what cannot be read (`path`), the operation of the MCP server that then fails (`method`, on `needs`), and
 * what the check says after CANNOT_TELL (`problem`).
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { Effect } from "effect";
import { Given, Then } from "quickpickle";
import { expect, vi } from "vitest";
import { failingFileSystem } from "../failing-file-system.ts";
import { type Fixture, onLocal } from "../fixture.ts";
import {
  CANNOT_TELL,
  checkFailsForEach,
  configOf,
  expectAccepted,
  expectCheckFails,
  fakeSsh,
  givenIncludesOfFolders,
  type IncludeWorld,
  KEY,
  listed,
  startWithFiles,
  WITH_USER,
  write,
} from "./config-include.ts";
import { HOST, SSH } from "./connect-hosts.ts";
import { lock } from "./example-hosts.ts";
import { type Break, breaksPaths, MISSING, NO_CODE, UNREADABLE } from "./unreadable-paths.ts";

type SshConfig = Parameters<typeof startWithFiles>[1];

interface Unread extends SshConfig {
  readonly name: string;
  readonly path: (f: Fixture) => string;
  readonly method: "readFile" | "stat";
  readonly needs: (f: Fixture) => string;
  readonly problem: (f: Fixture, code: string) => string;
  readonly keyOnlyFrom?: string;
}

interface Checked {
  readonly name: string;
  readonly f: Fixture;
  readonly problem: string;
}

/** The world of the scenarios on `~/.ssh/config`. */
export interface SshConfigWorld extends IncludeWorld {
  unread: ReadonlyArray<Checked>;
  folders: ReadonlyArray<{ readonly name: string; readonly f: Fixture; readonly folder: string; readonly keyOnly: boolean }>;
  globs: ReadonlyArray<{ readonly name: string; readonly f: Fixture }>;
}

const SSH_WITHOUT_F = `if [ -r "$2" ]; then exec ${SSH} "$@"; fi; shift 2; exec ${SSH} -F /dev/null "$@"`;

const ONLY_IN_TEST_HOME = 'case "$HOME" in */sst-home-*) ;; *) exit 99 ;; esac';

const FOLDER_VARIABLE = "SST_FOLDER";
const FOLDER = "conf.d";

const OPERATOR = "The Operator makes it";
const inHome = (name: string) => (f: Fixture) => join(f.home, ".ssh", name);
const unreadAt = (path: Unread["path"], at: (f: Fixture) => string): Unread["problem"] => (f, code) =>
  `${path(f)} cannot be read: ${code}${at(f)}. ${OPERATOR} readable by this OS user.`;
const atLine4 = (f: Fixture) => ` (Include at ${configOf(f)} line 4)`;

const uncheckedAt = (arg: string, verb: "names" | "matches"): Unread["problem"] => (f, code) =>
  `the Include argument '${arg.replace("<home>", f.home)}' ${verb} ${join(f.home, ".ssh", "conf.d", "key.conf")}, which cannot be checked: ${code}${atLine4(f)}. ` +
  `${OPERATOR}, and every folder above it, readable by this OS user.`;

const CONFIG_FILE: Unread = { name: "~/.ssh/config", sshConfig: WITH_USER, path: configOf, method: "readFile", needs: configOf, problem: unreadAt(configOf, () => "") };

const PLAIN_PATHS: ReadonlyArray<Unread> = ["conf.d/key.conf", "~/.ssh/conf.d/key.conf", "<home>/.ssh/conf.d/key.conf"].map((arg) => ({
  name: `Include ${arg}`,
  sshConfig: `${WITH_USER}  Include ${arg}\n`,
  files: { "conf.d/key.conf": KEY },
  keyOnlyFrom: "~/.ssh/conf.d/key.conf",
  path: inHome(FOLDER),
  method: "stat",
  needs: inHome("conf.d/key.conf"),
  problem: uncheckedAt(arg, "names"),
}));

const MATCHED: Unread = {
  name: "Include conf.d/*.conf",
  sshConfig: `${WITH_USER}  Include conf.d/*.conf\n`,
  files: { "conf.d/key.conf": KEY },
  keyOnlyFrom: "~/.ssh/conf.d/key.conf",
  path: inHome("conf.d/key.conf"),
  method: "stat",
  needs: inHome("conf.d/key.conf"),
  problem: uncheckedAt("conf.d/*.conf", "matches"),
};

const NAME_LIKE_ERROR = "Can't open user config file x";

const INCLUDED: ReadonlyArray<Unread> = [
  { include: "key.conf", files: { "key.conf": KEY }, at: atLine4 },
  { include: "key.conf\n  Include another", files: { "key.conf": KEY, another: "# read after it\n" }, at: atLine4 },
  { include: "*.conf", files: { "key.conf": KEY }, at: atLine4 },
  { include: `"${NAME_LIKE_ERROR}" key.conf`, files: { [NAME_LIKE_ERROR]: "# read before it\n", "key.conf": KEY }, at: atLine4 },
  {
    include: "outer",
    files: { outer: "# an Include in an included file\nInclude key.conf\n", "key.conf": KEY },
    at: (f: Fixture) => ` (Include at ${inHome("outer")(f)} line 2)`,
  },
].map(({ include, files, at }) => ({
  name: `the file of Include ${include}`,
  sshConfig: `${WITH_USER}  Include ${include}\n`,
  files,
  keyOnlyFrom: "~/.ssh/key.conf",
  path: inHome("key.conf"),
  method: "readFile",
  needs: inHome("key.conf"),
  problem: unreadAt(inHome("key.conf"), at),
}));

/** The check of each of `checked` failed, and no tool logs in. */
export const expectChecksFail = async (checked: ReadonlyArray<Checked>) => {
  for (const { name, f, problem } of checked) await expectCheckFails(f, name, `${CANNOT_TELL}${problem}`);
};

const foundBefore = ({ name, keyOnlyFrom }: Unread) => ({ name, user: true, ...(keyOnlyFrom === undefined ? {} : { keyOnlyFrom }) });

const breakEach = async (world: SshConfigWorld, breaks: Break, unread: ReadonlyArray<Unread>) => {
  const checked: Checked[] = [];
  const sshGBin = await fakeSsh(world, SSH_WITHOUT_F);
  for (const one of unread) {
    for (const code of UNREADABLE) {
      const f = await startWithFiles(world, { ...one, sshGBin });
      await expectAccepted(f, foundBefore(one));
      await breaks(one.path(f), code);
      checked.push({ name: `${one.name}, ${code}`, f, problem: one.problem(f, code) });
    }
  }
  return checked;
};

/** The permissions refuse each file once ssh has read it; and a plain `Include` path cannot be checked. */
export const unreadAfterSsh = async (world: SshConfigWorld, breaks: Break) => {
  const checked: Checked[] = [];
  for (const { file, one } of [{ file: "$2", one: CONFIG_FILE }, ...INCLUDED.map((included) => ({ file: "$HOME/.ssh/key.conf", one: included }))]) {
    const sshGBin = await fakeSsh(world, `${ONLY_IN_TEST_HOME}\nchmod 600 "${file}"; ${SSH} "$@"; status=$?; chmod 000 "${file}"; exit "$status"`);
    const f = await startWithFiles(world, { ...one, sshGBin });
    checked.push({ name: `${one.name}, after ssh`, f, problem: one.problem(f, "EACCES") });
  }
  return [...checked, ...(await breakEach(world, breaks, PLAIN_PATHS))];
};

const failEach = async (world: SshConfigWorld, unread: ReadonlyArray<Unread>) => {
  const checked: Checked[] = [];
  for (const one of unread) {
    let failing = "";
    const f = await startWithFiles(world, {
      ...one,
      fileSystem: failingFileSystem((method, path) => (method === one.method && path === failing ? NO_CODE : undefined)),
    });
    await expectAccepted(f, foundBefore(one));
    failing = one.needs(f);
    checked.push({ name: `${one.name}, ${NO_CODE}`, f, problem: one.problem(f, NO_CODE) });
  }
  return checked;
};

Given(
  "`~\\/.ssh\\/config` or a file it includes exists but cannot be read, or a plain `Include` path cannot be checked",
  async (world: SshConfigWorld) => {
    const breaks = await breaksPaths(world);
    world.unread = [
      ...(await breakEach(world, breaks, [CONFIG_FILE, ...PLAIN_PATHS])),
      ...(await failEach(world, [CONFIG_FILE, ...PLAIN_PATHS, MATCHED, ...INCLUDED])),
      ...(await breakEach(world, breaks, INCLUDED)),
    ];
  },
);

Then("the check of `features\\/config.feature` fails for that Host, naming the file and the error code", async (world: SshConfigWorld) => {
  expect(world.unread).toHaveLength(3 * (1 + PLAIN_PATHS.length + INCLUDED.length) + 1);
  await expectChecksFail(world.unread);
});

/** What is missing is no file to read: the check finds what the rest of `~/.ssh/config` says. */
export const expectNothingFrom = async (world: SshConfigWorld, breaks: Break) => {
  const sshGBin = await fakeSsh(world, SSH_WITHOUT_F);
  const includes = ["conf.d/*.conf", "conf.d/key.conf"].map((arg) => ({ name: `Include ${arg}`, sshConfig: `${WITH_USER}  Include ${arg}\n`, path: inHome(FOLDER), user: true }));
  for (const { name, sshConfig, path, user } of [{ name: "~/.ssh/config", sshConfig: WITH_USER, path: configOf, user: false }, ...includes]) {
    for (const code of MISSING) {
      const f = await startWithFiles(world, { sshConfig, files: { "conf.d/key.conf": KEY }, sshGBin });
      await breaks(path(f), code);
      await expectAccepted(f, { name: `${name}, ${code}`, user });
    }
  }
  for (const { name, sshConfig } of includes) {
    const f = await startWithFiles(world, { sshConfig, files: { "conf.d/other": "" }, links: { "conf.d/key.conf": "gone" } });
    expect(askSsh(f).stderr, name).toContain(`: Including file ${inHome("conf.d/key.conf")(f)} depth 0`);
    await expectAccepted(f, { name: `${name}, a link to a file that is missing`, user: true });
  }
};

const askSsh = (f: Fixture) => {
  const { status, stdout, stderr } = spawnSync(SSH, ["-F", configOf(f), "-vvv", "-G", HOST], { encoding: "utf8", env: { HOME: f.home, [FOLDER_VARIABLE]: FOLDER } });
  expect(status, stderr).toBe(0);
  return { stdout, stderr };
};

Given("`~\\/.ssh\\/config` or a file it includes is a folder", async (world: SshConfigWorld) => {
  world.context.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv(FOLDER_VARIABLE, FOLDER);
  const config = await startWithFiles(world, { sshConfig: WITH_USER });
  await expectAccepted(config, { name: "a file", user: true });
  await onLocal((fs) => Effect.andThen(fs.remove(configOf(config)), fs.makeDirectory(configOf(config))));
  const folders: SshConfigWorld["folders"][number][] = [{ name: "~/.ssh/config", f: config, folder: configOf(config), keyOnly: false }];
  for (const [arg, name] of [["%n", HOST], [`\${${FOLDER_VARIABLE}}`, FOLDER]] as const) {
    const f = await startWithFiles(world, { sshConfig: `${WITH_USER}  Include ${arg}\n  ${KEY}`, files: { [`${name}/x.conf`]: "User other\n" } });
    folders.push({ name: `Include ${arg}`, f, folder: join(f.home, ".ssh", name), keyOnly: true });
  }
  world.folders = folders;
});

Then("it is read as empty, as ssh reads it", async (world: SshConfigWorld) => {
  expect(world.folders).toHaveLength(3);
  for (const { name, f, folder, keyOnly } of world.folders) {
    const [bySsh, entry] = [askSsh(f), await listed(f)];
    if (keyOnly) expect(bySsh.stderr, name).toContain(`: Including file ${folder} depth 0`);
    await expectAccepted(f, { name, user: keyOnly, ...(keyOnly ? { keyOnlyFrom: "<config>" } : {}) });
    await onLocal((fs) => fs.remove(folder, { recursive: true }));
    await write(folder, "");
    expect(askSsh(f).stdout, `${name}, as an empty file`).toBe(bySsh.stdout);
    expect(await listed(f), `${name}, as an empty file`).toEqual(entry);
  }
});

Then(/^an `Include` that names a folder fails the check \(see `id-config-include-folder`\)$/, async (world: SshConfigWorld) => {
  givenIncludesOfFolders(world);
  await checkFailsForEach(world);
});

Given(/^the folder an accepted glob \(see `id-config-include-accepted-glob`\) is matched in cannot be read$/, async (world: SshConfigWorld) => {
  const breaks = await breaksPaths(world);
  const ways = [
    ...UNREADABLE.map((code) => ({ way: code, make: (folder: string) => breaks(folder, code) })),
    { way: "its own permissions", make: (folder: string) => lock(world, folder) },
  ];
  const globs: SshConfigWorld["globs"][number][] = [];
  for (const glob of ["conf.d/*.conf", "~/.ssh/conf.d/key?conf", "<home>/.ssh/conf.d/[k]ey.conf"]) {
    for (const { way, make } of ways) {
      const name = `Include ${glob}, ${way}`;
      const f = await startWithFiles(world, { sshConfig: `${WITH_USER}  Include ${glob}\n`, files: { "conf.d/key.conf": KEY } });
      await expectAccepted(f, { name, user: true, keyOnlyFrom: "~/.ssh/conf.d/key.conf" });
      await make(join(f.home, ".ssh", "conf.d"));
      globs.push({ name, f });
    }
  }
  world.globs = globs;
});

Then("the glob matches no files and the check does not fail for it", async ({ globs }: SshConfigWorld) => {
  expect(globs).toHaveLength(9);
  for (const { name, f } of globs) {
    const { stderr } = askSsh(f);
    expect(stderr, name).toMatch(/ line 4: include .*conf\.d\/\S+ matched no files$/m);
    expect(stderr, name).not.toContain("Including file ");
    await expectAccepted(f, { name, user: true });
  }
});
