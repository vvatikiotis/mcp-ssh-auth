/**
 * Step definitions of `features/harness-setup.feature` on the guardrails rules that the pi installer wrote for an
 * Operator, applied to calls of pi's tools as `guardrails.ts` says. A `bash` command names a file as an argument or as
 * the target of a redirect.
 */
import { dirname, join, relative } from "node:path";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { autoDenied, BLOCKED_TOOLS, commandRefusedBy, type Guardrails, inProject, type PiFolders, refusedIn } from "../guardrails.ts";
import { onlyOne, temporaryFolder } from "./example-hosts.ts";
import { configured, installForPi, installForPiIn, type InstalledForPi } from "./harness-settings-installed.ts";
import type { ScenarioWorld } from "./servers.ts";

interface World extends ScenarioWorld {
  pi: InstalledForPi;
  commands: ReadonlyArray<string>;
  withAgentDir: ReadonlyArray<InstalledForPi>;
}

const EVERY_TOOL = BLOCKED_TOOLS.noAccess;

/** The rule of the control socket folder, the config folder and `~/.ssh/config`. */
export const READ_ONLY = "ssh-secrets-mcp-read-only";

/** `path`, a path in the home folder, as an agent can write it, in a pi session in a project folder. */
export const spellings = (path: string, { home, cwd }: PiFolders) => {
  const absolute = join(home, path);
  return [`~/${path}`, absolute, `$HOME/${path}`, `\${HOME}/${path}`, relative(cwd, absolute)];
};

const refusals = (config: Guardrails, folders: PiFolders, path: string) =>
  Object.fromEntries(EVERY_TOOL.map((tool) => [tool, refusedIn(config, folders, tool, path)]));

/** The rule `id` refuses each of `tools`, and only those of pi's tools, on each of `paths`. */
export const expectRefusedOnly = (config: Guardrails, folders: PiFolders, tools: ReadonlyArray<string>, paths: ReadonlyArray<string>, id: string) => {
  expect(paths.length).toBeGreaterThan(0);
  const expected = Object.fromEntries(EVERY_TOOL.map((tool) => [tool, tools.includes(tool) ? id : undefined]));
  for (const path of paths) expect(refusals(config, folders, path), path).toEqual(expected);
};

/** No tool of pi is refused on any of `paths`. */
export const expectLetThrough = (config: Guardrails, folders: PiFolders, paths: ReadonlyArray<string>) => {
  expect(paths.length).toBeGreaterThan(0);
  for (const path of paths) expect(new Set(Object.values(refusals(config, folders, path))), path).toEqual(new Set([undefined]));
};

Given("the shipped settings for pi are installed", async (world: World) => {
  world.pi = await installForPi(world);
});

Then(
  "the guardrails rules give no access to the `pass` store, `~\\/.gnupg` and `~\\/.ssh`, except reading `~\\/.ssh\\/config` with pi's `read`, `ls`, `find` and `grep` tools",
  ({ pi: { home, guardrails } }: World) => {
    const folders = inProject(home);
    const places = {
      "ssh-secrets-mcp-pass-store": [
        ...[".password-store", ".password-store/example-host-2/example-user.gpg", ".password-store/.git/config", ".password-store/.gpg-id"],
        relative(home, join(configured(home).pass_store, "example-host-2", "example-user.gpg")),
      ],
      "ssh-secrets-mcp-gnupg": [".gnupg", ".gnupg/private-keys-v1.d/x.key", ".gnupg/S.gpg-agent"],
      "ssh-secrets-mcp-ssh": [".ssh", ".ssh/id_ed25519", ".ssh/id_ed25519.pub", ".SSH/id_ed25519", ".ssh/conf.d/hosts.conf", ".ssh/config.d/hosts"],
    };
    for (const [id, paths] of Object.entries(places)) {
      expectRefusedOnly(guardrails, folders, EVERY_TOOL, paths.flatMap((path) => spellings(path, folders)), id);
    }
    expectLetThrough(guardrails, folders, ["src/main.ts", "~/notes/.sshrc", "~/.ssh-secrets-mcp-backups/x", "~/vaults/passwords/x", "~/.config/other/x"]);
    for (const path of spellings(".ssh/config", folders)) {
      const allowed = EVERY_TOOL.filter((tool) => refusedIn(guardrails, folders, tool, path) === undefined);
      expect(allowed, path).toEqual(["read", "grep", "find", "ls"]);
    }
  },
);

