import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { basename, dirname, join } from "node:path";
import { Layer } from "effect";
import { SecureRandom } from "effect/crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { connectExampleHost4, fakePass, startApiFixture, startTestApi } from "./api-server.ts";
import { failingFileSystem } from "./failing-file-system.ts";
import { type Fixture, type FixtureOptions, runsAsRoot, startFixture, textOf } from "./fixture.ts";
import { startSshd, type TestSshd } from "./sshd.ts";

/** The last line of a command's result when ssh exits with 255 and the Connection is open. */
const EXIT_255 =
  "[exit 255; the remote command exited with 255, or the local ssh client failed or was stopped and the remote command may still be running]";

let sshd: TestSshd;
beforeAll(async () => {
  sshd = await startSshd();
});
afterAll(async () => {
  await sshd.stop();
});

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

const start = async (options: Partial<FixtureOptions> = {}) => {
  fixture = await startFixture({
    config: "hosts:\n  example-host-4: { sudo: false }\n",
    sshConfig: sshd.hostBlock("example-host-4"),
    ...options,
  });
  return fixture;
};

describe("key-only Connection", () => {
  test("ssh_connect opens a Connection, ssh_run runs commands on it, ssh_close closes it", async () => {
    const f = await start();
    const connected = await f.callTool("ssh_connect", { host: "example-host-4", address: sshd.address });
    expect(connected.isError).toBeFalsy();
    expect(textOf(connected)).toMatch(/^Connected to 'example-host-4' as /);

    const ran = await f.callTool("ssh_run", { host: "example-host-4", command: "echo hello; id -un" });
    expect(ran.isError).toBeFalsy();
    expect(textOf(ran)).toBe(`hello\n${sshd.user}\n[exit 0]`);

    const closed = await f.callTool("ssh_close", { host: "example-host-4" });
    expect(closed.isError).toBeFalsy();
    expect(textOf(closed)).toBe("Closed the Connection to 'example-host-4'.");

    const after = await f.callTool("ssh_run", { host: "example-host-4", command: "true" });
    expect(after.isError).toBe(true);
    expect(textOf(after)).toBe(
      "No Connection to 'example-host-4' is open. Call ssh_connect (or ssh_connect_root for a root Login user) first.",
    );
  });
});

/** Nothing was connected: no master socket in the control socket folder, and ssh_hosts shows none open. */
const expectNoConnection = async (f: Fixture) => {
  expect(await f.sockets()).toEqual([]);
  const hosts = JSON.parse(textOf(await f.callTool("ssh_hosts"))) as Array<{ connection_open: boolean }>;
  expect(hosts.every((h) => !h.connection_open)).toBe(true);
};

// ssh_connect_root applies every rule of ssh_connect; the local test sshd's user is not root, which it checks only after login.
describe.each(["ssh_connect", "ssh_connect_root"])("%s refuses without connecting", (tool) => {
  test("a Host not in the Allowlist", async () => {
    const f = await start({ sshConfig: sshd.hostBlock("example-host-4") + sshd.hostBlock("other") });
    const result = await f.callTool(tool, { host: "other", address: sshd.address });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `'other' is not in the Allowlist. ssh_hosts lists the Hosts in it; only the Operator adds one, under hosts: in ${f.configFile}.`,
    );
    await expectNoConnection(f);
  });

  test("an alias with no User: never the local username", async () => {
    const f = await start({ sshConfig: sshd.hostBlock("example-host-4", { user: null }) });
    const result = await f.callTool(tool, { host: "example-host-4", address: sshd.address });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `~/.ssh/config sets no User for 'example-host-4' in the Host's own block or in a 'Host *' block, and ssh would log in as the local username '${sshd.user}'. Not connecting. The Operator adds 'User <name>' to the Host's own block.`,
    );
    await expectNoConnection(f);
  });

  test("an address that differs from ssh -G, naming both values", async () => {
    const f = await start();
    const result = await f.callTool(tool, { host: "example-host-4", address: "127.0.0.2:22" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `REFUSED: address '127.0.0.2:22' differs from ~/.ssh/config, where ssh -G gives '${sshd.address}' for 'example-host-4'. Not connecting. State the address that ssh_hosts reports.`,
    );
    await expectNoConnection(f);
  });

  test("a via given when ~/.ssh/config has none", async () => {
    const f = await start();
    const result = await f.callTool(tool, { host: "example-host-4", address: sshd.address, via: "bastion" });
    expect(textOf(result)).toBe(
      "REFUSED: via 'bastion' differs from ~/.ssh/config, where ssh -G gives absent (ProxyJump or ProxyCommand) for 'example-host-4'. Not connecting. State the via that ssh_hosts reports, or leave it out when it reports none.",
    );
    await expectNoConnection(f);
  });

  test("a via left out when ~/.ssh/config sets a ProxyJump", async () => {
    const f = await start({ sshConfig: sshd.hostBlock("example-host-4", { extra: "  ProxyJump bastion" }) });
    const result = await f.callTool(tool, { host: "example-host-4", address: sshd.address });
    expect(textOf(result)).toBe(
      "REFUSED: via absent differs from ~/.ssh/config, where ssh -G gives 'bastion' (ProxyJump or ProxyCommand) for 'example-host-4'. Not connecting. State the via that ssh_hosts reports, or leave it out when it reports none.",
    );
    await expectNoConnection(f);
  });

  test("a via that differs from the ProxyCommand", async () => {
    const f = await start({ sshConfig: sshd.hostBlock("example-host-4", { extra: "  ProxyCommand nc %h %p" }) });
    const result = await f.callTool(tool, { host: "example-host-4", address: sshd.address, via: "nc other 22" });
    expect(textOf(result)).toBe(
      "REFUSED: via 'nc other 22' differs from ~/.ssh/config, where ssh -G gives 'nc %h %p' (ProxyJump or ProxyCommand) for 'example-host-4'. Not connecting. State the via that ssh_hosts reports, or leave it out when it reports none.",
    );
    await expectNoConnection(f);
  });
});

describe("ssh_connect refuses without connecting", () => {
  test("a Login user named root, pointing to ssh_connect_root", async () => {
    const f = await start({ sshConfig: sshd.hostBlock("example-host-4", { user: "root" }) });
    const result = await f.callTool("ssh_connect", { host: "example-host-4", address: sshd.address });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("'example-host-4' logs in as root. Not connecting: use ssh_connect_root for a root Login user.");
    await expectNoConnection(f);
  });
});

