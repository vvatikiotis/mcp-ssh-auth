/**
 * Step definitions of the scenarios of `features/harness-setup.feature` on what the installers add to the Operator's
 * settings, what they keep and what they replace. What they must add is read from the files that this repository ships.
 *
 * The settings of an earlier version are those that this project shipped before it stopped locking the install folders.
 */
import { dirname, join, relative } from "node:path";
import { Effect, Schema } from "effect";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { onLocal } from "../fixture.ts";
import { onlyOne } from "./example-hosts.ts";
import { copyRepo } from "../repo-copy.ts";
import {
  type Account,
  AS_USUAL,
  CLAUDE_CODE,
  CONFIG,
  type Files,
  filesIn,
  install,
  type Installer,
  INSTALLERS,
  type InstallersWorld,
  newAccount,
  PI,
  readJson,
  readText,
  REPO,
  runPiInstallerIn,
  SHIPPED_EXTENSION,
  SHIPPED_GUARDRAILS,
  treeOf,
  writeFiles,
} from "./harness-installers.ts";
import type { ScenarioWorld } from "./servers.ts";

interface World extends InstallersWorld {
  earlier: Account;
  replaced: ReturnType<typeof decodeRules>;
}

const Entries = Schema.NonEmptyArray(Schema.String);

const ClaudeCodeSettings = Schema.Struct({
  permissions: Schema.Struct({ allow: Entries, ask: Entries, deny: Entries }),
  sandbox: Schema.Struct({
    enabled: Schema.Literal(true),
    allowUnsandboxedCommands: Schema.Literal(false),
    failIfUnavailable: Schema.Literal(true),
    filesystem: Schema.Struct({ denyRead: Entries, denyWrite: Entries }),
  }),
});

const Pattern = Schema.Struct({ pattern: Schema.String, regex: Schema.Literal(true), description: Schema.optionalKey(Schema.String) });

const Guardrails = Schema.Struct({
  enabled: Schema.Literal(true),
  features: Schema.Struct({ policies: Schema.Literal(true), permissionGate: Schema.Literal(true) }),
  policies: Schema.Struct({
    rules: Schema.NonEmptyArray(
      Schema.StructWithRest(Schema.Struct({ id: Schema.String, patterns: Schema.NonEmptyArray(Pattern) }), [Schema.Record(Schema.String, Schema.Unknown)]),
    ),
  }),
  permissionGate: Schema.Struct({ autoDenyPatterns: Schema.NonEmptyArray(Pattern) }),
});

const WHOLE = { onExcessProperty: "error" } as const;

const shippedForClaudeCode = async () => {
  const shipped = Schema.decodeUnknownSync(ClaudeCodeSettings, WHOLE)(await readJson(join(REPO, CLAUDE_CODE.shipped[0])));
  const folder = `/tmp/ssh-secrets-mcp-${String(process.getuid?.())}`;
  const filesystem = { ...shipped.sandbox.filesystem, denyWrite: [...shipped.sandbox.filesystem.denyWrite, folder, `/private${folder}`] };
  return { ...shipped, sandbox: { ...shipped.sandbox, filesystem } };
};

const shippedForPi = async () => Schema.decodeUnknownSync(Guardrails, WHOLE)(await readJson(join(REPO, SHIPPED_GUARDRAILS)));

const settingsOf = ({ home }: Account, { settings }: Installer) => readJson(join(home, settings));

const writeConfig = ({ home }: Account, config: string) => writeFiles(home, { [CONFIG]: config });

const expectExtension = async (folder: string) => {
  expect(await readText(join(folder, "ssh-secrets-mcp-approvals.ts"))).toBe(await readText(join(REPO, SHIPPED_EXTENSION)));
};

const extensionsOf = ({ home }: Account) => join(home, ".pi", "agent", "extensions");

const PROJECT: Files = {
  ".claude/settings.json": "{}",
  ".claude/settings.local.json": "{}",
  ".pi/extensions/guardrails.json": "{}",
  ".pi/settings.json": "{}",
};

Given("the shipped settings are installed", (world: World) => {
  world.installers = INSTALLERS;
});

