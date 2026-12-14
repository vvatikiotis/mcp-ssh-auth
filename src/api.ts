/**
 * API calls (ADR 0003): the MCP server sends the request itself, through an SSH forward on the Host's Connection,
 * with the Credential of the API profile. A result that carries the Credential is withheld, and the profile blocked.
 */
import { getCACertificates } from "node:tls";
import { Effect } from "effect";
import { checkPath } from "./api-path.ts";
import type { ApiAuth, ApiProfile, ApiProfiles } from "./api-profiles.ts";
import { type Connections, ToolError, type ToolResult } from "./connections.ts";
import { type CredentialsOptions, readEntry } from "./credentials.ts";
import { HttpError, type HttpResponse, sendHttp, type TlsOptions } from "./http-client.ts";
import { cutForAgent } from "./output.ts";
import { containsSecret, WITHHELD_MESSAGE } from "./withheld.ts";

/** Each HTTP request may take this long, in milliseconds. Reading the Credential does not count. */
export const API_TIMEOUT_MS = 15_000;

export interface ApiOptions {
  readonly profiles: ApiProfiles;
  readonly connections: Connections;
  readonly credentials: CredentialsOptions;
  /** Reading the profile's entry may take this long. */
  readonly readTimeoutMs: number;
  readonly requestTimeoutMs: number;
}

export interface Api {
  /** `api_get`: `GET path` on the profile. */
  readonly get: (profile: string, path: string) => Effect.Effect<ToolResult, ToolError>;
  /** `api_write`: `method path` on the profile, with an optional text body. */
  readonly write: (request: ApiWrite) => Effect.Effect<ToolResult, ToolError>;
}

export type WriteMethod = "POST" | "PUT" | "PATCH" | "DELETE";

export interface ApiWrite {
  readonly profile: string;
  readonly method: WriteMethod;
  readonly path: string;
  readonly body?: string;
  /** The body's `Content-Type`; `application/json` when a body has none. */
  readonly contentType?: string;
}

/** What one call sends to prove itself, and every form of a secret that must never reach the agent. */
interface Authorization {
  readonly headers: Readonly<Record<string, string>>;
  readonly secrets: ReadonlyArray<string>;
}

const authorize = (auth: ApiAuth, credential: string): Authorization => {
  switch (auth.type) {
    case "bearer":
      return { headers: { Authorization: `Bearer ${credential}` }, secrets: [credential] };
    case "header":
      return { headers: { [auth.name]: credential }, secrets: [credential] };
    case "basic": {
      const encoded = Buffer.from(`${auth.user}:${credential}`, "utf8").toString("base64");
      return { headers: { Authorization: `Basic ${encoded}` }, secrets: [credential, encoded] };
    }
  }
};

/**
 * Added to every `api_write` failure after the request may have reached the API. An aborted call gets no result
 * (MCP sends none for a cancelled request), so the `api_write` description says it too.
 */
const MAY_HAVE_APPLIED = "The API may still have applied the change; check before repeating it.";

/** Media types that are never text, whatever the bytes look like. */
const BINARY_TYPES = /^(image|audio|video|font)\/|^application\/(octet-stream|pdf|zip|gzip|x-tar|x-7z-compressed|x-bzip2|vnd\.[^;]*\+zip)\b/i;

/**
 * A response body is binary when its `Content-Type` says so, or it holds a NUL byte or is not valid UTF-8. A body
 * that lost its beginning may start inside a character; those first bytes are skipped.
 */
const isBinary = (response: HttpResponse) => {
  if (response.contentType !== undefined && BINARY_TYPES.test(response.contentType.trim())) return true;
  let body = response.body;
  if (response.truncated) {
    let start = 0;
    while (start < 3 && start < body.length && (body[start]! & 0xc0) === 0x80) start++;
    body = body.subarray(start);
  }
  if (body.includes(0)) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(body);
    return false;
  } catch {
    return true;
  }
};

/** The request target: the path of `base_url` (if any), then `path` with its query string. */
const requestPath = (baseUrl: URL, path: string) => baseUrl.pathname.replace(/\/$/, "") + path;

/** The port of `base_url`, or its scheme's default. */
const portOf = (url: URL) => (url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port));

/**
 * The system's trusted CAs: Node's own list (with any NODE_EXTRA_CA_CERTS) and the operating system's store, read
 * on the first https call.
 */
let cachedSystemCAs: ReadonlyArray<string> | undefined;
const systemCAs = () => (cachedSystemCAs ??= [...new Set([...getCACertificates("default"), ...getCACertificates("system")])]);

/** For an https base URL: verify the certificate against its host name, with the system's CAs plus `ca_file`. */
const tlsFor = (profile: ApiProfile): TlsOptions | undefined =>
  profile.baseUrl.protocol !== "https:"
    ? undefined
    : {
        host: profile.baseUrl.hostname.replace(/^\[(.*)\]$/, "$1"),
        ca: profile.ca === undefined ? systemCAs() : [...systemCAs(), profile.ca],
      };

