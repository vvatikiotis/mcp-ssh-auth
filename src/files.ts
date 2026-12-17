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

/** The `code` of a failed file operation, such as `ENOENT`, or "no error code" when it has none. */
export const codeOf = (e: unknown): string => errorCode(e) ?? "no error code";

/**
 * Whether a failed file operation means the path is missing: it does not exist (`ENOENT`), or a part of it that should
 * be a folder is not one (`ENOTDIR`). Any other failure means the path may exist but cannot be read or resolved.
 */
export const isMissing = (e: unknown): boolean => {
  const code = errorCode(e);
  return code === "ENOENT" || code === "ENOTDIR";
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

/**
 * Whether `path` exists, symlinks followed: false only when it is missing (`isMissing`). Fails when it may exist but
 * cannot be checked, such as a folder above it that refuses search (`EACCES`) or a link loop (`ELOOP`).
 */
export const exists = (path: string): Effect.Effect<boolean, PlatformError.PlatformError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.access(path).pipe(
      Effect.as(true),
      Effect.catchIf(isMissing, () => Effect.succeed(false)),
    );
  });

/**
 * The text of the UTF-8 file `path`, as Node's `readFile(path, "utf8")` gives it: a byte order mark stays, where
 * `FileSystem.readFileString` drops it.
 */
export const readText = (path: string): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const bytes = yield* fs.readFile(path);
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  });

/** `realPath` failed; `cause` is the Node error. */
export class RealPathError extends Data.TaggedError("RealPathError")<{ readonly path: string; readonly cause: unknown }> {}

/**
 * `path` with every symlink resolved, as the OS's realpath(3) gives it: on a file system that ignores letter case
 * (macOS), in the case the names have on disk. `FileSystem.realPath` keeps the case as written.
 */
export const realPath = (path: string): Effect.Effect<string, RealPathError> =>
  Effect.tryPromise({ try: () => promises.realpath(path), catch: (cause) => new RealPathError({ path, cause }) });

/**
 * Whether `file` is a program this process may run: a regular file (symlinks followed) it may execute. `Missing`: it
 * does not exist (`isMissing`). `Unchecked`: it may exist, but `stat` failed another way, with `code`; `cause` is the
 * Node error.
 */
export type ExecutableCheck =
  | { readonly _tag: "Executable" }
  | { readonly _tag: "Missing" }
  | { readonly _tag: "NotExecutable" }
  | { readonly _tag: "Unchecked"; readonly code: string; readonly cause: unknown };

/** Check `file` as `ExecutableCheck` says. */
export const checkExecutable = (file: string): ExecutableCheck => {
  let info;
  try {
    info = statSync(file);
  } catch (e) {
    return isMissing(e) ? { _tag: "Missing" } : { _tag: "Unchecked", code: codeOf(e), cause: e };
  }
  if (!info.isFile()) return { _tag: "NotExecutable" };
  try {
    accessSync(file, constants.X_OK);
    return { _tag: "Executable" };
  } catch (e) {
    // The file exists: EACCES is a mode without the x bit for this user.
    if (errorCode(e) === "EACCES") return { _tag: "NotExecutable" };
    return isMissing(e) ? { _tag: "Missing" } : { _tag: "Unchecked", code: codeOf(e), cause: e };
  }
};
