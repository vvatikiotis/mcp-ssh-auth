import { userInfo } from "node:os";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { Effect, Result } from "effect";
import { loadConfig } from "./config.ts";
import { type HostsDeps, listHosts } from "./hosts.ts";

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

const errorResult = (message: string): CallToolResult => ({
  isError: true,
  content: [{ type: "text", text: message }],
});

export async function startMcpServer(options: ServerOptions): Promise<McpServerHandle> {
  const config = await Effect.runPromise(Effect.result(loadConfig(options.configFile)));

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
  const hostsDeps: HostsDeps = {
    ssh: {
      ...(options.sshConfigFile === undefined ? {} : { file: options.sshConfigFile }),
      scannedFile: options.sshConfigFile ?? join(userInfo().homedir, ".ssh", "config"),
      localUser: userInfo().username,
    },
    passStore: options.passStore,
    isConnectionOpen: () => false,
  };
  server.setRequestHandler(CallToolRequestSchema, async (): Promise<CallToolResult> => {
    if (Result.isFailure(config)) return errorResult(config.failure.message);
    const hosts = await Effect.runPromise(listHosts(config.success, hostsDeps));
    return { content: [{ type: "text", text: JSON.stringify(hosts, null, 2) }] };
  });
  return {
    connect: (transport) => server.connect(transport),
    close: () => server.close(),
  };
}
