/**
 * Step definitions of `features/connect.feature` on the login: how it authenticates, what the askpass helper answers, the
 * Host's key, and what the new Connection leaves out. The Hosts are those of `connect-hosts.ts`.
 *
 * Where a step needs it, the Docker sshd asks for a password in both ways that ssh knows, keyboard-interactive (which it
 * offers first) and password, also from toor. The key that it refuses is `otherKey` of the local test sshd. When ssh gets
 * no answer to its second prompt, it sends an empty password, which that sshd logs as `Failed none`.
 *
 * ssh shows only a few prompts on demand. The others come from a shell script run in place of ssh for the login: as ssh
 * does, it runs the askpass helper that the MCP server gave it, with the prompt as the argument.
 */
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Given, Then, When } from "quickpickle";
import { expect, vi } from "vitest";
import { shQuote } from "../../src/shell.ts";
import type { DockerSshd } from "../docker-sshd.ts";
import { failingFileSystem } from "../failing-file-system.ts";
import { type Fixture, type FixtureOptions, onLocal, runsAsRoot, textOf } from "../fixture.ts";
import { configOf, fakeSsh } from "./config-include.ts";
import {
  type Attempts,
  connectTo,
  type ConnectWorld,
  everyHostKey,
  expectLogins,
  expectNoneOpen,
  expectNotConnected,
  HOST,
  indented,
  isMasterLogin,
  JUMP,
  letExampleUserUseTheKey,
  LOGINS,
  logInByHand,
  ME,
  opened,
  profileOn,
  type Refused,
  type Side,
  SSH,
  startForEachTool,
  startSide,
  startUsers,
} from "./connect-hosts.ts";
import { CREDENTIAL, type DocString, exists, listHosts, LOGIN_ENTRY, onlyOne, programsOf, readsSoFar, temporaryFolder, unreadableStores } from "./example-hosts.ts";
import { freePort, listening } from "../sshd.ts";
import { localSshd, type ScenarioWorld } from "./servers.ts";
import { loginsSeen, watchPrograms } from "./tool-calls.ts";
import { controlSocketOf, effectiveOptions, killMasters } from "./tools-control-socket.ts";

interface RefusedKey {
  readonly side: Side;
  readonly result: CallToolResult;
}

interface World extends ConnectWorld {
  sides: ReadonlyArray<Side>;
  refusedKeys: ReadonlyArray<RefusedKey>;
  logBefore: number;
  attempts: Attempts;
  connectionsBefore: number;
  unreadable: ReadonlyArray<Refused & { readonly code: string; readonly readable: string; readonly before: number }>;
  unwritable: ReadonlyArray<Refused & { readonly code: string }>;
  /** The OS's temporary folder of a scenario's own, and the copies of the askpass helper that it has no room for. */
  temporary: string;
  writtenInPart: string[];
  hostKeys: ReadonlyArray<Refused & { readonly state: "unknown" | "changed"; readonly knownHosts: string; readonly held: string }>;
}

const THIRD = "example-host-3";
const SIXTH = "example-host-6";
const SEVENTH = "example-host-7";

/** What the Docker sshd logs when it starts or loads its config again. */
export const LISTENING = "Server listening on 0.0.0.0 port 22.";
/** A config file of the Docker sshd that a scenario makes, and removes when it ends. */
export const SSHD_CONFIG = "/etc/ssh/sshd_config.d/00-sst.conf";

/** Run `change`, a shell command, in the Docker sshd, which then loads its config again. */
export const reloadSshd = async (docker: DockerSshd, change: string) => {
  const starts = () => docker.log().split(LISTENING).length;
  const before = starts();
  docker.exec(`${change} && kill -HUP 1`);
  await expect.poll(starts, { timeout: 10_000 }).toBe(before + 1);
};

const askForPasswords = async (world: World, docker: DockerSshd) => {
  world.context.onTestFinished(() => reloadSshd(docker, `usermod -p '*' toor && rm -f ${SSHD_CONFIG}`));
  const lines = ["PermitRootLogin yes", "KbdInteractiveAuthentication yes", "LogLevel VERBOSE"];
  await reloadSshd(docker, `echo ${shQuote(`toor:${CREDENTIAL}`)} | chpasswd && printf '%s\\n' ${lines.map(shQuote).join(" ")} > ${SSHD_CONFIG}`);
  world.logBefore = docker.log().length;
};

const attemptsOf = async (docker: DockerSshd, user: string, before: number) => {
  const byHand = () => docker.log().split("Accepted publickey for keyuser ").length;
  const logins = byHand();
  logInByHand(docker);
  await expect.poll(byHand, { timeout: 10_000 }).toBe(logins + 1);
  return [...docker.log().slice(before).matchAll(/^((?:Accepted|Failed) \S+) for (\S+) from /gm)].filter(([, , name]) => name === user).map(([, attempt]) => attempt);
};

const startServers = async (world: World, hosts: ReadonlyArray<string>, sshConfig: (user: string) => string, options: Partial<FixtureOptions>) => {
  world.sides = await startForEachTool(world, hosts, sshConfig, options);
  return world.sides;
};

const ASKS_FOR_PASSWORDS = ["PasswordAuthentication yes", "KbdInteractiveAuthentication yes", "BatchMode no"];

