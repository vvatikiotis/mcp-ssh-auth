/**
 * api_get with a bearer API profile. The local test sshd is the Host; a small HTTP server on its loopback is the
 * API. The MCP server gets the Credential from a fake `pass` (`pass_path`) that prints a chosen entry.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { connectExampleHost4, fakePass, startApiFixture, startTestApi, type TestApi } from "./api-server.ts";
import { failingFileSystem } from "./failing-file-system.ts";
import { elapse, type Fixture, type FixtureOptions, testClock, textOf } from "./fixture.ts";
import { startSshd, type TestSshd } from "./sshd.ts";

const CREDENTIAL = "Bearer-Test-Credential-42";

let sshd: TestSshd;
let api: TestApi;
let scratch: string;

beforeAll(async () => {
  sshd = await startSshd();
  scratch = await mkdtemp(join(tmpdir(), "sst-api-"));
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

interface StartOptions {
  /** The `api:` section, indented under it; default: profile `app` on example-host-4, the test API on `localhost`. */
  readonly api?: string;
  /** What the fake pass prints; default: CREDENTIAL and a second line. */
  readonly entry?: string;
  readonly fixture?: Partial<FixtureOptions>;
}

const appProfile = () =>
  `  app:\n    host: example-host-4\n    base_url: http://localhost:${api.port}\n    auth: { type: bearer, entry: api/app }\n    deny_paths: []\n`;

const start = async (options: StartOptions = {}) => {
  const pass = await fakePass(scratch, options.entry ?? `${CREDENTIAL}\nsecond line\n`);
  fixture = await startApiFixture(sshd, pass.path, options.api ?? appProfile(), options.fixture);
  return { f: fixture, pass };
};

const connect = (f: Fixture) => connectExampleHost4(f, sshd);

describe("api_get on a bearer API profile", () => {
  test("sends GET through the forward with base_url's Host header and the Credential, and returns status then body", async () => {
    api.respond = (_req, res) => {
      res.setHeader("X-Secret-Header", "never shown");
      res.end('{"users":[]}');
    };
    const { f, pass } = await start();
    await connect(f);

    const result = await f.callTool("api_get", { profile: "app", path: "/users?limit=1" });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe('HTTP 200 OK\n{"users":[]}');
    expect(api.seen).toHaveLength(1);
    expect(api.seen[0]).toMatchObject({ method: "GET", url: "/users?limit=1" });
    expect(api.seen[0]?.headers.host).toBe(`localhost:${api.port}`);
    expect(api.seen[0]?.headers.authorization).toBe(`Bearer ${CREDENTIAL}`);
    expect(await pass.runs()).toEqual(["show -- api/app"]);
  });
});

