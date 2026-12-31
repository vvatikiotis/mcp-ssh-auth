/**
 * Step definitions of the scenarios of `features/harness-setup.feature` in which an installer stops because of the
 * Operator's settings of the harness, or because Node gives no uid. Each entry that would undo a shipped rule is tried
 * alone, and the entries that would not are installed over.
 */
import { join } from "node:path";
import { Effect } from "effect";
import { Given, Then } from "quickpickle";
import { onLocal } from "../fixture.ts";
import { importing } from "../main-process.ts";
import type { DocString } from "./example-hosts.ts";
import {
  AS_USUAL,
  caseOf,
  CLAUDE_CODE,
  CONFIG,
  expectExampleError,
  expectInstalled,
  expectRefused,
  type Installer,
  type InstallersWorld,
  type Outcome,
  PI,
  type Refusal,
  tryEach,
} from "./harness-installers.ts";

interface World extends InstallersWorld {
  notJson: ReadonlyArray<Outcome<Refusal>>;
  lists: ReadonlyArray<Outcome<Refusal>>;
  excluded: ReadonlyArray<Outcome<Refusal>>;
}

const refusalOf = (installer: Installer, settings: string, problem: string): Refusal => ({
  ...caseOf(settings, installer, { [installer.settings]: settings }),
  error: `<home>/${installer.settings}: ${problem}`,
});

const goodCase = (installer: Installer, settings: unknown) =>
  caseOf(JSON.stringify(settings), installer, { [installer.settings]: JSON.stringify(settings) });

const inSandbox = (settings: unknown, problem: string) => refusalOf(CLAUDE_CODE, JSON.stringify({ sandbox: settings }), problem);

const unixSockets = (key: string, value: unknown) =>
  inSandbox(
    { network: { [key]: value } },
    `sandbox.network.${key} must be unset: it would let the harness's tools reach the MCP server's sockets. Remove it and run this again.`,
  );

const STORE = "/Volumes/keys/store";

const allowRead = (entry: string, place: string): Refusal => {
  const refusal = inSandbox(
    { filesystem: { allowRead: ["~/work", entry] } },
    `sandbox.filesystem.allowRead entry "${entry}" re-opens ${place}, which must stay unreadable. Remove it and run this again.`,
  );
  return { ...refusal, files: { ...refusal.files, [CONFIG]: `pass_store: ${STORE}\n` } };
};

const linked = (refusal: Refusal, link: string, target: string): Refusal => ({
  ...refusal,
  name: `${refusal.name}, with a link ${link} to ${target}`,
  prepare: ({ home }) =>
    onLocal((fs) => Effect.andThen(fs.makeDirectory(join(home, target), { recursive: true }), fs.symlink(join(home, target), join(home, link)))),
});

const RE_OPENED: ReadonlyArray<Refusal> = [
  allowRead("~/.password-store", "<home>/.password-store"),
  allowRead("~/.gnupg/pubring.kbx", "<home>/.gnupg"),
  allowRead("~/.ssh/config", "<home>/.ssh"),
  allowRead("~/.ssh/", "<home>/.ssh"),
  allowRead("<home>/.ssh/config", "<home>/.ssh"),
  allowRead("../.ssh/config", "<home>/.ssh"),
  allowRead("~/work/../.gnupg", "<home>/.gnupg"),
  allowRead("~", "<home>/.password-store"),
  allowRead("<home>/..", "<home>/.password-store"),
  allowRead(STORE, STORE),
  allowRead("/Volumes", STORE),
  allowRead("/", "<home>/.password-store"),
  allowRead("<home>/../", "<home>/.password-store"),
  allowRead("~/.SSH", "<home>/.ssh"),
  allowRead("/System/Volumes/Data<home>/.ssh", "<home>/.ssh"),
  allowRead("/**", "<home>/.password-store"),
  allowRead("~/.gnup*", "<home>/.gnupg"),
  allowRead("~/.ssh/*.pub", "<home>/.ssh"),
  linked(allowRead("~/keys", "<home>/.ssh"), "keys", ".ssh"),
  linked(allowRead("~/keys/not-there", "<home>/.ssh"), "keys", ".ssh"),
  linked(allowRead("~/keys/**", "<home>/.ssh"), "keys", ".ssh"),
  linked(allowRead("~/elsewhere/keys", "<home>/.ssh"), ".ssh", "elsewhere"),
];

const setOtherwise = (key: string, value: unknown, why: string) => inSandbox({ [key]: value }, `sandbox.${key} must be ${why}. Change it and run this again.`);
const NO_UNSANDBOXED = "false, so that the agent cannot ask to run a Bash command outside the sandbox";
const SANDBOX_NEEDED = "true, so that Bash fails rather than running without the sandbox when it cannot start";

const excludedCommands = (commands: ReadonlyArray<string> | string) =>
  inSandbox(
    { excludedCommands: commands },
    "sandbox.excludedCommands must be empty: Claude Code runs the commands in it outside the sandbox. Remove its entries and run this again.",
  );

const NO_LIST = "sandbox.filesystem.allowRead must be a list of paths. Change it and run this again.";

const NOT_A_LIST = [
  inSandbox({ filesystem: { allowRead: "~/work" } }, NO_LIST),
  inSandbox({ filesystem: { allowRead: ["~/work", { path: "~/.ssh" }] } }, NO_LIST),
  excludedCommands("docker *"),
];

