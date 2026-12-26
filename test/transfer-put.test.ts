/**
 * ssh_put as the Login user, on the Docker sshd: a Linux Host, as `id-transfer-linux-host` requires. `keyuser` logs
 * in with the test key. Fake `cat`, `sha256sum`, `rm` and `stat` in /usr/local/bin come before the real ones on the
 * Login user's PATH; files in /opt/sst switch them to slow or failing mode. Tests read and write the Host's files as
 * `keyuser` with `docker exec`, outside any Connection.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, FileSystem } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { shQuote } from "../src/shell.ts";
import { type DockerSshd, dockerImageAvailable, startDockerSshd } from "./docker-sshd.ts";
import { type Fixture, type FixtureOptions, runsAsRoot, startFixture, testClock, textOf } from "./fixture.ts";

const USER = "keyuser";
const HOME = "/home/keyuser";
const FLAGS = "/opt/sst";

/**
 * While this file exists, a fake program sleeps before running the real one when a line names it alone, or names it
 * with the file on its stdin (`sha256sum /path`).
 */
const SLOW_FLAG = `${FLAGS}/slow`;

/**
 * While this file exists, a fake program fails once for each line that names it with the file its stdout goes to
 * (`cat >/path`), deleting that line.
 */
const FAIL_FLAG = `${FLAGS}/fail`;

/** While this file exists, the fake `rm` fails for every path that starts with the file's first line. */
const RM_FAILS_FLAG = `${FLAGS}/rm-fails`;

/** While this file exists, the fake `stat` fails for each path it names, one per line. */
const STAT_FAILS_FLAG = `${FLAGS}/stat-fails`;

/** While this file exists, the fake `stat` exits 0 for the path on its first line, printing the rest of the file. */
const STAT_PRINTS_FLAG = `${FLAGS}/stat-prints`;

/** `sha256sum` and `cat` sleep while the slow flag names them, and fail while the fail flag names them. */
const slowOrFailing = (name: string) =>
  [
    "#!/bin/sh",
    `if [ -f ${SLOW_FLAG} ]; then`,
    "  in=$(readlink /proc/$$/fd/0)",
    `  if grep -qxF "${name}" ${SLOW_FLAG} || grep -qxF "${name} $in" ${SLOW_FLAG}; then sleep 10; fi`,
    "fi",
    `if [ -f ${FAIL_FLAG} ]; then`,
    "  out=$(readlink /proc/$$/fd/1)",
    `  if grep -qxF "${name} >$out" ${FAIL_FLAG}; then`,
    `    awk -v l="${name} >$out" '!done && $0 == l { done = 1; next } { print }' ${FAIL_FLAG} > ${FAIL_FLAG}.left`,
    `    mv ${FAIL_FLAG}.left ${FAIL_FLAG}; exit 1`,
    "  fi",
    "fi",
    `exec /usr/bin/${name} "$@"`,
    "",
  ].join("\n");

/**
 * `rm` fails for the paths the flag names, with a reason on stderr as a real rm gives. While the slow flag names
 * `rm temporary`, rm sleeps after it deleted a temporary backup.
 */
const FAKE_RM = [
  "#!/bin/sh",
  `if [ -f ${RM_FAILS_FLAG} ]; then`,
  `  IFS= read -r prefix < ${RM_FAILS_FLAG}`,
  `  for a; do case $a in "$prefix"*) echo "rm: cannot remove '$a': Permission denied" >&2; exit 1;; esac; done`,
  "fi",
  `if [ -f ${SLOW_FLAG} ] && grep -qxF "rm temporary" ${SLOW_FLAG}; then`,
  '  case "$*" in *-temporary-*) /usr/bin/rm "$@"; s=$?; sleep 10; exit $s;; esac',
  "fi",
  'exec /usr/bin/rm "$@"',
  "",
].join("\n");

/**
 * `stat` fails for a path the flag names, with a reason on stderr as a real stat gives, or prints what the flag holds.
 * Only in the GNU form (-c): the BSD form runs the real stat, as it would on a real Host. While the slow flag names
 * `stat`, every stat sleeps first.
 */
const FAKE_STAT = [
  "#!/bin/sh",
  `if [ -f ${SLOW_FLAG} ] && grep -qxF stat ${SLOW_FLAG}; then sleep 10; fi`,
  "for a; do last=$a; done",
  `if [ "$1" = -c ] && [ -f ${STAT_FAILS_FLAG} ] && grep -qxF -- "$last" ${STAT_FAILS_FLAG}; then`,
  `  echo "stat: cannot stat '$last': Permission denied" >&2; exit 1`,
  "fi",
  `if [ "$1" = -c ] && [ -f ${STAT_PRINTS_FLAG} ] && [ "$(head -n 1 ${STAT_PRINTS_FLAG})" = "$last" ]; then`,
  `  tail -n +2 ${STAT_PRINTS_FLAG}; exit 0`,
  "fi",
  'exec /usr/bin/stat "$@"',
  "",
].join("\n");

const FAKES: ReadonlyArray<readonly [string, string]> = [
  ["cat", slowOrFailing("cat")],
  ["sha256sum", slowOrFailing("sha256sum")],
  ["rm", FAKE_RM],
  ["stat", FAKE_STAT],
];

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

/** Run `use` with the local machine's file system. */
const onLocal = <A, E>(use: (fs: FileSystem.FileSystem) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* use(yield* FileSystem.FileSystem);
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  );

/** The local machine's files: the working directory's, and the control socket's mode. */
const local = {
  write: (path: string, data: string) => onLocal((fs) => fs.writeFileString(path, data)),
  truncate: (path: string, length: number) => onLocal((fs) => fs.truncate(path, length)),
  link: (existing: string, path: string) => onLocal((fs) => fs.link(existing, path)),
  copy: (from: string, to: string) => onLocal((fs) => fs.copyFile(from, to)),
  mkdir: (path: string) => onLocal((fs) => fs.makeDirectory(path)),
  symlink: (target: string, path: string) => onLocal((fs) => fs.symlink(target, path)),
  chmod: (path: string, mode: number) => onLocal((fs) => fs.chmod(path, mode)),
};

