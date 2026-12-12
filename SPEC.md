# ssh-pass-mcp: SPEC

A local MCP server that lets an agent run commands on remote **Hosts**, transfer files, and call REST APIs on those Hosts, while every **Credential** stays out of the agent's reach. It replaces the pi extension `ssh-pass` (`~/.pi/agent/extensions/ssh-pass`) and works in any MCP-capable harness (pi, Claude Code).

Terms in bold are defined in `GLOSSARY.md`. Decisions that are hard to reverse are recorded in `docs/adr/`.

Status: design agreed in a grilling session on 2026-12-11/12. **Nothing is implemented.** Questions Q19–Q21 and gaps G1–G4 remain open (see "Proposed: open questions" and "Coverage gaps"). The next grilling session starts there.

`ssh-secrets-mcp-server-handoff.md` is the earlier design note this spec grew from. Where the two disagree, this spec wins. For example, the handoff says to remove secrets from output; this spec withholds the whole output instead.

## Threat model

- The server protects Credentials from a **Misled agent**: an agent that actively tries to obtain a Credential with any tool it has, because injected content (a web page, a file, an API response) told it to.
- Out of scope: other local OS users, and malware running as the user (it can already use the user's gpg-agent).
- The server keeps Credentials out of every tool result. Stopping the harness's own tools (shell, file tools) from reaching the `pass` store, gpg-agent or the server's control sockets is the job of the harness and the OS (see "Harness setup"), not of the server.

## Implemented behavior

None yet.

## Approved, not implemented

### Process and lifetime

- **Given** a harness starts the server **Then** it runs as a local process on the user's machine and talks to the harness over stdio. It opens no network port.
- Each harness starts its own server process. **Given** two harnesses (or two windows) use the server **Then** each process has its own **Connections** and its own approvals; neither can use or close the other's Connections.
- **When** the harness exits and the server process ends **Then** all its Connections close. Nothing keeps running in the background.
- No Credential and no access token is ever written to disk, locally or on a Host.

### Config file

- The server reads `~/.config/ssh-pass-mcp/config.yaml` once, at start. **Given** the file changes while the server runs **Then** nothing changes until the server restarts.
- The file holds the **Allowlist** and the **API profiles**. Only the human edits it (see "Harness setup").
- Allowlist entry: the alias, and whether sudo is allowed on it. Example:

  ```yaml
  hosts:
    egov-sys-VM-8: { sudo: true }
    egov-ldap1: { sudo: false }
  ```

- The Allowlist does not hold the address or **Route**. These come from `~/.ssh/config` (through `ssh -G`); see "Connecting".
- API profile entry: the Host it is reached from, the base URL as seen from that Host, the authentication method, the `pass` entry of its Credential, and a list of blocked paths. Example:

  ```yaml
  api:
    vm8-app:
      host: egov-sys-VM-8                # must be in the Allowlist
      base_url: http://localhost:8080
      auth: { type: bearer, entry: egov/egov-sys-VM-8/api/vm8-app }
      deny_paths: ["/admin/secrets/**"]
  ```

  The exact key names may change during implementation; the content may not.

### Reading Credentials

- Every Credential (SSH password, sudo password, API profile secret) is read from the local `pass` store with the `pass` CLI, called by absolute path with a fixed `PATH` (system folders and the Homebrew `bin` folder only). Only the first line of the entry is used, without one trailing `\r`.
- **Given** an entry whose first line is empty **Then** the call fails with an error naming the entry; nothing is sent.
- The SSH/sudo entry of a Host is `<…>/<alias>/<user>`, as in ssh-pass. **Given** two or more such entries **Then** the call fails with "ambiguous", listing them. **Given** none **Then** login uses keys only, and sudo is unavailable.
- An API profile names its entry explicitly in the config file.
- Reading an entry times out after 60 s and is cancelled when the tool call is aborted.

### Tools and default approvals

| Tool | What it does | Default approval |
|---|---|---|
| `ssh_hosts` | Lists the Allowlist: alias, user, address, Route, sudo allowed, login method, whether a Connection is open | allow |
| `ssh_connect(host, address, via?)` | Opens a Connection | ask |
| `ssh_run(host, command, timeout?)` | Runs a command as the login user | allow |
| `ssh_run_sudo(host, command, timeout?)` | Runs a command through sudo | ask |
| `ssh_put`, `ssh_get` | Transfers one file as the login user | ask |
| `ssh_put_sudo`, `ssh_get_sudo` | Transfers one file through sudo | ask |
| `ssh_close(host)` | Closes a Connection | allow |
| `api_get(profile, path)` | `GET` on an API profile | allow |
| `api_write(profile, method, path, body?, content_type?)` | `POST`, `PUT`, `PATCH` or `DELETE` on an API profile | ask |

- The harness decides approvals, not the server. The server does not use MCP elicitation (pi fails tool calls that ask for it). Each risk level therefore has its own tool, so harness permission rules can tell them apart.
- One consequence compared with ssh-pass: sudo is approved per call, not once per Connection, unless the user chooses "allow for this session" in the harness.
- Tools carry MCP annotations (`readOnlyHint` for `ssh_hosts`, `api_get`; `destructiveHint` for the sudo, put and write tools). They are hints only.

### Listing Hosts

- **When** `ssh_hosts` is called **Then** it returns one entry per Allowlist alias, with the values `ssh -G` reports: user, `address` as `hostname:port`, and `via` (the `ProxyJump` or `ProxyCommand`, absent when unset or `none`).
- **Given** an Allowlist alias that `ssh -G` cannot resolve, or that has no explicit `User` **Then** its entry says so; the other entries are still returned.
- No Credential is read.

### Connecting

The approval prompt is drawn by the harness and shows only the tool arguments. The agent therefore must state the address and Route, so the human sees them, and the server checks them.

- **Given** `host` is not in the Allowlist **Then** `ssh_connect` fails with "'<host>' is not in the allowlist", without connecting.
- **Given** `~/.ssh/config` sets no `User` for the alias **Then** it fails and says so. It never falls back to the local username.
- **Given** `address` differs from `hostname:port` of `ssh -G`, or `via` differs from its `ProxyJump`/`ProxyCommand` (including one given and the other absent) **Then** it fails, naming both values, without connecting.
  Example: config `HostName 10.1.2.3`, call `ssh_connect(host: "egov-sys-VM-8", address: "10.1.2.3:22")` connects; `address: "10.1.2.4:22"` fails.
- **Given** the values match **Then** the server opens one master connection for that Host and user. Login, password delivery and host key rules are those of ssh-pass:
  - Key-only Host (its own `Host` block sets `IdentityFile`): password and keyboard-interactive login are off; `pass` is not read for login.
  - Other Hosts: keys first; the entry is read only if the server asks for a password; one password attempt.
  - The password is answered only for `<user>@<hostname>'s password:` or `(<user>@<hostname>) Password:`, and a bare `Password:` only without a proxy. Key passphrases, OTP, host-key and new-password prompts get no answer.
  - Unknown or changed host keys fail the connection. The user accepts a new key by running `ssh <alias>` once by hand.
  - No agent forwarding, no X11, no `LocalCommand`, no `RemoteCommand`.
- **Given** a Connection to the Host is already open **Then** `ssh_connect` reports it and opens nothing.
- **Given** a Connection to the Host is being opened by another call **Then** the call fails with "REFUSED: a connection … is being opened".
- **Given** the login fails **Then** the error says why (timed out, key-only and key refused, no entry so no password offered), without any Credential.
- A Connection closes after 30 minutes idle, on `ssh_close`, and when the server exits.

### Running commands

- **Given** no open Connection to `host` **Then** `ssh_run` and `ssh_run_sudo` fail and tell the agent to call `ssh_connect` first. They never open a Connection themselves.
- **Given** the Connection vanished during or before the call **Then** the command fails; ssh does not log in again by any method.
- **Given** a command starting with `-` **Then** it is the remote command, never an ssh option.
- Result: combined stdout and stderr, then `[exit N]`. A non-zero exit or a timeout is an error result.
- Timeout: 120 s by default, up to 1800 s. On timeout the local client is killed; the remote process may keep running.
- Output: the agent gets the last 2000 lines or 50 KB; the server keeps at most the last 1 MB in memory. Truncation is stated at the start of the result.

### Running commands with sudo

- **Given** the Host's Allowlist entry has `sudo: false` **Then** `ssh_run_sudo` (and the `_sudo` transfer tools) fail without running.
- **Given** no `pass` entry for the login user **Then** they fail with "no pass entry", without running.
- **Then** the command runs as `exec /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/sudo -S -k -p '' -- /bin/sh -c 'exec </dev/null; <command>'`, with the password on stdin. The command itself cannot read the password, also under `NOPASSWD`.
- **Given** the output or error text contains the sudo password **Then** the output is withheld (see "Withheld output") and the Connection is closed.
- Known limit, as in ssh-pass: a Misled agent that changed the login user's shell files with `ssh_run` can make approving sudo reveal the password. `NOPASSWD`, or a password used only on that Host, is the real fix.

### Transferring files

Carried over from ssh-pass (`ssh_put`, `ssh_get`), split into plain and `_sudo` tools.

- Single regular files only; directories, symlinks, FIFOs and devices are refused. The error for a directory suggests `ssh_run` with `tar`.
- Remote paths must be absolute. Local paths must resolve (symlinks followed) inside the working directory (see coverage gap G1), and never inside the `pass` store, `~/.ssh`, `~/.gnupg`, the control socket folder or `~/.config/ssh-pass-mcp`.
- Size limit 100 MB in both directions.
- `ssh_put`: uploads to a private temporary file on the Host, backs up an existing file (owner, group and mode kept; to `/var/backups/pi-ssh/<timestamp>/…` with sudo, `~/.pi-ssh-backups/<timestamp>/…` without), overwrites it in place (same inode, owner, mode), and checks the SHA-256. On a failed write or checksum mismatch it restores the backup, or removes a new file. A new file gets `mode` (default `0644`) and `owner`. A remote symlink is refused, naming the real path. A missing remote folder is not created.
- `ssh_get`: refuses an existing local file unless `overwrite: true`; a failed download leaves the local file unchanged.
- Results show paths, size and SHA-256, never file contents.

### Calling a REST API

- **Given** `profile` is not in the config file **Then** the call fails without connecting.
- **Given** no open Connection to the profile's Host **Then** the call fails and tells the agent to call `ssh_connect` first.
- **Then** the server runs `/usr/bin/curl` on the Host, over the Connection, against the profile's `base_url`. The request text, including the credential header and any body, goes to curl on stdin (`--config -`). No Credential is ever in a command line, so it is not visible in `ps` and not in shell history.
- Supported authentication (version 1):
  - static token: `Authorization: Bearer <token>`, or a custom header such as `X-API-Key: <token>`;
  - basic auth: the profile names the user, the entry holds the password.
  Token exchange with an authorization server is not decided yet (see question Q20).
- The agent sets only `path` (with its query string), and for `api_write` the method, the body and `Content-Type`. It cannot set any other header, so it cannot set, read or replace `Authorization` or `Cookie`.

#### Path checks

- **Given** `path` does not start with `/`, or contains a control character (including a newline) or a space **Then** the call fails without sending anything.
  Example: `"/users\noutput = /home/egov/.ssh/authorized_keys"` is refused.
- **Given** `path` would change the host part of the URL **Then** the call fails.
  Example: `"@evil.example/"` (which would make `http://localhost:8080@evil.example/`) is refused.
- The server normalises `path` (resolves `..` and percent-encoded dots) before matching `deny_paths`, and sends the normalised path.
  Example: with `deny_paths: ["/secrets/**"]`, `"/public/../secrets/x"` and `"/public/%2e%2e/secrets/x"` are refused.
- curl follows no redirects and accepts only `http` and `https`. **Given** the request's final host and port differ from `base_url`'s **Then** the call fails.

#### Responses

- Result: HTTP status, then the response body as text. A 4xx or 5xx status is an error result.
- Output limits as for `ssh_run` (2000 lines / 50 KB to the agent, 1 MB in memory).
- **Given** a binary response **Then** the call fails and suggests `ssh_get` for files.
- **Given** the response contains the Credential used for the call **Then** it is withheld (see "Withheld output"). Which forms are checked, and whether the profile or the Connection is blocked afterwards, is question Q19.

### Withheld output

- **Given** any result (output, response body, response headers, error text) contains a Credential used in that call **Then** the server returns none of it: the call fails with an error saying the output was withheld because it contained a Credential.
- The Credential is never replaced by a placeholder or removed silently. Either would tell the agent which of its printed guesses is the Credential.
- **Given** the output was truncated **Then** it is also withheld if it starts with a suffix of the Credential of at least 4 characters.
- After a sudo leak the Connection is closed. The reaction after an API leak is question Q19.

### Harness setup

The project ships settings for both harnesses; installing them is part of installing the server.

- **pi, approvals:** a small pi extension of this project (no third-party permission package). Its `tool_call` handler asks the user, showing the tool arguments, before every tool marked "ask" above.
- **Claude Code, approvals:** `permissions` rules in `settings.json` (`allow`/`ask` per `mcp__<server>__<tool>`).
- **Keeping the agent's tools away from Credentials:**
  - Claude Code: sandbox on, `denyRead` on the `pass` store and `~/.gnupg`, Unix sockets blocked (the default), `Read`/`Edit` deny rules for the same places.
  - pi: guardrails rules: no access to the `pass` store and `~/.ssh` (except reading `~/.ssh/config`); auto-deny for bash commands that run `pass`, decrypt with `gpg`, or use ssh control sockets.
  - Known gap in pi: guardrails matches text, so a script assembled at run time can still ask gpg-agent to decrypt. Running the server as a separate OS user would close it; deferred.
- **The config file and `~/.ssh/config` are read-only for agent tools** in both harnesses (guardrails `readOnly` rules; Claude Code `Edit` deny rules and sandbox `denyWrite`).

### Out of scope

- Sharing Connections between harnesses, or with ssh-pass. ssh-pass and this server are not used together.
- A long-running or central server; a server on the remote Hosts.
- MCP elicitation.
- Blocking the harness's other tools from inside the server.
- SSH port forwarding for API calls.
- Interactive commands (TTY), folder transfer, aliases not in the Allowlist, Windows Hosts.
- Running the server as a separate OS user (may be revisited).

### Coverage gaps

- **G1, working directory for local transfer paths.** ssh-pass used Pi's working directory. An MCP server gets the directory the harness started it in, and possibly MCP workspace roots. Which one counts is not decided.
- **G2, control socket folder name and the pi rules that protect it.** The guardrails auto-deny patterns match the ssh-pass folder `pi-ssh-pass-<uid>`. The server needs its own folder name (short enough for the 104-byte socket path limit on macOS), and the shipped guardrails rules must match it. In Claude Code the sandbox blocks Unix sockets by default; nothing to add there.
- **G3, location of `pass` on other machines.** `/opt/homebrew/bin/pass` exists only with Homebrew on Apple Silicon. Colleagues on Linux or Intel Macs have it elsewhere. Proposed: the config file sets the absolute path of `pass` (and of `gpg`, if askpass needs it), with the Homebrew path as the default. Not decided.
- **G4, unverified sandbox claim.** The Claude Code setup assumes that the sandbox stops the agent's shell from reaching gpg-agent (its socket is in `~/.gnupg`, which is under `denyRead`, and Unix sockets are blocked by default). Not tested. Test it before relying on it: in a sandboxed Claude Code session, `gpg -d` of a `pass` entry must fail.

## Proposed: open questions

Open on 2026-12-12. Answer them in this order:

1. **Q21** first: it may change ADR 0001, which decides where the token exchange of Q20 runs.
2. **Q20** next.
3. **Q19** last: Q20 can add another Credential form (an access token) that Q19 must check.

### Q21: The API Credential is exposed on the Host to processes of the login user

**Why it matters.** ADR 0001 runs curl on the Host as the login user, and `ssh_run` is allowed without asking, so a **Misled agent** controls other processes of that same user. Found on 2026-12-12, after the session; not discussed with the user yet. Three ways such a process can obtain the Credential that curl receives:

1. **curl's own config.** By default curl reads `~/.curlrc`, and it obeys proxy variables such as `https_proxy`. The agent can write `~/.curlrc` with `ssh_run` (for example `trace-ascii = /tmp/t`, which writes every request header, `Authorization` included, to a file), then read the file with `ssh_run`.
2. **The login shell's files.** ssh starts the command through the login user's shell, which reads files such as `~/.bashrc` first. A changed file can read stdin before curl does. This is the same known limit as for sudo.
3. **Reading another process's stdin.** A background process of the same user can open `/proc/<curl pid>/fd/0` and race curl for the request text. Ubuntu's default `ptrace_scope=1` does not block this.

**Options:**

- **(a) Keep ADR 0001 and harden it.** Start curl as `exec /usr/bin/env -i /usr/bin/curl -q --config -`: `-q` (must be the first option) skips `~/.curlrc`, and `env -i` drops proxy variables. This closes hole 1 only. Holes 2 and 3 stay as known limits, mitigated by API Credentials with the fewest rights possible.
- **(b) Revisit ADR 0001: keep the Credential off the Host.** The server opens an SSH port forward over the same Connection and sends the HTTP request itself, in its own process, with no curl and no remote process. The Credential never reaches the Host, so all three holes close. The plain-HTTP request still crosses the network only inside SSH. Cost: port-forward handling in the server, and the forwarded port on the local machine is reachable by the agent's shell (without a Credential, so it gives no more than `ssh_run` with curl already does).
- **(c) Accept the risk** as a known limit and document it.

**Recommendation: (b). This reverses an earlier decision.** The handoff (D5) and ADR 0001 rejected the SSH port forward. The reasons given were "adds complexity" and "everything should use the existing Connection". Neither holds against Q21:

- **The existing Connection is still used.** The forward runs over the same approved SSH master (`ssh -O forward` on its control socket). It needs no new login, no second approval and no new transport.
- **The plain-HTTP request still stays inside SSH.** It travels encrypted from the local machine to the Host. On the Host it goes only to `localhost`, as before.
- **The extra complexity buys the core requirement.** With curl on the Host, the Credential reaches a machine and a user account that the agent controls through `ssh_run`. No hardening of curl fully closes holes 2 and 3. With the forward, the Credential stays in the server process on the local machine.

What (b) changes in this spec:

- "Calling a REST API": the server sends the request itself, through a local forwarded port, instead of running curl on the Host. The rule "curl follows no redirects" becomes "the server's HTTP client follows no redirects".
- The path checks, the header restrictions, the response rules and the withhold rules stay the same.
- The forward opens when the first API call needs it and closes with the Connection. It listens on `127.0.0.1` only.
- Q20's token exchange, if any, also runs in the server through the forward.

If the user keeps ADR 0001 instead, do at least (a), and record holes 2 and 3 as known limits. Either way, replace or confirm ADR 0001 with the outcome.

### Q20: How does the server get the token a REST API accepts?

**Why it matters.** The server exists so that the user can get authorized for REST APIs while the authorization tokens stay private. Version 1 (Q13) supports only Credentials stored in `pass` and sent as they are: a static token, or basic auth. If the APIs need a token exchange first, version 1 is missing a step.

**Options:**

- **(a) A long-lived token or API key.** The user stores it in `pass`; the server sends it on every call. Already covered by version 1.
- **(b) A token exchange with an authorization server (OAuth2).** The server sends a stored Credential (a client secret with the `client_credentials` grant, or a user and password with the `password` grant) to a token endpoint, gets a short-lived access token, and uses it for the API calls.
- **(c) Something else**, for example a login endpoint that returns a session cookie.

**If (b), these rules are proposed for the access token:**

- The token exchange also runs with curl on the Host, over the Connection, with the stored Credential on stdin.
- The access token stays in server memory only, is never written to disk, and is never returned to the agent.
- The withhold check also looks for the access token.
- When the token expires (or the API answers 401), the server requests a new one, once, and repeats the call.

**Still to answer for (b):** which grant the authorization server expects; whether it returns a refresh token (and whether to use it); where the token endpoint is (same Host and base URL, or another); which fields the profile needs (token URL, client id, scope).

**Recommendation:** none yet. It depends on the APIs the user plans to use. Name them, and version 1 supports only what they need (YAGNI).

### Q19: What does the withhold check look for in API results, and what happens after a leak?

**Why it matters.** Some APIs echo request headers back, for example in error or debug pages. With basic auth the header carries the Credential base64-encoded, so a check for the plain password misses it.

**Proposed answer:**

- Check every form of a Credential the server sent in that call:
  - static token: the token itself;
  - basic auth: the password, and the base64 string of `user:password`;
  - if Q20 adds a token exchange: the stored Credential sent to the token endpoint and the access token.
- Check the response body, the response headers and the error text.
- **After a leak:** withhold the result, fail the call, and block that API profile until the server restarts. Keep the SSH Connection open: closing it over an API response is too harsh, and the API Credential is not the SSH password.

**Still to decide:** whether blocking the profile until restart is right, or whether the Connection should be closed too (as after a sudo leak), or whether the profile should be blocked only for a time.
