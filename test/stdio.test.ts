import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { McpServerOptions } from "../src/server.ts";

const closeFailsServer = join(import.meta.dirname, "stdio-server-close-fails.ts");

const children: ChildProcessWithoutNullStreams[] = [];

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
  return { proc };
}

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
