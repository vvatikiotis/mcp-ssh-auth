/**
 * What reading a Credential with `pass` needs: where `pass` and `gpg` are, the fixed `PATH` and environment
 * `pass` runs with, and whether gpg-agent could ask for the gpg passphrase at all.
 */
import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Data, Effect, Redacted } from "effect";
import { runProcess } from "./run-process.ts";

/** Searched for `pass` and `gpg`, in this order, unless `pass_path` or `gpg_path` is set. */
export const SEARCH_FOLDERS: ReadonlyArray<string> = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];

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
}

/** No Credential can be read, or this one could not be. `message` names the entry, if any, never its contents. */
export class CredentialError extends Data.TaggedError("CredentialError")<{ readonly message: string }> {}

/** How to run `pass`: by absolute path, with exactly this environment. */
export interface PassCommand {
  readonly pass: string;
  readonly env: { readonly HOME: string; readonly PATH: string; readonly PASSWORD_STORE_DIR: string };
}

const isExecutableFile = (file: string) =>
  stat(file).then(
    (info) => info.isFile() && access(file, constants.X_OK).then(() => true, () => false),
    () => false,
  );

const find = async (name: "pass" | "gpg", configured: string | undefined, folders: ReadonlyArray<string>) => {
  if (configured !== undefined) return configured;
  for (const folder of folders) if (await isExecutableFile(join(folder, name))) return join(folder, name);
  return undefined;
};

const notFound = (name: string, key: string, folders: ReadonlyArray<string>) =>
  `Cannot read Credentials: ${name} was not found in ${folders.join(", ")}. Install it there, or set ${key} in the config file.`;

/** gpg-agent cannot ask for a passphrase without a terminal through these. */
const TERMINAL_PINENTRIES = ["pinentry-tty", "pinentry-curses"];

/** The last `pinentry-program` set in gpg-agent.conf, if any. */
const configuredPinentry = async (conf: string) => {
  const text = await readFile(conf, "utf8").catch(() => "");
  let value: string | undefined;
  for (const line of text.split("\n")) {
    const match = /^\s*pinentry-program\s+(.+?)\s*$/.exec(line);
    if (match) value = match[1];
  }
  return value;
};

/**
 * Why gpg-agent could not ask for the gpg passphrase, if it uses a terminal pinentry: the `pinentry-program`
 * in `~/.gnupg/gpg-agent.conf`, or else gpg-agent's default, `pinentry` next to `gpg`. Symlinks are followed,
 * so a `pinentry` that is `pinentry-curses` counts.
 */
const terminalPinentry = async (home: string, gpg: string) => {
  const conf = join(home, ".gnupg", "gpg-agent.conf");
  const configured = await configuredPinentry(conf);
  const program = configured ?? join(dirname(gpg), "pinentry");
  if (configured === undefined && !(await isExecutableFile(program))) return undefined;
  const resolved = await realpath(program).catch(() => program);
  if (!TERMINAL_PINENTRIES.some((name) => basename(resolved).startsWith(name))) return undefined;
  const where = configured === undefined ? "gpg-agent's default" : `set in ${conf}`;
  return (
    `gpg-agent uses a terminal pinentry (${program}, ${where}), which cannot ask for the gpg passphrase without a terminal. ` +
    `A GUI pinentry is required: set pinentry-program to pinentry-mac in ${conf}.`
  );
};

/**
 * How to run `pass`, or why no Credential can be read. `pass` runs with only HOME, the fixed PATH and
 * PASSWORD_STORE_DIR. The fixed PATH starts with the folder of `gpg_path`, then that of `pass_path` (each if
 * set), then the search folders: `pass` runs `gpg` by name, so a `gpg_path` comes before any other `gpg`.
 */
export const passCommand = (options: CredentialsOptions): Effect.Effect<PassCommand, CredentialError> =>
  Effect.gen(function* () {
    const pass = yield* Effect.promise(() => find("pass", options.passPath, options.searchFolders));
    if (pass === undefined) return yield* new CredentialError({ message: notFound("pass", "pass_path", options.searchFolders) });
    const gpg = yield* Effect.promise(() => find("gpg", options.gpgPath, options.searchFolders));
    if (gpg === undefined) return yield* new CredentialError({ message: notFound("gpg", "gpg_path", options.searchFolders) });
    const pinentry = yield* Effect.promise(() => terminalPinentry(options.home, gpg));
    if (pinentry !== undefined) return yield* new CredentialError({ message: pinentry });
    // gpg_path first: a `gpg` in the folder of pass_path would otherwise win over it.
    const configured = [options.gpgPath, options.passPath].flatMap((file) => (file === undefined ? [] : [dirname(file)]));
    const path = [...new Set([...configured, ...options.searchFolders])].join(":");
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
): Effect.Effect<Redacted.Redacted<string>, CredentialError> =>
  Effect.gen(function* () {
    const { pass, env } = yield* passCommand(options);
    const result = yield* runProcess(pass, ["show", "--", entry], { env, timeoutMs, stdoutLimit: ENTRY_MAX_BYTES });
    const fail = (message: string) => new CredentialError({ message });
    if (result.timedOut) return yield* fail(`Reading pass entry ${entry} timed out after ${timeoutMs / 1000} s.`);
    if (result.code !== 0) return yield* fail(`pass could not read entry ${entry} (exit ${result.code ?? "by a signal"}).`);
    const line = (result.stdout ?? Buffer.alloc(0)).toString("utf8").split("\n")[0]!.replace(/\r$/, "");
    if (line === "") return yield* fail(`pass entry ${entry} has an empty first line; nothing was sent.`);
    return Redacted.make(line);
  });
