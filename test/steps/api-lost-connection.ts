/**
 * Step definitions of `features/api.feature`: a Connection that vanished before, during or after an API request. The Host
 * is example-host-2, the local test sshd.
 *
 * - Each tool has an MCP server of its own, as the first call that finds the Connection gone closes it.
 * - A killed master ends its side of the forward at once, so the request fails before it can time out. So for a timeout
 *   the master stays, and while the API holds its answer the control socket goes, or a script says in place of
 *   `ssh -O check` that no master listens on it.
 */
import { Given, Then, When } from "quickpickle";
import { expect } from "vitest";
import { shQuote } from "../../src/shell.ts";
import { elapse, onLocal, testClock, textOf } from "../fixture.ts";
import { type ApiWorld, OK, onExampleHost2, startApi } from "./api-calls.ts";
import { LIMIT_MS, lostConnection, WARNING, withWarning } from "./api-held.ts";
import { API_TOOLS, type ApiServer, type ApiTool, callApi, EXAMPLE_PROFILE } from "./config.ts";
import { HOST } from "./connect-hosts.ts";
import { type DocString, expectText, listHosts, type Tried } from "./example-hosts.ts";
import { localSshd, testApi } from "./servers.ts";
import { notOpen, watchPrograms } from "./tool-calls.ts";
import { controlSocketOf, killMasters } from "./tools-control-socket.ts";

interface ToolOnServer {
  readonly tool: ApiTool;
  readonly server: ApiServer;
}

interface Lost extends ToolOnServer, Tried {}

interface World extends ApiWorld {
  servers: ReadonlyArray<ToolOnServer>;
  lost: ReadonlyArray<Lost>;
  logins: number;
}

const urlOfApi = async () => `http://localhost:${(await testApi()).port}`;

const loginsSoFar = async () => (await (await localSshd()).authCount()).connections;

const startWithForward = async (world: World, tool: ApiTool, clock: ReturnType<typeof testClock>): Promise<ToolOnServer> => {
  const server = await startApi(world, onExampleHost2(EXAMPLE_PROFILE, await urlOfApi(), {}), { clock });
  expectText([await callApi(server.f, tool, EXAMPLE_PROFILE)], OK);
  return { tool, server };
};

const expectNotOpen = async ({ server: { f } }: ToolOnServer) => {
  expect(textOf(await f.callTool("ssh_run", { host: HOST, command: "true" }))).toBe(notOpen(HOST));
  expect(await listHosts(f)).toContainEqual(expect.objectContaining({ host: HOST, connection_open: false }));
  expect(await f.sockets()).toEqual([]);
};

const expectErrors = (lost: ReadonlyArray<Lost>, error: string, ofWrite: string) => {
  expect(new Set(lost.map(({ tool }) => tool))).toEqual(new Set(API_TOOLS));
  for (const { name, tool, result } of lost) {
    expect(result.isError, name).toBe(true);
    expect(textOf(result), name).toBe(tool === "api_write" ? ofWrite : error);
  }
};

Given("an API profile whose forward is open", async (world: World) => {
  const servers: ToolOnServer[] = [];
  for (const tool of API_TOOLS) servers.push(await startWithForward(world, tool, testClock()));
  world.servers = servers;
  world.logins = await loginsSoFar();
});

When("the ssh master of its Connection is killed, and its sockets stay", async ({ servers }: World) => {
  for (const { server } of servers) {
    const before = await server.f.sockets();
    await killMasters(server.f);
    expect(before).toHaveLength(2);
    expect(await server.f.sockets()).toEqual(before);
  }
});

Then("the next `api_get` or `api_write` call on it fails, nothing is sent, and ssh does not log in again", async (world: World) => {
  const api = await testApi();
  api.seen.length = 0;
  const lost: Lost[] = [];
  for (const { tool, server } of world.servers) lost.push({ tool, server, ...(await callApi(server.f, tool, EXAMPLE_PROFILE)) });
  world.lost = lost;
  for (const { name, result } of lost) expect(result.isError, name).toBe(true);
  expect(api.seen).toEqual([]);
  expect(await loginsSoFar()).toBe(world.logins);
});

Then("the error on the API profile `example-host-2-app` is:", ({ lost }: World, error: DocString) => {
  expectErrors(lost, String(error), String(error));
});

Then("the Connection no longer counts as open", async ({ lost }: World) => {
  for (const one of lost) await expectNotOpen(one);
});

Then(
  'when the master is killed during the request, the error says `may not have been sent` instead of `was not sent`',
  async (world: World) => {
    const api = await testApi();
    const lost: Lost[] = [];
    for (const tool of API_TOOLS) {
      const one = await startWithForward(world, tool, testClock());
      const killed: Promise<void>[] = [];
      api.respond = () => {
        killed.push(killMasters(one.server.f));
      };
      lost.push({ ...one, ...(await callApi(one.server.f, tool, EXAMPLE_PROFILE)) });
      expect(killed).toHaveLength(1);
      await Promise.all(killed);
      api.reset();
    }
    const [error] = lostConnection({ profile: EXAMPLE_PROFILE, url: await urlOfApi() }, "request");
    expectErrors(lost, String(error), withWarning(String(error)));
    for (const one of lost) await expectNotOpen(one);
  },
);

Given("an `api_get` or `api_write` request timed out, and its Connection vanished", async (world: World) => {
  const api = await testApi();
  const watch = watchPrograms(world);
  const refuses = (socket: string) => `echo ${shQuote(`Control socket connect(${socket}): Connection refused`)} >&2; exit 255`;
  const ways = [
    (socket: string) => onLocal((fs) => fs.remove(socket)),
    (socket: string) => {
      watch.replace((args) => (args.includes("check") ? refuses(socket) : undefined));
    },
  ];
  const lost: Lost[] = [];
  for (const vanish of ways) {
    for (const tool of API_TOOLS) {
      const clock = testClock();
      const one = await startWithForward(world, tool, clock);
      const { f } = one.server;
      world.context.onTestFinished(() => killMasters(f));
      const socket = await controlSocketOf(f);
      api.respond = () => undefined;
      api.seen.length = 0;
      const call = callApi(f, tool, EXAMPLE_PROFILE);
      await expect.poll(() => api.seen.length, { timeout: 10_000 }).toBe(1);
      await vanish(socket);
      await elapse(clock, LIMIT_MS);
      lost.push({ ...one, ...(await call) });
      watch.replace(() => undefined);
      api.reset();
    }
  }
  world.lost = lost;
});

Then("for the API profile `example-host-2-app` at `http:\\/\\/localhost:8080` the error is:", async ({ lost }: World, error: DocString) => {
  const ours = String(error).replace("http://localhost:8080", await urlOfApi());
  expectErrors(lost, ours, withWarning(ours));
});

Then("for `api_write` it also says that the API may still have applied the change", async ({ lost }: World) => {
  expect(lost.filter(({ result }) => textOf(result).endsWith(WARNING)).map(({ tool }) => tool)).toEqual(["api_write", "api_write"]);
  for (const one of lost) await expectNotOpen(one);
});