describe("ssh_connect_root refuses without connecting", () => {
  test("a Login user named root still needs the Route that ssh -G gives", async () => {
    const f = await start({ sshConfig: sshd.hostBlock("example-host-4", { user: "root" }) });
    const result = await f.callTool("ssh_connect_root", { host: "example-host-4", address: "127.0.0.2:22" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `REFUSED: address '127.0.0.2:22' differs from ~/.ssh/config, where ssh -G gives '${sshd.address}' for 'example-host-4'. Not connecting. State the address that ssh_hosts reports.`,
    );
    await expectNoConnection(f);
  });
});

const connect = (f: Fixture, host = "example-host-4") => f.callTool("ssh_connect", { host, address: sshd.address });

describe("login rules", () => {
  test("an unknown host key fails ssh_connect", async () => {
    const f = await start({ sshConfig: sshd.hostBlock("example-host-4", { knownHosts: sshd.emptyKnownHosts }) });
    const result = await connect(f);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `Login to 'example-host-4' as '${sshd.user}' failed: No ED25519 host key is known for [127.0.0.1]:${sshd.port} and you have requested strict checking.\n` +
        "Host key verification failed.",
    );
    await expectNoConnection(f);
  });

  test("a changed host key fails ssh_connect", async () => {
    const f = await start({ sshConfig: sshd.hostBlock("example-host-4", { knownHosts: sshd.wrongKnownHosts }) });
    const result = await connect(f);
    expect(result.isError).toBe(true);
    // ssh's warning shows the fingerprint the Host sent: it is counted, not shown.
    expect(textOf(result)).toMatch(
      /^Login to 'example-host-4' as '.+' failed: Host key verification failed\.\n\(ssh printed \d+ other lines, not shown: they can come from the Host\. The Operator sees them with 'ssh example-host-4' by hand\.\)$/,
    );
    await expectNoConnection(f);
  });

  test("StrictHostKeyChecking no in ~/.ssh/config does not accept an unknown host key", async () => {
    const f = await start({
      sshConfig: sshd.hostBlock("example-host-4", { knownHosts: sshd.emptyKnownHosts, extra: "  StrictHostKeyChecking no" }),
    });
    expect((await connect(f)).isError).toBe(true);
    await expectNoConnection(f);
  });

  test("a key-only Host whose key is refused says so", async () => {
    const f = await start({ sshConfig: sshd.hostBlock("example-host-4", { identityFile: sshd.otherKey }) });
    const result = await connect(f);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `Login to 'example-host-4' as '${sshd.user}' failed: ${sshd.user}@127.0.0.1: Permission denied (publickey).\n` +
        `'example-host-4' is key-only (its Host block in ${join(f.dir, "ssh_config")} sets IdentityFile): password login is off, and the key was refused. The Operator checks that the Host accepts that key for '${sshd.user}'.`,
    );
    await expectNoConnection(f);
  });

  test("a Host with keys refused and no pass entry says no password was offered", async () => {
    const f = await start({
      sshConfig:
        sshd.hostBlock("example-host-4", { identityFile: false }) + `Host *\n  IdentityFile ${sshd.otherKey}\n  IdentitiesOnly yes\n`,
    });
    const result = await connect(f);
    expect(textOf(result)).toBe(
      `Login to 'example-host-4' as '${sshd.user}' failed: ${sshd.user}@127.0.0.1: Permission denied (publickey).\n` +
        `The keys were refused, and no pass entry <…>/example-host-4/${sshd.user} exists, so no password was offered. ` +
        `For password login, the Operator adds it: PASSWORD_STORE_DIR=${f.passStore} pass insert example-host-4/${sshd.user}.`,
    );
    await expectNoConnection(f);
  });

  test.skipIf(runsAsRoot)("a pass store that cannot be read fails ssh_connect rather than logging in with keys only", async () => {
    const f = await start({ sshConfig: sshd.hostBlock("example-host-4", { identityFile: false }) });
    await chmod(f.passStore, 0o000);
    const result = await connect(f);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `The pass store '${f.passStore}' cannot be read (EACCES), so the pass entry of 'example-host-4' as '${sshd.user}' cannot be looked up. The Operator makes it, and every folder in it, readable by this OS user. Not connecting.`,
    );
    await expectNoConnection(f);
  });

  test("a temporary folder the askpass helper cannot be written to fails ssh_connect before the login", async () => {
    const f = await start({
      sshConfig: sshd.hostBlock("example-host-4", { identityFile: false }),
      passEntries: [`example-host-4/${sshd.user}`],
    });
    vi.stubEnv("TMPDIR", join(f.dir, "missing"));
    const result = await connect(f).finally(() => vi.unstubAllEnvs());
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("Could not write the askpass helper to a temporary folder: ENOENT. Nothing was opened.");
    await expectNoConnection(f);
  });

  test("a Host whose own block sets no IdentityFile logs in with keys", async () => {
    const f = await start({
      sshConfig:
        sshd.hostBlock("example-host-4", { identityFile: false }) + `Host *\n  IdentityFile ${sshd.clientKey}\n  IdentitiesOnly yes\n`,
    });
    expect(textOf(await connect(f))).toMatch(/^Connected to 'example-host-4'/);
  });

  test("a User set only in a file that the Host block includes is explicit: ssh_connect connects", async () => {
    const included = join(sshd.dir, "include-user.conf");
    await writeFile(included, `User ${sshd.user}\n`);
    const f = await start({ sshConfig: sshd.hostBlock("example-host-4", { user: null, extra: `  Include ${included}` }) });
    const connected = await connect(f);
    expect(textOf(connected)).toBe(`Connected to 'example-host-4' as ${sshd.user} (address ${sshd.address}; login: key-only).`);
  });

  test("an IdentityFile from a file that the Host block includes makes it key-only: no password offered", async () => {
    const included = join(sshd.dir, "include-key.conf");
    await writeFile(included, `IdentityFile ${sshd.otherKey}\nIdentitiesOnly yes\n`);
    const f = await start({
      sshConfig: sshd.hostBlock("example-host-4", { identityFile: false, extra: `  Include ${included}` }),
      passEntries: [`example-host-4/${sshd.user}`],
    });
    expect(textOf(await connect(f))).toBe(
      `Login to 'example-host-4' as '${sshd.user}' failed: ${sshd.user}@127.0.0.1: Permission denied (publickey).\n` +
        `'example-host-4' is key-only (its Host block in ${included} sets IdentityFile): password login is off, and the key was refused. The Operator checks that the Host accepts that key for '${sshd.user}'.`,
    );
    await expectNoConnection(f);
  });

  test("a key-only Host whose key is refused names every file whose block for it sets IdentityFile", async () => {
    const first = join(sshd.dir, "include-key-1.conf");
    const second = join(sshd.dir, "include-key-2.conf");
    await writeFile(first, `IdentityFile ${sshd.otherKey}\n`);
    await writeFile(second, `IdentityFile ${sshd.otherKey}\n`);
    const f = await start({
      sshConfig: sshd.hostBlock("example-host-4", { identityFile: sshd.otherKey, extra: `  Include ${first}\n  Include ${second}` }),
    });
    expect(textOf(await connect(f))).toBe(
      `Login to 'example-host-4' as '${sshd.user}' failed: ${sshd.user}@127.0.0.1: Permission denied (publickey).\n` +
        `'example-host-4' is key-only (its Host blocks in ${join(f.dir, "ssh_config")}, ${first} and ${second} set IdentityFile): password login is off, and the key was refused. The Operator checks that the Host accepts that key for '${sshd.user}'.`,
    );
    await expectNoConnection(f);
  });

  test("no agent forwarding, LocalCommand or RemoteCommand from ~/.ssh/config", async () => {
    const agentDir = await mkdtemp("/tmp/sst-agent.");
    const agentSocket = join(agentDir, "agent");
    const agent = spawn("/usr/bin/ssh-agent", ["-D", "-a", agentSocket], { stdio: "ignore" });
    const savedSock = process.env.SSH_AUTH_SOCK;
    try {
      for (let i = 0; i < 100 && !existsSync(agentSocket); i++) await new Promise((r) => setTimeout(r, 20));
      process.env.SSH_AUTH_SOCK = agentSocket;
      const marker = join(agentDir, "local-command-ran");
      const f = await start({
        sshConfig: sshd.hostBlock("example-host-4", {
          extra: [
            "  ForwardAgent yes",
            "  PermitLocalCommand yes",
            `  LocalCommand touch ${marker}`,
            `  RemoteCommand touch ${join(agentDir, "remote-command-ran")}`,
          ].join("\n"),
        }),
      });
      expect(textOf(await connect(f))).toMatch(/^Connected to 'example-host-4'/);
      const ran = await f.callTool("ssh_run", { host: "example-host-4", command: 'echo "agent=${SSH_AUTH_SOCK:-none}"' });
      expect(textOf(ran)).toBe("agent=none\n[exit 0]");
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(join(agentDir, "remote-command-ran"))).toBe(false);
    } finally {
      if (savedSock === undefined) delete process.env.SSH_AUTH_SOCK;
      else process.env.SSH_AUTH_SOCK = savedSock;
      agent.kill("SIGTERM");
      await rm(agentDir, { recursive: true, force: true });
    }
  });

  test("ssh_connect times out after 10 s on a Host that never answers, showing ssh's own line: the 11 s cap has not run out", async () => {
    // A TCP server that accepts and never sends the SSH banner.
    const silent = createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const port = (silent.address() as AddressInfo).port;
    try {
      const f = await start({
        sshConfig: `Host example-host-4\n  HostName 127.0.0.1\n  Port ${port}\n  User ${sshd.user}\n  IdentityFile ${sshd.clientKey}\n  UserKnownHostsFile ${sshd.knownHosts}\n`,
      });
      const started = Date.now();
      const result = await f.callTool("ssh_connect", { host: "example-host-4", address: `127.0.0.1:${port}` });
      const elapsed = Date.now() - started;
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(`Login to 'example-host-4' as '${sshd.user}' failed: timed out after 10 s.\nConnection timed out during banner exchange`);
      expect(elapsed).toBeGreaterThan(9_000);
      expect(elapsed).toBeLessThan(11_000);
      await expectNoConnection(f);
    } finally {
      silent.close();
    }
  });
});

