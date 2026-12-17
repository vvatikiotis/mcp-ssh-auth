/**
 * ssh_put and ssh_get as the Login user. The local test sshd stands in for the Host: its sessions get their own
 * HOME (so backups never reach the real home folder) and a PATH that starts with a folder of fake programs, which a
 * test can switch to slow mode to make a transfer time out.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, link, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { failingFileSystem } from "./failing-file-system.ts";
import { type Fixture, type FixtureOptions, runsAsRoot, startFixture, testClock, textOf } from "./fixture.ts";
import { startSshd, type TestSshd } from "./sshd.ts";

let sshd: TestSshd;
/** The Host's files: its HOME, a folder of fake programs, and a folder the tests write to. */
let hostDir: string;
let hostHome: string;
let fakeBin: string;
/** The Host's TMPDIR, where ssh_put keeps its private folder. */
let hostTmp: string;
let remote: string;

/**
 * While this file exists, a fake program sleeps before running the real one when a line names it alone, or names it
 * with the file on its stdin (`sha256sum /path`).
 */
const slowFlag = () => join(fakeBin, "slow");

/**
 * While this file exists, a fake program fails once for each line that names it with the file its stdout goes to
 * (`cat >/path`), deleting that line.
 */
const failFlag = () => join(fakeBin, "fail");

/** While this file exists, the fake `rm` fails for every path that starts with the file's first line. */
const rmFailsFlag = () => join(fakeBin, "rm-fails");

/** While this file exists, the fake `stat` fails for each path it names, one per line. */
const statFailsFlag = () => join(fakeBin, "stat-fails");

/** While this file exists, the fake `stat` exits 0 for the path on its first line, printing the rest of the file. */
const statPrintsFlag = () => join(fakeBin, "stat-prints");

