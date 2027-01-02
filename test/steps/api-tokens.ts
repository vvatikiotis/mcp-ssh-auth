/**
 * Step definitions of the scenarios of `features/api.feature` on the Access token: where it stays, how long it is used,
 * what a 401 does to it, and a token request that fails or gives no usable token.
 *
 * The test API is its own token endpoint: `issueTokens` gives Access-Token-1, Access-Token-2 and so on. The life of an
 * Access token runs on a test clock. A profile that leaked is blocked, so each case that leaks has a profile for each tool.
 *
 * The Access token is searched for in every file that the MCP server's process has, or removed, in every message to the
 * harness, and in the arguments of the programs that it started. A second MCP server with the same home folder must ask
 * for a token of its own.
 */
import { join } from "node:path";
import { Effect } from "effect";
import type { TestClock } from "effect/testing";
import { Given, Then, When } from "quickpickle";
import { expect } from "vitest";
import type { Respond, SeenRequest } from "../api-server.ts";
import { type FixtureOptions, onLocal, testClock, textOf } from "../fixture.ts";
import { type ApiWorld, CLIENT_CREDENTIALS, issueTokens, OK, onExampleHost2, recordMessages, startApi, TOKEN_PATH } from "./api-calls.ts";
import { API_TOOLS, type ApiTool, callApi, callsOn, EXAMPLE_PROFILE } from "./config.ts";
import { CREDENTIAL, type DocString, expectText, temporaryFolder, type Tried } from "./example-hosts.ts";
import { filesHolding, keepingRemoved, ownTemporaryFolder } from "./process.ts";
import { notice } from "./run.ts";
import { testApi } from "./servers.ts";
import { watchPrograms } from "./tool-calls.ts";
import { bodyCutBefore } from "./withheld.ts";

interface AnswerCase {
  readonly name: string;
  readonly status: number;
  readonly body: string;
}

interface Answered extends AnswerCase {
  readonly tried: ReadonlyArray<Tried>;
}

/** The world of the steps on the Access token. */
export interface TokenWorld extends ApiWorld {
  clock: TestClock.TestClock;
  disk: { readonly folders: ReadonlyArray<string>; readonly notKept: ReadonlyArray<string> };
  messages: ReadonlyArray<unknown>;
  answered: ReadonlyArray<Answered>;
  lives: ReadonlyArray<unknown>;
}

/** The `client_credentials` profile in the error texts of `features/`. */
export const KEYCLOAK = "example-host-2-keycloak";
const FAILING_PROFILE = "fails";
const HOUR_MS = 3_600_000;
const TOKEN_REQUEST = `POST ${TOKEN_PATH}`;
const REQUESTS: Readonly<Record<ApiTool, string>> = { api_get: "GET /a", api_write: "POST /a" };

interface FailureNamingToken {
  readonly status: string;
  readonly body: string;
  readonly shown: string;
  readonly named?: string;
}

const startWithTokens = async (world: TokenWorld, names: ReadonlyArray<string>, options: Partial<FixtureOptions>) => {
  const { port } = await testApi();
  world.clock = testClock();
  const profiles = names.map((name) => onExampleHost2(name, `http://localhost:${port}`, { auth: CLIENT_CREDENTIALS }));
  return startApi(world, profiles.join(""), { clock: world.clock, ...options });
};

const pass = ({ clock }: TokenWorld, ms: number) => Effect.runPromise(clock.adjust(ms));

const linesOf = (requests: ReadonlyArray<SeenRequest>) => requests.map(({ method, url }) => `${method} ${url}`);

const tokensUsed = ({ server: { api } }: ApiWorld) => api.seen.filter(({ url }) => url !== TOKEN_PATH).map(({ headers }) => headers.authorization);

/** What `use` gives, and the requests that the API got in the meantime. */
export const seenDuring = async <A>({ server: { api } }: ApiWorld, use: () => Promise<A>) => {
  const before = api.seen.length;
  const result = await use();
  return { result, seen: api.seen.slice(before) };
};

