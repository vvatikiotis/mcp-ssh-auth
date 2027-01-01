/**
 * Step definitions of the scenarios of `features/api.feature` on `https`: the `Host` header, the TLS SNI value, and the
 * verification of the certificate.
 *
 * Every certificate is real, and a throwaway CA made it. That a certificate fails for the reason that a step names is
 * asked with a request of the test's own, which verifies it as the MCP server must. A second one, which verifies
 * nothing, shows that the API records what it gets.
 *
 * Of a certificate that fails, `ca` is what the profile's `ca_file` holds, if it has one. `code` is the code of Node's
 * error, `reason` is how its message starts, because the rest depends on Node's version, and `hint` says whether Node adds
 * its hint to run with `--use-system-ca`. `advice` is what the MCP server must add to that message, without the hint.
 *
 * The CA "in the system's store" is one that Node lists there, in a process of its own: the machine's store is never
 * changed. That process also runs with `NODE_TLS_REJECT_UNAUTHORIZED=0`, which turns off Node's own verification.
 */
import { get } from "node:https";
import { createServer } from "node:net";
import { join } from "node:path";
import { Effect } from "effect";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import type { SeenRequest } from "../api-server.ts";
import { type FixtureOptions, onLocal, textOf } from "../fixture.ts";
import {
  type CertificateRequest,
  EXPIRED,
  FOR_LOCALHOST,
  type HttpsApi,
  listenOnLoopback,
  type ServerCertificate,
  startHttpsApi,
  startTestCa,
} from "../https-api.ts";
import { importing } from "../main-process.ts";
import {
  API_NAME,
  type ApiWorld,
  BEARER,
  CLIENT_CREDENTIALS,
  GOOD_PROFILE,
  issueTokens,
  nameApiOnHost,
  OK,
  onExampleHost2,
  openOnHost,
  startApi,
  startOnDocker,
} from "./api-calls.ts";
import { API_TOOLS, apiArguments, badAuth, badField, callApi, callsOn, configFolderOf, EXAMPLE_HOST_4, EXAMPLE_PROFILE, expectBadProfiles, profileText, UNKNOWN_FIELD, writeConfig } from "./config.ts";
import { HOST } from "./connect-hosts.ts";
import { accountOf, startProcess } from "./control-sockets.ts";
import { CREDENTIAL, type DocString, expectText, onlyOne, programsOf, temporaryFolder, type Tried } from "./example-hosts.ts";
import { localSshd, type ScenarioWorld, testApi, testCa } from "./servers.ts";

interface Unverified {
  readonly profile: string;
  readonly certificate: ServerCertificate;
  readonly ca: string | undefined;
  readonly code: string;
  readonly reason: string;
  readonly hint: boolean;
  readonly advice: string;
}

interface Failed extends Unverified {
  readonly message: string;
  readonly api: HttpsApi;
  readonly tried: ReadonlyArray<Tried>;
}

interface HttpsWorld extends ApiWorld {
  auth: string;
  failed: ReadonlyArray<Failed>;
}

/** What the error on a certificate that no trusted CA signed adds to Node's message. */
export const ADVICE = ". Trust the CA in the system store, or set ca_file in the profile.";
const HINT = "; if the root CA is installed locally, try running Node.js with --use-system-ca";

/** An HTTPS API that shows this certificate, until the scenario ends. */
export const startHttps = async (world: ScenarioWorld, certificate: ServerCertificate) => {
  const api = await startHttpsApi(certificate);
  world.context.onTestFinished(() => api.stop());
  return api;
};

/** Write each of `files`, a text by its name, in `folder`. */
export const writeFiles = (folder: string, files: Readonly<Record<string, string>>) =>
  onLocal((fs) => Effect.forEach(Object.entries(files), ([name, text]) => fs.writeFileString(join(folder, name), text)));

/** Options of a server in whose config folder each of `files`, a text by its name, is there from the start. */
export const withFiles = (files: Readonly<Record<string, string>>): Partial<FixtureOptions> => ({
  beforeStart: async ({ configDir }) => {
    await writeFiles(configDir, files);
  },
});

interface Target {
  readonly profile: string;
  readonly url: string;
  readonly host: string;
  readonly sni: string | false | undefined;
  readonly seen: ReadonlyArray<SeenRequest>;
}