describe("ssh_connect time cap", () => {
  test("counts from the start of the call: time spent before the login counts too", async () => {
    // `Match exec` runs on every ssh call that reads the config: the first two (ssh -G, then the master login) each
    // take 6 s. Each step alone fits in the 11 s cap; together they do not.
    const slowDir = await mkdtemp("/tmp/sst-slow.");
    const slow = join(slowDir, "slow.sh");
    await writeFile(
      slow,
      `#!/bin/sh\nn=$(cat ${slowDir}/count 2>/dev/null || echo 0); n=$((n + 1)); echo $n > ${slowDir}/count\n[ $n -le 2 ] && sleep 6\nexit 1\n`,
      { mode: 0o755 },
    );
    try {
      const f = await start({ sshConfig: `Match exec ${slow}\n  ServerAliveInterval 0\n${sshd.hostBlock("example-host-4")}` });
      const started = Date.now();
      const result = await connect(f);
      const elapsed = Date.now() - started;
      expect(textOf(result)).toMatch(new RegExp(`^Login to 'example-host-4' as '${sshd.user}' failed: timed out after 11 s\\.`));
      expect(elapsed).toBeGreaterThan(10_000);
      expect(elapsed).toBeLessThan(12_500);
      await expectNoConnection(f);
    } finally {
      await rm(slowDir, { recursive: true, force: true });
    }
  });
});

const hostsEntry = async (f: Fixture, host = "example-host-4") => {
  const hosts = JSON.parse(textOf(await f.callTool("ssh_hosts"))) as Array<{ host: string; connection_open: boolean; problem?: string }>;
  return hosts.find((h) => h.host === host);
};

/** The master's control socket: the only socket in the MCP server's subfolder of the control socket folder. */
const controlSocket = async (f: Fixture) => {
  const names = await f.sockets();
  expect(names).toHaveLength(1);
  return join(f.socketDir, names[0]!);
};

/** Whether a master answers on the socket, asked from outside the MCP server. */
const masterAnswers = (socket: string) =>
  spawnSync("/usr/bin/ssh", ["-F", "/dev/null", "-O", "check", "-o", `ControlPath=${socket}`, "x"]).status === 0;

/** No ssh process of this MCP server runs: none names its control socket folder. */
const noMasterRuns = (f: Fixture) => expect(spawnSync("pgrep", ["-f", f.controlDir], { encoding: "utf8" }).stdout).toBe("");

describe("Connection lifetime", () => {
  test("a second ssh_connect is refused, opens nothing, and the open Connection stays usable", async () => {
    const f = await start();
    await connect(f);
    const socket = await controlSocket(f);
    const again = await connect(f);
    expect(again.isError).toBe(true);
    expect(textOf(again)).toBe(
      `REFUSED: a Connection to 'example-host-4' is already open (Login user ${sshd.user}, address ${sshd.address}). Only one Connection per Host: use it, or close it with ssh_close first. Nothing was opened.`,
    );
    expect(await f.sockets()).toEqual([basename(socket)]);
    expect(textOf(await f.callTool("ssh_run", { host: "example-host-4", command: "true" }))).toBe("[exit 0]");
  });

  test("ssh_connect_root is refused while a Connection that is not root is open", async () => {
    const f = await start();
    await connect(f);
    const socket = await controlSocket(f);
    const root = await f.callTool("ssh_connect_root", { host: "example-host-4", address: sshd.address });
    expect(root.isError).toBe(true);
    expect(textOf(root)).toBe(
      `REFUSED: a Connection to 'example-host-4' is already open (Login user ${sshd.user}, address ${sshd.address}). Only one Connection per Host: use it, or close it with ssh_close first. Nothing was opened.`,
    );
    expect(await f.sockets()).toEqual([basename(socket)]);
  });

  test("a second ssh_connect with another address is refused for the open Connection, not checked against the Route", async () => {
    const f = await start();
    await connect(f);
    const socket = await controlSocket(f);
    const other = await f.callTool("ssh_connect", { host: "example-host-4", address: "127.0.0.2:22" });
    expect(other.isError).toBe(true);
    expect(textOf(other)).toBe(
      `REFUSED: a Connection to 'example-host-4' is already open (Login user ${sshd.user}, address ${sshd.address}). Only one Connection per Host: use it, or close it with ssh_close first. Nothing was opened.`,
    );
    expect(await f.sockets()).toEqual([basename(socket)]);
  });

  test("a concurrent ssh_connect while one is being opened is refused", async () => {
    const f = await start();
    const [first, second] = await Promise.all([connect(f), connect(f)]);
    expect(textOf(first)).toMatch(/^Connected to 'example-host-4'/);
    expect(second.isError).toBe(true);
    expect(textOf(second)).toBe(
      "REFUSED: a Connection to 'example-host-4' is being opened by another call. Only one Connection per Host; retry after it completes.",
    );
  });

  test("ssh_hosts shows whether a Connection is open", async () => {
    const f = await start();
    expect(await hostsEntry(f)).toMatchObject({ connection_open: false });
    await connect(f);
    expect(await hostsEntry(f)).toMatchObject({ connection_open: true });
    await f.callTool("ssh_close", { host: "example-host-4" });
    expect(await hostsEntry(f)).toMatchObject({ connection_open: false });
  });

  test("ssh_close with no open Connection says so", async () => {
    const f = await start();
    const result = await f.callTool("ssh_close", { host: "example-host-4" });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe("No Connection to 'example-host-4' is open; nothing to close.");
  });

  test("ssh_close ends the master", async () => {
    const f = await start();
    await connect(f);
    const socket = await controlSocket(f);
    expect(masterAnswers(socket)).toBe(true);
    await f.callTool("ssh_close", { host: "example-host-4" });
    expect(masterAnswers(socket)).toBe(false);
    expect(await f.sockets()).toEqual([]);
  });

  test("ssh_close succeeds when a forward socket cannot be removed, and writes one line to stderr", async () => {
    const api = await startTestApi();
    const pass = await fakePass(sshd.dir, "Bearer-Test-Credential-42\n");
    const profile = `  app:\n    host: example-host-4\n    base_url: http://localhost:${api.port}\n    auth: { type: bearer, entry: api/app }\n    deny_paths: []\n`;
    try {
      const f = await startApiFixture(sshd, pass.path, profile, {
        fileSystem: failingFileSystem((method, p) => (method === "remove" && basename(p).startsWith("fwd-") ? "EACCES" : undefined)),
      });
      fixture = f;
      await connectExampleHost4(f, sshd);
      expect(textOf(await f.callTool("api_get", { profile: "app", path: "/" }))).toBe("HTTP 200 OK\nok");
      const forward = (await f.sockets()).find((name) => name.startsWith("fwd-")) ?? "";
      const closed = await f.callTool("ssh_close", { host: "example-host-4" });
      expect(closed.isError).toBeFalsy();
      expect(textOf(closed)).toBe("Closed the Connection to 'example-host-4'.");
      expect(f.warnings).toEqual([`ssh-secrets-mcp: could not remove ${join(f.socketDir, forward)}: EACCES`]);
    } finally {
      await api.stop();
    }
  });

  test.each(["ControlMaster yes", "ControlMaster ask"])(
    "with '%s' in the Host's block, ssh_close ends the master, and ssh makes no new connection to the Host",
    async (line) => {
      const f = await start({ sshConfig: sshd.hostBlock("example-host-4", { extra: `  ${line}` }) });
      await connect(f);
      const before = await sshd.authCount();
      expect(textOf(await f.callTool("ssh_close", { host: "example-host-4" }))).toBe("Closed the Connection to 'example-host-4'.");
      noMasterRuns(f);
      expect(await sshd.authCount()).toEqual(before);
    },
  );

  test("a Connection closes after the idle time; ssh_hosts does not keep it alive", async () => {
    const f = await start({ idleTimeout: "3s" });
    await connect(f);
    const socket = await controlSocket(f);
    // Ask ssh_hosts every 500 ms: if asking touched the master, its idle timer would restart each time.
    for (let i = 0; i < 9; i++) {
      await hostsEntry(f);
      await new Promise((r) => setTimeout(r, 500));
    }
    await new Promise((r) => setTimeout(r, 500));
    expect(masterAnswers(socket)).toBe(false);
    expect(await hostsEntry(f)).toMatchObject({ connection_open: false });
    const ran = await f.callTool("ssh_run", { host: "example-host-4", command: "true" });
    expect(textOf(ran)).toBe(
      "No Connection to 'example-host-4' is open. Call ssh_connect (or ssh_connect_root for a root Login user) first.",
    );
    expect(textOf(await connect(f))).toMatch(/^Connected to 'example-host-4'/);
  });

  test("using a Connection restarts its idle time", async () => {
    // ssh counts ControlPersist in whole seconds of a monotonic clock, so a 4 s idle time can end after just over 3 s.
    // Uses 1 s apart keep it from running out, with 2 s to spare per gap for a slow, loaded machine.
    const idleS = 4;
    const f = await start({ idleTimeout: `${idleS}s` });
    await connect(f);
    const started = Date.now();
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      expect(textOf(await f.callTool("ssh_run", { host: "example-host-4", command: "true" }))).toBe("[exit 0]");
    }
    // The Connection outlived its idle time, so the uses restarted it.
    expect(Date.now() - started).toBeGreaterThan(idleS * 1000);
  });

  test.each([
    ["during the master login", 2],
    ["during the root check, with the master up", 3],
  ])("a login in progress %s is stopped when the MCP server exits, leaving nothing running", async (_when, slowCall) => {
    // `Match exec` runs on every ssh call that reads the config; call number `slowCall` (1: ssh -G, 2: the master
    // login, 3: `id -u`) takes 4 s, so the MCP server exits while it runs.
    const slowDir = await mkdtemp("/tmp/sst-slow.");
    const slow = join(slowDir, "slow.sh");
    await writeFile(
      slow,
      `#!/bin/sh\nn=$(cat ${slowDir}/count 2>/dev/null || echo 0); n=$((n + 1)); echo $n > ${slowDir}/count\n[ $n -eq ${slowCall} ] && sleep 4\nexit 1\n`,
      { mode: 0o755 },
    );
    const f = await start({ sshConfig: `Match exec ${slow}\n  ServerAliveInterval 0\n${sshd.hostBlock("example-host-4")}` });
    const sshConfig = join(f.dir, "ssh_config");
    /** ssh processes of this MCP server: every one has its ssh config file on the command line. */
    const sshRunning = () => spawnSync("/usr/bin/pgrep", ["-f", "--", `-F ${sshConfig}`]).status === 0;
    try {
      const connecting = connect(f).catch(() => undefined);
      for (let i = 0; i < 100 && Number(await readFile(join(slowDir, "count"), "utf8").catch(() => "0")) < slowCall; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(sshRunning()).toBe(true);
      await f.close();
      fixture = undefined;
      // Once close() returned, nothing of the login is left, also not after the slow call would have ended.
      expect(sshRunning()).toBe(false);
      await connecting;
      await new Promise((r) => setTimeout(r, 4_500));
      expect(sshRunning()).toBe(false);
    } finally {
      spawnSync("/usr/bin/pkill", ["-f", "--", `-F ${sshConfig}`]);
      await rm(slowDir, { recursive: true, force: true });
    }
  });

  test("Connections close when the MCP server exits", async () => {
    const f = await start();
    await connect(f);
    const socket = await controlSocket(f);
    expect(masterAnswers(socket)).toBe(true);
    await f.close();
    fixture = undefined;
    expect(masterAnswers(socket)).toBe(false);
  });
});

