/**
 * What the step files of `features/connect.feature` share. Each rule for both tools is tried on two MCP servers, one for
 * each tool. On both, the Hosts are the Docker sshd, which accepts the key of the `Host *` block. Their Login user is
 * example-user for `ssh_connect`, and toor, whose user id is 0, for `ssh_connect_root`. So a call that must fail fails for
 * the one thing that is wrong with it.
 *
 * "Without connecting" is read in the log of the Docker sshd: after the calls, it holds only the logins that a step made
 * since. The system-wide bashrc of the Docker sshd, which bash reads before each command that ssh sends, records the
 * command, and holds `id -u` back while the file `hold` is there.
 *
 * 192.0.2.10 is the Docker sshd too: a login there runs the real ssh with the address of the Docker sshd.
 */
import { spawnSync } from "node:child_process";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { expect } from "vitest";
import { shQuote } from "../../src/shell.ts";
import { GUI_PINENTRY } from "../api-server.ts";
import type { DockerSshd } from "../docker-sshd.ts";
import { type Fixture, type FixtureOptions, onLocal, textOf } from "../fixture.ts";
import { start } from "./config.ts";
import { configOf } from "./config-include.ts";
import { listHosts, mastersIn, onlyOne, type ProgramsWorld, programsOf, temporaryFolder, type Tried } from "./example-hosts.ts";
import { dockerSshd, type ScenarioWorld } from "./servers.ts";
import { loginsSeen, type ProgramWatch, watchPrograms } from "./tool-calls.ts";

/** One of the two tools, and a Login user that it accepts. */
export interface Login {
  readonly tool: "ssh_connect" | "ssh_connect_root";
  readonly user: string;
}

/** The MCP server on which `tool` is tried. */
export interface Side extends Login {
  readonly f: Fixture;
  readonly docker: DockerSshd;
}

/** What a call states. */
export interface Route {
  readonly address: string;
  readonly via?: string | undefined;
}

/** A call that must fail. */
export interface Refused extends Tried {
  readonly side: Side;
  readonly host: string;
}

/** The calls of a scenario, and what `loginsSeen` gave before them. */
export interface Attempts {
  readonly tried: ReadonlyArray<Refused>;
  readonly before: number;
}

/** The world of a scenario on the Docker sshd. */
export interface ConnectWorld extends ProgramsWorld {
  docker: DockerSshd;
  watch: ProgramWatch;
}

/** The alias that most scenarios use. */
export const HOST = "example-host-2";
/** The local ssh client. */
export const SSH = "/usr/bin/ssh";
/** The jump host of the servers of `startRoutes`. */
export const JUMP = "example-host-5";
/** What `ssh -G` gives for example-host-2 on the servers of `startRoutes`. */
export const EXAMPLE_ADDRESS = "192.0.2.10:22";
/** The local username. */
export const ME = userInfo().username;

/** Both tools, each with a Login user that it accepts. */
export const LOGINS: ReadonlyArray<Login> = [
  { tool: "ssh_connect", user: "example-user" },
  { tool: "ssh_connect_root", user: "toor" },
];

/** Lines for a block of `~/.ssh/config`. */
export const indented = (...lines: ReadonlyArray<string>) => lines.map((line) => `  ${line}\n`).join("");

/** The `Host *` block with the key `file`, so that no Host is key-only and ssh offers no other key. */
export const everyHostKey = (file: string) => `Host *\n${indented(`IdentityFile ${file}`, "IdentitiesOnly yes")}`;

/** The name of the API profile on `host`. */
export const profileOn = (host: string) => `on-${host}`;

/** An MCP server with the Allowlist `hosts`, a fake `pass`, and an API profile on each Host. */
export const startSide = async (
  world: ProgramsWorld,
  login: Login,
  hosts: ReadonlyArray<string>,
  sshConfig: string,
  options: Partial<FixtureOptions>,
): Promise<Side> => {
  const [docker, programs] = [await dockerSshd(world), await programsOf(world)];
  const [pass, gpg] = [await programs.add("own-pass", "pass"), await programs.add("own-gpg", "gpg")];
  const profiles = hosts.map(
    (host) => `  ${profileOn(host)}:\n    host: ${host}\n    base_url: https://localhost:1\n    auth: { type: bearer, entry: api/app }\n    deny_paths: []\n`,
  );
  const f = await start(world, {
    config: `hosts:\n${hosts.map((host) => `  ${host}: { sudo: true }\n`).join("")}pass_path: ${pass}\ngpg_path: ${gpg}\napi:\n${profiles.join("")}`,
    sshConfig,
    passEntries: hosts.map((host) => `${host}/${login.user}`),
    gpgAgentConf: GUI_PINENTRY,
    ...options,
  });
  await onLocal((fs) => fs.writeFileString(join(f.workDir, "upload"), "uploaded"));
  return { ...login, f, docker };
};

