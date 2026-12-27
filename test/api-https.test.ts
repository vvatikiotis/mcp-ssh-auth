/**
 * API profiles with an https base URL. The local test sshd is the Host; small HTTPS servers on its loopback are the
 * API, with certificates from a throwaway CA.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { connectExampleHost4, fakePass, startApiFixture } from "./api-server.ts";
import { elapse, type Fixture, type FixtureOptions, testClock, textOf } from "./fixture.ts";
import { type HttpsApi, listenOnLoopback, startHttpsApi, startTestCa, type TestCa } from "./https-api.ts";
import { startSshd, type TestSshd } from "./sshd.ts";

const CREDENTIAL = "Bearer-Test-Credential-42";

let sshd: TestSshd;
let scratch: string;
let ca: TestCa;
/** A certificate for `localhost`, signed by the CA. */
let good: HttpsApi;
/** A certificate for `localhost`, signed by the CA, that expired in 2020. */
let expired: HttpsApi;

beforeAll(async () => {
  sshd = await startSshd();
  scratch = await mkdtemp(join(tmpdir(), "sst-https-"));
  ca = await startTestCa();
  good = await startHttpsApi(await ca.serverCertificate("good", ["-days", "2"]));
  expired = await startHttpsApi(await ca.serverCertificate("expired", ["-not_before", "20200101000000Z", "-not_after", "20200102000000Z"]));
});
afterAll(async () => {
  await good.stop();
  await expired.stop();
  await ca.remove();
  await sshd.stop();
  await rm(scratch, { recursive: true, force: true });
});

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
  good.seen.length = 0;
  expired.seen.length = 0;
});

const profile = (name: string, baseUrl: string, caFile?: string) =>
  `  ${name}:\n    host: example-host-4\n    base_url: ${baseUrl}\n    auth: { type: bearer, entry: api/${name} }\n    deny_paths: []\n` +
  (caFile === undefined ? "" : `    ca_file: ${caFile}\n`);

/** Start the MCP server with `api` (indented under `api:`); `files` runs with the config file's folder first. */
const start = async (api: string, files?: (configDir: string) => Promise<void>, options: Partial<FixtureOptions> = {}) => {
  const pass = await fakePass(scratch, `${CREDENTIAL}\n`);
  fixture = await startApiFixture(sshd, pass.path, api, {
    beforeStart: async ({ configDir }) => {
      await writeFile(join(configDir, "ca.pem"), ca.pem);
      await files?.(configDir);
    },
    ...options,
  });
  await connectExampleHost4(fixture, sshd);
  return { f: fixture, pass };
};

describe("api_get on an https API profile", () => {
  test("verifies the certificate with ca_file, and sends base_url's Host header and TLS SNI value", async () => {
    const { f } = await start(profile("app", `https://localhost:${good.port}/v1`, "ca.pem"));

    const result = await f.callTool("api_get", { profile: "app", path: "/users" });
    expect(textOf(result)).toBe("HTTP 200 OK\nsecure ok");
    expect(result.isError).toBeFalsy();
    expect(good.seen).toHaveLength(1);
    expect(good.seen[0]).toMatchObject({ url: "/v1/users", servername: "localhost" });
    expect(good.seen[0]?.headers.host).toBe(`localhost:${good.port}`);
    expect(good.seen[0]?.headers.authorization).toBe(`Bearer ${CREDENTIAL}`);
  });
});

/** What a certificate error says when the issuer is not trusted; Node's own hint (`--use-system-ca`) never shows. */
const CA_ADVICE = "unable to verify the first certificate. Trust the CA in the system store, or set ca_file in the profile.";