describe("vanished Connection", () => {
  /** Kill the master on `socket` without letting it clean up: its socket file stays behind. */
  const killMaster = (socket: string) => {
    const pid = Number(/pid=(\d+)/.exec(spawnSync("/usr/bin/ssh", ["-F", "/dev/null", "-O", "check", "-o", `ControlPath=${socket}`, "x"], { encoding: "utf8" }).stderr)?.[1]);
    process.kill(pid, "SIGKILL");
  };

  test("a Connection that vanished before the call fails it and never logs in again", async () => {
    const f = await start();
    await connect(f);
    killMaster(await controlSocket(f));
    const logins = await sshd.authCount();
    const ran = await f.callTool("ssh_run", { host: "example-host-4", command: "echo ran" });
    expect(ran.isError).toBe(true);
    expect(textOf(ran)).toBe(
      "The Connection to 'example-host-4' vanished; the command may not have run, and ssh did not log in again. Call ssh_connect to open a new Connection.",
    );
    // Not even a TCP connection to the Host.
    expect(await sshd.authCount()).toEqual(logins);
    expect(await hostsEntry(f)).toMatchObject({ connection_open: false });
    expect(textOf(await connect(f))).toMatch(/^Connected to 'example-host-4'/);
  });

  test.each(["ControlMaster yes", "ControlMaster ask", "LogLevel QUIET"])(
    "with '%s' in the Host's block, a Connection that vanished still fails the call as vanished, and nothing logs in",
    async (line) => {
      const f = await start({ sshConfig: sshd.hostBlock("example-host-4", { extra: `  ${line}` }) });
      await connect(f);
      killMaster(await controlSocket(f));
      const before = await sshd.authCount();
      const ran = await f.callTool("ssh_run", { host: "example-host-4", command: "echo ran" });
      expect(textOf(ran)).toBe(
        "The Connection to 'example-host-4' vanished; the command may not have run, and ssh did not log in again. Call ssh_connect to open a new Connection.",
      );
      expect(await sshd.authCount()).toEqual(before);
    },
  );

  test("a vanished Connection whose control socket cannot be removed fails the call as usual, and writes one line to stderr", async () => {
    let socket = "";
    const f = await start({ fileSystem: failingFileSystem((method, p) => (method === "remove" && p === socket ? "EACCES" : undefined)) });
    await connect(f);
    socket = await controlSocket(f);
    killMaster(socket);
    const ran = await f.callTool("ssh_run", { host: "example-host-4", command: "echo ran" });
    expect(textOf(ran)).toBe(
      "The Connection to 'example-host-4' vanished; the command may not have run, and ssh did not log in again. Call ssh_connect to open a new Connection.",
    );
    expect(f.warnings).toEqual([`ssh-secrets-mcp: could not remove ${socket}: EACCES`]);
  });

  test("a Connection that vanishes during a call fails it", async () => {
    const f = await start();
    await connect(f);
    const socket = await controlSocket(f);
    const running = f.callTool("ssh_run", { host: "example-host-4", command: "sleep 3; echo done" });
    await new Promise((r) => setTimeout(r, 500));
    spawnSync("/usr/bin/ssh", ["-F", "/dev/null", "-O", "exit", "-o", `ControlPath=${socket}`, "x"]);
    const ran = await running;
    expect(ran.isError).toBe(true);
    expect(textOf(ran)).not.toContain("done");
  });

  test("a command that prints ssh's Control socket connect line and exits with 255 gets its own result; the Connection stays open", async () => {
    const f = await start();
    await connect(f);
    const socket = await controlSocket(f);
    const line = `Control socket connect(${socket}): Connection refused`;
    const ran = await f.callTool("ssh_run", { host: "example-host-4", command: `echo '${line}' >&2; exit 255` });
    expect(ran.isError).toBe(true);
    expect(textOf(ran)).toBe(`${line}\n${EXIT_255}`);
    expect(await hostsEntry(f)).toMatchObject({ connection_open: true });
    expect(masterAnswers(socket)).toBe(true);
    expect(textOf(await f.callTool("ssh_run", { host: "example-host-4", command: "echo ran" }))).toBe("ran\n[exit 0]");
  });

  // The local test sshd runs as this user, so the remote command can change the control socket; root ignores the mode.
  test.skipIf(runsAsRoot)("exit 255, then ssh -O check answers otherwise: the call fails saying the command may or may not have run; the Connection stays open", async () => {
    const f = await start();
    await connect(f);
    const socket = await controlSocket(f);
    try {
      const ran = await f.callTool("ssh_run", { host: "example-host-4", command: `chmod 000 ${socket}; exit 255` });
      expect(ran.isError).toBe(true);
      expect(textOf(ran)).toBe(
        `Cannot tell whether the Connection to 'example-host-4' vanished: ssh exited with 255, and ssh -O check on its control socket ${socket} failed: Control socket connect(${socket}): Permission denied. The command may or may not have run.`,
      );
    } finally {
      await chmod(socket, 0o600);
    }
    expect(await hostsEntry(f)).toMatchObject({ connection_open: true });
    expect(textOf(await f.callTool("ssh_run", { host: "example-host-4", command: "echo ran" }))).toBe("ran\n[exit 0]");
  });

  test("exit 255, then ssh -O check gets no answer in 10 s: the call fails saying so; the Connection stays open", async () => {
    const f = await start();
    await connect(f);
    const socket = await controlSocket(f);
    // A socket that accepts and never answers, put in place of the control socket by the remote command.
    const silent = join(f.dir, "silent");
    const clients: Socket[] = [];
    const server = createServer((client) => clients.push(client));
    await new Promise<void>((resolve) => server.listen(silent, resolve));
    try {
      const ran = await f.callTool("ssh_run", { host: "example-host-4", command: `mv ${socket} ${socket}.real && mv ${silent} ${socket}; exit 255` });
      expect(ran.isError).toBe(true);
      expect(textOf(ran)).toBe(
        `Cannot tell whether the Connection to 'example-host-4' vanished: ssh exited with 255, and ssh -O check on its control socket ${socket} failed: timed out after 10 s. The command may or may not have run.`,
      );
    } finally {
      for (const client of clients) client.destroy();
      await new Promise((resolve) => server.close(resolve));
      await rename(`${socket}.real`, socket);
    }
    expect(await hostsEntry(f)).toMatchObject({ connection_open: true });
    expect(textOf(await f.callTool("ssh_run", { host: "example-host-4", command: "echo ran" }))).toBe("ran\n[exit 0]");
  });
});

