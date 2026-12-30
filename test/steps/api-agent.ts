/**
 * Step definitions of the scenarios of `features/api.feature` on what the agent can set in a request: the path, and for
 * `api_write` the method, the body and its `Content-Type`.
 *
 * Every header that the test API got is compared, but for `connection`, whose value is Node's.
 */
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import type { SeenRequest } from "../api-server.ts";
import { textOf } from "../fixture.ts";
import { type ApiWorld, expectUnsent, forwardSockets, GOOD_PROFILE, OK, startApi } from "./api-calls.ts";
import { API_TOOLS, type ApiTool, passRuns } from "./config.ts";
import { expectText } from "./example-hosts.ts";

type Args = Readonly<Record<string, unknown>>;

/** A call that must fail before anything is sent, and the whole text of its error. */
export interface Refusal {
  readonly tool: ApiTool;
  readonly args: Args;
  readonly text: string;
}

const AUTHORIZATION = "Bearer Pw-Test-123";
const METHODS = ["POST", "PUT", "PATCH", "DELETE"];

const startAlone = (world: ApiWorld) => startApi(world, "", {});

const call = ({ server: { f } }: ApiWorld, tool: ApiTool, args: Args) => f.callTool(tool, { profile: GOOD_PROFILE, path: "/a", ...args });

/** Make these calls, for `expectUnsent`. */
export const makeRefusedCalls = async (world: ApiWorld, refusals: ReadonlyArray<Refusal>) => {
  const unsent = [];
  for (const { tool, args, text } of refusals) unsent.push({ name: `${tool} ${JSON.stringify(args)}`, text, result: await call(world, tool, args) });
  world.unsent = unsent;
};

const tryRefusals = async (world: ApiWorld, refusals: ReadonlyArray<Refusal>) => {
  await startAlone(world);
  await makeRefusedCalls(world, refusals);
};

/** Each of these calls fails with its text, with no request, no run of `pass` and no new forward. */
export const expectRefused = async (world: ApiWorld, refusals: ReadonlyArray<Refusal>) => {
  const state = async () => ({ requests: world.server.api.seen.length, reads: await passRuns(world), forwards: await forwardSockets(world.server) });
  const before = await state();
  expect(refusals.length).toBeGreaterThan(0);
  for (const { tool, args, text } of refusals) {
    const result = await call(world, tool, args);
    expect(result.isError, text).toBe(true);
    expect(textOf(result)).toBe(text);
  }
  expect(await state()).toEqual(before);
};

const headersOf = ({ headers }: SeenRequest) => Object.fromEntries(Object.entries(headers).filter(([name]) => name !== "connection"));

/** Make a call that works, and give its only request, as the API got it. `args` replace the profile GOOD_PROFILE and the path. */
export const send = async (world: ApiWorld, tool: ApiTool, args: Args) => {
  const { api } = world.server;
  api.seen.length = 0;
  expectText([{ name: `${tool} ${JSON.stringify(args)}`, result: await call(world, tool, args) }], OK);
  const [request, ...more] = api.seen;
  if (request === undefined || more.length > 0) throw new Error(`${api.seen.length} requests, not 1`);
  return { method: request.method, url: request.url, body: request.body, headers: headersOf(request) };
};

const ownHeaders = ({ server: { api } }: ApiWorld) => ({ host: `localhost:${api.port}`, authorization: AUTHORIZATION });

const withBody = (world: ApiWorld, contentType: string, body: string) => ({
  body,
  headers: { ...ownHeaders(world), "content-type": contentType, "content-length": String(Buffer.byteLength(body)) },
});

const noSuchArgument = (tool: ApiTool, name: string, value: unknown): Refusal => ({
  tool,
  args: { ...(tool === "api_write" && { method: "POST", body: "x" }), [name]: value },
  text: `Invalid arguments for ${tool}: Expected no excess property at ["${name}"]`,
});

const argumentsOf = async ({ server: { f } }: ApiWorld, tool: string) => {
  const { tools } = await f.client.listTools();
  const listing = tools.find(({ name }) => name === tool);
  if (listing?.inputSchema.properties === undefined) throw new Error(`${tool} lists no arguments`);
  return { names: Object.keys(listing.inputSchema.properties), more: listing.inputSchema["additionalProperties"] };
};

