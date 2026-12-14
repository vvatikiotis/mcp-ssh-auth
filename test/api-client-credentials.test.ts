/**
 * API profiles with the OAuth2 `client_credentials` grant. As in api-get.test.ts, the local test sshd is the Host and
 * a small HTTP server on its loopback is both the token endpoint and the API; it records each request.
 */
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { type Fixture, type FixtureOptions, startFixture, textOf } from "./fixture.ts";
import { startSshd, type TestSshd } from "./sshd.ts";

const SECRET = "Client-Secret-77";
const TOKEN_PATH = "/realms/master/protocol/openid-connect/token";
/** A GUI pinentry in the fixture's ~/.gnupg/gpg-agent.conf, so reading is allowed. */
const GUI_PINENTRY = "pinentry-program /opt/homebrew/bin/pinentry-mac\n";

interface SeenRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  body: string;
}

interface TestServer {
  readonly port: number;
  readonly seen: SeenRequest[];
  /** Answers requests to TOKEN_PATH, once the whole body has arrived. */
  token: (req: SeenRequest, res: ServerResponse) => void;
  /** Answers every other request. */
  api: (req: SeenRequest, res: ServerResponse) => void;
  readonly aborted: SeenRequest[];
}

/** Issues `token-1`, `token-2`, … in turn, valid for an hour. */
let issued = 0;
const issueTokens = (_req: SeenRequest, res: ServerResponse) => {
  issued++;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ access_token: `Access-Token-${issued}`, token_type: "Bearer", expires_in: 3600 }));
};
const answerOk = (_req: SeenRequest, res: ServerResponse) => res.end("ok");

let sshd: TestSshd;
let server: TestServer;
let httpServer: Server;
let scratch: string;

beforeAll(async () => {
  sshd = await startSshd();
  scratch = await mkdtemp(join(tmpdir(), "sst-apicc-"));
  const state: TestServer = { port: 0, seen: [], aborted: [], token: issueTokens, api: answerOk };
  httpServer = createServer((req, res) => {
    const request: SeenRequest = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: "" };
    state.seen.push(request);
    res.on("close", () => {
      if (!res.writableFinished) state.aborted.push(request);
    });
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (request.body += chunk));
    req.on("end", () => (request.url === TOKEN_PATH ? state.token : state.api)(request, res));
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  server = Object.assign(state, { port: (httpServer.address() as AddressInfo).port });
});
afterAll(async () => {
  httpServer.closeAllConnections();
  await new Promise((r) => httpServer.close(r));
  await sshd.stop();
  await rm(scratch, { recursive: true, force: true });
});

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
  server.seen.length = 0;
  server.aborted.length = 0;
  server.token = issueTokens;
  server.api = answerOk;
  issued = 0;
});

