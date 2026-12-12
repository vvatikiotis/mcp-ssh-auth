# One server process per harness, over stdio, approvals left to the harness

Each harness starts its own copy of the server over stdio on the user's machine; each copy owns its own Connections and nothing is shared or kept running after the harness exits. The server does not ask the user anything itself (pi does not support MCP elicitation); instead each risk level is a separate tool, so the harness's permission rules decide what needs approval.

## Considered Options

- **A long-running server shared by several harnesses on a local socket.** Rejected: shared Connections and approvals across harnesses, and a process that outlives them.
- **A server on each remote Host, or one central server.** Rejected: Credentials would sit on servers, and a central server needs its own authentication.
- **MCP elicitation for approvals.** Rejected for now: pi fails tool calls that use it.