Given(/^a key-only Host \(its own block sets `IdentityFile`\)$/, async (world: World) => {
  const { docker } = world;
  const { otherKey } = await localSshd();
  letExampleUserUseTheKey(world, docker);
  await askForPasswords(world, docker);
  world.watch = watchPrograms(world);
  const ownKey = (file: string) => indented(`IdentityFile ${file}`, "IdentitiesOnly yes", ...ASKS_FOR_PASSWORDS);
  await startServers(
    world,
    [HOST, THIRD, SIXTH, SEVENTH],
    (user) =>
      docker.hostBlock(HOST, user, ownKey(docker.clientKey)) +
      docker.hostBlock(THIRD, user, ownKey(otherKey)) +
      docker.hostBlock(SIXTH, user) +
      docker.hostBlock(SEVENTH, user) +
      `Host example-host-6*\n${indented(`IdentityFile ${otherKey}`)}` +
      everyHostKey(otherKey),
    {},
  );
  const refusedKeys: RefusedKey[] = [];
  for (const side of world.sides) {
    expect(await opened(side, HOST)).toMatch(/; login: key-only\)\.$/);
    refusedKeys.push({ side, result: await connectTo(side, THIRD) });
  }
  world.refusedKeys = refusedKeys;
});

Then("password and keyboard-interactive login are off", async ({ refusedKeys, docker, logBefore, watch }: World) => {
  expect(refusedKeys).toHaveLength(LOGINS.length);
  for (const { side, result } of refusedKeys) {
    expect(result.isError, side.tool).toBe(true);
    expect(textOf(result), side.tool).toBe(
      `Login to '${THIRD}' as '${side.user}' failed: ${side.user}@127.0.0.1: Permission denied (publickey,password,keyboard-interactive).\n` +
        `'${THIRD}' is key-only (its Host block in ${configOf(side.f)} sets IdentityFile): password login is off, and the key was refused. The Operator checks that the Host accepts that key for '${side.user}'.`,
    );
    const attempts = await attemptsOf(docker, side.user, logBefore);
    expect(attempts, side.tool).toContain("Accepted publickey");
    expect(attempts, side.tool).toContain("Failed publickey");
    expect(attempts.filter((attempt) => !attempt?.endsWith(" publickey")), side.tool).toEqual([]);
  }
  const logins = watch.started.filter(({ args }) => isMasterLogin(args));
  expect(logins).toHaveLength(2 * LOGINS.length);
  for (const { args } of logins) {
    expect(effectiveOptions(args)).toEqual(expect.arrayContaining(["passwordauthentication no", "kbdinteractiveauthentication no"]));
  }
});

Then("`pass` is not read for login", async (world: World) => {
  expect(await readsSoFar(world)).toBe(0);
  for (const side of world.sides) {
    for (const host of [SIXTH, SEVENTH]) {
      expect(await opened(side, host)).toContain(`; login: password from pass entry ${host}/${side.user}).`);
    }
  }
  expect(await readsSoFar(world), "a key in a pattern block, or in the `Host *` block").toBe(2 * LOGINS.length);
});

const ONE_WAY = "example-host-one-way";
const NO_ANSWERED_PROMPT =
  "The keys were refused, and ssh showed no password prompt that the MCP server answers. " +
  "If the Host's own block sets HostKeyAlias, the Operator removes it: ssh then names the alias in the prompt, not the Host's address.";
const PASSWORD_FIRST = ["PreferredAuthentications password,keyboard-interactive,publickey", "NumberOfPasswordPrompts 3"];

Given("a Host that is not key-only", async (world: World) => {
  const { docker } = world;
  const { otherKey } = await localSshd();
  letExampleUserUseTheKey(world, docker);
  await askForPasswords(world, docker);
  await startServers(
    world,
    [HOST, SIXTH, ONE_WAY],
    (user) =>
      docker.hostBlock(HOST, user, indented(...PASSWORD_FIRST)) +
      docker.hostBlock(ONE_WAY, user, indented(...PASSWORD_FIRST, "KbdInteractiveAuthentication no")) +
      docker.hostBlock(SIXTH, user, indented(...PASSWORD_FIRST)) +
      `Host example-host-6*\n${indented(`IdentityFile ${docker.clientKey}`)}` +
      everyHostKey(otherKey),
    {},
  );
});

Then("keys are tried first", async (world: World) => {
  const { docker, sides } = world;
  for (const side of sides) {
    const before = docker.log().length;
    expect(await opened(side, SIXTH)).toMatch(/; login: keys\)\.$/);
    expect((await attemptsOf(docker, side.user, before)).at(-1), side.tool).toBe("Accepted publickey");
    const beforePassword = docker.log().length;
    await opened(side, HOST);
    expect(await attemptsOf(docker, side.user, beforePassword), side.tool).toEqual(["Failed publickey", "Accepted keyboard-interactive/pam"]);
    await side.f.callTool("ssh_close", { host: HOST });
    await side.f.callTool("ssh_close", { host: SIXTH });
  }
});

