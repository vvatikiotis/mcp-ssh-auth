/**
 * API profiles with the OAuth2 `client_credentials` grant. As in api-get.test.ts, the local test sshd is the Host and
 * a small HTTP server on its loopback is both the token endpoint and the API; it records each request.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { answerOk, connectExampleHost4, fakePass, type Respond, startApiFixture, startTestApi, type TestApi } from "./api-server.ts";
import { type Fixture, textOf } from "./fixture.ts";
import { startSshd, type TestSshd } from "./sshd.ts";

const SECRET = "Client-Secret-77";
const TOKEN_PATH = "/realms/master/protocol/openid-connect/token";

/** One HTTP server plays both the token endpoint and the API. */
interface TestServer extends TestApi {
  /** Answers requests to TOKEN_PATH, once the whole body has arrived. */
  token: Respond;
  /** Answers every other request. */
  api: Respond;
}

/** Issues `token-1`, `token-2`, … in turn, valid for an hour. */
let issued = 0;
const issueTokens: Respond = (_req, res) => {
  issued++;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ access_token: `Access-Token-${issued}`, token_type: "Bearer", expires_in: 3600 }));
};

let sshd: TestSshd;
let server: TestServer;
let scratch: string;

beforeAll(async () => {
  sshd = await startSshd();
  scratch = await mkdtemp(join(tmpdir(), "sst-apicc-"));
  const base = await startTestApi((req, res) => (req.url === TOKEN_PATH ? server.token : server.api)(req, res));
  server = Object.assign(base, { token: issueTokens, api: answerOk });
});
afterAll(async () => {
  await server.stop();
  await sshd.stop();
  await rm(scratch, { recursive: true, force: true });
});

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
  server.reset();
  server.token = issueTokens;
  server.api = answerOk;
  issued = 0;
});

const ccProfile = () =>
  `  kc:\n    host: example-host-4\n    base_url: http://localhost:${server.port}\n    auth:\n      type: client_credentials\n` +
  `      token_path: ${TOKEN_PATH}\n      client_id: ssh-secrets-mcp\n      entry: api/kc\n    deny_paths: []\n`;

const start = async () => {
  const pass = await fakePass(scratch, `${SECRET}\nsecond line\n`);
  fixture = await startApiFixture(sshd, pass.path, ccProfile());
  await connectExampleHost4(fixture, sshd);
  return { f: fixture };
};

const tokenRequests = () => server.seen.filter((r) => r.url === TOKEN_PATH);

describe("Withheld output", () => {
  const WITHHELD =
    "Output withheld: it contained a Credential or Access token used in this call. API profile 'kc' is now blocked until the MCP server restarts; the Connection to 'example-host-4' stays open.";
  const BLOCKED = "API profile 'kc' is blocked after a leaked Credential or Access token, until the MCP server restarts.";

  test.each([
    { name: "the client secret", leak: `secret was ${SECRET}` },
    { name: "base64(urlencode(client_id):urlencode(secret))", leak: "you sent c3NoLXNlY3JldHMtbWNwOkNsaWVudC1TZWNyZXQtNzc=" },
  ])("a failed token response holding $name is withheld, and the profile blocked", async ({ leak }) => {
    server.token = (_req, res) => {
      res.statusCode = 400;
      res.end(leak);
    };
    const { f } = await start();
    expect(textOf(await f.callTool("api_get", { profile: "kc", path: "/a" }))).toBe(WITHHELD);
    expect(textOf(await f.callTool("api_get", { profile: "kc", path: "/a" }))).toBe(BLOCKED);
    expect(tokenRequests()).toHaveLength(1);
  });

  test.each([
    { name: "the client secret", leak: () => `secret was ${SECRET}` },
    { name: "the basic form", leak: () => "c3NoLXNlY3JldHMtbWNwOkNsaWVudC1TZWNyZXQtNzc=" },
    { name: "the Access token", leak: () => '{"seen":"Access-Token-1"}' },
  ])("an API response holding $name is withheld, and the profile blocked", async ({ leak }) => {
    server.api = (_req, res) => res.end(leak());
    const { f } = await start();
    expect(textOf(await f.callTool("api_get", { profile: "kc", path: "/a" }))).toBe(WITHHELD);
    expect(textOf(await f.callTool("api_get", { profile: "kc", path: "/a" }))).toBe(BLOCKED);
  });

  test("a held Access token in a later response is withheld too", async () => {
    const { f } = await start();
    expect(textOf(await f.callTool("api_get", { profile: "kc", path: "/a" }))).toBe("HTTP 200 OK\nok");
    server.api = (_req, res) => res.end("token Access-Token-1");
    expect(textOf(await f.callTool("api_get", { profile: "kc", path: "/b" }))).toBe(WITHHELD);
  });

  test("after a 401 and a new token, a response holding the rejected token is withheld", async () => {
    const { f } = await start();
    await f.callTool("api_get", { profile: "kc", path: "/a" });
    server.api = (req, res) => {
      res.statusCode = req.headers.authorization === "Bearer Access-Token-1" ? 401 : 200;
      res.end(res.statusCode === 401 ? "expired" : "old one was Access-Token-1");
    };
    expect(textOf(await f.callTool("api_get", { profile: "kc", path: "/b" }))).toBe(WITHHELD);
  });

  test("a truncated API body that starts with a suffix of the Access token is withheld", async () => {
    const token = "Access-Token-1";
    const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}`);
    server.api = (_req, res) => res.end(`${token.slice(0, -4)}\n${token.slice(-4)}${lines.join("\n")}`);
    const { f } = await start();
    expect(textOf(await f.callTool("api_get", { profile: "kc", path: "/long" }))).toBe(WITHHELD);
  });
});
