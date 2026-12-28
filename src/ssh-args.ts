/**
 * ssh argument lists for a Connection. Every list puts `--` before the alias, so nothing after it (such as a
 * remote command starting with `-`) is read as an ssh option. Options given here override `~/.ssh/config`.
 */
import { Effect } from "effect";
import { type RunOptions, type RunResult, runProcess } from "./run-process.ts";
import { SSH_BIN } from "./ssh-config.ts";

/** What every ssh call for one Connection needs. */
export interface ConnectionHandle {
  /** An ssh config file for `-F`; unset: ssh reads its usual files. */
  readonly configFile?: string;
  readonly controlPath: string;
  readonly loginUser: string;
  readonly alias: string;
}

const configArgs = (handle: ConnectionHandle) => (handle.configFile === undefined ? [] : ["-F", handle.configFile]);
const options = (...values: ReadonlyArray<string>) => values.flatMap((value) => ["-o", value]);
const tail = (handle: ConnectionHandle) => ["-o", `ControlPath=${handle.controlPath}`, "-l", handle.loginUser, "--", handle.alias];

/** Nothing from `~/.ssh/config` may forward the agent, X11 or ports, or run a local or remote command. */
const NO_EXTRAS = options(
  "ForwardAgent=no",
  "ForwardX11=no",
  "ClearAllForwardings=yes",
  "PermitLocalCommand=no",
  "RemoteCommand=none",
);

/** ssh's `ConnectTimeout`, in seconds: reaching the Host, the handshake and the key exchange. */
export const CONNECT_TIMEOUT_S = 10;

/**
 * Only matter when the master is gone: ssh then falls back to a connection of its own, and these make that attempt
 * fail before it reaches the Host or a jump host. A ProxyCommand that fails at once replaces the Route's ProxyJump or
 * ProxyCommand (whose child ssh would not get these options) and the direct TCP connection; ssh would otherwise try
 * at least the `none` method. The rest are a second line, should a connection ever be made.
 */
const NO_FALLBACK_LOGIN = options(
  "ProxyCommand=/usr/bin/false",
  "BatchMode=yes",
  "PreferredAuthentications=none",
  "PasswordAuthentication=no",
  "KbdInteractiveAuthentication=no",
  "PubkeyAuthentication=no",
  "GSSAPIAuthentication=no",
  "HostbasedAuthentication=no",
  `ConnectTimeout=${CONNECT_TIMEOUT_S}`,
);

/**
 * How a master logs in. `key-only`: the Host's own block sets `IdentityFile`, so password and
 * keyboard-interactive login are off. `keys`: no `pass` entry, so nothing can answer a password prompt.
 * `keys-then-password`: keys first, then one password attempt answered by the askpass helper.
 */
export type LoginMethod = "key-only" | "keys" | "keys-then-password";

/**
 * The master connection. With `-f`, ssh returns once logged in and the master stays in the background; it
 * exits after `idleTimeout` (ssh's `ControlPersist`) with no client.
 *
 * `BatchMode=yes` (no password Host): nothing is ever asked. For a password Host, every prompt goes to the
 * askpass helper (`SSH_ASKPASS_REQUIRE=force` in ssh's environment), which answers only the password prompt;
 * unknown host keys are refused by `StrictHostKeyChecking=yes`, not asked about.
 */
export const masterArgs = (handle: ConnectionHandle, login: LoginMethod, idleTimeout: string): string[] => [
  ...configArgs(handle),
  "-f",
  "-N",
  ...options(
    "ControlMaster=yes",
    `ControlPersist=${idleTimeout}`,
    // What the Host sends below ERROR (a login banner, keyboard-interactive instructions, its reason for
    // disconnecting) is not printed: the agent must get no text from the Host.
    "LogLevel=ERROR",
    "StrictHostKeyChecking=yes",
    `ConnectTimeout=${CONNECT_TIMEOUT_S}`,
    ...(login === "keys-then-password"
      ? ["BatchMode=no", "NumberOfPasswordPrompts=1", "PreferredAuthentications=publickey,keyboard-interactive,password"]
      : ["BatchMode=yes"]),
    ...(login === "key-only" ? ["PasswordAuthentication=no", "KbdInteractiveAuthentication=no"] : []),
  ),
  ...NO_EXTRAS,
  "-x",
  ...tail(handle),
];