/** For each tool, a server with the Allowlist `hosts` and the `~/.ssh/config` that `sshConfig` gives for its Login user. */
export const startForEachTool = async (
  world: ProgramsWorld,
  hosts: ReadonlyArray<string>,
  sshConfig: (user: string) => string,
  options: Partial<FixtureOptions>,
): Promise<ReadonlyArray<Side>> => {
  const sides: Side[] = [];
  for (const login of LOGINS) sides.push(await startSide(world, login, hosts, sshConfig(login.user), options));
  return sides;
};

/** Let example-user log in to the Docker sshd with the client key, until the scenario ends. */
export const letExampleUserUseTheKey = (world: ScenarioWorld, docker: DockerSshd) => {
  world.context.onTestFinished(() => {
    docker.exec("rm -rf /home/example-user/.ssh");
  });
  docker.exec(
    "install -d -o example-user -g example-user -m 0700 /home/example-user/.ssh && " +
      "install -o example-user -g example-user -m 0600 /home/keyuser/.ssh/authorized_keys /home/example-user/.ssh/authorized_keys",
  );
};

/** The Docker sshd, where both users of LOGINS can use the client key. */
export const startUsers = async (world: ConnectWorld): Promise<DockerSshd> => {
  const docker = await dockerSshd(world);
  letExampleUserUseTheKey(world, docker);
  world.docker = docker;
  return docker;
};

/** What `ssh -G` says of `host`, asked by hand. */
export const routeOf = ({ f }: Pick<Side, "f">, host: string): Route => {
  const { status, stdout } = spawnSync(SSH, ["-F", configOf(f), "-G", host], { encoding: "utf8" });
  expect(status, `ssh -G ${host}`).toBe(0);
  const values = (name: string) =>
    stdout
      .split("\n")
      .filter((line) => line.startsWith(`${name} `))
      .map((line) => line.slice(name.length + 1));
  const address = `${onlyOne(values("hostname"), "hostname")}:${onlyOne(values("port"), "port")}`;
  const [via] = [...values("proxyjump"), ...values("proxycommand")];
  return via === undefined ? { address } : { address, via };
};

/** Call the tool of `side` with the Route that `ssh -G` gives. */
export const connectTo = (side: Side, host: string) => side.f.callTool(side.tool, { host, ...routeOf(side, host) });

/** Open a Connection with the tool of `side`; returns the text of the result. */
export const opened = async (side: Side, host: string) => {
  const result = await connectTo(side, host);
  const text = textOf(result);
  expect(result.isError ?? false, `${side.tool}: ${text}`).toBe(false);
  expect(text).toMatch(new RegExp(`^Connected to '${host}' as ${side.user} \\(`));
  return text;
};

/** Whether these are the arguments of a login that opens a Connection. */
export const isMasterLogin = (args: ReadonlyArray<string>) => args.includes("ControlMaster=yes");

const AT_EXAMPLE_ADDRESS = `Host ${HOST}\n${indented("HostName 192.0.2.10", "Port 22")}`;

const leadToDocker = (watch: ProgramWatch, docker: DockerSshd) => {
  const there = ["HostName=127.0.0.1", `Port=${docker.port}`].flatMap((option) => ["-o", option]);
  watch.replace((args) =>
    isMasterLogin(args) && args.at(-1) === HOST ? `exec ${[SSH, ...there, ...args].map(shQuote).join(" ")}` : undefined,
  );
};

/** Log in to the Docker sshd once as keyuser, outside the MCP server. */
export const logInByHand = (docker: DockerSshd) => {
  const options = ["BatchMode=yes", "IdentitiesOnly=yes", `UserKnownHostsFile=${docker.knownHosts}`].flatMap((option) => ["-o", option]);
  const { status, stderr } = spawnSync(
    SSH,
    ["-F", "/dev/null", "-i", docker.clientKey, ...options, "-p", String(docker.port), "keyuser@127.0.0.1", "true"],
    { encoding: "utf8" },
  );
  expect(status, stderr).toBe(0);
};

/** Since its log held `before` connections, the Docker sshd saw `logins`, and no other. */
export const expectLogins = async (docker: DockerSshd, before: number, logins: number) => {
  logInByHand(docker);
  await expect.poll(() => loginsSeen(docker) - before, { timeout: 10_000 }).toBe(logins + 1);
};

/** No Connection of the MCP server is open, and none of its masters runs. */
export const expectNoneOpen = async (f: Fixture, name: string) => {
  await expect.poll(() => mastersIn(f), { timeout: 10_000, message: name }).toEqual([]);
  expect(await f.sockets(), name).toEqual([]);
  const hosts = await listHosts(f);
  expect(hosts.length, name).toBeGreaterThan(0);
  for (const host of hosts) expect(host["connection_open"], name).toBe(false);
};

/** Every call of `attempts` failed, and the Host saw none of them. */
export const expectNotConnected = async ({ tried, before }: Attempts, docker: DockerSshd) => {
  expect(new Set(tried.map(({ side }) => side.tool))).toEqual(new Set(LOGINS.map(({ tool }) => tool)));
  for (const { name, result } of tried) expect(result.isError, `${name}: ${textOf(result)}`).toBe(true);
  for (const { f, tool } of new Set(tried.map(({ side }) => side))) await expectNoneOpen(f, tool);
  await expectLogins(docker, before, 0);
};