const UNDOES_NOTHING = {
  sandbox: {
    allowUnsandboxedCommands: false,
    failIfUnavailable: true,
    excludedCommands: [],
    allowAppleEvents: false,
    network: { allowedDomains: ["example.com"] },
    filesystem: {
      disabled: false,
      denyRead: ["~/private", "~/work-store"],
      allowRead: ["~/work", "~/work/*", "~/.gnup/*", "~/private/notes", "~/.gnupg-notes", "~/missing/", "/opt/homebrew"],
    },
  },
};

Given(
  /^the existing settings would undo a shipped rule: Unix-socket options, an `allowRead` that re-opens a denied place \(an `allowRead` of `~\/\.ssh\/config`, which earlier versions shipped, included\), entries in `sandbox\.excludedCommands`, `sandbox\.allowUnsandboxedCommands` or `sandbox\.failIfUnavailable` set otherwise, or a setting that switches off the sandbox's file rules or lets a Bash command use programs or services outside the sandbox \(`sandbox\.filesystem\.disabled`, `sandbox\.allowAppleEvents`, `sandbox\.network\.allowMachLookup`\)$/,
  async (world: World) => {
    expectInstalled(await tryEach(world, [goodCase(CLAUDE_CODE, UNDOES_NOTHING)]));
    world.excluded = await tryEach(world, [excludedCommands(["docker *"]), excludedCommands(["git", "docker *"])]);
    const others = await tryEach(world, [
      unixSockets("allowUnixSockets", ["/tmp/x.sock"]),
      unixSockets("allowAllUnixSockets", true),
      ...RE_OPENED,
      ...NOT_A_LIST,
      setOtherwise("allowUnsandboxedCommands", true, NO_UNSANDBOXED),
      setOtherwise("failIfUnavailable", false, SANDBOX_NEEDED),
      setOtherwise("allowAppleEvents", true, "false, so that a sandboxed command cannot control programs outside the sandbox"),
      inSandbox({ filesystem: { disabled: true } }, "sandbox.filesystem.disabled must be false, so that the sandbox's file rules apply. Change it and run this again."),
      inSandbox(
        { network: { allowMachLookup: ["com.example.service"] } },
        "sandbox.network.allowMachLookup must be unset: it would let a sandboxed command use services outside the sandbox. Remove it and run this again.",
      ),
    ]);
    world.refused = [...world.excluded, ...others];
  },
);

Given("the existing settings would undo a shipped rule: `permissionGate.allowedPatterns`", async (world: World) => {
  const allowing = (patterns: unknown) => ({ permissionGate: { allowedPatterns: patterns } });
  const problem =
    "permissionGate.allowedPatterns must be empty: a command that matches one can skip the auto-deny patterns that refuse running pass, decrypting with gpg and naming the control socket folder. Remove them and run this again.";
  expectInstalled(await tryEach(world, [goodCase(PI, allowing([]))]));
  world.refused = await tryEach(world, [[{ pattern: "git" }], "git"].map((patterns) => refusalOf(PI, JSON.stringify(allowing(patterns)), problem)));
});

Then("the installer stops and names the entry", ({ refused }: World) => {
  expectRefused(refused);
});

Then("for entries in `sandbox.excludedCommands` the error is:", ({ excluded }: World, error: DocString) => {
  expectExampleError(excluded, error);
});

const NOT_JSON = "not valid JSON. Fix the file and run this again.";
const NOT_OBJECT = "not a JSON object. Fix the file and run this again.";

Given(
  /^the settings file it adds to \(`~\/\.claude\/settings\.json`, or pi's `guardrails\.json`\) is not valid JSON, or it is not a JSON object \(for example a list\)$/,
  async (world: World) => {
    const refusals = (settings: ReadonlyArray<string>, problem: string) =>
      world.installers.flatMap((installer) => settings.map((text) => refusalOf(installer, text, problem)));
    const outcomes = await tryEach(world, refusals(["{ not json", "", '{ "theme": "dark", }'], NOT_JSON));
    const lists = await tryEach(world, refusals(["[]", '["theme"]'], NOT_OBJECT));
    const others = await tryEach(world, refusals(["null", '"theme"', "5"], NOT_OBJECT));
    const ofClaudeCode = ({ one }: Outcome<Refusal>) => one.installer === CLAUDE_CODE;
    world.notJson = outcomes.filter(ofClaudeCode);
    world.lists = lists.filter(ofClaudeCode);
    world.refused = [...outcomes, ...lists, ...others];
  },
);

Then(/^for a `~\/\.claude\/settings\.json` that is not valid JSON the error is:$/, ({ notJson }: World, error: DocString) => {
  expectExampleError(notJson, error);
});

Then(/^for a list in `~\/\.claude\/settings\.json` the error is:$/, ({ lists }: World, error: DocString) => {
  expectExampleError(lists, error);
});

const NO_UID = importing("process.getuid = undefined;");

Given("the Claude Code installer runs where Node gives no uid", async (world: World) => {
  const refusal = { ...caseOf("no uid", CLAUDE_CODE, {}), error: "ssh-secrets-mcp needs a POSIX system (macOS)." };
  world.refused = await tryEach(world, [{ ...refusal, start: { ...AS_USUAL, nodeArgs: NO_UID } }]);
});

Then("it stops, saying it needs a POSIX system", ({ refused }: World) => {
  expectRefused(refused);
});
