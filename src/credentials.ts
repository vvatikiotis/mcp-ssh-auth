/**
 * What reading a Credential with `pass` needs: where `pass` and `gpg` are, the fixed `PATH` and environment
 * `pass` runs with, and whether gpg-agent could ask for the gpg passphrase at all.
 */
import { basename, dirname, join } from "node:path";
import { Data, Effect, FileSystem, Redacted } from "effect";
import type { SecureRandom } from "effect/crypto";
import { checkExecutable, codeOf, isMissing, nodeError, readText, realPath } from "./files.ts";
import { passCommandLine } from "./pass-store.ts";
import { randomText } from "./random-text.ts";
import { runProcess } from "./run-process.ts";

/** Searched for `pass` and `gpg`, in this order, unless `pass_path` or `gpg_path` is set. */
export const SEARCH_FOLDERS: ReadonlyArray<string> = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];

/**
 * The private folder of the MCP server, in its subfolder of the control socket folder: first on the fixed PATH, with
 * `gpg` and `gpg2` both leading to the chosen gpg.
 */
export const GPG_FOLDER = "gpg";

/** Reading one entry may take this long, in milliseconds, before it is stopped. */
export const READ_TIMEOUT_MS = 60_000;

export interface CredentialsOptions {
  /** The Operator's home folder: HOME for `pass`, and where `~/.gnupg` is. */
  readonly home: string;
  /** The `pass` store. */
  readonly passStore: string;
  readonly passPath?: string;
  readonly gpgPath?: string;
  /** Searched for `pass` and `gpg`: SEARCH_FOLDERS, except in tests. */
  readonly searchFolders: ReadonlyArray<string>;
  /** The MCP server's private folder for `gpg` and `gpg2` (GPG_FOLDER in its subfolder of the control socket folder). */
  readonly gpgFolder: string;
  /** Writes one line to the MCP server's stderr: a failure that does not change the call's result. */
  readonly warn: (line: string) => void;
}

/** No Credential can be read, or this one could not be. `message` names the entry, if any, never its contents. */
export class CredentialError extends Data.TaggedError("CredentialError")<{ readonly message: string; readonly cause: unknown }> {}

/** How to run `pass`: by absolute path, with exactly this environment. */
export interface PassCommand {
  readonly pass: string;
  readonly env: { readonly HOME: string; readonly PATH: string; readonly PASSWORD_STORE_DIR: string };
}

/**
 * `pass` or `gpg`: the configured path, or else the first program by that name in `folders`. Fails when none is found,
 * or when the configured path or a candidate cannot be checked: the search never goes on past it.
 */
const find = (name: "pass" | "gpg", key: "pass_path" | "gpg_path", configured: string | undefined, folders: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (configured !== undefined) {
      const check = yield* Effect.sync(() => checkExecutable(configured));
      if (check._tag !== "Unchecked") return configured;
      return yield* new CredentialError({
        message: `Cannot read Credentials: ${configured}, which ${key} names, cannot be checked (${check.code}). The Operator makes it readable by this OS user, or changes ${key} in the config file.`,
        cause: check.cause,
      });
    }
    for (const folder of folders) {
      const path = join(folder, name);
      const check = yield* Effect.sync(() => checkExecutable(path));
      switch (check._tag) {
        case "Executable":
          return path;
        case "Missing":
        case "NotExecutable":
          continue;
        case "Unchecked":
          return yield* new CredentialError({
            message: `Cannot read Credentials: ${path} cannot be checked (${check.code}), so the search for ${name} stops there. The Operator makes it readable by this OS user, or sets ${key} in the config file.`,
            cause: check.cause,
          });
      }
    }
    return yield* new CredentialError({
      message: `Cannot read Credentials: ${name} was not found in ${folders.join(", ")}. Install it there, or set ${key} in the config file.`,
      cause: undefined,
    });
  });

/** gpg-agent cannot ask for a passphrase without a terminal through these. */
const TERMINAL_PINENTRIES = ["pinentry-tty", "pinentry-curses"];

