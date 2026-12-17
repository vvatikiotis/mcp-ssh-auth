/**
 * What reading a Credential with `pass` needs: where `pass` and `gpg` are, the fixed `PATH` and environment
 * `pass` runs with, and whether gpg-agent could ask for the gpg passphrase at all.
 */
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { Data, Effect, FileSystem, Redacted } from "effect";
import { isExecutableFile, nodeError, realPath } from "./files.ts";
import { passCommandLine } from "./pass-store.ts";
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
}

/** No Credential can be read, or this one could not be. `message` names the entry, if any, never its contents. */
export class CredentialError extends Data.TaggedError("CredentialError")<{ readonly message: string; readonly cause?: unknown }> {}

/** How to run `pass`: by absolute path, with exactly this environment. */
export interface PassCommand {
  readonly pass: string;
  readonly env: { readonly HOME: string; readonly PATH: string; readonly PASSWORD_STORE_DIR: string };
}

const find = (name: "pass" | "gpg", configured: string | undefined, folders: ReadonlyArray<string>) => {
  if (configured !== undefined) return configured;
  for (const folder of folders) if (isExecutableFile(join(folder, name))) return join(folder, name);
  return undefined;
};

const notFound = (name: string, key: string, folders: ReadonlyArray<string>) =>
  `Cannot read Credentials: ${name} was not found in ${folders.join(", ")}. Install it there, or set ${key} in the config file.`;

/** gpg-agent cannot ask for a passphrase without a terminal through these. */
const TERMINAL_PINENTRIES = ["pinentry-tty", "pinentry-curses"];

/** The last `pinentry-program` set in gpg-agent.conf, if any. */
const configuredPinentry = (conf: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(conf).pipe(Effect.orElseSucceed(() => ""));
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
    if (configured === undefined && !isExecutableFile(program)) return undefined;
    const resolved = yield* realPath(program).pipe(Effect.orElseSucceed(() => program));
    if (!TERMINAL_PINENTRIES.some((name) => basename(resolved).startsWith(name))) return undefined;
    const where = configured === undefined ? "gpg-agent's default" : `set in ${conf}`;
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
      const temporary = join(folder, `.${name}-${randomBytes(8).toString("hex")}`);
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
export const passCommand = (options: CredentialsOptions): Effect.Effect<PassCommand, CredentialError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const pass = yield* Effect.sync(() => find("pass", options.passPath, options.searchFolders));
    if (pass === undefined) return yield* new CredentialError({ message: notFound("pass", "pass_path", options.searchFolders) });
    const gpg = yield* Effect.sync(() => find("gpg", options.gpgPath, options.searchFolders));
    if (gpg === undefined) return yield* new CredentialError({ message: notFound("gpg", "gpg_path", options.searchFolders) });
    const pinentry = yield* terminalPinentry(options.home, gpg);
    if (pinentry !== undefined) return yield* new CredentialError({ message: pinentry });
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
): Effect.Effect<Redacted.Redacted<string>, CredentialError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const { pass, env } = yield* passCommand(options);
    const result = yield* runProcess(pass, ["show", "--", entry], { env, timeoutMs, stdoutLimit: ENTRY_MAX_BYTES });
    const fail = (message: string) => new CredentialError({ message });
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
