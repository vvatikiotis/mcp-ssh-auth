/** Small checks on local files and paths. */
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { Data, Effect } from "effect";

/**
 * True if the absolute `path` is `folder` or inside it, by the path's text alone (symlinks are not followed). With
 * `ignoreCase`, letter case does not count, as on the usual macOS file systems.
 */
export const isInside = (path: string, folder: string, options: { readonly ignoreCase?: boolean } = {}) => {
  const fold = options.ignoreCase ? (s: string) => s.toLowerCase() : (s: string) => s;
  const rel = relative(fold(folder), fold(path));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/** The `code` of a failed file operation, such as `ENOENT`; `undefined` when the error has none. */
export const errorCode = (e: unknown): string | undefined =>
  e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : undefined;

/** The `code` of a failed file operation, such as `ENOENT`, or its message when it has none. */
export const codeOrMessage = (e: unknown): string => errorCode(e) ?? (e instanceof Error ? e.message : String(e));

class CleanupError extends Data.TaggedError("CleanupError")<{ readonly path: string; readonly cause: unknown }> {}

/**
 * Remove `path` with `remove` after a call. A failure does not change the call's result: it writes one line through
 * `warn` (the MCP server's stderr), and succeeds.
 */
export const cleanUp = (path: string, remove: () => Promise<void>, warn: (line: string) => void): Effect.Effect<void> =>
  Effect.tryPromise({ try: remove, catch: (cause) => new CleanupError({ path, cause }) }).pipe(
    Effect.catchTag("CleanupError", (e) =>
      Effect.sync(() => warn(`ssh-secrets-mcp: could not remove ${e.path}: ${codeOrMessage(e.cause)}`)),
    ),
  );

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
