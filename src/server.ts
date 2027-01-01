import { dirname, join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Clock, Effect, type FileSystem, Layer, Result, Schema } from "effect";
import type { SecureRandom } from "effect/crypto";
import packageJson from "../package.json" with { type: "json" };
import { API_TIMEOUT_MS, type Api, makeApi, WRITE_METHODS } from "./api.ts";
import { httpWarnings } from "./api-profiles.ts";
import { readAskpass } from "./askpass.ts";
import { type Config, loadConfig } from "./config.ts";
import { type Connections, type HostRequest, makeConnections } from "./connections.ts";
import { decodeArgs, inputSchema, rule } from "./tool-args.ts";
import { ToolError, type ToolResult } from "./tool-result.ts";
import { makeControlDir } from "./control-dir.ts";
import { type CredentialsOptions, GPG_FOLDER, READ_TIMEOUT_MS, SEARCH_FOLDERS } from "./credentials.ts";
import { type HostsOptions, listHosts } from "./hosts.ts";
import { makeTransfers, TRANSFER_MAX_BYTES, TRANSFER_TIMEOUT_MS, type Transfers } from "./transfer.ts";

export interface McpServerOptions {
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
  /** The Operator's home folder: HOME for `pass`, where `~/.gnupg` is, and where ssh expands `~` in `~/.ssh/config`. */
  readonly home: string;
  /** The local username, which ssh falls back to when no `User` is set. */
  readonly localUser: string;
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
  /** The program run as `ssh -G`. Default: SSH_BIN. Tests only. */
  readonly sshGBin?: string;
  /** The file system every file operation goes through. Default: Node's (`NodeFileSystem.layer`). Tests only. */
  readonly fileSystem?: Layer.Layer<FileSystem.FileSystem>;
  /** The source of every random name and tag. Default: Node's secure one (`NodeCrypto.layerSecureRandom`). Tests only. */
  readonly secureRandom?: Layer.Layer<SecureRandom.SecureRandom>;
  /** The clock every time limit and expiry of the MCP server's Effects reads. Default: Effect's own. Tests only. */
  readonly clock?: Clock.Clock;
  /** The MCP server's environment, which every ssh it starts inherits, with `PATH` set to SAFE_PATH. */
  readonly env: NodeJS.ProcessEnv;
  /** Writes one line to the MCP server's stderr, such as a clean-up that failed. */
  readonly warn: (line: string) => void;
}

const DEFAULT_IDLE_TIMEOUT = "30m";

export interface McpServerHandle {
  readonly connect: (transport: Transport) => Promise<void>;
  readonly close: () => Promise<void>;
}

/** What a tool's handler gets once the MCP server started cleanly. */
interface ToolContext {
  readonly config: Config;
  readonly hosts: HostsOptions;
  readonly connections: Connections;
  readonly transfers: Transfers;
  readonly api: Api;
}

/** One of the MCP server's tools: its MCP listing and a handler that checks its arguments and runs it. */
interface ToolSpec {
  readonly listing: Tool;
  readonly run: (context: ToolContext, args: unknown) => Effect.Effect<ToolResult, ToolError, FileSystem.FileSystem | SecureRandom.SecureRandom>;
}

/** The Allowlist entry a call names, if `host` is in the Allowlist. */
const hostRequest = (config: Config, host: string): HostRequest => ({
  host,
  entry: config.hosts.find((h) => h.alias === host),
});

const Host = Schema.String.annotate({ description: "A Host alias from the Allowlist (see ssh_hosts)." });
const Profile = Schema.String.annotate({ description: "An API profile from the config file." });
const ApiPath = Schema.String.annotate({ description: "The path after the profile's base URL, starting with /, with its query string." });
const RemotePath = Schema.String.annotate({ description: "The absolute path of the file on the Host." });
const PutLocalPath = Schema.String.annotate({ description: "The local file, relative to the working directory." });
const GetLocalPath = Schema.String.annotate({
  description: "The local file to write, relative to the working directory. Its folder must exist.",
});
const Mode = Schema.String.annotate({
  description: "Octal mode of a new file, such as 0640; default 0644. Refused for an existing file.",
});
const Overwrite = Schema.Boolean.annotate({ description: "Replace an existing local file. Default false." });

