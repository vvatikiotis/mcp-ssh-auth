import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Clock, Effect, type FileSystem, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ALIVE_SOCKET, BUILDING_PREFIX, type ControlDir, makeControlDir } from "../src/control-dir.ts";
import { failingFileSystem } from "./failing-file-system.ts";
import { elapse, isWaiting, runsAsRoot, testClock } from "./fixture.ts";

let base: string;
const made: ControlDir[] = [];
beforeEach(async () => {
  // In /tmp, not tmpdir(): macOS's tmpdir() is too long a path for a Unix socket.
  base = await mkdtemp("/tmp/ssh-mcp-test-");
});
afterEach(async () => {
  for (const dir of made.splice(0)) await Effect.runPromise(dir.remove());
  await rm(base, { recursive: true, force: true });
});

interface MakeOptions {
  /** Where the lines it writes to stderr go. */
  readonly warnings?: string[];
  /** The file system it uses, instead of Node's. */
  readonly fileSystem?: Layer.Layer<FileSystem.FileSystem>;
  /** The clock its time limits and retries read, instead of Effect's own. */
  readonly clock?: Clock.Clock;
}

/** Make the control socket folder at `path`. */
const make = async (path: string, { warnings = [], fileSystem = NodeFileSystem.layer, clock }: MakeOptions = {}) => {
  const dir = await Effect.runPromise(
    makeControlDir(path, { env: process.env, warn: (line) => warnings.push(line) }).pipe(
      Effect.provide(
        Layer.mergeAll(fileSystem, NodeCrypto.layerSecureRandom, clock === undefined ? Layer.empty : Layer.succeed(Clock.Clock, clock)),
      ),
    ),
  );
  made.push(dir);
  return dir;
};

/** Node's `FileSystem` and secure random source, as the MCP server runs with. */
const nodeServices = Layer.merge(NodeFileSystem.layer, NodeCrypto.layerSecureRandom);

describe("control socket folder", () => {
  test.each([
    { what: "a symlink, not a folder", put: (path: string) => symlink(join(base, "elsewhere"), path) },
    { what: "not a folder", put: (path: string) => writeFile(path, "a file, not a folder") },
  ])("$what in its place is refused, with what the Operator does about it", async ({ what, put }) => {
    const path = join(base, "control");
    await put(path);
    const error = await Effect.runPromise(Effect.flip(makeControlDir(path, { env: process.env, warn: () => {} })).pipe(Effect.provide(nodeServices)));
    expect(error.message).toBe(
      `Control socket folder ${path} is ${what}; not using it. The Operator checks it with 'ls -ld ${path}', removes it, and restarts the MCP server, which then creates it.`,
    );
  });

  test("a folder that cannot be created fails, keeping the underlying error as cause", async () => {
    await writeFile(join(base, "file"), "");
    const error = await Effect.runPromise(
      Effect.flip(makeControlDir(join(base, "file", "control"), { env: process.env, warn: () => {} })).pipe(Effect.provide(nodeServices)),
    );
    expect(error.cause).toMatchObject({ code: "ENOTDIR" });
  });
});

