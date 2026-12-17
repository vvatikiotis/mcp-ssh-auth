import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { connect } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { ALIVE_SOCKET, controlDirPath } from "../src/control-dir.ts";
import type { McpServerOptions } from "../src/server.ts";
import { startSshd, type TestSshd } from "./sshd.ts";

const main = join(import.meta.dirname, "..", "src", "main.ts");
const testServer = join(import.meta.dirname, "stdio-server.ts");
const closeFailsServer = join(import.meta.dirname, "stdio-server-close-fails.ts");

let home: string;
const children: ChildProcessWithoutNullStreams[] = [];

/** Node arguments that make the account's home folder (from the passwd entry, through `userInfo`) the folder in HOME. */
const accountHomeIsHome = [
  "--import",
  'data:text/javascript,import os from "node:os"; import { syncBuiltinESMExports } from "node:module"; const { userInfo } = os; os.userInfo = (options) => ({ ...userInfo(options), homedir: process.env.HOME }); syncBuiltinESMExports();',
];

/**
 * Start the MCP server the way a harness does, with HOME, and the account's home folder it must match, pointing at a
 * temporary folder.
 */
async function startProcess(config: string) {
  await mkdir(join(home, ".config", "ssh-secrets-mcp"), { recursive: true });
  await writeFile(join(home, ".config", "ssh-secrets-mcp", "config.yaml"), config);
  return spawnServer([...accountHomeIsHome, main], { ...process.env, HOME: home });
}

/** Run an MCP server process with these arguments, and initialize an MCP session with it over stdio. */
async function spawnServer(args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) {
  const proc = spawn(process.execPath, args, { env, stdio: "pipe" });
  children.push(proc);
  const exited = new Promise<number | null>((resolve) => proc.on("exit", (code) => resolve(code)));
  const responses = new Map<number, (message: Record<string, unknown>) => void>();
  createInterface({ input: proc.stdout }).on("line", (line) => {
    const message = JSON.parse(line) as Record<string, unknown>;
    responses.get(message.id as number)?.(message);
  });
  let nextId = 1;
  const request = (method: string, params: Record<string, unknown> = {}) => {
    const id = nextId++;
    const response = new Promise<Record<string, unknown>>((resolve, reject) => {
      responses.set(id, resolve);
      void exited.then((code) => reject(new Error(`MCP server exited with ${code} before answering ${method}`)));
    });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return response;
  };
  await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  });
  proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  return { proc, request, exited };
}

/** Inodes of the TCP and UDP sockets (IPv4 and IPv6) known to the kernel's network tables. */
async function inetSocketInodes(): Promise<Set<string>> {
  const inodes = new Set<string>();
  for (const table of ["tcp", "tcp6", "udp", "udp6"]) {
    const text = await readFile(`/proc/net/${table}`, "utf8").catch(() => "");
    for (const line of text.split("\n").slice(1)) {
      const inode = line.trim().split(/\s+/)[9];
      if (inode) inodes.add(inode);
    }
  }
  return inodes;
}

/** Inodes of the sockets a process has open. */
async function socketInodesOf(pid: number): Promise<string[]> {
  const fds = await readdir(`/proc/${pid}/fd`);
  const links = await Promise.all(fds.map((fd) => readlink(`/proc/${pid}/fd/${fd}`).catch(() => "")));
  return links.flatMap((link) => link.match(/^socket:\[(\d+)\]$/)?.[1] ?? []);
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ssh-secrets-mcp-test-home-"));
});

/** SIGTERM, so each process closes its Connections and removes its subfolder; SIGKILL if it does not exit. */
const stopChildren = () =>
  Promise.all(
    children.splice(0).map(async (proc) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      const exited = new Promise((resolve) => proc.on("exit", resolve));
      proc.kill("SIGTERM");
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
      proc.kill("SIGKILL");
    }),
  );