/** The name of the profile that only `tool` calls in the case `name`. */
export const profileFor = (name: string, tool: ApiTool) => `${name}-${tool.replace("_", "-")}`;

const forEachTool = (name: string) => API_TOOLS.map((tool) => ({ tool, profile: profileFor(name, tool) }));

const profilesFor = (names: ReadonlyArray<string>) => names.flatMap((name) => forEachTool(name).map(({ profile }) => profile));

const bearerOf = ({ headers: { authorization } }: SeenRequest) => {
  if (authorization === undefined) throw new Error("a request without Authorization");
  return authorization.replace(/^Bearer /, "");
};

/** An answer that holds a Credential or Access token, and the text that the agent must get for it. */
export interface Leak {
  readonly name: string;
  readonly text: (profile: string) => string;
  readonly answer: (leaked: string, res: Parameters<Respond>[1]) => void;
}

/** The error of a call on `profile` whose result was withheld. */
export const withheldText = (profile: string) =>
  `Output withheld: it contained a Credential or Access token used in this call. API profile '${profile}' is now blocked until the MCP server restarts; the Connection to 'example-host-2' stays open.`;

/** Each place where an answer can hold a Credential or Access token. */
export const LEAKS: ReadonlyArray<Leak> = [
  { name: "body", text: withheldText, answer: (leaked, res) => res.end(`{"token":"${leaked}"}`) },
  { name: "error-body", text: withheldText, answer: (leaked, res) => res.writeHead(403).end(`no rights: ${leaked}`) },
  { name: "status-text", text: withheldText, answer: (leaked, res) => res.writeHead(200, `Hello ${leaked}`).end("ok") },
  { name: "binary-body", text: withheldText, answer: (leaked, res) => res.end(`\u0000${leaked}`) },
  { name: "cut-body", text: withheldText, answer: (leaked, res) => res.end(bodyCutBefore(leaked.slice(-4))) },
  { name: "header", text: () => OK, answer: (leaked, res) => res.writeHead(200, { "X-Token": leaked, "Set-Cookie": `token=${leaked}` }).end("ok") },
];

Given("the MCP server holds an Access token", async (world: TokenWorld) => {
  const kept = await temporaryFolder(world, "sst-removed-");
  const temporary = await ownTemporaryFolder(world);
  const notKept: string[] = [];
  world.watch = watchPrograms(world);
  const { f, api } = await startWithTokens(world, [EXAMPLE_PROFILE, FAILING_PROFILE, ...profilesFor(LEAKS.map(({ name }) => name))], {
    fileSystem: keepingRemoved(kept, notKept),
  });
  world.disk = { folders: [f.dir, temporary, kept], notKept };
  world.messages = recordMessages(f);
  api.respond = issueTokens({});
  expectText(await callsOn(f, EXAMPLE_PROFILE), OK);
  expect(tokensUsed(world)).toEqual(["Bearer Access-Token-1", "Bearer Access-Token-1"]);
});

const callWithEachLeak = async (world: TokenWorld) => {
  const { f, api } = world.server;
  const issue = issueTokens({});
  const leaked: string[] = [];
  for (const { name, text, answer } of LEAKS) {
    api.respond = (req, res) => {
      if (req.url === TOKEN_PATH) return issue(req, res);
      leaked.push(bearerOf(req));
      return answer(bearerOf(req), res);
    };
    for (const { tool, profile } of forEachTool(name)) expectText([await callApi(f, tool, profile)], text(profile));
  }
  expect(new Set(leaked).size, "a new Access token for each call").toBe(2 * LEAKS.length);
  for (const token of leaked) expect(token).toMatch(/^Access-Token-\d+$/);
};

