/**
 * Step definitions of the scenarios of `features/api.feature` on a response that holds a Credential or Access token: the
 * forms that the MCP server looks for, where it looks, the token response, a truncated response, and the blocked profile.
 *
 * - A profile that leaked is blocked, so each case that leaks has a profile for each tool.
 * - The forms are literals, made by hand from PASSWORD, which `client_credentials` encodes twice: `p%C3%A455%3Aword`.
 *   `bearer` and `header` profiles send their Credential as it is, so theirs is in ASCII only.
 * - Node writes and reads the bytes of a status line as Latin-1, and an API may write a body in Latin-1 too. The bytes of
 *   ALSO_UTF_8 in Latin-1 are valid UTF-8.
 * - The error text of a request holds text of the API when its certificate is for another name: it lists the names in the
 *   certificate. So these APIs show a certificate for a name that is the Credential or Access token.
 */
import { Effect } from "effect";
import type { TestClock } from "effect/testing";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import type { Respond } from "../api-server.ts";
import { type FixtureOptions, testClock, textOf } from "../fixture.ts";
import { FOR_LOCALHOST } from "../https-api.ts";
import { expectRefused } from "./api-agent.ts";
import { type ApiWorld, BEARER, CLIENT_CREDENTIALS, EXAMPLE_ENTRY, GOOD_PROFILE, issueTokens, OK, onExampleHost2, recordMessages, startApi, TOKEN_PATH } from "./api-calls.ts";
import { failedFor } from "./api-held.ts";
import { startHttps, withFiles } from "./api-https.ts";
import { withBothTools } from "./api-path-checks.ts";
import {
  BASIC_FORM,
  expectTokenFailures,
  expectTokenFailuresChecked,
  failTokenRequests,
  KEYCLOAK,
  LEAKS,
  profileFor,
  seenDuring,
  shownBodyCutBefore,
  tokenFailure,
  type TokenWorld,
  withheldText,
} from "./api-tokens.ts";
import { API_TOOLS, type ApiTool, callApi, callsOn, connectExampleHost2, EXAMPLE_PROFILE } from "./config.ts";
import { HOST } from "./connect-hosts.ts";
import { CREDENTIAL, type DocString, expectText, listHosts, mastersIn, programsOf, type Tried } from "./example-hosts.ts";
import { linesUpTo, MB_1 } from "./run.ts";
import { testApi, testCa } from "./servers.ts";
import type { DataTable } from "./tools.ts";
import { bodyCutBefore } from "./withheld.ts";

interface Leaked extends Tried {
  readonly profile: string;
}

interface WithheldWorld extends ApiWorld {
  leaked: ReadonlyArray<Leaked>;
  clock: TestClock.TestClock;
  masters: ReadonlyArray<string>;
}

interface SecretForm {
  /** The start of the names of its profiles. */
  readonly name: string;
  readonly type: string;
  /** Its name in the table of the feature file. */
  readonly inTable: string;
  readonly auth: string;
  readonly credential: string;
  readonly value: string;
}

const PASSWORD = "pä55:word";
const ASCII_CREDENTIAL = "pa55:word";
const ALSO_UTF_8 = "cafÃ©-pw";
const HEADER = `{ type: header, name: X-API-Key, entry: ${EXAMPLE_ENTRY} }`;
const BASIC = `{ type: basic, user: svc-reader, entry: ${EXAMPLE_ENTRY} }`;
const ACCESS_TOKEN = "Access-Token-1";

