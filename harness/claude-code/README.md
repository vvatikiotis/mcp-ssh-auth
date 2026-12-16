# Claude Code setup

`settings.json` here is the shipped Claude Code setup (SPEC.md, "Harness setup" and "Tools and default approvals"). It goes in the Operator's user-level `~/.claude/settings.json`, never in a project's `.claude/`, so it applies in every working directory.

What it sets:

- `permissions.allow` / `permissions.ask`: one rule for each of the MCP server's tools, `mcp__ssh-secrets-mcp__<tool>`, as in the approvals table. The `ask` rules prompt on every call, even if an `allow` rule is saved later in any settings file.
- `sandbox.enabled`: Bash commands run in the sandbox.
- `sandbox.allowUnsandboxedCommands: false`: a Bash command can never run outside the sandbox.
- `sandbox.failIfUnavailable: true`: Bash fails rather than running without the sandbox when it cannot start.
- `sandbox.filesystem.denyRead` on `~/.password-store`, `~/.gnupg` and all of `~/.ssh`; `Read` and `Edit` deny rules on the same places, which Claude Code also applies to file paths in Bash commands. Nothing under `~/.ssh`, `~/.ssh/config` included, reaches the agent; it learns the Hosts from `ssh_hosts`.
- `sandbox.filesystem.denyWrite` and `Edit` deny rules on `/opt/homebrew`, `/usr/local`, `~/.config/ssh-secrets-mcp/` and `~/.ssh/config`.
- `Edit` deny rules on the control socket folder, `/tmp/ssh-secrets-mcp-*` and macOS's `/private/tmp/ssh-secrets-mcp-*`, so the file tools cannot add a program to the private folder of `gpg` links there. Its name holds the uid, so the installer adds your own folder, in both spellings, to `sandbox.filesystem.denyWrite`.
- No `sandbox.network.allowUnixSockets` or `allowAllUnixSockets`: Unix sockets stay blocked, so the harness's tools cannot reach the MCP server's control sockets.

## Install

Requires Node 22.18 or later (Node runs the TypeScript sources directly) and the dependencies installed with `pnpm install`.

Each Host in the Allowlist also needs a block in `~/.ssh/config` that the MCP server accepts; [Operator-Guide.md](../../Operator-Guide.md) says what that takes, and what to do when the MCP server refuses a Host.

1. Write `~/.config/ssh-secrets-mcp/config.yaml` first if you set `pass_store`, `pass_path` or `gpg_path`: the installer reads them.
2. Run `pnpm setup:claude-code` (or `node scripts/install-claude-code.ts`) from this repository. It merges `settings.json` into `~/.claude/settings.json`:
   - your other settings and rules stay; the shipped rules are added once; `sandbox.enabled` is set to `true`;
   - the previous file is kept as `~/.claude/settings.json.bak`;
   - a `pass_store` from the config file is denied like `~/.password-store`, and the folders of `pass_path` and `gpg_path` are made read-only like `/opt/homebrew`.

   It writes nothing, and says why, if the config file or `~/.claude/settings.json` cannot be parsed, if the config file has a key the MCP server does not know (a typo such as `pass_stor`, at the top level or in a Host entry), if a `pass_store`, `pass_path` or `gpg_path` is not an absolute path, or if your user settings set `sandbox.allowUnsandboxedCommands` to anything but `false` or `sandbox.failIfUnavailable` to anything but `true`, set `sandbox.network.allowUnixSockets` or `allowAllUnixSockets`, or have an `allowRead` entry that re-opens a denied read place.
3. Register the MCP server at user level, under the name `ssh-secrets-mcp`. The installer prints the exact command, for example:

   ```sh
   claude mcp add --scope user ssh-secrets-mcp -- /opt/homebrew/bin/node /path/to/ssh-secrets-mcp/src/main.ts
   ```

   Claude Code keeps user-scoped MCP servers in `~/.claude.json`. Run `claude mcp get ssh-secrets-mcp` to check it.
4. Restart Claude Code.

Run the installer again after changing `pass_store`, `pass_path` or `gpg_path`. It only adds rules: remove a rule for an old path from `~/.claude/settings.json` yourself.

The release check in SPEC.md ("Release check: harness setup") passed on macOS with these settings on 2026-12-15. It runs again, in both harnesses, after any change to the shipped settings (`harness/claude-code/settings.json`, `harness/pi/guardrails.json` and `harness/pi/ssh-secrets-mcp-approvals.ts`) or to the installers (`scripts/install-*.ts`); the steps are in `docs/macos-checks.md`.