describe("the subfolder of one MCP server process", () => {
  test("is removed, with everything in it, when the process exits", async () => {
    const path = join(base, "control");
    const dir = await make(path);
    made.pop();
    await Effect.runPromise(dir.remove());
    expect(await readdir(path)).toEqual([]);
  });

  test("of a running process is left alone by a process that starts", async () => {
    const path = join(base, "control");
    const first = await make(path);
    await make(path);
    expect((await stat(first.subfolder)).isDirectory()).toBe(true);
    expect((await stat(join(first.subfolder, ALIVE_SOCKET))).isSocket()).toBe(true);
  });

  test("of a process that ended is removed by a process that starts", async () => {
    const path = join(base, "control");
    const first = await make(path);
    // A process that was killed: its alive socket file is left behind, and nothing listens on it.
    const dead = join(path, "deadProcessName01");
    await mkdir(dead, { mode: 0o700 });
    const bind = `import socket; socket.socket(socket.AF_UNIX).bind(${JSON.stringify(join(dead, ALIVE_SOCKET))})`;
    expect(spawnSync("python3", ["-c", bind]).status).toBe(0);
    expect((await stat(join(dead, ALIVE_SOCKET))).isSocket()).toBe(true);
    // A process that ended before its alive socket existed.
    const gone = join(path, "goneProcessName01");
    await mkdir(gone, { mode: 0o700 });
    // The killed process's alive socket refuses each check: the second and third come 100 ms after the one before.
    const clock = testClock();
    const starting = make(path, { clock });
    await elapse(clock, 100);
    await elapse(clock, 100);
    const second = await starting;
    expect((await readdir(path)).sort()).toEqual(
      [first.subfolder, second.subfolder].map((s) => s.slice(path.length + 1)).sort(),
    );
  });

  test.skipIf(runsAsRoot)("of a process that ended, which cannot be removed, writes one line to stderr; the process still starts", async () => {
    const path = join(base, "control");
    await mkdir(path, { mode: 0o700 });
    // A process that ended before its alive socket existed, with a folder in its subfolder that cannot be emptied.
    const gone = join(path, "goneProcessName02");
    await mkdir(join(gone, "locked", "sub"), { recursive: true });
    await chmod(join(gone, "locked"), 0o000);
    const warnings: string[] = [];
    try {
      const dir = await make(path, { warnings });
      expect((await stat(join(dir.subfolder, ALIVE_SOCKET))).isSocket()).toBe(true);
    } finally {
      await chmod(join(gone, "locked"), 0o700);
    }
    expect(warnings).toEqual([`ssh-secrets-mcp: could not remove ${gone}: EACCES`]);
  });

  test("of a process that ended, which cannot be listed, writes one line to stderr; the process still starts", async () => {
    const path = join(base, "control");
    await mkdir(path, { mode: 0o700 });
    // A process that ended before its alive socket existed. Locking the folder would hide that it ended (its alive
    // socket could not be checked either), so only the listing fails.
    const gone = join(path, "goneProcessName03");
    await mkdir(gone, { mode: 0o700 });
    const warnings: string[] = [];
    const dir = await make(path, {
      warnings,
      fileSystem: failingFileSystem((method, p) => (method === "readDirectoryEntries" && p === gone ? "EACCES" : undefined)),
    });
    expect((await stat(join(dir.subfolder, ALIVE_SOCKET))).isSocket()).toBe(true);
    expect(warnings).toEqual([`ssh-secrets-mcp: could not list ${gone}: EACCES`]);
  });

  test("of a busy process, refusing the first check but answering a later one, is left alone", async () => {
    const path = join(base, "control");
    await mkdir(path, { mode: 0o700 });
    // A running process whose alive socket refuses for a while (on macOS: a full listen queue). On Linux the socket
    // file exists with nothing listening, so a check is refused, until the process starts listening on it.
    const busy = join(path, "busyProcessName1");
    await mkdir(busy, { mode: 0o700 });
    const script = [
      "import socket, sys",
      "s = socket.socket(socket.AF_UNIX)",
      `s.bind(${JSON.stringify(join(busy, ALIVE_SOCKET))})`,
      "print('bound', flush=True)",
      "sys.stdin.readline()",
      "s.listen(8)",
      "print('listening', flush=True)",
      "sys.stdin.readline()",
    ].join("\n");
    const listener = spawn("python3", ["-c", script], { stdio: ["pipe", "pipe", "inherit"] });
    try {
      await once(listener.stdout, "data");
      const clock = testClock();
      const starting = make(path, { clock });
      // The first check was refused; before the second, 100 ms later, the process listens.
      await expect.poll(() => isWaiting(clock, 100)).toBe(true);
      listener.stdin.write("listen\n");
      await once(listener.stdout, "data");
      await Effect.runPromise(clock.adjust(100));
      await starting;
      expect((await stat(busy)).isDirectory()).toBe(true);
      expect((await stat(join(busy, ALIVE_SOCKET))).isSocket()).toBe(true);
    } finally {
      listener.kill();
    }
  });
});

describe("processes that start at the same time", () => {
  test("never take each other's subfolder for one of a process that ended", async () => {
    const path = join(base, "control");
    await make(path);
    const dirs = await Promise.all(Array.from({ length: 20 }, () => make(path)));
    for (const dir of dirs) expect((await stat(join(dir.subfolder, ALIVE_SOCKET))).isSocket()).toBe(true);
    expect(await readdir(path)).toHaveLength(21);
  });
});

describe("a subfolder left half-built", () => {
  test("that cannot be checked is left alone, and writes one line to stderr; the process still starts", async () => {
    const path = join(base, "control");
    // The control socket folder is this user's, mode 0700: no real permission stops this user's lstat in it.
    const folder = join(path, `${BUILDING_PREFIX}lockedBuilding01`);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const in2001 = 1_000_000_000;
    await utimes(folder, in2001, in2001);
    const warnings: string[] = [];
    const dir = await make(path, {
      warnings,
      fileSystem: failingFileSystem((method, p) => (method === "lstat" && p === folder ? "EACCES" : undefined)),
    });
    expect((await stat(join(dir.subfolder, ALIVE_SOCKET))).isSocket()).toBe(true);
    expect((await stat(folder)).isDirectory()).toBe(true);
    expect(warnings).toEqual([`ssh-secrets-mcp: could not check ${folder}: EACCES`]);
  });
});
