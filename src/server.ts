import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { Effect, Result, Schema } from "effect";
import packageJson from "../package.json" with { type: "json" };
import { API_TIMEOUT_MS, type Api, makeApi } from "./api.ts";
import { type Config, loadConfig } from "./config.ts";
import { type Connections, makeConnections, ToolError, type ToolResult } from "./connections.ts";
import { makeControlDir } from "./control-dir.ts";
import { type CredentialsOptions, READ_TIMEOUT_MS, SEARCH_FOLDERS } from "./credentials.ts";
import { type HostsDeps, listHosts } from "./hosts.ts";
import { makeTransfers, TRANSFER_MAX_BYTES, TRANSFER_TIMEOUT_MS, type Transfers } from "./transfer.ts";

export interface ServerOptions {
  /** The config file, read once at start. */
  readonly configFile: string;
  /** An ssh config file passed to ssh with `-F`. Unset: ssh reads its usual files. */
  readonly sshConfigFile?: string;
  /** The `pass` store folder, unless the config file sets `pass_store`. */
  readonly passStore: string;
  /** The control socket folder. */
  readonly controlDir: string;
  /** How long a Connection stays open with no use, as ssh's `ControlPersist` value. Default 30 minutes. */
  readonly idleTimeout?: string;
  /** The Operator's home folder: HOME for `pass`, and where `~/.gnupg` is. Default: the OS user's. */
  readonly home?: string;
  /** The folders searched for `pass` and `gpg`. Default: SEARCH_FOLDERS. */
  readonly searchFolders?: ReadonlyArray<string>;
  /** How long reading a `pass` entry may take, in milliseconds. Default 60 s. */
  readonly readTimeoutMs?: number;
  /** The folder local transfer paths must be inside. Default: the folder the harness started the MCP server in. */
  readonly workingDir?: string;
  /** How long one file transfer may take, in milliseconds. Default 120 s. */
  readonly transferTimeoutMs?: number;
  /** How long one API request may take, in milliseconds. Default 15 s. */
  readonly apiTimeoutMs?: number;
}

const DEFAULT_IDLE_TIMEOUT = "30m";

export interface McpServerHandle {
  readonly connect: (transport: Transport) => Promise<void>;
  readonly close: () => Promise<void>;
}

/** What a tool's handler gets once the MCP server started cleanly. */
interface ToolContext {
  readonly config: Config;
  readonly hosts: HostsDeps;
  readonly connections: Connections;
  readonly transfers: Transfers;
  readonly api: Api;
}

/** One of the MCP server's tools: its MCP listing and a handler that checks its arguments and runs it. */
interface ToolSpec {
  readonly listing: Tool;
  readonly run: (context: ToolContext, args: unknown) => Effect.Effect<ToolResult, ToolError>;
}

const noArguments = { type: "object" as const, properties: {}, additionalProperties: false };

const hostProperty = { type: "string", description: "A Host alias from the Allowlist (see ssh_hosts)." };

/** Check a tool's arguments; on a mismatch the call fails without doing anything. */
const decodeArgs = <S extends Schema.Top>(tool: string, schema: S, args: unknown) =>
  Schema.decodeUnknownEffect(schema)(args ?? {}, { onExcessProperty: "error" }).pipe(
    Effect.mapError((e) => new ToolError({ message: `Invalid arguments for ${tool}: ${e.message.replace(/\n\s*/g, " ")}` })),
  ) as Effect.Effect<S["Type"], ToolError>;

const HostArgs = Schema.Struct({ host: Schema.String });
const ApiGetArgs = Schema.Struct({ profile: Schema.String, path: Schema.String });
const WRITE_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;
const ApiWriteArgs = Schema.Struct({
  profile: Schema.String,
  method: Schema.Literals(WRITE_METHODS),
  path: Schema.String,
  body: Schema.optionalKey(Schema.String),
  content_type: Schema.optionalKey(Schema.String),
});

