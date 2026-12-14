/**
 * API calls (ADR 0003): the MCP server sends the request itself, through an SSH forward on the Host's Connection,
 * with the Credential of the API profile, or an Access token obtained with it (`client_credentials`). A result that
 * carries either is withheld, and the profile blocked.
 */
import { validateHeaderValue } from "node:http";
import { getCACertificates } from "node:tls";
import { Effect, Redacted, type Result } from "effect";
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

const basicForm = (user: string, password: string) => Buffer.from(`${user}:${password}`, "utf8").toString("base64");

/** `application/x-www-form-urlencoded` encoding of one value, as RFC 6749 section 2.3.1 asks for the client id and secret. */
const formEncode = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);

/** The Authorization of a profile whose Credential is sent as it is (every type but `client_credentials`). */
const authorize = (auth: Exclude<ApiAuth, { type: "client_credentials" }>, credential: string): Authorization => {
  switch (auth.type) {
    case "bearer":
      return { headers: { Authorization: `Bearer ${credential}` }, secrets: [credential] };
    case "header":
      return { headers: { [auth.name]: credential }, secrets: [credential] };
    case "basic": {
      const encoded = basicForm(auth.user, credential);
      return { headers: { Authorization: `Basic ${encoded}` }, secrets: [credential, encoded] };
    }
  }
};

/** Whether Node's HTTP client can send `value` as a header value; it throws on characters such as control characters. */
const fitsHeader = (value: string) => {
  try {
    validateHeaderValue("x", value);
    return true;
  } catch {
    return false;
  }
};

/** An Access token in MCP server memory, and when it expires (epoch ms; unset: only a 401 ends it). */
interface HeldToken {
  readonly token: Redacted.Redacted<string>;
  readonly expiresAt?: number;
}

