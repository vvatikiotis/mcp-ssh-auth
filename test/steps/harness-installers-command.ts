/**
 * Step definitions of the scenarios of `features/harness-setup.feature` on the command that registers the MCP server:
 * the installers print it, and only the Operator runs it. A step reads the command from the output of the installer,
 * and runs it as the Operator does, with the `claude` or the `pi` that only records its arguments.
 *
 * An installer that must see a certain node path is run by a copy of the node of the tests at that path. The folder of
 * the copy gets a link to the libraries of the node, which a node of Homebrew needs.
 */
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { MAIN } from "../main-process.ts";
import { onLocal } from "../fixture.ts";
import { copyRepo } from "../repo-copy.ts";
import { exists, onlyOne, temporaryFolder } from "./example-hosts.ts";
import {
  AS_USUAL,
  type Files,
  filesIn,
  install,
  type Installer,
  type InstallersWorld,
  newAccount,
  programsRun,
  REPO,
  runInShell,
  treeOf,
} from "./harness-installers.ts";
import type { ScenarioWorld } from "./servers.ts";

interface Layout {
  readonly name: string;
  /** The formula of the node that runs the installers; its version is VERSION. */
  readonly formula: string;
  /** Links from the prefix, each with where it leads from there. */
  readonly links: Files;
  /** The node path that the command must name, from the prefix. */
  readonly named: string;
}

interface World extends InstallersWorld {
  nodes: ReadonlyArray<{ readonly name: string; readonly ranBy: string; readonly named: string }>;
}

const commandIn = (stdout: string, { register }: Installer) =>
  onlyOne(
    stdout.split("\n").filter((line) => line.trimStart().startsWith(register)),
    `commands that start with \`${register}\``,
  );

const REGISTERED: Files = { ".claude.json": '{ "mcpServers": {} }', ".pi/agent/mcp.json": '{ "mcpServers": {} }' };

Then("it never registers the MCP server in the harness", async (world: World) => {
  expect(world.installers).toHaveLength(2);
  for (const installer of world.installers) {
    for (const files of [{}, REGISTERED]) {
      const account = await newAccount(world, files);
      const before = await treeOf(account.home);
      await install(account, installer, AS_USUAL);
      expect(await programsRun(account), installer.name).toEqual([]);
      const after = await treeOf(account.home);
      expect(after, installer.name).toMatchObject(before);
      const written = (await filesIn(account.home)).filter((name) => before[name] === undefined);
      expect(written, installer.name).toEqual(installer.installs);
    }
  }
});

Then("it prints the command for the Operator to run", async (world: World) => {
  const inSpaces = await copyRepo(join(await temporaryFolder(world, "sst-clone-"), "the Operator's clone"));
  for (const installer of world.installers) {
    for (const clone of [REPO, inSpaces]) {
      const account = await newAccount(world, {});
      const command = commandIn(await install(account, installer, { ...AS_USUAL, clone }), installer);
      expect(await runInShell(account, command), command).toEqual({ status: 0, stdout: "", stderr: "" });
      const [node = ""] = (await programsRun(account)).slice(-2);
      expect(await programsRun(account)).toEqual([...installer.register.trim().split(" "), node, join(clone, "src", "main.ts")]);
      const run = await runInShell(account, `'${node}' --version`);
      expect(run).toEqual({ status: 0, stdout: `${process.version}\n`, stderr: "" });
    }
  }
});

const VERSION = "26.15.1_2";
const OTHER_VERSION = "27.0.0";

const LAYOUTS: ReadonlyArray<Layout> = [
  {
    name: "<prefix>/bin/node leads to it",
    formula: "node",
    links: { "bin/node": `Cellar/node/${VERSION}/bin/node`, "opt/node": `Cellar/node/${VERSION}` },
    named: "bin/node",
  },
  {
    name: "a keg-only formula that is linked",
    formula: "node@22",
    links: { "bin/node": "opt/node@22/bin/node", "opt/node@22": `Cellar/node@22/${VERSION}` },
    named: "bin/node",
  },
  {
    name: "a keg-only formula, no <prefix>/bin/node",
    formula: "node@22",
    links: { "opt/node@22": `Cellar/node@22/${VERSION}` },
    named: "opt/node@22/bin/node",
  },
  {
    name: "a keg-only formula, <prefix>/bin/node is another node",
    formula: "node@22",
    links: { "bin/node": `Cellar/node/${OTHER_VERSION}/bin/node`, "opt/node@22": `Cellar/node@22/${VERSION}` },
    named: "opt/node@22/bin/node",
  },
  {
    name: "both lead to another version",
    formula: "node",
    links: { "bin/node": `Cellar/node/${OTHER_VERSION}/bin/node`, "opt/node": `Cellar/node/${OTHER_VERSION}` },
    named: `Cellar/node/${VERSION}/bin/node`,
  },
  { name: "no link", formula: "node", links: {}, named: `Cellar/node/${VERSION}/bin/node` },
];