const profileProperty = { type: "string", description: "An API profile from the config file." };
const ConnectArgs = Schema.Struct({ host: Schema.String, address: Schema.String, via: Schema.optionalKey(Schema.String) });
const RunArgs = Schema.Struct({ host: Schema.String, command: Schema.String, timeout: Schema.optionalKey(Schema.Unknown) });
const PutArgs = Schema.Struct({
  host: Schema.String,
  local_path: Schema.String,
  remote_path: Schema.String,
  mode: Schema.optionalKey(Schema.String),
});
const PutSudoArgs = Schema.Struct({
  host: Schema.String,
  local_path: Schema.String,
  remote_path: Schema.String,
  mode: Schema.optionalKey(Schema.String),
  owner: Schema.optionalKey(Schema.String),
});
const GetArgs = Schema.Struct({
  host: Schema.String,
  remote_path: Schema.String,
  local_path: Schema.String,
  overwrite: Schema.optionalKey(Schema.Boolean),
});

const TRANSFER_RULES =
  `Single regular files only, up to ${TRANSFER_MAX_BYTES / 1024 / 1024} MB; for a folder, pack an archive with ssh_run and tar. ` +
  "The local path is relative to the working directory and must stay inside it. Returns paths, size and SHA-256, never the contents.";

/** `ssh_run`'s timeout in seconds: a whole number from 1 to 120, 60 when not given. */
const RUN_TIMEOUT = { default: 60, max: 120 };

const runTimeout = (value: unknown) =>
  value === undefined
    ? Effect.succeed(RUN_TIMEOUT.default)
    : typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= RUN_TIMEOUT.max
      ? Effect.succeed(value)
      : Effect.fail(
          new ToolError({
            message: `timeout must be a whole number of seconds from 1 to ${RUN_TIMEOUT.max}; got ${JSON.stringify(value)}. Nothing was run.`,
          }),
        );

