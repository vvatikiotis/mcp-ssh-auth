# pi setup

The shipped pi setup (`features/harness-setup.feature` and `features/tools.feature`). It goes in the Operator's user-level pi folder `~/.pi/agent/extensions/`, never in a project's `.pi/`, so it applies in every working directory.

## Before you install: what the rules cannot stop

pi has no sandbox from the OS. guardrails matches the text of a tool call, and refuses a call that names a protected file or program in a usual way. A Misled agent can get past it with another way to name it, for example a relative path after `cd`, a shell pattern in the protected name, a whole parent folder, or a script assembled at run time. It can then read private SSH keys, ask gpg-agent to decrypt, or change the config folder, `~/.ssh/config` or pi's own settings (the known gap in pi in ADR 0007). More text rules would not close this. Claude Code runs Bash in a sandbox from the OS: use it when this risk is too high.

## What it sets

- `ssh-secrets-mcp-approvals.ts`, a pi extension of this project (no third-party permission package). Its `tool_call` handler matches the MCP server's tools as pi names them, `mcp__ssh_secrets_mcp__<tool>`. Before every tool marked "ask" it shows the tool arguments and offers:
  - allow once;
  - allow this tool for this session (until pi exits, or until `/reload`);
  - deny.

  The `_sudo` tools and `ssh_connect_root` offer only allow once and deny, and the `ssh_connect_root` prompt starts with "ROOT LOGIN: every ssh_run on this Connection runs as root without a prompt." Tools marked "allow" run without a prompt. Any of the MCP server's tools that this extension does not know prompts like an "ask" tool. Without a UI to ask (print or JSON mode), every "ask" tool is blocked.
