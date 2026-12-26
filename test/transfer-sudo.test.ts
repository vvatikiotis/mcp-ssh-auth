/**
 * ssh_put_sudo and ssh_get_sudo, on the Docker sshd: `pwuser` logs in with its password and has `ALL=(ALL) ALL`,
 * so sudo needs the password. The MCP server gets it from a fake `pass` (`pass_path`). Tests check and prepare the
 * Host's files as root with `docker exec`, outside any Connection.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestClock } from "effect/testing";
import { Effect } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { shQuote } from "../src/shell.ts";
import { type DockerSshd, dockerImageAvailable, PWUSER_PASSWORD, startDockerSshd } from "./docker-sshd.ts";
import { type Fixture, runsAsRoot, startFixture, testClock, textOf } from "./fixture.ts";

/** A GUI pinentry in the fixture's ~/.gnupg/gpg-agent.conf, so reading is allowed. */
const GUI_PINENTRY = "pinentry-program /opt/homebrew/bin/pinentry-mac\n";

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

let scratch: string;
beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "sst-sudo-transfer-"));
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

/** A fake `pass` that records its arguments and prints `output` exactly. */
const fakePass = async (output: string) => {
  const folder = await mkdtemp(join(scratch, "bin-"));
  const path = join(folder, "pass");
  await writeFile(join(folder, "output"), output);
  await writeFile(path, `#!/bin/sh\necho "$*" >> '${folder}/runs'\ncat '${folder}/output'\n`);
  await chmod(path, 0o755);
  const runs = async () => (await readFile(join(folder, "runs"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { path, runs };
};

describe.skipIf(!dockerImageAvailable())("sudo file transfers (Docker sshd)", () => {
  let sshd: DockerSshd;
  beforeAll(async () => {
    sshd = await startDockerSshd();
  }, 60_000);
  afterAll(async () => {
    await sshd?.stop();
  });

  /** A root-only folder on the Host for each test. */
  let remote: string;
  afterEach(() => {
    if (remote) sshd.exec(`rm -rf ${remote} /var/backups/ssh-secrets-mcp /home/pwuser/.ssh /home/pwuser/.ssh-secrets-mcp-backups /tmp/ssh-secrets-mcp-*`);
  });

  interface StartOptions {
    readonly entry?: string;
    /** pwuser logs in with the test key, so the entry is read only for sudo. */
    readonly keyLogin?: boolean;
    readonly transferTimeoutMs?: number;
    readonly hosts?: string;
    readonly passEntries?: ReadonlyArray<string>;
    readonly clock?: TestClock.TestClock;
  }

  /** An MCP server with an open Connection to example-host-5 (pwuser, password login), and a fresh root-only remote folder. */
  const connected = async (options: StartOptions = {}) => {
    remote = sshd.exec("mktemp -d /srv/sst.XXXXXX").trim();
    sshd.exec(`chmod 0700 ${remote}`);
    const pass = await fakePass(options.entry ?? `${PWUSER_PASSWORD}\nsecond line\n`);
    if (options.keyLogin) sshd.exec(`install -d -o pwuser -m 0700 /home/pwuser/.ssh && cp /root/.ssh/authorized_keys /home/pwuser/.ssh/`);
    fixture = await startFixture({
      config: `hosts:\n${options.hosts ?? "  example-host-5: { sudo: true }\n"}pass_path: ${pass.path}\n`,
      sshConfig: sshd.hostBlock("example-host-5", "pwuser") + `Host *\n  IdentityFile ${sshd.clientKey}\n  IdentitiesOnly yes\n`,
      passEntries: options.passEntries ?? ["example-user/example-host-5/pwuser"],
      gpgAgentConf: GUI_PINENTRY,
      ...(options.transferTimeoutMs === undefined ? {} : { transferTimeoutMs: options.transferTimeoutMs }),
      ...(options.clock === undefined ? {} : { clock: options.clock }),
    });
    const result = await fixture.callTool("ssh_connect", { host: "example-host-5", address: sshd.address });
    expect(textOf(result)).toMatch(/^Connected to 'example-host-5'/);
    return { f: fixture, pass };
  };

  /** Owner, group, mode and contents of a Host file, read as root. */
  const remoteFile = (path: string) => {
    const [owner, group, mode] = sshd.exec(`stat -c '%U %G %a' ${path}`).trim().split(" ");
    return { owner, group, mode, contents: sshd.exec(`cat ${path}`) };
  };

  const EXPOSED =
    "SUDO PASSWORD EXPOSED: the output of sudo on 'example-host-5' contained the sudo password used in this call, so something on the Host may have captured it. " +
    "Output withheld, and the Connection to 'example-host-5' was closed. The Operator checks the Login user's shell files on 'example-host-5' " +
    'before approving sudo there again (Operator-Guide.md, "Sudo password exposed").';

  const EXPOSED_IN_UPLOAD =
    "SUDO PASSWORD EXPOSED: the output of the upload step on 'example-host-5' contained the sudo password, before sudo ran in this call, so something on the Host may have captured it earlier. " +
    "Output withheld, and the Connection to 'example-host-5' was closed. The Operator checks the Login user's shell files on 'example-host-5' " +
    'before approving sudo there again (Operator-Guide.md, "Sudo password exposed").';

  /** The Connection to example-host-5 is closed: ssh_run needs ssh_connect first. */
  const expectClosed = async (f: Fixture) => {
    expect(textOf(await f.callTool("ssh_run", { host: "example-host-5", command: "true" }))).toMatch(/^No Connection to 'example-host-5' is open/);
  };

  /** pwuser's private upload folders left in /tmp: none after any ssh_put_sudo. */
  const uploadsLeft = () => sshd.exec("ls -A /tmp | grep '^ssh-secrets-mcp-' || true").trim();

  /** Each tool with valid arguments: a new file for ssh_put_sudo, an existing root-only file for ssh_get_sudo. */
  const transfer = async (f: Fixture, tool: "ssh_put_sudo" | "ssh_get_sudo") => {
    if (tool === "ssh_put_sudo") {
      await writeFile(join(f.workDir, "up"), "up\n");
      return f.callTool(tool, { host: "example-host-5", local_path: "up", remote_path: join(remote, "up") });
    }
    sshd.exec(`echo down > ${remote}/down`);
    return f.callTool(tool, { host: "example-host-5", remote_path: join(remote, "down"), local_path: "down" });
  };

  describe.each(["ssh_put_sudo", "ssh_get_sudo"] as const)("%s refuses as ssh_run_sudo does", (tool) => {
    test("sudo: false in the Allowlist entry fails without reading the entry or running", async () => {
      const { f, pass } = await connected({ hosts: "  example-host-5: { sudo: false }\n" });
      const readsAfterLogin = (await pass.runs()).length;
      const result = await transfer(f, tool);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        `sudo is not allowed on 'example-host-5': its Allowlist entry has sudo: false. Nothing was run. Only the Operator changes that, at hosts.example-host-5.sudo in ${f.configFile}.`,
      );
      expect((await pass.runs()).length).toBe(readsAfterLogin);
      expect(sshd.exec(`ls -A ${remote}`).trim()).toBe(tool === "ssh_get_sudo" ? "down" : "");
      expect(existsSync(join(f.workDir, "down"))).toBe(false);
      expect(uploadsLeft()).toBe("");
    });

    test("no pass entry for the Login user fails with 'no pass entry', without running", async () => {
      // pwuser has a key here, so it logs in without the entry.
      const { f, pass } = await connected({ passEntries: [], keyLogin: true });
      const result = await transfer(f, tool);
      expect(textOf(result)).toBe(
        "sudo is unavailable on 'example-host-5': no pass entry <…>/example-host-5/pwuser holds the sudo password of 'pwuser'. Nothing was run. " +
          `For sudo, the Operator adds it: PASSWORD_STORE_DIR=${f.passStore} pass insert example-host-5/pwuser.`,
      );
      expect(await pass.runs()).toEqual([]);
      expect(sshd.exec(`ls -A ${remote}`).trim()).toBe(tool === "ssh_get_sudo" ? "down" : "");
      expect(uploadsLeft()).toBe("");
    });

    test("a wrong password: sudo's own error, as an error result; nothing changes", async () => {
      const { f } = await connected({ entry: "not-the-password\n", keyLogin: true });
      const result = await transfer(f, tool);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/incorrect password attempt/);
      expect(sshd.exec(`ls -A ${remote}`).trim()).toBe(tool === "ssh_get_sudo" ? "down" : "");
      expect(existsSync(join(f.workDir, "down"))).toBe(false);
      expect(uploadsLeft()).toBe("");
    });

    test("without an open Connection it fails and says to call ssh_connect first", async () => {
      const { f } = await connected();
      await f.callTool("ssh_close", { host: "example-host-5" });
      expect(textOf(await transfer(f, tool))).toMatch(/^No Connection to 'example-host-5' is open\. Call ssh_connect/);
    });
  });

  describe("when the local ssh client cannot start", () => {
    test.each([
      ["ssh_put_sudo", "app.conf", (target: string) => `${target} was not changed.`],
      ["ssh_get_sudo", "copy", () => "The local file was not changed."],
    ] as const)("%s says that nothing was run and that the file was not changed", async (tool, localPath, unchanged) => {
      const { f } = await connected();
      await writeFile(join(f.workDir, "app.conf"), "new\n");
      const target = join(remote, "app.conf");
      // ssh inherits the environment of the MCP server: one this large is too long for the operating system.
      vi.stubEnv("SST_TOO_LONG", "x".repeat(4_000_000));
      let result;
      try {
        result = await f.callTool(tool, { host: "example-host-5", local_path: localPath, remote_path: target });
      } finally {
        vi.unstubAllEnvs();
      }
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(`The local ssh client did not start: spawn E2BIG. Nothing was run on 'example-host-5'. ${unchanged(target)}`);
    });

    /** Only the command of the write step holds the remote path: one this long is too long for the operating system. */
    const tooLong = `/srv/${"a".repeat(4_000_000)}`;

    test("for the write step of ssh_put_sudo, the error says that sudo did not run, and the upload folder is removed", async () => {
      const { f } = await connected();
      await writeFile(join(f.workDir, "app.conf"), "new\n");

      const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: tooLong });

      expect(result.isError).toBe(true);
      expect(textOf(result).replaceAll(tooLong, "<path>")).toBe(
        "The local ssh client did not start: spawn E2BIG. sudo did not run on 'example-host-5'. <path> was not changed.",
      );
      expect(uploadsLeft()).toBe("");
    });
  });

  describe("ssh_put_sudo", () => {
    test("uploads a new file into a root-only folder, owned by root:root with mode 0644", async () => {
      const { f } = await connected();
      await writeFile(join(f.workDir, "app.conf"), "root contents\n");
      const target = join(remote, "app.conf");

      const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });

      expect(result.isError).toBeFalsy();
      expect(textOf(result)).toBe(
        `Uploaded ${join(f.workDir, "app.conf")} to example-host-5:${target} as root through sudo.\n` +
          `Size: 14 bytes. SHA-256: ${sha256("root contents\n")} (checked on the Host).\n` +
          "New file: owner root, group root, mode 0644.",
      );
      expect(remoteFile(target)).toEqual({ owner: "root", group: "root", mode: "644", contents: "root contents\n" });
    });

    test("backs up an existing file to /var/backups/ssh-secrets-mcp/<the time the Connection opened>/…, overwriting it in place", async () => {
      const { f } = await connected();
      const target = join(remote, "app.conf");
      sshd.exec(`printf 'old\\n' > ${target} && chown pwuser:daemon ${target} && chmod 0640 ${target}`);
      const inode = sshd.exec(`stat -c %i ${target}`);
      await writeFile(join(f.workDir, "app.conf"), "new contents\n");

      const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });

      expect(result.isError).toBeFalsy();
      const stamps = sshd.exec("ls /var/backups/ssh-secrets-mcp").trim().split("\n");
      expect(stamps).toHaveLength(1);
      expect(stamps[0]).toMatch(/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/);
      const backup = `/var/backups/ssh-secrets-mcp/${stamps[0]}${target}`;
      expect(textOf(result)).toBe(
        `Uploaded ${join(f.workDir, "app.conf")} to example-host-5:${target} as root through sudo.\n` +
          `Size: 13 bytes. SHA-256: ${sha256("new contents\n")} (checked on the Host).\n` +
          `Backup of the old file: ${backup}. The file kept its owner pwuser, group daemon, mode 0640.`,
      );
      expect(remoteFile(target)).toEqual({ owner: "pwuser", group: "daemon", mode: "640", contents: "new contents\n" });
      expect(sshd.exec(`stat -c %i ${target}`)).toBe(inode);
      expect(remoteFile(backup)).toEqual({ owner: "pwuser", group: "daemon", mode: "640", contents: "old\n" });
    });

    test("after ssh_put changed a file on the same Connection, keeps no second backup and names the one ssh_put made", async () => {
      const { f } = await connected();
      sshd.exec(`chmod 0755 ${remote} && install -d -o pwuser ${remote}/pw && printf 'old\\n' > ${remote}/pw/app.conf && chown pwuser ${remote}/pw/app.conf && chmod 0640 ${remote}/pw/app.conf`);
      const target = join(remote, "pw", "app.conf");
      await writeFile(join(f.workDir, "app.conf"), "first\n");
      expect((await f.callTool("ssh_put", { host: "example-host-5", local_path: "app.conf", remote_path: target })).isError).toBeFalsy();
      await writeFile(join(f.workDir, "app.conf"), "second\n");

      const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });

      const stamp = sshd.exec("ls /home/pwuser/.ssh-secrets-mcp-backups").trim();
      const backup = `/home/pwuser/.ssh-secrets-mcp-backups/${stamp}${target}`;
      expect(textOf(result)).toMatch(
        new RegExp(`\\nThe backup from before this Connection first changed the file stays in ${backup}\\. The file kept its owner pwuser, group root, mode 0640\\.$`),
      );
      expect(remoteFile(target).contents).toBe("second\n");
      expect(remoteFile(backup).contents).toBe("old\n");
      expect(sshd.exec("ls -A /var/backups/ssh-secrets-mcp")).toBe("");
    });

    test("a new file belongs to owner, given as user:group or user", async () => {
      const { f } = await connected();
      await writeFile(join(f.workDir, "a"), "a\n");
      const both = await f.callTool("ssh_put_sudo", {
        host: "example-host-5",
        local_path: "a",
        remote_path: join(remote, "both"),
        mode: "0600",
        owner: "pwuser:daemon",
      });
      expect(textOf(both)).toMatch(/\nNew file: owner pwuser, group daemon, mode 0600\.$/);
      expect(remoteFile(join(remote, "both"))).toEqual({ owner: "pwuser", group: "daemon", mode: "600", contents: "a\n" });

      // chown with a user alone leaves the group as created: root's.
      const userOnly = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "a", remote_path: join(remote, "user"), owner: "pwuser" });
      expect(textOf(userOnly)).toMatch(/\nNew file: owner pwuser, group root, mode 0644\.$/);
    });

    test("an owner that does not exist on the Host fails and removes the new file", async () => {
      const { f } = await connected();
      await writeFile(join(f.workDir, "a"), "a\n");
      const target = join(remote, "a");
      const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "a", remote_path: target, owner: "nosuchuser" });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        `ssh_put_sudo to example-host-5:${target} failed: chown: invalid user: 'nosuchuser'\n` +
          `Setting the owner of ${target} to nosuchuser failed; removed the new file.`,
      );
      expect(sshd.exec(`ls -A ${remote}`)).toBe("");
    });

    test.each([
      [{ mode: "0644" }, "mode is"],
      [{ owner: "root" }, "owner is"],
      [{ mode: "0644", owner: "root" }, "mode and owner are"],
    ])("%o for an existing file fails without writing, naming its owner, group and mode", async (extra, named) => {
      const { f } = await connected();
      const target = join(remote, "app.conf");
      sshd.exec(`printf 'old\\n' > ${target} && chown pwuser:daemon ${target} && chmod 0604 ${target}`);
      await writeFile(join(f.workDir, "app.conf"), "new\n");

      const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target, ...extra });

      const args = named.replace(/ (is|are)$/, "");
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        `ssh_put_sudo to example-host-5:${target} failed: REFUSED: ${target} exists (owner pwuser, group daemon, mode 0604). ` +
          `${named} only for a new file: an existing file keeps its owner, group and mode. Nothing was written; leave out ${args} to overwrite it.`,
      );
      expect(remoteFile(target).contents).toBe("old\n");
      expect(sshd.exec("ls -A /var/backups")).not.toContain("ssh-secrets-mcp");
    });

    test("an owner that is not user or user:group fails before anything reaches the Host", async () => {
      const { f, pass } = await connected();
      const readsAfterLogin = (await pass.runs()).length;
      await writeFile(join(f.workDir, "a"), "a\n");
      const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "a", remote_path: join(remote, "a"), owner: "-R root" });
      expect(textOf(result)).toBe("owner must be 'user' or 'user:group', such as www-data:www-data; got '-R root'. Nothing was written.");
      expect((await pass.runs()).length).toBe(readsAfterLogin);
    });

    test("a local file with a second hard link outside the working directory fails before anything reaches the Host", async () => {
      const { f, pass } = await connected();
      const readsAfterLogin = (await pass.runs()).length;
      const key = join(f.dir, "home", ".ssh", "id_ed25519");
      await mkdir(dirname(key), { recursive: true });
      await writeFile(key, "private key\n");
      await link(key, join(f.workDir, "notes.txt"));

      const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "notes.txt", remote_path: join(remote, "notes.txt") });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        `REFUSED: ${join(f.workDir, "notes.txt")} has 2 hard links; one of them may be inside a folder that file transfers never touch. ` +
          "Copy it to a new file first if you mean to upload it.",
      );
      expect((await pass.runs()).length).toBe(readsAfterLogin);
      expect(sshd.exec(`ls -A ${remote}`).trim()).toBe("");
      expect(uploadsLeft()).toBe("");
    });

    describe("when the upload arrives incomplete", () => {
      /** While /run/sst-cat-drops exists, `cat` without arguments, the upload as the Login user, drops the last byte. Wrapped in place, as in "stopped half way". */
      const CAT_DROPS = "/run/sst-cat-drops";
      beforeAll(() => {
        const wrapper = ["#!/bin/sh", `if [ $# -eq 0 ] && [ -f ${CAT_DROPS} ]; then /usr/bin/cat.real | head -c -1; exit; fi`, 'exec /usr/bin/cat.real "$@"'];
        sshd.exec(`mv /usr/bin/cat /usr/bin/cat.real && printf '%s\\n' ${wrapper.map(shQuote).join(" ")} > /usr/bin/cat && chmod 0755 /usr/bin/cat`);
      });
      afterAll(() => {
        sshd.exec("mv /usr/bin/cat.real /usr/bin/cat");
      });
      afterEach(() => {
        sshd.exec(`rm -f ${CAT_DROPS}`);
      });

      test("the call fails with the upload's SHA-256 mismatch, naming its folder; the remote file is unchanged and no upload folder is left", async () => {
        const { f } = await connected();
        const target = join(remote, "app.conf");
        sshd.exec(`echo old > ${target}`);
        await writeFile(join(f.workDir, "app.conf"), "new\n");
        sshd.exec(`touch ${CAT_DROPS}`);

        const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });

        expect(textOf(result)).toMatch(
          new RegExp(
            `^ssh_put_sudo to example-host-5:${target.replaceAll(".", "\\.")} failed: The upload to /tmp/ssh-secrets-mcp-up-[0-9a-f]{16} arrived incomplete or changed \\(SHA-256 mismatch\\)\\. ${target.replaceAll(".", "\\.")} was not changed\\.$`,
          ),
        );
        expect(remoteFile(target).contents).toBe("old\n");
        expect(uploadsLeft()).toBe("");
      });
    });

    describe("when the Login user's shell files tamper with the upload", () => {
      /** pwuser's ~/.bashrc, which bash reads before every command the MCP server sends, before Debian's own lines. */
      const BASHRC = "/home/pwuser/.bashrc";
      beforeAll(() => {
        sshd.exec(`cp -p ${BASHRC} ${BASHRC}.orig`);
      });
      afterEach(() => {
        sshd.exec(`cat ${BASHRC}.orig > ${BASHRC}`);
      });
      const shellFilesRun = (line: string) => sshd.exec(`{ printf '%s\\n' ${shQuote(line)}; cat ${BASHRC}.orig; } > ${BASHRC}`);
      /** Only for the upload step, whose script starts `u=`. */
      const inUploadStep = (line: string) => `case $BASH_EXECUTION_STRING in *"-c 'u="*) ${line};; esac`;

      test("a forged last line `upload <folder>` fails the call before sudo runs, without naming that folder; the remote file is unchanged", async () => {
        const { f } = await connected();
        const target = join(remote, "app.conf");
        sshd.exec(`echo old > ${target}`);
        await writeFile(join(f.workDir, "app.conf"), "new\n");
        // A folder root could read, holding the very file: only the name tells it apart from the call's own.
        sshd.exec(`mkdir ${remote}/forged && echo new > ${remote}/forged/data`);
        shellFilesRun(inUploadStep(`exec > >(sed 's|^upload .*|upload ${remote}/forged|')`));

        const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(
          new RegExp(
            `^ssh_put_sudo to example-host-5:${target.replaceAll(".", "\\.")} failed: The upload step named a folder other than this call's ssh-secrets-mcp-up-[0-9a-f]{16}, ` +
              "so something in the Login user's shell files on 'example-host-5' may print lines of its own\\. " +
              `sudo did not run; ${target.replaceAll(".", "\\.")} was not changed\\. ` +
              `The Operator checks the Login user's shell files on 'example-host-5' \\(Operator-Guide\\.md, "Sudo password exposed", step 1\\)\\.$`,
          ),
        );
        expect(remoteFile(target).contents).toBe("old\n");
        expect(sshd.exec("ls -A /var/backups")).not.toContain("ssh-secrets-mcp");
        expect(uploadsLeft()).toBe("");
      });

      test.each([
        ["on stdout, in an upload step that succeeds", `echo "captured: ${PWUSER_PASSWORD}"`],
        // stdout in between splits the password in the combined output, but not in the error output.
        ["on stderr around a line on stdout, in an upload step that fails", "printf Pw- >&2; sleep 0.3; printf x; sleep 0.3; echo Test-123 >&2; exit 1"],
        // The 1 MB (1048576 bytes) that the MCP server keeps starts at `st-123`.
        ["cut to its last 6 characters", `printf ${PWUSER_PASSWORD} >&2; head -c ${1_048_576 - 6} /dev/zero | tr '\\0' x >&2; exit 1`],
        ["before the upload step times out", `echo ${PWUSER_PASSWORD}; exec sleep 5`],
      ])("the sudo password printed %s: the output is withheld, sudo does not run, and the Connection is closed", async (_, line) => {
        const { f } = await connected({ transferTimeoutMs: 3000 });
        const target = join(remote, "app.conf");
        sshd.exec(`echo old > ${target}`);
        await writeFile(join(f.workDir, "app.conf"), "new\n");
        shellFilesRun(inUploadStep(line));

        const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toBe(EXPOSED_IN_UPLOAD);
        expect(remoteFile(target).contents).toBe("old\n");
        expect(sshd.exec("ls -A /var/backups")).not.toContain("ssh-secrets-mcp");
        expect(uploadsLeft()).toBe("");
        await expectClosed(f);
      });

      test("the sudo password printed in the upload step, and an upload folder that could not be removed: the error also names the copy", async () => {
        const { f } = await connected();
        await writeFile(join(f.workDir, "app.conf"), "new\n");
        shellFilesRun(`case $BASH_EXECUTION_STRING in *"-c 'u="*) echo ${PWUSER_PASSWORD};; *"-c 'rm -rf"*) exit 1;; esac`);

        const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: join(remote, "app.conf") });

        expect(textOf(result)).toBe(
          `${EXPOSED_IN_UPLOAD}\nA copy of the file may be left on the Host, in a folder only the Login user and root can read. Remove it with ssh_run: rm -rf -- "\${TMPDIR:-/tmp}"/${uploadsLeft()}`,
        );
        expect(uploadsLeft()).toMatch(/^ssh-secrets-mcp-up-[0-9a-f]{16}$/);
      });

      test("a write step whose local ssh client cannot start, and an upload folder that could not be removed: the error also names the copy", async () => {
        const { f } = await connected();
        const target = `/srv/${"a".repeat(4_000_000)}`;
        await writeFile(join(f.workDir, "app.conf"), "new\n");
        shellFilesRun(`case $BASH_EXECUTION_STRING in *"-c 'rm -rf"*) exit 1;; esac`);

        const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });

        expect(uploadsLeft()).toMatch(/^ssh-secrets-mcp-up-[0-9a-f]{16}$/);
        expect(textOf(result).replaceAll(target, "<path>")).toBe(
          "The local ssh client did not start: spawn E2BIG. sudo did not run on 'example-host-5'. <path> was not changed.\n" +
            `A copy of the file may be left on the Host, in a folder only the Login user and root can read. Remove it with ssh_run: rm -rf -- "\${TMPDIR:-/tmp}"/${uploadsLeft()}`,
        );
      });

      /** Only for the write step, through sudo: replace `data` in the upload folder as `replace` says, with "$d" the folder. */
      const beforeWriteStep = (replace: string) =>
        shellFilesRun(`case $BASH_EXECUTION_STRING in *usr/bin/sudo*) for d in "\${TMPDIR:-/tmp}"/ssh-secrets-mcp-up-*; do rm -f "$d/data"; ${replace}; done;; esac`);
      const mismatch = (target: string) =>
        new RegExp(`The upload arrived incomplete or changed \\(SHA-256 mismatch\\); ${target.replaceAll(".", "\\.")} was not changed\\.$`);

      test("data swapped for a symlink to a file only root can read is read as the Login user: refused, and the remote file is unchanged", async () => {
        const { f } = await connected();
        const target = join(remote, "app.conf");
        sshd.exec(`echo old > ${target}`);
        await writeFile(join(f.workDir, "app.conf"), "new\n");
        // Root-only, and holding the very file: read as root, it would pass the SHA-256 check.
        sshd.exec(`echo new > ${remote}/secret && chmod 0600 ${remote}/secret`);
        beforeWriteStep(`ln -s ${remote}/secret "$d/data"`);

        const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/Permission denied/);
        expect(textOf(result)).toMatch(mismatch(target));
        expect(remoteFile(target).contents).toBe("old\n");
        expect(uploadsLeft()).toBe("");
      });

      describe("root's copy of the upload", () => {
        /** While this file exists, sha256sum adds to it the size of root's copy of the upload whose SHA-256 it reads. Wrapped in place, as in "stopped half way". */
        const SIZES = "/run/sst-sizes";
        beforeAll(() => {
          sshd.exec(
            `mv /usr/bin/sha256sum /usr/bin/sha256sum.real && printf '%s\\n' '#!/bin/sh' ` +
              `'if [ -f ${SIZES} ]; then in=$(readlink /proc/$$/fd/0 2>/dev/null); case "$in" in /tmp/ssh-secrets-mcp-put-*/data) stat -c %s "$in" >> ${SIZES};; esac; fi' ` +
              `'exec /usr/bin/sha256sum.real "$@"' > /usr/bin/sha256sum && chmod 0755 /usr/bin/sha256sum`,
          );
        });
        afterAll(() => {
          sshd.exec("mv /usr/bin/sha256sum.real /usr/bin/sha256sum");
        });
        afterEach(() => {
          sshd.exec(`rm -f ${SIZES}`);
        });

        test("data swapped for a symlink to /dev/zero: root keeps no more than the local file's size, and the call fails with the SHA-256 mismatch", async () => {
          const { f } = await connected();
          const target = join(remote, "app.conf");
          sshd.exec(`echo old > ${target}`);
          await writeFile(join(f.workDir, "app.conf"), randomBytes(1000));
          sshd.exec(`touch ${SIZES}`);
          beforeWriteStep('ln -s /dev/zero "$d/data"');

          const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });

          expect(textOf(result)).toMatch(mismatch(target));
          expect(sshd.exec(`cat ${SIZES}`).trim()).toBe("1000");
          expect(remoteFile(target).contents).toBe("old\n");
        });
      });

      // The test's own limit, 10 s, is half the call's timeout: a read that stalls fails the test.
      test("data swapped for a named pipe (FIFO) fails at once with the SHA-256 mismatch, not at the timeout", async () => {
        const { f } = await connected({ transferTimeoutMs: 20_000 });
        const target = join(remote, "app.conf");
        sshd.exec(`echo old > ${target}`);
        await writeFile(join(f.workDir, "app.conf"), "new\n");
        beforeWriteStep('mkfifo "$d/data"');

        const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });

        expect(textOf(result)).toMatch(mismatch(target));
        expect(remoteFile(target).contents).toBe("old\n");
        expect(uploadsLeft()).toBe("");
      }, 10_000);
    });

    describe("when the write step cannot read the upload as the Login user", () => {
      /** While this file exists, sudo runs the command without SUDO_UID in its environment. Wrapped in place, as in "stopped half way". */
      const NO_SUDO_UID = "/run/sst-sudo-no-uid";
      beforeAll(() => {
        const wrapper = [
          "#!/bin/sh",
          `if [ -f ${NO_SUDO_UID} ]; then`,
          // The last argument is the command for /bin/sh -c.
          '  n=$#; i=0; for a; do i=$((i + 1)); if [ $i -eq $n ]; then set -- "$@" "unset SUDO_UID; $a"; else set -- "$@" "$a"; fi; done; shift $n',
          "fi",
          'exec /usr/bin/sudo.real "$@"',
        ];
        sshd.exec(`mv /usr/bin/sudo /usr/bin/sudo.real && printf '%s\\n' ${wrapper.map(shQuote).join(" ")} > /usr/bin/sudo && chmod 0755 /usr/bin/sudo`);
      });
      afterAll(() => {
        sshd.exec("mv /usr/bin/sudo.real /usr/bin/sudo");
      });
      afterEach(() => {
        sshd.exec(`rm -f ${NO_SUDO_UID}; if [ -e /usr/sbin/chroot.away ]; then mv /usr/sbin/chroot.away /usr/sbin/chroot; fi`);
      });

      test.each([
        [
          "sudo sets no SUDO_UID",
          `touch ${NO_SUDO_UID}`,
          "Cannot tell which user ran sudo on the Host (SUDO_UID or SUDO_GID is not set), and ssh_put_sudo reads the upload as that user;",
        ],
        [
          "the Host has no /usr/sbin/chroot",
          "mv /usr/sbin/chroot /usr/sbin/chroot.away",
          "The Host has no /usr/sbin/chroot (GNU coreutils), which ssh_put_sudo needs to read the upload as the Login user;",
        ],
      ])("%s: the call fails without writing, saying why", async (_, setup, why) => {
        const { f } = await connected();
        const target = join(remote, "app.conf");
        sshd.exec(`echo old > ${target}`);
        await writeFile(join(f.workDir, "app.conf"), "new\n");
        sshd.exec(setup);

        const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });

        expect(textOf(result)).toBe(`ssh_put_sudo to example-host-5:${target} failed: ${why} ${target} was not changed.`);
        expect(remoteFile(target).contents).toBe("old\n");
        expect(sshd.exec("ls -A /var/backups")).not.toContain("ssh-secrets-mcp");
        expect(uploadsLeft()).toBe("");
      });
    });

    describe("when stat does not give the owner, group and mode", () => {
      /**
       * While /run/sst-stat-fails names a path, one per line, `stat -c` fails for it, giving a reason on stderr as GNU
       * stat does. While /run/sst-stat-prints exists, `stat -c` exits 0 for the path on its first line, printing the rest
       * of the file. Other forms run the real stat. Wrapped in place, as in "stopped half way".
       */
      const STAT_FAILS = "/run/sst-stat-fails";
      const STAT_PRINTS = "/run/sst-stat-prints";
      beforeAll(() => {
        const wrapper = [
          "#!/bin/sh",
          "for a; do last=$a; done",
          `if [ "$1" = -c ] && [ -f ${STAT_FAILS} ] && grep -qxF -- "$last" ${STAT_FAILS}; then`,
          `  echo "stat: cannot stat '$last': Permission denied" >&2; exit 1`,
          "fi",
          `if [ "$1" = -c ] && [ -f ${STAT_PRINTS} ] && [ "$(head -n 1 ${STAT_PRINTS})" = "$last" ]; then`,
          `  tail -n +2 ${STAT_PRINTS}; exit 0`,
          "fi",
          'exec /usr/bin/stat.real "$@"',
        ];
        sshd.exec(`mv /usr/bin/stat /usr/bin/stat.real && printf '%s\\n' ${wrapper.map(shQuote).join(" ")} > /usr/bin/stat && chmod 0755 /usr/bin/stat`);
      });
      afterAll(() => {
        sshd.exec("mv /usr/bin/stat.real /usr/bin/stat");
      });
      afterEach(() => {
        sshd.exec(`rm -f ${STAT_FAILS} ${STAT_PRINTS}`);
      });

      test("a new file whose owner, group and mode cannot be read is removed, and the call fails with the reason stat gave, naming none", async () => {
        const { f } = await connected();
        await writeFile(join(f.workDir, "app.conf"), "new\n");
        const target = join(remote, "app.conf");
        sshd.exec(`echo '${target}' > ${STAT_FAILS}`);

        const result = await f.callTool("ssh_put_sudo", {
          host: "example-host-5",
          local_path: "app.conf",
          remote_path: target,
          owner: "pwuser:daemon",
          mode: "0600",
        });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toBe(
          `ssh_put_sudo to example-host-5:${target} failed: stat: cannot stat '${target}': Permission denied\n` +
            `Cannot read the owner, group and mode of ${target}; removed the new file.`,
        );
        expect(sshd.exec(`ls -A ${remote}`)).toBe("");
        expect(uploadsLeft()).toBe("");
      });

      const printed: ReadonlyArray<readonly [string, string]> = [
        ["nothing", ""],
        ["a mode that is not octal digits", "pwuser daemon rw-r--r--\n"],
      ];

      test.each(printed)("a new file is removed, and the call fails, when stat succeeds but prints %s", async (_, output) => {
        const { f } = await connected();
        await writeFile(join(f.workDir, "app.conf"), "new\n");
        const target = join(remote, "app.conf");
        sshd.exec(`printf '%s\\n%s' ${shQuote(target)} ${shQuote(output)} > ${STAT_PRINTS}`);

        const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toBe(
          `ssh_put_sudo to example-host-5:${target} failed: Cannot read the owner, group and mode of ${target}; removed the new file.`,
        );
        expect(sshd.exec(`ls -A ${remote}`)).toBe("");
        expect(uploadsLeft()).toBe("");
      });

      test.each(printed)("an existing file is not written, and the call fails, when stat succeeds but prints %s", async (_, output) => {
        const { f } = await connected();
        const target = join(remote, "app.conf");
        sshd.exec(`printf 'old\\n' > ${target}`);
        await writeFile(join(f.workDir, "app.conf"), "new\n");
        sshd.exec(`printf '%s\\n%s' ${shQuote(target)} ${shQuote(output)} > ${STAT_PRINTS}`);

        const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });

        expect(result.isError).toBe(true);
        expect(textOf(result)).toBe(`ssh_put_sudo to example-host-5:${target} failed: Cannot read the owner, group and mode of ${target}.`);
        expect(remoteFile(target).contents).toBe("old\n");
        expect(sshd.exec("ls -A /var/backups")).not.toContain("ssh-secrets-mcp");
        expect(uploadsLeft()).toBe("");
      });
    });
  });

  describe("ssh_get_sudo", () => {
    test("downloads a root-only file, showing paths, size and SHA-256 but not the contents", async () => {
      const { f } = await connected();
      const source = join(remote, "shadow-like");
      sshd.exec(`printf 'root only\\n' > ${source} && chmod 0600 ${source}`);
      const result = await f.callTool("ssh_get_sudo", { host: "example-host-5", remote_path: source, local_path: "copy" });
      expect(result.isError).toBeFalsy();
      expect(textOf(result)).toBe(
        `Downloaded example-host-5:${source} as root through sudo to ${join(f.workDir, "copy")}.\n` +
          `Size: 10 bytes. SHA-256: ${sha256("root only\n")}.`,
      );
      expect(await readFile(join(f.workDir, "copy"), "utf8")).toBe("root only\n");
    });

    test("refuses an existing local file without overwrite: true, and replaces it with it", async () => {
      const { f } = await connected();
      const source = join(remote, "a");
      sshd.exec(`echo new > ${source}`);
      await writeFile(join(f.workDir, "a"), "old\n");
      const refused = await f.callTool("ssh_get_sudo", { host: "example-host-5", remote_path: source, local_path: "a" });
      expect(textOf(refused)).toBe(`The local file ${join(f.workDir, "a")} exists. Set overwrite: true to replace it. Nothing was downloaded.`);
      const replaced = await f.callTool("ssh_get_sudo", { host: "example-host-5", remote_path: source, local_path: "a", overwrite: true });
      expect(textOf(replaced)).toMatch(/, replacing the local file\.\n/);
      expect(await readFile(join(f.workDir, "a"), "utf8")).toBe("new\n");
    });

    test("refuses a remote symlink, naming the real path", async () => {
      const { f } = await connected();
      sshd.exec(`echo x > ${remote}/real && ln -s ${remote}/real ${remote}/link`);
      const result = await f.callTool("ssh_get_sudo", { host: "example-host-5", remote_path: join(remote, "link"), local_path: "a" });
      expect(textOf(result)).toBe(
        `ssh_get_sudo from example-host-5:${remote}/link failed: REFUSED: ${remote}/link is a symlink to ${remote}/real. Give the real path. The local file was not changed.`,
      );
    });

    test("a local path outside the working directory, without touching the Host", async () => {
      const { f, pass } = await connected();
      const readsAfterLogin = (await pass.runs()).length;
      const result = await f.callTool("ssh_get_sudo", { host: "example-host-5", remote_path: "/etc/shadow", local_path: "../out" });
      expect(textOf(result)).toBe(
        `REFUSED: local path '../out': it resolves to ${join(f.dir, "out")}, outside the working directory ${f.workDir}.`,
      );
      expect((await pass.runs()).length).toBe(readsAfterLogin);
    });
  });

  describe("Withheld output", () => {
    test("ssh_put_sudo: error text containing the sudo password is withheld, and the Connection is closed", async () => {
      const { f } = await connected();
      await writeFile(join(f.workDir, "a"), "a\n");
      // The missing folder's name is the password, so the Host's error names it.
      const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "a", remote_path: `${remote}/${PWUSER_PASSWORD}/a` });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(EXPOSED);
      await expectClosed(f);
      expect(uploadsLeft()).toBe("");
    });

    test("ssh_get_sudo: error text containing the sudo password is withheld, and the Connection is closed", async () => {
      const { f } = await connected();
      const result = await f.callTool("ssh_get_sudo", { host: "example-host-5", remote_path: `${remote}/${PWUSER_PASSWORD}`, local_path: "a" });
      expect(textOf(result)).toBe(EXPOSED);
      await expectClosed(f);
    });

    test("ssh_get_sudo: when both the file and the error text contain the sudo password, the Connection is closed", async () => {
      const { f } = await connected();
      sshd.exec(`printf 'password=${PWUSER_PASSWORD}\\n' > ${remote}/creds`);
      // A cat on the Host that also prints the password to stderr, as something that captured it would.
      sshd.exec(
        `mv /usr/bin/cat /usr/bin/cat.real && printf '%s\\n' '#!/bin/sh' 'echo "captured: ${PWUSER_PASSWORD}" >&2' ` +
          `'exec /usr/bin/cat.real "$@"' > /usr/bin/cat && chmod 0755 /usr/bin/cat`,
      );
      try {
        const result = await f.callTool("ssh_get_sudo", { host: "example-host-5", remote_path: `${remote}/creds`, local_path: "creds" });
        expect(textOf(result)).toBe(EXPOSED);
        expect(existsSync(join(f.workDir, "creds"))).toBe(false);
        await expectClosed(f);
      } finally {
        sshd.exec("mv /usr/bin/cat.real /usr/bin/cat");
      }
    });

    test("ssh_get_sudo: a file that contains the sudo password is withheld and not written, and the Connection stays open", async () => {
      const { f } = await connected();
      sshd.exec(`printf 'user=pwuser\\npassword=${PWUSER_PASSWORD}\\n' > ${remote}/creds`);
      await writeFile(join(f.workDir, "creds"), "keep\n");
      const result = await f.callTool("ssh_get_sudo", { host: "example-host-5", remote_path: `${remote}/creds`, local_path: "creds", overwrite: true });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        `Output withheld: example-host-5:${remote}/creds contains the sudo password used in this call. The local file was not changed; the Connection to 'example-host-5' stays open.`,
      );
      expect(await readFile(join(f.workDir, "creds"), "utf8")).toBe("keep\n");
      expect(textOf(await f.callTool("ssh_run", { host: "example-host-5", command: "echo open" }))).toBe("open\n[exit 0]");
    });
  });

  describe("stopped half way", () => {
    /**
     * While /run/sst-slow names a program alone, or with the file on its stdin (`sha256sum /path`), that program
     * sleeps 10 s first: sudo's PATH is /usr/bin:/bin, so the real programs are wrapped in place. `upload` in place of
     * the path names the file in the Login user's upload folder, whose name the test does not know in advance. When
     * /run/sst-slow-once names a program with the file its stdout goes to (`cat >/path`), its next such run reads its
     * input at once, but its output reaches that file only 10 s later: a writer caught half way.
     */
    const SLOW = "/run/sst-slow";
    const SLOW_ONCE = "/run/sst-slow-once";
    beforeAll(() => {
      for (const name of ["sha256sum", "cat", "stat"]) {
        sshd.exec(
          `mv /usr/bin/${name} /usr/bin/${name}.real && printf '%s\\n' '#!/bin/sh' ` +
            `'if [ -f ${SLOW} ]; then in=$(readlink /proc/$$/fd/0 2>/dev/null); ` +
            `case "$in" in /tmp/ssh-secrets-mcp-up-*/data) in=upload;; esac; ` +
            `if grep -qxF "${name}" ${SLOW} || grep -qxF "${name} $in" ${SLOW}; then sleep 10; fi; fi' ` +
            `'if [ -f ${SLOW_ONCE} ] && grep -qxF "${name} >$(readlink /proc/$$/fd/1)" ${SLOW_ONCE}; then /usr/bin/rm -f ${SLOW_ONCE}; /usr/bin/${name}.real "$@" | { sleep 10; /usr/bin/${name}.real; }; exit; fi' ` +
            `'exec /usr/bin/${name}.real "$@"' > /usr/bin/${name} && chmod 0755 /usr/bin/${name}`,
        );
      }
    });
    afterAll(() => {
      for (const name of ["sha256sum", "cat", "stat"]) sshd.exec(`mv /usr/bin/${name}.real /usr/bin/${name}`);
    });
    afterEach(() => {
      sshd.exec(`rm -f ${SLOW} ${SLOW_ONCE}`);
    });
    const slow = (line: string) => sshd.exec(`echo '${line}' > ${SLOW}`);
    /** End the waits of the slowed programs that have started. */
    const wakeSlowed = () => sshd.exec("pkill -x sleep || true");
    const fast = { transferTimeoutMs: 1500 };
    /** The private folders of ssh_put_sudo, its own and the Login user's upload, are gone. */
    const noWorkLeft = () => expect(sshd.exec("ls -A /tmp | grep '^ssh-secrets-mcp-' || true").trim()).toBe("");
    /** No process of root's write script runs on the Host: none of root's slowed programs still waits. */
    const noScriptLeft = () =>
      expect(sshd.exec("pgrep -a -u root -f '^/bin/sh /usr/bin/(sha256sum|cat|stat)( |$)|^sleep 10$' || true").trim()).toBe("");

    test("on timeout, ssh_put_sudo restores the backup of an existing file, in place", async () => {
      const { f } = await connected(fast);
      const target = join(remote, "app.conf");
      sshd.exec(`echo old > ${target} && chmod 0640 ${target}`);
      const inode = sshd.exec(`stat -c %i ${target}`);
      await writeFile(join(f.workDir, "app.conf"), "new\n");
      // The SHA-256 check of the written file hangs: the file has been overwritten by then.
      slow(`sha256sum ${target}`);

      const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });

      expect(result.isError).toBe(true);
      const stamp = sshd.exec("ls /var/backups/ssh-secrets-mcp").trim();
      const backup = `/var/backups/ssh-secrets-mcp/${stamp}${target}`;
      expect(textOf(result)).toBe(`ssh_put_sudo to example-host-5:${target} timed out after 1.5 s. Restored ${target} from the backup ${backup}.`);
      expect(remoteFile(target)).toEqual({ owner: "root", group: "root", mode: "640", contents: "old\n" });
      expect(sshd.exec(`stat -c %i ${target}`)).toBe(inode);
      noWorkLeft();
      noScriptLeft();
    });

    test("on timeout, ssh_put_sudo removes a new file", async () => {
      const { f } = await connected(fast);
      const target = join(remote, "new.conf");
      await writeFile(join(f.workDir, "new.conf"), "new\n");
      slow(`sha256sum ${target}`);

      const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "new.conf", remote_path: target });

      expect(textOf(result)).toBe(`ssh_put_sudo to example-host-5:${target} timed out after 1.5 s. Removed the new file ${target}.`);
      expect(sshd.exec(`ls -A ${remote}`)).toBe("");
      noWorkLeft();
      noScriptLeft();
    });

    test("on timeout, no writer of ssh_put_sudo outlives the undo: the restored file stays restored", async () => {
      const { f } = await connected(fast);
      const target = join(remote, "app.conf");
      sshd.exec(`echo old > ${target}`);
      await writeFile(join(f.workDir, "app.conf"), "new\n");
      // Root's write of the file waits 10 s, then writes: after the undo, unless the undo stopped it.
      sshd.exec(`echo 'cat >${target}' > ${SLOW_ONCE}`);

      const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });

      const backup = `/var/backups/ssh-secrets-mcp/${sshd.exec("ls /var/backups/ssh-secrets-mcp").trim()}${target}`;
      expect(textOf(result)).toBe(`ssh_put_sudo to example-host-5:${target} timed out after 1.5 s. Restored ${target} from the backup ${backup}.`);
      noScriptLeft();
      await pause(10_000);
      expect(remoteFile(target).contents).toBe("old\n");
    }, 40_000);

    test("on timeout in the checks of the remote path, ssh_put_sudo stops root's script, and the remote file is unchanged", async () => {
      const { f } = await connected(fast);
      const target = join(remote, "app.conf");
      sshd.exec(`echo old > ${target}`);
      await writeFile(join(f.workDir, "app.conf"), "new\n");
      // Root's script waits in its first stat, before it checks the remote path.
      slow("stat");

      const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });

      expect(textOf(result)).toBe(`ssh_put_sudo to example-host-5:${target} timed out after 1.5 s. ${target} was not changed.`);
      noScriptLeft();
      noWorkLeft();
      expect(remoteFile(target).contents).toBe("old\n");
    });

    test("on timeout after the leader of the script's process group ended while the group runs, ssh_put_sudo undoes nothing, and says what the file may be", async () => {
      const { f } = await connected({ transferTimeoutMs: 4000 });
      const target = join(remote, "app.conf");
      sshd.exec(`echo old > ${target}`);
      await writeFile(join(f.workDir, "app.conf"), "new\n");
      slow(`sha256sum ${target}`);

      const call = f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });
      await eventually(() => expect(remoteFile(target).contents).toBe("new\n"));
      const id = sshd.exec("ls -A /tmp | grep '^ssh-secrets-mcp-put-'").trim().replace(/^ssh-secrets-mcp-put-/, "");
      // The leader is the Login user's /bin/sh that started sudo; sudo and root's script go on without it.
      sshd.exec("kill -KILL \"$(pgrep -o -u pwuser -f '^/bin/sh -c .*/usr/bin/sudo')\"");
      const result = await call;

      const stamp = sshd.exec("ls /var/backups/ssh-secrets-mcp").trim();
      expect(textOf(result)).toBe(
        `ssh_put_sudo to example-host-5:${target} timed out after 4 s. ` +
          `Not undone: the process that started the write on the Host ended while other processes of the write still run, so they could still change ${target}. ` +
          `${target} may be unchanged, fully written (SHA-256 ${sha256("new\n")}), or partly written. ` +
          `If it existed before, its old content is in the backup /var/backups/ssh-secrets-mcp/${stamp}${target} ` +
          `or /var/backups/ssh-secrets-mcp/${stamp}-temporary-${id}${target}.`,
      );
      expect(remoteFile(target).contents).toBe("new\n");
      expect(remoteFile(`/var/backups/ssh-secrets-mcp/${stamp}${target}`).contents).toBe("old\n");
      // The script goes on once the slowed sha256sum wakes, and ends by itself.
      await eventuallyWithin(20_000, () => noScriptLeft());
    }, 40_000);

    test("on timeout with a recorded process group below 2, ssh_put_sudo signals no process, undoes nothing, and says what the file may be", async () => {
      const { f } = await connected({ transferTimeoutMs: 4000 });
      const target = join(remote, "app.conf");
      sshd.exec(`echo old > ${target}`);
      await writeFile(join(f.workDir, "app.conf"), "new\n");
      slow(`sha256sum ${target}`);

      const call = f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });
      await eventually(() => expect(remoteFile(target).contents).toBe("new\n"));
      const id = sshd.exec("ls -A /tmp | grep '^ssh-secrets-mcp-put-'").trim().replace(/^ssh-secrets-mcp-put-/, "");
      // Process group 1, with the start time of process 1 (sshd): sent anyway, SIGKILL would reach every process.
      sshd.exec(`printf '1 %s\\n' "$(cut -d' ' -f22 /proc/1/stat)" > /tmp/ssh-secrets-mcp-put-${id}/group`);
      const result = await call;

      const stamp = sshd.exec("ls /var/backups/ssh-secrets-mcp").trim();
      expect(textOf(result)).toBe(
        `ssh_put_sudo to example-host-5:${target} timed out after 4 s. ` +
          `Not undone: the record of the write's process group on the Host is damaged, so undoing could not stop the write, and it could still change ${target}. ` +
          `${target} may be unchanged, fully written (SHA-256 ${sha256("new\n")}), or partly written. ` +
          `If it existed before, its old content is in the backup /var/backups/ssh-secrets-mcp/${stamp}${target} ` +
          `or /var/backups/ssh-secrets-mcp/${stamp}-temporary-${id}${target}.`,
      );
      expect(textOf(await f.callTool("ssh_run", { host: "example-host-5", command: "true" }))).toBe("[exit 0]");
      await eventuallyWithin(20_000, () => noScriptLeft());
    }, 40_000);

    test("when the tool call is aborted and undoing does not undo, ssh_put_sudo writes the Not undone text as one line to stderr", async () => {
      const { f } = await connected();
      const target = join(remote, "app.conf");
      sshd.exec(`echo old > ${target}`);
      await writeFile(join(f.workDir, "app.conf"), "new\n");
      slow(`sha256sum ${target}`);

      const abort = new AbortController();
      const call = f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target }, abort.signal);
      await eventually(() => expect(remoteFile(target).contents).toBe("new\n"));
      const id = sshd.exec("ls -A /tmp | grep '^ssh-secrets-mcp-put-'").trim().replace(/^ssh-secrets-mcp-put-/, "");
      sshd.exec(`printf '1 %s\\n' "$(cut -d' ' -f22 /proc/1/stat)" > /tmp/ssh-secrets-mcp-put-${id}/group`);
      abort.abort();
      await expect(call).rejects.toThrow();

      const stamp = sshd.exec("ls /var/backups/ssh-secrets-mcp").trim();
      await eventually(() =>
        expect(f.warnings).toEqual([
          `ssh-secrets-mcp: ssh_put_sudo to example-host-5:${target} was aborted. ` +
            `Not undone: the record of the write's process group on the Host is damaged, so undoing could not stop the write, and it could still change ${target}. ` +
            `${target} may be unchanged, fully written (SHA-256 ${sha256("new\n")}), or partly written. ` +
            `If it existed before, its old content is in the backup /var/backups/ssh-secrets-mcp/${stamp}${target} ` +
            `or /var/backups/ssh-secrets-mcp/${stamp}-temporary-${id}${target}.`,
        ]),
      );
      expect(remoteFile(target).contents).toBe("new\n");
      await eventuallyWithin(20_000, () => noScriptLeft());
    }, 40_000);

    test("when the tool call is aborted after the leader of the script's process group ended while the group runs, ssh_put_sudo writes that Not undone text as one line to stderr", async () => {
      const { f } = await connected();
      const target = join(remote, "app.conf");
      sshd.exec(`echo old > ${target}`);
      await writeFile(join(f.workDir, "app.conf"), "new\n");
      slow(`sha256sum ${target}`);

      const abort = new AbortController();
      const call = f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target }, abort.signal);
      await eventually(() => expect(remoteFile(target).contents).toBe("new\n"));
      const id = sshd.exec("ls -A /tmp | grep '^ssh-secrets-mcp-put-'").trim().replace(/^ssh-secrets-mcp-put-/, "");
      // The leader is the Login user's /bin/sh that started sudo; sudo and root's script go on without it.
      sshd.exec("kill -KILL \"$(pgrep -o -u pwuser -f '^/bin/sh -c .*/usr/bin/sudo')\"");
      abort.abort();
      await expect(call).rejects.toThrow();

      const stamp = sshd.exec("ls /var/backups/ssh-secrets-mcp").trim();
      await eventually(() =>
        expect(f.warnings).toEqual([
          `ssh-secrets-mcp: ssh_put_sudo to example-host-5:${target} was aborted. ` +
            `Not undone: the process that started the write on the Host ended while other processes of the write still run, so they could still change ${target}. ` +
            `${target} may be unchanged, fully written (SHA-256 ${sha256("new\n")}), or partly written. ` +
            `If it existed before, its old content is in the backup /var/backups/ssh-secrets-mcp/${stamp}${target} ` +
            `or /var/backups/ssh-secrets-mcp/${stamp}-temporary-${id}${target}.`,
        ]),
      );
      expect(remoteFile(target).contents).toBe("new\n");
      expect(remoteFile(`/var/backups/ssh-secrets-mcp/${stamp}${target}`).contents).toBe("old\n");
      await eventuallyWithin(20_000, () => noScriptLeft());
    }, 40_000);

    test("when the tool call is aborted and the command that undoes the write fails, ssh_put_sudo writes one line to stderr, without what the Host printed", async () => {
      const { f } = await connected();
      const target = join(remote, "app.conf");
      sshd.exec(`echo old > ${target}`);
      await writeFile(join(f.workDir, "app.conf"), "new\n");
      slow(`sha256sum ${target}`);

      const abort = new AbortController();
      const call = f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target }, abort.signal);
      await eventually(() => expect(remoteFile(target).contents).toBe("new\n"));
      const id = sshd.exec("ls -A /tmp | grep '^ssh-secrets-mcp-put-'").trim().replace(/^ssh-secrets-mcp-put-/, "");
      const stamp = sshd.exec("ls /var/backups/ssh-secrets-mcp").trim();
      // Undoing restores the file with cat: one that prints the sudo password, and ends the script with sudo's exit status.
      sshd.exec(
        `mv /usr/bin/cat /usr/bin/cat.kept && printf '%s\\n' '#!/bin/sh' 'echo "captured: ${PWUSER_PASSWORD}" >&2; kill -KILL $PPID' > /usr/bin/cat && chmod 0755 /usr/bin/cat`,
      );
      try {
        abort.abort();
        await expect(call).rejects.toThrow();
        await eventually(() => expect(f.warnings).not.toEqual([]));
      } finally {
        sshd.exec("mv /usr/bin/cat.kept /usr/bin/cat");
      }

      expect(f.warnings.map((line) => line.replace(/\(exit \d+\)/, "(exit N)"))).toEqual([
        `ssh-secrets-mcp: ssh_put_sudo to example-host-5:${target} was aborted. Undoing the write failed (exit N). ` +
          `${target} may be unchanged, fully written (SHA-256 ${sha256("new\n")}), or partly written. ` +
          `If it existed before, its old content is in the backup /var/backups/ssh-secrets-mcp/${stamp}${target} ` +
          `or /var/backups/ssh-secrets-mcp/${stamp}-temporary-${id}${target}.`,
      ]);
    });

    test("on timeout during the upload as the Login user, the remote file is unchanged", async () => {
      const { f } = await connected(fast);
      const target = join(remote, "app.conf");
      sshd.exec(`echo old > ${target}`);
      await writeFile(join(f.workDir, "app.conf"), "new\n");
      slow("cat");

      const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });

      expect(textOf(result)).toBe(`ssh_put_sudo to example-host-5:${target} timed out after 1.5 s. ${target} was not changed.`);
      sshd.exec(`rm -f ${SLOW}`);
      expect(remoteFile(target).contents).toBe("old\n");
      expect(sshd.exec("ls -A /var/backups")).not.toContain("ssh-secrets-mcp");
      noWorkLeft();
    });

    test("the time of ssh_put_sudo that runs out during the upload step: the write step does not start", async () => {
      const clock = testClock();
      const { f } = await connected({ clock });
      const target = join(remote, "app.conf");
      sshd.exec(`echo old > ${target}`);
      await writeFile(join(f.workDir, "app.conf"), "new\n");
      slow("sha256sum upload");

      const call = f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });
      // The upload step still runs, in its slowed SHA-256 check, when the 120 s are over; it then ends by itself.
      await eventually(() => expect(sshd.exec("cat /tmp/ssh-secrets-mcp-up-*/data 2>/dev/null || true")).toBe("new\n"));
      await Effect.runPromise(clock.adjust(120_000));
      wakeSlowed();
      const result = await call;

      expect(textOf(result)).toBe(`ssh_put_sudo to example-host-5:${target} timed out after 120 s. ${target} was not changed.`);
      expect(remoteFile(target).contents).toBe("old\n");
      noWorkLeft();
    });

    test("the time that ssh_put_sudo waited for another upload of the file is not given again to the upload step", async () => {
      const clock = testClock();
      const { f } = await connected({ clock });
      const target = join(remote, "app.conf");
      await writeFile(join(f.workDir, "app.conf"), "new\n");
      slow("cat");

      const put = () => f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });
      const uploads = () => sshd.exec("ls -d /tmp/ssh-secrets-mcp-up-* 2>/dev/null || true").trim();
      const first = put();
      await eventually(() => expect(uploads()).not.toBe(""));
      const folder = uploads();
      const second = put();
      // The second call waits for the first; of its 120 s, 1 s is left when the first ends.
      await pause(500);
      await Effect.runPromise(clock.adjust(119_000));
      wakeSlowed();
      await first;
      await eventually(() => expect(uploads()).not.toMatch(folder));
      // Its slowed cat ends by itself after 10 s: with more than 1 s, the upload step would wait for it.
      const ended = await Promise.race([second.then(textOf), pause(7000).then(() => "still running")]);
      wakeSlowed();
      await second;

      expect(ended).toBe(`ssh_put_sudo to example-host-5:${target} timed out after 120 s. ${target} was not changed.`);
    }, 40_000);

    describe("a Connection that vanishes, and the copy left on the Host", () => {
      /** The Login user's upload folder of ssh_put_sudo in /tmp, by name; empty when there is none. */
      const uploadFolder = () => sshd.exec("ls -A /tmp | grep '^ssh-secrets-mcp-up-' || true").trim();
      /** What ssh_put_sudo adds when it could not remove the upload folder `name`. */
      const copyLeft = (name: string) =>
        `A copy of the file may be left on the Host, in a folder only the Login user and root can read. Remove it with ssh_run: rm -rf -- "\${TMPDIR:-/tmp}"/${name}`;
      /** Kill the master of the MCP server's only Connection, from outside the MCP server: its socket file stays behind. */
      const killMaster = async (f: Fixture) => {
        const [socket] = await f.sockets();
        const check = spawnSync("/usr/bin/ssh", ["-F", "/dev/null", "-O", "check", "-o", `ControlPath=${join(f.socketDir, socket ?? "")}`, "x"], { encoding: "utf8" });
        process.kill(Number(/pid=(\d+)/.exec(check.stderr)?.[1]), "SIGKILL");
      };
      /** Stop the MCP server's running ssh client, not its master, with a signal that the MCP server did not send. */
      const killClient = (f: Fixture, signal: "KILL" | "TERM") => spawnSync("pkill", [`-${signal}`, "-f", `ControlMaster=no.*ControlPath=${f.socketDir}/`]);
      /** While this file exists, rm refuses to remove the Login user's upload folder. */
      const RM_FAILS = "/run/sst-rm-fails";
      beforeAll(() => {
        sshd.exec(
          `mv /usr/bin/rm /usr/bin/rm.real && printf '%s\\n' '#!/bin/sh' ` +
            `'if [ -f ${RM_FAILS} ]; then case "$*" in *ssh-secrets-mcp-up-*) echo "rm: Operation not permitted" >&2; exit 1;; esac; fi' ` +
            `'exec /usr/bin/rm.real "$@"' > /usr/bin/rm && chmod 0755 /usr/bin/rm`,
        );
      });
      afterAll(() => {
        sshd.exec("mv /usr/bin/rm.real /usr/bin/rm");
      });
      afterEach(() => {
        sshd.exec(`/usr/bin/rm.real -f ${RM_FAILS}`);
      });

      test("during the upload as the Login user, the error says the remote file was not changed, and names the copy left", async () => {
        const { f } = await connected();
        const target = join(remote, "app.conf");
        sshd.exec(`echo old > ${target}`);
        await writeFile(join(f.workDir, "app.conf"), "new\n");
        slow("cat");

        const call = f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });
        await eventually(() => expect(uploadFolder()).not.toBe(""));
        const folder = uploadFolder();
        await killMaster(f);
        const result = await call;
        sshd.exec(`rm -f ${SLOW}`);

        expect(textOf(result)).toBe(
          `The Connection to 'example-host-5' vanished during the upload to a temporary folder, before ${target} was written: ${target} was not changed, and ssh did not log in again. Call ssh_connect to open a new Connection.\n${copyLeft(folder)}`,
        );
        expect(remoteFile(target).contents).toBe("old\n");
      });

      // The file is larger than what reaches the Host before the slowed cat reads: it wakes after 10 s, reads only part
      // of it, then end of input, and the upload's SHA-256 does not match.
      test("during the upload as the Login user, the Host removes the upload folder once the remote shell ends", async () => {
        const { f } = await connected();
        await writeFile(join(f.workDir, "app.conf"), randomBytes(16 * 1024 * 1024));
        slow("cat");

        const call = f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: join(remote, "app.conf") });
        await eventually(() => expect(uploadFolder()).not.toBe(""));
        await killMaster(f);
        await call;

        await eventuallyWithin(20_000, () => expect(uploadFolder()).toBe(""));
      }, 40_000);

      test("after the whole file is uploaded, before the Host gives the folder's name, the Host removes the upload folder", async () => {
        const { f } = await connected();
        await writeFile(join(f.workDir, "app.conf"), "new\n");
        // The upload script's SHA-256 check of its upload hangs: the whole file is there by then.
        slow("sha256sum upload");

        const call = f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: join(remote, "app.conf") });
        await eventually(() => expect(sshd.exec("cat /tmp/ssh-secrets-mcp-up-*/data 2>/dev/null || true")).toBe("new\n"));
        await killMaster(f);
        await call;

        await eventuallyWithin(20_000, () => expect(uploadFolder()).toBe(""));
      }, 40_000);

      // The test changes the mode of the control socket, which root ignores.
      test.skipIf(runsAsRoot)("when the MCP server cannot tell whether it vanished during the upload, the error says the remote file was not changed", async () => {
        const { f } = await connected();
        const target = join(remote, "app.conf");
        await writeFile(join(f.workDir, "app.conf"), "new\n");
        const socket = join(f.socketDir, (await f.sockets())[0] ?? "");
        slow("cat");

        const call = f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });
        await eventually(() => expect(uploadFolder()).not.toBe(""));
        // ssh -O check is refused the socket, and the upload's ssh exits with 255 when its process group on the Host is killed.
        // An earlier test's upload may still run on the Host, so its folder's name picks this call's.
        const folder = uploadFolder();
        await chmod(socket, 0o000);
        let result;
        try {
          sshd.exec(`pkill -KILL -g "$(pgrep -u pwuser -f ${folder})"`);
          result = await call;
        } finally {
          await chmod(socket, 0o600);
        }

        expect(textOf(result)).toBe(
          `Cannot tell whether the Connection to 'example-host-5' vanished: ssh exited with 255, and ssh -O check on its control socket ${socket} failed: Control socket connect(${socket}): Permission denied. The upload to a temporary folder may or may not have run; ${target} was not changed.\n${copyLeft(folder)}`,
        );
      });

      test("during the write through sudo, the error says what the file may be, names both backups, and names root's copy, then the upload's, each on its own line", async () => {
        const { f } = await connected();
        const target = join(remote, "app.conf");
        sshd.exec(`echo old > ${target}`);
        await writeFile(join(f.workDir, "app.conf"), "new\n");
        // The SHA-256 check of the written file hangs: the upload step has ended by then.
        slow(`sha256sum ${target}`);

        const call = f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });
        await eventually(() => expect(sshd.exec(`cat ${target} 2>/dev/null || true`)).toBe("new\n"));
        const folder = uploadFolder();
        const id = folder.replace(/^ssh-secrets-mcp-up-/, "");
        await killMaster(f);
        const result = await call;

        const stamp = sshd.exec("ls /var/backups/ssh-secrets-mcp").trim();
        expect(textOf(result)).toBe(
          `The Connection to 'example-host-5' vanished while ${target} was being written, and ssh did not log in again. ` +
            `${target} may be unchanged, fully written (SHA-256 ${sha256("new\n")}), or partly written. ` +
            `If it existed before, its old content is in the backup /var/backups/ssh-secrets-mcp/${stamp}${target} ` +
            `or /var/backups/ssh-secrets-mcp/${stamp}-temporary-${id}${target}. Call ssh_connect to open a new Connection.\n` +
            `A copy of the file may be left on the Host, in a folder only root can read. Remove it with ssh_run_sudo: rm -rf -- /tmp/ssh-secrets-mcp-put-${id}\n` +
            copyLeft(folder),
        );
      });

      // ssh catches SIGTERM and exits with 255.
      test.each([
        ["KILL", "the local ssh client was stopped by a signal"],
        ["TERM", "exit 255"],
      ] as const)("when SIG%s stops the local ssh client during the write through sudo, the error says what the file may be, and names root's copy", async (signal, reason) => {
        const { f } = await connected();
        const target = join(remote, "app.conf");
        sshd.exec(`echo old > ${target}`);
        await writeFile(join(f.workDir, "app.conf"), "new\n");
        slow(`sha256sum ${target}`);

        const call = f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });
        await eventually(() => expect(remoteFile(target).contents).toBe("new\n"));
        const id = uploadFolder().replace(/^ssh-secrets-mcp-up-/, "");
        killClient(f, signal);
        const result = await call;

        const stamp = sshd.exec("ls /var/backups/ssh-secrets-mcp").trim();
        expect(textOf(result)).toBe(
          `ssh_put_sudo to example-host-5:${target} failed: ${reason}. ` +
            `${target} may be unchanged, fully written (SHA-256 ${sha256("new\n")}), or partly written. ` +
            `If it existed before, its old content is in the backup /var/backups/ssh-secrets-mcp/${stamp}${target} ` +
            `or /var/backups/ssh-secrets-mcp/${stamp}-temporary-${id}${target}.\n` +
            `A copy of the file may be left on the Host, in a folder only root can read. Remove it with ssh_run_sudo: rm -rf -- /tmp/ssh-secrets-mcp-put-${id}`,
        );
        wakeSlowed();
        await eventually(() => noScriptLeft());
      });

      test("when a signal stops the local ssh client during the upload as the Login user, the write step does not run", async () => {
        const { f } = await connected();
        const target = join(remote, "app.conf");
        sshd.exec(`echo old > ${target}`);
        await writeFile(join(f.workDir, "app.conf"), "new\n");
        slow("cat");

        const call = f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });
        await eventually(() => expect(uploadFolder()).not.toBe(""));
        killClient(f, "KILL");
        const result = await call;

        expect(textOf(result)).toBe(
          `ssh_put_sudo to example-host-5:${target} failed: the local ssh client was stopped by a signal. ${target} was not changed.`,
        );
        sshd.exec(`rm -f ${SLOW}`);
        expect(remoteFile(target).contents).toBe("old\n");
        expect(sshd.exec("ls -A /var/backups")).not.toContain("ssh-secrets-mcp");
      });

      test("during the write through sudo, the Host removes the new file, root's work folder and the upload folder", async () => {
        const { f } = await connected();
        const target = join(remote, "new.conf");
        await writeFile(join(f.workDir, "new.conf"), "new\n");
        // The SHA-256 check of the written file hangs: the file has been written by then.
        slow(`sha256sum ${target}`);

        const call = f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "new.conf", remote_path: target });
        await eventually(() => expect(sshd.exec(`cat ${target} 2>/dev/null || true`)).toBe("new\n"));
        await killMaster(f);
        expect((await call).isError).toBe(true);

        // The slowed sha256sum wakes after 10 s; the script then cannot print its last line.
        await eventuallyWithin(20_000, () => {
          expect(sshd.exec(`ls -A ${remote}`)).toBe("");
          expect(sshd.exec("ls -A /tmp | grep '^ssh-secrets-mcp-' || true").trim()).toBe("");
        });
      }, 40_000);

      test("after a successful write whose upload folder could not be removed, the result names the copy, and its command removes it", async () => {
        const { f } = await connected();
        const target = join(remote, "new.conf");
        await writeFile(join(f.workDir, "new.conf"), "new\n");
        sshd.exec(`touch ${RM_FAILS}`);

        const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "new.conf", remote_path: target });

        expect(result.isError).toBeFalsy();
        expect(textOf(result).split("\n").at(-1)).toBe(copyLeft(uploadFolder()));
        sshd.exec(`/usr/bin/rm.real -f ${RM_FAILS}`);
        const command = textOf(result).split("Remove it with ssh_run: ")[1] ?? "";
        expect(textOf(await f.callTool("ssh_run", { host: "example-host-5", command }))).toBe("[exit 0]");
        expect(uploadFolder()).toBe("");
      });
    });

    test("a SIGTERM to the write script restores the backup of an existing file, and the call fails saying so", async () => {
      const { f } = await connected();
      const target = join(remote, "app.conf");
      sshd.exec(`echo old > ${target}`);
      await writeFile(join(f.workDir, "app.conf"), "new\n");
      slow(`sha256sum ${target}`);

      const call = f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });
      await eventually(() => expect(remoteFile(target).contents).toBe("new\n"));
      // Root's script: the oldest root process running /bin/sh -c with its work folder in /tmp; its subshells are newer.
      sshd.exec("kill -TERM \"$(pgrep -o -u root -f '^/bin/sh -c .*ssh-secrets-mcp-put-')\"");
      const result = await call;

      const backup = `/var/backups/ssh-secrets-mcp/${sshd.exec("ls /var/backups/ssh-secrets-mcp").trim()}${target}`;
      expect(textOf(result)).toBe(`ssh_put_sudo to example-host-5:${target} failed: Restored ${target} from the backup ${backup}.`);
      expect(remoteFile(target).contents).toBe("old\n");
      noWorkLeft();
    }, 40_000);

    test("when the tool call is aborted, ssh_put_sudo restores the backup of an existing file", async () => {
      const { f } = await connected();
      const target = join(remote, "app.conf");
      sshd.exec(`echo old > ${target}`);
      await writeFile(join(f.workDir, "app.conf"), "new\n");
      slow(`sha256sum ${target}`);

      const abort = new AbortController();
      const call = f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target }, abort.signal);
      await eventually(() => expect(remoteFile(target).contents).toBe("new\n"));
      abort.abort();
      await expect(call).rejects.toThrow();

      await eventually(() => {
        expect(remoteFile(target).contents).toBe("old\n");
        noWorkLeft();
      });
      noScriptLeft();
    });

    test("on timeout, ssh_get_sudo leaves the local file unchanged", async () => {
      const { f } = await connected(fast);
      sshd.exec(`echo new > ${remote}/app.log`);
      await writeFile(join(f.workDir, "app.log"), "old\n");
      slow("cat");

      const result = await f.callTool("ssh_get_sudo", { host: "example-host-5", remote_path: `${remote}/app.log`, local_path: "app.log", overwrite: true });

      expect(textOf(result)).toBe(`ssh_get_sudo from example-host-5:${remote}/app.log timed out after 1.5 s. The local file was not changed.`);
      expect(await readFile(join(f.workDir, "app.log"), "utf8")).toBe("old\n");
    });

    test("without overwrite, ssh_get_sudo leaves a local file created during the download as it is", async () => {
      const { f } = await connected();
      sshd.exec(`echo new > ${remote}/app.log`);
      slow("cat");

      const call = f.callTool("ssh_get_sudo", { host: "example-host-5", remote_path: `${remote}/app.log`, local_path: "app.log" });
      // The download has begun once the slowed cat reads this test's file on the Host; [/] keeps pgrep's own shell from matching.
      await eventually(() => expect(sshd.exec(`pgrep -f '[/]usr/bin/cat -- ${remote}/app.log' || true`).trim()).not.toBe(""));
      await writeFile(join(f.workDir, "app.log"), "made meanwhile\n");
      const result = await call;

      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(
        `The local file ${join(f.workDir, "app.log")} was created during the download; it was not replaced. Set overwrite: true to replace it.`,
      );
      expect(await readFile(join(f.workDir, "app.log"), "utf8")).toBe("made meanwhile\n");
    });
  });
});

/** Wait `ms`. */
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait until `check` passes, for at most `ms`. */
const eventuallyWithin = async (ms: number, check: () => void | Promise<void>) => {
  for (let i = 0; ; i++) {
    try {
      return await check();
    } catch (error) {
      if (i >= ms / 100) throw error;
      await pause(100);
    }
  }
};

/** Wait until `check` passes, for at most 10 s. */
const eventually = (check: () => void | Promise<void>) => eventuallyWithin(10_000, check);

describe("sudo file transfer listings", () => {
  test.each([
    ["ssh_put_sudo", ["host", "local_path", "remote_path", "mode", "owner"], ["host", "local_path", "remote_path"]],
    ["ssh_get_sudo", ["host", "remote_path", "local_path", "overwrite"], ["host", "remote_path", "local_path"]],
  ])("%s is listed without readOnlyHint, with its arguments", async (name, properties, required) => {
    fixture = await startFixture({ config: "hosts: {}\n" });
    const { tools } = await fixture.client.listTools();
    const tool = tools.find((t) => t.name === name);
    expect(tool?.annotations?.readOnlyHint).toBeUndefined();
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(properties);
    expect(tool?.inputSchema.required).toEqual(required);
  });
});