/** Put a copy of the node of the tests at `<folder>/bin/node`. */
const nodeIn = async (folder: string) => {
  const libraries = join(dirname(dirname(process.execPath)), "lib");
  const hasLibraries = await exists(libraries);
  await onLocal((fs) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(join(folder, "bin"), { recursive: true });
      yield* fs.copyFile(process.execPath, join(folder, "bin", "node"));
      if (hasLibraries) yield* fs.symlink(libraries, join(folder, "lib"));
    }),
  );
  return join(folder, "bin", "node");
};

const linkAll = (prefix: string, links: Files) =>
  onLocal((fs) =>
    Effect.forEach(
      Object.entries(links),
      ([from, to]) => Effect.andThen(fs.makeDirectory(dirname(join(prefix, from)), { recursive: true }), fs.symlink(join(prefix, to), join(prefix, from))),
      { discard: true },
    ),
  );

const homebrew = async (world: ScenarioWorld, { name, formula, links, named }: Layout) => {
  const prefix = await temporaryFolder(world, "sst-prefix-");
  const other = join(prefix, "Cellar", "node", OTHER_VERSION, "bin");
  await onLocal((fs) => Effect.andThen(fs.makeDirectory(other, { recursive: true }), fs.writeFileString(join(other, "node"), "another node")));
  const ranBy = await nodeIn(join(prefix, "Cellar", formula, VERSION));
  await linkAll(prefix, links);
  return { name, ranBy, named: join(prefix, named) };
};

Given(/^the node that ran it is a versioned Homebrew path, `<prefix>\/Cellar\/<formula>\/<version>\/bin\/node`$/, async (world: World) => {
  world.nodes = await Promise.all(LAYOUTS.map((layout) => homebrew(world, layout)));
});

const expectNodesNamed = async (world: World) => {
  expect(world.installers).toHaveLength(2);
  for (const { name, ranBy, named } of world.nodes) {
    for (const installer of world.installers) {
      const account = await newAccount(world, {});
      const command = commandIn(await install(account, installer, { ...AS_USUAL, node: ranBy }), installer);
      expect(command.trim(), `${installer.name}: ${name}`).toBe(`${installer.register}${named} ${MAIN}`);
    }
  }
};

Then(
  /^the command names `<prefix>\/bin\/node` if that leads to the same file, else `<prefix>\/opt\/<formula>\/bin\/node` if that does \(a keg-only formula such as `node@22`\), else the versioned path$/,
  async (world: World) => {
    expect(world.nodes).toHaveLength(LAYOUTS.length);
    await expectNodesNamed(world);
  },
);

Given("the node that ran it is not a versioned Homebrew path", async (world: World) => {
  const prefix = await temporaryFolder(world, "sst-prefix-");
  const [versionManager, usrLocal, noVersion] = [
    await nodeIn(join(prefix, ".nvm", "versions", "node", "v22.18.0")),
    await nodeIn(join(prefix, "usr", "local")),
    await nodeIn(join(prefix, "Cellar", "node")),
  ];
  await linkAll(prefix, { "bin/node": ".nvm/versions/node/v22.18.0/bin/node", "opt/node": "Cellar/node" });
  world.nodes = [
    { name: "a version manager's node, which <prefix>/bin/node leads to", ranBy: versionManager, named: versionManager },
    { name: "a node in /usr/local/bin", ranBy: usrLocal, named: usrLocal },
    { name: "a Cellar folder without a version", ranBy: noVersion, named: noVersion },
  ];
});

Then("the command names that node path as it is", async (world: World) => {
  expect(world.nodes).toHaveLength(3);
  await expectNodesNamed(world);
});