const FORMS: ReadonlyArray<SecretForm> = [
  { name: "bearer", type: "bearer", inTable: "the Credential", auth: BEARER, credential: ASCII_CREDENTIAL, value: ASCII_CREDENTIAL },
  { name: "header", type: "header", inTable: "the Credential", auth: HEADER, credential: ASCII_CREDENTIAL, value: ASCII_CREDENTIAL },
  { name: "basic", type: "basic", inTable: "the password", auth: BASIC, credential: PASSWORD, value: PASSWORD },
  { name: "basic-pair", type: "basic", inTable: "`base64(user:password)`", auth: BASIC, credential: PASSWORD, value: "c3ZjLXJlYWRlcjpww6Q1NTp3b3Jk" },
  { name: "secret", type: "client_credentials", inTable: "the client secret", auth: CLIENT_CREDENTIALS, credential: PASSWORD, value: PASSWORD },
  {
    name: "client-pair",
    type: "client_credentials",
    inTable: "`base64(urlencode(client_id):urlencode(secret))`",
    auth: CLIENT_CREDENTIALS,
    credential: PASSWORD,
    value: "ZXhhbXBsZS1jbGllbnQ6cCVDMyVBNDU1JTNBd29yZA==",
  },
  { name: "token", type: "client_credentials", inTable: "the Access token", auth: CLIENT_CREDENTIALS, credential: PASSWORD, value: ACCESS_TOKEN },
];

const profilesOf = (cases: ReadonlyArray<Pick<SecretForm, "name" | "auth">>, url: string) =>
  cases.flatMap(({ name, auth }) => API_TOOLS.map((tool) => onExampleHost2(profileFor(name, tool), url, { auth, ca_file: url.startsWith("https:") ? "ca.pem" : undefined }))).join("");

const urlOfTestApi = async () => `http://localhost:${(await testApi()).port}`;

const givingToken = (answer: Respond): Respond => {
  const issue = issueTokens({ access_token: ACCESS_TOKEN });
  return (req, res) => (req.url === TOKEN_PATH ? issue : answer)(req, res);
};

const callEach = async (world: ApiWorld, name: string, respond: Respond): Promise<ReadonlyArray<Leaked>> => {
  const { f, api } = world.server;
  const tried: Leaked[] = [];
  for (const tool of API_TOOLS) {
    const profile = profileFor(name, tool);
    api.respond = respond;
    tried.push({ profile, ...(await callApi(f, tool, profile)) });
  }
  return tried;
};

const expectWithheld = (leaked: ReadonlyArray<Leaked>) => {
  expect(leaked.length).toBeGreaterThan(0);
  for (const { profile, name, result } of leaked) {
    expect(result.isError, name).toBe(true);
    expect(textOf(result), name).toBe(withheldText(profile));
  }
};

const leakTokenOfEarlierCall = async (world: ApiWorld, name: string, nth: 1 | 2): Promise<ReadonlyArray<Leaked>> => {
  const { f, api } = world.server;
  const leaked: Leaked[] = [];
  for (const tool of API_TOOLS) {
    const profile = profileFor(name, tool);
    const issue = issueTokens({});
    api.respond = issue;
    expectText([await callApi(f, tool, profile)], OK);
    api.respond = (req, res) => {
      if (req.url === TOKEN_PATH) return issue(req, res);
      const isRefused = nth === 2 && req.headers.authorization === `Bearer ${ACCESS_TOKEN}`;
      return isRefused ? res.writeHead(401).end("expired") : res.end(`the old one was ${ACCESS_TOKEN}`);
    };
    const { result, seen } = await seenDuring(world, () => callApi(f, tool, profile));
    expect(seen.at(-1)?.headers.authorization, name).toBe(`Bearer Access-Token-${nth}`);
    leaked.push({ profile, ...result });
  }
  return leaked;
};

const inLatin1 = (text: string) => Buffer.from(text, "latin1");

const ECHOES: ReadonlyArray<Pick<SecretForm, "name" | "auth" | "credential"> & { readonly respond: Respond }> = [
  { name: "latin1-body", auth: BASIC, credential: PASSWORD, respond: (_req, res) => res.end(inLatin1(`you sent ${PASSWORD}`)) },
  { name: "both-body", auth: BASIC, credential: ALSO_UTF_8, respond: (_req, res) => res.end(inLatin1(`you sent ${ALSO_UTF_8}`)) },
  { name: "latin1-status", auth: BASIC, credential: PASSWORD, respond: (_req, res) => res.writeHead(200, `Hello ${PASSWORD}`).end("ok") },
  { name: "utf8-status", auth: BASIC, credential: PASSWORD, respond: (_req, res) => res.writeHead(200, Buffer.from(`Hello ${PASSWORD}`).toString("latin1")).end("ok") },
];