/** A fake `pass` that records its arguments and prints `output` exactly. */
const fakePass = async (output: string) => {
  const folder = await mkdtemp(join(scratch, "bin-"));
  const path = join(folder, "pass");
  await writeFile(join(folder, "output"), output);
  await writeFile(path, `#!/bin/sh\necho "$*" >> '${folder}/runs'\ncat '${folder}/output'\n`);
  await chmod(path, 0o755);
  const runs = async () => (await readFile(join(folder, "runs"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { path, runs };
};

interface StartOptions {
  readonly clientId?: string;
  /** What the fake pass prints; default: SECRET and a second line. */
  readonly entry?: string;
  readonly fixture?: Partial<FixtureOptions>;
}

const ccProfile = (clientId: string) =>
  `  kc:\n    host: vm1\n    base_url: http://localhost:${server.port}\n    auth:\n      type: client_credentials\n` +
  `      token_path: ${TOKEN_PATH}\n      client_id: "${clientId}"\n      entry: api/kc\n    deny_paths: []\n`;

const start = async (options: StartOptions = {}) => {
  const pass = await fakePass(options.entry ?? `${SECRET}\nsecond line\n`);
  fixture = await startFixture({
    config: `hosts:\n  vm1: { sudo: false }\npass_path: ${pass.path}\napi:\n${ccProfile(options.clientId ?? "ssh-secrets-mcp")}`,
    sshConfig: sshd.hostBlock("vm1"),
    gpgAgentConf: GUI_PINENTRY,
    ...options.fixture,
  });
  const f = fixture;
  const connected = await f.callTool("ssh_connect", { host: "vm1", address: sshd.address });
  expect(textOf(connected)).toMatch(/^Connected to 'vm1'/);
  return { f, pass };
};

const tokenRequests = () => server.seen.filter((r) => r.url === TOKEN_PATH);
const apiRequests = () => server.seen.filter((r) => r.url !== TOKEN_PATH);

describe("token exchange", () => {
  test("trades the client secret for an Access token at token_path, then calls the API with it", async () => {
    server.api = (_req, res) => res.end('{"realms":[]}');
    const { f, pass } = await start();

    const result = await f.callTool("api_get", { profile: "kc", path: "/admin/realms" });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe('HTTP 200 OK\n{"realms":[]}');

    expect(server.seen.map((r) => `${r.method} ${r.url}`)).toEqual([`POST ${TOKEN_PATH}`, "GET /admin/realms"]);
    const [token, call] = server.seen;
    expect(token?.headers.host).toBe(`localhost:${server.port}`);
    // base64("ssh-secrets-mcp:Client-Secret-77")
    expect(token?.headers.authorization).toBe("Basic c3NoLXNlY3JldHMtbWNwOkNsaWVudC1TZWNyZXQtNzc=");
    expect(token?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(token?.body).toBe("grant_type=client_credentials");
    expect(call?.headers.authorization).toBe("Bearer Access-Token-1");
    expect(await pass.runs()).toEqual(["show -- api/kc"]);
  });
});

describe("client_secret_basic", () => {
  test("form-urlencodes the client id and the secret before base64", async () => {
    const { f } = await start({ clientId: "my client:1", entry: "s3cr:t é+/&\n" });
    expect(textOf(await f.callTool("api_get", { profile: "kc", path: "/a" }))).toBe("HTTP 200 OK\nok");
    // base64("my+client%3A1:s3cr%3At+%C3%A9%2B%2F%26")
    expect(tokenRequests()[0]?.headers.authorization).toBe("Basic bXkrY2xpZW50JTNBMTpzM2NyJTNBdCslQzMlQTklMkIlMkYlMjY=");
  });
});

describe("the Access token", () => {
  test("is reused by later calls until it expires", async () => {
    const { f } = await start();
    await f.callTool("api_get", { profile: "kc", path: "/a" });
    await f.callTool("api_write", { profile: "kc", method: "POST", path: "/b", body: "{}" });
    expect(tokenRequests()).toHaveLength(1);
    expect(apiRequests().map((r) => r.headers.authorization)).toEqual(["Bearer Access-Token-1", "Bearer Access-Token-1"]);
  });

  test("once expired, a new one is requested before the call", async () => {
    server.token = (_req, res) => {
      issued++;
      res.end(JSON.stringify({ access_token: `Access-Token-${issued}`, token_type: "bearer", expires_in: 1 }));
    };
    const { f } = await start();
    await f.callTool("api_get", { profile: "kc", path: "/a" });
    await new Promise((r) => setTimeout(r, 1_200));
    expect(textOf(await f.callTool("api_get", { profile: "kc", path: "/b" }))).toBe("HTTP 200 OK\nok");
    expect(server.seen.map((r) => `${r.url} ${r.headers.authorization?.split(" ")[0]}`)).toEqual([
      `${TOKEN_PATH} Basic`,
      "/a Bearer",
      `${TOKEN_PATH} Basic`,
      "/b Bearer",
    ]);
    expect(apiRequests().map((r) => r.headers.authorization)).toEqual(["Bearer Access-Token-1", "Bearer Access-Token-2"]);
  });

  test("a 401 on a held token gets one new token and one repeat of the call, body included", async () => {
    const { f } = await start();
    await f.callTool("api_get", { profile: "kc", path: "/a" });
    server.api = (req, res) => {
      res.statusCode = req.headers.authorization === "Bearer Access-Token-1" ? 401 : 201;
      res.end(res.statusCode === 401 ? "expired" : `created ${req.body}`);
    };
    const result = await f.callTool("api_write", { profile: "kc", method: "POST", path: "/b", body: '{"x":1}' });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe('HTTP 201 Created\ncreated {"x":1}');
    expect(server.seen.map((r) => `${r.method} ${r.url}`)).toEqual([`POST ${TOKEN_PATH}`, "GET /a", "POST /b", `POST ${TOKEN_PATH}`, "POST /b"]);
    expect(apiRequests().map((r) => r.body)).toEqual(["", '{"x":1}', '{"x":1}']);
  });

  test("a second 401 is returned as the result, with no third try", async () => {
    const { f } = await start();
    await f.callTool("api_get", { profile: "kc", path: "/a" });
    server.api = (_req, res) => {
      res.statusCode = 401;
      res.end("no");
    };
    const result = await f.callTool("api_get", { profile: "kc", path: "/b" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("HTTP 401 Unauthorized\nno");
    expect(tokenRequests()).toHaveLength(2);
    expect(apiRequests()).toHaveLength(3);
  });

  test("a 401 on a token fetched in the same call is returned without another token request", async () => {
    server.api = (_req, res) => {
      res.statusCode = 401;
      res.end("client lacks a role");
    };
    const { f } = await start();
    const result = await f.callTool("api_get", { profile: "kc", path: "/a" });
    expect(textOf(result)).toBe("HTTP 401 Unauthorized\nclient lacks a role");
    expect(tokenRequests()).toHaveLength(1);
    expect(apiRequests()).toHaveLength(1);
  });
});

describe("a failed token request", () => {
  test("fails the call with the token endpoint's status and body, and nothing is sent to the API", async () => {
    server.token = (_req, res) => {
      res.statusCode = 401;
      res.setHeader("Content-Type", "application/json");
      res.end('{"error":"invalid_client"}');
    };
    const { f } = await start();
    const result = await f.callTool("api_get", { profile: "kc", path: "/a" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`The token request to API profile 'kc' failed: HTTP 401 Unauthorized\n{"error":"invalid_client"}`);
    expect(apiRequests()).toEqual([]);
  });

  test("a successful token response without an access_token fails the call and is not shown", async () => {
    server.token = (_req, res) => res.end('{"note":"private detail"}');
    const { f } = await start();
    const result = await f.callTool("api_get", { profile: "kc", path: "/a" });
    expect(textOf(result)).toBe(
      "The token endpoint of API profile 'kc' answered HTTP 200 without a usable access_token; its response is not shown.",
    );
    expect(apiRequests()).toEqual([]);
  });

  test("a token type other than Bearer fails the call", async () => {
    server.token = (_req, res) => res.end('{"access_token":"Access-Token-x","token_type":"mac"}');
    const { f } = await start();
    const result = await f.callTool("api_get", { profile: "kc", path: "/a" });
    expect(textOf(result)).toBe(
      "The token endpoint of API profile 'kc' answered HTTP 200 with a token_type other than Bearer; its response is not shown.",
    );
    expect(apiRequests()).toEqual([]);
  });

  test("the 15 s timeout applies to the token request too", async () => {
    server.token = () => {};
    const { f } = await start({ fixture: { apiTimeoutMs: 1_000 } });
    const result = await f.callTool("api_get", { profile: "kc", path: "/a" });
    expect(textOf(result)).toBe("The token request to API profile 'kc' timed out after 1 s.");
    await expect.poll(() => server.aborted.map((r) => r.url)).toEqual([TOKEN_PATH]);
    expect(apiRequests()).toEqual([]);
  });
});

describe("Withheld output", () => {
  const WITHHELD =
    "Output withheld: it contained a Credential or Access token used in this call. API profile 'kc' is now blocked until the MCP server restarts; the Connection to 'vm1' stays open.";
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
