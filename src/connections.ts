import { existsSync } from "node:fs";
import { join } from "node:path";
import { Clock, DateTime, Deferred, Effect, FileSystem, Redacted, Semaphore } from "effect";
import type { SecureRandom } from "effect/crypto";
import { writeAskpassCopy } from "./askpass.ts";
import type { AllowlistEntry } from "./config.ts";
import type { ControlDir } from "./control-dir.ts";
import { type CredentialsOptions, passCommand, readEntry } from "./credentials.ts";
import { cleanUp, codeOf, codeOrMessage, exists, nodeError } from "./files.ts";
import { cutForAgent } from "./output.ts";
import { findPassEntries, passCommandLine } from "./pass-store.ts";
import { randomText } from "./random-text.ts";
import { type RunResult, runProcess } from "./run-process.ts";
import {
  CONNECT_TIMEOUT_S,
  checkArgs,
  clientNotStarted,
  exitArgs,
  forwardArgs,
  type LoginMethod,
  masterArgs,
  masterNotClosed,
  runRemote,
  type ConnectionHandle,
} from "./ssh-args.ts";
import { sudoCommand } from "./shell.ts";
import {
  identityFileBlocks,
  type ResolvedHost,
  type Route,
  resolveHost,
  SAFE_PATH,
  SSH_BIN,
  type SshConfigOptions,
} from "./ssh-config.ts";
import { ToolError, type ToolResult } from "./tool-result.ts";
import { mustWithhold, mustWithholdBytes } from "./withheld.ts";

/**
 * The whole `ssh_connect` call is capped at this, in seconds: 1 s more than ssh's `ConnectTimeout`, so that when ssh
 * gives up on its own it prints its error line before the cap kills it.
 */
const CONNECT_CAP_S = CONNECT_TIMEOUT_S + 1;
const CONNECT_CAP_MS = CONNECT_CAP_S * 1000;
/** `ssh -O exit`, `-O check` and `-O forward` talk to a local socket only; they should return at once. */
const CONTROL_TIMEOUT_MS = 10_000;
/** What a "Cannot tell whether the Connection vanished" error says of a call whose outcome is unknown. */
export const COMMAND_OUTCOME_UNKNOWN = "The command may or may not have run.";

export interface ConnectionsOptions {
  /** The config file, for messages that send the Operator to it. */
  readonly configFile: string;
  readonly ssh: SshConfigOptions;
  /** Where `pass`, `gpg` and the `pass` store are. */
  readonly credentials: CredentialsOptions;
  /** Reading the Login user's entry may take this long. */
  readonly readTimeoutMs: number;
  readonly controlDir: ControlDir;
  /** ssh's `ControlPersist`: a Connection closes after this long idle. */
  readonly idleTimeout: string;
  /** Writes one line to the MCP server's stderr, such as a clean-up that failed. */
  readonly warn: (line: string) => void;
  /** The askpass helper's bytes, read once when the MCP server starts (readAskpass). */
  readonly askpass: Uint8Array;
}

/** What `ssh_put` and `ssh_put_sudo` recorded of a remote file on one Connection. */
export type FirstBackup =
  /** The backup that holds the file as it was before this Connection first changed it. */
  | { readonly _tag: "Kept"; readonly path: string }
  /** An upload on this Connection created the file, and succeeded. */
  | { readonly _tag: "Created" };

/** One upload of a remote file, holding the Connection's lock on that file. */
export interface Upload {
  /** What this Connection recorded of the file: unset if no upload on it that succeeded backed the file up or created it. */
  readonly recorded: FirstBackup | undefined;
  /** Records the file's first backup, or that this Connection created it. A file's first record stays. */
  readonly record: (first: FirstBackup) => Effect.Effect<void>;
}

