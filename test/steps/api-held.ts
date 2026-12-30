/**
 * What the steps on a request that fails, times out or is aborted share: an MCP server on a test clock with an API profile
 * for each kind of base URL and authentication, and calls whose last request the API holds.
 *
 * `http` and `https` send the Credential as it is; `http-token` and `https-token` are `client_credentials` profiles, whose
 * API is its own token endpoint. The clock moves only when a step moves it, so a limit of 15 s takes no time.
 */
import type { ServerResponse } from "node:http";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Effect } from "effect";
import type { TestClock } from "effect/testing";
import { expect } from "vitest";
import type { SeenRequest, TestApi } from "../api-server.ts";
import { elapse, type FixtureOptions, testClock, textOf } from "../fixture.ts";
import { type ApiWorld, BEARER, CLIENT_CREDENTIALS, issueTokens, onExampleHost2, startApi, TOKEN_PATH } from "./api-calls.ts";
import { withFiles } from "./api-https.ts";
import { type ApiTool, apiArguments, connectExampleHost2 } from "./config.ts";
import { HOST } from "./connect-hosts.ts";
import { httpsApi, testApi } from "./servers.ts";
import { killMasters } from "./tools-control-socket.ts";

/** An API profile, and the API behind it. */
export interface Target {
  readonly profile: string;
  readonly url: string;
  readonly api: TestApi;
}

/** The world of the steps on a request that fails, times out or is aborted. */
export interface HeldWorld extends ApiWorld {
  clock: TestClock.TestClock;
  targets: Readonly<Record<"http" | "https" | "http-token" | "https-token", Target>>;
}

/** The limit of each HTTP request, in milliseconds. */
export const LIMIT_MS = 15_000;
const TOKEN_LIFE_MS = 3_600_000;

/** Start the MCP server with the four API profiles and `more` ones. */
export const startTargets = async (world: HeldWorld, more: string, options: Partial<FixtureOptions>) => {
  const [http, https] = [await testApi(), await httpsApi()];
  https.reset();
  world.context.onTestFinished(() => https.reset());
  const targetOf = (profile: string, api: TestApi, url: string): Target => ({ profile, api, url });
  const [httpUrl, httpsUrl] = [`http://localhost:${http.port}`, `https://localhost:${https.port}`];
  world.targets = {
    http: targetOf("http", http, httpUrl),
    https: targetOf("https", https, httpsUrl),
    "http-token": targetOf("http-token", http, httpUrl),
    "https-token": targetOf("https-token", https, httpsUrl),
  };
  const profiles = Object.values(world.targets).map(({ profile, url }) =>
    onExampleHost2(profile, url, { auth: profile.endsWith("-token") ? CLIENT_CREDENTIALS : BEARER, ca_file: url.startsWith("https:") ? "ca.pem" : undefined }),
  );
  world.clock = testClock();
  return startApi(world, profiles.join("") + more, { ...withFiles({ "ca.pem": https.ca }), clock: world.clock, ...options });
};

/** Which request of a call the API holds, and what it does with the requests before it. */
export interface Moment {
  readonly what: "request" | "token request";
  /** Whether the MCP server holds an Access token from an earlier call. */
  readonly tokenHeld: boolean;
  readonly before: ReadonlyArray<"answer" | "refuse">;
}

/** The only request of a call that sends the Credential as it is. */
export const ONLY_REQUEST: Moment = { what: "request", tokenHeld: false, before: [] };
export const TOKEN_REQUEST: Moment = { what: "token request", tokenHeld: false, before: [] };
export const AFTER_TOKEN_REQUEST: Moment = { what: "request", tokenHeld: false, before: ["answer"] };
/** The token request after the API refused a held Access token. */
export const TOKEN_REQUEST_AFTER_401: Moment = { what: "token request", tokenHeld: true, before: ["refuse"] };
/** The call's request once more, with a new Access token. */
export const REPEATED_REQUEST: Moment = { what: "request", tokenHeld: true, before: ["refuse", "answer"] };

/** A call, and its request that the API holds. */
export interface Held {
  readonly call: Promise<CallToolResult>;
  readonly request: SeenRequest;
  readonly res: ServerResponse;
}

