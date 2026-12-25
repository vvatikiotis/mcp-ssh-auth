@area-run
Feature: Running commands
  As an Operator
  I want the agent to run a command on a Host through its Connection, and get its output and exit status
  So that the agent can work on a Host while the Credential of its Login user stays out of the agent's reach

  Without an open Connection, `id-tools-no-connection` applies.

  Out of scope: interactive commands (TTY).

  @id-run-dash-command @approved
  Scenario: A command starting with `-`
    Given a command starting with `-`
    Then it is the remote command, never an ssh option

  @id-run-result @approved
  Scenario: The result of a command
    Given `ssh_run` runs a command
    Then the result is the combined stdout and stderr, then `[exit N]`

  @id-run-error-result @approved
  Scenario: A non-zero exit or a timeout
    Given `ssh_run` runs a command
    And the command exits with a non-zero status, or times out
    Then the result is an error result

  @id-run-timeout-range @approved
  Scenario: The timeout of a command
    Given an `ssh_run` call
    Then `timeout` is in seconds, 60 by default, up to 120

  @id-run-timeout-invalid @approved
  Scenario: A timeout that is not allowed
    Given an `ssh_run` call with a `timeout` above 120, or one that is not a positive whole number
    Then the call fails without running, naming the allowed range

  @id-run-timeout-kills @approved
  Scenario: The timeout runs out
    The remote process may keep running. Longer jobs are started in the background (for example with `nohup … &`) and checked on later.

    Given `ssh_run` runs a command
    When its timeout runs out
    Then the local client is killed

  @id-run-output-limits @approved
  Scenario: The output limits
    Given `ssh_run` runs a command
    Then the agent gets the last 2000 lines or the last 50 KB of the output, whichever is smaller
    And the MCP server keeps at most the last 1 MB in memory
    And a cut never splits a character
    And truncation is stated at the start of the result

  @id-run-output-limit-below-zero @approved
  Scenario: A limit on output kept in memory below 0
    Given `ssh_run` runs a command
    And the limit on output kept in memory is below 0 (a bug in the MCP server: every such limit is the fixed 1 MB)
    Then none of the output is kept and the result states that it was truncated
    And the call does not crash

  @id-run-send-fds-retry @approved
  Scenario: macOS's ssh cannot hand its stdin, stdout and stderr to the master
    The spaces change its size, not what the Host's shell runs.

    Given macOS's own `ssh` cannot hand its stdin, stdout and stderr to the master of the Connection, and prints `mux_client_request_session: send fds failed` (it does for commands of some sizes around 8 KB)
    Then the master started no session, so nothing ran on the Host
    And the MCP server runs the command once more, with 256 spaces in front of it
    And this holds for every command the MCP server runs on a Host through a Connection: `ssh_run`, `ssh_run_sudo`, the transfer tools, and `id -u` after login (see `id-connect-root-check`)

  @id-run-no-other-retry @approved
  Scenario: No other failure is run again
    Given a command the MCP server runs on a Host through a Connection fails in any other way than `id-run-send-fds-retry`
    Then it is not run again