Then("the entry is read only if the Host asks for a password", async (world: World) => {
  const local = await localSshd();
  const neverAsks = "example-host-4";
  const sshConfig = local.hostBlock(neverAsks, { identityFile: false }) + everyHostKey(local.otherKey);
  for (const side of world.sides) {
    const before = await readsSoFar(world);
    expect(await opened(side, SIXTH)).toMatch(/; login: keys\)\.$/);
    const refused = await connectTo(await startSide(world, { tool: side.tool, user: ME }, [neverAsks], sshConfig, {}), neverAsks);
    expect(refused.isError, side.tool).toBe(true);
    expect(textOf(refused), side.tool).toBe(
      `Login to '${neverAsks}' as '${ME}' failed: ${ME}@127.0.0.1: Permission denied (publickey).\n${NO_ANSWERED_PROMPT}`,
    );
    expect(await readsSoFar(world), side.tool).toBe(before);
    expect(await opened(side, HOST)).toContain(`; login: password from pass entry ${HOST}/${side.user}).`);
    expect(await readsSoFar(world), side.tool).toBe(before + 1);
    await side.f.callTool("ssh_close", { host: HOST });
  }
});

const ATTEMPTS_WITH_A_WRONG_PASSWORD = {
  [HOST]: ["Failed publickey", "Failed keyboard-interactive/pam", "Failed none"],
  [ONE_WAY]: ["Failed publickey", "Failed password"],
};

Then("there is one password attempt", async (world: World) => {
  const { docker, sides } = world;
  await (await programsOf(world)).answer("not-the-password\n", 0);
  for (const side of sides) {
    for (const [host, expected] of Object.entries(ATTEMPTS_WITH_A_WRONG_PASSWORD)) {
      const name = `${side.tool} to ${host}`;
      const [before, log] = [await readsSoFar(world), docker.log().length];
      const result = await connectTo(side, host);
      expect(result.isError, name).toBe(true);
      expect(textOf(result), name).toBe(
        `Login to '${host}' as '${side.user}' failed: ${side.user}@127.0.0.1: Permission denied (publickey,password,keyboard-interactive).\n` +
          `The keys and the password from pass entry ${host}/${side.user} were refused. The Operator checks that its first line is the current password of '${side.user}' on '${host}'.`,
      );
      expect(await readsSoFar(world), name).toBe(before + 1);
      expect(await attemptsOf(docker, side.user, log), name).toEqual(expected);
    }
  }
});

const connectWithUnreadableStores = async (world: World, sshConfig: (user: string) => string) => {
  world.context.skip(runsAsRoot, "root can read every folder");
  letExampleUserUseTheKey(world, world.docker);
  const unreadable: World["unreadable"][number][] = [];
  for (const login of LOGINS) {
    const { fileSystem, cases } = unreadableStores(world);
    for (const { name, code, make } of cases) {
      const side = await startSide(world, login, [HOST], sshConfig(login.user), { fileSystem });
      const readable = await opened(side, HOST);
      await side.f.callTool("ssh_close", { host: HOST });
      await make(side.f.passStore);
      const before = loginsSeen(world.docker);
      const result = await connectTo(side, HOST);
      expect(onlyOne(await listHosts(side.f), "Hosts")["problem"], name).toContain(`The pass store '${side.f.passStore}' cannot be read (${code})`);
      unreadable.push({ name: `${login.tool}, ${name}`, code, side, host: HOST, readable, before, result });
    }
  }
  expect(unreadable).toHaveLength(4 * LOGINS.length);
  world.unreadable = unreadable;
};

Given(
  /^a Host that is not key-only and a `pass` store that cannot be read \(see `id-credentials-store-unreadable`\)$/,
  async (world: World) => {
    const { docker } = world;
    await connectWithUnreadableStores(world, (user) => docker.hostBlock(HOST, user) + everyHostKey(docker.clientKey));
  },
);

Then("`ssh_connect` fails, naming the `pass` store and the error code, without connecting", async ({ unreadable, docker }: World) => {
  for (const { name, code, side, result } of unreadable) {
    const fix = code === "EACCES" ? " The Operator makes it, and every folder in it, readable by this OS user." : "";
    expect(textOf(result), name).toBe(
      `The pass store '${side.f.passStore}' cannot be read (${code}), so the pass entry of '${HOST}' as '${side.user}' cannot be looked up.${fix} Not connecting.`,
    );
  }
  const [last] = unreadable.slice(-1);
  if (last === undefined) throw new Error("no calls");
  await expectNotConnected({ tried: unreadable, before: last.before }, docker);
});

Then("it never logs in with keys only instead", async ({ unreadable, docker }: World) => {
  const [first, ...others] = unreadable;
  if (first === undefined) throw new Error("no calls");
  for (const { name, readable } of unreadable) expect(readable, `${name}: before`).toMatch(/; login: keys\)\.$/);
  const byTheStepBefore = 1;
  await expectLogins(docker, first.before, others.length + byTheStepBefore);
});

Given("a key-only Host and a `pass` store that cannot be read", async (world: World) => {
  const { docker } = world;
  const ownKey = indented(`IdentityFile ${docker.clientKey}`, "IdentitiesOnly yes");
  await connectWithUnreadableStores(world, (user) => docker.hostBlock(HOST, user, ownKey));
});

