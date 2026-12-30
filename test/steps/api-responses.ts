/**
 * Step definitions of the scenarios of `features/api.feature` on the result of an API call: its status, body and headers,
 * its output limits, and a binary response.
 *
 * The 1 MB in memory is measured as for `ssh_run`, on an answer of 240 MB. The test API writes it piece by piece, each one
 * after ssh took the one before it, because its buffers are in the same process as those of the MCP server.
 */
import { once } from "node:events";
import { gzipSync } from "node:zlib";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import type { Respond } from "../api-server.ts";
import { textOf } from "../fixture.ts";
import { type ApiWorld, CLIENT_CREDENTIALS, GOOD_PROFILE, issueTokens, onExampleHost2, recordMessages, startApi, TOKEN_PATH } from "./api-calls.ts";
import { API_TOOLS, apiArguments, callsOn } from "./config.ts";
import { expectText, type Tried } from "./example-hosts.ts";
import { KB_50, KEPT_1_MB, linesUpTo, longLines, MB_1, mostBufferMemoryDuring, notice } from "./run.ts";
import { testApi } from "./servers.ts";

interface ResponseWorld extends ApiWorld {
  tried: ReadonlyArray<Tried>;
}

interface Answer {
  readonly status: number;
  readonly body: string | Buffer;
  readonly text: string;
}

const answering =
  (status: number, headers: Readonly<Record<string, string>>, body: string | Buffer): Respond =>
  (_req, res) =>
    res.writeHead(status, headers).end(body);

const callBoth = async ({ server: { f, api } }: ApiWorld, respond: Respond): Promise<ReadonlyArray<Tried>> => {
  api.respond = respond;
  return callsOn(f, GOOD_PROFILE);
};

const expectAnswers = async (world: ApiWorld, answers: ReadonlyArray<Answer>, isError: boolean) => {
  const all: Tried[] = [];
  expect(answers.length).toBeGreaterThan(0);
  for (const { status, body, text } of answers) {
    const tried = await callBoth(world, answering(status, {}, body));
    expectText(tried, text);
    for (const { name, result } of tried) expect(result.isError ?? false, `${name}: ${status}`).toBe(isError);
    all.push(...tried);
  }
  return all;
};

Given("an API response", async (world: ResponseWorld) => {
  const { port } = await testApi();
  await startApi(world, onExampleHost2("with-token", `http://localhost:${port}`, { auth: CLIENT_CREDENTIALS }), {});
});

Then("the result is the HTTP status, then the response body as text", async (world: ResponseWorld) => {
  await expectAnswers(
    world,
    [
      { status: 200, body: '{"users":[]}', text: 'HTTP 200 OK\n{"users":[]}' },
      { status: 200, body: "", text: "HTTP 200 OK\n" },
      { status: 200, body: "é€😀\r\n\tone\n\n", text: "HTTP 200 OK\né€😀\r\n\tone\n\n" },
      { status: 200, body: "HTTP 500 Internal Server Error\n", text: "HTTP 200 OK\nHTTP 500 Internal Server Error\n" },
      { status: 201, body: '{"id":7}', text: 'HTTP 201 Created\n{"id":7}' },
      { status: 204, body: "", text: "HTTP 204 No Content\n" },
      { status: 304, body: "", text: "HTTP 304 Not Modified\n" },
    ],
    false,
  );
  const ownWords = await callBoth(world, (_req, res) => res.writeHead(200, "Done as asked", { "Content-Type": "application/json" }).end("[]"));
  expectText(ownWords, "HTTP 200 Done as asked\n[]");
  const noWords = await callBoth(world, (_req, res) => res.socket?.end("HTTP/1.1 200 \r\nContent-Length: 2\r\n\r\nok"));
  expectText(noWords, "HTTP 200\nok");
});

Given("an API response with a 4xx or 5xx status", async (world: ResponseWorld) => {
  await startApi(world, "", {});
  world.tried = await expectAnswers(
    world,
    [
      { status: 400, body: '{"error":"bad"}', text: 'HTTP 400 Bad Request\n{"error":"bad"}' },
      { status: 401, body: "who?", text: "HTTP 401 Unauthorized\nwho?" },
      { status: 404, body: "no such user", text: "HTTP 404 Not Found\nno such user" },
      { status: 409, body: "exists", text: "HTTP 409 Conflict\nexists" },
      { status: 499, body: "", text: "HTTP 499 unknown\n" },
      { status: 500, body: "", text: "HTTP 500 Internal Server Error\n" },
      { status: 503, body: "down", text: "HTTP 503 Service Unavailable\ndown" },
      { status: 599, body: "late", text: "HTTP 599 unknown\nlate" },
    ],
    true,
  );
  await expectAnswers(world, [{ status: 399, body: "almost", text: "HTTP 399 unknown\nalmost" }], false);
});

