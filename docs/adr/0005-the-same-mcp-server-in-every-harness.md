# The same MCP server in every harness, not one extension per harness

The MCP server's tools are built once, in the MCP server, and pi and Claude Code both start it; each harness starts its own copy (ADR 0002). They are not built as one extension for each harness, as ssh-pass is for pi. Claude Code adds tools only through MCP servers: a plugin adds tools only by bundling an MCP server, and hooks cannot add tools. A pi extension works in pi only, and the other Operators use Claude Code only. The two jobs that need the harness are already done in the harness: approvals (the pi approval extension, the Claude Code `allow` and `ask` rules), and keeping the harness's tools away from Credentials, private SSH keys and the MCP server's sockets (the Claude Code sandbox and deny rules, the guardrails rules in pi).

## Considered Options

- A pi extension for pi, and the MCP server for Claude Code. Rejected: every rule that keeps Credentials and Access tokens from the agent would have two implementations, and a fix in one could miss the other.
- A pi extension in front of the MCP server, which hands the MCP server's tools to pi. Rejected: pi already starts the MCP server and uses its tools as Claude Code does, so the extension adds code and no protection. An extension that reached the MCP server over a socket or a port would also add one more channel that the harness must keep from the harness's tools.
