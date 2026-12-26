/**
 * ssh_get as the Login user, on the Docker sshd: a Linux Host, as `id-transfer-linux-host` requires. `keyuser` logs
 * in with the test key. A fake `cat` in /usr/local/bin comes before the real one on the Login user's PATH; while
 * /opt/sst/slow names it, it sleeps first. Tests read and write the Host's files as `keyuser` with `docker exec`,
 * outside any Connection. The refusals that come before the Host is reached are in transfer.test.ts.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, FileSystem, Option } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { shQuote } from "../src/shell.ts";
import { type DockerSshd, dockerImageAvailable, startDockerSshd } from "./docker-sshd.ts";
import { failingFileSystem } from "./failing-file-system.ts";
import { type Fixture, type FixtureOptions, startFixture, textOf } from "./fixture.ts";

const USER = "keyuser";
const FLAGS = "/opt/sst";

/** While this file exists and a line of it is `cat`, the fake `cat` sleeps before running the real one. */
const SLOW_FLAG = `${FLAGS}/slow`;

const FAKE_CAT = ["#!/bin/sh", `if [ -f ${SLOW_FLAG} ] && grep -qxF cat ${SLOW_FLAG}; then sleep 10; fi`, 'exec /usr/bin/cat "$@"', ""].join(
  "\n",
);

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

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
  read: (path: string) => onLocal((fs) => fs.readFileString(path)),
  list: (dir: string) => onLocal((fs) => fs.readDirectory(dir)),
  exists: (path: string) => onLocal((fs) => fs.exists(path)),
  link: (existing: string, path: string) => onLocal((fs) => fs.link(existing, path)),
  mkdir: (path: string) => onLocal((fs) => fs.makeDirectory(path)),
  symlink: (target: string, path: string) => onLocal((fs) => fs.symlink(target, path)),
  /** Hard links and permission bits. */
  stat: (path: string) =>
    onLocal((fs) => fs.stat(path)).then((info) => ({ nlink: Option.getOrUndefined(info.nlink), mode: info.mode & 0o7777 })),
};

/** Wait until `check` passes, for at most 10 s. */
const eventually = async (check: () => void) => {
  for (let i = 0; ; i++) {
    try {
      return check();
    } catch (error) {
      if (i >= 100) throw error;
      await Effect.runPromise(Effect.sleep("100 millis"));
    }
  }
};

