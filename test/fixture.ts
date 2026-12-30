import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult, ClientCapabilities } from "@modelcontextprotocol/sdk/types.js";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { type Clock, Effect, FileSystem, type Layer } from "effect";
import type { SecureRandom } from "effect/crypto";
import { TestClock } from "effect/testing";
import { expect, vi } from "vitest";
import { ALIVE_SOCKET } from "../src/control-dir.ts";
import { GPG_FOLDER } from "../src/credentials.ts";
import { startMcpServer } from "../src/server.ts";

const { chmod, mkdtemp, mkdir, readdir, realpath, rm, writeFile } = fs.promises;

export interface FixtureOptions {
  /** Contents of config.yaml; `null` leaves the file missing. */
  readonly config: string | null;
  /** Contents of the ssh config file that `ssh -G` reads. */
  readonly sshConfig?: string;
  /** Names of entries in the `pass` store, e.g. `example-user/example-host-2/example-user`. */
  readonly passEntries?: ReadonlyArray<string>;
  /** Runs before the MCP server starts, with the paths it will use (`configDir`: the config file's folder). */
  readonly beforeStart?: (paths: { readonly controlDir: string; readonly configDir: string }) => Promise<void>;
  /** ssh's `ControlPersist` value for Connections, instead of 30 minutes. */
  readonly idleTimeout?: string;
  /**
   * The Operator's home folder, instead of a folder `home` in the fixture's folder; HOME in the MCP server's
   * environment is set to it too, as the MCP server only runs with the two the same.
   */
  readonly home?: string;
  /** Contents of `~/.gnupg/gpg-agent.conf` in the fixture's home folder; unset: no such file. */
  readonly gpgAgentConf?: string;
  /** The folders searched for `pass` and `gpg`, instead of the real ones. */
  readonly searchFolders?: ReadonlyArray<string>;
  /** The working directory of the MCP server; default: a folder `work` in the fixture's folder. */
  readonly workDir?: (dir: string) => string;
  /** How long one file transfer may take, instead of 120 s. */
  readonly transferTimeoutMs?: number;
  /** How long one API request may take, instead of 15 s. */
  readonly apiTimeoutMs?: number;
  /** The program run as `ssh -G`, instead of /usr/bin/ssh. */
  readonly sshGBin?: string;
  /** The file system every file operation of the MCP server goes through, instead of Node's. */
  readonly fileSystem?: Layer.Layer<FileSystem.FileSystem>;
  /** The source of the random names and tags the MCP server makes, instead of Node's secure one. */
  readonly secureRandom?: Layer.Layer<SecureRandom.SecureRandom>;
  /** The clock the MCP server's time limits and expiries read, instead of Effect's own. */
  readonly clock?: Clock.Clock;
  /** What the client, which stands in for the harness, says it can do; default: nothing. */
  readonly clientCapabilities?: ClientCapabilities;
}

export interface Fixture {
  readonly dir: string;
  /** The home folder the MCP server uses (HOME for pass, ~/.gnupg, and `~` in the ssh config file). */
  readonly home: string;
  readonly configFile: string;
  /** The `pass` store the MCP server uses when the config file sets no `pass_store`. Mode restored on `close`. */
  readonly passStore: string;
  readonly controlDir: string;
  /** The MCP server process's own subfolder of the control socket folder, where its sockets are. */
  readonly socketDir: string;
  /** The names of the Connections' sockets in `socketDir`: everything there but the alive socket and the gpg folder. */
  readonly sockets: () => Promise<string[]>;
  /** The MCP server's working directory: local transfer paths must be inside it. */
  readonly workDir: string;
  readonly client: Client;
  /** The lines the MCP server wrote to stderr, such as a clean-up that failed. */
  readonly warnings: ReadonlyArray<string>;
  readonly callTool: (name: string, args?: Record<string, unknown>, signal?: AbortSignal) => Promise<CallToolResult>;
  readonly close: () => Promise<void>;
}

/** How long the MCP client waits for a result: longer than each limit of the MCP server, as a test may move the timers past one. */
const CLIENT_TIMEOUT_MS = 600_000;

/** Run `use` with the local machine's file system. */
export const onLocal = <A, E>(use: (fs: FileSystem.FileSystem) => Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(Effect.flatMap(FileSystem.FileSystem, use).pipe(Effect.provide(NodeFileSystem.layer)));

/** Add an entry to the `pass` store `store`. Unreadable: a Host's entry is found by name, never by reading or decrypting it. */
export const addPassEntry = async (store: string, entry: string) => {
  const file = join(store, `${entry}.gpg`);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, "not really encrypted", { mode: 0o000 });
};