/** The last `pinentry-program` set in gpg-agent.conf, if any. */
const configuredPinentry = (conf: string) =>
  Effect.gen(function* () {
    const text = yield* readText(conf).pipe(
      Effect.catchTag("PlatformError", (e) =>
        isMissing(e)
          ? Effect.succeed("")
          : Effect.fail(
              new CredentialError({
                message: `Cannot read Credentials: ${conf} cannot be read (${codeOf(e)}), so the MCP server cannot tell which pinentry gpg-agent uses. The Operator makes it readable by this OS user.`,
                cause: nodeError(e),
              }),
            ),
      ),
    );
    let value: string | undefined;
    for (const line of text.split("\n")) {
      const match = /^\s*pinentry-program\s+(.+?)\s*$/.exec(line);
      if (match) value = match[1];
    }
    return value;
  });

/**
 * Why gpg-agent could not ask for the gpg passphrase, if it uses a terminal pinentry: the `pinentry-program`
 * in `~/.gnupg/gpg-agent.conf`, or else gpg-agent's default, `pinentry` next to `gpg`. Symlinks are followed,
 * so a `pinentry` that is `pinentry-curses` counts.
 */
const terminalPinentry = (home: string, gpg: string) =>
  Effect.gen(function* () {
    const conf = join(home, ".gnupg", "gpg-agent.conf");
    const configured = yield* configuredPinentry(conf);
    const program = configured ?? join(dirname(gpg), "pinentry");
    const where = configured === undefined ? "gpg-agent's default" : `set in ${conf}`;
    const unknown = (problem: string, cause: unknown) =>
      new CredentialError({
        message: `Cannot read Credentials: the pinentry ${program} (${where}) ${problem}, so the MCP server cannot tell whether it needs a terminal. The Operator fixes it, or sets pinentry-program to pinentry-mac in ${conf}.`,
        cause,
      });
    if (configured === undefined) {
      const check = yield* Effect.sync(() => checkExecutable(program));
      switch (check._tag) {
        case "Executable":
          break;
        case "Missing":
        case "NotExecutable":
          return undefined;
        case "Unchecked":
          return yield* unknown(`cannot be checked (${check.code})`, check.cause);
      }
    }
    // A missing pinentry is checked by its path as written: there is nothing to resolve.
    const resolved = yield* realPath(program).pipe(
      Effect.catchTag("RealPathError", (e) =>
        isMissing(e.cause) ? Effect.succeed(program) : Effect.fail(unknown(`cannot be resolved (${codeOf(e.cause)})`, e.cause)),
      ),
    );
    if (!TERMINAL_PINENTRIES.some((name) => basename(resolved).startsWith(name))) return undefined;
    return (
      `gpg-agent uses a terminal pinentry (${program}, ${where}), which cannot ask for the gpg passphrase without a terminal. ` +
      `A GUI pinentry is required: set pinentry-program to pinentry-mac in ${conf}.`
    );
  });

/** A link that `linkGpg` is making, under its random name, before it is renamed into place. */
const LINK_IN_PROGRESS = /^\.gpg2?-[0-9a-f]{16}$/;

/**
 * Make `gpg` and `gpg2` in `folder` symlinks to `gpg`, creating the folder with mode 0700 if needed, and delete
 * anything else in it: the folder comes first on the fixed PATH, so a program left there under the name of a tool
 * that `pass` runs would run instead. Each link is made under a random name and renamed into place, so concurrent
 * reads never see a missing or half-made link, and never delete each other's.
 */
const linkGpg = (folder: string, gpg: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(folder, { mode: 0o700 }).pipe(Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void));
    yield* fs.chmod(folder, 0o700);
    for (const name of yield* fs.readDirectory(folder)) {
      if (name === "gpg" || name === "gpg2" || LINK_IN_PROGRESS.test(name)) continue;
      yield* fs.remove(join(folder, name), { recursive: true, force: true });
    }
    for (const name of ["gpg", "gpg2"]) {
      const link = join(folder, name);
      if ((yield* fs.readLink(link).pipe(Effect.orElseSucceed(() => undefined))) === gpg) continue;
      const temporary = join(folder, `.${name}-${yield* randomText(8, "hex")}`);
      yield* fs.symlink(gpg, temporary);
      yield* fs.rename(temporary, link).pipe(
        Effect.catchTag("PlatformError", (e) => fs.remove(temporary, { force: true }).pipe(Effect.andThen(Effect.fail(e)))),
      );
    }
  });

