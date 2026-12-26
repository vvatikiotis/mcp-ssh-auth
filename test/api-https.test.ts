/**
 * API profiles with an https base URL. The local test sshd is the Host; small HTTPS servers on its loopback are the
 * API, with certificates from a throwaway CA that openssl makes in a temporary folder.
 */
import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { createServer, type Server } from "node:https";
import { type AddressInfo, createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { TLSSocket } from "node:tls";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { connectExampleHost4, fakePass, startApiFixture } from "./api-server.ts";
import { elapse, type Fixture, type FixtureOptions, testClock, textOf } from "./fixture.ts";
import { startSshd, type TestSshd } from "./sshd.ts";

const CREDENTIAL = "Bearer-Test-Credential-42";
const FIX = "Fix the file and restart the MCP server.";

interface SeenRequest {
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  /** The TLS SNI value the client sent; false or null for none. */
  readonly servername: string | false | null;
}

/** An HTTPS API on the Host's loopback, recording each request it gets. It drops the connection of one to `/drop`. */
interface TestApi {
  readonly port: number;
  readonly seen: SeenRequest[];
  readonly server: Server;
}

let sshd: TestSshd;
let scratch: string;
/** The throwaway CA's certificate, in PEM. */
let caPem: string;
/** A certificate for `localhost`, signed by the CA. */
let good: TestApi;
/** A certificate for `localhost`, signed by the CA, that expired in 2020. */
let expired: TestApi;

const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: scratch, stdio: ["ignore", "ignore", "pipe"] });

/** A key and a certificate for `localhost` signed by the CA, valid for `dates` (openssl x509 options). */
const serverCert = async (name: string, dates: string[]) => {
  openssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", `${name}.key`, "-subj", "/CN=localhost", "-out", `${name}.csr`);
  await writeFile(join(scratch, "server.ext"), "subjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth\n");
  openssl("x509", "-req", "-in", `${name}.csr`, "-CA", "ca.pem", "-CAkey", "ca.key", "-set_serial", "2", "-extfile", "server.ext", ...dates, "-out", `${name}.pem`);
  return { key: await readFile(join(scratch, `${name}.key`)), cert: await readFile(join(scratch, `${name}.pem`)) };
};

/** Listen on a free port of the loopback, and return the port. */
const listen = async (server: TcpServer): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
};

const startApi = async (tls: { key: Buffer; cert: Buffer }): Promise<TestApi> => {
  const seen: SeenRequest[] = [];
  const server = createServer(tls, (req, res) => {
    seen.push({ url: req.url ?? "", headers: req.headers, servername: (req.socket as TLSSocket).servername });
    if (req.url === "/drop") req.socket.destroy();
    else res.end("secure ok");
  });
  return { port: await listen(server), seen, server };
};

const stopApi = async (api: TestApi) => {
  api.server.closeAllConnections();
  await new Promise((r) => api.server.close(r));
};

