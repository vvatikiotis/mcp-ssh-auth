/**
 * Step definitions of the scenarios of `features/api.feature` on the forward: who sends the request, and the forward's
 * life.
 *
 * Whether a process ran on the Host shows in the last process id that the Host gave, which every new process changes.
 * What reached the Host is searched for in its files, in its log, and in the arguments and the environment of its
 * processes while a request waits for its answer. The searches of the files and of the processes also find a secret that
 * the step put there itself. The bytes of a request to an `http` base URL do cross the Host's loopback (ADR 0003), so they are not searched for there.
 *
 * In a server of `oneForEachTool`, each tool has the API profile of its own name, so each tool adds a forward.
 *
 * An error code for a forward socket comes from `failing-file-system.ts`, only while a step sets it in `failing`, which
 * also keeps the sockets that were there when they got it. The `step` of an outcome is empty, as for the first step of a
 * call in `tools-control-socket.ts`, whose step on the last sentence of the error reads it too.
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { Given, Then, When } from "quickpickle";
import { expect } from "vitest";
import { startTestApi } from "../api-server.ts";
import type { DockerSshd } from "../docker-sshd.ts";
import { type FailingCode, failingFileSystem } from "../failing-file-system.ts";
import { type FixtureOptions, onLocal, textOf } from "../fixture.ts";
import {
  API_NAME,
  type ApiWorld,
  BEARER,
  CLIENT_CREDENTIALS,
  EXAMPLE_ENTRY,
  forwardsAdded,
  forwardSockets,
  GOOD_PROFILE,
  issueTokens,
  nameApiOnHost,
  OK,
  onExampleHost2,
  openOnHost,
  startApi,
  startOnDocker,
  TOKEN_PATH,
  watchPidsOnHost,
} from "./api-calls.ts";
import { API_TOOLS, type ApiServer, type ApiTool, callApi, callsOn, connectExampleHost2, passRuns, startWithApi } from "./config.ts";
import { expectLogins, HOST } from "./connect-hosts.ts";
import { answers, typeOf } from "./control-sockets.ts";
import { type DocString, exists, expectText, listHosts, mastersIn, onlyOne, programsOf } from "./example-hosts.ts";
import { hostFilesHolding, inetSockets } from "./process.ts";
import { httpsApi, localSshd, testApi } from "./servers.ts";
import { loginsSeen, notOpen, watchPrograms } from "./tool-calls.ts";
import { CONTROL_MASTERS, controlSocketOf, killMasters, withPathsOf } from "./tools-control-socket.ts";

interface Outcome {
  readonly tool: ApiTool;
  readonly step: "";
  readonly code: FailingCode;
  readonly text: string;
  readonly socket: string;
}

/** The world of the scenarios on the forward. */
export interface ForwardWorld extends ApiWorld {
  docker: DockerSshd;
  loginsBefore: number;
  pids: { readonly before: number; readonly after: number; readonly now: () => Promise<number> };
  servers: ReadonlyArray<ApiServer>;
  closings: ReadonlyArray<Closing>;
  failing: Failing;
  outcomes: ReadonlyArray<Outcome>;
}

interface Closing {
  readonly name: string;
  readonly server: ApiServer;
  readonly socket: string;
  readonly close: () => Promise<void>;
}

interface Failing {
  code: FailingCode | undefined;
  readonly sockets: string[];
}

const UNKNOWN = "not-there";
const HOST_PORT = 8080;
const ON_THE_HOST = `http://localhost:${HOST_PORT}`;

Given("`profile` is not in the config file", async (world: ApiWorld) => {
  const { port } = await testApi();
  const without = await startWithApi(world, "");
  await connectExampleHost2(without.f);
  const { f } = await startApi(world, onExampleHost2("other", `http://localhost:${port}`, {}), {});
  const error = (known: string) => `API profile '${UNKNOWN}' is not in the config file (${known}). Nothing was sent.`;
  world.unsent = [
    ...(await callsOn(without.f, UNKNOWN)).map((tried) => ({ ...tried, text: error("it has no API profiles") })),
    ...(await callsOn(f, UNKNOWN)).map((tried) => ({ ...tried, text: error(`its API profiles: other, ${GOOD_PROFILE}`) })),
  ];
});

