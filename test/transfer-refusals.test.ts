/**
 * File transfers that fail: a wrong `mode`, a file or folder on the Host that the Login user has no permission for, a
 * remote file that grows past the size limit during the download, and a local path that leads to another place after
 * it. All but the first run on the Docker sshd, a Linux Host, as `id-transfer-linux-host` requires: `pwuser` logs in
 * with its password, which sudo needs too, and which the MCP server gets from a fake `pass`. `docker exec` prepares and
 * reads the Host's files as root, outside any Connection.
 */
import { join } from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, FileSystem } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { shQuote } from "../src/shell.ts";
import { type DockerSshd, dockerImageAvailable, PWUSER_PASSWORD, startDockerSshd } from "./docker-sshd.ts";
import { type Fixture, startFixture, textOf } from "./fixture.ts";

const HOST = "example-host-5";
const USER = "pwuser";

/** Run `use` with the local machine's file system. */
const onLocal = <A, E>(use: (fs: FileSystem.FileSystem) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* use(yield* FileSystem.FileSystem);
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  );

const local = {
  write: (path: string, data: string) => onLocal((fs) => fs.writeFileString(path, data)),
  read: (path: string) => onLocal((fs) => fs.readFileString(path)),
  mkdir: (path: string) => onLocal((fs) => fs.makeDirectory(path)),
  symlink: (target: string, path: string) => onLocal((fs) => fs.symlink(target, path)),
  remove: (path: string) => onLocal((fs) => fs.remove(path)),
};

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

describe.each(["ssh_put", "ssh_put_sudo"])("%s with a mode that is not three or four octal digits", (tool) => {
  // The script on the Host holds the mode as it is, so text after the digits must not pass either.
  test.each(["rw-r--r--", "00644", "0644; id"])("fails before it needs the Host: %s", async (mode) => {
    fixture = await startFixture({ config: `hosts:\n  ${HOST}: { sudo: true }\n` });
    await local.write(join(fixture.workDir, "app.conf"), "new\n");
    // No Connection is open: a call that got as far as the Host would fail with that instead.
    const result = await fixture.callTool(tool, { host: HOST, local_path: "app.conf", remote_path: "/etc/app.conf", mode });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`mode must be three or four octal digits, such as 0644; got '${mode}'. Nothing was written.`);
  });
});