Then(/^the request carries the `Host` header \(and, for `https`, the TLS SNI value\) of `base_url`$/, async (world: ApiWorld) => {
  const [http, ca] = [await testApi(), await testCa()];
  const https = await startHttps(world, await ca.serverCertificate({ ...FOR_LOCALHOST, names: `DNS:localhost,DNS:${API_NAME},IP:127.0.0.1` }));
  const targets: ReadonlyArray<Target> = [
    { profile: "http-localhost", url: "http://localhost:8080", host: "localhost:8080", sni: undefined, seen: http.seen },
    { profile: "http-name", url: `http://${API_NAME}/v1`, host: API_NAME, sni: undefined, seen: http.seen },
    { profile: "https-localhost", url: "https://localhost/v1", host: "localhost", sni: "localhost", seen: https.seen },
    { profile: "https-name", url: `https://${API_NAME}:8443`, host: `${API_NAME}:8443`, sni: API_NAME, seen: https.seen },
    { profile: "https-address", url: "https://127.0.0.1:8443", host: "127.0.0.1:8443", sni: false, seen: https.seen },
  ];
  const profiles = targets.map(({ profile, url }) => onExampleHost2(profile, url, url.startsWith("https:") ? { ca_file: "ca.pem" } : {}));
  const docker = await startOnDocker(world, profiles.join(""), withFiles({ "ca.pem": ca.pem }));
  nameApiOnHost(world, docker);
  await openOnHost(world, docker, [
    { onHost: 8080, api: http.port },
    { onHost: 80, api: http.port },
    { onHost: 443, api: https.port },
    { onHost: 8443, api: https.port },
  ]);
  for (const { profile, url, host, sni, seen } of targets) {
    const before = seen.length;
    for (const tool of world.tools) {
      const { result } = await callApi(world.server.f, tool, profile);
      expect(textOf(result), `${tool} on ${profile}`).toBe(url.startsWith("https:") ? "HTTP 200 OK\nsecure ok" : "HTTP 200 OK\nok");
    }
    const authorization = "Bearer Pw-Test-123";
    const path = url.endsWith("/v1") ? "/v1/a" : "/a";
    expect(
      seen.slice(before).map((request) => ({ line: `${request.method} ${request.url}`, host: request.headers.host, sni: request.servername, authorization: request.headers.authorization })),
      profile,
    ).toEqual([
      { line: `GET ${path}`, host, sni, authorization },
      { line: `POST ${path}`, host, sni, authorization },
    ]);
  }
});

const nodeTrusts = ({ system, ownList }: { readonly system: string; readonly ownList: string }) =>
  importing(`
    import { syncBuiltinESMExports } from "node:module";
    import tls from "node:tls";
    const { getCACertificates } = tls;
    const more = ${JSON.stringify({ system: [system], default: [ownList], bundled: [ownList] })};
    tls.getCACertificates = (type = "default") => [...getCACertificates(type), ...(more[type] ?? [])];
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    syncBuiltinESMExports();
  `);

/**
 * Start a process of the MCP server with these API profiles on example-host-4, once `files` ran with its config folder.
 * `<home>` in a `caFile` is the account's home folder. `node` gives the process more arguments and environment. Returns a
 * check that both tools on a profile give a text.
 */
export const startHttpsProcess = async (
  world: ApiWorld,
  profiles: ReadonlyArray<{ readonly name: string; readonly url: string; readonly caFile: string | undefined }>,
  files: (folder: string) => Promise<unknown>,
  node: { readonly args: ReadonlyArray<string>; readonly env: Readonly<Record<string, string>> },
) => {
  const account = await accountOf(world);
  const texts = profiles.map(({ name, url, caFile }) =>
    profileText(name, { host: "example-host-4", base_url: url, auth: BEARER, deny_paths: "[]", ca_file: caFile?.replace("<home>", account.machine.accountHome) }),
  );
  await writeConfig(world, account, EXAMPLE_HOST_4, texts.join(""));
  await files(configFolderOf(account));
  const { call } = await startProcess(world, { ...account, env: node.env }, node.args);
  expect(await call("ssh_connect", { host: "example-host-4", address: (await localSshd()).address })).toMatch(/^Connected to 'example-host-4'/);
  return async (profile: string, text: string) => {
    for (const tool of API_TOOLS) expect(await call(tool, apiArguments(tool, profile)), `${tool} on ${profile}`).toBe(text);
  };
};

