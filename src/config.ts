import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Data, Effect, Exit, Schema } from "effect";
import { parseDocument } from "yaml";
import { type ApiProfiles, parseApiProfiles } from "./api-profiles.ts";
import { configProblem, problemOf, problemText } from "./config-problem.ts";
import { checkExecutable, codeOf, errorCode, isMissing } from "./files.ts";

/** The config file is not usable. Every tool call fails with `message`. */
export class ConfigError extends Data.TaggedError("ConfigError")<{ readonly message: string; readonly cause: unknown }> {}

/** One Allowlist entry. */
export interface AllowlistEntry {
  readonly alias: string;
  readonly sudo: boolean;
}

export interface Config {
  /** The Allowlist, in the order of the file. */
  readonly hosts: ReadonlyArray<AllowlistEntry>;
  /** The API profiles; a bad one fails only the calls on it. */
  readonly api: ApiProfiles;
  /** `pass_store`: the `pass` store folder, instead of `~/.password-store`. */
  readonly passStore?: string;
  /** `pass_path`: `pass`, instead of searching for it. */
  readonly passPath?: string;
  /** `gpg_path`: `gpg`, instead of searching for it. */
  readonly gpgPath?: string;
}

const missing = { messageMissingKey: "missing" };

/**
 * A Host alias: letters, digits, `.`, `_` and `-`, not starting with `-` or `.`. Rules out ssh
 * options (`-oProxyCommand=…`), patterns (`*`, `?`, `!`, `,`) and `user@host`.
 */
const HostAlias = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_][A-Za-z0-9._-]*$/));

const AllowlistEntrySchema = Schema.Struct({
  sudo: Schema.Boolean.annotate({ message: "must be true or false" }).annotateKey(missing),
}).annotate({ message: "must be a mapping", messageUnexpectedKey: "unknown field; an Allowlist entry has only sudo" });

const ABSOLUTE = "must be an absolute path";
const AbsolutePath = Schema.String.annotate({ message: ABSOLUTE }).check(Schema.makeFilter(isAbsolute, { message: ABSOLUTE }));

/** Why `path` is not a folder, if it is not: missing (`isMissing`) or not a folder, or it cannot be checked. */
const folderProblem = (path: string): string | true => {
  const notFolder = `'${path}' does not exist or is not a folder`;
  try {
    return statSync(path).isDirectory() || notFolder;
  } catch (e) {
    return isMissing(e) ? notFolder : `'${path}' cannot be checked (${codeOf(e)})`;
  }
};

/** `pass_store`: an absolute path to a folder. */
const Folder = AbsolutePath.check(Schema.makeFilter(folderProblem));

/** Why `path` is not a program this process may run, if it is not. */
const executableProblem = (path: string): string | true => {
  const check = checkExecutable(path);
  switch (check._tag) {
    case "Executable":
      return true;
    case "Missing":
      return `'${path}' does not exist`;
    case "NotExecutable":
      return `'${path}' is not an executable file`;
    case "Unchecked":
      return `'${path}' cannot be checked (${check.code})`;
  }
};

/** `pass_path` and `gpg_path`: an absolute path to a file this process may run. */
const Executable = AbsolutePath.check(Schema.makeFilter(executableProblem));

/**
 * The keys that name where `pass` and `gpg` are, checked only for being absolute paths: what the harness installers
 * need, before the folders or programs exist on this machine.
 */
export const PassKeyPaths = Schema.Struct({
  pass_store: Schema.optionalKey(AbsolutePath),
  pass_path: Schema.optionalKey(AbsolutePath),
  gpg_path: Schema.optionalKey(AbsolutePath),
});

/**
 * The problem with the `pass` keys of a parsed config file, as "<key>: <problem>. Fix the file and run this again.", or
 * their values. Only the rules of PassKeyPaths are checked.
 */
export const checkPassKeyPaths = (parsed: Record<string, unknown>): { readonly problem: string } | typeof PassKeyPaths.Type => {
  const picked = Object.fromEntries(Object.entries(parsed).filter(([key]) => Object.hasOwn(PassKeyPaths.fields, key)));
  const decoded = Schema.decodeUnknownExit(PassKeyPaths)(picked);
  if (Exit.isSuccess(decoded)) return decoded.value;
  const problem = problemOf(decoded);
  switch (problem._tag) {
    case "InFile":
      return { problem: `${problem.field}: ${problem.message}. Fix the file and run this again.` };
    case "Unnamed": {
      const keys = Object.keys(PassKeyPaths.fields).join(", ");
      return { problem: `${keys}: could not be checked, so nothing was installed. This is a bug, not a problem in the file: report it` };
    }
  }
};