export const makeApi = (options: ApiOptions): Api => {
  /** Profiles that leaked a Credential or Access token: blocked until the MCP server restarts. */
  const blocked = new Set<string>();

  const blockedError = (name: string) =>
    new ToolError({
      message: `API profile '${name}' is blocked after a leaked Credential or Access token, until the MCP server restarts.`,
    });

  const profileOf = (name: string): Effect.Effect<ApiProfile, ToolError> =>
    Effect.suspend(() => {
      if (options.profiles.sectionError !== undefined) return Effect.fail(new ToolError({ message: options.profiles.sectionError }));
      const entry = options.profiles.byName.get(name);
      if (!entry) {
        return Effect.fail(new ToolError({ message: `API profile '${name}' is not in the config file. Nothing was sent.` }));
      }
      if (entry._tag === "Bad") return Effect.fail(new ToolError({ message: entry.message }));
      if (blocked.has(name)) return Effect.fail(blockedError(name));
      return Effect.succeed(entry.profile);
    });

  /** Withhold a result that contains any form of a secret, and block the profile. */
  const leaked = (secrets: ReadonlyArray<string>, texts: ReadonlyArray<readonly [string, boolean]>) =>
    secrets.some((secret) => texts.some(([text, truncated]) => containsSecret(text, secret, truncated)));

  const withhold = (profile: ApiProfile) =>
    Effect.suspend(() => {
      blocked.add(profile.name);
      return Effect.fail(
        new ToolError({
          message: `${WITHHELD_MESSAGE} API profile '${profile.name}' is now blocked until the MCP server restarts; the Connection to '${profile.host}' stays open.`,
        }),
      );
    });

  /** A body and its `Content-Type`, sent only by `api_write`. */
  interface Payload {
    readonly body: string;
    readonly contentType: string;
  }

  const call = (name: string, method: string, path: string, payload?: Payload) =>
    Effect.gen(function* () {
      const profile = yield* profileOf(name);
      const { baseUrl } = profile;
      const checked = checkPath(baseUrl, profile.denyPaths, path);
      if (!checked.ok) return yield* new ToolError({ message: `${checked.reason} Nothing was sent.` });
      const socketPath = yield* options.connections.forward(profile.host, profile.name, {
        host: baseUrl.hostname,
        port: portOf(baseUrl),
      });
      const credential = yield* readEntry(options.credentials, profile.auth.entry, options.readTimeoutMs).pipe(
        Effect.mapError((why) => new ToolError({ message: `${why} Nothing was sent.` })),
      );
      const { headers, secrets } = authorize(profile.auth, credential);
      const tls = tlsFor(profile);
      const sent = yield* Effect.result(
        sendHttp({
          socketPath,
          method,
          path: requestPath(baseUrl, checked.path),
          headers: { Host: baseUrl.host, ...(payload && { "Content-Type": payload.contentType }), ...headers },
          ...(payload && { body: payload.body }),
          timeoutMs: options.requestTimeoutMs,
          ...(tls && { tls }),
        }),
      );
      if (sent._tag === "Failure") {
        const error: HttpError = sent.failure;
        if (leaked(secrets, [[error.message, false]])) return yield* withhold(profile);
        const failure = !options.connections.isOpen(profile.host)
          ? `The Connection to '${profile.host}' vanished; the request to API profile '${name}' may not have been sent, and ssh did not log in again. Call ssh_connect to open a new Connection.`
          : error.timedOut
            ? `The request to API profile '${name}' timed out after ${options.requestTimeoutMs / 1000} s.`
            : `The request to API profile '${name}' failed: ${error.message}`;
        return yield* new ToolError({
          message: method === "GET" ? failure : `${failure.replace(/\.?$/, ".")} ${MAY_HAVE_APPLIED}`,
        });
      }
      const response = sent.success;
      const body = response.body.toString("utf8");
      const output = cutForAgent(body, response.truncated);
      const statusLine = `HTTP ${response.status}${response.statusText === "" ? "" : ` ${response.statusText}`}`;
      if (leaked(secrets, [[body, response.truncated], [output.shown, output.cut], [statusLine, false]])) {
        return yield* withhold(profile);
      }
      if (isBinary(response)) {
        return yield* new ToolError({
          message: `${statusLine}: the response of API profile '${name}' is binary; only text is returned. Use ssh_get to download files.`,
        });
      }
      return { text: `${statusLine}\n${output.text}`, isError: response.status >= 400 };
    });

  return {
    get: (profile, path) => call(profile, "GET", path),
    write: ({ profile, method, path, body, contentType }) =>
      body === undefined && contentType !== undefined
        ? Effect.fail(new ToolError({ message: "content_type is set but there is no body. Nothing was sent." }))
        : contentType !== undefined && /[^\x20-\x7e]/.test(contentType)
          ? Effect.fail(new ToolError({ message: "content_type must hold only printable ASCII characters. Nothing was sent." }))
          : call(profile, method, path, body === undefined ? undefined : { body, contentType: contentType ?? "application/json" }),
  };
};