/** The error of a call on such a process, whose request failed. */
export const failedOn4 = (profile: string, url: string, reason: string) => `The request to API profile '${profile}' (${url}, as seen from 'example-host-4') failed: ${reason}`;

/** A CA of the scenario's own. */
export const anotherCa = async (world: ScenarioWorld) => {
  const ca = await startTestCa();
  world.context.onTestFinished(() => ca.remove());
  return ca;
};

Given("an API profile with an `https` `base_url`", (world: HttpsWorld) => {
  world.auth = BEARER;
});

Given("a `client_credentials` profile with an `https` `base_url`", (world: HttpsWorld) => {
  world.auth = CLIENT_CREDENTIALS;
});

Then(
  /^the certificate is always verified against the host name in `base_url`, with the CAs that Node trusts \(its own list, `NODE_EXTRA_CA_CERTS` and the system's trusted CAs\) plus, if set, the profile's optional `ca_file` \(a CA certificate for internal or self-signed certificates, inside `~\/\.config\/ssh-secrets-mcp\/`\)$/,
  async (world: HttpsWorld) => {
    const [system, own, listed, extra] = [await testCa(), await anotherCa(world), await anotherCa(world), await anotherCa(world)];
    const extraCas = join(await temporaryFolder(world, "sst-extra-ca-"), "extra.pem");
    await onLocal((fs) => fs.writeFileString(extraCas, extra.pem));
    const byListed = await startHttps(world, await listed.serverCertificate(FOR_LOCALHOST));
    const byExtra = await startHttps(world, await extra.serverCertificate(FOR_LOCALHOST));
    const bySystem = await startHttps(world, await system.serverCertificate(FOR_LOCALHOST));
    const byOwn = await startHttps(world, await own.serverCertificate(FOR_LOCALHOST));
    const selfSigned = await own.selfSigned();
    const bySelf = await startHttps(world, selfSigned);
    const [systemUrl, ownUrl, addressUrl] = [`https://localhost:${bySystem.port}`, `https://localhost:${byOwn.port}`, `https://127.0.0.1:${bySystem.port}`];
    const expectEach = await startHttpsProcess(
      world,
      [
        { name: "system", url: systemUrl, caFile: undefined },
        { name: "node-list", url: `https://localhost:${byListed.port}`, caFile: undefined },
        { name: "node-extra", url: `https://localhost:${byExtra.port}`, caFile: undefined },
        { name: "own", url: ownUrl, caFile: "own.pem" },
        { name: "self-signed", url: `https://localhost:${bySelf.port}`, caFile: "self.pem" },
        { name: "system-with-own", url: systemUrl, caFile: "own.pem" },
        { name: "own-without-file", url: ownUrl, caFile: undefined },
        { name: "another-name", url: addressUrl, caFile: undefined },
      ],
      (folder) => writeFiles(folder, { "own.pem": own.pem, "self.pem": selfSigned.cert }),
      { args: nodeTrusts({ system: system.pem, ownList: listed.pem }), env: { NODE_EXTRA_CA_CERTS: extraCas } },
    );
    for (const profile of ["system", "node-list", "node-extra", "own", "self-signed", "system-with-own"]) await expectEach(profile, "HTTP 200 OK\nsecure ok");
    await expectEach("own-without-file", failedOn4("own-without-file", ownUrl, `unable to verify the first certificate${ADVICE}`));
    await expectEach(
      "another-name",
      failedOn4("another-name", addressUrl, "Hostname/IP does not match certificate's altnames: IP: 127.0.0.1 is not in the cert's list: "),
    );
    expect(bySystem.seen, "two profiles, two tools").toHaveLength(4);
    expect(byOwn.seen).toHaveLength(2);

    bySystem.show(await system.serverCertificate({ ...FOR_LOCALHOST, dates: EXPIRED }));
    await expectEach("system", failedOn4("system", systemUrl, "certificate has expired"));
    expect(bySystem.seen, "after a certificate that was good before").toHaveLength(4);
  },
);

const ON_THE_HOST = { tls: 8443, noTls: 8444 } as const;

/** What answers on the Host's port without TLS. It keeps every byte that it gets. */
const startWithoutTls = async (world: ScenarioWorld) => {
  const got: Buffer[] = [];
  const server = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => {
      got.push(chunk);
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
    });
  });
  world.context.onTestFinished(() => {
    server.close();
  });
  return { port: await listenOnLoopback(server), got: () => Buffer.concat(got).toString("latin1") };
};

