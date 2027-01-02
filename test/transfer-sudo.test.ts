/**
 * ssh_put_sudo and ssh_get_sudo, on the Docker sshd: `pwuser` logs in with its password and has `ALL=(ALL) ALL`,
 * so sudo needs the password. The MCP server gets it from a fake `pass` (`pass_path`). Tests check and prepare the
 * Host's files as root with `docker exec`, outside any Connection.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { shQuote } from "../src/shell.ts";
import { type DockerSshd, dockerImageAvailable, PWUSER_PASSWORD, startDockerSshd } from "./docker-sshd.ts";
import { type Fixture, startFixture, textOf } from "./fixture.ts";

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

  const EXPOSED_IN_SUDO =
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

  describe("a remote path with a folder that is a symlink", () => {
    const call = async (f: Fixture, tool: string, path: string) => {
      await writeFile(join(f.workDir, "up"), "new\n");
      const args = tool.startsWith("ssh_put") ? { local_path: "up" } : { local_path: "down", overwrite: true };
      return f.callTool(tool, { host: "example-host-5", remote_path: path, ...args });
    };
    const WITHOUT_F = "#!/bin/sh\n[ \"$1\" != -f ] || { echo 'readlink: illegal option -- f' >&2; exit 1; }\nexec /usr/bin/readlink.real \"$@\"\n";
    afterEach(() => {
      sshd.exec("[ ! -e /usr/bin/readlink.real ] || mv /usr/bin/readlink.real /usr/bin/readlink");
    });

    test.each(["ssh_put_sudo", "ssh_get_sudo"])("%s refuses it also when the real path cannot be found", async (tool) => {
      const { f } = await connected();
      sshd.exec(`cd ${remote} && mkdir real && echo old > real/file && ln -s real linked && ln -s loop loop && ln -s / to-root && ln -s none/../real dangling`);
      const refusal = (path: string, why: string) => ` failed: REFUSED: a folder in the path ${path} is a symlink${why}. Give the real path.`;
      const unknown = ", and its real path cannot be found";
      for (const path of [`${remote}/loop/file`, `${remote}/loop/`, `${remote}/dangling/file`]) expect(textOf(await call(f, tool, path))).toContain(refusal(path, unknown));

      sshd.exec("mv /usr/bin/readlink /usr/bin/readlink.real");
      for (const path of [`${remote}/linked/file`, `${remote}/linked/`]) expect(textOf(await call(f, tool, path))).toContain(refusal(path, unknown));

      sshd.exec(`printf %s ${shQuote(WITHOUT_F)} > /usr/bin/readlink && chmod 0755 /usr/bin/readlink`);
      for (const [path, real] of [
        [`${remote}/linked/file`, `${remote}/real/file`],
        [`${remote}/to-root${remote}/linked/file`, `${remote}/real/file`],
      ] as const) {
        expect(textOf(await call(f, tool, path))).toContain(refusal(path, `; the real path is ${real}`));
      }

      expect(sshd.exec(`cat ${remote}/real/file`)).toBe("old\n");
      expect(existsSync(join(f.workDir, "down"))).toBe(false);
    });

    test("a file that is itself a symlink, behind such a folder, gets the error on the file", async () => {
      const { f } = await connected();
      sshd.exec(`cd ${remote} && mkdir real && echo old > real/file && ln -s file real/link && ln -s real linked`);
      for (const tool of ["ssh_put_sudo", "ssh_get_sudo"]) {
        const path = `${remote}/linked/link`;
        expect(textOf(await call(f, tool, path))).toContain(` failed: REFUSED: ${path} is a symlink to ${remote}/real/file. Give the real path.`);
      }
      expect(sshd.exec(`cat ${remote}/real/file`)).toBe("old\n");
    });

    test("a path with no symlink is used as it is, with double slashes, `.` parts and odd names in it", async () => {
      const { f } = await connected();
      const folder = `${remote}/-n "b" 'c' * \\n`;
      sshd.exec(`mkdir -- ${shQuote(folder)}`);
      const path = `/${folder.replace("/srv/", "/srv//./")}/./file`;
      expect(textOf(await call(f, "ssh_put_sudo", path))).toMatch(/^Uploaded /);
      expect(sshd.exec(`cat -- ${shQuote(`${folder}/file`)}`)).toBe("new\n");
      expect(textOf(await call(f, "ssh_get_sudo", path))).toMatch(/^Downloaded /);
      expect(await readFile(join(f.workDir, "down"), "utf8")).toBe("new\n");
    });

    test("ssh_put and ssh_get follow it", async () => {
      const { f } = await connected();
      sshd.exec(`chown pwuser ${remote} && mkdir ${remote}/real && chown pwuser ${remote}/real && ln -s real ${remote}/linked`);
      expect(textOf(await call(f, "ssh_put", `${remote}/linked/file`))).toMatch(/^Uploaded /);
      expect(sshd.exec(`cat ${remote}/real/file`)).toBe("new\n");
      expect(textOf(await call(f, "ssh_get", `${remote}/linked/file`))).toMatch(/^Downloaded /);
    });
  });

  describe("ssh_put_sudo", () => {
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

      test.each([
        ["on stdout, by an undoing that works", `echo "captured: ${PWUSER_PASSWORD}"`],
        ["on stderr, by an undoing that fails", `echo "captured: ${PWUSER_PASSWORD}" >&2; exit 1`],
      ])("the sudo password printed while a write that timed out is undone, %s: the output is withheld, and the Connection is closed", async (_, line) => {
        const { f } = await connected({ transferTimeoutMs: 2000 });
        const target = join(remote, "app.conf");
        sshd.exec(`echo old > ${target}`);
        await writeFile(join(f.workDir, "app.conf"), "new\n");
        shellFilesRun(`case $BASH_EXECUTION_STRING in *not_undone*) ${line};; *group.new*) exec sleep 5;; esac`);

        const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: target });

        expect(textOf(result)).toBe(EXPOSED_IN_SUDO);
        expect(remoteFile(target).contents).toBe("old\n");
        await expectClosed(f);
      });

      test.each([
        ["in Latin-1", String.raw`printf 'captured: Pw-T\351st-123\n' >&2; exit 1`],
        // The 1 MB (1048576 bytes) that the MCP server keeps starts at the second byte of `é`.
        ["cut inside its character outside ASCII", String.raw`printf 'Pw-T\303\251st-123' >&2; head -c ${1_048_576 - 7} /dev/zero | tr '\0' x >&2; exit 1`],
      ])("a sudo password with a character outside ASCII, printed %s: the output is withheld", async (_, line) => {
        const password = "Pw-Tést-123";
        sshd.exec(`echo 'pwuser:${password}' | chpasswd`);
        try {
          const { f } = await connected({ entry: `${password}\n` });
          await writeFile(join(f.workDir, "app.conf"), "new\n");
          shellFilesRun(inUploadStep(line));

          const result = await f.callTool("ssh_put_sudo", { host: "example-host-5", local_path: "app.conf", remote_path: join(remote, "app.conf") });

          expect(textOf(result)).toBe(EXPOSED_IN_UPLOAD);
          await expectClosed(f);
        } finally {
          sshd.exec(`echo 'pwuser:${PWUSER_PASSWORD}' | chpasswd`);
        }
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
});
