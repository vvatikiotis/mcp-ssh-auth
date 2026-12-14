import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Data, Effect, Semaphore } from "effect";
import { writeAskpassCopy } from "./askpass.ts";
import type { AllowlistEntry } from "./config.ts";
import type { ControlDir } from "./control-dir.ts";
import { type CredentialsOptions, passCommand, readEntry } from "./credentials.ts";
import { cutForAgent } from "./output.ts";
import { findPassEntries } from "./pass-store.ts";
import { type RunResult, runProcess } from "./run-process.ts";
import {
  CONNECT_TIMEOUT_S,
  exitArgs,
  forwardArgs,
  type LoginMethod,
  masterArgs,
  remoteArgs,
  type SshTarget,
} from "./ssh-args.ts";
import { sudoCommand } from "./shell.ts";
import { type ResolvedHost, type Route, resolveHost, SAFE_PATH, SSH_BIN, type SshConfigOptions } from "./ssh-config.ts";
import { containsSecret, WITHHELD_MESSAGE } from "./withheld.ts";

/** A tool call failed; the agent gets `message` as an error result. */
export class ToolError extends Data.TaggedError("ToolError")<{ readonly message: string }> {}

/** What a tool returns: the result text, and whether it is an error result. */
export interface ToolResult {
  readonly text: string;
  readonly isError?: boolean;
}

/** The whole `ssh_connect` call is capped at this, in milliseconds. */
const CONNECT_CAP_MS = CONNECT_TIMEOUT_S * 1000;
/** `ssh -O exit` talks to a local socket only; it should return at once. */
const CONTROL_TIMEOUT_MS = 10_000;

export interface ConnectionsOptions {
  readonly ssh: SshConfigOptions;
  /** Where `pass`, `gpg` and the `pass` store are. */
  readonly credentials: CredentialsOptions;
  /** Reading the Login user's entry may take this long. */
  readonly readTimeoutMs: number;
  readonly controlDir: ControlDir;
  /** ssh's `ControlPersist`: a Connection closes after this long idle. */
  readonly idleTimeout: string;
}