Then(
  "with an `https` `base_url`, no Credential or Access token is sent to a program on the Host that does not hold a valid certificate for the host name in `base_url`",
  async (world: ApiWorld) => {
    const [ca, other] = [await testCa(), await anotherCa(world)];
    const valid = await ca.serverCertificate(FOR_LOCALHOST);
    const notValid = {
      "signed by another CA": await other.serverCertificate(FOR_LOCALHOST),
      "signed by itself": await other.selfSigned(),
      "for another name": await ca.serverCertificate({ ...FOR_LOCALHOST, names: `DNS:${API_NAME}` }),
      expired: await ca.serverCertificate({ ...FOR_LOCALHOST, dates: EXPIRED }),
    };
    const program = await startHttps(world, valid);
    const withoutTls = await startWithoutTls(world);
    await (await programsOf(world)).answer(`${CREDENTIAL}\n`, 0);
    const auths = { credential: BEARER, token: CLIENT_CREDENTIALS };
    const profiles = Object.entries(ON_THE_HOST).flatMap(([name, port]) =>
      Object.entries(auths).map(([kind, auth]) => onExampleHost2(`${name}-${kind}`, `https://localhost:${port}`, { auth, ca_file: "ca.pem" })),
    );
    const docker = await startOnDocker(world, profiles.join(""), withFiles({ "ca.pem": ca.pem }));
    await openOnHost(world, docker, [
      { onHost: ON_THE_HOST.tls, api: program.port },
      { onHost: ON_THE_HOST.noTls, api: withoutTls.port },
    ]);
    const { f } = world.server;
    const expectNothingSentTo = async (name: string, profile: string) => {
      const before = program.seen.length;
      for (const tool of world.tools) expect((await callApi(f, tool, profile)).result.isError, `${tool} on ${profile}, ${name}`).toBe(true);
      expect(program.seen.slice(before), `${profile}, ${name}`).toEqual([]);
    };
    const expectNothingSentToAny = async () => {
      for (const kind of Object.keys(auths)) {
        for (const [name, certificate] of Object.entries(notValid)) {
          program.show(certificate);
          await expectNothingSentTo(name, `tls-${kind}`);
        }
        await expectNothingSentTo("without TLS", `noTls-${kind}`);
      }
      program.show(valid);
    };

    await expectNothingSentToAny();
    program.respond = issueTokens({});
    for (const kind of Object.keys(auths)) expectText(await callsOn(f, `tls-${kind}`), OK);
    expect(program.seen.map(({ headers }) => headers.authorization)).toEqual([
      `Bearer ${CREDENTIAL}`,
      `Bearer ${CREDENTIAL}`,
      `Basic ${Buffer.from(`example-client:${CREDENTIAL}`).toString("base64")}`,
      "Bearer Access-Token-1",
      "Bearer Access-Token-1",
    ]);
    await expectNothingSentToAny();
    expect(withoutTls.got(), "the start of TLS, and no HTTP request").not.toMatch(/HTTP\/|Authorization|Bearer|Basic/i);
    expect(withoutTls.got()).not.toBe("");
  },
);

Then("there is no option to turn verification off", async (world: HttpsWorld) => {
  const off = { verify: "false", tls_verify: "false", insecure: "true", rejectUnauthorized: "false", reject_unauthorized: "false", skip_verify: "true" };
  world.badProfiles = [
    ...Object.entries(off).map(([field, value]) => badField(field, value, UNKNOWN_FIELD)),
    badField("ca_file", "false", "must be a non-empty string"),
    badAuth("{ type: bearer, entry: api/bad, verify: false }", "verify", "not a field of type bearer, which takes entry"),
  ];
  await expectBadProfiles(world);

  const { f, api } = await startApi(world, "", {});
  for (const [name, value] of Object.entries(off)) {
    for (const tool of API_TOOLS) {
      const result = await f.callTool(tool, { ...apiArguments(tool, GOOD_PROFILE), [name]: value === "true" });
      expect(result.isError, `${tool} with ${name}`).toBe(true);
      expect(textOf(result), `${tool} with ${name}`).toContain(name);
    }
  }
  expect(api.seen).toEqual([]);
  expectText(await callsOn(f, GOOD_PROFILE), "HTTP 200 OK\nok");
});