- `guardrails.json`, rules for the guardrails package (`@aliou/pi-guardrails`), merged into `~/.pi/agent/extensions/guardrails.json`:
  - `noAccess` (all of pi's tools, `bash` included) for `~/.password-store`, `~/.gnupg` and `~/.ssh`, except `~/.ssh/config`;
  - `readOnly` (`write`, `edit` and `bash`) for the control socket folder (`/tmp/ssh-secrets-mcp-<uid>`, also under macOS's `/private/tmp`), `~/.config/ssh-secrets-mcp/` and `~/.ssh/config`;
  - `readOnly` for `~/.pi/agent/extensions/` (the approval extension and `guardrails.json`), `~/.pi/agent/settings.json`, `~/.pi/agent/mcp.json` and every `.pi/` folder under the working directory, so a tool call that names one of them by its usual path to change it is refused, also one that would switch off the approval prompts or the rules, or override a rule by its id from a project's `.pi/extensions/guardrails.json`. Change them by hand. In a pi session started inside one of these folders, `bash` commands naming files there are refused;
  - `permissionGate.autoDenyPatterns` that refuse `bash` commands that run `pass`, decrypt with `gpg`, or match the regex `ssh-secrets-mcp-[0-9]` (the control socket folder, also under macOS's `/private/tmp`).

  The file rules are case-insensitive regexes, so `~/.SSH/id_ed25519` (the same file on macOS) and dot files such as `~/.password-store/.git/config` match too. The `~/.password-store`, `~/.gnupg`, `~/.ssh` and `~/.config/ssh-secrets-mcp` rules, and those for a `pass_store` or a `PI_CODING_AGENT_DIR` in your home folder, also match a `$HOME/...` word that guardrails cannot expand. Every rule sets `onlyIfExists: false`, so a new file in `~/.config/ssh-secrets-mcp/` is refused too, and `respectCwd: false`, so the rules hold when pi runs in the home folder.

guardrails `readOnly` does not tell a read from a write in `bash`: a `bash` command that names `~/.ssh/config` (`cat ~/.ssh/config`) is refused. pi's `read`, `ls`, `find` and `grep` tools read it.

`cat ~/.ssh/config` gets "Commands naming ~/.ssh/config are not allowed: {file} is read-only. Inspect it with the read tool." That text, with its `{file}`, is the guardrails package's own message for a `readOnly` rule, and a rule's `description` does not change it (seen with `@aliou/pi-guardrails` 0.24.2). The refusal itself is right.

The patterns see `pass` or `gpg` where a command can start: at the start of a line, after a backtick, `;`, `&`, `|`, `$(` or `(`, after a shell word such as `if`, `then`, `do`, `!` or `{`, and after a program that runs another one (`env`, `sudo`, `xargs`, `timeout`, `find -exec`, `sh -c`). `gpg` is refused with `-d` or `--decrypt`, and with only a file or its input, which it also decrypts. A regex cannot tell a command from data. So a `bash` command is refused when that text is only data in it, such as a heredoc, a commit message with a line that starts with `pass`, or a PR body with a Markdown code span before the word `pass` (`` `pnpm lint` pass ``). Write such text to a file with pi's `write` tool, then pass the file (`git commit -F <file>`, `gh pr create --body-file <file>`).

Nothing locks `/opt/homebrew`, `/usr/local` or the folders of `pass_path` and `gpg_path`: keeping the OS and its programs safe, `pass` and `gpg` included, is up to you (ADR 0007). Running the installer again drops the rules for them that an earlier version installed.

## Install

Requires Node 22.18 or later (Node runs the TypeScript sources directly) and the dependencies installed with `pnpm install`.

Each Host in the Allowlist also needs a block in `~/.ssh/config` that the MCP server accepts; [Operator-Guide.md](../../Operator-Guide.md) says what that takes, and what to do when the MCP server refuses a Host.

1. Install the guardrails package, if pi does not have it yet: `pi install npm:@aliou/pi-guardrails`.
2. Write `~/.config/ssh-secrets-mcp/config.yaml` first if you set `pass_store`: the installer reads it.
3. Run `pnpm setup:pi` (or `node scripts/install-pi.ts`) from this repository. It:
   - merges `guardrails.json` into `~/.pi/agent/extensions/guardrails.json`. Your other settings and rules stay. Rules whose `id`, and auto-deny patterns whose `description`, start with `ssh-secrets-mcp` are replaced by the shipped ones. `enabled`, `features.policies` and `features.permissionGate` are set to `true`;
   - keeps the previous `guardrails.json` as `guardrails.json.bak`. Both files get the permission bits that `guardrails.json` had. When `guardrails.json` is a link, the installer changes the file that it leads to, and writes the `.bak` copy next to that file;
   - gives a `pass_store` from the config file no access, like `~/.password-store`;
   - writes `ssh-secrets-mcp-approvals.ts` into `~/.pi/agent/extensions/`, replacing an earlier copy. This comes last, after `guardrails.json` is written; the text was read from this repository before anything was written.

   It changes none of your settings, and says why, if the config file or `guardrails.json` cannot be read or parsed, if the config file is not a YAML mapping (an empty file is accepted) or `guardrails.json` is not a JSON object, if a folder or file it writes cannot be created or written, if a file of this repository it installs from (`guardrails.json` or `ssh-secrets-mcp-approvals.ts` here) is missing, cannot be read or is not valid JSON (it then says how to restore it with `git checkout`), if the config file has a key the MCP server does not know (a typo such as `pass_stor`, at the top level or in a Host entry), if a `pass_store`, `pass_path` or `gpg_path` is not an absolute path, or if `guardrails.json` has `permissionGate.allowedPatterns`. guardrails can let a command that matches an allowed pattern through before it checks the auto-deny patterns, and a pattern matches as a substring, so an allowed `git` would let `git status; pass show x` run.

   If only writing the approval extension fails, `guardrails.json` is already installed: the installer says so, and why. Do not register or use the MCP server in pi until a rerun succeeds: without the approval extension, pi does not ask you before the MCP server's tools run. An earlier copy, if any, stays in place.

   With `PI_CODING_AGENT_DIR` set, it installs in `$PI_CODING_AGENT_DIR/extensions/` instead, where pi and guardrails then read it, and makes that `extensions/` folder, `settings.json` and `mcp.json` in `$PI_CODING_AGENT_DIR` read-only too.
4. Register the MCP server at user level, under the name `ssh-secrets-mcp`. The installer prints the exact command, for example:

   ```sh
   pi mcp add ssh-secrets-mcp -- /opt/homebrew/bin/node /path/to/ssh-secrets-mcp/src/main.ts
   ```

   pi keeps user-level MCP servers in `~/.pi/agent/mcp.json`. Run `pi mcp list` to check it.
5. Restart pi, or run `/reload` in it.

Run the installer again after changing `pass_store`: it replaces the rule for the old path.

What this setup guarantees is in `features/harness-guarantees.feature`. The release check in `docs/macos-checks.md` tries it on macOS. It runs again, in both harnesses, after any change to the shipped settings (`harness/claude-code/settings.json`, `harness/pi/guardrails.json` and `harness/pi/ssh-secrets-mcp-approvals.ts`) or to the installers (`scripts/install-*.ts`, and any file they import), before the next release; `docs/macos-checks.md` has the steps and the rules for when it runs.