Then("it connects as usual", async ({ unreadable }: World) => {
  for (const { name, side, readable, result } of unreadable) {
    expect(result.isError ?? false, name).toBe(false);
    expect(textOf(result), name).toBe(readable);
    expect(readable, name).toBe(`Connected to '${HOST}' as ${side.user} (address ${side.docker.address}; login: key-only).`);
    expect(textOf(await side.f.callTool("ssh_run", { host: HOST, command: 'echo "$LOGNAME"' }))).toBe(`${side.user}\n[exit 0]`);
  }
});

const HELPER_FOLDER = "ssh-secrets-mcp-askpass-";

Given("a Host that is not key-only and the askpass helper cannot be written to a temporary folder", async (world: World) => {
  const { docker } = world;
  letExampleUserUseTheKey(world, docker);
  const temporary = await temporaryFolder(world, "sst-tmpdir-");
  const locked = join(temporary, "locked");
  await onLocal((fs) => fs.makeDirectory(locked, { mode: 0o500 }));
  let full: "makeTempDirectory" | "writeFile" | undefined;
  const fileSystem = failingFileSystem((method, path) => (method === full && path.includes(HELPER_FOLDER) ? "ENOSPC" : undefined));
  const cases = [
    { name: "the temporary folder is missing", code: "ENOENT", folder: join(temporary, "missing"), fails: undefined },
    ...(runsAsRoot ? [] : [{ name: "the temporary folder is read-only", code: "EACCES", folder: locked, fails: undefined }]),
    { name: "no room for the helper's folder", code: "ENOSPC", folder: temporary, fails: "makeTempDirectory" as const },
    { name: "no room for the helper", code: "ENOSPC", folder: temporary, fails: "writeFile" as const },
  ];
  const sides = await startServers(world, [HOST], (user) => docker.hostBlock(HOST, user) + everyHostKey(docker.clientKey), { fileSystem });
  const before = loginsSeen(docker);
  const unwritable: World["unwritable"][number][] = [];
  world.context.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  for (const side of sides) {
    for (const { name, code, folder, fails } of cases) {
      vi.stubEnv("TMPDIR", folder);
      full = fails;
      const result = await connectTo(side, HOST);
      vi.unstubAllEnvs();
      full = undefined;
      unwritable.push({ name: `${side.tool}, ${name}`, code, side, host: HOST, result });
    }
  }
  expect(unwritable).toHaveLength(cases.length * LOGINS.length);
  world.unwritable = unwritable;
  world.attempts = { tried: unwritable, before };
});

const expectUnwritable = async ({ unwritable, attempts, docker, sides }: World) => {
  for (const { name, code, result } of unwritable) {
    expect(textOf(result), name).toBe(`Could not write the askpass helper to a temporary folder: ${code}. Nothing was opened.`);
  }
  await expectNotConnected(attempts, docker);
  for (const side of sides) await opened(side, HOST);
};

Then("`ssh_connect` fails without connecting, naming the error code", expectUnwritable);

Then("with the error code `ENOSPC` the error is:", ({ unwritable }: World, error: DocString) => {
  const withCode = unwritable.filter(({ code }) => code === "ENOSPC");
  expect(withCode).toHaveLength(2 * LOGINS.length);
  for (const { name, result } of withCode) expect(textOf(result), name).toBe(error.toString());
});

Given("the MCP server made the temporary folder of the askpass helper", async (world: World) => {
  const docker = await startUsers(world);
  world.temporary = await temporaryFolder(world, "sst-tmpdir-");
  world.writtenInPart = [];
  const fileSystem = failingFileSystem((method, path) => {
    if (method !== "writeFile" || !path.startsWith(join(world.temporary, HELPER_FOLDER))) return undefined;
    expect(spawnSync("/bin/sh", ["-c", 'printf "#!/bin" > "$0"', path]).status).toBe(0);
    world.writtenInPart.push(path);
    return "ENOSPC";
  });
  await startServers(world, [HOST], (user) => docker.hostBlock(HOST, user) + everyHostKey(docker.clientKey), { fileSystem });
});

When("the helper cannot be written into it", async (world: World) => {
  world.context.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const before = loginsSeen(world.docker);
  const unwritable: World["unwritable"][number][] = [];
  vi.stubEnv("TMPDIR", world.temporary);
  for (const side of world.sides) unwritable.push({ name: side.tool, code: "ENOSPC", side, host: HOST, result: await connectTo(side, HOST) });
  vi.unstubAllEnvs();
  expect(world.writtenInPart).toHaveLength(LOGINS.length);
  world.unwritable = unwritable;
  world.attempts = { tried: unwritable, before };
});

Then("the MCP server removes that folder", async ({ temporary, sides }: World) => {
  expect(await onLocal((fs) => fs.readDirectory(temporary))).toEqual([]);
  for (const { f, tool } of sides) expect(f.warnings, tool).toEqual([]);
});

Then("`ssh_connect` fails as in `id-connect-askpass-unwritable`", expectUnwritable);

const NO_ANSWER = "1:";
const ANSWER = `0:${CREDENTIAL}`;

