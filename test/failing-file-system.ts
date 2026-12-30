/**
 * Node's `FileSystem`, except that chosen operations on chosen paths fail as Node's `FileSystem` reports a failure: a
 * `PlatformError` whose `cause` is a Node error with the code. For the failures no real file system condition produces
 * reliably, such as a file the MCP server made that cannot be removed.
 */
import { join } from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, FileSystem, Layer, PlatformError } from "effect";

/** The operations a test can make fail. */
export type FailingMethod = "readFile" | "stat" | "access" | "lstat" | "readDirectory" | "readDirectoryEntries" | "remove" | "makeTempDirectory" | "writeFile" | "rename" | "link";

/** The error codes a test can give, or an error that has none, with the `PlatformError` reason Node's `FileSystem` gives each. */
const REASONS = { "no error code": "Unknown", EACCES: "PermissionDenied", EPERM: "PermissionDenied", EBUSY: "Busy", ENOSPC: "Unknown", ENOENT: "NotFound" } as const;
export type FailingCode = keyof typeof REASONS;

/** How an operation fails: with an error code, or with a `cause` that need not be an error. */
export type Failure = FailingCode | { readonly cause: unknown };

/** The `PlatformError` Node's `FileSystem` fails with when the system call `syscall` on `path` fails as `how` says. */
const failure = (method: FailingMethod, syscall: string, path: string, how: Failure) =>
  PlatformError.systemError({
    _tag: typeof how === "string" ? REASONS[how] : "Unknown",
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
    syscall,
    cause:
      typeof how === "string"
        ? Object.assign(new Error(`${how}: ${syscall} '${path}'`), { ...(how === "no error code" ? {} : { code: how }), syscall, path })
        : how.cause,
  });

/**
 * A `FileSystem` layer: Node's, except that `method` on `path` fails as `failsWith(method, path)` says; `undefined`: it
 * runs as usual. The path of `rename` and `link` is the new one.
 */
export const failingFileSystem = (
  failsWith: (method: FailingMethod, path: string) => Failure | undefined,
): Layer.Layer<FileSystem.FileSystem> =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fails = <A>(method: FailingMethod, syscall: string, path: string, run: Effect.Effect<A, PlatformError.PlatformError>) => {
        const how = failsWith(method, path);
        return how === undefined ? run : Effect.fail(failure(method, syscall, path, how));
      };
      return FileSystem.FileSystem.of({
        ...fs,
        access: (path, options) => fails("access", "access", path, fs.access(path, options)),
        readFile: (path) => fails("readFile", "open", path, fs.readFile(path)),
        stat: (path) => fails("stat", "stat", path, fs.stat(path)),
        lstat: (path) => fails("lstat", "lstat", path, fs.lstat(path)),
        readDirectory: (path, options) => fails("readDirectory", "scandir", path, fs.readDirectory(path, options)),
        readDirectoryEntries: (path) => fails("readDirectoryEntries", "scandir", path, fs.readDirectoryEntries(path)),
        makeTempDirectory: (options) =>
          fails("makeTempDirectory", "mkdtemp", join(options?.directory ?? "", options?.prefix ?? ""), fs.makeTempDirectory(options)),
        writeFile: (path, data, options) => fails("writeFile", "open", path, fs.writeFile(path, data, options)),
        rename: (from, to) => fails("rename", "rename", to, fs.rename(from, to)),
        link: (from, to) => fails("link", "link", to, fs.link(from, to)),
        remove: (path, options) => fails("remove", "rm", path, fs.remove(path, options)),
      });
    }),
  ).pipe(Layer.provide(NodeFileSystem.layer));