beforeAll(async () => {
  hostDir = await realpath(await mkdtemp("/tmp/sst-host.")); // /private/tmp on macOS
  group = execFileSync("ls", ["-ld", hostDir], { encoding: "utf8" }).trim().split(/\s+/)[3]!;
  hostHome = join(hostDir, "home");
  fakeBin = join(hostDir, "bin");
  hostTmp = join(hostDir, "tmp");
  await mkdir(hostHome);
  await mkdir(fakeBin);
  await mkdir(hostTmp);
  // sha256sum and cat sleep while the flag file names them, so a test can stop a transfer half way.
  for (const name of ["sha256sum", "cat"]) {
    // Where the real tool is: /usr/bin/cat and /usr/bin/sha256sum on Linux, /bin/cat and /sbin/sha256sum on macOS.
    const real = execFileSync("/bin/sh", ["-c", `command -v ${name}`], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    }).trim();
    await writeFile(
      join(fakeBin, name),
      [
        "#!/bin/sh",
        `if [ -f ${slowFlag()} ]; then`,
        // The file on its stdin: /proc on Linux, lsof on macOS, which has no /proc.
        "  in=$(readlink /proc/$$/fd/0 2>/dev/null || /usr/sbin/lsof -a -p $$ -d 0 -Fn 2>/dev/null | sed -n 's/^n//p')",
        `  if grep -qxF "${name}" ${slowFlag()} || grep -qxF "${name} $in" ${slowFlag()}; then sleep 10; fi`,
        "fi",
        `if [ -f ${failFlag()} ]; then`,
        "  out=$(readlink /proc/$$/fd/1 2>/dev/null || /usr/sbin/lsof -a -p $$ -d 1 -Fn 2>/dev/null | sed -n 's/^n//p')",
        `  if grep -qxF "${name} >$out" ${failFlag()}; then`,
        `    awk -v l="${name} >$out" '!done && $0 == l { done = 1; next } { print }' ${failFlag()} > ${failFlag()}.left`,
        `    mv ${failFlag()}.left ${failFlag()}; exit 1`,
        "  fi",
        "fi",
        `exec ${real} "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
  }
  // rm fails for the paths the flag file names, giving a reason on stderr as a real rm does. While the slow flag file
  // names `rm temporary`, rm sleeps after it deleted a temporary backup.
  const realRm = execFileSync("/bin/sh", ["-c", "command -v rm"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } }).trim();
  await writeFile(
    join(fakeBin, "rm"),
    [
      "#!/bin/sh",
      `if [ -f ${rmFailsFlag()} ]; then`,
      `  IFS= read -r prefix < ${rmFailsFlag()}`,
      `  for a; do case $a in "$prefix"*) echo "rm: cannot remove '$a': Permission denied" >&2; exit 1;; esac; done`,
      "fi",
      `if [ -f ${slowFlag()} ] && grep -qxF "rm temporary" ${slowFlag()}; then`,
      `  case "$*" in *-temporary-*) ${realRm} "$@"; s=$?; sleep 10; exit $s;; esac`,
      "fi",
      `exec ${realRm} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  // stat fails for a path the flag file names, giving a reason on stderr as a real stat does. Only in the form this
  // machine's stat accepts (-c for GNU, -f for BSD): the other form runs the real stat, as it would on a real Host.
  // While the slow flag file names `stat`, every stat sleeps first.
  const realStat = execFileSync("/bin/sh", ["-c", "command -v stat"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } }).trim();
  const statForm = spawnSync(realStat, ["-c", "%U", "--", "/"]).status === 0 ? "-c" : "-f";
  await writeFile(
    join(fakeBin, "stat"),
    [
      "#!/bin/sh",
      `if [ -f ${slowFlag()} ] && grep -qxF stat ${slowFlag()}; then sleep 10; fi`,
      "for a; do last=$a; done",
      `if [ "$1" = ${statForm} ] && [ -f ${statFailsFlag()} ] && grep -qxF -- "$last" ${statFailsFlag()}; then`,
      `  echo "stat: cannot stat '$last': Permission denied" >&2; exit 1`,
      "fi",
      `if [ "$1" = ${statForm} ] && [ -f ${statPrintsFlag()} ] && [ "$(head -n 1 ${statPrintsFlag()})" = "$last" ]; then`,
      `  tail -n +2 ${statPrintsFlag()}; exit 0`,
      "fi",
      `exec ${realStat} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  sshd = await startSshd({ setEnv: { HOME: hostHome, PATH: `${fakeBin}:/usr/bin:/bin`, TMPDIR: hostTmp } });
});
afterAll(async () => {
  await sshd?.stop();
  await rm(hostDir, { recursive: true, force: true });
});

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
  await rm(slowFlag(), { force: true });
  await rm(failFlag(), { force: true });
  await rm(rmFailsFlag(), { force: true });
  await rm(statFailsFlag(), { force: true });
  await rm(statPrintsFlag(), { force: true });
  await rm(join(hostHome, ".ssh-secrets-mcp-backups"), { recursive: true, force: true });
  for (const name of await readdir(hostTmp)) await rm(join(hostTmp, name), { recursive: true, force: true });
  if (remote) await rm(remote, { recursive: true, force: true });
});

/**
 * The group of files the local test sshd's Login user creates under hostDir: the user's primary group on Linux, the
 * folder's group on macOS (wheel, from /tmp). hostDir's own group is that group on both.
 */
let group: string;

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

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

describe("ssh_put", () => {
  test("uploads a new file with mode 0644, showing paths, size, SHA-256 and the owner, group and mode the Host reports, but not the contents", async () => {
    const f = await connected();
    await writeFile(join(f.workDir, "app.conf"), "secret-looking contents\n");
    const target = join(remote, "app.conf");

    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe(
      `Uploaded ${join(f.workDir, "app.conf")} to example-host-4:${target} as ${sshd.user}.\n` +
        `Size: 24 bytes. SHA-256: ${sha256("secret-looking contents\n")} (checked on the Host).\n` +
        `New file: owner ${sshd.user}, group ${group}, mode 0644.`,
    );
    expect(await readFile(target, "utf8")).toBe("secret-looking contents\n");
    expect((await stat(target)).mode & 0o7777).toBe(0o644);
  });

  test("a new file whose owner, group and mode cannot be read is removed, and the call fails with the reason stat gave, naming none", async () => {
    const f = await connected();
    await writeFile(join(f.workDir, "app.conf"), "new\n");
    const target = join(remote, "app.conf");
    await writeFile(statFailsFlag(), `${target}\n`);

    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target, mode: "0600" });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `ssh_put to example-host-4:${target} failed: stat: cannot stat '${target}': Permission denied\n` +
        `Cannot read the owner, group and mode of ${target}; removed the new file.`,
    );
    expect(await readdir(remote)).toEqual([]);
  });

  test.each([
    ["nothing", ""],
    ["a mode that is not octal digits", "someone staff rw-r--r--\n"],
  ])("a new file is removed, and the call fails, when stat on the Host succeeds but prints %s", async (_, printed) => {
    const f = await connected();
    await writeFile(join(f.workDir, "app.conf"), "new\n");
    const target = join(remote, "app.conf");
    await writeFile(statPrintsFlag(), `${target}\n${printed}`);

    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`ssh_put to example-host-4:${target} failed: Cannot read the owner, group and mode of ${target}; removed the new file.`);
    expect(await readdir(remote)).toEqual([]);
  });

  test("names an owner that looks like a file pattern as it is, not as the paths it matches on the Host", async () => {
    const f = await connected();
    await writeFile(join(f.workDir, "app.conf"), "new\n");
    const target = join(remote, "app.conf");
    await writeFile(statPrintsFlag(), `${target}\n/* staff 644\n`);

    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

    expect(textOf(result)).toMatch(/\nNew file: owner \/\*, group staff, mode 0644\.$/);
  });

  test("fails without writing when the Host's stat takes neither the GNU nor the BSD form", async () => {
    const f = await connected();
    await writeFile(join(f.workDir, "app.conf"), "new\n");
    const target = join(remote, "app.conf");
    await writeFile(statFailsFlag(), "/\n");

    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `ssh_put to example-host-4:${target} failed: Cannot read the owner, group and mode of files on the Host: its stat takes neither -c (GNU) nor -f (BSD). ${target} was not changed.`,
    );
    expect(await readdir(remote)).toEqual([]);
  });
});

/** The only backup folder the Host has: `~/.ssh-secrets-mcp-backups/<the time the Connection opened>/`, and that time. */
const onlyBackup = async () => {
  const root = join(hostHome, ".ssh-secrets-mcp-backups");
  const stamps = await readdir(root);
  expect(stamps).toHaveLength(1);
  return { stamp: stamps[0]!, dir: join(root, stamps[0]!) };
};

describe("ssh_put over an existing file", () => {
  test("backs it up, overwrites it in place keeping inode and mode, and checks the SHA-256", async () => {
    const f = await connected();
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    await chmod(target, 0o640);
    const before = await stat(target);
    await writeFile(join(f.workDir, "app.conf"), "new contents\n");

    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

    expect(result.isError).toBeFalsy();
    const { stamp, dir } = await onlyBackup();
    expect(stamp).toMatch(/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/);
    const backup = join(dir, target);
    expect(textOf(result)).toBe(
      `Uploaded ${join(f.workDir, "app.conf")} to example-host-4:${target} as ${sshd.user}.\n` +
        `Size: 13 bytes. SHA-256: ${sha256("new contents\n")} (checked on the Host).\n` +
        `Backup of the old file: ${backup}. The file kept its owner ${sshd.user}, group ${group}, mode 0640.`,
    );
    const after = await stat(target);
    expect(await readFile(target, "utf8")).toBe("new contents\n");
    expect(after.ino).toBe(before.ino);
    expect(after.mode & 0o7777).toBe(0o640);
    expect(await readFile(backup, "utf8")).toBe("old\n");
    expect((await stat(backup)).mode & 0o7777).toBe(0o640);
  });

  test("with mode fails without writing, naming the file's owner, group and mode", async () => {
    const f = await connected();
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    await chmod(target, 0o600);
    await writeFile(join(f.workDir, "app.conf"), "new\n");

    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target, mode: "0644" });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `ssh_put to example-host-4:${target} failed: REFUSED: ${target} exists (owner ${sshd.user}, group ${group}, mode 0600). ` +
        "mode is only for a new file: an existing file keeps its owner, group and mode. Nothing was written; leave out mode to overwrite it.",
    );
    expect(await readFile(target, "utf8")).toBe("old\n");
    expect(existsSync(join(hostHome, ".ssh-secrets-mcp-backups"))).toBe(false);
  });

  test("whose owner, group and mode cannot be read fails without writing, with the reason stat gave", async () => {
    const f = await connected();
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    await writeFile(join(f.workDir, "app.conf"), "new\n");
    await writeFile(statFailsFlag(), `${target}\n`);

    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `ssh_put to example-host-4:${target} failed: stat: cannot stat '${target}': Permission denied\n` +
        `Cannot read the owner, group and mode of ${target}.`,
    );
    expect(await readFile(target, "utf8")).toBe("old\n");
    expect(existsSync(join(hostHome, ".ssh-secrets-mcp-backups"))).toBe(false);
  });

  test.each([
    ["nothing", ""],
    ["a mode that is not octal digits", "someone staff rw-r--r--\n"],
  ])("fails without writing when stat on the Host succeeds but prints %s", async (_, printed) => {
    const f = await connected();
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    await writeFile(join(f.workDir, "app.conf"), "new\n");
    await writeFile(statPrintsFlag(), `${target}\n${printed}`);

    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`ssh_put to example-host-4:${target} failed: Cannot read the owner, group and mode of ${target}.`);
    expect(await readFile(target, "utf8")).toBe("old\n");
    expect(existsSync(join(hostHome, ".ssh-secrets-mcp-backups"))).toBe(false);
  });
});

