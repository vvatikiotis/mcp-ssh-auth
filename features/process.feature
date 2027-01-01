@area-process
Feature: Process and lifetime
  As an Operator
  I want each harness to start its own MCP server process, which refuses to start on a setup it cannot run on and closes every Connection it opened
  So that no Connection outlives the harness that opened it, and ssh, `pass` and the MCP server never read their files from two different home folders

  See ADR 0002.

  Version 1 runs on macOS only.

  @id-process-local-stdio
  Scenario: The MCP server runs locally over stdio
    Given a harness starts the MCP server
    Then it runs as a local process on the Operator's machine and talks to the harness over stdio
    And it opens no network port

  @id-process-no-user-id
  Scenario: An operating system that gives no user id
    It needs the user id for the control socket folder.

    Given the operating system gives the MCP server no user id (as on Windows)
    When a harness starts the MCP server
    Then it does not start: it writes one error to stderr naming the operating system, and exits with a non-zero status, before it checks the home folder, reads the config file or opens a Connection
    And on win32 the error is:
      """
      ssh-secrets-mcp cannot run on win32: the operating system gives it no user id, which it needs for the control socket folder. Version 1 runs on macOS only.
      """

  @id-process-no-user-id-only-error
  Scenario: No user id, and a home folder path that is refused too
    Given the operating system gives the MCP server no user id (as on Windows)
    And the home folder path also holds a character that `id-process-home-folder-characters` refuses (`C:\Users\example-user` holds a backslash)
    When a harness starts the MCP server
    Then only the error that names the operating system is written

  @id-process-home-folder-characters
  Scenario: A home folder path with a character that ssh may expand differently
    ssh expands `~`, and the paths relative to `~/.ssh`, under one of these folders (see `features/config.feature`), and a glob reads such characters differently from platform to platform.

    Given the path of `$HOME`, or of the home folder of the Operator's account, holds `*`, `?`, `[`, a backslash, or a character outside ASCII
    When a harness starts the MCP server
    Then it does not start: it writes one error to stderr naming the folder and the character, and exits with a non-zero status, before it reads the config file or opens a Connection
    And with `HOME=/Users/josé` the error is:
      """
      ssh-secrets-mcp cannot run with the home folder /Users/josé: its path holds 'é', a character outside ASCII, which ssh may expand differently from platform to platform. Use an account whose home folder path holds none of *, ?, [, a backslash or a character outside ASCII, and leave HOME set to it (Operator-Guide.md, "Home folder").
      """

  @id-process-home-folder-harness-shows-error @approved @manual
  Scenario: The harness shows why the MCP server did not start
    Given the path of `$HOME` holds a character that `id-process-home-folder-characters` refuses
    When a harness starts the MCP server
    Then the harness shows the MCP server as failed; its log holds the error

  @id-process-home-mismatch
  Scenario: HOME names another folder than the account's home folder
    Otherwise the config file, the default `pass` store and `~` in `Include` paths would be under `$HOME`, while `~/.ssh/config`, `~/.gnupg` and the folders file transfers never touch are under the account's home folder.

    Given `$HOME` is set and names another folder than the home folder of the Operator's account
    When a harness starts the MCP server
    Then it does not start: it writes one error to stderr naming both folders, and exits with a non-zero status, before it reads the config file or opens a Connection
    And with `HOME=/tmp/other` the error is:
      """
      ssh-secrets-mcp cannot run with HOME=/tmp/other: the home folder of the Operator's account is /Users/example-user. ssh, pass and the MCP server would read some files under one and some under the other. Leave HOME set to /Users/example-user (Operator-Guide.md, "Home folder").
      """

  @id-process-home-trailing-slash
  Scenario: HOME with a trailing slash
    The two are compared as paths with `.`, `..` and trailing slashes removed, links not followed.

    Given the home folder of the Operator's account is `/Users/example-user`
    And `HOME=/Users/example-user/`
    When a harness starts the MCP server
    Then it starts

  @id-process-home-link
  Scenario: HOME is a link to the account's home folder
    The two are compared as paths with `.`, `..` and trailing slashes removed, links not followed.

    Given `$HOME` is a link to the account's home folder
    When a harness starts the MCP server
    Then it does not start

  @id-process-home-relative
  Scenario: HOME is a relative path
    The two are compared as paths with `.`, `..` and trailing slashes removed, links not followed.

    Given `HOME` is a relative path
    When a harness starts the MCP server
    Then it does not start

  @id-process-home-unset
  Scenario: HOME is not set
    Given `HOME` is not set
    When a harness starts the MCP server
    Then it starts, and every file is under the account's home folder

  @id-process-home-mismatch-characters-first
  Scenario: HOME names another folder, and a folder path that is refused too
    Given `$HOME` is set and names another folder than the home folder of the Operator's account
    And either folder also holds a character that `id-process-home-folder-characters` refuses
    When a harness starts the MCP server
    Then only the error of `id-process-home-folder-characters` is written

  @id-process-other-problems-start
  Scenario: Every other problem in the Operator's setup lets the MCP server start
    The problems of `id-process-no-user-id`, `id-process-home-folder-characters` and `id-process-home-mismatch` are the only three problems in the Operator's setup that stop the MCP server from starting. `id-process-bad-tool-schema` and `id-process-askpass-unreadable` also stop it, but they are faults of the MCP server itself.

    Given a problem in the Operator's setup other than these three (a bad config file, an unusable control socket folder)
    When a harness starts the MCP server
    Then it starts, and each tool call fails

  @id-process-bad-tool-schema
  Scenario: A tool's JSON Schema that is not valid
    Given the JSON Schema made from a tool's arguments has a property that is not a schema object, or a `required` that is not a list of names (a bug in the MCP server; no tool has one)
    When a harness starts the MCP server
    Then it does not start either: it exits with a non-zero status and an error on stderr that shows that JSON Schema
    And it never lists the tool with arguments it has not checked

  @id-process-askpass-unreadable
  Scenario: The shipped askpass helper cannot be read
    Given the askpass helper that ships with the MCP server cannot be read (a broken install)
    When a harness starts the MCP server
    Then it does not start: it exits with a non-zero status and the error on stderr, after the user id and home folder checks

  @id-process-one-per-harness
  Scenario: Two harnesses each have their own MCP server process
    Each harness starts its own MCP server process.

    Given two harnesses (or two windows) use the MCP server
    Then each process has its own Connections and its own approvals
    And while both run, neither can use or close the other's Connections

  @id-process-exit-closes
  Scenario: The harness exits
    When the harness exits and the MCP server process ends
    Then all its Connections close
    And nothing keeps running in the background

  @id-process-clean-up-ended
  Scenario: The next MCP server process closes the Connections of an ended one
    Known limit: until an MCP server process next starts, or until the 30-minute idle limit (see `id-connect-idle-close`), the Connections of a killed process stay open.

    Given an MCP server process ended without closing its Connections (it was killed with `SIGKILL`, or crashed)
    When an MCP server process next starts
    Then it closes those Connections and removes their sockets
    And it never closes the Connections of a process that is still running
    And it closes each one with `ssh -O exit` and no config file (`-F /dev/null`)
    And `~/.ssh/config` is never read, so ssh cannot connect to the Host, whatever `ControlMaster` it sets

  @id-process-clean-up-ended-client-not-started
  Scenario: The next MCP server process closes the Connections of an ended one, and the local ssh client cannot start
    Given an MCP server process ended without closing its Connections (it was killed with `SIGKILL`, or crashed)
    And the local ssh client cannot start for `ssh -O exit`
    When an MCP server process next starts
    Then it writes the same line to stderr as `id-process-close-client-not-started`
    And the socket is still removed, and the MCP server still starts

  @id-process-clean-up-ended-unlisted
  Scenario: The next MCP server process cannot list the subfolder of an ended one
    The Connections of the ended process then stay open until their idle limit (see `id-connect-idle-close`).

    Given an MCP server process ended without closing its Connections (it was killed with `SIGKILL`, or crashed)
    And its subfolder cannot be listed
    When an MCP server process next starts
    Then it leaves that subfolder alone, writes one line to stderr naming the path and the error code, and still starts

  @id-process-liveness-refused-thrice
  Scenario: A refused check is tried 3 times
    While it runs, each MCP server process listens on a socket in its subfolder of the control socket folder. On macOS a running process refuses the check when that socket's listen queue is full, so one refusal is not enough.

    Given a process that starts checks the socket in another process's subfolder, to tell a running process from an ended one
    And the check of another process's subfolder is refused
    Then the MCP server process checks again 100 ms later, 3 checks in all
    And the subfolder counts as ended only when all 3 are refused

  @id-process-liveness-one-answer
  Scenario: One of the 3 checks is answered
    Given a process that starts checks the socket in another process's subfolder, to tell a running process from an ended one
    And the check of another process's subfolder is refused
    And one of the 3 checks is answered
    Then it counts as running

  @id-process-liveness-socket-gone
  Scenario: The socket of another process's subfolder is gone
    Given a process that starts checks the socket in another process's subfolder, to tell a running process from an ended one
    And the socket is gone
    Then the subfolder counts as ended at once, without checking again

  @id-process-liveness-other-result
  Scenario: Any other result of the check
    Given a process that starts checks the socket in another process's subfolder, to tell a running process from an ended one
    And any other result (no answer in time, another error)
    Then the subfolder counts as running and is left alone

  @id-process-clean-up-fails
  Scenario: A clean-up fails
    Given a clean-up fails (removing a control socket, a forward socket, the askpass helper's temporary folder, or an ended process's subfolder)
    Then the call's result does not change, and the MCP server keeps running
    And it writes one line to stderr naming the path and the error code:
      """
      ssh-secrets-mcp: could not remove /var/folders/xy/T/ssh-secrets-mcp-askpass-Ab12Cd: EACCES
      """

  @id-process-close-unchecked-socket
  Scenario: Closing a master whose control socket cannot be checked
    Given the MCP server closes a master (after `ssh_close`, whose earlier check of the control socket passed, after a failed `ssh_connect` or `ssh_connect_root`, after a sudo leak, or when it exits)
    And the master's control socket exists but cannot be checked
    Then it still sends `ssh -O exit`, the call's result does not change
    And it writes one line to stderr naming the path and the error code:
      """
      ssh-secrets-mcp: could not check /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/ctl-Ij90Kl12Mn34Op56: EACCES
      """

  @id-process-close-unchecked-socket-remove-fails
  Scenario: Closing a master whose control socket cannot be checked, nor removed
    Given the MCP server closes a master (after `ssh_close`, whose earlier check of the control socket passed, after a failed `ssh_connect` or `ssh_connect_root`, after a sudo leak, or when it exits)
    And the master's control socket exists but cannot be checked
    And removing that control socket then fails too
    Then a second line names it, as `id-process-clean-up-fails` does

  @id-process-close-client-not-started
  Scenario: Closing a master when the local ssh client cannot start
    The master then stays open until its idle limit (see `id-connect-idle-close`), but no tool can use it.

    Given the MCP server closes a master (after `ssh_close`, after a failed `ssh_connect` or `ssh_connect_root`, after a sudo leak, or when it exits)
    And the local ssh client cannot start for `ssh -O exit`
    Then the call's result does not change
    And the MCP server writes one line to stderr naming the control socket and the reason:
      """
      ssh-secrets-mcp: could not close the master of /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/ctl-Ij90Kl12Mn34Op56: the local ssh client did not start: spawn /usr/bin/ssh EAGAIN
      """

  @id-process-signal-program-ended
  Scenario: A program that the MCP server stops has already ended
    On macOS the signal then fails with `EPERM`, for example when a download passes the size limit.

    Given the MCP server sends a signal to stop a local program that it started
    When the signal fails because that program has already ended
    Then the MCP server writes nothing to stderr
    And for any other failure it writes one line to stderr naming the signal, the process group and the error code

  @id-process-no-secret-on-disk
  Scenario: No Credential or Access token on disk
    Given the MCP server runs
    Then no Credential and no Access token is ever written to disk, locally or on a Host
