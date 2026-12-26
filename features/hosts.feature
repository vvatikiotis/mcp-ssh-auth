@area-hosts
Feature: Listing Hosts
  As an Operator
  I want `ssh_hosts` to give the agent each Host's Login user, Route, login method and problems, without reading a Credential
  So that the agent learns the Hosts without reading `~/.ssh`, and I see what to change for a Host that does not work

  @id-hosts-entry-per-alias @approved
  Scenario: One entry per Allowlist alias
    Known limit: when a Connection's ssh master process alone was killed, `ssh_hosts` reports the Connection open until the next call on that Host finds it gone. Checking sooner would mean contacting the master, which restarts its idle time.

    When `ssh_hosts` is called
    Then it returns one entry per Allowlist alias, with the values `ssh -G` reports: the Login user, `address` as `hostname:port`, and `via` (the `ProxyJump` or `ProxyCommand`, absent when unset or `none`)
    And each entry says whether sudo is allowed (from the Allowlist), the login method, and whether a Connection is open

  @id-hosts-login-method-key-only @approved
  Scenario: A key-only Host
    The login method is decided as in `features/connect.feature` and `features/credentials.feature`.

    Given a Host whose own block (see `features/connect.feature`) sets `IdentityFile`
    When `ssh_hosts` is called
    Then its login method (`login_method`) is `key-only`
    And a `login_note` says why, and what the Operator changes for password login
    And the `login_note` names the file that holds the `IdentityFile` line of the Host's own block (`~/.ssh/config`, or a file it includes; see `features/config.feature`), written with `~/` for the home folder (a file outside it by its full path)
    And for example-host-2, its own block in `~/.ssh/conf.d/example-host-2.conf` (included by `~/.ssh/config`) setting `IdentityFile`, the `login_note` is:
      """
      Its own Host block in ~/.ssh/conf.d/example-host-2.conf sets IdentityFile: password login is off, and its pass entry is never read for login. For password login, take IdentityFile out of that block (an IdentityFile in a Host * block does not turn password login off).
      """

  @id-hosts-login-note-several-files @approved
  Scenario: A key-only Host whose own blocks in several files set `IdentityFile`
    Given a Host whose own blocks in several files set `IdentityFile`
    When `ssh_hosts` is called
    Then its `login_note` names every such file
    And for example-host-2, its own blocks in `~/.ssh/config` and in `~/.ssh/conf.d/example-host-2.conf`, read by ssh in that order, each setting `IdentityFile`, the `login_note` is:
      """
      Its own Host blocks in ~/.ssh/config and ~/.ssh/conf.d/example-host-2.conf set IdentityFile: password login is off, and its pass entry is never read for login. For password login, take IdentityFile out of those blocks (an IdentityFile in a Host * block does not turn password login off).
      """

  @id-hosts-login-note-three-files @approved
  Scenario: A key-only Host whose own blocks in three or more files set `IdentityFile`
    Given a Host whose own blocks in three or more files set `IdentityFile`
    When `ssh_hosts` is called
    Then the list of files reads `<a>, <b> and <c>`, in both its `login_note` and the error of a refused key-only login (see `features/connect.feature`)

  @id-hosts-login-method-keys @approved
  Scenario: A Host with no `pass` entry
    Given a Host that is not key-only and has no `pass` entry
    When `ssh_hosts` is called
    Then its login method (`login_method`) is `keys`: no password is offered and sudo is unavailable
    And a `login_note` says why, and what the Operator changes for password login
    And the `login_note` gives the `pass insert` command for the missing entry
    And for example-host-2, Login user example-user, the `login_note` is:
      """
      No pass entry named example-host-2/example-user, or ending with /example-host-2/example-user, exists: ssh_connect offers no password, and the sudo tools fail. For password login or sudo, the Operator adds that entry: PASSWORD_STORE_DIR=/Users/example-user/.password-store pass insert example-host-2/example-user.
      """

  @id-hosts-login-method-keys-then-password @approved
  Scenario: A Host that is not key-only and has its `pass` entry
    Given a Host that is not key-only and has its `pass` entry
    When `ssh_hosts` is called
    Then its login method (`login_method`) is `keys then password`

  @id-hosts-unresolved-or-no-user @approved
  Scenario: An alias that `ssh -G` cannot resolve, or with no explicit `User`
    Given an Allowlist alias that `ssh -G` cannot resolve, or that has no explicit `User` (see `id-connect-no-user`)
    Then its entry says so
    And the other entries are still returned
    And for example-host-2 with no explicit `User`, the `problem` is:
      """
      ~/.ssh/config sets no User for 'example-host-2' in the Host's own block or in a 'Host *' block, and ssh would log in as the local username. ssh_connect will refuse it. The Operator adds 'User <name>' to the Host's own block.
      """

  @id-hosts-unresolved-problem @approved
  Scenario: The `problem` of an alias that `ssh -G` cannot resolve
    Given an Allowlist alias that `ssh -G` cannot resolve
    Then the `problem` reads `ssh -G cannot resolve '<alias>': <reason> ('ssh -G <alias>' shows the same error; Operator-Guide.md, "Error messages").`
    And the reason is ssh's own error output, without its debug lines, its version line (such as `OpenSSH_9.9p2, LibreSSL 3.3.6`, which `ssh -vvv` prints first, and macOS's ssh prints before a config error), and the notice OpenSSH prints when its input is not a terminal
    And it holds no debug line and no `Command failed: …` text

  @id-hosts-unresolved-timeout @approved
  Scenario: `ssh -G` runs past its time limit and gives no reason
    Given an Allowlist alias that `ssh -G` cannot resolve
    And ssh's error output holds only the lines that `id-hosts-unresolved-problem` leaves out of the reason
    And `ssh -G` ran past its time limit of 10 s
    Then the reason is `ssh -G timed out after 10 s`

  @id-hosts-unresolved-signal @approved
  Scenario: A signal stops `ssh -G`, and it gives no reason
    Given an Allowlist alias that `ssh -G` cannot resolve
    And ssh's error output holds only the lines that `id-hosts-unresolved-problem` leaves out of the reason
    And a signal stopped `ssh -G`
    Then the reason is `ssh -G was stopped by <SIGNAL>`

  @id-hosts-unresolved-exit-code @approved
  Scenario: `ssh -G` exits with a non-zero code and gives no reason
    Given an Allowlist alias that `ssh -G` cannot resolve
    And ssh's error output holds only the lines that `id-hosts-unresolved-problem` leaves out of the reason
    And `ssh -G` exited with a non-zero code
    Then the reason is `ssh -G exited with code <n> and gave no reason`
    And for example-host-2, when ssh prints only its version and `debug1:` lines, then exits with code 255, the `problem` is:
      """
      ssh -G cannot resolve 'example-host-2': ssh -G exited with code 255 and gave no reason ('ssh -G example-host-2' shows the same error; Operator-Guide.md, "Error messages").
      """

  @id-hosts-unresolved-node-error @approved
  Scenario: `ssh -G` did not start, or printed more than 1 MiB
    For example, when `/usr/bin/ssh` is missing, the reason is `spawn /usr/bin/ssh ENOENT`.

    Given an Allowlist alias that `ssh -G` cannot resolve
    And ssh's error output holds only the lines that `id-hosts-unresolved-problem` leaves out of the reason
    And `ssh -G` did not start or printed more than 1 MiB on its output or its error output
    Then the reason is Node's error message, which holds no output of ssh

  @id-hosts-ambiguous @approved
  Scenario: Two or more matching `pass` entries
    Given two or more matching `pass` entries of a Host (see `id-credentials-host-entry`)
    Then that Host's entry in the result of `ssh_hosts` says "ambiguous" and lists them

  @id-hosts-store-unreadable @approved
  Scenario: The `pass` store cannot be read
    Given the `pass` store cannot be read (see `id-credentials-store-unreadable`)
    Then each entry it affects says so in its `problem`, naming the `pass` store and the error code
    And it gives the login method, with its `login_note`, only for a key-only Host
    And the other entries are still returned

  @id-hosts-socket-unchecked @approved
  Scenario: A control socket that cannot be checked
    Given the MCP server counts a Connection to the Host as open and its control socket exists but cannot be checked
    Then its entry says the Connection is open, and its `problem` names the control socket and the error code, as the error of a call on that Connection does (see `features/unreadable.feature`)
    And that text comes after any other problem of the entry
    And the other entries are still returned

  @id-hosts-no-credential-read @approved
  Scenario: No Credential is read
    Given a call of `ssh_hosts`
    Then no Credential is read
    And whether a `pass` entry exists is checked without decrypting it
