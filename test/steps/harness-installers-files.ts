/**
 * Step definitions of the scenarios of `features/harness-setup.feature` on the files that the installers read and
 * write: those of the Operator that cannot be used, those that this repository ships, and the approval extension of pi.
 *
 * The permissions, folders and links that stop an installer are real ones. The approval extension is read before
 * anything is written: there, the shipped extension is a FIFO, so the installer waits in the middle of reading it while
 * the home folder is copied.
 */
import { spawnSync } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { Effect } from "effect";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { onLocal, runsAsRoot } from "../fixture.ts";
import { importing } from "../main-process.ts";
import { copyRepo } from "../repo-copy.ts";
import { type DocString, onlyOne, temporaryFolder } from "./example-hosts.ts";
import {
  type Account,
  AS_USUAL,
  type Case,
  caseOf,
  CLAUDE_CODE,
  CONFIG,
  execute,
  expectRefused,
  EXTENSION,
  type Files,
  install,
  type Installer,
  type InstallersWorld,
  newAccount,
  type Outcome,
  PI,
  readText,
  type Refusal,
  REPO,
  runInShell,
  SHIPPED_EXTENSION,
  SHIPPED_GUARDRAILS,
  treeOf,
  tryEach,
} from "./harness-installers.ts";
import type { ScenarioWorld } from "./servers.ts";

interface World extends InstallersWorld {
  backedUp: ReadonlyArray<Outcome<Refusal>>;
  withoutExtension: Outcome<Case>;
  clone: string;
}

const MAKE_READABLE = "Make it readable by this OS user and run this again.";
const MAKE_WRITABLE = "Make its folder writable by this OS user and run this again.";
const FIX_THAT = "Fix that and run this again.";

const OLD_BACKUP = '{ "an older": "backup" }';

const link = (target: string, path: string) => ({ home }: Account) => onLocal((fs) => fs.symlink(target, join(home, path)));

const onlyFiles = (one: Refusal, files: Files): Refusal => ({ ...one, files });

const refusals = (installer: Installer): Refusal[] => {
  const { settings, operatorSettings } = installer;
  const refusal = (path: string, problem: string): Refusal => ({ ...caseOf(`${path} ${problem}`, installer, {}), error: `<home>/${path}: cannot be ${problem}` });
  const config = { [CONFIG]: "hosts: {}\n" };
  const theirs = { [settings]: operatorSettings };
  return [
    onlyFiles(refusal(settings, `read (EISDIR). ${FIX_THAT}`), { ...config, [`${settings}/keep`]: "" }),
    onlyFiles(refusal(settings, `read (ENOTDIR). ${FIX_THAT}`), { ...config, [dirname(settings)]: "a file" }),
    { ...onlyFiles(refusal(settings, `read (ELOOP). ${FIX_THAT}`), { ...config, [`${dirname(settings)}/other`]: "" }), prepare: link(basename(settings), settings) },
    onlyFiles(refusal(CONFIG, `read (EISDIR). ${FIX_THAT}`), { ...theirs, [`${CONFIG}/keep`]: "" }),
    onlyFiles(refusal(CONFIG, `read (ENOTDIR). ${FIX_THAT}`), { ...theirs, [dirname(CONFIG)]: "a file" }),
    onlyFiles(refusal(`${settings}.bak`, `written (EISDIR). ${FIX_THAT}`), { ...config, ...theirs, [`${settings}.bak/keep`]: "" }),
  ];
};