Then("the agent sets only `path` \\(with its query string), and for `api_write` the method, the body and `Content-Type`", async (world: ApiWorld) => {
  const others = { header: "X-A: 1", query: "b=1", host: "other.example.test", user_agent: "agent", timeout: 5, base_url: "http://other.example.test" };
  const ofWrite = { method: "POST", body: "x", content_type: "text/plain" };
  await startAlone(world);
  await expectRefused(world, [
    ...API_TOOLS.flatMap((tool) => Object.entries(others).map(([name, value]) => noSuchArgument(tool, name, value))),
    ...Object.entries(ofWrite).map(([name, value]) => noSuchArgument("api_get", name, value)),
  ]);
  expect(await argumentsOf(world, "api_get")).toEqual({ names: ["profile", "path"], more: false });
  expect(await argumentsOf(world, "api_write")).toEqual({ names: ["profile", "method", "path", "body", "content_type"], more: false });

  const path = "/users/7?limit=1&q=%C3%A9&q=a+b&empty=";
  expect(await send(world, "api_get", { path })).toEqual({ method: "GET", url: path, body: "", headers: ownHeaders(world) });
  const body = "name=a&x=%20";
  const type = "application/x-www-form-urlencoded; charset=utf-8";
  expect(await send(world, "api_write", { method: "PUT", path, body, content_type: type })).toEqual({ method: "PUT", url: path, ...withBody(world, type, body) });
  expect(await send(world, "api_write", { method: "DELETE", path })).toEqual({ method: "DELETE", url: path, body: "", headers: ownHeaders(world) });
});

const NOT_ASCII = "content_type must hold only printable ASCII characters. Nothing was sent.";
/** The error on a path that holds a control character or a space. */
export const NOT_A_PATH = "path must not contain a control character or a space. Nothing was sent.";

Then("it cannot set any other header, so it cannot set, read or replace `Authorization` or `Cookie`", async (world: ApiWorld) => {
  const lines = ["Authorization: Bearer mine", "Cookie: session=mine", "X-Extra: 1"];
  const byName = { headers: { Authorization: "Bearer mine", Cookie: "session=mine" }, authorization: "Bearer mine", Authorization: "Bearer mine", cookie: "session=mine", Cookie: "session=mine" };
  await expectRefused(world, [
    ...API_TOOLS.flatMap((tool) => Object.entries(byName).map(([name, value]) => noSuchArgument(tool, name, value))),
    ...lines.flatMap((line): ReadonlyArray<Refusal> => [
      { tool: "api_write", args: { method: "POST", body: "x", content_type: `text/plain\r\n${line}` }, text: NOT_ASCII },
      { tool: "api_get", args: { path: `/a HTTP/1.1\r\n${line}\r\n\r\n` }, text: NOT_A_PATH },
      { tool: "api_write", args: { method: "POST", path: `/a\r\n${line}` }, text: NOT_A_PATH },
    ]),
  ]);

  const { api } = world.server;
  const headerLines = `${lines.join("\r\n")}\r\n\r\n`;
  for (const method of METHODS) {
    const sent = await send(world, "api_write", { method, body: headerLines, content_type: "text/plain" });
    expect(sent, "lines of the body stay in the body").toEqual({ method, url: "/a", ...withBody(world, "text/plain", headerLines) });
  }

  api.respond = (_req, res) => {
    res.writeHead(200, { "Set-Cookie": "session=of-the-api", Authorization: "Bearer of-the-api", "X-Extra": "1" }).end("ok");
  };
  for (const tool of API_TOOLS) {
    const args = tool === "api_write" ? { method: "POST" } : {};
    for (const nth of ["the first", "after a Set-Cookie"]) {
      const { headers } = await send(world, tool, args);
      expect(headers["cookie"], `${tool}, ${nth}`).toBeUndefined();
      expect(headers["authorization"]).toBe(AUTHORIZATION);
    }
  }
});

Given("an `api_write` call with a body", async (world: ApiWorld) => {
  const notText = [{ name: "a" }, { type: "blob", blob: "AAEC", mimeType: "application/octet-stream" }, [0, 1, 255], ["a"], 5, true, null];
  await tryRefusals(
    world,
    notText.map((body) => ({ tool: "api_write", args: { method: "POST", body }, text: 'Invalid arguments for api_write: Expected string at ["body"]' })),
  );
  expect(world.unsent).toHaveLength(7);
});

