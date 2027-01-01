/**
 * API profiles: the `api:` section of the config file. Each profile is checked on its own at start; a bad one makes
 * only the calls on it fail, so the SSH tools and the other profiles keep working.
 */
import { X509Certificate } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Exit, Schema } from "effect";
import type { AllowlistEntry } from "./config.ts";
import { configProblem, inFile, type Problem, problemOf, problemText, under } from "./config-problem.ts";
import { codeOf, isInside, isMissing } from "./files.ts";

/** How the Credential is sent: one `auth.type` per way. */
export type ApiAuth =
  | { readonly type: "bearer"; readonly entry: string }
  | { readonly type: "header"; readonly name: string; readonly entry: string }
  | { readonly type: "basic"; readonly user: string; readonly entry: string }
  /** OAuth2 `client_credentials`: the entry holds the client secret, traded at `tokenPath` for an Access token. */
  | { readonly type: "client_credentials"; readonly tokenPath: string; readonly clientId: string; readonly entry: string };

export interface ApiProfile {
  readonly name: string;
  /** The Host the API is reached from, over its Connection. */
  readonly host: string;
  /** The base URL as seen from the Host. */
  readonly baseUrl: URL;
  /** `base_url` as the Operator wrote it in the config file, for messages. */
  readonly baseUrlAsWritten: string;
  readonly auth: ApiAuth;
  /** `deny_paths`, as written. */
  readonly denyPaths: ReadonlyArray<string>;
  /** The contents of `ca_file` (https only), read once at start: CA certificates trusted besides the system's. */
  readonly ca?: string;
}

/** A profile of the config file: usable, or why not. */
export type ApiProfileEntry =
  | { readonly _tag: "Usable"; readonly profile: ApiProfile }
  | { readonly _tag: "Bad"; readonly message: string };

export interface ApiProfiles {
  /** Set when the `api:` section as a whole is bad: every call on any profile fails with it. */
  readonly sectionError?: string;
  readonly byName: ReadonlyMap<string, ApiProfileEntry>;
}

export const NO_API_PROFILES: ApiProfiles = { byName: new Map() };

const MISSING = { messageMissingKey: "missing" };

/** A field that must be a non-empty string. */
const Text = Schema.String.annotate({ message: "must be a non-empty string" })
  .check(Schema.isMinLength(1, { message: "must be a non-empty string" }))
  .annotateKey(MISSING);

/** A field of `Text` with one more rule, worded from the value: `why` returns the problem, or `undefined` if none. */
const TextWhere = (why: (value: string) => string | undefined) =>
  Schema.String.annotate({ message: "must be a non-empty string" })
    .check(Schema.isMinLength(1, { message: "must be a non-empty string" }), Schema.makeFilter((value: string) => why(value) ?? true))
    .annotateKey(MISSING);

/** Headers a `header` profile may not name, in any letter case. The last nine frame or carry the request. */
const RESERVED_HEADERS = [
  "authorization",
  "cookie",
  "host",
  "content-type",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "te",
  "trailer",
  "expect",
];

/** An HTTP header name: a `token` of RFC 9110 section 5.6.2. */
const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Each `auth.type`: the fields it takes besides `type`. Another field is refused, naming the type. */
const authFields = <F extends Schema.Struct.Fields>(type: string, fields: F) =>
  Schema.Struct({ type: Schema.String, ...fields }).annotate({
    messageUnexpectedKey: `not a field of type ${type}, which takes ${Object.keys(fields).join(", ")}`,
  });

const AUTH_TYPES = {
  bearer: authFields("bearer", { entry: Text }),
  header: authFields("header", {
    name: TextWhere((name) =>
      !HTTP_TOKEN.test(name)
        ? `'${name}' is not an HTTP header name`
        : RESERVED_HEADERS.includes(name.toLowerCase())
          ? `'${name}' is not allowed for type header`
          : undefined,
    ),
    entry: Text,
  }),
  // A `basic` user name cannot hold the colon that ends it (RFC 7617 section 2).
  basic: authFields("basic", { user: TextWhere((user) => (user.includes(":") ? "must not contain ':'" : undefined)), entry: Text }),
  client_credentials: authFields("client_credentials", {
    // A path on `base_url`, starting with `/`, without spaces or control characters.
    token_path: TextWhere((path) =>
      !path.startsWith("/")
        ? "must start with '/'"
        : /[\x00-\x20\x7f]/.test(path)
          ? "must not contain a space or control character"
          : undefined,
    ),
    client_id: Text,
    entry: Text,
  }),
} as const;