/** One Connection this MCP server opened. */
interface Connection {
  readonly target: SshTarget;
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

/** What `ssh_connect` and `ssh_connect_root` ask for. */
export interface ConnectRequest {
  /** The Host's Allowlist entry; unset: `host` is not in the Allowlist. */
  readonly entry: AllowlistEntry | undefined;
  readonly host: string;
  readonly address: string;
  readonly via: string | undefined;
  /** `ssh_connect_root`: the Login user must be root. `ssh_connect`: it must not be. */
  readonly root: boolean;
}

/** What a `_sudo` tool asks for before it runs anything. */
export interface SudoRequest {
  /** The Host's Allowlist entry; unset: `host` is not in the Allowlist. */
  readonly entry: AllowlistEntry | undefined;
  readonly host: string;
}

/** What `ssh_run_sudo` asks for. */
export interface RunSudoRequest extends SudoRequest {
  readonly command: string;
  readonly timeoutS: number;
}

/** What a `_sudo` tool runs with: the open Connection, and the Login user's sudo password. */
export interface SudoAccess {
  readonly target: SshTarget;
  readonly password: string;
}

export interface Connections {
  /**
   * Whether a Connection to the alias is open, from the MCP server's own record. Never talks to the master,
   * so asking does not reset its idle timer. A Connection whose control socket is gone (ssh closed it after
   * the idle time, or it vanished) is dropped from the record.
   */
  readonly isOpen: (alias: string) => boolean;
  readonly connect: (request: ConnectRequest) => Effect.Effect<ToolResult, ToolError>;
  readonly run: (host: string, command: string, timeoutS: number) => Effect.Effect<ToolResult, ToolError>;
  /**
   * Run a command through sudo, with the password from the Login user's `pass` entry on stdin. A result that
   * contains the password is withheld, and the Connection is closed.
   */
  readonly runSudo: (request: RunSudoRequest) => Effect.Effect<ToolResult, ToolError>;
  /**
   * For a `_sudo` tool, before it runs anything: fails if the Allowlist entry has `sudo: false`, if no Connection is
   * open, or if the Login user has no single `pass` entry; otherwise reads the sudo password.
   */
  readonly sudo: (request: SudoRequest) => Effect.Effect<SudoAccess, ToolError>;
  /** A `_sudo` tool's result contained the sudo password: close the Connection and fail, carrying none of it. */
  readonly withhold: (host: string) => Effect.Effect<never, ToolError>;
  /**
   * The local Unix socket of the forward `key` on the open Connection to `host`, to `remote` as seen from the Host.
   * The first call for a key adds it to the master (`ssh -O forward`: no new login); later calls reuse it. It closes
   * with the Connection. Fails if no Connection is open, or the forward cannot be added.
   */
  readonly forward: (host: string, key: string, remote: ForwardRemote) => Effect.Effect<string, ToolError>;
  /** The open Connection to `host`, for a tool that runs its own ssh commands on it; fails if none is open. */
  readonly use: (host: string) => Effect.Effect<SshTarget, ToolError>;
  /**
   * After an ssh command on `host` ended: whether the Connection vanished (ssh exits with 255 when the master is
   * gone, after a direct login that the options refuse). If so, it is dropped from the record.
   */
  readonly vanished: (host: string, target: SshTarget, result: RunResult) => Effect.Effect<boolean>;
  readonly close: (host: string) => Effect.Effect<ToolResult>;
  /** The MCP server is exiting: stop every login in progress, and close every Connection. Opens none after. */
  readonly closeAll: () => Effect.Effect<void>;
}

export const sshEnv = (): NodeJS.ProcessEnv => ({ ...process.env, PATH: SAFE_PATH });

/**
 * ssh's own diagnostics, one per line; drops the notice OpenSSH 10 prints when stdin is not a terminal, and the
 * askpass helper's own lines (tagged).
 */
export const sshReason = (stderr: string, tag?: string) =>
  stderr
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        line !== "" &&
        !line.startsWith("Pseudo-terminal will not be allocated") &&
        (tag === undefined || !line.startsWith(`ssh-secrets-mcp ${tag} `)),
    )
    .join("\n");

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

const routeText = (route: Route) => (route.via === undefined ? `address ${route.address}` : `address ${route.address}, via ${route.via}`);

const describe = (value: string | undefined) => (value === undefined ? "absent" : `'${value}'`);