/** `ssh_run`'s timeout in seconds: a whole number from 1 to 120, 60 when not given. */
const RUN_TIMEOUT = { default: 60, max: 120 };
const TIMEOUT_RULE = `timeout must be a whole number of seconds from 1 to ${RUN_TIMEOUT.max}`;
const timeoutRule = rule(TIMEOUT_RULE, (given) => `${TIMEOUT_RULE}; got ${JSON.stringify(given)}. Nothing was run.`);
const Timeout = (description: string) =>
  Schema.Number.annotate({ ...timeoutRule, description })
    .check(Schema.isInt(timeoutRule), Schema.isBetween({ minimum: 1, maximum: RUN_TIMEOUT.max }, timeoutRule));

const NoArgs = Schema.Struct({}).check(
  Schema.makeFilter((args) => Object.keys(args).slice(0, 1).map((key) => ({ path: [key], issue: "Expected no excess property" }))),
);
const HostArgs = Schema.Struct({ host: Host });
const ConnectArgs = Schema.Struct({
  host: Host,
  address: Schema.String.annotate({ description: "hostname:port, as ssh_hosts reports it." }),
  via: Schema.optionalKey(
    Schema.String.annotate({ description: "The ProxyJump or ProxyCommand, as ssh_hosts reports it. Omit when there is none." }),
  ),
});
const RunArgs = Schema.Struct({
  host: Host,
  command: Schema.String.annotate({ description: "The shell command to run on the Host." }),
  timeout: Schema.optionalKey(
    Timeout(
      `Seconds; default ${RUN_TIMEOUT.default}, at most ${RUN_TIMEOUT.max}. On timeout the local client is killed; the remote process may keep running.`,
    ),
  ),
});
const RunSudoArgs = Schema.Struct({
  host: Host,
  command: Schema.String.annotate({ description: "The shell command to run as root on the Host (run by /bin/sh)." }),
  timeout: Schema.optionalKey(
    Timeout(
      `Seconds; default ${RUN_TIMEOUT.default}, at most ${RUN_TIMEOUT.max}. Reading the password does not count. On timeout the local client is killed; the remote process may keep running.`,
    ),
  ),
});
const PutArgs = Schema.Struct({
  host: Host,
  local_path: PutLocalPath,
  remote_path: RemotePath,
  mode: Schema.optionalKey(Mode),
});
const PutSudoArgs = Schema.Struct({
  ...PutArgs.fields,
  owner: Schema.optionalKey(
    Schema.String.annotate({
      description: "Owner of a new file: user or user:group, such as www-data:www-data; default root:root. Refused for an existing file.",
    }),
  ),
});
const GetArgs = Schema.Struct({
  host: Host,
  remote_path: RemotePath,
  local_path: GetLocalPath,
  overwrite: Schema.optionalKey(Overwrite),
});
const ApiGetArgs = Schema.Struct({ profile: Profile, path: ApiPath });
/**
 * `api_write`'s method. GET, and a method of `WRITE_METHODS` in another letter case, get their own text; any other
 * value gets the usual "Invalid arguments for …", worded as Effect words a value outside the list.
 */
const WriteMethod = Schema.Literals(WRITE_METHODS).annotate({
  description: "The HTTP method.",
  ...rule(`Expected ${WRITE_METHODS.map((m) => JSON.stringify(m)).join(" | ")}`, (given) => {
    const capitals = typeof given === "string" ? given.toUpperCase() : undefined;
    if (capitals === "GET") return "api_write does not send GET; use api_get. Nothing was sent.";
    if (WRITE_METHODS.some((m) => m === capitals)) return `Use the method in capitals: ${capitals}. Nothing was sent.`;
    return undefined;
  }),
});
const ApiWriteArgs = Schema.Struct({
  profile: Profile,
  method: WriteMethod,
  path: ApiPath,
  body: Schema.optionalKey(Schema.String.annotate({ description: "The request body, as text. Omit for none." })),
  content_type: Schema.optionalKey(
    Schema.String.annotate({ description: "The body's Content-Type; default application/json. Only with a body." }).check(
      Schema.isPattern(/^[\x20-\x7e]*$/, rule("content_type must hold only printable ASCII characters. Nothing was sent.")),
    ),
  ),
}).check(
  Schema.makeFilter(
    (args) => args.body !== undefined || args.content_type === undefined,
    rule("content_type is set but there is no body. Nothing was sent."),
  ),
);

