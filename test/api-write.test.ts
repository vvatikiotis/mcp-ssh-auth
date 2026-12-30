/**
 * api_write with a bearer API profile. As in api-get.test.ts, the local test sshd is the Host and a small HTTP server
 * on its loopback is the API; it records each request's method, path, headers and body.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { connectExampleHost4, fakePass, startApiFixture, startTestApi, type TestApi } from "./api-server.ts";
import { type Fixture, textOf } from "./fixture.ts";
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

const start = async (options: { api?: string } = {}) => {
  const pass = await fakePass(scratch, `${CREDENTIAL}\nsecond line\n`);
  fixture = await startApiFixture(sshd, pass.path, options.api ?? appProfile());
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