const answersTo = async (world: World, side: Side, host: string, prompts: ReadonlyArray<string>) => {
  const folder = await temporaryFolder(world, "sst-answers-");
  const shows = prompts.map((prompt, i) => `answer=$("$SSH_ASKPASS" ${shQuote(prompt)}); printf '%s:%s' "$?" "$answer" > ${folder}/${i}`);
  world.watch.replace((args) => (isMasterLogin(args) ? [...shows, "exit 1"].join("\n") : undefined));
  const result = await connectTo(side, host);
  world.watch.replace(() => undefined);
  expect(textOf(result), "a login that the script ends").toMatch(new RegExp(`^Login to '${host}' as '${side.user}' failed: ssh exited with 1`));
  return Promise.all(prompts.map((_, i) => onLocal((fs) => fs.readFileString(join(folder, String(i))))));
};

const DIRECT = [HOST, THIRD];
const PROXIED = ["example-host-jump", "example-host-command"];

const startForPrompts = async (world: World) => {
  world.watch = watchPrograms(world);
  const [jumped, commanded] = PROXIED;
  await startServers(
    world,
    [...DIRECT, ...PROXIED],
    (user) =>
      `Host ${HOST}\n  User ${user}\n` +
      `Host ${THIRD}\n  HostName 192.0.2.10\n  User ${user}\n` +
      `Host ${jumped}\n  HostName ${HOST}\n  User ${user}\n  ProxyJump ${JUMP}\n` +
      `Host ${commanded}\n  HostName ${HOST}\n  User ${user}\n  ProxyCommand nc %h %p\n`,
    {},
  );
};

const expectAnswers = async (
  world: World,
  hosts: ReadonlyArray<string>,
  answered: (user: string, hostname: string) => ReadonlyArray<string>,
  unanswered: (user: string, hostname: string, alias: string) => ReadonlyArray<string>,
) => {
  for (const side of world.sides) {
    for (const host of hosts) {
      const name = `${side.tool} to ${host}`;
      const hostname = host === THIRD ? "192.0.2.10" : HOST;
      const passwordPrompt = `${side.user}@${hostname}'s password: `;
      for (const prompt of answered(side.user, hostname)) {
        const before = await readsSoFar(world);
        expect(await answersTo(world, side, host, [prompt, prompt]), `${name}: ${JSON.stringify(prompt)}`).toEqual([ANSWER, NO_ANSWER]);
        expect(await readsSoFar(world), name).toBe(before + 1);
      }
      const prompts = unanswered(side.user, hostname, host);
      const before = await readsSoFar(world);
      const got = await answersTo(world, side, host, [...prompts, passwordPrompt]);
      expect(got.slice(0, -1).map((answer, i) => ({ prompt: prompts[i], answer })), name).toEqual(prompts.map((prompt) => ({ prompt, answer: NO_ANSWER })));
      expect(got.at(-1), `${name}: the password prompt after them`).toBe(ANSWER);
      expect(await readsSoFar(world), name).toBe(before + 1);
    }
  }
};

Given("ssh shows a prompt during login", async (world: World) => {
  await startForPrompts(world);
});

const passwordPrompts = (user: string, hostname: string) => {
  const login = `${user}@${hostname}`;
  return [`${login}'s password:`, `(${login}) Password: `, `${login}'s PASSWORD:`, `(${login}) pASSword: \t `, `${login}'s password:\t`];
};

const notPasswordPrompts = (user: string, hostname: string, alias: string) => {
  const login = `${user}@${hostname}`;
  const withAlias = alias === hostname ? [] : [`${user}@${alias}'s password: `, `(${user}@${alias}) Password: `];
  return [
    ...withAlias,
    `(other-user@${hostname}) Password:`,
    `other-user@${hostname}'s password: `,
    `${user}@example-host-9's password: `,
    `(${user}@${JUMP}) Password: `,
    `x${login}'s password: `,
    `(x${login}) Password: `,
    `${login}x's password: `,
    `${user.toUpperCase()}@${hostname}'s password: `,
    `${user}@${hostname.replaceAll(/[.-]/g, "x")}'s password: `,
    ` ${login}'s password: `,
    `${login} password: `,
    `(${login})Password: `,
    `(${login}'s password: `,
    `[${login}] Password: `,
    `${login}'s  password: `,
    `${login}'s password : `,
    `${login}'s password`,
    `${login}'s old password: `,
    `(${login}) Password for ${user}: `,
    `${login}'s password: again`,
    `${login}'s password:\r`,
    `${login}'s password:\u00a0`,
    `${login}'s password:\n`,
    `${login}'s password:\nPassword: `,
    `\n${login}'s password: `,
    "Enter passphrase for key '/Users/example-user/.ssh/id_ed25519':",
  ];
};