beforeAll(async () => {
  sshd = await startSshd();
  scratch = await mkdtemp(join(tmpdir(), "sst-https-"));
  openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-subj", "/CN=Test CA", "-days", "2",
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign", "-out", "ca.pem");
  caPem = await readFile(join(scratch, "ca.pem"), "utf8");
  good = await startApi(await serverCert("good", ["-days", "2"]));
  expired = await startApi(await serverCert("expired", ["-not_before", "20200101000000Z", "-not_after", "20200102000000Z"]));
});
afterAll(async () => {
  await stopApi(good);
  await stopApi(expired);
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
      await writeFile(join(configDir, "ca.pem"), caPem);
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
    const port = await listen(silent);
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
  test("is read once at start: a later change to it changes nothing", async () => {
    let configDir = "";
    const { f } = await start(profile("app", `https://localhost:${good.port}`, "ca.pem"), async (dir) => {
      configDir = dir;
    });
    await writeFile(join(configDir, "ca.pem"), "not a certificate\n");

    const result = await f.callTool("api_get", { profile: "app", path: "/users" });
    expect(textOf(result)).toBe("HTTP 200 OK\nsecure ok");
  });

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

  test.each([
    {
      name: "outside the config file's folder",
      caFile: () => join(scratch, "ca.pem"),
      problem: (configDir: string) => `'${join(scratch, "ca.pem")}' is outside the folder ${configDir}, where ca_file must be`,
    },
    {
      name: "a relative path that leaves the config file's folder",
      caFile: () => "../ca.pem",
      problem: () => "is outside the folder",
    },
    {
      name: "a path starting with ~/ outside the config file's folder",
      caFile: () => "~/ca.pem",
      problem: (configDir: string) => `'${join(dirname(dirname(configDir)), "ca.pem")}' is outside the folder ${configDir}, where ca_file must be`,
    },
    // A bare ~ is YAML's null: the string ~ is quoted.
    ...[
      { written: '"~"', value: "~" },
      { written: "~other/ca.pem", value: "~other/ca.pem" },
    ].map(({ written, value }) => ({
      name: `'${value}', starting with ~ but not ~/,`,
      caFile: () => written,
      problem: (configDir: string) =>
        `'${value}' starts with ~ but not ~/; write ca_file as an absolute path, a path starting with ~/, or a path relative to ${configDir}`,
    })),
    {
      name: "a link inside the folder to a file outside it",
      caFile: () => "link.pem",
      files: (dir: string) => symlink(join(scratch, "ca.pem"), join(dir, "link.pem")),
      problem: () => "is outside the folder",
    },
    {
      name: "missing",
      caFile: () => "gone.pem",
      problem: () => "gone.pem' does not exist",
    },
    {
      name: "a path through a file that is not a folder",
      caFile: () => "ca.pem/gone.pem",
      problem: () => "ca.pem/gone.pem' does not exist",
    },
    {
      name: "unreadable",
      caFile: () => "locked.pem",
      files: async (dir: string) => {
        await copyFile(join(dir, "ca.pem"), join(dir, "locked.pem"));
        await chmod(join(dir, "locked.pem"), 0o000);
      },
      problem: () => "locked.pem' cannot be read (EACCES)",
    },
    {
      name: "not PEM",
      caFile: () => "junk.pem",
      files: (dir: string) => writeFile(join(dir, "junk.pem"), "just some text\n"),
      problem: () => "junk.pem' is not a valid PEM certificate",
    },
    {
      name: "a PEM block that is not a certificate",
      caFile: () => "key.pem",
      files: (dir: string) => copyFile(join(scratch, "ca.key"), join(dir, "key.pem")),
      problem: () => "key.pem' is not a valid PEM certificate",
    },
    {
      name: "a CERTIFICATE block that does not parse",
      caFile: () => "broken.pem",
      files: (dir: string) => writeFile(join(dir, "broken.pem"), "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n"),
      problem: () => "broken.pem' is not a valid PEM certificate",
    },
  ])("$name makes the profile bad, and the other profiles keep working", async ({ caFile, files, problem }) => {
    const { f, pass } = await start(
      profile("app", `https://localhost:${good.port}`, "ca.pem") + profile("bad", `https://localhost:${good.port}`, caFile()),
      files,
    );

    const bad = await f.callTool("api_get", { profile: "bad", path: "/a" });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(new RegExp(`^API profile 'bad' is not usable: ${f.configFile}: api\\.bad\\.ca_file: '`));
    expect(textOf(bad)).toContain(problem(dirname(f.configFile)));
    expect(textOf(bad)).toMatch(new RegExp(`\\. ${FIX}$`));
    expect(good.seen).toEqual([]);
    expect(await pass.runs()).toEqual([]);

    expect(textOf(await f.callTool("api_get", { profile: "app", path: "/a" }))).toBe("HTTP 200 OK\nsecure ok");
  });

  // YAML reads a bare ~, and no value at all, as null. The empty error comes before the check of the base URL.
  test.each([
    { name: "a bare ~", scheme: "https", written: "~" },
    { name: "no value, on an http base_url,", scheme: "http", written: "" },
  ])("$name is empty, and the error names the three forms", async ({ scheme, written }) => {
    const { f, pass } = await start(
      profile("app", `https://localhost:${good.port}`, "ca.pem") + profile("bad", `${scheme}://localhost:${good.port}`, written),
    );

    const bad = await f.callTool("api_get", { profile: "bad", path: "/a" });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toBe(
      `API profile 'bad' is not usable: ${f.configFile}: api.bad.ca_file: is empty (YAML reads a bare ~ as empty); ` +
        `write it as an absolute path, a path starting with ~/, or a path relative to ${dirname(f.configFile)}. ${FIX}`,
    );
    expect(good.seen).toEqual([]);
    expect(await pass.runs()).toEqual([]);
  });
});
