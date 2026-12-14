import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { Data, Effect } from "effect";
import type { AllowlistEntry } from "./config.ts";
import type { ControlDir } from "./control-dir.ts";
import { outputForAgent } from "./output.ts";
import { findPassEntries } from "./pass-store.ts";
import { runProcess } from "./run-process.ts";
import { CONNECT_TIMEOUT_S, exitArgs, masterArgs, remoteArgs, type SshTarget } from "./ssh-args.ts";
import { type Route, resolveHost, SAFE_PATH, SSH_BIN, type SshConfigOptions } from "./ssh-config.ts";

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
  readonly passStore: string;
  readonly controlDir: ControlDir;
  /** ssh's `ControlPersist`: a Connection closes after this long idle. */
  readonly idleTimeout: string;
}

/** One Connection this MCP server opened. */
interface Connection {
  readonly target: SshTarget;
  readonly route: Route;
}

export interface Connections {
  /**
   * Whether a Connection to the alias is open, from the MCP server's own record. Never talks to the master,
   * so asking does not reset its idle timer. A Connection whose control socket is gone (ssh closed it after
   * the idle time, or it vanished) is dropped from the record.
   */
  readonly isOpen: (alias: string) => boolean;
  readonly connect: (entry: AllowlistEntry | undefined, host: string, address: string, via: string | undefined) => Effect.Effect<ToolResult, ToolError>;
  readonly run: (host: string, command: string, timeoutS: number) => Effect.Effect<ToolResult, ToolError>;
  readonly close: (host: string) => Effect.Effect<ToolResult>;
  /** Close every Connection: the MCP server is exiting. */
  readonly closeAll: () => Effect.Effect<void>;
}

const sshEnv = (): NodeJS.ProcessEnv => ({ ...process.env, PATH: SAFE_PATH });

/** ssh's own diagnostics, one per line; drops the notice OpenSSH 10 prints when stdin is not a terminal. */
const sshReason = (stderr: string) =>
  stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("Pseudo-terminal will not be allocated"))
    .join("\n");

const routeText = (route: Route) => (route.via === undefined ? `address ${route.address}` : `address ${route.address}, via ${route.via}`);

const describe = (value: string | undefined) => (value === undefined ? "absent" : `'${value}'`);