describe("a control socket that exists but cannot be checked", () => {
  const fix = (f: Fixture) =>
    `The Operator checks the control socket folder and the MCP server's subfolder with 'ls -ld ${f.controlDir} ${f.socketDir}' (Operator-Guide.md, "A control socket cannot be checked").`;

  test("a call on the Connection fails, naming the socket and the code; the Connection stays recorded and usable once the check passes", async () => {
    let failing = "";
    const f = await start({ fileSystem: failingFileSystem((method, p) => (method === "access" && p === failing ? "EACCES" : undefined)) });
    try {
      await connect(f);
      const socket = await controlSocket(f);
      failing = socket;
      const expected = `Cannot tell whether the Connection to 'example-host-4' is still open: its control socket ${socket} cannot be checked: EACCES. Nothing was done on 'example-host-4'. ${fix(f)}`;

      const ran = await f.callTool("ssh_run", { host: "example-host-4", command: "echo ran" });
      expect(ran.isError).toBe(true);
      expect(textOf(ran)).toBe(expected);
      // ssh_connect opens no second master, and ssh_close does not drop the Connection while it may be open.
      expect(textOf(await connect(f))).toBe(expected);
      const closed = await f.callTool("ssh_close", { host: "example-host-4" });
      expect(closed.isError).toBe(true);
      expect(textOf(closed)).toBe(expected);
      expect(await hostsEntry(f)).toMatchObject({ connection_open: true, problem: expected });
      expect(masterAnswers(socket)).toBe(true);
      expect(await f.sockets()).toHaveLength(1);

      failing = "";
      expect(textOf(await f.callTool("ssh_run", { host: "example-host-4", command: "echo ran" }))).toBe("ran\n[exit 0]");
    } finally {
      spawnSync("/usr/bin/pkill", ["-f", "--", f.controlDir]);
    }
  });

  test.skipIf(runsAsRoot)("ssh_hosts puts the check error after a problem the Host's entry already has", async () => {
    let failing = "";
    const f = await start({ fileSystem: failingFileSystem((method, p) => (method === "access" && p === failing ? "EACCES" : undefined)) });
    try {
      await connect(f);
      const socket = await controlSocket(f);
      failing = socket;
      await chmod(f.passStore, 0o000);
      expect(await hostsEntry(f)).toMatchObject({
        connection_open: true,
        problem:
          `The pass store '${f.passStore}' cannot be read (EACCES), so the pass entry of 'example-host-4' as '${sshd.user}' cannot be looked up. ` +
          "The Operator makes it, and every folder in it, readable by this OS user. " +
          "ssh_connect (unless the Host is key-only) and the sudo tools will fail rather than act as if there were none. " +
          `Cannot tell whether the Connection to 'example-host-4' is still open: its control socket ${socket} cannot be checked: EACCES. Nothing was done on 'example-host-4'. ${fix(f)}`,
      });
    } finally {
      spawnSync("/usr/bin/pkill", ["-f", "--", f.controlDir]);
    }
  });

  test("ssh exiting with 255 while the socket cannot be checked fails the call, not as a vanished Connection", async () => {
    let marker = "";
    let socket = "";
    // The socket can be checked until the remote command has run: the local test sshd writes the marker.
    const f = await start({
      fileSystem: failingFileSystem((method, p) => (method === "access" && p === socket && marker !== "" && existsSync(marker) ? "EACCES" : undefined)),
    });
    try {
      await connect(f);
      socket = await controlSocket(f);
      marker = join(f.dir, "ran");
      const ran = await f.callTool("ssh_run", { host: "example-host-4", command: `touch ${marker}; exit 255` });
      expect(ran.isError).toBe(true);
      expect(textOf(ran)).toBe(
        `Cannot tell whether the Connection to 'example-host-4' vanished: ssh exited with 255, and its control socket ${socket} cannot be checked: EACCES. The command may or may not have run. ${fix(f)}`,
      );
      expect(masterAnswers(socket)).toBe(true);

      await rm(marker);
      expect(textOf(await f.callTool("ssh_run", { host: "example-host-4", command: "echo ran" }))).toBe("ran\n[exit 0]");
    } finally {
      spawnSync("/usr/bin/pkill", ["-f", "--", f.controlDir]);
    }
  });

  test("a new master whose socket cannot be checked is not recorded, is sent ssh -O exit, and the clean-up writes one line", async () => {
    const f = await start({ fileSystem: failingFileSystem((method, p) => (method === "access" && basename(p).startsWith("ctl-") ? "EACCES" : undefined)) });
    try {
      const connected = await connect(f);
      expect(connected.isError).toBe(true);
      const socket = /control socket (\S+) of the new Connection/.exec(textOf(connected))?.[1] ?? "";
      expect(dirname(socket)).toBe(f.socketDir);
      expect(textOf(connected)).toBe(
        `Login to 'example-host-4' as '${sshd.user}' succeeded, but the control socket ${socket} of the new Connection cannot be checked: EACCES. Not connected: the MCP server sent the new master ssh -O exit. ${fix(f)}`,
      );
      expect(f.warnings).toEqual([`ssh-secrets-mcp: could not check ${socket}: EACCES`]);
      noMasterRuns(f);
      await expectNoConnection(f);
    } finally {
      spawnSync("/usr/bin/pkill", ["-f", "--", f.controlDir]);
    }
  });

  test("when the MCP server exits, a master whose socket cannot be checked is still sent ssh -O exit, and one line is written", async () => {
    let failing = "";
    const f = await start({ fileSystem: failingFileSystem((method, p) => (method === "access" && p === failing ? "EACCES" : undefined)) });
    try {
      await connect(f);
      const socket = await controlSocket(f);
      failing = socket;
      fixture = undefined;
      await f.close();
      expect(f.warnings).toEqual([`ssh-secrets-mcp: could not check ${socket}: EACCES`]);
      noMasterRuns(f);
    } finally {
      spawnSync("/usr/bin/pkill", ["-f", "--", f.controlDir]);
    }
  });
});

