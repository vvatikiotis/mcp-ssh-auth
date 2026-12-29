/**
 * Step definitions of `features/connect.feature` on text that comes from the Host: what it sends during the login, and what
 * `id -u` prints. Each case is tried with both tools, `ssh_connect` and `ssh_connect_root`.
 *
 * The Host is the Docker sshd, whose banner, PAM rules and `id` a scenario replaces until it ends; the real `id` is then
 * `/usr/bin/id.real`. That sshd does not choose its reason for disconnecting. A TCP server that does stands in for a Host
 * that got the password in an earlier login: it answers ssh's version line with a disconnect message, which SSH allows
 * before any key exchange. A shell script stands in for ssh where the Host's list of authentication methods holds lines.
 *
 * The `id` that prints its marker first waits 0.5 s before it prints the user id. The marker also goes to stderr, which
 * ssh passes on through another pipe: without the pause, it could reach the MCP server after the user id.
 */
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { shQuote } from "../../src/shell.ts";
import type { DockerSshd } from "../docker-sshd.ts";
import { type Fixture, onLocal, textOf } from "../fixture.ts";
import { start } from "./config.ts";
import { configOf } from "./config-include.ts";
import { expectNoneOpen, HOST, isMasterLogin } from "./connect-hosts.ts";
import { reloadSshd, SSHD_CONFIG, sshByHand } from "./connect-login.ts";
import {
  allowlist,
  blockAt,
  expectReasons,
  KEY_ONLY_HOST,
  keyRefused,
  loginFailed,
  MARKER,
  NO_ENTRY_HOST,
  otherLines,
  reasonOf,
  type Refused,
  tcpHost,
  TOOLS,
  USER,
  whileRefused,
  withEachTool,
} from "./connect-login-errors.ts";
import { CREDENTIAL, listHosts, type ProgramsWorld, type Server, startWithOwnPrograms, type Tried } from "./example-hosts.ts";
import type { ScenarioWorld } from "./servers.ts";
import type { ProgramWatch } from "./tool-calls.ts";
import { effectiveOptions } from "./tools-control-socket.ts";

interface World extends ProgramsWorld {
  watch: ProgramWatch;
  server: Pick<Server, "f" | "docker">;
  failures: ReadonlyArray<{ readonly tried: Tried; readonly expected: string }>;
  refusals: ReadonlyArray<Refused>;
}

/** Whether these are the arguments of the ssh that runs `id -u` for the root check. */
export const isIdU = (args: ReadonlyArray<string>) => args.at(-1) === "id -u";

const BANNER = `Banner-${MARKER}`;
const INSTRUCTION = `Instruction-${MARKER}`;
const DISCONNECT_REASON = "Too many authentication failures";
const PAM_RULES = "/etc/pam.d/sshd";

const sendsText = async (world: World, docker: DockerSshd) => {
  const putBack = `rm -f ${SSHD_CONFIG} /etc/sst-*; if [ -e ${PAM_RULES}.orig ]; then mv ${PAM_RULES}.orig ${PAM_RULES}; fi`;
  world.context.onTestFinished(() => reloadSshd(docker, `{ ${putBack}; true; }`));
  const rules = "auth required pam_unix.so\\nauth optional pam_echo.so file=/etc/sst-instruction\\nauth required pam_deny.so";
  await reloadSshd(
    docker,
    `echo ${BANNER} > /etc/sst-banner && echo ${INSTRUCTION} > /etc/sst-instruction && ` +
      `printf 'Banner /etc/sst-banner\\nKbdInteractiveAuthentication yes\\nMaxAuthTries 2\\n' > ${SSHD_CONFIG} && ` +
      `cp -p ${PAM_RULES} ${PAM_RULES}.orig && sed -i 's|^@include common-auth$|${rules}|' ${PAM_RULES}`,
  );
};

const uint32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
};

const sshString = (text: string) => Buffer.concat([uint32(Buffer.byteLength(text)), Buffer.from(text)]);

const SSH_MSG_DISCONNECT = 1;
const TOO_MANY_FAILURES = 2;

