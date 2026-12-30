/**
 * What the step files of `features/api.feature` share. The Host of the API profiles is example-host-2: the local test
 * sshd, whose loopback is this machine's, or, where a step must tell the Host from this machine, the Docker sshd.
 *
 * An API that only the Docker sshd can reach runs on this machine too, on a port that no base URL names. An ssh of the
 * test's own opens the port of the base URL on the Host's loopback and leads it to the API, and only the Host's
 * /etc/hosts holds the name API_NAME.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import type { Respond } from "../api-server.ts";
import type { DockerSshd } from "../docker-sshd.ts";
import { type Fixture, type FixtureOptions, textOf } from "../fixture.ts";
import {
  type ApiServer,
  type ApiTool,
  type BadProfilesWorld,
  callsOn,
  connectExampleHost2,
  expectBadProfiles,
  type Fields,
  passRuns,
  profileText,
  startWithApi,
} from "./config.ts";
import { everyHostKey, HOST, SSH } from "./connect-hosts.ts";
import { expectText, type Tried } from "./example-hosts.ts";
import { dockerSshd, localSshd, type ScenarioWorld, testApi } from "./servers.ts";
import type { ProgramWatch } from "./tool-calls.ts";
import { isControl } from "./tools-control-socket.ts";

/** A call that must fail, and the whole text of its error. */
export interface ExpectedError extends Tried {
  readonly text: string;
}

/** The world of the scenarios in `features/api.feature`. */
export interface ApiWorld extends BadProfilesWorld {
  /** The tools that the scenario is about. */
  tools: ReadonlyArray<ApiTool>;
  /** The MCP server, whose API profile GOOD_PROFILE works. */
  server: ApiServer;
  watch: ProgramWatch;
  /** The calls that must fail without sending anything. */
  unsent: ReadonlyArray<ExpectedError>;
}

/** The API profile that each server of `startApi` has. */
export const GOOD_PROFILE = "good";
/** The entry of the API profiles in `features/`. */
export const EXAMPLE_ENTRY = "example-user/example-host-2/api/example-host-2-app";
/** An `auth` that sends the Credential as it is. */
export const BEARER = `{ type: bearer, entry: ${EXAMPLE_ENTRY} }`;
/** The token endpoint of CLIENT_CREDENTIALS. */
export const TOKEN_PATH = "/realms/example/token";
/** An `auth` that trades the Credential for an Access token. */
export const CLIENT_CREDENTIALS = `{ type: client_credentials, token_path: ${TOKEN_PATH}, client_id: example-client, entry: ${EXAMPLE_ENTRY} }`;
/** What a call that worked gives. */
export const OK = "HTTP 200 OK\nok";
/** A name that only the Host knows, for its own loopback. */
export const API_NAME = "api.example.test";

/** An API profile on example-host-2. `fields` replace its `auth` and `deny_paths`, or add a `ca_file`. */
export const onExampleHost2 = (name: string, baseUrl: string, fields: Fields) =>
  profileText(name, { host: HOST, base_url: baseUrl, auth: BEARER, deny_paths: "[]", ...fields });

/** An MCP server with these API profiles and GOOD_PROFILE, and an open Connection to example-host-2, the local test sshd. */
export const startApi = async (world: ApiWorld, profiles: string, options: Partial<FixtureOptions>): Promise<ApiServer> => {
  const { port } = await testApi();
  const good = onExampleHost2(GOOD_PROFILE, `http://localhost:${port}`, {});
  world.server = await startWithApi(world, `api:\n${profiles}${good}`, options);
  await connectExampleHost2(world.server.f);
  return world.server;
};

/**
 * An API that is its own token endpoint: it gives `Access-Token-1`, `Access-Token-2` and so on, each with a refresh token.
 * `fields` replace fields of the token response; undefined: left out.
 */
export const issueTokens = (fields: Readonly<Record<string, unknown>>): Respond => {
  let issued = 0;
  return (req, res) => {
    if (req.url !== TOKEN_PATH) return res.end("ok");
    issued += 1;
    const token = { access_token: `Access-Token-${issued}`, refresh_token: `Refresh-Token-${issued}`, token_type: "Bearer", expires_in: 3600, ...fields };
    return res.end(JSON.stringify(token));
  };
};

/** Every message that the MCP server sends to the harness from now on. */
export const recordMessages = ({ client }: Fixture): ReadonlyArray<unknown> => {
  const { transport } = client;
  if (transport?.onmessage === undefined) throw new Error("the harness is not connected");
  const { onmessage } = transport;
  const messages: unknown[] = [];
  transport.onmessage = (message, extra) => {
    messages.push(message);
    onmessage(message, extra);
  };
  return messages;
};

/** The ssh commands so far that added a forward. */
export const forwardsAdded = ({ watch }: Pick<ApiWorld, "watch">) => watch.started.filter(({ args }) => isControl(args, "forward"));

