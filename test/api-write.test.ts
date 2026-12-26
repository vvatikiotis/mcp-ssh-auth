/**
 * api_write with a bearer API profile. As in api-get.test.ts, the local test sshd is the Host and a small HTTP server
 * on its loopback is the API; it records each request's method, path, headers and body.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { connectExampleHost4, fakePass, startApiFixture, startTestApi, type TestApi } from "./api-server.ts";
import { elapse, type Fixture, type FixtureOptions, testClock, textOf } from "./fixture.ts";
import { startSshd, type TestSshd } from "./sshd.ts";

const CREDENTIAL = "Bearer-Test-Credential-42";

let sshd: TestSshd;
let api: TestApi;
let scratch: string;

beforeAll(async () => {
  sshd = await startSshd();
  scratch = await mkdtemp(join(tmpdir(), "sst-apiw-"));
  api = await startTestApi();
});
afterAll(async () => {
  await api.stop();
  await sshd.stop();
  await rm(scratch, { recursive: true, force: true });
});

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
  api.reset();
});

const appProfile = (denyPaths = "[]") =>
  `  app:\n    host: example-host-4\n    base_url: http://localhost:${api.port}\n    auth: { type: bearer, entry: api/app }\n    deny_paths: ${denyPaths}\n`;

const start = async (options: { api?: string; fixture?: Partial<FixtureOptions> } = {}) => {
  const pass = await fakePass(scratch, `${CREDENTIAL}\nsecond line\n`);
  fixture = await startApiFixture(sshd, pass.path, options.api ?? appProfile(), options.fixture);
  await connectExampleHost4(fixture, sshd);
  return { f: fixture, pass };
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

  test("an empty string is a body: it is sent with its Content-Type, default or given", async () => {
    const { f } = await start();
    await f.callTool("api_write", { profile: "app", method: "POST", path: "/users", body: "" });
    const typed = await f.callTool("api_write", { profile: "app", method: "PUT", path: "/users/7", body: "", content_type: "text/plain" });
    expect(textOf(typed)).toBe("HTTP 200 OK\nok");
    expect(api.seen).toHaveLength(2);
    expect(api.seen[0]).toMatchObject({ method: "POST", url: "/users", body: "" });
    expect(api.seen[0]?.headers).toMatchObject({ "content-type": "application/json", "content-length": "0" });
    expect(api.seen[1]?.headers).toMatchObject({ "content-type": "text/plain", "content-length": "0" });
  });

  test("content_type without a body fails without sending anything", async () => {
    const { f, pass } = await start();
    const result = await f.callTool("api_write", { profile: "app", method: "POST", path: "/users", content_type: "text/plain" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("content_type is set but there is no body. Nothing was sent.");
    expect(api.seen).toEqual([]);
    expect(await pass.runs()).toEqual([]);
    expect(await f.sockets()).toHaveLength(1);
  });
});

describe("only method, path, body and content_type can be set", () => {
  test.each([
    { name: "a headers argument", args: { method: "POST", headers: { Authorization: "Bearer mine" } } },
    { name: "a method other than POST, PUT, PATCH, DELETE or GET", args: { method: "HEAD" } },
    { name: "a body that is not text", args: { method: "POST", body: { name: "a" } } },
  ])("$name fails without sending anything", async ({ args }) => {
    const { f, pass } = await start();
    const result = await f.callTool("api_write", { profile: "app", path: "/users", ...args });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^Invalid arguments for api_write: /);
    expect(api.seen).toEqual([]);
    expect(await pass.runs()).toEqual([]);
  });

  test.each(["GET", "get", "Get"])("method %j fails, saying to use api_get, without sending anything", async (method) => {
    const { f, pass } = await start();
    const result = await f.callTool("api_write", { profile: "app", method, path: "/users" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("api_write does not send GET; use api_get. Nothing was sent.");
    expect(api.seen).toEqual([]);
    expect(await pass.runs()).toEqual([]);
  });

  test.each([
    ["post", "POST"],
    ["Patch", "PATCH"],
    ["put", "PUT"],
    ["delete", "DELETE"],
  ])("method %j fails, giving the method in capitals, without sending anything", async (method, capitals) => {
    const { f, pass } = await start();
    const result = await f.callTool("api_write", { profile: "app", method, path: "/users", body: "{}" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`Use the method in capitals: ${capitals}. Nothing was sent.`);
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
    expect(await f.sockets()).toHaveLength(1);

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
      "Output withheld: it contained a Credential or Access token used in this call. API profile 'app' is now blocked until the MCP server restarts; the Connection to 'example-host-4' stays open.",
    );
    const again = await f.callTool("api_write", { profile: "app", method: "DELETE", path: "/users/7" });
    expect(textOf(again)).toBe("API profile 'app' is blocked after a leaked Credential or Access token, until the MCP server restarts.");
    expect(api.seen).toHaveLength(1);
  });
});

describe("timeout and abort", () => {
  test("a request with no answer in time fails, says the API may still have applied the change, and the API sees it cancelled", async () => {
    const clock = testClock();
    const { f } = await start({ fixture: { apiTimeoutMs: 1_000, clock } });
    api.respond = () => {};
    const call = f.callTool("api_write", { profile: "app", method: "POST", path: "/slow", body: "{}" });
    await expect.poll(() => api.seen.length).toBe(1);
    await elapse(clock, 1_000);
    const result = await call;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `The request to API profile 'app' (http://localhost:${api.port}, as seen from 'example-host-4') timed out after 1 s. ` +
        "The API may still have applied the change; check before repeating it.",
    );
    await expect.poll(() => api.aborted.map((r) => r.url)).toEqual(["/slow"]);
  });

  test("a connection dropped after the API read the request also says the API may still have applied the change", async () => {
    const { f } = await start();
    api.respond = (_req, res) => res.socket?.destroy();
    const result = await f.callTool("api_write", { profile: "app", method: "DELETE", path: "/users/7" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `The request to API profile 'app' (http://localhost:${api.port}, as seen from 'example-host-4') failed: socket hang up. ` +
        "The API may still have applied the change; check before repeating it.",
    );
  });

  test("a forward whose socket is gone before the request does not say the API may have applied the change", async () => {
    const { f, pass } = await start();
    const [control] = await f.sockets();
    // The Credential is read after the forward is there, and before the request.
    await writeFile(
      pass.path,
      `#!/bin/sh\nfor s in '${f.socketDir}'/fwd-*; do [ -S "$s" ] && /bin/rm "$s"; done\necho '${CREDENTIAL}'\n`,
    );

    const result = await f.callTool("api_write", { profile: "app", method: "POST", path: "/users", body: "{}" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^The request to API profile 'app' \(\S+, as seen from 'example-host-4'\) failed: connect ENOENT \S+$/);
    expect(await f.sockets()).toEqual([control]);
    expect(api.seen).toEqual([]);
  });

  test("a Connection that vanished during the request also says the API may still have applied the change", async () => {
    const { f } = await start();
    let closed: Promise<unknown> | undefined;
    api.respond = () => {
      closed = f.callTool("ssh_close", { host: "example-host-4" });
    };
    const result = await f.callTool("api_write", { profile: "app", method: "PUT", path: "/users/7", body: "{}" });
    await closed;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "The Connection to 'example-host-4' vanished; the request to API profile 'app' may not have been sent, and ssh did not log in again. Call ssh_connect to open a new Connection. The API may still have applied the change; check before repeating it.",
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

