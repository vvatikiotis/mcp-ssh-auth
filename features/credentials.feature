@area-credentials
Feature: Reading Credentials
  As an Operator
  I want the MCP server to read each Credential from the `pass` store, with a `pass` and a `gpg` it chose itself, in a fixed environment
  So that nothing from the harness's environment, and no program the agent put in place, decides how a Credential is decrypted

  Everywhere in `features/`, "the `pass` store" means the folder of `id-credentials-store-default` or `id-credentials-store-config-key`.

  @id-credentials-read-with-pass @approved
  Scenario: Every Credential is read with the `pass` CLI
    The `pass` store is the only Secrets store in version 1.

    Given the MCP server reads a Credential (an SSH password, a sudo password or an API profile secret)
    Then it reads it from the `pass` store with the `pass` CLI, called by absolute path with a fixed `PATH`: first a private folder of the MCP server (see `id-credentials-private-gpg-folder`), then the folder of `gpg_path`, then the folder of `pass_path` (each if set), then the folders of `id-credentials-search-folders`, in their order
    And only the first line of the entry is used, without one trailing `\r`

  @id-credentials-login-password-askpass @approved
  Scenario: The login password is read with `pass` too
    Given the MCP server reads a Credential
    And the Credential is the login password
    Then the askpass helper that ssh runs also reads it with `pass`, not by decrypting with `gpg` itself

  @id-credentials-store-default @approved
  Scenario: The default `pass` store
    Given the config file does not set `pass_store`
    Then the `pass` store is `~/.password-store`

  @id-credentials-store-config-key @approved
  Scenario: A `pass` store set in the config file
    Given the config file sets the optional key `pass_store` to a folder (an absolute path)
    Then the `pass` store is that folder

  @id-credentials-pass-environment @approved
  Scenario: The environment of `pass`
    Given the MCP server runs `pass`
    Then `pass` runs with only `HOME`, the fixed `PATH` and `PASSWORD_STORE_DIR` (the `pass` store) in its environment
    And nothing else from the harness's environment reaches it, so gpg always uses `~/.gnupg`

  @id-credentials-terminal-pinentry @approved
  Scenario: gpg-agent uses a terminal pinentry
    `pass` has no terminal, so gpg-agent can ask for the gpg passphrase only through a GUI pinentry: `pinentry-mac`, set as `pinentry-program` in `~/.gnupg/gpg-agent.conf`.

    Given gpg-agent uses a terminal pinentry (`pinentry-tty`, `pinentry-curses`)
    Then reading an entry fails at once with an error saying a GUI pinentry is required, rather than waiting for the timeout

  @id-credentials-search-folders @approved
  Scenario: The folders searched for `pass` and `gpg`
    Given the MCP server looks for `pass` and `gpg`
    And the config file does not set `pass_path` or `gpg_path`
    Then the MCP server takes the first one found in `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, `/bin`, in that order
    And it never uses the Operator's `PATH`

  @id-credentials-path-keys @approved
  Scenario: `pass_path` and `gpg_path` replace the search
    Given the MCP server looks for `pass` and `gpg`
    And the config file sets the optional key `pass_path` or `gpg_path` (an absolute path)
    Then the key replaces the search of `id-credentials-search-folders` for its program

  @id-credentials-private-gpg-folder @approved
  Scenario: The private folder of `gpg` links
    `gpg` is used only by `pass`, which runs it by name from the fixed `PATH`, and prefers any `gpg2` it finds there over `gpg`.

    Given the MCP server looks for `pass` and `gpg`
    Then the fixed `PATH` starts with a private folder of the MCP server, inside its subfolder of the control socket folder
    And in that folder `gpg` and `gpg2` both lead to the chosen `gpg` (`gpg_path`, or else the first one found)

  @id-credentials-private-folder-each-read @approved
  Scenario: The private folder is remade before each read
    The folder comes first on the fixed `PATH`, so a program left there under the name of a tool that `pass` runs would run instead.

    Given the MCP server looks for `pass` and `gpg`
    When the MCP server reads a Credential
    Then before the read it deletes anything else in the private folder of `id-credentials-private-gpg-folder`, except a link that another read is making there
    And it remakes each link there that leads elsewhere than the chosen `gpg`

  @id-credentials-other-gpg2 @approved
  Scenario: A `gpg2` from another install on the fixed `PATH`
    Given the MCP server looks for `pass` and `gpg`
    And a `gpg2` from another install in a folder on the fixed `PATH`
    Then `pass` still runs the chosen `gpg`

  @id-credentials-private-folder-changed @approved
  Scenario: A file added to the private folder, or a changed `gpg2` link
    Given the MCP server looks for `pass` and `gpg`
    And a file was added to the private folder, or its `gpg2` link was changed, since the last read
    When the MCP server next reads a Credential
    Then the folder again holds only `gpg` and `gpg2`, both leading to the chosen `gpg`, before `pass` runs, and any link that another read is making there

  @id-credentials-not-found @approved
  Scenario: `pass` or `gpg` is not found
    Given the MCP server looks for `pass` and `gpg`
    And `pass` or `gpg` is not found
    Then every tool that needs a Credential fails, naming the folders searched

  @id-credentials-empty-first-line @approved
  Scenario: An entry whose first line is empty
    Given an entry whose first line is empty
    Then the call fails with an error naming the entry
    And nothing is sent

  @id-credentials-host-entry @approved
  Scenario: The SSH/sudo entry of a Host
    An API profile names its entry explicitly in the config file (see `id-config-api-profile-entry`).

    Given an entry in the `pass` store whose name is `<alias>/<login-user>` or ends with `/<alias>/<login-user>`
    Then it is the SSH/sudo entry of that Host (for example `example-host-2/example-user` or `example-user/example-host-2/example-user`)

  @id-credentials-host-entry-ambiguous @approved
  Scenario: Two or more SSH/sudo entries of a Host
    Given two or more SSH/sudo entries of a Host, as in `id-credentials-host-entry`
    Then `ssh_connect` and the sudo tools fail, listing them
    And for example-host-2 as example-user, with the entries `example-host-2/example-user` and `work/example-host-2/example-user`, the error of `ssh_connect` is:
      """
      The pass entry of 'example-host-2' as 'example-user' is ambiguous: example-host-2/example-user, work/example-host-2/example-user (every entry named example-host-2/example-user, or ending with /example-host-2/example-user, matches). Not connecting: the Operator keeps one of them.
      """
    And the error of a sudo tool is:
      """
      The pass entry of 'example-host-2' as 'example-user' is ambiguous: example-host-2/example-user, work/example-host-2/example-user (every entry named example-host-2/example-user, or ending with /example-host-2/example-user, matches). Nothing was run: the Operator keeps one of them.
      """

  @id-credentials-host-entry-ambiguous-key-only @approved
  Scenario: Two or more SSH/sudo entries of a key-only Host
    A key-only Host does not look up its entry for login (see `features/connect.feature`).

    Given two or more SSH/sudo entries of a key-only Host, as in `id-credentials-host-entry`
    Then `ssh_connect` to it connects as usual

  @id-credentials-host-entry-none @approved
  Scenario: No SSH/sudo entry of a Host
    Given no SSH/sudo entry of a Host, as in `id-credentials-host-entry`
    Then login uses keys only, and sudo is unavailable

  @id-credentials-store-missing @approved
  Scenario: The `pass` store folder does not exist
    Given the `pass` store folder does not exist
    Then it holds no entries, as in `id-credentials-host-entry-none`

  @id-credentials-store-unreadable @approved
  Scenario: The `pass` store exists but cannot be read
    Given the `pass` store folder exists but cannot be read (for example its permissions refuse it, or a folder inside it cannot be read)
    Then every call that looks up a Host's entry fails, naming the `pass` store and the error code ("no error code" when the error has none)
    And it never acts as if the store held no entries
    And for the entry of `example-host-2` as `example-user`, with the error code `EACCES`, the error is:
      """
      The pass store '/Users/example-user/.password-store' cannot be read (EACCES), so the pass entry of 'example-host-2' as 'example-user' cannot be looked up. The Operator makes it, and every folder in it, readable by this OS user. Nothing was run.
      """

  @id-credentials-read-timeout @approved
  Scenario: Reading an entry times out
    Given reading an entry has not finished after 60 s
    Then it times out

  @id-credentials-read-aborted @approved
  Scenario: Reading an entry is cancelled with its tool call
    Given the MCP server reads an entry
    When the tool call is aborted
    Then reading the entry is cancelled

  @id-credentials-read-time-not-counted @approved
  Scenario: The time spent reading an entry is not counted in a tool's own timeout
    Given a tool with its own timeout reads an entry
    Then the time spent reading the entry is never counted in the tool's own timeout