describe("ssh_put refuses on the Host", () => {
  test("a remote symlink, naming the real path", async () => {
    const f = await connected();
    await writeFile(join(remote, "real.conf"), "old\n");
    await symlink(join(remote, "real.conf"), join(remote, "link.conf"));
    await writeFile(join(f.workDir, "a"), "new\n");
    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "a", remote_path: join(remote, "link.conf") });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `ssh_put to example-host-4:${join(remote, "link.conf")} failed: REFUSED: ${join(remote, "link.conf")} is a symlink to ${join(remote, "real.conf")}. Give the real path.`,
    );
    expect(await readFile(join(remote, "real.conf"), "utf8")).toBe("old\n");
  });

  test("a missing remote folder, which it does not create", async () => {
    const f = await connected();
    await writeFile(join(f.workDir, "a"), "new\n");
    const target = join(remote, "missing", "a");
    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "a", remote_path: target });
    expect(textOf(result)).toBe(
      `ssh_put to example-host-4:${target} failed: The remote folder ${join(remote, "missing")} does not exist; ssh_put does not create folders. Create it first (mkdir -p, with ssh_run or ssh_run_sudo).`,
    );
    expect(existsSync(join(remote, "missing"))).toBe(false);
  });

  test("a remote directory, suggesting ssh_run with tar", async () => {
    const f = await connected();
    await writeFile(join(f.workDir, "a"), "new\n");
    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "a", remote_path: remote });
    expect(textOf(result)).toBe(
      `ssh_put to example-host-4:${remote} failed: ${remote} is a directory. File transfers copy single files only: pack a folder into an archive with ssh_run and tar.`,
    );
  });

  test("a remote FIFO", async () => {
    const f = await connected();
    await writeFile(join(f.workDir, "a"), "new\n");
    const fifo = join(remote, "fifo");
    execFileSync("mkfifo", [fifo]);
    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "a", remote_path: fifo });
    expect(textOf(result)).toBe(`ssh_put to example-host-4:${fifo} failed: REFUSED: ${fifo} is not a regular file (a FIFO, device or socket).`);
  });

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

  test("a file of exactly 100 MB is uploaded", async () => {
    const f = await connected();
    const big = join(f.workDir, "big");
    await writeFile(big, "");
    await truncate(big, 100 * 1024 * 1024);
    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "big", remote_path: join(remote, "big") });
    expect(result.isError).toBeFalsy();
    expect((await stat(join(remote, "big"))).size).toBe(100 * 1024 * 1024);
  }, 60_000);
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

  test("uploads a copy of it, which has one link", async () => {
    const f = await connected();
    await writeFile(join(f.dir, "original"), "contents\n");
    await link(join(f.dir, "original"), join(f.workDir, "linked"));
    await copyFile(join(f.workDir, "linked"), join(f.workDir, "copy"));

    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "copy", remote_path: join(remote, "copy") });

    expect(result.isError).toBeFalsy();
    expect(await readFile(join(remote, "copy"), "utf8")).toBe("contents\n");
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

  test("a path through a symlinked folder inside the working directory is followed", async () => {
    const f = await connected();
    await mkdir(join(f.workDir, "real"));
    await prepare(join(f.workDir, "real", "file"));
    await symlink(join(f.workDir, "real"), join(f.workDir, "linked"));
    const result = await transferWith(f, tool, "linked/file");
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain(join(f.workDir, "real", "file"));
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
  test("downloads a file, showing paths, size and SHA-256 but not the contents", async () => {
    const f = await connected();
    const source = join(remote, "app.log");
    await writeFile(source, "line one\nline two\n");
    const result = await f.callTool("ssh_get", { host: "example-host-4", remote_path: source, local_path: "app.log" });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe(
      `Downloaded example-host-4:${source} as ${sshd.user} to ${join(f.workDir, "app.log")}.\n` +
        `Size: 18 bytes. SHA-256: ${sha256("line one\nline two\n")}.`,
    );
    expect(await readFile(join(f.workDir, "app.log"), "utf8")).toBe("line one\nline two\n");
    expect(await readdir(f.workDir)).toEqual(["app.log"]);
  });

  test("refuses an existing local file without overwrite: true, and replaces it with it", async () => {
    const f = await connected();
    const source = join(remote, "app.log");
    await writeFile(source, "new\n");
    await writeFile(join(f.workDir, "app.log"), "old\n");

    const refused = await f.callTool("ssh_get", { host: "example-host-4", remote_path: source, local_path: "app.log" });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toBe(
      `The local file ${join(f.workDir, "app.log")} exists. Set overwrite: true to replace it. Nothing was downloaded.`,
    );
    expect(await readFile(join(f.workDir, "app.log"), "utf8")).toBe("old\n");

    const replaced = await f.callTool("ssh_get", { host: "example-host-4", remote_path: source, local_path: "app.log", overwrite: true });
    expect(replaced.isError).toBeFalsy();
    expect(textOf(replaced)).toBe(
      `Downloaded example-host-4:${source} as ${sshd.user} to ${join(f.workDir, "app.log")}, replacing the local file.\n` +
        `Size: 4 bytes. SHA-256: ${sha256("new\n")}.`,
    );
    expect(await readFile(join(f.workDir, "app.log"), "utf8")).toBe("new\n");
  });

  test("with overwrite: true replaces a hard-linked local file with a new one, so the other link keeps its content", async () => {
    const f = await connected();
    const source = join(remote, "app.log");
    await writeFile(source, "new\n");
    const other = join(f.dir, "other-link");
    await writeFile(other, "old\n");
    await link(other, join(f.workDir, "app.log"));

    const result = await f.callTool("ssh_get", { host: "example-host-4", remote_path: source, local_path: "app.log", overwrite: true });

    expect(result.isError).toBeFalsy();
    expect(await readFile(join(f.workDir, "app.log"), "utf8")).toBe("new\n");
    expect(await readFile(other, "utf8")).toBe("old\n");
    expect((await stat(other)).nlink).toBe(1);
    expect((await stat(join(f.workDir, "app.log"))).mode & 0o7777).toBe(0o600);
  });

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

  test("a partial download that cannot be removed leaves the call's result as it is, and writes one line to stderr", async () => {
    // Without overwrite, the partial download is linked into place, then removed: only the removal fails.
    const f = await connected({ fileSystem: failingFileSystem((method, p) => (method === "remove" && p.endsWith(".part") ? "EPERM" : undefined)) });
    const source = join(remote, "app.log");
    await writeFile(source, "line one\n");
    const result = await f.callTool("ssh_get", { host: "example-host-4", remote_path: source, local_path: "app.log" });
    expect(textOf(result)).toBe(
      `Downloaded example-host-4:${source} as ${sshd.user} to ${join(f.workDir, "app.log")}.\n` +
        `Size: 9 bytes. SHA-256: ${sha256("line one\n")}.`,
    );
    expect(await readFile(join(f.workDir, "app.log"), "utf8")).toBe("line one\n");
    const part = `${f.workDir}/.app.log.ssh-secrets-mcp-[0-9a-f]{12}.part`.replaceAll(".", "\\.");
    expect(f.warnings).toEqual([expect.stringMatching(new RegExp(`^ssh-secrets-mcp: could not remove ${part}: EPERM$`))]);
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

  test.each([
    ["a remote directory, suggesting ssh_run with tar", () => remote, (p: string) => `${p} is a directory. File transfers copy single files only: pack a folder into an archive with ssh_run and tar, then ssh_get the archive.`],
    ["a remote file that does not exist", () => join(remote, "nope"), (p: string) => `${p} does not exist.`],
  ])("refuses %s, leaving the local file unchanged", async (_name, pathOf, message) => {
    const f = await connected();
    await writeFile(join(f.workDir, "out"), "keep\n");
    const path = pathOf();
    const result = await f.callTool("ssh_get", { host: "example-host-4", remote_path: path, local_path: "out", overwrite: true });
    expect(textOf(result)).toBe(`ssh_get from example-host-4:${path} failed: ${message(path)} The local file was not changed.`);
    expect(await readFile(join(f.workDir, "out"), "utf8")).toBe("keep\n");
  });

  test("refuses a remote symlink, naming the real path, and a remote FIFO", async () => {
    const f = await connected();
    await writeFile(join(remote, "real"), "x");
    await symlink(join(remote, "real"), join(remote, "link"));
    execFileSync("mkfifo", [join(remote, "fifo")]);
    const viaLink = await f.callTool("ssh_get", { host: "example-host-4", remote_path: join(remote, "link"), local_path: "a" });
    expect(textOf(viaLink)).toBe(
      `ssh_get from example-host-4:${join(remote, "link")} failed: REFUSED: ${join(remote, "link")} is a symlink to ${join(remote, "real")}. Give the real path. The local file was not changed.`,
    );
    const fifo = await f.callTool("ssh_get", { host: "example-host-4", remote_path: join(remote, "fifo"), local_path: "a" });
    expect(textOf(fifo)).toBe(
      `ssh_get from example-host-4:${join(remote, "fifo")} failed: REFUSED: ${join(remote, "fifo")} is not a regular file (a FIFO, device or socket). The local file was not changed.`,
    );
    expect(existsSync(join(f.workDir, "a"))).toBe(false);
  });

  test("refuses a remote file over 100 MB", async () => {
    const f = await connected();
    const big = join(remote, "big");
    await writeFile(big, "");
    await truncate(big, 100 * 1024 * 1024 + 1);
    const result = await f.callTool("ssh_get", { host: "example-host-4", remote_path: big, local_path: "big" });
    expect(textOf(result)).toBe(
      `ssh_get from example-host-4:${big} failed: ${big} is 104857601 bytes, over the 100 MB limit of ssh_get. Split it with ssh_run (split) and get the parts. The local file was not changed.`,
    );
    expect(existsSync(join(f.workDir, "big"))).toBe(false);
  });

  test("a relative remote path, without touching the Host", async () => {
    const f = await connected();
    const result = await f.callTool("ssh_get", { host: "example-host-4", remote_path: "var/log/x", local_path: "x" });
    expect(textOf(result)).toBe("The remote path 'var/log/x' must be absolute.");
  });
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

/** Make `program` sleep on the Host, for every call or only when `stdinFile` is its stdin. */
const slow = (program: string, stdinFile?: string) =>
  writeFile(slowFlag(), stdinFile === undefined ? `${program}\n` : `${program} ${stdinFile}\n`);

/** Wait until `check` passes, for at most `ms`. */
const eventuallyWithin = async (ms: number, check: () => Promise<void>) => {
  for (let i = 0; ; i++) {
    try {
      return await check();
    } catch (error) {
      if (i >= ms / 100) throw error;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
};

/** Wait until `check` passes, for at most 10 s. */
const eventually = (check: () => Promise<void>) => eventuallyWithin(10_000, check);

const fast = { transferTimeoutMs: 1500 };

/** Kill the master of the MCP server's only Connection, from outside the MCP server: its socket file stays behind. */
const killMaster = async (f: Fixture) => {
  const [socket] = await f.sockets();
  const check = spawnSync("/usr/bin/ssh", ["-F", "/dev/null", "-O", "check", "-o", `ControlPath=${join(f.socketDir, socket ?? "")}`, "x"], { encoding: "utf8" });
  process.kill(Number(/pid=(\d+)/.exec(check.stderr)?.[1]), "SIGKILL");
};

/** The fake programs running on the Host, one per line. */
const slowedPrograms = () => spawnSync("pgrep", ["-f", "-a", fakeBin], { encoding: "utf8" }).stdout.trim();

/** No stopped ssh_put script is still running on the Host: the slowed fake program would still be waiting. */
const noScriptLeft = () => expect(slowedPrograms()).toBe("");

/** Stop slowing the fake programs, and end the waits that have started. */
const wakeSlowed = async () => {
  await rm(slowFlag(), { force: true });
  for (const pid of spawnSync("pgrep", ["-f", fakeBin], { encoding: "utf8" }).stdout.split("\n").filter((line) => line !== "")) {
    spawnSync("pkill", ["-P", pid, "sleep"]);
  }
};

describe("ssh_put stopped half way", () => {
  test("on timeout, restores the backup of an existing file, in place", async () => {
    const f = await connected(fast);
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    const inode = (await stat(target)).ino;
    await writeFile(join(f.workDir, "app.conf"), "new\n");
    // The SHA-256 check of the written file hangs: the file has been overwritten by then.
    await slow("sha256sum", target);

    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

    expect(result.isError).toBe(true);
    const backup = join((await onlyBackup()).dir, target);
    expect(textOf(result)).toBe(`ssh_put to example-host-4:${target} timed out after 1.5 s. Restored ${target} from the backup ${backup}.`);
    expect(await readFile(target, "utf8")).toBe("old\n");
    expect((await stat(target)).ino).toBe(inode);
    expect(await readdir(hostTmp)).toEqual([]);
    noScriptLeft();
  });

  test("on timeout, removes a new file", async () => {
    const f = await connected(fast);
    const target = join(remote, "new.conf");
    await writeFile(join(f.workDir, "new.conf"), "new\n");
    await slow("sha256sum", target);

    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "new.conf", remote_path: target });

    expect(textOf(result)).toBe(`ssh_put to example-host-4:${target} timed out after 1.5 s. Removed the new file ${target}.`);
    expect(existsSync(target)).toBe(false);
    expect(await readdir(hostTmp)).toEqual([]);
    noScriptLeft();
  });

  test("on timeout during the upload, leaves the remote file unchanged", async () => {
    const f = await connected(fast);
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    await writeFile(join(f.workDir, "app.conf"), "new\n");
    await slow("cat");

    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

    expect(textOf(result)).toBe(`ssh_put to example-host-4:${target} timed out after 1.5 s. ${target} was not changed.`);
    expect(await readFile(target, "utf8")).toBe("old\n");
    expect(existsSync(join(hostHome, ".ssh-secrets-mcp-backups"))).toBe(false);
  });

  test("on timeout in the checks of the remote path, stops the script, and leaves the remote file unchanged", async () => {
    const f = await connected(fast);
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    await writeFile(join(f.workDir, "app.conf"), "new\n");
    // The script waits in its first stat, before it checks the remote path.
    await slow("stat");

    const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

    expect(textOf(result)).toBe(`ssh_put to example-host-4:${target} timed out after 1.5 s. ${target} was not changed.`);
    noScriptLeft();
    expect(await readdir(hostTmp)).toEqual([]);
    expect(await readFile(target, "utf8")).toBe("old\n");
  });

  test("when the tool call is aborted, restores the backup of an existing file", async () => {
    const f = await connected();
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    await writeFile(join(f.workDir, "app.conf"), "new\n");
    await slow("sha256sum", target);

    const abort = new AbortController();
    const call = f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target }, abort.signal);
    await eventually(async () => expect(await readFile(target, "utf8")).toBe("new\n"));
    abort.abort();
    await expect(call).rejects.toThrow();

    await eventually(async () => {
      expect(await readFile(target, "utf8")).toBe("old\n");
      expect(await readdir(hostTmp)).toEqual([]);
    });
    noScriptLeft();
  });
});

const backupRoot = () => join(hostHome, ".ssh-secrets-mcp-backups");
const FIRST_FOLDER = "1970-01-01T00-00-00-000Z";
const SECOND_FOLDER = "1970-01-01T00-00-01-000Z";

const put = async (f: Fixture, target: string, contents: string) => {
  await writeFile(join(f.workDir, "app.conf"), contents);
  return f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });
};

