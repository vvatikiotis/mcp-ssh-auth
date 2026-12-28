/**
 * ssh_put_sudo and ssh_get_sudo, on the Docker sshd: `pwuser` logs in with its password and has `ALL=(ALL) ALL`,
 * so sudo needs the password. The MCP server gets it from a fake `pass` (`pass_path`). Tests check and prepare the
 * Host's files as root with `docker exec`, outside any Connection.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { shQuote } from "../src/shell.ts";
import { type DockerSshd, dockerImageAvailable, PWUSER_PASSWORD, startDockerSshd } from "./docker-sshd.ts";
import { type Fixture, runsAsRoot, startFixture, textOf } from "./fixture.ts";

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
  }

  /** An MCP server with an open Connection to example-host-5 (pwuser, password login), and a fresh root-only remote folder. */
  const connected = async (options: StartOptions = {}) => {
    remote = sshd.exec("mktemp -d /srv/sst.XXXXXX").trim();
    sshd.exec(`chmod 0700 ${remote}`);
    const pass = await fakePass(options.entry ?? `${PWUSER_PASSWORD}\nsecond line\n`);
    if (options.keyLogin) sshd.exec(`install -d -o pwuser -m 0700 /home/pwuser/.ssh && cp /root/.ssh/authorized_keys /home/pwuser/.ssh/`);
    fixture = await startFixture({
      config: `hosts:\n  example-host-5: { sudo: true }\npass_path: ${pass.path}\n`,
      sshConfig: sshd.hostBlock("example-host-5", "pwuser") + `Host *\n  IdentityFile ${sshd.clientKey}\n  IdentitiesOnly yes\n`,
      passEntries: ["example-user/example-host-5/pwuser"],
      gpgAgentConf: GUI_PINENTRY,
      ...(options.transferTimeoutMs === undefined ? {} : { transferTimeoutMs: options.transferTimeoutMs }),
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
    test("a wrong password: sudo's own error, as an error result; nothing changes", async () => {
      const { f } = await connected({ entry: "not-the-password\n", keyLogin: true });
      const result = await transfer(f, tool);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/incorrect password attempt/);
      expect(sshd.exec(`ls -A ${remote}`).trim()).toBe(tool === "ssh_get_sudo" ? "down" : "");
      expect(existsSync(join(f.workDir, "down"))).toBe(false);
      expect(uploadsLeft()).toBe("");
    });
  });

  describe("ssh_put_sudo", () => {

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
  });

  describe("stopped half way", () => {
    /**
     * While /run/sst-slow names a program alone, or with the file on its stdin (`sha256sum /path`), that program
     * sleeps 10 s first: sudo's PATH is /usr/bin:/bin, so the real programs are wrapped in place. `upload` in place of
     * the path names the file in the Login user's upload folder, whose name the test does not know in advance.
     */
    const SLOW = "/run/sst-slow";
    beforeAll(() => {
      for (const name of ["sha256sum", "cat", "stat"]) {
        sshd.exec(
          `mv /usr/bin/${name} /usr/bin/${name}.real && printf '%s\\n' '#!/bin/sh' ` +
            `'if [ -f ${SLOW} ]; then in=$(readlink /proc/$$/fd/0 2>/dev/null); ` +
            `case "$in" in /tmp/ssh-secrets-mcp-up-*/data) in=upload;; esac; ` +
            `if grep -qxF "${name}" ${SLOW} || grep -qxF "${name} $in" ${SLOW}; then sleep 10; fi; fi' ` +
            `'exec /usr/bin/${name}.real "$@"' > /usr/bin/${name} && chmod 0755 /usr/bin/${name}`,
        );
      }
    });
    afterAll(() => {
      for (const name of ["sha256sum", "cat", "stat"]) sshd.exec(`mv /usr/bin/${name}.real /usr/bin/${name}`);
    });
    afterEach(() => {
      sshd.exec(`rm -f ${SLOW}`);
    });
    const slow = (line: string) => sshd.exec(`echo '${line}' > ${SLOW}`);
    const fast = { transferTimeoutMs: 1500 };
    /** The private folders of ssh_put_sudo, its own and the Login user's upload, are gone. */
    const noWorkLeft = () => expect(sshd.exec("ls -A /tmp | grep '^ssh-secrets-mcp-' || true").trim()).toBe("");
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