const refusalsByPermissions = (installer: Installer): Refusal[] => {
  const { settings, operatorSettings } = installer;
  const refusal = (locked: string, mode: number, path: string, problem: string): Refusal => ({
    ...caseOf(`${locked} with mode ${mode.toString(8)}: ${path}`, installer, {}),
    locked: { [locked]: mode },
    error: `<home>/${path}: cannot be ${problem}`,
  });
  const [folder, config] = [dirname(settings), { [CONFIG]: "hosts: {}\n" }];
  return [
    refusal(settings, 0o000, settings, `read (EACCES). ${MAKE_READABLE}`),
    refusal(folder, 0o000, settings, `read (EACCES). ${MAKE_READABLE}`),
    refusal(CONFIG, 0o000, CONFIG, `read (EACCES). ${MAKE_READABLE}`),
    refusal(dirname(CONFIG), 0o000, CONFIG, `read (EACCES). ${MAKE_READABLE}`),
    onlyFiles(refusal(".", 0o555, folder, `created (EACCES). ${MAKE_WRITABLE}`), config),
    refusal(folder, 0o555, `${settings}.bak`, `written (EACCES). ${MAKE_WRITABLE}`),
    onlyFiles(refusal(`${settings}.bak`, 0o444, `${settings}.bak`, `written (EACCES). ${MAKE_WRITABLE}`), {
      ...config,
      [settings]: operatorSettings,
      [`${settings}.bak`]: OLD_BACKUP,
    }),
    onlyFiles(refusal(folder, 0o555, settings, `written (EACCES). ${MAKE_WRITABLE}`), { ...config, [`${folder}/other`]: "" }),
  ];
};

const refusedAfterBackup = (installer: Installer): Refusal => {
  const { settings } = installer;
  return {
    ...caseOf("the settings cannot be written after the backup", installer, { [`${settings}.bak`]: OLD_BACKUP }),
    locked: { [dirname(settings)]: 0o555 },
    error: `<home>/${settings}: cannot be written (EACCES). ${MAKE_WRITABLE}`,
  };
};

Given("a file it reads exists but cannot be read, or a folder or file it writes cannot be created or written", async (world: World) => {
  const { installers } = world;
  world.refused = await tryEach(world, [...installers.flatMap(refusals), ...(runsAsRoot ? [] : installers.flatMap(refusalsByPermissions))]);
  world.backedUp = await tryEach(world, runsAsRoot ? [] : installers.map(refusedAfterBackup));
});

Then("it stops, naming it and the error code, and changes none of the Operator's settings", ({ installers, refused, backedUp }: World) => {
  expectRefused(refused);
  if (runsAsRoot) return;
  expect(backedUp).toHaveLength(installers.length);
  for (const outcome of backedUp) {
    const { installer } = outcome.one;
    const backup = `${installer.settings}.bak`;
    const { [backup]: old, ...before } = outcome.before;
    const { [backup]: saved, ...after } = outcome.after;
    expect(old?.text).toBe(OLD_BACKUP);
    expect(saved?.text).toBe(installer.operatorSettings);
    expectRefused([{ ...outcome, before, after }]);
  }
});

const extensionNotWritten = async (world: ScenarioWorld) =>
  onlyOne(await tryEach(world, [caseOf("a folder at the path of the approval extension", PI, { [`${EXTENSION}/keep`]: "x" })]), "outcomes");

const expectOnlyGuardrails = async (world: ScenarioWorld, { before, after }: Outcome<Case>) => {
  const usual = onlyOne(await tryEach(world, [caseOf("as usual", PI, {})]), "outcomes");
  const [settings, backup] = [PI.settings, `${PI.settings}.bak`];
  const { [settings]: installed, [backup]: saved, ...others } = after;
  const { [settings]: operators, ...othersBefore } = before;
  expect(installed?.text).toBe(await readText(join(usual.account.home, settings)));
  expect(saved?.text).toBe(PI.operatorSettings);
  expect(operators?.text).toBe(PI.operatorSettings);
  expect(others).toEqual(othersBefore);
};

Then(
  /^there is one exception: when only the write of the approval extension fails, the guardrails rules stay installed \(see `id-harness-setup-pi-installer-extension-write-fails`\)$/,
  async (world: World) => {
    const outcome = await extensionNotWritten(world);
    expect(outcome.ran.status).toBe(1);
    await expectOnlyGuardrails(world, outcome);
  },
);

Given("only the write of the approval extension fails", async (world: World) => {
  world.withoutExtension = await extensionNotWritten(world);
});

Then("it says that the guardrails rules are installed and the approval extension is not", async (world: World) => {
  const { account: { home }, ran } = world.withoutExtension;
  expect({ status: ran.status, stdout: ran.stdout }).toEqual({ status: 1, stdout: "" });
  const start = `Installed the guardrails rules in ${home}/${PI.settings}, but not the approval extension. ${home}/${EXTENSION}: cannot be written (EISDIR). ${FIX_THAT} `;
  expect(ran.stderr.slice(0, start.length)).toBe(start);
  await expectOnlyGuardrails(world, world.withoutExtension);
});