const SPACED = " \tpa55 word\t ";

const sendsHeadersBack: Respond = (req, res) => res.end(JSON.stringify(req.headers));

const SPACES: typeof ECHOES = [
  { name: "spaced-bearer", auth: BEARER, credential: SPACED, respond: sendsHeadersBack },
  { name: "spaced-header", auth: HEADER, credential: SPACED, respond: sendsHeadersBack },
  { name: "spaced-bearer-alone", auth: BEARER, credential: SPACED, respond: (_req, res) => res.end("you sent pa55 word, or not") },
  { name: "spaced-header-cut", auth: HEADER, credential: SPACED, respond: (_req, res) => res.end(bodyCutBefore("word")) },
  { name: "spaced-bearer-whole-cut", auth: BEARER, credential: SPACED, respond: (_req, res) => res.end(bodyCutBefore("rd\t ")) },
  { name: "spaced-basic-alone", auth: BASIC, credential: SPACED, respond: (_req, res) => res.end("you sent pa55 word, or not") },
  { name: "spaced-client-secret-alone", auth: CLIENT_CREDENTIALS, credential: SPACED, respond: givingToken((_req, res) => res.end("you sent pa55 word, or not")) },
];

const BLANK = [BEARER, HEADER, BASIC, CLIENT_CREDENTIALS].map((auth, i) => ({ name: `blank-${i}`, auth, credential: " " }));

const callWith = async (world: ApiWorld, { name, credential }: Pick<SecretForm, "name" | "credential">, respond: Respond) => {
  await (await programsOf(world)).answer(`${credential}\nsecond line\n`, 0);
  return callEach(world, name, respond);
};

const NO_LEAK = FORMS.filter(({ credential, value }) => value === credential).map((form) => ({ ...form, name: `no-leak-${form.name}` }));

Given("the response contains any form of a Credential or Access token used in that call", async (world: WithheldWorld) => {
  const earlier = ["held", "renewed"].map((name) => ({ name, auth: CLIENT_CREDENTIALS }));
  await startApi(world, profilesOf([...FORMS, ...ECHOES, ...NO_LEAK, ...earlier], await urlOfTestApi()), {});
  const leaked: Leaked[] = [];
  for (const form of FORMS) leaked.push(...(await callWith(world, form, givingToken((_req, res) => res.end(`you sent ${form.value}, or not`)))));
  for (const echo of ECHOES) leaked.push(...(await callWith(world, echo, echo.respond)));
  leaked.push(...(await leakTokenOfEarlierCall(world, "held", 1)), ...(await leakTokenOfEarlierCall(world, "renewed", 2)));
  world.leaked = leaked;
});

Then(/^it is withheld \(see `features\/withheld\.feature`\)$/, ({ leaked }: WithheldWorld) => {
  expect(leaked).toHaveLength(2 * (7 + 4 + 2));
  expectWithheld(leaked);
});

Then("the forms checked are:", async (world: WithheldWorld, table: DataTable) => {
  const listed = table.rows().flatMap(([type = "", forms = ""]) => forms.split(/, and |, /).map((form) => ({ type, form })));
  expect(listed).toEqual(FORMS.map(({ type, inTable }) => ({ type: `\`${type}\``, form: inTable })));

  const parts = [PASSWORD, ASCII_CREDENTIAL].flatMap((credential) => [credential.slice(0, -1), credential.slice(1)]);
  const body = `svc-reader, example-client, ${parts.join(", ")}, Access-Token-`;
  expect(FORMS.filter(({ value }) => body.includes(value))).toEqual([]);
  for (const form of NO_LEAK) expectText(await callWith(world, form, givingToken((_req, res) => res.end(body))), `HTTP 200 OK\n${body}`);
});

