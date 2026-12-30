/**
 * Step definitions of the scenarios of `features/api.feature` on an `api_write` call that fails or is aborted after its
 * request may have reached the API.
 *
 * A step tries each way in which a request can get no whole answer, on `http` and on `https`, for a request with the
 * Credential and with an Access token, and for the token request. The requests that the API got say whether the change can
 * have been applied. An API that stops before the TLS handshake is a TCP server: it records the bytes that it got, and the
 * first byte of a TLS handshake is 0x16. An API that stops right after the handshake is a TLS server that reads nothing.
 */
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { onLocal, textOf } from "../fixture.ts";
import { FOR_LOCALHOST, listenOnLoopback } from "../https-api.ts";
import { forwardSockets, onExampleHost2, recordMessages } from "./api-calls.ts";
import {
  AFTER_TOKEN_REQUEST,
  CLOSED,
  DROPPED,
  DROPPED_IN_THE_ANSWER,
  failedFor,
  type HeldWorld,
  holdRequest,
  KILLED,
  type Moment,
  ONLY_REQUEST,
  REPEATED_REQUEST,
  startTargets,
  strikeAndWait,
  type Target,
  TIMED_OUT,
  TOKEN_REQUEST,
  TOKEN_REQUEST_AFTER_401,
  WARNING,
  type Way,
  withWarning,
} from "./api-held.ts";
import { ADVICE } from "./api-https.ts";
import { apiArguments } from "./config.ts";
import { CREDENTIAL, onlyOne, programsOf } from "./example-hosts.ts";
import { httpsApi, type ScenarioWorld, testCa } from "./servers.ts";
import { NEVER_ABORTED } from "./transfer-calls.ts";

interface Failed {
  readonly name: string;
  readonly result: CallToolResult;
  readonly errors: ReadonlyArray<string>;
}

interface Listener {
  readonly port: number;
  readonly sockets: ReadonlyArray<Socket>;
  readonly takeReceived: () => Buffer;
}

interface AppliedWorld extends HeldWorld {
  failed: ReadonlyArray<Failed>;
  silent: Listener;
  hangsUp: Listener;
  messages: ReadonlyArray<unknown>;
}

const UNTRUSTED = "https-untrusted";
const ANOTHER_NAME = "https-another-name";
const SILENT = "https-silent";
const HANGS_UP = "https-hangs-up";
const NOBODY = "http-nobody";
const NOBODY_URL = "http://localhost:1";

