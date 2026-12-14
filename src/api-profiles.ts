/**
 * API profiles: the `api:` section of the config file. Each profile is checked on its own at start; a bad one makes
 * only the calls on it fail, so the SSH tools and the other profiles keep working.
 */
import { X509Certificate } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { AllowlistEntry } from "./config.ts";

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

const FIX = "Fix the file and restart the MCP server.";

/** A problem with one field of a profile; `field` is relative to the profile (`auth.type`), or "" for the profile. */
class Problem {
  readonly field: string;
  readonly message: string;
  constructor(field: string, message: string) {
    this.field = field;
    this.message = message;
  }
}

const isMapping = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const requiredString = (raw: Record<string, unknown>, key: string, prefix = ""): string => {
  if (!Object.hasOwn(raw, key)) throw new Problem(prefix + key, "missing");
  const value = raw[key];
  if (typeof value !== "string" || value === "") throw new Problem(prefix + key, "must be a non-empty string");
  return value;
};

const onlyKeys = (raw: Record<string, unknown>, allowed: ReadonlyArray<string>, prefix: string, what = "unknown field") => {
  const extra = Object.keys(raw).find((key) => !allowed.includes(key));
  if (extra !== undefined) throw new Problem(prefix + extra, what);
};

/** Headers a `header` profile may not name, in any letter case. */
const RESERVED_HEADERS = ["authorization", "cookie", "host"];

/** An HTTP header name: a `token` of RFC 9110 section 5.6.2. */
const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const headerName = (raw: Record<string, unknown>): string => {
  const name = requiredString(raw, "name", "auth.");
  if (!HTTP_TOKEN.test(name)) throw new Problem("auth.name", `'${name}' is not an HTTP header name`);
  if (RESERVED_HEADERS.includes(name.toLowerCase())) throw new Problem("auth.name", `'${name}' is not allowed for type header`);
  return name;
};

/** A `basic` user name: it cannot hold the colon that ends it (RFC 7617 section 2). */
const basicUser = (raw: Record<string, unknown>): string => {
  const user = requiredString(raw, "user", "auth.");
  if (user.includes(":")) throw new Problem("auth.user", "must not contain ':'");
  return user;
};

/** A `token_path`: a path on `base_url`, starting with `/`, without spaces or control characters. */
const tokenPath = (raw: Record<string, unknown>): string => {
  const path = requiredString(raw, "token_path", "auth.");
  if (!path.startsWith("/")) throw new Problem("auth.token_path", "must start with '/'");
  if (/[\x00-\x20\x7f]/.test(path)) throw new Problem("auth.token_path", "must not contain a space or control character");
  return path;
};

/** Each `auth.type`: its fields besides `type`, and how to read them. */
const AUTH_TYPES: Readonly<Record<string, { readonly fields: ReadonlyArray<string>; readonly read: (raw: Record<string, unknown>) => ApiAuth }>> = {
  bearer: { fields: ["entry"], read: (raw) => ({ type: "bearer", entry: requiredString(raw, "entry", "auth.") }) },
  header: {
    fields: ["name", "entry"],
    read: (raw) => ({ type: "header", name: headerName(raw), entry: requiredString(raw, "entry", "auth.") }),
  },
  basic: {
    fields: ["user", "entry"],
    read: (raw) => ({ type: "basic", user: basicUser(raw), entry: requiredString(raw, "entry", "auth.") }),
  },
  client_credentials: {
    fields: ["token_path", "client_id", "entry"],
    read: (raw) => ({
      type: "client_credentials",
      tokenPath: tokenPath(raw),
      clientId: requiredString(raw, "client_id", "auth."),
      entry: requiredString(raw, "entry", "auth."),
    }),
  },
};

const parseAuth = (raw: Record<string, unknown>): ApiAuth => {
  if (!Object.hasOwn(raw, "auth")) throw new Problem("auth", "missing");
  const auth = raw.auth;
  if (!isMapping(auth)) throw new Problem("auth", "must be a mapping");
  const type = requiredString(auth, "type", "auth.");
  const spec = Object.hasOwn(AUTH_TYPES, type) ? AUTH_TYPES[type] : undefined;
  if (!spec) throw new Problem("auth.type", `unknown type '${type}'; supported: ${Object.keys(AUTH_TYPES).join(", ")}`);
  onlyKeys(auth, ["type", ...spec.fields], "auth.", `not a field of type ${type}`);
  return spec.read(auth);
};