/** A remote command through the master. */
export const remoteArgs = (handle: ConnectionHandle, command: string): string[] => [
  ...configArgs(handle),
  ...options("ControlMaster=no"),
  ...NO_FALLBACK_LOGIN,
  ...NO_EXTRAS,
  "-x",
  "-T",
  ...tail(handle),
  command,
];

/** The first sentence of the error when the local ssh client did not start; `reason` is `RunResult.notStarted`. */
export const clientNotStarted = (reason: string) => `The local ssh client did not start: ${reason}.`;

/** The line on stderr when the local ssh client did not start to close a master; `reason` is `RunResult.notStarted`. */
export const masterNotClosed = (controlPath: string, reason: string) =>
  `ssh-secrets-mcp: could not close the master of ${controlPath}: the local ssh client did not start: ${reason}`;

/** All that macOS's ssh prints when the master got the command but not ssh's stdin, stdout and stderr. */
const SEND_FDS_FAILED = /^(?:mm_send_fd: sendmsg\(\d+\): [^\r\n]+\r?\n)?mux_client_request_session: send fds failed\r?\n?$/;

const sendFdsFailed = (result: RunResult) => result.code === 255 && !result.timedOut && SEND_FDS_FAILED.test(result.stderr);

/**
 * Run `command` on the Host through the master. macOS's ssh fails to hand its stdin, stdout and stderr to the master
 * for commands of some sizes around 8 KB; the master then starts no session, so the command runs once more, with
 * spaces in front that change its size. After any other failure it is not run again:
 * after a timeout too, when ssh also exits with 255.
 */
export const runRemote = (handle: ConnectionHandle, command: string, options: RunOptions): Effect.Effect<RunResult> =>
  runProcess(SSH_BIN, remoteArgs(handle, command), options).pipe(
    Effect.flatMap((result) =>
      sendFdsFailed(result) ? runProcess(SSH_BIN, remoteArgs(handle, `${" ".repeat(256)}${command}`), options) : Effect.succeed(result),
    ),
  );

/**
 * What every `ssh -O` command needs. `ControlMaster=no` keeps a `ControlMaster yes` or `ask` in `~/.ssh/config` from
 * making ssh skip the control socket and log in to the Host, and `NO_FALLBACK_LOGIN` stops any login should one still
 * be tried. `LogLevel=ERROR` keeps a `LogLevel QUIET` there from hiding ssh's line.
 */
const controlCommand = (handle: ConnectionHandle, command: string) => [
  ...configArgs(handle),
  ...options("ControlMaster=no", "LogLevel=ERROR"),
  ...NO_FALLBACK_LOGIN,
  "-O",
  command,
];

/** `ssh -O exit`: tells the master to close. */
export const exitArgs = (handle: ConnectionHandle): string[] => [...controlCommand(handle, "exit"), ...tail(handle)];

/** `ssh -O check`: asks the master whether it is running. */
export const checkArgs = (handle: ConnectionHandle): string[] => [...controlCommand(handle, "check"), ...tail(handle)];

/**
 * `ssh -O forward`: the master adds a forward from the local Unix socket `socket` to `remoteHost:remotePort` as seen
 * from the Host. No new login. Nothing here may clear the forward, so no `ClearAllForwardings`.
 */
export const forwardArgs = (handle: ConnectionHandle, socket: string, remoteHost: string, remotePort: number): string[] => [
  ...controlCommand(handle, "forward"),
  "-L",
  `${socket}:${remoteHost}:${remotePort}`,
  ...tail(handle),
];