/** One of the MCP server's tools: its MCP listing, its arguments, and what it does with them. */
const tool = <S extends Schema.ConstraintDecoder<unknown>>(
  listing: Omit<Tool, "inputSchema">,
  args: S,
  run: (context: ToolContext, args: S["Type"]) => Effect.Effect<ToolResult, ToolError, FileSystem.FileSystem | SecureRandom.SecureRandom>,
): ToolSpec => ({
  listing: { ...listing, inputSchema: inputSchema(args) },
  run: (context, raw) => decodeArgs(listing.name, args, raw).pipe(Effect.flatMap((decoded) => run(context, decoded))),
});

const TRANSFER_RULES =
  `Single regular files only, up to ${TRANSFER_MAX_BYTES / 1024 / 1024} MB; for a folder, pack an archive with ssh_run and tar. ` +
  "The local path is relative to the working directory and must stay inside it. Returns paths, size and SHA-256, never the contents.";

/** `ssh_connect` and `ssh_connect_root`: the same rules, for a Login user that is not root or that is. */
const connectTool = (name: string, description: string, root: boolean): ToolSpec =>
  tool({ name, description }, ConnectArgs, ({ config, connections }, { host, address, via }) =>
    connections
      .connect({ ...hostRequest(config, host), address, via, root })
      .pipe(Effect.map(({ text }) => ({ text: [text, ...httpWarnings(config.api, host)].join("\n") }))),
  );