const API_CREDENTIAL = "Api-Credential-42";
const SENT_FORMS = [API_CREDENTIAL, Buffer.from(`example-client:${API_CREDENTIAL}`).toString("base64"), "Access-Token-1", "Access-Token-2"];
const PROCESSES = "cat /proc/[0-9]*/cmdline /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n'";

interface ApiCall {
  readonly tool: ApiTool;
  readonly profile: string;
}

const callEach = async ({ server }: ApiWorld, calls: ReadonlyArray<ApiCall>) => {
  for (const { tool, profile } of calls) expectText([await callApi(server.f, tool, profile)], OK);
};

/**
 * Make `calls` on API profiles with these `auth`s, at an API that only the Docker sshd can reach. That API must get the
 * requests `seen`, and the MCP server must run no other program than `pass` and one `ssh -O forward` for each profile.
 */
export const expectSentByServer = async (
  world: ForwardWorld,
  auths: Readonly<Record<string, string>>,
  calls: ReadonlyArray<ApiCall>,
  seen: ReadonlyArray<string>,
) => {
  const [api, programs] = [await testApi(), await programsOf(world)];
  await programs.answer(`${API_CREDENTIAL}\n`, 0);
  const profiles = Object.entries(auths).map(([name, auth]) => onExampleHost2(name, ON_THE_HOST, { auth }));
  world.docker = await startOnDocker(world, profiles.join(""), {});
  await openOnHost(world, world.docker, [{ onHost: HOST_PORT, api: api.port }]);
  api.respond = issueTokens({});
  const now = watchPidsOnHost(world, world.docker);
  world.watch = watchPrograms(world);
  world.loginsBefore = loginsSeen(world.docker);
  const before = await now();
  await callEach(world, calls);
  world.pids = { before, after: await now(), now };

  expect(api.seen.map(({ method, url }) => `${method} ${url}`)).toEqual(seen);
  const forwards = forwardsAdded(world);
  expect(forwards, "one for each profile").toHaveLength(profiles.length);
  const others = world.watch.started.filter((started) => !forwards.includes(started));
  expect(others.map(({ args }) => args.join(" "))).toEqual(calls.map(() => `show -- ${EXAMPLE_ENTRY}`));
  expect(world.watch.count(), "no other program").toBe(forwards.length + others.length);
};

/** No process started on the Host during the calls of `expectSentByServer`. */
export const expectNoProcessOnHost = async ({ pids, server: { f } }: ForwardWorld) => {
  expect(pids.after).toBe(pids.before);
  expect(textOf(await f.callTool("ssh_run", { host: HOST, command: "true" }))).toBe("[exit 0]");
  expect(await pids.now(), "a command on the Host is a process there").toBeGreaterThan(pids.after);
};

const onBothProfiles = ({ tools }: ApiWorld) => tools.flatMap((tool) => ["with-credential", "with-token"].map((profile) => ({ tool, profile })));

Then(
  "the MCP server sends the HTTP request itself, from its own process on the local machine, through an SSH forward on the Host's Connection",
  async (world: ForwardWorld) => {
    const auths = { "with-credential": BEARER, "with-token": CLIENT_CREDENTIALS };
    await expectSentByServer(world, auths, onBothProfiles(world), ["GET /a", `POST ${TOKEN_PATH}`, "GET /a", "POST /a", "POST /a"]);
  },
);

Then("no curl and no other process runs on the Host for the call", expectNoProcessOnHost);

Then("no Credential or Access token ever reaches the Host", async (world: ForwardWorld) => {
  const { docker, server } = world;
  const answer = server.api.respond;
  const whileWaiting: string[] = [];
  server.api.respond = (req, res) => {
    whileWaiting.push(docker.exec(PROCESSES));
    if (req.headers.authorization === "Bearer Access-Token-1") res.statusCode = 401;
    answer(req, res);
  };
  await callEach(world, onBothProfiles(world));
  await expectLogins(docker, world.loginsBefore, 0);
  expect(whileWaiting, "four calls, one of them again after a 401 and a token request").toHaveLength(6);
  const log = docker.log();
  for (const secret of SENT_FORMS) {
    for (const processes of whileWaiting) expect(processes).not.toContain(secret);
    expect(docker.exec(`: '${secret}'; ${PROCESSES}`), "a secret in the arguments of a process").toContain(secret);
    expect(log).not.toContain(secret);
  }
  expect(hostFilesHolding(docker, SENT_FORMS)).toBe("");
  world.context.onTestFinished(() => {
    docker.exec("rm -f /var/tmp/sst-search-check");
  });
  for (const secret of SENT_FORMS) {
    docker.exec(`echo 'before ${secret} after' > /var/tmp/sst-search-check`);
    expect(hostFilesHolding(docker, SENT_FORMS), "a secret in a file").toBe("/var/tmp/sst-search-check\n");
  }
});

