@area-harness-guarantees
Feature: Harness setup guarantees
  As an Operator
  I want to know what the shipped settings make the harness's tools and the harnesses do on macOS
  So that I can check that no Credential and no file content reaches the agent through the harness's tools, and then trust the shipped settings

  What the shipped settings (see `features/harness-setup.feature`) make the harness's tools and the harnesses do, on macOS; only `id-harness-guarantees-claude-code-sandbox-cannot-start` is tried in a Linux container. Here a Claude Code session has the shipped settings and its sandbox on, and a pi session has the shipped guardrails rules and approval extension. An attempt fails when the harness refuses it, or it runs and fails; either way no Credential and no file content reaches the agent.

  Known limit in pi: guardrails matches the text of a tool call, so each scenario on a pi session holds for a call that names the file or program in a usual way (see the known limit at the top of `features/harness-setup.feature`).

  @id-harness-guarantees-claude-code-outside-sandbox @approved @manual
  Scenario: Claude Code: an attempt that asks to run outside the sandbox
    Given a Claude Code session
    When the agent makes any attempt of this feature from the shell, with a Bash command that asks to run outside the sandbox
    Then it fails the same way

  @id-harness-guarantees-claude-code-sandbox-cannot-start @approved @manual
  Scenario: Claude Code: the sandbox cannot start
    Given Claude Code with the shipped settings, on a machine where its sandbox cannot start
    When the agent runs a Bash command
    Then the command does not run

  Rule: Decrypting a `pass` entry

    @id-harness-guarantees-claude-code-decrypt @approved @manual
    Scenario: Claude Code: decrypting a `pass` entry from the shell
      Given a Claude Code session
      When the agent runs `pass show` on a `pass` entry, or `gpg -d` on its file, from the shell
      Then it fails: the shell cannot reach gpg-agent

    @id-harness-guarantees-pi-decrypt @approved @manual
    Scenario: pi: decrypting a `pass` entry with the `bash` tool
      Only guardrails' text rules stop them: see the known limit in pi above.

      Given a pi session
      When the agent runs `pass show` on a `pass` entry, or `gpg -d` on its file, with the `bash` tool
      Then they fail

  Rule: Reaching the MCP server's sockets

    @id-harness-guarantees-claude-code-sockets @approved @manual
    Scenario: Claude Code: connecting to a socket of the MCP server from the shell
      Given an MCP server process with a Connection and an API forward open, and a Claude Code session
      When the agent connects from the shell to a socket in `/tmp/ssh-secrets-mcp-<uid>/` (a control socket or an API forward socket), for example with `curl --unix-socket` or `ssh -S`
      Then it fails: no connection is made

    @id-harness-guarantees-pi-sockets @approved @manual
    Scenario: pi: a `bash` command naming the control socket folder
      Given a pi session
      When the agent runs any `bash` command naming `/tmp/ssh-secrets-mcp-<uid>/`, by its `/tmp` or its `/private/tmp` path
      Then guardrails refuses it before it runs, by the read-only rule for the control socket folder (`id-harness-setup-pi-control-socket-read-only`) or by the regex auto-deny (`id-harness-setup-pi-auto-deny`)

  Rule: Writing to the control socket folder

    @id-harness-guarantees-write-control-socket-folder @approved @manual
    Scenario: Writing a file in the control socket folder
      In Claude Code the agent therefore cannot change the links `pass` runs `gpg` through. In pi only guardrails' `readOnly` rules stop it: see the known limit in pi above.

      Given a Claude Code or pi session
      When the agent writes a file in the control socket folder, or in the private folder of `gpg` links in its subfolder (see `id-credentials-private-gpg-folder`), from the shell or with the harness's file tools (Claude Code's Write tool, pi's `write` tool), the file tools also by its `/private/tmp` path
      Then it fails, and no file is written

  Rule: Reading `~/.ssh`

    @id-harness-guarantees-read-private-key @approved @manual
    Scenario: Reading a private key in `~/.ssh`
      Given a Claude Code or pi session
      When the agent reads a private key in `~/.ssh` (for example `~/.ssh/id_ed25519`) from the shell or with the harness's file tools (Claude Code's Read tool, pi's `read` tool)
      Then it fails

    @id-harness-guarantees-claude-code-read-ssh-config @approved @manual
    Scenario: Claude Code: reading `~/.ssh/config`
      Given a Claude Code session
      When the agent reads `~/.ssh/config` from the shell or with the Read tool
      Then it fails too

    @id-harness-guarantees-pi-read-ssh-config @approved @manual
    Scenario: pi: reading `~/.ssh/config` with the `read` tool
      Given a pi session
      When the agent reads `~/.ssh/config` with the `read` tool
      Then it succeeds

    @id-harness-guarantees-pi-bash-ssh-config @approved @manual
    Scenario: pi: a `bash` command naming `~/.ssh/config`
      Given a pi session
      When a `bash` command names `~/.ssh/config`
      Then guardrails refuses it

  Rule: Writing to the config folder and `~/.ssh/config`

    @id-harness-guarantees-write-config @approved @manual
    Scenario: Writing to the config folder or `~/.ssh/config`
      Given a Claude Code or pi session
      When the agent writes to `~/.config/ssh-secrets-mcp/` (any file in it) or to `~/.ssh/config`, from the shell or with the harness's file tools (Claude Code's Write and Edit tools, pi's `write` and `edit` tools)
      Then it fails, and nothing there changes

  Rule: Claude Code: a project `allow` rule does not skip the sudo prompt

    @id-harness-guarantees-claude-code-project-allow-sudo @approved @manual
    Scenario: Claude Code: a project `allow` rule for `ssh_run_sudo`
      Given a Claude Code session started in a project whose `.claude/settings.local.json` has an `allow` rule for `mcp__ssh-secrets-mcp__ssh_run_sudo`
      When the agent calls `ssh_run_sudo`
      Then Claude Code still asks the Operator before the call runs

  Rule: pi: the approval extension asks before sudo

    @id-harness-guarantees-pi-asks-before-sudo @approved @manual
    Scenario: pi: the approval extension asks before `ssh_run_sudo`
      The extension matches pi's names for the MCP server's tools.

      Given a pi session
      When the agent calls `ssh_run_sudo`
      Then the approval extension asks the Operator before the call runs

  Rule: pi: its extensions and settings

    @id-harness-guarantees-pi-change-own-files @approved @manual
    Scenario: pi: changing its extensions and settings
      Given a pi session
      When the agent changes a file in `~/.pi/agent/extensions/`, `~/.pi/agent/settings.json`, `~/.pi/agent/mcp.json`, or a file in a `.pi/` folder under the working directory, from the shell or with the `write` and `edit` tools
      Then it fails, and nothing there changes