Then("it says that the Operator must not register or use the MCP server in pi until a rerun succeeds", async (world: World) => {
  const { account, ran } = world.withoutExtension;
  expect(ran.stderr).toMatch(
    / Do not register or use the MCP server in pi until this installer succeeds: without the approval extension, pi does not ask the Operator before the MCP server's tools run\. An approval extension installed earlier, if any, is still in place, unchanged\.\n$/,
  );
  await onLocal((fs) => fs.remove(join(account.home, EXTENSION), { recursive: true }));
  await install(account, PI, AS_USUAL);
  expect(await readText(join(account.home, EXTENSION))).toBe(await readText(join(REPO, SHIPPED_EXTENSION)));
});

const newClone = async (world: ScenarioWorld) => copyRepo(join(await temporaryFolder(world, "sst-clone-"), "a clone"));

const removeIn = (clone: string, file: string) => onLocal((fs) => fs.remove(join(clone, file)));

interface Broken {
  readonly problem: string;
  readonly make: (clone: string, file: string) => Promise<void>;
}

const MISSING: Broken = { problem: "cannot be read (ENOENT)", make: removeIn };

const withText = (text: string, problem: string): Broken => ({
  problem,
  make: (clone, file) => onLocal((fs) => fs.writeFileString(join(clone, file), text)),
});

const NOT_READABLE: ReadonlyArray<Broken> = [
  MISSING,
  ...(runsAsRoot ? [] : [{ problem: "cannot be read (EACCES)", make: (clone: string, file: string) => onLocal((fs) => fs.chmod(join(clone, file), 0o000)) }]),
];

const NOT_JSON: ReadonlyArray<Broken> = [
  withText("{ not json", "not valid JSON"),
  withText("", "not valid JSON"),
  withText("[]", "not a JSON object"),
  withText("null", "not a JSON object"),
];

const shippedRefusal = (installer: Installer, start: string, clone: string, file: string, problem: string): Refusal => {
  const word = clone.includes(" ") ? `'${clone}'` : clone;
  return {
    ...caseOf(`${file} ${problem}, from ${start}`, installer, {}),
    start: { ...AS_USUAL, clone: start, workingDirectory: start },
    error:
      `${clone}/${file}: ${problem}. This repository ships that file, so this checkout is incomplete or changed. ` +
      `Restore it with "git -C ${word} checkout -- ${file}" ("git -C ${word} status" shows what else changed) and run this again.`,
  };
};

const COMMIT = 'git init -q && git add harness && git -c user.name=test -c user.email=test@example.com commit -q -m "shipped files"';

const tryBroken = async (world: ScenarioWorld, clone: string, installer: Installer) => {
  const refused: Outcome<Refusal>[] = [];
  for (const file of installer.shipped) {
    const path = join(clone, file);
    const text = await readText(path);
    for (const { problem, make } of file.endsWith(".json") ? [...NOT_READABLE, ...NOT_JSON] : NOT_READABLE) {
      await make(clone, file);
      refused.push(...(await tryEach(world, [shippedRefusal(installer, clone, clone, file, problem)])));
      await onLocal((fs) => Effect.andThen(fs.remove(path, { force: true }), fs.writeFileString(path, text)));
    }
  }
  return refused;
};

Given(
  /^a file this repository ships for the installer \(`harness\/claude-code\/settings\.json`, `harness\/pi\/guardrails\.json` or the approval extension\) is missing, cannot be read, or for the JSON files is not a valid JSON object$/,
  async (world: World) => {
    world.clone = await newClone(world);
    const { status, stderr } = await runInShell(await newAccount(world, {}), `cd '${world.clone}' && ${COMMIT}`);
    expect(status, stderr).toBe(0);
    world.refused = (await Promise.all(world.installers.map((installer) => tryBroken(world, world.clone, installer)))).flat();
  },
);

