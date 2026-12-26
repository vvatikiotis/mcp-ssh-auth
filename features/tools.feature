@area-tools
Feature: Tools and default approvals
  As an Operator
  I want each risk level to be its own tool, with its own default approval
  So that the harness's permission rules can tell the tools apart, and ask me before each call that needs it

  @id-tools-list @approved
  Scenario: The MCP server's tools and their default approvals
    Given the MCP server runs
    Then it offers these tools, each with its default approval:
      | Tool                                                         | What it does                                                                                                                              | Default approval |
      | `ssh_hosts`                                                  | Lists the Allowlist: alias, Login user, Route (`address` and `via`), sudo allowed, login method and `login_note`, whether a Connection is open | allow            |
      | `ssh_connect(host, address, via?)`                           | Opens a Connection                                                                                                                        | ask              |
      | `ssh_connect_root(host, address, via?)`                      | Opens a Connection with a root Login user                                                                                                 | ask              |
      | `ssh_run(host, command, timeout?)`                           | Runs a command as the Login user                                                                                                          | allow            |
      | `ssh_run_sudo(host, command, timeout?)`                      | Runs a command through sudo                                                                                                               | ask              |
      | `ssh_put(host, local_path, remote_path, mode?)`              | Uploads one file as the Login user                                                                                                        | ask              |
      | `ssh_get(host, remote_path, local_path, overwrite?)`         | Downloads one file as the Login user                                                                                                      | ask              |
      | `ssh_put_sudo(host, local_path, remote_path, mode?, owner?)` | Uploads one file through sudo                                                                                                             | ask              |
      | `ssh_get_sudo(host, remote_path, local_path, overwrite?)`    | Downloads one file through sudo                                                                                                           | ask              |
      | `ssh_close(host)`                                            | Closes a Connection                                                                                                                       | allow            |
      | `api_get(profile, path)`                                     | `GET` on an API profile                                                                                                                   | allow            |
      | `api_write(profile, method, path, body?, content_type?)`     | `POST`, `PUT`, `PATCH` or `DELETE` on an API profile                                                                                      | ask              |

  @id-tools-harness-decides @approved
  Scenario: The harness decides approvals
    pi fails tool calls that ask for MCP elicitation. Each risk level therefore has its own tool, so harness permission rules can tell them apart.

    Given a call of one of the MCP server's tools
    Then the harness decides its approval, not the MCP server
    And the MCP server does not use MCP elicitation

  @id-tools-sudo-per-call @approved
  Scenario: Sudo is approved per call
    Given a call of a sudo tool on a Connection
    Then sudo is approved for that call, not once per Connection

  @id-tools-pi-session-allow @approved
  Scenario: pi: a tool allowed for the session
    Given a pi session
    Then the Operator can allow a tool for the session, except the `_sudo` tools and `ssh_connect_root` (see `features/harness-setup.feature`)

  @id-tools-claude-code-ask-every-call @approved
  Scenario: Claude Code: the shipped `ask` rules prompt on every call
    Given a Claude Code session with the shipped settings
    And an `allow` rule saved later, in any settings file, for a tool that a shipped `ask` rule covers
    Then the shipped `ask` rule still prompts on every call: the `allow` rule does not override it

  @id-tools-root-one-call @approved
  Scenario: Root access is approved for one call only
    Given a call that gives root access
    Then it is never approved for more than one call, except a Connection with a root Login user, which the Operator approves as such with `ssh_connect_root` (see `features/connect.feature`)

  @id-tools-annotations @approved
  Scenario: The MCP annotations of the tools
    They are hints only.

    Given the MCP server offers its tools
    Then `ssh_hosts` and `api_get` carry the MCP annotation `readOnlyHint`
    And every other tool keeps the MCP default, destructive

  @id-tools-missing-argument @approved
  Scenario: A call without an argument that the tool needs
    Given a call of one of the MCP server's tools without an argument that the tool needs
    Then nothing runs, and the call fails with "Invalid arguments for <tool>: <problem>", which names the argument
    And for `ssh_connect` without `address` the error is:
      """
      Invalid arguments for ssh_connect: Missing key at ["address"]
      """

  @id-tools-unknown-argument @approved
  Scenario: A call with an argument that the tool does not know
    Given a call of one of the MCP server's tools with an argument that the tool does not know
    Then nothing runs, and the call fails with "Invalid arguments for <tool>: <problem>", which names the argument
    And for `ssh_run` with the argument `sudo` the error is:
      """
      Invalid arguments for ssh_run: Expected no excess property at ["sudo"]
      """

  @id-tools-no-connection @approved
  Scenario: No open Connection to the Host a call needs
    Given no open Connection to the Host a call needs
    Then every tool except `ssh_hosts`, `ssh_connect`, `ssh_connect_root` and `ssh_close` fails and tells the agent to call `ssh_connect` (or `ssh_connect_root`) first
    And `ssh_close` reports that none is open

  @id-tools-only-connect-opens @approved
  Scenario: Only `ssh_connect` and `ssh_connect_root` open a Connection
    Given a call of a tool other than `ssh_connect` and `ssh_connect_root`
    Then it never opens a Connection

  @id-tools-checks-first-put @approved
  Scenario: The checks of `ssh_put` and `ssh_put_sudo` that need no Host come first
    Given no open Connection to the Host a call needs
    And an `ssh_put` or `ssh_put_sudo` call
    Then its checks of `remote_path`, `mode`, `owner`, `local_path` and the local file (see `features/transfer.feature`) run before the check of `id-tools-no-connection`, so their errors come first

  @id-tools-checks-first-get @approved
  Scenario: The checks of `ssh_get` and `ssh_get_sudo` that need no Host come first
    Given no open Connection to the Host a call needs
    And an `ssh_get` or `ssh_get_sudo` call
    Then its checks of `remote_path`, `local_path`, and the local file it would write, with `overwrite`, run before the check of `id-tools-no-connection`, so their errors come first
    And for `ssh_get` to example-host-2, to a `local_path` that exists, without `overwrite`, the error is:
      """
      The local file /Users/example-user/app.conf exists. Set overwrite: true to replace it. Nothing was downloaded.
      """

  @id-tools-checks-first-sudo @approved
  Scenario: The sudo tools' check of the Allowlist entry comes first
    Given no open Connection to the Host a call needs
    And a call of a sudo tool
    Then its check for an Allowlist entry with `sudo: false` runs before the check of `id-tools-no-connection`, so its error comes first

  @id-tools-checks-first-api @approved
  Scenario: The checks of the `api_*` tools that need no Host come first
    Given no open Connection to the Host a call needs
    And an `api_*` call
    Then its checks of the `api:` section, the API profile (not in the config file, bad, or blocked after a leak) and the path, `deny_paths` included (see `features/api.feature`), run before the check of `id-tools-no-connection`, so their errors come first

  @id-tools-ssh-o-control-socket-only @approved
  Scenario: The MCP server's `ssh -O` commands reach only the control socket
    Given the MCP server runs an `ssh -O` command: `ssh -O check` on a Connection that may have vanished (`id-tools-exit-255-check`), `ssh -O exit` when it closes a master of its own (see `features/process.feature`), or `ssh -O forward` when it adds an API forward (see `features/api.feature`)
    Then it reaches only the control socket
    And it never connects to the Host, whatever `ControlMaster` `~/.ssh/config` sets
    And it runs with `ControlMaster=no`, and with the options that stop any login should one still be tried

  @id-tools-ssh-o-log-level @approved
  Scenario: The MCP server's `ssh -O` commands always print ssh's line
    Given the MCP server runs an `ssh -O` command, as in `id-tools-ssh-o-control-socket-only`
    Then it runs with `LogLevel=ERROR`, whatever `~/.ssh/config` sets, so ssh always prints its line

  @id-tools-ssh-o-close-control-master @approved
  Scenario: `ssh_close` on a Host whose block sets `ControlMaster`
    Given the MCP server's `ssh -O` commands reach only the control socket, as in `id-tools-ssh-o-control-socket-only`
    And `ControlMaster yes` or `ControlMaster ask` in the Host's block of `~/.ssh/config`
    When `ssh_close` closes the Connection
    Then the master exits, and ssh makes no new connection to the Host

  @id-tools-ssh-o-forward-control-master @approved
  Scenario: The first `api_get` of a profile on a Host whose block sets `ControlMaster`
    Given the MCP server's `ssh -O` commands reach only the control socket, as in `id-tools-ssh-o-control-socket-only`
    And `ControlMaster yes` or `ControlMaster ask` in the Host's block
    When the first `api_get` call of a profile opens its forward
    Then the forward is added to the master, and ssh makes no new connection to the Host

  @id-tools-ssh-o-forward-log-quiet @approved
  Scenario: `ssh -O forward` fails on a Host whose block sets `LogLevel QUIET`
    Given the MCP server's `ssh -O` commands run with `LogLevel=ERROR`, as in `id-tools-ssh-o-log-level`
    And `LogLevel QUIET` in the Host's block
    When `ssh -O forward` fails
    Then the call's error still gives ssh's line

  @id-tools-vanished @approved
  Scenario: The Connection vanished
    `ssh_put`, and each of the two steps of `ssh_put_sudo`, have their own vanished error, and their own sentences on what may have run (see `features/transfer.feature`).

    Given the Connection vanished during or before a call
    Then the call fails
    And ssh does not log in again by any method

  @id-tools-exit-255-socket-unchecked @approved
  Scenario: ssh exits with 255, and the control socket cannot be checked
    Exit 255 can also be the remote command's own status.

    Given ssh exits with 255 after a call on a Connection
    And its control socket exists but cannot be checked
    Then the call fails, saying the command may or may not have run
    And the MCP server still counts the Connection as open: it never counts as vanished
    And on example-host-2, with the error code `EACCES`, the error is:
      """
      Cannot tell whether the Connection to 'example-host-2' vanished: ssh exited with 255, and its control socket /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/ctl-Ij90Kl12Mn34Op56 cannot be checked: EACCES. The command may or may not have run. The Operator checks the control socket folder and the MCP server's subfolder with 'ls -ld /tmp/ssh-secrets-mcp-501 /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78' (Operator-Guide.md, "A control socket cannot be checked").
      """
    And it ends with the sentence on what the Operator checks (see `id-unreadable-operator-check-sentence`)

  @id-tools-exit-255-socket-gone @approved
  Scenario: ssh exits with 255, and the control socket is gone
    Given ssh exits with 255 after a call on a Connection
    And its control socket is gone
    Then the Connection vanished

  @id-tools-exit-255-check @approved
  Scenario: ssh exits with 255, and the control socket can be checked
    The remote command's own error output reaches the same stream, so a command could print that line and exit with 255.

    Given ssh exits with 255 after a call on a Connection
    And its control socket exists and can be checked
    Then the MCP server asks the master with `ssh -O check` on that control socket
    And it ignores any `Control socket connect` line in the call's output
    And `ssh -O check` reaches only the control socket, and ssh always prints its line, as for every `ssh -O` command (`id-tools-ssh-o-control-socket-only`, `id-tools-ssh-o-log-level`)

  @id-tools-check-line @approved
  Scenario: ssh's line in the answer of `ssh -O check`
    Given ssh exits with 255 after a call on a Connection
    And its control socket exists and can be checked
    And `ssh -O check` answers
    Then ssh's line is its error output without empty lines and without the notice OpenSSH prints when its input is not a terminal
    And an extra line counts as any other answer, as in `id-tools-check-other-answer`

  @id-tools-check-open @approved
  Scenario: `ssh -O check` exits with 0
    For example, `ssh_run` on example-host-2 with the command `echo 'Control socket connect(/tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/ctl-Ij90Kl12Mn34Op56): Connection refused' >&2; exit 255` returns that line, then the line of `id-run-exit-255`, as an error result, and `ssh_hosts` still reports the Connection open.

    Given ssh exits with 255 after a call on a Connection
    And its control socket exists and can be checked
    And `ssh -O check` exits with 0
    Then the Connection is open, and the agent gets only the command's own result: its output, then the line of `id-run-exit-255`
    And nothing else is added

  @id-tools-check-refused @approved
  Scenario: `ssh -O check` says the master is gone
    Given ssh exits with 255 after a call on a Connection
    And its control socket exists and can be checked
    And `ssh -O check` exits with 255, and ssh's line is exactly `Control socket connect(<control socket path>): Connection refused` or `Control socket connect(<control socket path>): No such file or directory`
    Then the Connection vanished: the MCP server forgets it and removes its stale control socket and its forward sockets
    And the call fails with the vanished error of its tool

  @id-tools-check-other-answer @approved
  Scenario: `ssh -O check` gives any other answer, or none
    Given ssh exits with 255 after a call on a Connection
    And its control socket exists and can be checked
    And `ssh -O check` gives any other answer, or none within 10 s
    Then the call fails, saying the command may or may not have run
    And the MCP server still counts the Connection as open
    And the error has no sentence on what to do next
    And on example-host-2, when `ssh -O check` gives no answer within 10 s, the error is:
      """
      Cannot tell whether the Connection to 'example-host-2' vanished: ssh exited with 255, and ssh -O check on its control socket /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/ctl-Ij90Kl12Mn34Op56 failed: timed out after 10 s. The command may or may not have run.
      """
    And in place of `timed out after 10 s`, the error gives ssh's line, without a closing period, when `ssh -O check` answered, or `ssh exited with <n>` (`ssh was stopped by a signal` when it has no exit code) when it printed no line