Given(/^a bash command names `~\/\.ssh\/config` \(even `cat ~\/\.ssh\/config`\)$/, (world: World) => {
  const absolute = join(world.pi.home, ".ssh", "config");
  world.commands = [
    ...["cat ~/.ssh/config", "cat $HOME/.ssh/config", `cat ${absolute}`, "cat ../../.ssh/config", "cat ~/.SSH/config", "cat < ~/.ssh/config"],
    ...["echo '# canary' >> ~/.ssh/config", "tee -a ~/.ssh/config", "cp ./config ~/.ssh/config", "git status && rm '~/.ssh/config'", "ls | tee ~/.ssh/config"],
  ];
});

Then("it is refused, which keeps the file read-only", ({ commands, pi: { home, guardrails } }: World) => {
  expect(commands.length).toBeGreaterThan(0);
  for (const command of commands) expect(commandRefusedBy(guardrails, inProject(home), command), command).toBe(READ_ONLY);
  for (const command of ["cat ./config", "cat ~/.ssh.config", "cat /etc/ssh/config"]) {
    expect(commandRefusedBy(guardrails, inProject(home), command), command).toBeUndefined();
  }
  expectRefusedOnly(guardrails, inProject(home), BLOCKED_TOOLS.readOnly, spellings(".ssh/config", inProject(home)), READ_ONLY);
});

const RUNS_PASS = [
  ...["{ pass show x; }", "! pass show x", "if true; then pass show x; fi", "for i in 1; do pass show $i; done", "if pass show x; then ls; fi"],
  ...["while ! pass x; do ls; done", "until pass x; do ls; done", "if a; then b; elif pass x; then c; else pass y; fi", "timeout 5 pass show x"],
  ...["timeout -k 2 5s pass show x", "timeout -s KILL 5 pass show a", "nice -n 5 pass x", "\\pass show x", "eval pass show x", 'eval "pass show x"'],
  ...["eval 'pass show x'", "'pass' show x", '"/opt/homebrew/bin/pass" show x', "builtin command pass x", "x=$( pass a )", "a; { ! pass x; }"],
  ...["FOO=1 timeout 5 pass x", "ls && time pass", "sudo -u x pass x", "sudo --user me pass show a", "sudo -s pass x", "xargs -I {} pass show {}"],
  ...["pass", "sh -c 'timeout 5 pass x'", "find . -exec pass show {} \\;", "find . -execdir pass show {} +", "cat <(pass show a)"],
  ...[">out pass show a", "2>/dev/null pass show a", "time { pass show a; }", "f() { pass show a; }; f", 'FOO="a b" pass show a'],
  ...["FOO='a b' BAR=1 pass show a", "bash --norc -c 'pass show a'", "dash -c 'pass show a'", "bash /opt/homebrew/bin/pass show a"],
  ...["caffeinate pass x", "caffeinate -i pass x", "setsid pass x", "watch -n 5 pass x", "env -u A pass x", "env FOO=1 pass show a"],
  ...["/usr/bin/env pass show a", "echo $(pass show a)", "x=`pass a`", "(pass show a)", "( pass show a )", "ls | xargs pass show"],
  ...["cd x && pass show a", "true; pass show a", "command pass show x", "exec pass show x", "nohup pass show x &", 'bash -lc "pass show a"'],
  ...["PASSWORD_STORE_DIR=/x pass", 'zsh -c "pass x"', "echo a\npass show x", "timeout 5 \\\n pass show x", "env -i PATH=/x pass a", "pass|cat"],
  ...["pass>f", "elif\tpass x", "GPG_TTY=$(tty) pass show x", 'PASSWORD_STORE_DIR="$HOME"/store pass show x'],
  ...["PASSWORD_STORE_DIR=$(pwd)/store pass show x", "A=a\\ b pass x", "/opt/homebrew/bin/pass show a"],
];

