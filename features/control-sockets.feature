@area-control-sockets
Feature: Control socket folder
  As an Operator
  I want the MCP server to keep its sockets in a folder that only my OS user owns, under names that nobody can predict
  So that no other process can put a socket or a link in place of one before the MCP server makes it, and the harness's tools and other OS users cannot find a socket before it exists

  @id-control-sockets-folder @approved
  Scenario: The control socket folder and the subfolder of each MCP server process
    Given an MCP server process runs
    Then the control socket folder is `/tmp/ssh-secrets-mcp-<uid>/`, mode `0700`
    And the MCP server process keeps its ssh control sockets and its API forward sockets in its own subfolder there, with a random name, mode `0700`

  @id-control-sockets-not-owned @approved
  Scenario: A control socket folder that the Operator's OS user does not own
    Given the control socket folder is not a folder owned by the Operator's OS user (for example a symlink, or a folder of another user)
    Then the MCP server does not use it, and every tool call fails, naming the folder

  @id-control-sockets-pid-reused @approved
  Scenario: A process ID that was reused
    Given another MCP server process's subfolder in the control socket folder
    And that process's process ID has been reused
    Then an MCP server process can tell from that subfolder whether that process is still running (see `features/process.feature`)

  @id-control-sockets-socket-after-rename @approved
  Scenario: The socket answers in the renamed subfolder
    Given an MCP server process built its subfolder under a name starting with `.`, then renamed it into place
    Then the socket it listens on (see `features/process.feature`) still answers at its path in the renamed subfolder

  @id-control-sockets-remove-stale-build @approved
  Scenario: A stale `.` folder whose process ended
    Such a folder never holds the sockets of a Connection, because a process opens Connections only after its subfolder is renamed into place.

    Given each MCP server process builds its subfolder under a name starting with `.`, then renames it into place
    And a `.` folder last changed more than 1 minute ago, whose process counts as ended
    When an MCP server process starts
    Then it removes the folder
    And nothing is closed

  @id-control-sockets-keep-recent-build @approved
  Scenario: A recent `.` folder, or one whose process runs
    Another process may still be building it.

    Given each MCP server process builds its subfolder under a name starting with `.`, then renames it into place
    And a `.` folder last changed 1 minute ago or less, or whose process counts as running
    Then it is left alone

  @id-control-sockets-unpredictable-names @approved
  Scenario: Socket names cannot be predicted
    Errors may name a socket's path: its random name keeps it unpredictable before it exists, not secret after it exists (the harness's tools can list the control socket folder, see `features/harness-setup.feature`).

    Given an MCP server process makes a socket
    Then its name cannot be predicted from the Host alias or the Login user
    And socket names change each time the MCP server starts

  @id-control-sockets-path-length @approved
  Scenario: Every socket path fits the macOS limit
    Given an MCP server process makes a socket
    Then every socket path fits the 104-byte limit on macOS