const temporaryFolder = `${FIRST_FOLDER}-temporary-[0-9a-f]{16}`;

describe("ssh_put keeps one backup folder for each Connection", () => {
  test("two uploads of a file keep it as it was before the first, in the folder named after the time the Connection opened", async () => {
    const clock = testClock();
    const f = await connected({ clock });
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    await chmod(target, 0o640);
    await Effect.runPromise(clock.adjust(60_000));

    expect((await put(f, target, "first\n")).isError).toBeFalsy();
    const result = await put(f, target, "second\n");

    const backup = join(backupRoot(), FIRST_FOLDER, target);
    expect(textOf(result)).toBe(
      `Uploaded ${join(f.workDir, "app.conf")} to example-host-4:${target} as ${sshd.user}.\n` +
        `Size: 7 bytes. SHA-256: ${sha256("second\n")} (checked on the Host).\n` +
        `The backup from before this Connection first changed the file stays in ${backup}. The file kept its owner ${sshd.user}, group ${group}, mode 0640.`,
    );
    expect(await readFile(target, "utf8")).toBe("second\n");
    expect(await readdir(backupRoot())).toEqual([FIRST_FOLDER]);
    expect(await readFile(backup, "utf8")).toBe("old\n");
  });

  test("a later upload whose write fails restores the file as it was before that upload, and leaves the first backup unchanged", async () => {
    const f = await connected({ clock: testClock() });
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    expect((await put(f, target, "first\n")).isError).toBeFalsy();
    await writeFile(failFlag(), `cat >${target}\n`);

    const result = await put(f, target, "second\n");

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(
      new RegExp(
        `^ssh_put to example-host-4:${target} failed: Writing ${target} failed; restored the old file from the temporary backup ` +
          `${join(backupRoot(), FIRST_FOLDER)}-temporary-[0-9a-f]{16}${target}, then deleted it\\.$`,
      ),
    );
    expect(await readFile(target, "utf8")).toBe("first\n");
    expect(await readdir(backupRoot())).toEqual([FIRST_FOLDER]);
    expect(await readFile(join(backupRoot(), FIRST_FOLDER, target), "utf8")).toBe("old\n");
  });

  test("a later upload that times out restores the file as it was before that upload, and leaves the first backup unchanged", async () => {
    const f = await connected({ ...fast, clock: testClock() });
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    expect((await put(f, target, "first\n")).isError).toBeFalsy();
    await slow("sha256sum", target);

    const result = await put(f, target, "second\n");

    expect(textOf(result)).toMatch(
      new RegExp(
        `^ssh_put to example-host-4:${target} timed out after 1\\.5 s\\. Restored ${target} from the temporary backup ` +
          `${join(backupRoot(), FIRST_FOLDER)}-temporary-[0-9a-f]{16}${target}, then deleted it\\.$`,
      ),
    );
    expect(await readFile(target, "utf8")).toBe("first\n");
    expect(await readdir(backupRoot())).toEqual([FIRST_FOLDER]);
    expect(await readFile(join(backupRoot(), FIRST_FOLDER, target), "utf8")).toBe("old\n");
    expect(await readdir(hostTmp)).toEqual([]);
    noScriptLeft();
  });

  test("a later upload that times out after it deleted its temporary backup keeps the file as written, and names no deleted backup", async () => {
    const f = await connected({ ...fast, clock: testClock() });
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    expect((await put(f, target, "first\n")).isError).toBeFalsy();
    await slow("rm", "temporary");

    const result = await put(f, target, "second\n");

    expect(textOf(result)).toBe(
      `ssh_put to example-host-4:${target} timed out after 1.5 s. The remote step had already ended, so there was nothing to undo; check ${target}.`,
    );
    expect(await readFile(target, "utf8")).toBe("second\n");
    expect(await readdir(backupRoot())).toEqual([FIRST_FOLDER]);
    expect(await readdir(hostTmp)).toEqual([]);
    noScriptLeft();
  });

  test("a later upload whose Connection vanishes during the write: the Host's script restores the file, and deletes the temporary backup and its work folder", async () => {
    const f = await connected({ clock: testClock() });
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    expect((await put(f, target, "first\n")).isError).toBeFalsy();
    await writeFile(join(f.workDir, "app.conf"), "second\n");
    // The SHA-256 check of the written file hangs: the file has been overwritten by then.
    await slow("sha256sum", target);

    const call = f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });
    await eventually(async () => expect(await readFile(target, "utf8")).toBe("second\n"));
    await killMaster(f);
    expect((await call).isError).toBe(true);

    // The slowed sha256sum wakes after 10 s; the script then cannot print its last line.
    await eventuallyWithin(20_000, async () => {
      expect(await readFile(target, "utf8")).toBe("first\n");
      expect(await readdir(hostTmp)).toEqual([]);
      expect(await readdir(backupRoot())).toEqual([FIRST_FOLDER]);
    });
    noScriptLeft();
  }, 40_000);

  /** The private work folder of the only ssh_put on the Host, and the random part of its name. */
  const workFolder = async () => {
    const [work] = await readdir(hostTmp);
    return { work: join(hostTmp, work ?? ""), id: work?.replace(/^ssh-secrets-mcp-put-/, "") ?? "" };
  };

  /** What the error of an ssh_put of "new\n" to `target` says the file may be, and where its old content is. */
  const writeOutcome = (target: string, id: string) =>
    `${target} may be unchanged, fully written (SHA-256 ${sha256("new\n")}), or partly written. ` +
    `If it existed before, its old content is in the backup ~/.ssh-secrets-mcp-backups/${FIRST_FOLDER}${target} ` +
    `or ~/.ssh-secrets-mcp-backups/${FIRST_FOLDER}-temporary-${id}${target}.`;

  /** The sentence on the copy that ssh_put `id` may leave on the Host. */
  const copyLeft = (id: string) =>
    `A copy of the file may be left on the Host, in a folder only the Login user and root can read. Remove it with ssh_run: rm -rf -- "\${TMPDIR:-/tmp}"/ssh-secrets-mcp-put-${id}`;

  test("when the Connection vanishes during the write, the error says what the file may be, names both backups, and names the copy on its own line", async () => {
    const f = await connected({ clock: testClock() });
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    await writeFile(join(f.workDir, "app.conf"), "new\n");
    await slow("sha256sum", target);

    const call = f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });
    await eventually(async () => expect(await readFile(target, "utf8")).toBe("new\n"));
    const { id } = await workFolder();
    await killMaster(f);
    const result = await call;
    await wakeSlowed();
    await eventually(async () => noScriptLeft());

    expect(textOf(result)).toBe(
      `The Connection to 'example-host-4' vanished while ${target} was being written, and ssh did not log in again. ${writeOutcome(target, id)} ` +
        `Call ssh_connect to open a new Connection.\n${copyLeft(id)}`,
    );
  });

  // The test changes the mode of the control socket, which root ignores.
  test.skipIf(runsAsRoot)("when the MCP server cannot tell whether the Connection vanished during the write, the error says what the file may be", async () => {
    const f = await connected({ clock: testClock() });
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    await writeFile(join(f.workDir, "app.conf"), "new\n");
    await slow("sha256sum", target);
    const socket = join(f.socketDir, (await f.sockets())[0] ?? "");

    const call = f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });
    await eventually(async () => expect(await readFile(target, "utf8")).toBe("new\n"));
    const { work, id } = await workFolder();
    // ssh -O check is refused the socket, and the write's ssh exits with 255 when its process group on the Host is killed.
    await chmod(socket, 0o000);
    let result;
    try {
      process.kill(-Number((await readFile(join(work, "group"), "utf8")).split(" ")[0]), "SIGKILL");
      result = await call;
    } finally {
      await chmod(socket, 0o600);
    }

    expect(textOf(result)).toBe(
      `Cannot tell whether the Connection to 'example-host-4' vanished: ssh exited with 255, and ssh -O check on its control socket ${socket} failed: ` +
        `Control socket connect(${socket}): Permission denied. ${writeOutcome(target, id)}\n${copyLeft(id)}`,
    );
  });

  test("a second upload of a file the Connection created keeps no backup", async () => {
    const f = await connected();
    const target = join(remote, "app.conf");
    expect((await put(f, target, "first\n")).isError).toBeFalsy();

    const result = await put(f, target, "second\n");

    expect(textOf(result)).toMatch(
      new RegExp(`\\nNo backup: this Connection created the file\\. The file kept its owner ${sshd.user}, group ${group}, mode 0644\\.$`),
    );
    expect(await readFile(target, "utf8")).toBe("second\n");
    expect(await readdir(backupRoot())).toEqual([]);
  });

  test("two uploads of a file at once run one after the other, and only the first keeps a backup", async () => {
    const f = await connected({ clock: testClock() });
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    await writeFile(join(f.workDir, "a.conf"), "a\n");
    await writeFile(join(f.workDir, "b.conf"), "b\n");
    await slow("cat");

    const calls = ["a.conf", "b.conf"].map((local) =>
      f.callTool("ssh_put", { host: "example-host-4", local_path: local, remote_path: target }),
    );
    // The first upload waits in the slowed cat; run at once, the second would wait there too.
    await eventually(async () => expect(slowedPrograms()).not.toBe(""));
    await Effect.runPromise(Effect.sleep("500 millis"));
    await wakeSlowed();
    const texts = (await Promise.all(calls)).map(textOf);

    const backup = join(backupRoot(), FIRST_FOLDER, target);
    const made = texts.filter((text) => text.includes(`\nBackup of the old file: ${backup}. `));
    const named = texts.filter((text) => text.includes(`\nThe backup from before this Connection first changed the file stays in ${backup}. `));
    expect([made.length, named.length]).toEqual([1, 1]);
    const [second] = named;
    expect(await readFile(target, "utf8")).toBe(second?.startsWith(`Uploaded ${join(f.workDir, "a.conf")} `) ? "a\n" : "b\n");
    expect(await readFile(backup, "utf8")).toBe("old\n");
    expect(await readdir(backupRoot())).toEqual([FIRST_FOLDER]);
  });

  test("an upload whose time runs out while it waits for another upload of the file fails without starting", async () => {
    const clock = testClock();
    const f = await connected({ clock });
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    await writeFile(join(f.workDir, "a.conf"), "a\n");
    await writeFile(join(f.workDir, "b.conf"), "b\n");
    await slow("cat");

    const calls = ["a.conf", "b.conf"].map((local) =>
      f.callTool("ssh_put", { host: "example-host-4", local_path: local, remote_path: target }),
    );
    // One upload waits in the slowed cat, the other for the lock; the waiting one's 120 s then run out.
    await eventually(async () => expect(slowedPrograms()).not.toBe(""));
    await Effect.runPromise(Effect.sleep("500 millis"));
    await Effect.runPromise(clock.adjust(120_000));
    await wakeSlowed();
    const results = await Promise.all(calls);

    const failed = results.filter((result) => result.isError === true).map(textOf);
    expect(failed).toEqual([
      `ssh_put to example-host-4:${target} timed out after 120 s waiting for another upload of ${target} on this Connection. ${target} was not changed.`,
    ]);
    const done = results.find((result) => result.isError !== true);
    expect(await readFile(target, "utf8")).toBe(done && textOf(done).startsWith(`Uploaded ${join(f.workDir, "a.conf")} `) ? "a\n" : "b\n");
    expect(await readdir(hostTmp)).toEqual([]);
  });

  test("a backup made by a first upload that then failed stays the first backup", async () => {
    const f = await connected({ clock: testClock() });
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    await writeFile(failFlag(), `cat >${target}\n`);
    const backup = join(backupRoot(), FIRST_FOLDER, target);
    expect(textOf(await put(f, target, "first\n"))).toBe(
      `ssh_put to example-host-4:${target} failed: Writing ${target} failed; restored the old file from the backup ${backup}.`,
    );

    const result = await put(f, target, "second\n");

    expect(textOf(result)).toMatch(new RegExp(`\\nThe backup from before this Connection first changed the file stays in ${backup}\\. `));
    expect(await readFile(backup, "utf8")).toBe("old\n");
    expect(await readdir(backupRoot())).toEqual([FIRST_FOLDER]);
  });

  test("a file whose first upload created it, then failed and removed it, does not count as created by the Connection", async () => {
    const f = await connected({ clock: testClock() });
    const target = join(remote, "app.conf");
    await writeFile(failFlag(), `cat >${target}\n`);
    expect(textOf(await put(f, target, "first\n"))).toBe(`ssh_put to example-host-4:${target} failed: Writing ${target} failed; removed the new file.`);
    await writeFile(target, "written by someone else\n");

    const result = await put(f, target, "second\n");

    const backup = join(backupRoot(), FIRST_FOLDER, target);
    expect(textOf(result)).toMatch(new RegExp(`\\nBackup of the old file: ${backup}\\. `));
    expect(await readFile(backup, "utf8")).toBe("written by someone else\n");
  });

  test("a first upload that ended before its backup leaves the first backup to the next upload", async () => {
    const f = await connected({ ...fast, clock: testClock() });
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    await slow("cat");
    expect(textOf(await put(f, target, "first\n"))).toBe(`ssh_put to example-host-4:${target} timed out after 1.5 s. ${target} was not changed.`);
    await rm(slowFlag());

    const result = await put(f, target, "second\n");

    const backup = join(backupRoot(), FIRST_FOLDER, target);
    expect(textOf(result)).toMatch(new RegExp(`\\nBackup of the old file: ${backup}\\. `));
    expect(await readFile(backup, "utf8")).toBe("old\n");
  });

  test("something other than a regular file in place of the first backup fails the call without writing", async () => {
    const f = await connected({ clock: testClock() });
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    const backup = join(backupRoot(), FIRST_FOLDER, target);
    await mkdir(dirname(backup), { recursive: true });
    await symlink(join(hostDir, "missing"), backup);

    const result = await put(f, target, "new\n");

    expect(textOf(result)).toBe(
      `ssh_put to example-host-4:${target} failed: The backup to ${backup} failed: it exists and is not a regular file; ${target} was not changed.`,
    );
    expect(await readFile(target, "utf8")).toBe("old\n");
  });

  test("a later upload that is aborted restores the file as it was before that upload, and leaves the first backup unchanged", async () => {
    const f = await connected({ clock: testClock() });
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    expect((await put(f, target, "first\n")).isError).toBeFalsy();
    await writeFile(join(f.workDir, "app.conf"), "second\n");
    await slow("sha256sum", target);

    const abort = new AbortController();
    const call = f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target }, abort.signal);
    await eventually(async () => expect(await readFile(target, "utf8")).toBe("second\n"));
    abort.abort();
    await expect(call).rejects.toThrow();

    await eventually(async () => {
      expect(await readFile(target, "utf8")).toBe("first\n");
      expect(await readdir(hostTmp)).toEqual([]);
      expect(await readdir(backupRoot())).toEqual([FIRST_FOLDER]);
    });
    expect(await readFile(join(backupRoot(), FIRST_FOLDER, target), "utf8")).toBe("old\n");
    noScriptLeft();
  });

  test("a later upload whose write fails and whose restoring fails keeps the temporary backup, and names it", async () => {
    const f = await connected({ clock: testClock() });
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    expect((await put(f, target, "first\n")).isError).toBeFalsy();
    await writeFile(failFlag(), `cat >${target}\ncat >${target}\n`);

    const result = await put(f, target, "second\n");

    const kept = new RegExp(
      `^ssh_put to example-host-4:${target} failed: Writing ${target} failed; RESTORING FAILED: ${target} may be damaged\\. ` +
        `The old file is in (${join(backupRoot(), temporaryFolder)}${target})\\.$`,
    ).exec(textOf(result))?.[1];
    expect(kept).toBeDefined();
    expect(await readFile(kept ?? "", "utf8")).toBe("first\n");
    expect(await readFile(join(backupRoot(), FIRST_FOLDER, target), "utf8")).toBe("old\n");
  });

  test("a temporary backup that cannot be deleted is named in the result", async () => {
    const f = await connected({ clock: testClock() });
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    expect((await put(f, target, "first\n")).isError).toBeFalsy();
    await writeFile(rmFailsFlag(), `${join(backupRoot(), FIRST_FOLDER)}-temporary-\n`);

    const result = await put(f, target, "second\n");

    const left = new RegExp(`\\nThe temporary backup (${join(backupRoot(), temporaryFolder)}) could not be deleted\\.$`).exec(textOf(result))?.[1];
    expect(left).toBeDefined();
    expect(await readFile(join(left ?? "", target), "utf8")).toBe("first\n");
    expect(await readFile(target, "utf8")).toBe("second\n");
  });

  test("a temporary backup that cannot be deleted after restoring is named in the error", async () => {
    const f = await connected({ clock: testClock() });
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    expect((await put(f, target, "first\n")).isError).toBeFalsy();
    await writeFile(rmFailsFlag(), `${join(backupRoot(), FIRST_FOLDER)}-temporary-\n`);
    await writeFile(failFlag(), `cat >${target}\n`);

    const result = await put(f, target, "second\n");

    expect(textOf(result)).toMatch(
      new RegExp(
        `\\nWriting ${target} failed; restored the old file from the temporary backup ` +
          `${join(backupRoot(), temporaryFolder)}${target}; deleting it failed\\.$`,
      ),
    );
    expect(await readFile(target, "utf8")).toBe("first\n");
  });

  test("a new Connection backs up into a new folder, named after the time it opened", async () => {
    const clock = testClock();
    const f = await connected({ clock });
    const target = join(remote, "app.conf");
    await writeFile(target, "old\n");
    expect((await put(f, target, "first\n")).isError).toBeFalsy();
    await f.callTool("ssh_close", { host: "example-host-4" });
    await Effect.runPromise(clock.adjust(1000));
    expect(textOf(await f.callTool("ssh_connect", { host: "example-host-4", address: sshd.address }))).toMatch(/^Connected/);

    const result = await put(f, target, "second\n");

    const backup = join(backupRoot(), SECOND_FOLDER, target);
    expect(textOf(result)).toMatch(new RegExp(`\\nBackup of the old file: ${backup}\\. `));
    expect((await readdir(backupRoot())).sort()).toEqual([FIRST_FOLDER, SECOND_FOLDER]);
    expect(await readFile(join(backupRoot(), FIRST_FOLDER, target), "utf8")).toBe("old\n");
    expect(await readFile(backup, "utf8")).toBe("first\n");
  });
});