/** Call `tool` on the profile of `target`, until the API has the request of `moment`. It gets no answer. */
export const holdRequest = async (world: HeldWorld, tool: ApiTool, target: Target, moment: Moment, signal: AbortSignal): Promise<Held> => {
  const { f } = world.server;
  const { api, profile } = target;
  const issue = issueTokens({});
  api.respond = issue;
  await Effect.runPromise(world.clock.adjust(TOKEN_LIFE_MS));
  if (moment.tokenHeld) expect((await f.callTool(tool, apiArguments(tool, profile))).isError ?? false).toBe(false);

  const before = [...moment.before];
  const held: Pick<Held, "request" | "res">[] = [];
  api.respond = (request, res) => {
    const then = before.shift();
    if (then === "answer") issue(request, res);
    else if (then === "refuse") res.writeHead(401).end("refused");
    else held.push({ request, res });
  };
  const call = f.callTool(tool, apiArguments(tool, profile), signal);
  call.catch(() => undefined);
  await expect.poll(() => held.length, { timeout: 10_000, interval: 10 }).toBe(1);
  const [first] = held;
  if (first === undefined) throw new Error("no request to hold");
  expect(first.request.url === TOKEN_PATH, `the ${moment.what} of ${tool} on ${profile}`).toBe(moment.what === "token request");
  return { call, ...first };
};

/** The API's end of a connection. */
export interface ApiEnd {
  readonly write: (text: string, written: () => void) => unknown;
  readonly destroy: () => unknown;
}

/** A way in which a request gets no whole answer, once it is on its way. */
export interface Way {
  readonly name: string;
  readonly losesTheConnection: boolean;
  readonly strike: (world: HeldWorld, end: ApiEnd) => Promise<unknown>;
  /** The errors that the call may then give, without what an `api_write` call adds. */
  readonly errors: (target: Pick<Target, "profile" | "url">, what: Moment["what"]) => ReadonlyArray<string>;
}

const requestTo = ({ profile, url }: Pick<Target, "profile" | "url">, what: Moment["what"]) =>
  `The ${what} to API profile '${profile}' (${url}, as seen from '${HOST}')`;

/** The error of a request that failed for one of `reasons`. */
export const failedFor =
  (...reasons: ReadonlyArray<string>): Way["errors"] =>
  (target, what) =>
    reasons.map((reason) => `${requestTo(target, what)} failed: ${reason}`);

/** The error of a request that may have been sent before its Connection vanished. */
export const lostConnection: Way["errors"] = ({ profile }, what) => [
  `The Connection to '${HOST}' vanished; the ${what} to API profile '${profile}' may not have been sent, and ssh did not log in again. Call ssh_connect to open a new Connection.`,
];

export const TIMED_OUT: Way = {
  name: "timed out",
  losesTheConnection: false,
  strike: ({ clock }) => elapse(clock, LIMIT_MS),
  errors: (target, what) => [`${requestTo(target, what)} timed out after 15 s.`],
};

export const DROPPED: Way = {
  name: "the connection dropped",
  losesTheConnection: false,
  strike: (_world, end) => Promise.resolve(end.destroy()),
  errors: failedFor("socket hang up"),
};

export const DROPPED_IN_THE_ANSWER: Way = {
  name: "the connection dropped in the middle of the answer",
  losesTheConnection: false,
  strike: async (_world, end) => {
    await new Promise<void>((resolve) => end.write("the first part", resolve));
    end.destroy();
  },
  errors: failedFor("the connection closed before the whole response arrived"),
};

export const CLOSED: Way = {
  name: "ssh_close closed the Connection",
  losesTheConnection: true,
  strike: async ({ server: { f } }) => {
    expect(textOf(await f.callTool("ssh_close", { host: HOST }))).toBe(`Closed the Connection to '${HOST}'.`);
  },
  errors: lostConnection,
};

/** The master is killed, and its socket stays. */
export const KILLED: Way = {
  name: "the master was killed",
  losesTheConnection: true,
  strike: ({ server: { f } }) => killMasters(f),
  errors: lostConnection,
};

/** Strike, and give the call's result. A lost Connection is opened again, after an `ssh_run` that finds it gone. */
export const strikeAndWait = async (world: HeldWorld, way: Way, end: ApiEnd, call: Held["call"]) => {
  await way.strike(world, end);
  const result = await call;
  if (way.losesTheConnection) {
    const { f } = world.server;
    expect((await f.callTool("ssh_run", { host: HOST, command: "true" })).isError, way.name).toBe(true);
    await connectExampleHost2(f);
  }
  return result;
};

/** What the error of an `api_write` call says when its request may have reached the API. */
export const WARNING = "The API may still have applied the change; check before repeating it.";

/** `error`, with WARNING after it. */
export const withWarning = (error: string) => `${error.replace(/\.$/, "")}. ${WARNING}`;