describe("ssh_run", () => {
  const run = (f: Fixture, command: string, extra: Record<string, unknown> = {}) =>
    f.callTool("ssh_run", { host: "example-host-4", command, ...extra });

  test("a command starting with - is the remote command, never an ssh option", async () => {
    const f = await start();
    await connect(f);
    const result = await run(f, "-V");
    // The remote shell got it (`sh -c -V`); ssh itself would have printed its version. The test sshd runs the login
    // shell: bash and dash refuse -V as an option, zsh takes it as -c's missing argument.
    expect(textOf(result)).toMatch(/^\S*sh: (?:-V: invalid option|string expected after -c)/);
    expect(textOf(result)).not.toMatch(/OpenSSH/);
    expect(result.isError).toBe(true);
  });

  test("combined stdout and stderr, then [exit N]; a non-zero exit is an error", async () => {
    const f = await start();
    await connect(f);
    const result = await run(f, "echo out; echo err >&2; exit 3");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("out\nerr\n[exit 3]");
  });

  test("runs a command of any size around 8 KB exactly once, though macOS's ssh fails to start some of them", async () => {
    const f = await start();
    await connect(f);
    const ran = join(f.dir, "ran");
    const sizes = Array.from({ length: 51 }, (_, i) => 7990 + 4 * i);
    const failed: string[] = [];
    for (const size of sizes) {
      const text = textOf(await run(f, `printf x >> ${ran}; : ${"x".repeat(size)}; echo ok`));
      if (text !== "ok\n[exit 0]") failed.push(`${size}: ${text}`);
    }
    expect(failed).toEqual([]);
    expect(await readFile(ran, "utf8")).toBe("x".repeat(sizes.length));
  });

  const SEND_FD = String.raw`mm_send_fd: sendmsg(2): Message too long\r\n`;
  const SEND_FDS_FAILED = String.raw`mux_client_request_session: send fds failed\r\n`;
  const timesRun = async (file: string) => (await readFile(file, "utf8")).length;

  test.each([
    ["with other error output before them", `echo warning >&2; printf '${SEND_FD}${SEND_FDS_FAILED}' >&2; exit 255`, 255],
    ["with other error output after them", `printf '${SEND_FD}${SEND_FDS_FAILED}' >&2; echo more >&2; exit 255`, 255],
    ["with the last line inside a longer one", `printf 'grep: ${SEND_FDS_FAILED}' >&2; exit 255`, 255],
    ["with the last line twice", `printf '${SEND_FDS_FAILED}${SEND_FDS_FAILED}' >&2; exit 255`, 255],
    ["and exits with 1", `printf '${SEND_FD}${SEND_FDS_FAILED}' >&2; exit 1`, 1],
    ["and exits with 0", `printf '${SEND_FD}${SEND_FDS_FAILED}' >&2`, 0],
  ])("a command that prints the lines of macOS's ssh failure %s runs once", async (_case, command, code) => {
    const f = await start();
    await connect(f);
    const ran = join(f.dir, "ran");
    const result = await run(f, `printf x >> ${ran}; ${command}`);
    expect(textOf(result).split("\n").at(-1)).toBe(code === 255 ? EXIT_255 : `[exit ${code}]`);
    expect(await timesRun(ran)).toBe(1);
  });

  // On a timeout ssh, ended by the MCP server, exits with 255 too.
  test("a command that prints only the lines of macOS's ssh failure, then times out, runs once", async () => {
    const f = await start();
    await connect(f);
    const ran = join(f.dir, "ran");
    const result = await run(f, `printf x >> ${ran}; printf '${SEND_FD}${SEND_FDS_FAILED}' >&2; sleep 10`, { timeout: 1 });
    expect(textOf(result)).toMatch(/\n\[timed out after 1 s; /);
    expect(await timesRun(ran)).toBe(1);
  });

  // The known limit of id-run-send-fds-retry stands in for macOS's ssh, so the lines ssh prints are checked on every OS.
  test.each([
    ["both lines", `${SEND_FD}${SEND_FDS_FAILED}`],
    ["the last line alone", SEND_FDS_FAILED],
  ])("ssh exiting with 255 after printing %s of macOS's ssh failure and nothing else runs the command once more", async (_case, lines) => {
    const f = await start();
    await connect(f);
    const ran = join(f.dir, "ran");
    await run(f, `printf x >> ${ran}; printf '${lines}' >&2; exit 255`);
    expect(await timesRun(ran)).toBe(2);
  });

  test("output with no final newline still ends with [exit N] on its own line", async () => {
    const f = await start();
    await connect(f);
    expect(textOf(await run(f, "printf abc"))).toBe("abc\n[exit 0]");
  });

  test.each([[0], [121], [1.5], [-5], ["60"], [null]])("timeout %j fails without running, naming the range", async (timeout) => {
    const f = await start();
    await connect(f);
    const marker = join(sshd.dir, `ran-${Math.random()}`);
    const result = await run(f, `touch ${marker}`, { timeout });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `timeout must be a whole number of seconds from 1 to 120; got ${JSON.stringify(timeout)}. Nothing was run.`,
    );
    expect(existsSync(marker)).toBe(false);
  });

  test("timeout 120 is allowed", async () => {
    const f = await start();
    await connect(f);
    expect(textOf(await run(f, "true", { timeout: 120 }))).toBe("[exit 0]");
  });

  test("a timeout kills the local client and is an error", async () => {
    const f = await start();
    await connect(f);
    const started = Date.now();
    const result = await run(f, "echo begun; sleep 10; echo late", { timeout: 1 });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "begun\n[timed out after 1 s; the local ssh client was killed, the remote command may still be running]",
    );
    // The Connection is still usable.
    expect(textOf(await run(f, "echo again"))).toBe("again\n[exit 0]");
  });

  test("a signal that stops the local ssh client is an error, saying the remote command may still be running", async () => {
    const f = await start();
    await connect(f);
    const begun = join(f.dir, "begun");
    const running = run(f, `echo begun; touch ${begun}; sleep 5`);
    await expect.poll(() => existsSync(begun)).toBe(true);
    // Only the local client has both the control socket and the command in its arguments.
    expect(spawnSync("/usr/bin/pkill", ["-KILL", "-f", "--", `${await controlSocket(f)}.*touch ${begun}`]).status).toBe(0);
    const result = await running;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "begun\n[exit unknown; the local ssh client was stopped by a signal, the remote command may still be running]",
    );
  });

  // ssh catches SIGTERM and exits with 255, as a remote command can too.
  test("a SIGTERM that stops the local ssh client is an error with exit 255, saying the remote command may still be running", async () => {
    const f = await start();
    await connect(f);
    const begun = join(f.dir, "begun");
    const running = run(f, `echo begun; touch ${begun}; sleep 5`);
    await expect.poll(() => existsSync(begun)).toBe(true);
    expect(spawnSync("/usr/bin/pkill", ["-TERM", "-f", "--", `${await controlSocket(f)}.*touch ${begun}`]).status).toBe(0);
    const result = await running;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`begun\n${EXIT_255}`);
    expect(textOf(await run(f, "echo again"))).toBe("again\n[exit 0]");
  });

  test("a command too long for the OS fails, saying that ssh did not start and nothing was run; the Connection stays usable", async () => {
    const f = await start();
    await connect(f);
    const result = await run(f, `: ${"x".repeat(3_000_000)}`);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("The local ssh client did not start: spawn E2BIG. Nothing was run on 'example-host-4'.");
    expect(textOf(await run(f, "echo again"))).toBe("again\n[exit 0]");
  });

  test("more than 2000 lines: the last 2000 reach the agent, with the truncation stated first", async () => {
    const f = await start();
    await connect(f);
    const text = textOf(await run(f, "seq 1 5000"));
    const lines = text.split("\n");
    expect(lines[0]).toBe("[Output truncated: showing the last 2000 lines (10000 bytes) of 5000 lines (23893 bytes)]");
    expect(lines[1]).toBe("3001");
    expect(lines.at(-2)).toBe("5000");
    expect(lines.at(-1)).toBe("[exit 0]");
  });

  test("more than 50 KB: the last 50 KB reach the agent", async () => {
    const f = await start();
    await connect(f);
    // 1000 lines of 101 bytes.
    const text = textOf(await run(f, "for i in $(seq 1 1000); do printf '%0100d\\n' $i; done"));
    const [notice, ...rest] = text.split("\n");
    expect(notice).toBe("[Output truncated: showing the last 507 lines (51200 bytes) of 1000 lines (101000 bytes)]");
    expect(Buffer.byteLength(rest.slice(0, -1).join("\n") + "\n")).toBe(51200);
    expect(rest.at(-2)).toBe(`${"0".repeat(96)}1000`);
  });

  test("more than 1 MB: only the last 1 MB is kept, and the result says so", async () => {
    const f = await start();
    await connect(f);
    const text = textOf(await run(f, "head -c 3000000 /dev/zero | tr '\\0' x; echo; seq 1 3"));
    expect(text.split("\n")[0]).toBe(
      "[Output truncated: showing the last 4 lines (51200 bytes); the MCP server kept only the last 1 MB of the output]",
    );
    expect(text.endsWith("\n1\n2\n3\n[exit 0]")).toBe(true);
  });
});

