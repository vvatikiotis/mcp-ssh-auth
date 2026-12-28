/**
 * The refusals of ssh_put and ssh_get that come before the Host is reached, as the Login user. The local test sshd
 * stands in for the Host: its sessions get their own HOME and TMPDIR. ssh_put on the Host is in transfer-put.test.ts,
 * and ssh_get on the Host in transfer-get.test.ts.
 */
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { type Fixture, type FixtureOptions, runsAsRoot, startFixture, textOf } from "./fixture.ts";
import { startSshd, type TestSshd } from "./sshd.ts";

let sshd: TestSshd;
/** The Host's files: its HOME, its TMPDIR, and the folders the tests write to. */
let hostDir: string;
let hostHome: string;
let hostTmp: string;
let remote: string;

beforeAll(async () => {
  hostDir = await realpath(await mkdtemp("/tmp/sst-host.")); // /private/tmp on macOS
  hostHome = join(hostDir, "home");
  hostTmp = join(hostDir, "tmp");
  await mkdir(hostHome);
  await mkdir(hostTmp);
  sshd = await startSshd({ setEnv: { HOME: hostHome, PATH: "/usr/bin:/bin", TMPDIR: hostTmp } });
});
afterAll(async () => {
  await sshd?.stop();
  await rm(hostDir, { recursive: true, force: true });
});

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
  for (const name of await readdir(hostTmp)) await rm(join(hostTmp, name), { recursive: true, force: true });
  if (remote) await rm(remote, { recursive: true, force: true });
});

/** An MCP server with an open Connection to `example-host-4`, and a fresh, empty remote folder. */
const connected = async (options: Partial<FixtureOptions> = {}) => {
  remote = await mkdtemp(join(hostDir, "files-"));
  fixture = await startFixture({
    config: "hosts:\n  example-host-4: { sudo: false }\n",
    sshConfig: sshd.hostBlock("example-host-4"),
    ...options,
  });
  const result = await fixture.callTool("ssh_connect", { host: "example-host-4", address: sshd.address });
  expect(textOf(result)).toMatch(/^Connected/);
  return fixture;
};

describe("ssh_put refuses local files that are not regular files", () => {
  test.skipIf(runsAsRoot)("a local file that cannot be checked, naming it and the error code, without uploading", async () => {
    const f = await connected();
    const locked = join(f.workDir, "locked");
    await mkdir(locked);
    await writeFile(join(locked, "a"), "local\n");
    // No search permission: the file exists, but it cannot be checked.
    await chmod(locked, 0o000);
    let result;
    try {
      result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "locked/a", remote_path: join(remote, "a") });
    } finally {
      await chmod(locked, 0o700);
    }
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`The local file ${join(locked, "a")} cannot be checked: EACCES. Nothing was uploaded.`);
    expect(existsSync(join(remote, "a"))).toBe(false);
  });
});

/** Each tool, called with a local path; the remote side is valid, so only the local path can be refused. */
const transferWith = async (f: Fixture, tool: "ssh_put" | "ssh_get", localPath: string) => {
  const remoteFile = join(remote, "remote.txt");
  await writeFile(remoteFile, "remote\n");
  return tool === "ssh_put"
    ? f.callTool("ssh_put", { host: "example-host-4", local_path: localPath, remote_path: join(remote, "uploaded") })
    : f.callTool("ssh_get", { host: "example-host-4", remote_path: remoteFile, local_path: localPath });
};

describe.each(["ssh_put", "ssh_get"] as const)("%s local path rules", (tool) => {
  /** Creates the file for ssh_put to read; ssh_get gets a path with no file yet. */
  const prepare = async (file: string) => {
    if (tool === "ssh_put") await writeFile(file, "local\n");
  };

  test.skipIf(runsAsRoot)("a local folder that exists but cannot be resolved, naming it and the error code", async () => {
    const f = await connected();
    const locked = join(f.workDir, "locked");
    await mkdir(join(locked, "sub"), { recursive: true });
    await prepare(join(locked, "sub", "file"));
    await chmod(locked, 0o000);
    let result;
    try {
      result = await transferWith(f, tool, "locked/sub/file");
    } finally {
      await chmod(locked, 0o700);
    }
    expect(textOf(result)).toBe(`The local folder ${join(locked, "sub")} cannot be resolved: EACCES.`);
  });

  test("a working directory that cannot be resolved fails every transfer, naming it and the error code", async () => {
    const f = await connected();
    await prepare(join(f.workDir, "file"));
    await rm(f.workDir, { recursive: true });
    const result = await transferWith(f, tool, "file");
    expect(textOf(result)).toBe(`The working directory ${f.workDir} cannot be resolved: ENOENT.`);
  });

  test("a folder that file transfers never touch, which exists but cannot be resolved, refuses the transfer", async () => {
    const f = await connected();
    await prepare(join(f.workDir, "file"));
    // A link to itself: resolving it loops.
    await symlink(".ssh", join(f.home, ".ssh"));
    const result = await transferWith(f, tool, "file");
    expect(textOf(result)).toBe(`REFUSED: local path 'file': ${join(f.home, ".ssh")}, which file transfers never touch, cannot be resolved: ELOOP.`);
  });
});

describe("ssh_get", () => {
  test.skipIf(runsAsRoot)("a local file that cannot be checked fails the call before downloading, naming the file and the error code", async () => {
    const f = await connected();
    await writeFile(join(remote, "a"), "x");
    // No search permission: whether the local file exists cannot be checked.
    const locked = join(f.workDir, "locked");
    await mkdir(locked, { mode: 0o000 });
    let result;
    try {
      result = await f.callTool("ssh_get", { host: "example-host-4", remote_path: join(remote, "a"), local_path: "locked/a" });
    } finally {
      await chmod(locked, 0o700);
    }
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`The local file ${join(locked, "a")} cannot be checked: EACCES. Nothing was downloaded.`);
    expect(await readdir(locked)).toEqual([]);
  });

  test("does not create a missing local folder", async () => {
    const f = await connected();
    await writeFile(join(remote, "a"), "x");
    const result = await f.callTool("ssh_get", { host: "example-host-4", remote_path: join(remote, "a"), local_path: "missing/a" });
    expect(textOf(result)).toBe(
      `The local folder ${join(f.workDir, "missing")} does not exist. File transfers do not create local folders: create it first.`,
    );
    expect(existsSync(join(f.workDir, "missing"))).toBe(false);
  });
});

test.each([
  ["ssh_put", (): string => `${join(remote, "uploaded")} was not changed.`],
  ["ssh_get", (): string => "The local file was not changed."],
] as const)("%s, when the local ssh client cannot start, says that nothing was run and that the file was not changed", async (tool, unchanged) => {
  const f = await connected();
  if (tool === "ssh_put") await writeFile(join(f.workDir, "file"), "local\n");
  // ssh inherits the environment of the MCP server: one this large is too long for the operating system.
  vi.stubEnv("SST_TOO_LONG", "x".repeat(4_000_000));
  let result;
  try {
    result = await transferWith(f, tool, "file");
  } finally {
    vi.unstubAllEnvs();
  }
  expect(result.isError).toBe(true);
  expect(textOf(result)).toBe(`The local ssh client did not start: spawn E2BIG. Nothing was run on 'example-host-4'. ${unchanged()}`);
  expect(existsSync(join(remote, "uploaded"))).toBe(false);
  expect(existsSync(join(f.workDir, "file"))).toBe(tool === "ssh_put");
});
