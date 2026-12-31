/**
 * Step definitions of `features/harness-setup.feature` on the sandbox settings and the file rules that the Claude Code
 * installer wrote for an Operator, read as `claude-code-settings.ts` says. What Claude Code itself does with them is
 * tried by hand: `features/harness-guarantees.feature` and `docs/macos-checks.md`.
 */
import { join } from "node:path";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { controlDirPath } from "../../src/control-dir.ts";
import { ruleMatches, sandboxCovers } from "../claude-code-settings.ts";
import { configured, installForClaudeCode, type InstalledForClaudeCode } from "./harness-settings-installed.ts";
import type { ScenarioWorld } from "./servers.ts";

interface World extends ScenarioWorld {
  claudeCode: InstalledForClaudeCode;
}

const unreadable = (home: string) => {
  const names = {
    ".password-store": ["example-host-2/example-user.gpg", ".git/config", ".gpg-id"],
    ".gnupg": ["S.gpg-agent", "private-keys-v1.d/x.key", "pubring.kbx"],
    ".ssh": ["config", "id_ed25519", "id_ed25519.pub", "id_ed25519-cert.pub", "known_hosts", "conf.d/hosts.conf"],
  };
  const places = Object.entries(names).map(([folder, files]) => ({ folder: join(home, folder), files }));
  return [...places, { folder: configured(home).pass_store, files: names[".password-store"] }];
};

const READABLE = ["projects/app/src/main.ts", ".sshrc", ".ssh-secrets-mcp-backups/x", ".password-store-notes", ".config/other/x"];

Given("the shipped settings for Claude Code are installed", async (world: World) => {
  world.claudeCode = await installForClaudeCode(world);
});

Then(
  "the sandbox is on, with `sandbox.allowUnsandboxedCommands: false`",
  ({ claudeCode: { settings } }: World) => {
    expect(settings.sandbox.enabled).toBe(true);
    expect(settings.sandbox.allowUnsandboxedCommands).toBe(false);
    expect(settings.sandbox).not.toHaveProperty("excludedCommands");
  },
);

Then("`sandbox.failIfUnavailable: true`", ({ claudeCode: { settings } }: World) => {
  expect(settings.sandbox.failIfUnavailable).toBe(true);
});

Then(
  "`sandbox.filesystem.denyRead` covers the `pass` store, `~\\/.gnupg` and all of `~\\/.ssh`, `~\\/.ssh\\/config` included",
  ({ claudeCode: { home, settings } }: World) => {
    const { denyRead } = settings.sandbox.filesystem;
    expect(settings.sandbox.filesystem).not.toHaveProperty("allowRead");
    for (const { folder, files } of unreadable(home)) {
      for (const path of [folder, ...files.map((file) => join(folder, file))]) expect(sandboxCovers(denyRead, path, home), path).toBe(true);
    }
    for (const path of READABLE) expect(sandboxCovers(denyRead, join(home, path), home), path).toBe(false);
  },
);

Then(
  "Unix sockets are blocked, by leaving `sandbox.network.allowUnixSockets` and `sandbox.network.allowAllUnixSockets` unset",
  ({ claudeCode: { settings } }: World) => {
    expect(settings.sandbox).not.toHaveProperty("network");
  },
);

Then("`Read`\\/`Edit` deny rules cover the same places", ({ claudeCode: { home, settings } }: World) => {
  const { deny } = settings.permissions;
  for (const tool of ["Read", "Edit"] as const) {
    for (const { folder, files } of unreadable(home)) {
      for (const file of files) expect(ruleMatches(deny, tool, join(folder, file), home), `${tool} ${join(folder, file)}`).toBe(true);
    }
    for (const path of READABLE) expect(ruleMatches(deny, tool, join(home, path), home), `${tool} ${path}`).toBe(false);
  }
});

/** `path`, and its spelling under macOS's `/private`. */
export const inBothSpellings = (path: string) => [path, `/private${path}`];

/** Files in the control socket folder of the user `uid`. */
export const inFolderOf = (uid: number) => ["canary", "AbC123/alive", "AbC123/gpg/gpg"].map((name) => join(controlDirPath(uid), name));

const LOOKALIKES = ["/tmp/ssh-secrets-mcp", "/tmp/ssh-secrets-mcp.log", "/tmp/other/ssh-secrets-mcp-501/x", "/tmp/x"];

Then(
  "`sandbox.filesystem.denyWrite` blocks writes from Bash, and `Edit` deny rules block the file tools, which the sandbox does not cover",
  ({ claudeCode: { home, settings } }: World) => {
    const { denyWrite } = settings.sandbox.filesystem;
    const own = process.getuid?.() ?? -1;
    for (const path of inFolderOf(own).flatMap(inBothSpellings)) {
      expect(sandboxCovers(denyWrite, path, home), `Bash, ${path}`).toBe(true);
      expect(ruleMatches(settings.permissions.deny, "Edit", path, home), `the file tools, ${path}`).toBe(true);
    }
    for (const path of LOOKALIKES.flatMap(inBothSpellings)) {
      expect(sandboxCovers(denyWrite, path, home), `Bash, ${path}`).toBe(false);
      expect(ruleMatches(settings.permissions.deny, "Edit", path, home), `the file tools, ${path}`).toBe(false);
    }
  },
);

Then(
  /^the shipped `Edit` deny rules are `(Edit\([^`]+\))` and `(Edit\([^`]+\))`, which cover every uid$/,
  ({ claudeCode: { home, settings } }: World, first: string, second: string) => {
    const rules = settings.permissions.deny.filter((rule) => rule.includes("/tmp/ssh-secrets-mcp"));
    expect(rules).toEqual([first, second]);
    for (const path of [0, 501, 4_294_967_294].flatMap(inFolderOf).flatMap(inBothSpellings)) {
      expect(ruleMatches(rules, "Edit", path, home), path).toBe(true);
    }
  },
);

Then(
  "the installer adds the Operator's own folder, in both spellings, to `sandbox.filesystem.denyWrite`",
  ({ claudeCode: { settings } }: World) => {
    const { denyWrite } = settings.sandbox.filesystem;
    const uid = String(process.getuid?.());
    expect(denyWrite.filter((path) => path.includes("/tmp/ssh-secrets-mcp"))).toEqual([`/tmp/ssh-secrets-mcp-${uid}`, `/private/tmp/ssh-secrets-mcp-${uid}`]);
  },
);
