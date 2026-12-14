import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Data, Effect, Exit, Schema, SchemaIssue } from "effect";
import { parseDocument } from "yaml";
import { type ApiProfiles, parseApiProfiles } from "./api-profiles.ts";

/** The config file is not usable. Every tool call fails with `message`. */
export class ConfigError extends Data.TaggedError("ConfigError")<{ readonly message: string }> {}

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

const AllowlistEntrySchema = Schema.Struct({
  sudo: Schema.Boolean.annotate({ message: "must be true or false" }).annotateKey(missing),
}).annotate({ message: "must be a mapping", messageUnexpectedKey: "unknown field" });

/** The parts of the file this version checks. Other top-level keys belong to other sections. */
const ConfigSchema = Schema.Struct({
  hosts: Schema.Record(Schema.String, AllowlistEntrySchema)
    .annotate({ message: "must be a mapping" })
    .annotateKey(missing),
});

/**
 * A Host alias: letters, digits, `.`, `_` and `-`, not starting with `-` or `.`. Rules out ssh
 * options (`-oProxyCommand=…`), patterns (`*`, `?`, `!`, `,`) and `user@host`.
 */
const isHostAlias = (alias: string) => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(alias);

const fail = (file: string, problem: string) =>
  new ConfigError({ message: `${file}: ${problem}. Fix the file and restart the MCP server.` });

/** The first line of a `yaml` error message, without the code frame that follows it. */
const firstLine = (message: string) => (message.split("\n")[0] ?? "").replace(/:$/, "");

/** Parse YAML text. Duplicate keys and unresolved aliases are errors. */
const parseYaml = (file: string, text: string): Effect.Effect<unknown, ConfigError> =>
  Effect.try({
    try: () => {
      const doc = parseDocument(text);
      const [error] = doc.errors;
      if (error) throw error;
      return doc.toJS() as unknown;
    },
    catch: (e) => fail(file, `not valid YAML: ${firstLine(e instanceof Error ? e.message : String(e))}`),
  });

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1();

/** Check the parsed file; the first problem found is reported. */
const decodeConfig = (file: string, parsed: unknown): Effect.Effect<Omit<Config, "api">, ConfigError> => {
  const raw = parsed ?? {};
  if (typeof raw !== "object" || Array.isArray(raw)) return Effect.fail(fail(file, "the file must be a YAML mapping"));
  const section = Object.hasOwn(raw, "hosts") ? { hosts: (raw as { hosts: unknown }).hosts } : {};
  const decoded = Schema.decodeUnknownExit(ConfigSchema)(section, { onExcessProperty: "error" });
  if (Exit.isFailure(decoded)) {
    const error = Exit.findErrorOption(decoded);
    const [issue] = error._tag === "Some" ? formatIssue(error.value.issue).issues : [];
    const field = issue?.path?.map(String).join(".") ?? "hosts";
    return Effect.fail(fail(file, `${field}: ${issue?.message ?? "not valid"}`));
  }
  const entries = Object.entries(decoded.value.hosts).map(([alias, { sudo }]) => ({ alias, sudo }));
  const badAlias = entries.find((e) => !isHostAlias(e.alias));
  if (badAlias) return Effect.fail(fail(file, `hosts.${badAlias.alias}: not a valid Host alias`));
  return Effect.succeed({ hosts: entries });
};

type PathKey = "pass_store" | "pass_path" | "gpg_path";

/** Check one of the optional path keys: an absolute path to a folder (`pass_store`) or an executable file. */
const checkPath = (file: string, raw: object, key: PathKey): Effect.Effect<string | undefined, ConfigError> =>
  Effect.gen(function* () {
    if (!Object.hasOwn(raw, key)) return undefined;
    const value = (raw as Record<string, unknown>)[key];
    if (typeof value !== "string" || !isAbsolute(value)) return yield* fail(file, `${key}: must be an absolute path`);
    const info = yield* Effect.promise(() => stat(value).catch(() => undefined));
    if (key === "pass_store") {
      if (!info?.isDirectory()) return yield* fail(file, `${key}: '${value}' does not exist or is not a folder`);
      return value;
    }
    if (!info) return yield* fail(file, `${key}: '${value}' does not exist`);
    const executable = info.isFile() && (yield* Effect.promise(() => access(value, constants.X_OK).then(() => true, () => false)));
    if (!executable) return yield* fail(file, `${key}: '${value}' is not an executable file`);
    return value;
  });

/** Read and check the config file. */
export const loadConfig = (file: string): Effect.Effect<Config, ConfigError> =>
  Effect.gen(function* () {
    const text = yield* Effect.tryPromise({
      try: () => readFile(file, "utf8"),
      catch: (e) => {
        const code = (e as NodeJS.ErrnoException).code;
        return fail(file, code === "ENOENT" ? "the file is missing" : `the file cannot be read (${code})`);
      },
    });
    const raw = yield* parseYaml(file, text);
    const config = yield* decodeConfig(file, raw);
    const paths = raw as object;
    const passStore = yield* checkPath(file, paths, "pass_store");
    const passPath = yield* checkPath(file, paths, "pass_path");
    const gpgPath = yield* checkPath(file, paths, "gpg_path");
    const api = parseApiProfiles(file, (raw as { api?: unknown }).api, config.hosts);
    return {
      ...config,
      api,
      ...(passStore === undefined ? {} : { passStore }),
      ...(passPath === undefined ? {} : { passPath }),
      ...(gpgPath === undefined ? {} : { gpgPath }),
    };
  });
