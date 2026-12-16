# TypeScript on Node, the official MCP SDK, and Effect behind the tools

The MCP server is written in TypeScript on Node. It speaks MCP through the official MCP TypeScript SDK (`@modelcontextprotocol/sdk`), and everything behind the tools (Connections, forwards, Credentials and Access tokens, the HTTP client, the config file) is built with the Effect library (`effect`, version 4). Tool handlers are thin adapters between the two. The MCP server uses the SDK's low-level `Server` class, not its `McpServer`, because `McpServer` accepts tool schemas only as zod schemas; the tools' JSON schemas are generated from their Effect `Schema`s. TypeScript reuses the most ssh-pass code, and Node's `http` and `https` modules send requests over a Unix socket (`socketPath`), which ADR 0003 needs. Effect carries the security rules: `Scope` removes what one call creates (the askpass helper's copy, a partly written download) when the call ends or is aborted, and the MCP server closes every Connection and forward when it exits; Credentials and Access tokens are `Redacted` values that print as `<redacted>`; `Schema` validates the config file and tool arguments.

## Considered Options

- Python or Go with their MCP SDKs. Rejected: neither reuses ssh-pass code, and the official TypeScript SDK is the most mature. Go's single binary would have needed no runtime on the Operator's machine.
- Plain TypeScript without Effect. Rejected: cleanup on abort, timeouts, typed failures and keeping Credentials and Access tokens out of logs would all be hand-written, in the places where a mistake leaks a Credential.
- Effect's own `McpServer` instead of the official SDK. Rejected while it is marked unstable (as of `effect` 4.2.1). Switching later changes only the adapter layer.
