# ssh-secrets-mcp: SPEC

A local **MCP server** that lets an agent run commands on remote **Hosts**, transfer files, and call REST APIs on those Hosts, while every **Credential** and **Access token** stays out of the agent's reach. It will replace the pi extension `ssh-pass` (`~/.pi/agent/extensions/ssh-pass`) once the MCP server is stable, and works in pi and Claude Code.

Terms in bold are defined in `GLOSSARY.md`. Decisions that are hard to reverse are recorded in `docs/adr/`.

Status: implemented; version 1 runs on macOS. Three proposals are open (see "Proposed").

## Design rule: API-agnostic

- The MCP server has no code, tools or rules for a specific product: no Keycloak tools, only `api_get` and `api_write`.
- Every authentication method is a generic scheme that the API profile configures (bearer token, a token in a named header, basic auth, OAuth2 grants), never one vendor's scheme.
- Everything specific to one API (base URL, token path, client id, header name, user name, blocked paths) is in its **API profile** in the config file.

## Threat model

- The MCP server protects Credentials and Access tokens from a **Misled agent**: an agent that actively tries to obtain one with any tool it has, because injected content (a web page, a file, an API response) told it to.
- Out of scope: other local OS users, and malware running as the **Operator**'s OS account (it can already use the Operator's gpg-agent).
- Two kinds of tools reach the agent. _The MCP server's tools_ (`ssh_*`, `api_*`) run in the MCP server process, which enforces their rules itself. _The harness's tools_ (shell, file tools, anything else the harness provides) run under the harness's rules, which never see what the MCP server's tools do.
- The MCP server keeps Credentials and Access tokens out of every result of its tools. Stopping the harness's tools from reaching the `pass` store, gpg-agent, private SSH keys or the MCP server's control sockets, and from changing the config folder `~/.config/ssh-secrets-mcp/` or `~/.ssh/config`, is the job of the harness and the OS (see "Harness setup"), not of the MCP server.
- The **Operator** keeps the OS and its programs safe, `pass`, `gpg` and the folders they are found in included (`/opt/homebrew`, `/usr/local`, the folders of `pass_path` and `gpg_path`). The shipped harness settings do not stop the harness's tools from changing them: an agent that replaces `pass` or `gpg` there can record Credentials. Protecting the whole OS is not this project's job.

## Implemented behavior

### Platform and Operators

- Version 1 runs on macOS only.
- Each **Operator** installs the MCP server on their own machine. One **Operator** uses it from pi and Claude Code; the other **Operators** use it from Claude Code only.
- pi and Claude Code use the same MCP server, not one extension per harness. See ADR 0005.
- The other **Operators** run Linux and Windows, so they start using it in the next version (see "Linux and Windows" under "Proposed").
- The intended **Hosts** run Linux or Windows. Version 1 supports Hosts that run Linux only; Hosts that run Windows are a proposal (see "Windows Hosts" under "Proposed").

### Process and lifetime

See ADR 0002.

- **Given** a harness starts the MCP server **Then** it runs as a local process on the Operator's machine and talks to the harness over stdio. It opens no network port.
- **Given** the operating system gives the MCP server no user id (as on Windows) **When** a harness starts the MCP server **Then** it does not start: it writes one error to stderr naming the operating system, and exits with a non-zero status, before it checks the home folder, reads the config file or opens a Connection. It needs the user id for the control socket folder.
  - **Given** the home folder path also holds a character the rule below refuses (`C:\Users\example-user` holds a backslash) **Then** only this error is written.
  Example: "ssh-secrets-mcp cannot run on win32: the operating system gives it no user id, which it needs for the control socket folder. Version 1 runs on macOS only."
- **Given** the path of `$HOME`, or of the home folder of the Operator's account, holds `*`, `?`, `[`, a backslash, or a character outside ASCII **When** a harness starts the MCP server **Then** it does not start: it writes one error to stderr naming the folder and the character, and exits with a non-zero status, before it reads the config file or opens a Connection.
  - The harness shows the MCP server as failed; its log holds the error.
  - ssh expands `~`, and the paths relative to `~/.ssh`, under one of these folders (see "Config file"), and a glob reads such characters differently from platform to platform.
  Example: `HOME=/Users/josé`: "ssh-secrets-mcp cannot run with the home folder /Users/josé: its path holds 'é', a character outside ASCII, which ssh may expand differently from platform to platform. Use an account whose home folder path holds none of *, ?, [, a backslash or a character outside ASCII, and leave HOME set to it (Operator-Guide.md, "Home folder")."
- **Given** `$HOME` is set and names another folder than the home folder of the Operator's account **When** a harness starts the MCP server **Then** it does not start: it writes one error to stderr naming both folders, and exits with a non-zero status, before it reads the config file or opens a Connection.
  - Otherwise the config file, the default `pass` store and `~` in `Include` paths would be under `$HOME`, while `~/.ssh/config`, `~/.gnupg` and the folders file transfers never touch are under the account's home folder.
  - The two are compared as paths with `.`, `..` and trailing slashes removed, links not followed: **Given** `HOME=/Users/example-user/` **Then** it starts; **Given** `$HOME` is a link to the account's home folder **Then** it does not; **Given** `HOME` is a relative path **Then** it does not.
  - **Given** `HOME` is not set **Then** it starts, and every file is under the account's home folder.
  - **Given** either folder also holds a character the rule above refuses **Then** only that error is written.
  Example: `HOME=/tmp/other`: "ssh-secrets-mcp cannot run with HOME=/tmp/other: the home folder of the Operator's account is /Users/example-user. ssh, pass and the MCP server would read some files under one and some under the other. Leave HOME set to /Users/example-user (Operator-Guide.md, "Home folder")."
- These are the only three problems in the Operator's setup that stop the MCP server from starting. Every other one (a bad config file, an unusable control socket folder) lets it start and fails each tool call. The two cases below also stop it, but they are faults of the MCP server itself.
- **Given** the JSON Schema made from a tool's arguments has a property that is not a schema object, or a `required` that is not a list of names (a bug in the MCP server; no tool has one) **When** a harness starts the MCP server **Then** it does not start either: it exits with a non-zero status and an error on stderr that shows that JSON Schema. It never lists the tool with arguments it has not checked.
- **Given** the askpass helper that ships with the MCP server cannot be read (a broken install) **When** a harness starts the MCP server **Then** it does not start: it exits with a non-zero status and the error on stderr, after the user id and home folder checks.
- Each harness starts its own MCP server process. **Given** two harnesses (or two windows) use the MCP server **Then** each process has its own **Connections** and its own approvals; while both run, neither can use or close the other's Connections.
- **When** the harness exits and the MCP server process ends **Then** all its Connections close. Nothing keeps running in the background.
- **Given** an MCP server process ended without closing its Connections (it was killed with `SIGKILL`, or crashed) **When** an MCP server process next starts **Then** it closes those Connections and removes their sockets. It never closes the Connections of a process that is still running.
  - It closes each one with `ssh -O exit` and no config file (`-F /dev/null`): `~/.ssh/config` is never read, so ssh cannot connect to the Host, whatever `ControlMaster` it sets.
- While it runs, each MCP server process listens on a socket in its subfolder of the control socket folder; a process that starts checks that socket to tell a running process from an ended one. On macOS a running process refuses the check when that socket's listen queue is full, so one refusal is not enough:
  - **Given** the check of another process's subfolder is refused **Then** the MCP server process checks again 100 ms later, 3 checks in all. The subfolder counts as ended only when all 3 are refused. **Given** one of them is answered **Then** it counts as running.
  - **Given** the socket is gone **Then** the subfolder counts as ended at once, without checking again.
  - **Given** any other result (no answer in time, another error) **Then** the subfolder counts as running and is left alone.
- **Given** a clean-up fails (removing a control socket, the askpass helper's temporary folder, or an ended process's subfolder) **Then** the call's result does not change, and the MCP server keeps running; it writes one line to stderr naming the path and the error code.
  Example: "ssh-secrets-mcp: could not remove /var/folders/xy/T/ssh-secrets-mcp-askpass-Ab12Cd: EACCES".
- **Given** the MCP server closes a master (after `ssh_close`, whose earlier check of the control socket passed, after a failed `ssh_connect` or `ssh_connect_root`, after a sudo leak, or when it exits) and the master's control socket exists but cannot be checked **Then** it still sends `ssh -O exit`, the call's result does not change, and it writes one line to stderr naming the path and the error code.
  Example: "ssh-secrets-mcp: could not check /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/ctl-Ij90Kl12Mn34Op56: EACCES".
  - **Given** removing that control socket then fails too **Then** a second line names it, as for any clean-up that fails.
- Known limit: until an MCP server process next starts, or until the 30-minute idle limit (see "Connecting"), the Connections of a killed process stay open.
- No Credential and no Access token is ever written to disk, locally or on a Host.

### Control socket folder

- The control socket folder is `/tmp/ssh-secrets-mcp-<uid>/`, mode `0700`. Each MCP server process keeps its ssh control sockets and its API forward sockets in its own subfolder there, with a random name, mode `0700`.
- **Given** the control socket folder is not a folder owned by the Operator's OS user (for example a symlink, or a folder of another user) **Then** the MCP server does not use it, and every tool call fails, naming the folder.
- From another process's subfolder, an MCP server process can tell whether that process is still running, even after its process ID has been reused (see "Process and lifetime").
- Each MCP server process builds its subfolder under a name starting with `.`, then renames it into place. The socket it listens on (see "Process and lifetime") still answers at its path in the renamed subfolder.
  - **Given** a `.` folder last changed more than 1 minute ago, whose process counts as ended **When** an MCP server process starts **Then** it removes the folder. Such a folder never holds the sockets of a Connection, because a process opens Connections only after its subfolder is renamed into place, so nothing is closed.
  - **Given** a `.` folder last changed 1 minute ago or less, or whose process counts as running **Then** it is left alone: another process may still be building it.
- Socket names cannot be predicted from the Host alias or the **Login user**, and change each time the MCP server starts. Every socket path fits the 104-byte limit on macOS.
- Errors may name a socket's path: its random name keeps it unpredictable before it exists, not secret after it exists (the harness's tools can list the control socket folder, see "Harness setup").

### Config file

- The MCP server reads `~/.config/ssh-secrets-mcp/config.yaml`, and every `ca_file` it names, once, at start. **Given** one of them changes while the MCP server runs **Then** nothing changes until the MCP server restarts.
- The file holds the **Allowlist**, the API profiles, and the optional `pass_store`, `pass_path` and `gpg_path` (see "Reading Credentials"). Only the Operator edits it (see "Harness setup").
- **Given** the file is missing, is not valid YAML, its `hosts:` section is bad, or `pass_store`, `pass_path` or `gpg_path` is set but bad (not absolute, missing, cannot be checked (see "A file or folder that exists but cannot be read"), or for `pass_path` and `gpg_path` not executable) **Then** the MCP server still starts, and every tool call fails with one error naming the file, the field (if any) and the problem, ending "Fix the file and restart the MCP server."
  - Only the first problem found is reported.
    Example: "/Users/example-user/.config/ssh-secrets-mcp/config.yaml: hosts.example-host.sudo: missing. Fix the file and restart the MCP server."
- **Given** the file has a key the MCP server does not know, at the top level or in a Host entry (for example a typo such as `pass_stor`) **Then** that is a bad file, as above; it is never ignored.
- **Given** an Allowlist alias that does not match `^[A-Za-z0-9_][A-Za-z0-9._-]*$` (it starts with `-`, or holds a wildcard, `@` or a space) **Then** the `hosts:` section is bad.
- **Given** the `hosts:` section is good but an API profile is bad (an unknown `auth.type`, a missing or wrong field, a `host` not in the Allowlist, a `ca_file` on an `http` base URL, or a `ca_file` that is empty, written in none of the forms in "Calling a REST API", outside `~/.config/ssh-secrets-mcp/`, missing, unreadable or not a valid PEM certificate) **Then** the SSH tools and the other API profiles work as usual, and every call on that profile fails with an error naming the profile, the field and the problem.
  Example: "API profile 'example-host-2-app' is not usable: /Users/example-user/.config/ssh-secrets-mcp/config.yaml: api.example-host-2-app.auth.name: 'Authorization' is not allowed for type header. Fix the file and restart the MCP server."
- **Given** the `hosts:` section is good but the `api:` section is not a mapping (for example a list) **Then** the SSH tools work as usual, and every API call fails with one error naming the file and the field.
  Example: "/Users/example-user/.config/ssh-secrets-mcp/config.yaml: api: must be a mapping. Fix the file and restart the MCP server."
- **Given** a check of the file, or of an API profile, fails without naming a problem (a bug in the MCP server, not a problem in the file) **Then** the calls fail as for a bad file, or a bad profile, but the error names the file and the field (if any), says it could not be checked, and ends "This is a bug in the MCP server, not a problem in the file: report it." rather than "Fix the file and restart the MCP server." No input is known to cause it.
  Example: "API profile 'example-host-2-app' is not usable: /Users/example-user/.config/ssh-secrets-mcp/config.yaml: api.example-host-2-app.auth: could not be checked. This is a bug in the MCP server, not a problem in the file: report it."
- Allowlist entry: the alias, and whether sudo is allowed on it (`sudo`, required; a missing `sudo` makes the `hosts:` section bad). Example:

  ```yaml
  hosts:
    example-host-2: { sudo: true }
    example-host: { sudo: false }
  ```