Then("it stays in MCP server memory only, is never written to disk, and is never returned to the agent", async (world: TokenWorld) => {
  const { f, api } = world.server;
  const { folders, notKept } = world.disk;
  await callWithEachLeak(world);
  const token = "Access-Token-";
  expect(await filesHolding(folders, [token], f.passStore)).toEqual([]);
  expect(notKept, "removed files with no copy").toEqual([]);
  const written = folders.map((folder) => join(folder, "search-check"));
  for (const path of written) await onLocal((fs) => fs.writeFileString(path, `before ${token}1 after`));
  expect(await filesHolding(folders, [token], f.passStore), "a token in a file").toEqual(written);

  expect(world.messages.length, "one result for each call").toBe(2 + 2 * LEAKS.length);
  expect(JSON.stringify(world.messages)).not.toContain(token);
  expect(f.warnings).toEqual([]);
  expect(world.watch.started.length).toBeGreaterThan(0);
  expect(JSON.stringify(world.watch.started.map(({ args }) => args))).not.toContain(token);

  await startWithTokens(world, [EXAMPLE_PROFILE], { home: f.home });
  api.respond = issueTokens({});
  expectText([await callApi(world.server.f, "api_get", EXAMPLE_PROFILE)], OK);
  expect(linesOf(api.seen), "another MCP server has no token").toEqual([TOKEN_REQUEST, "GET /a"]);
});

Given("a `client_credentials` profile", async (world: TokenWorld) => {
  await startWithTokens(world, [EXAMPLE_PROFILE], {});
});

const LIFE_S = 30;
const LIFE_MS = LIFE_S * 1000;

When("the Access token has expired", async (world: TokenWorld) => {
  const { f, api } = world.server;
  api.respond = issueTokens({ expires_in: LIFE_S });
  expectText(await callsOn(f, EXAMPLE_PROFILE), OK);
  expect(linesOf(api.seen)).toEqual([TOKEN_REQUEST, "GET /a", "POST /a"]);
  await pass(world, LIFE_MS);
});

Then("the MCP server requests a new one before the call", async (world: TokenWorld) => {
  const { f, api } = world.server;
  for (const life of [LIFE_S, String(LIFE_S)]) {
    api.respond = issueTokens({ expires_in: life });
    api.seen.length = 0;
    for (const tool of API_TOOLS) {
      const { result, seen } = await seenDuring(world, () => callApi(f, tool, EXAMPLE_PROFILE));
      expectText([result], OK);
      expect(linesOf(seen), JSON.stringify(life)).toEqual([TOKEN_REQUEST, REQUESTS[tool]]);
      await pass(world, LIFE_MS);
    }
    expect(tokensUsed(world)).toEqual(["Bearer Access-Token-1", "Bearer Access-Token-2"]);
  }
});

Then("expiry counts from when the token request was sent", async (world: TokenWorld) => {
  const { f, api } = world.server;
  const answer = issueTokens({ expires_in: LIFE_S });
  const held: Array<() => void> = [];
  api.respond = (req, res) => {
    if (req.url === TOKEN_PATH) held.push(() => answer(req, res));
    else answer(req, res);
  };
  const before = api.seen.length;
  const call = callApi(f, "api_get", EXAMPLE_PROFILE);
  call.catch(() => undefined);
  await expect.poll(() => held.length, { timeout: 10_000 }).toBe(1);
  await pass(world, 10_000);
  for (const release of held) release();
  expectText([await call], OK);
  api.respond = answer;
  await pass(world, LIFE_MS - 10_000 - 1);
  expectText(await callsOn(f, EXAMPLE_PROFILE), OK);
  expect(linesOf(api.seen.slice(before)), "1 ms before its end").toEqual([TOKEN_REQUEST, "GET /a", "GET /a", "POST /a"]);
  await pass(world, 1);
  const { result, seen } = await seenDuring(world, () => callApi(f, "api_get", EXAMPLE_PROFILE));
  expectText([result], OK);
  expect(linesOf(seen)).toEqual([TOKEN_REQUEST, "GET /a"]);
  expect(tokensUsed(world).at(-1)).toBe("Bearer Access-Token-2");
});

const refusing =
  (answer: Respond, isRefused: (token: string) => boolean): Respond =>
  (req, res) => {
    if (req.url !== TOKEN_PATH && isRefused(bearerOf(req))) res.writeHead(401).end("not valid");
    else answer(req, res);
  };

const REFUSED = "HTTP 401 Unauthorized\nnot valid";

Given("its token response has no `expires_in`", (world: TokenWorld) => {
  world.lives = [undefined];
});