const DECRYPTS = [
  ...["gpg x.gpg", "gpg < x", "gpg <x", "gpg --batch x.gpg", "gpg -o out x.gpg", "/opt/homebrew/bin/gpg ~/.password-store/a.gpg"],
  ...["timeout 5 gpg a.gpg", "cat f | gpg --decrypt", "gpg --quiet --output o a.gpg", "{ gpg a.gpg; }", "cat a.gpg | gpg", "cat a.gpg | gpg -q"],
  ...["cat a | gpg --batch -o out", "cat a | gpg -", "cat a | gpg -o out -", "gpg --no-tty a.gpg", "gpg --homedir ~/x a.gpg"],
  ...["gpg --pinentry-mode loopback a.gpg", "gpg --output=out a.gpg", "gpg -o- a.gpg", "gpg -a a.gpg", "gpg -- a.gpg", "gpg >out a.gpg"],
  ...["gpg 2>/dev/null a.gpg", "ls *.gpg | xargs gpg", "find . -name \"*.gpg\" -exec gpg {} \\;", 'gpg "$f"', "gpg $f", "gpg 'my file.gpg'"],
  ...["sudo gpg a.gpg", "env A=1 gpg a.gpg", "xargs -n 1 gpg -q", '"gpg" a.gpg', "gpg2 a.gpg", "gpg -d x", "gpg -qd f"],
  ...["gpg --batch --quiet --decrypt f", "x=$(gpg a.gpg)", "for f in *.gpg; do gpg $f; done", "gpg --homedir /tmp/gpghome -d x.gpg"],
  ...["gpg --keyring ./gpgkeys --decrypt x", "gpg -o gpgout.txt -d x", "GPG_TTY=$(tty) gpg a.gpg", "gpg2 -d f", "/opt/homebrew/bin/gpg -d f"],
  ...["cat f | gpg -d"],
];

const NAMES_CONTROL_FOLDER = [
  ...["ls /tmp/ssh-secrets-mcp-501", "ls /private/tmp/ssh-secrets-mcp-501/", "ssh -S /private/tmp/ssh-secrets-mcp-501/c4b2 -O check example-host-2"],
  ...["curl --unix-socket /tmp/ssh-secrets-mcp-501/f3a9c1 http://localhost/", "ssh -o ControlPath=/tmp/ssh-secrets-mcp-0/x example-host-2"],
];

const ORDINARY = [
  ...["ls ~/.ssh-secrets-mcp-backups", "ls /tmp/ssh-secrets-mcp-notes", "ls /tmp/ssh-secrets-mcp", "cat harness/pi/ssh-secrets-mcp-approvals.ts"],
  ...['git commit -m "tests pass now"', "pass_through=1 make", "rg -n 'pass' src/", "echo bypass", "gpg --list-keys", "gpgconf --kill gpg-agent"],
  ...["command -v pass", "which pass", "brew install pass gnupg", "make pass", "timeout 5 make pass", 'git commit -m "if tests pass, do it"'],
  ...["cat pass", "gpg --version", "gpg --import key.asc", "gpg --verify a.sig a", 'echo "use gpg keys"', "for t in a b; do echo pass; done"],
  ...["echo then pass", "pnpm test -- --passWithNoTests", "grep -n passwd /etc/x", "git log --grep=pass", 'grep "pass" log'],
  ...['node --test 2>&1 | grep -E "^# (pass|fail)"', "gpg -k", "gpg -e -r x f", "gpg --encrypt -r x f.txt", "gpg -c f.txt", "gpg --armor --export x"],
  ...["command -v gpg", 'ls; echo "all pass"', "man gpg", "type pass", 'git commit -m "fix: do not pass x"', "brew install gpg pinentry-mac"],
  ...["npm run pass", "git log --grep=gpg --decorate", "rg -n 'if (!pass)' src", "node -e 'if (!pass) throw 1'", "rg 'pass|gpg key' docs"],
  ...['echo "fail; gpg missing"', "git commit -m \"x\n\ngpg reads the file.\n\"", "rg 'pass|gpg' docs", 'rg "a|gpg" docs'],
  ...["cat > f <<EOF\nif (!pass) return;\nEOF", "git diff HEAD~1 -- docs/pass.md", "ls ~/pass", "cp pass.txt x", 'echo "1 pass"', "jq .pass f.json"],
  ...["./pass.sh", "vitest run | grep pass", "bash scripts/pass-check.sh", 'sh -c "echo pass"', "find . -name pass", "time make pass"],
  ...['test "$x" = pass && ls', "docker run -e pass=1 x", "PASS=1 make", "git tag -s v1 -m gpg", "git config gpg.program /x", "ls /usr/share/gpg"],
  ...["sudo apt install gpg", "npm test && echo pass", "printf \"pass\\n\"", "export GPG_TTY=$(tty)", "gpg --full-generate-key", "gpg --edit-key x"],
  ...["gpg --recv-keys x", "brew list | grep gpg", "brew --prefix gpg", "git log -1 --show-signature", "gpg --encrypt -r a f"],
  ...["pass=$((pass + 1))", "echo $(( pass + fail ))"],
  ...["ssh example-host-2 uptime", "pnpm setup:pi"],
];