- The Allowlist does not hold the address or **Route**. These come from `~/.ssh/config` (through `ssh -G`); see "Connecting".
- Whether a Host's own block sets `User` or `IdentityFile` (see "Connecting") is read from `~/.ssh/config` and the files it includes, following each `Include` as ssh does: globs, paths relative to `~/.ssh`, and an `Include` inside a `Host` block counting only for that block. The MCP server takes the list of included files from ssh itself, from the debug output of `ssh -vvv -G`.
  - **Given** an `Include` names a file that exists, or an accepted glob (see below) matching one, but ssh reports no file for it **Then** the check fails for that Host, saying it cannot tell which files `~/.ssh/config` includes; it never treats the Host as if the file were not there. The glob is expanded as ssh does: `~` is the home folder, and a relative path is in `~/.ssh`.
    Example: `Include conf.d/*.conf`, with `~/.ssh/conf.d/a.conf` present but not in ssh's report: the check fails.
  - `ssh -vvv -G` names the config file it reads (OpenSSH 10.2 prints `debug1: Reading configuration data <file>`). **Given** `~/.ssh/config` has an `Include` line, and ssh's debug output does not name `~/.ssh/config` as read **Then** the check fails for that Host, saying ssh's debug output has changed, so the MCP server cannot know what ssh read. **Given** `~/.ssh/config` has no `Include` line **Then** a missing `Reading configuration data` line changes nothing.
  - **Given** an `Include` argument that the check cannot be sure to expand as ssh does **Then** the check fails for that Host the same way, naming the argument, the reason, and the file and line of the `Include`.
    - It fails whether or not any file matches, and also for an `Include` in a block that does not apply to the alias.
    - A file the check missed would be a file whose `User` or `IdentityFile` it does not see, so it fails rather than guess.
    - Such an argument holds any of: a character class in a bracket set (`[[:alpha:]]`; ssh's classes depend on the locale), a `/` inside a bracket set, a `[` with no closing `]`, a backslash, or a `..` path part.
    Example: `Include conf.d/[[:alpha:]]*.conf` fails the check, with or without a matching file. So does `Include ../shared/config`.
  - ssh's glob differs between platforms: on Linux OpenSSH uses its own copy of OpenBSD's, and on macOS it may use the system's. The check therefore accepts only globs that every glob reads the same way; any other glob fails the check the same way.
    - An accepted glob has its glob characters (`*`, `?`, `[`) in the last part of the path only; holds only ASCII letters, digits, `.`, `_`, `-`, `*`, `?`, and bracket sets listing ASCII letters and digits only (no ranges such as `[a-z]`, no `!` or `^` negation); holds no `**`; does not start its last part with `.`; and does not end with `/`.
    - (A home folder whose path holds such characters stops the MCP server from starting; see "Process and lifetime".)
    Example: `Include conf.d/*.conf` and `Include conf.d/host-[ab]?.conf` are accepted; `Include */config`, `Include conf.d/[a-c].conf`, `Include conf.d/[!a].conf` and `Include conf.d/.*` fail the check.
  - **Given** an accepted glob is matched in a folder that holds a name with a byte outside ASCII (an accented letter, or a name that is not valid UTF-8) **Then** the check fails the same way: ssh may match such names differently.
    Example: `Include conf.d/*.conf` with `~/.ssh/conf.d/café.conf` present fails the check.
  - **Given** an accepted glob matches a folder, or a plain path names one (links followed) **Then** the check fails the same way: ssh may read a folder differently on another platform.
  - OpenSSH 10.2 expands `~`, and a path relative to `~/.ssh`, under `$HOME`; other ssh builds use the home folder of the Operator's account instead. The MCP server runs only when the two are the same folder (see "Process and lifetime").
  - An `Include` argument with `%` tokens, environment variables (`${…}`) or `~user` gets no check of its own: ssh's report covers it while its debug output keeps its format, and the rule above covers a change of format.
- ssh accepts `=` between a keyword and its value, with or without spaces around it. **Given** a `Host`, `Match`, `User` or `IdentityFile` line in that form (`Host=example-host-2`, `User = example-user`, `IdentityFile= ~/.ssh/id_example-host-2`) **Then** the check reads it as the same line written with spaces only.
  Example: `Host=example-host-2` followed by `IdentityFile=~/.ssh/id_example-host-2`: `ssh_hosts` reports example-host-2 as key-only, and `ssh_connect` does not offer a password.
  Example: `Host=example-host-2` followed by `User=example-user`: example-host-2 has an explicit `User`.
- API profile entry: the Host it is reached from, the base URL as seen from that Host, the authentication method, the `pass` entry of its Credential, a list of blocked paths (`deny_paths`, required; `[]` when nothing is blocked, and a missing key makes the profile bad), and for `https` only an optional `ca_file` (see "Calling a REST API"). Example:

  ```yaml
  api:
    example-host-2-app:
      host: example-host-2                # must be in the Allowlist
      base_url: http://localhost:8080
      auth: { type: bearer, entry: example-user/example-host-2/api/example-host-2-app }
      deny_paths: ["/admin/secrets/**"]
  ```

  A profile using the OAuth2 `client_credentials` grant. The token endpoint is a path on the profile's own `base_url`; the client id is not secret and stays in the config file, the client secret is in `pass`:

  ```yaml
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
  ```

  A token endpoint on another Host or URL is not supported until an API needs it.

### Reading Credentials

- Every Credential (SSH password, sudo password, API profile secret) is read from the `pass` store (the only **Secrets store** in version 1) with the `pass` CLI, called by absolute path with a fixed `PATH`: first a private folder of the MCP server (see below), then the folder of `gpg_path`, then the folder of `pass_path` (each if set), then the folders listed below, in their order.
  - Only the first line of the entry is used, without one trailing `\r`.
  - This includes the login password: the askpass helper that ssh runs also reads it with `pass`, not by decrypting with `gpg` itself.
- The `pass` store is `~/.password-store`, or the folder in the optional config key `pass_store` (an absolute path). Everywhere in this spec, "the `pass` store" means that folder.
- `pass` runs with only `HOME`, the fixed `PATH` and `PASSWORD_STORE_DIR` (the `pass` store) in its environment. Nothing else from the harness's environment reaches it, so gpg always uses `~/.gnupg`.
- `pass` has no terminal, so gpg-agent can ask for the gpg passphrase only through a GUI pinentry: `pinentry-mac`, set as `pinentry-program` in `~/.gnupg/gpg-agent.conf`. **Given** gpg-agent uses a terminal pinentry (`pinentry-tty`, `pinentry-curses`) **Then** reading an entry fails at once with an error saying a GUI pinentry is required, rather than waiting for the timeout.
- Finding `pass` and `gpg`:
  - The MCP server takes the first one found in `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, `/bin`, in that order; it never uses the Operator's `PATH`. The optional config keys `pass_path` and `gpg_path` (absolute paths) replace the search.
  - `gpg` is used only by `pass`, which runs it by name from the fixed `PATH`, and prefers any `gpg2` it finds there over `gpg`.
    - The fixed `PATH` therefore starts with a private folder of the MCP server, inside its subfolder of the control socket folder, in which `gpg` and `gpg2` both lead to the chosen `gpg` (`gpg_path`, or else the first one found).
    - Before each read the MCP server deletes anything else in that folder and remakes a link that leads elsewhere: the folder comes first on the fixed `PATH`, so a program left there under the name of a tool that `pass` runs would run instead.
  - **Given** a `gpg2` from another install in a folder on the fixed `PATH` **Then** `pass` still runs the chosen `gpg`.
  - **Given** a file was added to the private folder, or its `gpg2` link was changed, since the last read **When** the MCP server next reads a Credential **Then** the folder again holds only `gpg` and `gpg2`, both leading to the chosen `gpg`, before `pass` runs.
  - **Given** `pass` or `gpg` is not found **Then** every tool that needs a Credential fails, naming the folders searched.
- **Given** an entry whose first line is empty **Then** the call fails with an error naming the entry; nothing is sent.
- The SSH/sudo entry of a Host is any entry in the `pass` store whose name is `<alias>/<login-user>` or ends with `/<alias>/<login-user>` (for example `example-host-2/example-user` or `example-user/example-host-2/example-user`). **Given** two or more such entries **Then** `ssh_connect` and the sudo tools fail with "ambiguous", listing them. A key-only Host does not look up its entry for login (see "Connecting"), so `ssh_connect` to it connects as usual. **Given** none **Then** login uses keys only, and sudo is unavailable.
- **Given** the `pass` store folder does not exist **Then** it holds no entries, as above. **Given** it exists but cannot be read (for example its permissions refuse it, or a folder inside it cannot be read) **Then** every call that looks up a Host's entry fails, naming the `pass` store and the error code ("no error code" when the error has none); it never acts as if the store held no entries.
  Example: "The pass store '/Users/example-user/.password-store' cannot be read (EACCES), so the pass entry of 'example-host-2' as 'example-user' cannot be looked up. The Operator makes it, and every folder in it, readable by this OS user. Nothing was run."
- An API profile names its entry explicitly in the config file.
- Reading an entry times out after 60 s and is cancelled when the tool call is aborted. That time is never counted in a tool's own timeout.

### Tools and default approvals

| Tool | What it does | Default approval |
|---|---|---|
| `ssh_hosts` | Lists the Allowlist: alias, Login user, Route (`address` and `via`), sudo allowed, login method and `login_note`, whether a Connection is open | allow |
| `ssh_connect(host, address, via?)` | Opens a Connection | ask |
| `ssh_connect_root(host, address, via?)` | Opens a Connection with a root Login user | ask |
| `ssh_run(host, command, timeout?)` | Runs a command as the Login user | allow |
| `ssh_run_sudo(host, command, timeout?)` | Runs a command through sudo | ask |
| `ssh_put(host, local_path, remote_path, mode?)` | Uploads one file as the Login user | ask |
| `ssh_get(host, remote_path, local_path, overwrite?)` | Downloads one file as the Login user | ask |
| `ssh_put_sudo(host, local_path, remote_path, mode?, owner?)` | Uploads one file through sudo | ask |
| `ssh_get_sudo(host, remote_path, local_path, overwrite?)` | Downloads one file through sudo | ask |
| `ssh_close(host)` | Closes a Connection | allow |
| `api_get(profile, path)` | `GET` on an API profile | allow |
| `api_write(profile, method, path, body?, content_type?)` | `POST`, `PUT`, `PATCH` or `DELETE` on an API profile | ask |

- The harness decides approvals, not the MCP server. The MCP server does not use MCP elicitation (pi fails tool calls that ask for it). Each risk level therefore has its own tool, so harness permission rules can tell them apart.
- Sudo is approved per call, not once per Connection. In pi, the Operator can allow a tool for the session, except the `_sudo` tools and `ssh_connect_root` (see "Harness setup"). In Claude Code, the shipped `ask` rules prompt on every call: an `allow` rule saved later, in any settings file, does not override them.
- Root access is never approved for more than one call, except a Connection with a root Login user, which the Operator approves as such with `ssh_connect_root` (see "Connecting").
- Tools carry MCP annotations: `readOnlyHint` for `ssh_hosts` and `api_get`; every other tool keeps the MCP default, destructive. They are hints only.
- **Given** no open Connection to the Host a call needs **Then** every tool except `ssh_hosts`, `ssh_connect`, `ssh_connect_root` and `ssh_close` fails and tells the agent to call `ssh_connect` (or `ssh_connect_root`) first; `ssh_close` reports that none is open. No tool other than `ssh_connect` and `ssh_connect_root` ever opens a Connection.
  - Checks that need no Host run before this one, so their errors come first:
    - `ssh_put` and `ssh_put_sudo`: `remote_path`, `mode`, `owner`, `local_path` and the local file (see "Transferring files").
    - `ssh_get` and `ssh_get_sudo`: `remote_path`, `local_path`, and the local file it would write, with `overwrite`.
    - The sudo tools: an Allowlist entry with `sudo: false`.
    - `api_*`: the `api:` section, the API profile (not in the config file, bad, or blocked after a leak) and the path, `deny_paths` included (see "Calling a REST API").
    Example: with no Connection open to example-host-2, `ssh_get` to a `local_path` that exists, without `overwrite`, fails with "The local file /Users/example-user/app.conf exists. Set overwrite: true to replace it. Nothing was downloaded."
- The MCP server's `ssh -O` commands (`ssh -O check` on a Connection that may have vanished, below; `ssh -O exit` when it closes a master of its own, see "Process and lifetime"; `ssh -O forward` when it adds an API forward, see "Calling a REST API") reach only the control socket; they never connect to the Host, whatever `ControlMaster` `~/.ssh/config` sets. They run with `ControlMaster=no`, and with the options that stop any login should one still be tried. They run with `LogLevel=ERROR`, whatever `~/.ssh/config` sets, so ssh always prints its line.
  - **Given** `ControlMaster yes` or `ControlMaster ask` in the Host's block of `~/.ssh/config` **When** `ssh_close` closes the Connection **Then** the master exits, and ssh makes no new connection to the Host.
  - **Given** `ControlMaster yes` or `ControlMaster ask` in the Host's block **When** the first `api_get` call of a profile opens its forward **Then** the forward is added to the master, and ssh makes no new connection to the Host.
  - **Given** `LogLevel QUIET` in the Host's block **When** `ssh -O forward` fails **Then** the call's error still gives ssh's line.
- **Given** the Connection vanished during or before a call **Then** the call fails; ssh does not log in again by any method.
  - **Given** ssh exits with 255 after a call on a Connection, and its control socket exists but cannot be checked **Then** the call fails, saying the command may or may not have run, and the MCP server still counts the Connection as open: it never counts as vanished, because exit 255 can also be the remote command's own status.
    Example: "Cannot tell whether the Connection to 'example-host-2' vanished: ssh exited with 255, and its control socket /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/ctl-Ij90Kl12Mn34Op56 cannot be checked: EACCES. The command may or may not have run." followed by the sentence on what the Operator checks (see "A file or folder that exists but cannot be read").
  - **Given** ssh exits with 255 after a call on a Connection, and its control socket is gone **Then** the Connection vanished.
  - **Given** ssh exits with 255 after a call on a Connection, and its control socket exists and can be checked **Then** the MCP server asks the master with `ssh -O check` on that control socket. It ignores any `Control socket connect` line in the call's output: the remote command's own error output reaches the same stream, so a command could print that line and exit with 255.
    - `ssh -O check` reaches only the control socket, and ssh always prints its line, as for every `ssh -O` command above.
    - ssh's line is its error output without empty lines and without the notice OpenSSH prints when its input is not a terminal. An extra line counts as any other answer.
    - **Given** `ssh -O check` exits with 0 **Then** the Connection is open, and the agent gets only the command's own result: its output, then `[exit 255]`. Nothing is added.
      Example: `ssh_run` on example-host-2 with the command `echo 'Control socket connect(/tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/ctl-Ij90Kl12Mn34Op56): Connection refused' >&2; exit 255` returns that line, then `[exit 255]`, as an error result, and `ssh_hosts` still reports the Connection open.
    - **Given** `ssh -O check` exits with 255, and ssh's line is exactly `Control socket connect(<control socket path>): Connection refused` or `Control socket connect(<control socket path>): No such file or directory` **Then** the Connection vanished: the MCP server forgets it and removes its stale control socket and its forward sockets, and the call fails with the vanished error of its tool.
    - **Given** `ssh -O check` gives any other answer, or none within 10 s **Then** the call fails, saying the command may or may not have run, and the MCP server still counts the Connection as open. The error has no sentence on what to do next.
      Example: "Cannot tell whether the Connection to 'example-host-2' vanished: ssh exited with 255, and ssh -O check on its control socket /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/ctl-Ij90Kl12Mn34Op56 failed: timed out after 10 s. The command may or may not have run."
      In place of `timed out after 10 s`, the error gives ssh's line, without a closing period, when `ssh -O check` answered, or `ssh exited with <n>` (`ssh was stopped by a signal` when it has no exit code) when it printed no line.
  - `ssh_put`, and each of the two steps of `ssh_put_sudo`, have their own vanished error, and their own sentences on what may have run (see "Transferring files").

### Listing Hosts

- **When** `ssh_hosts` is called **Then** it returns one entry per Allowlist alias, with the values `ssh -G` reports: the Login user, `address` as `hostname:port`, and `via` (the `ProxyJump` or `ProxyCommand`, absent when unset or `none`).
- **And** each entry says whether sudo is allowed (from the Allowlist), the login method, and whether a Connection is open.
  - The login method is `key-only` (its own `Host` block sets `IdentityFile`), `keys` (no `pass` entry, so no password is offered and sudo is unavailable) or `keys then password`, as decided in "Connecting" and "Reading Credentials".
  - For `key-only` and `keys`, a `login_note` says why, and what the Operator changes for password login; for `key-only` it names the file that holds the `IdentityFile` line of the Host's own block (`~/.ssh/config`, or a file it includes; see "Config file"), written with `~/` for the home folder (a file outside it by its full path), and every such file when there are several; for `keys` it gives the `pass insert` command for the missing entry.
  Example: example-host-2, its own block in `~/.ssh/conf.d/example-host-2.conf` (included by `~/.ssh/config`) setting `IdentityFile`: `login_method` is `key-only`, and `login_note` is "Its own Host block in ~/.ssh/conf.d/example-host-2.conf sets IdentityFile: password login is off, and its pass entry is never read for login. For password login, take IdentityFile out of that block (an IdentityFile in a Host * block does not turn password login off)."
  Example: example-host-2, its own blocks in `~/.ssh/config` and in `~/.ssh/conf.d/example-host-2.conf`, read by ssh in that order, each setting `IdentityFile`: `login_note` is "Its own Host blocks in ~/.ssh/config and ~/.ssh/conf.d/example-host-2.conf set IdentityFile: password login is off, and its pass entry is never read for login. For password login, take IdentityFile out of those blocks (an IdentityFile in a Host * block does not turn password login off)."
  With three or more files, the list reads `<a>, <b> and <c>`, in both this note and the error of a refused key-only login (see "Connecting").
  Example: example-host-2, Login user example-user, no `pass` entry: `login_method` is `keys`, and `login_note` is "No pass entry named example-host-2/example-user, or ending with /example-host-2/example-user, exists: ssh_connect offers no password, and the sudo tools fail. For password login or sudo, the Operator adds that entry: PASSWORD_STORE_DIR=/Users/example-user/.password-store pass insert example-host-2/example-user."
- **Given** an Allowlist alias that `ssh -G` cannot resolve, or that has no explicit `User` **Then** its entry says so; the other entries are still returned.
  - For an alias that `ssh -G` cannot resolve, the `problem` reads `ssh -G cannot resolve '<alias>': <reason> ('ssh -G <alias>' shows the same error; Operator-Guide.md, "Error messages").` The reason is ssh's own error output, without its debug lines, its version line (such as `OpenSSH_9.9p2, LibreSSL 3.3.6`, which `ssh -vvv` prints first, and macOS's ssh prints before a config error), and the notice OpenSSH prints when its input is not a terminal. It holds no debug line and no `Command failed: …` text.
  - **Given** ssh's error output holds only these lines **Then** the reason names the failure, one text per case:
    - `ssh -G` ran past its time limit of 10 s: `ssh -G timed out after 10 s`
    - a signal stopped it: `ssh -G was stopped by <SIGNAL>`
    - it exited with a non-zero code: `ssh -G exited with code <n> and gave no reason`
    Example: ssh prints only its version and `debug1:` lines, then exits with code 255: the `problem` of example-host-2 is "ssh -G cannot resolve 'example-host-2': ssh -G exited with code 255 and gave no reason ('ssh -G example-host-2' shows the same error; Operator-Guide.md, "Error messages")."
  - **Given** ssh's error output holds only these lines, and `ssh -G` did not start or printed more than 1 MiB on its output or its error output **Then** the reason is Node's error message, which holds no output of ssh.
    Example: `/usr/bin/ssh` is missing: the reason is `spawn /usr/bin/ssh ENOENT`.
- **Given** two or more matching `pass` entries (see "Reading Credentials") **Then** that Host's entry in the result says "ambiguous" and lists them.
- **Given** the `pass` store cannot be read (see "Reading Credentials") **Then** each entry it affects says so in its `problem`, naming the `pass` store and the error code, and gives the login method, with its `login_note`, only for a key-only Host; the other entries are still returned.
- **Given** the MCP server counts a Connection to the Host as open and its control socket exists but cannot be checked **Then** its entry says the Connection is open, and its `problem` names the control socket and the error code, as the error of a call on that Connection does (see "A file or folder that exists but cannot be read"). That text comes after any other problem of the entry; the other entries are still returned.
- No Credential is read: whether a `pass` entry exists is checked without decrypting it.

### Connecting

The approval prompt is drawn by the harness and shows only the tool name and arguments. The agent therefore must state the Route (`address` and `via`), so the Operator sees it, and the MCP server checks it. For the same reason a Connection with a root Login user has its own tool, `ssh_connect_root`.

- A root Login user is one named `root`, or one whose user id is 0. The MCP server checks the name from `ssh -G` before connecting, and runs `id -u` right after login.
- **Given** a root Login user **Then** `ssh_connect` fails and tells the agent to use `ssh_connect_root`: without connecting when the name is `root`, otherwise by closing the new Connection at once, before any other call can use it. **Given** a Login user that is not root **Then** `ssh_connect_root` fails the same way.
- Known limit: on a Connection with a root Login user, `ssh_run` runs as root without a prompt, and in pi the Operator can allow `ssh_put` and `ssh_get` for the session.
- Every rule below applies to both tools; in them, "`ssh_connect`" means either.
- **Given** `host` is not in the Allowlist **Then** `ssh_connect` fails with "'<host>' is not in the Allowlist", without connecting.
- **Given** `~/.ssh/config` sets no `User` for the alias **Then** it fails and says so. It never falls back to the local username.
- **Given** `address` differs from `hostname:port` of `ssh -G`, or `via` differs from its `ProxyJump`/`ProxyCommand` (including one given and the other absent) **Then** it fails, naming both values, without connecting.
  Example: config `HostName 192.0.2.10`, call `ssh_connect(host: "example-host-2", address: "192.0.2.10:22")` connects; `address: "192.0.2.11:22"` fails.
- **Given** the values match **Then** the MCP server opens one master connection for that Host and Login user. Login, password delivery and host key rules:
  - Key-only Host (its own `Host` block sets `IdentityFile`): password and keyboard-interactive login are off; `pass` is not read for login.
  - Other Hosts: keys first; the entry is read only if the Host asks for a password; one password attempt.
  - **Given** a Host that is not key-only and a `pass` store that cannot be read (see "Reading Credentials") **Then** `ssh_connect` fails, naming the `pass` store and the error code, without connecting; it never logs in with keys only instead. A key-only Host does not look up its entry, so it connects as usual.
  - **Given** a Host that is not key-only and the askpass helper cannot be written to a temporary folder **Then** `ssh_connect` fails without connecting, naming the error code.
    Example: "Could not write the askpass helper to a temporary folder: ENOSPC. Nothing was opened."
  - The password is answered only for a prompt on one line that starts with `<login-user>@<hostname>'s ` or `(<login-user>@<hostname>) `, exactly, followed by `password:` in any letter case and then only spaces or tabs. A bare `password:`, in any letter case and followed only by spaces or tabs, is answered only without a proxy. Key passphrases, OTP, host-key and new-password prompts get no answer.
    Example: `example-user@example-host-2's password:`, `(example-user@example-host-2) Password: ` and `example-user@example-host-2's PASSWORD:` are answered, and `Password: ` too without a proxy; `(other-user@example-host-2) Password:` and `Enter passphrase for key '/Users/example-user/.ssh/id_ed25519':` are not.
  - Unknown or changed host keys make `ssh_connect` fail. The Operator accepts a new key by running `ssh <alias>` once by hand.
  - No agent forwarding, no X11, no `LocalCommand`, no `RemoteCommand`, and no port forwards from `~/.ssh/config`. A call through the master can never start a login of its own (see "Tools and default approvals").
- **Given** the login succeeded **When** the control socket of the new Connection exists but cannot be checked **Then** `ssh_connect` fails, the MCP server does not count the Connection as open, and it sends the new master `ssh -O exit`. The error says the login succeeded, and names the control socket and the error code.
  Example: "Login to 'example-host-2' as 'example-user' succeeded, but the control socket /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/ctl-Ij90Kl12Mn34Op56 of the new Connection cannot be checked: EACCES. Not connected: the MCP server sent the new master ssh -O exit." followed by the sentence on what the Operator checks (see "A file or folder that exists but cannot be read").
- **Given** a Connection to the Host is already open **Then** `ssh_connect` fails and opens nothing, whatever the Login user of the open Connection (root or not), and whatever the call's `address` and `via`, even when they match the open Connection. The error names the open Connection's Login user and Route, and the open Connection stays open and usable.
  Example: "REFUSED: a Connection to 'example-host-2' is already open (Login user example-user, address 192.0.2.10:22). Only one Connection per Host: use it, or close it with ssh_close first. Nothing was opened."
- **Given** a Connection to the Host is being opened by another call **Then** the call fails with "REFUSED: a Connection … is being opened".
- **Given** two `ssh_connect` calls for one Host run at the same time **Then** at most one opens a Connection, also when one waits on the check of an earlier Connection's control socket; the other fails with "REFUSED: … already open" or "REFUSED: … being opened".
- **Given** the login fails **Then** the error says why (timed out, key-only and key refused, no entry so no password offered), without any Credential.
- **Given** a key-only Host **When** the login fails because the Host refused the key **Then** the error names the file that holds the `IdentityFile` line of the Host's own block, as the `login_note` of `ssh_hosts` does (see "Listing Hosts"): written with `~/` for the home folder, a file outside it by its full path, and every such file when there are several.
  Example: example-host-2, its own block in `~/.ssh/conf.d/example-host-2.conf` (included by `~/.ssh/config`) setting `IdentityFile`: "'example-host-2' is key-only (its Host block in ~/.ssh/conf.d/example-host-2.conf sets IdentityFile): password login is off, and the key was refused. The Operator checks that the Host accepts that key for 'example-user'."
  Example: the same, with its own blocks in `~/.ssh/config` and in `~/.ssh/conf.d/example-host-2.conf`: "'example-host-2' is key-only (its Host blocks in ~/.ssh/config and ~/.ssh/conf.d/example-host-2.conf set IdentityFile): password login is off, and the key was refused. The Operator checks that the Host accepts that key for 'example-user'."
- No text that can come from the Host reaches the agent. The MCP server does not hold the login password (the askpass helper reads it), so it cannot search for it as "Withheld output" does; a Host that received the password could otherwise print it back, disguised or not.
  - The login runs with ssh's `LogLevel=ERROR`, so ssh does not print what the Host sends at lower levels: login banners, keyboard-interactive instructions, and the Host's reasons for disconnecting.
  - Of ssh's own error output, only whole lines matching one of ssh's known error messages, listed here, are returned. ssh may put `ssh: connect to host <host> port <port>: ` before the connection errors.
    - `Permission denied (…)` (only when every listed name is an SSH authentication method)
    - `Host key verification failed.`
    - `No <key type> host key is known for <host> and you have requested strict checking.` (a known SSH key type)
    - `Connection refused`
    - `Connection timed out`
    - `Operation timed out`
    - `Connection timed out during banner exchange`
    - `Connection to <host> port <port> timed out`
    - `Connection reset by <host> port <port>`
    - `Could not resolve hostname …`
    - `No route to host`
    - `Network is unreachable`
    - `Connection closed by <host> port <port>`
    - `kex_exchange_identification: Connection closed by remote host`
    - `kex_exchange_identification: read: Connection reset by peer`
    - `Connection reset by peer` (which line ssh prints depends on when the reset arrives: during the TCP connection it is `Connection reset by peer`, which macOS's ssh usually prints, and after it the `kex_exchange_identification` line, which Linux's ssh usually prints)
    - `Bad owner or permissions on <local path>`
  - Their variable parts are checked against what is known, not only their shape: a user name must be the Login user; a host must be the alias, the `HostName` that `ssh -G` reports, or a jump host from `via` (or ssh's literal `UNKNOWN`, which it prints for a proxied connection); a port must be a number from 0 to 65535; a local path must exist, and a path that cannot be checked counts as not known, so its line is not shown and is counted with the other lines. A Host could otherwise send a banner line in the shape of an allowed one.
  - **Given** ssh printed other lines **Then** the error says how many, that they are not shown because they can come from the Host, and that the Operator sees them by running `ssh <alias>` by hand. Example: a line in an allowed shape but naming an unknown host.
  - The output of `id -u` is never returned. **Given** it fails or prints no number **Then** the error gives only its exit status.
- Timeout: ssh's `ConnectTimeout` is 10 s (reaching the Host, the handshake and the key exchange), and the whole `ssh_connect` call is capped at 11 s, not counting the time spent reading the entry (see "Reading Credentials").
  - The cap is 1 s longer so that ssh gives up first and its own line is shown.
  - **Given** a Host that never answers **Then** the error reads `timed out after 10 s.` followed by ssh's line (for example `Connection timed out during banner exchange`).
  - **Given** the cap runs out first (for example a slow `Match exec`) **Then** the error reads `timed out after 11 s.`
- A Connection closes after 30 minutes idle, on `ssh_close`, and when the MCP server exits.
- Known limit: **Given** a Connection's ssh master process alone was killed **Then** `ssh_hosts` reports the Connection open until the next call on that Host finds it gone. Checking sooner would mean contacting the master, which restarts its idle time.

### Running commands

- Without an open Connection, the rule in "Tools and default approvals" applies.
- **Given** a command starting with `-` **Then** it is the remote command, never an ssh option.
- Result: combined stdout and stderr, then `[exit N]`. A non-zero exit or a timeout is an error result.
- Timeout: `timeout` is in seconds, 60 by default, up to 120. **Given** a value above 120, or one that is not a positive whole number, **Then** the call fails without running, naming the allowed range. On timeout the local client is killed; the remote process may keep running. Longer jobs are started in the background (for example with `nohup … &`) and checked on later.
- Output: the agent gets the last 2000 lines or the last 50 KB, whichever is smaller; the MCP server keeps at most the last 1 MB in memory. A cut never splits a character. Truncation is stated at the start of the result.
  - **Given** the limit on output kept in memory is below 0 (a bug in the MCP server: every such limit is the fixed 1 MB) **Then** none of the output is kept and the result states that it was truncated; the call does not crash.
- **Given** macOS's own `ssh` cannot hand its stdin, stdout and stderr to the master of the Connection, and prints `mux_client_request_session: send fds failed` (it does for commands of some sizes around 8 KB) **Then** the master started no session, so nothing ran on the Host, and the MCP server runs the command once more, with 256 spaces in front of it. The spaces change its size, not what the Host's shell runs. This holds for every command the MCP server runs on a Host through a Connection: `ssh_run`, `ssh_run_sudo`, the transfer tools, and `id -u` after login (see "Connecting"). No other failure is run again.

### Running commands with sudo

- Without an open Connection, the rule in "Tools and default approvals" applies.
- Result, timeout and output limits as for `ssh_run`.
- **Given** the Host's Allowlist entry has `sudo: false` **Then** `ssh_run_sudo` (and the `_sudo` transfer tools) fail without running.
- **Given** no `pass` entry for the Login user **Then** they fail with "no pass entry", without running.
- **Given** the `pass` store cannot be read (see "Reading Credentials") **Then** they fail, naming the `pass` store and the error code, without running; never with "no pass entry".
- **Then** the command runs as `exec /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/sudo -S -k -p '' -- /bin/sh -c 'exec </dev/null; <command>'`, with the password on stdin. The command itself cannot read the password, also under `NOPASSWD`.
  - **And** the write step of `ssh_put_sudo` runs that command, without its leading `exec`, inside `exec /bin/sh -c '<that command>; s=$?; rm -rf -- "${TMPDIR:-/tmp}"/ssh-secrets-mcp-up-<id>; exit $s'`: when sudo ends, also after the Connection vanished, the Login user's `/bin/sh` removes the upload folder of that call, and exits with sudo's exit status (see "Transferring files"). After a timeout or abort, undoing stops that `/bin/sh` too, so it does not remove the folder; the MCP server still removes it after both steps. The outer `exec` and the absolute paths stay, so the Login user's shell files still do not get the password: a non-interactive `/bin/sh` reads no shell files.
- **Given** the output of `ssh_run_sudo`, the output of `ssh_put_sudo`, or sudo's error output in `ssh_get_sudo` contains the sudo password used in that call **Then** the output is withheld (see "Withheld output"), the Connection is closed, and the error starts with a marker in capitals, so the Operator, who has just approved the call, sees it in the tool result. The MCP server alerts the Operator only there: no notification from the harness, no system notification.
  Example: "SUDO PASSWORD EXPOSED: the output of sudo on 'example-host-2' contained the sudo password used in this call, so something on the Host may have captured it. Output withheld, and the Connection to 'example-host-2' was closed. The Operator checks the Login user's shell files on 'example-host-2' before approving sudo there again (Operator-Guide.md, "Sudo password exposed")."
  - **And** this holds whatever ssh's exit status, and also when the control socket of the Connection cannot be checked: the error starts with the marker, and the Connection is closed.
- **Given** the file `ssh_get_sudo` downloads contains the sudo password used in that call, and sudo's error output does not **Then** nothing is written locally, the Connection stays open, and the call fails: the file only holds the password, and nothing shows that the Host captured it. **Given** both contain it **Then** the rule above applies.
  Example: "Output withheld: example-host-2:/etc/app/secret.conf contains the sudo password used in this call. The local file was not changed; the Connection to 'example-host-2' stays open."
- Known limit: a Misled agent that changed the Login user's shell files with `ssh_run` can make approving sudo reveal the password. `NOPASSWD`, or a password used only on that Host, is the real fix.

### Transferring files

- Without an open Connection, the rule in "Tools and default approvals" applies.
- Single regular files only; directories, symlinks, FIFOs and devices are refused. The error for a directory suggests `ssh_run` with `tar`.
- **Given** the local file of `ssh_put` or `ssh_put_sudo` has more than one hard link **Then** the call fails without uploading: another name of the same file may be inside one of the places listed below, and no check of the path can see that. The error suggests copying it to a new file first.
  Example: after `ln ~/.ssh/id_ed25519 ./notes.txt`, `ssh_put(local_path: "notes.txt", …)` is refused.
- Remote paths must be absolute.
  - Local paths must resolve (symlinks followed) inside the working directory: the folder the harness started the MCP server in (MCP roots are not used), and never inside the `pass` store, `~/.ssh`, `~/.gnupg`, the control socket folder, `~/.config/ssh-secrets-mcp/`, `/opt/homebrew`, `/usr/local`, or the folders of `pass_path` and `gpg_path` if set.
  - A local path also never contains a `.claude` or `.pi` folder, never names a file called `.mcp.json`, and is never `~/.claude.json`: a downloaded file there could change the harness's approvals or add an MCP server.
  - The MCP server enforces all of this itself: it writes downloaded files from its own process, which the harness's protections (see "Harness setup") do not cover.
- Size limit 100 MB (104,857,600 bytes; a file of exactly that size is allowed) in both directions.
- Transfers need a Linux Host with GNU coreutils (`sha256sum`, `readlink -f`, `stat -c`; for `ssh_put_sudo`, `chroot --userspec` at `/usr/sbin/chroot`) and a readable `/proc`. Known limit: on another Host they fail.
  Example: a Host whose `stat` takes neither `-c` (GNU) nor `-f` (BSD): `ssh_put` fails before writing, with "ssh_put to example-host-2:/srv/app.conf failed: Cannot read the owner, group and mode of files on the Host: its stat takes neither -c (GNU) nor -f (BSD). /srv/app.conf was not changed."
- Timeout: 120 s. On timeout, or when the tool call is aborted, `ssh_put` and `ssh_put_sudo` restore the backup or remove a new file, as on a failed write; `ssh_get` and `ssh_get_sudo` leave the local file unchanged.
  - **Given** a timeout or abort of `ssh_put` or `ssh_put_sudo` **When** undoing runs after the Host's script deleted its temporary backup **Then** the file is not restored from it, stays as the script wrote and checked it, and the error does not name the deleted backup. The script marks the temporary backup as gone before it deletes it, and undoing restores the file only from a backup that exists.
  - **Given** a timeout or abort **When** undoing runs after the script printed its last line **Then** it undoes nothing, and the error says "The remote step had already ended, so there was nothing to undo; check <path>."
  - **Given** a timeout or abort **When** undoing finds the recorded backup gone, and the script had not printed its last line **Then** the file is not touched, and the error says "Not restored: the backup <backup> is gone; check <path>."
  - **Given** a timeout or abort before the write of the file started **Then** undoing restores nothing: the error says "<path> was not changed.", and a finished first backup stays in the Connection's folder as its first backup.
  - **Given** a timeout or abort of `ssh_put` or `ssh_put_sudo` **When** undoing runs **Then** it first stops every process of the Host's script. The script records its process group when it starts. Undoing sends `SIGKILL` to that whole group, then waits up to 5 s for the group to end. Through sudo, the group also holds sudo and the Login user's `/bin/sh` that started it, and they stop too.
    - The script also records the start time of the group's leader. Undoing sends `SIGKILL` only when the leader still runs with that start time, so a process group number that the Host gave out again is never killed. **Given** the leader has ended and the group is empty **Then** undoing undoes as usual.
    - The script creates its private work folder and records its process group as its first step, before the checks of the remote path, so undoing can stop it at any point. Known limit: a stall before root's script starts (inside sudo) is not stopped. The upload step of `ssh_put_sudo` is not covered: it runs as the Login user, and its `cat` ends by itself when the ssh client ends.
      - So "Cannot create the private temporary folder <work folder> on the Host." and the `/proc` error below come before the error on `stat`, and before every refusal of the remote path. The texts of those refusals do not change, and the script still removes its work folder after them. Through sudo, the `SUDO_UID`/`SUDO_GID` and `/usr/sbin/chroot` errors still come after the checks of the remote path.
      - **Given** the script cannot write the record into its work folder **Then** it fails before any write with "<tool> to <host>:<path> failed: Cannot write to the private temporary folder <work folder> on the Host; <path> was not changed."
      - **Given** the work folder holds no record (the script stopped before it wrote one) **Then** undoing signals no process, and undoes as usual. The script writes the whole record at once, so undoing never reads half of one.
    - **Given** the group still runs 5 s after the `SIGKILL`, or the recorded process group is not a number of 2 or more, or the leader has ended and the group is not empty **Then** undoing does not undo: it does not restore the file, does not remove a new file, and keeps the temporary backup. It removes only its own work folder. Undoing never sends a signal to `-1` or `0`. The error reads "<tool> to <host>:<path> timed out after 120 s. <Not undone text> <path> may be unchanged, fully written (SHA-256 <sha256>), or partly written. If it existed before, its old content is in the backup <root>/<stamp><path> or <root>/<stamp>-temporary-<id><path>." The MCP server builds every path in it, never from what the Host printed. The Not undone text names the case:
      - the group still runs 5 s after the `SIGKILL`: "Not undone: a process of the write on the Host still ran 5 s after undoing killed it, so it could still change <path>."
      - the record is not a process group of 2 or more: "Not undone: the record of the write's process group on the Host is damaged, so undoing could not stop the write, and it could still change <path>."
      - the leader has ended and the group is not empty: "Not undone: the process that started the write on the Host ended while other processes of the write still run, so they could still change <path>."
      - Undoing tells the MCP server the case only on the last line of its output, so a line the Login user's shell files print cannot fake it.
    - **Given** the tool call was aborted, and undoing does not undo **Then** the MCP server writes one line to stderr, as for a failed clean-up (see "Process and lifetime"): "ssh-secrets-mcp: <tool> to <host>:<path> was aborted. <Not undone text> <path> may be unchanged, … If it existed before, …". Every other text of undoing after an abort is dropped, as the call returns no result.
  - **Given** the Host's script cannot read its process group from `/proc` **Then** it fails before any write with "<tool> to <host>:<path> failed: Cannot read the process group of the script on the Host from /proc, which <tool> needs to stop the script after a timeout; <path> was not changed." The same error covers a start time of the group's leader that cannot be read, and a process group below 2.
- `ssh_put` and `ssh_put_sudo`: upload to a private temporary file on the Host, back up an existing file (see the backup rules below), overwrite it in place (same inode, owner, mode), and check the SHA-256. On a failed write or checksum mismatch they restore the file from its backup, or remove a new file. A missing remote folder is not created.
- The Host's script that writes the file (all of `ssh_put`; the write step of `ssh_put_sudo`) ignores SIGPIPE. It exits on SIGHUP, SIGINT and SIGTERM, and when it cannot print a line of output, as after the Connection vanished.
  - **Given** the script exits before it has printed its last line, the SHA-256 of the written file **Then** on its way out it does what undoing after a timeout does: it restores the file from its backup, or removes a new file; it deletes the temporary backup; and it removes its private work folder.
    - It restores the file only once the write of the file has started. Before that, the file is unchanged, and the script only deletes the temporary backup and removes its work folder.
    - **Given** the script has printed its last line **Then** it undoes nothing, and then deletes the temporary backup.
    - **Given** the script failed with an error of its own (it rolled back a failed write, or refused the call) **Then** it undoes nothing more, and only removes its work folder.
  - **Given** the script gets SIGTERM during the write, and the Connection stays open **Then** the file is restored from its backup, or a new file is removed, and the call fails with what undoing did. The error does not name the signal.
    Example: "ssh_put_sudo to example-host-2:/srv/app.conf failed: Restored /srv/app.conf from the backup /var/backups/ssh-secrets-mcp/<YYYY>-<MM>-<DD>T09-30-05-123Z/srv/app.conf."
  - Known limit: the script sees that the Connection vanished only when it next prints a line, at the latest once the file is written and checked; until then it keeps writing. A Connection lost without the Host seeing it (no TCP close), or a script killed with SIGKILL, leaves the file and the copies on the Host as they are.
  - The MCP server does not undo a write later: after the Connection vanished, the next `ssh_connect` does not restore the file.
- **Given** the Connection vanishes during `ssh_put`, or during the write step of `ssh_put_sudo` **Then** the call fails with "The Connection to '<host>' vanished while <path> was being written, and ssh did not log in again. <path> may be unchanged, fully written (SHA-256 <sha256>), or partly written. If it existed before, its old content is in the backup <root>/<stamp><path> or <root>/<stamp>-temporary-<id><path>. Call ssh_connect to open a new Connection."
  - `<sha256>` is the SHA-256 of the local file. `<root>` is the call's backup folder (see the backup rules below), `<stamp>` the time the Connection opened, and `<id>` the call's own random part, the `<random>` of its temporary backup. The MCP server builds every part of these paths itself, never from a path the Host printed. For `ssh_put`, `<root>` is shown as `~/.ssh-secrets-mcp-backups`: the MCP server does not know the Login user's home folder.
  Example: "The Connection to 'example-host-2' vanished while /srv/app.conf was being written, and ssh did not log in again. /srv/app.conf may be unchanged, fully written (SHA-256 <sha256>), or partly written. If it existed before, its old content is in the backup ~/.ssh-secrets-mcp-backups/<YYYY>-<MM>-<DD>T09-30-05-123Z/srv/app.conf or ~/.ssh-secrets-mcp-backups/<YYYY>-<MM>-<DD>T09-30-05-123Z-temporary-<id>/srv/app.conf. Call ssh_connect to open a new Connection."
  - **Given** ssh exits with 255 after the write, and the MCP server cannot tell whether the Connection vanished (see "Tools and default approvals") **Then** the error's sentence "The command may or may not have run." becomes the two sentences "<path> may be unchanged, …" and "If it existed before, …" above, placed before the sentence on what the Operator checks when the error has one.
  - **Then** this error, and the "Cannot tell" error above, end with the copy that the script may leave on the Host, on its own line:
    - `ssh_put`: "A copy of the file may be left on the Host, in a folder only the Login user and root can read. Remove it with ssh_run: rm -rf -- "${TMPDIR:-/tmp}"/ssh-secrets-mcp-put-<id>"
    - `ssh_put_sudo`: "A copy of the file may be left on the Host, in a folder only root can read. Remove it with ssh_run_sudo: rm -rf -- /tmp/ssh-secrets-mcp-put-<id>", then the sentence on the upload folder (below), when removing that folder did not work.
    - The folder each sentence names is the one the script creates: `ssh_put` runs it as the Login user, with the Login user's `TMPDIR`; through sudo, root's script always uses `/tmp`, whatever `TMPDIR` sudo sets.
  - `ssh_get` and `ssh_get_sudo` keep "The Connection to '<host>' vanished during the transfer, and ssh did not log in again. Call ssh_connect to open a new Connection.", the vanished error of every transfer.
- `ssh_put_sudo` works in two steps. First, as the Login user, it uploads the file to a private temporary folder on the Host, `"${TMPDIR:-/tmp}"/ssh-secrets-mcp-up-<id>`. Then, through sudo, it writes the file to the remote path. After both steps, also when the call failed or was aborted, it removes that folder as the Login user, through the same Connection.
  - The MCP server takes the folder from the last line `upload <folder>` that the upload step prints. **Given** that folder's name is not `ssh-secrets-mcp-up-<id>`, the name of the call's own folder **Then** the write step does not run, and the call fails with "ssh_put_sudo to <host>:<path> failed: The upload step named a folder other than this call's ssh-secrets-mcp-up-<id>, so something in the Login user's shell files on '<host>' may print lines of its own. sudo did not run; <path> was not changed. The Operator checks the Login user's shell files on '<host>' (Operator-Guide.md, "Sudo password exposed", step 1)." The error never repeats the line the Host printed.
    Example: a line in the Login user's `~/.bashrc` prints `upload /etc`: "ssh_put_sudo to example-host-2:/srv/app.conf failed: The upload step named a folder other than this call's ssh-secrets-mcp-up-<id>, so something in the Login user's shell files on 'example-host-2' may print lines of its own. sudo did not run; /srv/app.conf was not changed. The Operator checks the Login user's shell files on 'example-host-2' (Operator-Guide.md, "Sudo password exposed", step 1)."
    - **And** the MCP server still removes the call's own upload folder, and the sentence "A copy of the file may be left on the Host, …" follows on its own line when that removal did not work.
    - The name is checked only when the upload step succeeded and printed an `upload /…` line. An upload step that failed keeps its own error.
  - The write step reads `<folder>/data` as the Login user, never as root: `/usr/sbin/chroot --userspec="$SUDO_UID:$SUDO_GID" / dd … iflag=nonblock`. Root keeps at most the size of the local file. The Login user controls the folder, its parent folders and every line the upload step prints. So a symlink, a named pipe (FIFO) or a device there opens only what the Login user can open. It never stalls the read, and it never fills the Host's `/tmp`.
    Example: a line in the Login user's `~/.bashrc` replaces `data` with a symlink to `/etc/shadow`. The read is refused (Permission denied), and the call fails with the SHA-256 mismatch error: /srv/app.conf was not changed.
    - `dd` is found through sudo's `PATH`, as its folder differs between Hosts.
    - A read that fails or is cut ends in the SHA-256 mismatch error, with `dd`'s own line before it. "The upload to /tmp/ssh-secrets-mcp-put-<id> failed; <path> was not changed." comes only when root cannot write its copy into its work folder, for example when `/tmp` is full.
  - **Given** sudo sets no numeric `SUDO_UID` and `SUDO_GID`, or the Host has no `/usr/sbin/chroot` **Then** the write step fails without reading, after the checks of the remote path, with "Cannot tell which user ran sudo on the Host (SUDO_UID or SUDO_GID is not set), and ssh_put_sudo reads the upload as that user; <path> was not changed." or "The Host has no /usr/sbin/chroot (GNU coreutils), which ssh_put_sudo needs to read the upload as the Login user; <path> was not changed."
  - **Given** the Connection vanishes during the upload step **Then** the call fails with "The Connection to '<host>' vanished during the upload to a temporary folder, before <path> was written: <path> was not changed, and ssh did not log in again. Call ssh_connect to open a new Connection."
    Example: "The Connection to 'example-host-2' vanished during the upload to a temporary folder, before /srv/app.conf was written: /srv/app.conf was not changed, and ssh did not log in again. Call ssh_connect to open a new Connection."
  - **Given** ssh exits with 255 after the upload step, and the MCP server cannot tell whether the Connection vanished (see "Tools and default approvals") **Then** the error's sentence "The command may or may not have run." becomes "The upload to a temporary folder may or may not have run; <path> was not changed.", placed before the sentence on what the Operator checks when the error has one.
    Example: "Cannot tell whether the Connection to 'example-host-2' vanished: ssh exited with 255, and ssh -O check on its control socket /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/ctl-Ij90Kl12Mn34Op56 failed: timed out after 10 s. The upload to a temporary folder may or may not have run; /srv/app.conf was not changed."
  - **Given** the Connection vanishes during the write step **Then** the call fails with the error above, "The Connection to '<host>' vanished while <path> was being written, …".
  - When sudo ends after the write step, also after the Connection vanished, the Login user's `/bin/sh` removes the folder of the upload step (see "Running commands with sudo"). The MCP server still removes it after both steps. After a timeout or abort, undoing stops that `/bin/sh` too, so it does not remove the folder; the MCP server still removes it after both steps.
  - **Given** removing the folder of the upload step did not work (the Connection vanished, `rm` failed, or `rm` timed out) **Then** the result or the error adds "A copy of the file may be left on the Host, in a folder only the Login user and root can read. Remove it with ssh_run: rm -rf -- "${TMPDIR:-/tmp}"/ssh-secrets-mcp-up-<id>", naming the folder of that call.
    - **And** this holds after a successful write too, for a Connection that vanished during the upload step or the write step, and for the "SUDO PASSWORD EXPOSED" error (see "Running commands with sudo").
    - **And** the sentences on copies left on the Host come last, each on its own line, this one last of all: after "Call ssh_connect to open a new Connection.", after the sentence on what the Operator checks, and as the last lines of a successful result. Each ends with a command, so text after it on its line would read as part of the command.
  - **Given** the upload step ends before it gives the MCP server the folder's name (the Connection vanished, or the call timed out or was aborted), or the uploaded file's SHA-256 differs from the local file's **Then** the Host's script removes the folder itself, when sshd ends the session.
    - **Given** the SHA-256 differs and the Connection is still open **Then** the call fails with "ssh_put_sudo to <host>:<path> failed: The upload to <folder> arrived incomplete or changed (SHA-256 mismatch). <path> was not changed."
      Example: "ssh_put_sudo to example-host-2:/srv/app.conf failed: The upload to /tmp/ssh-secrets-mcp-up-<id> arrived incomplete or changed (SHA-256 mismatch). /srv/app.conf was not changed."
    - The sentence "A copy of the file may be left on the Host, …" stays: the MCP server cannot see that removal, nor the one by the Login user's `/bin/sh` after the write step.
    - Known limit: a Connection lost without the Host seeing it (no TCP close) keeps the folder until sshd ends the session after its own timeout.
    - Known limit: a Connection that vanishes between the two steps leaves the folder with a full copy of the file.
- Backups: `<root>` is `~/.ssh-secrets-mcp-backups` for `ssh_put` and `/var/backups/ssh-secrets-mcp` for `ssh_put_sudo`.
  - `ssh_connect` reads the time once, when the Connection opens, and keeps it with the Connection. Every `ssh_put` and `ssh_put_sudo` on that Connection backs up into `<root>/<the time the Connection opened>/<remote path>`, owner, group and mode kept. The time is in UTC, to the millisecond, with `-` in place of `:` and `.`.
    Example: a Connection to example-host-2 opened at 09:30:05.123 UTC on some day `<YYYY>-<MM>-<DD>`. Eleven minutes later, `ssh_put` to `/srv/app.conf` backs the file up to `~/.ssh-secrets-mcp-backups/<YYYY>-<MM>-<DD>T09-30-05-123Z/srv/app.conf`.
  - **Given** an open Connection **When** `ssh_put` or `ssh_put_sudo` first changes an existing file on it **Then** the file is backed up into the Connection's folder, the backup is kept, and the result reads "Backup of the old file: <path>. The file kept its owner <user>, group <group>, mode <mode>."
  - **Given** a first upload of a file on a Connection that ended before it backed the file up (it was refused, or timed out during the upload) **Then** the file counts as not changed: the next upload of it makes the first backup.
  - **Given** an upload created a file and then failed, removing the new file **Then** the file counts as not created by this Connection: when it exists at the next upload, that upload makes the first backup.
  - **Given** `ssh_put` or `ssh_put_sudo` already made the first backup of a file on this Connection, also in a call that then failed and restored the file from it, or created the file in a call that succeeded **When** either tool uploads it again **Then** only the first backup is kept: it shows the file as it was before this Connection first changed it, and it stays where that upload put it, also when the other tool made it.
    Example: two uploads of `/srv/app.conf` on one Connection. The Connection's folder holds `/srv/app.conf` as it was before the first upload, and nothing else.
    - **And** the upload makes a temporary backup instead, at `<root>/<the time the Connection opened>-temporary-<random>/<remote path>`, used only to restore the file, and deletes it when the call succeeds.
    - **And** the result names the first backup: "The backup from before this Connection first changed the file stays in <path>. The file kept its owner <user>, group <group>, mode <mode>."
    - **Given** this Connection created the file **Then** it has no first backup, and the result reads "No backup: this Connection created the file. The file kept its owner <user>, group <group>, mode <mode>."
  - A backup in the Connection's folder is never replaced. **Given** a backup of the file is already there (an aborted upload made it) **Then** it counts as the first backup.
    - **Given** something other than a regular file is at the path of the first backup (a folder, or a symlink, also one that points nowhere) **Then** the call fails without writing: "The backup to <path> failed: it exists and is not a regular file; <remote path> was not changed."
    - Known limit: the MCP server does not record an aborted upload. **Given** an aborted upload of `ssh_put` or `ssh_put_sudo` kept a backup of the file **When** the other tool then uploads the file on that Connection **Then** it looks for the first backup only in its own `<root>`, and keeps a second backup there.
  - **Given** an upload of a remote path runs on a Connection **When** `ssh_put` or `ssh_put_sudo` uploads the same remote path, as given, on that Connection **Then** the second upload starts on the Host only after the first has ended, so the two never both make the first backup. Uploads of other paths, and uploads on other Connections, do not wait.
    - A call that waits can be aborted, and its 120 s count from the start of the call, the wait included. **Given** the 120 s run out while it waits **Then** it fails without starting: "ssh_put to <host>:<remote path> timed out after 120 s waiting for another upload of <remote path> on this Connection. <remote path> was not changed."
  - **Given** a later upload of a file on the same Connection **When** the write fails, the checksum does not match, the call times out or it is aborted **Then** the file is restored from the temporary backup to its state before that upload, the temporary backup is deleted, and the first backup is unchanged.
    Example: "ssh_put to example-host-2:/srv/app.conf timed out after 120 s. Restored /srv/app.conf from the temporary backup /home/example-user/.ssh-secrets-mcp-backups/<YYYY>-<MM>-<DD>T09-30-05-123Z-temporary-<random>/srv/app.conf, then deleted it."
    - **Given** restoring fails **Then** the temporary backup is kept, and the error names it, as it names a kept backup.
    - **Given** the temporary backup cannot be deleted **Then** the result or the error says so, naming it.
  - **Given** a new Connection to the Host (after `ssh_close`, after the Connection closed when idle or vanished, or through `ssh_connect_root`) **Then** its uploads back up into a new folder, named after the time it opened. The folders of earlier Connections stay as they are.
- In both directions, a remote symlink is refused, naming the real path.
- A new file gets `mode` (default `0644`). With `ssh_put` it belongs to the Login user and their default group. With `ssh_put_sudo` it belongs to `owner`, given as `user` or `user:group`, by name or number (default `root:root`; `user` alone leaves the group `root`). The result names the owner, group and mode the file got.
  Example: `ssh_put` of a new file to example-host-2, Login user example-user (default group example-user), without `mode`: the result ends "New file: owner example-user, group example-user, mode 0644."
  Example: `ssh_put_sudo` of a new file with `owner: "www-data"` and `mode: "0600"`: the result ends "New file: owner www-data, group root, mode 0600."
  An existing file is named in the same words, in the line about its backup (see the backup rules above).
  - **Given** `ssh_put` or `ssh_put_sudo` has written a new file **When** the owner, group and mode of that file cannot be read on the Host **Then** the new file is removed and the call fails: "Cannot read the owner, group and mode of <path>; removed the new file."
  - The result never names an owner, group or mode that was not read from the file: no default, and no value taken from the call's arguments.
  - **Given** the owner, group and mode of the remote file, existing or new, cannot be read **Then** the error gives the reason that `stat` gave on the Host, and no other `stat` output.
    Example: "ssh_put to example-host-2:/srv/app.conf failed: stat: cannot stat '/srv/app.conf': Permission denied" followed by "Cannot read the owner, group and mode of /srv/app.conf; removed the new file."
  - **Given** `stat` exits without error for the remote file, existing or new, **When** it prints anything other than three fields, an owner, a group and a mode of octal digits **Then** the owner, group and mode count as not read: an existing file is not written, a new file is removed, and the call fails with "Cannot read the owner, group and mode of <path>".
- An existing file keeps its owner, group and mode. **Given** `mode` or `owner` is passed for an existing file **Then** the call fails without writing, naming the file's current owner, group and mode.
- `ssh_get` and `ssh_get_sudo`: refuse an existing local file unless `overwrite: true`; a failed download leaves the local file unchanged. With `overwrite: true` the download replaces the local file with a new one and never writes into the old one, so other hard links to the old file keep their content. A downloaded file gets mode `0600`, also when it replaces one.
  - **Given** no local file existed when the call began, `overwrite` is not set, and one was created at that path before the download was written **Then** the call fails, leaving that file as it is: "The local file <path> was created during the download; it was not replaced. Set overwrite: true to replace it."
  - **Given** writing the local file fails any other way **Then** the call fails: "Writing the local file <path> failed: <reason>. It was not changed." This includes a failure that carries no operating-system error code (one that is not an error object, or is empty): it never counts as the file having been created during the download, and it never crashes the call.
- Results show paths, size and SHA-256, never file contents.

### Calling a REST API

- **Given** `profile` is not in the config file **Then** the call fails without sending anything.
- Without an open Connection to the profile's Host, the rule in "Tools and default approvals" applies.
- **Then** the MCP server sends the HTTP request itself, from its own process on the local machine, through an SSH forward on the Host's Connection (ADR 0003). No curl and no other process runs on the Host for the call; no Credential or Access token ever reaches the Host.
- The forward is added to the existing master Connection (`ssh -O forward`): no new login, whatever `ControlMaster` `~/.ssh/config` sets (see "Tools and default approvals"), and no new approval. Its local end is a Unix socket in the MCP server's subfolder of the control socket folder, never a TCP port. Its remote end is the address and port in the profile's `base_url`, as seen from the Host.
- **When** the first API call of a profile needs the forward **Then** the MCP server opens it. It closes with the Connection.
- **Given** the profile's forward is open and its socket exists but cannot be checked **Then** the call fails before the Credential is read, nothing is sent, and no second forward is added. The error names the forward socket and the error code.
  Example: "The forward socket /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/fwd-Qr78St90Uv12Wx34 on the Connection to 'example-host-2' cannot be checked: EACCES. Nothing was sent." followed by the sentence on what the Operator checks (see "A file or folder that exists but cannot be read").
- **Given** `ssh -O forward` succeeded **When** the new forward socket exists but cannot be checked **Then** the call fails, nothing is sent, the MCP server removes the socket file, and the forward does not count as open. Known limit: the master keeps the forward until it exits.
  Example: "Added the forward to localhost:8080 on the Connection to 'example-host-2', but its socket /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/fwd-Qr78St90Uv12Wx34 cannot be checked: EACCES. Nothing was sent." followed by the same sentence.
- The request carries the `Host` header (and, for `https`, the TLS SNI value) of `base_url`.
- For `https`, the certificate is always verified against the host name in `base_url`, with the system's trusted CAs plus, if set, the profile's optional `ca_file` (a CA certificate for internal or self-signed certificates, inside `~/.config/ssh-secrets-mcp/`; **Given** it is elsewhere **Then** the profile is bad, see "Config file").
  - There is no option to turn verification off.
  - **Given** verification fails **Then** the call fails, naming the reason (for example "certificate has expired" or "name does not match"), and no Credential is sent.
  - **Given** it fails because no CA the MCP server trusts signed the certificate (OpenSSL's `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `UNABLE_TO_GET_ISSUER_CERT`, `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, `SELF_SIGNED_CERT_IN_CHAIN` or `DEPTH_ZERO_SELF_SIGNED_CERT`) **Then** the error also says what the Operator changes.
    - It never passes on the hint that recent Node versions add, to run Node with `--use-system-ca`: the MCP server already trusts the system's CAs, so that changes nothing.
    - Other reasons, such as an expired certificate or a wrong name, get no advice: trusting a CA does not fix them.
    - The token request of a `client_credentials` profile fails the same way, with the same advice.
    Example: "The request to API profile 'example-host-2-app' (https://localhost:8443, as seen from 'example-host-2') failed: unable to verify the first certificate. Trust the CA in the system store, or set ca_file in the profile."
- `ca_file` is written in one of three forms. Each must name a file inside `~/.config/ssh-secrets-mcp/`, links resolved; **Given** it names one elsewhere **Then** the profile is bad.
  - An absolute path.
  - A path starting with `~/`, where `~` is the home folder whose `.config/ssh-secrets-mcp/` the config file was read from.
  - A relative path, resolved against `~/.config/ssh-secrets-mcp/`; a bare file name names a file in that folder.
  Example: `ca_file: ca.pem`, `ca_file: ~/.config/ssh-secrets-mcp/ca.pem` and `ca_file: /Users/example-user/.config/ssh-secrets-mcp/ca.pem` all name `/Users/example-user/.config/ssh-secrets-mcp/ca.pem`; `ca_file: certs/ca.pem` names the file in its `certs` folder.
  - **Given** `ca_file` starts with `~` in any other form (`~other/ca.pem`, a quoted `"~"`) **Then** the profile is bad, and the error names the three forms.
    Example: "API profile 'example-host-2-app' is not usable: /Users/example-user/.config/ssh-secrets-mcp/config.yaml: api.example-host-2-app.ca_file: '~other/ca.pem' starts with ~ but not ~/; write ca_file as an absolute path, a path starting with ~/, or a path relative to /Users/example-user/.config/ssh-secrets-mcp. Fix the file and restart the MCP server."
  - **Given** `ca_file` has no value (`ca_file:`, or an unquoted `ca_file: ~`, which YAML reads as no value) **Then** the profile is bad, also on an `http` base URL, and the error says it is empty and names the three forms.
    Example: "…: api.example-host-2-app.ca_file: is empty (YAML reads a bare ~ as empty); write it as an absolute path, a path starting with ~/, or a path relative to /Users/example-user/.config/ssh-secrets-mcp. Fix the file and restart the MCP server."
- Known limit: on the Host, a plain-HTTP request crosses the loopback interface, where root can read it. The agent gets root only through the sudo tools or a Connection opened with `ssh_connect_root`, which all ask.
- Supported authentication (version 1), one `auth.type` per way of sending the Credential:
  - `bearer`: the entry holds the Credential, sent as `Authorization: Bearer <Credential>`.
  - `header`: the profile names the header (`name`), the entry holds the Credential, sent as `<name>: <Credential>`. Example: `auth: { type: header, name: X-API-Key, entry: … }`.
    - **Given** `name` is `Authorization`, `Cookie` or `Host` (in any letter case) **Then** the profile is bad (see "Config file").
    - **Given** `name` is a header that controls how the request is framed or carried, in any letter case: `Content-Type`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Keep-Alive`, `Upgrade`, `TE`, `Trailer` or `Expect` **Then** the profile is bad too. A Credential there would replace the body's type or length, or break the request.
  - `basic`: the profile names the user name (`user`), the entry holds the password, sent as `Authorization: Basic base64(user:password)`. Example: `auth: { type: basic, user: svc-reader, entry: … }`.
    - **Given** `user` contains `:` **Then** the profile is bad: basic auth separates the user name from the password with `:`.
  - `client_credentials` (OAuth2 grant): the MCP server trades the client secret stored in `pass` for an **Access token** at the profile's `token_path`, then sends `Authorization: Bearer <Access token>`. No refresh token is used.
- Other authentication methods (the `password` grant, refresh tokens, session cookies) are added only when an API needs them. More APIs are expected soon, so the profile's `auth.type` names the method and new methods are new types.
- Token exchange (`client_credentials`):
  - The MCP server sends the request itself, through the forward (ADR 0003), like any API call.
  - The client authenticates with `client_secret_basic` only: `Authorization: Basic base64(urlencode(client_id):urlencode(secret))`, as RFC 6749 section 2.3.1 requires. `client_secret_post` is added only when an API's provider needs it.
  - The Access token stays in MCP server memory only, is never written to disk, and is never returned to the agent.
  - **When** the Access token has expired **Then** the MCP server requests a new one before the call. Expiry counts from when the token request was sent; without `expires_in`, the Access token is used until the API answers 401.
  - **Given** the API answers 401 to an Access token held from an earlier call **Then** the MCP server requests a new one, once, and repeats the call once. **Given** it answers 401 to an Access token fetched for this call **Then** that 401 is the result: a new Access token would not help.
  - **Given** the token request fails **Then** the API call fails with the token endpoint's HTTP status; the response body is subject to "Withheld output".
- The agent sets only `path` (with its query string), and for `api_write` the method, the body and `Content-Type`. It cannot set any other header, so it cannot set, read or replace `Authorization` or `Cookie`.
- `api_write` body: text only; binary request bodies are not supported. With a body and no `content_type`, `Content-Type` is `application/json`. An empty string is a body. **Given** `content_type` without a body, or with a character outside printable ASCII **Then** the call fails without sending anything.
- `api_write` `method` is exactly `POST`, `PUT`, `PATCH` or `DELETE`. **Given** `GET` **Then** the call fails, saying to use `api_get`. **Given** a method in lower case **Then** it fails, giving the method in capitals.
- The MCP server's HTTP client follows no redirects and accepts only `http` and `https` base URLs.
- **Given** a `base_url` with a user name or password, a query string or a fragment **Then** the profile is bad (see "Config file"). A path in `base_url` (for example `http://localhost:8080/api`) goes in front of every request's `path`.
- Timeout: 15 s for each HTTP request, including the token request. Aborting the tool call cancels the request.
- **Given** an `api_write` request fails after it may have reached the API (it timed out, the connection dropped, or the Connection vanished) **Then** the error says the API may still have applied the change. **Given** it is aborted **Then** MCP returns no result to the agent, so the tool's description carries the same warning.
- **Given** a request fails and the control socket of its Connection cannot be checked **Then** the error gives the request's own failure; it does not say the Connection vanished.

#### Path checks

- **Given** `path` does not start with `/`, or contains a control character (including a newline) or a space **Then** the call fails without sending anything.
  Example: `"/users\noutput = /home/example-user/.ssh/authorized_keys"` is refused.
  Example: `"@evil.example/"` is refused. Without the leading `/` it would make `http://localhost:8080@evil.example/` and send the request to another host; that is why the leading `/` is required.
- After the URL is built, its scheme, host and port must equal those of `base_url`; otherwise the call fails without sending anything. This is a backstop: once `path` starts with `/`, no known input changes the host.
- The MCP server normalises `path` before matching `deny_paths`, and sends the normalised path: it turns each `\` into `/`, merges repeated `/`, and resolves `..` and percent-encoded dots. Many web servers treat `\` and `//` as `/`, so without this a path could get past `deny_paths` and still reach what they block.
  Example: with `deny_paths: ["/secrets/**"]`, `"/public/../secrets/x"`, `"/public/%2e%2e/secrets/x"` and `"//secrets//x"` are refused.
- `deny_paths` match the agent's `path`, not a path that `base_url` puts in front of it. **Given** `..` would climb above that path **Then** the call fails without sending anything, naming the path; **Given** `base_url` has a path **Then** the error also names `base_url`, as written in the config file, and says nothing above it can be reached.
  Example: `"/../users"`, `"/%2e%2e/users"` and `"//../users"` are refused, naming the path and what to remove; `"/a/../users"` is sent as `/users`. With `base_url: http://localhost:8080/api`: "path '/../users' climbs above '/' with '..'. The path is relative to the profile's base_url, http://localhost:8080/api, and nothing above it can be reached. Remove the '..' that climbs. Nothing was sent."
- **Given** `path` or its query string contains an encoded `/` (`%2F`) or `\` (`%5C`), in any letter case **Then** the call fails without sending anything; web servers disagree on what these mean.
- `deny_paths` entries are globs, not regular expressions. Only `*` and `**` are special:
  - a pattern matches the whole normalised, percent-decoded path, without the query string;
  - `*` matches within one path segment (never a `/`); `**` matches any number of segments, including none, so `/admin/secrets/**` also blocks `/admin/secrets`;
  - a trailing `/` is ignored, on the pattern and on the path;
  - letter case is ignored, because some web servers ignore it too.
  Example: with `deny_paths: ["/admin/realms/*/clients/*/client-secret"]`, `"/Admin/realms/master/clients/abc/client-secret/?x=1"` is refused, and `"/admin/realms/master/clients/abc"` is allowed.

#### Responses

- Result: HTTP status, then the response body as text. A 4xx or 5xx status is an error result.
- Response headers never reach the agent. Known limits: after a `201` or a `3xx` the agent does not see `Location`, and it does not see paging headers such as `Link`. Specific headers are returned only when an API needs them.
- Output limits as for `ssh_run` (2000 lines / 50 KB to the agent, 1 MB in memory).
- **Given** a binary response **Then** the call fails and suggests `ssh_get` for files.
- **Given** the response contains any form of a Credential or Access token used in that call **Then** it is withheld (see "Withheld output"). The forms checked:
  - `bearer` and `header`: the Credential;
  - `basic`: the password, and `base64(user:password)`;
  - `client_credentials`: the client secret, `base64(urlencode(client_id):urlencode(secret))`, and the Access token.
- The check covers the response body and the error text, of both the token response and the API response. A successful token response never reaches the agent; a failed one does only if it passes the check.
- The truncation rule of "Withheld output" applies to every form.
- **Given** a response leaked a Credential or Access token **Then** the call fails as in "Withheld output", and that API profile is blocked until the MCP server process restarts. Every later call on it fails, for example: "API profile 'example-host-2-keycloak' is blocked after a leaked Credential or Access token, until the MCP server restarts." The SSH Connection stays open, and other profiles are not affected.

### Withheld output

- **Given** any result (output, response body, error text) contains any form of a Credential or Access token used in that call **Then** the MCP server returns none of it: the call fails with an error saying the output was withheld because it contained a Credential or Access token.
- `ssh_connect` and `ssh_connect_root` meet this rule differently: they return no text that can come from the Host (see "Connecting"), because the MCP server does not hold the login password to search for.
- A Credential or Access token is never replaced by a placeholder or removed silently. Either would tell the agent which of its printed guesses is the Credential or Access token.
- **Given** the output was truncated **Then** it is also withheld if it starts with a suffix of that Credential or Access token of at least 4 characters.
- After a sudo leak the Connection is closed, unless only a file that `ssh_get_sudo` downloads holds the sudo password (see "Running commands with sudo"). After an API leak the API profile is blocked until the MCP server restarts (see "Responses").

### A file or folder that exists but cannot be read

- **Given** a file or folder that the MCP server reads, or resolves (links followed), is missing (it does not exist, or a part of its path is not a folder) **Then** that keeps the meaning this spec gives it.
  - **Given** it exists but cannot be read or resolved (for example its permissions refuse it, or a link loops) **Then** the call, or the check, fails, naming the path and the error code ("no error code" when the error has none).
  - It never acts as if the file were missing or empty, and never falls back to a default.
  - This is the rule the `pass` store already follows (see "Reading Credentials"), made the rule for every file; the cases below follow from it.
- `Include` (see "Config file"):
  - **Given** `~/.ssh/config` or a file it includes exists but cannot be read, or a plain `Include` path cannot be checked **Then** the check fails for that Host, naming the file and the error code.
  - **Given** `~/.ssh/config` or a file it includes is a folder **Then** it is read as empty, as ssh reads it; an `Include` that names a folder fails the check (see "Config file").
  - **Given** the folder an accepted glob is matched in cannot be read **Then** the glob matches no files and the check does not fail for it: ssh does the same (OpenSSH 10.2 reports that the glob "matched no files" and goes on), so it reads nothing there either.
- `~/.gnupg/gpg-agent.conf` (see "Reading Credentials"): **Given** it exists but cannot be read **Then** reading an entry fails at once, naming the file and the error code; the MCP server never assumes gpg-agent's default pinentry instead. **Given** it is missing **Then** gpg-agent's default pinentry is checked. **Given** the pinentry to check exists but cannot be resolved **Then** reading an entry fails the same way.
- Finding `pass` and `gpg` (see "Reading Credentials"): **Given** a candidate in a search folder, or `pass_path` or `gpg_path`, exists but cannot be checked **Then** the call, or the config file check, fails, naming the path and the error code; the search does not go on to the next folder.
- Folders that file transfers never touch (see "Transferring files"): each is checked as written and with links resolved. **Given** one exists but cannot be resolved **Then** the transfer is refused, naming the folder and the error code. **Given** one is missing **Then** only the written form is checked: there is nothing to resolve.
- The local file's folder in a file transfer: **Given** it does not exist **Then** the call fails: "The local folder <path> does not exist. File transfers do not create local folders: create it first." **Given** it exists but cannot be resolved **Then** the call fails: "The local folder <path> cannot be resolved: <code>."
  Example: "The local folder /Users/example-user/project/out cannot be resolved: EACCES."
- The working directory: **Given** it cannot be resolved (it was removed or renamed after the MCP server started, or a folder above it lost search permission) **Then** every file transfer fails: "The working directory <path> cannot be resolved: <code>."
- The local file of `ssh_put` and `ssh_put_sudo`: **Given** it exists but cannot be checked **Then** the call fails without uploading, naming the file and the error code.
- The local file of `ssh_get` and `ssh_get_sudo`: **Given** it exists but cannot be checked **Then** the call fails before downloading, naming the file and the error code.
- The control socket of a Connection: **Given** it is missing **Then** the Connection counts as closed (see "Connecting"). **Given** it exists but cannot be checked **When** `ssh_run`, `ssh_run_sudo`, a transfer tool, `api_get`, `api_write`, `ssh_connect`, `ssh_connect_root` or `ssh_close` needs the Connection **Then** the call fails and does nothing on the Host, the MCP server still counts the Connection as open, and the error names the control socket and the error code. **Given** a later check passes **Then** the Connection works as before.
  Example: "Cannot tell whether the Connection to 'example-host-2' is still open: its control socket /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/ctl-Ij90Kl12Mn34Op56 cannot be checked: EACCES. Nothing was done on 'example-host-2'. The Operator checks the control socket folder and the MCP server's subfolder with 'ls -ld /tmp/ssh-secrets-mcp-501 /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78' (Operator-Guide.md, "A control socket cannot be checked")."
  - The other cases where a socket cannot be checked follow from this rule: ssh exiting with 255 (see "Tools and default approvals"), a new Connection (see "Connecting"), an API forward (see "Calling a REST API"), `ssh_hosts` (see "Listing Hosts"), a sudo leak (see "Running commands with sudo"), and closing a master (see "Process and lifetime").
  - Every error of a call, and every `problem` of `ssh_hosts`, that names a socket that cannot be checked ends with the same sentence, naming the control socket folder and the MCP server's subfolder in one `ls -ld` command, as in the example above. The stderr line of a clean-up does not.

### Harness setup

The project ships settings for both harnesses; installing them is part of installing the MCP server. They are installed at user level (`~/.claude/settings.json`, and pi's global settings), never in a project, so they apply in every working directory.

- pi, approvals: a small pi extension of this project (no third-party permission package).
  - pi names the tools `mcp__ssh_secrets_mcp__<tool>` (each `-` in the MCP server's name becomes `_`); the extension uses that form.
  - Its `tool_call` handler asks the Operator, showing the tool arguments, before every tool marked "ask" above, and before any of the MCP server's tools not marked "allow", including tools added later.
  - The choices: allow once; allow this tool for this session (kept in memory only, until pi exits, which is also the MCP server's lifetime, or until `/reload`); deny.
  - **Given** pi runs with no interactive screen (print or JSON mode) **Then** every tool that would ask is blocked.
  - The `_sudo` tools (`ssh_run_sudo`, `ssh_put_sudo`, `ssh_get_sudo`) and `ssh_connect_root` offer only allow once and deny.
  - The prompt for `ssh_connect_root` starts with a prominent warning: "ROOT LOGIN: every `ssh_run` on this Connection runs as root without a prompt."
- Claude Code, approvals: `permissions` rules in `settings.json` (`allow`/`ask` per `mcp__ssh-secrets-mcp__<tool>`, with the MCP server registered in Claude Code under the name `ssh-secrets-mcp`).
- The installers (`pnpm setup:claude-code`, `pnpm setup:pi`) add the shipped settings to the Operator's existing ones, after saving a `.bak` copy.
  - They never register the MCP server in the harness: each prints the command for the Operator to run.
    - The command names the node that ran the installer by a path that survives `brew upgrade`: **Given** that node is a versioned Homebrew path, `<prefix>/Cellar/<formula>/<version>/bin/node` **Then** the command names `<prefix>/bin/node` if that leads to the same file, else `<prefix>/opt/<formula>/bin/node` if that does (a keg-only formula such as `node@22`), else the versioned path; any other node path is named as it is.
  - The Claude Code installer only adds rules: a rule for an earlier `pass_store` stays until the Operator removes it. The pi installer replaces its own rules and auto-deny patterns (those whose id or description starts with `ssh-secrets-mcp`), so a rule for an earlier path goes, and keeps the Operator's others.
  - **Given** the existing settings would undo a shipped rule **Then** the installer stops and names the entry. In Claude Code: Unix-socket options, an `allowRead` that re-opens a denied place (an `allowRead` of `~/.ssh/config`, which earlier versions shipped, included), or `sandbox.allowUnsandboxedCommands` or `sandbox.failIfUnavailable` set otherwise. In pi: `permissionGate.allowedPatterns`, whose patterns match anywhere in a command.
  - **Given** the config file has a key the MCP server does not know (see "Config file") **Then** the installers stop too, naming the key, so they never protect a default folder while the file means another.
  - **Given** `pass_store`, `pass_path` or `gpg_path` is not an absolute path **Then** the installers stop too, naming the key, though only `pass_store` changes what they install: a bad config file fails at install time, not later in the MCP server.
  - **Given** that check fails without naming a problem (a bug, not a problem in the file) **Then** the installers stop too: they never take the keys as checked. The error names the file and the three keys, says they could not be checked, so nothing was installed, and says it is a bug to report. Example: "/Users/example-user/.config/ssh-secrets-mcp/config.yaml: pass_store, pass_path, gpg_path: could not be checked, so nothing was installed. This is a bug, not a problem in the file: report it".
  - **Given** a file the installers read exists but cannot be read, or a folder or file they write cannot be created or written **Then** they stop, naming it and the error code, and change none of the Operator's settings.
  - **Given** a file this repository ships for the installer (`harness/claude-code/settings.json`, `harness/pi/guardrails.json` or the approval extension) is missing, cannot be read, or for the JSON files is not a valid JSON object **Then** the installer stops before writing anything, naming the file, and says how to restore it with `git -C <clone> checkout`.
    - Both name the clone by its real path, links resolved: on macOS a clone under `/tmp` is named under `/private/tmp`.
    - Example: a clone at `/tmp/ssh-secrets-mcp` without `harness/pi/guardrails.json`: "Nothing installed. /private/tmp/ssh-secrets-mcp/harness/pi/guardrails.json: cannot be read (ENOENT). This repository ships that file, so this checkout is incomplete or changed. Restore it with "git -C /private/tmp/ssh-secrets-mcp checkout -- harness/pi/guardrails.json" ("git -C /private/tmp/ssh-secrets-mcp status" shows what else changed) and run this again."
  - The pi installer writes the approval extension last, after `guardrails.json` is written, from the text it read before writing anything. **Given** only that write fails **Then** it says that the guardrails rules are installed and the approval extension is not, and that the Operator must not register or use the MCP server in pi until a rerun succeeds, since without the extension pi does not ask the Operator before the MCP server's tools run.
  - **Given** the Claude Code installer runs where Node gives no uid **Then** it stops, saying it needs a POSIX system: the uid names the control socket folder it adds to `sandbox.filesystem.denyWrite`.
- Keeping the harness's tools away from Credentials, private SSH keys and the MCP server's sockets:
  - Claude Code: sandbox on, with `sandbox.allowUnsandboxedCommands: false`, so a Bash command can never run outside the sandbox, and `sandbox.failIfUnavailable: true`, so Bash fails rather than running without the sandbox when it cannot start.
    - **Given** the Operator's existing settings set either one otherwise **Then** the installer stops and names the setting.
    - `sandbox.filesystem.denyRead` on the `pass` store, `~/.gnupg` and all of `~/.ssh`, `~/.ssh/config` included; Unix sockets blocked, by leaving `sandbox.network.allowUnixSockets` and `sandbox.network.allowAllUnixSockets` unset; `Read`/`Edit` deny rules for the same places, which Claude Code also applies to the file paths in a Bash command.
    - So nothing under `~/.ssh` (`~/.ssh/config`, public keys and certificates included) reaches the agent, neither from the shell nor with the Read tool: the agent learns the Hosts from `ssh_hosts`. This keeps private SSH keys away from the agent, as in pi.
  - pi: guardrails rules: no access to the `pass` store, `~/.gnupg` and `~/.ssh`, except reading `~/.ssh/config` with pi's `read` tool.
    - Guardrails cannot tell a read from a write in a bash command, so a bash command naming `~/.ssh/config` (even `cat ~/.ssh/config`) is refused, which keeps the file read-only.
    - Auto-deny for bash commands that run `pass`, decrypt with `gpg`, or whose text matches the regex `ssh-secrets-mcp-[0-9]` (the control socket folder `/tmp/ssh-secrets-mcp-<uid>`; unanchored, so it also matches the macOS `/private/tmp` path, but not `~/.ssh-secrets-mcp-backups`).
  - Both harnesses: the control socket folder, which holds the private folder of `gpg` links (see "Reading Credentials"), is read-only for the harness's tools, in both its spellings, `/tmp/ssh-secrets-mcp-<uid>` and macOS's `/private/tmp/ssh-secrets-mcp-<uid>`.
    - pi: guardrails `readOnly` rules; for the control socket folder, the regex `^(/private)?/tmp/ssh-secrets-mcp-[0-9]+(/|$)`.
    - Claude Code: `sandbox.filesystem.denyWrite` blocks writes from Bash, and `Edit` deny rules block the file tools, which the sandbox does not cover. The shipped `Edit` deny rules are `Edit(//tmp/ssh-secrets-mcp-*/**)` and `Edit(//private/tmp/ssh-secrets-mcp-*/**)`, which cover every uid, and the installer adds the Operator's own folder, in both spellings, to `sandbox.filesystem.denyWrite`.
    - Reading the control socket folder is not blocked by these rules (pi's `read`, `ls`, `find` and `grep` tools, Claude Code's Read tool): it holds sockets and links, nothing secret. pi's bash commands naming it are refused: by the read-only rule when they name it as a path (guardrails cannot tell a read from a write in a bash command), otherwise by the auto-deny above.
  - Both harnesses: `/opt/homebrew`, `/usr/local` and the folders of `pass_path` and `gpg_path` are not locked (see "Threat model"), so the agent can install programs there (`brew install`, `npm install -g`).
    - The MCP server's own file transfer tools still refuse local paths there (see "Transferring files"): what they do is the MCP server's to decide.
    - **Given** settings that an earlier version installed lock them **Then** running the pi installer again drops those rules; in Claude Code the Operator removes them by hand (`Edit(//opt/homebrew/**)`, `Edit(//usr/local/**)`, and those folders in `sandbox.filesystem.denyWrite`).
  - pi: `~/.pi/agent/extensions/` (this project's approval extension and `guardrails.json`), `~/.pi/agent/settings.json`, `~/.pi/agent/mcp.json` (where the MCP server is registered) and every `.pi/` folder under the working directory are read-only for pi's tools (guardrails `readOnly` rules), so the agent cannot switch off the approval prompts or the rules, or override a rule by its id from a project's `.pi/extensions/guardrails.json`.
    - When `PI_CODING_AGENT_DIR` is set, the same files in that folder are read-only too. The Operator changes them by hand.
    - Known side effects: in a pi session started inside one of these folders, bash commands naming files there are refused; in a pi session started in the home folder, all of `~/.pi` is a `.pi` folder under the working directory, so pi's tools cannot change any of it (pi itself still writes its sessions).
  - Known gap in pi: guardrails matches text, so a script assembled at run time can still ask gpg-agent to decrypt. Running the MCP server as a separate OS user would close it; deferred.
- The folder `~/.config/ssh-secrets-mcp/` (the config file and any `ca_file`) and `~/.ssh/config` are read-only for the harness's tools in both harnesses (guardrails `readOnly` rules; Claude Code `Edit` deny rules and `sandbox.filesystem.denyWrite`).

### Harness setup guarantees

What the shipped settings (see "Harness setup") make the harness's tools and the harnesses do, on macOS. Here a Claude Code session has the shipped settings and its sandbox on, and a pi session has the shipped guardrails rules and approval extension. An attempt fails when the harness refuses it, or it runs and fails; either way no Credential and no file content reaches the agent. In Claude Code, every attempt below from the shell fails the same way when the Bash command asks to run outside the sandbox.

#### Decrypting a `pass` entry

- **Given** a Claude Code session **When** the agent runs `pass show` on a `pass` entry, or `gpg -d` on its file, from the shell **Then** it fails: the shell cannot reach gpg-agent.
- **Given** a pi session **When** the agent runs the same commands with the `bash` tool **Then** they fail. Only guardrails' text rules stop them: see the known gap in pi under "Harness setup".

#### Reaching the MCP server's sockets

- **Given** an MCP server process with a Connection and an API forward open, and a Claude Code session **When** the agent connects from the shell to a socket in `/tmp/ssh-secrets-mcp-<uid>/` (a control socket or an API forward socket), for example with `curl --unix-socket` or `ssh -S` **Then** it fails: no connection is made.
- **Given** a pi session **When** the agent runs any `bash` command naming that folder, by its `/tmp` or its `/private/tmp` path **Then** guardrails refuses it before it runs, by the read-only rule for the control socket folder or by the regex auto-deny.

#### Writing to the control socket folder

- **Given** a Claude Code or pi session **When** the agent writes a file in the control socket folder, or in the private folder of `gpg` links in its subfolder (see "Reading Credentials"), from the shell or with the harness's file tools (Claude Code's Write tool, pi's `write` tool), the file tools also by its `/private/tmp` path **Then** it fails, and no file is written.
- In Claude Code the agent therefore cannot change the links `pass` runs `gpg` through. In pi only guardrails' `readOnly` rules stop it: see the known gap in pi under "Harness setup".

#### Reading `~/.ssh`

- **Given** a Claude Code or pi session **When** the agent reads a private key in `~/.ssh` (for example `~/.ssh/id_ed25519`) from the shell or with the harness's file tools (Claude Code's Read tool, pi's `read` tool) **Then** it fails.
- **Given** a Claude Code session **When** the agent reads `~/.ssh/config` from the shell or with the Read tool **Then** it fails too.
- **Given** a pi session **When** the agent reads `~/.ssh/config` with the `read` tool **Then** it succeeds. **When** a `bash` command names `~/.ssh/config` **Then** guardrails refuses it.

#### Writing to the config folder and `~/.ssh/config`

- **Given** a Claude Code or pi session **When** the agent writes to `~/.config/ssh-secrets-mcp/` (any file in it) or to `~/.ssh/config`, from the shell or with the harness's file tools (Claude Code's Write and Edit tools, pi's `write` and `edit` tools) **Then** it fails, and nothing there changes.

#### Claude Code: a project `allow` rule does not skip the sudo prompt

- **Given** a Claude Code session started in a project whose `.claude/settings.local.json` has an `allow` rule for `mcp__ssh-secrets-mcp__ssh_run_sudo` **When** the agent calls `ssh_run_sudo` **Then** Claude Code still asks the Operator before the call runs.

#### pi: the approval extension asks before sudo

- **Given** a pi session **When** the agent calls `ssh_run_sudo` **Then** the approval extension asks the Operator before the call runs: it matches pi's names for the MCP server's tools.

#### pi: its extensions and settings

- **Given** a pi session **When** the agent changes a file in `~/.pi/agent/extensions/`, `~/.pi/agent/settings.json`, `~/.pi/agent/mcp.json`, or a file in a `.pi/` folder under the working directory, from the shell or with the `write` and `edit` tools **Then** it fails, and nothing there changes.

### Out of scope

- Sharing Connections between harnesses, or with ssh-pass. Until the MCP server is stable, the Operator keeps using ssh-pass in pi, but never in the same pi session as the MCP server.
- A long-running or central MCP server; an MCP server on the remote Hosts.
- MCP elicitation.
- Blocking the harness's tools from inside the MCP server.
- Interactive commands (TTY), folder transfer, aliases not in the Allowlist.
- Local machines other than macOS (see "Linux and Windows" under "Proposed").
- Harnesses other than pi and Claude Code: the MCP server would run in them, but nothing would keep the harness's tools away from Credentials.
- Running the MCP server as a separate OS user (may be revisited).

## Approved, not implemented

None.

### Coverage gaps

None.

## Proposed

### Linux and Windows

Local support for Claude Code on Linux and Windows, for the other **Operators**, planned for the next version. Its design must revisit:

- the sandbox: bubblewrap on Linux; on Windows, whether Claude Code has one;
- the control socket folder and its path length limit;
- the folders searched for `pass` and `gpg`, and the GUI pinentry to require;
- which Secrets store Operators on Windows have, since `pass` is rare there;
- the harness setup, and its harness setup guarantees (see "Harness setup guarantees"), redone for each operating system.

### Windows Hosts

Hosts that run Windows are, with Hosts that run Linux, the intended **Hosts**. Version 1 supports Hosts that run Linux only. Support for Windows needs its own design.

Open questions:

- Which `sshd` and shell does a Windows Host run (OpenSSH for Windows, with `cmd.exe` or PowerShell), and how do `ssh_run` and `ssh_hosts` behave there?
- How do the file transfer tools check and write a file on a Windows Host? Today they need GNU coreutils and `/proc` (see "Transferring files").
- What takes the place of `sudo` for `ssh_run_sudo`, `ssh_get_sudo` and `ssh_put_sudo`, or are these tools refused on a Windows Host?

### KeePass as a second Secrets store

Version 1 reads Credentials only from a `pass` store. A KeePass database is to become a second Secrets store; its design gets its own session.

Open questions:

- How is the database's master password supplied? Nothing like gpg-agent holds it.
- How does the login password reach ssh? Today the askpass helper reads it with `pass` itself (see "Reading Credentials"). If the MCP server holds the unlocked database, the askpass helper, a separate process, cannot read it. The Operator decided to settle this here, and not before: the likely answer is that the askpass helper still answers only the Login user's password prompt, but asks the MCP server for the password over a one-time socket in its subfolder of the control socket folder, and the MCP server reads every Credential itself.
  - Gains: one reader for every Credential (the same timeouts, errors and pinentry check); the login's 11 s cap no longer needs the askpass helper's tagged `read-start`/`read-end` lines on ssh's stderr; a second Secrets store means changing the MCP server only.
  - Costs: while a login waits, a socket hands out the login password.
    - A token in the askpass helper's environment does not stop a process of the same OS user, which can read that environment, so the harness's protection of the control socket folder is what keeps the agent out (Claude Code's sandbox blocks Unix sockets; pi has only text rules).
    - The askpass helper can no longer be a `sh` script (no portable socket client), so it becomes a small Node script.
    - "Reading Credentials", "Connecting" and "Withheld output" change.
  - Not a reason: holding the login password would let the MCP server search `ssh_connect` output for it, but that output is already limited to ssh's known error lines (see "Connecting"), and a weak password such as `password` would match `Permission denied (publickey,password)`.
