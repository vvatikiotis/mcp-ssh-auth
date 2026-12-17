import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { type McpServerOptions, startMcpServer } from "./server.ts";

/**
 * Serve MCP over this process's stdio. The process ends when the harness closes stdin or signals it, and closes
 * everything it opened on the way out.
 */
export async function serveStdio(options: McpServerOptions): Promise<void> {
  const server = await startMcpServer(options);

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void server
      .close()
      .catch(
        (e: unknown) =>
          new Promise<void>((resolve) => {
            process.stderr.write(`ssh-secrets-mcp: could not close everything on exit: ${e instanceof Error ? e.message : String(e)}\n`, () =>
              resolve(),
            );
          }),
      )
      .then(() => process.exit(0));
  };
  process.stdin.on("end", stop);
  process.stdin.on("close", stop);
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, stop);

  await server.connect(new StdioServerTransport());
}