const noTrustedCa = async (): Promise<ReadonlyArray<Unverified>> => {
  const root = await testCa();
  const intermediate = await root.intermediate();
  const [leaf, below, selfSigned] = [await root.serverCertificate(FOR_LOCALHOST), await intermediate.serverCertificate(FOR_LOCALHOST), await root.selfSigned()];
  const first = "unable to verify the first certificate";
  const unverified: ReadonlyArray<Omit<Unverified, "advice">> = [
    { profile: EXAMPLE_PROFILE, certificate: leaf, ca: undefined, code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE", reason: first, hint: true },
    { profile: "intermediate-trusted", certificate: below, ca: intermediate.pem, code: "UNABLE_TO_GET_ISSUER_CERT", reason: "unable to get issuer certificate", hint: true },
    {
      profile: "intermediate-sent",
      certificate: { key: below.key, cert: below.cert + intermediate.pem },
      ca: undefined,
      code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
      reason: "unable to get local issuer certificate",
      hint: false,
    },
    {
      profile: "root-sent",
      certificate: { key: leaf.key, cert: leaf.cert + root.pem },
      ca: undefined,
      code: "SELF_SIGNED_CERT_IN_CHAIN",
      reason: "self-signed certificate in certificate chain",
      hint: false,
    },
    { profile: "self-signed", certificate: selfSigned, ca: undefined, code: "DEPTH_ZERO_SELF_SIGNED_CERT", reason: "self-signed certificate", hint: true },
  ];
  return unverified.map((one) => ({ ...one, advice: ADVICE }));
};

const otherReasons = async (): Promise<ReadonlyArray<Unverified>> => {
  const { serverCertificate, pem } = await testCa();
  const bad = async (profile: string, wrong: Partial<CertificateRequest>, code: string, reason: string): Promise<Unverified> => ({
    profile,
    certificate: await serverCertificate({ ...FOR_LOCALHOST, ...wrong }),
    ca: pem,
    code,
    reason,
    hint: false,
    advice: "",
  });
  const altnames = "Hostname/IP does not match certificate's altnames: Host: localhost. is not in the cert's altnames: DNS:other.example.test";
  return [
    await bad("expired", { dates: EXPIRED }, "CERT_HAS_EXPIRED", "certificate has expired"),
    await bad("not-yet-valid", { dates: ["-not_before", "20900101000000Z", "-not_after", "20900102000000Z"] }, "CERT_NOT_YET_VALID", "certificate is not yet valid"),
    await bad("another-name", { names: "DNS:other.example.test" }, "ERR_TLS_CERT_ALTNAME_INVALID", altnames),
    await bad("another-purpose", { usage: "clientAuth" }, "INVALID_PURPOSE", "unsuitable certificate purpose"),
  ];
};

const askDirectly = (port: number, options: { readonly ca: string | undefined; readonly rejectUnauthorized: boolean }) =>
  new Promise<string>((resolve) => {
    const request = get({ host: "127.0.0.1", port, servername: "localhost", path: "/direct", agent: false, ...options }, (response) => {
      response.resume();
      response.on("end", () => resolve("answered"));
    });
    request.on("error", (error) => resolve(`${"code" in error ? String(error.code) : "no code"}: ${error.message}`));
  });

const callUnverified = async (world: HttpsWorld, unverified: ReadonlyArray<Unverified>) => {
  const apis: Omit<Failed, "tried">[] = [];
  for (const one of unverified) {
    const api = await startHttps(world, one.certificate);
    const answer = await askDirectly(api.port, { ca: one.ca, rejectUnauthorized: true });
    expect(answer.startsWith(`${one.code}: ${one.reason}`), `${one.profile}: ${answer}`).toBe(true);
    expect(answer.endsWith(HINT), answer).toBe(one.hint);
    apis.push({ ...one, api, message: answer.replace(`${one.code}: `, "").replace(HINT, "") });
  }
  const profiles = apis.map(({ profile, ca, api: { port } }) =>
    onExampleHost2(profile, `https://localhost:${port}`, { auth: world.auth, ca_file: ca === undefined ? undefined : `${profile}.pem` }),
  );
  const files = Object.fromEntries(unverified.flatMap(({ profile, ca }) => (ca === undefined ? [] : [[`${profile}.pem`, ca] as const])));
  const { f } = await startApi(world, profiles.join(""), withFiles(files));
  const failed: Failed[] = [];
  for (const one of apis) failed.push({ ...one, tried: await callsOn(f, one.profile) });
  world.failed = failed;
};

const expectFailed = ({ failed }: HttpsWorld, what: "The request" | "The token request", certificates: number) => {
  expect(failed).toHaveLength(certificates);
  for (const { profile, message, advice, api, tried } of failed) {
    expect(tried).toHaveLength(2);
    for (const { name, result } of tried) {
      expect(result.isError, name).toBe(true);
      expect(textOf(result), name).toBe(`${what} to API profile '${profile}' (https://localhost:${api.port}, as seen from '${HOST}') failed: ${message}${advice}`);
    }
  }
};

const expectNothingSent = async ({ failed }: HttpsWorld) => {
  expect(failed.length).toBeGreaterThan(0);
  for (const { profile, api } of failed) {
    expect(api.seen, profile).toEqual([]);
    expect(await askDirectly(api.port, { ca: undefined, rejectUnauthorized: false })).toBe("answered");
    expect(api.seen.map(({ url }) => url), `${profile}: a request that verifies nothing`).toEqual(["/direct"]);
  }
};

Given("verification fails", async (world: HttpsWorld) => {
  await callUnverified(world, [...(await noTrustedCa()), ...(await otherReasons())]);
});

Then(/^the call fails, naming the reason \(for example "certificate has expired" or "name does not match"\)$/, (world: HttpsWorld) => {
  expectFailed(world, "The request", 9);
});

Then("no Credential is sent", expectNothingSent);

Given(
  /^verification fails because no CA the MCP server trusts signed the certificate \(OpenSSL's (.+)\)$/,
  async (world: HttpsWorld, codes: string) => {
    const unverified = await noTrustedCa();
    expect(unverified.map(({ code }) => `\`${code}\``).sort()).toEqual(codes.split(/, | or /).sort());
    await callUnverified(world, unverified);
  },
);

Then("the error also says what the Operator changes", (world: HttpsWorld) => {
  expectFailed(world, "The request", 5);
});

Then("it never passes on the hint that recent Node versions add, to run Node with `--use-system-ca`", ({ failed }: HttpsWorld) => {
  expect(failed.filter(({ hint }) => hint)).toHaveLength(3);
  for (const { tried } of failed) for (const { name, result } of tried) expect(textOf(result), name).not.toMatch(/use-system-ca|try running/);
});

Then(
  "for the API profile `example-host-2-app` at `https:\\/\\/localhost:8443` on example-host-2 the error is:",
  ({ failed }: HttpsWorld, error: DocString) => {
    const { api, tried } = onlyOne(failed.filter(({ profile }) => profile === EXAMPLE_PROFILE), "example profiles");
    expect(error.toString()).toContain("https://localhost:8443,");
    expectText(tried, error.toString().replace("localhost:8443", `localhost:${api.port}`));
  },
);

Given("verification fails for another reason, such as an expired certificate or a wrong name", async (world: HttpsWorld) => {
  await callUnverified(world, await otherReasons());
});

Then("the error gets no advice", (world: HttpsWorld) => {
  expectFailed(world, "The request", 4);
});

Given("verification fails on its token request", async (world: HttpsWorld) => {
  await callUnverified(world, [...(await noTrustedCa()), ...(await otherReasons())]);
});

Then(
  "the token request fails the same way, with the same advice, as in `id-api-https-verify-fails`, `id-api-https-untrusted-ca` and `id-api-https-other-reasons`",
  async (world: HttpsWorld) => {
    expectFailed(world, "The token request", 9);
    await expectNothingSent(world);
  },
);
