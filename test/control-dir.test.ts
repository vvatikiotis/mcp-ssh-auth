import { mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, type FileSystem, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ALIVE_SOCKET, BUILDING_PREFIX, type ControlDir, makeControlDir } from "../src/control-dir.ts";
import { failingFileSystem } from "./failing-file-system.ts";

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
}

/** Make the control socket folder at `path`. */
const make = async (path: string, { warnings = [], fileSystem = NodeFileSystem.layer }: MakeOptions = {}) => {
  const dir = await Effect.runPromise(
    makeControlDir(path, { env: process.env, warn: (line) => warnings.push(line) }).pipe(
      Effect.provide(Layer.merge(fileSystem, NodeCrypto.layerSecureRandom)),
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