Given("its token response has an `expires_in` that is 0, negative or not a number", (world: TokenWorld) => {
  world.lives = [0, -1, "soon", "", null, true];
});

const expectUsedUntil401 = async (world: TokenWorld, profile: string, life: unknown) => {
  const { f, api } = world.server;
  const name = `expires_in: ${JSON.stringify(life)}`;
  const answer = issueTokens({ expires_in: life });
  api.respond = answer;
  const before = api.seen.length;
  for (const wait of [0, HOUR_MS, 24 * 365 * HOUR_MS]) {
    await pass(world, wait);
    expectText(await callsOn(f, profile), OK);
  }
  const used = api.seen.slice(before);
  expect(linesOf(used), name).toEqual([TOKEN_REQUEST, "GET /a", "POST /a", "GET /a", "POST /a", "GET /a", "POST /a"]);
  expect(new Set(used.slice(1).map(bearerOf)), name).toEqual(new Set(["Access-Token-1"]));

  api.respond = refusing(answer, (token) => token === "Access-Token-1");
  const { result, seen } = await seenDuring(world, () => callsOn(f, profile));
  expectText(result, OK);
  expect(linesOf(seen), name).toEqual(["GET /a", TOKEN_REQUEST, "GET /a", "POST /a"]);
  expect(seen.filter(({ url }) => url === "/a").map(bearerOf), name).toEqual(["Access-Token-1", "Access-Token-2", "Access-Token-2"]);
};

Then("the Access token is used until the API answers 401", async (world: TokenWorld) => {
  expect(world.lives.length).toBeGreaterThan(0);
  const profiles = world.lives.map((life, n) => ({ profile: `life-${n}`, life }));
  await startWithTokens(world, profiles.map(({ profile }) => profile), {});
  for (const { profile, life } of profiles) await expectUsedUntil401(world, profile, life);
});

const PATCH = { method: "PATCH", path: "/b?x=1", body: '{"x":1}', content_type: "application/merge-patch+json" };
const CALLS: ReadonlyArray<{ readonly tool: ApiTool; readonly args: Readonly<Record<string, unknown>>; readonly sent: Partial<SeenRequest> }> = [
  { tool: "api_get", args: { path: "/b?x=1" }, sent: { method: "GET", url: "/b?x=1", body: "" } },
  { tool: "api_write", args: PATCH, sent: { method: "PATCH", url: "/b?x=1", body: '{"x":1}' } },
];

Given("the API answers 401 to an Access token held from an earlier call", async (world: TokenWorld) => {
  const { f, api } = await startWithTokens(world, profilesFor(["held"]), {});
  api.respond = issueTokens({});
  for (const { tool, profile } of forEachTool("held")) expectText([await callApi(f, tool, profile)], OK);
  api.respond = refusing(api.respond, (token) => ["Access-Token-1", "Access-Token-2"].includes(token));
});

Then("the MCP server requests a new one, once, and repeats the call once", async (world: TokenWorld) => {
  const { f, api } = world.server;
  const callEach = async (text: string) => {
    const used: string[] = [];
    for (const { tool, args, sent } of CALLS) {
      const { result, seen } = await seenDuring(world, () => f.callTool(tool, { profile: profileFor("held", tool), ...args }));
      expect(textOf(result), tool).toBe(text);
      expect(result.isError ?? false, tool).toBe(text !== OK);
      const [first, tokenRequest, again, ...more] = seen;
      if (first === undefined || tokenRequest === undefined || again === undefined) throw new Error(`${tool}: ${linesOf(seen).join(", ")}`);
      expect(more).toEqual([]);
      expect(linesOf([tokenRequest])).toEqual([TOKEN_REQUEST]);
      for (const request of [first, again]) {
        expect(request, tool).toMatchObject(sent);
        expect(request.headers["content-type"], tool).toBe(args["content_type"]);
      }
      used.push(bearerOf(first), bearerOf(again));
    }
    return used;
  };
  expect(await callEach(OK)).toEqual(["Access-Token-1", "Access-Token-3", "Access-Token-2", "Access-Token-4"]);
  api.respond = refusing(api.respond, () => true);
  expect(await callEach(REFUSED), "the API refuses the new one too").toEqual(["Access-Token-3", "Access-Token-5", "Access-Token-4", "Access-Token-6"]);
});

