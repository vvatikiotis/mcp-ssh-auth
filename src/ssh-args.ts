/**
 * ssh argument lists for a Connection. Every list puts `--` before the alias, so nothing after it (such as a
 * remote command starting with `-`) is read as an ssh option. Options given here override `~/.ssh/config`.
 */

/** What every ssh call for one Connection needs. */
export interface SshTarget {
  /** An ssh config file for `-F`; unset: ssh reads its usual files. */
  readonly configFile?: string;
  readonly controlPath: string;
  readonly loginUser: string;
  readonly alias: string;
}

const configArgs = (target: SshTarget) => (target.configFile === undefined ? [] : ["-F", target.configFile]);
const options = (...values: ReadonlyArray<string>) => values.flatMap((value) => ["-o", value]);
const tail = (target: SshTarget) => ["-o", `ControlPath=${target.controlPath}`, "-l", target.loginUser, "--", target.alias];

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
 * Only matter when the master is gone: ssh then falls back to a direct connection, and these make that
 * attempt fail instead of logging in again.
 */
const NO_FALLBACK_LOGIN = options(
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
 * The master connection. With `-f`, ssh returns once logged in and the master stays in the background; it
 * exits after `idleTimeout` (ssh's `ControlPersist`) with no client.
 *
 * `BatchMode=yes`: nothing is ever asked on a terminal (key passphrases, unknown host keys). Password login
 * through the `pass` store is not built yet, so every Host logs in with keys only for now; a key-only Host
 * also turns password and keyboard-interactive login off.
 */
export const masterArgs = (target: SshTarget, keyOnly: boolean, idleTimeout: string): string[] => [
  ...configArgs(target),
  "-f",
  "-N",
  ...options(
    "ControlMaster=yes",
    `ControlPersist=${idleTimeout}`,
    "BatchMode=yes",
    "StrictHostKeyChecking=yes",
    `ConnectTimeout=${CONNECT_TIMEOUT_S}`,
    ...(keyOnly ? ["PasswordAuthentication=no", "KbdInteractiveAuthentication=no"] : []),
  ),
  ...NO_EXTRAS,
  "-x",
  ...tail(target),
];

/** A remote command through the master. */
export const remoteArgs = (target: SshTarget, command: string): string[] => [
  ...configArgs(target),
  ...options("ControlMaster=no"),
  ...NO_FALLBACK_LOGIN,
  ...NO_EXTRAS,
  "-x",
  "-T",
  ...tail(target),
  command,
];

/** `ssh -O exit`: tells the master to close. */
export const exitArgs = (target: SshTarget): string[] => [...configArgs(target), "-O", "exit", ...tail(target)];