Given("the Credential of an API profile has white space at its start or its end", async (world: WithheldWorld) => {
  await startApi(world, profilesOf([...SPACES, ...BLANK], await urlOfTestApi()), {});
  const leaked: Leaked[] = [];
  for (const one of SPACES) leaked.push(...(await callWith(world, one, one.respond)));
  world.leaked = leaked;
});

Then("the check of `id-api-response-withheld` also looks for the Credential without that white space", ({ leaked }: WithheldWorld) => {
  expect(leaked).toHaveLength(2 * 7);
  expectWithheld(leaked);
});

Then("it does not look for a Credential of white space only, which almost every response holds", async (world: WithheldWorld) => {
  for (const blank of BLANK) expectText(await callWith(world, blank, givingToken((_req, res) => res.end("1 + 1 = 2"))), "HTTP 200 OK\n1 + 1 = 2");
});

const URLENCODED = [
  { name: "at", credential: "p@ss", value: "p%40ss", escaped: String.raw`p\u002540ss` },
  { name: "space", credential: "pa ss*~w", value: "pa+ss*%7Ew", escaped: String.raw`pa\u002Bss*%7Ew` },
  { name: "not-ascii", credential: PASSWORD, value: "p%C3%A455%3Aword", escaped: String.raw`\u0070%C3%A455%3Aword` },
];

const inTokenResponse = (body: string): Respond => (_req, res) => res.writeHead(400).end(body);
const inApiResponse = (body: string) => givingToken((_req, res) => res.end(body));

Given(/^a response contains `urlencode\(secret\)` \(see `id-api-token-client-secret-basic`\)$/, async (world: WithheldWorld) => {
  const cases = URLENCODED.flatMap(({ name, credential, value, escaped }) => {
    const bodies = { whole: `secret=${value}&x=1`, cut: bodyCutBefore(value.slice(-4)), escaped: `{"secret":"${escaped}"}` };
    return Object.entries(bodies).flatMap(([how, body]) => [
      { name: `${name}-${how}`, auth: CLIENT_CREDENTIALS, credential, respond: inApiResponse(body) },
      { name: `${name}-${how}-token`, auth: CLIENT_CREDENTIALS, credential, respond: inTokenResponse(body) },
    ]);
  });
  await startApi(world, profilesOf(cases, await urlOfTestApi()), {});
  const leaked: Leaked[] = [];
  for (const one of cases) leaked.push(...(await callWith(world, one, one.respond)));
  world.leaked = leaked;
});

Then("it is withheld as in `id-api-response-withheld`", ({ leaked }: WithheldWorld) => {
  expect(leaked).toHaveLength(2 * 3 * 3 * 2);
  expectWithheld(leaked);
});

Given("an API call", (world: ApiWorld) => {
  world.tools = API_TOOLS;
});

const IN_API_RESPONSE = [
  { name: "credential", auth: BEARER, value: CREDENTIAL },
  { name: "secret", auth: CLIENT_CREDENTIALS, value: CREDENTIAL },
  { name: "token", auth: CLIENT_CREDENTIALS, value: ACCESS_TOKEN },
].flatMap(({ name, auth, value }) => LEAKS.map(({ name: place, answer, text }) => ({ name: `${name}-${place}`, auth, text, isTokenRefused: false, respond: givingToken((_req, res) => answer(value, res)) })));

const IN_TOKEN_RESPONSE = [
  { name: "secret", value: CREDENTIAL },
  { name: "client-pair", value: BASIC_FORM },
].flatMap(({ name, value }) => {
  const places: Readonly<Record<string, Respond>> = {
    body: (_req, res) => res.writeHead(400).end(`not valid: ${value}`),
    "status-text": (_req, res) => res.writeHead(400, `Not valid: ${value}`).end("no"),
    "binary-body": (_req, res) => res.writeHead(500).end(`\u0000${value}`),
  };
  return Object.entries(places).map(([place, respond]) => ({ name: `token-response-${name}-${place}`, auth: CLIENT_CREDENTIALS, text: withheldText, isTokenRefused: true, respond }));
});