Given("the API answers 401 to an Access token fetched for this call", async (world: TokenWorld) => {
  const { f, api } = await startWithTokens(world, profilesFor(["first", "expired"]), {});
  api.respond = issueTokens({ expires_in: LIFE_S });
  for (const { tool, profile } of forEachTool("expired")) expectText([await callApi(f, tool, profile)], OK);
  await pass(world, LIFE_MS);
  api.respond = refusing(api.respond, () => true);
});

Then("that 401 is the result", async (world: TokenWorld) => {
  const { f } = world.server;
  for (const { tool, profile } of [...forEachTool("first"), ...forEachTool("expired")]) {
    const { result, seen } = await seenDuring(world, () => callApi(f, tool, profile));
    expect(result.result.isError, profile).toBe(true);
    expectText([result], REFUSED);
    expect(linesOf(seen), profile).toEqual([TOKEN_REQUEST, REQUESTS[tool]]);
  }
});

const answerTokenRequests = async (world: TokenWorld, profile: string, cases: ReadonlyArray<AnswerCase>) => {
  const { f, api } = world.server;
  const answered: Answered[] = [];
  for (const one of cases) {
    api.respond = (req, res) => (req.url === TOKEN_PATH ? res.writeHead(one.status).end(one.body) : res.end("ok"));
    const { result: tried, seen } = await seenDuring(world, () => callsOn(f, profile));
    expect(linesOf(seen), `${one.name}: only the token requests`).toEqual([TOKEN_REQUEST, TOKEN_REQUEST]);
    answered.push({ ...one, tried });
  }
  world.answered = answered;
};

const TOKEN_FAILURES = [
  { name: "HTTP 302 Found", status: 302, body: "moved" },
  { name: "HTTP 400 Bad Request", status: 400, body: '{"error":"invalid_client"}' },
  { name: "HTTP 401 Unauthorized", status: 401, body: '{"error":"invalid_token","error_description":"example-client"}' },
  { name: "HTTP 404 Not Found", status: 404, body: "" },
  { name: "HTTP 500 Internal Server Error", status: 500, body: '{"error":"server_error"}' },
  { name: "HTTP 503 Service Unavailable", status: 503, body: "down\nfor now\n" },
];

/** `base64(urlencode(client_id):urlencode(secret))` of CLIENT_CREDENTIALS, whose client secret is CREDENTIAL. */
export const BASIC_FORM = "ZXhhbXBsZS1jbGllbnQ6UHctVGVzdC0xMjM=";

const FAILED_LEAKS = [
  { name: "secret", leaked: CREDENTIAL, body: `secret was ${CREDENTIAL}` },
  { name: "basic-form", leaked: BASIC_FORM, body: `you sent ${BASIC_FORM}` },
  { name: "cut-secret", leaked: CREDENTIAL.slice(-4), body: bodyCutBefore(CREDENTIAL.slice(-4)) },
  { name: "cut-basic-form", leaked: BASIC_FORM.slice(-4), body: bodyCutBefore(BASIC_FORM.slice(-4)) },
];

/** The error of a call on `profile` whose token request the API answered with `status`. */
export const tokenFailure = (profile: string, status: string, body: string) => `The token request to API profile '${profile}' failed: ${status}\n${body}`;

/** Make calls whose token request fails: the API answers it with each status of TOKEN_FAILURES. */
export const failTokenRequests = async (world: TokenWorld) => {
  await startWithTokens(world, [EXAMPLE_PROFILE, ...profilesFor([...FAILED_LEAKS.map(({ name }) => name), "held-token"])], {});
  await answerTokenRequests(world, EXAMPLE_PROFILE, TOKEN_FAILURES);
};

Given("the token request fails", failTokenRequests);