const optionsWith = async (line: string): Promise<Partial<FixtureOptions>> => ({
  sshConfig: (await localSshd()).hostBlock(HOST, { extra: `  ${line}` }),
  clientCapabilities: { elicitation: {}, sampling: {}, roots: {} },
});

const oneForEachTool = async () => {
  const { port } = await testApi();
  return API_TOOLS.map((tool) => onExampleHost2(tool, `http://localhost:${port}`, {})).join("");
};

Then(
  /^the forward is added to the existing master Connection \(`ssh -O forward`\): no new login, whatever `ControlMaster` `~\/\.ssh\/config` sets \(see `id-tools-ssh-o-forward-control-master`\), and no new approval$/,
  async (world: ForwardWorld) => {
    const local = await localSshd();
    const asked: string[] = [];
    const servers: ApiServer[] = [];
    world.watch = watchPrograms(world);
    for (const line of CONTROL_MASTERS) {
      const server = await startApi(world, await oneForEachTool(), await optionsWith(line));
      server.f.client.fallbackRequestHandler = ({ method }) => {
        asked.push(method);
        return Promise.resolve({});
      };
      servers.push(server);
      const [logins, added] = [await local.authCount(), forwardsAdded(world).length];
      for (const tool of world.tools) expectText([await callApi(server.f, tool, tool)], OK);
      expect(await local.authCount(), line).toEqual(logins);
      const control = await controlSocketOf(server.f);
      const forwards = forwardsAdded(world).slice(added);
      expect(forwards, line).toHaveLength(world.tools.length);
      for (const { args } of forwards) expect(args, line).toContain(`ControlPath=${control}`);
    }
    expect(servers).toHaveLength(6);
    expect(asked, "requests to the harness, such as for an approval").toEqual([]);
    world.servers = servers;
  },
);

const endsOf = (args: ReadonlyArray<string>) => {
  const [, local, remote] = /^([^:]+):(.+)$/.exec(args[args.indexOf("-L") + 1] ?? "") ?? [];
  if (local === undefined || remote === undefined) throw new Error(`no forward in ${args.join(" ")}`);
  return { local, remote };
};

Then(
  "its local end is a Unix socket in the MCP server's subfolder of the control socket folder, never a TCP port",
  async (world: ForwardWorld) => {
    const added = forwardsAdded(world).map(({ args }) => endsOf(args).local);
    for (const server of world.servers) {
      const { f } = server;
      expect(dirname(f.socketDir)).toBe(f.controlDir);
      const sockets = (await forwardSockets(server)).map((name) => join(f.socketDir, name));
      expect(sockets).toHaveLength(world.tools.length);
      expect(added).toEqual(expect.arrayContaining(sockets));
      for (const socket of sockets) {
        expect(await typeOf(socket)).toBe("Socket");
        expect(await Effect.runPromise(answers(socket))).toBe(true);
      }
      const master = Number(onlyOne(mastersIn(f), "masters"));
      expect(await inetSockets(master), "the master, whose only socket goes to the Host").toEqual(["TCP ESTABLISHED"]);
    }
  },
);

const startUntilEnd = async (world: ForwardWorld, text: string) => {
  const api = await startTestApi((_req, res) => res.end(text));
  world.context.onTestFinished(() => api.stop());
  return api;
};