const tryInErrorText = async (world: ApiWorld) => {
  const ca = await testCa();
  const certificateFor = (name: string) => ca.serverCertificate({ ...FOR_LOCALHOST, names: `DNS:${name}` });
  const good = await certificateFor("localhost");
  const [forCredential, forToken, forOther] = [await certificateFor(CREDENTIAL), await certificateFor(ACCESS_TOKEN), await certificateFor("other.example.test")];
  const https = await startHttps(world, good);
  const url = `https://localhost:${https.port}`;
  const wrongName = (profile: string) =>
    failedFor("Hostname/IP does not match certificate's altnames: Host: localhost. is not in the cert's altnames: DNS:other.example.test")({ profile, url }, "request").join("");
  const cases = [
    { name: "request", auth: BEARER, first: forCredential, afterToken: forCredential, seen: 0, text: withheldText },
    { name: "token-request", auth: CLIENT_CREDENTIALS, first: forCredential, afterToken: forCredential, seen: 0, text: withheldText },
    { name: "request-with-token", auth: CLIENT_CREDENTIALS, first: good, afterToken: forToken, seen: 1, text: withheldText },
    { name: "no-leak", auth: BEARER, first: forOther, afterToken: forOther, seen: 0, text: wrongName },
  ];
  const { f } = await startApi(world, profilesOf(cases, url), withFiles({ "ca.pem": ca.pem }));
  for (const { name, first, afterToken, seen, text } of cases) {
    for (const tool of world.tools) {
      const issue = issueTokens({});
      https.reset();
      https.show(first);
      https.respond = (req, res) => {
        https.show(afterToken);
        issue(req, res);
      };
      const profile = profileFor(name, tool);
      const result = await callApi(f, tool, profile);
      expect(result.result.isError, profile).toBe(true);
      expect(textOf(result.result), profile).toBe(text(profile));
      expect(https.seen, profile).toHaveLength(seen);
    }
  }
};

Then(
  "the check of `id-api-response-withheld` covers the response body and the error text, of both the token response and the API response",
  async (world: ApiWorld) => {
    const cases = [...IN_API_RESPONSE, ...IN_TOKEN_RESPONSE];
    await startApi(world, profilesOf(cases, await urlOfTestApi()), {});
    for (const { name, text, isTokenRefused, respond } of cases) {
      const { result: tried, seen } = await seenDuring(world, () => callEach(world, name, respond));
      for (const one of tried) expectText([one], text(one.profile));
      expect(seen.some(({ url }) => url === "/a"), `${name}: a request after the token request`).toBe(!isTokenRefused);
    }
    await tryInErrorText(world);
  },
);

const MARKER = "text-of-the-token-response";

const withMarker = (fields: Readonly<Record<string, unknown>>) => JSON.stringify({ access_token: ACCESS_TOKEN, token_type: "Bearer", note: MARKER, secret: CREDENTIAL, ...fields });

const unusable = (why: string) => (profile: string) => `The token endpoint of API profile '${profile}' answered HTTP 200 ${why}; its response is not shown.`;

const NO_TOKEN = unusable("without a usable access_token");

interface TokenAnswer {
  readonly name: string;
  readonly text: (profile: string) => string;
  readonly token: Respond;
}

const TOKEN_ANSWERS: ReadonlyArray<TokenAnswer> = [
  { name: "usable", text: () => OK, token: (_req, res) => res.writeHead(200, { "X-Note": MARKER }).end(withMarker({})) },
  { name: "status-text", text: () => OK, token: (_req, res) => res.writeHead(201, MARKER).end(withMarker({ expires_in: 3600 })) },
  { name: "no-json", text: NO_TOKEN, token: (_req, res) => res.end(`${MARKER} ${ACCESS_TOKEN} ${CREDENTIAL}`) },
  { name: "bad-token", text: NO_TOKEN, token: (_req, res) => res.writeHead(200, MARKER).end(withMarker({ access_token: `${ACCESS_TOKEN} ${MARKER}` })) },
  { name: "other-type", text: unusable("with a token_type other than Bearer"), token: (_req, res) => res.end(withMarker({ token_type: MARKER })) },
];

