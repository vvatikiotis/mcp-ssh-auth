/**
 * Step definitions of the scenarios of `features/api.feature` on the `base_url` of an API profile, and on a redirect of
 * its API. A redirect leads back to the same API, by a path or by another name of the loopback, so a request that follows
 * it shows there.
 */
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { type ApiWorld, CLIENT_CREDENTIALS, issueTokens, OK, onExampleHost2, startApi, TOKEN_PATH } from "./api-calls.ts";
import { withFiles } from "./api-https.ts";
import { badField, type BadProfilesWorld, callApi, callsOn, EXAMPLE_PROFILE, expectBadProfiles } from "./config.ts";
import { expectText } from "./example-hosts.ts";
import { httpsApi, testApi } from "./servers.ts";

const REDIRECTS: ReadonlyMap<number, string> = new Map([
  [301, "Moved Permanently"],
  [302, "Found"],
  [303, "See Other"],
  [307, "Temporary Redirect"],
  [308, "Permanent Redirect"],
]);

Then("the MCP server's HTTP client follows no redirects", async (world: ApiWorld) => {
  const { port } = await testApi();
  const url = `http://localhost:${port}`;
  const profiles = onExampleHost2("with-credential", url, {}) + onExampleHost2("with-token", url, { auth: CLIENT_CREDENTIALS });
  const { f, api } = await startApi(world, profiles, {});
  for (const [status, text] of REDIRECTS) {
    for (const location of ["/elsewhere", `http://127.0.0.1:${port}/elsewhere`]) {
      api.seen.length = 0;
      api.respond = (_req, res) => res.writeHead(status, { Location: location }).end("moved");
      for (const tool of world.tools) {
        const answer = `HTTP ${status} ${text}\nmoved`;
        const onApi = await callApi(f, tool, "with-credential");
        expect(onApi.result.isError ?? false, answer).toBe(false);
        expectText([onApi], answer);
        const onTokenRequest = await callApi(f, tool, "with-token");
        expect(onTokenRequest.result.isError, answer).toBe(true);
        expectText([onTokenRequest], `The token request to API profile 'with-token' failed: ${answer}`);
      }
      expect(api.seen.map((request) => `${request.method} ${request.url}`), `${status} to ${location}`).toEqual([
        "GET /a",
        `POST ${TOKEN_PATH}`,
        "POST /a",
        `POST ${TOKEN_PATH}`,
      ]);
    }
  }
});

Given("an API profile", (world: BadProfilesWorld) => {
  const others = ["ftp://localhost/", "ws://localhost:8080", "wss://localhost", "file:///etc/hosts", "unix:/var/run/app.sock", "data:text/plain,ok", "ssh://localhost", "localhost:8080"];
  world.badProfiles = [
    ...others.map((url) => badField("base_url", url, "must be an http or https URL")),
    ...["//localhost:8080", "/var/run/app.sock", "http://"].map((url) => badField("base_url", url, `'${url}' is not a valid URL`)),
  ];
});

Then("the MCP server's HTTP client accepts only `http` and `https` base URLs", async (world: ApiWorld) => {
  await expectBadProfiles(world);
  const [http, https] = [await testApi(), await httpsApi()];
  const urls = {
    "by-http": `http://localhost:${http.port}`,
    "by-http-in-capitals": `HTTP://localhost:${http.port}`,
    "by-https": `https://localhost:${https.port}`,
    "by-https-in-capitals": `HTTPS://localhost:${https.port}`,
  };
  const isHttps = (profile: string) => profile.startsWith("by-https");
  const profiles = Object.entries(urls).map(([name, url]) => onExampleHost2(name, url, isHttps(name) ? { ca_file: "ca.pem" } : {}));
  const { f } = await startApi(world, profiles.join(""), withFiles({ "ca.pem": https.ca }));
  for (const profile of Object.keys(urls)) expectText(await callsOn(f, profile), isHttps(profile) ? "HTTP 200 OK\nsecure ok" : OK);
});

Given("a `base_url` with a user name or password, a query string or a fragment", (world: BadProfilesWorld) => {
  const withUser = ["user@localhost", "user:password@localhost", ":password@localhost"].map((rest) => ({ rest, problem: "must not hold a user name or password" }));
  const withMore = ["localhost:8080?a=b", "localhost/api?", "localhost/#part", "localhost/api#"].map((rest) => ({ rest, problem: "must not have a query string or fragment" }));
  world.badProfiles = ["http", "https"].flatMap((scheme) => [...withUser, ...withMore].map(({ rest, problem }) => badField("base_url", `${scheme}://${rest}`, problem)));
});

Given(/^a path in `base_url` \(for example `http:\/\/localhost:8080(\/api)`\)$/, async (world: ApiWorld, path: string) => {
  const { port } = await testApi();
  const url = `http://localhost:${port}`;
  const profiles =
    onExampleHost2(EXAMPLE_PROFILE, `${url}${path}`, {}) +
    onExampleHost2("ends-with-a-slash", `${url}${path}/`, {}) +
    onExampleHost2("longer", `${url}${path}/v2`, {}) +
    onExampleHost2("with-token", `${url}${path}`, { auth: CLIENT_CREDENTIALS }) +
    onExampleHost2("only-a-slash", `${url}/`, {});
  await startApi(world, profiles, {});
});

Then("it goes in front of every request's `path`", async (world: ApiWorld) => {
  const { f, api } = world.server;
  const issue = issueTokens({});
  api.respond = (req, res) => issue({ ...req, url: req.url.replace(/^\/api/, "") }, res);
  const both = (path: string) => [`GET ${path}`, `POST ${path}`];
  const profiles = {
    [EXAMPLE_PROFILE]: both("/api/a"),
    "ends-with-a-slash": both("/api/a"),
    longer: both("/api/v2/a"),
    "with-token": [`POST /api${TOKEN_PATH}`, ...both("/api/a")],
    "only-a-slash": both("/a"),
  };
  for (const [profile, sent] of Object.entries(profiles)) {
    const before = api.seen.length;
    expectText(await callsOn(f, profile), OK);
    expect(api.seen.slice(before).map(({ method, url }) => `${method} ${url}`), profile).toEqual(sent);
  }
  expectText([{ name: "a query string", result: await f.callTool("api_get", { profile: EXAMPLE_PROFILE, path: "/b/c?d=/e" }) }], OK);
  expect(api.seen.at(-1)?.url).toBe("/api/b/c?d=/e");
});