afterEach(async () => {
  await stopChildren();
  await rm(home, { recursive: true, force: true });
});

describe("MCP server over stdio", () => {
  test("answers ssh_hosts with the config file from the Operator's home folder", async () => {
    const { request } = await startProcess("hosts: {}\n");
    const response = await request("tools/call", { name: "ssh_hosts", arguments: {} });
    expect(response.result).toEqual({ content: [{ type: "text", text: "[]" }] });
  });

  test("creates the control socket folder /tmp/ssh-secrets-mcp-<uid> with mode 0700", async () => {
    await startProcess("hosts: {}\n");
    const info = await stat(controlDirPath(process.getuid?.() ?? -1));
    expect(info.mode & 0o777).toBe(0o700);
  });

  test.runIf(process.platform === "linux")("opens no network port", async () => {
    const { proc, request } = await startProcess("hosts: {}\n");
    await request("tools/call", { name: "ssh_hosts", arguments: {} });
    const inet = await inetSocketInodes();
    const own = await socketInodesOf(proc.pid ?? -1);
    expect(own.filter((inode) => inet.has(inode))).toEqual([]);
  });

  test("exits when the harness closes its stdin", async () => {
    const { proc, exited } = await startProcess("hosts: {}\n");
    proc.stdin.end();
    const code = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve("still running"), 3000))]);
    expect(code).toBe(0);
  });

  test("exits when the harness sends SIGTERM", async () => {
    const { proc, exited } = await startProcess("hosts: {}\n");
    proc.kill("SIGTERM");
    const code = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve("still running"), 3000))]);
    expect(code).toBe(0);
  });
});

describe("an MCP server process that cannot close everything on exit", () => {
  let dir: string;
  beforeEach(async () => {
    // Short: socket paths must fit the Unix socket limit.
    dir = await mkdtemp("/tmp/sst-close.");
  });
  afterEach(async () => {
    await stopChildren();
    await rm(dir, { recursive: true, force: true });
  });

  test("writes one line to stderr, and still exits with 0", async () => {
    await writeFile(join(dir, "config.yaml"), "hosts: {}\n");
    await mkdir(join(dir, "password-store"));
    const options: Omit<McpServerOptions, "env" | "warn"> = {
      configFile: join(dir, "config.yaml"),
      passStore: join(dir, "password-store"),
      controlDir: join(dir, "control"),
      home: dir,
      localUser: userInfo().username,
    };
    const { proc } = await spawnServer([closeFailsServer, JSON.stringify(options)], process.env);
    let stderr = "";
    proc.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    // "close", not "exit": stderr is read to its end.
    const closed = new Promise<number | null>((resolve) => proc.on("close", (code) => resolve(code)));
    proc.kill("SIGTERM");
    expect(await closed).toBe(0);
    expect(stderr).toBe("ssh-secrets-mcp: could not close everything on exit: stdio would not close\n");
  });
});