Given("a successful token response", async (world: ApiWorld) => {
  await startApi(world, profilesOf(TOKEN_ANSWERS.map(({ name }) => ({ name, auth: CLIENT_CREDENTIALS })), await urlOfTestApi()), {});
});

Then("it never reaches the agent", async (world: ApiWorld) => {
  const { f } = world.server;
  const messages = recordMessages(f);
  for (const { name, text, token } of TOKEN_ANSWERS) {
    const { result: tried, seen } = await seenDuring(world, () => callEach(world, name, (req, res) => (req.url === TOKEN_PATH ? token(req, res) : res.end("ok"))));
    for (const one of tried) expectText([one], text(one.profile));
    expect(seen.filter(({ url }) => url === TOKEN_PATH), name).toHaveLength(2);
  }
  expect(messages, "one result for each call").toHaveLength(2 * TOKEN_ANSWERS.length);
  for (const secret of [MARKER, ACCESS_TOKEN, CREDENTIAL]) expect(JSON.stringify(messages)).not.toContain(secret);
  expect(f.warnings).toEqual([]);
});

Given("a failed token response", failTokenRequests);

Then("it reaches the agent only if it passes the check of `id-api-response-withheld`", async (world: TokenWorld) => {
  expectTokenFailures(world);
  await expectTokenFailuresChecked(world);
  const { f, api } = world.server;
  api.respond = (_req, res) => res.writeHead(500, { "Content-Type": "image/png" }).end("not text");
  expectText(await callsOn(f, EXAMPLE_PROFILE), tokenFailure(EXAMPLE_PROFILE, "HTTP 500 Internal Server Error", "").trimEnd());
});

const cutInMemoryBefore = (suffix: string) => `zzzz${suffix}${"y".repeat(MB_1 - Buffer.byteLength(suffix))}`;

const CUTS = FORMS.flatMap(({ name, auth, credential, value }) => [
  { name: `${name}-four`, auth, credential, body: bodyCutBefore(value.slice(-4)) },
  { name: `${name}-all-but-one`, auth, credential, body: bodyCutBefore(value.slice(1)) },
  { name: `${name}-in-memory`, auth, credential, body: cutInMemoryBefore(value.slice(-4)) },
  { name: `${name}-cut-away`, auth, credential, body: `${value}\n${linesUpTo(1, 2500)}` },
]);

Given("a truncated response", async (world: ApiWorld) => {
  await startApi(world, profilesOf([...CUTS, ...FORMS], await urlOfTestApi()), {});
});

Then("the truncation rule of `features\\/withheld.feature` applies to every form of `id-api-response-withheld`", async (world: ApiWorld) => {
  for (const cut of CUTS) expectWithheld(await callWith(world, cut, givingToken((_req, res) => res.end(cut.body))));
  for (const form of FORMS) {
    const three = form.value.slice(-3);
    expectText(await callWith(world, form, givingToken((_req, res) => res.end(bodyCutBefore(three)))), `HTTP 200 OK\n${shownBodyCutBefore(three)}`);
    const whole = `${form.value.slice(-4)} starts a body that is not cut`;
    expectText(await callWith(world, form, givingToken((_req, res) => res.end(whole))), `HTTP 200 OK\n${whole}`);
  }
});

const SAME_CREDENTIAL = "same-credential";

