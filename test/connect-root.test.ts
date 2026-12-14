/**
 * ssh_connect_root: a Connection with a root Login user (named `root`, or with user id 0) has its own tool, so
 * the Operator approves it as such. Root Login users are on the Docker sshd (`root`, and `toor` with user id 0);
 * the local test sshd lets in only the current, non-root user.
 */
import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { type DockerSshd, dockerImageAvailable, startDockerSshd } from "./docker-sshd.ts";
import { type Fixture, startFixture, textOf } from "./fixture.ts";
import { startSshd, type TestSshd } from "./sshd.ts";

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

/** Nothing was left connected: no master socket in the control socket folder, and ssh_hosts shows none open. */
const expectNoConnection = async (f: Fixture) => {
  expect(await readdir(f.controlDir)).toEqual([]);
  const hosts = JSON.parse(textOf(await f.callTool("ssh_hosts"))) as Array<{ connection_open: boolean }>;
  expect(hosts.every((h) => !h.connection_open)).toBe(true);
};

/** No ssh process of this MCP server is left running (a master would hold its control socket folder in its arguments). */
const expectNoSshProcess = (f: Fixture) => {
  expect(spawnSync("pgrep", ["-f", f.controlDir], { encoding: "utf8" }).stdout).toBe("");
};

describe.skipIf(!dockerImageAvailable())("root Login users (Docker sshd)", () => {
  let sshd: DockerSshd;
  beforeAll(async () => {
    sshd = await startDockerSshd();
  }, 60_000);
  afterAll(async () => {
    await sshd?.stop();
  });

  /** One Host per user, each key-only with the test key. */
  const start = async () => {
    const block = (alias: string, user: string) =>
      sshd.hostBlock(alias, user, `  IdentityFile ${sshd.clientKey}\n  IdentitiesOnly yes`);
    fixture = await startFixture({
      config: "hosts:\n  droot: { sudo: false }\n  dtoor: { sudo: false }\n  dkey: { sudo: false }\n",
      sshConfig: block("droot", "root") + block("dtoor", "toor") + block("dkey", "keyuser"),
    });
    return fixture;
  };

  test("ssh_connect_root opens a Connection as a Login user named root", async () => {
    const f = await start();
    const connected = await f.callTool("ssh_connect_root", { host: "droot", address: sshd.address });
    expect(connected.isError).toBeFalsy();
    expect(textOf(connected)).toBe(`Connected to 'droot' as root (address ${sshd.address}; login: key-only).`);
    expect(textOf(await f.callTool("ssh_run", { host: "droot", command: "id -u" }))).toBe("0\n[exit 0]");
  });

  test("ssh_connect with a user id 0 Login user not named root closes the new Connection and points to ssh_connect_root", async () => {
    const f = await start();
    const result = await f.callTool("ssh_connect", { host: "dtoor", address: sshd.address });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "'dtoor' logs in as 'toor', whose user id is 0 (root). Closed the new Connection: use ssh_connect_root for a root Login user.",
    );
    await expectNoConnection(f);
    expectNoSshProcess(f);
    const ran = await f.callTool("ssh_run", { host: "dtoor", command: "id -u" });
    expect(ran.isError).toBe(true);
    expect(textOf(ran)).toMatch(/^No Connection to 'dtoor' is open\./);
  });

  test("no other call can use the uid 0 Connection while ssh_connect is still checking it", async () => {
    const f = await start();
    let done = false;
    const connecting = f.callTool("ssh_connect", { host: "dtoor", address: sshd.address }).finally(() => {
      done = true;
    });
    const runs: Array<Awaited<ReturnType<Fixture["callTool"]>>> = [];
    while (!done) {
      runs.push(await f.callTool("ssh_run", { host: "dtoor", command: "id -u" }));
      // A refused ssh_run settles without I/O: yield to the timers so ssh_connect's processes make progress.
      await new Promise((r) => setTimeout(r, 5));
    }
    expect((await connecting).isError).toBe(true);
    expect(runs.length).toBeGreaterThan(0);
    for (const ran of runs) expect(textOf(ran)).toMatch(/^No Connection to 'dtoor' is open\./);
    await expectNoConnection(f);
  });

  test("ssh_connect_root opens a Connection as a user id 0 Login user not named root", async () => {
    const f = await start();
    const connected = await f.callTool("ssh_connect_root", { host: "dtoor", address: sshd.address });
    expect(connected.isError).toBeFalsy();
    expect(textOf(connected)).toBe(`Connected to 'dtoor' as toor (address ${sshd.address}; login: key-only).`);
    expect(textOf(await f.callTool("ssh_run", { host: "dtoor", command: "id -u" }))).toBe("0\n[exit 0]");
  });

  test("ssh_connect_root with a Login user that is not root closes the new Connection and points to ssh_connect", async () => {
    const f = await start();
    const result = await f.callTool("ssh_connect_root", { host: "dkey", address: sshd.address });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "'dkey' logs in as 'keyuser', whose user id is 1001, not root. Closed the new Connection: use ssh_connect for a Login user that is not root.",
    );
    await expectNoConnection(f);
    expectNoSshProcess(f);
  });
});

describe("local test sshd (a Login user that is not root)", () => {
  let sshd: TestSshd;
  beforeAll(async () => {
    sshd = await startSshd();
  });
  afterAll(async () => {
    await sshd.stop();
  });

  const start = async (sshConfig?: string) => {
    fixture = await startFixture({ config: "hosts:\n  vm1: { sudo: false }\n", sshConfig: sshConfig ?? sshd.hostBlock("vm1") });
    return fixture;
  };

  test("ssh_connect_root closes the new Connection and points to ssh_connect", async () => {
    const f = await start();
    const uid = process.getuid?.();
    const result = await f.callTool("ssh_connect_root", { host: "vm1", address: sshd.address });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `'vm1' logs in as '${sshd.user}', whose user id is ${uid}, not root. Closed the new Connection: use ssh_connect for a Login user that is not root.`,
    );
    await expectNoConnection(f);
    expectNoSshProcess(f);
  });
});