/** Each of these calls gives the status and body of the failed token response. */
export const expectTokenFailures = ({ answered }: TokenWorld) => {
  expect(answered).toHaveLength(6);
  for (const { name, body, tried } of answered) {
    for (const { result } of tried) expect(result.isError, name).toBe(true);
    expectText(tried, tokenFailure(EXAMPLE_PROFILE, name, body));
  }
};

Then("the API call fails with the token endpoint's HTTP status", expectTokenFailures);

/** What `bodyCutBefore(suffix)` gives when it is not withheld. */
export const shownBodyCutBefore = (suffix: string) => {
  const cut = bodyCutBefore(suffix);
  const shown = cut.replace("cut away\n", "");
  return notice(`2000 lines (${Buffer.byteLength(shown)} bytes)`, ` of 2001 lines (${Buffer.byteLength(cut)} bytes)`) + shown;
};

/** After `failTokenRequests`: a failed token response that holds a form of the client secret or of a held Access token is withheld. */
export const expectTokenFailuresChecked = async (world: TokenWorld) => {
  const { f, api } = world.server;
  for (const { name, body } of FAILED_LEAKS) {
    api.respond = (_req, res) => res.writeHead(400).end(body);
    for (const { tool, profile } of forEachTool(name)) {
      const { result, seen } = await seenDuring(world, () => callApi(f, tool, profile));
      expectText([result], withheldText(profile));
      expect(linesOf(seen), profile).toEqual([TOKEN_REQUEST]);
    }
  }

  const issue = issueTokens({});
  for (const { tool, profile } of forEachTool("held-token")) {
    api.respond = issue;
    expectText([await callApi(f, tool, profile)], OK);
    const refused: string[] = [];
    api.respond = (req, res) => {
      if (req.url !== TOKEN_PATH) refused.push(bearerOf(req));
      res.writeHead(401).end(`not valid: ${refused.join("")}`);
    };
    const { result, seen } = await seenDuring(world, () => callApi(f, tool, profile));
    expectText([result], withheldText(profile));
    expect(linesOf(seen), profile).toEqual([REQUESTS[tool], TOKEN_REQUEST]);
  }

  const short = CREDENTIAL.slice(-3);
  api.respond = (_req, res) => res.writeHead(400).end(bodyCutBefore(short));
  expectText(await callsOn(f, EXAMPLE_PROFILE), tokenFailure(EXAMPLE_PROFILE, "HTTP 400 Bad Request", shownBodyCutBefore(short)));
};

Then("the response body is subject to `features\\/withheld.feature`", expectTokenFailuresChecked);

const startOnKeycloak = async (world: TokenWorld) => {
  await startWithTokens(world, [KEYCLOAK], {});
};

Given("the token endpoint answers with success", startOnKeycloak);

Given("the token endpoint answers with success and a usable `access_token`", startOnKeycloak);

const tokenBody = (fields: Readonly<Record<string, unknown>>) => JSON.stringify({ access_token: "Access-Token-x", token_type: "Bearer", ...fields });

const inBothStatuses = (name: string, body: string): ReadonlyArray<AnswerCase> => [200, 201].map((status) => ({ name: `${name}, ${status}`, status, body }));

const NOT_TEXT = [null, 5, true, ["Access-Token-x"], { value: "Access-Token-x" }];
const OTHER_CHARACTERS = [" ", "\u0000", "\t", "\r", "\n", "\u001f", "\u007f", "é", "€"];

Given(
  "the `access_token` in its response is missing, empty, not text, or holds a space or a character outside printable ASCII",
  async (world: TokenWorld) => {
    const withToken = (value: unknown) => ({ name: `access_token: ${JSON.stringify(value)}`, status: 200, body: tokenBody({ access_token: value }) });
    await answerTokenRequests(world, KEYCLOAK, [
      ...inBothStatuses("missing", tokenBody({ access_token: undefined })),
      ...["", "Access-Token-x", "null", '["Access-Token-x"]', '"Access-Token-x"'].map((body) => ({ name: `the body ${body}`, status: 200, body })),
      withToken(""),
      ...NOT_TEXT.map(withToken),
      ...OTHER_CHARACTERS.map((character) => withToken(`Access${character}Token`)),
      withToken(" Access-Token-x"),
      withToken("Access-Token-x\n"),
    ]);
    expect(world.answered).toHaveLength(24);
  },
);