type AuthType = keyof typeof AUTH_TYPES;
const isAuthType = (type: string): type is AuthType => Object.hasOwn(AUTH_TYPES, type);

/** `auth`: a mapping whose `type` is one of AUTH_TYPES. The type's own Struct checks the other fields (see decodeAuth). */
const Auth = Schema.StructWithRest(
  Schema.Struct({
    type: TextWhere((type) =>
      isAuthType(type) ? undefined : `unknown type '${type}'; supported: ${Object.keys(AUTH_TYPES).join(", ")}`,
    ).pipe(Schema.refine(isAuthType)),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
)
  .annotate({ message: "must be a mapping" })
  .annotateKey(MISSING);

/** `base_url`: an http or https URL without a user name, password, query string or fragment. */
const BaseUrl = TextWhere((text) => {
  if (!URL.canParse(text)) return `'${text}' is not a valid URL`;
  const url = new URL(text);
  if (url.protocol !== "http:" && url.protocol !== "https:") return "must be an http or https URL";
  if (url.username !== "" || url.password !== "") return "must not hold a user name or password";
  if (url.search !== "" || url.hash !== "" || text.includes("?") || text.includes("#")) {
    return "must not have a query string or fragment";
  }
  return undefined;
});

/** Every PEM block of a file. */
const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/g;

const isCertificate = (block: string) => {
  try {
    new X509Certificate(block);
    return true;
  } catch {
    return false;
  }
};

/**
 * Read `ca_file`: a path inside the config file's folder (`configDir`, `~/.config/ssh-secrets-mcp`), absolute,
 * starting with `~/` (the folder two above `configDir`) or relative to `configDir`, holding one or more PEM
 * certificates and nothing but certificates. Returns the file's contents, or the problem.
 */
const readCaFile = (value: string, configDir: string): { readonly ca: string } | { readonly problem: string } => {
  if (value.startsWith("~") && !value.startsWith("~/")) {
    return {
      problem: `'${value}' starts with ~ but not ~/; write ca_file as an absolute path, a path starting with ~/, or a path relative to ${configDir}`,
    };
  }
  const path = value.startsWith("~/") ? resolve(configDir, "..", "..", value.slice(2)) : resolve(configDir, value);
  const outside = { problem: `'${path}' is outside the folder ${configDir}, where ca_file must be` };
  if (!isInside(path, configDir)) return outside;
  let text: string;
  try {
    if (!isInside(realpathSync(path), realpathSync(configDir))) return outside;
    text = readFileSync(path, "utf8");
  } catch (e) {
    return { problem: isMissing(e) ? `'${path}' does not exist` : `'${path}' cannot be read (${codeOf(e)})` };
  }
  const blocks = [...text.matchAll(PEM_BLOCK)];
  if (blocks.length === 0 || !blocks.every(([block]) => isCertificate(block))) {
    return { problem: `'${path}' is not a valid PEM certificate` };
  }
  return { ca: text };
};

/** A profile as written in the config file, but for the fields of its `auth` type (see decodeAuth). */
const profileSchema = (allowlist: ReadonlyArray<AllowlistEntry>) =>
  Schema.Struct({
    host: TextWhere((host) => (allowlist.some((h) => h.alias === host) ? undefined : `'${host}' is not in the Allowlist`)),
    base_url: BaseUrl,
    auth: Auth,
    deny_paths: Schema.Array(Schema.String)
      .annotate({ message: "must be a list of strings" })
      .annotateKey({ messageMissingKey: "missing (use [] when nothing is blocked)" }),
    ca_file: Schema.optionalKey(Schema.NullOr(Text).annotate({ message: "must be a non-empty string" })),
  }).annotate({
    message: "must be a mapping",
    messageUnexpectedKey: "unknown field; an API profile has host, base_url, auth, deny_paths and ca_file",
  });

const STRICT = { onExcessProperty: "error" } as const;

/** The `auth` mapping as an ApiAuth: the Struct of its `type` checks the other fields, and refuses any it does not take. */
const decodeAuth = (auth: { readonly type: AuthType }): Exit.Exit<ApiAuth, Schema.SchemaError> => {
  switch (auth.type) {
    case "bearer":
      return Exit.map(Schema.decodeUnknownExit(AUTH_TYPES.bearer)(auth, STRICT), ({ entry }): ApiAuth => ({ type: "bearer", entry }));
    case "header":
      return Exit.map(
        Schema.decodeUnknownExit(AUTH_TYPES.header)(auth, STRICT),
        ({ name, entry }): ApiAuth => ({ type: "header", name, entry }),
      );
    case "basic":
      return Exit.map(
        Schema.decodeUnknownExit(AUTH_TYPES.basic)(auth, STRICT),
        ({ user, entry }): ApiAuth => ({ type: "basic", user, entry }),
      );
    case "client_credentials":
      return Exit.map(
        Schema.decodeUnknownExit(AUTH_TYPES.client_credentials)(auth, STRICT),
        ({ token_path, client_id, entry }): ApiAuth => ({ type: "client_credentials", tokenPath: token_path, clientId: client_id, entry }),
      );
  }
};

/** One profile: usable, or its problem, the field relative to the profile ("" for itself). */
const parseProfile = (
  name: string,
  raw: unknown,
  allowlist: ReadonlyArray<AllowlistEntry>,
  configDir: string,
): { readonly profile: ApiProfile } | { readonly problem: Problem } => {
  const decoded = Schema.decodeUnknownExit(profileSchema(allowlist))(raw, STRICT);
  if (Exit.isFailure(decoded)) return { problem: problemOf(decoded) };
  const p = decoded.value;
  const auth = decodeAuth(p.auth);
  if (Exit.isFailure(auth)) return { problem: under("auth", problemOf(auth)) };
  const baseUrl = new URL(p.base_url);
  if (p.ca_file === null) {
    return {
      problem: inFile(
        "ca_file",
        `is empty (YAML reads a bare ~ as empty); write it as an absolute path, a path starting with ~/, or a path relative to ${configDir}`,
      ),
    };
  }
  if (p.ca_file !== undefined && baseUrl.protocol === "http:") return { problem: inFile("ca_file", "is only for an https base_url") };
  const read = p.ca_file === undefined ? undefined : readCaFile(p.ca_file, configDir);
  if (read !== undefined && "problem" in read) return { problem: inFile("ca_file", read.problem) };
  return {
    profile: {
      name,
      host: p.host,
      baseUrl,
      baseUrlAsWritten: p.base_url,
      auth: auth.value,
      denyPaths: p.deny_paths,
      ...(read === undefined ? {} : { ca: read.ca }),
    },
  };
};

/**
 * Check the `api:` section (`raw`: its value, `undefined` when absent) against the Allowlist, and read each
 * `ca_file`, which must be inside the folder of the config file (`file`). Error messages name
 * the profile, the file and the field, as in "API profile 'x' is not usable: <file>: api.x.<field>: <problem>."
 */
export const parseApiProfiles = (file: string, raw: unknown, allowlist: ReadonlyArray<AllowlistEntry>): ApiProfiles => {
  if (raw === undefined || raw === null) return NO_API_PROFILES;
  if (typeof raw !== "object" || Array.isArray(raw)) return { sectionError: configProblem(file, "api: must be a mapping"), byName: new Map() };
  const byName = new Map<string, ApiProfileEntry>();
  for (const [name, value] of Object.entries(raw)) {
    const parsed = parseProfile(name, value, allowlist, dirname(file));
    if ("profile" in parsed) {
      byName.set(name, { _tag: "Usable", profile: parsed.profile });
    } else {
      byName.set(name, { _tag: "Bad", message: `API profile '${name}' is not usable: ${problemText(file, under(`api.${name}`, parsed.problem))}` });
    }
  }
  return { byName };
};

/** A warning for the Operator for each usable profile of `host` that uses `http`, one line each, in the order of `profiles`. */
export const httpWarnings = (profiles: ApiProfiles, host: string): ReadonlyArray<string> =>
  [...profiles.byName.values()].flatMap((entry) => {
    if (entry._tag === "Bad" || entry.profile.host !== host || entry.profile.baseUrl.protocol !== "http:") return [];
    const { name, baseUrlAsWritten } = entry.profile;
    return [
      `Warning for the Operator: API profile '${name}' uses http (${baseUrlAsWritten}). The MCP server cannot check which program answers there, so its Credential is less safe than with https. See Operator-Guide.md, "API profiles that use http".`,
    ];
  });
