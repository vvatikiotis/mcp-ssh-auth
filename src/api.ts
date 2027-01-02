/**
 * API calls (ADR 0003): the MCP server sends the request itself, through an SSH forward on the Host's Connection,
 * with the Credential of the API profile, or an Access token obtained with it (`client_credentials`). A result that
 * carries either is withheld, and the profile blocked.
 */
import { getCACertificates } from "node:tls";
import { Clock, Effect, type FileSystem, Redacted, type Result } from "effect";
import type { SecureRandom } from "effect/crypto";
import { checkPath } from "./api-path.ts";
import type { ApiAuth, ApiProfile, ApiProfiles } from "./api-profiles.ts";
import type { Connections } from "./connections.ts";
import { ToolError, type ToolResult } from "./tool-result.ts";
import { type CredentialsOptions, readEntry } from "./credentials.ts";
import { HttpError, type HttpResponse, sendHttp, type TlsOptions } from "./http-client.ts";
import { cutCharacterLength, cutForAgent } from "./output.ts";
import { mustWithhold, mustWithholdBytes, WITHHELD_MESSAGE } from "./withheld.ts";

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
  readonly get: (profile: string, path: string) => Effect.Effect<ToolResult, ToolError, FileSystem.FileSystem | SecureRandom.SecureRandom>;
  /** `api_write`: `method path` on the profile, with an optional text body. */
  readonly write: (request: ApiWrite) => Effect.Effect<ToolResult, ToolError, FileSystem.FileSystem | SecureRandom.SecureRandom>;
}

/** The methods of `api_write`. */
export const WRITE_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;
export type WriteMethod = (typeof WRITE_METHODS)[number];

export interface ApiWrite {
  readonly profile: string;
  readonly method: WriteMethod;
  readonly path: string;
  readonly body?: string;
  /** The body's `Content-Type` (printable ASCII, and only with a body); `application/json` when a body has none. */
  readonly contentType?: string;
}

/** What one call sends to prove itself, and every form of its Credential that must never reach the agent. */
interface Authorization {
  readonly headers: Readonly<Record<string, string>>;
  readonly forms: ReadonlyArray<Redacted.Redacted<string>>;
}

/** `base64(user:password)`, the form `Authorization: Basic` sends. */
const basicForm = (user: string, password: Redacted.Redacted<string>) =>
  Redacted.make(Buffer.from(`${user}:${Redacted.value(password)}`, "utf8").toString("base64"));

/** `application/x-www-form-urlencoded` encoding of one value, as RFC 6749 section 2.3.1 asks for the client id and the client secret. */
const formEncode = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);

const formEncoded = (clientSecret: Redacted.Redacted<string>) => Redacted.make(formEncode(Redacted.value(clientSecret)));

/** `client_secret_basic`: `base64(urlencode(client_id):urlencode(client secret))`. */
const clientSecretBasic = (clientId: string, clientSecret: Redacted.Redacted<string>) =>
  basicForm(formEncode(clientId), formEncoded(clientSecret));

const isBlank = (form: Redacted.Redacted<string>) => Redacted.value(form).trim() === "";

const withAndWithoutSpaceAround = (credential: Redacted.Redacted<string>) => {
  const trimmed = Redacted.make(Redacted.value(credential).trim());
  return Redacted.value(trimmed) === Redacted.value(credential) ? [credential] : [credential, trimmed];
};

/** The Authorization of a profile whose Credential is sent as it is (every type but `client_credentials`). */
const authorize = (auth: Exclude<ApiAuth, { type: "client_credentials" }>, credential: Redacted.Redacted<string>): Authorization => {
  switch (auth.type) {
    case "bearer":
      return { headers: { Authorization: `Bearer ${Redacted.value(credential)}` }, forms: withAndWithoutSpaceAround(credential) };
    case "header":
      return { headers: { [auth.name]: Redacted.value(credential) }, forms: withAndWithoutSpaceAround(credential) };
    case "basic": {
      const encoded = basicForm(auth.user, credential);
      return { headers: { Authorization: `Basic ${Redacted.value(encoded)}` }, forms: [...withAndWithoutSpaceAround(credential), encoded] };
    }
  }
};

