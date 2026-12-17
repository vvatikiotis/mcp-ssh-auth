import { Data, Effect, FileSystem } from "effect";
import { errorCode, nodeError } from "./files.ts";
import { shellWord } from "./shell.ts";

/** A `pass` command for the Operator to run in a terminal, on the `pass` store `store`. */
export const passCommandLine = (store: string, ...args: ReadonlyArray<string>) =>
  [`PASSWORD_STORE_DIR=${shellWord(store)}`, "pass", ...args.map(shellWord)].join(" ");

/** What the Operator does when listing the `pass` store failed with `code`; empty when the code says nothing about it. */
const storeFix = (code: string | undefined) =>
  code === "EACCES" || code === "EPERM" ? " The Operator makes it, and every folder in it, readable by this OS user." : "";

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
): Effect.Effect<ReadonlyArray<string>, PassStoreError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.readDirectory(store, { recursive: true });
  }).pipe(
    Effect.mapError((e) => {
      const cause = nodeError(e);
      return new PassStoreError({
        message: `The pass store '${store}' cannot be read (${errorCode(cause) ?? "no error code"}), so the pass entry of '${alias}' as '${loginUser}' cannot be looked up.${storeFix(errorCode(cause))}`,
        cause,
      });
    }),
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