describe("tool list and arguments", () => {
  test("ssh_connect, ssh_connect_root, ssh_run and ssh_close are listed without readOnlyHint", async () => {
    const f = await start();
    const { tools } = await f.client.listTools();
    for (const name of ["ssh_connect", "ssh_connect_root", "ssh_run", "ssh_close"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.annotations?.readOnlyHint, name).toBeUndefined();
    }
  });

  test.each(["ssh_connect", "ssh_connect_root"])("a missing argument fails %s without connecting", async (tool) => {
    const f = await start();
    const result = await f.callTool(tool, { host: "example-host-4" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`Invalid arguments for ${tool}: Missing key at ["address"]`);
    await expectNoConnection(f);
  });

  test("ssh_connect and ssh_connect_root take the same arguments", async () => {
    const f = await start();
    const { tools } = await f.client.listTools();
    const schema = (name: string) => tools.find((t) => t.name === name)?.inputSchema;
    expect(schema("ssh_connect_root")).toEqual(schema("ssh_connect"));
    expect(schema("ssh_connect_root")?.required).toEqual(["host", "address"]);
  });

  test("an unknown argument fails the call", async () => {
    const f = await start();
    await connect(f);
    const result = await f.callTool("ssh_run", { host: "example-host-4", command: "true", sudo: true });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('Invalid arguments for ssh_run: Expected no excess property at ["sudo"]');
  });
});

/** A Host's own text that ssh_connect must never return, as a Host that received the password could print it. */
const HOST_SECRET = "Pw-Test-123";

describe("ssh_connect returns no text that can come from the Host", () => {
  let bannerSshd: TestSshd;
  beforeAll(async () => {
    // Lines a Host could send to pass for ssh's own messages, each with the secret in a part the allowlist checks.
    bannerSshd = await startSshd({
      banner: [
        "Welcome!",
        `The password is ${HOST_SECRET}`,
        `Permission denied (${HOST_SECRET}).`,
        `${HOST_SECRET}@127.0.0.1: Permission denied (publickey).`,
        `Bad owner or permissions on /${HOST_SECRET}`,
        "",
      ].join("\n"),
    });
  });
  afterAll(async () => {
    await bannerSshd.stop();
  });

  test("ssh does not print the Host's login banner", async () => {
    const f = await start({
      sshConfig: bannerSshd.hostBlock("example-host-4", { identityFile: bannerSshd.otherKey }),
    });
    const result = await f.callTool("ssh_connect", { host: "example-host-4", address: bannerSshd.address });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `Login to 'example-host-4' as '${bannerSshd.user}' failed: ${bannerSshd.user}@127.0.0.1: Permission denied (publickey).\n` +
        `'example-host-4' is key-only (its Host block in ${join(f.dir, "ssh_config")} sets IdentityFile): password login is off, and the key was refused. The Operator checks that the Host accepts that key for '${bannerSshd.user}'.`,
    );
    expect(textOf(result)).not.toContain(HOST_SECRET);
    expect(textOf(result)).not.toContain("Welcome");
    await expectNoConnection(f);
  });

  /**
   * An ssh config that makes every ssh call print `lines` on its stderr: a `Match exec` command's stderr reaches
   * ssh's whatever the LogLevel. It stands in for a Host that gets text there. The command fails, so nothing matches.
   */
  const printingConfig = async (lines: ReadonlyArray<string>) => {
    const dir = await mkdtemp("/tmp/sst-print.");
    const script = join(dir, "print.sh");
    await writeFile(script, `#!/bin/sh\ncat >&2 <<'END'\n${lines.join("\n")}\nEND\nexit 1\n`, { mode: 0o755 });
    return { dir, config: `Match exec ${script}\n  ServerAliveInterval 0\n` };
  };

  test("lines in an allowed shape are counted, not shown, when a name or path in them is not known", async () => {
    const printing = await printingConfig([
      `ssh: Could not resolve hostname ${HOST_SECRET.toLowerCase()}: Name or service not known`,
      `ssh: connect to host ${HOST_SECRET} port 22: Connection refused`,
      `Connection closed by ${HOST_SECRET} port 22`,
      `${HOST_SECRET}@127.0.0.1: Permission denied (publickey).`,
      `${sshd.user}@${HOST_SECRET}: Permission denied (publickey).`,
      `No ED25519 host key is known for ${HOST_SECRET} and you have requested strict checking.`,
      `Bad owner or permissions on /${HOST_SECRET}`,
      `Connection reset by ${HOST_SECRET} port 22`,
      // Known names and paths: the alias, the HostName from ssh -G, and a local file.
      "ssh: connect to host example-host-4 port 22: Connection refused",
      "ssh: connect to host 127.0.0.1 port 1: Connection refused",
      "Connection reset by 127.0.0.1 port 22",
      `Bad owner or permissions on ${sshd.clientKey}`,
    ]);
    try {
      const f = await start({ sshConfig: printing.config + sshd.hostBlock("example-host-4", { identityFile: sshd.otherKey }) });
      const result = await connect(f);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        `Login to 'example-host-4' as '${sshd.user}' failed: ssh: connect to host example-host-4 port 22: Connection refused\n` +
          "ssh: connect to host 127.0.0.1 port 1: Connection refused\n" +
          "Connection reset by 127.0.0.1 port 22\n" +
          `Bad owner or permissions on ${sshd.clientKey}\n` +
          `${sshd.user}@127.0.0.1: Permission denied (publickey).\n` +
          "(ssh printed 8 other lines, not shown: they can come from the Host. The Operator sees them with 'ssh example-host-4' by hand.)\n" +
          `'example-host-4' is key-only (its Host block in ${join(f.dir, "ssh_config")} sets IdentityFile): password login is off, and the key was refused. The Operator checks that the Host accepts that key for '${sshd.user}'.`,
      );
      expect(textOf(result).toLowerCase()).not.toContain(HOST_SECRET.toLowerCase());
      await expectNoConnection(f);
    } finally {
      await rm(printing.dir, { recursive: true, force: true });
    }
  });

  test("ssh's 'Connection to <host> port <port> timed out' is shown for a known host, and says the login timed out", async () => {
    const printing = await printingConfig([`Connection to ${HOST_SECRET} port 22 timed out`, "Connection to example-host-4 port 22 timed out"]);
    try {
      const f = await start({ sshConfig: printing.config + sshd.hostBlock("example-host-4", { identityFile: sshd.otherKey }) });
      const result = await connect(f);
      expect(textOf(result)).toBe(
        `Login to 'example-host-4' as '${sshd.user}' failed: timed out after 10 s.\n` +
          "Connection to example-host-4 port 22 timed out\n" +
          `${sshd.user}@127.0.0.1: Permission denied (publickey).\n` +
          "(ssh printed 1 other line, not shown: they can come from the Host. The Operator sees them with 'ssh example-host-4' by hand.)",
      );
      await expectNoConnection(f);
    } finally {
      await rm(printing.dir, { recursive: true, force: true });
    }
  });

  test("a jump host named in the ProxyJump counts as known", async () => {
    const printing = await printingConfig([
      "ssh: connect to host jump.invalid port 2222: Connection refused",
      "ssh: connect to host other.invalid port 2222: Connection refused",
    ]);
    try {
      const f = await start({ sshConfig: printing.config + sshd.hostBlock("example-host-4", { extra: "  ProxyJump jumper@jump.invalid:2222" }) });
      const result = await f.callTool("ssh_connect", { host: "example-host-4", address: sshd.address, via: "jumper@jump.invalid:2222" });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(
        new RegExp(`^Login to 'example-host-4' as '${sshd.user}' failed: ssh: connect to host jump\\.invalid port 2222: Connection refused\n`),
      );
      expect(textOf(result)).not.toContain("other.invalid");
      await expectNoConnection(f);
    } finally {
      await rm(printing.dir, { recursive: true, force: true });
    }
  });

  test("a Host that resets the connection: ssh's error line is shown", async () => {
    const reset = createServer((socket) => socket.resetAndDestroy());
    await new Promise<void>((resolve) => reset.listen(0, "127.0.0.1", resolve));
    const port = (reset.address() as AddressInfo).port;
    try {
      const f = await start({
        sshConfig: `Host example-host-4\n  HostName 127.0.0.1\n  Port ${port}\n  User ${sshd.user}\n  IdentityFile ${sshd.clientKey}\n  UserKnownHostsFile ${sshd.knownHosts}\n`,
      });
      const result = await f.callTool("ssh_connect", { host: "example-host-4", address: `127.0.0.1:${port}` });
      expect(result.isError).toBe(true);
      // Which line ssh prints depends on when the reset arrives: during the TCP connection (macOS's ssh, and Linux's
      // under load) or after it (Linux's ssh, usually).
      const duringConnect = `ssh: connect to host 127.0.0.1 port ${port}: Connection reset by peer`;
      const lines =
        process.platform === "darwin" ? [duringConnect] : ["kex_exchange_identification: read: Connection reset by peer", duringConnect];
      expect(lines.map((line) => `Login to 'example-host-4' as '${sshd.user}' failed: ${line}`)).toContain(textOf(result));
      await expectNoConnection(f);
    } finally {
      reset.close();
    }
  });
});

