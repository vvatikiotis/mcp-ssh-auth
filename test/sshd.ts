/**
 * A throwaway sshd for the tests: runs as the current OS user on a free 127.0.0.1 port, with its own host key, a
 * client key in its authorized_keys and a known_hosts file. Logs in only as the current user. Never touches
 * ~/.ssh: every ssh call in the tests gets an ssh config file with `-F`.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, connect as tcpConnect } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";

export interface TestSshd {
  readonly dir: string;
  readonly port: number;
  /** The OS user the sshd lets in: the current user. */
  readonly user: string;
  /** A private key that the sshd accepts. */
  readonly clientKey: string;
  /** A private key that the sshd does not accept. */
  readonly otherKey: string;
  /** A known_hosts file with the sshd's host key. */
  readonly knownHosts: string;
  /** A known_hosts file with another host key for the same address. */
  readonly wrongKnownHosts: string;
  /** An empty known_hosts file. */
  readonly emptyKnownHosts: string;
  readonly address: string;
  /** A `Host` block for this sshd. */
  readonly hostBlock: (alias: string, options?: HostBlockOptions) => string;
  /** How many TCP connections and logins the sshd saw so far, from its log. */
  readonly authCount: () => Promise<{ connections: number; logins: number }>;
  readonly stop: () => Promise<void>;
}

export interface HostBlockOptions {
  /** Set `IdentityFile` in the block (key-only Host). Default true. */
  readonly identityFile?: string | false;
  readonly knownHosts?: string;
  /** `User` line; `null` leaves it out. Default: the current user. */
  readonly user?: string | null;
  /** Extra lines for the block. */
  readonly extra?: string;
}

/** A TCP port of 127.0.0.1 that nothing listens on. */
export const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))));
    });
  });

/** Whether a program listens on `port` of 127.0.0.1. */
export const listening = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = tcpConnect(port, "127.0.0.1");
    socket.on("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

const keygen = (file: string) => execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", file]);

export interface SshdOptions {
  /** Environment variables sshd sets in every session (`SetEnv`), overriding HOME, PATH and the rest. */
  readonly setEnv?: Readonly<Record<string, string>>;
  /** Text the sshd sends before authentication (`Banner`); ssh prints it on stderr. */
  readonly banner?: string;
}

export async function startSshd(sshdOptions: SshdOptions = {}): Promise<TestSshd> {
  const dir = await mkdtemp("/tmp/sst-sshd.");
  await chmod(dir, 0o700);
  const p = (name: string) => join(dir, name);
  keygen(p("hostkey"));
  keygen(p("otherhostkey"));
  keygen(p("clientkey"));
  keygen(p("otherkey"));
  await writeFile(p("authorized_keys"), await readFile(p("clientkey.pub")), { mode: 0o600 });
  if (sshdOptions.banner !== undefined) await writeFile(p("banner"), sshdOptions.banner);
  const port = await freePort();
  await writeFile(
    p("sshd_config"),
    [
      `Port ${port}`,
      "ListenAddress 127.0.0.1",
      `HostKey ${p("hostkey")}`,
      `PidFile ${p("sshd.pid")}`,
      `AuthorizedKeysFile ${p("authorized_keys")}`,
      "UsePAM no",
      "StrictModes no",
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "AllowAgentForwarding yes",
      "PerSourcePenalties no",
      "LogLevel VERBOSE",
      ...(sshdOptions.banner === undefined ? [] : [`Banner ${p("banner")}`]),
      ...(sshdOptions.setEnv
        ? [`SetEnv ${Object.entries(sshdOptions.setEnv).map(([k, v]) => `${k}=${v}`).join(" ")}`]
        : []),
      "",
    ].join("\n"),
  );
  const hostLine = (keyFile: string) => readFile(keyFile, "utf8").then((key) => `[127.0.0.1]:${port} ${key}`);
  await writeFile(p("known_hosts"), await hostLine(p("hostkey.pub")));
  await writeFile(p("wrong_known_hosts"), await hostLine(p("otherhostkey.pub")));
  await writeFile(p("empty_known_hosts"), "");

  const sshd: ChildProcess = spawn("/usr/sbin/sshd", ["-D", "-f", p("sshd_config"), "-E", p("sshd.log")], {
    stdio: "ignore",
  });
  for (let i = 0; i < 100 && !(await listening(port)); i++) await pause(50);

  const user = userInfo().username;
  return {
    dir,
    port,
    user,
    clientKey: p("clientkey"),
    otherKey: p("otherkey"),
    knownHosts: p("known_hosts"),
    wrongKnownHosts: p("wrong_known_hosts"),
    emptyKnownHosts: p("empty_known_hosts"),
    address: `127.0.0.1:${port}`,
    hostBlock: (alias, options = {}) => {
      const identity = options.identityFile ?? p("clientkey");
      const userLine = options.user === undefined ? user : options.user;
      return [
        `Host ${alias}`,
        "  HostName 127.0.0.1",
        `  Port ${port}`,
        ...(userLine === null ? [] : [`  User ${userLine}`]),
        ...(identity === false ? [] : [`  IdentityFile ${identity}`, "  IdentitiesOnly yes"]),
        `  UserKnownHostsFile ${options.knownHosts ?? p("known_hosts")}`,
        "  GlobalKnownHostsFile /dev/null",
        ...(options.extra ? [options.extra] : []),
        "",
      ].join("\n");
    },
    authCount: async () => {
      // sshd writes its log lines asynchronously; give the last one a moment.
      await pause(300);
      const lines = (await readFile(p("sshd.log"), "utf8").catch(() => "")).split("\n");
      return {
        connections: lines.filter((l) => /Connection from /.test(l)).length,
        logins: lines.filter((l) => /Accepted /.test(l)).length,
      };
    },
    stop: async () => {
      sshd.kill("SIGTERM");
      await new Promise((r) => (sshd.exitCode === null ? sshd.once("exit", r) : r(undefined)));
      await rm(dir, { recursive: true, force: true });
    },
  };
}