const disconnectPacket = (reason: string) => {
  const payload = Buffer.concat([Buffer.from([SSH_MSG_DISCONNECT]), uint32(TOO_MANY_FAILURES), sshString(reason), sshString("")]);
  const padding = 4 + ((8 - ((payload.length + 5 + 4) % 8)) % 8);
  return Buffer.concat([uint32(1 + payload.length + padding), Buffer.from([padding]), payload, Buffer.alloc(padding)]);
};

const twoBytesInAPort = (text: string) => {
  const bytes = Buffer.from(text.length % 2 === 0 ? text : `${text} `);
  return Array.from({ length: bytes.length / 2 }, (_, i) => bytes.readUInt16BE(2 * i));
};

const HOST_LINES = [
  "Bye",
  CREDENTIAL,
  ...twoBytesInAPort(CREDENTIAL).map((port) => `Connection closed by UNKNOWN port ${port}`),
  `Connection reset by ${HOST} port 11604`,
  "Bad owner or permissions on /etc/passwd",
  "Host key verification failed.",
  MARKER,
];

interface Quoting {
  readonly name: string;
  readonly f: Fixture;
  readonly address: string;
  /** What ssh puts before the Host's text, on its first line. */
  readonly before: string;
  /** ssh's own error, which the agent sees. */
  readonly shown: string;
}

const expectNoneOfTheLines = async (world: World, { name, f, address, before, shown }: Quoting) => {
  const startedBefore = world.watch.started.length;
  const tried = await withEachTool((tool) => f.callTool(tool, { host: HOST, address }), name);
  const logins = world.watch.started.slice(startedBefore).filter(({ args }) => isMasterLogin(args));
  expect(logins).toHaveLength(TOOLS.length);
  for (const { stderr } of logins) expect(stderr(), `${name}: ssh prints every line`).toContain(before + HOST_LINES.join("\n"));
  for (const { name: call, result } of tried) {
    expect(result.isError, call).toBe(true);
    expect(textOf(result), call).toBe(`${loginFailed(HOST, USER)}${shown}`);
  }
};

const LOCAL_TEXT = `Match exec "printf 'checking VPN... ' >&2; false"\n`;

const startAt = async (world: World, answer: Buffer, before: string) => {
  const host = await tcpHost(world, (socket) => {
    socket.write("SSH-2.0-OpenSSH_9.9\r\n");
    socket.once("data", () => socket.end(answer));
  });
  return { f: await start(world, { config: allowlist(HOST), sshConfig: before + blockAt(HOST, host.port) }), address: host.address };
};

const expectNoneAfterTheMethods = async (world: World) => {
  const f = await start(world, { config: allowlist(HOST), sshConfig: blockAt(HOST, 22) });
  const denied = `${USER}@127.0.0.1: Permission denied (publickey).`;
  world.watch.replace((args) => (isMasterLogin(args) ? `printf '%s\\n' ${[denied, ...HOST_LINES, ")."].map(shQuote).join(" ")} >&2\nexit 255` : undefined));
  const shown = `${denied}\n${otherLines(`${HOST_LINES.length + 1} other lines`, HOST)}\n${keyRefused(HOST, USER, `block in ${configOf(f)} sets`)}`;
  await expectNoneOfTheLines(world, { f, address: "127.0.0.1:22", name: "the authentication methods", before: `${denied}\n`, shown });
  world.watch.replace(() => undefined);
};