export const makeConnections = (options: ConnectionsOptions): Connections => {
  const open = new Map<string, Connection>();
  /** Aliases whose Connection is being opened by a call. */
  const opening = new Set<string>();

  const forget = (alias: string) =>
    Effect.promise(async () => {
      const connection = open.get(alias);
      open.delete(alias);
      if (connection) await rm(connection.target.controlPath, { force: true });
    });

  const current = (alias: string): Connection | undefined => {
    const connection = open.get(alias);
    if (connection && !existsSync(connection.target.controlPath)) {
      open.delete(alias);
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

  const notOpen = (host: string) =>
    new ToolError({
      message: `No Connection to '${host}' is open. Call ssh_connect (or ssh_connect_root for a root Login user) first.`,
    });

  const loginFailure = (host: string, loginUser: string, why: string) =>
    new ToolError({ message: `Login to '${host}' as '${loginUser}' failed: ${why}` });

  const openMaster = (host: string, target: SshTarget, keyOnly: boolean) =>
    Effect.gen(function* () {
      const result = yield* runProcess(SSH_BIN, masterArgs(target, keyOnly, options.idleTimeout), {
        env: sshEnv(),
        timeoutMs: CONNECT_CAP_MS,
      });
      if (result.code === 0 && !result.timedOut && existsSync(target.controlPath)) return;
      const reason = sshReason(result.stderr);
      if (result.timedOut || /timed out/i.test(reason)) {
        return yield* loginFailure(host, target.loginUser, `timed out after ${CONNECT_TIMEOUT_S} s.${reason ? `\n${reason}` : ""}`);
      }
      const denied = /Permission denied/.test(reason);
      let why = reason || `ssh exited with ${result.code}`;
      if (denied && keyOnly) {
        why += `\n'${host}' is key-only (its Host block in ~/.ssh/config sets IdentityFile): password login is off, and the key was refused.`;
      } else if (denied) {
        const entries = yield* findPassEntries(options.passStore, host, target.loginUser);
        why +=
          entries.length === 0
            ? `\nThe keys were refused, and no pass entry <…>/${host}/${target.loginUser} exists, so no password was offered.`
            : `\nThe keys were refused. Password login from the pass store is not available yet, so no password was offered.`;
      }
      return yield* loginFailure(host, target.loginUser, why);
    }).pipe(
      // A failed, timed-out or aborted login must not leave a master or a socket file behind.
      Effect.onExit((exit) => (exit._tag === "Success" ? Effect.void : exitMaster(target))),
    );

  const connect: Connections["connect"] = (entry, host, address, via) =>
    Effect.gen(function* () {
      if (!entry) return yield* new ToolError({ message: `'${host}' is not in the Allowlist.` });
      const existing = current(host);
      if (existing) {
        return {
          text: `A Connection to '${host}' is already open (Login user ${existing.target.loginUser}, ${routeText(existing.route)}). Nothing was opened.`,
        };
      }
      if (opening.has(host)) {
        return yield* new ToolError({
          message: `REFUSED: a Connection to '${host}' is being opened by another call. Only one Connection per Host; retry after it completes.`,
        });
      }
      opening.add(host);
      return yield* Effect.gen(function* () {
        const resolved = yield* resolveHost(host, options.ssh).pipe(
          Effect.mapError((e) => new ToolError({ message: e.message })),
        );
        const { loginUser, route } = resolved;
        if (!resolved.explicitUser) {
          return yield* new ToolError({
            message: `~/.ssh/config sets no User for '${host}'. Not connecting: ssh would fall back to the local username '${loginUser}'. The Operator adds 'User <name>' to its Host block.`,
          });
        }
        if (loginUser === "root") {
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
        const target: SshTarget = {
          ...(options.ssh.file === undefined ? {} : { configFile: options.ssh.file }),
          controlPath: options.controlDir.socketPath(),
          loginUser,
          alias: host,
        };
        yield* openMaster(host, target, resolved.keyOnly);
        open.set(host, { target, route });
        const login = resolved.keyOnly ? "key-only" : "keys";
        return { text: `Connected to '${host}' as ${loginUser} (${routeText(route)}; login: ${login}).` };
      }).pipe(Effect.ensuring(Effect.sync(() => opening.delete(host))));
    });

  const run: Connections["run"] = (host, command, timeoutS) =>
    Effect.gen(function* () {
      const connection = current(host);
      if (!connection) return yield* notOpen(host);
      const { target } = connection;
      const result = yield* runProcess(SSH_BIN, remoteArgs(target, command), {
        env: sshEnv(),
        timeoutMs: timeoutS * 1000,
      });
      // ssh exits with 255 when the master is gone: then it tried a direct login, which the options refuse.
      const vanished =
        result.code === 255 &&
        (!existsSync(target.controlPath) || result.stderr.includes(`Control socket connect(${target.controlPath})`));
      if (vanished) {
        yield* forget(host);
        return yield* new ToolError({
          message: `The Connection to '${host}' vanished; the command may not have run, and ssh did not log in again. Call ssh_connect to open a new Connection.`,
        });
      }
      const output = outputForAgent(result.out, result.outTruncated);
      const separator = output === "" || output.endsWith("\n") ? "" : "\n";
      const status = result.timedOut
        ? `[timed out after ${timeoutS} s; the local ssh client was killed, the remote command may still be running]`
        : `[exit ${result.code ?? "unknown"}]`;
      return { text: `${output}${separator}${status}`, isError: result.timedOut || result.code !== 0 };
    });

  const close: Connections["close"] = (host) =>
    Effect.gen(function* () {
      const connection = current(host);
      if (!connection) return { text: `No Connection to '${host}' is open; nothing to close.` };
      open.delete(host);
      yield* exitMaster(connection.target);
      return { text: `Closed the Connection to '${host}'.` };
    });

  const closeAll: Connections["closeAll"] = () =>
    Effect.forEach(
      [...open.entries()],
      ([alias, connection]) => {
        open.delete(alias);
        return exitMaster(connection.target);
      },
      { concurrency: "unbounded", discard: true },
    );

  return { isOpen: (alias) => current(alias) !== undefined, connect, run, close, closeAll };
};
