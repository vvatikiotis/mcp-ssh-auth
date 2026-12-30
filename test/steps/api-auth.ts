/**
 * Step definitions of the scenarios of `features/api.feature` on the authentication: how the MCP server sends the
 * Credential for each `auth.type`, the `auth` that makes a profile bad, and the token request.
 *
 * The expected headers are literals, made by hand from the Credential that the fake `pass` prints.
 */
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import type { SeenRequest } from "../api-server.ts";
import { type ApiWorld, BEARER, CLIENT_CREDENTIALS, EXAMPLE_ENTRY, issueTokens, OK, onExampleHost2, startApi, TOKEN_PATH } from "./api-calls.ts";
import { expectNoProcessOnHost, expectSentByServer, type ForwardWorld } from "./api-forward.ts";
import { API_TOOLS, badAuth, type BadProfilesWorld, callsOn, EXAMPLE_PROFILE, expectBadProfiles, passRuns } from "./config.ts";
import { CREDENTIAL, type DocString, expectText, programsOf, type Tried } from "./example-hosts.ts";
import { testApi } from "./servers.ts";

interface Unsendable extends Tried {
  readonly profile: string;
}

interface AuthWorld extends ApiWorld {
  unsendable: ReadonlyArray<Unsendable>;
}

const READ_ENTRY = `show -- ${EXAMPLE_ENTRY}`;

const callWith = async (world: ApiWorld, auth: string, credential: string) => {
  await (await programsOf(world)).answer(`${credential}\nsecond line\n`, 0);
  const { port } = await testApi();
  const { f, api } = await startApi(world, onExampleHost2(EXAMPLE_PROFILE, `http://localhost:${port}`, { auth }), {});
  api.respond = issueTokens({});
  expectText(await callsOn(f, EXAMPLE_PROFILE), OK);
  expect(await passRuns(world)).toEqual([READ_ENTRY, READ_ENTRY]);
};

const ownHeaders = ({ headers }: SeenRequest) =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => !["host", "connection", "content-type", "content-length"].includes(name)));

const expectSent = ({ server: { api } }: ApiWorld, headers: Readonly<Record<string, string>>) => {
  expect(api.seen.map(({ method, url }) => `${method} ${url}`)).toEqual(["GET /a", "POST /a"]);
  for (const request of api.seen) expect(ownHeaders(request), request.method).toEqual(headers);
};

Given("a `bearer` profile", (world: ApiWorld) => callWith(world, BEARER, CREDENTIAL));

Then("the entry holds the Credential, sent as `Authorization: Bearer <Credential>`", (world: ApiWorld) => {
  expectSent(world, { authorization: "Bearer Pw-Test-123" });
});

Given("a `header` profile", (world: ApiWorld) => callWith(world, `{ type: header, name: X-API-Key, entry: ${EXAMPLE_ENTRY} }`, CREDENTIAL));

Then(/^the profile names the header \(`name`\), and the entry holds the Credential, sent as `<name>: <Credential>`$/, (world: ApiWorld) => {
  expectSent(world, { "x-api-key": "Pw-Test-123" });
});

const headerProfiles = (names: string) => {
  const given = names.split(/, | or /).map((name) => name.replaceAll("`", ""));
  return given
    .flatMap((name) => [...new Set([name, name.toLowerCase(), name.toUpperCase()])])
    .map((name) => badAuth(`{ type: header, name: ${name}, entry: api/bad }`, "name", `'${name}' is not allowed for type header`));
};

Given(/^a `header` profile whose `name` is (`Authorization`, `Cookie` or `Host`) \(in any letter case\)$/, (world: BadProfilesWorld, names: string) => {
  world.badProfiles = headerProfiles(names);
  expect(world.badProfiles).toHaveLength(9);
});

Given(
  /^a `header` profile whose `name` is a header that controls how the request is framed or carried, in any letter case: (.+)$/,
  (world: BadProfilesWorld, names: string) => {
    world.badProfiles = headerProfiles(names);
    expect(world.badProfiles, "nine names, of which TE has two spellings").toHaveLength(26);
  },
);

Then("the profile is bad too", expectBadProfiles);

