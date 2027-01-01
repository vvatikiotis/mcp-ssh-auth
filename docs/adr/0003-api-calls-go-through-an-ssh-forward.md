# REST API calls go through an SSH forward on the Connection; the MCP server sends them itself

The MCP server calls a REST API by adding a forward to the Host's existing master Connection (`ssh -O forward`, no new login, no new approval) and sending the HTTP request from its own process. The forward's local end is a Unix socket in the MCP server's subfolder of the control socket folder; its remote end is the API's address as seen from the Host (often `localhost:…`). No process on the Host handles the Credential or an Access token on the way to the API. With `https`, the certificate check keeps them from any other program on the Host.

## Considered Options

- curl on the Host, Credential on stdin. This was the earlier decision, and it was dropped: curl runs as the Login user, whom the agent controls. It can capture the Credential through `~/.curlrc`, the login shell's files, or `/proc/<pid>/fd/0`. Hardening curl (`env -i curl -q`) closes only the first.
- Forward to a TCP port on `127.0.0.1`. Rejected: any local process, including the harness's shell, could send requests through it. A socket in a `0700` folder is blocked by the Claude Code sandbox and by the pi guardrails rules (release check R2 in `docs/macos-checks.md` showed this; the rules have the known gap in pi of ADR 0007).
- Calling the API directly from the local machine. Rejected: plain HTTP, with the Credential, would cross the network when the API has no TLS.
- Refusing `http` in an API profile. Rejected for now: some APIs have no `https`.

## Consequences

- Plain HTTP still crosses the network only inside SSH. On the Host it crosses loopback, where root can read it; the agent gets root only through the sudo tools or `ssh_connect_root`, which all ask.
- Known gap with `http`: a program of the Login user that listens on the API's address gets the request, with the Credential or Access token in it, and the agent can start one with `ssh_run`. `ssh_connect` warns the Operator about each such profile (`id-connect-http-profile-warning`).