/** `ssh_connect` and `ssh_connect_root`: the same rules, for a Login user that is not root or that is. */
const connectTool = (name: string, description: string, root: boolean): ToolSpec => ({
  listing: {
    name,
    description,
    inputSchema: {
      type: "object",
      properties: {
        host: hostProperty,
        address: { type: "string", description: "hostname:port, as ssh_hosts reports it." },
        via: { type: "string", description: "The ProxyJump or ProxyCommand, as ssh_hosts reports it. Omit when there is none." },
      },
      required: ["host", "address"],
      additionalProperties: false,
    },
  },
  run: ({ config, connections }, args) =>
    Effect.gen(function* () {
      const { host, address, via } = yield* decodeArgs(name, ConnectArgs, args);
      const entry = config.hosts.find((h) => h.alias === host);
      return yield* connections.connect({ entry, host, address, via, root });
    }),
});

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
      listHosts(config, hosts).pipe(Effect.map((listing) => ({ text: JSON.stringify(listing, null, 2) }))),
  },
  connectTool(
    "ssh_connect",
    "Open a Connection to a Host in the Allowlist. State the Route exactly as ssh_hosts reports it: address " +
      "(hostname:port) and via (the ProxyJump or ProxyCommand; leave it out when ssh_hosts shows none). " +
      "A root Login user (named root, or with user id 0) needs ssh_connect_root instead.",
    false,
  ),
  connectTool(
    "ssh_connect_root",
    "Open a Connection to a Host in the Allowlist whose Login user is root (named root, or with user id 0). " +
      "Every ssh_run on it runs as root. State the Route exactly as ssh_hosts reports it: address (hostname:port) " +
      "and via (the ProxyJump or ProxyCommand; leave it out when ssh_hosts shows none). " +
      "A Login user that is not root needs ssh_connect instead.",
    true,
  ),
  {
    listing: {
      name: "ssh_run",
      description:
        "Run a shell command as the Login user on a Host with an open Connection (call ssh_connect first). " +
        "Returns combined stdout and stderr, then [exit N]. Non-interactive: no TTY. For jobs longer than the " +
        "timeout, start them in the background (nohup … &) and check on them later.",
      inputSchema: {
        type: "object",
        properties: {
          host: hostProperty,
          command: { type: "string", description: "The shell command to run on the Host." },
          timeout: {
            type: "integer",
            minimum: 1,
            maximum: RUN_TIMEOUT.max,
            description: `Seconds; default ${RUN_TIMEOUT.default}, at most ${RUN_TIMEOUT.max}. On timeout the local client is killed; the remote process may keep running.`,
          },
        },
        required: ["host", "command"],
        additionalProperties: false,
      },
    },
    run: ({ connections }, args) =>
      Effect.gen(function* () {
        const { host, command, timeout } = yield* decodeArgs("ssh_run", RunArgs, args);
        const seconds = yield* runTimeout(timeout);
        return yield* connections.run(host, command, seconds);
      }),
  },
  {
    listing: {
      name: "ssh_run_sudo",
      description:
        "Run a shell command as root through sudo on a Host with an open Connection (call ssh_connect first), when its " +
        "Allowlist entry allows sudo. The MCP server gives sudo the Login user's password; the command cannot read it, " +
        "and gets no stdin. Returns combined stdout and stderr, then [exit N]. Output that contains the sudo password " +
        "is withheld and the Connection closed. Same timeout and limits as ssh_run.",
      inputSchema: {
        type: "object",
        properties: {
          host: hostProperty,
          command: { type: "string", description: "The shell command to run as root on the Host (run by /bin/sh)." },
          timeout: {
            type: "integer",
            minimum: 1,
            maximum: RUN_TIMEOUT.max,
            description: `Seconds; default ${RUN_TIMEOUT.default}, at most ${RUN_TIMEOUT.max}. Reading the password does not count. On timeout the local client is killed; the remote process may keep running.`,
          },
        },
        required: ["host", "command"],
        additionalProperties: false,
      },
    },
    run: ({ config, connections }, args) =>
      Effect.gen(function* () {
        const { host, command, timeout } = yield* decodeArgs("ssh_run_sudo", RunArgs, args);
        const timeoutS = yield* runTimeout(timeout);
        const entry = config.hosts.find((h) => h.alias === host);
        return yield* connections.runSudo({ entry, host, command, timeoutS });
      }),
  },
  {
    listing: {
      name: "ssh_put",
      description:
        "Upload one local file to an absolute path on a Host with an open Connection, as the Login user. An existing " +
        "remote file is backed up to ~/.ssh-secrets-mcp-backups/<timestamp>/… on the Host and overwritten in place, " +
        "keeping its owner, group and mode; a new file gets mode (default 0644). The SHA-256 is checked on the Host, and " +
        `a failed write is undone. The remote folder must exist. ${TRANSFER_RULES}`,
      inputSchema: {
        type: "object",
        properties: {
          host: hostProperty,
          local_path: { type: "string", description: "The local file, relative to the working directory." },
          remote_path: { type: "string", description: "The absolute path of the file on the Host." },
          mode: {
            type: "string",
            description: "Octal mode of a new file, such as 0640; default 0644. Refused for an existing file.",
          },
        },
        required: ["host", "local_path", "remote_path"],
        additionalProperties: false,
      },
    },
    run: ({ transfers }, args) =>
      Effect.gen(function* () {
        const { host, local_path, remote_path, mode } = yield* decodeArgs("ssh_put", PutArgs, args);
        return yield* transfers.put({ host, localPath: local_path, remotePath: remote_path, mode });
      }),
  },
  {
    listing: {
      name: "ssh_get",
      description:
        "Download one file from an absolute path on a Host with an open Connection, as the Login user, to a local path. " +
        `An existing local file is replaced only with overwrite: true; a failed download leaves it unchanged. ${TRANSFER_RULES}`,
      inputSchema: {
        type: "object",
        properties: {
          host: hostProperty,
          remote_path: { type: "string", description: "The absolute path of the file on the Host." },
          local_path: { type: "string", description: "The local file to write, relative to the working directory. Its folder must exist." },
          overwrite: { type: "boolean", description: "Replace an existing local file. Default false." },
        },
        required: ["host", "remote_path", "local_path"],
        additionalProperties: false,
      },
    },
    run: ({ transfers }, args) =>
      Effect.gen(function* () {
        const { host, remote_path, local_path, overwrite } = yield* decodeArgs("ssh_get", GetArgs, args);
        return yield* transfers.get({ host, remotePath: remote_path, localPath: local_path, overwrite: overwrite ?? false });
      }),
  },
  {
    listing: {
      name: "ssh_put_sudo",
      description:
        "Upload one local file to an absolute path on a Host with an open Connection, through sudo (as root), when its " +
        "Allowlist entry allows sudo: for files the Login user cannot write. The MCP server gives sudo the Login user's " +
        "password. An existing remote file is backed up to /var/backups/ssh-secrets-mcp/<timestamp>/… on the Host and " +
        "overwritten in place, keeping its owner, group and mode; a new file gets mode (default 0644) and owner (default " +
        "root:root). The SHA-256 is checked on the Host, and a failed write is undone. The remote folder must exist. " +
        `Output that contains the sudo password is withheld and the Connection closed. ${TRANSFER_RULES}`,
      inputSchema: {
        type: "object",
        properties: {
          host: hostProperty,
          local_path: { type: "string", description: "The local file, relative to the working directory." },
          remote_path: { type: "string", description: "The absolute path of the file on the Host." },
          mode: {
            type: "string",
            description: "Octal mode of a new file, such as 0640; default 0644. Refused for an existing file.",
          },
          owner: {
            type: "string",
            description: "Owner of a new file: user or user:group, such as www-data:www-data; default root:root. Refused for an existing file.",
          },
        },
        required: ["host", "local_path", "remote_path"],
        additionalProperties: false,
      },
    },
    run: ({ config, transfers }, args) =>
      Effect.gen(function* () {
        const { host, local_path, remote_path, mode, owner } = yield* decodeArgs("ssh_put_sudo", PutSudoArgs, args);
        const entry = config.hosts.find((h) => h.alias === host);
        return yield* transfers.put({ host, localPath: local_path, remotePath: remote_path, mode, sudo: { entry, owner } });
      }),
  },
  {
    listing: {
      name: "ssh_get_sudo",
      description:
        "Download one file from an absolute path on a Host with an open Connection, through sudo (as root), to a local " +
        "path, when its Allowlist entry allows sudo: for files the Login user cannot read. The MCP server gives sudo the " +
        "Login user's password. An existing local file is replaced only with overwrite: true; a failed download leaves " +
        "it unchanged. A file or error text that contains the sudo password is withheld, not written, and the Connection " +
        `closed. ${TRANSFER_RULES}`,
      inputSchema: {
        type: "object",
        properties: {
          host: hostProperty,
          remote_path: { type: "string", description: "The absolute path of the file on the Host." },
          local_path: { type: "string", description: "The local file to write, relative to the working directory. Its folder must exist." },
          overwrite: { type: "boolean", description: "Replace an existing local file. Default false." },
        },
        required: ["host", "remote_path", "local_path"],
        additionalProperties: false,
      },
    },
    run: ({ config, transfers }, args) =>
      Effect.gen(function* () {
        const { host, remote_path, local_path, overwrite } = yield* decodeArgs("ssh_get_sudo", GetArgs, args);
        const entry = config.hosts.find((h) => h.alias === host);
        return yield* transfers.get({
          host,
          remotePath: remote_path,
          localPath: local_path,
          overwrite: overwrite ?? false,
          sudo: { entry },
        });
      }),
  },
  {
    listing: {
      name: "api_get",
      description:
        "GET a path on an API profile's REST API. The MCP server sends the request through an SSH forward on the " +
        "Connection to the profile's Host (call ssh_connect first) and adds the profile's Credential itself; no other " +
        "header can be set. Returns the HTTP status, then the response body as text; never the response headers. " +
        "4xx and 5xx are error results. Redirects are not followed. A binary response fails: use ssh_get for files. " +
        "Output that contains the Credential is withheld, and the profile blocked until the MCP server restarts.",
      inputSchema: {
        type: "object",
        properties: {
          profile: profileProperty,
          path: { type: "string", description: "The path after the profile's base URL, starting with /, with its query string." },
        },
        required: ["profile", "path"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    run: ({ api }, args) =>
      decodeArgs("api_get", ApiGetArgs, args).pipe(Effect.flatMap(({ profile, path }) => api.get(profile, path))),
  },
  {
    listing: {
      name: "api_write",
      description:
        "POST, PUT, PATCH or DELETE a path on an API profile's REST API. The MCP server sends the request through an SSH " +
        "forward on the Connection to the profile's Host (call ssh_connect first) and adds the profile's Credential " +
        "itself; only the method, path, body and Content-Type can be set, no other header. The body is text; with a " +
        "body and no content_type, Content-Type is application/json. Returns the HTTP status, then the response body " +
        "as text; never the response headers. 4xx and 5xx are error results. Redirects are not followed. Output that " +
        "contains the Credential is withheld, and the profile blocked until the MCP server restarts. If the call fails " +
        "after sending, times out or is aborted, the API may still have applied the change; check before repeating it.",
      inputSchema: {
        type: "object",
        properties: {
          profile: profileProperty,
          method: { type: "string", enum: [...WRITE_METHODS], description: "The HTTP method." },
          path: { type: "string", description: "The path after the profile's base URL, starting with /, with its query string." },
          body: { type: "string", description: "The request body, as text. Omit for none." },
          content_type: {
            type: "string",
            description: "The body's Content-Type; default application/json. Only with a body.",
          },
        },
        required: ["profile", "method", "path"],
        additionalProperties: false,
      },
    },
    run: ({ api }, args) =>
      decodeArgs("api_write", ApiWriteArgs, args).pipe(
        Effect.flatMap(({ profile, method, path, body, content_type }) =>
          api.write({
            profile,
            method,
            path,
            ...(body === undefined ? {} : { body }),
            ...(content_type === undefined ? {} : { contentType: content_type }),
          }),
        ),
      ),
  },
  {
    listing: {
      name: "ssh_close",
      description: "Close the Connection to a Host.",
      inputSchema: { type: "object", properties: { host: hostProperty }, required: ["host"], additionalProperties: false },
    },
    run: ({ connections }, args) =>
      decodeArgs("ssh_close", HostArgs, args).pipe(Effect.flatMap(({ host }) => connections.close(host))),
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
        const controlDir = yield* makeControlDir(options.controlDir);
        const ssh = {
          ...(options.sshConfigFile === undefined ? {} : { file: options.sshConfigFile }),
          scannedFile: options.sshConfigFile ?? join(userInfo().homedir, ".ssh", "config"),
          localUser: userInfo().username,
        };
        const passStore = config.passStore ?? options.passStore;
        const home = options.home ?? userInfo().homedir;
        const credentials: CredentialsOptions = {
          home,
          passStore,
          ...(config.passPath === undefined ? {} : { passPath: config.passPath }),
          ...(config.gpgPath === undefined ? {} : { gpgPath: config.gpgPath }),
          searchFolders: options.searchFolders ?? SEARCH_FOLDERS,
        };
        const connections = makeConnections({
          ssh,
          credentials,
          readTimeoutMs: options.readTimeoutMs ?? READ_TIMEOUT_MS,
          controlDir,
          idleTimeout: options.idleTimeout ?? DEFAULT_IDLE_TIMEOUT,
        });
        const hosts: HostsDeps = { ssh, passStore, isConnectionOpen: connections.isOpen };
        const transfers = makeTransfers({
          connections,
          localPaths: {
            workingDir: options.workingDir ?? process.cwd(),
            home,
            forbidden: [
              passStore,
              controlDir.path,
              dirname(options.configFile),
              ...[config.passPath, config.gpgPath].flatMap((file) => (file === undefined ? [] : [dirname(file)])),
            ],
          },
          timeoutMs: options.transferTimeoutMs ?? TRANSFER_TIMEOUT_MS,
        });
        const api = makeApi({
          profiles: config.api,
          connections,
          credentials,
          readTimeoutMs: options.readTimeoutMs ?? READ_TIMEOUT_MS,
          requestTimeoutMs: options.apiTimeoutMs ?? API_TIMEOUT_MS,
        });
        return { config, hosts, connections, transfers, api } satisfies ToolContext;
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
    const result = await Effect.runPromise(
      tool.run(started.success, request.params.arguments).pipe(
        Effect.catchTag("ToolError", (e) => Effect.succeed<ToolResult>({ text: e.message, isError: true })),
      ),
      { signal: extra.signal },
    );
    return result.isError ? errorResult(result.text) : { content: [{ type: "text", text: result.text }] };
  });

  return {
    connect: (transport) => server.connect(transport),
    close: async () => {
      await server.close();
      if (Result.isSuccess(started)) await Effect.runPromise(started.success.connections.closeAll());
    },
  };
}