Then("no text that can come from the Host reaches the agent", async (world: World) => {
  const { server } = await startWithOwnPrograms(world, {});
  const { f, docker } = server;
  await onLocal((fs) => fs.writeFileString(configOf(f), `Host ${HOST}\n  LogLevel DEBUG3\n`, { flag: "a" }));
  await sendsText(world, docker);
  const { stderr: byHand } = await sshByHand(world, f, HOST, CREDENTIAL, ["LogLevel=DEBUG1", "NumberOfPasswordPrompts=1", "PubkeyAuthentication=no"]);
  for (const text of [BANNER, INSTRUCTION, DISCONNECT_REASON]) expect(byHand, "what the Host sends").toContain(text);

  const { address } = docker;
  const failed = await withEachTool((tool) => f.callTool(tool, { host: HOST, address }), "refused");
  const opened = [
    { name: "ssh_connect", result: await f.callTool("ssh_connect", { host: NO_ENTRY_HOST, address }) },
    { name: "ssh_connect_root", result: await f.callTool("ssh_connect_root", { host: "example-host-8", address }) },
  ];
  for (const { name, result } of failed) {
    expect(result.isError, name).toBe(true);
    expect(textOf(result), name).toContain(otherLines("1 other line", HOST));
  }
  for (const { name, result } of opened) expect(textOf(result), name).toMatch(/^Connected to 'example-host-[68]' as \w+ \(address [\d.:]+; login: keys\)\.$/);
  const shown = [...failed, ...opened].map(({ result }) => textOf(result));
  for (const text of [...shown, ...f.warnings, JSON.stringify(await listHosts(f))]) {
    expect(text).not.toContain(MARKER);
    expect(text).not.toContain(DISCONNECT_REASON);
  }
  await expectNoneAfterTheMethods(world);
});

Then(
  "the login runs with ssh's `LogLevel=ERROR`, so ssh does not print login banners and keyboard-interactive instructions",
  ({ watch }: World) => {
    const logins = watch.started.filter(({ args }) => isMasterLogin(args));
    expect(logins).toHaveLength(6);
    for (const { args } of logins) expect(effectiveOptions(args)).toContain("loglevel ERROR");
    for (const text of [BANNER, INSTRUCTION]) for (const { stderr } of logins) expect(stderr()).not.toContain(text);
    expect(logins.filter(({ stderr }) => stderr().includes(DISCONNECT_REASON))).toHaveLength(TOOLS.length);
  },
);

Then(
  "each line of the Host's reason for disconnecting, which ssh prints also at that level, is counted as in `id-connect-other-lines`, also when it has the shape of a known error message",
  async (world: World) => {
    const shown = `ssh exited with 255\n${otherLines(`${HOST_LINES.length} other lines`, HOST)}`;
    for (const [name, local] of [["the reason", ""], ["the reason, after text of a local program with no line end", LOCAL_TEXT]] as const) {
      const disconnects = await startAt(world, disconnectPacket(HOST_LINES.join("\n")), local);
      await expectNoneOfTheLines(world, { ...disconnects, name, before: ":2: ", shown });
    }
  },
);

const replaceId = (world: ScenarioWorld, docker: DockerSshd) => {
  world.context.onTestFinished(() => {
    docker.exec("rm -f /var/tmp/sst-id && if [ -e /usr/bin/id.real ]; then mv /usr/bin/id.real /usr/bin/id; fi");
  });
  docker.exec("mv /usr/bin/id /usr/bin/id.real && printf '#!/bin/sh\\n. /var/tmp/sst-id\\n' > /usr/bin/id && chmod 0755 /usr/bin/id");
  return (script: string) => docker.exec(`printf %s ${shQuote(script)} > /var/tmp/sst-id`);
};

const PRINTS_MARKER = `echo ${MARKER}; echo ${MARKER} >&2`;

const idHosts = [
  { tool: "ssh_connect", host: KEY_ONLY_HOST, user: "keyuser", other: "ssh_connect_root" },
  { tool: "ssh_connect_root", host: "example-host-8", user: "toor", other: "ssh_connect" },
] as const;

const startWithOwnId = async (world: World) => {
  const { server } = await startWithOwnPrograms(world, {});
  return { ...server, setId: replaceId(world, server.docker) };
};

/** The error when `id -u` gave no user id. */
export const couldNotCheck = (host: string, user: string, why: string) =>
  `Could not check whether the Login user '${user}' of '${host}' is root: 'id -u' failed: ${why}. Closed the new Connection.`;

const comesFromTheHost = (status: string) => `it exited with ${status} (its output is never shown: it comes from the Host)`;

