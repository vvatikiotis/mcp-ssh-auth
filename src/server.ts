import { userInfo } from "node:os";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { Effect, Result } from "effect";
import packageJson from "../package.json" with { type: "json" };
import { type Config, loadConfig } from "./config.ts";
import { makeControlDir } from "./control-dir.ts";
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

/** What a tool's handler gets once the MCP server started cleanly. */
interface ToolContext {
  readonly config: Config;
  readonly hosts: HostsDeps;
}

/** One of the MCP server's tools: its MCP listing and a handler that returns the result text. */
interface ToolSpec {
  readonly listing: Tool;
  readonly run: (context: ToolContext) => Effect.Effect<string>;
}

const noArguments = { type: "object" as const, properties: {}, additionalProperties: false };

const tools: ReadonlyArray<ToolSpec> = [
  {
    listing: {
      name: "ssh_hosts",
      description:
        "List the Hosts in the Allowlist: for each, the Login user, the Route (address and via) from ~/.ssh/config, " +
        "whether sudo is allowed, the login method, and whether a Connection is open. Reads no Credential.",
      inputSchema: noArguments,
      annotations: { readOnlyHint: true },
    },
    run: ({ config, hosts }) =>
      listHosts(config, hosts).pipe(Effect.map((listing) => JSON.stringify(listing, null, 2))),
  },
];

const errorResult = (message: string): CallToolResult => ({
  isError: true,
  content: [{ type: "text", text: message }],
});

/**
 * Start the MCP server: read the config file and set up the control socket folder, once. If either
 * fails, the MCP server still starts and every tool call fails with that error.
 */
export async function startMcpServer(options: ServerOptions): Promise<McpServerHandle> {
  const started = await Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        const config = yield* loadConfig(options.configFile);
        yield* makeControlDir(options.controlDir);
        const hosts: HostsDeps = {
          ssh: {
            ...(options.sshConfigFile === undefined ? {} : { file: options.sshConfigFile }),
            scannedFile: options.sshConfigFile ?? join(userInfo().homedir, ".ssh", "config"),
            localUser: userInfo().username,
          },
          passStore: options.passStore,
          isConnectionOpen: () => false,
        };
        return { config, hosts } satisfies ToolContext;
      }),
    ),
  );

  const server = new Server(
    { name: "ssh-secrets-mcp", version: packageJson.version },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: tools.map((t) => t.listing) }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
    const tool = tools.find((t) => t.listing.name === request.params.name);
    if (!tool) return errorResult(`Unknown tool '${request.params.name}'.`);
    if (Result.isFailure(started)) return errorResult(started.failure.message);
    const text = await Effect.runPromise(tool.run(started.success), { signal: extra.signal });
    return { content: [{ type: "text", text }] };
  });

  return {
    connect: (transport) => server.connect(transport),
    close: () => server.close(),
  };
}
