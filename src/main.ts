/**
 * Entry point: a harness starts this process and talks MCP to it over stdio. The process ends when
 * the harness closes stdin or signals it, and closes everything it opened on the way out.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { controlDirPath } from "./control-dir.ts";
import { startMcpServer } from "./server.ts";

const uid = process.getuid?.();
if (uid === undefined) throw new Error("ssh-secrets-mcp needs a POSIX system (macOS).");

const server = await startMcpServer({
  configFile: join(homedir(), ".config", "ssh-secrets-mcp", "config.yaml"),
  passStore: join(homedir(), ".password-store"),
  controlDir: controlDirPath(uid),
});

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