const expectRealPromptsAnswered = async (world: World) => {
  const { docker } = world;
  const { otherKey } = await localSshd();
  await askForPasswords(world, docker);
  const knownHosts = join(await temporaryFolder(world, "sst-known-hosts-"), "known_hosts");
  const known = await onLocal((fs) => fs.readFileString(docker.knownHosts));
  await onLocal((fs) => fs.writeFileString(knownHosts, known.replace(`[127.0.0.1]:${docker.port}`, "127.0.0.1")));
  const onTheHost = indented("Port 22", `UserKnownHostsFile ${knownHosts}`, `ProxyJump ${JUMP}`);
  const hosts = [HOST, ONE_WAY, "example-host-jump"];
  const noKeyboard = indented("KbdInteractiveAuthentication no");
  const sides = await startServers(
    world,
    hosts,
    (user) =>
      docker.hostBlock(HOST, user) +
      docker.hostBlock(ONE_WAY, user, noKeyboard) +
      `Host example-host-jump\n${onTheHost}${docker.hostBlock("example-host-jump", user, noKeyboard)}` +
      docker.hostBlock(JUMP, "keyuser", indented(`IdentityFile ${docker.clientKey}`)) +
      everyHostKey(otherKey),
    {},
  );
  for (const side of sides) {
    const before = docker.log().length;
    for (const host of hosts) expect(await opened(side, host)).toContain(`; login: password from pass entry ${host}/${side.user}).`);
    const accepted = (await attemptsOf(docker, side.user, before)).filter((attempt) => attempt?.startsWith("Accepted "));
    expect(accepted, side.tool).toEqual(["Accepted keyboard-interactive/pam", "Accepted password", "Accepted password"]);
  }
};

Then(
  /^the password is answered only for a prompt on one line that starts with `<login-user>@<hostname>'s ` or `\(<login-user>@<hostname>\) `, exactly, followed by `password:` in any letter case and then only spaces or tabs$/,
  async (world: World) => {
    await expectAnswers(world, [...DIRECT, ...PROXIED], passwordPrompts, notPasswordPrompts);
    await expectRealPromptsAnswered(world);
  },
);

Given("ssh shows a bare `password:`, in any letter case and followed only by spaces or tabs", async (world: World) => {
  await startForPrompts(world);
});

const BARE = ["Password: ", "password:", "PASSWORD:", "pASSword: \t "];
const NOT_BARE = [" Password: ", "Password", "Password : ", "Password: x", "Password:\r", "Password:\n", "Password:\nPassword: ", "\nPassword: ", "'s password: ", "() Password: "];

Then("it is answered only without a proxy", async (world: World) => {
  await expectAnswers(world, DIRECT, () => BARE, () => NOT_BARE);
  await expectAnswers(world, PROXIED, () => [], () => [...BARE, ...NOT_BARE]);
});

Given("ssh shows a key passphrase, OTP, host-key or new-password prompt", async (world: World) => {
  await startForPrompts(world);
});

const otherPrompts = (user: string, hostname: string) => {
  const login = `${user}@${hostname}`;
  const asked = [
    "Verification code: ",
    "One-time password (OATH) for `example-user': ",
    "OTP: ",
    "Enter PASSCODE: ",
    "New password: ",
    "Retype new password: ",
    "Current password: ",
    "(current) UNIX password: ",
  ];
  return [
    "Enter passphrase for key '/Users/example-user/.ssh/id_ed25519': ",
    "Enter passphrase for /Users/example-user/.ssh/password: ",
    `The authenticity of host '${hostname} (192.0.2.10)' can't be established.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? `,
    "Are you sure you want to continue connecting (yes/no/[fingerprint])? ",
    "Please type 'yes', 'no' or the fingerprint: ",
    ...asked,
    ...asked.map((prompt) => `(${login}) ${prompt}`),
    `Enter ${login}'s old password: `,
    `Enter ${login}'s new password: `,
    `Retype ${login}'s new password: `,
  ];
};