/** An MCP server in this process, with its config file, ssh config and `pass` store in a temporary folder. */
export async function startFixture(options: FixtureOptions): Promise<Fixture> {
  // In /tmp, not tmpdir(), and a short name: a Unix socket path holds at most 103 bytes on macOS (107 on Linux), and
  // macOS's tmpdir() is a long path under /var/folders. Resolved: on macOS /tmp is a symlink to /private/tmp, and the
  // MCP server reports resolved paths.
  const dir = await realpath(await mkdtemp("/tmp/ssh-mcp-test-"));
  const configFile = join(dir, "config", "config.yaml");
  const sshConfigFile = join(dir, "ssh_config");
  const passStore = join(dir, "password-store");
  await mkdir(dirname(configFile), { recursive: true });
  if (options.config !== null) await writeFile(configFile, options.config);
  await writeFile(sshConfigFile, options.sshConfig ?? "");
  await mkdir(passStore, { recursive: true });
  for (const entry of options.passEntries ?? []) await addPassEntry(passStore, entry);

  const home = options.home ?? join(dir, "home");
  await mkdir(join(home, ".gnupg"), { recursive: true, mode: 0o700 });
  if (options.gpgAgentConf !== undefined) await writeFile(join(home, ".gnupg", "gpg-agent.conf"), options.gpgAgentConf);

  const controlDir = join(dir, "control");
  const workDir = options.workDir?.(dir) ?? join(dir, "work");
  await mkdir(workDir, { recursive: true });
  await options.beforeStart?.({ controlDir, configDir: dirname(configFile) });
  const warnings: string[] = [];
  const server = await startMcpServer({
    configFile,
    sshConfigFile,
    passStore,
    controlDir,
    home,
    localUser: userInfo().username,
    ...(options.idleTimeout === undefined ? {} : { idleTimeout: options.idleTimeout }),
    ...(options.searchFolders === undefined ? {} : { searchFolders: options.searchFolders }),
    workingDir: workDir,
    ...(options.transferTimeoutMs === undefined ? {} : { transferTimeoutMs: options.transferTimeoutMs }),
    ...(options.apiTimeoutMs === undefined ? {} : { apiTimeoutMs: options.apiTimeoutMs }),
    ...(options.sshGBin === undefined ? {} : { sshGBin: options.sshGBin }),
    ...(options.fileSystem === undefined ? {} : { fileSystem: options.fileSystem }),
    ...(options.secureRandom === undefined ? {} : { secureRandom: options.secureRandom }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    env: options.home === undefined ? process.env : { ...process.env, HOME: options.home },
    warn: (line) => warnings.push(line),
  });
  // The control socket folder is new, so the only subfolder in it is this MCP server's (none if it is unusable).
  const subfolders = await readdir(controlDir).catch(() => []);
  const socketDir = subfolders.length === 1 ? join(controlDir, subfolders[0]!) : controlDir;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" }, { capabilities: options.clientCapabilities ?? {} });
  await client.connect(clientTransport);

  return {
    dir,
    home,
    configFile,
    passStore,
    controlDir,
    socketDir,
    sockets: async () => (await readdir(socketDir)).filter((name) => name !== ALIVE_SOCKET && name !== GPG_FOLDER),
    workDir,
    client,
    warnings,
    callTool: async (name, args = {}, signal) =>
      (await client.callTool({ name, arguments: args }, undefined, { timeout: CLIENT_TIMEOUT_MS, ...(signal ? { signal } : {}) })) as CallToolResult,
    close: async () => {
      await client.close();
      await server.close();
      await chmod(passStore, 0o700).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** chmod 000 does not stop root from reading a folder: tests of an unreadable `pass` store skip when run as root. */
export const runsAsRoot = process.getuid?.() === 0;

/** The text of a tool result. */
export const textOf = (result: CallToolResult): string =>
  result.content.map((c) => (c.type === "text" ? c.text : "")).join("");

/**
 * A fake clock at time 0, which moves only when a test adjusts it. Its warning when a test waits on it without
 * adjusting it is off.
 */
export const testClock = (): TestClock.TestClock => Effect.runSync(Effect.scoped(TestClock.make()));

/** Whether a fiber waits on `clock` until `ms` from now: a time limit or retry of `ms` that has started. */
export const isWaiting = (clock: TestClock.TestClock, ms: number): boolean => {
  const { timestamp, sleeps } = clock.stateUnsafe();
  return sleeps.some(([at]) => at === timestamp + ms);
};

/** Once a fiber waits on `clock` until `ms` from now, move `clock` on by `ms`. */
export const elapse = async (clock: TestClock.TestClock, ms: number) => {
  await expect.poll(() => isWaiting(clock, ms)).toBe(true);
  await Effect.runPromise(clock.adjust(ms));
};

/** Node's `realpath` answers for `path` as `resolve` says, until the function that it returns has run. One at a time. */
export const nodeResolvesAs = (path: string, resolve: () => Promise<string>) => {
  const { promises } = fs;
  const resolveInNode = promises.realpath;
  const spy = vi.spyOn(promises, "realpath").mockImplementation((file, options) => (file === path ? resolve() : resolveInNode(file, options)));
  return () => {
    spy.mockRestore();
  };
};

/**
 * Node's `realpath`, `readFileSync` and `statSync` fail for `path` with an error without a code, until the function that it
 * returns has run. For the calls that the MCP server does not make through its `FileSystem`. One at a time.
 */
export const nodeFailsWithoutCode = (path: string) => {
  const { readFileSync, statSync } = fs;
  const withoutCode = () => new Error("an error without a code");
  const resolveAgain = nodeResolvesAs(path, () => Promise.reject(withoutCode()));
  const spies = [
    vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
      if (file === path) throw withoutCode();
      return readFileSync(file, options);
    }),
    vi.spyOn(fs, "statSync").mockImplementation((file, options) => {
      if (file === path) throw withoutCode();
      return statSync(file, options);
    }),
  ];
  syncBuiltinESMExports();
  return () => {
    for (const spy of spies) spy.mockRestore();
    syncBuiltinESMExports();
    resolveAgain();
  };
};