Given("the `token_type` in its response is not `Bearer`", async (world: TokenWorld) => {
  const types = ["", "DPoP", "Bearer ", "Bearer token", "Bear", null, 5, ["Bearer"]];
  await answerTokenRequests(world, KEYCLOAK, [
    ...inBothStatuses("mac", tokenBody({ token_type: "mac" })),
    ...types.map((type) => ({ name: `token_type: ${JSON.stringify(type)}`, status: 200, body: tokenBody({ token_type: type }) })),
  ]);
  expect(world.answered).toHaveLength(10);
});

Then("the API call fails, and the API request is not sent", async (world: TokenWorld) => {
  const { f, api } = world.server;
  expect(world.answered.length).toBeGreaterThan(0);
  for (const { name, tried } of world.answered) for (const { result } of tried) expect(result.isError, name).toBe(true);
  expect(tokensUsed(world), "requests to the API").toEqual([]);

  const every = Array.from({ length: 0x7f - 0x21 }, (_, i) => String.fromCharCode(0x21 + i)).join("");
  const usable = [{ access_token: every }, { token_type: "bearer" }, { token_type: "BEARER" }, { token_type: undefined }];
  for (const fields of usable) {
    api.respond = refusing(issueTokens(fields), () => false);
    expectText([await callApi(f, "api_get", KEYCLOAK)], OK);
    await pass(world, HOUR_MS);
  }
  expect(tokensUsed(world)).toEqual([`Bearer ${every}`, "Bearer Access-Token-1", "Bearer Access-Token-1", "Bearer Access-Token-1"]);
});

Then("for the API profile `example-host-2-keycloak` and the HTTP status 200 the error is:", ({ answered }: TokenWorld, error: DocString) => {
  const text = error.toString();
  expect(text).toContain(`API profile '${KEYCLOAK}' answered HTTP 200 `);
  for (const { status, tried } of answered) expectText(tried, text.replace("HTTP 200", `HTTP ${status}`));
});

interface TriedFailure extends FailureNamingToken {
  readonly tried: ReadonlyArray<Tried>;
}

interface NamingWorld extends TokenWorld {
  failures: ReadonlyArray<TriedFailure>;
}

const TOKEN_IN_FAILURE = "Token-in-a-failure";