/** The `expires_in` of a token response, in seconds, if it is a positive number. */
const expiresIn = (value: unknown): number | undefined => {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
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

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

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
  /** The Access token of each `client_credentials` profile, held in memory only. */
  const tokens = new Map<string, HeldToken>();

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
      tokens.delete(profile.name);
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

  /** The failure text of a request that got no whole response; `what` names it ("the request", "the token request"). */
  const failureText = (profile: ApiProfile, what: string, error: HttpError) =>
    !options.connections.isOpen(profile.host)
      ? `The Connection to '${profile.host}' vanished; ${what} to API profile '${profile.name}' may not have been sent, and ssh did not log in again. Call ssh_connect to open a new Connection.`
      : error.timedOut
        ? `${capitalize(what)} to API profile '${profile.name}' timed out after ${options.requestTimeoutMs / 1000} s.`
        : `${capitalize(what)} to API profile '${profile.name}' failed: ${error.message}`;

  /** Send one request through the forward, to `path` on the profile's `base_url`. */
  const send = (
    profile: ApiProfile,
    socketPath: string,
    request: { method: string; path: string; headers: Readonly<Record<string, string>>; body?: string },
  ) => {
    const tls = tlsFor(profile);
    return sendHttp({
      socketPath,
      method: request.method,
      path: requestPath(profile.baseUrl, request.path),
      headers: { Host: profile.baseUrl.host, ...request.headers },
      ...(request.body !== undefined && { body: request.body }),
      timeoutMs: options.requestTimeoutMs,
      ...(tls && { tls }),
    });
  };

  /** The status line, body text and cut output of a response, and whether any of them leaks one of `secrets`. */
  const readResponse = (response: HttpResponse, secrets: ReadonlyArray<string>) => {
    const body = response.body.toString("utf8");
    const output = cutForAgent(body, response.truncated);
    const statusLine = `HTTP ${response.status}${response.statusText === "" ? "" : ` ${response.statusText}`}`;
    const leaks = leaked(secrets, [[body, response.truncated], [output.shown, output.cut], [statusLine, false]]);
    return { statusLine, output, leaks };
  };

  /**
   * Trade the client secret for an Access token at the profile's `token_path` (`client_secret_basic`). The token is
   * added to `secrets` and held for later calls; a successful token response never reaches the agent.
   */
  const fetchToken = (
    profile: ApiProfile,
    auth: Extract<ApiAuth, { type: "client_credentials" }>,
    socketPath: string,
    secret: string,
    secrets: string[],
  ) =>
    Effect.gen(function* () {
      tokens.delete(profile.name);
      const sentAt = Date.now();
      const sent = yield* Effect.result(
        send(profile, socketPath, {
          method: "POST",
          path: auth.tokenPath,
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
            Authorization: `Basic ${basicForm(formEncode(auth.clientId), formEncode(secret))}`,
          },
          body: "grant_type=client_credentials",
        }),
      );
      if (sent._tag === "Failure") {
        if (leaked(secrets, [[sent.failure.message, false]])) return yield* withhold(profile);
        return yield* new ToolError({ message: failureText(profile, "the token request", sent.failure) });
      }
      const response = sent.success;
      if (response.status < 200 || response.status > 299) {
        const { statusLine, output, leaks } = readResponse(response, secrets);
        if (leaks) return yield* withhold(profile);
        const shown = isBinary(response) ? "" : `\n${output.text}`;
        return yield* new ToolError({ message: `The token request to API profile '${profile.name}' failed: ${statusLine}${shown}` });
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(response.body.toString("utf8"));
      } catch {
        parsed = undefined;
      }
      const fields = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
      const token = fields.access_token;
      const unusable = (why: string) =>
        new ToolError({
          message: `The token endpoint of API profile '${profile.name}' answered HTTP ${response.status} ${why}; its response is not shown.`,
        });
      if (typeof token !== "string" || token === "" || /[^\x21-\x7e]/.test(token)) {
        return yield* unusable("without a usable access_token");
      }
      if (fields.token_type !== undefined && (typeof fields.token_type !== "string" || fields.token_type.toLowerCase() !== "bearer")) {
        return yield* unusable("with a token_type other than Bearer");
      }
      secrets.push(token);
      const seconds = expiresIn(fields.expires_in);
      tokens.set(profile.name, {
        token: Redacted.make(token),
        ...(seconds !== undefined && { expiresAt: sentAt + seconds * 1000 }),
      });
      return token;
    });

  const call = (name: string, method: string, path: string, payload?: Payload) =>
    Effect.gen(function* () {
      const profile = yield* profileOf(name);
      const { baseUrl, auth } = profile;
      const checked = checkPath(baseUrl, profile.denyPaths, path);
      if (!checked.ok) return yield* new ToolError({ message: `${checked.reason} Nothing was sent.` });
      const socketPath = yield* options.connections.forward(profile.host, profile.name, {
        host: baseUrl.hostname,
        port: portOf(baseUrl),
      });
      const credential = yield* readEntry(options.credentials, auth.entry, options.readTimeoutMs).pipe(
        Effect.mapError((why) => new ToolError({ message: `${why} Nothing was sent.` })),
      );
      const request = (headers: Readonly<Record<string, string>>) =>
        send(profile, socketPath, {
          method,
          path: checked.path,
          headers: { ...(payload && { "Content-Type": payload.contentType }), ...headers },
          ...(payload && { body: payload.body }),
        });

      /** Every form of a Credential or Access token used in this call so far. */
      const secrets: string[] = [];
      let sent: Result.Result<HttpResponse, HttpError>;
      if (auth.type === "client_credentials") {
        secrets.push(credential, basicForm(formEncode(auth.clientId), formEncode(credential)));
        const held = tokens.get(name);
        const valid = held !== undefined && (held.expiresAt === undefined || Date.now() < held.expiresAt) ? held : undefined;
        if (valid) secrets.push(Redacted.value(valid.token));
        const token = valid ? Redacted.value(valid.token) : yield* fetchToken(profile, auth, socketPath, credential, secrets);
        sent = yield* Effect.result(request({ Authorization: `Bearer ${token}` }));
        if (valid && sent._tag === "Success" && sent.success.status === 401) {
          const renewed = yield* fetchToken(profile, auth, socketPath, credential, secrets);
          sent = yield* Effect.result(request({ Authorization: `Bearer ${renewed}` }));
        }
      } else {
        const authorization = authorize(auth, credential);
        secrets.push(...authorization.secrets);
        if (!Object.values(authorization.headers).every(fitsHeader)) {
          return yield* new ToolError({
            message: `The Credential of API profile '${name}' holds a character that an HTTP header cannot carry, so it cannot be sent. Nothing was sent.`,
          });
        }
        sent = yield* Effect.result(request(authorization.headers));
      }
      if (sent._tag === "Failure") {
        if (leaked(secrets, [[sent.failure.message, false]])) return yield* withhold(profile);
        const failure = failureText(profile, "the request", sent.failure);
        return yield* new ToolError({
          message: method === "GET" ? failure : `${failure.replace(/\.?$/, ".")} ${MAY_HAVE_APPLIED}`,
        });
      }
      const response = sent.success;
      const { statusLine, output, leaks } = readResponse(response, secrets);
      if (leaks) return yield* withhold(profile);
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
