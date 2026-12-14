import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { startMcpServer } from "../src/server.ts";

export interface FixtureOptions {
  /** Contents of config.yaml; `null` leaves the file missing. */
  readonly config: string | null;
  /** Contents of the ssh config file that `ssh -G` reads. */
  readonly sshConfig?: string;
  /** Names of entries in the `pass` store, e.g. `egov/vm8/egov`. */
  readonly passEntries?: ReadonlyArray<string>;
  /** Runs before the MCP server starts, with the paths it will use. */
  readonly beforeStart?: (paths: { readonly controlDir: string }) => Promise<void>;
  /** ssh's `ControlPersist` value for Connections, instead of 30 minutes. */
  readonly idleTimeout?: string;
}

export interface Fixture {
  readonly dir: string;
  readonly configFile: string;
  readonly controlDir: string;
  readonly client: Client;
  readonly callTool: (name: string, args?: Record<string, unknown>) => Promise<CallToolResult>;
  readonly close: () => Promise<void>;
}

/** An MCP server in this process, with its config file, ssh config and `pass` store in a temporary folder. */
export async function startFixture(options: FixtureOptions): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "ssh-secrets-mcp-test-"));
  const configFile = join(dir, "config", "config.yaml");
  const sshConfigFile = join(dir, "ssh_config");
  const passStore = join(dir, "password-store");
  await mkdir(dirname(configFile), { recursive: true });
  if (options.config !== null) await writeFile(configFile, options.config);
  await writeFile(sshConfigFile, options.sshConfig ?? "");
  await mkdir(passStore, { recursive: true });
  for (const entry of options.passEntries ?? []) {
    const file = join(passStore, `${entry}.gpg`);
    await mkdir(dirname(file), { recursive: true });
    // Unreadable: ssh_hosts must find entries by name, never by reading or decrypting them.
    await writeFile(file, "not really encrypted", { mode: 0o000 });
  }

  const controlDir = join(dir, "control");
  await options.beforeStart?.({ controlDir });
  const server = await startMcpServer({
    configFile,
    sshConfigFile,
    passStore,
    controlDir,
    ...(options.idleTimeout === undefined ? {} : { idleTimeout: options.idleTimeout }),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);

  return {
    dir,
    configFile,
    controlDir,
    client,
    callTool: async (name, args = {}) => (await client.callTool({ name, arguments: args })) as CallToolResult,
    close: async () => {
      await client.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** The text of a tool result. */
export const textOf = (result: CallToolResult): string =>
  result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