export const makeConnections = (options: ConnectionsOptions): Connections => {
  const open = new Map<string, Connection>();
  /**
   * Logins in progress, by alias. `stop` ends one (the MCP server is exiting); `done` resolves once its call ended
   * and, on failure, its master is closed.
   */
  const opening = new Map<string, { readonly stop: AbortController; readonly done: Promise<void> }>();
  /** Set once `closeAll` started: no new Connection is opened or recorded. */
  let closing = false;

  /** ssh leaves a forward's socket file behind when the master exits; the MCP server removes it. */
  const removeForwards = (connection: Connection) => {
    for (const socket of connection.forwards.values()) rmSync(socket, { force: true });
    connection.forwards.clear();
  };

  const forget = (alias: string) =>
    Effect.promise(async () => {
      const connection = open.get(alias);
      open.delete(alias);
      if (connection) {
        await rm(connection.target.controlPath, { force: true });
        removeForwards(connection);
      }
    });

  const current = (alias: string): Connection | undefined => {
    const connection = open.get(alias);
    if (connection && !existsSync(connection.target.controlPath)) {
      open.delete(alias);
      removeForwards(connection);
      return undefined;
    }
    return connection;
  };

  /** Tell the master to exit, and remove its socket file if ssh left it behind. */
  const exitMaster = (target: SshTarget) =>
    Effect.gen(function* () {
      if (existsSync(target.controlPath)) {
        yield* runProcess(SSH_BIN, exitArgs(target), { env: sshEnv(), timeoutMs: CONTROL_TIMEOUT_MS });
      }
      yield* Effect.promise(() => rm(target.controlPath, { force: true }));
    });

  const stoppedError = (host: string) =>
    new ToolError({ message: `Not connected to '${host}': the MCP server is exiting.` });

  const notOpen = (host: string) =>
    new ToolError({
      message: `No Connection to '${host}' is open. Call ssh_connect (or ssh_connect_root for a root Login user) first.`,
    });

  const loginFailure = (host: string, loginUser: string, why: string) =>
    new ToolError({ message: `Login to '${host}' as '${loginUser}' failed: ${why}` });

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
          : { SSH_SECRETS_MCP_FAIL: pass.failure };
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
    target: SshTarget,
    resolved: ResolvedHost,
    login: LoginMethod,
    entry: string | undefined,
    capMs: number,
    stop: AbortSignal,
  ) =>
    Effect.gen(function* () {
      const tag = randomBytes(8).toString("hex");
      const askpass =
        entry === undefined
          ? undefined
          : yield* Effect.acquireRelease(Effect.promise(writeAskpassCopy), ({ dir }) =>
              Effect.promise(() => rm(dir, { recursive: true, force: true })),
            );
      const env = askpass && entry !== undefined ? { ...sshEnv(), ...(yield* askpassEnv(askpass, tag, resolved, entry)) } : sshEnv();
      const clock = yield* Effect.acquireRelease(
        Effect.sync(() => makeLoginClock(capMs, options.readTimeoutMs)),
        (c) => Effect.sync(c.stop),
      );
      const events: AskpassEvents = { passwordSent: false, errors: [] };
      const prefix = `ssh-secrets-mcp ${tag} `;
      const result = yield* runProcess(SSH_BIN, masterArgs(target, login, options.idleTimeout), {
        env,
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
    target: SshTarget,
    resolved: ResolvedHost,
    login: LoginMethod,
    entry: string | undefined,
    capMs: number,
    stop: AbortSignal,
  ) =>
    Effect.gen(function* () {
      const { result, events, expired, tag, remainingMs } = yield* runMaster(target, resolved, login, entry, capMs, stop);
      if (stop.aborted) return yield* stoppedError(host);
      if (result.code === 0 && expired === undefined && existsSync(target.controlPath)) {
        const how = events.passwordSent ? `password from pass entry ${entry}` : login === "key-only" ? "key-only" : "keys";
        return { how, remainingMs };
      }
      const reason = sshReason(result.stderr, tag);
      const fail = (why: string) => loginFailure(host, target.loginUser, [...events.errors, why].filter(Boolean).join("\n"));
      if (expired === "read") {
        return yield* fail(`reading pass entry ${entry} timed out after ${options.readTimeoutMs / 1000} s.${reason ? `\n${reason}` : ""}`);
      }
      if (expired === "connect" || /timed out/i.test(reason)) {
        return yield* fail(`timed out after ${CONNECT_TIMEOUT_S} s.${reason ? `\n${reason}` : ""}`);
      }
      let why = reason || `ssh exited with ${result.code}`;
      if (/Permission denied/.test(reason) && events.errors.length === 0) {
        if (login === "key-only") {
          why += `\n'${host}' is key-only (its Host block in ~/.ssh/config sets IdentityFile): password login is off, and the key was refused.`;
        } else if (entry === undefined) {
          why += `\nThe keys were refused, and no pass entry <…>/${host}/${target.loginUser} exists, so no password was offered.`;
        } else if (events.passwordSent) {
          why += `\nThe keys and the password from pass entry ${entry} were refused.`;
        } else {
          why += `\nThe keys were refused, and the Host did not ask for a password.`;
        }
      }
      return yield* fail(why);
    });

  /**
   * The Login user's user id, from `id -u` on the new master. Its last line of output counts, so a shell
   * start-up file that prints something does not hide it. Fails if `id -u` fails or prints no number.
   */
  const loginUserId = (host: string, target: SshTarget, timeoutMs: number, stop: AbortSignal) =>
    Effect.gen(function* () {
      const result = yield* runProcess(SSH_BIN, remoteArgs(target, "id -u"), { env: sshEnv(), timeoutMs, kill: stop });
      if (stop.aborted) return yield* stoppedError(host);
      const last = result.out.trimEnd().split("\n").at(-1)?.trim() ?? "";
      if (result.code === 0 && !result.timedOut && /^\d+$/.test(last)) return Number(last);
      const why = result.timedOut
        ? `it timed out (the ${CONNECT_TIMEOUT_S} s limit of ssh_connect ran out)`
        : `it exited with ${result.code ?? "a signal"}${result.out.trim() ? `: ${result.out.trim()}` : ""}`;
      return yield* new ToolError({
        message: `Could not check whether the Login user '${target.loginUser}' of '${host}' is root: 'id -u' failed, ${why}. Closed the new Connection.`,
      });
    });

  /**
   * Check that the Login user is root for `ssh_connect_root`, and is not for `ssh_connect`. A user named root
   * never reaches here through `ssh_connect`; any other name is checked with `id -u`.
   */
  const checkRoot = (host: string, target: SshTarget, root: boolean, remainingMs: number, stop: AbortSignal) =>
    Effect.gen(function* () {
      if (target.loginUser === "root") return;
      const uid = yield* loginUserId(host, target, remainingMs, stop);
      if (uid === 0 && !root) {
        return yield* new ToolError({
          message: `'${host}' logs in as '${target.loginUser}', whose user id is 0 (root). Closed the new Connection: use ssh_connect_root for a root Login user.`,
        });
      }
      if (uid !== 0 && root) {
        return yield* new ToolError({
          message: `'${host}' logs in as '${target.loginUser}', whose user id is ${uid}, not root. Closed the new Connection: use ssh_connect for a Login user that is not root.`,
        });
      }
    });

  const connect: Connections["connect"] = ({ entry, host, address, via, root }) =>
    Effect.gen(function* () {
      if (!entry) return yield* new ToolError({ message: `'${host}' is not in the Allowlist.` });
      const existing = current(host);
      if (existing) {
        return {
          text: `A Connection to '${host}' is already open (Login user ${existing.target.loginUser}, ${routeText(existing.route)}). Nothing was opened.`,
        };
      }
      if (closing) return yield* stoppedError(host);
      if (opening.has(host)) {
        return yield* new ToolError({
          message: `REFUSED: a Connection to '${host}' is being opened by another call. Only one Connection per Host; retry after it completes.`,
        });
      }
      const stop = new AbortController();
      let ended!: () => void;
      opening.set(host, { stop, done: new Promise<void>((resolve) => (ended = resolve)) });
      // The time cap counts from here. Only reading the entry, during the login, is not counted.
      const startedAt = Date.now();
      return yield* Effect.gen(function* () {
        const { resolved, login, entry } = yield* prepareLogin(host, address, via, root).pipe(
          Effect.timeoutOrElse({
            duration: CONNECT_CAP_MS,
            orElse: () =>
              Effect.fail(
                new ToolError({ message: `Connecting to '${host}' timed out after ${CONNECT_TIMEOUT_S} s, before the login started.` }),
              ),
          }),
        );
        const { loginUser, route } = resolved;
        const target: SshTarget = {
          ...(options.ssh.file === undefined ? {} : { configFile: options.ssh.file }),
          controlPath: options.controlDir.socketPath(),
          loginUser,
          alias: host,
        };
        // The Connection is recorded only after the root check, so no other call can use it before then. A failed,
        // timed-out or aborted login or check must not leave a master or a socket file behind.
        const capMs = CONNECT_CAP_MS - (Date.now() - startedAt);
        const { how } = yield* openMaster(host, target, resolved, login, entry, capMs, stop.signal).pipe(
          Effect.tap(({ remainingMs }) => checkRoot(host, target, root, remainingMs, stop.signal)),
          // closeAll may have started during the checks: it would not see this Connection.
          Effect.tap(() => (closing ? stoppedError(host) : Effect.void)),
          Effect.onExit((exit) => (exit._tag === "Success" ? Effect.void : exitMaster(target))),
        );
        open.set(host, { target, route, forwards: new Map(), forwardLock: Semaphore.makeUnsafe(1) });
        return { text: `Connected to '${host}' as ${loginUser} (${routeText(route)}; login: ${how}).` };
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            opening.delete(host);
            ended();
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
        Effect.mapError((e) => new ToolError({ message: e.message })),
      );
      const { loginUser, route } = resolved;
      if (!resolved.explicitUser) {
        return yield* new ToolError({
          message: `~/.ssh/config sets no User for '${host}'. Not connecting: ssh would fall back to the local username '${loginUser}'. The Operator adds 'User <name>' to its Host block.`,
        });
      }
      if (loginUser === "root" && !root) {
        return yield* new ToolError({
          message: `'${host}' logs in as root. Not connecting: use ssh_connect_root for a root Login user.`,
        });
      }
      if (address !== route.address) {
        return yield* new ToolError({
          message: `REFUSED: address '${address}' differs from ~/.ssh/config, where ssh -G gives '${route.address}' for '${host}'. Not connecting.`,
        });
      }
      if (via !== route.via) {
        return yield* new ToolError({
          message: `REFUSED: via ${describe(via)} differs from ~/.ssh/config, where ssh -G gives ${describe(route.via)} (ProxyJump or ProxyCommand) for '${host}'. Not connecting.`,
        });
      }
      let login: LoginMethod = resolved.keyOnly ? "key-only" : "keys";
      let entry: string | undefined;
      if (!resolved.keyOnly) {
        const entries = yield* findPassEntries(options.credentials.passStore, host, loginUser);
        if (entries.length > 1) {
          return yield* new ToolError({
            message: `The pass entry of '${host}' as '${loginUser}' is ambiguous: ${entries.join(", ")}. Not connecting: the Operator keeps one of them.`,
          });
        }
        if (entries.length === 1) [login, entry] = ["keys-then-password", entries[0]];
      }
      return { resolved, login, entry };
    });

  const use: Connections["use"] = (host) =>
    Effect.suspend(() => {
      const connection = current(host);
      return connection ? Effect.succeed(connection.target) : Effect.fail(notOpen(host));
    });

  const forward: Connections["forward"] = (host, key, remote) =>
    Effect.gen(function* () {
      const connection = current(host);
      if (!connection) return yield* notOpen(host);
      return yield* connection.forwardLock.withPermit(
        Effect.gen(function* () {
          const existing = connection.forwards.get(key);
          if (existing !== undefined && existsSync(existing)) return existing;
          const socket = options.controlDir.socketPath();
          const result = yield* runProcess(SSH_BIN, forwardArgs(connection.target, socket, remote.host, remote.port), {
            env: sshEnv(),
            timeoutMs: CONTROL_TIMEOUT_MS,
          });
          if (yield* vanished(host, connection.target, result)) return yield* vanishedError(host);
          if (result.code !== 0 || result.timedOut || !existsSync(socket)) {
            yield* Effect.promise(() => rm(socket, { force: true }));
            const why = result.timedOut ? "ssh -O forward timed out" : sshReason(result.stderr) || `ssh exited with ${result.code}`;
            return yield* new ToolError({
              message: `Could not add the forward to ${remote.host}:${remote.port} on the Connection to '${host}': ${why}`,
            });
          }
          connection.forwards.set(key, socket);
          return socket;
        }),
      );
    });

  const vanished: Connections["vanished"] = (host, target, result) =>
    Effect.gen(function* () {
      const gone =
        result.code === 255 &&
        (!existsSync(target.controlPath) || result.stderr.includes(`Control socket connect(${target.controlPath})`));
      if (gone && open.get(host)?.target === target) yield* forget(host);
      return gone;
    });

  const vanishedError = (host: string) =>
    new ToolError({
      message: `The Connection to '${host}' vanished; the command may not have run, and ssh did not log in again. Call ssh_connect to open a new Connection.`,
    });

  /** The result of a remote command: its output as the agent sees it, then `[exit N]` or the timeout. */
  const commandResult = (result: RunResult, timeoutS: number) => {
    const output = cutForAgent(result.out, result.outTruncated);
    const separator = output.text === "" || output.text.endsWith("\n") ? "" : "\n";
    const status = result.timedOut
      ? `[timed out after ${timeoutS} s; the local ssh client was killed, the remote command may still be running]`
      : `[exit ${result.code ?? "unknown"}]`;
    return { output, text: `${output.text}${separator}${status}`, isError: result.timedOut || result.code !== 0 };
  };

  const run: Connections["run"] = (host, command, timeoutS) =>
    Effect.gen(function* () {
      const target = yield* use(host);
      const result = yield* runProcess(SSH_BIN, remoteArgs(target, command), {
        env: sshEnv(),
        timeoutMs: timeoutS * 1000,
      });
      if (yield* vanished(host, target, result)) return yield* vanishedError(host);
      const { text, isError } = commandResult(result, timeoutS);
      return { text, isError };
    });

  /** The sudo password of the Login user: the first line of their only `pass` entry. */
  const sudoPassword = (host: string, loginUser: string) =>
    Effect.gen(function* () {
      const entries = yield* findPassEntries(options.credentials.passStore, host, loginUser);
      if (entries.length === 0) {
        return yield* new ToolError({
          message: `sudo is unavailable on '${host}': no pass entry <…>/${host}/${loginUser} holds the sudo password of '${loginUser}'. Nothing was run.`,
        });
      }
      if (entries.length > 1) {
        return yield* new ToolError({
          message: `The pass entry of '${host}' as '${loginUser}' is ambiguous: ${entries.join(", ")}. Nothing was run: the Operator keeps one of them.`,
        });
      }
      return yield* readEntry(options.credentials, entries[0]!, options.readTimeoutMs).pipe(
        Effect.mapError((why) => new ToolError({ message: `${why} Nothing was run.` })),
      );
    });

  const sudo: Connections["sudo"] = ({ entry, host }) =>
    Effect.gen(function* () {
      if (entry && !entry.sudo) {
        return yield* new ToolError({
          message: `sudo is not allowed on '${host}': its Allowlist entry has sudo: false. Nothing was run.`,
        });
      }
      const target = yield* use(host);
      const password = yield* sudoPassword(host, target.loginUser);
      return { target, password };
    });

  const withhold: Connections["withhold"] = (host) =>
    Effect.gen(function* () {
      yield* close(host);
      return yield* new ToolError({
        message: `${WITHHELD_MESSAGE} The Connection to '${host}' was closed; call ssh_connect to open a new one.`,
      });
    });

  const runSudo: Connections["runSudo"] = ({ entry, host, command, timeoutS }) =>
    Effect.gen(function* () {
      const { target, password } = yield* sudo({ entry, host });
      const result = yield* runProcess(SSH_BIN, remoteArgs(target, sudoCommand(command)), {
        env: sshEnv(),
        timeoutMs: timeoutS * 1000,
        input: Buffer.from(`${password}\n`),
      });
      if (yield* vanished(host, target, result)) return yield* vanishedError(host);
      const { output, text, isError } = commandResult(result, timeoutS);
      // Both what the MCP server kept and what the agent would see: a cut can start inside a printed password.
      if (containsSecret(result.out, password, result.outTruncated) || containsSecret(output.shown, password, output.cut)) {
        return yield* withhold(host);
      }
      return { text, isError };
    });

  const close: Connections["close"] = (host) =>
    Effect.gen(function* () {
      const connection = current(host);
      if (!connection) return { text: `No Connection to '${host}' is open; nothing to close.` };
      open.delete(host);
      yield* exitMaster(connection.target);
      removeForwards(connection);
      return { text: `Closed the Connection to '${host}'.` };
    });

  const closeAll: Connections["closeAll"] = () =>
    Effect.gen(function* () {
      closing = true;
      // Stop the logins in progress, and wait until each closed the master it may have started.
      const logins = [...opening.values()];
      for (const login of logins) login.stop.abort();
      yield* Effect.promise(() => Promise.all(logins.map((login) => login.done)));
      yield* Effect.forEach(
        [...open.entries()],
        ([alias, connection]) => {
          open.delete(alias);
          return exitMaster(connection.target).pipe(Effect.ensuring(Effect.sync(() => removeForwards(connection))));
        },
        { concurrency: "unbounded", discard: true },
      );
    });

  return {
    isOpen: (alias) => current(alias) !== undefined,
    connect,
    run,
    runSudo,
    sudo,
    withhold,
    forward,
    use,
    vanished,
    close,
    closeAll,
  };
};
