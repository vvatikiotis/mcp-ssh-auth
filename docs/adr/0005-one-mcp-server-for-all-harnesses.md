# One MCP server for all harnesses, not one extension per harness

The MCP server's tools are built once, as an MCP server, and both pi and Claude Code use them; each harness starts its own copy of the MCP server (ADR 0002). They are not built as one extension for each harness, as ssh-pass is for pi. Claude Code can add tools only through an MCP server: a plugin only packages one, and hooks cannot add tools. A pi extension works in pi only, and the other Operators use Claude Code only, so it would be a second implementation that must keep the same rules as the MCP server. The two jobs that need the harness are already done in the harness: approvals (the pi approval extension, the Claude Code `ask` rules) and blocking the harness's tools (the Claude Code sandbox, the guardrails rules in pi).

## Considered Options

- A pi extension for pi, and the MCP server for Claude Code. Rejected: every rule that keeps Credentials and Access tokens from the agent would have two implementations, and a fix in one could miss the other.
- A pi extension in front of the MCP server, which hands the MCP server's tools to pi. Rejected: the link between the extension and the MCP server is one more channel that the harness must block from the harness's shell, and pi already starts the MCP server and uses its tools as Claude Code does.