describe("header and basic API profiles", () => {
  const profileWith = (auth: string) =>
    `  app:\n    host: example-host-4\n    base_url: http://localhost:${api.port}\n    auth: ${auth}\n    deny_paths: []\n`;

  test.each([
    { name: "a header profile's Credential", auth: "{ type: header, name: X-API-Key, entry: api/app }", leak: "key was pä55:word" },
    { name: "a basic profile's password", auth: "{ type: basic, user: svc-reader, entry: api/app }", leak: "password pä55:word" },
    {
      name: "a basic profile's base64(user:password)",
      auth: "{ type: basic, user: svc-reader, entry: api/app }",
      leak: "you sent Basic c3ZjLXJlYWRlcjpww6Q1NTp3b3Jk",
    },
  ])("a response holding $name is withheld, and the profile blocked", async ({ auth, leak }) => {
    const { f } = await start({ api: profileWith(auth), entry: "pä55:word\n" });
    await connect(f);
    api.respond = (_req, res) => res.end(leak);

    const result = await f.callTool("api_get", { profile: "app", path: "/a" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^Output withheld: it contained a Credential or Access token used in this call\./);
    const again = await f.callTool("api_get", { profile: "app", path: "/a" });
    expect(textOf(again)).toBe("API profile 'app' is blocked after a leaked Credential or Access token, until the MCP server restarts.");
  });
});

describe("an entry pass cannot read", () => {
  test("fails the call, naming the entry and the command with which the Operator sees why; nothing is sent", async () => {
    const folder = await mkdtemp(join(scratch, "failing-"));
    const failing = join(folder, "pass");
    await writeFile(failing, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    fixture = await startApiFixture(sshd, failing, appProfile());
    await connect(fixture);
    const result = await fixture.callTool("api_get", { profile: "app", path: "/x" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `pass could not read entry api/app (exit 1). The Operator sees why with: PASSWORD_STORE_DIR=${fixture.passStore} pass show api/app > /dev/null. Nothing was sent.`,
    );
    expect(api.seen).toHaveLength(0);
  });
});

describe("the forward", () => {
  test("a request that fails while the control socket cannot be checked gives the request's own failure, never a vanished Connection", async () => {
    let failing = false;
    const fileSystem = failingFileSystem((method, p) => (failing && method === "access" && basename(p).startsWith("ctl-") ? "EACCES" : undefined));
    const { f } = await start({ fixture: { fileSystem } });
    await connect(f);
    api.respond = (_req, res) => {
      failing = true;
      res.socket?.destroy();
    };
    const result = await f.callTool("api_get", { profile: "app", path: "/a" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`The request to API profile 'app' (http://localhost:${api.port}, as seen from 'example-host-4') failed: socket hang up`);
  });
});

describe("path checks", () => {
  test("a path that fails a check is refused before the forward opens or the Credential is read", async () => {
    const { f, pass } = await start();
    await connect(f);
    const result = await f.callTool("api_get", { profile: "app", path: "@evil.example/" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("path must start with '/'. Nothing was sent.");
    expect(api.seen).toEqual([]);
    expect(await pass.runs()).toEqual([]);
    expect(await f.sockets()).toHaveLength(1);
  });

  test("without a path in base_url, a `..` that climbs fails without naming base_url, and nothing is sent", async () => {
    const { f, pass } = await start();
    await connect(f);
    const result = await f.callTool("api_get", { profile: "app", path: "/../../users" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("path '/../../users' climbs above '/' with '..'. Remove the '..' that climbs. Nothing was sent.");
    expect(api.seen).toEqual([]);
    expect(await pass.runs()).toEqual([]);
  });

  test("the profile's deny_paths block a path, after `..` and encoded dots are resolved, and nothing is sent", async () => {
    const { f, pass } = await start({
      api: `  app:\n    host: example-host-4\n    base_url: http://localhost:${api.port}\n    auth: { type: bearer, entry: api/app }\n    deny_paths: ["/secrets/**"]\n`,
    });
    await connect(f);
    for (const path of ["/public/../secrets/x", "/public/%2e%2e/secrets/x", "/SECRETS"]) {
      const result = await f.callTool("api_get", { profile: "app", path });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/^path '\/(secrets\/x|SECRETS)' is blocked by deny_paths entry '\/secrets\/\*\*'\. Nothing was sent\.$/);
    }
    expect(api.seen).toEqual([]);
    expect(await pass.runs()).toEqual([]);

    const allowed = await f.callTool("api_get", { profile: "app", path: "/public/x" });
    expect(textOf(allowed)).toBe("HTTP 200 OK\nok");
  });

  test("the normalised path is what is sent, to base_url's host", async () => {
    const { f } = await start();
    await connect(f);
    await f.callTool("api_get", { profile: "app", path: "/public/%2e%2e/users//x?y=1" });
    await f.callTool("api_get", { profile: "app", path: "//evil.example/x" });
    expect(api.seen.map((r) => [r.url, r.headers.host])).toEqual([
      ["/users/x?y=1", `localhost:${api.port}`],
      ["/evil.example/x", `localhost:${api.port}`],
    ]);
  });

  test("with a path in base_url, deny_paths match the agent's path, and a `..` that climbs above it fails without sending anything", async () => {
    const { f } = await start({
      api: `  app:\n    host: example-host-4\n    base_url: http://localhost:${api.port}/api\n    auth: { type: bearer, entry: api/app }\n    deny_paths: ["/admin/**"]\n`,
    });
    await connect(f);
    const blocked = await f.callTool("api_get", { profile: "app", path: "/x/../admin/users" });
    expect(textOf(blocked)).toBe("path '/admin/users' is blocked by deny_paths entry '/admin/**'. Nothing was sent.");
    await f.callTool("api_get", { profile: "app", path: "/users" });
    const climbing = await f.callTool("api_get", { profile: "app", path: "/../../users" });
    expect(textOf(climbing)).toBe(
      "path '/../../users' climbs above '/' with '..'. The path is relative to the profile's base_url, " +
        `http://localhost:${api.port}/api, and nothing above it can be reached. Remove the '..' that climbs. Nothing was sent.`,
    );
    expect(api.seen.map((r) => r.url)).toEqual(["/api/users"]);
  });
});

describe("responses", () => {
  test("a 4xx or 5xx status is an error result, with the status and body", async () => {
    const { f } = await start();
    await connect(f);
    api.respond = (req, res) => {
      res.statusCode = req.url === "/missing" ? 404 : 503;
      res.end(req.url === "/missing" ? "no such user" : "down");
    };
    const missing = await f.callTool("api_get", { profile: "app", path: "/missing" });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toBe("HTTP 404 Not Found\nno such user");
    const down = await f.callTool("api_get", { profile: "app", path: "/down" });
    expect(down.isError).toBe(true);
    expect(textOf(down)).toBe("HTTP 503 Service Unavailable\ndown");
  });

  test("a redirect is not followed, and its Location header is not returned", async () => {
    const { f } = await start();
    await connect(f);
    api.respond = (_req, res) => {
      res.writeHead(302, { Location: "/elsewhere" });
      res.end("moved");
    };
    const result = await f.callTool("api_get", { profile: "app", path: "/old" });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe("HTTP 302 Found\nmoved");
    expect(api.seen.map((r) => r.url)).toEqual(["/old"]);
  });

  test.each([
    { name: "a binary Content-Type", type: "image/png", body: Buffer.from("PNG but text") },
    { name: "a NUL byte", type: "text/plain", body: Buffer.from([0x61, 0x00, 0x62]) },
    { name: "bytes that are not UTF-8", type: undefined, body: Buffer.from([0xff, 0xfe, 0x41]) },
  ])("a binary response ($name) fails and suggests ssh_get", async ({ type, body }) => {
    const { f } = await start();
    await connect(f);
    api.respond = (_req, res) => {
      if (type) res.setHeader("Content-Type", type);
      res.end(body);
    };
    const result = await f.callTool("api_get", { profile: "app", path: "/file" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "HTTP 200 OK: the response of API profile 'app' is binary; only text is returned. Use ssh_get to download files.",
    );
  });

  test("a long body is cut to its last 2000 lines, as for ssh_run", async () => {
    const { f } = await start();
    await connect(f);
    const lines = Array.from({ length: 2500 }, (_, i) => `line ${i + 1}`);
    api.respond = (_req, res) => res.end(`${lines.join("\n")}\n`);
    const text = textOf(await f.callTool("api_get", { profile: "app", path: "/long" }));
    const [status, notice, first] = text.split("\n");
    expect(status).toBe("HTTP 200 OK");
    expect(notice).toMatch(/^\[Output truncated: showing the last 2000 lines \(\d+ bytes\) of 2500 lines \(\d+ bytes\)\]$/);
    expect(first).toBe("line 501");
    expect(text.endsWith("line 2500\n")).toBe(true);
  });
});

describe("Withheld output", () => {
  const BLOCKED = "API profile 'app' is blocked after a leaked Credential or Access token, until the MCP server restarts.";
  const WITHHELD =
    "Output withheld: it contained a Credential or Access token used in this call. API profile 'app' is now blocked until the MCP server restarts; the Connection to 'example-host-4' stays open.";

  const twoProfiles = () =>
    appProfile() +
    `  other:\n    host: example-host-4\n    base_url: http://127.0.0.1:${api.port}\n    auth: { type: bearer, entry: api/other }\n    deny_paths: []\n`;

  test.each([
    { name: "a 200 body", status: 200, body: () => `{"token":"${CREDENTIAL}"}` },
    { name: "a 4xx body", status: 401, body: () => `bad token ${CREDENTIAL}` },
  ])("$name holding the Credential is withheld; the profile is blocked, the Connection and other profiles are not", async ({ status, body }) => {
    const { f } = await start({ api: twoProfiles() });
    await connect(f);
    api.respond = (req, res) => {
      res.statusCode = req.url === "/leak" ? status : 200;
      res.end(req.url === "/leak" ? body() : "fine");
    };
    const leak = await f.callTool("api_get", { profile: "app", path: "/leak" });
    expect(leak.isError).toBe(true);
    expect(textOf(leak)).toBe(WITHHELD);

    const again = await f.callTool("api_get", { profile: "app", path: "/fine" });
    expect(again.isError).toBe(true);
    expect(textOf(again)).toBe(BLOCKED);
    expect(api.seen.map((r) => r.url)).toEqual(["/leak"]);

    expect(textOf(await f.callTool("api_get", { profile: "other", path: "/fine" }))).toBe("HTTP 200 OK\nfine");
    expect(textOf(await f.callTool("ssh_run", { host: "example-host-4", command: "echo hi" }))).toBe("hi\n[exit 0]");
  });

  test("a status text holding the Credential is withheld", async () => {
    const { f } = await start();
    await connect(f);
    api.respond = (_req, res) => {
      res.statusMessage = `Hello ${CREDENTIAL}`;
      res.end("body");
    };
    expect(textOf(await f.callTool("api_get", { profile: "app", path: "/a" }))).toBe(WITHHELD);
  });

  test("a truncated body that starts with a suffix of the Credential of at least 4 characters is withheld", async () => {
    const { f } = await start();
    await connect(f);
    // The cut keeps the last 2000 lines: the first kept line starts with the last 4 characters of the Credential.
    const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}`);
    api.respond = (_req, res) => res.end(`${CREDENTIAL.slice(0, -4)}\n${CREDENTIAL.slice(-4)}${lines.join("\n")}`);
    expect(textOf(await f.callTool("api_get", { profile: "app", path: "/long" }))).toBe(WITHHELD);
  });

  test("a suffix shorter than 4 characters at the start of a truncated body is not withheld", async () => {
    const { f } = await start();
    await connect(f);
    const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}`);
    api.respond = (_req, res) => res.end(`${CREDENTIAL.slice(0, -3)}\n${CREDENTIAL.slice(-3)}${lines.join("\n")}`);
    const result = await f.callTool("api_get", { profile: "app", path: "/long" });
    expect(textOf(result)).toMatch(/^HTTP 200 OK\n\[Output truncated/);
  });
});

describe("timeout and abort", () => {
  test("a request with no answer in time fails, and the API sees it cancelled", async () => {
    const clock = testClock();
    const { f } = await start({ fixture: { apiTimeoutMs: 1_000, clock } });
    await connect(f);
    api.respond = () => {};
    const call = f.callTool("api_get", { profile: "app", path: "/slow" });
    await expect.poll(() => api.seen.length).toBe(1);
    await elapse(clock, 1_000);
    const result = await call;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`The request to API profile 'app' (http://localhost:${api.port}, as seen from 'example-host-4') timed out after 1 s.`);
    await expect.poll(() => api.aborted.map((r) => r.url)).toEqual(["/slow"]);
  });

  test("aborting the tool call cancels the request", async () => {
    const { f } = await start();
    await connect(f);
    api.respond = () => {};
    const abort = new AbortController();
    const call = f.callTool("api_get", { profile: "app", path: "/slow" }, abort.signal);
    await expect.poll(() => api.seen.length).toBe(1);
    abort.abort();
    await expect(call).rejects.toThrow();
    await expect.poll(() => api.aborted.map((r) => r.url)).toEqual(["/slow"]);
  });
});