/** What a transfer tool needs of an open Connection. */
export interface OpenConnection {
  readonly handle: ConnectionHandle;
  /** When the Connection opened, read once by `ssh_connect`: `ssh_put` and `ssh_put_sudo` back up into a folder named after it. */
  readonly openedAt: DateTime.Utc;
  /**
   * Runs `use`, one upload of `remotePath` by `ssh_put` or `ssh_put_sudo`, once no other upload of that path on this
   * Connection runs: both tools wait on the same lock, which `use` holds until it ends.
   */
  readonly upload: <A, E, R>(remotePath: string, use: (upload: Upload) => Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

const makeUpload = (): OpenConnection["upload"] => {
  const records = new Map<string, FirstBackup>();
  const locks = new Map<string, Semaphore.Semaphore>();
  return (remotePath, use) =>
    Effect.suspend(() => {
      const lock = locks.get(remotePath) ?? Semaphore.makeUnsafe(1);
      locks.set(remotePath, lock);
      return lock.withPermit(
        Effect.suspend(() =>
          use({
            recorded: records.get(remotePath),
            record: (first) =>
              Effect.sync(() => {
                if (!records.has(remotePath)) records.set(remotePath, first);
              }),
          }),
        ),
      );
    });
};

/** One Connection this MCP server opened. */
interface Connection extends OpenConnection {
  readonly route: Route;
  /** API forwards on this Connection: their local Unix socket, by the key the caller chose. */
  readonly forwards: Map<string, string>;
  /** One forward is added at a time, so two calls never add the same one twice. */
  readonly forwardLock: Semaphore.Semaphore;
}

/** Where an API forward goes, as seen from the Host. */
export interface ForwardRemote {
  readonly host: string;
  readonly port: number;
}

/** The Host alias a tool call names, and its Allowlist entry; `entry` is unset when `host` is not in the Allowlist. */
export interface HostRequest {
  readonly host: string;
  readonly entry: AllowlistEntry | undefined;
}

/** What `ssh_connect` and `ssh_connect_root` ask for. */
export interface ConnectRequest extends HostRequest {
  readonly address: string;
  readonly via: string | undefined;
  /** `ssh_connect_root`: the Login user must be root. `ssh_connect`: it must not be. */
  readonly root: boolean;
}

/** What `ssh_run_sudo` asks for. */
export interface RunSudoRequest extends HostRequest {
  readonly command: string;
  readonly timeoutMs: number;
}

/** What a `_sudo` tool runs with: the open Connection, and the Login user's sudo password. */
export interface SudoAccess {
  readonly connection: OpenConnection;
  readonly password: Redacted.Redacted<string>;
}

export interface Connections {
  /**
   * Whether a Connection to the alias is open, from the MCP server's own record. Never talks to the master,
   * so asking does not reset its idle timer. A Connection whose control socket is gone (ssh closed it after
   * the idle time, or it vanished) is dropped from the record. Fails, keeping the record, when its control socket
   * cannot be checked: the error names the socket and the error code.
   */
  readonly isOpen: (alias: string) => Effect.Effect<boolean, ToolError, FileSystem.FileSystem>;
  /**
   * After a request through a forward failed: whether the Connection vanished. It did when its control socket is gone,
   * or when `ssh -O check` finds no master behind it; it is then dropped from the record. In doubt it is false.
   */
  readonly vanishedAfterRequest: (alias: string) => Effect.Effect<boolean, never, FileSystem.FileSystem>;
  readonly connect: (request: ConnectRequest) => Effect.Effect<ToolResult, ToolError, FileSystem.FileSystem | SecureRandom.SecureRandom>;
  readonly run: (host: string, command: string, timeoutMs: number) => Effect.Effect<ToolResult, ToolError, FileSystem.FileSystem>;
  /**
   * Run a command through sudo, with the password from the Login user's `pass` entry on stdin. A result that
   * contains the password is withheld, and the Connection is closed.
   */
  readonly runSudo: (request: RunSudoRequest) => Effect.Effect<ToolResult, ToolError, FileSystem.FileSystem | SecureRandom.SecureRandom>;
  /**
   * For a `_sudo` tool, before it runs anything: fails if the Allowlist entry has `sudo: false`, if no Connection is
   * open, or if the Login user has no single `pass` entry; otherwise reads the sudo password.
   */
  readonly sudo: (request: HostRequest) => Effect.Effect<SudoAccess, ToolError, FileSystem.FileSystem | SecureRandom.SecureRandom>;
  /**
   * The output of `step` in a `_sudo` tool contained the sudo password: close the Connection and fail with the
   * "SUDO PASSWORD EXPOSED" error, carrying none of the output. `upload`: the upload step of `ssh_put_sudo`, before
   * sudo ran in the call.
   */
  readonly withhold: (host: string, step: "sudo" | "upload") => Effect.Effect<never, ToolError, FileSystem.FileSystem>;
  /**
   * The local Unix socket of the forward `key` on the open Connection to `host`, to `remote` as seen from the Host.
   * The first call for a key adds it to the master (`ssh -O forward`: no new login); later calls reuse it. It closes
   * with the Connection. Fails if no Connection is open, or the forward cannot be added.
   */
  readonly forward: (host: string, key: string, remote: ForwardRemote) => Effect.Effect<string, ToolError, FileSystem.FileSystem>;
  /** The open Connection to `host`, for a tool that runs its own ssh commands on it; fails if none is open. */
  readonly requireOpen: (host: string) => Effect.Effect<OpenConnection, ToolError, FileSystem.FileSystem>;
  /**
   * After an ssh command on `host` ended: whether the Connection vanished (ssh exits with 255 when the master is
   * gone, after a direct login that the options refuse). After exit 255 it counts as vanished when its control socket
   * is gone, or when `ssh -O check` on it exits with 255 saying the socket refused the connection or is missing; the
   * call's own output is never read, as the remote command can print anything. If vanished, it is dropped from the
   * record. Fails, keeping the record, when ssh exited with 255 and the control socket cannot be checked, or
   * `ssh -O check` gives any other answer or none in time; that error says `unknownOutcome`, such as "The command may
   * or may not have run.". After a timeout it checks nothing and is false: the call reports the timeout.
   */
  readonly vanished: (
    host: string,
    handle: ConnectionHandle,
    result: RunResult,
    unknownOutcome: string,
  ) => Effect.Effect<boolean, ToolError, FileSystem.FileSystem>;
  /** `ssh_close`. Fails, closing nothing, when the control socket cannot be checked. */
  readonly close: (host: string) => Effect.Effect<ToolResult, ToolError, FileSystem.FileSystem>;
  /** The MCP server is exiting: stop every login in progress, and close every Connection. Opens none after. */
  readonly closeAll: () => Effect.Effect<void, never, FileSystem.FileSystem>;
}

export const sshEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ ...env, PATH: SAFE_PATH });

/**
 * ssh's own diagnostics on an open Connection, one per line; drops the notice OpenSSH 10 prints when stdin is not a
 * terminal. A login's are filtered by `loginReason` instead.
 */
export const sshReason = (stderr: string) =>
  stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("Pseudo-terminal will not be allocated"))
    .join("\n");

const AUTH_METHOD = "(?:publickey|password|keyboard-interactive|hostbased|gssapi-with-mic|gssapi-keyex|none)";
/** OpenSSH's names of key types, as in "No ED25519 host key is known". */
const KEY_TYPE = "(?:RSA|DSA|ECDSA|ED25519|ECDSA-SK|ED25519-SK|XMSS)(?:-CERT)?";
/** Why a host name did not resolve: getaddrinfo's messages on glibc, musl and macOS. */
const RESOLVE_ERROR =
  "(?:Name or service not known|Temporary failure in name resolution|No address associated with hostname|Non-recoverable failure in name resolution|Address family for hostname not supported|Name does not resolve|Try again|nodename nor servname provided, or not known)";
/** Why connect() failed. macOS reports a reset during connect() here; Linux reports it after, in kex_exchange_identification. */
const CONNECT_ERROR =
  "(?:Connection refused|Connection timed out|Operation timed out|No route to host|Network is unreachable|Connection reset by peer)";
/** ssh's literal for the peer of a ProxyCommand or ProxyJump, which has no address. */
const PEER = String.raw`(?:(?<unnamed>UNKNOWN)|(?<host>\S+)) port (?<port>\d{1,5})`;

/**
 * ssh's known error lines. Their variable parts (the named groups) are checked by `loginReason` against what the MCP
 * server knows.
 */
