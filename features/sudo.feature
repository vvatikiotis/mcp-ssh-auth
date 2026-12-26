@area-sudo
Feature: Running commands with sudo
  As an Operator
  I want the agent to run a command through sudo, with the sudo password read from the `pass` store and never shown to the command or the agent
  So that the agent gets root only for the one call I approve, and I learn at once when something on the Host may have captured the sudo password

  Without an open Connection, `id-tools-no-connection` applies.

  Known limit: a Misled agent that changed the Login user's shell files with `ssh_run` can make approving sudo reveal the password. `NOPASSWD`, or a password used only on that Host, is the real fix.

  @id-sudo-limits-as-run @approved
  Scenario: Result, timeout and output limits as for `ssh_run`
    Given `ssh_run_sudo` runs a command
    Then its result, timeout and output limits are as for `ssh_run`: `id-run-result`, `id-run-error-result`, `id-run-timeout-range`, `id-run-timeout-invalid`, `id-run-timeout-kills`, `id-run-timeout-line`, `id-run-signal`, `id-run-exit-255`, `id-run-client-not-started`, `id-run-output-limits` and `id-run-output-limit-below-zero`

  @id-sudo-not-allowed @approved
  Scenario: The Allowlist entry does not allow sudo
    Given the Host's Allowlist entry has `sudo: false`
    Then `ssh_run_sudo` (and the `_sudo` transfer tools) fail without running

  @id-sudo-no-entry @approved
  Scenario: No `pass` entry for the Login user
    Given no `pass` entry for the Login user
    Then the sudo tools fail without running
    And on example-host-2, Login user example-user, the error is:
      """
      sudo is unavailable on 'example-host-2': no pass entry <…>/example-host-2/example-user holds the sudo password of 'example-user'. Nothing was run. For sudo, the Operator adds it: PASSWORD_STORE_DIR=/Users/example-user/.password-store pass insert example-host-2/example-user.
      """

  @id-sudo-store-unreadable @approved
  Scenario: The `pass` store cannot be read
    Given the `pass` store cannot be read (see `id-credentials-store-unreadable`)
    Then the sudo tools fail, naming the `pass` store and the error code, without running
    And they never fail with the error of `id-sudo-no-entry`

  @id-sudo-command @approved
  Scenario: The command that sudo runs
    Given a sudo tool runs a command on the Host
    Then the command runs as `exec /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/sudo -S -k -p '' -- /bin/sh -c 'exec </dev/null; <command>'`, with the password on stdin
    And the command itself cannot read the password, also under `NOPASSWD`

  @id-sudo-put-write-step @approved
  Scenario: The write step of `ssh_put_sudo`
    A non-interactive `/bin/sh` reads no shell files.

    Given the write step of `ssh_put_sudo`
    Then it runs the command of `id-sudo-command`, without its leading `exec`, inside `exec /bin/sh -c '<that command>; s=$?; rm -rf -- "${TMPDIR:-/tmp}"/ssh-secrets-mcp-up-<id>; exit $s'`
    And when sudo ends, also after the Connection vanished, the Login user's `/bin/sh` removes the upload folder of that call, and exits with sudo's exit status (see `features/transfer.feature`)
    And the outer `exec` and the absolute paths stay, so the Login user's shell files still do not get the password

  @id-sudo-put-write-step-undone @approved
  Scenario: The write step of `ssh_put_sudo` times out or is aborted
    Given the write step of `ssh_put_sudo`
    When it times out or is aborted
    Then undoing stops that `/bin/sh` too, so it does not remove the folder
    And the MCP server still removes it after both steps

  @id-sudo-password-exposed @approved
  Scenario: The output holds the sudo password
    `id-sudo-password-exposed-upload` covers the upload step of `ssh_put_sudo`.

    Given the output of `ssh_run_sudo`, the output of the write step of `ssh_put_sudo`, or sudo's error output in `ssh_get_sudo` contains the sudo password used in that call
    Then the output is withheld (see `features/withheld.feature`)
    And the Connection is closed
    And the error starts with a marker in capitals, so the Operator, who has just approved the call, sees it in the tool result
    And the MCP server alerts the Operator only there: no notification from the harness, no system notification
    And on example-host-2 the error is:
      """
      SUDO PASSWORD EXPOSED: the output of sudo on 'example-host-2' contained the sudo password used in this call, so something on the Host may have captured it. Output withheld, and the Connection to 'example-host-2' was closed. The Operator checks the Login user's shell files on 'example-host-2' before approving sudo there again (Operator-Guide.md, "Sudo password exposed").
      """

  @id-sudo-password-exposed-upload @approved
  Scenario: The output of the upload step holds the sudo password
    The upload step runs as the Login user, before sudo, and the MCP server did not send the password to the Host in this call.

    Given the output of the upload step of `ssh_put_sudo` contains the sudo password of that call
    Then the output is withheld (see `features/withheld.feature`), and the Connection is closed
    And the write step does not run
    And on example-host-2 the error is:
      """
      SUDO PASSWORD EXPOSED: the output of the upload step on 'example-host-2' contained the sudo password, before sudo ran in this call, so something on the Host may have captured it earlier. Output withheld, and the Connection to 'example-host-2' was closed. The Operator checks the Login user's shell files on 'example-host-2' before approving sudo there again (Operator-Guide.md, "Sudo password exposed").
      """

  @id-sudo-password-exposed-exit-status @approved
  Scenario: The output holds the sudo password, whatever ssh's exit status
    Given the output of `ssh_run_sudo`, the output of `ssh_put_sudo`, or sudo's error output in `ssh_get_sudo` contains the sudo password used in that call
    And ssh exits with any exit status
    Then the error starts with the marker, and the Connection is closed

  @id-sudo-password-exposed-socket-unchecked @approved
  Scenario: The output holds the sudo password, and the control socket cannot be checked
    Given the output of `ssh_run_sudo`, the output of `ssh_put_sudo`, or sudo's error output in `ssh_get_sudo` contains the sudo password used in that call
    And the control socket of the Connection cannot be checked
    Then the error starts with the marker, and the Connection is closed

  @id-sudo-get-file-holds-password @approved
  Scenario: Only the file that `ssh_get_sudo` downloads holds the sudo password
    The file only holds the password, and nothing shows that the Host captured it.

    Given the file `ssh_get_sudo` downloads contains the sudo password used in that call, and sudo's error output does not
    Then nothing is written locally, the Connection stays open, and the call fails
    And for `example-host-2:/etc/app/secret.conf` the error is:
      """
      Output withheld: example-host-2:/etc/app/secret.conf contains the sudo password used in this call. The local file was not changed; the Connection to 'example-host-2' stays open.
      """

  @id-sudo-get-both-hold-password @approved
  Scenario: Both the file and sudo's error output hold the sudo password
    Given the file `ssh_get_sudo` downloads and sudo's error output both contain the sudo password used in that call
    Then `id-sudo-password-exposed` applies
