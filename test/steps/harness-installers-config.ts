/**
 * Step definitions of the scenarios of `features/harness-setup.feature` in which an installer stops because of the
 * MCP server's config file. The Operator's settings are there in each of them, so a change of them shows.
 *
 * No config file makes the check of the keys fail without naming a problem: there, the `isAbsolute`
 * of `node:path` that `src/config.ts` gets throws on one value, as a bug would.
 */
import { join } from "node:path";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { importing } from "../main-process.ts";
import type { ErrorsWorld } from "./config.ts";
import type { DocString } from "./example-hosts.ts";
import {
  AS_USUAL,
  type Case,
  caseOf,
  CONFIG,
  errorOf,
  expectExampleError,
  expectInstalled,
  expectRefused,
  type Installer,
  type InstallersWorld,
  type Outcome,
  type Refusal,
  tryEach,
} from "./harness-installers.ts";

interface World extends InstallersWorld, ErrorsWorld {
  notYaml: ReadonlyArray<Outcome<Refusal>>;
  lists: ReadonlyArray<Outcome<Refusal>>;
}

interface BadConfig {
  readonly name: string;
  readonly config: string;
  readonly problem: string;
}

const badCases = (installers: ReadonlyArray<Installer>, configs: ReadonlyArray<BadConfig>): Refusal[] =>
  installers.flatMap((installer) =>
    configs.map(({ name, config, problem }) => ({ ...caseOf(name, installer, { [CONFIG]: config }), error: `<home>/${CONFIG}: ${problem}` })),
  );

const goodCases = (installers: ReadonlyArray<Installer>, configs: ReadonlyArray<string>): Case[] =>
  installers.flatMap((installer) => configs.map((config) => caseOf(config, installer, { [CONFIG]: config })));

const EVERY_KNOWN_KEY =
  "hosts:\n  example-host-2: { sudo: true }\napi: { app: { any: key } }\npass_store: /x\npass_path: /y/pass\ngpg_path: /z/gpg\n";

const unknownField = (field: string, config: string): BadConfig => ({
  name: field,
  config,
  problem: `${field}: unknown field. Fix the file and run this again.`,
});

Given(/^the config file has a key the MCP server does not know \(see `id-config-unknown-key`\)$/, async (world: World) => {
  expectInstalled(await tryEach(world, goodCases(world.installers, [EVERY_KNOWN_KEY])));
  const unknown = [
    unknownField("pass_stor", "hosts: {}\npass_stor: /x\n"),
    unknownField("Pass_store", "hosts: {}\nPass_store: /x\n"),
    unknownField("hosts.example-host-2.sudo_user", "hosts:\n  example-host-2: { sudo: true, sudo_user: x }\n"),
  ];
  world.refused = await tryEach(world, badCases(world.installers, unknown));
});

Then("the installer stops too, naming the key", ({ refused }: World) => {
  expectRefused(refused);
});

const notYaml = (name: string, config: string): BadConfig => ({
  name,
  config,
  problem: "not valid YAML: <problem>. Fix the file and run this again.",
});

const notMapping = (name: string, config: string): BadConfig => ({
  name,
  config,
  problem: "the file must be a YAML mapping. Fix the file and run this again.",
});

Given(/^the config file is not valid YAML, or it is not a YAML mapping \(for example a list\)$/, async (world: World) => {
  const { installers } = world;
  expectInstalled(await tryEach(world, goodCases(installers, ["", "# nothing yet\n"])));
  world.notYaml = await tryEach(
    world,
    badCases(installers, [
      notYaml("an open list", "pass_store: [\n"),
      notYaml("a key given twice", "pass_store: /x\npass_store: /y\n"),
      notYaml("two documents", "hosts: {}\n---\nhosts: {}\n"),
    ]),
  );
  world.lists = await tryEach(world, badCases(installers, [notMapping("a list", "- example-host-2\n"), notMapping("an empty list", "[]\n")]));
  const others = await tryEach(world, badCases(installers, [notMapping("a text", "example-host-2\n"), notMapping("a number", "5\n")]));
  world.refused = [...world.notYaml, ...world.lists, ...others];
});

Then(/^for a file that is not valid YAML the error is "([^"]+)"$/, (world: World, error: string) => {
  expect(world.notYaml.length).toBeGreaterThan(0);
  for (const { one, account, ran } of world.notYaml) {
    expect(errorOf(ran), one.name).toBe(`${error.replace("<file>", join(account.home, CONFIG))}\n`);
  }
});

Then(/^for a list in `~\/\.config\/ssh-secrets-mcp\/config\.yaml` the error is:$/, ({ lists }: World, error: DocString) => {
  expectExampleError(lists, error);
});

const KEYS = ["pass_store", "pass_path", "gpg_path"];

const notAbsolute = (key: string, value: string): BadConfig => ({
  name: `${key}: ${value}`,
  config: `hosts: {}\n${key}: ${value}\n`,
  problem: `${key}: must be an absolute path. Fix the file and run this again.`,
});

Given("`pass_store`, `pass_path` or `gpg_path` is not an absolute path", async (world: World) => {
  const bad = KEYS.flatMap((key) => ["bin/x", "~/x", "5"].map((value) => notAbsolute(key, value)));
  world.refused = await tryEach(world, badCases(world.installers, bad));
});

const FAILS_THE_CHECK = "/fails-the-check";

const CHECK_THROWS = importing(`
  import { registerHooks } from "node:module";
  const wrong = "data:text/javascript," + encodeURIComponent(\`
    import path from "node:path";
    export * from "node:path";
    export const isAbsolute = (value) => {
      if (value === ${JSON.stringify(FAILS_THE_CHECK)}) throw new Error("a bug in the check");
      return path.isAbsolute(value);
    };
  \`);
  registerHooks({
    resolve: (specifier, context, nextResolve) =>
      specifier === "node:path" && context.parentURL?.endsWith("/src/config.ts") ? { url: wrong, shortCircuit: true } : nextResolve(specifier, context),
  });
`);

const withBug = <C extends Case>(one: C): C => ({ ...one, start: { ...AS_USUAL, nodeArgs: CHECK_THROWS } });

const COULD_NOT_BE_CHECKED =
  "pass_store, pass_path, gpg_path: could not be checked, so nothing was installed. This is a bug, not a problem in the file: report it";

Given(
  /^the check of `id-harness-setup-installer-path-not-absolute` fails without naming a problem \(a bug, not a problem in the file\)$/,
  async (world: World) => {
    expectInstalled(await tryEach(world, goodCases(world.installers, ["pass_store: /another-path\n"]).map(withBug)));
    const failing = KEYS.map((key) => ({ name: key, config: `${key}: ${FAILS_THE_CHECK}\n`, problem: COULD_NOT_BE_CHECKED }));
    world.refused = await tryEach(world, badCases(world.installers, failing).map(withBug));
    world.errors = world.refused.map(({ one, account, ran }) => ({ name: one.name, file: join(account.home, CONFIG), text: ran.stderr.trimEnd() }));
  },
);

Then("the installer stops too: it never takes the keys as checked", ({ refused }: World) => {
  expectRefused(refused);
});

Then(
  "the error names the file and the three keys, says they could not be checked, so nothing was installed, and says it is a bug to report",
  ({ errors }: World) => {
    expect(errors.length).toBeGreaterThan(0);
    for (const { name, file, text } of errors) expect(text, name).toBe(`Nothing installed. ${file}: ${COULD_NOT_BE_CHECKED}`);
  },
);
