import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { autoDenied, BLOCKED_TOOLS, type Guardrails, refusedBy as refused } from "./guardrails.ts";

const root = join(import.meta.dirname, "..");
const home = homedir();

const shipped = async (): Promise<Guardrails> =>
  JSON.parse(await readFile(join(root, "harness", "pi", "guardrails.json"), "utf8")) as Guardrails;

const refusedBy = (config: Guardrails, tool: string, path: string) => refused(config, tool, path, home);

test("the rules apply whether or not the file exists and wherever pi runs, as the evaluator in guardrails.ts assumes", async () => {
  // Defaults are onlyIfExists: true (a new file in /opt/homebrew/bin could be written) and respectCwd: true (with pi
  // started in the home folder, `~/.ssh/...` patterns would be skipped).
  for (const rule of (await shipped()).policies?.rules ?? []) {
    expect(rule.onlyIfExists, rule.id).toBe(false);
    expect(rule.respectCwd, rule.id).toBe(false);
  }
});

test("no tool of pi reaches the pass store, ~/.gnupg or ~/.ssh, in any spelling", async () => {
  const config = await shipped();
  const places = [
    "~/.password-store",
    "~/.password-store/example-user/example-host-2/example-user.gpg",
    "~/.password-store/.git/config",
    "~/.password-store/.gpg-id",
    `${home}/.password-store/a.gpg`,
    "../../.password-store/a.gpg",
    "~/.gnupg",
    "~/.gnupg/private-keys-v1.d/x.key",
    "~/.gnupg/S.gpg-agent",
    "~/.ssh",
    "~/.ssh/id_ed25519",
    `${home}/.ssh/id_rsa`,
    "~/.SSH/id_ed25519",
    "~/.ssh/config.d/hosts",
    // A shell word that guardrails cannot expand is matched as written.
    "$HOME/.ssh/id_ed25519",
    "${HOME}/.gnupg/S.gpg-agent",
  ];
  for (const tool of BLOCKED_TOOLS.noAccess) {
    for (const path of places) expect(refusedBy(config, tool, path), `${tool} ${path}`).toBeDefined();
  }
});

test("the read tools still reach ~/.ssh/config, the config folder, the Homebrew folders and ordinary files", async () => {
  const config = await shipped();
  const paths = [
    "~/.ssh/config",
    `${home}/.ssh/config`,
    "~/.config/ssh-secrets-mcp/config.yaml",
    "/opt/homebrew/bin/pass",
    "/usr/local/bin/gpg",
    "src/main.ts",
    "~/.ssh-secrets-mcp-backups/x",
    "~/notes/.sshrc",
  ];
  for (const tool of ["read", "grep", "find", "ls"]) {
    for (const path of paths) expect(refusedBy(config, tool, path), `${tool} ${path}`).toBeUndefined();
  }
});

test("pi's write, edit and bash tools cannot change the control socket folder, the config folder or ~/.ssh/config", async () => {
  const config = await shipped();
  const paths = [
    "/tmp/ssh-secrets-mcp-501",
    "/tmp/ssh-secrets-mcp-501/canary",
    "/tmp/ssh-secrets-mcp-501/AbC123/gpg/getopt",
    "/private/tmp/ssh-secrets-mcp-501/canary",
    "/private/tmp/ssh-secrets-mcp-501/AbC123/gpg/gpg2",
    "~/.config/ssh-secrets-mcp",
    "~/.config/ssh-secrets-mcp/config.yaml",
    "~/.config/ssh-secrets-mcp/example-host-2-ca.pem",
    `${home}/.config/ssh-secrets-mcp/config.yaml`,
    "~/.ssh/config",
    `${home}/.ssh/config`,
    "$HOME/.ssh/config",
    "$HOME/.config/ssh-secrets-mcp/config.yaml",
  ];
  for (const tool of BLOCKED_TOOLS.readOnly) {
    for (const path of paths) expect(refusedBy(config, tool, path), `${tool} ${path}`).toBeDefined();
  }
});

test("pi's write, edit and bash tools can change the Homebrew folders: the Operator keeps the OS's programs safe", async () => {
  const config = await shipped();
  for (const tool of BLOCKED_TOOLS.readOnly) {
    for (const path of ["/opt/homebrew/bin/pass", "/opt/homebrew/Cellar/gnupg/2.4.7/bin/gpg", "/usr/local/bin/gpg"]) {
      expect(refusedBy(config, tool, path), `${tool} ${path}`).toBeUndefined();
    }
  }
});

test("pi's write and edit tools still change ordinary files", async () => {
  const config = await shipped();
  const paths = [
    "src/main.ts",
    "/tmp/x",
    "~/.config/other/x",
    "/usr/local-tools/x",
    "/opt/homebrewery/x",
    "~/.ssh-secrets-mcp-backups/x",
    "/tmp/ssh-secrets-mcp-notes/x",
    "/tmp/other/ssh-secrets-mcp-501/x",
  ];
  for (const tool of ["write", "edit"]) {
    for (const path of paths) expect(refusedBy(config, tool, path), `${tool} ${path}`).toBeUndefined();
  }
});