describe("a certificate that fails verification", () => {
  test.each([
    {
      name: "one signed by a CA the profile does not trust",
      api: () => profile("app", `https://localhost:${good.port}`),
      reason: "unable to verify the first certificate",
      advice: true,
    },
    {
      name: "an expired one",
      api: () => profile("app", `https://localhost:${expired.port}`, "ca.pem"),
      reason: "certificate has expired",
      advice: false,
    },
    {
      name: "one for another host name",
      api: () => profile("app", `https://127.0.0.1:${good.port}`, "ca.pem"),
      reason: "does not match certificate's altnames",
      advice: false,
    },
  ])("$name fails the call naming the reason, and no Credential is sent", async ({ api, reason, advice }) => {
    const { f } = await start(api());

    const result = await f.callTool("api_get", { profile: "app", path: "/users" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^The request to API profile 'app' \(https:\/\/\S+, as seen from 'example-host-4'\) failed: /);
    expect(textOf(result)).toContain(reason);
    expect(textOf(result).endsWith(CA_ADVICE)).toBe(advice);
    expect(textOf(result)).not.toContain("--use-system-ca");
    expect(textOf(result)).not.toContain(CREDENTIAL);
    expect(good.seen).toEqual([]);
    expect(expired.seen).toEqual([]);
  });

  test("a token request to a certificate from a CA the profile does not trust fails with the same advice", async () => {
    const { f } = await start(
      `  app:\n    host: example-host-4\n    base_url: https://localhost:${good.port}\n` +
        "    auth: { type: client_credentials, token_path: /token, client_id: app-client, entry: api/app }\n    deny_paths: []\n",
    );

    const result = await f.callTool("api_get", { profile: "app", path: "/users" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`The token request to API profile 'app' (https://localhost:${good.port}, as seen from 'example-host-4') failed: ${CA_ADVICE}`);
    expect(good.seen).toEqual([]);
  });
});

describe("api_write on an https API profile", () => {
  const MAY_HAVE_APPLIED = "The API may still have applied the change; check before repeating it.";

  test("a certificate that fails verification fails the call without saying the API may have applied the change", async () => {
    const { f } = await start(profile("app", `https://localhost:${expired.port}`, "ca.pem"));

    const result = await f.callTool("api_write", { profile: "app", method: "POST", path: "/users", body: "{}" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `The request to API profile 'app' (https://localhost:${expired.port}, as seen from 'example-host-4') failed: certificate has expired`,
    );
    expect(expired.seen).toEqual([]);
  });

  test("a timeout before the certificate is verified does not say the API may have applied the change", async () => {
    let accepted = 0;
    const silent = createTcpServer(() => accepted++);
    const port = await listenOnLoopback(silent);
    try {
      const clock = testClock();
      const { f } = await start(profile("app", `https://localhost:${port}`, "ca.pem"), undefined, { apiTimeoutMs: 1_000, clock });

      const call = f.callTool("api_write", { profile: "app", method: "POST", path: "/users", body: "{}" });
      await expect.poll(() => accepted).toBe(1);
      await elapse(clock, 1_000);
      const result = await call;
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(`The request to API profile 'app' (https://localhost:${port}, as seen from 'example-host-4') timed out after 1 s.`);
    } finally {
      silent.close();
    }
  });

  test("a connection dropped after the API read the request says the API may still have applied the change", async () => {
    const { f } = await start(profile("app", `https://localhost:${good.port}`, "ca.pem"));

    const result = await f.callTool("api_write", { profile: "app", method: "DELETE", path: "/drop" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `The request to API profile 'app' (https://localhost:${good.port}, as seen from 'example-host-4') failed: socket hang up. ${MAY_HAVE_APPLIED}`,
    );
    expect(good.seen).toHaveLength(1);
  });
});

describe("ca_file", () => {
  test("may be an absolute path inside the config file's folder", async () => {
    const { f } = await start(profile("app", `https://localhost:${good.port}`, "PLACEHOLDER"), async (dir) => {
      const file = join(dir, "config.yaml");
      await writeFile(file, (await readFile(file, "utf8")).replace("PLACEHOLDER", join(dir, "ca.pem")));
    });
    expect(textOf(await f.callTool("api_get", { profile: "app", path: "/users" }))).toBe("HTTP 200 OK\nsecure ok");
  });

  test("may start with ~/, the home folder two folders above the config file's folder", async () => {
    const { f } = await start(profile("app", `https://localhost:${good.port}`, "PLACEHOLDER"), async (dir) => {
      const file = join(dir, "config.yaml");
      const fromHome = relative(dirname(dirname(dir)), join(dir, "ca.pem"));
      await writeFile(file, (await readFile(file, "utf8")).replace("PLACEHOLDER", `~/${fromHome}`));
    });
    expect(textOf(await f.callTool("api_get", { profile: "app", path: "/users" }))).toBe("HTTP 200 OK\nsecure ok");
  });
});