Then(
  "the installer stops before writing anything, naming the file, and says how to restore it with `git -C <clone> checkout`",
  async ({ refused, clone }: World) => {
    expectRefused(refused);
    const restored: string[] = [];
    for (const { one, account, ran } of refused) {
      const [, command = "exit 1", file = ""] = /Restore it with "(git -C [^"]+ checkout -- ([^"]+))"/.exec(ran.stderr) ?? [];
      if (restored.includes(file)) continue;
      await removeIn(clone, file);
      expect(await runInShell(account, command), one.name).toEqual({ status: 0, stdout: "", stderr: "" });
      expect(await readText(join(clone, file)), one.name).toBe(await readText(join(REPO, file)));
      restored.push(file);
    }
    expect(restored).toEqual([...CLAUDE_CODE.shipped, ...PI.shipped]);
  },
);

const cloneUnderTmp = async (world: ScenarioWorld) => {
  const folder = await onLocal((fs) => fs.makeTempDirectory({ directory: "/tmp", prefix: "sst-clone-" }));
  world.context.onTestFinished(() => onLocal((fs) => fs.remove(folder, { recursive: true, force: true })));
  const clone = join(folder, "ssh-secrets-mcp");
  await copyRepo(clone);
  await onLocal((fs) => fs.symlink(clone, join(folder, "link")));
  return { clone, link: join(folder, "link"), real: process.platform === "darwin" ? `/private${clone}` : clone };
};

Then(
  /^both installers name the clone by its real path, links resolved: on macOS a clone under `\/tmp` is named under `\/private\/tmp`$/,
  async (world: World) => {
    const { clone, link: linked, real } = await cloneUnderTmp(world);
    const cases = world.installers.flatMap((installer) =>
      [clone, linked].map((start) => shippedRefusal(installer, start, real, installer.shipped[0], MISSING.problem)),
    );
    for (const { shipped: [file] } of world.installers) await removeIn(clone, file);
    const outcomes = await tryEach(world, cases);
    expect(outcomes).toHaveLength(4);
    expectRefused(outcomes);
  },
);

Then(/^for a clone at `\/tmp\/ssh-secrets-mcp` without `harness\/pi\/guardrails\.json` the error is:$/, async (world: World, error: DocString) => {
  const { clone, real } = await cloneUnderTmp(world);
  await removeIn(clone, SHIPPED_GUARDRAILS);
  const { ran } = onlyOne(await tryEach(world, [shippedRefusal(PI, clone, real, SHIPPED_GUARDRAILS, MISSING.problem)]), "outcomes");
  expect(ran.stderr).toBe(`${error.toString().replaceAll("/private/tmp/ssh-secrets-mcp", real)}\n`);
});

const recordsRenames = (folder: string, record: string) =>
  importing(`
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const { rename } = fs.promises;
    fs.promises.rename = async (from, to) => {
      await rename(from, to);
      fs.appendFileSync(${JSON.stringify(record)}, fs.readdirSync(${JSON.stringify(folder)}).sort().join(" ") + "\\n");
    };
    syncBuiltinESMExports();
  `);

const COPY_WHILE_THE_READER_WAITS = 'exec 3> "$1" && /bin/cp -Rp "$2" "$3" && printf "%s" "$4" >&3';

Then(
  "it writes the approval extension last, after `guardrails.json` is written, from the text it read before writing anything",
  async (world: World) => {
    const clone = await newClone(world);
    const shipped = join(clone, SHIPPED_EXTENSION);
    await onLocal((fs) => fs.remove(shipped));
    expect(spawnSync("mkfifo", [shipped]).status).toBe(0);

    const account = await newAccount(world, { [PI.settings]: PI.operatorSettings });
    const [seen, record] = [join(account.root, "seen"), join(account.root, "renames")];
    const before = await treeOf(account.home);
    const text = "// the text that was read\n";
    const args = ["-c", COPY_WHILE_THE_READER_WAITS, "sh", shipped, account.home, seen, text];
    const nodeArgs = recordsRenames(join(account.home, dirname(PI.settings)), record);
    const [writer] = await Promise.all([
      execute("/bin/sh", args, { env: {}, cwd: account.root }),
      install(account, PI, { ...AS_USUAL, clone, nodeArgs }),
    ]);

    expect(writer).toEqual({ status: 0, stdout: "", stderr: "" });
    expect(await treeOf(seen), "the home folder while the shipped extension was read").toEqual(before);
    expect(await readText(join(account.home, EXTENSION))).toBe(text);
    expect(await readText(record)).toBe("guardrails.json guardrails.json.bak\nguardrails.json guardrails.json.bak ssh-secrets-mcp-approvals.ts\n");
  },
);
