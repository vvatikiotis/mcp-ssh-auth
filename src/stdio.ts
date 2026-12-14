import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { type McpServerOptions, startMcpServer } from "./server.ts";

/**
 * Serve MCP over this process's stdio. The process ends when the harness closes stdin or signals it, and closes
 * everything it opened on the way out.
 */
export async function serveStdio(options: McpServerOptions): Promise<void> {
  const server = await startMcpServer(options);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await server.close().catch(() => {});
    process.exit(0);
  };
  process.stdin.on("end", stop);
  process.stdin.on("close", stop);
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, stop);

  await server.connect(new StdioServerTransport());
}
