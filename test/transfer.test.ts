/**
 * The refusals of ssh_put and ssh_get that come before the Host is reached, as the Login user. The local test sshd
 * stands in for the Host: its sessions get their own HOME and TMPDIR. ssh_put on the Host is in transfer-put.test.ts,
 * and ssh_get on the Host in transfer-get.test.ts.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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

describe("ssh_put refuses a remote path", () => {
  test("a relative remote path, without touching the Host", async () => {
    const f = await connected();
    await writeFile(join(f.workDir, "a"), "new\n");
    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "a", remote_path: "etc/a" });
    expect(textOf(result)).toBe("The remote path 'etc/a' must be absolute.");
  });
});

describe("ssh_put refuses local files that are not regular files", () => {
  test("a local directory, suggesting ssh_run with tar", async () => {
    const f = await connected();
    await mkdir(join(f.workDir, "dir"));
    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "dir", remote_path: join(remote, "a") });
    expect(textOf(result)).toBe(
      `${join(f.workDir, "dir")} is a directory. File transfers copy single files only: pack a folder into an archive with ssh_run and tar.`,
    );
  });

  test("a local symlink, even to a file inside the working directory", async () => {
    const f = await connected();
    await writeFile(join(f.workDir, "real"), "x");
    await symlink(join(f.workDir, "real"), join(f.workDir, "link"));
    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "link", remote_path: join(remote, "a") });
    expect(textOf(result)).toBe(
      `REFUSED: ${join(f.workDir, "link")} is a symlink; file transfers do not follow it. Give the real path.`,
    );
    expect(await readdir(remote)).toEqual([]);
  });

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

  test("a local FIFO", async () => {
    const f = await connected();
    execFileSync("mkfifo", [join(f.workDir, "fifo")]);
    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "fifo", remote_path: join(remote, "a") });
    expect(textOf(result)).toBe(`REFUSED: ${join(f.workDir, "fifo")} is not a regular file (a FIFO, device or socket).`);
  });

  test("a file over 100 MB, before anything reaches the Host", async () => {
    const f = await connected();
    const big = join(f.workDir, "big");
    await writeFile(big, "");
    await truncate(big, 100 * 1024 * 1024 + 1);
    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "big", remote_path: join(remote, "big") });
    expect(textOf(result)).toBe(
      `${big} is 104857601 bytes, over the 100 MB limit of ssh_put. Split or compress it and upload the parts.`,
    );
    expect(await readdir(remote)).toEqual([]);
  });
});

describe("ssh_put and hard links", () => {
  test("refuses a local file with a second hard link outside the working directory", async () => {
    const f = await connected();
    const key = join(f.dir, "home", ".ssh", "id_ed25519");
    await mkdir(dirname(key), { recursive: true });
    await writeFile(key, "private key\n");
    await link(key, join(f.workDir, "notes.txt"));

    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "notes.txt", remote_path: join(remote, "notes.txt") });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `REFUSED: ${join(f.workDir, "notes.txt")} has 2 hard links; one of them may be inside a folder that file transfers never touch. ` +
        "Copy it to a new file first if you mean to upload it.",
    );
    expect(await readdir(remote)).toEqual([]);
    expect(await readdir(hostTmp)).toEqual([]);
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

  test("a path that leaves the working directory", async () => {
    const f = await connected();
    await prepare(join(f.dir, "outside"));
    const result = await transferWith(f, tool, "../outside");
    expect(textOf(result)).toBe(
      `REFUSED: local path '../outside': it resolves to ${join(f.dir, "outside")}, outside the working directory ${f.workDir}.`,
    );
    expect(existsSync(join(remote, "uploaded"))).toBe(false);
  });

  test("a path through a symlinked folder that points outside the working directory", async () => {
    const f = await connected();
    await mkdir(join(f.dir, "elsewhere"));
    await prepare(join(f.dir, "elsewhere", "file"));
    await symlink(join(f.dir, "elsewhere"), join(f.workDir, "linked"));
    const result = await transferWith(f, tool, "linked/file");
    expect(textOf(result)).toBe(
      `REFUSED: local path 'linked/file': it resolves to ${join(f.dir, "elsewhere", "file")}, outside the working directory ${f.workDir}.`,
    );
  });

  test.each([".claude", ".pi", ".Claude"])("a path through a %s folder", async (folder) => {
    const f = await connected();
    await mkdir(join(f.workDir, folder));
    await prepare(join(f.workDir, folder, "settings.json"));
    const result = await transferWith(f, tool, `${folder}/settings.json`);
    expect(textOf(result)).toBe(
      `REFUSED: local path '${folder}/settings.json': ${join(f.workDir, folder, "settings.json")} goes through a ${folder} folder; a file there could change the harness's approvals or add an MCP server.`,
    );
  });

  test("a file named .mcp.json", async () => {
    const f = await connected();
    await prepare(join(f.workDir, ".mcp.json"));
    const result = await transferWith(f, tool, ".mcp.json");
    expect(textOf(result)).toBe(
      `REFUSED: local path '.mcp.json': ${join(f.workDir, ".mcp.json")} is a .mcp.json file; it could add an MCP server to the harness.`,
    );
  });

  test("a symlinked folder that leads into a .claude folder", async () => {
    const f = await connected();
    await mkdir(join(f.workDir, ".claude"));
    await prepare(join(f.workDir, ".claude", "settings.json"));
    await symlink(join(f.workDir, ".claude"), join(f.workDir, "innocent"));
    const result = await transferWith(f, tool, "innocent/settings.json");
    expect(textOf(result)).toBe(
      `REFUSED: local path 'innocent/settings.json': ${join(f.workDir, ".claude", "settings.json")} goes through a .claude folder; a file there could change the harness's approvals or add an MCP server.`,
    );
  });

  // The working directory is the fixture's folder, so the home folder, the pass store, the control socket folder
  // and the config folder are all inside it.
  const wide = { workDir: (dir: string) => dir };

  test("~/.claude.json", async () => {
    const f = await connected(wide);
    await prepare(join(f.home, ".claude.json"));
    const result = await transferWith(f, tool, "home/.claude.json");
    expect(textOf(result)).toBe(
      `REFUSED: local path 'home/.claude.json': ${join(f.home, ".claude.json")} is ~/.claude.json; it could change the harness's approvals or add an MCP server.`,
    );
  });

  test.each([
    ["~/.ssh", (f: Fixture) => join(f.home, ".ssh")],
    ["~/.gnupg", (f: Fixture) => join(f.home, ".gnupg")],
    ["~/.config/ssh-secrets-mcp", (f: Fixture) => join(f.home, ".config", "ssh-secrets-mcp")],
    ["the pass store", (f: Fixture) => join(f.dir, "password-store")],
    ["the control socket folder", (f: Fixture) => f.controlDir],
    ["the config file's folder", (f: Fixture) => join(f.dir, "config")],
  ])("a path inside %s", async (_name, folderOf) => {
    const f = await connected(wide);
    const folder = folderOf(f);
    await mkdir(folder, { recursive: true });
    await prepare(join(folder, "file"));
    const result = await transferWith(f, tool, join(folder, "file").slice(f.dir.length + 1));
    expect(textOf(result)).toBe(
      `REFUSED: local path '${join(folder, "file").slice(f.dir.length + 1)}': ${join(folder, "file")} is inside ${folder}, which file transfers never touch.`,
    );
  });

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

  test("the folders of pass_path and gpg_path", async () => {
    const f = await connected({
      ...wide,
      // The config file needs absolute paths, known only once the fixture's folder exists.
      beforeStart: async ({ controlDir }) => {
        const dir = dirname(controlDir);
        await mkdir(join(dir, "passbin"));
        await mkdir(join(dir, "gpgbin"));
        await writeFile(join(dir, "passbin", "pass"), "#!/bin/sh\n", { mode: 0o755 });
        await writeFile(join(dir, "gpgbin", "gpg"), "#!/bin/sh\n", { mode: 0o755 });
        await writeFile(
          join(dir, "config", "config.yaml"),
          `hosts:\n  example-host-4: { sudo: false }\npass_path: ${join(dir, "passbin", "pass")}\ngpg_path: ${join(dir, "gpgbin", "gpg")}\n`,
        );
      },
    });
    for (const name of ["passbin", "gpgbin"]) {
      await prepare(join(f.dir, name, "file"));
      const result = await transferWith(f, tool, `${name}/file`);
      expect(textOf(result)).toBe(
        `REFUSED: local path '${name}/file': ${join(f.dir, name, "file")} is inside ${join(f.dir, name)}, which file transfers never touch.`,
      );
    }
  });
});

describe("ssh_get", () => {
  test("refuses a local symlink or directory in the way, even with overwrite: true", async () => {
    const f = await connected();
    await writeFile(join(remote, "a"), "x");
    await writeFile(join(f.workDir, "real"), "keep\n");
    await symlink(join(f.workDir, "real"), join(f.workDir, "link"));
    await mkdir(join(f.workDir, "dir"));
    const viaLink = await f.callTool("ssh_get", { host: "example-host-4", remote_path: join(remote, "a"), local_path: "link", overwrite: true });
    expect(textOf(viaLink)).toBe(`REFUSED: ${join(f.workDir, "link")} is a symlink; file transfers do not follow it. Give the real path.`);
    const intoDir = await f.callTool("ssh_get", { host: "example-host-4", remote_path: join(remote, "a"), local_path: "dir", overwrite: true });
    expect(textOf(intoDir)).toMatch(/is a directory\. File transfers copy single files only/);
    expect(await readFile(join(f.workDir, "real"), "utf8")).toBe("keep\n");
  });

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

  test("a relative remote path, without touching the Host", async () => {
    const f = await connected();
    const result = await f.callTool("ssh_get", { host: "example-host-4", remote_path: "var/log/x", local_path: "x" });
    expect(textOf(result)).toBe("The remote path 'var/log/x' must be absolute.");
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

describe.each(["ssh_put", "ssh_get"] as const)("%s without an open Connection", (tool) => {
  test("fails and tells the agent to call ssh_connect first", async () => {
    remote = await mkdtemp(join(hostDir, "files-"));
    fixture = await startFixture({ config: "hosts:\n  example-host-4: { sudo: false }\n", sshConfig: sshd.hostBlock("example-host-4") });
    if (tool === "ssh_put") await writeFile(join(fixture.workDir, "file"), "x");
    const result = await transferWith(fixture, tool, "file");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "No Connection to 'example-host-4' is open. Call ssh_connect (or ssh_connect_root for a root Login user) first.",
    );
  });
});
