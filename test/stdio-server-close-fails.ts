/**
 * test/stdio-server.ts, with an MCP stdio transport whose `close` rejects, so that closing the MCP server on exit
 * fails.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

StdioServerTransport.prototype.close = () => Promise.reject(new Error("stdio would not close"));
// Imported only now, so that the MCP server starts with the transport above.
await import("./stdio-server.ts");