Then("the output of `id -u` is never returned", async (world: World) => {
  const { f, docker, setId } = await startWithOwnId(world);
  const { address } = docker;
  const runs = [
    { name: "it succeeds", works: true, script: `${PRINTS_MARKER}; sleep 0.5; exec id.real "$@"` },
    { name: "it succeeds, then prints on stderr", works: true, script: `id.real "$@"; sleep 0.3; echo ${MARKER} >&2` },
    { name: "it fails", works: false, script: `${PRINTS_MARKER}; exit 3` },
    { name: "it prints no number last", works: false, script: `id.real "$@"; ${PRINTS_MARKER}` },
  ];
  for (const { name, works, script } of runs) {
    setId(script);
    for (const { tool, host, user, other } of idHosts) {
      const before = world.watch.started.length;
      const own = textOf(await f.callTool(tool, { host, address }));
      const uid = docker.exec(`id.real -u ${user}`).trim();
      if (works) {
        const via = host === KEY_ONLY_HOST ? "key-only" : "keys";
        expect(own, name).toBe(`Connected to '${host}' as ${user} (address ${address}; login: ${via}).`);
        await f.callTool("ssh_close", { host });
      }
      const wrong = await f.callTool(other, { host, address });
      expect(wrong.isError, `${name}, ${other}`).toBe(true);
      for (const text of [own, textOf(wrong), ...f.warnings, JSON.stringify(await listHosts(f))]) expect(text, name).not.toContain(MARKER);
      if (user !== "toor") for (const text of [own, textOf(wrong)]) expect(text.replaceAll(address, ""), `${name}: the user id`).not.toContain(uid);
      const checks = world.watch.started.slice(before).filter(({ args }) => isIdU(args));
      expect(checks, name).toHaveLength(2);
      for (const { stderr } of checks) expect(stderr(), `${name}: it left the Host`).toContain(MARKER);
    }
  }
  await expectNoneOpen(f, "after the calls");
});

const FAILING_IDS: ReadonlyArray<{ readonly script: string; readonly status: string }> = [
  { script: "exit 3", status: "3" },
  { script: "id.real -u; exit 1", status: "1" },
  { script: "echo 0; exit 255", status: "255" },
  ...["true", `echo ${MARKER}`, "echo -1", "echo 0x0", "echo 12 34", "echo 1.5", `id.real -u; echo ${MARKER}`].map((script) => ({
    script,
    status: "0 but printed no user id",
  })),
];

Given("`id -u` fails or prints no number", async (world: World) => {
  const { f, docker, setId } = await startWithOwnId(world);
  const failures: World["failures"][number][] = [];
  for (const { script, status } of FAILING_IDS) {
    setId(script);
    for (const { host, user } of idHosts) {
      const expected = couldNotCheck(host, user, comesFromTheHost(status));
      for (const tried of await withEachTool((tool) => f.callTool(tool, { host, address: docker.address }), `${host}, ${script}`)) failures.push({ tried, expected });
    }
  }
  await expectNoneOpen(f, "after the calls");
  world.failures = failures;
  world.server = { f, docker };
});

Then("the error gives only its exit status", ({ failures }: World) => {
  expect(failures).toHaveLength(FAILING_IDS.length * idHosts.length * TOOLS.length);
  for (const { tried: { name, result }, expected } of failures) {
    expect(result.isError, name).toBe(true);
    expect(textOf(result), name).toBe(expected);
  }
});

Then("when the local ssh client cannot start for `id -u`, there is no exit status, and the error gives the reason instead", async (world: World) => {
  const { f, docker } = world.server;
  world.refusals = await whileRefused(world, ["EAGAIN", "E2BIG"], isIdU, (code) => withEachTool((tool) => f.callTool(tool, { host: HOST, address: docker.address }), code), f);
  expect(world.refusals).toHaveLength(2);
  for (const { code, tried } of world.refusals) {
    for (const { name, result } of tried) {
      expect(result.isError, name).toBe(true);
      expect(textOf(result), name).toBe(couldNotCheck(HOST, USER, `the local ssh client did not start: ${reasonOf(code)}`));
    }
  }
});

Then("for example-host-2 as example-user, the error is then:", expectReasons);