const expectNoPassphrase = async (world: World) => {
  const { docker } = world;
  const key = join(await temporaryFolder(world, "sst-key-"), "id_with_passphrase");
  expect(spawnSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", CREDENTIAL, "-f", key]).status).toBe(0);
  docker.exec(
    "install -d -o example-user -g example-user -m 0700 /home/example-user/.ssh && " +
      `printf '%s' ${shQuote(await onLocal((fs) => fs.readFileString(`${key}.pub`)))} > /home/example-user/.ssh/authorized_keys`,
  );
  await onLocal((fs) => fs.remove(`${key}.pub`));
  const side = await startSide(world, { tool: "ssh_connect", user: "example-user" }, [HOST], docker.hostBlock(HOST, "example-user") + everyHostKey(key), {});
  const before = docker.log().length;
  expect(await opened(side, HOST)).toContain(`; login: password from pass entry ${LOGIN_ENTRY}).`);
  const byHand = await sshByHand(world, side.f, HOST, CREDENTIAL);
  expect(byHand.status, byHand.stderr).toBe(0);
  await expect.poll(() => docker.log().slice(before), { timeout: 10_000 }).toContain("Accepted publickey for example-user ");
};

/** Run `ssh <host>` by hand, with the MCP server's `~/.ssh/config`. A program gives `answer` to each question of ssh. */
export const sshByHand = async (world: ScenarioWorld, f: Fixture, host: string, answer: string, options: ReadonlyArray<string> = []) =>
  spawnSync(SSH, ["-F", configOf(f), ...options.flatMap((option) => ["-o", option]), host, "true"], {
    encoding: "utf8",
    env: { SSH_ASKPASS: await fakeSsh(world, `echo ${shQuote(answer)}`), SSH_ASKPASS_REQUIRE: "force" },
  });

Then("it gets no answer", async (world: World) => {
  letExampleUserUseTheKey(world, world.docker);
  await expectAnswers(world, [...DIRECT, ...PROXIED], () => [], otherPrompts);
  await expectNoPassphrase(world);
});

const HOST_KEY_CASES = ["", "StrictHostKeyChecking no", "StrictHostKeyChecking accept-new", "StrictHostKeyChecking ask"].flatMap((line, i) => [
  { host: `unknown-${i}`, state: "unknown" as const, line, keyOnly: line === "" },
  { host: `changed-${i}`, state: "changed" as const, line, keyOnly: line === "" },
]);

Given("the Host's host key is unknown or changed", async (world: World) => {
  const { docker } = world;
  letExampleUserUseTheKey(world, docker);
  const local = await localSshd();
  const address = `[127.0.0.1]:${docker.port}`;
  const otherHostKey = (await onLocal((fs) => fs.readFileString(local.wrongKnownHosts))).replace(`[127.0.0.1]:${local.port}`, address);
  expect(otherHostKey.startsWith(`${address} ssh-ed25519 `)).toBe(true);
  const held = { unknown: "", changed: otherHostKey };
  const hostKeys: World["hostKeys"][number][] = [];
  const before = loginsSeen(docker);
  for (const login of LOGINS) {
    const folder = await temporaryFolder(world, "sst-known-hosts-");
    for (const { host, state } of HOST_KEY_CASES) await onLocal((fs) => fs.writeFileString(join(folder, host), held[state]));
    const blocks = HOST_KEY_CASES.map(
      ({ host, line, keyOnly }) =>
        `Host ${host}\n${indented(`UserKnownHostsFile ${join(folder, host)}`, ...(line === "" ? [] : [line]))}` +
        docker.hostBlock(host, login.user, keyOnly ? indented(`IdentityFile ${docker.clientKey}`) : undefined),
    );
    const side = await startSide(world, login, HOST_KEY_CASES.map(({ host }) => host), blocks.join("") + everyHostKey(docker.clientKey), {});
    for (const { host, state, line } of HOST_KEY_CASES) {
      const result = await connectTo(side, host);
      hostKeys.push({ name: `${login.tool}: ${state}, '${line}'`, side, host, result, state, held: held[state], knownHosts: join(folder, host) });
    }
  }
  expect(await readsSoFar(world)).toBe(0);
  world.hostKeys = hostKeys;
  world.connectionsBefore = before;
});

const acceptByHand = async (world: World, { side, host }: Refused) => {
  const { status, stderr } = await sshByHand(world, side.f, host, "yes");
  expect(status, stderr).toBe(0);
};

Then("`ssh_connect` fails", async (world: World) => {
  const { docker, hostKeys } = world;
  expect(hostKeys).toHaveLength(HOST_KEY_CASES.length * LOGINS.length);
  const unknown = `No ED25519 host key is known for [127.0.0.1]:${docker.port} and you have requested strict checking.\nHost key verification failed.`;
  const changed = /^Host key verification failed\.\n\(ssh printed [1-9]\d* other lines, not shown: they can come from the Host\. The Operator sees them with 'ssh changed-\d' by hand\.\)$/;
  for (const { name, result, state, side, host, held, knownHosts } of hostKeys) {
    const prefix = `Login to '${host}' as '${side.user}' failed: `;
    const text = textOf(result);
    expect(result.isError, name).toBe(true);
    expect(text.startsWith(prefix), `${name}: ${text}`).toBe(true);
    if (state === "unknown") expect(text.slice(prefix.length), name).toBe(unknown);
    else expect(text.slice(prefix.length), name).toMatch(changed);
    expect(await onLocal((fs) => fs.readFileString(knownHosts)), `${name}: the known keys`).toBe(held);
  }
  for (const side of new Set(hostKeys.map((one) => one.side))) await expectNoneOpen(side.f, side.tool);
  await expectLogins(docker, world.connectionsBefore, hostKeys.length);
  expect(docker.log().split("\n").filter((line) => /Accepted /.test(line)).slice(-1)[0]).toContain("Accepted publickey for keyuser ");

  for (const refused of hostKeys.filter(({ host }) => host === "unknown-0")) {
    await acceptByHand(world, refused);
    await opened(refused.side, refused.host);
  }
});

const REMOTE_FOLDER = "/var/tmp/sst-extras";
const SAYS_WHAT_IT_HAS = 'echo "agent=${SSH_AUTH_SOCK:+yes} display=${DISPLAY:+yes}"';

interface Extras {
  readonly sides: ReadonlyArray<Side>;
  readonly has: () => Promise<Readonly<Record<string, boolean>>>;
  readonly clear: () => Promise<void>;
}

const startAgent = async (world: World, socket: string) => {
  const agent = spawn("/usr/bin/ssh-agent", ["-D", "-a", socket], { stdio: "ignore" });
  world.context.onTestFinished(() => {
    agent.kill("SIGTERM");
  });
  await expect.poll(() => exists(socket), { timeout: 10_000 }).toBe(true);
};

const startWithExtras = async (world: World): Promise<Extras> => {
  const { docker } = world;
  letExampleUserUseTheKey(world, docker);
  world.context.onTestFinished(() => {
    docker.exec(`rm -rf ${REMOTE_FOLDER} /usr/bin/xauth`);
  });
  docker.exec(`mkdir -m 0777 ${REMOTE_FOLDER} && printf '#!/bin/sh\nexit 0\n' > /usr/bin/xauth && chmod 0755 /usr/bin/xauth`);
  const folder = await onLocal((fs) => fs.makeTempDirectory({ directory: "/tmp", prefix: "sst-extras-" }));
  world.context.onTestFinished(() => onLocal((fs) => fs.remove(folder, { recursive: true, force: true })));
  const [agent, localCommand, localForward] = [join(folder, "agent"), join(folder, "local-command"), join(folder, "forward")];
  const port = await freePort();
  await startAgent(world, agent);
  world.context.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv("SSH_AUTH_SOCK", agent);
  vi.stubEnv("DISPLAY", "127.0.0.1:99");
  const extras = indented(
    "ForwardAgent yes",
    "ForwardX11 yes",
    "ForwardX11Trusted yes",
    "PermitLocalCommand yes",
    `LocalCommand touch ${localCommand}`,
    `RemoteCommand ${SAYS_WHAT_IT_HAS}; touch ${REMOTE_FOLDER}/remote-command; cat`,
    `LocalForward ${localForward} localhost:22`,
    `RemoteForward ${REMOTE_FOLDER}/forward localhost:22`,
    `DynamicForward 127.0.0.1:${port}`,
  );
  const sides = await startServers(world, [HOST], (user) => docker.hostBlock(HOST, user, extras) + everyHostKey(docker.clientKey), {});
  return {
    sides,
    has: async () => {
      const onTheHost = docker.exec(`ls ${REMOTE_FOLDER}`).split("\n");
      return {
        localCommand: await exists(localCommand),
        localForward: await exists(localForward),
        dynamicForward: await listening(port),
        remoteCommand: onTheHost.includes("remote-command"),
        remoteForward: onTheHost.includes("forward"),
      };
    },
    clear: async () => {
      docker.exec(`rm -f ${REMOTE_FOLDER}/*`);
      for (const path of [localCommand, localForward]) await onLocal((fs) => fs.remove(path, { force: true }));
    },
  };
};

const each = (value: boolean) => ({ localCommand: value, localForward: value, dynamicForward: value, remoteCommand: value, remoteForward: value });

const expectExtrasByHand = async (side: Side, { has, clear }: Extras) => {
  const ssh = spawn(SSH, ["-F", configOf(side.f), HOST], { stdio: ["pipe", "pipe", "ignore"] });
  let said = "";
  ssh.stdout.on("data", (chunk: Buffer) => (said += chunk.toString()));
  const ended = new Promise((resolve) => ssh.on("close", resolve));
  try {
    await expect.poll(() => said, { timeout: 10_000 }).toBe("agent=yes display=yes\n");
    await expect.poll(has, { timeout: 10_000 }).toEqual(each(true));
  } finally {
    ssh.kill("SIGTERM");
    await ended;
  }
  await clear();
  expect(await has()).toEqual(each(false));
};

const throughTheMaster = (socket: string, command: string) =>
  spawnSync(SSH, ["-F", "/dev/null", "-A", "-X", "-S", socket, "x", command], { encoding: "utf8" }).stdout;

Then(
  "the Connection has no agent forwarding, no X11, no `LocalCommand`, no `RemoteCommand`, and no port forwards from `~\\/.ssh\\/config`",
  async (world: World) => {
    const extras = await startWithExtras(world);
    for (const side of extras.sides) {
      await expectExtrasByHand(side, extras);
      await opened(side, HOST);
      const run = await side.f.callTool("ssh_run", { host: HOST, command: SAYS_WHAT_IT_HAS });
      expect(textOf(run), side.tool).toBe("agent= display=\n[exit 0]");
      const socket = await controlSocketOf(side.f);
      expect(throughTheMaster(socket, SAYS_WHAT_IT_HAS), side.tool).toBe("agent= display=\n");
      expect(await extras.has(), side.tool).toEqual(each(false));
      const request = await side.f.callTool("api_get", { profile: profileOn(HOST), path: "/a" });
      expect(textOf(request), side.tool).toMatch(new RegExp(`^The request to API profile '${profileOn(HOST)}' \\(.*\\) failed: `));
      expect(await extras.has(), `${side.tool}, after ssh -O forward`).toEqual(each(false));
    }
  },
);

Then(/^a call through the master can never start a login of its own \(see `id-tools-ssh-o-control-socket-only`\)$/, async ({ sides, docker }: World) => {
  const before = loginsSeen(docker);
  for (const side of sides) {
    await killMasters(side.f);
    expect(textOf(await side.f.callTool("ssh_run", { host: HOST, command: "true" }))).toMatch(
      /^The Connection to 'example-host-2' vanished; the command may not have run, and ssh did not log in again\./,
    );
    await opened(side, HOST);
    await killMasters(side.f);
    expect(textOf(await side.f.callTool("ssh_close", { host: HOST }))).toBe(`Closed the Connection to '${HOST}'.`);
  }
  await expectLogins(docker, before, sides.length);
});
