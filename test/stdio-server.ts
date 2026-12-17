/**
 * The MCP server over stdio, as `src/main.ts` runs it, but with the options in the JSON of the first argument
 * (an ssh config file and a control socket folder of the test's own), and this process's environment and stderr.
 */
import type { McpServerOptions } from "../src/server.ts";
import { serveStdio } from "../src/stdio.ts";

await serveStdio({
  ...(JSON.parse(process.argv[2] ?? "") as Omit<McpServerOptions, "env" | "warn">),
  env: process.env,
  warn: (line) => process.stderr.write(`${line}\n`),
});