/**
 * The parts of the file this module checks, in the order their problems are reported. `api:` is checked on its own;
 * any other key is an unknown field.
 */
const ConfigSchema = Schema.Struct({
  // A key that is not a HostAlias is an unexpected key of the Record.
  hosts: Schema.Record(HostAlias, AllowlistEntrySchema)
    .annotate({
      message: "must be a mapping",
      messageUnexpectedKey: "not a valid Host alias (letters, digits, ., _ and -, not starting with - or .)",
    })
    .annotateKey(missing),
  pass_store: Schema.optionalKey(Folder),
  pass_path: Schema.optionalKey(Executable),
  gpg_path: Schema.optionalKey(Executable),
}).annotate({ messageUnexpectedKey: "unknown field; the known ones are hosts, api, pass_store, pass_path and gpg_path" });

const isMapping = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The first key of a parsed config file that the MCP server does not know, as "<key>" or "hosts.<alias>.<key>":
 * the keys ConfigSchema and AllowlistEntrySchema reject as unknown fields. What the harness installers check, so that
 * the two never disagree.
 */
export const unknownConfigKey = (parsed: Record<string, unknown>): string | undefined => {
  const unknown = Object.keys(parsed).find((key) => key !== "api" && !Object.hasOwn(ConfigSchema.fields, key));
  if (unknown !== undefined) return unknown;
  for (const [alias, entry] of Object.entries(isMapping(parsed["hosts"]) ? parsed["hosts"] : {})) {
    const field = Object.keys(isMapping(entry) ? entry : {}).find((key) => !Object.hasOwn(AllowlistEntrySchema.fields, key));
    if (field !== undefined) return `hosts.${alias}.${field}`;
  }
  return undefined;
};

const fail = (file: string, problem: string, cause: unknown) => new ConfigError({ message: configProblem(file, problem), cause });

/** The first line of a `yaml` error message, without the code frame that follows it. */
const firstLine = (message: string) => (message.split("\n")[0] ?? "").replace(/:$/, "");

/** Parse YAML text. Duplicate keys and unresolved aliases are errors. */
const parseYaml = (file: string, text: string): Effect.Effect<unknown, ConfigError> =>
  Effect.try({
    try: (): unknown => {
      const doc = parseDocument(text);
      const [error] = doc.errors;
      if (error) throw error;
      return doc.toJS();
    },
    catch: (e) => fail(file, `not valid YAML: ${firstLine(e instanceof Error ? e.message : String(e))}`, e),
  });

/** The parsed file as a mapping; an empty file is an empty mapping. */
const asMapping = (file: string, parsed: unknown): Effect.Effect<Record<string, unknown>, ConfigError> => {
  const raw = parsed ?? {};
  return isMapping(raw) ? Effect.succeed(raw) : Effect.fail(fail(file, "the file must be a YAML mapping", undefined));
};

/** Check the parsed file, except `api:`; the first problem found is reported. */
const decodeConfig = (file: string, raw: Record<string, unknown>): Effect.Effect<Omit<Config, "api">, ConfigError> => {
  const { api: _api, ...checked } = raw;
  const decoded = Schema.decodeUnknownExit(ConfigSchema)(checked, { onExcessProperty: "error" });
  if (Exit.isFailure(decoded)) return Effect.fail(new ConfigError({ message: problemText(file, problemOf(decoded)), cause: decoded.cause }));
  const { hosts, pass_store, pass_path, gpg_path } = decoded.value;
  return Effect.succeed({
    hosts: Object.entries(hosts).map(([alias, { sudo }]) => ({ alias, sudo })),
    ...(pass_store === undefined ? {} : { passStore: pass_store }),
    ...(pass_path === undefined ? {} : { passPath: pass_path }),
    ...(gpg_path === undefined ? {} : { gpgPath: gpg_path }),
  });
};

/** Read and check the config file. */
export const loadConfig = (file: string): Effect.Effect<Config, ConfigError> =>
  Effect.gen(function* () {
    const text = yield* Effect.tryPromise({
      try: () => readFile(file, "utf8"),
      catch: (e) => {
        const code = errorCode(e);
        return fail(
          file,
          code === "ENOENT"
            ? "the file is missing; create it with a hosts: section (the Allowlist)"
            : `the file cannot be read (${code ?? "no error code"})`,
          e,
        );
      },
    });
    const raw = yield* asMapping(file, yield* parseYaml(file, text));
    const config = yield* decodeConfig(file, raw);
    return { ...config, api: parseApiProfiles(file, raw["api"], config.hosts) };
  });
