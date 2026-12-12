# Handoff: MCP server for SSH and REST API work with private credentials

Date: 2026-12-11
Author: pi session (Claude Opus 5.5) with Vassilis
Status: **design exploration only. Nothing has been implemented.** The session was explicitly "not an implementation session".

---

## 0. Read this first

You are picking up a **design discussion**, not a codebase. Your likely job is to turn the decisions below into a specification or implementation plan, and later an implementation. Before you build anything, confirm with Vassilis which of those he wants next.

Rules carried over from the session:

- **Do not touch the remote host** `egov-sys-VM-8` unless Vassilis explicitly asks. He said "do not touch anything yet". Only read-only commands were run there (listed in section 7).
- **Apply YAGNI.** Build only what current requirements demand. Several features were explicitly deferred (section 4).
- **Keep answers short.** Vassilis asked for no walls of text. Conclusion first, then a few bullets.
- **Never print secrets.** The goal of this project is to keep passwords and API credentials away from the model.

---

## 1. Problem statement

Vassilis already uses a **pi extension called `ssh-pass`**. It lets the agent run commands on remote hosts from `~/.ssh/config`. The extension reads SSH and sudo passwords from `pass` (the Unix password store) and gives them to `ssh` and `sudo` directly. The model never sees them.

He wants **the same protection for REST API credentials**, for example the Keycloak admin REST API on `egov-sys-VM-8`.

He also wants this to work **in more than one agent harness**. He uses pi, and his colleagues use Claude (Claude Code). So the solution is an **MCP server**, not a pi-only extension.

---

## 2. Decisions (SOFT: agreed in discussion, not yet confirmed as final)

> ⚠️ These are **soft decisions**. Vassilis agreed with them during an exploratory conversation. Treat them as the working design. If any of them turns out to be costly or blocking, raise it with him before changing it.

### D1. Build a standalone MCP server, not a pi extension
- **Decision:** a separate MCP server that any MCP-capable harness can use (pi, Claude Code, others).
- **Why:** colleagues use a different harness, so the tools must not depend on pi.

### D2. The MCP server owns all credentials
- **Decision:** the server reads SSH passwords, sudo passwords, and REST API credentials from `pass`. The model only sees tool names, arguments without secrets, and results with secrets removed.
- **Why:** this is the core requirement and matches how ssh-pass works today.

### D3. The MCP server replaces ssh-pass's functionality
- **Decision:** the server provides the SSH tools that ssh-pass provides now: run a command, run with sudo, upload a file, download a file, close a connection. It also adds REST API tools.
- **Assumption:** ssh-pass is not used together with this server. Don't design for running both together.

### D4. The MCP server creates and owns the SSH connections
- **Decision:** the server opens SSH connections itself, using OpenSSH ControlMaster as ssh-pass does. It authenticates with the password from `pass` when needed.
- **Decision:** **all later work goes through those connections.** That covers shell commands, file transfers, and REST API calls.

### D5. REST API calls run on the remote host, over the SSH connection
- **Decision:** to call an API, the server runs `curl` **on the remote host** over its SSH connection, against `localhost` (for example `http://localhost:8080` for Keycloak on VM-8).
- **Why:**
  - It reuses the connection from D4, with no extra transport.
  - Keycloak on VM-8 serves **plain HTTP on port 8080**. Running `curl` on the VM keeps the unencrypted HTTP request on that machine. Only encrypted SSH traffic crosses the network.
- **Rejected alternative:** an SSH port forward (`ssh -L`) with an HTTP client on the Mac. It also works, but adds complexity, and Vassilis wants everything to use the existing connection.
- **Requirement:** the API token (and request bodies with secrets) must reach the remote host through **standard input**, never the command line. Command-line arguments show up in `ps` for other users on the remote host. One way is `curl --config -`, with the `Authorization` header in the config text on standard input.

