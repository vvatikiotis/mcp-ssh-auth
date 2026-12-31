@area-config
Feature: Config file
  As an Operator
  I want the MCP server to read the Allowlist and the API profiles from one file that only I edit, and to refuse each problem in it, or in the `~/.ssh/config` files it reads, rather than guess
  So that I see and fix each problem in my setup before the agent can use a Host or an API profile, and a typo, or an `Include` the MCP server cannot read as ssh does, never gives the agent a Host, an API profile or a login method that I did not mean

  The file holds the Allowlist, the API profiles, and the optional `pass_store`, `pass_path` and `gpg_path` (see `features/credentials.feature`). Only the Operator edits it (see `features/harness-setup.feature`).

  @id-config-read-once
  Scenario: The config file is read once, at start
    The MCP server reads `~/.config/ssh-secrets-mcp/config.yaml`, and every `ca_file` it names, once, at start.

    Given the MCP server read `~/.config/ssh-secrets-mcp/config.yaml`, and every `ca_file` it names, at start
    And one of them changes while the MCP server runs
    Then nothing changes until the MCP server restarts

  @id-config-bad-file
  Scenario: A bad config file
    Given the file is missing, is not valid YAML, its `hosts:` section is bad, or `pass_store`, `pass_path` or `gpg_path` is set but bad (not absolute, missing, cannot be checked (see `features/unreadable.feature`), or for `pass_path` and `gpg_path` not executable)
    Then the MCP server still starts, and every tool call fails with one error naming the file, the field (if any) and the problem: "<file>: <field>: <problem>. Fix the file and restart the MCP server.", or "<file>: <problem>. Fix the file and restart the MCP server." when it names no field

  @id-config-first-problem-only
  Scenario: Only the first problem is reported
    Given the file is bad, as in `id-config-bad-file`, with more than one problem, the first one found being that `hosts.example-host.sudo` is missing
    Then only the first problem found is reported
    And the error is:
      """
      /Users/example-user/.config/ssh-secrets-mcp/config.yaml: hosts.example-host.sudo: missing. Fix the file and restart the MCP server.
      """

  @id-config-unknown-key
  Scenario: A key the MCP server does not know
    Given the file has a key the MCP server does not know, at the top level or in a Host entry (for example a typo such as `pass_stor`)
    Then that is a bad file, as in `id-config-bad-file`; it is never ignored

  @id-config-bad-alias
  Scenario: An Allowlist alias that is not allowed
    Given an Allowlist alias that does not match `^[A-Za-z0-9_][A-Za-z0-9._-]*$` (it starts with `-`, or holds a wildcard, `@` or a space)
    Then the `hosts:` section is bad

  @id-config-bad-profile
  Scenario: A bad API profile
    Given the `hosts:` section is good but an API profile is bad (an unknown `auth.type`, a missing or wrong field, a `host` not in the Allowlist, a `ca_file` on an `http` base URL, or a `ca_file` that is empty, written in none of the forms in `features/api.feature`, outside `~/.config/ssh-secrets-mcp/`, missing, unreadable or not a valid PEM certificate)
    Then the SSH tools and the other API profiles work as usual, and every call on that profile fails with an error naming the profile, the field and the problem
    And for a `header` profile whose `name` is `Authorization` the error is:
      """
      API profile 'example-host-2-app' is not usable: /Users/example-user/.config/ssh-secrets-mcp/config.yaml: api.example-host-2-app.auth.name: 'Authorization' is not allowed for type header. Fix the file and restart the MCP server.
      """

  @id-config-api-not-mapping
  Scenario: An `api:` section that is not a mapping
    Given the `hosts:` section is good but the `api:` section is not a mapping (for example a list)
    Then the SSH tools work as usual, and every API call fails with one error naming the file and the field
    And the error is:
      """
      /Users/example-user/.config/ssh-secrets-mcp/config.yaml: api: must be a mapping. Fix the file and restart the MCP server.
      """

  @id-config-check-bug
  Scenario: A check that fails without naming a problem
    No input is known to cause it.

    Given a check of the file, or of an API profile, fails without naming a problem (a bug in the MCP server, not a problem in the file)
    Then the calls fail as for a bad file (`id-config-bad-file`), or a bad profile (`id-config-bad-profile`), but the error names the file and the field (if any), says it could not be checked, and says to report the bug rather than to fix the file
    And for the `auth` of the API profile `example-host-2-app` the error is:
      """
      API profile 'example-host-2-app' is not usable: /Users/example-user/.config/ssh-secrets-mcp/config.yaml: api.example-host-2-app.auth: could not be checked. This is a bug in the MCP server, not a problem in the file: report it.
      """

  @id-config-allowlist-entry
  Scenario: An Allowlist entry
    An Allowlist entry holds the alias, and whether sudo is allowed on it (`sudo`, required). The Allowlist does not hold the address or Route. These come from `~/.ssh/config` (through `ssh -G`); see `features/connect.feature`.

    Given the config file holds:
      """yaml
      hosts:
        example-host-2: { sudo: true }
        example-host: { sudo: false }
      """
    Then the Allowlist holds `example-host-2`, with sudo allowed, and `example-host`, with sudo not allowed

  @id-config-sudo-required
  Scenario: An Allowlist entry without `sudo`
    Given an Allowlist entry without `sudo`
    Then the `hosts:` section is bad

  @id-config-include-follows-ssh
  Scenario: `Include` is followed as ssh does
    OpenSSH 10.2 expands `~`, and a path relative to `~/.ssh`, under `$HOME`; other ssh builds use the home folder of the Operator's account instead. The MCP server runs only when the two are the same folder (see `features/process.feature`).

    Given `~/.ssh/config` and the files it includes
    Then whether a Host's own block sets `User` or `IdentityFile` (see `features/connect.feature`) is read from them, following each `Include` as ssh does: globs, paths relative to `~/.ssh`, and an `Include` inside a `Host` block counting only for that block
    And the MCP server takes the list of included files from ssh itself, from the debug output of `ssh -vvv -G`

  @id-config-include-unreported
  Scenario: An included file that ssh does not report
    The glob is expanded as ssh does: `~` is the home folder, and a relative path is in `~/.ssh`.
    For example, `Include conf.d/*.conf`, with `~/.ssh/conf.d/a.conf` present but not in ssh's report: the check fails.

    Given the check of whether a Host's own block sets `User` or `IdentityFile` reads `~/.ssh/config` and the files it includes
    And an `Include` names a file that exists, or an accepted glob (see `id-config-include-accepted-glob`) matching one, but ssh reports no file for it
    Then the check fails for that Host, saying it cannot tell which files `~/.ssh/config` includes
    And it never treats the Host as if the file were not there

  @id-config-include-reported-missing
  Scenario: ssh reports an included file under a name that does not exist
    ssh can write a file name outside ASCII in another form: `café.conf` becomes `caf\303\251.conf` on Linux, and on macOS without a UTF-8 locale.
    For example, `Include ${NAME}.conf`, with `NAME=café` and no UTF-8 locale: the check fails, naming `~/.ssh/caf\303\251.conf`.

    Given the check of whether a Host's own block sets `User` or `IdentityFile` reads `~/.ssh/config` and the files it includes
    And ssh reports an included file under a name that does not exist
    Then the check fails for that Host, saying it cannot tell which files `~/.ssh/config` includes
    And it never treats the Host as if the file were not there

  @id-config-debug-format-changed
  Scenario: ssh's debug output no longer names `~/.ssh/config`
    `ssh -vvv -G` names the config file it reads (OpenSSH 10.2 prints `debug1: Reading configuration data <file>`).

    Given the check of whether a Host's own block sets `User` or `IdentityFile` reads `~/.ssh/config` and the files it includes
    And `~/.ssh/config` has an `Include` line, and ssh's debug output does not name `~/.ssh/config` as read
    Then the check fails for that Host, saying ssh's debug output has changed, so the MCP server cannot know what ssh read

  @id-config-debug-format-no-include
  Scenario: No `Include` line, and no `Reading configuration data` line
    Given the check of whether a Host's own block sets `User` or `IdentityFile` reads `~/.ssh/config` and the files it includes
    And `~/.ssh/config` has no `Include` line
    Then a missing `Reading configuration data` line changes nothing

  @id-config-include-unsure
  Scenario: An `Include` argument that the check cannot be sure to expand as ssh does
    A file the check missed would be a file whose `User` or `IdentityFile` it does not see, so it fails rather than guess.
    For example, `Include conf.d/[[:alpha:]]*.conf` fails the check, with or without a matching file. So does `Include ../shared/config`.

    Given the check of whether a Host's own block sets `User` or `IdentityFile` reads `~/.ssh/config` and the files it includes
    And an `Include` argument that the check cannot be sure to expand as ssh does: it holds any of a character class in a bracket set (`[[:alpha:]]`; ssh's classes depend on the locale), a `/` inside a bracket set, a `[` with no closing `]`, a backslash, or a `..` path part
    Then the check fails for that Host, naming the argument, the reason, and the file and line of the `Include`

  @id-config-include-unsure-no-match
  Scenario: An `Include` argument the check cannot be sure of, matching no file
    Given the check of whether a Host's own block sets `User` or `IdentityFile` reads `~/.ssh/config` and the files it includes
    And an `Include` argument that the check cannot be sure to expand as ssh does, as in `id-config-include-unsure`
    And no file matches it
    Then the check still fails for that Host, as in `id-config-include-unsure`

  @id-config-include-unsure-other-block
  Scenario: An `Include` argument the check cannot be sure of, in a block for another alias
    Given the check of whether a Host's own block sets `User` or `IdentityFile` reads `~/.ssh/config` and the files it includes
    And an `Include` argument that the check cannot be sure to expand as ssh does, as in `id-config-include-unsure`
    And the `Include` is in a block that does not apply to the alias
    Then the check still fails for that Host, as in `id-config-include-unsure`

  @id-config-include-accepted-glob
  Scenario: A glob that every glob reads the same way
    ssh's glob differs between platforms: on Linux OpenSSH uses its own copy of OpenBSD's, and on macOS it may use the system's. The check therefore accepts only globs that every glob reads the same way.
    (A home folder whose path holds such characters stops the MCP server from starting; see `id-process-home-folder-characters`.)
    For example, `Include conf.d/*.conf` and `Include conf.d/host-[ab]?.conf` are accepted.

    Given the check of whether a Host's own block sets `User` or `IdentityFile` reads `~/.ssh/config` and the files it includes
    And an `Include` glob that has its glob characters (`*`, `?`, `[`) in the last part of the path only; holds only ASCII letters, digits, `.`, `_`, `-`, `*`, `?`, and bracket sets listing ASCII letters and digits only (no ranges such as `[a-z]`, no `!` or `^` negation); holds no `**`; does not start its last part with `.`; and does not end with `/`
    Then the check accepts the glob

  @id-config-include-other-glob
  Scenario: Any other glob
    For example, `Include */config`, `Include conf.d/[a-c].conf`, `Include conf.d/[!a].conf` and `Include conf.d/.*` fail the check.

    Given the check of whether a Host's own block sets `User` or `IdentityFile` reads `~/.ssh/config` and the files it includes
    And an `Include` glob that is not accepted, as in `id-config-include-accepted-glob`
    Then the check fails for that Host, as in `id-config-include-unsure`

  @id-config-include-non-ascii-name
  Scenario: An accepted glob matched in a folder with a name outside ASCII
    ssh may match such names differently.
    For example, `Include conf.d/*.conf` with `~/.ssh/conf.d/café.conf` present fails the check.

    Given the check of whether a Host's own block sets `User` or `IdentityFile` reads `~/.ssh/config` and the files it includes
    And an accepted glob is matched in a folder that holds a name with a byte outside ASCII (an accented letter, or a name that is not valid UTF-8)
    Then the check fails for that Host, as in `id-config-include-unsure`

  @id-config-include-folder
  Scenario: An `Include` that names a folder
    ssh may read a folder differently on another platform.

    Given the check of whether a Host's own block sets `User` or `IdentityFile` reads `~/.ssh/config` and the files it includes
    And an accepted glob matches a folder, or a plain path names one (links followed)
    Then the check fails for that Host, as in `id-config-include-unsure`

  @id-config-include-tokens
  Scenario: An `Include` argument with tokens or variables
    ssh's report covers it while its debug output keeps its format, and `id-config-debug-format-changed` covers a change of format.

    Given the check of whether a Host's own block sets `User` or `IdentityFile` reads `~/.ssh/config` and the files it includes
    And an `Include` argument with `%` tokens, environment variables (`${…}`) or `~user`
    Then it gets no check of its own

  @id-config-equals-form
  Scenario: A keyword and its value separated by `=`
    ssh accepts `=` between a keyword and its value, with or without spaces around it.
    For example, `Host=example-host-2` followed by `IdentityFile=~/.ssh/id_example-host-2`: `ssh_hosts` reports example-host-2 as key-only, and `ssh_connect` does not offer a password.
    For example, `Host=example-host-2` followed by `User=example-user`: example-host-2 has an explicit `User`.

    Given a `Host`, `Match`, `User` or `IdentityFile` line in that form (`Host=example-host-2`, `User = example-user`, `IdentityFile= ~/.ssh/id_example-host-2`)
    Then the check reads it as the same line written with spaces only

  @id-config-api-profile-entry
  Scenario: An API profile entry
    An API profile entry holds the Host it is reached from, the base URL as seen from that Host, the authentication method, the `pass` entry of its Credential, a list of blocked paths (`deny_paths`, required), and for `https` only an optional `ca_file` (see `features/api.feature`).

    A token endpoint on another Host or URL is not supported until an API needs it.

    Given the config file holds:
      """yaml
      api:
        example-host-2-app:
          host: example-host-2                # must be in the Allowlist
          base_url: http://localhost:8080
          auth: { type: bearer, entry: example-user/example-host-2/api/example-host-2-app }
          deny_paths: ["/admin/secrets/**"]
      """
    Then the API profile `example-host-2-app` is reached from `example-host-2`, with the base URL `http://localhost:8080` as seen from that Host, a `bearer` Credential in the `pass` entry `example-user/example-host-2/api/example-host-2-app`, and `/admin/secrets/**` blocked

  @id-config-deny-paths-required
  Scenario: An API profile without `deny_paths`
    Given an API profile without the `deny_paths` key
    Then the profile is bad

  @id-config-deny-paths-empty
  Scenario: An API profile that blocks nothing
    Given an API profile with `deny_paths: []`
    Then nothing is blocked

  @id-config-client-credentials-entry
  Scenario: An API profile using the OAuth2 `client_credentials` grant
    Given the config file holds:
      """yaml
      api:
        example-host-2-keycloak:
          host: example-host-2
          base_url: http://localhost:8080
          auth:
            type: client_credentials
            token_path: /realms/master/protocol/openid-connect/token
            client_id: ssh-secrets-mcp
            entry: example-user/example-host-2/api/example-host-2-keycloak
          deny_paths: ["/admin/realms/*/clients/*/client-secret"]
      """
    Then the token endpoint is the path `token_path` on the profile's own `base_url`
    And the client id is not secret and stays in the config file
    And the client secret is in `pass`