const tools: ReadonlyArray<ToolSpec> = [
  tool(
    {
      name: "ssh_hosts",
      description:
        "List the Hosts in the Allowlist: for each, the Login user, the Route (address and via) from ~/.ssh/config, " +
        "whether sudo is allowed, whether a Connection is open, and the login method: key-only, keys, or keys then password. " +
        "For key-only and keys, login_note says what that means for login and sudo. Reads no Credential.",
      annotations: { readOnlyHint: true },
    },
    NoArgs,
    ({ config, hosts }) => listHosts(config, hosts).pipe(Effect.map((listing) => ({ text: JSON.stringify(listing, null, 2) }))),
  ),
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
  tool(
    {
      name: "ssh_run",
      description:
        "Run a shell command as the Login user on a Host with an open Connection (call ssh_connect first). " +
        "Returns combined stdout and stderr, then [exit N]. Non-interactive: no TTY. For jobs longer than the " +
        "timeout, start them in the background (nohup … &) and check on them later.",
    },
    RunArgs,
    ({ connections }, { host, command, timeout }) => connections.run(host, command, (timeout ?? RUN_TIMEOUT.default) * 1000),
  ),
  tool(
    {
      name: "ssh_run_sudo",
      description:
        "Run a shell command as root through sudo on a Host with an open Connection (call ssh_connect first), when its " +
        "Allowlist entry allows sudo. The MCP server gives sudo the Login user's password; the command cannot read it, " +
        "and gets no stdin. Returns combined stdout and stderr, then [exit N]. Output that contains the sudo password " +
        "is withheld and the Connection closed. Same timeout and limits as ssh_run.",
    },
    RunSudoArgs,
    ({ config, connections }, { host, command, timeout }) =>
      connections.runSudo({ ...hostRequest(config, host), command, timeoutMs: (timeout ?? RUN_TIMEOUT.default) * 1000 }),
  ),
  tool(
    {
      name: "ssh_put",
      description:
        "Upload one local file to an absolute path on a Host with an open Connection, as the Login user. An existing " +
        "remote file is backed up to ~/.ssh-secrets-mcp-backups/<time the Connection opened>/… on the Host and " +
        "overwritten in place, keeping its owner, group and mode; only its first backup on a Connection is kept. A new " +
        "file gets mode (default 0644). The SHA-256 is checked on the Host, and " +
        `a failed write is undone. The remote folder must exist. ${TRANSFER_RULES}`,
    },
    PutArgs,
    ({ config, transfers }, { host, local_path, remote_path, mode }) =>
      transfers.put({ ...hostRequest(config, host), localPath: local_path, remotePath: remote_path, mode }),
  ),
  tool(
    {
      name: "ssh_get",
      description:
        "Download one file from an absolute path on a Host with an open Connection, as the Login user, to a local path. " +
        `An existing local file is replaced only with overwrite: true; a failed download leaves it unchanged. ${TRANSFER_RULES}`,
    },
    GetArgs,
    ({ config, transfers }, { host, remote_path, local_path, overwrite }) =>
      transfers.get({
        ...hostRequest(config, host),
        remotePath: remote_path,
        localPath: local_path,
        overwrite: overwrite ?? false,
        sudo: false,
      }),
  ),
  tool(
    {
      name: "ssh_put_sudo",
      description:
        "Upload one local file to an absolute path on a Host with an open Connection, through sudo (as root), when its " +
        "Allowlist entry allows sudo: for files the Login user cannot write. The MCP server gives sudo the Login user's " +
        "password. An existing remote file is backed up to /var/backups/ssh-secrets-mcp/<time the Connection opened>/… " +
        "on the Host and overwritten in place, keeping its owner, group and mode; only its first backup on a Connection " +
        "is kept. A new file gets mode (default 0644) and owner (default " +
        "root:root). The SHA-256 is checked on the Host, and a failed write is undone. The remote folder must exist. " +
        `Output that contains the sudo password is withheld and the Connection closed. ${TRANSFER_RULES}`,
    },
    PutSudoArgs,
    ({ config, transfers }, { host, local_path, remote_path, mode, owner }) =>
      transfers.put({ ...hostRequest(config, host), localPath: local_path, remotePath: remote_path, mode, sudo: { owner } }),
  ),
  tool(
    {
      name: "ssh_get_sudo",
      description:
        "Download one file from an absolute path on a Host with an open Connection, through sudo (as root), to a local " +
        "path, when its Allowlist entry allows sudo: for files the Login user cannot read. The MCP server gives sudo the " +
        "Login user's password. An existing local file is replaced only with overwrite: true; a failed download leaves " +
        "it unchanged. A file that contains the sudo password is not written, and the Connection stays open; error text " +
        `that contains it is withheld, and the Connection closed. ${TRANSFER_RULES}`,
    },
    GetArgs,
    ({ config, transfers }, { host, remote_path, local_path, overwrite }) =>
      transfers.get({
        ...hostRequest(config, host),
        remotePath: remote_path,
        localPath: local_path,
        overwrite: overwrite ?? false,
        sudo: true,
      }),
  ),
  tool(
    {
      name: "api_get",
      description:
        "GET a path on an API profile's REST API. The MCP server sends the request through an SSH forward on the " +
        "Connection to the profile's Host (call ssh_connect first) and adds the profile's Credential itself; no other " +
        "header can be set. Returns the HTTP status, then the response body as text; never the response headers. " +
        "4xx and 5xx are error results. Redirects are not followed. A binary response fails: use ssh_get for files. " +
        "Output that contains the Credential is withheld, and the profile blocked until the MCP server restarts.",
      annotations: { readOnlyHint: true },
    },
    ApiGetArgs,
    ({ api }, { profile, path }) => api.get(profile, path),
  ),
  tool(
    {
      name: "api_write",
      description:
        "POST, PUT, PATCH or DELETE a path on an API profile's REST API. The MCP server sends the request through an SSH " +
        "forward on the Connection to the profile's Host (call ssh_connect first) and adds the profile's Credential " +
        "itself; only the method, path, body and Content-Type can be set, no other header. The body is text; with a " +
        "body and no content_type, Content-Type is application/json. Returns the HTTP status, then the response body " +
        "as text; never the response headers. 4xx and 5xx are error results. Redirects are not followed. Output that " +
        "contains the Credential is withheld, and the profile blocked until the MCP server restarts. If the call fails " +
        "after sending, times out or is aborted, the API may still have applied the change; check before repeating it.",
    },
    ApiWriteArgs,
    ({ api }, { profile, method, path, body, content_type }) =>
      api.write({
        profile,
        method,
        path,
        ...(body === undefined ? {} : { body }),
        ...(content_type === undefined ? {} : { contentType: content_type }),
      }),
  ),
  tool({ name: "ssh_close", description: "Close the Connection to a Host." }, HostArgs, ({ connections }, { host }) =>
    connections.close(host),
  ),
];

