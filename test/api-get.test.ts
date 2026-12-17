/**
 * api_get with a bearer API profile. The local test sshd is the Host; a small HTTP server on its loopback is the
 * API. The MCP server gets the Credential from a fake `pass` (`pass_path`) that prints a chosen entry.
 */
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { connectExampleHost4, fakePass, startApiFixture, startTestApi, type TestApi } from "./api-server.ts";
import { failingFileSystem } from "./failing-file-system.ts";
import { elapse, type Fixture, type FixtureOptions, runsAsRoot, testClock, textOf } from "./fixture.ts";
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

  test("header sends the Credential in the named header, and no Authorization", async () => {
    const { f } = await start({ api: profileWith("{ type: header, name: X-API-Key, entry: api/app }") });
    await connect(f);

    const result = await f.callTool("api_get", { profile: "app", path: "/a" });
    expect(textOf(result)).toBe("HTTP 200 OK\nok");
    expect(api.seen[0]?.headers["x-api-key"]).toBe(CREDENTIAL);
    expect(api.seen[0]?.headers.authorization).toBeUndefined();
  });

  test("basic sends Authorization: Basic with the user name and the entry's password", async () => {
    const { f } = await start({ api: profileWith("{ type: basic, user: svc-reader, entry: api/app }"), entry: "pä55:word\n" });
    await connect(f);

    const result = await f.callTool("api_get", { profile: "app", path: "/a" });
    expect(textOf(result)).toBe("HTTP 200 OK\nok");
    // base64 of the UTF-8 bytes of "svc-reader:pä55:word"
    expect(api.seen[0]?.headers.authorization).toBe("Basic c3ZjLXJlYWRlcjpww6Q1NTp3b3Jk");
  });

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

/** The sockets in the MCP server's subfolder of the control socket folder, but for the alive socket. */
const socketsIn = async (f: Fixture) => {
  const entries = await f.sockets();
  return Promise.all(entries.map(async (name) => ({ name, socket: (await stat(join(f.socketDir, name))).isSocket() })));
};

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