describe("a home folder the MCP server does not start in", () => {
  let refusedHome: string;
  afterEach(async () => {
    await rm(refusedHome, { recursive: true, force: true });
  });

  /** Whether a process answers on this alive socket. */
  const aliveAnswers = (socket: string) =>
    new Promise<boolean>((resolve) => {
      const conn = connect(socket);
      conn.on("connect", () => {
        conn.destroy();
        resolve(true);
      });
      conn.on("error", () => resolve(false));
    });

  /**
   * Start `src/main.ts` with HOME set to `home`, send it an MCP `initialize`, and wait for it to exit. HOME is a
   * temporary folder, so no real config file is read. The control socket folder is the real one; only its entries are
   * read, before and after: subfolders that appeared meanwhile and that no running process answers on were left by
   * this process (a running MCP server of another test run answers on its own). `nodeArgs` go to node before
   * `src/main.ts`.
   */
  const runWithHome = async (home: string, nodeArgs: ReadonlyArray<string>) => {
    const controlDir = controlDirPath(process.getuid?.() ?? -1);
    const before = new Set(await readdir(controlDir).catch(() => []));
    const proc = spawn(process.execPath, [...nodeArgs, main], { env: { ...process.env, HOME: home }, stdio: "pipe" });
    children.push(proc);
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    proc.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    proc.stdin.on("error", () => {});
    const exited = new Promise<number | null>((resolve) => proc.on("close", (code) => resolve(code)));
    const initialize = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
    };
    proc.stdin.write(`${JSON.stringify(initialize)}\n`);
    const code = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve("still running"), 5000))]);
    const appeared = (await readdir(controlDir).catch(() => [])).filter((name) => !before.has(name));
    const left: string[] = [];
    for (const name of appeared) {
      if (!(await aliveAnswers(join(controlDir, name, ALIVE_SOCKET)))) left.push(name);
    }
    return { code, stdout, stderr, left };
  };

  test.each([
    ["[", "a glob character", "ssh-secrets-mcp-test-home[x]-"],
    ["é", "a character outside ASCII", "ssh-secrets-mcp-test-josé-"],
  ])(
    "a HOME holding '%s' (%s): the MCP server writes one error to stderr and exits",
    async (char, what, prefix) => {
      refusedHome = await mkdtemp(join(tmpdir(), prefix));
      const { code, stdout, stderr, left } = await runWithHome(refusedHome, []);
      expect(code).not.toBe("still running");
      expect(code).not.toBe(0);
      expect(stderr).toBe(
        `ssh-secrets-mcp cannot run with the home folder ${refusedHome}: its path holds '${char}', ${what}, which ssh may expand differently from platform to platform. ` +
          `Use an account whose home folder path holds none of *, ?, [, a backslash or a character outside ASCII, and leave HOME set to it (Operator-Guide.md, "Home folder").\n`,
      );
      expect(stdout).toBe("");
      expect(left).toEqual([]);
    },
  );

  test("a HOME that is a link to the account's home folder: the MCP server writes one error to stderr and exits", async () => {
    refusedHome = await mkdtemp(join(tmpdir(), "ssh-secrets-mcp-test-home-"));
    const link = join(refusedHome, "home");
    await symlink(userInfo().homedir, link);
    const { code, stdout, stderr, left } = await runWithHome(link, []);
    expect(code).not.toBe("still running");
    expect(code).not.toBe(0);
    expect(stderr).toBe(
      `ssh-secrets-mcp cannot run with HOME=${link}: the home folder of the Operator's account is ${userInfo().homedir}. ` +
        `ssh, pass and the MCP server would read some files under one and some under the other. Leave HOME set to ${userInfo().homedir} (Operator-Guide.md, "Home folder").\n`,
    );
    expect(stdout).toBe("");
    expect(left).toEqual([]);
  });

  test("an operating system that gives no user id, with a HOME holding '[' too: the MCP server writes only the user id error and exits", async () => {
    refusedHome = await mkdtemp(join(tmpdir(), "ssh-secrets-mcp-test-home[x]-"));
    const noUserId = ["--import", "data:text/javascript,delete process.getuid"];
    const { code, stdout, stderr, left } = await runWithHome(refusedHome, noUserId);
    expect(code).not.toBe("still running");
    expect(code).not.toBe(0);
    expect(stderr).toBe(
      `ssh-secrets-mcp cannot run on ${process.platform}: the operating system gives it no user id, which it needs for the control socket folder. Version 1 runs on macOS only.\n`,
    );
    expect(stdout).toBe("");
    expect(left).toEqual([]);
  });
});