Then("its remote end is the address and port in the profile's `base_url`, as seen from the Host", async (world: ForwardWorld) => {
  const [first, second] = [await startUntilEnd(world, "on 8080"), await startUntilEnd(world, "on 80")];
  const secure = await httpsApi();
  const ends = [
    { profile: "a-port", url: ON_THE_HOST, remote: `localhost:${HOST_PORT}`, text: "on 8080" },
    { profile: "a-name", url: `http://${API_NAME}:${HOST_PORT}`, remote: `${API_NAME}:${HOST_PORT}`, text: "on 8080" },
    { profile: "an-address", url: `http://127.0.0.1:${HOST_PORT}`, remote: `127.0.0.1:${HOST_PORT}`, text: "on 8080" },
    { profile: "the-http-port", url: `http://${API_NAME}`, remote: `${API_NAME}:80`, text: "on 80" },
    { profile: "the-https-port", url: "https://localhost", remote: "localhost:443", text: "secure ok" },
  ];
  const profiles = ends.map(({ profile, url }) => onExampleHost2(profile, url, url.startsWith("https:") ? { ca_file: "ca.pem" } : {}));
  const docker = await startOnDocker(world, profiles.join(""), {
    beforeStart: ({ configDir }) => onLocal((fs) => fs.writeFileString(join(configDir, "ca.pem"), secure.ca)),
  });
  nameApiOnHost(world, docker);
  await openOnHost(world, docker, [
    { onHost: HOST_PORT, api: first.port },
    { onHost: 80, api: second.port },
    { onHost: 443, api: secure.port },
  ]);
  for (const { profile, remote, text } of ends) {
    const added = forwardsAdded(world).length;
    for (const tool of world.tools) expectText([await callApi(world.server.f, tool, profile)], `HTTP 200 OK\n${text}`);
    const { args } = onlyOne(forwardsAdded(world).slice(added), `forwards of ${profile}`);
    expect(endsOf(args).remote).toBe(remote);
  }
});

When("the first API call of a profile needs the forward", async (world: ForwardWorld) => {
  world.watch = watchPrograms(world);
  const server = await startApi(world, await oneForEachTool(), {});
  expect(await server.f.sockets(), "only the control socket").toHaveLength(1);
  expect(forwardsAdded(world)).toEqual([]);
});

Then("the MCP server opens it", async (world: ForwardWorld) => {
  const { f, api } = world.server;
  for (const [opened, tool] of API_TOOLS.entries()) {
    expectText([await callApi(f, tool, tool)], OK);
    expect(forwardsAdded(world), tool).toHaveLength(opened + 1);
    const sockets = await forwardSockets(world.server);
    expect(sockets).toHaveLength(opened + 1);
    expectText(await callsOn(f, tool), OK);
    expect(forwardsAdded(world), `later calls on the profile of ${tool}`).toHaveLength(opened + 1);
    expect(await forwardSockets(world.server)).toEqual(sockets);
  }
  expect(api.seen).toHaveLength(6);
});

const startWithForward = async (world: ForwardWorld, options: Partial<FixtureOptions>) => {
  const server = await startApi(world, "", options);
  expectText(await callsOn(server.f, GOOD_PROFILE), OK);
  const socket = join(server.f.socketDir, onlyOne(await forwardSockets(server), "forwards"));
  expect(await Effect.runPromise(answers(socket))).toBe(true);
  return { server, socket };
};

const idleTimeIsOver = async ({ f }: ApiServer) => {
  await expect.poll(() => mastersIn(f), { timeout: 15_000 }).toEqual([]);
  expect((await listHosts(f)).map(({ host, connection_open }) => ({ host, connection_open }))).toEqual([
    { host: "example-host-4", connection_open: false },
    { host: HOST, connection_open: false },
  ]);
  expect(await f.sockets(), "once a call finds the Connection closed").toEqual([]);
};

Given("the forward of a profile is open", async (world: ForwardWorld) => {
  const closed = await startWithForward(world, {});
  const vanished = await startWithForward(world, {});
  const idle = await startWithForward(world, { idleTimeout: "5s" });
  world.closings = [
    {
      ...closed,
      name: "ssh_close",
      close: async () => {
        expect(textOf(await closed.server.f.callTool("ssh_close", { host: HOST }))).toBe(`Closed the Connection to '${HOST}'.`);
        expect(await closed.server.f.sockets()).toEqual([]);
      },
    },
    { ...vanished, name: "the master is killed", close: () => killMasters(vanished.server.f) },
    { ...idle, name: "the idle time is over", close: () => idleTimeIsOver(idle.server) },
  ];
});

When("its Connection closes", async (world: ForwardWorld) => {
  for (const { close } of world.closings) await close();
});

Then("the forward closes", async (world: ForwardWorld) => {
  expect(world.closings).toHaveLength(3);
  for (const { name, server, socket } of world.closings) {
    expect(await Effect.runPromise(answers(socket)), name).toBe(false);
    const run = () => server.f.callTool("ssh_run", { host: HOST, command: "true" });
    expect((await run()).isError, name).toBe(true);
    expect(textOf(await run()), name).toBe(notOpen(HOST));
    expect(await server.f.sockets(), name).toEqual([]);
  }
});

