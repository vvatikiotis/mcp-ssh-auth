import { readdir } from "node:fs/promises";
import { Data, Effect } from "effect";
import { errorCode } from "./files.ts";

/**
 * The `pass` store could not be listed. `message` names the store folder, the error code and the entry looked for;
 * it ends without saying what the caller did instead, which the caller adds.
 */
export class PassStoreError extends Data.TaggedError("PassStoreError")<{ readonly message: string; readonly cause: unknown }> {}

const isMissingFolder = (cause: unknown, folder: string) =>
  errorCode(cause) === "ENOENT" && cause instanceof Error && "path" in cause && cause.path === folder;

/**
 * The SSH/sudo entries of a Host in the `pass` store: every entry named `<alias>/<login-user>` or
 * ending with `/<alias>/<login-user>`. Only file names are read; nothing is decrypted. A store folder that does not
 * exist holds no entries; any other failure to list it is a `PassStoreError`.
 */
export const findPassEntries = (
  store: string,
  alias: string,
  loginUser: string,
): Effect.Effect<ReadonlyArray<string>, PassStoreError> =>
  Effect.tryPromise({
    try: () => readdir(store, { recursive: true }),
    catch: (cause) =>
      new PassStoreError({
        message: `The pass store '${store}' cannot be read (${errorCode(cause) ?? "no error code"}), so the pass entry of '${alias}' as '${loginUser}' cannot be looked up.`,
        cause,
      }),
  }).pipe(
    Effect.catchIf(
      (e) => isMissingFolder(e.cause, store),
      () => Effect.succeed<ReadonlyArray<string>>([]),
    ),
    Effect.map((files) => {
      const suffix = `/${alias}/${loginUser}.gpg`;
      return files
        .filter((f) => !f.startsWith(".git") && `/${f}`.endsWith(suffix))
        .map((f) => f.slice(0, -".gpg".length))
        .sort();
    }),
  );
