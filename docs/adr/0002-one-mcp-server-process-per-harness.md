# One MCP server process per harness, over stdio, approvals left to the harness

Each harness starts its own copy of the MCP server over stdio on the Operator's machine; each copy owns its own Connections and nothing is shared or kept running after the harness exits. The MCP server does not ask the Operator anything itself (pi does not support MCP elicitation); instead each risk level is a separate tool, so the harness's permission rules decide what needs approval.

## Considered Options

- **A long-running MCP server shared by several harnesses on a local socket.** Rejected: shared Connections and approvals across harnesses, and a process that outlives them.
- **An MCP server on each remote Host, or one central MCP server.** Rejected: Credentials would sit on the Hosts, and a central MCP server needs its own authentication.
- **MCP elicitation for approvals.** Rejected for now: pi fails tool calls that use it.