test("an 'id -u' whose local ssh client does not start fails ssh_connect, saying so and naming no signal", async () => {
  // An environment too long for the OS from the check of the new control socket on, until the clean-up checks it again.
  let checks = 0;
  const f = await start({
    fileSystem: failingFileSystem((method, p) => {
      if (method === "access" && basename(p).startsWith("ctl-")) vi.stubEnv("SST_TOO_LONG", ++checks === 1 ? "x".repeat(3_000_000) : undefined);
      return undefined;
    }),
  });
  const result = await connect(f).finally(() => vi.unstubAllEnvs());
  expect(result.isError).toBe(true);
  expect(textOf(result)).toBe(
    `Could not check whether the Login user '${sshd.user}' of 'example-host-4' is root: 'id -u' failed: the local ssh client did not start: spawn E2BIG. Closed the new Connection.`,
  );
  noMasterRuns(f);
  await expectNoConnection(f);
});

test("a new master whose 'ssh -O exit' does not start: the error stays the same, and one line goes to stderr", async () => {
  // An environment too long for the OS from the check of the new control socket on, the clean-up included.
  const f = await start({
    fileSystem: failingFileSystem((method, p) => {
      if (method === "access" && basename(p).startsWith("ctl-")) vi.stubEnv("SST_TOO_LONG", "x".repeat(3_000_000));
      return undefined;
    }),
  });
  try {
    const result = await connect(f).finally(() => vi.unstubAllEnvs());
    expect(textOf(result)).toMatch(/the local ssh client did not start: spawn E2BIG\. Closed the new Connection\.$/);
    const socket = /master of (\S+):/.exec(f.warnings.join("\n"))?.[1] ?? "";
    expect(dirname(socket)).toBe(f.socketDir);
    expect(basename(socket)).toMatch(/^ctl-/);
    expect(f.warnings).toEqual([`ssh-secrets-mcp: could not close the master of ${socket}: the local ssh client did not start: spawn E2BIG`]);
    await expectNoConnection(f);
  } finally {
    spawnSync("/usr/bin/pkill", ["-f", "--", f.controlDir]);
  }
});

test("a login whose local ssh client does not start fails, saying so and that nothing was opened", async () => {
  // An environment too long for the OS from the name of the new control socket on: after ssh -G, before the login.
  let connecting = false;
  const f = await start({
    secureRandom: Layer.succeed(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => {
        if (connecting) vi.stubEnv("SST_TOO_LONG", "x".repeat(3_000_000));
        return randomBytes(size);
      }),
    ),
  });
  connecting = true;
  const result = await connect(f).finally(() => vi.unstubAllEnvs());
  expect(result.isError).toBe(true);
  expect(textOf(result)).toBe(
    `Login to 'example-host-4' as '${sshd.user}' failed: the local ssh client did not start: spawn E2BIG. Nothing was opened.`,
  );
  await expectNoConnection(f);
});

test("a signal that stops the local ssh client during the login fails ssh_connect, saying so", async () => {
  // A Host that accepts the TCP connection and never answers.
  const sockets: Socket[] = [];
  const silent = createServer((socket) => sockets.push(socket));
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const address = silent.address();
  const port = typeof address === "object" ? address?.port : undefined;
  try {
    const f = await start({ sshConfig: `Host example-host-4\n  HostName 127.0.0.1\n  Port ${port}\n  User ${sshd.user}\n  IdentityFile ${sshd.clientKey}\n` });
    const connecting = f.callTool("ssh_connect", { host: "example-host-4", address: `127.0.0.1:${port}` });
    await expect.poll(() => sockets.length, { timeout: 5_000 }).toBe(1);
    expect(spawnSync("/usr/bin/pkill", ["-TERM", "-f", "--", f.controlDir]).status).toBe(0);
    const result = await connecting;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`Login to 'example-host-4' as '${sshd.user}' failed: the local ssh client was stopped by a signal.`);
    await expectNoConnection(f);
  } finally {
    for (const socket of sockets) socket.destroy();
    silent.close();
  }
});

describe("ssh_connect never returns what 'id -u' printed", () => {
  // The Host's `id` comes first on the session's PATH: one that prints text of its own, as a Host could.
  let fakeId: string;
  let idSshd: TestSshd;
  beforeAll(async () => {
    const bin = await mkdtemp("/tmp/sst-fakeid.");
    fakeId = join(bin, "id");
    idSshd = await startSshd({ setEnv: { PATH: `${bin}:/usr/bin:/bin` } });
  });
  afterAll(async () => {
    await idSshd.stop();
    await rm(dirname(fakeId), { recursive: true, force: true });
  });

  test.each([
    ["fails", `echo "${HOST_SECRET}"; echo "${HOST_SECRET}" >&2; exit 3`, "it exited with 3"],
    ["prints no user id", `/usr/bin/id "$@"; echo "${HOST_SECRET}"`, "it exited with 0 but printed no user id"],
  ])("%s: the error gives only its exit status", async (_case, script, status) => {
    await writeFile(fakeId, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    for (const tool of ["ssh_connect", "ssh_connect_root"]) {
      const f = await start({ sshConfig: idSshd.hostBlock("example-host-4") });
      const result = await f.callTool(tool, { host: "example-host-4", address: idSshd.address });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        `Could not check whether the Login user '${idSshd.user}' of 'example-host-4' is root: 'id -u' failed: ${status} (its output is never shown: it comes from the Host). Closed the new Connection.`,
      );
      await expectNoConnection(f);
      await f.close();
      fixture = undefined;
    }
  });
});
