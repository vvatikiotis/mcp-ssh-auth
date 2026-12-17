/**
 * The MCP server's HTTP client for API calls (ADR 0003): one request over the local Unix socket of an SSH forward,
 * in plain HTTP or in TLS. It follows no redirects, sends only the headers it is given, and keeps at most the last
 * KEPT_OUTPUT_BYTES of the response body. TLS always verifies the certificate: the request, and so its headers, are
 * sent only after the certificate is verified.
 */
import { type ClientRequest, type IncomingMessage, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Data, Effect } from "effect";
import { KEPT_OUTPUT_BYTES } from "./run-process.ts";
import { TailBuffer } from "./tail-buffer.ts";

export interface HttpRequest {
  /** The forward's local Unix socket. */
  readonly socketPath: string;
  readonly method: string;
  /** The request target: path and query string. */
  readonly path: string;
  /** Every header sent; nothing else is added but what HTTP/1.1 needs (`Connection`, and the body's length). */
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs: number;
  /** Set for https: the TLS connection to make over the socket. */
  readonly tls?: TlsOptions;
}

export interface TlsOptions {
  /** The host name the certificate must match; also the SNI value, unless it is an IP address. */
  readonly host: string;
  /** The CA certificates trusted, in PEM. */
  readonly ca: ReadonlyArray<string>;
}

export interface HttpResponse {
  readonly status: number;
  readonly statusText: string;
  readonly contentType: string | undefined;
  /** The last KEPT_OUTPUT_BYTES of the body. */
  readonly body: Buffer;
  /** True if `body` lost its beginning. */
  readonly truncated: boolean;
}

/**
 * The request did not get a whole response. `timedOut`: it took longer than `timeoutMs`. `untrustedIssuer`: the
 * certificate failed verification because no trusted CA signed it; `message` is then OpenSSL's reason without the hint
 * Node adds after it.
 */
export class HttpError extends Data.TaggedError("HttpError")<{
  readonly message: string;
  readonly timedOut: boolean;
  readonly untrustedIssuer: boolean;
  readonly cause: unknown;
}> {}

/** OpenSSL's verification errors for a certificate that no trusted CA signed. */
const UNTRUSTED_ISSUER_CODES: ReadonlySet<string> = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
]);

/** Whether a request error is one of UNTRUSTED_ISSUER_CODES. */
const isUntrustedIssuer = (e: Error) => "code" in e && typeof e.code === "string" && UNTRUSTED_ISSUER_CODES.has(e.code);

/** Send one request; interrupting the Effect (the tool call was aborted) cancels it. */
export const sendHttp = (req: HttpRequest): Effect.Effect<HttpResponse, HttpError> =>
  Effect.callback<HttpResponse, HttpError>((resume) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const settle = (effect: Effect.Effect<HttpResponse, HttpError>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resume(effect);
    };
    const fail = (
      message: string,
      { timedOut, untrustedIssuer, cause }: { readonly timedOut: boolean; readonly untrustedIssuer: boolean; readonly cause: unknown },
    ) => settle(Effect.fail(new HttpError({ message, timedOut, untrustedIssuer, cause })));
    const options = {
      socketPath: req.socketPath,
      method: req.method,
      path: req.path,
      headers: req.headers,
      agent: false,
      setHost: false,
    } as const;
    const onResponse = (res: IncomingMessage) => {
      const body = new TailBuffer(KEPT_OUTPUT_BYTES);
      res.on("data", (chunk: Buffer) => body.push(chunk));
      res.on("error", (e) => fail(e.message, { timedOut: false, untrustedIssuer: false, cause: e }));
      res.on("aborted", () =>
        fail("the connection closed before the whole response arrived", { timedOut: false, untrustedIssuer: false, cause: undefined }),
      );
      res.on("end", () =>
        settle(
          Effect.succeed({
            status: res.statusCode ?? 0,
            statusText: res.statusMessage ?? "",
            contentType: res.headers["content-type"],
            body: body.bytes(),
            truncated: body.truncated,
          }),
        ),
      );
    };
    const tls = req.tls;
    let client: ClientRequest;
    try {
      client = tls
        ? httpsRequest(
            {
              ...options,
              host: tls.host,
              ...(isIP(tls.host) === 0 && { servername: tls.host }),
              ca: [...tls.ca],
              rejectUnauthorized: true,
            },
            onResponse,
          )
        : httpRequest(options, onResponse);
    } catch (e) {
      // Node checks the headers when the request is made, and throws; its message names the header, not the value.
      fail(e instanceof Error ? e.message : String(e), { timedOut: false, untrustedIssuer: false, cause: e });
      return;
    }
    timer = setTimeout(() => {
      fail(`no complete response within ${req.timeoutMs / 1000} s`, { timedOut: true, untrustedIssuer: false, cause: undefined });
      client.destroy();
    }, req.timeoutMs);
    client.on("error", (e) => {
      if (isUntrustedIssuer(e)) fail(e.message.split(";")[0] ?? e.message, { timedOut: false, untrustedIssuer: true, cause: e });
      else fail(e.message, { timedOut: false, untrustedIssuer: false, cause: e });
    });
    client.end(req.body);
    return Effect.sync(() => {
      settled = true;
      clearTimeout(timer);
      client.destroy();
    });
  });
