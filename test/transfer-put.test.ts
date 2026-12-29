/**
 * ssh_put as the Login user, on the Docker sshd: a Linux Host, as `id-transfer-linux-host` requires. `keyuser` logs
 * in with the test key. Fake `cat`, `sha256sum` and `stat` in /usr/local/bin come before the real ones on the
 * Login user's PATH; files in /opt/sst switch them to slow or failing mode. Tests read and write the Host's files as
 * `keyuser` with `docker exec`, outside any Connection.
 */
import { join } from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Effect, FileSystem } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { shQuote } from "../src/shell.ts";
import { type DockerSshd, dockerImageAvailable, startDockerSshd } from "./docker-sshd.ts";
import { type Fixture, type FixtureOptions, startFixture, textOf } from "./fixture.ts";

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

/** `stat` prints what the flag holds. Only in the GNU form (-c): the BSD form runs the real stat, as it would on a real Host. */
const FAKE_STAT = [
  "#!/bin/sh",
  "for a; do last=$a; done",
  `if [ "$1" = -c ] && [ -f ${STAT_PRINTS_FLAG} ] && [ "$(head -n 1 ${STAT_PRINTS_FLAG})" = "$last" ]; then`,
  `  tail -n +2 ${STAT_PRINTS_FLAG}; exit 0`,
  "fi",
  'exec /usr/bin/stat "$@"',
  "",
].join("\n");

const FAKES: ReadonlyArray<readonly [string, string]> = [
  ["cat", slowOrFailing("cat")],
  ["sha256sum", slowOrFailing("sha256sum")],
  ["stat", FAKE_STAT],
];

/** Run `use` with the local machine's file system. */
const onLocal = <A, E>(use: (fs: FileSystem.FileSystem) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* use(yield* FileSystem.FileSystem);
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  );