const ON_THE_HOST = "/var/tmp/sst-connect";
const BASHRC = "/etc/bash.bashrc";

const BASHRC_HOOK =
  `if [ -n "$BASH_EXECUTION_STRING" ]; then printf '%s: %s' "$LOGNAME" "$BASH_EXECUTION_STRING" > ${ON_THE_HOST}/commands/$(date +%s%N); ` +
  `if [ "$BASH_EXECUTION_STRING" = "id -u" ]; then touch ${ON_THE_HOST}/held 2>/dev/null; while [ -e ${ON_THE_HOST}/hold ]; do sleep 0.05; done; fi; fi`;

/** Record each command that the Docker sshd runs, until the scenario ends. */
export const recordCommands = (world: ConnectWorld, docker: DockerSshd) => {
  world.context.onTestFinished(() => {
    docker.exec(`mv ${BASHRC}.orig ${BASHRC}; rm -rf ${ON_THE_HOST}`);
  });
  docker.exec(
    `cp -p ${BASHRC} ${BASHRC}.orig && mkdir -p ${ON_THE_HOST}/commands && chmod 0777 ${ON_THE_HOST} ${ON_THE_HOST}/commands && ` +
      `{ printf '%s\\n' ${shQuote(BASHRC_HOOK)}; cat ${BASHRC}.orig; } > ${BASHRC}`,
  );
};

/** The commands that the Host ran since the last call, each as `<login user>: <command>`. */
export const takeCommands = (docker: DockerSshd) =>
  docker.exec(`cd ${ON_THE_HOST}/commands && for f in $(ls); do cat "$f"; printf '\\0'; rm "$f"; done`).split("\0").filter(Boolean);

/** Start `call`, a call that logs in, and run `during` while `id -u` runs on the Host. */
export const whileIdURuns = async (docker: DockerSshd, call: () => Promise<CallToolResult>, during: () => Promise<void>) => {
  docker.exec(`rm -f ${ON_THE_HOST}/held; touch ${ON_THE_HOST}/hold`);
  const running = call();
  running.catch(() => undefined);
  try {
    await expect.poll(() => docker.exec(`ls ${ON_THE_HOST}`), { timeout: 10_000 }).toMatch(/^held$/m);
    await during();
  } finally {
    docker.exec(`rm -f ${ON_THE_HOST}/hold`);
  }
  return running;
};

/** A block for the Docker sshd that sets no `User`. */
export const withoutUser = (docker: DockerSshd, alias: string) => docker.hostBlock(alias, ME).replace(`  User ${ME}\n`, "");

/** On the servers of `startRoutes`, the Host behind a ProxyJump. */
export const JUMPED = "example-host-3";
/** On the servers of `startRoutes`, the Host behind a ProxyCommand. */
export const COMMANDED = "example-host-6";
/** The Allowlist of the servers of `startRoutes`. */
export const ON_A_ROUTE = [HOST, JUMPED, COMMANDED];

/** For each tool, a server with a Host at 192.0.2.10:22, one behind a ProxyJump, and one behind a ProxyCommand. */
export const startRoutes = async (world: ConnectWorld): Promise<ReadonlyArray<Side>> => {
  const docker = await startUsers(world);
  world.watch = watchPrograms(world);
  leadToDocker(world.watch, docker);
  const jumpConfig = join(await temporaryFolder(world, "sst-jump-"), "ssh_config");
  await onLocal((fs) => fs.writeFileString(jumpConfig, docker.hostBlock(JUMP, "keyuser") + everyHostKey(docker.clientKey)));
  const onTheHost = (alias: string, user: string, proxy: string) =>
    `Host ${alias}\n${indented("Port 22", `HostKeyAlias [127.0.0.1]:${docker.port}`, proxy)}${docker.hostBlock(alias, user)}`;
  const sshConfig = (user: string) =>
    AT_EXAMPLE_ADDRESS +
    docker.hostBlock(HOST, user) +
    onTheHost(JUMPED, user, `ProxyJump ${JUMP}`) +
    onTheHost(COMMANDED, user, `ProxyCommand ${SSH} -F ${jumpConfig} -W %h:%p ${JUMP}`) +
    docker.hostBlock(JUMP, "keyuser") +
    everyHostKey(docker.clientKey);
  return startForEachTool(world, ON_A_ROUTE, sshConfig, {});
};

/** The server of each tool, whose only Host is example-host-2; the Host records its commands. */
export const startSides = async (world: ConnectWorld, options: Partial<FixtureOptions>): Promise<ReadonlyArray<Side>> => {
  const docker = await startUsers(world);
  recordCommands(world, docker);
  return startForEachTool(world, [HOST], (user) => docker.hostBlock(HOST, user) + everyHostKey(docker.clientKey), options);
};
