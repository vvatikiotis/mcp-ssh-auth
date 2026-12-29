/**
 * API profiles with an https base URL. The local test sshd is the Host; small HTTPS servers on its loopback are the
 * API, with certificates from a throwaway CA.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { connectExampleHost4, fakePass, startApiFixture } from "./api-server.ts";
import { elapse, type Fixture, type FixtureOptions, testClock, textOf } from "./fixture.ts";
import { FOR_LOCALHOST, type HttpsApi, listenOnLoopback, startHttpsApi, startTestCa, type TestCa } from "./https-api.ts";
import { startSshd, type TestSshd } from "./sshd.ts";

const CREDENTIAL = "Bearer-Test-Credential-42";

let sshd: TestSshd;
let scratch: string;
let ca: TestCa;
/** A certificate for `localhost`, signed by the CA. */
let good: HttpsApi;

beforeAll(async () => {
  sshd = await startSshd();
  scratch = await mkdtemp(join(tmpdir(), "sst-https-"));
  ca = await startTestCa();
  good = await startHttpsApi(await ca.serverCertificate(FOR_LOCALHOST));
});
afterAll(async () => {
  await good.stop();
  await ca.remove();
  await sshd.stop();
  await rm(scratch, { recursive: true, force: true });
});

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
  good.seen.length = 0;
});

/** Start the MCP server with the API profile `app` on `baseUrl`, whose `ca_file` holds the CA. */
const start = async (baseUrl: string, options: Partial<FixtureOptions> = {}) => {
  const pass = await fakePass(scratch, `${CREDENTIAL}\n`);
  const profile = `  app:\n    host: example-host-4\n    base_url: ${baseUrl}\n    auth: { type: bearer, entry: api/app }\n    deny_paths: []\n    ca_file: ca.pem\n`;
  fixture = await startApiFixture(sshd, pass.path, profile, {
    beforeStart: ({ configDir }) => writeFile(join(configDir, "ca.pem"), ca.pem),
    ...options,
  });
  await connectExampleHost4(fixture, sshd);
  return fixture;
};

describe("api_write on an https API profile", () => {
  const MAY_HAVE_APPLIED = "The API may still have applied the change; check before repeating it.";

  test("a timeout before the certificate is verified does not say the API may have applied the change", async () => {
    let accepted = 0;
    const silent = createTcpServer(() => accepted++);
    const port = await listenOnLoopback(silent);
    try {
      const clock = testClock();
      const f = await start(`https://localhost:${port}`, { apiTimeoutMs: 1_000, clock });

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
    const f = await start(`https://localhost:${good.port}`);

    const result = await f.callTool("api_write", { profile: "app", method: "DELETE", path: "/drop" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `The request to API profile 'app' (https://localhost:${good.port}, as seen from 'example-host-4') failed: socket hang up. ${MAY_HAVE_APPLIED}`,
    );
    expect(good.seen).toHaveLength(1);
  });
});