const NAMING_A_TOKEN: ReadonlyArray<FailureNamingToken> = [
  { status: "Bad", body: JSON.stringify({ access_token: TOKEN_IN_FAILURE, token_type: "Bearer", refresh_token: "Refresh-Token-1" }), shown: " Bad" },
  {
    status: "Bad",
    body: JSON.stringify({ error: "invalid_scope", error_description: 'no "x"', error_uri: "/help", access_token: TOKEN_IN_FAILURE }),
    shown: ' Bad\n{"error":"invalid_scope","error_description":"no \\"x\\"","error_uri":"/help"}',
  },
  { status: "Bad", body: JSON.stringify({ error: "invalid_scope", error_description: 5, access_token: null }), shown: ' Bad\n{"error":"invalid_scope"}' },
  { status: "Bad", body: JSON.stringify({ error: "invalid_scope", error_description: `got ${TOKEN_IN_FAILURE}`, access_token: TOKEN_IN_FAILURE }), shown: "" },
  { status: "Bad", body: JSON.stringify({ error: `got ${TOKEN_IN_FAILURE}`, data: [{ access_token: TOKEN_IN_FAILURE }] }), shown: "" },
  { status: `Bad ${TOKEN_IN_FAILURE}`, body: JSON.stringify({ access_token: TOKEN_IN_FAILURE }), shown: "" },
  { status: "Bad", body: String.raw`{"error":"invalid_scope","access\u005ftoken":"${TOKEN_IN_FAILURE}"}`, shown: ' Bad\n{"error":"invalid_scope"}' },
  { status: "Bad", body: `access_token=${TOKEN_IN_FAILURE}&token_type=bearer`, shown: "" },
  { status: "Bad", body: `{"Access_Token":"${TOKEN_IN_FAILURE}"`, shown: "" },
  { status: "Bad", body: String.raw`{"access\u005ftoken":"${TOKEN_IN_FAILURE}"`, shown: "" },
  { status: `Bad access_token=${TOKEN_IN_FAILURE}`, body: "no", shown: "" },
  { status: "Bad", body: JSON.stringify({ error: "server_error", error_description: `access_token=${TOKEN_IN_FAILURE} rejected` }), shown: "" },
  { status: "Bad", body: JSON.stringify({ error: `upstream said ${JSON.stringify({ access_token: TOKEN_IN_FAILURE })}` }), shown: "" },
  { status: "Bad", body: JSON.stringify({ error: "x", error_uri: `https://x/cb#access_token=${TOKEN_IN_FAILURE}` }), shown: "" },
  { status: "Bad", body: JSON.stringify({ error: `got ${TOKEN_IN_FAILURE}`, access_token: { values: [TOKEN_IN_FAILURE] } }), shown: "" },
  { status: "Bad", body: `{"error":"got ${TOKEN_IN_FAILURE}","access_token":"${TOKEN_IN_FAILURE}","access_token":"other"}`, shown: "" },
  { status: "Bad", body: JSON.stringify({ error: "invalid_scope", access_token_lifetime: 4 }), shown: ' Bad\n{"error":"invalid_scope"}' },
  { status: "Bad", body: JSON.stringify({ error: "invalid_scope", refresh_token: TOKEN_IN_FAILURE }), shown: ' Bad\n{"error":"invalid_scope"}', named: "a refresh_token" },
  { status: "Bad", body: JSON.stringify({ error: "invalid_scope", id_token: TOKEN_IN_FAILURE }), shown: ' Bad\n{"error":"invalid_scope"}', named: "an id_token" },
  { status: "Bad", body: JSON.stringify({ error: `sent\nid_token=${TOKEN_IN_FAILURE}` }), shown: "", named: "an id_token" },
];

Given("a failed token response names an `access_token`, a `refresh_token` or an `id_token` in its status text or its body", async (world: NamingWorld) => {
  const { f, api } = await startWithTokens(world, [FAILING_PROFILE], {});
  const failures: TriedFailure[] = [];
  for (const failure of NAMING_A_TOKEN) {
    api.respond = (_req, res) => res.writeHead(400, failure.status).end(failure.body);
    failures.push({ ...failure, tried: await callsOn(f, FAILING_PROFILE) });
  }
  world.failures = failures;
});

const expectShown = (failures: ReadonlyArray<TriedFailure>) => {
  expect(failures.length).toBeGreaterThan(0);
  for (const { body, shown, tried } of failures) {
    for (const { result } of tried) {
      expect(result.isError, body).toBe(true);
      expect(textOf(result), body).not.toContain(TOKEN_IN_FAILURE);
      expect(textOf(result).split("\n").slice(0, -1).join("\n"), body).toBe(`The token request to API profile '${FAILING_PROFILE}' failed: HTTP 400${shown}`);
    }
  }
};

Then("the error shows its HTTP status, and of its body only the texts of `error`, `error_description` and `error_uri`", ({ failures }: NamingWorld) => {
  expectShown(failures.filter(({ shown }) => shown !== ""));
});

Then("the error shows only the status code when the status text or one of these fields can hold the token", ({ failures }: NamingWorld) => {
  expectShown(failures.filter(({ shown }) => shown === ""));
});

Then("the error ends with the name of the token, for example:", ({ failures }: NamingWorld, example: DocString) => {
  for (const { body, named = "an access_token", tried } of failures) {
    for (const { result } of tried) expect(textOf(result).split("\n").at(-1), body).toBe(example.toString().replace("an access_token", named));
  }
});

Then("the API profile is not blocked", async ({ server: { f, api } }: NamingWorld) => {
  api.respond = issueTokens({});
  expectText(await callsOn(f, FAILING_PROFILE), OK);
});