/** Whether an HTTP header can carry `value`: outside ASCII, a client and a server may each use another encoding. */
const fitsHeader = (value: string) => /^[\t\x20-\x7e]*$/.test(value);

/** An Access token in MCP server memory, and when it expires (epoch ms; unset: only a 401 ends it). */
interface HeldToken {
  readonly token: Redacted.Redacted<string>;
  readonly expiresAt?: number;
}

/** The JSON in `text`, or undefined when it is not JSON. */
const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const isJsonObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const TOKEN_NAMES = [
  { name: "access_token", withArticle: "an access_token" },
  { name: "refresh_token", withArticle: "a refresh_token" },
  { name: "id_token", withArticle: "an id_token" },
] as const;

const tokensNamedIn = (text: string): ReadonlyArray<string> =>
  (text.match(/access_token|refresh_token|(?<!val)id_token/giu) ?? []).map((name) => name.toLowerCase());

const readUnicodeEscapes = (text: string) =>
  text.replace(/\\u([0-9a-f]{4})/giu, (_, digits: string) => String.fromCharCode(Number.parseInt(digits, 16)));

const stringsIn = (value: unknown): ReadonlyArray<string> =>
  typeof value === "string" ? [value] : isJsonObject(value) ? Object.values(value).flatMap(stringsIn) : [];

interface TokenFailure {
  readonly tokens: ReadonlyArray<Redacted.Redacted<string>>;
  readonly namesRead: number;
  readonly errorFields: string;
}

const readTokenFailure = (body: string): TokenFailure => {
  const tokens: Array<Redacted.Redacted<string>> = [];
  let namesRead = 0;
  try {
    const parsed: unknown = JSON.parse(body, (name, value: unknown) => {
      const named = tokensNamedIn(name).length;
      namesRead += named;
      if (named > 0) tokens.push(...stringsIn(value).map((token) => Redacted.make(token)));
      return value;
    });
    const fields = isJsonObject(parsed) ? parsed : {};
    const shown = ["error", "error_description", "error_uri"].filter((name) => typeof fields[name] === "string");
    return { tokens, namesRead, errorFields: shown.length === 0 ? "" : JSON.stringify(fields, shown) };
  } catch {
    return { tokens: [], namesRead: 0, errorFields: "" };
  }
};