Then(
  /^they are installed at user level \(`~\/\.claude\/settings\.json`, and pi's global settings\), never in a project, so they apply in every working directory$/,
  async (world: World) => {
    for (const place of ["project", "clone"]) {
      const account = await newAccount(world, {});
      const [project, clone] = [join(account.root, "project"), await copyRepo(join(account.root, "clone"))];
      await writeFiles(project, PROJECT);
      const before = [await treeOf(project), await treeOf(clone)];
      for (const installer of world.installers) await install(account, installer, { ...AS_USUAL, clone, workingDirectory: join(account.root, place) });
      expect([await treeOf(project), await treeOf(clone)], `run in the ${place}`).toEqual(before);
      expect(await filesIn(account.home), `run in the ${place}`).toEqual([...CLAUDE_CODE.installs, ...PI.installs]);
      expect(await settingsOf(account, CLAUDE_CODE)).toEqual(await shippedForClaudeCode());
      expect(await settingsOf(account, PI)).toEqual(await shippedForPi());
      await expectExtension(extensionsOf(account));
    }

    const account = await newAccount(world, {});
    const folder = join(account.home, "elsewhere");
    const { status, stderr } = await runPiInstallerIn(account, folder);
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
    expect(await filesIn(account.home)).toEqual(["elsewhere/extensions/guardrails.json", "elsewhere/extensions/ssh-secrets-mcp-approvals.ts"]);
    const installed = Schema.decodeUnknownSync(Guardrails, WHOLE)(await readJson(join(folder, "extensions", "guardrails.json")));
    const shipped = await shippedForPi();
    expect(installed.policies.rules.map(({ id }) => id)).toEqual(shipped.policies.rules.map(({ id }) => id));
    expect(installed.permissionGate).toEqual(shipped.permissionGate);
    await expectExtension(join(folder, "extensions"));
  },
);

const CLAUDE_CODE_BEFORE = `{ "theme": "dark",
      "permissions": { "defaultMode": "plan", "allow": ["Bash(git status)", "mcp__ssh-secrets-mcp__ssh_hosts"], "deny": ["Bash(rm -rf *)"] },
      "sandbox": { "enabled": false, "filesystem": { "denyRead": ["~/secrets"], "allowWrite": ["~/work"] }, "network": { "allowedDomains": ["example.com"] } } }`;

const claudeCodeAfter = async () => {
  const { permissions, sandbox } = await shippedForClaudeCode();
  return {
    theme: "dark",
    permissions: {
      defaultMode: "plan",
      allow: ["Bash(git status)", ...permissions.allow],
      ask: permissions.ask,
      deny: ["Bash(rm -rf *)", ...permissions.deny],
    },
    sandbox: {
      ...sandbox,
      filesystem: { ...sandbox.filesystem, denyRead: ["~/secrets", ...sandbox.filesystem.denyRead], allowWrite: ["~/work"] },
      network: { allowedDomains: ["example.com"] },
    },
  };
};

const PI_BEFORE = `{ "enabled": false, "applyBuiltinDefaults":   true, "features": { "policies": false, "pathAccess": true },
      "policies": { "rules": [{ "id": "project-env", "protection": "noAccess", "patterns": [{ "pattern": ".env" }] }] },
      "permissionGate": { "requireConfirmation": true, "autoDenyPatterns": [{ "pattern": "rm -rf /" }] } }`;

const piAfter = async () => {
  const { policies, permissionGate } = await shippedForPi();
  return {
    enabled: true,
    applyBuiltinDefaults: true,
    features: { policies: true, permissionGate: true, pathAccess: true },
    policies: { rules: [{ id: "project-env", protection: "noAccess", patterns: [{ pattern: ".env" }] }, ...policies.rules] },
    permissionGate: { requireConfirmation: true, autoDenyPatterns: [{ pattern: "rm -rf /" }, ...permissionGate.autoDenyPatterns] },
  };
};

Given(/^the installers \(`pnpm (setup:claude-code)`, `pnpm (setup:pi)`\) run$/, (world: World, ...scripts: string[]) => {
  world.installers = INSTALLERS.filter(({ script }) => scripts.includes(script));
});

const expectAdded = async (world: ScenarioWorld, installer: Installer, text: string, expected: unknown) => {
  const { settings } = installer;
  const account = await newAccount(world, { [settings]: text, "notes.txt": "mine" });
  const file = join(account.home, settings);
  await install(account, installer, AS_USUAL);
  expect(await readJson(file), installer.name).toEqual(expected);
  expect(await readText(`${file}.bak`), installer.name).toBe(text);
  expect(await filesIn(account.home), installer.name).toEqual([...installer.installs, `${settings}.bak`, "notes.txt"].sort());

  const first = await readText(file);
  await install(account, installer, AS_USUAL);
  expect(await readText(file), `${installer.name}, run again`).toBe(first);
  expect(await readText(`${file}.bak`), `${installer.name}, run again`).toBe(first);
};

Then("they add the shipped settings to the Operator's existing ones, after saving a `.bak` copy", async (world: World) => {
  expect(world.installers).toEqual(INSTALLERS);
  await expectAdded(world, CLAUDE_CODE, CLAUDE_CODE_BEFORE, await claudeCodeAfter());
  await expectAdded(world, PI, PI_BEFORE, await piAfter());
});

const permissionsOf = async (account: Account) => {
  const tree = await treeOf(account.home);
  return ({ settings }: Installer) => [settings, `${settings}.bak`].map((path) => tree[path]?.permissions);
};

Then("the settings file and its `.bak` copy get the permission bits that the file had", async (world: World) => {
  for (const installer of world.installers) {
    const { settings, operatorSettings } = installer;
    const [once, twice] = [{ [settings]: operatorSettings }, { [settings]: operatorSettings, [`${settings}.bak`]: "{}" }];
    for (const [mode, files] of [["600", once], ["640", once], ["600", twice]] as const) {
      const account = await newAccount(world, files);
      await onLocal((fs) => fs.chmod(join(account.home, settings), Number.parseInt(mode, 8)));
      await install(account, installer, AS_USUAL);
      expect((await permissionsOf(account))(installer), installer.name).toEqual([mode, mode]);
    }
  }
});

Then(
  "when the settings file is a link, the file that it leads to is changed, the `.bak` copy is next to that file, and the link stays",
  async (world: World) => {
    for (const installer of world.installers) {
      for (const target of ["../dotfiles/settings", "<home>/dotfiles/settings"]) {
        const { settings, operatorSettings } = installer;
        const usual = await newAccount(world, { [settings]: operatorSettings });
        await install(usual, installer, AS_USUAL);
        const account = await newAccount(world, { "dotfiles/settings": operatorSettings });
        const leadsTo = target.replace("<home>", account.home).replace("..", relative(dirname(join(account.home, settings)), account.home));
        await onLocal((fs) =>
          Effect.andThen(fs.makeDirectory(dirname(join(account.home, settings)), { recursive: true }), fs.symlink(leadsTo, join(account.home, settings))),
        );
        await install(account, installer, AS_USUAL);
        const tree = await treeOf(account.home);
        expect(tree[settings], installer.name).toMatchObject({ type: "SymbolicLink", text: leadsTo });
        expect(tree["dotfiles/settings"]?.text, installer.name).toBe(await readText(join(usual.home, settings)));
        expect(tree["dotfiles/settings.bak"]?.text, installer.name).toBe(operatorSettings);
        expect(tree[`${settings}.bak`], installer.name).toBeUndefined();
      }
    }
  },
);

const decodeEntries = Schema.decodeUnknownSync(
  Schema.Struct({
    policies: Schema.Struct({ rules: Schema.Array(Schema.StructWithRest(Schema.Struct({ id: Schema.optionalKey(Schema.String) }), [Schema.Record(Schema.String, Schema.Unknown)])) }),
    permissionGate: Schema.Struct({
      autoDenyPatterns: Schema.Array(Schema.StructWithRest(Schema.Struct({ description: Schema.optionalKey(Schema.String) }), [Schema.Record(Schema.String, Schema.Unknown)])),
    }),
  }),
);

const decodeRules = (guardrails: unknown) => {
  const { policies, permissionGate } = decodeEntries(guardrails);
  return { rules: policies.rules, patterns: permissionGate.autoDenyPatterns };
};

const STORES = ["/opt/a/store", "/opt/b/store"] as const;

const claudeCodeRules = (store: string) => ({ read: store, deny: [`Read(/${store}/**)`, `Edit(/${store}/**)`] });

const decodeInstalled = Schema.decodeUnknownSync(ClaudeCodeSettings);

Then("it only adds rules: a rule for an earlier `pass_store` stays until the Operator removes it", async (world: World) => {
  const account = await newAccount(world, { [CLAUDE_CODE.settings]: CLAUDE_CODE_BEFORE });
  const fresh = await claudeCodeAfter();
  const expectStores = async (stores: ReadonlyArray<string>) => {
    const rules = stores.map(claudeCodeRules);
    const { permissions, sandbox } = decodeInstalled(await settingsOf(account, CLAUDE_CODE));
    expect(permissions.deny).toEqual([...fresh.permissions.deny, ...rules.flatMap(({ deny }) => deny)]);
    expect(sandbox.filesystem.denyRead).toEqual([...fresh.sandbox.filesystem.denyRead, ...rules.map(({ read }) => read)]);
  };
  const [earlier, later] = STORES;
  for (const [config, stores] of [
    [`pass_store: ${earlier}\n`, [earlier]],
    [`pass_store: ${later}/\n`, [earlier, later]],
    ["hosts: {}\n", [earlier, later]],
  ] as const) {
    await writeConfig(account, config);
    await install(account, CLAUDE_CODE, AS_USUAL);
    await expectStores(stores);
  }

  const { permissions, sandbox } = fresh;
  const byHand = {
    ...fresh,
    permissions: { ...permissions, deny: [...permissions.deny, ...claudeCodeRules(later).deny] },
    sandbox: { ...sandbox, filesystem: { ...sandbox.filesystem, denyRead: [...sandbox.filesystem.denyRead, later] } },
  };
  await writeFiles(account.home, { [CLAUDE_CODE.settings]: JSON.stringify(byHand) });
  await install(account, CLAUDE_CODE, AS_USUAL);
  expect(await settingsOf(account, CLAUDE_CODE)).toEqual(byHand);
});

const rule = (id: string, pattern: string) => ({ id, protection: "noAccess", patterns: [{ pattern, regex: true }] });

const PROJECT_ENV = rule("project-env", "\\.env$");
const OTHER_RULES = [PROJECT_ENV, rule("my-ssh-secrets-mcp", "^/srv"), { patterns: [{ pattern: "no-id" }] }];
const OTHER_PATTERNS = [{ pattern: "rm -rf /" }, { pattern: "curl", description: "not ssh-secrets-mcp: mine" }];

const rulesWithStore = async (store: string) => {
  const { policies } = await shippedForPi();
  return policies.rules.map((shipped) =>
    shipped.id === "ssh-secrets-mcp-pass-store"
      ? { ...shipped, patterns: [...shipped.patterns, { pattern: `^${store}(/|$)`, regex: true }] }
      : shipped,
  );
};

const OLD_RULE = rule("ssh-secrets-mcp-of-an-earlier-version", "^/opt/earlier");
const OLD_PATTERN = { pattern: "earlier", description: "ssh-secrets-mcp: of an earlier version" };

Then(
  /^it replaces its own rules and auto-deny patterns \(those whose id or description starts with `ssh-secrets-mcp`\), so a rule for an earlier path goes$/,
  async (world: World) => {
    const [earlier, later] = STORES;
    const { permissionGate } = await shippedForPi();
    const before = {
      policies: { rules: [PROJECT_ENV, OLD_RULE, ...(await rulesWithStore(earlier)), ...OTHER_RULES.slice(1)] },
      permissionGate: { autoDenyPatterns: [OLD_PATTERN, ...permissionGate.autoDenyPatterns, ...OTHER_PATTERNS] },
    };
    const account = await newAccount(world, { [CONFIG]: `pass_store: ${later}\n`, [PI.settings]: JSON.stringify(before) });
    await install(account, PI, AS_USUAL);
    world.replaced = decodeRules(await settingsOf(account, PI));
    const { rules, patterns } = world.replaced;
    expect(rules.filter(({ id }) => id?.startsWith("ssh-secrets-mcp"))).toEqual(await rulesWithStore(later));
    expect(patterns.filter(({ description }) => description?.startsWith("ssh-secrets-mcp"))).toEqual(permissionGate.autoDenyPatterns);
  },
);

Then("it keeps the Operator's others", ({ replaced }: World) => {
  expect(replaced.rules.filter(({ id }) => !id?.startsWith("ssh-secrets-mcp"))).toEqual(OTHER_RULES);
  expect(replaced.patterns.filter(({ description }) => !description?.startsWith("ssh-secrets-mcp"))).toEqual(OTHER_PATTERNS);
});

const LOCKED = ["/opt/homebrew", "/usr/local", "/opt/tools/pass/bin", "/opt/tools/gnupg/bin"];
const PROGRAMS = "pass_path: /opt/tools/pass/bin/pass\ngpg_path: /opt/tools/gnupg/bin/gpg\n";

Given("settings that an earlier version installed lock `\\/opt\\/homebrew`, `\\/usr\\/local` or the folders of `pass_path` and `gpg_path`", async (world: World) => {
  const { policies, permissionGate } = await shippedForPi();
  const readOnly = onlyOne(policies.rules.filter(({ id }) => id === "ssh-secrets-mcp-read-only"), "read-only rules");
  const locking = { ...readOnly, patterns: [...LOCKED.map((folder) => ({ pattern: `^${folder}(/|$)`, regex: true })), ...readOnly.patterns] };
  const rules = policies.rules.map((shipped) => (shipped === readOnly ? locking : shipped));

  const { permissions, sandbox } = await shippedForClaudeCode();
  const earlier = {
    permissions: { ...permissions, deny: [...LOCKED.map((folder) => `Edit(/${folder}/**)`), ...permissions.deny] },
    sandbox: { ...sandbox, filesystem: { ...sandbox.filesystem, denyWrite: [...LOCKED, ...sandbox.filesystem.denyWrite] } },
  };
  world.earlier = await newAccount(world, {
    [CONFIG]: PROGRAMS,
    [PI.settings]: JSON.stringify({ policies: { rules }, permissionGate }),
    [CLAUDE_CODE.settings]: JSON.stringify(earlier),
  });
});

const lockedIn = async (account: Account, installer: Installer) => {
  const text = await readText(join(account.home, installer.settings));
  return LOCKED.filter((folder) => text.includes(folder));
};

Then("running the pi installer again drops those rules", async ({ earlier }: World) => {
  expect(await lockedIn(earlier, PI)).toEqual(LOCKED);
  await install(earlier, PI, AS_USUAL);
  expect(await settingsOf(earlier, PI)).toEqual(await shippedForPi());
});

Then(
  /^in Claude Code the Operator removes them by hand \(`Edit\((\/\/opt\/homebrew\/\*\*)\)`, `Edit\((\/\/usr\/local\/\*\*)\)`, and those folders in `sandbox\.filesystem\.denyWrite`\)$/,
  async ({ earlier }: World, homebrew: string, usrLocal: string) => {
    await install(earlier, CLAUDE_CODE, AS_USUAL);
    const { permissions, sandbox } = decodeInstalled(await settingsOf(earlier, CLAUDE_CODE));
    expect(permissions.deny).toEqual(expect.arrayContaining([`Edit(${homebrew})`, `Edit(${usrLocal})`]));
    expect(sandbox.filesystem.denyWrite).toEqual(expect.arrayContaining(LOCKED));

    const locks = LOCKED.map((folder) => `Edit(/${folder}/**)`);
    const byHand = {
      permissions: { ...permissions, deny: permissions.deny.filter((entry) => !locks.includes(entry)) },
      sandbox: { ...sandbox, filesystem: { ...sandbox.filesystem, denyWrite: sandbox.filesystem.denyWrite.filter((folder) => !LOCKED.includes(folder)) } },
    };
    await writeFiles(earlier.home, { [CLAUDE_CODE.settings]: JSON.stringify(byHand) });
    await install(earlier, CLAUDE_CODE, AS_USUAL);
    expect(await settingsOf(earlier, CLAUDE_CODE)).toEqual(await shippedForClaudeCode());
  },
);