describe.skipIf(!dockerImageAvailable())("on a Linux Host (Docker sshd)", () => {
  /** While this file exists, `cat` on the Host runs it before it reads: `$2` is the file of `cat -- <file>`. */
  const BEFORE_CAT = "/opt/sst/before-cat";
  /** Exists once a `cat` that `holdDownload` holds has started. */
  const HELD = "/opt/sst/held";

  let sshd: DockerSshd;
  let passFolder = "";
  beforeAll(async () => {
    passFolder = await onLocal((fs) => fs.makeTempDirectory({ prefix: "sst-fakepass-" }));
    await onLocal((fs) => fs.writeFileString(join(passFolder, "pass"), `#!/bin/sh\necho '${PWUSER_PASSWORD}'\n`, { mode: 0o755 }));
    sshd = await startDockerSshd();
    sshd.exec("install -d -m 0777 /opt/sst");
    // Wrapped in place: sudo's PATH differs from the Login user's.
    sshd.exec(
      `mv /usr/bin/cat /usr/bin/cat.real && printf '%s\\n' '#!/bin/sh' 'if [ -f ${BEFORE_CAT} ]; then . ${BEFORE_CAT}; fi' ` +
        `'exec /usr/bin/cat.real "$@"' > /usr/bin/cat && chmod 0755 /usr/bin/cat`,
    );
  }, 60_000);
  afterAll(async () => {
    await sshd?.stop();
    await onLocal((fs) => fs.remove(passFolder, { recursive: true }));
  });

  /** A folder of root's on the Host for each test, which the Login user can open but not write to. */
  let remote = "";
  afterEach(() => {
    sshd.exec(`rm -rf ${BEFORE_CAT} ${HELD}${remote === "" ? "" : ` ${remote}`}`);
    remote = "";
  });

  /** An MCP server with an open Connection to the Host, and a fresh remote folder. */
  const connected = async (options: { readonly sudo: boolean }) => {
    remote = sshd.exec("d=$(mktemp -d /srv/sst.XXXXXX) && chmod 0755 $d && echo $d").trim();
    fixture = await startFixture({
      config: `hosts:\n  ${HOST}: { sudo: ${options.sudo} }\npass_path: ${join(passFolder, "pass")}\n`,
      sshConfig: sshd.hostBlock(HOST, USER) + `Host *\n  IdentityFile ${sshd.clientKey}\n  IdentitiesOnly yes\n`,
      passEntries: [`example-user/${HOST}/${USER}`],
      gpgAgentConf: "pinentry-program /opt/homebrew/bin/pinentry-mac\n",
    });
    expect(textOf(await fixture.callTool("ssh_connect", { host: HOST, address: sshd.address }))).toMatch(/^Connected/);
    return fixture;
  };

  /** A file of root's in the remote folder, with this mode. */
  const rootFile = (name: string, contents: string, mode: string) => {
    const path = join(remote, name);
    sshd.exec(`printf %s ${shQuote(contents)} > ${path} && chmod ${mode} ${path}`);
    return path;
  };

  describe("a path the Login user has no permission for", () => {
    // The errors name the sudo tool on every Host, also where the Allowlist does not allow sudo.
    test("ssh_get of a file it cannot read fails, leaving the local file unchanged", async () => {
      const f = await connected({ sudo: false });
      const source = rootFile("secret.conf", "secret\n", "0600");
      await local.write(join(f.workDir, "secret.conf"), "old\n");

      const result = await f.callTool("ssh_get", { host: HOST, remote_path: source, local_path: "secret.conf", overwrite: true });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        `ssh_get from ${HOST}:${source} failed: ${source} is not readable by the Login user ${USER}. ssh_get_sudo reads through sudo. The local file was not changed.`,
      );
      expect(await local.read(join(f.workDir, "secret.conf"))).toBe("old\n");
    });

    test("ssh_put to an existing file it cannot write fails without writing, naming the file's owner, group and mode", async () => {
      const f = await connected({ sudo: false });
      const target = rootFile("app.conf", "old\n", "0644");
      await local.write(join(f.workDir, "app.conf"), "new\n");

      const result = await f.callTool("ssh_put", { host: HOST, local_path: "app.conf", remote_path: target });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        `ssh_put to ${HOST}:${target} failed: ${target} (owner root, group root, mode 0644) is not writable by the Login user ${USER}. ssh_put_sudo writes through sudo.`,
      );
      expect(sshd.exec(`cat ${target}`)).toBe("old\n");
    });

    test("ssh_put of a new file in a folder where it cannot create files fails without writing", async () => {
      const f = await connected({ sudo: false });
      const target = join(remote, "new.conf");
      await local.write(join(f.workDir, "new.conf"), "new\n");

      const result = await f.callTool("ssh_put", { host: HOST, local_path: "new.conf", remote_path: target });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        `ssh_put to ${HOST}:${target} failed: The Login user ${USER} cannot create files in ${remote}. ssh_put_sudo writes through sudo.`,
      );
      expect(sshd.exec(`ls -A ${remote}`)).toBe("");
    });
  });

  describe.each(["ssh_get", "ssh_get_sudo"])("%s when something changes during the download", (tool) => {
    test("a remote file that grows past 100 MB fails the call, leaving the local file unchanged", async () => {
      const f = await connected({ sudo: true });
      const source = rootFile("app.log", "small\n", "0666");
      await local.write(join(f.workDir, "app.log"), "old\n");
      // The size check has passed when `cat` starts: the file grows between the two.
      sshd.exec(`echo 'truncate -s ${100 * 1024 * 1024 + 1} "$2"' > ${BEFORE_CAT}`);

      const result = await f.callTool(tool, { host: HOST, remote_path: source, local_path: "app.log", overwrite: true });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        `${tool} from ${HOST}:${source} failed: the file grew past the 100 MB limit during the download. The local file was not changed.`,
      );
      expect(await local.read(join(f.workDir, "app.log"))).toBe("old\n");
    });

    /**
     * Download to `linked/app.log`, and while `cat` waits on the Host, point the symlink `linked` from the folder `before`
     * to the folder `after`. Each folder holds an `app.log`, and neither changes.
     */
    const getWhileLinkMoves = async (f: Fixture, before: string, after: string) => {
      const source = rootFile("app.log", "new\n", "0644");
      for (const folder of [before, after]) {
        await local.mkdir(folder);
        await local.write(join(folder, "app.log"), "old\n");
      }
      const linked = join(f.workDir, "linked");
      await local.symlink(before, linked);
      sshd.exec(`echo ': > ${HELD}; while [ -f ${BEFORE_CAT} ]; do sleep 0.05; done' > ${BEFORE_CAT}`);

      const call = f.callTool(tool, { host: HOST, remote_path: source, local_path: "linked/app.log", overwrite: true });
      await expect.poll(() => sshd.exec(`ls ${HELD} 2>/dev/null || true`), { timeout: 10_000 }).not.toBe("");
      await local.remove(linked);
      await local.symlink(after, linked);
      sshd.exec(`rm ${BEFORE_CAT}`);
      const result = await call;

      expect(result.isError).toBe(true);
      for (const folder of [before, after]) expect(await local.read(join(folder, "app.log"))).toBe("old\n");
      return textOf(result);
    };

    test("a local path that then leads to another place in the working directory is refused, naming both", async () => {
      const f = await connected({ sudo: true });
      const before = join(f.workDir, "before");
      const after = join(f.workDir, "after");
      expect(await getWhileLinkMoves(f, before, after)).toBe(
        `REFUSED: local path 'linked/app.log' now resolves to ${join(after, "app.log")}, not ${join(before, "app.log")}. The local file was not changed.`,
      );
    });

    test("a local path that then leads outside the working directory is refused with the error of that rule", async () => {
      const f = await connected({ sudo: true });
      const outside = join(f.dir, "outside");
      expect(await getWhileLinkMoves(f, join(f.workDir, "before"), outside)).toBe(
        `REFUSED: local path 'linked/app.log': it resolves to ${join(outside, "app.log")}, outside the working directory ${f.workDir}.`,
      );
    });
  });
});