/** The `expires_in` of a token response, in seconds, if it is a positive number. */
const expiresIn = (value: unknown): number | undefined => {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

const CONNECT_AGAIN = "Call ssh_connect to open a new Connection.";

/**
 * Added to every failure of an `api_write` request that may have reached the API. An aborted call gets no result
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
  const body = response.truncated ? response.body.subarray(cutCharacterLength(response.body)) : response.body;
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

/** Added to a certificate error when no trusted CA signed the certificate: what the Operator can change. */
const UNTRUSTED_ISSUER_ADVICE = "Trust the CA in the system store, or set ca_file in the profile.";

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
      cause: undefined,
    });

  const profileOf = (name: string): Effect.Effect<ApiProfile, ToolError> =>
    Effect.suspend(() => {
      if (options.profiles.sectionError !== undefined) {
        return Effect.fail(new ToolError({ message: options.profiles.sectionError, cause: undefined }));
      }
      const entry = options.profiles.byName.get(name);
      if (!entry) {
        const names = [...options.profiles.byName.keys()];
        const known = names.length === 0 ? "it has no API profiles" : `its API profiles: ${names.join(", ")}`;
        return Effect.fail(
          new ToolError({ message: `API profile '${name}' is not in the config file (${known}). Nothing was sent.`, cause: undefined }),
        );
      }
      if (entry._tag === "Bad") return Effect.fail(new ToolError({ message: entry.message, cause: undefined }));
      if (blocked.has(name)) return Effect.fail(blockedError(name));
      return Effect.succeed(entry.profile);
    });

  /** Whether any of `printed`, bytes or the text for the agent (each with whether it lost its beginning), carries one of `forms`. */
  const leaked = (forms: ReadonlyArray<Redacted.Redacted<string>>, printed: ReadonlyArray<readonly [Buffer | string, boolean]>) =>
    forms.some(
      (form) =>
        !isBlank(form) &&
        printed.some(([one, truncated]) => (typeof one === "string" ? mustWithhold(one, form, truncated) : mustWithholdBytes(one, form, truncated))),
    );

  const withhold = (profile: ApiProfile) =>
    Effect.suspend(() => {
      blocked.add(profile.name);
      tokens.delete(profile.name);
      return Effect.fail(
        new ToolError({
          message: `${WITHHELD_MESSAGE} API profile '${profile.name}' is now blocked until the MCP server restarts; the Connection to '${profile.host}' stays open.`,
          cause: undefined,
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
    Effect.gen(function* () {
      const vanished = yield* options.connections.vanishedAfterRequest(profile.host);
      if (vanished && !error.timedOut) {
        const sent = error.mayHaveBeenSent ? "may not have been sent" : "was not sent";
        return `The Connection to '${profile.host}' vanished; ${what} to API profile '${profile.name}' ${sent}, and ssh did not log in again. ${CONNECT_AGAIN}`;
      }
      const to = `${capitalize(what)} to API profile '${profile.name}' (${profile.baseUrlAsWritten}, as seen from '${profile.host}')`;
      if (error.timedOut) {
        const timedOut = `${to} timed out after ${options.requestTimeoutMs / 1000} s`;
        return vanished ? `${timedOut}, and the Connection to '${profile.host}' vanished. ssh did not log in again. ${CONNECT_AGAIN}` : `${timedOut}.`;
      }
      return error.untrustedIssuer ? `${to} failed: ${error.message}. ${UNTRUSTED_ISSUER_ADVICE}` : `${to} failed: ${error.message}`;
    });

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

  /**
   * The status line, body text and cut output of a response, and whether any of them leaks one of `forms`. Node gives
   * the status text as Latin-1.
   */
  const readResponse = (response: HttpResponse, forms: ReadonlyArray<Redacted.Redacted<string>>) => {
    const output = cutForAgent(response.body.toString("utf8"), response.truncated);
    const statusLine = `HTTP ${response.status}${response.statusText === "" ? "" : ` ${response.statusText}`}`;
    const leaks = leaked(forms, [
      [response.body, response.truncated],
      [output.shown, output.cut],
      [Buffer.from(statusLine, "latin1"), false],
    ]);
    return { statusLine, output, leaks };
  };

  const failureWithToken = (response: HttpResponse, forms: ReadonlyArray<Redacted.Redacted<string>>): string | undefined => {
    const body = response.body.toString("utf8");
    const named = [...tokensNamedIn(response.statusText), ...tokensNamedIn(readUnicodeEscapes(body))];
    const first = TOKEN_NAMES.find(({ name }) => named.includes(name));
    if (first === undefined) return undefined;
    const { tokens, namesRead, errorFields } = readTokenFailure(body);
    const { statusLine, output, leaks } = readResponse({ ...response, body: Buffer.from(errorFields), truncated: false }, [...forms, ...tokens]);
    const shown = leaks || named.length > namesRead ? `HTTP ${response.status}` : `${statusLine}${errorFields === "" ? "" : `\n${output.text}`}`;
    return `${shown}\nThe rest of its response is not shown: it names ${first.withArticle}.`;
  };

  const tokenRequestFailed = (profile: ApiProfile, response: HttpResponse, forms: ReadonlyArray<Redacted.Redacted<string>>) =>
    Effect.gen(function* () {
      const { statusLine, output, leaks } = readResponse(response, forms);
      if (leaks) return yield* withhold(profile);
      const shown = failureWithToken(response, forms) ?? `${statusLine}${isBinary(response) ? "" : `\n${output.text}`}`;
      return yield* new ToolError({ message: `The token request to API profile '${profile.name}' failed: ${shown}`, cause: undefined });
    });

  /**
   * Trade the client secret for an Access token at the profile's `token_path` (`client_secret_basic`). The token is
   * added to `forms` and held for later calls; a successful token response never reaches the agent.
   */
  const fetchToken = (
    profile: ApiProfile,
    auth: Extract<ApiAuth, { type: "client_credentials" }>,
    socketPath: string,
    clientSecret: Redacted.Redacted<string>,
    forms: Array<Redacted.Redacted<string>>,
  ) =>
    Effect.gen(function* () {
      tokens.delete(profile.name);
      const sentAt = yield* Clock.currentTimeMillis;
      const sent = yield* Effect.result(
        send(profile, socketPath, {
          method: "POST",
          path: auth.tokenPath,
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
            Authorization: `Basic ${Redacted.value(clientSecretBasic(auth.clientId, clientSecret))}`,
          },
          body: "grant_type=client_credentials",
        }),
      );
      if (sent._tag === "Failure") {
        if (leaked(forms, [[sent.failure.message, false]])) return yield* withhold(profile);
        return yield* new ToolError({ message: yield* failureText(profile, "the token request", sent.failure), cause: sent.failure });
      }
      const response = sent.success;
      if (response.status < 200 || response.status > 299) return yield* tokenRequestFailed(profile, response, forms);
      const parsed = parseJson(response.body.toString("utf8"));
      const fields: Record<string, unknown> = isJsonObject(parsed) ? parsed : {};
      const token = fields.access_token;
      const unusable = (why: string) =>
        new ToolError({
          message: `The token endpoint of API profile '${profile.name}' answered HTTP ${response.status} ${why}; its response is not shown.`,
          cause: undefined,
        });
      if (typeof token !== "string" || token === "" || /[^\x21-\x7e]/.test(token)) {
        return yield* unusable("without a usable access_token");
      }
      if (fields.token_type !== undefined && (typeof fields.token_type !== "string" || fields.token_type.toLowerCase() !== "bearer")) {
        return yield* unusable("with a token_type other than Bearer");
      }
      const accessToken = Redacted.make(token);
      forms.push(accessToken);
      const seconds = expiresIn(fields.expires_in);
      tokens.set(profile.name, {
        token: accessToken,
        ...(seconds !== undefined && { expiresAt: sentAt + seconds * 1000 }),
      });
      return accessToken;
    });

  /** The request of one call, sent with the headers that prove it. */
  type SendRequest = (headers: Readonly<Record<string, string>>) => Effect.Effect<HttpResponse, HttpError>;

  /**
   * Send `request` with the profile's Access token: the held one while it is valid, else a new one; a 401 to the held
   * one renews it once. Adds the client secret's forms and every token used to `forms`.
   */
  const sendWithToken = (
    profile: ApiProfile,
    auth: Extract<ApiAuth, { type: "client_credentials" }>,
    socketPath: string,
    credential: Redacted.Redacted<string>,
    forms: Array<Redacted.Redacted<string>>,
    request: SendRequest,
  ) =>
    Effect.gen(function* () {
      forms.push(...withAndWithoutSpaceAround(credential), clientSecretBasic(auth.clientId, credential));
      if (!isBlank(credential)) forms.push(formEncoded(credential));
      const held = tokens.get(profile.name);
      const now = yield* Clock.currentTimeMillis;
      const valid = held !== undefined && (held.expiresAt === undefined || now < held.expiresAt) ? held : undefined;
      if (valid) forms.push(valid.token);
      const token = valid ? valid.token : yield* fetchToken(profile, auth, socketPath, credential, forms);
      const sent = yield* Effect.result(request({ Authorization: `Bearer ${Redacted.value(token)}` }));
      if (valid && sent._tag === "Success" && sent.success.status === 401) {
        const renewed = yield* fetchToken(profile, auth, socketPath, credential, forms);
        return yield* Effect.result(request({ Authorization: `Bearer ${Redacted.value(renewed)}` }));
      }
      return sent;
    });

  /** Send `request` with the Credential as the profile's type sends it. Adds its forms to `forms`. */
  const sendWithCredential = (
    profile: ApiProfile,
    auth: Exclude<ApiAuth, { type: "client_credentials" }>,
    credential: Redacted.Redacted<string>,
    forms: Array<Redacted.Redacted<string>>,
    request: SendRequest,
  ) =>
    Effect.gen(function* () {
      const authorization = authorize(auth, credential);
      forms.push(...authorization.forms);
      if (!Object.values(authorization.headers).every(fitsHeader)) {
        return yield* new ToolError({
          message: `The Credential of API profile '${profile.name}' holds a character that an HTTP header cannot carry, so it cannot be sent. Nothing was sent. The Operator checks the first line of pass entry ${auth.entry}.`,
          cause: undefined,
        });
      }
      return yield* Effect.result(request(authorization.headers));
    });

  /** The tool result of a sent request, withheld when it carries one of `forms`. */
  const resultOf = (
    profile: ApiProfile,
    method: string,
    forms: ReadonlyArray<Redacted.Redacted<string>>,
    sent: Result.Result<HttpResponse, HttpError>,
  ) =>
    Effect.gen(function* () {
      if (sent._tag === "Failure") {
        if (leaked(forms, [[sent.failure.message, false]])) return yield* withhold(profile);
        const failure = yield* failureText(profile, "the request", sent.failure);
        return yield* new ToolError({
          message: method === "GET" || !sent.failure.mayHaveBeenSent ? failure : `${failure.replace(/\.?$/, ".")} ${MAY_HAVE_APPLIED}`,
          cause: sent.failure,
        });
      }
      const response = sent.success;
      const { statusLine, output, leaks } = readResponse(response, forms);
      if (leaks) return yield* withhold(profile);
      if (isBinary(response)) {
        return yield* new ToolError({
          message: `${statusLine}: the response of API profile '${profile.name}' is binary; only text is returned. Use ssh_get to download files.`,
          cause: undefined,
        });
      }
      return { text: `${statusLine}\n${output.text}`, isError: response.status >= 400 };
    });

  const call = (name: string, method: string, path: string, payload?: Payload) =>
    Effect.gen(function* () {
      const profile = yield* profileOf(name);
      const { baseUrl, auth } = profile;
      const checked = checkPath(profile, path);
      if (!checked.ok) return yield* new ToolError({ message: `${checked.reason} Nothing was sent.`, cause: undefined });
      const socketPath = yield* options.connections.forward(profile.host, profile.name, {
        host: baseUrl.hostname,
        port: portOf(baseUrl),
      });
      const credential = yield* readEntry(options.credentials, auth.entry, options.readTimeoutMs).pipe(
        Effect.mapError((e) => new ToolError({ message: `${e.message} Nothing was sent.`, cause: e })),
      );
      const request: SendRequest = (headers) =>
        send(profile, socketPath, {
          method,
          path: checked.path,
          headers: { ...(payload && { "Content-Type": payload.contentType }), ...headers },
          ...(payload && { body: payload.body }),
        });

      /** Every form of a Credential or Access token used in this call so far. */
      const forms: Array<Redacted.Redacted<string>> = [];
      const sent =
        auth.type === "client_credentials"
          ? yield* sendWithToken(profile, auth, socketPath, credential, forms, request)
          : yield* sendWithCredential(profile, auth, credential, forms, request);
      return yield* resultOf(profile, method, forms, sent);
    });

  return {
    get: (profile, path) => call(profile, "GET", path),
    // The tool's arguments Schema already refused a content_type without a body, or one that is not printable ASCII.
    write: ({ profile, method, path, body, contentType }) =>
      call(profile, method, path, body === undefined ? undefined : { body, contentType: contentType ?? "application/json" }),
  };
};