const CODES: ReadonlyArray<FailingCode> = ["EACCES", "EPERM", "no error code"];

const isSocket = (path: string) => spawnSync("/bin/test", ["-S", path]).status === 0;

const startUnchecked = async (world: ForwardWorld) => {
  const failing: Failing = { code: undefined, sockets: [] };
  const fileSystem = failingFileSystem((method, path) => {
    if (method !== "access" || !path.includes("/fwd-") || failing.code === undefined) return undefined;
    if (isSocket(path)) failing.sockets.push(path);
    return failing.code;
  });
  world.failing = failing;
  world.watch = watchPrograms(world);
  return startApi(world, "", { fileSystem });
};

const callWithEachCode = async (world: ForwardWorld) => {
  const { failing, server } = world;
  const outcomes: Outcome[] = [];
  for (const code of CODES) {
    for (const tool of API_TOOLS) {
      failing.code = code;
      failing.sockets.length = 0;
      const { name, result } = await callApi(server.f, tool, GOOD_PROFILE);
      failing.code = undefined;
      expect(result.isError, `${name}, ${code}`).toBe(true);
      outcomes.push({ tool, step: "", code, text: textOf(result), socket: onlyOne([...new Set(failing.sockets)], "sockets that were there") });
    }
  }
  world.outcomes = outcomes;
};

Given("the profile's forward is open and its socket exists but cannot be checked", async (world: ForwardWorld) => {
  const { f } = await startUnchecked(world);
  expectText(await callsOn(f, GOOD_PROFILE), OK);
  await callWithEachCode(world);
});

Then("the call fails before the Credential is read, nothing is sent, and no second forward is added", async (world: ForwardWorld) => {
  const { f, api } = world.server;
  const expectUse = async (calls: number) => {
    expect(await passRuns(world), "runs of pass").toHaveLength(calls);
    expect(api.seen).toHaveLength(calls);
    expect(forwardsAdded(world)).toHaveLength(1);
    expect(await forwardSockets(world.server)).toHaveLength(1);
  };
  await expectUse(2);
  expectText(await callsOn(f, GOOD_PROFILE), OK);
  await expectUse(4);
});

Then("the error names the forward socket and the error code", (world: ForwardWorld) => {
  expect(world.outcomes).toHaveLength(6);
  for (const { tool, code, text, socket } of world.outcomes) {
    expect(text.split(" Nothing was sent.")[0], tool).toBe(`The forward socket ${socket} on the Connection to '${HOST}' cannot be checked: ${code}.`);
  }
});

/** Each call on a forward whose socket cannot be checked failed with this error of `features/`. */
export const expectForwardSocketError = (world: ForwardWorld, error: DocString) => {
  expect(world.outcomes).toHaveLength(6);
  for (const { tool, code, text, socket } of world.outcomes) {
    expect(text, tool).toBe(withPathsOf(world.server.f, socket, error).replace(": EACCES.", `: ${code}.`));
  }
};

Given("`ssh -O forward` succeeded", async (world: ForwardWorld) => {
  await startUnchecked(world);
});

When("the new forward socket exists but cannot be checked", async (world: ForwardWorld) => {
  await callWithEachCode(world);
});

Then(
  "the call fails, nothing is sent, the MCP server removes the socket file, and the forward does not count as open",
  async (world: ForwardWorld) => {
    const { f, api } = world.server;
    expect(api.seen).toEqual([]);
    expect(await passRuns(world), "runs of pass").toEqual([]);
    const added = forwardsAdded(world);
    expect(added.map(({ args }) => endsOf(args).local), "each call added a forward").toEqual(world.outcomes.map(({ socket }) => socket));
    for (const { stderr } of added) expect(stderr(), "ssh -O forward succeeded").toBe("");
    for (const { socket } of world.outcomes) expect(await exists(socket)).toBe(false);
    expectText(await callsOn(f, GOOD_PROFILE), OK);
    expect(forwardsAdded(world)).toHaveLength(added.length + 1);
  },
);

Then("for the forward to localhost:8080 on example-host-2, with the error code `EACCES`, the error is:", (world: ForwardWorld, error: DocString) => {
  const text = error.toString();
  expect(text).toContain("localhost:8080");
  expectForwardSocketError(world, { toString: () => text.replace("localhost:8080", `localhost:${world.server.api.port}`) });
});