describe("a Credential that cannot be sent in an HTTP header", () => {
  const profileWith = (auth: string) =>
    `  app:\n    host: example-host-4\n    base_url: http://localhost:${api.port}\n    auth: ${auth}\n    deny_paths: []\n`;

  test.each([
    ["bearer", "{ type: bearer, entry: api/app }", "Cred\u0001ential"],
    ["bearer", "{ type: bearer, entry: api/app }", "Cred€ential"],
    ["header", "{ type: header, name: X-API-Key, entry: api/app }", "Cred\u0001ential"],
  ])("%s: a tool error naming the profile, without the Credential, and nothing is sent", async (_type, auth, credential) => {
    const { f } = await start({ api: profileWith(auth), entry: `${credential}\n` });
    await connect(f);
    const result = await f.callTool("api_get", { profile: "app", path: "/x" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "The Credential of API profile 'app' holds a character that an HTTP header cannot carry, so it cannot be sent. Nothing was sent. " +
        "The Operator checks the first line of pass entry api/app.",
    );
    expect(api.seen).toHaveLength(0);
  });

  test("basic: the password travels base64-encoded, so any character can be sent", async () => {
    const { f } = await start({ api: profileWith("{ type: basic, user: svc, entry: api/app }"), entry: "pass\u0001w€rd\n" });
    await connect(f);
    const result = await f.callTool("api_get", { profile: "app", path: "/x" });
    expect(textOf(result)).toBe("HTTP 200 OK\nok");
    expect(api.seen[0]?.headers.authorization).toBe(`Basic ${Buffer.from("svc:pass\u0001w€rd").toString("base64")}`);
  });
});

describe("the forward", () => {
  test("the first call opens it as a Unix socket in the control socket folder; later calls reuse it; it closes with the Connection", async () => {
    const { f } = await start();
    await connect(f);
    const before = await socketsIn(f);
    expect(before).toHaveLength(1); // the master's control socket

    expect(textOf(await f.callTool("api_get", { profile: "app", path: "/a" }))).toBe("HTTP 200 OK\nok");
    const after = await socketsIn(f);
    expect(after).toHaveLength(2);
    expect(after.every((s) => s.socket)).toBe(true);

    expect(textOf(await f.callTool("api_get", { profile: "app", path: "/b" }))).toBe("HTTP 200 OK\nok");
    expect(await socketsIn(f)).toEqual(after);

    await f.callTool("ssh_close", { host: "example-host-4" });
    expect(await f.sockets()).toEqual([]);
  });

  test.each(["ControlMaster yes", "ControlMaster ask"])(
    "with '%s' in the Host's block, the forward is added through the master, and ssh makes no new connection to the Host",
    async (line) => {
      const { f } = await start({ fixture: { sshConfig: sshd.hostBlock("example-host-4", { extra: `  ${line}` }) } });
      await connect(f);
      const before = await sshd.authCount();
      expect(textOf(await f.callTool("api_get", { profile: "app", path: "/a" }))).toBe("HTTP 200 OK\nok");
      expect(await sshd.authCount()).toEqual(before);
    },
  );

  // The master cannot bind the forward socket in a subfolder it cannot write to; root could.
  test.skipIf(runsAsRoot)("with 'LogLevel QUIET' in the Host's block, a forward the master refuses still fails with ssh's line", async () => {
    const { f } = await start({ fixture: { sshConfig: sshd.hostBlock("example-host-4", { extra: "  LogLevel QUIET" }) } });
    await connect(f);
    await chmod(f.socketDir, 0o500);
    try {
      const result = await f.callTool("api_get", { profile: "app", path: "/a" });
      expect(textOf(result)).toMatch(
        new RegExp(`^Could not add the forward to localhost:${api.port} on the Connection to 'example-host-4': mux_client_forward: forwarding request failed`),
      );
    } finally {
      await chmod(f.socketDir, 0o700);
    }
  });

  test("a forward socket that exists but cannot be checked fails the call, naming it and the code; no second forward is added and nothing is sent", async () => {
    let failing = false;
    const fileSystem = failingFileSystem((method, p) => (failing && method === "access" && basename(p).startsWith("fwd-") ? "EACCES" : undefined));
    const { f, pass } = await start({ fixture: { fileSystem } });
    await connect(f);
    expect(textOf(await f.callTool("api_get", { profile: "app", path: "/a" }))).toBe("HTTP 200 OK\nok");
    const sockets = await f.sockets();
    const forward = join(f.socketDir, sockets.find((name) => name.startsWith("fwd-")) ?? "");

    failing = true;
    const result = await f.callTool("api_get", { profile: "app", path: "/b" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `The forward socket ${forward} on the Connection to 'example-host-4' cannot be checked: EACCES. Nothing was sent. The Operator checks the control socket folder and the MCP server's subfolder with 'ls -ld ${f.controlDir} ${f.socketDir}' (Operator-Guide.md, "A control socket cannot be checked").`,
    );
    expect(api.seen).toHaveLength(1);
    expect(await pass.runs()).toHaveLength(1);
    expect(await f.sockets()).toEqual(sockets);

    failing = false;
    expect(textOf(await f.callTool("api_get", { profile: "app", path: "/b" }))).toBe("HTTP 200 OK\nok");
    expect(await f.sockets()).toEqual(sockets);
  });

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

  test("a new forward whose socket cannot be checked fails the call, naming it and the code, and nothing is sent", async () => {
    const fileSystem = failingFileSystem((method, p) => (method === "access" && basename(p).startsWith("fwd-") ? "EACCES" : undefined));
    const { f, pass } = await start({ fixture: { fileSystem } });
    await connect(f);
    const result = await f.callTool("api_get", { profile: "app", path: "/a" });
    expect(result.isError).toBe(true);
    const socket = /but its socket (\S+) cannot be checked/.exec(textOf(result))?.[1] ?? "";
    expect(dirname(socket)).toBe(f.socketDir);
    expect(textOf(result)).toBe(
      `Added the forward to localhost:${api.port} on the Connection to 'example-host-4', but its socket ${socket} cannot be checked: EACCES. Nothing was sent. The Operator checks the control socket folder and the MCP server's subfolder with 'ls -ld ${f.controlDir} ${f.socketDir}' (Operator-Guide.md, "A control socket cannot be checked").`,
    );
    expect(api.seen).toEqual([]);
    expect(await pass.runs()).toEqual([]);
    // Only the master's control socket: the forward's socket file was removed.
    expect(await f.sockets()).toHaveLength(1);
  });

  test("without an open Connection the call fails with the usual rule, and nothing is sent", async () => {
    const { f, pass } = await start();
    const result = await f.callTool("api_get", { profile: "app", path: "/a" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "No Connection to 'example-host-4' is open. Call ssh_connect (or ssh_connect_root for a root Login user) first.",
    );
    expect(api.seen).toEqual([]);
    expect(await pass.runs()).toEqual([]);
  });

  test("an unknown profile fails without sending anything", async () => {
    const { f, pass } = await start();
    await connect(f);
    const result = await f.callTool("api_get", { profile: "nope", path: "/a" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("API profile 'nope' is not in the config file (its API profiles: app). Nothing was sent.");
    expect(api.seen).toEqual([]);
    expect(await pass.runs()).toEqual([]);
    expect(await f.sockets()).toHaveLength(1);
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

test("a Connection closed after its idle time leaves no forward socket behind", async () => {
  const { f } = await start({ fixture: { idleTimeout: "2s" } });
  await connect(f);
  await f.callTool("api_get", { profile: "app", path: "/a" });
  expect(await f.sockets()).toHaveLength(2);
  await new Promise((r) => setTimeout(r, 3_500));
  const hosts = JSON.parse(textOf(await f.callTool("ssh_hosts"))) as Array<{ connection_open: boolean }>;
  expect(hosts[0]?.connection_open).toBe(false);
  expect(await f.sockets()).toEqual([]);
});

describe("API profiles are checked at start", () => {
  const FIX = "Fix the file and restart the MCP server.";
  const profile = (lines: string) => `  bad:\n${lines}`;
  const good = { host: "    host: example-host-4\n", url: () => `    base_url: http://localhost:${api.port}\n`, auth: "    auth: { type: bearer, entry: api/bad }\n", deny: "    deny_paths: []\n" };

  test.each([
    {
      name: "an unknown auth.type",
      lines: () => good.host + good.url() + "    auth: { type: magic, entry: api/bad }\n" + good.deny,
      problem: "api.bad.auth.type: unknown type 'magic'; supported: bearer, header, basic, client_credentials",
    },
    {
      name: "a missing auth.entry",
      lines: () => good.host + good.url() + "    auth: { type: bearer }\n" + good.deny,
      problem: "api.bad.auth.entry: missing",
    },
    {
      name: "a field the auth.type does not have",
      lines: () => good.host + good.url() + "    auth: { type: bearer, entry: api/bad, name: X-Key }\n" + good.deny,
      problem: "api.bad.auth.name: not a field of type bearer, which takes entry",
    },
    ...["Authorization", "cookie", "HOST"].map((header) => ({
      name: `a header profile named '${header}'`,
      lines: () => good.host + good.url() + `    auth: { type: header, name: ${header}, entry: api/bad }\n` + good.deny,
      problem: `api.bad.auth.name: '${header}' is not allowed for type header`,
    })),
    // Headers that frame or carry the request.
    ...["content-type", "Content-Length", "TRANSFER-ENCODING", "Connection", "keep-alive", "Upgrade", "TE", "trailer", "Expect"].map(
      (header) => ({
        name: `a header profile named '${header}'`,
        lines: () => good.host + good.url() + `    auth: { type: header, name: ${header}, entry: api/bad }\n` + good.deny,
        problem: `api.bad.auth.name: '${header}' is not allowed for type header`,
      }),
    ),
    {
      name: "a header profile whose name is not an HTTP header name",
      lines: () => good.host + good.url() + '    auth: { type: header, name: "X API Key", entry: api/bad }\n' + good.deny,
      problem: "api.bad.auth.name: 'X API Key' is not an HTTP header name",
    },
    {
      name: "a basic profile without a user",
      lines: () => good.host + good.url() + "    auth: { type: basic, entry: api/bad }\n" + good.deny,
      problem: "api.bad.auth.user: missing",
    },
    {
      name: "a basic profile whose user holds a colon",
      lines: () => good.host + good.url() + '    auth: { type: basic, user: "svc:reader", entry: api/bad }\n' + good.deny,
      problem: "api.bad.auth.user: must not contain ':'",
    },
    {
      name: "a client_credentials profile without a token_path",
      lines: () => good.host + good.url() + "    auth: { type: client_credentials, client_id: c, entry: api/bad }\n" + good.deny,
      problem: "api.bad.auth.token_path: missing",
    },
    {
      name: "a client_credentials profile without a client_id",
      lines: () => good.host + good.url() + "    auth: { type: client_credentials, token_path: /token, entry: api/bad }\n" + good.deny,
      problem: "api.bad.auth.client_id: missing",
    },
    {
      name: "a client_credentials token_path that does not start with '/'",
      lines: () => good.host + good.url() + "    auth: { type: client_credentials, token_path: token, client_id: c, entry: api/bad }\n" + good.deny,
      problem: "api.bad.auth.token_path: must start with '/'",
    },
    {
      name: "a client_credentials token_path with a space",
      lines: () => good.host + good.url() + '    auth: { type: client_credentials, token_path: "/to ken", client_id: c, entry: api/bad }\n' + good.deny,
      problem: "api.bad.auth.token_path: must not contain a space or control character",
    },
    {
      name: "a host that is not a string",
      lines: () => "    host: [example-host-4]\n" + good.url() + good.auth + good.deny,
      problem: "api.bad.host: must be a non-empty string",
    },
    {
      name: "a host not in the Allowlist",
      lines: () => "    host: example-host-3\n" + good.url() + good.auth + good.deny,
      problem: "api.bad.host: 'example-host-3' is not in the Allowlist",
    },
    {
      name: "a missing deny_paths",
      lines: () => good.host + good.url() + good.auth,
      problem: "api.bad.deny_paths: missing (use [] when nothing is blocked)",
    },
    {
      name: "a deny_paths that is not a list of strings",
      lines: () => good.host + good.url() + good.auth + "    deny_paths: /admin\n",
      problem: "api.bad.deny_paths: must be a list of strings",
    },
    {
      name: "a base_url that is not http or https",
      lines: () => good.host + "    base_url: ftp://localhost/\n" + good.auth + good.deny,
      problem: "api.bad.base_url: must be an http or https URL",
    },
    {
      name: "a ca_file on an http base_url",
      lines: () => good.host + good.url() + good.auth + good.deny + "    ca_file: ca.pem\n",
      problem: "api.bad.ca_file: is only for an https base_url",
    },
    {
      name: "an unknown field",
      lines: () => good.host + good.url() + good.auth + good.deny + "    timeout: 5\n",
      problem: "api.bad.timeout: unknown field; an API profile has host, base_url, auth, deny_paths and ca_file",
    },
  ])("$name fails only the calls on that profile", async ({ lines, problem }) => {
    const { f, pass } = await start({ api: appProfile() + profile(lines()) });
    await connect(f);

    const bad = await f.callTool("api_get", { profile: "bad", path: "/a" });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toBe(`API profile 'bad' is not usable: ${f.configFile}: ${problem}. ${FIX}`);
    expect(api.seen).toEqual([]);
    expect(await pass.runs()).toEqual([]);

    expect(textOf(await f.callTool("api_get", { profile: "app", path: "/a" }))).toBe("HTTP 200 OK\nok");
    expect(textOf(await f.callTool("ssh_run", { host: "example-host-4", command: "echo hi" }))).toBe("hi\n[exit 0]");
  });

  test("an api section that is not a mapping fails every API call, and the SSH tools keep working", async () => {
    const { f } = await start({ api: "  - app\n" });
    await connect(f);
    const result = await f.callTool("api_get", { profile: "app", path: "/a" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`${f.configFile}: api: must be a mapping. ${FIX}`);
    expect(textOf(await f.callTool("ssh_run", { host: "example-host-4", command: "echo hi" }))).toBe("hi\n[exit 0]");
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

test("api_get is listed with readOnlyHint", async () => {
  const { f } = await start();
  const { tools } = await f.client.listTools();
  expect(tools.find((t) => t.name === "api_get")?.annotations?.readOnlyHint).toBe(true);
});
