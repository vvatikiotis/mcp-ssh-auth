/**
 * api_write with a bearer API profile. As in api-get.test.ts, the local test sshd is the Host and a small HTTP server
 * on its loopback is the API; it records each request's method, path, headers and body.
 */
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { type Fixture, type FixtureOptions, startFixture, textOf } from "./fixture.ts";
import { startSshd, type TestSshd } from "./sshd.ts";

const CREDENTIAL = "Bearer-Test-Credential-42";
/** A GUI pinentry in the fixture's ~/.gnupg/gpg-agent.conf, so reading is allowed. */
const GUI_PINENTRY = "pinentry-program /opt/homebrew/bin/pinentry-mac\n";

interface SeenRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  body: string;
}

interface TestApi {
  readonly port: number;
  readonly seen: SeenRequest[];
  /** Called once the whole request body has arrived. */
  respond: (req: SeenRequest, res: ServerResponse) => void;
  /** Requests whose connection closed before an answer. */
  readonly aborted: SeenRequest[];
}

const defaultRespond = (_req: SeenRequest, res: ServerResponse) => res.end("ok");

let sshd: TestSshd;
let api: TestApi;
let apiServer: Server;
let scratch: string;

beforeAll(async () => {
  sshd = await startSshd();
  scratch = await mkdtemp(join(tmpdir(), "sst-apiw-"));
  const state: TestApi = { port: 0, seen: [], aborted: [], respond: defaultRespond };
  apiServer = createServer((req, res) => {
    const request: SeenRequest = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: "" };
    state.seen.push(request);
    res.on("close", () => {
      if (!res.writableFinished) state.aborted.push(request);
    });
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (request.body += chunk));
    req.on("end", () => state.respond(request, res));
  });
  await new Promise<void>((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  api = Object.assign(state, { port: (apiServer.address() as AddressInfo).port });
});
afterAll(async () => {
  apiServer.closeAllConnections();
  await new Promise((r) => apiServer.close(r));
  await sshd.stop();
  await rm(scratch, { recursive: true, force: true });
});

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
  api.seen.length = 0;
  api.aborted.length = 0;
  api.respond = defaultRespond;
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

const appProfile = (denyPaths = "[]") =>
  `  app:\n    host: vm1\n    base_url: http://localhost:${api.port}\n    auth: { type: bearer, entry: api/app }\n    deny_paths: ${denyPaths}\n`;

const start = async (options: { api?: string; fixture?: Partial<FixtureOptions> } = {}) => {
  const pass = await fakePass(`${CREDENTIAL}\nsecond line\n`);
  fixture = await startFixture({
    config: `hosts:\n  vm1: { sudo: false }\npass_path: ${pass.path}\napi:\n${options.api ?? appProfile()}`,
    sshConfig: sshd.hostBlock("vm1"),
    gpgAgentConf: GUI_PINENTRY,
    ...options.fixture,
  });
  const f = fixture;
  const connected = await f.callTool("ssh_connect", { host: "vm1", address: sshd.address });
  expect(textOf(connected)).toMatch(/^Connected to 'vm1'/);
  return { f, pass };
};

