@area-connect
Feature: Connecting
  As an Operator
  I want the agent to state the Route of each Connection, and to open a Connection with a root Login user only with its own tool
  So that the approval prompt, which shows only the tool name and the arguments, shows me where the Connection goes and whether it logs in as root

  The approval prompt is drawn by the harness and shows only the tool name and arguments. The agent therefore must state the Route (`address` and `via`), so the Operator sees it, and the MCP server checks it. For the same reason a Connection with a root Login user has its own tool, `ssh_connect_root`.

  A root Login user is one named `root`, or one whose user id is 0.

  A Host's own block is a block whose `Host` or `Match` line holds the full alias as a word of its own. A pattern block, such as `Host web-*`, is not a Host's own block, and neither is `Match originalhost example-host,example-host-2`.

  Known limit: on a Connection with a root Login user, `ssh_run` runs as root without a prompt, and in pi the Operator can allow `ssh_put` and `ssh_get` for the session.

  Every scenario from `id-connect-not-allowlisted` on applies to both tools; in them, "`ssh_connect`" means either.

  @id-connect-root-check
  Scenario: When the MCP server checks for a root Login user
    Given `ssh_connect` or `ssh_connect_root` opens a Connection
    Then the MCP server checks the name of the Login user from `ssh -G` before connecting
    And when that name is not `root`, it runs `id -u` right after login

  @id-connect-root-named
  Scenario: `ssh_connect` with a Login user named `root`
    Given a Login user named `root`
    Then `ssh_connect` fails and tells the agent to use `ssh_connect_root`, without connecting

  @id-connect-root-uid-0
  Scenario: `ssh_connect` with a Login user whose user id is 0
    Given a Login user not named `root`, whose user id is 0
    Then `ssh_connect` fails and tells the agent to use `ssh_connect_root`, by closing the new Connection at once, before any other call can use it

  @id-connect-root-tool-not-root
  Scenario: `ssh_connect_root` with a Login user that is not root
    Given a Login user that is not root
    Then `ssh_connect_root` logs in and runs `id -u`, then closes the new Connection at once, before any other call can use it
    And it fails and tells the agent to use `ssh_connect`
    And the error does not hold the user id, which comes from the Host (see `id-connect-id-u-output`)
    And for example-host-2, Login user example-user, the error is:
      """
      'example-host-2' logs in as 'example-user', whose user id is not 0, so it is not root. Closed the new Connection: use ssh_connect for a Login user that is not root.
      """

  @id-connect-not-allowlisted
  Scenario: A `host` that is not in the Allowlist
    Given `host` is not in the Allowlist
    Then `ssh_connect` fails without connecting
    And for `example-host-9` the error is:
      """
      'example-host-9' is not in the Allowlist. ssh_hosts lists the Hosts in it; only the Operator adds one, under hosts: in /Users/example-user/.config/ssh-secrets-mcp/config.yaml.
      """

  @id-connect-no-user
  Scenario: `~/.ssh/config` sets no `User` for the alias
    A user name from `ssh -G` that differs from the local username is accepted, wherever `~/.ssh/config` sets it.
    For example, a `User` with the local username only in a pattern block, such as `Host web-*`, does not count.

    Given the user name that `ssh -G` gives for the alias is the local username
    And neither the Host's own block nor a `Host *` block sets `User`
    Then `ssh_connect` fails without connecting
    And it never falls back to the local username
    And for example-host-2, with the local username `example-user`, the error is:
      """
      ~/.ssh/config sets no User for 'example-host-2' in the Host's own block or in a 'Host *' block, and ssh would log in as the local username 'example-user'. Not connecting. The Operator adds 'User <name>' to the Host's own block.
      """

  @id-connect-route-differs
  Scenario: The stated Route differs from `ssh -G`
    For example, with the config `HostName 192.0.2.10`, the call `ssh_connect(host: "example-host-2", address: "192.0.2.10:22")` connects, and `address: "192.0.2.11:22"` fails.

    Given `address` differs from `hostname:port` of `ssh -G`, or `via` differs from its `ProxyJump`/`ProxyCommand` (including one given and the other absent)
    Then `ssh_connect` fails, naming both values, without connecting

  @id-connect-one-master
  Scenario: The stated Route matches `ssh -G`
    Given `address` and `via` match the values of `ssh -G`
    Then the MCP server opens one master connection for that Host and Login user

  @id-connect-key-only-login
  Scenario: Login to a key-only Host
    An `IdentityFile` in a pattern block, such as `Host web-*`, or in a `Host *` block does not make a Host key-only.

    Given `address` and `via` match the values of `ssh -G`
    And a key-only Host (its own block sets `IdentityFile`)
    Then password and keyboard-interactive login are off
    And `pass` is not read for login

  @id-connect-other-login
  Scenario: Login to a Host that is not key-only
    Given `address` and `via` match the values of `ssh -G`
    And a Host that is not key-only
    Then keys are tried first
    And the entry is read only if the Host asks for a password
    And there is one password attempt

  @id-connect-store-unreadable
  Scenario: A Host that is not key-only, and a `pass` store that cannot be read
    Given `address` and `via` match the values of `ssh -G`
    And a Host that is not key-only and a `pass` store that cannot be read (see `id-credentials-store-unreadable`)
    Then `ssh_connect` fails, naming the `pass` store and the error code, without connecting
    And it never logs in with keys only instead

  @id-connect-store-unreadable-key-only
  Scenario: A key-only Host, and a `pass` store that cannot be read
    A key-only Host does not look up its entry.

    Given `address` and `via` match the values of `ssh -G`
    And a key-only Host and a `pass` store that cannot be read
    Then it connects as usual

  @id-connect-askpass-unwritable
  Scenario: The askpass helper cannot be written
    Given `address` and `via` match the values of `ssh -G`
    And a Host that is not key-only and the askpass helper cannot be written to a temporary folder
    Then `ssh_connect` fails without connecting, naming the error code
    And with the error code `ENOSPC` the error is:
      """
      Could not write the askpass helper to a temporary folder: ENOSPC. Nothing was opened.
      """

  @id-connect-askpass-folder-removed
  Scenario: The askpass helper cannot be written into its new folder
    Given the MCP server made the temporary folder of the askpass helper
    When the helper cannot be written into it
    Then the MCP server removes that folder
    And `ssh_connect` fails as in `id-connect-askpass-unwritable`

  @id-connect-password-prompt
  Scenario: The prompts that the password is answered for
    For example, `example-user@example-host-2's password:`, `(example-user@example-host-2) Password: ` and `example-user@example-host-2's PASSWORD:` are answered, and `Password: ` too without a proxy; `(other-user@example-host-2) Password:` and `Enter passphrase for key '/Users/example-user/.ssh/id_ed25519':` are not.

    Given `address` and `via` match the values of `ssh -G`
    And ssh shows a prompt during login
    Then the password is answered only for a prompt on one line that starts with `<login-user>@<hostname>'s ` or `(<login-user>@<hostname>) `, exactly, followed by `password:` in any letter case and then only spaces or tabs

  @id-connect-bare-password-prompt
  Scenario: A bare `password:` prompt
    Given `address` and `via` match the values of `ssh -G`
    And ssh shows a bare `password:`, in any letter case and followed only by spaces or tabs
    Then it is answered only without a proxy

  @id-connect-other-prompts
  Scenario: Prompts that get no answer
    Given `address` and `via` match the values of `ssh -G`
    And ssh shows a key passphrase, OTP, host-key or new-password prompt
    Then it gets no answer

  @id-connect-host-key
  Scenario: An unknown or changed host key
    The Operator accepts a new key by running `ssh <alias>` once by hand.

    Given `address` and `via` match the values of `ssh -G`
    And the Host's host key is unknown or changed
    Then `ssh_connect` fails

  @id-connect-no-forwarding
  Scenario: No forwarding and no local or remote command
    Given `address` and `via` match the values of `ssh -G`
    Then the Connection has no agent forwarding, no X11, no `LocalCommand`, no `RemoteCommand`, and no port forwards from `~/.ssh/config`
    And a call through the master can never start a login of its own (see `id-tools-ssh-o-control-socket-only`)

  @id-connect-new-socket-unchecked
  Scenario: The control socket of a new Connection cannot be checked
    Given the login succeeded
    When the control socket of the new Connection exists but cannot be checked
    Then `ssh_connect` fails, the MCP server does not count the Connection as open, and it sends the new master `ssh -O exit`
    And the error says the login succeeded, and names the control socket and the error code
    And for example-host-2 as example-user, with the error code `EACCES`, the error is:
      """
      Login to 'example-host-2' as 'example-user' succeeded, but the control socket /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/ctl-Ij90Kl12Mn34Op56 of the new Connection cannot be checked: EACCES. Not connected: the MCP server sent the new master ssh -O exit. The Operator checks the control socket folder and the MCP server's subfolder with 'ls -ld /tmp/ssh-secrets-mcp-501 /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78' (Operator-Guide.md, "A control socket cannot be checked").
      """
    And it ends with the sentence on what the Operator checks (see `id-unreadable-operator-check-sentence`)

  @id-connect-http-profile-warning
  Scenario: The Host has an API profile that uses `http`
    With `http` the MCP server cannot check which program answers at the `base_url` (see `id-api-request-from-mcp-server`). The warning comes with the Connection, before any Credential of the profile is sent.

    Given a usable API profile of the Host has an `http` `base_url`
    When `ssh_connect` opens a Connection to the Host
    Then its result ends with a warning for the Operator, one line for each such profile, in the order of the config file
    And an `https` profile, a bad profile and a profile of another Host get no warning
    And for the API profile `example-host-2-app` at `http://localhost:8080` the line is:
      """
      Warning for the Operator: API profile 'example-host-2-app' uses http (http://localhost:8080). The MCP server cannot check which program answers there, so its Credential is less safe than with https. See Operator-Guide.md, "API profiles that use http".
      """

  @id-connect-already-open
  Scenario: A Connection to the Host is already open
    Given a Connection to the Host is already open
    Then `ssh_connect` fails and opens nothing, whatever the Login user of the open Connection (root or not), and whatever the call's `address` and `via`, even when they match the open Connection
    And the error names the open Connection's Login user and Route
    And the open Connection stays open and usable
    And for example-host-2, open as example-user at the address 192.0.2.10:22, the error is:
      """
      REFUSED: a Connection to 'example-host-2' is already open (Login user example-user, address 192.0.2.10:22). Only one Connection per Host: use it, or close it with ssh_close first. Nothing was opened.
      """

  @id-connect-being-opened
  Scenario: A Connection to the Host is being opened by another call
    Given a Connection to the Host is being opened by another call
    Then the call fails and opens nothing
    And for example-host-2 the error is:
      """
      REFUSED: a Connection to 'example-host-2' is being opened by another call. Only one Connection per Host; retry after it completes.
      """

  @id-connect-concurrent
  Scenario: Two `ssh_connect` calls for one Host at the same time
    Given two `ssh_connect` calls for one Host run at the same time
    Then at most one opens a Connection, also when one waits on the check of an earlier Connection's control socket
    And the other fails with the error of `id-connect-already-open` or of `id-connect-being-opened`

  @id-connect-login-fails
  Scenario: The login fails
    Given the login fails
    Then the error says why (timed out, key-only and key refused, no entry so no password offered), without any Credential

  @id-connect-client-not-started
  Scenario: The local ssh client cannot start for the login
    For example, the operating system has no room for another process.

    Given `ssh_connect` logs in to a Host
    And the local ssh client cannot start for the login
    Then the error gives the reason and says that nothing was opened
    And for example-host-2 as example-user, the error is:
      """
      Login to 'example-host-2' as 'example-user' failed: the local ssh client did not start: spawn /usr/bin/ssh EAGAIN. Nothing was opened.
      """

  @id-connect-login-signal
  Scenario: A signal stops the local ssh client during the login
    Given `ssh_connect` logs in to a Host
    When a signal that the MCP server did not send stops the local ssh client during the login
    Then the error says so, followed by ssh's lines as in `id-connect-known-errors` and `id-connect-other-lines` when ssh printed any
    And for example-host-2 as example-user, when ssh printed no line, the error is:
      """
      Login to 'example-host-2' as 'example-user' failed: the local ssh client was stopped by a signal.
      """

  @id-connect-no-answered-prompt
  Scenario: The keys are refused, and ssh showed no password prompt that is answered
    `HostKeyAlias` in the Host's own block makes ssh write the alias in its password prompt, and such a prompt is not answered (see `id-connect-password-prompt`).

    Given a Host that is not key-only and has its `pass` entry
    When the login fails because the Host refused the keys, and ssh showed no password prompt that the password is answered for
    Then for example-host-2 as example-user, the error is:
      """
      Login to 'example-host-2' as 'example-user' failed: example-user@192.0.2.10: Permission denied (publickey,password).
      The keys were refused, and ssh showed no password prompt that the MCP server answers. If the Host's own block sets HostKeyAlias, the Operator removes it: ssh then names the alias in the prompt, not the Host's address.
      """

  @id-connect-key-refused
  Scenario: A key-only Host refuses the key
    Given a key-only Host
    When the login fails because the Host refused the key
    Then the error names the file that holds the `IdentityFile` line of the Host's own block, as the `login_note` of `ssh_hosts` does (see `id-hosts-login-method-key-only`): written with `~/` for the home folder, a file outside it by its full path
    And for example-host-2, its own block in `~/.ssh/conf.d/example-host-2.conf` (included by `~/.ssh/config`) setting `IdentityFile`, the error is:
      """
      Login to 'example-host-2' as 'example-user' failed: example-user@192.0.2.10: Permission denied (publickey).
      'example-host-2' is key-only (its Host block in ~/.ssh/conf.d/example-host-2.conf sets IdentityFile): password login is off, and the key was refused. The Operator checks that the Host accepts that key for 'example-user'.
      """

  @id-connect-key-refused-several-files
  Scenario: A key-only Host whose own blocks in several files set `IdentityFile` refuses the key
    Given a key-only Host whose own blocks in several files set `IdentityFile`
    When the login fails because the Host refused the key
    Then the error names every such file
    And for example-host-2, its own blocks in `~/.ssh/config` and in `~/.ssh/conf.d/example-host-2.conf` each setting `IdentityFile`, the error is:
      """
      Login to 'example-host-2' as 'example-user' failed: example-user@192.0.2.10: Permission denied (publickey).
      'example-host-2' is key-only (its Host blocks in ~/.ssh/config and ~/.ssh/conf.d/example-host-2.conf set IdentityFile): password login is off, and the key was refused. The Operator checks that the Host accepts that key for 'example-user'.
      """

  @id-connect-no-host-text
  Scenario: No text that can come from the Host reaches the agent
    The MCP server does not hold the login password (the askpass helper reads it), so it cannot search for it as `features/withheld.feature` does; a Host that received the password could otherwise print it back, disguised or not.

    Given `ssh_connect` logs in to a Host
    Then no text that can come from the Host reaches the agent
    And the login runs with ssh's `LogLevel=ERROR`, so ssh does not print login banners and keyboard-interactive instructions
    And each line of the Host's reason for disconnecting, which ssh prints also at that level, is counted as in `id-connect-other-lines`, also when it has the shape of a known error message

  @id-connect-known-errors
  Scenario: Only ssh's known error messages are returned
    Given `ssh_connect` logs in to a Host
    And ssh prints error output
    Then of ssh's own error output, only whole lines matching one of ssh's known error messages, listed here, are returned:
      | Known error message                                                                                           |
      | `Permission denied (…)` (only when every listed name is an SSH authentication method, and no name is listed twice) |
      | `Host key verification failed.`                                                                               |
      | `No <key type> host key is known for <host> and you have requested strict checking.` (a known SSH key type) |
      | `Connection refused`                                                                                          |
      | `Connection timed out`                                                                                        |
      | `Operation timed out`                                                                                         |
      | `Connection timed out during banner exchange`                                                                 |
      | `Connection to <host> port <port> timed out`                                                                  |
      | `Connection reset by <host> port <port>`                                                                      |
      | `Could not resolve hostname …`                                                                                |
      | `No route to host`                                                                                            |
      | `Network is unreachable`                                                                                      |
      | `Connection closed by <host> port <port>`                                                                     |
      | `kex_exchange_identification: Connection closed by remote host`                                               |
      | `kex_exchange_identification: read: Connection reset by peer`                                                 |
      | `Connection reset by peer` (which line ssh prints depends on when the reset arrives: during the TCP connection it is `Connection reset by peer`, which macOS's ssh usually prints, and after it the `kex_exchange_identification` line, which Linux's ssh usually prints) |
      | `Bad owner or permissions on <local path>`                                                                    |
    And a connection error still matches with `ssh: connect to host <host> port <port>: ` before it, as ssh may print it

  @id-connect-known-errors-variable-parts
  Scenario: The variable parts of a known error message are checked
    A Host could otherwise send a banner line in the shape of an allowed one.

    Given `ssh_connect` logs in to a Host
    And ssh prints a line in the shape of one of ssh's known error messages, as in `id-connect-known-errors`
    Then its variable parts are checked against what is known, not only their shape: a user name must be the Login user; a host must be the alias, the `HostName` that `ssh -G` reports, or a jump host from `via` (or ssh's literal `UNKNOWN`, which it prints for a proxied connection); a port must be a number from 0 to 65535; a local path must exist
    And a path that cannot be checked counts as not known, so its line is not shown and is counted with the other lines

  @id-connect-other-lines
  Scenario: ssh printed other lines
    For example, a line in an allowed shape but naming an unknown host.

    Given `ssh_connect` logs in to a Host
    And ssh printed other lines
    Then the error says how many, that they are not shown because they can come from the Host, and that the Operator sees them by running `ssh <alias>` by hand

  @id-connect-id-u-output
  Scenario: The output of `id -u` is never returned
    Given `ssh_connect` logs in to a Host
    Then the output of `id -u` is never returned

  @id-connect-id-u-fails
  Scenario: `id -u` fails or prints no number
    Given `ssh_connect` logs in to a Host
    And `id -u` fails or prints no number
    Then the error gives only its exit status
    And when the local ssh client cannot start for `id -u`, there is no exit status, and the error gives the reason instead
    And for example-host-2 as example-user, the error is then:
      """
      Could not check whether the Login user 'example-user' of 'example-host-2' is root: 'id -u' failed: the local ssh client did not start: spawn /usr/bin/ssh EAGAIN. Closed the new Connection.
      """

  @id-connect-timeouts
  Scenario: The timeouts of `ssh_connect`
    The cap is 1 s longer so that ssh gives up first and its own line is shown.

    Given an `ssh_connect` call
    Then ssh's `ConnectTimeout` is 10 s (reaching the Host and the handshake, not the key exchange)
    And the whole `ssh_connect` call is capped at 11 s, not counting the time spent reading the entry (see `id-credentials-read-time-not-counted`)

  @id-connect-host-never-answers
  Scenario: A Host that never answers
    Given an `ssh_connect` call
    And a Host that never answers
    Then the error gives the 10 s of ssh's `ConnectTimeout`, then ssh's line
    And for example-host-2 as example-user, with ssh's line `Connection timed out during banner exchange`, the error is:
      """
      Login to 'example-host-2' as 'example-user' failed: timed out after 10 s.
      Connection timed out during banner exchange
      """

  @id-connect-cap-runs-out
  Scenario: The cap of the call runs out during the login
    If ssh printed lines, they follow the error, by the rules of `id-connect-known-errors` and `id-connect-other-lines`.

    Given an `ssh_connect` call that started the login
    And the 11 s cap of `id-connect-timeouts` runs out first (for example a slow `Match exec`)
    Then the error gives the 11 s of the cap
    And for example-host-2 as example-user, when ssh printed no line, the error is:
      """
      Login to 'example-host-2' as 'example-user' failed: timed out after 11 s.
      """

  @id-connect-ssh-g-timeout
  Scenario: `ssh -G` runs past its own time limit
    Given an `ssh_connect` call
    And `ssh -G` runs past its time limit of 10 s (for example a slow `Match exec`) and gives no reason
    Then the call fails without connecting, with the same text as the `problem` of `ssh_hosts` (see `id-hosts-unresolved-timeout`)
    And for example-host-2 the error is:
      """
      ssh -G cannot resolve 'example-host-2': ssh -G timed out after 10 s ('ssh -G example-host-2' shows the same error; Operator-Guide.md, "Error messages").
      """

  @id-connect-cap-before-login
  Scenario: The cap of the call runs out before the login starts
    Given an `ssh_connect` call
    And the 11 s cap of `id-connect-timeouts` runs out before the login starts (while the MCP server looks up the Host's `pass` entry, after a slow `ssh -G`)
    Then the call fails without connecting
    And for example-host-2 the error is:
      """
      Connecting to 'example-host-2' timed out after 11 s, before the login started (in ssh -G, or looking up its pass entry). The Operator checks that 'ssh -G example-host-2' answers at once.
      """

  @id-connect-idle-close
  Scenario: A Connection closes after 30 minutes idle
    A Connection also closes when the MCP server exits (see `id-process-exit-closes`).

    Given a Connection has been idle for 30 minutes
    Then it closes

  @id-connect-ssh-close
  Scenario: A Connection closes on `ssh_close`
    Given an open Connection
    When `ssh_close` is called for its Host
    Then it closes
