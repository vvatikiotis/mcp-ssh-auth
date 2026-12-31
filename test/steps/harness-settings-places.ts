/**
 * Step definitions of `features/harness-setup.feature` on the places that the shipped settings treat alike in both
 * harnesses: pi's guardrails rules, applied as `guardrails.ts` says, and Claude Code's settings, read as
 * `claude-code-settings.ts` says. What Claude Code itself does with them is tried by hand: `docs/macos-checks.md`.
 */
import { dirname, join, relative } from "node:path";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { ruleMatches, sandboxCovers } from "../claude-code-settings.ts";
import { BLOCKED_TOOLS, commandRefusedBy, inProject, refusedIn } from "../guardrails.ts";
import type { ProgramsWorld } from "./example-hosts.ts";
import { configured, installForClaudeCode, installForPi, type InstalledForClaudeCode, type InstalledForPi } from "./harness-settings-installed.ts";
import { inBothSpellings, inFolderOf } from "./harness-settings-claude-code.ts";
import { expectLetThrough, expectRefusedOnly, READ_ONLY, spellings } from "./harness-settings-pi.ts";
import { expectEachPathRefused, expectHomebrewFoldersRefused, neverTouch, startAroundEveryPlace } from "./transfer-paths.ts";

interface World extends ProgramsWorld {
  pi: InstalledForPi;
  claudeCode: InstalledForClaudeCode;
}

Given("the shipped settings for either harness are installed", async (world: World) => {
  world.pi = await installForPi(world);
  world.claudeCode = await installForClaudeCode(world);
});

const writesInClaudeCode = ({ claudeCode: { home, settings } }: World, path: string) => ({
  bash: !sandboxCovers(settings.sandbox.filesystem.denyWrite, path, home),
  fileTools: !ruleMatches(settings.permissions.deny, "Edit", path, home),
});

const inOwnControlFolder = () => inFolderOf(process.getuid?.() ?? -1).flatMap(inBothSpellings);

Then(
  /^the control socket folder, which holds the private folder of `gpg` links \(see `id-credentials-private-gpg-folder`\), is read-only for the harness's tools, in both its spellings, `\/tmp\/ssh-secrets-mcp-<uid>` and macOS's `\/private\/tmp\/ssh-secrets-mcp-<uid>`$/,
  (world: World) => {
    const { home, guardrails } = world.pi;
    const files = inOwnControlFolder();
    expect(files).toHaveLength(6);
    expectRefusedOnly(guardrails, inProject(home), BLOCKED_TOOLS.readOnly, [...files, ...files.map((file) => dirname(file))], READ_ONLY);
    for (const file of files) {
      expect(commandRefusedBy(guardrails, inProject(home), `touch ${file}`), file).toBe(READ_ONLY);
      expect(writesInClaudeCode(world, file), file).toEqual({ bash: false, fileTools: false });
    }
  },
);

Then(
  /^reading the control socket folder is not blocked by these rules \(pi's `read`, `ls`, `find` and `grep` tools, Claude Code's Read tool\)$/,
  ({ pi, claudeCode: { home, settings } }: World) => {
    const files = inOwnControlFolder();
    for (const file of files) {
      expect(ruleMatches(settings.permissions.deny, "Read", file, home), `Read ${file}`).toBe(false);
      expect(sandboxCovers(settings.sandbox.filesystem.denyRead, file, home), `Bash reads ${file}`).toBe(false);
    }
    for (const tool of ["read", "ls", "find", "grep"]) {
      for (const file of [...files, ...files.map((path) => dirname(path))]) expect(refusedIn(pi.guardrails, inProject(pi.home), tool, file), `${tool} ${file}`).toBeUndefined();
    }
  },
);

Then(
  /^no shipped rule locks `\/opt\/homebrew`, `\/usr\/local` or the folders of `pass_path` and `gpg_path` \(see ADR 0007\)$/,
  (world: World) => {
    const { pi, claudeCode } = world;
    const programs = (home: string) => {
      const { pass_path, gpg_path } = configured(home);
      const folders = ["/opt/homebrew", "/opt/homebrew/Cellar/gnupg/2.4.7/bin", "/usr/local/bin", "/usr/local/lib/node_modules/x", dirname(pass_path), dirname(gpg_path)];
      return [...folders.map((folder) => join(folder, "new-program")), pass_path, gpg_path];
    };
    expectLetThrough(pi.guardrails, inProject(pi.home), programs(pi.home));
    for (const command of ["brew install jq", "npm install -g x", "cp x /opt/homebrew/bin/gpg", `cp x ${configured(pi.home).pass_path}`]) {
      expect(commandRefusedBy(pi.guardrails, inProject(pi.home), command), command).toBeUndefined();
    }
    for (const path of programs(claudeCode.home)) expect(writesInClaudeCode(world, path), path).toEqual({ bash: true, fileTools: true });
  },
);

Then(
  /^the MCP server's own file transfer tools still refuse local paths there \(see `id-transfer-local-path-places`\)$/,
  async (world: World) => {
    await expectHomebrewFoldersRefused(world);
    const { f } = await startAroundEveryPlace(world);
    const files = ["pass-bin/pass", "pass-bin/new-program", "gpg-bin/gpg", "gpg-bin/new-program"].map((path) => ({ path, file: join(f.dir, path) }));
    await expectEachPathRefused(f, files.map((one) => ({ ...one, text: neverTouch(one.file, dirname(one.file)) })));
  },
);

Then(
  /^the folder `~\/\.config\/ssh-secrets-mcp\/` \(the config file and any `ca_file`\) and `~\/\.ssh\/config` are read-only for the harness's tools \(guardrails `readOnly` rules; Claude Code `Edit` deny rules and `sandbox\.filesystem\.denyWrite`\)$/,
  (world: World) => {
    const { pi, claudeCode } = world;
    const folders = inProject(pi.home);
    const files = [
      ...["config.yaml", "example-host-2-ca.pem", "certificates/ca.pem", "new-file"].map((name) => `.config/ssh-secrets-mcp/${name}`),
      ".ssh/config",
    ];
    const paths = [".config/ssh-secrets-mcp", ...files].flatMap((path) => spellings(path, folders));
    expectRefusedOnly(pi.guardrails, folders, BLOCKED_TOOLS.readOnly, paths, READ_ONLY);
    for (const file of files) {
      for (const command of [`echo x >> ~/${file}`, `rm ${relative(folders.cwd, join(pi.home, file))}`]) {
        expect(commandRefusedBy(pi.guardrails, folders, command), command).toBe(READ_ONLY);
      }
      expect(writesInClaudeCode(world, join(claudeCode.home, file)), file).toEqual({ bash: false, fileTools: false });
    }
    const other = [".config/other/x", ".config/ssh-secrets-mcp-notes/x", ".sshrc", "projects/app/config.yaml"];
    expectLetThrough(pi.guardrails, folders, other.map((path) => `~/${path}`));
    for (const path of other) expect(writesInClaudeCode(world, join(claudeCode.home, path)), path).toEqual({ bash: true, fileTools: true });
    const { deny } = claudeCode.settings.permissions;
    expect(ruleMatches(deny, "Read", join(claudeCode.home, ".config/ssh-secrets-mcp/config.yaml"), claudeCode.home)).toBe(false);
  },
);
