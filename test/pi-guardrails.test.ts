import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, matchesGlob, relative, resolve } from "node:path";
import { expect, test } from "vitest";

const root = join(import.meta.dirname, "..");
const home = homedir();

interface Pattern {
  pattern: string;
  regex?: boolean;
  description?: string;
}

interface Rule {
  id: string;
  protection: "none" | "readOnly" | "noAccess";
  patterns: Pattern[];
  allowedPatterns?: Pattern[];
  onlyIfExists?: boolean;
  respectCwd?: boolean;
  enabled?: boolean;
}

interface Guardrails {
  enabled?: boolean;
  features?: { policies?: boolean; permissionGate?: boolean };
  policies?: { rules?: Rule[] };
  permissionGate?: { autoDenyPatterns?: Pattern[] };
}

const shipped = async (): Promise<Guardrails> =>
  JSON.parse(await readFile(join(root, "harness", "pi", "guardrails.json"), "utf8")) as Guardrails;

/*
 * How @aliou/pi-guardrails 0.24.1 applies a policy rule to a path (extensions/guardrails/rules.ts), for rules with
 * `onlyIfExists: false` and `respectCwd: false`: the path is tried in its cwd-relative, `~/` and absolute forms; a
 * regex pattern matches any form case-insensitively; a glob with no `/` matches the basename.
 */
const BLOCKED_TOOLS: Record<Rule["protection"], string[]> = {
  noAccess: ["read", "write", "edit", "bash", "grep", "find", "ls"],
  readOnly: ["write", "edit", "bash"],
  none: [],
};

const cwd = join(home, "projects", "app");

function forms(path: string): string[] {
  const expanded = path === "~" || path.startsWith("~/") ? home + path.slice(1) : path;
  const absolute = resolve(cwd, expanded);
  const out = new Set<string>();
  const rel = relative(cwd, absolute);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) out.add(rel || ".");
  if (absolute === home) out.add("~");
  else if (absolute.startsWith(`${home}/`)) out.add(`~/${absolute.slice(home.length + 1)}`);
  out.add(absolute);
  return [...out];
}

function matches(pattern: Pattern, form: string): boolean {
  if (pattern.regex) return new RegExp(pattern.pattern, "i").test(form);
  return matchesGlob(pattern.pattern.includes("/") ? form : (form.split("/").pop() ?? form), pattern.pattern);
}

/** The id of the rule that refuses `tool` on `path`, or undefined when guardrails lets it through. */
function refusedBy(config: Guardrails, tool: string, path: string): string | undefined {
  const fs = forms(path);
  const any = (patterns: Pattern[] | undefined) => (patterns ?? []).some((p) => fs.some((f) => matches(p, f)));
  return (config.policies?.rules ?? []).find(
    (rule) =>
      (rule.enabled ?? true) &&
      BLOCKED_TOOLS[rule.protection].includes(tool) &&
      any(rule.patterns) &&
      !any(rule.allowedPatterns),
  )?.id;
}

test("the rules apply whether or not the file exists and wherever pi runs, as the evaluator above assumes", async () => {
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
    "~/.password-store/egov/egov-sys-VM-8/egov.gpg",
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

test("pi's write, edit and bash tools cannot change the Homebrew folders, the config folder or ~/.ssh/config", async () => {
  const config = await shipped();
  const paths = [
    "/opt/homebrew",
    "/opt/homebrew/bin/pass",
    "/opt/homebrew/bin/new-program",
    "/opt/homebrew/Cellar/gnupg/2.4.7/bin/gpg",
    "/usr/local",
    "/usr/local/bin/gpg",
    "/USR/LOCAL/bin/gpg",
    "~/.config/ssh-secrets-mcp",
    "~/.config/ssh-secrets-mcp/config.yaml",
    "~/.config/ssh-secrets-mcp/vm8-ca.pem",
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

test("pi's write and edit tools still change ordinary files", async () => {
  const config = await shipped();
  const paths = ["src/main.ts", "/tmp/x", "~/.config/other/x", "/usr/local-tools/x", "/opt/homebrewery/x", "~/.ssh-secrets-mcp-backups/x"];
  for (const tool of ["write", "edit"]) {
    for (const path of paths) expect(refusedBy(config, tool, path), `${tool} ${path}`).toBeUndefined();
  }
});

/** The auto-deny pattern that refuses a bash command, as guardrails matches it: a regex, or else a substring. */
function autoDenied(config: Guardrails, command: string): Pattern | undefined {
  return (config.permissionGate?.autoDenyPatterns ?? []).find((p) =>
    p.regex ? new RegExp(p.pattern).test(command) : command.includes(p.pattern),
  );
}

test("bash commands that run pass are refused", async () => {
  const config = await shipped();
  for (const command of [
    "pass",
    "pass show egov/egov-sys-VM-8/egov",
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
    "ssh -S /private/tmp/ssh-secrets-mcp-501/c4b2 -O check egov-sys-VM-8",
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
    "ssh egov-sys-VM-8 uptime",
    "ls ~/.ssh-secrets-mcp-backups",
    "ls /tmp/ssh-secrets-mcp-tests",
    "pnpm setup:pi",
    "cat harness/pi/ssh-secrets-mcp-approvals.ts",
  ]) {
    expect(autoDenied(config, command), command).toBeUndefined();
  }
});
