import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { controlDirPath } from "../src/control-dir.ts";

const main = join(import.meta.dirname, "..", "src", "main.ts");

let home: string;
let child: ChildProcessWithoutNullStreams | undefined;

/** Start the MCP server the way a harness does, with HOME pointing at a temporary folder. */
async function startProcess(config: string) {
  await mkdir(join(home, ".config", "ssh-secrets-mcp"), { recursive: true });
  await writeFile(join(home, ".config", "ssh-secrets-mcp", "config.yaml"), config);
  const proc = spawn(process.execPath, [main], { env: { ...process.env, HOME: home }, stdio: "pipe" });
  child = proc;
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
afterEach(async () => {
  child?.kill("SIGKILL");
  child = undefined;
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