const HEADER_VALUE = "a-header-of-the-api";

const HEADERS = {
  Location: `/users/${HEADER_VALUE}`,
  Link: `</users?page=2&of=${HEADER_VALUE}>; rel="next"`,
  "Set-Cookie": `session=${HEADER_VALUE}`,
  "WWW-Authenticate": `Bearer realm="${HEADER_VALUE}"`,
  "Content-Type": `text/plain; note=${HEADER_VALUE}`,
  "X-Extra": HEADER_VALUE,
  Trailer: "X-Last",
};

Then("its headers never reach the agent", async (world: ResponseWorld) => {
  const { f, api } = world.server;
  const messages = recordMessages(f);
  const withHeaders =
    (status: number, body: string): Respond =>
    (_req, res) => {
      res.writeEarlyHints({ link: HEADERS.Link });
      res.writeHead(status, HEADERS).write(body);
      res.addTrailers({ "X-Last": HEADER_VALUE });
      res.end();
    };
  const answers: ReadonlyArray<Answer> = [
    { status: 200, body: "ok", text: "HTTP 200 OK\nok" },
    { status: 201, body: "made", text: "HTTP 201 Created\nmade" },
    { status: 302, body: "moved", text: "HTTP 302 Found\nmoved" },
    { status: 401, body: "who?", text: "HTTP 401 Unauthorized\nwho?" },
    { status: 200, body: "\u0000", text: `HTTP 200 OK: the response of API profile '${GOOD_PROFILE}' is binary; only text is returned. Use ssh_get to download files.` },
  ];
  for (const { status, body, text } of answers) expectText(await callBoth(world, withHeaders(status, String(body))), text);

  const issue = issueTokens({});
  api.respond = (req, res) => {
    if (req.url !== TOKEN_PATH) return withHeaders(200, "ok")(req, res);
    for (const [name, value] of Object.entries(HEADERS).filter(([one]) => one !== "Trailer")) res.setHeader(name, value);
    return issue(req, res);
  };
  expectText(await callsOn(f, "with-token"), "HTTP 200 OK\nok");

  expect(messages, "one result for each call").toHaveLength(2 * (answers.length + 1));
  const sent = JSON.stringify(messages);
  expect(sent).not.toContain(HEADER_VALUE);
  for (const name of Object.keys(HEADERS)) expect(sent.toLowerCase()).not.toContain(name.toLowerCase());
  expect(f.warnings).toEqual([]);
});

const y = (count: number) => "y".repeat(count);

const expectCuts = async (world: ApiWorld) => {
  const all = [
    { body: linesUpTo(1, 2000), text: linesUpTo(1, 2000) },
    { body: linesUpTo(1, 2001), text: notice("2000 lines (8896 bytes)", " of 2001 lines (8898 bytes)") + linesUpTo(2, 2001) },
    { body: linesUpTo(1, 2500), text: notice("2000 lines (9501 bytes)", " of 2500 lines (11393 bytes)") + linesUpTo(501, 2500) },
    { body: y(KB_50), text: y(KB_50) },
    { body: y(KB_50 + 1), text: notice("1 lines (51200 bytes)", " of 1 lines (51201 bytes)") + y(KB_50) },
    { body: longLines(1, 1000), text: notice("507 lines (51200 bytes)", " of 1000 lines (101000 bytes)") + longLines(1, 1000).slice(-KB_50) },
    { body: longLines(1, 3000), text: notice("507 lines (51200 bytes)", " of 3000 lines (303000 bytes)") + longLines(1, 3000).slice(-KB_50) },
    { body: y(MB_1), text: notice("1 lines (51200 bytes)", " of 1 lines (1048576 bytes)") + y(KB_50) },
    { body: y(MB_1 + 1), text: notice("1 lines (51200 bytes)", KEPT_1_MB) + y(KB_50) },
    { body: `${y(MB_1)}\n${linesUpTo(1, 2500)}`, text: notice("2000 lines (9501 bytes)", KEPT_1_MB) + linesUpTo(501, 2500) },
  ];
  await expectAnswers(world, all.map(({ body, text }) => ({ status: 200, body, text: `HTTP 200 OK\n${text}` })), false);
  const long = notice("2000 lines (8896 bytes)", " of 2001 lines (8898 bytes)") + linesUpTo(2, 2001);
  await expectAnswers(world, [{ status: 500, body: linesUpTo(1, 2001), text: `HTTP 500 Internal Server Error\n${long}` }], true);
};

