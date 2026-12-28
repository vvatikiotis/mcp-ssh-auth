/**
 * Node's `FileSystem`, except that chosen operations on chosen paths fail as Node's `FileSystem` reports a failure: a
 * `PlatformError` whose `cause` is a Node error with the code. For the failures no real file system condition produces
 * reliably, such as a file the MCP server made that cannot be removed.
 */
import { join } from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, FileSystem, Layer, PlatformError } from "effect";

/** The operations a test can make fail. */
export type FailingMethod = "access" | "lstat" | "readDirectory" | "readDirectoryEntries" | "remove" | "makeTempDirectory" | "writeFile";

/** The error codes a test can give, or an error that has none, with the `PlatformError` reason Node's `FileSystem` gives each. */
const REASONS = { "no error code": "Unknown", EACCES: "PermissionDenied", EPERM: "PermissionDenied", EBUSY: "Busy", ENOSPC: "Unknown", ENOENT: "NotFound" } as const;
export type FailingCode = keyof typeof REASONS;

/** The `PlatformError` Node's `FileSystem` fails with when the system call `syscall` on `path` fails with `code`. */
const failure = (method: FailingMethod, syscall: string, path: string, code: FailingCode) =>
  PlatformError.systemError({
    _tag: REASONS[code],
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
    syscall,
    cause: Object.assign(new Error(`${code}: ${syscall} '${path}'`), { ...(code === "no error code" ? {} : { code }), syscall, path }),
  });

/**
 * A `FileSystem` layer: Node's, except that `method` on `path` fails with the code `failsWith(method, path)` gives;
 * `undefined`: it runs as usual.
 */
export const failingFileSystem = (
  failsWith: (method: FailingMethod, path: string) => FailingCode | undefined,
): Layer.Layer<FileSystem.FileSystem> =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fails = <A>(method: FailingMethod, syscall: string, path: string, run: Effect.Effect<A, PlatformError.PlatformError>) => {
        const code = failsWith(method, path);
        return code === undefined ? run : Effect.fail(failure(method, syscall, path, code));
      };
      return FileSystem.FileSystem.of({
        ...fs,
        access: (path, options) => fails("access", "access", path, fs.access(path, options)),
        lstat: (path) => fails("lstat", "lstat", path, fs.lstat(path)),
        readDirectory: (path, options) => fails("readDirectory", "scandir", path, fs.readDirectory(path, options)),
        readDirectoryEntries: (path) => fails("readDirectoryEntries", "scandir", path, fs.readDirectoryEntries(path)),
        makeTempDirectory: (options) =>
          fails("makeTempDirectory", "mkdtemp", join(options?.directory ?? "", options?.prefix ?? ""), fs.makeTempDirectory(options)),
        writeFile: (path, data, options) => fails("writeFile", "open", path, fs.writeFile(path, data, options)),
        remove: (path, options) => fails("remove", "rm", path, fs.remove(path, options)),
      });
    }),
  ).pipe(Layer.provide(NodeFileSystem.layer));