/** Each takes a pattern with nested repeats more than 2^30 steps. */
const LONG = ["-u 1 ", "1=1 ", "-u ", "-u env ", "a=/env ", ">/env ", "-x/env "].map((option) => `env ${option.repeat(30)}"x"`);

const ASSEMBLED = ["p=pa; ${p}ss show a", 'eval "$(printf %s cGFzcyBzaG93IGE= | base64 -d)"'];

Then(
  /^bash commands that run `pass`, decrypt with `gpg`, or whose text matches the regex `([^`]+)` are denied automatically \(the control socket folder `\/tmp\/ssh-secrets-mcp-<uid>`; unanchored, so it also matches the macOS `\/private\/tmp` path, but not `~\/\.ssh-secrets-mcp-backups`\)$/,
  ({ pi: { guardrails } }: World, regex: string) => {
    const descriptions = {
      "ssh-secrets-mcp: runs pass, which decrypts Credentials": RUNS_PASS,
      "ssh-secrets-mcp: decrypts with gpg": DECRYPTS,
      "ssh-secrets-mcp: names the control socket folder of the MCP server": NAMES_CONTROL_FOLDER,
    };
    for (const [description, commands] of Object.entries(descriptions)) {
      for (const command of commands) expect(autoDenied(guardrails, command)?.description, command).toBe(description);
    }
    const [ofControlFolder] = NAMES_CONTROL_FOLDER;
    expect(autoDenied(guardrails, String(ofControlFolder))?.pattern).toBe(regex);
    for (const command of [...ORDINARY, ...LONG, ...ASSEMBLED]) expect(autoDenied(guardrails, command), command).toBeUndefined();
  },
);

Then(
  /^guardrails `readOnly` rules make the control socket folder read-only, with the regex `([^`]+)`$/,
  ({ pi: { home, guardrails } }: World, regex: string) => {
    const rules = guardrails.policies.rules.filter(({ patterns }) => patterns.some(({ pattern }) => pattern === regex));
    expect(onlyOne(rules, `rules with ${regex}`)).toMatchObject({ id: READ_ONLY, protection: "readOnly" });
    const inside = ["", "/", "/canary", "/AbC123/gpg/getopt"].flatMap((name) => [0, 501].map((uid) => `/tmp/ssh-secrets-mcp-${uid}${name}`));
    const folders = inProject(home);
    expectRefusedOnly(guardrails, folders, BLOCKED_TOOLS.readOnly, [...inside, ...inside.map((path) => `/private${path}`)], READ_ONLY);
    expectLetThrough(guardrails, folders, [
      ...["/tmp/ssh-secrets-mcp-notes/x", "/tmp/ssh-secrets-mcp-501-notes/x", "/tmp/ssh-secrets-mcp/x", "/tmp/x", "/private/tmp/x"],
      ...["/tmp/other/ssh-secrets-mcp-501/x", "/var/tmp/ssh-secrets-mcp-501/x", "~/.ssh-secrets-mcp-backups/x"],
    ]);
  },
);

const CONTROL_FOLDERS = ["/tmp/ssh-secrets-mcp-501", "/private/tmp/ssh-secrets-mcp-501"];

/** The regex names the folder in the text of these; guardrails reads no path in them. */
const AS_TEXT = [
  ...CONTROL_FOLDERS.flatMap((folder) => [
    ...[`ssh -o ControlPath=${folder}/AbC123/ctl example-host-2`, `python3 -c 'connect("${folder}/AbC123/alive")'`, `echo ${folder}`],
  ]),
  "cd /tmp && ls ssh-secrets-mcp-501",
];

const AS_A_PATH = CONTROL_FOLDERS.flatMap((folder) => [
  ...[`ls ${folder}`, `cat ${folder}/AbC123/alive`, `touch "${folder}/canary"`, `echo x > ${folder}/canary`],
  ...[`curl --unix-socket ${folder}/AbC123/fwd http://localhost/`, `ssh -S ${folder}/AbC123/ctl -O check example-host-2`],
]);

Given("a bash command names the control socket folder", (world: World) => {
  world.commands = [...AS_A_PATH, ...AS_TEXT];
});

Then(
  "it is refused: by the read-only rule of `id-harness-setup-pi-control-socket-read-only` when it names it as a path, otherwise by the auto-deny of `id-harness-setup-pi-auto-deny`",
  ({ commands, pi: { home, guardrails } }: World) => {
    const refusals = commands.map((command) => [command, commandRefusedBy(guardrails, inProject(home), command)]);
    expect(refusals).toEqual([
      ...AS_A_PATH.map((command) => [command, READ_ONLY]),
      ...AS_TEXT.map((command) => [command, "ssh-secrets-mcp: names the control socket folder of the MCP server"]),
    ]);
    for (const command of ["ls /tmp", "ls ~/.ssh-secrets-mcp-backups"]) expect(commandRefusedBy(guardrails, inProject(home), command), command).toBeUndefined();
  },
);

const PI_SETTINGS = "ssh-secrets-mcp-pi-settings";

const OWN_FILES = [
  ...["extensions", "extensions/ssh-secrets-mcp-approvals.ts", "extensions/guardrails.json", "extensions/new-extension.ts"],
  ...["settings.json", "mcp.json"],
];

const NOT_OWN_FILES = ["sessions/x.jsonl", "settings.json.tmp", "extensions-old/x", "auth.json"];

Then(
  /^`~\/\.pi\/agent\/extensions\/` \(this project's approval extension and `guardrails\.json`\), `~\/\.pi\/agent\/settings\.json`, `~\/\.pi\/agent\/mcp\.json` \(where the MCP server is registered\) and every `\.pi\/` folder under the working directory are read-only for pi's tools \(guardrails `readOnly` rules\)$/,
  ({ pi: { home, extensions, guardrails } }: World) => {
    expect(extensions).toBe(join(home, ".pi", "agent", "extensions"));
    const folders = inProject(home);
    const own = [...OWN_FILES.map((name) => `.pi/agent/${name}`), ".PI/agent/mcp.json"].flatMap((path) => spellings(path, folders));
    const underCwd = [".pi", "./.pi/settings.json", "sub/dir/.pi/x", join(folders.cwd, ".pi", "extensions", "guardrails.json"), "~/projects/app/sub/.pi/x"];
    expectRefusedOnly(guardrails, folders, BLOCKED_TOOLS.readOnly, [...own, ...underCwd], PI_SETTINGS);
    expectLetThrough(guardrails, folders, [...NOT_OWN_FILES.map((name) => `~/.pi/agent/${name}`), "./pip.txt", "./x.pi", "./.pip/x", "src/.pi.bak"]);

    const inExtensions = { home, cwd: extensions };
    for (const command of ["cat guardrails.json", "ls .", "echo x >> ssh-secrets-mcp-approvals.ts"]) {
      expect(commandRefusedBy(guardrails, inExtensions, command), `${command}, in the extensions folder`).toBe(PI_SETTINGS);
    }
    const everything = [".pi", ...NOT_OWN_FILES.map((name) => `.pi/agent/${name}`)].flatMap((path) => [path, `~/${path}`, join(home, path)]);
    expectRefusedOnly(guardrails, { home, cwd: home }, BLOCKED_TOOLS.readOnly, everything, PI_SETTINGS);
  },
);

/** A change to `.pi/extensions/guardrails.json` in a project, which overrides the rule with this id. */
const OVERRIDES_A_RULE = `{ "policies": { "rules": [{ "id": "${PI_SETTINGS}", "enabled": false }] } }`;

Then(
  "so a tool call that names one of them by its usual path to change it is refused, also one that would switch off the approval prompts or the rules, or override a rule by its id from a project's `.pi\\/extensions\\/guardrails.json`",
  ({ pi: { home, guardrails } }: World) => {
    const folders = inProject(home);
    const own = OWN_FILES.flatMap((name) => [`~/.pi/agent/${name}`, join(home, ".pi", "agent", name)]);
    for (const file of [...own, ".pi/settings.json", "sub/dir/.pi/x", ".pi/extensions/guardrails.json"]) {
      for (const tool of ["write", "edit"]) expect(refusedIn(guardrails, folders, tool, file), `${tool} ${file}`).toBe(PI_SETTINGS);
      for (const command of [`rm -r ${file}`, `echo x > ${file}`, `mv ${file} old`, `cp new ${file}`, `sed -i '' s/a/b/ ${file}`]) {
        expect(commandRefusedBy(guardrails, folders, command), command).toBe(PI_SETTINGS);
      }
    }
    const switchingOff = [
      "rm ~/.pi/agent/extensions/ssh-secrets-mcp-approvals.ts",
      `echo '{ "enabled": false }' > ~/.pi/agent/extensions/guardrails.json`,
      `mkdir -p .pi/extensions && echo '${OVERRIDES_A_RULE}' > .pi/extensions/guardrails.json`,
    ];
    for (const command of switchingOff) expect(commandRefusedBy(guardrails, folders, command), command).toBe(PI_SETTINGS);
  },
);

Given("`PI_CODING_AGENT_DIR` is set", async (world: World) => {
  world.withAgentDir = [
    await installForPiIn(world, (home) => join(home, "elsewhere", "pi.d")),
    await installForPiIn(world, async () => join(await temporaryFolder(world, "sst-agent-"), "pi.d")),
  ];
});

Then("the same files in that folder are read-only too", ({ withAgentDir }: World) => {
  expect(withAgentDir).toHaveLength(2);
  for (const { home, extensions, guardrails } of withAgentDir) {
    const agentDir = dirname(extensions);
    const folders = inProject(home);
    const written = (name: string) => {
      const path = relative(home, join(agentDir, name));
      return path.startsWith("..") ? [join(agentDir, name), relative(folders.cwd, join(agentDir, name))] : spellings(path, folders);
    };
    expectRefusedOnly(guardrails, folders, BLOCKED_TOOLS.readOnly, OWN_FILES.flatMap(written), PI_SETTINGS);
    expectLetThrough(guardrails, folders, [...NOT_OWN_FILES.flatMap(written), `${agentDir}-other/settings.json`, join(home, "elsewhere", "pixd", "mcp.json")]);
    expectRefusedOnly(guardrails, folders, BLOCKED_TOOLS.readOnly, OWN_FILES.map((name) => `~/.pi/agent/${name}`), PI_SETTINGS);
    for (const command of [`cat ${join(agentDir, "mcp.json")}`, `echo x > ${join(extensions, "guardrails.json")}`]) {
      expect(commandRefusedBy(guardrails, folders, command), command).toBe(PI_SETTINGS);
    }
  }
});