const errorResult = (message: string): CallToolResult => ({
  isError: true,
  content: [{ type: "text", text: message }],
});

/**
 * Start the MCP server: set up the control socket folder (which also cleans up after processes that ended without
 * closing their Connections) and read the config file, once. If either fails, the MCP server still starts and every
 * tool call fails with that error; a config file problem is reported first. Reading the askpass helper comes before
 * both; if it fails, startMcpServer rejects with the Node error.
 */
export async function startMcpServer(options: McpServerOptions): Promise<McpServerHandle> {
  const fileSystem = options.fileSystem ?? NodeFileSystem.layer;
  const services = Layer.mergeAll(
    fileSystem,
    options.secureRandom ?? NodeCrypto.layerSecureRandom,
    options.clock === undefined ? Layer.empty : Layer.succeed(Clock.Clock, options.clock),
  );
  const askpass = await Effect.runPromise(readAskpass.pipe(Effect.provide(fileSystem)));
  const controlDirResult = await Effect.runPromise(
    Effect.result(makeControlDir(options.controlDir, { env: options.env, warn: options.warn })).pipe(Effect.provide(services)),
  );
  const started = await Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        const config = yield* loadConfig(options.configFile);
        const controlDir = yield* Effect.fromResult(controlDirResult);
        const ssh = {
          ...(options.sshConfigFile === undefined ? {} : { file: options.sshConfigFile }),
          scannedFile: options.sshConfigFile ?? join(options.home, ".ssh", "config"),
          localUser: options.localUser,
          home: options.home,
          ...(options.sshGBin === undefined ? {} : { sshGBin: options.sshGBin }),
          env: options.env,
        };
        const passStore = config.passStore ?? options.passStore;
        const credentials: CredentialsOptions = {
          home: options.home,
          passStore,
          ...(config.passPath === undefined ? {} : { passPath: config.passPath }),
          ...(config.gpgPath === undefined ? {} : { gpgPath: config.gpgPath }),
          searchFolders: options.searchFolders ?? SEARCH_FOLDERS,
          gpgFolder: join(controlDir.subfolder, GPG_FOLDER),
          warn: options.warn,
        };
        const connections = makeConnections({
          configFile: options.configFile,
          ssh,
          credentials,
          readTimeoutMs: options.readTimeoutMs ?? READ_TIMEOUT_MS,
          controlDir,
          idleTimeout: options.idleTimeout ?? DEFAULT_IDLE_TIMEOUT,
          warn: options.warn,
          askpass,
        });
        const hosts: HostsOptions = { ssh, passStore, isConnectionOpen: connections.isOpen };
        const transfers = makeTransfers({
          connections,
          env: options.env,
          localPaths: {
            workingDir: options.workingDir ?? process.cwd(),
            home: options.home,
            forbidden: [
              passStore,
              controlDir.path,
              dirname(options.configFile),
              ...[config.passPath, config.gpgPath].flatMap((file) => (file === undefined ? [] : [dirname(file)])),
            ],
          },
          timeoutMs: options.transferTimeoutMs ?? TRANSFER_TIMEOUT_MS,
          warn: options.warn,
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
    ).pipe(Effect.provide(fileSystem)),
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
        Effect.provide(services),
      ),
      { signal: extra.signal },
    );
    return result.isError ? errorResult(result.text) : { content: [{ type: "text", text: result.text }] };
  });

  return {
    connect: (transport) => server.connect(transport),
    close: async () => {
      await server.close();
      if (Result.isSuccess(started)) {
        await Effect.runPromise(started.success.connections.closeAll().pipe(Effect.provide(fileSystem)));
      }
      if (Result.isSuccess(controlDirResult)) await Effect.runPromise(controlDirResult.success.remove());
    },
  };
}