describe.skipIf(!dockerImageAvailable())("ssh_put on a Linux Host (Docker sshd)", () => {
  let sshd: DockerSshd;
  beforeAll(async () => {
    sshd = await startDockerSshd();
    sshd.exec(`install -d -m 0777 ${FLAGS}`);
    for (const [name, script] of FAKES) sshd.exec(`printf %s ${shQuote(script)} > /usr/local/bin/${name} && chmod 0755 /usr/local/bin/${name}`);
  }, 60_000);
  afterAll(async () => {
    await sshd?.stop();
  });

  /** Run a shell command on the Host as the Login user, outside any Connection, with the real programs. */
  const asUser = (command: string) => sshd.exec(`runuser -u ${USER} -- sh -c ${shQuote(command)}`);

  /** The Host's files, read and written as the Login user. */
  const host = {
    write: (path: string, contents: string) => asUser(`printf %s ${shQuote(contents)} > ${shQuote(path)}`),
    read: (path: string) => asUser(`/usr/bin/cat -- ${shQuote(path)}`),
    exists: (path: string) => asUser(`{ [ -e ${shQuote(path)} ] || [ -L ${shQuote(path)} ]; } && echo yes || true`).trim() === "yes",
    list: (dir: string) => asUser(`ls -A -- ${shQuote(dir)}`).split("\n").filter((name) => name !== ""),
    chmod: (path: string, mode: string) => asUser(`chmod ${mode} -- ${shQuote(path)}`),
    mkdir: (path: string) => asUser(`mkdir -p -- ${shQuote(path)}`),
    symlink: (target: string, path: string) => asUser(`ln -s -- ${shQuote(target)} ${shQuote(path)}`),
    mkfifo: (path: string) => asUser(`mkfifo -- ${shQuote(path)}`),
    /** Inode, permission bits and size. */
    stat: (path: string) => {
      const [ino, mode, size] = asUser(`/usr/bin/stat -c '%i %a %s' -- ${shQuote(path)}`).trim().split(" ");
      return { ino, mode: Number.parseInt(mode ?? "", 8), size: Number(size) };
    },
  };

  /** Write a flag file on the Host. */
  const flag = (path: string, contents: string) => sshd.exec(`printf %s ${shQuote(contents)} > ${path} && chmod 0666 ${path}`);

  /** Run `line` at the start of the Login user's ~/.bashrc, which bash reads before every command the MCP server sends. */
  const shellFilesRun = (line: string) =>
    sshd.exec(`cp -p ${HOME}/.bashrc ${HOME}/.bashrc.orig && { printf '%s\\n' ${shQuote(line)}; /usr/bin/cat ${HOME}/.bashrc.orig; } > ${HOME}/.bashrc`);

  /** The private folders that ssh_put left in the Host's /tmp. */
  const workFolders = () => host.list("/tmp").filter((name) => name.startsWith("ssh-secrets-mcp-"));

  let remote = "";
  let fixture: Fixture | undefined;
  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
    sshd.exec(
      `/usr/bin/rm -rf ${FLAGS}/* ${HOME}/.ssh-secrets-mcp-backups /tmp/ssh-secrets-mcp-*${remote === "" ? "" : ` ${shQuote(remote)}`}`,
    );
    sshd.exec(`if [ -f ${HOME}/.bashrc.orig ]; then mv ${HOME}/.bashrc.orig ${HOME}/.bashrc; fi`);
    remote = "";
  });

  /** An MCP server with an open Connection to `example-host-4`, and a fresh, empty remote folder. */
  const connected = async (options: Partial<FixtureOptions> = {}) => {
    remote = asUser("mktemp -d /tmp/sst-files.XXXXXX").trim();
    fixture = await startFixture({
      config: "hosts:\n  example-host-4: { sudo: false }\n",
      sshConfig: sshd.hostBlock("example-host-4", USER, `  IdentityFile ${sshd.clientKey}\n  IdentitiesOnly yes`),
      ...options,
    });
    const result = await fixture.callTool("ssh_connect", { host: "example-host-4", address: sshd.address });
    expect(textOf(result)).toMatch(/^Connected/);
    return fixture;
  };

  describe("ssh_put", () => {
    test("uploads a new file with mode 0644, showing paths, size, SHA-256 and the owner, group and mode the Host reports, but not the contents", async () => {
      const f = await connected();
      await local.write(join(f.workDir, "app.conf"), "secret-looking contents\n");
      const target = join(remote, "app.conf");

      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

      expect(result.isError).toBeFalsy();
      expect(textOf(result)).toBe(
        `Uploaded ${join(f.workDir, "app.conf")} to example-host-4:${target} as ${USER}.\n` +
          `Size: 24 bytes. SHA-256: ${sha256("secret-looking contents\n")} (checked on the Host).\n` +
          `New file: owner ${USER}, group ${USER}, mode 0644.`,
      );
      expect(host.read(target)).toBe("secret-looking contents\n");
      expect(host.stat(target).mode).toBe(0o644);
    });

    test("a new file whose owner, group and mode cannot be read is removed, and the call fails with the reason stat gave, naming none", async () => {
      const f = await connected();
      await local.write(join(f.workDir, "app.conf"), "new\n");
      const target = join(remote, "app.conf");
      flag(STAT_FAILS_FLAG, `${target}\n`);

      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target, mode: "0600" });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        `ssh_put to example-host-4:${target} failed: stat: cannot stat '${target}': Permission denied\n` +
          `Cannot read the owner, group and mode of ${target}; removed the new file.`,
      );
      expect(host.list(remote)).toEqual([]);
    });

    test.each([
      ["nothing", ""],
      ["a mode that is not octal digits", "someone staff rw-r--r--\n"],
    ])("a new file is removed, and the call fails, when stat on the Host succeeds but prints %s", async (_, printed) => {
      const f = await connected();
      await local.write(join(f.workDir, "app.conf"), "new\n");
      const target = join(remote, "app.conf");
      flag(STAT_PRINTS_FLAG, `${target}\n${printed}`);

      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(`ssh_put to example-host-4:${target} failed: Cannot read the owner, group and mode of ${target}; removed the new file.`);
      expect(host.list(remote)).toEqual([]);
    });

    test("names an owner that looks like a file pattern as it is, not as the paths it matches on the Host", async () => {
      const f = await connected();
      await local.write(join(f.workDir, "app.conf"), "new\n");
      const target = join(remote, "app.conf");
      flag(STAT_PRINTS_FLAG, `${target}\n/* staff 644\n`);

      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

      expect(textOf(result)).toMatch(/\nNew file: owner \/\*, group staff, mode 0644\.$/);
    });

    test("fails without writing when the Host's stat takes neither the GNU nor the BSD form", async () => {
      const f = await connected();
      await local.write(join(f.workDir, "app.conf"), "new\n");
      const target = join(remote, "app.conf");
      flag(STAT_FAILS_FLAG, "/\n");

      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        `ssh_put to example-host-4:${target} failed: Cannot read the owner, group and mode of files on the Host: its stat takes neither -c (GNU) nor -f (BSD). ${target} was not changed.`,
      );
      expect(host.list(remote)).toEqual([]);
    });

    test("a file of exactly 100 MB is uploaded", async () => {
      const f = await connected();
      const big = join(f.workDir, "big");
      await local.write(big, "");
      await local.truncate(big, 100 * 1024 * 1024);
      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "big", remote_path: join(remote, "big") });
      expect(result.isError).toBeFalsy();
      expect(host.stat(join(remote, "big")).size).toBe(100 * 1024 * 1024);
    }, 60_000);

    test("uploads a copy of a hard-linked file, which has one link", async () => {
      const f = await connected();
      await local.write(join(f.dir, "original"), "contents\n");
      await local.link(join(f.dir, "original"), join(f.workDir, "linked"));
      await local.copy(join(f.workDir, "linked"), join(f.workDir, "copy"));

      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "copy", remote_path: join(remote, "copy") });

      expect(result.isError).toBeFalsy();
      expect(host.read(join(remote, "copy"))).toBe("contents\n");
    });

    test("a local path through a symlinked folder inside the working directory is followed", async () => {
      const f = await connected();
      await local.mkdir(join(f.workDir, "real"));
      await local.write(join(f.workDir, "real", "file"), "local\n");
      await local.symlink(join(f.workDir, "real"), join(f.workDir, "linked"));
      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "linked/file", remote_path: join(remote, "uploaded") });
      expect(result.isError).toBeFalsy();
      expect(textOf(result)).toContain(join(f.workDir, "real", "file"));
    });
  });

  /** The only backup folder the Host has: `~/.ssh-secrets-mcp-backups/<the time the Connection opened>/`, and that time. */
  const onlyBackup = () => {
    const root = `${HOME}/.ssh-secrets-mcp-backups`;
    const stamps = host.list(root);
    expect(stamps).toHaveLength(1);
    return { stamp: stamps[0] ?? "", dir: join(root, stamps[0] ?? "") };
  };

  describe("ssh_put over an existing file", () => {
    test("backs it up, overwrites it in place keeping inode and mode, and checks the SHA-256", async () => {
      const f = await connected();
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      host.chmod(target, "0640");
      const before = host.stat(target);
      await local.write(join(f.workDir, "app.conf"), "new contents\n");

      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

      expect(result.isError).toBeFalsy();
      const { stamp, dir } = onlyBackup();
      expect(stamp).toMatch(/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/);
      const backup = join(dir, target);
      expect(textOf(result)).toBe(
        `Uploaded ${join(f.workDir, "app.conf")} to example-host-4:${target} as ${USER}.\n` +
          `Size: 13 bytes. SHA-256: ${sha256("new contents\n")} (checked on the Host).\n` +
          `Backup of the old file: ${backup}. The file kept its owner ${USER}, group ${USER}, mode 0640.`,
      );
      const after = host.stat(target);
      expect(host.read(target)).toBe("new contents\n");
      expect(after.ino).toBe(before.ino);
      expect(after.mode).toBe(0o640);
      expect(host.read(backup)).toBe("old\n");
      expect(host.stat(backup).mode).toBe(0o640);
    });

    test("with mode fails without writing, naming the file's owner, group and mode", async () => {
      const f = await connected();
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      host.chmod(target, "0600");
      await local.write(join(f.workDir, "app.conf"), "new\n");

      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target, mode: "0644" });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        `ssh_put to example-host-4:${target} failed: REFUSED: ${target} exists (owner ${USER}, group ${USER}, mode 0600). ` +
          "mode is only for a new file: an existing file keeps its owner, group and mode. Nothing was written; leave out mode to overwrite it.",
      );
      expect(host.read(target)).toBe("old\n");
      expect(host.exists(`${HOME}/.ssh-secrets-mcp-backups`)).toBe(false);
    });

    test("whose owner, group and mode cannot be read fails without writing, with the reason stat gave", async () => {
      const f = await connected();
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      await local.write(join(f.workDir, "app.conf"), "new\n");
      flag(STAT_FAILS_FLAG, `${target}\n`);

      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        `ssh_put to example-host-4:${target} failed: stat: cannot stat '${target}': Permission denied\n` +
          `Cannot read the owner, group and mode of ${target}.`,
      );
      expect(host.read(target)).toBe("old\n");
      expect(host.exists(`${HOME}/.ssh-secrets-mcp-backups`)).toBe(false);
    });

    test.each([
      ["nothing", ""],
      ["a mode that is not octal digits", "someone staff rw-r--r--\n"],
    ])("fails without writing when stat on the Host succeeds but prints %s", async (_, printed) => {
      const f = await connected();
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      await local.write(join(f.workDir, "app.conf"), "new\n");
      flag(STAT_PRINTS_FLAG, `${target}\n${printed}`);

      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(`ssh_put to example-host-4:${target} failed: Cannot read the owner, group and mode of ${target}.`);
      expect(host.read(target)).toBe("old\n");
      expect(host.exists(`${HOME}/.ssh-secrets-mcp-backups`)).toBe(false);
    });
  });

  describe("ssh_put refuses on the Host", () => {
    test("a remote symlink, naming the real path", async () => {
      const f = await connected();
      host.write(join(remote, "real.conf"), "old\n");
      host.symlink(join(remote, "real.conf"), join(remote, "link.conf"));
      await local.write(join(f.workDir, "a"), "new\n");
      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "a", remote_path: join(remote, "link.conf") });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        `ssh_put to example-host-4:${join(remote, "link.conf")} failed: REFUSED: ${join(remote, "link.conf")} is a symlink to ${join(remote, "real.conf")}. Give the real path.`,
      );
      expect(host.read(join(remote, "real.conf"))).toBe("old\n");
    });

    test("a missing remote folder, which it does not create", async () => {
      const f = await connected();
      await local.write(join(f.workDir, "a"), "new\n");
      const target = join(remote, "missing", "a");
      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "a", remote_path: target });
      expect(textOf(result)).toBe(
        `ssh_put to example-host-4:${target} failed: The remote folder ${join(remote, "missing")} does not exist; ssh_put does not create folders. Create it first (mkdir -p, with ssh_run or ssh_run_sudo).`,
      );
      expect(host.exists(join(remote, "missing"))).toBe(false);
    });

    test.each([
      ["the file's folder", "private", "private/app.conf", "private"],
      ["a folder further up", "private/sub", "private/sub/app.conf", "private"],
      ["a folder with spaces, quotes and a pattern in its name", `a "b" 'c' * $d/sub`, `a "b" 'c' * $d/sub/app.conf`, `a "b" 'c' * $d`],
    ])("a path in a folder that the Login user cannot open: %s", async (_, folder, path, closed) => {
      const f = await connected();
      await local.write(join(f.workDir, "a"), "new\n");
      host.mkdir(join(remote, folder));
      sshd.exec(`chown root ${shQuote(join(remote, closed))} && chmod 0700 ${shQuote(join(remote, closed))}`);
      const target = join(remote, path);

      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "a", remote_path: target });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        `ssh_put to example-host-4:${target} failed: The Login user ${USER} cannot open the folder ${join(remote, closed)}, so it is not known if ${target} exists. ssh_put_sudo writes through sudo.`,
      );
      expect(sshd.exec(`ls -A ${shQuote(join(remote, folder))}`)).toBe("");
    });

    test.each([
      ["an absolute symlink", (dir: string) => `${dir}/private/sub`],
      ["a relative symlink", () => "other/../private/sub"],
    ])("a path through %s into a folder that the Login user cannot open, naming that folder", async (_, linkTo) => {
      const f = await connected();
      await local.write(join(f.workDir, "a"), "new\n");
      host.mkdir(join(remote, "private", "sub"));
      host.mkdir(join(remote, "other"));
      host.symlink(linkTo(remote), join(remote, "link"));
      sshd.exec(`chown root ${remote}/private && chmod 0700 ${remote}/private`);
      const target = join(remote, "link", "app.conf");

      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "a", remote_path: target });

      expect(textOf(result)).toContain(`failed: The Login user ${USER} cannot open the folder ${remote}`);
      expect(textOf(result)).toContain(`/private, so it is not known if ${target} exists. ssh_put_sudo writes through sudo.`);
    });

    test("a folder that is a symlink to nothing, or to itself, as missing", async () => {
      const f = await connected();
      await local.write(join(f.workDir, "a"), "new\n");
      host.symlink(join(remote, "missing"), join(remote, "nowhere"));
      host.symlink("loop", join(remote, "loop"));
      for (const name of ["nowhere", "loop"]) {
        const target = join(remote, name, "a");
        const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "a", remote_path: target });
        expect(textOf(result)).toContain(`failed: The remote folder ${join(remote, name)} does not exist; ssh_put does not create folders.`);
      }
    });

    test("a remote directory, suggesting ssh_run with tar", async () => {
      const f = await connected();
      await local.write(join(f.workDir, "a"), "new\n");
      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "a", remote_path: remote });
      expect(textOf(result)).toBe(
        `ssh_put to example-host-4:${remote} failed: ${remote} is a directory. File transfers copy single files only: pack a folder into an archive with ssh_run and tar.`,
      );
    });

    test("a remote FIFO", async () => {
      const f = await connected();
      await local.write(join(f.workDir, "a"), "new\n");
      const fifo = join(remote, "fifo");
      host.mkfifo(fifo);
      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "a", remote_path: fifo });
      expect(textOf(result)).toBe(`ssh_put to example-host-4:${fifo} failed: REFUSED: ${fifo} is not a regular file (a FIFO, device or socket).`);
    });
  });

  /** Make `program` sleep on the Host, for every call or only when `stdinFile` is its stdin. */
  const slow = (program: string, stdinFile?: string) => flag(SLOW_FLAG, stdinFile === undefined ? `${program}\n` : `${program} ${stdinFile}\n`);

  /** Wait until `check` passes, for at most `ms`. */
  const eventuallyWithin = async (ms: number, check: () => void) => {
    for (let i = 0; ; i++) {
      try {
        return check();
      } catch (error) {
        if (i >= ms / 100) throw error;
        await Effect.runPromise(Effect.sleep("100 millis"));
      }
    }
  };

  /** Wait until `check` passes, for at most 10 s. */
  const eventually = (check: () => void) => eventuallyWithin(10_000, check);

  const fast = { transferTimeoutMs: 1500 };

  /** Kill the master of the MCP server's only Connection, from outside the MCP server: its socket file stays behind. */
  const killMaster = async (f: Fixture) => {
    const [socket] = await f.sockets();
    const check = spawnSync("/usr/bin/ssh", ["-F", "/dev/null", "-O", "check", "-o", `ControlPath=${join(f.socketDir, socket ?? "")}`, "x"], { encoding: "utf8" });
    process.kill(Number(/pid=(\d+)/.exec(check.stderr)?.[1]), "SIGKILL");
  };

  /** Stop the MCP server's running ssh client, not its master, with a signal that the MCP server did not send. */
  const killClient = (f: Fixture, signal: "KILL" | "TERM") => spawnSync("pkill", [`-${signal}`, "-f", `ControlMaster=no.*ControlPath=${f.socketDir}/`]);

  /** The fake programs running on the Host, one per line. */
  const slowedPrograms = () => sshd.exec("pgrep -a -f '^/bin/sh /usr/local/bin/' || true").trim();

  /** No stopped ssh_put script is still running on the Host: the slowed fake program would still be waiting. */
  const noScriptLeft = () => expect(slowedPrograms()).toBe("");

  /** Stop slowing the fake programs, and end the waits that have started. */
  const wakeSlowed = () =>
    sshd.exec(`/usr/bin/rm -f ${SLOW_FLAG}; for p in $(pgrep -f '^/bin/sh /usr/local/bin/'); do pkill -P "$p" sleep; done; true`);

  describe("ssh_put stopped half way", () => {
    test("on timeout, restores the backup of an existing file, in place", async () => {
      const f = await connected(fast);
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      const inode = host.stat(target).ino;
      await local.write(join(f.workDir, "app.conf"), "new\n");
      // The SHA-256 check of the written file hangs: the file has been overwritten by then.
      slow("sha256sum", target);

      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

      expect(result.isError).toBe(true);
      const backup = join(onlyBackup().dir, target);
      expect(textOf(result)).toBe(`ssh_put to example-host-4:${target} timed out after 1.5 s. Restored ${target} from the backup ${backup}.`);
      expect(host.read(target)).toBe("old\n");
      expect(host.stat(target).ino).toBe(inode);
      expect(workFolders()).toEqual([]);
      noScriptLeft();
    });

    test("on timeout, removes a new file", async () => {
      const f = await connected(fast);
      const target = join(remote, "new.conf");
      await local.write(join(f.workDir, "new.conf"), "new\n");
      slow("sha256sum", target);

      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "new.conf", remote_path: target });

      expect(textOf(result)).toBe(`ssh_put to example-host-4:${target} timed out after 1.5 s. Removed the new file ${target}.`);
      expect(host.exists(target)).toBe(false);
      expect(workFolders()).toEqual([]);
      noScriptLeft();
    });

    test("on timeout during the upload, leaves the remote file unchanged", async () => {
      const f = await connected(fast);
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      await local.write(join(f.workDir, "app.conf"), "new\n");
      slow("cat");

      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

      expect(textOf(result)).toBe(`ssh_put to example-host-4:${target} timed out after 1.5 s. ${target} was not changed.`);
      expect(host.read(target)).toBe("old\n");
      expect(host.exists(`${HOME}/.ssh-secrets-mcp-backups`)).toBe(false);
    });

    test("on timeout in the checks of the remote path, stops the script, and leaves the remote file unchanged", async () => {
      const f = await connected(fast);
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      await local.write(join(f.workDir, "app.conf"), "new\n");
      // The script waits in its first stat, before it checks the remote path.
      slow("stat");

      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

      expect(textOf(result)).toBe(`ssh_put to example-host-4:${target} timed out after 1.5 s. ${target} was not changed.`);
      noScriptLeft();
      expect(workFolders()).toEqual([]);
      expect(host.read(target)).toBe("old\n");
    });

    test("on timeout before the script started, finds no work folder and undoes nothing", async () => {
      const f = await connected(fast);
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      await local.write(join(f.workDir, "app.conf"), "new\n");
      // The Login user's shell files stall the write's command, and never start the script.
      shellFilesRun(`case $BASH_EXECUTION_STRING in *want=*) exec sleep 5;; esac`);

      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

      expect(textOf(result)).toBe(
        `ssh_put to example-host-4:${target} timed out after 1.5 s. The remote step had already ended, or had not started, so there was nothing to undo; check ${target}.`,
      );
      expect(host.read(target)).toBe("old\n");
    });

    test("when the tool call is aborted, restores the backup of an existing file", async () => {
      const f = await connected();
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      await local.write(join(f.workDir, "app.conf"), "new\n");
      slow("sha256sum", target);

      const abort = new AbortController();
      const call = f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target }, abort.signal);
      await eventually(() => expect(host.read(target)).toBe("new\n"));
      abort.abort();
      await expect(call).rejects.toThrow();

      await eventually(() => {
        expect(host.read(target)).toBe("old\n");
        expect(workFolders()).toEqual([]);
      });
      noScriptLeft();
    });
  });

  const backupRoot = `${HOME}/.ssh-secrets-mcp-backups`;
  const FIRST_FOLDER = "1970-01-01T00-00-00-000Z";
  const SECOND_FOLDER = "1970-01-01T00-00-01-000Z";

  const put = async (f: Fixture, target: string, contents: string) => {
    await local.write(join(f.workDir, "app.conf"), contents);
    return f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });
  };

  const temporaryFolder = `${FIRST_FOLDER}-temporary-[0-9a-f]{16}`;

  describe("ssh_put keeps one backup folder for each Connection", () => {
    test("two uploads of a file keep it as it was before the first, in the folder named after the time the Connection opened", async () => {
      const clock = testClock();
      const f = await connected({ clock });
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      host.chmod(target, "0640");
      await Effect.runPromise(clock.adjust(60_000));

      expect((await put(f, target, "first\n")).isError).toBeFalsy();
      const result = await put(f, target, "second\n");

      const backup = join(backupRoot, FIRST_FOLDER, target);
      expect(textOf(result)).toBe(
        `Uploaded ${join(f.workDir, "app.conf")} to example-host-4:${target} as ${USER}.\n` +
          `Size: 7 bytes. SHA-256: ${sha256("second\n")} (checked on the Host).\n` +
          `The backup from before this Connection first changed the file stays in ${backup}. The file kept its owner ${USER}, group ${USER}, mode 0640.`,
      );
      expect(host.read(target)).toBe("second\n");
      expect(host.list(backupRoot)).toEqual([FIRST_FOLDER]);
      expect(host.read(backup)).toBe("old\n");
    });

    test("a later upload whose write fails restores the file as it was before that upload, and leaves the first backup unchanged", async () => {
      const f = await connected({ clock: testClock() });
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      expect((await put(f, target, "first\n")).isError).toBeFalsy();
      flag(FAIL_FLAG, `cat >${target}\n`);

      const result = await put(f, target, "second\n");

      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(
        new RegExp(
          `^ssh_put to example-host-4:${target} failed: Writing ${target} failed; restored the old file from the temporary backup ` +
            `${join(backupRoot, FIRST_FOLDER)}-temporary-[0-9a-f]{16}${target}, then deleted it\\.$`,
        ),
      );
      expect(host.read(target)).toBe("first\n");
      expect(host.list(backupRoot)).toEqual([FIRST_FOLDER]);
      expect(host.read(join(backupRoot, FIRST_FOLDER, target))).toBe("old\n");
    });

    test("a later upload that times out restores the file as it was before that upload, and leaves the first backup unchanged", async () => {
      const f = await connected({ ...fast, clock: testClock() });
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      expect((await put(f, target, "first\n")).isError).toBeFalsy();
      slow("sha256sum", target);

      const result = await put(f, target, "second\n");

      expect(textOf(result)).toMatch(
        new RegExp(
          `^ssh_put to example-host-4:${target} timed out after 1\\.5 s\\. Restored ${target} from the temporary backup ` +
            `${join(backupRoot, FIRST_FOLDER)}-temporary-[0-9a-f]{16}${target}, then deleted it\\.$`,
        ),
      );
      expect(host.read(target)).toBe("first\n");
      expect(host.list(backupRoot)).toEqual([FIRST_FOLDER]);
      expect(host.read(join(backupRoot, FIRST_FOLDER, target))).toBe("old\n");
      expect(workFolders()).toEqual([]);
      noScriptLeft();
    });

    test("a later upload that times out after it deleted its temporary backup keeps the file as written, and names no deleted backup", async () => {
      const f = await connected({ ...fast, clock: testClock() });
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      expect((await put(f, target, "first\n")).isError).toBeFalsy();
      slow("rm", "temporary");

      const result = await put(f, target, "second\n");

      expect(textOf(result)).toBe(
        `ssh_put to example-host-4:${target} timed out after 1.5 s. The remote step had already ended, so there was nothing to undo; check ${target}.`,
      );
      expect(host.read(target)).toBe("second\n");
      expect(host.list(backupRoot)).toEqual([FIRST_FOLDER]);
      expect(workFolders()).toEqual([]);
      noScriptLeft();
    });

    test("a later upload whose Connection vanishes during the write: the Host's script restores the file, and deletes the temporary backup and its work folder", async () => {
      const f = await connected({ clock: testClock() });
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      expect((await put(f, target, "first\n")).isError).toBeFalsy();
      await local.write(join(f.workDir, "app.conf"), "second\n");
      // The SHA-256 check of the written file hangs: the file has been overwritten by then.
      slow("sha256sum", target);

      const call = f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });
      await eventually(() => expect(host.read(target)).toBe("second\n"));
      await killMaster(f);
      expect((await call).isError).toBe(true);

      // The slowed sha256sum wakes after 10 s; the script then cannot print its last line.
      await eventuallyWithin(20_000, () => {
        expect(host.read(target)).toBe("first\n");
        expect(workFolders()).toEqual([]);
        expect(host.list(backupRoot)).toEqual([FIRST_FOLDER]);
      });
      noScriptLeft();
    }, 40_000);

    /** The private work folder of the only ssh_put on the Host, and the random part of its name. */
    const workFolder = () => {
      const [work] = workFolders();
      return { work: join("/tmp", work ?? ""), id: work?.replace(/^ssh-secrets-mcp-put-/, "") ?? "" };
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
      host.write(target, "old\n");
      await local.write(join(f.workDir, "app.conf"), "new\n");
      slow("sha256sum", target);

      const call = f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });
      await eventually(() => expect(host.read(target)).toBe("new\n"));
      const { id } = workFolder();
      await killMaster(f);
      const result = await call;
      wakeSlowed();
      await eventually(() => noScriptLeft());

      expect(textOf(result)).toBe(
        `The Connection to 'example-host-4' vanished while ${target} was being written, and ssh did not log in again. ${writeOutcome(target, id)} ` +
          `Call ssh_connect to open a new Connection.\n${copyLeft(id)}`,
      );
    });

    // ssh catches SIGTERM and exits with 255.
    test.each([
      ["KILL", "the local ssh client was stopped by a signal"],
      ["TERM", "exit 255"],
    ] as const)("when SIG%s stops the local ssh client during the write, the error says what the file may be, and names the copy on its own line", async (signal, reason) => {
      const f = await connected({ clock: testClock() });
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      await local.write(join(f.workDir, "app.conf"), "new\n");
      slow("sha256sum", target);

      const call = f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });
      await eventually(() => expect(host.read(target)).toBe("new\n"));
      const { id } = workFolder();
      killClient(f, signal);
      const result = await call;
      wakeSlowed();
      await eventually(() => noScriptLeft());

      expect(textOf(result)).toBe(
        `ssh_put to example-host-4:${target} failed: ${reason}. ${writeOutcome(target, id)}\n${copyLeft(id)}`,
      );
    });

    test.each([
      ["prints an error", "", (work: string) => `rm: cannot remove '${work}': Permission denied`],
      ["prints none", "exec 2>/dev/null; ", () => "exit 1"],
    ])("on timeout, when the command that undoes the write fails and %s, the error gives the reason, says what the file may be, and names the copy", async (_, silence, reason) => {
      const f = await connected({ ...fast, clock: testClock() });
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      await local.write(join(f.workDir, "app.conf"), "new\n");
      slow("sha256sum", target);
      // Undoing removes the script's work folder last.
      flag(RM_FAILS_FLAG, "/tmp/ssh-secrets-mcp-put-\n");
      shellFilesRun(`case $BASH_EXECUTION_STRING in *not_undone*) ${silence}:;; esac`);

      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

      const { work, id } = workFolder();
      expect(textOf(result)).toBe(
        `ssh_put to example-host-4:${target} timed out after 1.5 s. Undoing the write failed (${reason(work)}). ${writeOutcome(target, id)}\n${copyLeft(id)}`,
      );
    });

    // The test changes the mode of the control socket, which root ignores.
    test.skipIf(runsAsRoot)("when the MCP server cannot tell whether the Connection vanished during the write, the error says what the file may be", async () => {
      const f = await connected({ clock: testClock() });
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      await local.write(join(f.workDir, "app.conf"), "new\n");
      slow("sha256sum", target);
      const socket = join(f.socketDir, (await f.sockets())[0] ?? "");

      const call = f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });
      await eventually(() => expect(host.read(target)).toBe("new\n"));
      const { work, id } = workFolder();
      // ssh -O check is refused the socket, and the write's ssh exits with 255 when its process group on the Host is killed.
      await local.chmod(socket, 0o000);
      let result;
      try {
        sshd.exec(`kill -KILL -${Number(host.read(join(work, "group")).split(" ")[0])}`);
        result = await call;
      } finally {
        await local.chmod(socket, 0o600);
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
        new RegExp(`\\nNo backup: this Connection created the file\\. The file kept its owner ${USER}, group ${USER}, mode 0644\\.$`),
      );
      expect(host.read(target)).toBe("second\n");
      expect(host.list(backupRoot)).toEqual([]);
    });

    test("two uploads of a file at once run one after the other, and only the first keeps a backup", async () => {
      const f = await connected({ clock: testClock() });
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      await local.write(join(f.workDir, "a.conf"), "a\n");
      await local.write(join(f.workDir, "b.conf"), "b\n");
      slow("cat");

      const calls = ["a.conf", "b.conf"].map((local) =>
        f.callTool("ssh_put", { host: "example-host-4", local_path: local, remote_path: target }),
      );
      // The first upload waits in the slowed cat; run at once, the second would wait there too.
      await eventually(() => expect(slowedPrograms()).not.toBe(""));
      await Effect.runPromise(Effect.sleep("500 millis"));
      wakeSlowed();
      const texts = (await Promise.all(calls)).map(textOf);

      const backup = join(backupRoot, FIRST_FOLDER, target);
      const made = texts.filter((text) => text.includes(`\nBackup of the old file: ${backup}. `));
      const named = texts.filter((text) => text.includes(`\nThe backup from before this Connection first changed the file stays in ${backup}. `));
      expect([made.length, named.length]).toEqual([1, 1]);
      const [second] = named;
      expect(host.read(target)).toBe(second?.startsWith(`Uploaded ${join(f.workDir, "a.conf")} `) ? "a\n" : "b\n");
      expect(host.read(backup)).toBe("old\n");
      expect(host.list(backupRoot)).toEqual([FIRST_FOLDER]);
    });

    test("an upload whose time runs out while it waits for another upload of the file fails without starting", async () => {
      const clock = testClock();
      const f = await connected({ clock });
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      await local.write(join(f.workDir, "a.conf"), "a\n");
      await local.write(join(f.workDir, "b.conf"), "b\n");
      slow("cat");

      const calls = ["a.conf", "b.conf"].map((local) =>
        f.callTool("ssh_put", { host: "example-host-4", local_path: local, remote_path: target }),
      );
      // One upload waits in the slowed cat, the other for the lock; the waiting one's 120 s then run out.
      await eventually(() => expect(slowedPrograms()).not.toBe(""));
      await Effect.runPromise(Effect.sleep("500 millis"));
      await Effect.runPromise(clock.adjust(120_000));
      wakeSlowed();
      const results = await Promise.all(calls);

      const failed = results.filter((result) => result.isError === true).map(textOf);
      expect(failed).toEqual([
        `ssh_put to example-host-4:${target} timed out after 120 s waiting for another upload of ${target} on this Connection. ${target} was not changed.`,
      ]);
      const done = results.find((result) => result.isError !== true);
      expect(host.read(target)).toBe(done && textOf(done).startsWith(`Uploaded ${join(f.workDir, "a.conf")} `) ? "a\n" : "b\n");
      expect(workFolders()).toEqual([]);
    });

    test("a backup made by a first upload that then failed stays the first backup", async () => {
      const f = await connected({ clock: testClock() });
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      flag(FAIL_FLAG, `cat >${target}\n`);
      const backup = join(backupRoot, FIRST_FOLDER, target);
      expect(textOf(await put(f, target, "first\n"))).toBe(
        `ssh_put to example-host-4:${target} failed: Writing ${target} failed; restored the old file from the backup ${backup}.`,
      );

      const result = await put(f, target, "second\n");

      expect(textOf(result)).toMatch(new RegExp(`\\nThe backup from before this Connection first changed the file stays in ${backup}\\. `));
      expect(host.read(backup)).toBe("old\n");
      expect(host.list(backupRoot)).toEqual([FIRST_FOLDER]);
    });

    test("a file whose first upload created it, then failed and removed it, does not count as created by the Connection", async () => {
      const f = await connected({ clock: testClock() });
      const target = join(remote, "app.conf");
      flag(FAIL_FLAG, `cat >${target}\n`);
      expect(textOf(await put(f, target, "first\n"))).toBe(`ssh_put to example-host-4:${target} failed: Writing ${target} failed; removed the new file.`);
      host.write(target, "written by someone else\n");

      const result = await put(f, target, "second\n");

      const backup = join(backupRoot, FIRST_FOLDER, target);
      expect(textOf(result)).toMatch(new RegExp(`\\nBackup of the old file: ${backup}\\. `));
      expect(host.read(backup)).toBe("written by someone else\n");
    });

    test("a first upload that ended before its backup leaves the first backup to the next upload", async () => {
      const f = await connected({ ...fast, clock: testClock() });
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      slow("cat");
      expect(textOf(await put(f, target, "first\n"))).toBe(`ssh_put to example-host-4:${target} timed out after 1.5 s. ${target} was not changed.`);
      sshd.exec(`/usr/bin/rm -f ${SLOW_FLAG}`);

      const result = await put(f, target, "second\n");

      const backup = join(backupRoot, FIRST_FOLDER, target);
      expect(textOf(result)).toMatch(new RegExp(`\\nBackup of the old file: ${backup}\\. `));
      expect(host.read(backup)).toBe("old\n");
    });

    test("something other than a regular file in place of the first backup fails the call without writing", async () => {
      const f = await connected({ clock: testClock() });
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      const backup = join(backupRoot, FIRST_FOLDER, target);
      host.mkdir(dirname(backup));
      host.symlink(join(remote, "missing"), backup);

      const result = await put(f, target, "new\n");

      expect(textOf(result)).toBe(
        `ssh_put to example-host-4:${target} failed: The backup to ${backup} failed: it exists and is not a regular file; ${target} was not changed.`,
      );
      expect(host.read(target)).toBe("old\n");
    });

    test("a later upload that is aborted restores the file as it was before that upload, and leaves the first backup unchanged", async () => {
      const f = await connected({ clock: testClock() });
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      expect((await put(f, target, "first\n")).isError).toBeFalsy();
      await local.write(join(f.workDir, "app.conf"), "second\n");
      slow("sha256sum", target);

      const abort = new AbortController();
      const call = f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target }, abort.signal);
      await eventually(() => expect(host.read(target)).toBe("second\n"));
      abort.abort();
      await expect(call).rejects.toThrow();

      await eventually(() => {
        expect(host.read(target)).toBe("first\n");
        expect(workFolders()).toEqual([]);
        expect(host.list(backupRoot)).toEqual([FIRST_FOLDER]);
      });
      expect(host.read(join(backupRoot, FIRST_FOLDER, target))).toBe("old\n");
      noScriptLeft();
    });

    test("a later upload whose write fails and whose restoring fails keeps the temporary backup, and names it", async () => {
      const f = await connected({ clock: testClock() });
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      expect((await put(f, target, "first\n")).isError).toBeFalsy();
      flag(FAIL_FLAG, `cat >${target}\ncat >${target}\n`);

      const result = await put(f, target, "second\n");

      const kept = new RegExp(
        `^ssh_put to example-host-4:${target} failed: Writing ${target} failed; RESTORING FAILED: ${target} may be damaged\\. ` +
          `The old file is in (${join(backupRoot, temporaryFolder)}${target})\\.$`,
      ).exec(textOf(result))?.[1];
      expect(kept).toBeDefined();
      expect(host.read(kept ?? "")).toBe("first\n");
      expect(host.read(join(backupRoot, FIRST_FOLDER, target))).toBe("old\n");
    });

    test("a temporary backup that cannot be deleted is named in the result", async () => {
      const f = await connected({ clock: testClock() });
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      expect((await put(f, target, "first\n")).isError).toBeFalsy();
      flag(RM_FAILS_FLAG, `${join(backupRoot, FIRST_FOLDER)}-temporary-\n`);

      const result = await put(f, target, "second\n");

      const left = new RegExp(`\\nThe temporary backup (${join(backupRoot, temporaryFolder)}) could not be deleted\\.$`).exec(textOf(result))?.[1];
      expect(left).toBeDefined();
      expect(host.read(join(left ?? "", target))).toBe("first\n");
      expect(host.read(target)).toBe("second\n");
    });

    test("a temporary backup that cannot be deleted after restoring is named in the error", async () => {
      const f = await connected({ clock: testClock() });
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      expect((await put(f, target, "first\n")).isError).toBeFalsy();
      flag(RM_FAILS_FLAG, `${join(backupRoot, FIRST_FOLDER)}-temporary-\n`);
      flag(FAIL_FLAG, `cat >${target}\n`);

      const result = await put(f, target, "second\n");

      expect(textOf(result)).toMatch(
        new RegExp(
          `\\nWriting ${target} failed; restored the old file from the temporary backup ` +
            `${join(backupRoot, temporaryFolder)}${target}; deleting it failed\\.$`,
        ),
      );
      expect(host.read(target)).toBe("first\n");
    });

    test("a new Connection backs up into a new folder, named after the time it opened", async () => {
      const clock = testClock();
      const f = await connected({ clock });
      const target = join(remote, "app.conf");
      host.write(target, "old\n");
      expect((await put(f, target, "first\n")).isError).toBeFalsy();
      await f.callTool("ssh_close", { host: "example-host-4" });
      await Effect.runPromise(clock.adjust(1000));
      expect(textOf(await f.callTool("ssh_connect", { host: "example-host-4", address: sshd.address }))).toMatch(/^Connected/);

      const result = await put(f, target, "second\n");

      const backup = join(backupRoot, SECOND_FOLDER, target);
      expect(textOf(result)).toMatch(new RegExp(`\\nBackup of the old file: ${backup}\\. `));
      expect(host.list(backupRoot).sort()).toEqual([FIRST_FOLDER, SECOND_FOLDER]);
      expect(host.read(join(backupRoot, FIRST_FOLDER, target))).toBe("old\n");
      expect(host.read(backup)).toBe("first\n");
    });
  });
});