const KNOWN_SSH_LINES = [
  String.raw`(?:(?<user>[^@\s]+)@(?<host>\S+): )?Permission denied \((?<methods>${AUTH_METHOD}(?:,${AUTH_METHOD})*)\)\.`,
  String.raw`Host key verification failed\.`,
  String.raw`No ${KEY_TYPE} host key is known for (?<host>\S+) and you have requested strict checking\.`,
  String.raw`(?:ssh: connect to host (?<host>\S+) port (?<port>\d{1,5}): )?${CONNECT_ERROR}`,
  "Connection timed out during banner exchange",
  `Connection to ${PEER} timed out`,
  `Connection reset by ${PEER}`,
  `Connection closed by ${PEER}`,
  String.raw`(?:ssh: )?Could not resolve hostname (?<host>\S+): ${RESOLVE_ERROR}`,
  "kex_exchange_identification: Connection closed by remote host",
  "kex_exchange_identification: read: Connection reset by peer",
  String.raw`Bad owner or permissions on (?<path>/\S*)`,
].map((pattern) => new RegExp(`^${pattern}$`));

const QUOTES_THE_HOST = /Received disconnect from |Permission denied \(/;

/** What a login's error lines may name: the Login user, and the alias, its HostName and its jump hosts. */
interface KnownNames {
  readonly loginUser: string;
  readonly proxied: boolean;
  /** Lowercase: ssh prints host names in lowercase. */
  readonly hosts: ReadonlySet<string>;
}

const portOk = (port: string) => Number(port) <= 65535;

/** A host as ssh prints it, `name` or `[name]:port`, naming a known host. */
const hostOk = (host: string, known: KnownNames) => {
  const [, name, port] = /^\[(.+)\]:(\d{1,5})$/.exec(host) ?? [];
  if (name !== undefined && port !== undefined) return known.hosts.has(name.toLowerCase()) && portOk(port);
  return known.hosts.has(host.toLowerCase());
};

const hasNoRepeats = (names: ReadonlyArray<string>) => new Set(names).size === names.length;

const knownLine = (line: string, known: KnownNames) =>
  KNOWN_SSH_LINES.some((pattern) => {
    const groups = pattern.exec(line)?.groups;
    if (groups === undefined) return pattern.test(line);
    const { methods, user, unnamed, host, port, path } = groups;
    return (
      (methods === undefined || hasNoRepeats(methods.split(","))) &&
      (unnamed === undefined || known.proxied) &&
      (user === undefined || user === known.loginUser) &&
      (host === undefined || hostOk(host, known)) &&
      (port === undefined || portOk(port)) &&
      (path === undefined || existsSync(path))
    );
  });

/**
 * ssh's error output from a login, as the agent may see it. The Host can make ssh print text of its own (the login
 * runs at `LogLevel=ERROR`, but a line could still pass for one of ssh's), and the MCP server cannot search it for the
 * login password, which only the askpass helper reads. So only whole lines matching ssh's known error messages, naming
 * only what the MCP server knows, are shown; the other lines are counted. The askpass helper's own lines (tagged) are
 * neither.
 */
const loginReason = (stderr: string, tag: string, known: KnownNames, alias: string) => {
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith(`ssh-secrets-mcp ${tag} `));
  const quote = lines.findIndex((line) => QUOTES_THE_HOST.test(line));
  const ofSsh = quote === -1 ? lines : lines.slice(0, quote + 1);
  const shown = ofSsh.filter((line) => knownLine(line, known));
  const others = lines.length - shown.length;
  const note =
    others === 0
      ? []
      : [
          `(ssh printed ${others} other ${others === 1 ? "line" : "lines"}, not shown: they can come from the Host. The Operator sees them with 'ssh ${alias}' by hand.)`,
        ];
  return { shown: shown.join("\n"), text: [...shown, ...note].join("\n") };
};

/** What the askpass helper reported during one login. */
interface AskpassEvents {
  /** The entry was read (`read-end` seen) and no error followed. */
  passwordSent: boolean;
  /** Errors the helper reported, in order. */
  readonly errors: string[];
}

/**
 * The time limits of one login. ssh gets `capMs` in all, not counting the time the askpass helper spends
 * reading the entry (between its `read-start` and `read-end` lines); one read may take `readMs`. When either
 * runs out, `kill` aborts and `expired` says which.
 */
const makeLoginClock = (capMs: number, readMs: number) => {
  const kill = new AbortController();
  let expired: "connect" | "read" | undefined;
  let left = capMs;
  let since = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const arm = (kind: "connect" | "read", ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      expired = kind;
      kill.abort();
    }, ms);
  };
  arm("connect", left);
  return {
    kill: kill.signal,
    expired: () => expired,
    readStarted: () => {
      left -= Date.now() - since;
      arm("read", readMs);
    },
    readEnded: () => {
      since = Date.now();
      arm("connect", Math.max(left, 0));
    },
    /** The time left of `capMs`, once the login ended. */
    remainingMs: () => Math.max(left - (Date.now() - since), 0),
    stop: () => clearTimeout(timer),
  };
};

/** Why the `pass` entries of a Host are ambiguous, naming them and the rule that matched them. */
const ambiguous = (host: string, loginUser: string, entries: ReadonlyArray<string>) =>
  `The pass entry of '${host}' as '${loginUser}' is ambiguous: ${entries.join(", ")} (every entry named ${host}/${loginUser}, or ending with /${host}/${loginUser}, matches).`;

const routeText = (route: Route) => (route.via === undefined ? `address ${route.address}` : `address ${route.address}, via ${route.via}`);

const describe = (value: string | undefined) => (value === undefined ? "absent" : `'${value}'`);

/** A master login that did not succeed, and what `failedLoginReason` needs to say why. */
interface FailedLogin {
  readonly host: string;
  readonly loginUser: string;
  readonly resolved: ResolvedHost;
  readonly login: LoginMethod;
  readonly entry: string | undefined;
  readonly result: RunResult;
  readonly events: AskpassEvents;
  readonly expired: "connect" | "read" | undefined;
  readonly tag: string;
  readonly readTimeoutMs: number;
  /** The `pass` store, for the command that adds a missing entry. */
  readonly passStore: string;
}