const listen = async (world: ScenarioWorld, server: Server, event: "connection" | "secureConnection", then: (socket: Socket) => void): Promise<Listener> => {
  const sockets: Socket[] = [];
  const received: Buffer[] = [];
  server.on(event, (socket: Socket) => {
    sockets.push(socket);
    socket.on("error", () => undefined);
    then(socket.on("data", (bytes: Buffer) => received.push(bytes)));
  });
  world.context.onTestFinished(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  return { port: await listenOnLoopback(server), sockets, takeReceived: () => Buffer.concat(received.splice(0)) };
};

const startEach = async (world: AppliedWorld) => {
  const [https, ca] = [await httpsApi(), await testCa()];
  world.silent = await listen(world, createServer(), "connection", () => undefined);
  world.hangsUp = await listen(world, createTlsServer(await ca.serverCertificate(FOR_LOCALHOST)), "secureConnection", (socket) => socket.destroy());
  const withCa = { ca_file: "ca.pem" };
  const more =
    onExampleHost2(UNTRUSTED, `https://localhost:${https.port}`, {}) +
    onExampleHost2(ANOTHER_NAME, `https://127.0.0.1:${https.port}`, withCa) +
    onExampleHost2(SILENT, `https://localhost:${world.silent.port}`, withCa) +
    onExampleHost2(HANGS_UP, `https://localhost:${world.hangsUp.port}`, withCa) +
    onExampleHost2(NOBODY, NOBODY_URL, {});
  return startTargets(world, more, {});
};

const write = ({ server: { f } }: AppliedWorld, profile: string) => {
  const call = f.callTool("api_write", apiArguments("api_write", profile));
  call.catch(() => undefined);
  return call;
};

interface HeldCase {
  readonly target: Target;
  readonly moment: Moment;
  readonly ways: ReadonlyArray<Way>;
}

const WAYS = [TIMED_OUT, DROPPED, DROPPED_IN_THE_ANSWER, CLOSED, KILLED];

const failHeld = async (world: AppliedWorld, cases: ReadonlyArray<HeldCase>): Promise<ReadonlyArray<Failed>> => {
  const failed: Failed[] = [];
  for (const { target, moment, ways } of cases) {
    for (const way of ways) {
      const name = `the ${moment.what} of ${target.profile}: ${way.name}`;
      const { call, request, res } = await holdRequest(world, "api_write", target, moment, NEVER_ABORTED);
      failed.push({ name, result: await strikeAndWait(world, way, res, call), errors: way.errors(target, moment.what) });
      if (moment.what === "request") expect(request, name).toMatchObject({ method: "POST", url: "/a", body: "{}" });
      expect(target.api.seen.at(-1), `${name}: the last request`).toBe(request);
    }
  }
  return failed;
};

const expectErrors = (failed: ReadonlyArray<Failed>, change: (error: string) => string) => {
  expect(failed.length).toBeGreaterThan(0);
  for (const { name, result, errors } of failed) {
    expect(result.isError, name).toBe(true);
    expect(errors.map(change), name).toContain(textOf(result));
  }
};

Given(
  /^an `api_write` request fails after it may have reached the API \(it timed out, the connection dropped, or the Connection vanished\)$/,
  async (world: AppliedWorld) => {
    await startEach(world);
    const { http, https, "http-token": httpToken, "https-token": httpsToken } = world.targets;
    world.failed = await failHeld(world, [
      { target: http, moment: ONLY_REQUEST, ways: WAYS },
      { target: https, moment: ONLY_REQUEST, ways: WAYS },
      { target: httpToken, moment: AFTER_TOKEN_REQUEST, ways: WAYS },
      { target: httpsToken, moment: AFTER_TOKEN_REQUEST, ways: WAYS },
      { target: httpToken, moment: REPEATED_REQUEST, ways: [TIMED_OUT, DROPPED] },
    ]);
  },
);

Then("the error says the API may still have applied the change", ({ failed }: AppliedWorld) => {
  expect(failed).toHaveLength(22);
  expectErrors(failed, withWarning);
});

const failTokenRequests = (world: AppliedWorld) => {
  const { "http-token": httpToken, "https-token": httpsToken } = world.targets;
  return failHeld(world, [
    { target: httpToken, moment: TOKEN_REQUEST, ways: WAYS },
    { target: httpsToken, moment: TOKEN_REQUEST, ways: WAYS },
    { target: httpToken, moment: TOKEN_REQUEST_AFTER_401, ways: [TIMED_OUT, DROPPED] },
  ]);
};

const failOnCertificate = async (world: AppliedWorld): Promise<ReadonlyArray<Failed>> => {
  const { api, url } = world.targets.https;
  const before = api.seen.length;
  const address = url.replace("localhost", "127.0.0.1");
  const failed: ReadonlyArray<Failed> = [
    { name: UNTRUSTED, result: await write(world, UNTRUSTED), errors: failedFor(`unable to verify the first certificate${ADVICE}`)({ profile: UNTRUSTED, url }, "request") },
    {
      name: ANOTHER_NAME,
      result: await write(world, ANOTHER_NAME),
      errors: failedFor("Hostname/IP does not match certificate's altnames: IP: 127.0.0.1 is not in the cert's list: ")({ profile: ANOTHER_NAME, url: address }, "request"),
    },
  ];
  expect(api.seen, "requests to an API whose certificate is bad").toHaveLength(before);
  return failed;
};

const failBeforeCertificate = async (world: AppliedWorld): Promise<ReadonlyArray<Failed>> => {
  const { silent } = world;
  const target = { profile: SILENT, url: `https://localhost:${silent.port}` };
  const cut = failedFor("Client network socket disconnected before secure TLS connection was established");
  const notSent: Way["errors"] = (to, what) => CLOSED.errors(to, what).map((error) => error.replace("may not have been sent", "was not sent"));
  const ways: ReadonlyArray<Way> = [
    TIMED_OUT,
    { ...DROPPED, errors: cut },
    { ...CLOSED, errors: notSent },
    { ...KILLED, errors: notSent },
  ];
  const failed: Failed[] = [];
  for (const way of ways) {
    const before = silent.sockets.length;
    const call = write(world, SILENT);
    const received: Buffer[] = [];
    await expect
      .poll(
        () => {
          received.push(silent.takeReceived());
          return Buffer.concat(received).length;
        },
        { timeout: 10_000 },
      )
      .toBeGreaterThan(5);
    const connection = onlyOne(silent.sockets.slice(before), "connections");
    const result = await strikeAndWait(world, way, connection, call);
    const hello = Buffer.concat([...received, silent.takeReceived()]);
    expect(hello[0], "a TLS handshake").toBe(0x16);
    expect(hello.length, "one TLS record, so only the first message of the handshake").toBe(5 + hello.readUInt16BE(3));
    failed.push({ name: `${SILENT}: ${way.name}`, result, errors: way.errors(target, "request") });
  }
  return failed;
};

const failBeforeConnection = async (world: AppliedWorld): Promise<ReadonlyArray<Failed>> => {
  const { f } = world.server;
  const { api, profile, url } = world.targets.http;
  api.respond = (_req, res) => res.end("ok");
  expect(textOf(await write(world, profile))).toBe("HTTP 200 OK\nok");
  const requests = api.seen.length;
  const sockets = (await forwardSockets(world.server)).map((name) => join(f.socketDir, name));
  const { dir } = await programsOf(world);
  const removesTheForward = `#!/bin/sh\n/bin/rm ${sockets.map((socket) => `'${socket}'`).join(" ")}\necho '${CREDENTIAL}'\n`;
  await onLocal((fs) => fs.writeFileString(join(dir, "own-pass", "pass"), removesTheForward));
  const errors = failedFor(...sockets.map((socket) => `connect ENOENT ${socket}`))({ profile, url }, "request");
  const failed = [{ name: "the forward socket is gone", result: await write(world, profile), errors }];
  await onLocal((fs) => fs.writeFileString(join(dir, "own-pass", "pass"), `#!/bin/sh\necho '${CREDENTIAL}'\n`));
  expect(api.seen).toHaveLength(requests);
  expect(await forwardSockets(world.server), "the forward is closed").toEqual([]);
  return failed;
};

Then(
  "it does not say so when the MCP server is sure that the request was not sent, for example when the check of the API's certificate failed, or when the request timed out or the connection dropped before that check was complete",
  async (world: AppliedWorld) => {
    const failed = [
      ...(await failTokenRequests(world)),
      ...(await failOnCertificate(world)),
      ...(await failBeforeCertificate(world)),
      ...(await failBeforeConnection(world)),
    ];
    expect(failed).toHaveLength(19);
    expectErrors(failed, (error) => error);
  },
);

Then("in case of doubt, it says so", async (world: AppliedWorld) => {
  const cut = failedFor("socket hang up", "read ECONNRESET", "write EPIPE");
  const { hangsUp } = world;
  const failed = [
    { name: NOBODY, result: await write(world, NOBODY), errors: cut({ profile: NOBODY, url: NOBODY_URL }, "request") },
    { name: HANGS_UP, result: await write(world, HANGS_UP), errors: cut({ profile: HANGS_UP, url: `https://localhost:${hangsUp.port}` }, "request") },
  ];
  expect(hangsUp.sockets, "complete handshakes").toHaveLength(1);
  expectErrors(failed, withWarning);
});

Given("an `api_write` call is aborted", async (world: AppliedWorld) => {
  const { f } = await startTargets(world, "", {});
  world.messages = recordMessages(f);
  const { http, "https-token": httpsToken } = world.targets;
  for (const { target, moment } of [{ target: http, moment: ONLY_REQUEST }, { target: httpsToken, moment: AFTER_TOKEN_REQUEST }]) {
    const controller = new AbortController();
    const { call, request } = await holdRequest(world, "api_write", target, moment, controller.signal);
    controller.abort();
    await expect(call).rejects.toThrow(/abort/i);
    await expect.poll(() => target.api.aborted.includes(request), { timeout: 10_000 }).toBe(true);
  }
});

Then(
  "MCP returns no result to the agent, so the tool's description carries the same warning as `id-api-write-may-have-applied`",
  async ({ messages, server: { f } }: AppliedWorld) => {
    const { tools } = await f.client.listTools();
    expect(messages, "only the answer to the list of tools").toEqual([expect.objectContaining({ result: { tools } })]);
    const { description } = onlyOne(tools.filter(({ name }) => name === "api_write"), "api_write");
    expect(description).toContain(`If the call fails after sending, times out or is aborted, ${WARNING.replace("The API", "the API")}`);
  },
);
