/**
 * Step definitions of `features/config.feature` on `~/.ssh/config` and the files it includes. The MCP server's home
 * folder is a temporary one: ssh expands `~`, and a path relative to `~/.ssh`, under `$HOME`. `ssh_hosts` shows what the
 * check found for example-host-2: it logs in with keys then password, or key-only when its own block sets
 * `IdentityFile`; its `User` is the local username, so it counts only when `~/.ssh/config` sets it.
 *
 * An ssh with other debug output is the real one, whose debug output goes through sed.
 */
import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { Given, Then } from "quickpickle";
import { expect, vi } from "vitest";
import { type Fixture, type FixtureOptions, onLocal, startFixture, textOf } from "../fixture.ts";
import { expectFailure, listHosts, onlyOne, type ProgramsWorld, programsOf, temporaryFolder } from "./example-hosts.ts";
import { localSshd, type ScenarioWorld } from "./servers.ts";

type Files = Readonly<Record<string, string>>;

interface Setup {
  readonly sshConfig: string;
  readonly files?: Files;
  readonly links?: Files;
  readonly nameInBytes?: string;
  readonly sshGBin?: string;
  readonly fileSystem?: NonNullable<FixtureOptions["fileSystem"]>;
}

interface Refused extends Omit<Setup, "sshConfig"> {
  readonly include: string;
  readonly arg?: string;
  readonly problem: string;
}

interface Placement {
  readonly sshConfig: (include: string) => string;
  readonly files: (include: string) => Files;
  readonly at: string;
}

interface Followed extends Setup {
  readonly name: string;
  readonly user: boolean;
  readonly keyOnlyFrom?: string;
}

interface Checked {
  readonly f: Fixture;
  readonly arg: string;
  readonly name: string;
}

interface World extends ProgramsWorld {
  followed: ReadonlyArray<Followed>;
  includes: ReadonlyArray<Refused>;
  placements: ReadonlyArray<Placement>;
  checked: ReadonlyArray<Checked>;
}

/** The world of the steps on `~/.ssh/config`. */
export type IncludeWorld = World;

const ME = userInfo().username;
const HOST = "example-host-2";
const ADDRESS = "192.0.2.10:22";
const BLOCK = `Host ${HOST}\n  HostName 192.0.2.10\n`;
/** A block of example-host-2 that sets `User`. */
export const WITH_USER = `${BLOCK}  User ${ME}\n`;
const USER = `User ${ME}\n`;
/** A line that makes a Host key-only when its own block has it. */
export const KEY = "IdentityFile ~/.ssh/id_example-host-2\n";
/** The start of each error of the check. */
export const CANNOT_TELL = `Cannot tell which files ~/.ssh/config includes for '${HOST}': `;

const ALIAS_VARIABLE = "SST_ALIAS";
const VARIABLE = `\${${ALIAS_VARIABLE}}`;

const includeLine = (include: string) => (include.startsWith("=") ? `Include${include}` : `Include ${include}`);

/** Write the file `path`, and make the folders above it. */
export const write = (path: string, text: string) =>
  onLocal((fs) => Effect.andThen(fs.makeDirectory(dirname(path), { recursive: true }), fs.writeFileString(path, text)));

/** An MCP server with only example-host-2, these files, and a home folder of its own, for which `<home>` stands in `sshConfig`. */
export const startWithFiles = async (
  world: ScenarioWorld,
  { sshConfig, files = {}, links = {}, nameInBytes, sshGBin, fileSystem }: Setup,
): Promise<Fixture> => {
  const home = await temporaryFolder(world, "sst-home-");
  const ssh = join(home, ".ssh");
  await onLocal((fs) => fs.makeDirectory(ssh));
  for (const [name, text] of Object.entries(files)) await write(join(ssh, name), text);
  for (const [name, target] of Object.entries(links)) await onLocal((fs) => fs.symlink(join(ssh, target), join(ssh, name)));
  if (nameInBytes !== undefined) execFileSync("/bin/sh", ["-c", `: > "$(printf '${nameInBytes}')"`], { cwd: join(ssh, "conf.d"), stdio: "pipe" });
  const f = await startFixture({
    config: `hosts:\n  ${HOST}: { sudo: false }\n`,
    sshConfig: sshConfig.replaceAll("<home>", home),
    passEntries: [`${HOST}/${ME}`],
    home,
    ...(sshGBin === undefined ? {} : { sshGBin }),
    ...(fileSystem === undefined ? {} : { fileSystem }),
  });
  world.context.onTestFinished(() => f.close());
  return f;
};