/**
 * How to run `pass`, or why no Credential can be read. `pass` runs with only HOME, the fixed PATH and
 * PASSWORD_STORE_DIR. `pass` runs `gpg` by name, and prefers any `gpg2` on the PATH, so the fixed PATH starts with the
 * private gpg folder, where both lead to the chosen gpg. Then come the folder of `gpg_path`, then that of `pass_path`
 * (each if set), then the search folders.
 */
export const passCommand = (options: CredentialsOptions): Effect.Effect<PassCommand, CredentialError, FileSystem.FileSystem | SecureRandom.SecureRandom> =>
  Effect.gen(function* () {
    const pass = yield* find("pass", "pass_path", options.passPath, options.searchFolders);
    const gpg = yield* find("gpg", "gpg_path", options.gpgPath, options.searchFolders);
    const pinentry = yield* terminalPinentry(options.home, gpg);
    if (pinentry !== undefined) return yield* new CredentialError({ message: pinentry, cause: undefined });
    yield* linkGpg(options.gpgFolder, gpg).pipe(
      Effect.mapError((e) => {
        const cause = nodeError(e);
        return new CredentialError({ message: `Cannot read Credentials: ${options.gpgFolder} cannot be set up: ${String(cause)}`, cause });
      }),
    );
    const configured = [options.gpgPath, options.passPath].flatMap((file) => (file === undefined ? [] : [dirname(file)]));
    const path = [...new Set([options.gpgFolder, ...configured, ...options.searchFolders])].join(":");
    return { pass, env: { HOME: options.home, PATH: path, PASSWORD_STORE_DIR: options.passStore } };
  });

/** `pass show` prints far less than this for a password entry; more is not read. */
const ENTRY_MAX_BYTES = 64 * 1024;

/**
 * Read the first line of a `pass` entry, without one trailing `\r`: a Credential. Fails, naming the entry and
 * never showing what `pass` printed, when `pass` cannot be run or fails, takes longer than `timeoutMs`, or the first
 * line is empty. Interrupting the Effect (the tool call was aborted) ends `pass`.
 */
export const readEntry = (
  options: CredentialsOptions,
  entry: string,
  timeoutMs: number,
): Effect.Effect<Redacted.Redacted<string>, CredentialError, FileSystem.FileSystem | SecureRandom.SecureRandom> =>
  Effect.gen(function* () {
    const { pass, env } = yield* passCommand(options);
    const result = yield* runProcess(pass, ["show", "--", entry], { env, timeoutMs, stdoutLimit: ENTRY_MAX_BYTES, warn: options.warn });
    const fail = (message: string) => new CredentialError({ message, cause: undefined });
    if (result.timedOut) {
      return yield* fail(
        `Reading pass entry ${entry} timed out after ${timeoutMs / 1000} s. On a retry, the Operator answers the pinentry if it asks for the gpg passphrase.`,
      );
    }
    if (result.code !== 0) {
      return yield* fail(
        `pass could not read entry ${entry} (exit ${result.code ?? "by a signal"}). The Operator sees why with: ${passCommandLine(options.passStore, "show", entry)} > /dev/null.`,
      );
    }
    const [first = ""] = (result.stdout ?? Buffer.alloc(0)).toString("utf8").split("\n");
    const line = first.replace(/\r$/, "");
    if (line === "") {
      return yield* fail(
        `pass entry ${entry} has an empty first line; nothing was sent. The Operator puts the Credential on its first line: ${passCommandLine(options.passStore, "edit", entry)}.`,
      );
    }
    return Redacted.make(line);
  });