describe("Connections of an MCP server process that was killed", () => {
  let sshd: TestSshd;
  let dir: string;
  let options: Omit<McpServerOptions, "env" | "warn">;
  beforeAll(async () => {
    sshd = await startSshd();
  });
  afterAll(async () => {
    await sshd.stop();
  });
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ssh-secrets-mcp-test-"));
    await mkdir(join(dir, "password-store"));
    await writeFile(join(dir, "config.yaml"), "hosts:\n  example-host-4: { sudo: false }\n");
    await writeFile(join(dir, "ssh_config"), sshd.hostBlock("example-host-4"));
    options = {
      configFile: join(dir, "config.yaml"),
      sshConfigFile: join(dir, "ssh_config"),
      passStore: join(dir, "password-store"),
      // Short: socket paths must fit the Unix socket limit.
      controlDir: await mkdtemp("/tmp/sst-ctl."),
      home: dir,
      localUser: userInfo().username,
      idleTimeout: "2m",
    };
  });
  afterEach(async () => {
    await stopChildren();
    // A failed test may leave a master running: each holds its control socket's path in its arguments.
    spawnSync("pkill", ["-f", options.controlDir]);
    await rm(options.controlDir, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  });

  const startServer = () => spawnServer([testServer, JSON.stringify(options)], process.env);

  /** Start an MCP server process and open a Connection to example-host-4; returns it with its subfolder and control socket. */
  const startConnected = async () => {
    const before = new Set(await readdir(options.controlDir));
    const server = await startServer();
    const connected = await server.request("tools/call", {
      name: "ssh_connect",
      arguments: { host: "example-host-4", address: sshd.address },
    });
    expect(connected.result).toMatchObject({ content: [{ type: "text", text: expect.stringMatching(/^Connected to 'example-host-4'/) }] });
    const [name] = (await readdir(options.controlDir)).filter((n) => !before.has(n));
    const subfolder = join(options.controlDir, name!);
    const sockets = (await readdir(subfolder)).filter((n) => n !== ALIVE_SOCKET);
    expect(sockets).toHaveLength(1);
    return { ...server, subfolder, socket: join(subfolder, sockets[0]!) };
  };

  /** Whether a master answers on the socket, asked from outside the MCP server. */
  const masterAnswers = (socket: string) =>
    spawnSync("/usr/bin/ssh", ["-F", "/dev/null", "-O", "check", "-o", `ControlPath=${socket}`, "x"]).status === 0;
  /** Whether an ssh process with this control socket in its arguments (the master) runs. */
  const masterRuns = (socket: string) => spawnSync("pgrep", ["-f", socket]).status === 0;

  const waitFor = async (check: () => boolean, ms = 10_000) => {
    for (const end = Date.now() + ms; Date.now() < end; ) {
      if (check()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("timed out waiting");
  };

  test("the next MCP server process to start closes them and removes the killed process's subfolder", async () => {
    const first = await startConnected();
    first.proc.kill("SIGKILL");
    await first.exited;
    expect(masterAnswers(first.socket)).toBe(true);

    await startServer();
    await waitFor(() => !masterRuns(first.socket));
    expect(masterAnswers(first.socket)).toBe(false);
    const left = await readdir(options.controlDir);
    expect(left).toHaveLength(1);
    expect(join(options.controlDir, left[0]!)).not.toBe(first.subfolder);
  });

  test("an MCP server process that exits normally closes its Connections and removes its subfolder", async () => {
    const first = await startConnected();
    first.proc.kill("SIGTERM");
    expect(await first.exited).toBe(0);
    expect(await readdir(options.controlDir)).toEqual([]);
    await waitFor(() => !masterRuns(first.socket));
  });

  test("an MCP server process that starts leaves the Connections of a running one working", async () => {
    const first = await startConnected();
    await startServer();
    expect(masterAnswers(first.socket)).toBe(true);
    const ran = await first.request("tools/call", { name: "ssh_run", arguments: { host: "example-host-4", command: "echo still here" } });
    expect(ran.result).toEqual({ content: [{ type: "text", text: "still here\n[exit 0]" }] });
    expect((await readdir(options.controlDir)).length).toBe(2);
  });
});