Given("a `basic` profile", (world: ApiWorld) => callWith(world, `{ type: basic, user: svc-reader, entry: ${EXAMPLE_ENTRY} }`, "pä55:word"));

Then(
  /^the profile names the user name \(`user`\), and the entry holds the password, sent as `Authorization: Basic base64\(user:password\)`$/,
  (world: ApiWorld) => {
    expectSent(world, { authorization: "Basic c3ZjLXJlYWRlcjpww6Q1NTp3b3Jk" });
  },
);

Given("a `basic` profile whose `user` contains `:`", (world: BadProfilesWorld) => {
  world.badProfiles = ["svc:reader", ":reader", "svc:", ":"].map((user) => badAuth(`{ type: basic, user: "${user}", entry: api/bad }`, "user", "must not contain ':'"));
});

const NOT_IN_A_HEADER = ["\u0000", "\u0001", "\u0008", "\r", "\u001b", "\u007f", "\u0080", "ä", "ÿ", "€"];

const ENCODED = [
  { profile: "by-basic", auth: `{ type: basic, user: svc, entry: ${EXAMPLE_ENTRY} }` },
  { profile: "by-token", auth: CLIENT_CREDENTIALS },
];

const basicPair = ({ headers: { authorization } }: SeenRequest) => {
  const [, encoded] = /^Basic ([\w+/]+=*)$/.exec(authorization ?? "") ?? [];
  if (encoded === undefined) throw new Error(`no Basic Authorization: ${authorization}`);
  return Buffer.from(encoded, "base64").toString("utf8");
};

Given(
  "a `bearer` or `header` profile whose Credential holds a character that an HTTP header cannot carry, such as a control character or a character outside ASCII",
  async (world: AuthWorld) => {
    const programs = await programsOf(world);
    const { port } = await testApi();
    const auths = [
      { profile: EXAMPLE_PROFILE, auth: BEARER },
      { profile: "by-header", auth: `{ type: header, name: X-API-Key, entry: ${EXAMPLE_ENTRY} }` },
      ...ENCODED,
    ];
    const { f, api } = await startApi(world, auths.map(({ profile, auth }) => onExampleHost2(profile, `http://localhost:${port}`, { auth })).join(""), {});
    const unsendable: Unsendable[] = [];
    for (const character of NOT_IN_A_HEADER) {
      await programs.answer(`Cred${character}ential\nsecond line\n`, 0);
      for (const profile of [EXAMPLE_PROFILE, "by-header"]) {
        for (const { name, result } of await callsOn(f, profile)) unsendable.push({ profile, name: `${name}, ${JSON.stringify(character)}`, result });
      }
    }
    expect(await passRuns(world), "each call read the entry").toEqual(unsendable.map(() => READ_ENTRY));
    world.unsendable = unsendable;
    expect(api.seen).toEqual([]);
  },
);

Then("the call fails and nothing is sent", async (world: AuthWorld) => {
  const { f, api } = world.server;
  expect(world.unsendable).toHaveLength(4 * NOT_IN_A_HEADER.length);
  for (const { name, result } of world.unsendable) expect(result.isError, name).toBe(true);
  expect(api.seen).toEqual([]);

  const credential = `Cred${NOT_IN_A_HEADER.join("")}ential`;
  await (await programsOf(world)).answer(`${credential}\n`, 0);
  api.respond = issueTokens({});
  for (const { profile } of ENCODED) expectText(await callsOn(f, profile), OK);
  const [read, written, tokenRequest, ...withToken] = api.seen;
  if (read === undefined || written === undefined || tokenRequest === undefined) throw new Error("three requests with the Credential");
  expect([read, written].map(basicPair)).toEqual([`svc:${credential}`, `svc:${credential}`]);
  expect(basicPair(tokenRequest)).toBe("example-client:Cred%00%01%08%0D%1B%7F%C2%80%C3%A4%C3%BF%E2%82%ACential");
  expect(withToken).toHaveLength(2);
});