Then("the body is text only; binary request bodies are not supported", async (world: ApiWorld) => {
  await expectUnsent(world);
  const texts = ["one\ntwo\r\n\tthree", "é€😀", "a\u0000b", "\u00ff\u00fe", "x".repeat(200_000)];
  for (const body of texts) {
    for (const method of METHODS) {
      expect(await send(world, "api_write", { method, body })).toEqual({ method, url: "/a", ...withBody(world, "application/json", body) });
    }
  }
  const base64 = "AAEC/w==";
  const encoded = await send(world, "api_write", { method: "PUT", body: base64, content_type: "application/octet-stream" });
  expect(encoded, "text that looks like bytes stays text").toEqual({ method: "PUT", url: "/a", ...withBody(world, "application/octet-stream", base64) });
});

Given("an `api_write` call with a body and no `content_type`", startAlone);

Then("`Content-Type` is `application\\/json`", async (world: ApiWorld) => {
  for (const method of METHODS) {
    for (const body of ['{"name":"a"}', "name=a", "<a/>"]) {
      expect(await send(world, "api_write", { method, body })).toEqual({ method, url: "/a", ...withBody(world, "application/json", body) });
    }
  }
});

Given("an `api_write` call whose body is an empty string", startAlone);

Then("it is a body", async (world: ApiWorld) => {
  for (const method of METHODS) {
    expect(await send(world, "api_write", { method, body: "" })).toEqual({ method, url: "/a", ...withBody(world, "application/json", "") });
    expect(await send(world, "api_write", { method, body: "", content_type: "text/plain" })).toEqual({ method, url: "/a", ...withBody(world, "text/plain", "") });
    expect((await send(world, "api_write", { method })).headers["content-type"], `${method} without a body`).toBeUndefined();
  }
});

Given("an `api_write` call with `content_type` without a body, or with a character outside printable ASCII", async (world: ApiWorld) => {
  const outside = ["\r\n", "\r", "\n", "\t", "\u0000", "\u001f", "\u007f", "é", "€"];
  await tryRefusals(world, [
    ...METHODS.flatMap((method) =>
      ["text/plain", ""].map((type): Refusal => ({ tool: "api_write", args: { method, content_type: type }, text: "content_type is set but there is no body. Nothing was sent." })),
    ),
    ...outside.flatMap((character) =>
      [`text/${character}plain`, `text/plain${character}`].map((type): Refusal => ({ tool: "api_write", args: { method: "POST", body: "x", content_type: type }, text: NOT_ASCII })),
    ),
  ]);
  expect(world.unsent).toHaveLength(26);
});

Given("an `api_write` call", async (world: ApiWorld) => {
  const expected = 'Invalid arguments for api_write: Expected "POST" | "PUT" | "PATCH" | "DELETE" at ["method"]';
  const others = ["HEAD", "OPTIONS", "TRACE", "CONNECT", "QUERY", "", " POST", "POST ", "POST /b HTTP/1.1\r\nX-Extra: 1", 5, null, ["POST"]];
  await tryRefusals(world, [
    ...others.map((method): Refusal => ({ tool: "api_write", args: { method }, text: expected })),
    { tool: "api_write", args: {}, text: 'Invalid arguments for api_write: Missing key at ["method"]' },
  ]);
  expect(world.unsent).toHaveLength(13);
});

Then("its `method` is exactly `POST`, `PUT`, `PATCH` or `DELETE`", async (world: ApiWorld) => {
  await expectUnsent(world);
  for (const method of METHODS) {
    expect((await send(world, "api_write", { method })).method).toBe(method);
  }
});

const USE_API_GET = "api_write does not send GET; use api_get. Nothing was sent.";

const withMethod = (method: string, text: string) => [{}, { body: "{}" }].map((body): Refusal => ({ tool: "api_write", args: { method, ...body }, text }));

Given("an `api_write` call with the method `GET`", (world: ApiWorld) => tryRefusals(world, withMethod("GET", USE_API_GET)));

Then("the call fails, saying to use `api_get`", expectUnsent);

Given("an `api_write` call with a method in lower case", (world: ApiWorld) =>
  tryRefusals(world, [
    ...METHODS.flatMap((method) =>
      [method.toLowerCase(), method.slice(0, 1) + method.slice(1).toLowerCase()].flatMap((written) => withMethod(written, `Use the method in capitals: ${method}. Nothing was sent.`)),
    ),
    ...["get", "Get"].flatMap((written) => withMethod(written, USE_API_GET)),
  ]),
);

Then("it fails, giving the method in capitals", async (world: ApiWorld) => {
  expect(world.unsent).toHaveLength(20);
  await expectUnsent(world);
  expect(await passRuns(world), "the two calls on the good profile").toHaveLength(2);
});
