/**
 * A throwaway sshd in Docker, for what the local test sshd cannot do: log in with a password or as root, and be a Linux
 * Host on every machine. Uses the image `ssh-secrets-mcp-test-sshd` (Debian sshd; `pwuser` with password `Pw-Test-123`,
 * `keyuser` key-only, and `toor`, user id 0 but not named root), started with `--rm` on a random 127.0.0.1 port. The
 * client key logs in as `keyuser`, `root` and `toor` (whose home is `/root`). `pnpm test:image` builds the image from
 * `test/docker/Dockerfile`; tests that need it are skipped without it, but in CI they fail.
 *
 * `exec` sends every command through one shell that stays open in the container: a new `docker exec` for each takes about
 * 35 ms, and the scenarios on transfers run thousands. The shell calls no program but `setsid`, `sh` and `tee`, as tests
 * replace others, such as `cat`. The test waits for the output without giving up its thread, so the pipes are FIFOs.
 * The stdout of a command goes through `tee`, which ends only when no process holds it: a process that a command leaves
 * behind cannot print into the output of the next one.
 */
import { type ChildProcessByStdio, execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, openSync, promises, readSync, writeSync } from "node:fs";
import { connect as tcpConnect } from "node:net";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { inject } from "vitest";
import { shQuote } from "../src/shell.ts";

const { chmod, mkdtemp, rm, writeFile } = promises;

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
  /**
   * Run a shell command in the container as root, outside any Connection; returns its stdout. Throws on a non-zero exit.
   * Also waits until no process that the command leaves behind holds its stdout or stderr.
   */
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

const openFifo = (path: string, own: "r" | "w") => {
  execFileSync("mkfifo", ["-m", "0600", path]);
  // Opening one end alone would block until the other is open.
  const both = openSync(path, "r+");
  const ends = { own: openSync(path, own), child: openSync(path, own === "r" ? "w" : "r") };
  closeSync(both);
  return ends;
};

const openShell = (id: string, dir: string) => {
  const commands = openFifo(join(dir, "commands"), "w");
  const output = openFifo(join(dir, "output"), "r");
  spawn("docker", ["exec", "-i", "-u", "root", id, "sh"], { stdio: [commands.child, output.child, "inherit"] }).unref();
  closeSync(commands.child);
  closeSync(output.child);

  const [afterStdout, afterStderr] = [randomBytes(16).toString("hex"), randomBytes(16).toString("hex")];
  let closed = false;
  const chunk = Buffer.alloc(65_536);
  const readUntil = (end: string) => {
    let read = Buffer.alloc(0);
    while (!read.subarray(-end.length).equals(Buffer.from(end))) {
      const size = readSync(output.own, chunk);
      if (size === 0) throw new Error(`the open shell in the container ${id} ended`);
      read = Buffer.concat([read, chunk.subarray(0, size)]);
    }
    return read.subarray(0, -end.length);
  };

  return {
    exec: (command: string) => {
      if (closed) throw new Error(`the Docker sshd is stopped, so it cannot run: ${command}`);
      const run = `stderr=$(setsid sh -c ${shQuote(command)} 2>&1 >&3 3>&- 4>&- 5>&- </dev/null)`;
      const statusAndStderr = `$({ { ${run}; printf '%s %s' "$?" "$stderr" >&4; } 3>&1 | tee >&5; } 4>&1)`;
      writeSync(commands.own, `{ rest=${statusAndStderr}; } 5>&1; printf '%s%s%s' ${afterStdout} "$rest" ${afterStderr}\n`);
      const read = readUntil(afterStderr);
      const stdoutEnd = read.lastIndexOf(afterStdout);
      const [, status, stderr] = /^(\d+) ([^]*)$/.exec(read.subarray(stdoutEnd + afterStdout.length).toString()) ?? [];
      if (status !== "0") throw new Error(`Command failed on the Docker sshd with exit code ${status}: ${command}\n${stderr}`);
      return read.subarray(0, stdoutEnd).toString();
    },
    close: () => {
      closed = true;
      closeSync(commands.own);
      closeSync(output.own);
    },
  };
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
    const shell = openShell(id, dir);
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
      exec: shell.exec,
      start: (command) => spawn("docker", ["exec", "-i", "-u", "root", id, "sh", "-c", command], { stdio: ["pipe", "pipe", "inherit"] }),
      stop: async () => {
        shell.close();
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