const expectWholeCharacters = async (world: ApiWorld) => {
  for (const character of ["é", "€", "😀"]) {
    const width = Buffer.byteLength(character);
    for (const { count, ofAll } of [{ count: 30_000, ofAll: true }, { count: Math.ceil(MB_1 / width) + 1, ofAll: false }]) {
      for (let after = 0; after < width; after++) {
        const shown = Math.floor((KB_50 - after) / width);
        const of = ofAll ? ` of 1 lines (${count * width + after} bytes)` : KEPT_1_MB;
        const text = `${notice(`1 lines (${shown * width + after} bytes)`, of)}${character.repeat(shown)}${"x".repeat(after)}`;
        await expectAnswers(world, [{ status: 200, body: `${character.repeat(count)}${"x".repeat(after)}`, text: `HTTP 200 OK\n${text}` }], false);
      }
    }
  }
};

const MEGABYTES = 240;

const expectLittleMemory = async (world: ApiWorld) => {
  const { f, api } = world.server;
  const piece = Buffer.from(y(MB_1));
  const written: Promise<void>[] = [];
  api.respond = (_req, res) => {
    const write = async () => {
      for (let i = 0; i < MEGABYTES; i++) if (!res.write(piece)) await once(res, "drain");
      res.end();
    };
    const writing = write();
    writing.catch(() => undefined);
    written.push(writing);
  };
  for (const tool of API_TOOLS) {
    const call = f.callTool(tool, apiArguments(tool, GOOD_PROFILE));
    const most = await mostBufferMemoryDuring(call);
    expect(textOf(await call), tool).toBe(`HTTP 200 OK\n${notice("1 lines (51200 bytes)", KEPT_1_MB)}${y(KB_50)}`);
    expect(most, `memory for ${MEGABYTES} MB with ${tool}`).toBeLessThan(MEGABYTES * MB_1 * 0.5);
  }
  await Promise.all(written);
  expect(written).toHaveLength(API_TOOLS.length);
};

Then(
  /^its output limits are as for `ssh_run` \(2000 lines \/ 50 KB to the agent, 1 MB in memory; see `id-run-output-limits`\)$/,
  async (world: ResponseWorld) => {
    await expectCuts(world);
    await expectWholeCharacters(world);
    await expectLittleMemory(world);
  },
);

const BINARY_TYPES = [
  "image/png",
  "IMAGE/JPEG",
  "audio/mpeg",
  "video/mp4",
  "font/woff2",
  "application/octet-stream",
  "application/pdf; version=2",
  "application/zip",
  "application/gzip",
  "application/x-tar",
  "application/x-7z-compressed",
  "application/x-bzip2",
  "application/vnd.example+zip",
];

Given("a binary response", async (world: ResponseWorld) => {
  await startApi(world, "", {});
  const cut = Buffer.concat([Buffer.from(linesUpTo(1, 2500)), Buffer.from([0xff])]);
  const answers: ReadonlyArray<{ readonly name: string; readonly status: string; readonly respond: Respond }> = [
    ...BINARY_TYPES.map((type) => ({ name: type, status: "200 OK", respond: answering(200, { "Content-Type": type }, "text") })),
    { name: "a NUL byte", status: "200 OK", respond: answering(200, { "Content-Type": "text/plain" }, "a\u0000b") },
    { name: "bytes that are not UTF-8", status: "200 OK", respond: answering(200, {}, Buffer.from([0xff, 0xfe, 0x41])) },
    { name: "a part of a character", status: "200 OK", respond: answering(200, {}, Buffer.from("a€").subarray(0, 3)) },
    { name: "a compressed body", status: "200 OK", respond: answering(200, { "Content-Encoding": "gzip" }, gzipSync("text")) },
    { name: "more than the agent gets", status: "200 OK", respond: answering(200, {}, cut) },
    { name: "more than 1 MB", status: "200 OK", respond: answering(200, {}, Buffer.alloc(2 * MB_1, 0xff)) },
    { name: "a 5xx status", status: "500 Internal Server Error", respond: answering(500, { "Content-Type": "image/png" }, "text") },
  ];
  const tried: Tried[] = [];
  for (const { name, status, respond } of answers) {
    const both = await callBoth(world, respond);
    expectText(both, `HTTP ${status}: the response of API profile '${GOOD_PROFILE}' is binary; only text is returned. Use ssh_get to download files.`);
    tried.push(...both.map((one) => ({ ...one, name: `${one.name}: ${name}` })));
  }
  world.tried = tried;
});

Then("the call fails and suggests `ssh_get` for files", async (world: ResponseWorld) => {
  expect(world.tried).toHaveLength(2 * (BINARY_TYPES.length + 7));
  for (const { name, result } of world.tried) {
    expect(result.isError, name).toBe(true);
    expect(textOf(result), name).toMatch(/ Use ssh_get to download files\.$/);
  }
  for (const type of ["text/html; charset=utf-8", "application/json", "application/xml", "application/x-yaml"]) {
    expectText(await callBoth(world, answering(200, { "Content-Type": type }, "text")), "HTTP 200 OK\ntext");
  }
});
