@area-harness-setup
Feature: Harness setup
  As an Operator
  I want installers that add the shipped settings for pi and Claude Code to my own settings
  So that the harness's tools cannot reach Credentials, private SSH keys or the MCP server's sockets, and cannot change the config folder, `~/.ssh/config` or the approval rules

  The project ships settings for both harnesses; installing them is part of installing the MCP server.

  Known limit in pi, for every scenario here on its guardrails rules: guardrails matches the text of a tool call. It refuses a call that names a protected file or program in a usual way. A Misled agent can get past it with another way to name it, for example a relative path after `cd`, a shell pattern in the protected name, a whole parent folder, or a script assembled at run time. Claude Code's sandbox comes from the OS, so it does not depend on how a command names a file. See ADR 0007.

  Out of scope: harnesses other than pi and Claude Code. The MCP server would run in them, but nothing would keep the harness's tools away from Credentials.

  The shipped settings keep the harness's tools away from Credentials, private SSH keys and the MCP server's sockets: the scenarios from `id-harness-setup-claude-code-sandbox` to `id-harness-setup-pi-dir-env`.

  @id-harness-setup-user-level
  Scenario: The shipped settings are installed at user level
    Given the shipped settings are installed
    Then they are installed at user level (`~/.claude/settings.json`, and pi's global settings), never in a project, so they apply in every working directory

  @id-harness-setup-pi-approval-extension
  Scenario: pi's approvals come from this project's extension
    Given the shipped settings for pi
    Then approvals come from a small pi extension of this project (no third-party permission package)

  @id-harness-setup-pi-tool-names
  Scenario: The approval extension uses pi's names for the tools
    In pi's name for a tool, each `-` in the MCP server's name becomes `_`.

    Given the approval extension of the shipped pi settings
    Then the extension knows the MCP server's tools by the names `mcp__ssh_secrets_mcp__<tool>`

  @id-harness-setup-pi-asks
  Scenario: The approval extension asks the Operator
    Given the approval extension of the shipped pi settings
    Then its `tool_call` handler asks the Operator, showing the tool arguments, before every tool marked "ask" in `id-tools-list`, and before any of the MCP server's tools not marked "allow", including tools added later

  @id-harness-setup-pi-choices
  Scenario: The choices of the approval prompt
    Given the approval extension of the shipped pi settings asks the Operator before a tool other than those of `id-harness-setup-pi-choices-no-session`
    Then the choices are: allow once; allow this tool for this session (kept in memory only, until pi exits, which is also the MCP server's lifetime, or until `/reload`); deny

  @id-harness-setup-pi-choices-no-session
  Scenario: The choices of the approval prompt for the `_sudo` tools and `ssh_connect_root`
    See `id-tools-pi-session-allow`.

    Given the approval extension of the shipped pi settings asks the Operator before `ssh_run_sudo`, `ssh_put_sudo`, `ssh_get_sudo` or `ssh_connect_root`
    Then the choices are: allow once; deny

  @id-harness-setup-pi-no-screen
  Scenario: pi runs with no interactive screen
    Given the approval extension of the shipped pi settings
    And pi runs with no interactive screen (print or JSON mode)
    Then every tool that would ask is blocked

  @id-harness-setup-pi-root-warning
  Scenario: The prompt for `ssh_connect_root`
    Given the approval extension of the shipped pi settings asks before `ssh_connect_root`
    Then the prompt starts with a prominent warning:
      """
      ROOT LOGIN: every ssh_run on this Connection runs as root without a prompt.
      """

  @id-harness-setup-claude-code-approvals
  Scenario: Claude Code's approvals
    Given the shipped settings for Claude Code
    Then approvals are `permissions` rules in `settings.json` (`allow`/`ask` per `mcp__ssh-secrets-mcp__<tool>`, with the MCP server registered in Claude Code under the name `ssh-secrets-mcp`)

  @id-harness-setup-installers-add
  Scenario: The installers add the shipped settings
    Given the installers (`pnpm setup:claude-code`, `pnpm setup:pi`) run
    Then they add the shipped settings to the Operator's existing ones, after saving a `.bak` copy
    And the settings file and its `.bak` copy get the permission bits that the file had
    And when the settings file is a link, the file that it leads to is changed, the `.bak` copy is next to that file, and the link stays

  @id-harness-setup-installers-no-register
  Scenario: The installers never register the MCP server
    Given an installer runs
    Then it never registers the MCP server in the harness
    And it prints the command for the Operator to run

  @id-harness-setup-register-command-homebrew
  Scenario: The command names a node path that survives `brew upgrade`
    The command names the node that ran the installer by a path that survives `brew upgrade`.

    Given an installer runs
    And the node that ran it is a versioned Homebrew path, `<prefix>/Cellar/<formula>/<version>/bin/node`
    Then the command names `<prefix>/bin/node` if that leads to the same file, else `<prefix>/opt/<formula>/bin/node` if that does (a keg-only formula such as `node@22`), else the versioned path

  @id-harness-setup-register-command-other-node
  Scenario: Any other node path
    Given an installer runs
    And the node that ran it is not a versioned Homebrew path
    Then the command names that node path as it is

  @id-harness-setup-claude-code-installer-only-adds
  Scenario: The Claude Code installer only adds rules
    Given the Claude Code installer runs
    Then it only adds rules: a rule for an earlier `pass_store` stays until the Operator removes it

  @id-harness-setup-pi-installer-replaces-own
  Scenario: The pi installer replaces its own rules
    Given the pi installer runs
    Then it replaces its own rules and auto-deny patterns (those whose id or description starts with `ssh-secrets-mcp`), so a rule for an earlier path goes
    And it keeps the Operator's others

  @id-harness-setup-claude-code-undo-shipped-rule
  Scenario: Claude Code settings that would undo a shipped rule
    Given the Claude Code installer runs
    And the existing settings would undo a shipped rule: Unix-socket options, an `allowRead` that re-opens a denied place (an `allowRead` of `~/.ssh/config`, which earlier versions shipped, included), entries in `sandbox.excludedCommands`, `sandbox.allowUnsandboxedCommands` or `sandbox.failIfUnavailable` set otherwise, or a setting that switches off the sandbox's file rules or lets a Bash command use programs or services outside the sandbox (`sandbox.filesystem.disabled`, `sandbox.allowAppleEvents`, `sandbox.network.allowMachLookup`)
    Then the installer stops and names the entry
    And for entries in `sandbox.excludedCommands` the error is:
      """
      Nothing installed. /Users/example-user/.claude/settings.json: sandbox.excludedCommands must be empty: Claude Code runs the commands in it outside the sandbox. Remove its entries and run this again.
      """

  @id-harness-setup-pi-undo-shipped-rule
  Scenario: pi settings that would undo a shipped rule
    `permissionGate.allowedPatterns` patterns match anywhere in a command.

    Given the pi installer runs
    And the existing settings would undo a shipped rule: `permissionGate.allowedPatterns`
    Then the installer stops and names the entry

  @id-harness-setup-installer-unknown-key
  Scenario: The config file has a key the MCP server does not know
    So the installers never protect a default folder while the file means another.

    Given an installer runs
    And the config file has a key the MCP server does not know (see `id-config-unknown-key`)
    Then the installer stops too, naming the key

  @id-harness-setup-installer-config-not-yaml
  Scenario: The config file is not valid YAML, or not a mapping
    An empty config file is accepted.

    Given an installer runs
    And the config file is not valid YAML, or it is not a YAML mapping (for example a list)
    Then the installer stops and writes nothing
    And for a file that is not valid YAML the error is "Nothing installed. <file>: not valid YAML: <problem>. Fix the file and run this again."
    And for a list in `~/.config/ssh-secrets-mcp/config.yaml` the error is:
      """
      Nothing installed. /Users/example-user/.config/ssh-secrets-mcp/config.yaml: the file must be a YAML mapping. Fix the file and run this again.
      """

  @id-harness-setup-installer-settings-not-json
  Scenario: The harness's settings are not valid JSON, or not an object
    Given an installer runs
    And the settings file it adds to (`~/.claude/settings.json`, or pi's `guardrails.json`) is not valid JSON, or it is not a JSON object (for example a list)
    Then the installer stops and writes nothing
    And for a `~/.claude/settings.json` that is not valid JSON the error is:
      """
      Nothing installed. /Users/example-user/.claude/settings.json: not valid JSON. Fix the file and run this again.
      """
    And for a list in `~/.claude/settings.json` the error is:
      """
      Nothing installed. /Users/example-user/.claude/settings.json: not a JSON object. Fix the file and run this again.
      """

  @id-harness-setup-installer-path-not-absolute
  Scenario: `pass_store`, `pass_path` or `gpg_path` is not an absolute path
    Only `pass_store` changes what the installers install, but a bad config file fails at install time, not later in the MCP server.

    Given an installer runs
    And `pass_store`, `pass_path` or `gpg_path` is not an absolute path
    Then the installer stops too, naming the key

  @id-harness-setup-installer-check-bug
  Scenario: The check of the keys fails without naming a problem
    Given an installer runs
    And the check of `id-harness-setup-installer-path-not-absolute` fails without naming a problem (a bug, not a problem in the file)
    Then the installer stops too: it never takes the keys as checked
    And the error names the file and the three keys, says they could not be checked, so nothing was installed, and says it is a bug to report
    And the error is:
      """
      Nothing installed. /Users/example-user/.config/ssh-secrets-mcp/config.yaml: pass_store, pass_path, gpg_path: could not be checked, so nothing was installed. This is a bug, not a problem in the file: report it
      """

  @id-harness-setup-installer-unreadable
  Scenario: A file the installers read or write cannot be used
    Given an installer runs
    And a file it reads exists but cannot be read, or a folder or file it writes cannot be created or written
    Then it stops, naming it and the error code, and changes none of the Operator's settings
    And there is one exception: when only the write of the approval extension fails, the guardrails rules stay installed (see `id-harness-setup-pi-installer-extension-write-fails`)

  @id-harness-setup-installer-shipped-file-missing
  Scenario: A file that this repository ships for the installer is missing or bad
    Given an installer runs
    And a file this repository ships for the installer (`harness/claude-code/settings.json`, `harness/pi/guardrails.json` or the approval extension) is missing, cannot be read, or for the JSON files is not a valid JSON object
    Then the installer stops before writing anything, naming the file, and says how to restore it with `git -C <clone> checkout`
    And both installers name the clone by its real path, links resolved: on macOS a clone under `/tmp` is named under `/private/tmp`
    And for a clone at `/tmp/ssh-secrets-mcp` without `harness/pi/guardrails.json` the error is:
      """
      Nothing installed. /private/tmp/ssh-secrets-mcp/harness/pi/guardrails.json: cannot be read (ENOENT). This repository ships that file, so this checkout is incomplete or changed. Restore it with "git -C /private/tmp/ssh-secrets-mcp checkout -- harness/pi/guardrails.json" ("git -C /private/tmp/ssh-secrets-mcp status" shows what else changed) and run this again.
      """

  @id-harness-setup-pi-installer-extension-last
  Scenario: The pi installer writes the approval extension last
    Given the pi installer runs
    Then it writes the approval extension last, after `guardrails.json` is written, from the text it read before writing anything

  @id-harness-setup-pi-installer-extension-write-fails
  Scenario: Only the write of the approval extension fails
    Without the extension pi does not ask the Operator before the MCP server's tools run.

    Given the pi installer runs
    And only the write of the approval extension fails
    Then it says that the guardrails rules are installed and the approval extension is not
    And it says that the Operator must not register or use the MCP server in pi until a rerun succeeds

  @id-harness-setup-claude-code-installer-no-uid
  Scenario: The Claude Code installer runs where Node gives no uid
    The uid names the control socket folder that the installer adds to `sandbox.filesystem.denyWrite`.

    Given the Claude Code installer runs where Node gives no uid
    Then it stops, saying it needs a POSIX system

  @id-harness-setup-claude-code-sandbox
  Scenario: Claude Code: the sandbox is on
    With these settings the agent cannot ask to run a Bash command outside the sandbox (see `id-harness-guarantees-claude-code-outside-sandbox`), and Bash fails rather than running without the sandbox when it cannot start (see `id-harness-guarantees-claude-code-sandbox-cannot-start`).

    The installer stops when the Operator's existing settings set either one otherwise (see `id-harness-setup-claude-code-undo-shipped-rule`).

    Known limit: Claude Code runs the commands in `sandbox.excludedCommands` outside the sandbox. The installer stops when the user settings have entries there. It does not read the settings of a project, which can also have entries.

    Given the shipped settings for Claude Code are installed
    Then the sandbox is on, with `sandbox.allowUnsandboxedCommands: false`
    And `sandbox.failIfUnavailable: true`

  @id-harness-setup-claude-code-deny-read
  Scenario: Claude Code: what the harness's tools cannot read
    This keeps private SSH keys away from the agent, as in pi. Claude Code also applies the `Read`/`Edit` deny rules to the file paths in a Bash command. So nothing under `~/.ssh` (`~/.ssh/config`, public keys and certificates included) reaches the agent, neither from the shell nor with the Read tool: the agent learns the Hosts from `ssh_hosts`. See `id-harness-guarantees-read-private-key` and `id-harness-guarantees-claude-code-read-ssh-config`.

    Given the shipped settings for Claude Code are installed
    Then `sandbox.filesystem.denyRead` covers the `pass` store, `~/.gnupg` and all of `~/.ssh`, `~/.ssh/config` included
    And Unix sockets are blocked, by leaving `sandbox.network.allowUnixSockets` and `sandbox.network.allowAllUnixSockets` unset
    And `Read`/`Edit` deny rules cover the same places

  @id-harness-setup-pi-guardrails
  Scenario: pi: what the harness's tools cannot reach
    Given the shipped settings for pi are installed
    Then the guardrails rules give no access to the `pass` store, `~/.gnupg` and `~/.ssh`, except reading `~/.ssh/config` with pi's `read`, `ls`, `find` and `grep` tools

  @id-harness-setup-pi-ssh-config-bash
  Scenario: pi: a bash command naming `~/.ssh/config`
    Guardrails cannot tell a read from a write in a bash command.

    Given the shipped settings for pi are installed
    And a bash command names `~/.ssh/config` (even `cat ~/.ssh/config`)
    Then it is refused, which keeps the file read-only

  @id-harness-setup-pi-auto-deny
  Scenario: pi: the auto-deny patterns
    Running the MCP server as a separate OS user would close the known limit in pi at the top of this file, except for pi's own settings; deferred.

    Given the shipped settings for pi are installed
    Then bash commands that run `pass`, decrypt with `gpg`, or whose text matches the regex `ssh-secrets-mcp-[0-9]` are denied automatically (the control socket folder `/tmp/ssh-secrets-mcp-<uid>`; unanchored, so it also matches the macOS `/private/tmp` path, but not `~/.ssh-secrets-mcp-backups`)

  @id-harness-setup-control-socket-folder-read-only
  Scenario: The control socket folder is read-only for the harness's tools
    Given the shipped settings for either harness are installed
    Then the control socket folder, which holds the private folder of `gpg` links (see `id-credentials-private-gpg-folder`), is read-only for the harness's tools, in both its spellings, `/tmp/ssh-secrets-mcp-<uid>` and macOS's `/private/tmp/ssh-secrets-mcp-<uid>`

  @id-harness-setup-pi-control-socket-read-only
  Scenario: pi: the read-only rule of the control socket folder
    Given the shipped settings for pi are installed
    Then guardrails `readOnly` rules make the control socket folder read-only, with the regex `^(/private)?/tmp/ssh-secrets-mcp-[0-9]+(/|$)`

  @id-harness-setup-claude-code-control-socket-read-only
  Scenario: Claude Code: the read-only rules of the control socket folder
    Given the shipped settings for Claude Code are installed
    Then `sandbox.filesystem.denyWrite` blocks writes from Bash, and `Edit` deny rules block the file tools, which the sandbox does not cover
    And the shipped `Edit` deny rules are `Edit(//tmp/ssh-secrets-mcp-*/**)` and `Edit(//private/tmp/ssh-secrets-mcp-*/**)`, which cover every uid
    And the installer adds the Operator's own folder, in both spellings, to `sandbox.filesystem.denyWrite`

  @id-harness-setup-control-socket-folder-readable
  Scenario: Reading the control socket folder is not blocked
    It holds sockets and links, nothing secret.

    Given the shipped settings for either harness are installed
    Then reading the control socket folder is not blocked by these rules (pi's `read`, `ls`, `find` and `grep` tools, Claude Code's Read tool)

  @id-harness-setup-pi-control-socket-bash
  Scenario: pi: a bash command naming the control socket folder
    Guardrails cannot tell a read from a write in a bash command.

    Given the shipped settings for pi are installed
    And a bash command names the control socket folder
    Then it is refused: by the read-only rule of `id-harness-setup-pi-control-socket-read-only` when it names it as a path, otherwise by the auto-deny of `id-harness-setup-pi-auto-deny`

  @id-harness-setup-install-folders-not-locked
  Scenario: The install folders are not locked
    In pi the agent can install programs there (`brew install`, `npm install -g`). Claude Code's own sandbox still blocks Bash there, unless the Operator adds the folder to `sandbox.filesystem.allowWrite`. What the MCP server's own file transfer tools do is the MCP server's to decide.

    Given the shipped settings for either harness are installed
    Then no shipped rule locks `/opt/homebrew`, `/usr/local` or the folders of `pass_path` and `gpg_path` (see ADR 0007)
    And the MCP server's own file transfer tools still refuse local paths there (see `id-transfer-local-path-places`)

  @id-harness-setup-earlier-lock-removed
  Scenario: Settings of an earlier version lock the install folders
    Given settings that an earlier version installed lock `/opt/homebrew`, `/usr/local` or the folders of `pass_path` and `gpg_path`
    Then running the pi installer again drops those rules
    And in Claude Code the Operator removes them by hand (`Edit(//opt/homebrew/**)`, `Edit(//usr/local/**)`, and those folders in `sandbox.filesystem.denyWrite`)

  @id-harness-setup-pi-own-files-read-only
  Scenario: pi: its extensions and settings are read-only for pi's tools
    Known side effects: in a pi session started inside one of these folders, bash commands naming files there are refused; in a pi session started in the home folder, all of `~/.pi` is a `.pi` folder under the working directory, so pi's tools cannot change any of it (pi itself still writes its sessions).

    Given the shipped settings for pi are installed
    Then `~/.pi/agent/extensions/` (this project's approval extension and `guardrails.json`), `~/.pi/agent/settings.json`, `~/.pi/agent/mcp.json` (where the MCP server is registered) and every `.pi/` folder under the working directory are read-only for pi's tools (guardrails `readOnly` rules)
    And so a tool call that names one of them by its usual path to change it is refused, also one that would switch off the approval prompts or the rules, or override a rule by its id from a project's `.pi/extensions/guardrails.json`

  @id-harness-setup-pi-dir-env
  Scenario: pi: `PI_CODING_AGENT_DIR` is set
    The Operator changes them by hand.

    Given the shipped settings for pi are installed
    And `PI_CODING_AGENT_DIR` is set
    Then the same files in that folder are read-only too

  @id-harness-setup-config-read-only
  Scenario: The config folder and `~/.ssh/config` are read-only for the harness's tools
    Given the shipped settings for either harness are installed
    Then the folder `~/.config/ssh-secrets-mcp/` (the config file and any `ca_file`) and `~/.ssh/config` are read-only for the harness's tools (guardrails `readOnly` rules; Claude Code `Edit` deny rules and `sandbox.filesystem.denyWrite`)