/** Why the keys, or the keys and the password, were refused: a line that starts with a newline. */
const permissionDeniedHint = ({ host, loginUser, resolved, login, entry, events, passStore }: FailedLogin) => {
  if (login === "key-only") {
    return `\n'${host}' is key-only (its Host ${identityFileBlocks(resolved.identityFileIn)} IdentityFile): password login is off, and the key was refused. The Operator checks that the Host accepts that key for '${loginUser}'.`;
  }
  if (entry === undefined) {
    return (
      `\nThe keys were refused, and no pass entry <…>/${host}/${loginUser} exists, so no password was offered. ` +
      `For password login, the Operator adds it: ${passCommandLine(passStore, "insert", `${host}/${loginUser}`)}.`
    );
  }
  if (events.passwordSent) {
    return `\nThe keys and the password from pass entry ${entry} were refused. The Operator checks that its first line is the current password of '${loginUser}' on '${host}'.`;
  }
  return `\nThe keys were refused, and ssh showed no password prompt that the MCP server answers. If the Host's own block sets HostKeyAlias, the Operator removes it: ssh then names the alias in the prompt, not the Host's address.`;
};

/** Why the login failed, without the askpass helper's errors, which the caller puts before it. */
const failedLoginReason = (failed: FailedLogin) => {
  const { host, loginUser, resolved, entry, result, events, expired, tag, readTimeoutMs } = failed;
  const hosts = new Set([host, resolved.hostname, ...resolved.jumpHosts].map((name) => name.toLowerCase()));
  if (result.notStarted !== undefined) return `the local ssh client did not start: ${result.notStarted}. Nothing was opened.`;
  const { shown, text: reason } = loginReason(result.stderr, tag, { loginUser, proxied: resolved.route.via !== undefined, hosts }, host);
  if (expired === "read") {
    const retry = " On a retry, the Operator answers the pinentry if it asks for the gpg passphrase.";
    return `reading pass entry ${entry} timed out after ${readTimeoutMs / 1000} s.${retry}${reason ? `\n${reason}` : ""}`;
  }
  if (expired === "connect") {
    return `timed out after ${CONNECT_CAP_S} s.${reason ? `\n${reason}` : ""}`;
  }
  if (result.code === null) return `the local ssh client was stopped by a signal.${reason ? `\n${reason}` : ""}`;
  if (/timed out/i.test(shown)) {
    return `timed out after ${CONNECT_TIMEOUT_S} s.${reason ? `\n${reason}` : ""}`;
  }
  let why = shown ? reason : [`ssh exited with ${result.code}`, reason].filter(Boolean).join("\n");
  if (/Permission denied/.test(shown) && events.errors.length === 0) {
    why += permissionDeniedHint(failed);
  }
  return why;
};