Then(
  /^for the API profile `example-host-2-app` with the entry `example-user\/example-host-2\/api\/example-host-2-app` the error is:$/,
  ({ unsendable }: AuthWorld, error: DocString) => {
    expectText(unsendable.filter(({ profile }) => profile === EXAMPLE_PROFILE), error.toString());
    expectText(unsendable.filter(({ profile }) => profile === "by-header"), error.toString().replace(`profile '${EXAMPLE_PROFILE}'`, "profile 'by-header'"));
  },
);

Given(/^a `client_credentials` profile \(the OAuth2 grant\)$/, async (world: ApiWorld) => {
  await callWith(world, CLIENT_CREDENTIALS, CREDENTIAL);
});

const TOKEN_REQUEST = {
  headers: { authorization: "Basic ZXhhbXBsZS1jbGllbnQ6UHctVGVzdC0xMjM=", accept: "application/json" },
  body: "grant_type=client_credentials",
};

const tokenRequests = ({ server: { api } }: ApiWorld) => api.seen.filter(({ url }) => url === TOKEN_PATH);

Then("the MCP server trades the client secret stored in `pass` for an Access token at the profile's `token_path`", (world: ApiWorld) => {
  const [request, ...calls] = world.server.api.seen;
  if (request === undefined) throw new Error("no request");
  expect(`${request.method} ${request.url}`).toBe(`POST ${TOKEN_PATH}`);
  expect(request.headers.host).toBe(`localhost:${world.server.api.port}`);
  expect(request.headers["content-type"]).toBe("application/x-www-form-urlencoded");
  expect({ headers: ownHeaders(request), body: request.body }).toEqual(TOKEN_REQUEST);
  expect(calls.map(({ method, url }) => `${method} ${url}`)).toEqual(["GET /a", "POST /a"]);
});

Then("then it sends `Authorization: Bearer <Access token>`", (world: ApiWorld) => {
  const [, ...calls] = world.server.api.seen;
  expect(calls.map(ownHeaders)).toEqual([{ authorization: "Bearer Access-Token-1" }, { authorization: "Bearer Access-Token-1" }]);
});

Then("no refresh token is used", async (world: ApiWorld) => {
  const { f, api } = world.server;
  const answer = api.respond;
  api.respond = (req, res) => {
    if (req.headers.authorization === "Bearer Access-Token-1") res.statusCode = 401;
    answer(req, res);
  };
  expectText(await callsOn(f, EXAMPLE_PROFILE), OK);
  const requests = tokenRequests(world);
  expect(requests, "the first Access token, and one after the 401").toHaveLength(2);
  for (const request of requests) expect({ headers: ownHeaders(request), body: request.body }).toEqual(TOKEN_REQUEST);
  expect(api.seen.at(-1)?.headers.authorization).toBe("Bearer Access-Token-2");
  expect(JSON.stringify(api.seen)).not.toContain("Refresh-Token");
});

Given("a `client_credentials` profile needs an Access token", (world: ApiWorld) => {
  world.tools = API_TOOLS;
});

Then("the MCP server sends the token request itself, through the forward, like any API call", async (world: ForwardWorld) => {
  const auths = { api_get: CLIENT_CREDENTIALS, api_write: CLIENT_CREDENTIALS };
  const calls = world.tools.map((tool) => ({ tool, profile: tool }));
  await expectSentByServer(world, auths, calls, [`POST ${TOKEN_PATH}`, "GET /a", `POST ${TOKEN_PATH}`, "POST /a"]);
  await expectNoProcessOnHost(world);
});

Then(
  /^the client authenticates with `client_secret_basic` only: `Authorization: Basic base64\(urlencode\(client_id\):urlencode\(secret\)\)`, as RFC 6749 section 2\.3\.1 requires$/,
  async (world: ApiWorld) => {
    await callWith(world, CLIENT_CREDENTIALS.replace("example-client", '"my client:1"'), "s3cr:t é+/&");
    const requests = tokenRequests(world);
    expect(requests).toHaveLength(1);
    for (const request of requests) {
      expect(ownHeaders(request)).toEqual({ authorization: "Basic bXkrY2xpZW50JTNBMTpzM2NyJTNBdCslQzMlQTklMkIlMkYlMjY=", accept: "application/json" });
      expect(request.body, "neither the client id nor the secret").toBe("grant_type=client_credentials");
    }
  },
);
