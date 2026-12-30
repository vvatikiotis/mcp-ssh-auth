/**
 * Step definitions of the scenarios of `features/api.feature` on the timeout of a request, the abort of a call, and a
 * request that fails while the control socket cannot be checked.
 *
 * The error code for the control socket comes from `failing-file-system.ts`, from the moment that the API has the request.
 * `ssh_run` then shows that the MCP server cannot check it. Also, a script gives other answers in place of `ssh -O check`.
 *
 * An answer that does not end is longer than the buffers of the sockets and of ssh together, so the API can write it only
 * when the MCP server reads it: the limit runs out in the middle of the answer.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Effect } from "effect";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { type FailingCode, failingFileSystem } from "../failing-file-system.ts";
import { textOf } from "../fixture.ts";
import { issueTokens, OK } from "./api-calls.ts";
import {
  AFTER_TOKEN_REQUEST,
  DROPPED,
  type Held,
  type HeldWorld,
  holdRequest,
  LIMIT_MS,
  type Moment,
  ONLY_REQUEST,
  REPEATED_REQUEST,
  startTargets,
  type Target,
  TIMED_OUT,
  TOKEN_REQUEST,
  TOKEN_REQUEST_AFTER_401,
  withWarning,
} from "./api-held.ts";
import { API_TOOLS, type ApiTool, callsOn } from "./config.ts";
import { HOST } from "./connect-hosts.ts";
import { expectText, listHosts } from "./example-hosts.ts";
import { watchPrograms } from "./tool-calls.ts";
import { controlSocketOf, otherAnswers } from "./tools-control-socket.ts";
import { NEVER_ABORTED } from "./transfer-calls.ts";

interface Aborted extends Held {
  readonly name: string;
  readonly target: Target;
}

interface Unchecked {
  readonly name: string;
  readonly result: CallToolResult;
  readonly error: string;
}

interface UncheckedWorld extends HeldWorld {
  unchecked: ReadonlyArray<Unchecked>;
}

const MORE_THAN_BUFFERS = 32 * 1024 * 1024;

const everyMoment = ({ http, https, "http-token": httpToken, "https-token": httpsToken }: HeldWorld["targets"]): ReadonlyArray<{ readonly target: Target; readonly moment: Moment }> => [
  { target: http, moment: ONLY_REQUEST },
  { target: https, moment: ONLY_REQUEST },
  ...[httpToken, httpsToken].flatMap((target) => [TOKEN_REQUEST, AFTER_TOKEN_REQUEST].map((moment) => ({ target, moment }))),
  ...[TOKEN_REQUEST_AFTER_401, REPEATED_REQUEST].map((moment) => ({ target: httpToken, moment })),
];

const isAborted = ({ target: { api }, request }: Pick<Aborted, "target" | "request">) =>
  expect.poll(() => api.aborted.includes(request), { timeout: 10_000, message: "the API sees the request end" }).toBe(true);

const errorOf = (tool: ApiTool, moment: Moment, error: string) => (tool === "api_write" && moment.what === "request" ? withWarning(error) : error);

Then("each HTTP request, including the token request, times out after {int} s", async (world: HeldWorld, seconds: number) => {
  expect(seconds * 1000).toBe(LIMIT_MS);
  await startTargets(world, "", {});
  const { f } = world.server;
  for (const { target, moment } of everyMoment(world.targets)) {
    for (const tool of world.tools) {
      const { call, request, res } = await holdRequest(world, tool, target, moment, NEVER_ABORTED);
      await TIMED_OUT.strike(world, res);
      const result = await call;
      expect(result.isError, tool).toBe(true);
      expect([textOf(result)]).toEqual(TIMED_OUT.errors(target, moment.what).map((error) => errorOf(tool, moment, error)));
      await isAborted({ target, request });
    }
  }

  const { "http-token": target } = world.targets;
  const inTime = LIMIT_MS - 1;
  for (const tool of world.tools) {
    const { call, request, res } = await holdRequest(world, tool, target, TOKEN_REQUEST, NEVER_ABORTED);
    const answered = target.api.seen.length;
    const ends: Held["res"][] = [];
    target.api.respond = (_request, end) => ends.push(end);
    await Effect.runPromise(world.clock.adjust(inTime));
    issueTokens({})(request, res);
    await expect.poll(() => target.api.seen.length, { timeout: 10_000 }).toBe(answered + 1);
    await expect.poll(() => ends.length, { timeout: 10_000 }).toBe(1);
    for (const end of ends) end.write("the answer starts, ");
    await Effect.runPromise(world.clock.adjust(inTime));
    for (const end of ends) end.end("and ends");
    expectText([{ name: `${tool}: each request has its own 15 s`, result: await call }], "HTTP 200 OK\nthe answer starts, and ends");
  }

  const { call, res } = await holdRequest(world, "api_get", world.targets.http, ONLY_REQUEST, NEVER_ABORTED);
  await new Promise<void>((resolve) => res.write("x".repeat(MORE_THAN_BUFFERS), () => resolve()));
  await TIMED_OUT.strike(world, res);
  expect([textOf(await call)], "an answer that does not end").toEqual(TIMED_OUT.errors(world.targets.http, "request"));
  world.targets.http.api.respond = (_req, end) => end.end("ok");
  expectText(await callsOn(f, "http"), OK);
});

/** Abort calls of both tools, each while the API holds one of its requests. */
export const abortApiCalls = async (world: HeldWorld & { aborted: ReadonlyArray<Aborted> }) => {
  await startTargets(world, "", {});
  const aborted: Aborted[] = [];
  for (const { target, moment } of everyMoment(world.targets)) {
    for (const tool of world.tools) {
      const controller = new AbortController();
      const held = await holdRequest(world, tool, target, moment, controller.signal);
      expect(target.api.aborted, "until the abort").not.toContain(held.request);
      controller.abort();
      const name = `the ${moment.what} of ${tool} on ${target.profile}`;
      await isAborted({ target, request: held.request });
      await listHosts(world.server.f);
      expect(target.api.seen.at(-1), `${name}: the last request`).toBe(held.request);
      aborted.push({ ...held, name, target });
    }
  }
  world.aborted = aborted;
};

