/**
 * ssh_run_sudo and Withheld output. sudo that needs a password runs on the Docker sshd (`pwuser`, `ALL=(ALL) ALL`);
 * most tests give the MCP server a fake `pass` (`pass_path`) that prints a chosen entry. Tests that need a wrong or
 * unusual entry log in as `keyuser` with the test key, so the entry is read only for sudo.
 */
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { sudoCommand } from "../src/shell.ts";
import { type DockerSshd, dockerImageAvailable, PWUSER_PASSWORD, startDockerSshd } from "./docker-sshd.ts";
import { type FailingCode, failingFileSystem } from "./failing-file-system.ts";
import { type Fixture, type FixtureOptions, runsAsRoot, startFixture, textOf } from "./fixture.ts";
import { startPassStore, type TestPassStore } from "./pass-store.ts";

/** A GUI pinentry in the fixture's ~/.gnupg/gpg-agent.conf, so reading is allowed. */
const GUI_PINENTRY = "pinentry-program /opt/homebrew/bin/pinentry-mac\n";

let scratch: string;
beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "sst-sudo-"));
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

/** A fake `pass` that records its arguments, waits `sleepS` seconds, then prints `output` exactly. */
const fakePass = async (output: string, sleepS = 0) => {
  const folder = await mkdtemp(join(scratch, "bin-"));
  const path = join(folder, "pass");
  await writeFile(join(folder, "output"), output);
  await writeFile(path, `#!/bin/sh\necho "$*" >> '${folder}/runs'\n${sleepS ? `sleep ${sleepS}\n` : ""}cat '${folder}/output'\n`);
  await chmod(path, 0o755);
  const runs = async () => (await readFile(join(folder, "runs"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { path, runs };
};

describe.skipIf(!dockerImageAvailable())("ssh_run_sudo (Docker sshd)", () => {
  let sshd: DockerSshd;
  beforeAll(async () => {
    sshd = await startDockerSshd();
  }, 60_000);
  afterAll(async () => {
    await sshd?.stop();
  });

  /** Keys come from here only, never from ~/.ssh or an agent. pwuser has no key: keys first, then the password. */
  const onlyTestKey = () => `Host *\n  IdentityFile ${sshd.clientKey}\n  IdentitiesOnly yes\n`;

  interface StartOptions {
    /** What the fake pass prints; default: pwuser's password and a second line. */
    readonly entry?: string;
    readonly hosts?: string;
    readonly passEntries?: ReadonlyArray<string>;
    readonly readTimeoutMs?: number;
    readonly passSleepS?: number;
    readonly fileSystem?: FixtureOptions["fileSystem"];
  }

  /** example-host-5 logs in as pwuser (password), dkey as keyuser (key-only Host), droot as root (key). */
  const start = async (options: StartOptions = {}) => {
    const pass = await fakePass(options.entry ?? `${PWUSER_PASSWORD}\nsecond line\n`, options.passSleepS);
    fixture = await startFixture({
      config: `hosts:\n${options.hosts ?? "  example-host-5: { sudo: true }\n"}pass_path: ${pass.path}\n`,
      sshConfig:
        sshd.hostBlock("example-host-5", "pwuser") + sshd.hostBlock("dkey", "keyuser", `  IdentityFile ${sshd.clientKey}`) + sshd.hostBlock("droot", "root") + onlyTestKey(),
      passEntries: options.passEntries ?? ["example-user/example-host-5/pwuser"],
      gpgAgentConf: GUI_PINENTRY,
      ...(options.readTimeoutMs === undefined ? {} : { readTimeoutMs: options.readTimeoutMs }),
      ...(options.fileSystem === undefined ? {} : { fileSystem: options.fileSystem }),
    });
    return { f: fixture, pass };
  };

  /** A fixture whose only Host is dkey, with the pass entry dkey/keyuser holding `entry`. */
  const startKeyuser = (entry: string, options: Omit<StartOptions, "entry" | "hosts" | "passEntries"> = {}) =>
    start({ entry, hosts: "  dkey: { sudo: true }\n", passEntries: ["dkey/keyuser"], ...options });

  const connect = async (f: Fixture, host = "example-host-5") => {
    const result = await f.callTool("ssh_connect", { host, address: sshd.address });
    expect(textOf(result)).toMatch(new RegExp(`^Connected to '${host}'`));
  };

  const sudo = (f: Fixture, command: string, extra: Record<string, unknown> = {}) =>
    f.callTool("ssh_run_sudo", { host: "example-host-5", command, ...extra });

  /** Whether a file exists on the Host, checked as the Login user of `host`. */
  const remoteFileExists = async (f: Fixture, host: string, file: string) =>
    textOf(await f.callTool("ssh_run", { host, command: `test -e ${file} && echo yes || echo no` })) === "yes\n[exit 0]";

  const EXPOSED =
    "SUDO PASSWORD EXPOSED: the output of sudo on 'example-host-5' contained the sudo password used in this call, so something on the Host may have captured it. " +
    "Output withheld, and the Connection to 'example-host-5' was closed. The Operator checks the Login user's shell files on 'example-host-5' " +
    'before approving sudo there again (Operator-Guide.md, "Sudo password exposed").';

  /** The Connection to example-host-5 is closed: ssh_hosts says so, and ssh_run needs ssh_connect first. */
  const expectClosed = async (f: Fixture) => {
    const hosts = JSON.parse(textOf(await f.callTool("ssh_hosts"))) as Array<{ host: string; connection_open: boolean }>;
    expect(hosts.find((h) => h.host === "example-host-5")?.connection_open).toBe(false);
    expect(textOf(await f.callTool("ssh_run", { host: "example-host-5", command: "true" }))).toMatch(/^No Connection to 'example-host-5' is open/);
  };

  test("runs the command as root with the Login user's password from pass", async () => {
    const { f } = await start();
    await connect(f);
    const result = await sudo(f, "id -u");
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe("0\n[exit 0]");
  });

  test("reads the Login user's entry with pass show, once per call", async () => {
    const { f, pass } = await startKeyuser(`${PWUSER_PASSWORD}\n`);
    await connect(f, "dkey");
    expect(await pass.runs()).toEqual([]);
    await f.callTool("ssh_run_sudo", { host: "dkey", command: "true" });
    await f.callTool("ssh_run_sudo", { host: "dkey", command: "true" });
    expect(await pass.runs()).toEqual(["show -- dkey/keyuser", "show -- dkey/keyuser"]);
  });

  test("sudo: false in the Allowlist entry fails without reading the entry or running", async () => {
    const { f, pass } = await start({ hosts: "  example-host-5: { sudo: false }\n" });
    await connect(f);
    const readsAfterLogin = (await pass.runs()).length;
    const result = await sudo(f, "touch /tmp/sudo-false-ran");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `sudo is not allowed on 'example-host-5': its Allowlist entry has sudo: false. Nothing was run. Only the Operator changes that, at hosts.example-host-5.sudo in ${f.configFile}.`,
    );
    expect((await pass.runs()).length).toBe(readsAfterLogin);
    expect(await remoteFileExists(f, "example-host-5", "/tmp/sudo-false-ran")).toBe(false);
  });

  test("no pass entry for the Login user fails with 'no pass entry', without running", async () => {
    const { f, pass } = await start({ hosts: "  dkey: { sudo: true }\n", passEntries: [] });
    await connect(f, "dkey");
    const result = await f.callTool("ssh_run_sudo", { host: "dkey", command: "touch /tmp/no-entry-ran" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "sudo is unavailable on 'dkey': no pass entry <…>/dkey/keyuser holds the sudo password of 'keyuser'. Nothing was run. " +
        `For sudo, the Operator adds it: PASSWORD_STORE_DIR=${f.passStore} pass insert dkey/keyuser.`,
    );
    expect(await pass.runs()).toEqual([]);
    expect(await remoteFileExists(f, "dkey", "/tmp/no-entry-ran")).toBe(false);
  });

  test.skipIf(runsAsRoot)("a pass store that cannot be read fails naming the store and the error code, without running", async () => {
    const { f, pass } = await startKeyuser(`${PWUSER_PASSWORD}\n`);
    await connect(f, "dkey");
    await chmod(f.passStore, 0o000);
    const result = await f.callTool("ssh_run_sudo", { host: "dkey", command: "touch /tmp/unreadable-store-ran" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `The pass store '${f.passStore}' cannot be read (EACCES), so the pass entry of 'dkey' as 'keyuser' cannot be looked up. The Operator makes it, and every folder in it, readable by this OS user. Nothing was run.`,
    );
    expect(await pass.runs()).toEqual([]);
    expect(await remoteFileExists(f, "dkey", "/tmp/unreadable-store-ran")).toBe(false);
  });

  test("two matching pass entries fail with 'ambiguous', listing them, without reading either", async () => {
    const { f, pass } = await start({ hosts: "  dkey: { sudo: true }\n", passEntries: ["a/dkey/keyuser", "b/dkey/keyuser"] });
    await connect(f, "dkey");
    const result = await f.callTool("ssh_run_sudo", { host: "dkey", command: "true" });
    expect(textOf(result)).toBe(
      "The pass entry of 'dkey' as 'keyuser' is ambiguous: a/dkey/keyuser, b/dkey/keyuser (every entry named dkey/keyuser, or ending with /dkey/keyuser, matches). " +
        "Nothing was run: the Operator keeps one of them.",
    );
    expect(await pass.runs()).toEqual([]);
  });

  test("without an open Connection it fails and says to call ssh_connect first", async () => {
    const { f, pass } = await start();
    const result = await sudo(f, "true");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^No Connection to 'example-host-5' is open\. Call ssh_connect/);
    expect(await pass.runs()).toEqual([]);
  });

  test("an entry with an empty first line fails, naming the entry; nothing is run", async () => {
    const { f } = await startKeyuser("\nsecond line\n");
    await connect(f, "dkey");
    const result = await f.callTool("ssh_run_sudo", { host: "dkey", command: "touch /tmp/empty-entry-ran" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "pass entry dkey/keyuser has an empty first line; nothing was sent. " +
        `The Operator puts the Credential on its first line: PASSWORD_STORE_DIR=${f.passStore} pass edit dkey/keyuser. Nothing was run.`,
    );
    expect(await remoteFileExists(f, "dkey", "/tmp/empty-entry-ran")).toBe(false);
  });

  test("only the first line of the entry counts, without one trailing CR", async () => {
    const { f } = await start({ entry: `${PWUSER_PASSWORD}\r\nsecond line\n` });
    await connect(f);
    expect(textOf(await sudo(f, "id -u"))).toBe("0\n[exit 0]");
  });

  test("reading the entry is stopped after the read timeout; nothing is run", async () => {
    const { f } = await startKeyuser(`${PWUSER_PASSWORD}\n`, { passSleepS: 5, readTimeoutMs: 1000 });
    await connect(f, "dkey");
    const result = await f.callTool("ssh_run_sudo", { host: "dkey", command: "touch /tmp/slow-entry-ran" });
    expect(textOf(result)).toBe(
      "Reading pass entry dkey/keyuser timed out after 1 s. On a retry, the Operator answers the pinentry if it asks for the gpg passphrase. Nothing was run.",
    );
    expect(await remoteFileExists(f, "dkey", "/tmp/slow-entry-ran")).toBe(false);
  });

  test("a wrong password: sudo's own error, as an error result", async () => {
    const { f } = await startKeyuser("not-the-password\n");
    await connect(f, "dkey");
    const result = await f.callTool("ssh_run_sudo", { host: "dkey", command: "id -u" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/incorrect password attempt\n\[exit 1\]$/);
  });

  describe("result, timeout and output limits as ssh_run", () => {
    test("a non-zero exit is an error result with [exit N]", async () => {
      const { f } = await start();
      await connect(f);
      const result = await sudo(f, "echo out; sleep 0.2; echo err >&2; exit 3");
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe("out\nerr\n[exit 3]");
    });

    test("a timeout above 120 fails without reading the entry or running", async () => {
      const { f, pass } = await start();
      await connect(f);
      const readsAfterLogin = (await pass.runs()).length;
      const result = await sudo(f, "true", { timeout: 121 });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe("timeout must be a whole number of seconds from 1 to 120; got 121. Nothing was run.");
      expect((await pass.runs()).length).toBe(readsAfterLogin);
    });

    test("on timeout the local client is killed and the call is an error", async () => {
      const { f } = await start();
      await connect(f);
      const result = await sudo(f, "sleep 10", { timeout: 1 });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe("[timed out after 1 s; the local ssh client was killed, the remote command may still be running]");
    });

    test("a signal that stops the local ssh client is an error, saying the remote command may still be running", async () => {
      const { f } = await start();
      await connect(f);
      const running = sudo(f, "touch /tmp/signal-begun; sleep 5");
      await expect.poll(() => remoteFileExists(f, "example-host-5", "/tmp/signal-begun"), { timeout: 5_000 }).toBe(true);
      expect(spawnSync("/usr/bin/pkill", ["-KILL", "-f", "--", `${f.socketDir}/ctl-.*sudo.*signal-begun`]).status).toBe(0);
      const result = await running;
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe("[exit unknown; the local ssh client was stopped by a signal, the remote command may still be running]");
    });

    test("a command too long for the OS fails, saying that ssh did not start and nothing was run", async () => {
      const { f } = await start();
      await connect(f);
      const result = await sudo(f, `: ${"x".repeat(3_000_000)}`);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe("The local ssh client did not start: spawn E2BIG. Nothing was run on 'example-host-5'.");
    });

    test("long output is cut to the last 2000 lines, with a notice first", async () => {
      const { f } = await start();
      await connect(f);
      const text = textOf(await sudo(f, "seq 1 2500"));
      expect(text.split("\n")[0]).toBe("[Output truncated: showing the last 2000 lines (9501 bytes) of 2500 lines (11393 bytes)]");
      expect(text.endsWith("\n2500\n[exit 0]")).toBe(true);
    });
  });

  describe("the command cannot read the password", () => {
    test("its stdin is empty", async () => {
      const { f } = await start();
      await connect(f);
      expect(textOf(await sudo(f, 'cat; read x; echo "got=$x"'))).toBe("got=\n[exit 0]");
    });

    test("also under NOPASSWD, when sudo does not read it", async () => {
      const { f } = await start({ hosts: "  dkey: { sudo: true }\n  droot: { sudo: false }\n", passEntries: ["dkey/keyuser"] });
      expect(textOf(await f.callTool("ssh_connect_root", { host: "droot", address: sshd.address }))).toMatch(/^Connected/);
      const setup = await f.callTool("ssh_run", {
        host: "droot",
        command: "echo 'keyuser ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/keyuser && chmod 0440 /etc/sudoers.d/keyuser",
      });
      expect(textOf(setup)).toBe("[exit 0]");
      await connect(f, "dkey");
      const result = await f.callTool("ssh_run_sudo", { host: "dkey", command: 'id -u; cat; read x; echo "got=$x"' });
      expect(textOf(result)).toBe("0\ngot=\n[exit 0]");
      await f.callTool("ssh_run", { host: "droot", command: "rm /etc/sudoers.d/keyuser" });
    });
  });

  test("the command runs as written by /bin/sh, single quotes included", async () => {
    const { f } = await start();
    await connect(f);
    expect(textOf(await sudo(f, `echo 'it'"'"'s'; echo "$0"`))).toBe("it's\n/bin/sh\n[exit 0]");
  });

  test("a command starting with - is the remote command", async () => {
    const { f } = await start();
    await connect(f);
    expect(textOf(await sudo(f, "-v 2>&1 | head -c 0; echo ran"))).toMatch(/ran\n\[exit 0\]$/);
  });

  describe("Withheld output", () => {
    test("output containing the sudo password is withheld, never shown or masked, and the Connection is closed", async () => {
      const { f } = await start();
      await connect(f);
      const result = await sudo(f, `echo before; echo ${PWUSER_PASSWORD}; echo after`);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(EXPOSED);
      await expectClosed(f);
    });

    /**
     * A fixture whose check of the control socket fails with `code` once the sudo password was read: the fake pass
     * then writes its runs file. Checks before that, such as whether the Connection is open, pass.
     */
    const startFailingAfterRead = async (code: FailingCode) => {
      let runs = "";
      const readDone = () => runs !== "" && spawnSync("test", ["-e", runs]).status === 0;
      const fileSystem = failingFileSystem((method, p) => (method === "access" && basename(p).startsWith("ctl-") && readDone() ? code : undefined));
      const { f, pass } = await start({ fileSystem });
      await connect(f);
      const socket = join(f.socketDir, (await f.sockets())[0] ?? "");
      runs = join(dirname(pass.path), "runs");
      await rm(runs, { force: true });
      return { f, socket };
    };

    const noMasterRuns = (f: Fixture) => expect(spawnSync("pgrep", ["-f", f.controlDir], { encoding: "utf8" }).stdout).toBe("");

    test("a Connection whose control socket cannot be checked is still closed, and the clean-up writes one line", async () => {
      const { f, socket } = await startFailingAfterRead("EACCES");
      try {
        expect(textOf(await sudo(f, `echo ${PWUSER_PASSWORD}`))).toBe(EXPOSED);
        expect(f.warnings).toEqual([`ssh-secrets-mcp: could not check ${socket}: EACCES`]);
        noMasterRuns(f);
        await expectClosed(f);
      } finally {
        spawnSync("/usr/bin/pkill", ["-f", "--", f.controlDir]);
      }
    });

    test.each([
      ["cannot be checked", "EACCES"],
      ["is missing", "ENOENT"],
    ] as const)("a leak in a command that exits with 255 is withheld and closes the Connection, also when its control socket %s", async (_, code) => {
      const { f } = await startFailingAfterRead(code);
      try {
        expect(textOf(await sudo(f, `echo ${PWUSER_PASSWORD}; exit 255`))).toBe(EXPOSED);
        await expectClosed(f);
      } finally {
        spawnSync("/usr/bin/pkill", ["-f", "--", f.controlDir]);
      }
    });

    test("error text containing the sudo password is withheld too", async () => {
      const { f } = await start();
      await connect(f);
      expect(textOf(await sudo(f, `echo "bad: ${PWUSER_PASSWORD}" >&2; exit 1`))).toBe(EXPOSED);
      await expectClosed(f);
    });

    test("output that timed out is checked too", async () => {
      const { f } = await start();
      await connect(f);
      expect(textOf(await sudo(f, `echo ${PWUSER_PASSWORD}; sleep 10`, { timeout: 1 }))).toBe(EXPOSED);
      await expectClosed(f);
    });

    test("truncated output the agent would get, starting with a 4-character suffix of the password, is withheld", async () => {
      const { f } = await start();
      await connect(f);
      // The password never appears whole. The agent's last 50 KB would start with "-123": its last 4 characters.
      const result = await sudo(f, "printf 'zzzz-123'; head -c 51196 /dev/zero | tr '\\0' y");
      expect(textOf(result)).toBe(EXPOSED);
      await expectClosed(f);
    });

    test("a suffix of only 3 characters at the start of truncated output is not withheld", async () => {
      const { f } = await start();
      await connect(f);
      const result = await sudo(f, "printf 'zzzz123'; head -c 51197 /dev/zero | tr '\\0' y");
      expect(result.isError).toBeFalsy();
      expect(textOf(result)).toMatch(/^\[Output truncated: showing the last 1 lines \(51200 bytes\) of 1 lines \(51204 bytes\)\]\n123y/);
    });

    test("output the MCP server cut to its 1 MB, starting with a suffix of the password, is withheld", async () => {
      const { f } = await start();
      await connect(f);
      // The kept 1 MB starts with "Test-123"; what the agent would see is filler only.
      const result = await sudo(f, "printf 'zzzzTest-123'; head -c 1048568 /dev/zero | tr '\\0' y");
      expect(textOf(result)).toBe(EXPOSED);
    });
  });

  describe("with the real pass and gpg", () => {
    let passStore: TestPassStore;
    beforeAll(async () => {
      passStore = await startPassStore();
      passStore.insert("example-user/example-host-5/pwuser", `${PWUSER_PASSWORD}\nsecond line\n`);
    }, 60_000);
    afterAll(async () => {
      await passStore?.stop();
    });

    test("runs through sudo with the first line of the Login user's entry", async () => {
      fixture = await startFixture({
        config: `hosts:\n  example-host-5: { sudo: true }\npass_store: ${passStore.store}\npass_path: ${passStore.passPath}\ngpg_path: ${passStore.gpgPath}\n`,
        sshConfig: sshd.hostBlock("example-host-5", "pwuser") + onlyTestKey(),
        gpgAgentConf: GUI_PINENTRY,
      });
      await connect(fixture);
      expect(textOf(await sudo(fixture, "id -u"))).toBe("0\n[exit 0]");
    });
  });
});

describe("ssh_run_sudo listing and command line", () => {
  test("is listed without readOnlyHint, with the arguments of ssh_run", async () => {
    fixture = await startFixture({ config: "hosts: {}\n" });
    const { tools } = await fixture.client.listTools();
    const tool = tools.find((t) => t.name === "ssh_run_sudo");
    expect(tool?.annotations?.readOnlyHint).toBeUndefined();
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(["host", "command", "timeout"]);
    expect(tool?.inputSchema.required).toEqual(["host", "command"]);
  });

  test("the command runs inside the exact sudo command line, quoted for the shell", () => {
    expect(sudoCommand("id -u")).toBe(
      "exec /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/sudo -S -k -p '' -- /bin/sh -c 'exec </dev/null; id -u'",
    );
    expect(sudoCommand("echo 'a b'")).toBe(
      String.raw`exec /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/sudo -S -k -p '' -- /bin/sh -c 'exec </dev/null; echo '\''a b'\'''`,
    );
  });
});