describe("ssh_get stopped half way", () => {
  test("on timeout, leaves the local file unchanged", async () => {
    const f = await connected(fast);
    await writeFile(join(remote, "app.log"), "new\n");
    await writeFile(join(f.workDir, "app.log"), "old\n");
    await slow("cat");

    const result = await f.callTool("ssh_get", {
      host: "example-host-4",
      remote_path: join(remote, "app.log"),
      local_path: "app.log",
      overwrite: true,
    });

    expect(textOf(result)).toBe(`ssh_get from example-host-4:${join(remote, "app.log")} timed out after 1.5 s. The local file was not changed.`);
    expect(await readFile(join(f.workDir, "app.log"), "utf8")).toBe("old\n");
    expect(await readdir(f.workDir)).toEqual(["app.log"]);
  });

  test("when the tool call is aborted, leaves the local file unchanged", async () => {
    const f = await connected();
    await writeFile(join(remote, "app.log"), "new\n");
    await writeFile(join(f.workDir, "app.log"), "old\n");
    await slow("cat");

    const abort = new AbortController();
    const call = f.callTool(
      "ssh_get",
      { host: "example-host-4", remote_path: join(remote, "app.log"), local_path: "app.log", overwrite: true },
      abort.signal,
    );
    setTimeout(() => abort.abort(), 500);
    await expect(call).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 500));
    expect(await readFile(join(f.workDir, "app.log"), "utf8")).toBe("old\n");
    expect(await readdir(f.workDir)).toEqual(["app.log"]);
  });
});

describe("ssh_get during the download", () => {
  test("without overwrite, a local file created during the download is left as it is", async () => {
    const f = await connected();
    await writeFile(join(remote, "app.log"), "new\n");
    await slow("cat");

    const call = f.callTool("ssh_get", { host: "example-host-4", remote_path: join(remote, "app.log"), local_path: "app.log" });
    // The download has begun once the slowed cat reads this test's file on the Host.
    await eventually(async () => expect(spawnSync("pgrep", ["-f", `${join(fakeBin, "cat")} -- ${join(remote, "app.log")}`]).status).toBe(0));
    await writeFile(join(f.workDir, "app.log"), "made meanwhile\n");
    const result = await call;

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `The local file ${join(f.workDir, "app.log")} was created during the download; it was not replaced. Set overwrite: true to replace it.`,
    );
    expect(await readFile(join(f.workDir, "app.log"), "utf8")).toBe("made meanwhile\n");
    expect(await readdir(f.workDir)).toEqual(["app.log"]);
  });
});