### D6. One MCP server process per harness; no sharing between harnesses
- **Decision:** each harness starts its own copy of the server over **stdio**. Each copy owns its own SSH connections.
- **Explicit:** Vassilis said **"no shared connection between 2 different harnesses."**
- **Consequences:**
  - When the harness exits, its server exits and its connections close. Nothing keeps running in the background.
  - pi and Claude can't use each other's connections or sudo approvals.
- **Rejected:** a long-running shared server on a local socket. Don't build it.

### D7. Run the MCP server locally on the user's machine
- **Decision:** the server runs on the Mac (or the colleague's machine), not on the remote hosts.
- **Why:** secrets stay in the local `pass` store and never sit on the servers. stdio opens no network port. One installation serves all hosts.
- **Rejected:** one server per remote host (secrets on each host, more installations), and one central server (needs its own authentication; YAGNI).

### D8. Approvals: use the lowest common denominator across harnesses
- **Decision:** do **not** rely on MCP elicitation. Pi does not support it: its `docs/mcp.md` says pi "fails tool calls that ask for other input (elicitation or sampling)".
- **Decision:** put risky actions in **separate tools**, so that each harness's own tool-permission settings decide what needs approval. Proposed split:

  | Tool | Risk | Suggested harness setting |
  |---|---|---|
  | `ssh_connect` | opens a connection with a password | ask |
  | `ssh_run` | runs as the normal user | allow or ask |
  | `ssh_run_sudo` | runs as root | ask |
  | `ssh_put` / `ssh_get` (maybe with `_sudo` variants) | changes or reads files | ask / allow |
  | `ssh_close` | closes a connection | allow |
  | `api_get` | read-only API call | allow |
  | `api_write` | `POST`, `PUT`, `PATCH`, `DELETE` | ask |

  Example for Claude Code `settings.json`: `"allow": ["mcp__<server>__api_get"]`, `"ask": ["mcp__<server>__ssh_run_sudo"]`.
  The exact tool names and split are **not final**. The principle is: one tool per risk level.
- **Supporting config:** a **server config file** that the user edits and the agent does not. It holds the hosts and API profiles, which hosts allow sudo, and which API paths are blocked (for example `/client-secret`). Keep it outside the agent's working directory.
- **Extra:** set MCP tool annotations (`readOnlyHint`, `destructiveHint`). Clients don't enforce them, so they are only hints.
- **Not verified:** how pi configures permissions for MCP tools. Check `docs/mcp.md` and the related pi docs.

### D9. Blocking other tools is NOT the MCP server's responsibility
- **Decision:** the MCP server does not try to stop the harness's shell or file tools from reading `~/.password-store` or the server's sockets. ssh-pass does that today with a `tool_call` guard, but an MCP server can't, and Vassilis said it isn't its job.
- **The server's job:**
  - Never return passwords or tokens in tool results.
  - Remove secrets from command output and API responses.
  - Keep control sockets and temporary files private (folder mode `0700`, unpredictable paths).
- **The harness or OS's job:** block other tools from reaching secrets, through harness permission rules or a sandbox.
- **Optional, stronger:** run the MCP server as a **separate OS user**. Then the agent's shell cannot read the server's files or sockets, whatever the harness does. This was suggested, but not decided.

---

## 3. Target architecture

```mermaid
flowchart LR
  subgraph Local machine
    H[Harness: pi or Claude Code] -->|"stdio: tool calls, no secrets"| M[MCP server, one per harness]
    P[(pass store)] -->|"SSH password, sudo password, API secret"| M
    M --- CS((ControlMaster sockets, private dir))
  end
  CS ==>|"SSH connection owned by this server"| V[Remote host]
  V -->|"shell / sudo"| SH[Shell commands]
  V -->|"curl --config - to localhost"| API[REST API, e.g. Keycloak :8080]
```

### Intended user flow (Vassilis's own scenario)

1. In the harness: "enable the MCP server and connect to `egov-sys-VM-8`."
2. The server reads the password from `pass` and opens an SSH master connection. That connection is now available through the server's tools.
3. "Do sysadmin work": `ssh_run`, `ssh_run_sudo`, `ssh_put`, and `ssh_get` all run over that connection.
4. "Query the REST API on that machine": the server reads the API credential from `pass`, gets a token, and runs `curl` on the remote host over the same connection. It returns the response with secrets removed.

### REST API call sequence (Keycloak example)

```mermaid
sequenceDiagram
  participant A as Agent
  participant M as MCP server
  participant P as pass
  participant V as Remote host (via SSH)
  participant K as Keycloak (localhost:8080)
  A->>M: api_get(profile="vm8-keycloak", path="/admin/realms")
  M->>P: read client secret
  M->>V: ssh: curl --config - (secret on stdin) POST /realms/master/protocol/openid-connect/token
  V->>K: token request
  K-->>V: access token
  V-->>M: access token
  M->>V: ssh: curl --config - (Bearer token on stdin) GET /admin/realms
  V->>K: GET /admin/realms
  K-->>V: JSON
  V-->>M: JSON
  M-->>A: JSON with secrets removed (no token)
```

Cache the token in server memory until it expires. Never write it to disk on either side.

---

## 4. Explicitly deferred or out of scope (YAGNI)

- Sharing connections between harnesses or with ssh-pass (rejected, D6).
- A long-running or central MCP server (rejected, D6 and D7).
- MCP elicitation for approvals (rejected for now, D8).
- Blocking other harness tools from inside the server (not its job, D9).
- SSH port forwarding for API calls (rejected, D5).
- Enabling HTTPS on Keycloak. It is a valid separate fix for VM-8, but it is out of scope here and needs Vassilis's approval because it changes the server.

---

## 5. Reusable material: the existing ssh-pass extension

Location: `~/.pi/agent/extensions/ssh-pass/`. Shell commands on `~/.pi/agent` are blocked by the harness, so use a file-read tool. Only `index.ts` and `args.ts` were read in this session. The extension also has a `SPEC.md`, and it is the authoritative behaviour spec: **read it first.**

Files referenced by `index.ts`:
`args.ts`, `command.ts`, `guard.ts`, `private-copy.ts`, `run-process.ts`, `secret.ts`, `sshconfig.ts`, `transfer.ts`, `askpass.sh`, `SPEC.md`.

### What carries over well
- **Connection model** (`args.ts`, `connect()` in `index.ts`):
  - The master starts with `ssh -f -N -o ControlMaster=yes -o ControlPersist=30m -o StrictHostKeyChecking=yes -o NumberOfPasswordPrompts=1 -o RemoteCommand=none -o ForwardAgent=no -o PermitLocalCommand=no -x -o ControlPath=<cp> -l <user> -- <alias>`.
  - Commands run with `ssh -o ControlMaster=no <NO_FALLBACK_LOGIN options> -T -o ControlPath=<cp> -l <user> -- <alias> <cmd>`. `NO_FALLBACK_LOGIN` (`BatchMode=yes`, `PreferredAuthentications=none`, …) makes a command fail instead of logging in silently if the master is gone.
  - `--` always comes before the alias, so the remote command can't be read as an ssh option.
- **Password delivery:** `SSH_ASKPASS` with `SSH_ASKPASS_REQUIRE=force`. A private copy of `askpass.sh` decrypts the `pass` entry with `gpg` (`SSH_PASS_FILE`, `SSH_PASS_GPG`), and checks `SSH_PASS_EXPECT=<user>@<hostname>` so the password only goes to the expected host. ssh-pass runs this with a restricted `PATH` (`SAFE_PATH`).
- **pass entry convention:** entries named `<…>/<alias>/<user>`. More than one match is an error.
- **User resolution:** `ssh -G <alias>`. It refuses hosts without an explicit `User`, so ssh can't silently fall back to the local username.
- **Key-only hosts:** if the alias's own block sets `IdentityFile`, no password is offered.
- **sudo:** the command is wrapped by `sudoWrap()`, and the password goes through standard input. `withholdIfLeaked()` hides the output and closes the connection if the password appears in it.
- **File transfer:** `ssh_put` uploads to a private temp file, backs up the old file, moves the new one into place, and checks the SHA-256. `ssh_get` writes to a temp file and refuses to overwrite unless asked. Both handle one file only, with size limits.
- **Socket paths:** `/tmp/pi-ssh-pass-<uid>/<sha256(salt, alias, user)[:16]>`, with a random salt for each process. The short path stays under the macOS 104-byte socket-path limit.
- **Cleanup:** connections close on shutdown with `ssh -O exit`.

### What does NOT carry over
- `ctx.ui.confirm()` and `ctx.ui.notify()` dialogs: replace them with the tool split and harness permissions (D8).
- The `tool_call` guard in `guard.ts`: not the server's job (D9).
- The `/ssh` slash command and turning tools on or off: replace them with the harness's MCP enable/disable.
- The pi tool definitions (`defineTool`, TypeBox): rewrite them as MCP tools.

---

## 6. Open questions for Vassilis

1. **Language and SDK:** TypeScript with the MCP TypeScript SDK would reuse the most ssh-pass code. This is not decided.
2. **API credential type:** a dedicated Keycloak service-account client (`client_credentials` grant with limited `realm-management` roles) was recommended over the `master` admin account. Not decided. The `pass` naming for API profiles is also open.
3. **API profile definition:** how a profile maps to a host and base URL (for example `vm8-keycloak` → host `egov-sys-VM-8`, URL `http://localhost:8080`). This probably belongs in the server config file (D8).
4. **Generic API tool or Keycloak-specific tools?** Generic `api_get` and `api_write` were discussed. Keycloak-specific tools were not.
5. **Removing secrets from API responses:** which response fields and paths to hide or block (for example client secrets, credential representations).
6. **Separate OS user** for the server (D9): adopt it or not.
7. **Sudo approval model** without UI dialogs: is a separate `ssh_run_sudo` tool plus a harness "ask" rule enough?
8. **Connection approval:** ssh-pass asks before every new password-based connection. With the tool split, this becomes the harness's approval of `ssh_connect`. Confirm that is acceptable.

---

## 7. Facts gathered about `egov-sys-VM-8` (read-only checks)

- SSH alias `egov-sys-VM-8`, login user `egov`. It is in group `sudo` (needs a password) and in `adm` and `lxd`, but **not** in `docker`, so Docker commands need sudo.
- Uptime about 60 days at the time; very low load; 3 users logged in.
- Docker containers:

  | Name | Image | Status | Ports |
  |---|---|---|---|
  | `keycloak` | `quay.io/keycloak/keycloak:26.8.0` | Up 5 weeks | `143.233.153.154:8080->8080/tcp`; `8443`, `9000` not published |
  | `keycloak-db` | `mariadb:11.8` | Up 7 weeks (healthy) | `3306` not published |

- `GET /realms/master/.well-known/openid-configuration` returns `200` both from the Mac and from the VM. **Keycloak is reachable from outside over plain HTTP.** This is a security concern, but out of scope here.
- `GET /admin/realms` without a token returns `401`, as expected.
- No Keycloak credentials have been obtained or read. Vassilis has **not** approved reading them from `docker inspect`.

Commands run on the VM (all read-only): `hostname; whoami; uptime`, `id; sudo -n -l`, `sudo whoami`, `docker ps -a` (failed without sudo), `sudo docker ps -a`, and `curl` status-code checks.

---

## 8. Background on Keycloak configuration (for later API tool design)

- **Server-level settings** (hostname, HTTPS, database, proxy, logging) are set through start options, `KC_*` environment variables, or `conf/keycloak.conf`. They are not set through the REST API.
- **Realm-level settings** (realms, users, clients, roles, identity providers) go through the admin REST API. The Admin Console, `kcadm.sh`, Terraform, and keycloak-config-cli all use it underneath.
- Ways around the API: `kc.sh export` / `kc.sh import`, `--import-realm` at startup, and `kc.sh bootstrap-admin` for recovery. Editing the database directly is not supported.
