import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

export interface ServerOptions {
  /** The config file, read once at start. */
  readonly configFile: string;
  /** An ssh config file passed to ssh with `-F`. Unset: ssh reads its usual files. */
  readonly sshConfigFile?: string;
  /** The `pass` store folder. */
  readonly passStore: string;
  /** The control socket folder. */
  readonly controlDir: string;
}

export interface McpServerHandle {
  readonly connect: (transport: Transport) => Promise<void>;
  readonly close: () => Promise<void>;
}

export async function startMcpServer(_options: ServerOptions): Promise<McpServerHandle> {
  const server = new Server({ name: "ssh-secrets-mcp", version: "0.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [
      {
        name: "ssh_hosts",
        description: "",
        inputSchema: { type: "object" as const, properties: {} },
        annotations: { readOnlyHint: true },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, () => ({ content: [] }));
  return {
    connect: (transport) => server.connect(transport),
    close: () => server.close(),
  };
}