const parseBaseUrl = (raw: Record<string, unknown>): URL => {
  const text = requiredString(raw, "base_url");
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Problem("base_url", `'${text}' is not a valid URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Problem("base_url", "must be an http or https URL");
  if (url.username !== "" || url.password !== "") throw new Problem("base_url", "must not hold a user name or password");
  if (url.search !== "" || url.hash !== "" || text.includes("?") || text.includes("#")) {
    throw new Problem("base_url", "must not have a query string or fragment");
  }
  return url;
};

const parseDenyPaths = (raw: Record<string, unknown>): ReadonlyArray<string> => {
  if (!Object.hasOwn(raw, "deny_paths")) throw new Problem("deny_paths", "missing (use [] when nothing is blocked)");
  const value = raw.deny_paths;
  if (!Array.isArray(value) || !value.every((p) => typeof p === "string")) {
    throw new Problem("deny_paths", "must be a list of strings");
  }
  return value;
};

/** True if `path` is `folder` or inside it. */
const isInside = (folder: string, path: string) => {
  const rel = relative(folder, path);
  return !rel.startsWith("..") && !isAbsolute(rel);
};

/** Every PEM block of a file. */
const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/g;

/**
 * Read `ca_file`: a path inside the config file's folder (`configDir`), absolute or relative to that folder, holding
 * one or more PEM certificates and nothing but certificates.
 */
const readCaFile = (raw: Record<string, unknown>, configDir: string): string => {
  const path = resolve(configDir, requiredString(raw, "ca_file"));
  const outside = new Problem("ca_file", `'${path}' is outside the folder ${configDir}`);
  if (!isInside(configDir, path)) throw outside;
  let text: string;
  try {
    if (!isInside(realpathSync(configDir), realpathSync(path))) throw outside;
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (e instanceof Problem) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    throw new Problem("ca_file", code === "ENOENT" ? `'${path}' does not exist` : `'${path}' cannot be read (${code})`);
  }
  const blocks = [...text.matchAll(PEM_BLOCK)];
  const valid =
    blocks.length > 0 &&
    blocks.every(([block]) => {
      try {
        new X509Certificate(block);
        return true;
      } catch {
        return false;
      }
    });
  if (!valid) throw new Problem("ca_file", `'${path}' is not a valid PEM certificate`);
  return text;
};

const parseProfile = (name: string, raw: unknown, allowlist: ReadonlyArray<AllowlistEntry>, configDir: string): ApiProfile => {
  if (!isMapping(raw)) throw new Problem("", "must be a mapping");
  const host = requiredString(raw, "host");
  if (!allowlist.some((h) => h.alias === host)) throw new Problem("host", `'${host}' is not in the Allowlist`);
  const baseUrl = parseBaseUrl(raw);
  const auth = parseAuth(raw);
  const denyPaths = parseDenyPaths(raw);
  const hasCa = Object.hasOwn(raw, "ca_file");
  if (hasCa && baseUrl.protocol === "http:") throw new Problem("ca_file", "is only for an https base_url");
  onlyKeys(raw, ["host", "base_url", "auth", "deny_paths", "ca_file"], "");
  const ca = hasCa ? readCaFile(raw, configDir) : undefined;
  return { name, host, baseUrl, auth, denyPaths, ...(ca === undefined ? {} : { ca }) };
};

/**
 * Check the `api:` section (`raw`: its value, `undefined` when absent) against the Allowlist, and read each
 * `ca_file`, which must be inside the folder of the config file (`file`). Error messages name
 * the profile, the file and the field, as in "API profile 'x' is not usable: <file>: api.x.<field>: <problem>."
 */
export const parseApiProfiles = (file: string, raw: unknown, allowlist: ReadonlyArray<AllowlistEntry>): ApiProfiles => {
  if (raw === undefined || raw === null) return NO_API_PROFILES;
  if (!isMapping(raw)) return { sectionError: `${file}: api: must be a mapping. ${FIX}`, byName: new Map() };
  const byName = new Map<string, ApiProfileEntry>();
  for (const [name, value] of Object.entries(raw)) {
    try {
      byName.set(name, { _tag: "Usable", profile: parseProfile(name, value, allowlist, dirname(file)) });
    } catch (e) {
      if (!(e instanceof Problem)) throw e;
      const field = e.field === "" ? `api.${name}` : `api.${name}.${e.field}`;
      byName.set(name, { _tag: "Bad", message: `API profile '${name}' is not usable: ${file}: ${field}: ${e.message}. ${FIX}` });
    }
  }
  return { byName };
};
