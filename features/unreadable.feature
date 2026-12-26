@area-unreadable
Feature: A file or folder that exists but cannot be read
  As an Operator
  I want a call to fail, naming the path and the error code, when a file or folder it needs exists but cannot be read
  So that I see which path to fix, and a permission problem never makes the MCP server guess what the file holds, act as if it were missing or empty, or fall back to a default, without my knowing

  These scenarios are about files and folders on the local machine. `features/transfer.feature` covers a file or folder on the Host that the Login user cannot open.

  This is the rule the `pass` store already follows (see `id-credentials-store-unreadable`), made the rule for every file; the scenarios after `id-unreadable-cannot-read` follow from it.

  The other cases where a socket cannot be checked follow from `id-unreadable-control-socket-unchecked`: ssh exiting with 255 (`id-tools-exit-255-socket-unchecked`), a new Connection (`id-connect-new-socket-unchecked`), an API forward (`id-api-forward-socket-unchecked`, `id-api-new-forward-socket-unchecked`), `ssh_hosts` (`id-hosts-socket-unchecked`), a sudo leak (`id-sudo-password-exposed-socket-unchecked`), and closing a master (`id-process-close-unchecked-socket`).

  @id-unreadable-missing @approved
  Scenario: A file or folder that is missing
    Given a file or folder that the MCP server reads, or resolves (links followed), is missing (it does not exist, or a part of its path is not a folder)
    Then that keeps the meaning the scenarios in `features/` give it

  @id-unreadable-cannot-read @approved
  Scenario: A file or folder that exists but cannot be read or resolved
    Given a file or folder that the MCP server reads, or resolves (links followed), exists but cannot be read or resolved (for example its permissions refuse it, or a link loops)
    Then the call, or the check, fails, naming the path and the error code ("no error code" when the error has none)
    And it never acts as if the file were missing or empty, and never falls back to a default

  @id-unreadable-include @approved
  Scenario: `~/.ssh/config` or a file it includes cannot be read
    Given `~/.ssh/config` or a file it includes exists but cannot be read, or a plain `Include` path cannot be checked
    Then the check of `features/config.feature` fails for that Host, naming the file and the error code

  @id-unreadable-include-folder @approved
  Scenario: `~/.ssh/config` or a file it includes is a folder
    Given `~/.ssh/config` or a file it includes is a folder
    Then it is read as empty, as ssh reads it
    And an `Include` that names a folder fails the check (see `id-config-include-folder`)

  @id-unreadable-glob-folder @approved
  Scenario: The folder an accepted glob is matched in cannot be read
    ssh does the same (OpenSSH 10.2 reports that the glob "matched no files" and goes on), so it reads nothing there either.

    Given the folder an accepted glob (see `id-config-include-accepted-glob`) is matched in cannot be read
    Then the glob matches no files and the check does not fail for it

  @id-unreadable-gpg-agent-conf @approved
  Scenario: `~/.gnupg/gpg-agent.conf` cannot be read
    Given `~/.gnupg/gpg-agent.conf` (see `id-credentials-terminal-pinentry`) exists but cannot be read
    Then reading an entry fails at once, naming the file and the error code
    And the MCP server never assumes gpg-agent's default pinentry instead

  @id-unreadable-gpg-agent-conf-missing @approved
  Scenario: `~/.gnupg/gpg-agent.conf` is missing
    Given `~/.gnupg/gpg-agent.conf` is missing
    Then gpg-agent's default pinentry is checked

  @id-unreadable-pinentry-unresolved @approved
  Scenario: The pinentry to check cannot be resolved
    Given the pinentry to check exists but cannot be resolved
    Then reading an entry fails the same way as in `id-unreadable-gpg-agent-conf`

  @id-unreadable-pass-gpg-candidate @approved
  Scenario: A candidate for `pass` or `gpg` cannot be checked
    Given a candidate in a search folder (see `id-credentials-search-folders`), or `pass_path` or `gpg_path`, exists but cannot be checked
    Then the call, or the config file check, fails, naming the path and the error code
    And the search does not go on to the next folder

  @id-unreadable-transfer-folders @approved
  Scenario: The folders that file transfers never touch
    Given a folder that file transfers never touch (see `id-transfer-local-path-places`)
    Then it is checked as written and with links resolved

  @id-unreadable-transfer-folder-unresolved @approved
  Scenario: A folder that file transfers never touch cannot be resolved
    Given a folder that file transfers never touch exists but cannot be resolved
    Then the transfer is refused, naming the folder and the error code

  @id-unreadable-transfer-folder-missing @approved
  Scenario: A folder that file transfers never touch is missing
    Given a folder that file transfers never touch is missing
    Then only the written form is checked: there is nothing to resolve

  @id-unreadable-local-folder-missing @approved
  Scenario: The local file's folder does not exist
    Given the local file's folder in a file transfer does not exist
    Then the call fails: "The local folder <path> does not exist. File transfers do not create local folders: create it first."

  @id-unreadable-local-folder-unresolved @approved
  Scenario: The local file's folder cannot be resolved
    Given the local file's folder in a file transfer exists but cannot be resolved
    Then the call fails: "The local folder <path> cannot be resolved: <code>."
    And for `/Users/example-user/project/out`, with the error code `EACCES`, the error is:
      """
      The local folder /Users/example-user/project/out cannot be resolved: EACCES.
      """

  @id-unreadable-working-directory @approved
  Scenario: The working directory cannot be resolved
    Given the working directory cannot be resolved (it was removed or renamed after the MCP server started, or a folder above it lost search permission)
    Then every file transfer fails: "The working directory <path> cannot be resolved: <code>."

  @id-unreadable-put-local-file @approved
  Scenario: The local file of an upload cannot be checked
    Given the local file of `ssh_put` or `ssh_put_sudo` exists but cannot be checked
    Then the call fails without uploading, naming the file and the error code

  @id-unreadable-get-local-file @approved
  Scenario: The local file of a download cannot be checked
    Given the local file of `ssh_get` or `ssh_get_sudo` exists but cannot be checked
    Then the call fails before downloading, naming the file and the error code

  @id-unreadable-control-socket-missing @approved
  Scenario: The control socket of a Connection is missing
    Given the control socket of a Connection is missing
    Then the Connection counts as closed

  @id-unreadable-control-socket-unchecked @approved
  Scenario: The control socket of a Connection cannot be checked
    Given the control socket of a Connection exists but cannot be checked
    When `ssh_run`, `ssh_run_sudo`, a transfer tool, `api_get`, `api_write`, `ssh_connect`, `ssh_connect_root` or `ssh_close` needs the Connection
    Then the call fails and does nothing on the Host
    And the MCP server still counts the Connection as open
    And the error names the control socket and the error code
    And on example-host-2, with the error code `EACCES`, the error is:
      """
      Cannot tell whether the Connection to 'example-host-2' is still open: its control socket /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/ctl-Ij90Kl12Mn34Op56 cannot be checked: EACCES. Nothing was done on 'example-host-2'. The Operator checks the control socket folder and the MCP server's subfolder with 'ls -ld /tmp/ssh-secrets-mcp-501 /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78' (Operator-Guide.md, "A control socket cannot be checked").
      """

  @id-unreadable-control-socket-later-check @approved
  Scenario: A later check of the control socket passes
    Given the control socket of a Connection could not be checked
    And a later check passes
    Then the Connection works as before

  @id-unreadable-operator-check-sentence @approved
  Scenario: The sentence on what the Operator checks
    Given an error of a call, or a `problem` of `ssh_hosts`, that names a socket that cannot be checked
    Then it ends with the same sentence, naming the control socket folder and the MCP server's subfolder in one `ls -ld` command, as in `id-unreadable-control-socket-unchecked`
    And the stderr line of a clean-up does not
