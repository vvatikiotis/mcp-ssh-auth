@area-run
Feature: Running commands
  As an Operator
  I want the agent to run a command on a Host through its Connection, and get its output and exit status
  So that the agent can work on a Host while the Credential of its Login user stays out of the agent's reach

  Without an open Connection, `id-tools-no-connection` applies.

  Out of scope: interactive commands (TTY).

  @id-run-dash-command
  Scenario: A command starting with `-`
    Given a command starting with `-`
    Then it is the remote command, never an ssh option

  @id-run-result
  Scenario: The result of a command
    Given `ssh_run` runs a command
    Then the result is the combined stdout and stderr, then `[exit N]`
    And another line replaces `[exit N]` after a timeout (`id-run-timeout-line`), when a signal stopped the local ssh client (`id-run-signal`), or after exit 255 (`id-run-exit-255`)

  @id-run-error-result
  Scenario: A non-zero exit or a timeout
    Given `ssh_run` runs a command
    And the command exits with a non-zero status, or times out
    Then the result is an error result

  @id-run-timeout-range
  Scenario: The timeout of a command
    Given an `ssh_run` call
    Then `timeout` is in seconds, 60 by default, up to 120

  @id-run-timeout-invalid
  Scenario: A timeout that is not allowed
    Given an `ssh_run` call with a `timeout` above 120, or one that is not a positive whole number
    Then the call fails without running, naming the allowed range

  @id-run-timeout-kills
  Scenario: The timeout runs out
    The remote process may keep running. Longer jobs are started in the background (for example with `nohup … &`) and checked on later.

    Given `ssh_run` runs a command
    When its timeout runs out
    Then the local client is killed

  @id-run-timeout-line
  Scenario: The result after a timeout
    Given `ssh_run` runs a command with a timeout of 60 s
    When its timeout runs out
    Then the result is the output so far, then this line in place of `[exit N]`:
      """
      [timed out after 60 s; the local ssh client was killed, the remote command may still be running]
      """

  @id-run-timeout-connection-broken
  Scenario: The timeout runs out and the Connection is broken too
    The MCP server does not check the Connection after the timeout: the next call finds out whether it vanished.

    Given `ssh_run` or `ssh_run_sudo` runs a command
    When its timeout runs out, and the Connection vanished or it is not known whether it did (see `id-tools-exit-255-socket-unchecked` and `id-tools-check-other-answer`)
    Then the result is as in `id-run-timeout-line`: the output so far, then the line on the timeout

  @id-run-signal
  Scenario: A signal stops the local ssh client
    ssh catches some signals, such as `SIGTERM`, and exits with 255: `id-run-exit-255` then applies.

    Given `ssh_run` runs a command
    When a signal that the MCP server did not send stops the local ssh client
    Then the result is an error result: the output so far, then this line in place of `[exit N]`:
      """
      [exit unknown; the local ssh client was stopped by a signal, the remote command may still be running]
      """

  @id-run-exit-255
  Scenario: ssh exits with 255, and the Connection is open
    ssh gives the remote command's own exit status, and exits with 255 itself after an error or a signal that it catches. The MCP server cannot tell these apart.

    Given `ssh_run` runs a command
    When ssh exits with 255, and the Connection is still open (see `id-tools-check-open`)
    Then the result is an error result: the output so far, then this line in place of `[exit N]`:
      """
      [exit 255; the remote command exited with 255, or the local ssh client failed or was stopped and the remote command may still be running]
      """

  @id-run-client-not-started
  Scenario: The local ssh client cannot start
    For example, `/usr/bin/ssh` is missing, or the command is too long for the operating system.

    Given `ssh_run` runs a command
    And the local ssh client cannot start
    Then nothing runs on the Host, and the call fails with "The local ssh client did not start: <reason>. Nothing was run on '<host>'."
    And on example-host-2, for a command that is too long for the operating system, the error is:
      """
      The local ssh client did not start: spawn E2BIG. Nothing was run on 'example-host-2'.
      """

  @id-run-output-limits
  Scenario: The output limits
    Given `ssh_run` runs a command
    Then the agent gets the last 2000 lines or the last 50 KB of the output, whichever is smaller
    And the MCP server keeps at most the last 1 MB in memory
    And a cut never splits a character
    And truncation is stated at the start of the result

  @id-run-output-limit-below-zero
  Scenario: A limit on output kept in memory below 0
    Given `ssh_run` runs a command
    And the limit on output kept in memory is below 0 (a bug in the MCP server: every such limit is the fixed 1 MB)
    Then none of the output is kept and the result states that it was truncated
    And the call does not crash

  @id-run-send-fds-retry
  Scenario: macOS's ssh cannot hand its stdin, stdout and stderr to the master
    The spaces change its size, not what the Host's shell runs.

    Known limit: a remote command that prints exactly these lines to its error output, and nothing else there, and exits with 255, runs twice.

    Given macOS's own `ssh` cannot hand its stdin, stdout and stderr to the master of the Connection (this happens for commands of some sizes around 8 KB)
    And it exits with 255, and its error output holds only the line `mux_client_request_session: send fds failed`, with or without the line `mm_send_fd: sendmsg(<n>): <reason>` before it
    Then the master started no session, so nothing ran on the Host
    And the MCP server runs the command once more, with 256 spaces in front of it
    And this holds for every command the MCP server runs on a Host through a Connection: `ssh_run`, `ssh_run_sudo`, the transfer tools, and `id -u` after login (see `id-connect-root-check`)

  @id-run-no-other-retry
  Scenario: No other failure is run again
    Given a command the MCP server runs on a Host through a Connection fails in any other way than `id-run-send-fds-retry`
    Then it is not run again