/** A program with this bash script, to run as `ssh -G`. */
export const fakeSsh = async (world: ScenarioWorld, script: string) => {
  const path = join(await temporaryFolder(world, "sst-ssh-"), "ssh");
  await onLocal((fs) => fs.writeFileString(path, `#!/bin/bash\n${script}\n`, { mode: 0o755 }));
  return path;
};

const sshWithDebugOutput = (world: World, ...edits: string[]) => {
  const edit = edits.map((one) => `-e '${one}'`).join(" ");
  return fakeSsh(world, `exec 3>&1\n/usr/bin/ssh "$@" 2>&1 1>&3 3>&- | sed ${edit} >&2\nexit "\${PIPESTATUS[0]}"`);
};

/** The file that plays `~/.ssh/config`. */
export const configOf = (f: Fixture) => join(f.dir, "ssh_config");

/** The only Host that `ssh_hosts` lists. */
export const listed = async (f: Fixture) => onlyOne(await listHosts(f), "Hosts");

/** The check found a `User` or not, and an `IdentityFile` in `keyOnlyFrom` or in no file. */
export const expectAccepted = async (f: Fixture, { name, user, keyOnlyFrom }: Omit<Followed, "sshConfig">) => {
  const entry = await listed(f);
  if (!user) {
    expect(entry["problem"], name).toMatch(/^~\/\.ssh\/config sets no User for 'example-host-2' in the Host's own block /);
    return;
  }
  expect(entry, name).not.toHaveProperty("problem");
  const login_method = keyOnlyFrom === undefined ? "keys then password" : "key-only";
  expect(entry, name).toMatchObject({ login_user: ME, address: ADDRESS, login_method });
  if (keyOnlyFrom !== undefined) {
    expect(entry["login_note"], name).toContain(`Its own Host block in ${keyOnlyFrom.replace("<config>", configOf(f))} sets IdentityFile`);
  }
};

const expectEachAccepted = async (world: World) => {
  expect(world.followed.length).toBeGreaterThan(0);
  for (const followed of world.followed) await expectAccepted(await startWithFiles(world, followed), followed);
};

/** The check failed with `problem`: `ssh_hosts` says so, and no tool logs in. */
export const expectCheckFails = async (f: Fixture, name: string, problem: string) => {
  expect(await listed(f), name).toEqual({ host: HOST, sudo_allowed: false, connection_open: false, problem });
  for (const tool of ["ssh_connect", "ssh_connect_root"]) {
    const result = await f.callTool(tool, { host: HOST, address: ADDRESS });
    expect(result.isError, `${tool}, ${name}`).toBe(true);
    expect(textOf(result), `${tool}, ${name}`).toBe(problem);
  }
  expect(await f.sockets(), name).toEqual([]);
};

const IN_OWN_BLOCK: Placement = { sshConfig: (include) => `${WITH_USER}  ${includeLine(include)}\n`, files: () => ({}), at: "<config> line 4" };

const IN_OTHER_BLOCKS: ReadonlyArray<Placement> = [
  { sshConfig: (include) => `Host other\n  ${includeLine(include)}\n${WITH_USER}`, files: () => ({}), at: "<config> line 2" },
  {
    sshConfig: () => `Host other\n  Include <home>/.ssh/other.conf\n${WITH_USER}`,
    files: (include) => ({ "other.conf": `${includeLine(include)}\n` }),
    at: "<home>/.ssh/other.conf line 1",
  },
];

/** The check fails for each of the `includes` of the world, at each of its `placements`. */
export const checkFailsForEach = async (world: World): Promise<void> => {
  expect(world.includes.length).toBeGreaterThan(0);
  const checked: Checked[] = [];
  for (const { include, arg = include, problem, files, ...setup } of world.includes) {
    for (const { sshConfig, files: placed, at } of world.placements) {
      const f = await startWithFiles(world, { ...setup, sshConfig: sshConfig(include), files: { ...files, ...placed(include) } });
      const name = `${includeLine(include)} at ${at}`;
      const expected = `${CANNOT_TELL}${problem}`
        .replace("<at>", `(Include at ${at})`)
        .replace("<arg>", () => arg)
        .replaceAll("<home>", f.home)
        .replaceAll("<config>", configOf(f));
      await expectCheckFails(f, name, expected);
      checked.push({ f, arg, name });
    }
  }
  world.checked = checked;
};

const THE_CHECK = "the check of whether a Host's own block sets `User` or `IdentityFile` reads `~\\/.ssh\\/config` and the files it includes";

Given(THE_CHECK, (world: World) => {
  world.includes = [];
  world.placements = [IN_OWN_BLOCK];
});

const SENTINEL = { "conf.d/not-matched.txt": `Host ${HOST}\n  Port 2222\n` };

const FOLLOWED: ReadonlyArray<Followed> = [
  {
    name: "a glob at the top level, relative to ~/.ssh",
    sshConfig: `Include conf.d/*.conf\n${BLOCK}`,
    files: { "conf.d/10-user.conf": `Host ${HOST}\n  ${USER}`, "conf.d/20-key.conf": `Host ${HOST}\n  ${KEY}`, ...SENTINEL },
    user: true,
    keyOnlyFrom: "~/.ssh/conf.d/20-key.conf",
  },
  {
    name: "a glob with a bracket set and ?, in the Host's own block",
    sshConfig: `${BLOCK}  Include ~/.ssh/conf.d/host-[ab]?.conf\n`,
    files: { "conf.d/host-a1.conf": USER, "conf.d/host-b2.conf": KEY, "conf.d/host-c1.conf": "Port 2222\n", "conf.d/host-a12.conf": "Port 2222\n" },
    user: true,
    keyOnlyFrom: "~/.ssh/conf.d/host-b2.conf",
  },
  {
    name: "a path relative to ~/.ssh, in the Host's own block",
    sshConfig: `${BLOCK}  Include user.conf\n  Include key.conf\n`,
    files: { "user.conf": USER, "key.conf": KEY },
    user: true,
    keyOnlyFrom: "~/.ssh/key.conf",
  },
  { name: "a path with ~, that sets User only", sshConfig: `${BLOCK}  Include ~/.ssh/user.conf\n`, files: { "user.conf": USER }, user: true },
  {
    name: "an absolute path",
    sshConfig: `${WITH_USER}  Include <home>/.ssh/key.conf\n`,
    files: { "key.conf": KEY },
    user: true,
    keyOnlyFrom: "~/.ssh/key.conf",
  },
  { name: "a Host * block", sshConfig: `Include all.conf\n${BLOCK}`, files: { "all.conf": `Host *\n  ${USER}  ${KEY}` }, user: true },
  {
    name: "lines before the first Host of a file included at the top level",
    sshConfig: `Include top.conf\n${WITH_USER}`,
    files: { "top.conf": KEY },
    user: true,
  },
  { name: "a User there", sshConfig: `Include top.conf\n${BLOCK}`, files: { "top.conf": USER }, user: false },
  {
    name: "a User from an Include in another Host's block, and in a block for the alias there",
    sshConfig: `Host other\n  Include other.conf\n${BLOCK}`,
    files: { "other.conf": `${USER}Host ${HOST}\n  ${USER}` },
    user: false,
  },
  {
    name: "an IdentityFile from an Include in another Host's block, and in a block for the alias there",
    sshConfig: `Host other\n  Include other.conf\n${WITH_USER}`,
    files: { "other.conf": `${KEY}Host ${HOST}\n  ${KEY}` },
    user: true,
  },
  {
    name: "a block for the alias in a file included in a pattern block that matches it",
    sshConfig: `Host example*\n  Include example.conf\n${BLOCK}`,
    files: { "example.conf": `Host ${HOST}\n  ${USER}  ${KEY}Host other\n` },
    user: true,
    keyOnlyFrom: "~/.ssh/example.conf",
  },
  {
    name: "a Host line in an included file ends the including block only in that file",
    sshConfig: `${BLOCK}  Include ends.conf\n  ${USER}  ${KEY}`,
    files: { "ends.conf": "Host other\n  Port 2222\n" },
    user: true,
    keyOnlyFrom: "<config>",
  },
  {
    name: "an Include in an included file",
    sshConfig: `${BLOCK}  Include outer.conf\n`,
    files: { "outer.conf": "Include conf.d/*.conf\n", "conf.d/inner.conf": `${USER}${KEY}` },
    user: true,
    keyOnlyFrom: "~/.ssh/conf.d/inner.conf",
  },
];

Given("`~\\/.ssh\\/config` and the files it includes", (world: World) => {
  world.followed = FOLLOWED;
});

Then(
  /^whether a Host's own block sets `User` or `IdentityFile` \(see `features\/connect\.feature`\) is read from them, following each `Include` as ssh does: globs, paths relative to `~\/\.ssh`, and an `Include` inside a `Host` block counting only for that block$/,
  expectEachAccepted,
);

Then(
  "the MCP server takes the list of included files from ssh itself, from the debug output of `ssh -vvv -G`",
  async (world: World) => {
    const reported = join(await temporaryFolder(world, "sst-reported-"), "reported.conf");
    await write(reported, KEY);
    const report = `printf 'debug3: %s line 4: Including file %s depth 0\\n' "$2" '${reported}' >&2`;
    const sshGBin = await fakeSsh(world, `printf '%s\\n' "$@" > "$0.args"\n/usr/bin/ssh "$@" || exit\n${report}`);
    const f = await startWithFiles(world, { sshConfig: `${WITH_USER}  Include ~nobody/reported.conf\n`, sshGBin });
    await expectAccepted(f, { name: "a file that only ssh names", user: true, keyOnlyFrom: reported });
    const args = await onLocal((fs) => fs.readFileString(`${sshGBin}.args`));
    expect(args.trimEnd().split("\n")).toEqual(expect.arrayContaining(["-vvv", "-G"]));
  },
);

const UNREPORTED =
  `ssh did not report <home>/.ssh/<file>, which exists <at>. Run 'ssh -vvv -G ${HOST}' and look for an 'Including file' line for it; ` +
  "if there is none, ssh's debug output has changed: report it.";

Given(
  /^an `Include` names a file that exists, or an accepted glob \(see `id-config-include-accepted-glob`\) matching one, but ssh reports no file for it$/,
  async (world: World) => {
    const [reportsNone, reportsOne] = [
      await sshWithDebugOutput(world, "/ Including file /d"),
      await sshWithDebugOutput(world, "/ Including file .*key\\.conf/d"),
    ];
    const unreported = (include: string, file: string, sshGBin: string, more: Files = {}): Refused => ({
      include,
      arg: file,
      files: { [file]: KEY, ...more },
      problem: UNREPORTED.replace("<file>", file),
      sshGBin,
    });
    world.includes = [
      unreported("conf.d/*.conf", "conf.d/a.conf", reportsNone),
      unreported("conf.d/host-[ab]?.conf", "conf.d/host-b1.conf", reportsNone),
      unreported("key.conf", "key.conf", reportsNone),
      unreported("~/.ssh/key.conf", "key.conf", reportsNone),
      unreported('"key.conf"', "key.conf", reportsNone),
      unreported("=key.conf", "key.conf", reportsNone),
      unreported("user.conf key.conf", "key.conf", reportsOne, { "user.conf": USER }),
      unreported("conf.d/*.conf", "conf.d/key.conf", reportsOne, { "conf.d/user.conf": USER }),
    ];
  },
);

Then("the check fails for that Host, saying it cannot tell which files `~\\/.ssh\\/config` includes", checkFailsForEach);

Then("it never treats the Host as if the file were not there", async (world: World) => {
  expect(world.checked).toHaveLength(world.includes.length * world.placements.length);
  for (const { f, arg, name } of world.checked) {
    await onLocal((fs) => fs.remove(join(f.home, ".ssh", arg)));
    await expectAccepted(f, { name: `${name}, once the file is not there`, user: true });
  }
});

const REPORTED_MISSING =
  "ssh reports <home>/.ssh/<file>, which does not exist <at>. ssh can write a name outside ASCII in another form: " +
  "give the file, and every folder above it, a name of ASCII characters.";

Given("ssh reports an included file under a name that does not exist", (world: World) => {
  world.context.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv("LC_ALL", "C");
  vi.stubEnv(ALIAS_VARIABLE, "caf\u00e9");
  const file = "caf\u00e9.conf";
  world.includes = [`${VARIABLE}.conf`, `~/.ssh/${VARIABLE}.conf`].map((include) => ({
    include,
    arg: file,
    files: { [file]: KEY },
    problem: REPORTED_MISSING.replace("<file>", "caf\\303\\251.conf"),
  }));
  world.placements = [IN_OWN_BLOCK, ...IN_OTHER_BLOCKS];
});

const NAMES_CONFIG = " Reading configuration data ";
const DEBUG_OUTPUT_CHANGED =
  "ssh's debug output has changed (it does not say it read <config>), so the MCP server cannot know what ssh read. " +
  "Report it, with the output of 'ssh -V'; meanwhile, copy the included blocks into ~/.ssh/config.";

Given(
  "`~\\/.ssh\\/config` has an `Include` line, and ssh's debug output does not name `~\\/.ssh\\/config` as read",
  async (world: World) => {
    const changed = [
      await sshWithDebugOutput(world, `/${NAMES_CONFIG}/d`),
      await sshWithDebugOutput(world, `s/${NAMES_CONFIG}/ Loading configuration /`),
      await sshWithDebugOutput(world, `s#${NAMES_CONFIG}.*#${NAMES_CONFIG}/etc/ssh/ssh_config#`),
      await sshWithDebugOutput(world, `/${NAMES_CONFIG}/d`, "/ Including file /d"),
    ];
    world.includes = changed.flatMap((sshGBin) => [
      { include: "key.conf", files: { "key.conf": KEY }, problem: DEBUG_OUTPUT_CHANGED, sshGBin },
      { include: "missing.conf", problem: DEBUG_OUTPUT_CHANGED, sshGBin },
    ]);
  },
);

Then(
  "the check fails for that Host, saying ssh's debug output has changed, so the MCP server cannot know what ssh read",
  checkFailsForEach,
);

Given("`~\\/.ssh\\/config` has no `Include` line", (world: World) => {
  const commented = "  # Include key.conf\n";
  world.followed = [
    { name: "key-only", sshConfig: `${WITH_USER}${commented}  ${KEY}`, user: true, keyOnlyFrom: "<config>" },
    { name: "keys then password", sshConfig: `${WITH_USER}${commented}`, user: true },
    { name: "no User", sshConfig: `${BLOCK}${commented}`, user: false },
  ];
});

Then("a missing `Reading configuration data` line changes nothing", async (world: World) => {
  const sshGBin = await sshWithDebugOutput(world, `/${NAMES_CONFIG}/d`);
  for (const followed of world.followed) {
    await expectAccepted(await startWithFiles(world, followed), followed);
    await expectAccepted(await startWithFiles(world, { ...followed, sshGBin }), followed);
  }
});

const holds = (reason: string) =>
  `the Include argument '<arg>' holds ${reason}, which ssh may expand differently <at>. Rewrite it as Operator-Guide.md, "\`Include\` lines", says.`;

const mayDiffer = (include: string, reason: string, file: string, arg = include): Refused => ({
  include,
  arg,
  files: { [file]: "" },
  problem: holds(reason),
});

const UNSURE: ReadonlyArray<Refused> = [
  mayDiffer("conf.d/[[:alpha:]]*.conf", "a character class in a bracket set", "conf.d/a.conf"),
  mayDiffer("conf.d/[x[:digit:]].conf", "a character class in a bracket set", "conf.d/1.conf"),
  mayDiffer("conf[./]d/a.conf", "a / inside a bracket set", "conf.d/a.conf"),
  mayDiffer("conf.d/[a.conf", "a [ with no closing ]", "conf.d/[a.conf"),
  mayDiffer("conf.d/[!].conf", "a [ with no closing ]", "conf.d/[!].conf"),
  mayDiffer("conf.d/a\\*.conf", "a backslash", "conf.d/a*.conf"),
  mayDiffer("conf.d/a\\\\b.conf", "a backslash", "conf.d/a\\b.conf", "conf.d/a\\b.conf"),
  mayDiffer("../shared/config", "a .. path part", "../shared/config"),
  mayDiffer("conf.d/../a.conf", "a .. path part", "a.conf"),
  mayDiffer("conf.d/missing/../*.conf", "a .. path part", "conf.d/a.conf"),
  mayDiffer("missing.conf conf.d/[[:alpha:]]*.conf", "a character class in a bracket set", "conf.d/a.conf", "conf.d/[[:alpha:]]*.conf"),
];

const unsure = (world: World) => {
  world.includes = UNSURE;
};

Given(
  /^an `Include` argument that the check cannot be sure to expand as ssh does: it holds any of a character class in a bracket set \(`\[\[:alpha:\]\]`; ssh's classes depend on the locale\), a `\/` inside a bracket set, a `\[` with no closing `\]`, a backslash, or a `\.\.` path part$/,
  unsure,
);

Given("an `Include` argument that the check cannot be sure to expand as ssh does, as in `id-config-include-unsure`", unsure);

Then("the check fails for that Host, naming the argument, the reason, and the file and line of the `Include`", checkFailsForEach);

Given("no file matches it", (world: World) => {
  world.includes = world.includes.map((include) => ({ ...include, files: { "conf.d/unrelated": "" } }));
});

Given("the `Include` is in a block that does not apply to the alias", (world: World) => {
  world.placements = IN_OTHER_BLOCKS;
});

Then("the check still fails for that Host, as in `id-config-include-unsure`", checkFailsForEach);

Given(
  /^an `Include` glob that has its glob characters \(`\*`, `\?`, `\[`\) in the last part of the path only; holds only ASCII letters, digits, `\.`, `_`, `-`, `\*`, `\?`, and bracket sets listing ASCII letters and digits only \(no ranges such as `\[a-z\]`, no `!` or `\^` negation\); holds no `\*\*`; does not start its last part with `\.`; and does not end with `\/`$/,
  (world: World) => {
    const globs = [
      { glob: "conf.d/*.conf", matched: "conf.d/a.conf" },
      { glob: "conf.d/10-*.conf", matched: "conf.d/10-key.conf" },
      { glob: "conf.d/host-[ab]?.conf", matched: "conf.d/host-b1.conf" },
      { glob: "conf.d/?a_B-[xY9].*", matched: "conf.d/0a_B-Y.conf" },
      { glob: "~/.ssh/conf.d/*", matched: "conf.d/any_NAME-1.txt" },
      { glob: "<home>/.ssh/conf.d/[a]", matched: "conf.d/a" },
      { glob: "*.conf", matched: "a.conf" },
    ];
    const hidden = { ".hidden.conf": "", "conf.d/.hidden.conf": "", "conf.d/.a": "", "conf.d/.a_B-Y.conf": "" };
    world.followed = globs.map(({ glob, matched }) => ({
      name: `Include ${glob}`,
      sshConfig: `${WITH_USER}  Include ${glob}\n`,
      files: { ...hidden, [matched]: KEY },
      user: true,
      keyOnlyFrom: `~/.ssh/${matched}`,
    }));
  },
);

Then("the check accepts the glob", expectEachAccepted);

const otherCharacter = (character: string) => `a character other than an ASCII letter, a digit, ., _, -, *, ? or / ('${character}')`;
const OTHER_MEMBER = "a bracket set listing a character other than an ASCII letter or digit";

const OTHER_GLOBS: ReadonlyArray<Refused> = [
  mayDiffer("*/config", "a glob character outside the last path part", "a/config"),
  mayDiffer("conf.?/x.conf", "a glob character outside the last path part", "conf.d/x.conf"),
  mayDiffer("conf.[d]/x.conf", "a glob character outside the last path part", "conf.d/x.conf"),
  mayDiffer("conf.d/*/", "a trailing /", "conf.d/sub/x.conf"),
  mayDiffer("conf.d/**.conf", "**", "conf.d/a.conf"),
  mayDiffer("conf.d/.*", "a last path part starting with .", "conf.d/.a.conf"),
  mayDiffer("conf.d/[!a].conf", "a negated bracket set", "conf.d/b.conf"),
  mayDiffer("conf.d/[^a].conf", "a negated bracket set", "conf.d/b.conf"),
  mayDiffer("conf.d/[a-c].conf", "a range in a bracket set", "conf.d/b.conf"),
  mayDiffer("conf.d/[.]a.conf", OTHER_MEMBER, "conf.d/.a.conf"),
  mayDiffer("conf.d/[a-].conf", OTHER_MEMBER, "conf.d/-.conf"),
  mayDiffer("conf.d/[é].conf", OTHER_MEMBER, "conf.d/a.conf"),
  mayDiffer("conf.d/{a,b}*.conf", otherCharacter("{"), "conf.d/a.conf"),
  mayDiffer("conf.d/a+*.conf", otherCharacter("+"), "conf.d/a+b.conf"),
  mayDiffer('"conf.d/a *.conf"', otherCharacter(" "), "conf.d/a b.conf", "conf.d/a *.conf"),
  mayDiffer("conf.d/café-*.conf", otherCharacter("é"), "conf.d/cafe.conf"),
  mayDiffer("café/*.conf", otherCharacter("é"), "conf.d/a.conf"),
];

Given("an `Include` glob that is not accepted, as in `id-config-include-accepted-glob`", (world: World) => {
  world.includes = OTHER_GLOBS;
});

const NON_ASCII =
  "ssh may match the Include argument '<arg>' differently against <home>/.ssh/conf.d, which holds a name outside ASCII <at>. " +
  "Rename or move the files there whose names are outside ASCII, even those the glob does not match.";

const IN_UTF_8 = ["caf\\303\\251.conf", "caf\\303\\251.txt", "cafe\\314\\201.conf"];
const NOT_UTF_8 = "a\\377.conf";

const allowsNamesNotInUtf8 = async (world: World) => {
  const folder = await temporaryFolder(world, "sst-names-");
  try {
    execFileSync("/bin/sh", ["-c", `: > "$(printf '${NOT_UTF_8}')"`], { cwd: folder, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
};

Given(
  /^an accepted glob is matched in a folder that holds a name with a byte outside ASCII \(an accented letter, or a name that is not valid UTF-8\)$/,
  async (world: World) => {
    const allowed = await allowsNamesNotInUtf8(world);
    expect(allowed, "only APFS refuses names that are not valid UTF-8").toBe(process.platform !== "darwin");
    world.includes = [...IN_UTF_8, ...(allowed ? [NOT_UTF_8] : [])].map((nameInBytes) => ({
      include: "conf.d/*.conf",
      files: { "conf.d/a.conf": "" },
      nameInBytes,
      problem: NON_ASCII,
    }));
  },
);

const namesFolder = (verb: "matches" | "names", folder: string) =>
  `the Include argument '<arg>' ${verb} the folder <home>/.ssh/${folder}, which ssh may read differently on another platform <at>. ` +
  "Change the Include so that it names files only.";

/** An `Include` in the Host's own block names a folder: a plain path or an accepted glob, links followed. */
export const givenIncludesOfFolders = (world: World) => {
  const elsewhere = { "elsewhere/x.conf": "" };
  world.placements = [IN_OWN_BLOCK];
  world.includes = [
    { include: "conf.d/*", files: { "conf.d/a.conf": "", "conf.d/sub/x.conf": "" }, problem: namesFolder("matches", "conf.d/sub") },
    {
      include: "conf.d/*",
      files: { "conf.d/a.conf": "", ...elsewhere },
      links: { "conf.d/sub": "elsewhere" },
      problem: namesFolder("matches", "conf.d/sub"),
    },
    { include: "conf.d", files: { "conf.d/a.conf": "" }, problem: namesFolder("names", "conf.d") },
    { include: "conf.d", files: elsewhere, links: { "conf.d": "elsewhere" }, problem: namesFolder("names", "conf.d") },
  ];
};

Given(/^an accepted glob matches a folder, or a plain path names one \(links followed\)$/, givenIncludesOfFolders);

Then("the check fails for that Host, as in `id-config-include-unsure`", checkFailsForEach);

Given(/^an `Include` argument with `%` tokens, environment variables \(`\$\{…\}`\) or `~user`$/, (world: World) => {
  world.context.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv(ALIAS_VARIABLE, HOST);
  const refusedWithoutTokens = ["%n/[[:alpha:]]*.conf", "%n/../*/x", `${VARIABLE}/[a-c].conf`, "~nobody/[[:alpha:]].conf"];
  const setsKeyByBothNames = (argument: string) => ({ [`${argument}.conf`]: KEY, [`${HOST}.conf`]: KEY });
  world.followed = [
    ...refusedWithoutTokens.map((argument) => ({ name: argument, sshConfig: `${WITH_USER}  Include ${argument}\n`, user: true })),
    ...["%n", VARIABLE].map((argument) => ({
      name: `${argument}.conf`,
      sshConfig: `${WITH_USER}  Include ${argument}.conf\n`,
      files: setsKeyByBothNames(argument),
      user: true,
      keyOnlyFrom: "~/.ssh/",
    })),
  ];
});

Then("it gets no check of its own", async (world: World) => {
  for (const { keyOnlyFrom, ...followed } of world.followed) {
    const f = await startWithFiles(world, followed);
    if (keyOnlyFrom === undefined) await expectAccepted(f, followed);
    else {
      const note: unknown = expect.stringContaining(`Its own Host block in ${keyOnlyFrom}`);
      expect(await listed(f), followed.name).toMatchObject({ login_user: ME, login_method: "key-only", login_note: note });
    }
  }
});

const SEPARATORS = ["=", " = ", "= ", " ="];
const withEquals = (config: string, separator: string) => config.replace(/^(\s*)(Host|Match|User|IdentityFile) /gm, `$1$2${separator}`);

Given(
  /^a `Host`, `Match`, `User` or `IdentityFile` line in that form \(`Host=example-host-2`, `User = example-user`, `IdentityFile= ~\/\.ssh\/id_example-host-2`\)$/,
  (world: World) => {
    world.followed = [
      { name: "User and IdentityFile", sshConfig: `${WITH_USER}  ${KEY}`, user: true, keyOnlyFrom: "<config>" },
      { name: "User only", sshConfig: WITH_USER, user: true },
      { name: "a block for another alias after it", sshConfig: `${WITH_USER}Host other\n  ${KEY}`, user: true },
      { name: "User in a block for another alias", sshConfig: `${BLOCK}Host other\n  ${USER}`, user: false },
      {
        name: "Match",
        sshConfig: `Host other\n  HostName 192.0.2.14\nMatch host ${HOST}\n  HostName 192.0.2.10\n  ${USER}  ${KEY}`,
        user: true,
        keyOnlyFrom: "<config>",
      },
    ];
  },
);

const expectNoPasswordOffered = async (world: World) => {
  const [sshd, programs] = [await localSshd(), await programsOf(world)];
  for (const separator of SEPARATORS) {
    const f = await startFixture({
      config: `hosts:\n  ${HOST}: { sudo: false }\npass_path: ${await programs.add("own-pass", "pass")}\n`,
      sshConfig: withEquals(sshd.hostBlock(HOST, { identityFile: sshd.otherKey }), separator),
      passEntries: [`${HOST}/${ME}`],
    });
    world.context.onTestFinished(() => f.close());
    const result = await f.callTool("ssh_connect", { host: HOST, address: sshd.address });
    expectFailure({ name: `IdentityFile${separator}…`, result }, /'example-host-2' is key-only .*: password login is off, and the key was refused/);
  }
  expect(await programs.runs()).toEqual([]);
};

Then("the check reads it as the same line written with spaces only", async (world: World) => {
  for (const { name, sshConfig, ...found } of world.followed) {
    const f = await startWithFiles(world, { sshConfig });
    await expectAccepted(f, { name, ...found });
    const withSpaces = await listed(f);
    for (const separator of SEPARATORS) {
      const line = withEquals(sshConfig, separator);
      expect(line).not.toBe(sshConfig);
      await onLocal((fs) => fs.writeFileString(configOf(f), line));
      expect(await listed(f), `${name}, with '${separator}'`).toEqual(withSpaces);
    }
  }
  await expectNoPasswordOffered(world);
});