describe("api_write on a bearer API profile", () => {
  test("POST with a body and no content_type sends it as application/json with the Credential, and returns status then body", async () => {
    api.respond = (_req, res) => {
      res.statusCode = 201;
      res.setHeader("Location", "/users/7");
      res.end('{"id":7}');
    };
    const { f } = await start();
    const result = await f.callTool("api_write", { profile: "app", method: "POST", path: "/users", body: '{"name":"a"}' });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe('HTTP 201 Created\n{"id":7}');
    expect(api.seen).toHaveLength(1);
    expect(api.seen[0]).toMatchObject({ method: "POST", url: "/users", body: '{"name":"a"}' });
    expect(api.seen[0]?.headers).toMatchObject({
      host: `localhost:${api.port}`,
      authorization: `Bearer ${CREDENTIAL}`,
      "content-type": "application/json",
      "content-length": "12",
    });
  });

  test("a body is sent with the content_type given", async () => {
    const { f } = await start();
    const body = "name=a&x=%20";
    const result = await f.callTool("api_write", {
      profile: "app",
      method: "PUT",
      path: "/users/7",
      body,
      content_type: "application/x-www-form-urlencoded",
    });
    expect(textOf(result)).toBe("HTTP 200 OK\nok");
    expect(api.seen[0]).toMatchObject({ method: "PUT", url: "/users/7", body });
    expect(api.seen[0]?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
  });

  test.each(["DELETE", "POST", "PATCH"])("%s without a body sends no body and no Content-Type", async (method) => {
    const { f } = await start();
    const result = await f.callTool("api_write", { profile: "app", method, path: "/users/7" });
    expect(textOf(result)).toBe("HTTP 200 OK\nok");
    expect(api.seen[0]).toMatchObject({ method, url: "/users/7", body: "" });
    expect(api.seen[0]?.headers["content-type"]).toBeUndefined();
    expect(api.seen[0]?.headers.authorization).toBe(`Bearer ${CREDENTIAL}`);
  });

  test("content_type without a body fails without sending anything", async () => {
    const { f, pass } = await start();
    const result = await f.callTool("api_write", { profile: "app", method: "POST", path: "/users", content_type: "text/plain" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("content_type is set but there is no body. Nothing was sent.");
    expect(api.seen).toEqual([]);
    expect(await pass.runs()).toEqual([]);
    expect(await readdir(f.controlDir)).toHaveLength(1);
  });
});

describe("only method, path, body and content_type can be set", () => {
  test.each([
    { name: "a headers argument", args: { method: "POST", headers: { Authorization: "Bearer mine" } } },
    { name: "a method other than POST, PUT, PATCH or DELETE", args: { method: "GET" } },
    { name: "a lowercase method", args: { method: "post" } },
    { name: "a body that is not text", args: { method: "POST", body: { name: "a" } } },
  ])("$name fails without sending anything", async ({ args }) => {
    const { f, pass } = await start();
    const result = await f.callTool("api_write", { profile: "app", path: "/users", ...args });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^Invalid arguments for api_write: /);
    expect(api.seen).toEqual([]);
    expect(await pass.runs()).toEqual([]);
  });

  test.each(["text/plain\r\nAuthorization: Bearer mine", "text/plain\nX-Extra: 1", "text/\u0000plain", "text/plain; x=\u20ac"])(
    "a content_type with a character outside printable ASCII (%j) fails without sending anything",
    async (contentType) => {
      const { f, pass } = await start();
      const result = await f.callTool("api_write", {
        profile: "app",
        method: "POST",
        path: "/users",
        body: "x",
        content_type: contentType,
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe("content_type must hold only printable ASCII characters. Nothing was sent.");
      expect(api.seen).toEqual([]);
      expect(await pass.runs()).toEqual([]);
    },
  );
});

describe("path checks, responses and Withheld output as api_get", () => {
  test("a path that fails a check, or is blocked by deny_paths after normalising, is refused before anything is sent", async () => {
    const { f, pass } = await start({ api: appProfile('["/admin/**"]') });
    const bad = await f.callTool("api_write", { profile: "app", method: "POST", path: "@evil.example/", body: "{}" });
    expect(textOf(bad)).toBe("path must start with '/'. Nothing was sent.");
    const denied = await f.callTool("api_write", { profile: "app", method: "DELETE", path: "/users/%2e%2e/Admin/x" });
    expect(denied.isError).toBe(true);
    expect(textOf(denied)).toBe("path '/Admin/x' is blocked by deny_paths entry '/admin/**'. Nothing was sent.");
    expect(api.seen).toEqual([]);
    expect(await pass.runs()).toEqual([]);
    expect(await readdir(f.controlDir)).toHaveLength(1);

    await f.callTool("api_write", { profile: "app", method: "PATCH", path: "/users/./7//x?y=1", body: "{}" });
    expect(api.seen.map((r) => r.url)).toEqual(["/users/7/x?y=1"]);
  });

  test("a 4xx status is an error result with the status and body", async () => {
    api.respond = (_req, res) => {
      res.statusCode = 409;
      res.end("exists");
    };
    const { f } = await start();
    const result = await f.callTool("api_write", { profile: "app", method: "POST", path: "/users", body: "{}" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("HTTP 409 Conflict\nexists");
  });

  test("a response holding the Credential is withheld, and the profile blocked", async () => {
    api.respond = (req, res) => res.end(`echo: ${req.body}`);
    const { f } = await start();
    const leak = await f.callTool("api_write", { profile: "app", method: "POST", path: "/echo", body: `guess ${CREDENTIAL}` });
    expect(textOf(leak)).toBe(
      "Output withheld: it contained a Credential or Access token used in this call. API profile 'app' is now blocked until the MCP server restarts; the Connection to 'vm1' stays open.",
    );
    const again = await f.callTool("api_write", { profile: "app", method: "DELETE", path: "/users/7" });
    expect(textOf(again)).toBe("API profile 'app' is blocked after a leaked Credential or Access token, until the MCP server restarts.");
    expect(api.seen).toHaveLength(1);
  });
});

describe("timeout and abort", () => {
  test("a request with no answer in time fails, says the API may still have applied the change, and the API sees it cancelled", async () => {
    const { f } = await start({ fixture: { apiTimeoutMs: 1_000 } });
    api.respond = () => {};
    const result = await f.callTool("api_write", { profile: "app", method: "POST", path: "/slow", body: "{}" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "The request to API profile 'app' timed out after 1 s. The API may still have applied the change; check before repeating it.",
    );
    await expect.poll(() => api.aborted.map((r) => r.url)).toEqual(["/slow"]);
  });

  test("a connection dropped after the API read the request also says the API may still have applied the change", async () => {
    const { f } = await start();
    api.respond = (_req, res) => res.socket?.destroy();
    const result = await f.callTool("api_write", { profile: "app", method: "DELETE", path: "/users/7" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "The request to API profile 'app' failed: socket hang up. The API may still have applied the change; check before repeating it.",
    );
  });

  test("a Connection that vanished during the request also says the API may still have applied the change", async () => {
    const { f } = await start();
    let closed: Promise<unknown> | undefined;
    api.respond = () => {
      closed = f.callTool("ssh_close", { host: "vm1" });
    };
    const result = await f.callTool("api_write", { profile: "app", method: "PUT", path: "/users/7", body: "{}" });
    await closed;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "The Connection to 'vm1' vanished; the request to API profile 'app' may not have been sent, and ssh did not log in again. Call ssh_connect to open a new Connection. The API may still have applied the change; check before repeating it.",
    );
  });

  test("aborting the tool call cancels the request", async () => {
    const { f } = await start();
    api.respond = () => {};
    const abort = new AbortController();
    const call = f.callTool("api_write", { profile: "app", method: "POST", path: "/slow", body: "{}" }, abort.signal);
    await expect.poll(() => api.seen.length).toBe(1);
    abort.abort();
    await expect(call).rejects.toThrow();
    await expect.poll(() => api.aborted.map((r) => r.url)).toEqual(["/slow"]);
  });
});

test("api_write is listed without readOnlyHint, and its description says a timed-out or aborted call may have applied the change", async () => {
  const { f } = await start();
  const { tools } = await f.client.listTools();
  const listing = tools.find((t) => t.name === "api_write");
  expect(listing?.annotations?.readOnlyHint).toBeUndefined();
  expect(listing?.description).toContain(
    "If the call fails after sending, times out or is aborted, the API may still have applied the change; check before repeating it.",
  );
});