const LEAKING: ReadonlyArray<{ readonly profile: string; readonly auth: string; readonly tool: ApiTool; readonly respond: Respond }> = [
  { profile: KEYCLOAK, auth: CLIENT_CREDENTIALS, tool: "api_get", respond: givingToken((_req, res) => res.end(ACCESS_TOKEN)) },
  { profile: "leaks-to-write", auth: CLIENT_CREDENTIALS, tool: "api_write", respond: givingToken((_req, res) => res.writeHead(403).end(CREDENTIAL)) },
  { profile: "leaks-in-token-response", auth: CLIENT_CREDENTIALS, tool: "api_get", respond: (_req, res) => res.writeHead(400).end(CREDENTIAL) },
  { profile: "leaks-header", auth: HEADER, tool: "api_get", respond: (_req, res) => res.end(CREDENTIAL) },
  { profile: "leaks-password", auth: BASIC, tool: "api_get", respond: (_req, res) => res.end(CREDENTIAL) },
  { profile: EXAMPLE_PROFILE, auth: BEARER, tool: "api_write", respond: (_req, res) => res.end(CREDENTIAL) },
];

const startWithLeaking = async (world: WithheldWorld, options: Partial<FixtureOptions>) => {
  const url = await urlOfTestApi();
  world.clock = testClock();
  const profiles = [...LEAKING, { profile: SAME_CREDENTIAL, auth: CLIENT_CREDENTIALS }].map(({ profile, auth }) => onExampleHost2(profile, url, { auth }));
  return startApi(world, profiles.join(""), { clock: world.clock, ...options });
};

const expectOthersWork = async ({ server: { f, api } }: ApiWorld) => {
  for (const profile of [SAME_CREDENTIAL, GOOD_PROFILE]) {
    api.respond = issueTokens({});
    expectText(await callsOn(f, profile), OK);
  }
};

Given("a response leaked a Credential or Access token", async (world: WithheldWorld) => {
  const { f, api } = await startWithLeaking(world, {});
  await expectOthersWork(world);
  world.masters = mastersIn(f);
  const leaked: Leaked[] = [];
  for (const { profile, tool, respond } of LEAKING) {
    api.respond = respond;
    leaked.push({ profile, ...(await callApi(f, tool, profile)) });
  }
  world.leaked = leaked;
});

const blockedText = (profile: string) => `API profile '${profile}' is blocked after a leaked Credential or Access token, until the MCP server restarts.`;

const expectAllBlocked = (world: ApiWorld) =>
  expectRefused(world, LEAKING.flatMap(({ profile }) => ["/a", "/another?x=1", "a bad path"].flatMap((path) => withBothTools(profile, path, blockedText(profile)))));

Then("the call fails as in `features\\/withheld.feature`, and that API profile is blocked until the MCP server process restarts", async (world: WithheldWorld) => {
  expect(world.leaked).toHaveLength(LEAKING.length);
  expectWithheld(world.leaked);
  await expectAllBlocked(world);

  const { server } = world;
  const restarted = await startWithLeaking(world, { home: server.f.home });
  for (const { profile } of LEAKING) {
    restarted.api.respond = issueTokens({});
    expectText(await callsOn(restarted.f, profile), OK);
  }
  world.server = server;
});

Then("every later call on it fails", async (world: WithheldWorld) => {
  world.server.api.respond = issueTokens({});
  await expectAllBlocked(world);
  await Effect.runPromise(world.clock.adjust("365 days"));
  await expectAllBlocked(world);
});

Then("for the API profile `example-host-2-keycloak` the error of a later call is:", async (world: WithheldWorld, error: DocString) => {
  await expectRefused(world, withBothTools(KEYCLOAK, "/a", error.toString()));
});

Then("the SSH Connection stays open, and other profiles are not affected", async (world: WithheldWorld) => {
  const { f } = world.server;
  expect(world.masters).toHaveLength(1);
  expect(mastersIn(f)).toEqual(world.masters);
  expect(await listHosts(f)).toContainEqual(expect.objectContaining({ host: HOST, connection_open: true }));
  expect(textOf(await f.callTool("ssh_run", { host: HOST, command: "echo hi" }))).toBe("hi\n[exit 0]");
  await expectOthersWork(world);

  expect(textOf(await f.callTool("ssh_close", { host: HOST }))).toBe(`Closed the Connection to '${HOST}'.`);
  await connectExampleHost2(f);
  await expectAllBlocked(world);
  await expectOthersWork(world);
});