/** The names of the forward sockets of the MCP server. */
export const forwardSockets = async ({ f }: ApiServer) => (await f.sockets()).filter((name) => name.startsWith("fwd-"));

/** An MCP server with these API profiles, and an open Connection to example-host-2, the Docker sshd. */
export const startOnDocker = async (world: ApiWorld, profiles: string, options: Partial<FixtureOptions>): Promise<DockerSshd> => {
  const [docker, local] = [await dockerSshd(world), await localSshd()];
  world.server = await startWithApi(world, `api:\n${profiles}`, {
    sshConfig: docker.hostBlock(HOST, "keyuser") + local.hostBlock("example-host-4") + everyHostKey(docker.clientKey),
    ...options,
  });
  const connected = await world.server.f.callTool("ssh_connect", { host: HOST, address: docker.address });
  expect(textOf(connected)).toMatch(/^Connected to 'example-host-2'/);
  return docker;
};

const isOpen = (docker: DockerSshd, port: number) =>
  docker.exec(`bash -c ': < /dev/tcp/127.0.0.1/${port}' 2>/dev/null && echo open || echo closed`) === "open\n";

/** Until the scenario ends, each port `onHost` of the Host's loopback leads to the port `api` of this machine. */
export const openOnHost = async (
  world: ScenarioWorld,
  docker: DockerSshd,
  ports: ReadonlyArray<{ readonly onHost: number; readonly api: number }>,
) => {
  const options = ["BatchMode=yes", "IdentitiesOnly=yes", "ExitOnForwardFailure=yes", `UserKnownHostsFile=${docker.knownHosts}`, "GlobalKnownHostsFile=/dev/null"];
  const forwards = ports.flatMap(({ onHost, api }) => ["-R", `127.0.0.1:${onHost}:127.0.0.1:${api}`]);
  const tunnel = spawn(
    SSH,
    ["-F", "/dev/null", "-N", "-i", docker.clientKey, ...options.flatMap((option) => ["-o", option]), ...forwards, "-p", String(docker.port), "root@127.0.0.1"],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  const ended = once(tunnel, "exit");
  const allAre = (open: boolean) => () => ports.every(({ onHost }) => isOpen(docker, onHost) === open);
  world.context.onTestFinished(async () => {
    tunnel.kill();
    await ended;
    await expect.poll(allAre(false), { timeout: 10_000 }).toBe(true);
  });
  await expect.poll(allAre(true), { timeout: 10_000 }).toBe(true);
};

/** Until the scenario ends, the Host knows API_NAME. */
export const nameApiOnHost = (world: ScenarioWorld, docker: DockerSshd) => {
  world.context.onTestFinished(() => {
    docker.exec("cat /var/tmp/sst-hosts > /etc/hosts && rm /var/tmp/sst-hosts");
  });
  docker.exec(`cp /etc/hosts /var/tmp/sst-hosts && echo '127.0.0.1 ${API_NAME}' >> /etc/hosts`);
};

/** Asks the Docker sshd for the last process id that it gave: a new process there, however short, changes it. */
export const watchPidsOnHost = (world: ScenarioWorld, docker: DockerSshd): (() => Promise<number>) => {
  const watcher = docker.start(
    `exec perl -e '$| = 1; while (<STDIN>) { open(my $f, "<", "/proc/loadavg") or die; print((split " ", <$f>)[4], "\\n"); }'`,
  );
  const ended = once(watcher, "exit");
  world.context.onTestFinished(async () => {
    watcher.stdin.end();
    await ended;
  });
  const answers = createInterface(watcher.stdout)[Symbol.asyncIterator]();
  return async () => {
    watcher.stdin.write("\n");
    const { value } = await answers.next();
    expect(value).toMatch(/^\d+$/);
    return Number(value);
  };
};

Given(/^an `(api_get)` or `(api_write)` call$/, (world: ApiWorld, get: ApiTool, write: ApiTool) => {
  world.tools = [get, write];
});

/** Each of the world's `unsent` calls failed with its text, before `pass` ran and before a forward was added. */
export const expectUnsent = async (world: ApiWorld) => {
  const { f, api } = world.server;
  expect(world.unsent.length).toBeGreaterThan(0);
  for (const { name, result, text } of world.unsent) {
    expect(result.isError, name).toBe(true);
    expect(textOf(result), name).toBe(text);
  }
  expect(api.seen).toEqual([]);
  expect(await passRuns(world), "runs of pass").toEqual([]);
  expect(await forwardSockets(world.server)).toEqual([]);
  expectText(await callsOn(f, GOOD_PROFILE), OK);
  expect(api.seen).toHaveLength(2);
};

Then("the call fails without sending anything", expectUnsent);

Then(/^the profile is bad \(see `id-config-bad-profile`\)$/, expectBadProfiles);
