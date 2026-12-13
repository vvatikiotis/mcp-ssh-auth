# REST API calls go through an SSH forward on the Connection; the MCP server sends them itself

The MCP server calls a REST API by adding a forward to the Host's existing master Connection (`ssh -O forward`, no new login, no new approval) and sending the HTTP request from its own process. The forward's local end is a Unix socket in the MCP server's private control socket folder; its remote end is the API's address as seen from the Host (often `localhost:…`). The Credential, and any Access token, never leaves the local MCP server process, so nothing the agent controls on the Host (through `ssh_run`) can capture it.

## Considered Options

- **curl on the Host, Credential on stdin.** This was the earlier decision, and it was dropped on 2026-12-12: curl runs as the Login user, whom the agent controls. It can capture the Credential through `~/.curlrc`, the login shell's files, or `/proc/<pid>/fd/0`. Hardening curl (`env -i curl -q`) closes only the first.
- **Forward to a TCP port on `127.0.0.1`.** Rejected: any local process, including the harness's shell, could send requests through it. A socket in a `0700` folder is blocked by the Claude Code sandbox and by the pi guardrails rules (not yet tested; see the release check in SPEC.md).
- **Calling the API directly from the local machine.** Rejected: plain HTTP, with the Credential, would cross the network when the API has no TLS.

## Consequences

- Plain HTTP still crosses the network only inside SSH. On the Host it crosses loopback, where root can read it; the agent gets root only through the sudo tools, which ask by default.
- The earlier design note's rejection of port forwarding (D5, in the deleted `ssh-secrets-mcp-server-handoff.md`, see git history: "adds complexity", "use the existing Connection") no longer applies: the forward uses the existing Connection, and the complexity is what keeps the Credential off the Host.
