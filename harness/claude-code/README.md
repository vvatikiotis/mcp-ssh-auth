# Claude Code setup

`settings.json` here is the shipped Claude Code setup (`features/harness-setup.feature` and `features/tools.feature`). It goes in the Operator's user-level `~/.claude/settings.json`, never in a project's `.claude/`, so it applies in every working directory.

What it sets:

- `permissions.allow` / `permissions.ask`: one rule for each of the MCP server's tools, `mcp__ssh-secrets-mcp__<tool>`, as in the approvals table (`id-tools-list` in `features/tools.feature`). The `ask` rules prompt on every call, even if an `allow` rule is saved later in any settings file.
- `sandbox.enabled`: Bash commands run in the sandbox.
- `sandbox.allowUnsandboxedCommands: false`: the agent cannot ask to run a Bash command outside the sandbox. Known limit: Claude Code runs the commands in `sandbox.excludedCommands` outside the sandbox. The installer stops when your user settings have entries there. It does not read the settings of a project, which can also have entries.
- `sandbox.failIfUnavailable: true`: Bash fails rather than running without the sandbox when it cannot start.
- `sandbox.filesystem.denyRead` on `~/.password-store`, `~/.gnupg` and all of `~/.ssh`; `Read` and `Edit` deny rules on the same places, which Claude Code also applies to file paths in Bash commands. Nothing under `~/.ssh`, `~/.ssh/config` included, reaches the agent; it learns the Hosts from `ssh_hosts`.
- `sandbox.filesystem.denyWrite` and `Edit` deny rules on `~/.config/ssh-secrets-mcp/` and `~/.ssh/config`.
- No rule on `/opt/homebrew`, `/usr/local` or the folders of `pass_path` and `gpg_path`: keeping the OS and its programs safe, `pass` and `gpg` included, is up to you (ADR 0007). Claude Code's own sandbox still blocks Bash there. To let the agent run `brew install` or `npm install -g`, add the folder to `sandbox.filesystem.allowWrite`.
- `Edit` deny rules on the control socket folder, `/tmp/ssh-secrets-mcp-*` and macOS's `/private/tmp/ssh-secrets-mcp-*`, so the file tools cannot add a program to the private folder of `gpg` links there. Its name holds the uid, so the installer adds your own folder, in both spellings, to `sandbox.filesystem.denyWrite`.
- No `sandbox.network.allowUnixSockets` or `allowAllUnixSockets`: Unix sockets stay blocked, so the harness's tools cannot reach the MCP server's control sockets.

## Install

Requires Node 22.18 or later (Node runs the TypeScript sources directly) and the dependencies installed with `pnpm install`.

Each Host in the Allowlist also needs a block in `~/.ssh/config` that the MCP server accepts; [Operator-Guide.md](../../Operator-Guide.md) says what that takes, and what to do when the MCP server refuses a Host.

1. Write `~/.config/ssh-secrets-mcp/config.yaml` first if you set `pass_store`: the installer reads it.
2. Run `pnpm setup:claude-code` (or `node scripts/install-claude-code.ts`) from this repository. It merges `settings.json` into `~/.claude/settings.json`:
   - your other settings and rules stay; the shipped rules are added once; `sandbox.enabled` is set to `true`;
   - the previous file is kept as `~/.claude/settings.json.bak`. Both files get the permission bits that `settings.json` had. When `settings.json` is a link, the installer changes the file that it leads to, and writes the `.bak` copy next to that file;
   - a `pass_store` from the config file is denied like `~/.password-store`.

   It changes none of your settings, and says why, if the config file or `~/.claude/settings.json` cannot be read or parsed, if the config file is not a YAML mapping (an empty file is accepted) or `~/.claude/settings.json` is not a JSON object, if `~/.claude` or a file it writes cannot be created or written, if the `settings.json` here is missing, cannot be read or is not a valid JSON object (it then says how to restore it with `git checkout`), if the config file has a key the MCP server does not know (a typo such as `pass_stor`, at the top level or in a Host entry), if a `pass_store`, `pass_path` or `gpg_path` is not an absolute path, or if your user settings set `sandbox.allowUnsandboxedCommands` to anything but `false` or `sandbox.failIfUnavailable` to anything but `true`, set `sandbox.network.allowUnixSockets` or `allowAllUnixSockets`, have entries in `sandbox.excludedCommands`, have an `allowRead` that is not a list of paths or an entry in it that re-opens a denied read place, set `sandbox.filesystem.disabled` or `sandbox.allowAppleEvents` to anything but `false`, or set `sandbox.network.allowMachLookup`.
3. Register the MCP server at user level, under the name `ssh-secrets-mcp`. The installer prints the exact command, for example:

   ```sh
   claude mcp add --scope user ssh-secrets-mcp -- /opt/homebrew/bin/node /path/to/ssh-secrets-mcp/src/main.ts
   ```

   Claude Code keeps user-scoped MCP servers in `~/.claude.json`. Run `claude mcp get ssh-secrets-mcp` to check it.
4. Restart Claude Code.

Run the installer again after changing `pass_store`. It only adds rules: remove a rule for an old path from `~/.claude/settings.json` yourself. Settings from an earlier version also lock `/opt/homebrew`, `/usr/local` and the folders of `pass_path` and `gpg_path`: to unlock them, remove `Edit(//opt/homebrew/**)`, `Edit(//usr/local/**)` and the `Edit` rules for those folders from `permissions.deny`, and the same folders from `sandbox.filesystem.denyWrite`.

Known limit: Claude Code's docs say that its sandbox is not a security boundary. We know of no way past the shipped settings, but there may be one. For a stronger limit, run Claude Code in a container or a virtual machine.

What these settings guarantee is in `features/harness-guarantees.feature`. The release check in `docs/macos-checks.md` tries it on macOS. It runs again, in both harnesses, after any change to the shipped settings (`harness/claude-code/settings.json`, `harness/pi/guardrails.json` and `harness/pi/ssh-secrets-mcp-approvals.ts`) or to the installers (`scripts/install-*.ts`, and any file they import), before the next release; `docs/macos-checks.md` has the steps and the rules for when it runs.
