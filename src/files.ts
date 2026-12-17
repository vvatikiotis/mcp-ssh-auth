/** Small checks on local files and paths. */
import { accessSync, constants, promises, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { Data, Effect, FileSystem, PlatformError } from "effect";

/**
 * True if the absolute `path` is `folder` or inside it, by the path's text alone (symlinks are not followed). With
 * `ignoreCase`, letter case does not count, as on the usual macOS file systems.
 */
export const isInside = (path: string, folder: string, options: { readonly ignoreCase?: boolean } = {}) => {
  const fold = options.ignoreCase ? (s: string) => s.toLowerCase() : (s: string) => s;
  const rel = relative(fold(folder), fold(path));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/** The Node error under a failed `FileSystem` operation (a `PlatformError`'s `cause`); any other error as it is. */
export const nodeError = (e: unknown): unknown =>
  PlatformError.isPlatformError(e) && e.cause !== undefined ? e.cause : e;

/** The `code` of a failed file operation, such as `ENOENT`; `undefined` when the error has none. */
export const errorCode = (e: unknown): string | undefined => {
  const error = nodeError(e);
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
};

/** The `code` of a failed file operation, such as `ENOENT`, or its message when it has none. */
export const codeOrMessage = (e: unknown): string => {
  const error = nodeError(e);
  return errorCode(error) ?? (error instanceof Error ? error.message : String(error));
};

/**
 * Remove `path` after a call; with `recursive`, a folder and everything in it. A missing `path` is no failure. A
 * failure does not change the call's result: it writes one line through `warn` (the MCP server's stderr), and succeeds.
 */
export const cleanUp = (
  path: string,
  options: { readonly recursive: boolean },
  warn: (line: string) => void,
): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.remove(path, { recursive: options.recursive, force: true });
  }).pipe(
    Effect.catchTag("PlatformError", (e) =>
      Effect.sync(() => warn(`ssh-secrets-mcp: could not remove ${path}: ${codeOrMessage(e)}`)),
    ),
  );

/** `realPath` failed; `cause` is the Node error. */
export class RealPathError extends Data.TaggedError("RealPathError")<{ readonly path: string; readonly cause: unknown }> {}

/**
 * `path` with every symlink resolved, as the OS's realpath(3) gives it: on a file system that ignores letter case
 * (macOS), in the case the names have on disk. `FileSystem.realPath` keeps the case as written.
 */
export const realPath = (path: string): Effect.Effect<string, RealPathError> =>
  Effect.tryPromise({ try: () => promises.realpath(path), catch: (cause) => new RealPathError({ path, cause }) });

/** True if `file` exists, is a regular file (symlinks followed), and this process may run it. */
export const isExecutableFile = (file: string) => {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};