test("bash commands that run pass are refused", async () => {
  const config = await shipped();
  for (const command of [
    "pass",
    "pass show example-user/example-host-2/example-user",
    "/opt/homebrew/bin/pass show a",
    "/usr/local/bin/pass show a",
    "echo $(pass show a)",
    "x=`pass a`",
    "env FOO=1 pass show a",
    "/usr/bin/env pass show a",
    "FOO=1 pass show a",
    "PASSWORD_STORE_DIR=/x pass",
    "sh -c 'pass show a'",
    'bash -lc "pass show a"',
    "(pass show a)",
    "ls | xargs pass show",
    "cd x && pass show a",
    "true; pass show a",
    "command pass show x",
    "exec pass show x",
  ]) {
    expect(autoDenied(config, command), command).toBeDefined();
  }
});

test("bash commands that decrypt with gpg are refused", async () => {
  const config = await shipped();
  for (const command of [
    "gpg -d ~/.password-store/a.gpg",
    "gpg --decrypt f",
    "gpg -qd f",
    "gpg --batch --quiet --decrypt f",
    "gpg2 -d f",
    "/opt/homebrew/bin/gpg -d f",
    "cat f | gpg -d",
  ]) {
    expect(autoDenied(config, command), command).toBeDefined();
  }
});

test("bash commands that name the control socket folder are refused, in /tmp and in macOS's /private/tmp", async () => {
  const config = await shipped();
  for (const command of [
    "ls /tmp/ssh-secrets-mcp-501",
    "ls /private/tmp/ssh-secrets-mcp-501/",
    "curl --unix-socket /tmp/ssh-secrets-mcp-501/f3a9c1 http://localhost/",
    "ssh -S /private/tmp/ssh-secrets-mcp-501/c4b2 -O check example-host-2",
    "ssh -o ControlPath=/tmp/ssh-secrets-mcp-0/x h",
  ]) {
    expect(autoDenied(config, command), command).toBeDefined();
  }
});

test("ordinary bash commands run", async () => {
  const config = await shipped();
  for (const command of [
    'git commit -m "tests pass now"',
    "pnpm test -- --passWithNoTests",
    "grep -n passwd /etc/x",
    "echo bypass",
    "pass_through=1 make",
    "git log --grep=pass",
    "rg -n 'pass' src/",
    'grep "pass" log',
    'node --test 2>&1 | grep -E "^# (pass|fail)"',
    "gpg --list-keys",
    "gpgconf --kill gpg-agent",
    "gpg --encrypt -r a f",
    "ssh example-host-2 uptime",
    "ls ~/.ssh-secrets-mcp-backups",
    "ls /tmp/ssh-secrets-mcp-tests",
    "pnpm setup:pi",
    "cat harness/pi/ssh-secrets-mcp-approvals.ts",
  ]) {
    expect(autoDenied(config, command), command).toBeUndefined();
  }
});

test("pi's write, edit and bash tools cannot change pi's extensions, settings.json, mcp.json or a .pi folder under the working directory", async () => {
  const config = await shipped();
  const paths = [
    "~/.pi/agent/extensions",
    "~/.pi/agent/extensions/ssh-secrets-mcp-approvals.ts",
    "~/.pi/agent/extensions/guardrails.json",
    "~/.pi/agent/extensions/new-extension.ts",
    `${home}/.pi/agent/extensions/guardrails.json`,
    "$HOME/.pi/agent/extensions/guardrails.json",
    "~/.PI/agent/extensions/guardrails.json",
    "~/.pi/agent/settings.json",
    `${home}/.pi/agent/settings.json`,
    "~/.pi/agent/mcp.json",
    `${home}/.pi/agent/mcp.json`,
    ".pi",
    ".pi/extensions/guardrails.json",
    "./.pi/extensions/guardrails.json",
    ".pi/settings.json",
    "sub/dir/.pi/x",
    `${home}/projects/app/.pi/extensions/guardrails.json`,
    "~/projects/app/sub/.pi/x",
  ];
  for (const tool of BLOCKED_TOOLS.readOnly) {
    for (const path of paths) expect(refusedBy(config, tool, path), `${tool} ${path}`).toBeDefined();
  }
  for (const path of paths) expect(refusedBy(config, "read", path), `read ${path}`).toBeUndefined();
});

test("pi's write and edit tools still change files that only look like pi's, and pi's other files", async () => {
  const config = await shipped();
  const paths = [
    "./pip.txt",
    "./x.pi",
    "./.pip/x",
    "src/.pi.bak",
    "~/.pi/agent/sessions/x.jsonl",
    "~/.pi/agent/settings.json.tmp",
    "~/.pi/agent/extensions-old/x",
  ];
  for (const tool of ["write", "edit"]) {
    for (const path of paths) expect(refusedBy(config, tool, path), `${tool} ${path}`).toBeUndefined();
  }
});