/** The local machine's files: the working directory's. */
const local = {
  write: (path: string, data: string) => onLocal((fs) => fs.writeFileString(path, data)),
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
    chmod: (path: string, mode: string) => asUser(`chmod ${mode} -- ${shQuote(path)}`),
    symlink: (target: string, path: string) => asUser(`ln -s -- ${shQuote(target)} ${shQuote(path)}`),
    /** Inode, permission bits and size. */
    stat: (path: string) => {
      const [ino, mode, size] = asUser(`/usr/bin/stat -c '%i %a %s' -- ${shQuote(path)}`).trim().split(" ");
      return { ino, mode: Number.parseInt(mode ?? "", 8), size: Number(size) };
    },
  };

  /** Write a flag file on the Host. */
  const flag = (path: string, contents: string) => sshd.exec(`printf %s ${shQuote(contents)} > ${path} && chmod 0666 ${path}`);

  let remote = "";
  let fixture: Fixture | undefined;
  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
    sshd.exec(
      `/usr/bin/rm -rf ${FLAGS}/* ${HOME}/.ssh-secrets-mcp-backups /tmp/ssh-secrets-mcp-* /tmp/sst-meanwhile*${remote === "" ? "" : ` ${shQuote(remote)}`}`,
    );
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
    test("names an owner that looks like a file pattern as it is, not as the paths it matches on the Host", async () => {
      const f = await connected();
      await local.write(join(f.workDir, "app.conf"), "new\n");
      const target = join(remote, "app.conf");
      flag(STAT_PRINTS_FLAG, `${target}\n/* staff 644\n`);

      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

      expect(textOf(result)).toMatch(/\nNew file: owner \/\*, group staff, mode 0644\.$/);
    });

    test("names the whole path of a backup whose file name holds a Unicode line separator", async () => {
      const f = await connected();
      await local.write(join(f.workDir, "app.conf"), "new\n");
      const target = join(remote, "app\u2028new-file false");
      host.write(target, "old\n");

      const result = await f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });

      const backup = /Backup of the old file: (.*)\. The file kept/s.exec(textOf(result))?.[1] ?? textOf(result);
      expect(backup.endsWith(target), backup).toBe(true);
      expect(host.read(backup)).toBe("old\n");
    });
  });

  describe("ssh_put refuses on the Host", () => {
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

  /** The fake programs running on the Host, one per line. */
  const slowedPrograms = () => sshd.exec("pgrep -a -f '^/bin/sh /usr/local/bin/' || true").trim();

  /** Stop slowing the fake programs, and end the waits that have started. */
  const wakeSlowed = () =>
    sshd.exec(`/usr/bin/rm -f ${SLOW_FLAG}; for p in $(pgrep -f '^/bin/sh /usr/local/bin/'); do pkill -P "$p" sleep; done; true`);

  const put = async (f: Fixture, target: string, contents: string) => {
    await local.write(join(f.workDir, "app.conf"), contents);
    return f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });
  };

  /** Upload to `target`, and run `change` on the Host as root while the file is on its way. */
  const putWhile = async (target: string, change: string) => {
    const f = await connected();
    await local.write(join(f.workDir, "app.conf"), "new\n");
    slow("cat");
    const call = f.callTool("ssh_put", { host: "example-host-4", local_path: "app.conf", remote_path: target });
    await eventually(() => expect(slowedPrograms()).not.toBe(""));
    sshd.exec(change);
    wakeSlowed();
    return call;
  };

  /** The result without the line of the shell whose `sleep` `wakeSlowed` ended. */
  const withoutWaking = (result: CallToolResult) => textOf(result).replace(" failed: Terminated\n", " failed: ");

  describe("ssh_put and a remote file that changes during the upload", () => {
    test("a file that got a mode which the write would lose is not written", async () => {
      const target = "/tmp/sst-meanwhile";
      sshd.exec(`printf old > ${target} && chown ${USER}:daemon ${target} && chmod 0755 ${target}`);
      const result = await putWhile(target, `chmod 2755 ${target}`);
      expect(withoutWaking(result)).toContain(` failed: ${target} (owner ${USER}, group daemon, mode 2755) would lose its mode when the Login user ${USER} writes it.`);
      expect(host.read(target)).toBe("old");
      expect(host.stat(target).mode).toBe(0o2755);
    });

    test("a file that lost setuid does not get it back", async () => {
      const target = "/tmp/sst-meanwhile";
      sshd.exec(`printf old > ${target} && chown ${USER}:${USER} ${target} && chmod 4755 ${target}`);
      const result = await putWhile(target, `chmod 0755 ${target}`);
      expect(textOf(result)).toMatch(/ The file kept its owner \S+, group \S+, mode 0755\.$/);
      expect(host.read(target)).toBe("new\n");
      expect(host.stat(target).mode).toBe(0o755);
    });
  });

  describe("ssh_put restores a setuid and setgid file with its mode", () => {
    const setuidFile = () => {
      const target = join(remote, "tool");
      host.write(target, "old\n");
      host.chmod(target, "6755");
      return target;
    };

    test("when writing it fails, from the backup and from a temporary backup", async () => {
      const f = await connected();
      const target = setuidFile();
      for (const from of ["the backup", "the temporary backup"]) {
        flag(FAIL_FLAG, `cat >${target}\n`);
        const result = await put(f, target, "new\n");
        expect(textOf(result)).toContain(`failed: Writing ${target} failed; restored the old file from ${from} `);
        expect(host.read(target)).toBe("old\n");
        expect(host.stat(target).mode).toBe(0o6755);
      }
    });

    test("on timeout, from the backup and from a temporary backup", async () => {
      const f = await connected({ transferTimeoutMs: 3000 });
      const target = setuidFile();
      for (const from of ["the backup", "the temporary backup"]) {
        slow("sha256sum", target);
        const result = await put(f, target, "new\n");
        expect(textOf(result)).toContain(`timed out after 3 s. Restored ${target} from ${from} `);
        expect(host.read(target)).toBe("old\n");
        expect(host.stat(target).mode).toBe(0o6755);
      }
    });
  });
});