export const makeConnections = (options: ConnectionsOptions): Connections => {
  const open = new Map<string, Connection>();
  /**
   * Logins in progress, by alias. `stop` ends one (the MCP server is exiting); `done` completes once its call ended
   * and, on failure, its master is closed.
   */
  const opening = new Map<string, { readonly stop: AbortController; readonly done: Deferred.Deferred<void> }>();
  /** Set once `closeAll` started: no new Connection is opened or recorded. */
  let closing = false;

  /** ssh leaves a forward's socket file behind when the master exits; the MCP server removes it. */
  const removeForwards = (connection: Connection) =>
    Effect.suspend(() => {
      const sockets = [...connection.forwards.values()];
      connection.forwards.clear();
      return Effect.forEach(sockets, (socket) => cleanUp(socket, { recursive: false }, options.warn), { discard: true });
    });

  const forget = (alias: string) =>
    Effect.gen(function* () {
      const connection = open.get(alias);
      open.delete(alias);
      if (connection) {
        yield* cleanUp(connection.handle.controlPath, { recursive: false }, options.warn);
        yield* removeForwards(connection);
      }
    });

  const socketThere = (socket: string, problem: (code: string) => string) =>
    exists(socket).pipe(
      Effect.mapError(
        (e) =>
          new ToolError({
            message: `${problem(codeOf(e))} The Operator checks the control socket folder and the MCP server's subfolder with 'ls -ld ${options.controlDir.path} ${options.controlDir.subfolder}' (Operator-Guide.md, "A control socket cannot be checked").`,
            cause: nodeError(e),
          }),
      ),
    );

  const current = (alias: string): Effect.Effect<Connection | undefined, ToolError, FileSystem.FileSystem> =>
    Effect.gen(function* () {
      const connection = open.get(alias);
      if (!connection) return undefined;
      const socket = connection.handle.controlPath;
      const there = yield* socketThere(
        socket,
        (code) =>
          `Cannot tell whether the Connection to '${alias}' is still open: its control socket ${socket} cannot be checked: ${code}. Nothing was done on '${alias}'.`,
      );
      if (there) return connection;
      if (open.get(alias) === connection) open.delete(alias);
      yield* removeForwards(connection);
      return undefined;
    });

  /** Tell the master to exit, and remove its socket file if ssh left it behind. Writes one line when ssh cannot start for it. */
  const exitMaster = (handle: ConnectionHandle) =>
    Effect.gen(function* () {
      const there = yield* exists(handle.controlPath).pipe(
        Effect.catchTag("PlatformError", (e) =>
          Effect.sync(() => {
            options.warn(`ssh-secrets-mcp: could not check ${handle.controlPath}: ${codeOrMessage(e)}`);
            return true;
          }),
        ),
      );
      if (there) {
        const { notStarted } = yield* runProcess(SSH_BIN, exitArgs(handle), {
          env: sshEnv(options.ssh.env),
          timeoutMs: CONTROL_TIMEOUT_MS,
          warn: options.warn,
        });
        if (notStarted !== undefined) options.warn(masterNotClosed(handle.controlPath, notStarted));
      }
      yield* cleanUp(handle.controlPath, { recursive: false }, options.warn);
    });

  const closeConnection = (alias: string, connection: Connection) =>
    Effect.gen(function* () {
      if (open.get(alias) === connection) open.delete(alias);
      yield* exitMaster(connection.handle).pipe(Effect.ensuring(removeForwards(connection)));
    });

  const stoppedError = (host: string) =>
    new ToolError({ message: `Not connected to '${host}': the MCP server is exiting.`, cause: undefined });

  const notOpen = (host: string) =>
    new ToolError({
      message: `No Connection to '${host}' is open. Call ssh_connect (or ssh_connect_root for a root Login user) first.`,
      cause: undefined,
    });

  const loginFailure = (host: string, loginUser: string, why: string) =>
    new ToolError({ message: `Login to '${host}' as '${loginUser}' failed: ${why}`, cause: undefined });

  /** The environment of a keys-then-password login: ssh runs the askpass helper for every prompt. */
  const askpassEnv = (askpass: { dir: string; file: string }, tag: string, resolved: ResolvedHost, entry: string) =>
    Effect.gen(function* () {
      const pass = yield* Effect.result(passCommand(options.credentials));
      const reading =
        pass._tag === "Success"
          ? {
              SSH_SECRETS_MCP_PASS: pass.success.pass,
              SSH_SECRETS_MCP_PATH: pass.success.env.PATH,
              SSH_SECRETS_MCP_HOME: pass.success.env.HOME,
              SSH_SECRETS_MCP_STORE: pass.success.env.PASSWORD_STORE_DIR,
            }
          : { SSH_SECRETS_MCP_FAIL: pass.failure.message };
      return {
        SSH_ASKPASS: askpass.file,
        SSH_ASKPASS_REQUIRE: "force",
        SSH_SECRETS_MCP_EXPECT: `${resolved.loginUser}@${resolved.hostname}`,
        SSH_SECRETS_MCP_PROXIED: resolved.route.via === undefined ? "" : "1",
        SSH_SECRETS_MCP_ENTRY: entry,
        SSH_SECRETS_MCP_TAG: tag,
        SSH_SECRETS_MCP_ONCE: join(askpass.dir, "answered"),
        ...reading,
      };
    });

  /**
   * Run the master login; with an entry, the askpass helper answers the password prompt from it. `capMs`: what is
   * left of the `ssh_connect` time cap when the login starts.
   */
  const runMaster = (
    handle: ConnectionHandle,
    resolved: ResolvedHost,
    login: LoginMethod,
    entry: string | undefined,
    capMs: number,
    stop: AbortSignal,
  ) =>
    Effect.gen(function* () {
      const tag = yield* randomText(8, "hex");
      const askpass =
        entry === undefined
          ? undefined
          : yield* Effect.acquireRelease(
              writeAskpassCopy(options.askpass, options.warn).pipe(
                Effect.mapError(
                  (e) =>
                    new ToolError({
                      message: `Could not write the askpass helper to a temporary folder: ${codeOrMessage(e)}. Nothing was opened.`,
                      cause: nodeError(e),
                    }),
                ),
              ),
              ({ dir }) => cleanUp(dir, { recursive: true }, options.warn),
            );
      const env = askpass && entry !== undefined ? { ...sshEnv(options.ssh.env), ...(yield* askpassEnv(askpass, tag, resolved, entry)) } : sshEnv(options.ssh.env);
      const clock = yield* Effect.acquireRelease(
        Effect.sync(() => makeLoginClock(capMs, options.readTimeoutMs)),
        (c) => Effect.sync(c.stop),
      );
      const events: AskpassEvents = { passwordSent: false, errors: [] };
      const prefix = `ssh-secrets-mcp ${tag} `;
      const result = yield* runProcess(SSH_BIN, masterArgs(handle, login, options.idleTimeout), {
        env,
        warn: options.warn,
        kill: AbortSignal.any([clock.kill, stop]),
        onStderrLine: (line) => {
          if (!line.startsWith(prefix)) return;
          const message = line.slice(prefix.length);
          if (message === "read-start") clock.readStarted();
          else if (message === "read-end") {
            clock.readEnded();
            events.passwordSent = true;
          } else if (message.startsWith("error ")) {
            events.errors.push(message.slice("error ".length));
            events.passwordSent = false;
          }
        },
      });
      return { result, events, expired: clock.expired(), tag, remainingMs: clock.remainingMs() };
    }).pipe(Effect.scoped);

  /**
   * Open the master; on success, says how it logged in and how much of the `ssh_connect` time cap is left. A
   * failed login leaves no master behind; the caller closes it if a later check fails.
   */
  const openMaster = (
    host: string,
    handle: ConnectionHandle,
    resolved: ResolvedHost,
    login: LoginMethod,
    entry: string | undefined,
    capMs: number,
    stop: AbortSignal,
  ) =>
    Effect.gen(function* () {
      const { result, events, expired, tag, remainingMs } = yield* runMaster(handle, resolved, login, entry, capMs, stop);
      if (stop.aborted) return yield* stoppedError(host);
      const loggedIn = result.code === 0 && expired === undefined;
      const socketCheck = (code: string) =>
        `Login to '${host}' as '${handle.loginUser}' succeeded, but the control socket ${handle.controlPath} of the new Connection cannot be checked: ${code}. Not connected: the MCP server sent the new master ssh -O exit.`;
      if (loggedIn && (yield* socketThere(handle.controlPath, socketCheck))) {
        const how = events.passwordSent ? `password from pass entry ${entry}` : login === "key-only" ? "key-only" : "keys";
        return { how, remainingMs };
      }
      const why = failedLoginReason({
        host,
        loginUser: handle.loginUser,
        resolved,
        login,
        entry,
        result,
        events,
        expired,
        tag,
        readTimeoutMs: options.readTimeoutMs,
        passStore: options.credentials.passStore,
      });
      return yield* loginFailure(host, handle.loginUser, [...events.errors, why].filter(Boolean).join("\n"));
    });

  /**
   * The Login user's user id, from `id -u` on the new master. Its last line of stdout counts, so a shell
   * start-up file that prints something does not hide it. Fails if `id -u` fails or prints no number, giving only
   * its exit status, or why ssh did not start: what it printed comes from the Host, and is never returned.
   */
  const loginUserId = (host: string, handle: ConnectionHandle, timeoutMs: number, stop: AbortSignal) =>
    Effect.gen(function* () {
      const result = yield* runRemote(handle, "id -u", { env: sshEnv(options.ssh.env), timeoutMs, kill: stop, warn: options.warn });
      if (stop.aborted) return yield* stoppedError(host);
      const last = result.stdoutTail.trimEnd().split("\n").at(-1)?.trim() ?? "";
      if (result.code === 0 && !result.timedOut && /^\d+$/.test(last)) return Number(last);
      const why = result.timedOut
        ? `it timed out (the ${CONNECT_CAP_S} s limit of ssh_connect ran out)`
        : result.notStarted !== undefined
          ? `the local ssh client did not start: ${result.notStarted}`
          : `it exited with ${result.code ?? "a signal"}${result.code === 0 ? " but printed no user id" : ""} (its output is never shown: it comes from the Host)`;
      return yield* new ToolError({
        message: `Could not check whether the Login user '${handle.loginUser}' of '${host}' is root: 'id -u' failed: ${why}. Closed the new Connection.`,
        cause: undefined,
      });
    });

  /**
   * Check that the Login user is root for `ssh_connect_root`, and is not for `ssh_connect`. A user named root
   * never reaches here through `ssh_connect`; any other name is checked with `id -u`.
   */
  const checkRoot = (host: string, handle: ConnectionHandle, root: boolean, remainingMs: number, stop: AbortSignal) =>
    Effect.gen(function* () {
      if (handle.loginUser === "root") return;
      const uid = yield* loginUserId(host, handle, remainingMs, stop);
      if (uid === 0 && !root) {
        return yield* new ToolError({
          message: `'${host}' logs in as '${handle.loginUser}', whose user id is 0 (root). Closed the new Connection: use ssh_connect_root for a root Login user.`,
          cause: undefined,
        });
      }
      if (uid !== 0 && root) {
        return yield* new ToolError({
          message: `'${host}' logs in as '${handle.loginUser}', whose user id is not 0, so it is not root. Closed the new Connection: use ssh_connect for a Login user that is not root.`,
          cause: undefined,
        });
      }
    });

  const connect: Connections["connect"] = ({ entry, host, address, via, root }) =>
    Effect.gen(function* () {
      if (!entry) {
        return yield* new ToolError({
          message: `'${host}' is not in the Allowlist. ssh_hosts lists the Hosts in it; only the Operator adds one, under hosts: in ${options.configFile}.`,
          cause: undefined,
        });
      }
      const existing = (yield* current(host)) ?? open.get(host);
      if (existing) {
        return yield* new ToolError({
          message: `REFUSED: a Connection to '${host}' is already open (Login user ${existing.handle.loginUser}, ${routeText(existing.route)}). Only one Connection per Host: use it, or close it with ssh_close first. Nothing was opened.`,
          cause: undefined,
        });
      }
      if (closing) return yield* stoppedError(host);
      if (opening.has(host)) {
        return yield* new ToolError({
          message: `REFUSED: a Connection to '${host}' is being opened by another call. Only one Connection per Host; retry after it completes.`,
          cause: undefined,
        });
      }
      const stop = new AbortController();
      const done = Deferred.makeUnsafe<void>();
      opening.set(host, { stop, done });
      return yield* Effect.gen(function* () {
        // The time cap counts from here. Only reading the entry, during the login, is not counted.
        const startedAt = yield* Clock.currentTimeMillis;
        const { resolved, login, entry } = yield* prepareLogin(host, address, via, root).pipe(
          Effect.timeoutOrElse({
            duration: CONNECT_CAP_MS,
            orElse: () =>
              Effect.fail(
                new ToolError({
                  message: `Connecting to '${host}' timed out after ${CONNECT_CAP_S} s, before the login started (in ssh -G, or looking up its pass entry). The Operator checks that 'ssh -G ${host}' answers at once.`,
                  cause: undefined,
                }),
              ),
          }),
        );
        const { loginUser, route } = resolved;
        const handle: ConnectionHandle = {
          ...(options.ssh.file === undefined ? {} : { configFile: options.ssh.file }),
          controlPath: yield* options.controlDir.controlSocketPath(),
          loginUser,
          alias: host,
        };
        // The Connection is recorded only after the root check, so no other call can use it before then. A failed,
        // timed-out or aborted login or check must not leave a master or a socket file behind.
        const capMs = CONNECT_CAP_MS - ((yield* Clock.currentTimeMillis) - startedAt);
        const { how, openedAt } = yield* openMaster(host, handle, resolved, login, entry, capMs, stop.signal).pipe(
          Effect.tap(({ remainingMs }) => checkRoot(host, handle, root, remainingMs, stop.signal)),
          // closeAll may have started during the checks: it would not see this Connection.
          Effect.tap(() => (closing ? stoppedError(host) : Effect.void)),
          Effect.flatMap(({ how }) => Effect.map(DateTime.now, (openedAt) => ({ how, openedAt }))),
          Effect.onExit((exit) => (exit._tag === "Success" ? Effect.void : exitMaster(handle))),
        );
        open.set(host, { handle, openedAt, upload: makeUpload(), route, forwards: new Map(), forwardLock: Semaphore.makeUnsafe(1) });
        return { text: `Connected to '${host}' as ${loginUser} (${routeText(route)}; login: ${how}).` };
      }).pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            opening.delete(host);
            return Deferred.succeed(done, undefined);
          }),
        ),
      );
    });

  /**
   * Everything `ssh_connect` checks before the login: the alias resolves with an explicit User, the Login user fits
   * the tool, the Route matches, and the Login user has at most one `pass` entry. Says how to log in.
   */
  const prepareLogin = (host: string, address: string, via: string | undefined, root: boolean) =>
    Effect.gen(function* () {
      const resolved = yield* resolveHost(host, options.ssh).pipe(
        Effect.mapError((e) => new ToolError({ message: e.message, cause: e })),
      );
      const { loginUser, route } = resolved;
      if (!resolved.explicitUser) {
        return yield* new ToolError({
          message: `~/.ssh/config sets no User for '${host}' in the Host's own block or in a 'Host *' block, and ssh would log in as the local username '${loginUser}'. Not connecting. The Operator adds 'User <name>' to the Host's own block.`,
          cause: undefined,
        });
      }
      if (loginUser === "root" && !root) {
        return yield* new ToolError({
          message: `'${host}' logs in as root. Not connecting: use ssh_connect_root for a root Login user.`,
          cause: undefined,
        });
      }
      if (address !== route.address) {
        return yield* new ToolError({
          message: `REFUSED: address '${address}' differs from ~/.ssh/config, where ssh -G gives '${route.address}' for '${host}'. Not connecting. State the address that ssh_hosts reports.`,
          cause: undefined,
        });
      }
      if (via !== route.via) {
        return yield* new ToolError({
          message: `REFUSED: via ${describe(via)} differs from ~/.ssh/config, where ssh -G gives ${describe(route.via)} (ProxyJump or ProxyCommand) for '${host}'. Not connecting. State the via that ssh_hosts reports, or leave it out when it reports none.`,
          cause: undefined,
        });
      }
      const keyOnly = resolved.identityFileIn.length > 0;
      let login: LoginMethod = keyOnly ? "key-only" : "keys";
      let entry: string | undefined;
      if (!keyOnly) {
        const entries = yield* findPassEntries(options.credentials.passStore, host, loginUser).pipe(
          Effect.mapError((e) => new ToolError({ message: `${e.message} Not connecting.`, cause: e })),
        );
        if (entries.length > 1) {
          return yield* new ToolError({
            message: `${ambiguous(host, loginUser, entries)} Not connecting: the Operator keeps one of them.`,
            cause: undefined,
          });
        }
        if (entries.length === 1) [login, entry] = ["keys-then-password", entries[0]];
      }
      return { resolved, login, entry };
    });

  const requireOpen = (host: string) =>
    Effect.gen(function* () {
      const connection = yield* current(host);
      return connection ?? (yield* notOpen(host));
    });

  const forward: Connections["forward"] = (host, key, remote) =>
    Effect.gen(function* () {
      const connection = yield* requireOpen(host);
      return yield* connection.forwardLock.withPermit(
        Effect.gen(function* () {
          const existing = connection.forwards.get(key);
          const existingCheck = (code: string) =>
            `The forward socket ${existing} on the Connection to '${host}' cannot be checked: ${code}. Nothing was sent.`;
          if (existing !== undefined && (yield* socketThere(existing, existingCheck))) return existing;
          const socket = yield* options.controlDir.forwardSocketPath();
          const result = yield* runProcess(SSH_BIN, forwardArgs(connection.handle, socket, remote.host, remote.port), {
            env: sshEnv(options.ssh.env),
            timeoutMs: CONTROL_TIMEOUT_MS,
            warn: options.warn,
          });
          if (yield* vanished(host, connection.handle, result, COMMAND_OUTCOME_UNKNOWN)) return yield* vanishedError(host);
          const added = result.code === 0 && !result.timedOut;
          const addedCheck = (code: string) =>
            `Added the forward to ${remote.host}:${remote.port} on the Connection to '${host}', but its socket ${socket} cannot be checked: ${code}. Nothing was sent.`;
          const there = added
            ? yield* socketThere(socket, addedCheck).pipe(Effect.tapError(() => cleanUp(socket, { recursive: false }, options.warn)))
            : false;
          if (!there) {
            yield* cleanUp(socket, { recursive: false }, options.warn);
            const why = result.timedOut ? "ssh -O forward timed out" : sshReason(result.stderr) || `ssh exited with ${result.code}`;
            return yield* new ToolError({
              message: `Could not add the forward to ${remote.host}:${remote.port} on the Connection to '${host}': ${why.replace(/\.$/, "")}. Nothing was sent.`,
              cause: undefined,
            });
          }
          connection.forwards.set(key, socket);
          return socket;
        }),
      );
    });

  const vanished: Connections["vanished"] = (host, handle, result, unknownOutcome) =>
    Effect.gen(function* () {
      if (result.code !== 255 || result.timedOut) return false;
      const there = yield* socketThere(
        handle.controlPath,
        (code) =>
          `Cannot tell whether the Connection to '${host}' vanished: ssh exited with 255, and its control socket ${handle.controlPath} cannot be checked: ${code}. ${unknownOutcome}`,
      );
      const found = there ? yield* checkMaster(handle) : "gone";
      if (typeof found === "object") {
        return yield* new ToolError({
          message: `Cannot tell whether the Connection to '${host}' vanished: ssh exited with 255, and ssh -O check on its control socket ${handle.controlPath} failed: ${found.why}. ${unknownOutcome}`,
          cause: undefined,
        });
      }
      const gone = found === "gone";
      if (gone && open.get(host)?.handle === handle) yield* forget(host);
      return gone;
    });

  const checkMaster = (handle: ConnectionHandle): Effect.Effect<"open" | "gone" | { readonly why: string }> =>
    Effect.gen(function* () {
      const socket = handle.controlPath;
      const check = yield* runProcess(SSH_BIN, checkArgs(handle), { env: sshEnv(options.ssh.env), timeoutMs: CONTROL_TIMEOUT_MS, warn: options.warn });
      if (!check.timedOut && check.code === 0) return "open";
      const line = sshReason(check.stderr);
      const goneLines = [`Control socket connect(${socket}): Connection refused`, `Control socket connect(${socket}): No such file or directory`];
      if (!check.timedOut && check.code === 255 && goneLines.includes(line)) return "gone";
      const why = check.timedOut
        ? `timed out after ${CONTROL_TIMEOUT_MS / 1000} s`
        : line.replace(/\.$/, "") || (check.code === null ? "ssh was stopped by a signal" : `ssh exited with ${check.code}`);
      return { why };
    });

  const vanishedAfterRequest: Connections["vanishedAfterRequest"] = (alias) =>
    Effect.gen(function* () {
      const connection = yield* current(alias);
      if (connection === undefined) return true;
      const gone = (yield* checkMaster(connection.handle)) === "gone";
      if (gone && open.get(alias) === connection) yield* forget(alias);
      return gone;
    }).pipe(Effect.catchTag("ToolError", () => Effect.succeed(false)));

  const vanishedError = (host: string) =>
    new ToolError({
      message: `The Connection to '${host}' vanished; the command may not have run, and ssh did not log in again. Call ssh_connect to open a new Connection.`,
      cause: undefined,
    });

  /** The last line of a remote command's result: its exit status, the timeout, or that a signal stopped ssh. */
  const statusLine = (result: RunResult, timeoutMs: number) => {
    if (result.timedOut) {
      return `[timed out after ${timeoutMs / 1000} s; the local ssh client was killed, the remote command may still be running]`;
    }
    if (result.code === null) return "[exit unknown; the local ssh client was stopped by a signal, the remote command may still be running]";
    // ssh exits with 255 itself after an error, or a signal it catches, such as SIGTERM.
    if (result.code === 255) {
      return "[exit 255; the remote command exited with 255, or the local ssh client failed or was stopped and the remote command may still be running]";
    }
    return `[exit ${result.code}]`;
  };

  /** The result of a remote command: its output as the agent sees it, then `statusLine`. */
  const commandResult = (result: RunResult, timeoutMs: number) => {
    const output = cutForAgent(result.out, result.outTruncated);
    const separator = output.text === "" || output.text.endsWith("\n") ? "" : "\n";
    return { output, text: `${output.text}${separator}${statusLine(result, timeoutMs)}`, isError: result.timedOut || result.code !== 0 };
  };

  /** Fails when the local ssh client did not start, so a remote command never ran. */
  const requireStarted = (host: string, result: RunResult) =>
    result.notStarted === undefined
      ? Effect.void
      : Effect.fail(new ToolError({ message: `${clientNotStarted(result.notStarted)} Nothing was run on '${host}'.`, cause: undefined }));

  const run: Connections["run"] = (host, command, timeoutMs) =>
    Effect.gen(function* () {
      const { handle } = yield* requireOpen(host);
      const result = yield* runRemote(handle, command, {
        env: sshEnv(options.ssh.env),
        timeoutMs,
        warn: options.warn,
      });
      yield* requireStarted(host, result);
      if (yield* vanished(host, handle, result, COMMAND_OUTCOME_UNKNOWN)) return yield* vanishedError(host);
      const { text, isError } = commandResult(result, timeoutMs);
      return { text, isError };
    });

  /** The sudo password of the Login user: the first line of their only `pass` entry. */
  const sudoPassword = (host: string, loginUser: string) =>
    Effect.gen(function* () {
      const entries = yield* findPassEntries(options.credentials.passStore, host, loginUser).pipe(
        Effect.mapError((e) => new ToolError({ message: `${e.message} Nothing was run.`, cause: e })),
      );
      const [only] = entries;
      if (only === undefined) {
        return yield* new ToolError({
          message:
            `sudo is unavailable on '${host}': no pass entry <…>/${host}/${loginUser} holds the sudo password of '${loginUser}'. Nothing was run. ` +
            `For sudo, the Operator adds it: ${passCommandLine(options.credentials.passStore, "insert", `${host}/${loginUser}`)}.`,
          cause: undefined,
        });
      }
      if (entries.length > 1) {
        return yield* new ToolError({
          message: `${ambiguous(host, loginUser, entries)} Nothing was run: the Operator keeps one of them.`,
          cause: undefined,
        });
      }
      return yield* readEntry(options.credentials, only, options.readTimeoutMs).pipe(
        Effect.mapError((e) => new ToolError({ message: `${e.message} Nothing was run.`, cause: e })),
      );
    });

  const sudo: Connections["sudo"] = ({ entry, host }) =>
    Effect.gen(function* () {
      if (entry && !entry.sudo) {
        return yield* new ToolError({
          message: `sudo is not allowed on '${host}': its Allowlist entry has sudo: false. Nothing was run. Only the Operator changes that, at hosts.${host}.sudo in ${options.configFile}.`,
          cause: undefined,
        });
      }
      const connection = yield* requireOpen(host);
      const password = yield* sudoPassword(host, connection.handle.loginUser);
      return { connection, password };
    });

  const withhold = (host: string, step: "sudo" | "upload" = "sudo") =>
    Effect.gen(function* () {
      const connection = open.get(host);
      if (connection) yield* closeConnection(host, connection);
      return yield* new ToolError({
        message:
          (step === "sudo"
            ? `SUDO PASSWORD EXPOSED: the output of sudo on '${host}' contained the sudo password used in this call, so something on the Host may have captured it. `
            : `SUDO PASSWORD EXPOSED: the output of the upload step on '${host}' contained the sudo password, before sudo ran in this call, so something on the Host may have captured it earlier. `) +
          `Output withheld, and the Connection to '${host}' was closed. The Operator checks the Login user's shell files on '${host}' ` +
          `before approving sudo there again (Operator-Guide.md, "Sudo password exposed").`,
        cause: undefined,
      });
    });

  const runSudo: Connections["runSudo"] = ({ entry, host, command, timeoutMs }) =>
    Effect.gen(function* () {
      const {
        connection: { handle },
        password,
      } = yield* sudo({ entry, host });
      const result = yield* runRemote(handle, sudoCommand(command), {
        env: sshEnv(options.ssh.env),
        timeoutMs,
        input: Buffer.from(`${Redacted.value(password)}\n`),
        warn: options.warn,
      });
      yield* requireStarted(host, result);
      const { output, text, isError } = commandResult(result, timeoutMs);
      // Both what the MCP server kept and what the agent would see: a cut can start inside a printed password.
      if (mustWithholdBytes(result.bytes.out, password, result.outTruncated) || mustWithhold(output.shown, password, output.cut)) {
        return yield* withhold(host);
      }
      if (yield* vanished(host, handle, result, COMMAND_OUTCOME_UNKNOWN)) return yield* vanishedError(host);
      return { text, isError };
    });

  const close: Connections["close"] = (host) =>
    Effect.gen(function* () {
      const connection = yield* current(host);
      if (!connection) return { text: `No Connection to '${host}' is open; nothing to close.` };
      yield* closeConnection(host, connection);
      return { text: `Closed the Connection to '${host}'.` };
    });

  const closeAll: Connections["closeAll"] = () =>
    Effect.gen(function* () {
      closing = true;
      // Stop the logins in progress, and wait until each closed the master it may have started.
      const logins = [...opening.values()];
      for (const login of logins) login.stop.abort();
      yield* Effect.forEach(logins, (login) => Deferred.await(login.done), { discard: true });
      yield* Effect.forEach([...open.entries()], ([alias, connection]) => closeConnection(alias, connection), {
        concurrency: "unbounded",
        discard: true,
      });
    });

  return {
    isOpen: (alias) => current(alias).pipe(Effect.map((connection) => connection !== undefined)),
    vanishedAfterRequest,
    connect,
    run,
    runSudo,
    sudo,
    withhold,
    forward,
    requireOpen,
    vanished,
    close,
    closeAll,
  };
};