describe.skipIf(!dockerImageAvailable())("ssh_get on a Linux Host (Docker sshd)", () => {
  let sshd: DockerSshd;
  beforeAll(async () => {
    sshd = await startDockerSshd();
    sshd.exec(`install -d -m 0777 ${FLAGS}`);
    sshd.exec(`printf %s ${shQuote(FAKE_CAT)} > /usr/local/bin/cat && chmod 0755 /usr/local/bin/cat`);
  }, 60_000);
  afterAll(async () => {
    await sshd?.stop();
  });

  /** Run a shell command on the Host as the Login user, outside any Connection, with the real programs. */
  const asUser = (command: string) => sshd.exec(`runuser -u ${USER} -- sh -c ${shQuote(command)}`);

  /** The Host's files, written as the Login user. */
  const host = {
    write: (path: string, contents: string) => asUser(`printf %s ${shQuote(contents)} > ${shQuote(path)}`),
    symlink: (target: string, path: string) => asUser(`ln -s -- ${shQuote(target)} ${shQuote(path)}`),
    mkfifo: (path: string) => asUser(`mkfifo -- ${shQuote(path)}`),
    truncate: (path: string, length: number) => asUser(`truncate -s ${length} -- ${shQuote(path)}`),
  };

  /** Make the fake `cat` sleep on the Host. */
  const slowCat = () => sshd.exec(`printf 'cat\\n' > ${SLOW_FLAG} && chmod 0666 ${SLOW_FLAG}`);

  /** The slowed fake `cat` processes running on the Host, one per line. */
  const slowedCats = () => sshd.exec("pgrep -a -f '^/bin/sh /usr/local/bin/cat' || true").trim();

  let remote = "";
  let fixture: Fixture | undefined;
  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
    sshd.exec(`/usr/bin/rm -rf ${SLOW_FLAG}${remote === "" ? "" : ` ${shQuote(remote)}`}; for p in $(pgrep -f '^/bin/sh /usr/local/bin/'); do pkill -P "$p" sleep; done; true`);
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

  describe("ssh_get", () => {
    test("downloads a file, showing paths, size and SHA-256 but not the contents", async () => {
      const f = await connected();
      const source = join(remote, "app.log");
      host.write(source, "line one\nline two\n");
      const result = await f.callTool("ssh_get", { host: "example-host-4", remote_path: source, local_path: "app.log" });
      expect(result.isError).toBeFalsy();
      expect(textOf(result)).toBe(
        `Downloaded example-host-4:${source} as ${USER} to ${join(f.workDir, "app.log")}.\n` +
          `Size: 18 bytes. SHA-256: ${sha256("line one\nline two\n")}.`,
      );
      expect(await local.read(join(f.workDir, "app.log"))).toBe("line one\nline two\n");
      expect(await local.list(f.workDir)).toEqual(["app.log"]);
    });

    test("refuses an existing local file without overwrite: true, and replaces it with it", async () => {
      const f = await connected();
      const source = join(remote, "app.log");
      host.write(source, "new\n");
      await local.write(join(f.workDir, "app.log"), "old\n");

      const refused = await f.callTool("ssh_get", { host: "example-host-4", remote_path: source, local_path: "app.log" });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toBe(
        `The local file ${join(f.workDir, "app.log")} exists. Set overwrite: true to replace it. Nothing was downloaded.`,
      );
      expect(await local.read(join(f.workDir, "app.log"))).toBe("old\n");

      const replaced = await f.callTool("ssh_get", { host: "example-host-4", remote_path: source, local_path: "app.log", overwrite: true });
      expect(replaced.isError).toBeFalsy();
      expect(textOf(replaced)).toBe(
        `Downloaded example-host-4:${source} as ${USER} to ${join(f.workDir, "app.log")}, replacing the local file.\n` +
          `Size: 4 bytes. SHA-256: ${sha256("new\n")}.`,
      );
      expect(await local.read(join(f.workDir, "app.log"))).toBe("new\n");
    });

    test("with overwrite: true replaces a hard-linked local file with a new one, so the other link keeps its content", async () => {
      const f = await connected();
      const source = join(remote, "app.log");
      host.write(source, "new\n");
      const other = join(f.dir, "other-link");
      await local.write(other, "old\n");
      await local.link(other, join(f.workDir, "app.log"));

      const result = await f.callTool("ssh_get", { host: "example-host-4", remote_path: source, local_path: "app.log", overwrite: true });

      expect(result.isError).toBeFalsy();
      expect(await local.read(join(f.workDir, "app.log"))).toBe("new\n");
      expect(await local.read(other)).toBe("old\n");
      expect((await local.stat(other)).nlink).toBe(1n);
      expect((await local.stat(join(f.workDir, "app.log"))).mode).toBe(0o600);
    });

    test("a partial download that cannot be removed leaves the call's result as it is, and writes one line to stderr", async () => {
      // Without overwrite, the partial download is linked into place, then removed: only the removal fails.
      const f = await connected({ fileSystem: failingFileSystem((method, p) => (method === "remove" && p.endsWith(".part") ? "EPERM" : undefined)) });
      const source = join(remote, "app.log");
      host.write(source, "line one\n");
      const result = await f.callTool("ssh_get", { host: "example-host-4", remote_path: source, local_path: "app.log" });
      expect(textOf(result)).toBe(
        `Downloaded example-host-4:${source} as ${USER} to ${join(f.workDir, "app.log")}.\n` +
          `Size: 9 bytes. SHA-256: ${sha256("line one\n")}.`,
      );
      expect(await local.read(join(f.workDir, "app.log"))).toBe("line one\n");
      const part = `${f.workDir}/.app.log.ssh-secrets-mcp-[0-9a-f]{12}.part`.replaceAll(".", "\\.");
      expect(f.warnings).toEqual([expect.stringMatching(new RegExp(`^ssh-secrets-mcp: could not remove ${part}: EPERM$`))]);
    });

    test.each([
      [
        "a remote directory, suggesting ssh_run with tar",
        () => remote,
        (p: string) => `${p} is a directory. File transfers copy single files only: pack a folder into an archive with ssh_run and tar, then ssh_get the archive.`,
      ],
      ["a remote file that does not exist", () => join(remote, "nope"), (p: string) => `${p} does not exist.`],
    ])("refuses %s, leaving the local file unchanged", async (_name, pathOf, message) => {
      const f = await connected();
      await local.write(join(f.workDir, "out"), "keep\n");
      const path = pathOf();
      const result = await f.callTool("ssh_get", { host: "example-host-4", remote_path: path, local_path: "out", overwrite: true });
      expect(textOf(result)).toBe(`ssh_get from example-host-4:${path} failed: ${message(path)} The local file was not changed.`);
      expect(await local.read(join(f.workDir, "out"))).toBe("keep\n");
    });

    test.each([
      ["the file's folder", "private/app.conf"],
      ["a folder further up", "private/sub/app.conf"],
      ["a folder that a symlink leads into", "link/app.conf"],
    ])("a path in a folder that the Login user cannot open: %s; the error never says that the file does not exist", async (_, path) => {
      const f = await connected();
      asUser(`mkdir -p ${remote}/private/sub && ln -s ${remote}/private/sub ${remote}/link`);
      sshd.exec(`chown root ${remote}/private && chmod 0700 ${remote}/private`);
      const source = join(remote, path);

      const result = await f.callTool("ssh_get", { host: "example-host-4", remote_path: source, local_path: "a" });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        `ssh_get from example-host-4:${source} failed: The Login user ${USER} cannot open the folder ${remote}/private, so it is not known if ${source} exists. ssh_get_sudo reads through sudo. The local file was not changed.`,
      );
      expect(await local.exists(join(f.workDir, "a"))).toBe(false);
    });

    test("refuses a remote symlink, naming the real path, and a remote FIFO", async () => {
      const f = await connected();
      host.write(join(remote, "real"), "x");
      host.symlink(join(remote, "real"), join(remote, "link"));
      host.mkfifo(join(remote, "fifo"));
      const viaLink = await f.callTool("ssh_get", { host: "example-host-4", remote_path: join(remote, "link"), local_path: "a" });
      expect(textOf(viaLink)).toBe(
        `ssh_get from example-host-4:${join(remote, "link")} failed: REFUSED: ${join(remote, "link")} is a symlink to ${join(remote, "real")}. Give the real path. The local file was not changed.`,
      );
      const fifo = await f.callTool("ssh_get", { host: "example-host-4", remote_path: join(remote, "fifo"), local_path: "a" });
      expect(textOf(fifo)).toBe(
        `ssh_get from example-host-4:${join(remote, "fifo")} failed: REFUSED: ${join(remote, "fifo")} is not a regular file (a FIFO, device or socket). The local file was not changed.`,
      );
      expect(await local.exists(join(f.workDir, "a"))).toBe(false);
    });

    test("refuses a remote file over 100 MB", async () => {
      const f = await connected();
      const big = join(remote, "big");
      host.truncate(big, 100 * 1024 * 1024 + 1);
      const result = await f.callTool("ssh_get", { host: "example-host-4", remote_path: big, local_path: "big" });
      expect(textOf(result)).toBe(
        `ssh_get from example-host-4:${big} failed: ${big} is 104857601 bytes, over the 100 MB limit of ssh_get. Split it with ssh_run (split) and get the parts. The local file was not changed.`,
      );
      expect(await local.exists(join(f.workDir, "big"))).toBe(false);
    });

    test("a local path through a symlinked folder inside the working directory is followed", async () => {
      const f = await connected();
      host.write(join(remote, "remote.txt"), "remote\n");
      await local.mkdir(join(f.workDir, "real"));
      await local.symlink(join(f.workDir, "real"), join(f.workDir, "linked"));
      const result = await f.callTool("ssh_get", { host: "example-host-4", remote_path: join(remote, "remote.txt"), local_path: "linked/file" });
      expect(result.isError).toBeFalsy();
      expect(textOf(result)).toContain(join(f.workDir, "real", "file"));
      expect(await local.read(join(f.workDir, "real", "file"))).toBe("remote\n");
    });
  });

  describe("ssh_get stopped half way", () => {
    test("on timeout, leaves the local file unchanged", async () => {
      const f = await connected({ transferTimeoutMs: 1500 });
      host.write(join(remote, "app.log"), "new\n");
      await local.write(join(f.workDir, "app.log"), "old\n");
      slowCat();

      const result = await f.callTool("ssh_get", {
        host: "example-host-4",
        remote_path: join(remote, "app.log"),
        local_path: "app.log",
        overwrite: true,
      });

      expect(textOf(result)).toBe(`ssh_get from example-host-4:${join(remote, "app.log")} timed out after 1.5 s. The local file was not changed.`);
      expect(await local.read(join(f.workDir, "app.log"))).toBe("old\n");
      expect(await local.list(f.workDir)).toEqual(["app.log"]);
    });

    test("when a signal stops the local ssh client, says so and leaves the local file unchanged", async () => {
      const f = await connected();
      host.write(join(remote, "app.log"), "new\n");
      await local.write(join(f.workDir, "app.log"), "old\n");
      slowCat();

      const call = f.callTool("ssh_get", { host: "example-host-4", remote_path: join(remote, "app.log"), local_path: "app.log", overwrite: true });
      await eventually(() => expect(slowedCats()).not.toBe(""));
      // The MCP server's running ssh client, not its master.
      spawnSync("pkill", ["-KILL", "-f", `ControlMaster=no.*ControlPath=${f.socketDir}/`]);

      expect(textOf(await call)).toBe(
        `ssh_get from example-host-4:${join(remote, "app.log")} failed: the local ssh client was stopped by a signal. The local file was not changed.`,
      );
      expect(await local.read(join(f.workDir, "app.log"))).toBe("old\n");
    });

    test("when the tool call is aborted, leaves the local file unchanged", async () => {
      const f = await connected();
      host.write(join(remote, "app.log"), "new\n");
      await local.write(join(f.workDir, "app.log"), "old\n");
      slowCat();

      const abort = new AbortController();
      const call = f.callTool(
        "ssh_get",
        { host: "example-host-4", remote_path: join(remote, "app.log"), local_path: "app.log", overwrite: true },
        abort.signal,
      );
      // The download has begun once the slowed cat runs on the Host.
      await eventually(() => expect(slowedCats()).not.toBe(""));
      abort.abort();
      await expect(call).rejects.toThrow();
      await Effect.runPromise(Effect.sleep("500 millis"));
      expect(await local.read(join(f.workDir, "app.log"))).toBe("old\n");
      expect(await local.list(f.workDir)).toEqual(["app.log"]);
    });
  });

  describe("ssh_get during the download", () => {
    test("without overwrite, a local file created during the download is left as it is", async () => {
      const f = await connected();
      host.write(join(remote, "app.log"), "new\n");
      slowCat();

      const call = f.callTool("ssh_get", { host: "example-host-4", remote_path: join(remote, "app.log"), local_path: "app.log" });
      // The download has begun once the slowed cat reads this test's file on the Host.
      await eventually(() => expect(slowedCats()).toContain(`/usr/local/bin/cat -- ${join(remote, "app.log")}`));
      await local.write(join(f.workDir, "app.log"), "made meanwhile\n");
      const result = await call;

      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        `The local file ${join(f.workDir, "app.log")} was created during the download; it was not replaced. Set overwrite: true to replace it.`,
      );
      expect(await local.read(join(f.workDir, "app.log"))).toBe("made meanwhile\n");
      expect(await local.list(f.workDir)).toEqual(["app.log"]);
    });
  });
});