Then("the request is cancelled", async (world: HeldWorld & { readonly aborted: ReadonlyArray<Aborted> }) => {
  expect(world.aborted).toHaveLength(16);
  for (const { name, call } of world.aborted) await expect(call, name).rejects.toThrow(/abort/i);
  for (const { profile, api } of Object.values(world.targets)) {
    api.respond = issueTokens({});
    expectText(await callsOn(world.server.f, profile), OK);
  }
});

const CODES: ReadonlyArray<FailingCode> = ["EACCES", "EPERM", "no error code"];

Given("a request fails and the control socket of its Connection cannot be checked", async (world: UncheckedWorld) => {
  let code: FailingCode | undefined;
  const fileSystem = failingFileSystem((method, path) => (method === "access" && path.includes("/ctl-") ? code : undefined));
  const { f } = await startTargets(world, "", { fileSystem });
  const watch = watchPrograms(world);
  const socket = await controlSocketOf(f);
  const { http, "http-token": httpToken } = world.targets;
  const requests = [
    { target: http, moment: ONLY_REQUEST },
    { target: httpToken, moment: TOKEN_REQUEST },
  ];
  const unchecked: Unchecked[] = [];
  for (const way of [DROPPED, TIMED_OUT]) {
    for (const { target, moment } of requests) {
      for (const tool of API_TOOLS) {
        for (const failing of CODES) {
          const name = `${tool} on ${target.profile}, ${way.name}, ${failing}`;
          const { call, res } = await holdRequest(world, tool, target, moment, NEVER_ABORTED);
          code = failing;
          await way.strike(world, res);
          const result = await call;
          const run = textOf(await f.callTool("ssh_run", { host: HOST, command: "true" }));
          expect(run, name).toContain(`Cannot tell whether the Connection to '${HOST}' is still open: its control socket ${socket} cannot be checked: ${failing}.`);
          code = undefined;
          for (const error of way.errors(target, moment.what)) unchecked.push({ name, result, error: errorOf(tool, moment, error) });
        }
      }
    }
  }
  for (const { script, why } of otherAnswers(socket)) {
    for (const tool of API_TOOLS) {
      const { call, res } = await holdRequest(world, tool, http, ONLY_REQUEST, NEVER_ABORTED);
      watch.replace((args) => (args.includes("check") ? script(args) : undefined));
      const checksBefore = watch.started.length;
      await DROPPED.strike(world, res);
      const result = await call;
      watch.replace(() => undefined);
      const name = `${tool}, ssh -O check: ${why}`;
      expect(watch.started.slice(checksBefore).map(({ args }) => args.includes("check")), name).toEqual([true]);
      for (const error of DROPPED.errors(http, "request")) unchecked.push({ name, result, error: errorOf(tool, ONLY_REQUEST, error) });
    }
  }
  expect(unchecked).toHaveLength(24 + 2 * otherAnswers(socket).length);
  world.unchecked = unchecked;
});

Then("the error gives the request's own failure", ({ unchecked }: UncheckedWorld) => {
  expect(unchecked.length).toBeGreaterThan(24);
  for (const { name, result, error } of unchecked) {
    expect(result.isError, name).toBe(true);
    expect(textOf(result), name).toBe(error);
  }
});

Then("it does not say the Connection vanished", async ({ unchecked, server: { f }, targets }: UncheckedWorld) => {
  for (const { name, result } of unchecked) expect(textOf(result), name).not.toContain("vanished");
  targets.http.api.respond = (_req, res) => res.end("ok");
  expectText(await callsOn(f, targets.http.profile), OK);
  expect(textOf(await f.callTool("ssh_run", { host: HOST, command: "true" }))).toBe("[exit 0]");
});
