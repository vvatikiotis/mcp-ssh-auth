import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { failingFileSystem } from "./failing-file-system.ts";
import { type Fixture, type FixtureOptions, startFixture, textOf } from "./fixture.ts";
import { startSshd, type TestSshd } from "./sshd.ts";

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

describe("Connection lifetime", () => {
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
});

describe("vanished Connection", () => {
  /** Kill the master on `socket` without letting it clean up: its socket file stays behind. */
  const killMaster = (socket: string) => {
    const pid = Number(/pid=(\d+)/.exec(spawnSync("/usr/bin/ssh", ["-F", "/dev/null", "-O", "check", "-o", `ControlPath=${socket}`, "x"], { encoding: "utf8" }).stderr)?.[1]);
    process.kill(pid, "SIGKILL");
  };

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
});

/** A Host's own text that ssh_connect must never return, as a Host that received the password could print it. */
const HOST_SECRET = "Pw-Test-123";

describe("ssh_connect returns no text that can come from the Host", () => {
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
          "(ssh printed 6 other lines, not shown: they can come from the Host. The Operator sees them with 'ssh example-host-4' by hand.)\n" +
          `'example-host-4' is key-only (its Host block in ${join(f.dir, "ssh_config")} sets IdentityFile): password login is off, and the key was refused. The Operator checks that the Host accepts that key for '${sshd.user}'.`,
      );
      expect(textOf(result).toLowerCase()).not.toContain(HOST_SECRET.toLowerCase());
      await expectNoConnection(f);
    } finally {
      await rm(printing.dir, { recursive: true, force: true });
    }
  });
});
