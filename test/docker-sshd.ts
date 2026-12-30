/**
 * A throwaway sshd in Docker, for what the local test sshd cannot do: log in with a password or as root, and be a Linux
 * Host on every machine. Uses the image `ssh-secrets-mcp-test-sshd` (Debian sshd; `pwuser` with password `Pw-Test-123`,
 * `keyuser` key-only, and `toor`, user id 0 but not named root), started with `--rm` on a random 127.0.0.1 port. The
 * client key logs in as `keyuser`, `root` and `toor` (whose home is `/root`). `pnpm test:image` builds the image from
 * `test/docker/Dockerfile`; tests that need it are skipped without it, but in CI they fail.
 */
import { type ChildProcessByStdio, execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect as tcpConnect } from "node:net";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { inject } from "vitest";

declare module "vitest" {
  interface ProvidedContext {
    /** True in CI: a missing Docker image is an error. Set in `vitest.config.ts`. */
    readonly dockerImageRequired: boolean;
  }
}

export const DOCKER_IMAGE = "ssh-secrets-mcp-test-sshd";
export const PWUSER_PASSWORD = "Pw-Test-123";

/** Whether the image is built. Throws when it is not and `dockerImageRequired` is set, so that CI skips no test. */
export const dockerImageAvailable = (): boolean => {
  const available = spawnSync("docker", ["image", "inspect", DOCKER_IMAGE], { stdio: "ignore" }).status === 0;
  if (!available && inject("dockerImageRequired")) {
    throw new Error(`The Docker image '${DOCKER_IMAGE}' is not built, and CI needs it: run pnpm test:image.`);
  }
  return available;
};

export interface DockerSshd {
  readonly port: number;
  readonly address: string;
  /** A private key that `keyuser`, `root` and `toor` accept. */
  readonly clientKey: string;
  readonly knownHosts: string;
  /** A `Host` block for this sshd, with no `IdentityFile`. */
  readonly hostBlock: (alias: string, user: string, extra?: string) => string;
  /** The sshd's log lines so far. */
  readonly log: () => string;
  /** Run a shell command in the container as root, outside any Connection; returns its stdout. Throws on a non-zero exit. */
  readonly exec: (command: string) => string;
  /** Start a shell command in the container as root, which reads the stdin that the caller writes. */
  readonly start: (command: string) => ChildProcessByStdio<Writable, Readable, null>;
  readonly stop: () => Promise<void>;
}

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();

/** True once the port answers with an SSH banner. */
const banner = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = tcpConnect(port, "127.0.0.1");
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(1000, () => done(false));
    socket.on("data", (d) => done(d.toString().startsWith("SSH-")));
    socket.on("error", () => done(false));
    // docker-proxy accepts at once and closes the connection while sshd is not up yet.
    socket.on("close", () => done(false));
  });

/** `docker run` lost the race for the port Docker picked: another process bound it in between. */
const PORT_TAKEN = /address already in use|port is already allocated/i;
const RUN_ATTEMPTS = 5;

/**
 * Start the container on a 127.0.0.1 port that Docker picks. Docker can pick a port that another test's sshd or
 * server binds just before the container does; `docker run` then fails, and is tried again with a new pick.
 */
const runContainer = (dir: string): string => {
  for (let attempt = 1; ; attempt++) {
    const name = `sst-sshd-${randomBytes(6).toString("hex")}`;
    const run = spawnSync(
      "docker",
      [
        "run",
        "-d",
        "--rm",
        "--name",
        name,
        "-p",
        "127.0.0.1::22",
        DOCKER_IMAGE,
      ],
      { encoding: "utf8" },
    );
    if (run.status === 0) return run.stdout.trim();
    // A container whose port could not be bound may stay behind in the "created" state.
    spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
    if (attempt >= RUN_ATTEMPTS || !PORT_TAKEN.test(run.stderr)) {
      throw new Error(`docker run failed (attempt ${attempt}): ${run.stderr.trim()}`);
    }
  }
};

/** Installs the copied client key for `root` (and so `toor`) and `keyuser`, owned as sshd requires. */
const AUTHORIZE_CLIENT_KEY =
  "install -o root -g root -m 0644 /tmp/clientkey.pub /root/.ssh/authorized_keys && " +
  "install -o keyuser -g keyuser -m 0644 /tmp/clientkey.pub /home/keyuser/.ssh/authorized_keys && rm /tmp/clientkey.pub";

export async function startDockerSshd(): Promise<DockerSshd> {
  const dir = await mkdtemp("/tmp/sst-docker.");
  await chmod(dir, 0o700);
  execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "clientkey")]);
  let id: string;
  try {
    id = runContainer(dir);
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  try {
    docker("cp", join(dir, "clientkey.pub"), `${id}:/tmp/clientkey.pub`);
    docker("exec", id, "sh", "-c", AUTHORIZE_CLIENT_KEY);
    const port = Number(/:(\d+)\s*$/m.exec(docker("port", id, "22/tcp"))?.[1]);
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      ready = await banner(port);
      if (!ready) await new Promise((r) => setTimeout(r, 100));
    }
    if (!ready) throw new Error(`the Docker sshd on port ${port} sent no SSH banner`);
    const [type, key] = docker("exec", id, "cat", "/etc/ssh/ssh_host_ed25519_key.pub").split(" ");
    const knownHosts = join(dir, "known_hosts");
    await writeFile(knownHosts, `[127.0.0.1]:${port} ${type} ${key}\n`);
    return {
      port,
      address: `127.0.0.1:${port}`,
      clientKey: join(dir, "clientkey"),
      knownHosts,
      hostBlock: (alias, user, extra) =>
        [
          `Host ${alias}`,
          "  HostName 127.0.0.1",
          `  Port ${port}`,
          `  User ${user}`,
          `  UserKnownHostsFile ${knownHosts}`,
          "  GlobalKnownHostsFile /dev/null",
          ...(extra ? [extra] : []),
          "",
        ].join("\n"),
      log: () => {
        const r = spawnSync("docker", ["logs", id], { encoding: "utf8" });
        return r.stdout + r.stderr;
      },
      exec: (command) => execFileSync("docker", ["exec", "-u", "root", id, "sh", "-c", command], { encoding: "utf8" }),
      start: (command) => spawn("docker", ["exec", "-i", "-u", "root", id, "sh", "-c", command], { stdio: ["pipe", "pipe", "inherit"] }),
      stop: async () => {
        execFileSync("docker", ["stop", "-t", "1", id], { stdio: "ignore" });
        await rm(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    execFileSync("docker", ["stop", "-t", "1", id], { stdio: "ignore" });
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
