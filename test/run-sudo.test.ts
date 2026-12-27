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
import { type DockerSshd, dockerImageAvailable, PWUSER_PASSWORD, startDockerSshd } from "./docker-sshd.ts";
import { type FailingCode, failingFileSystem } from "./failing-file-system.ts";
import { type Fixture, type FixtureOptions, startFixture, textOf } from "./fixture.ts";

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
    readonly fileSystem?: FixtureOptions["fileSystem"];
  }

  /** example-host-5 logs in as pwuser (password), dkey as keyuser (key-only Host). */
  const start = async (options: StartOptions = {}) => {
    const pass = await fakePass(options.entry ?? `${PWUSER_PASSWORD}\nsecond line\n`);
    fixture = await startFixture({
      config: `hosts:\n${options.hosts ?? "  example-host-5: { sudo: true }\n"}pass_path: ${pass.path}\n`,
      sshConfig:
        sshd.hostBlock("example-host-5", "pwuser") + sshd.hostBlock("dkey", "keyuser", `  IdentityFile ${sshd.clientKey}`) + onlyTestKey(),
      passEntries: options.passEntries ?? ["example-user/example-host-5/pwuser"],
      gpgAgentConf: GUI_PINENTRY,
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

  test("reads the Login user's entry with pass show, once per call", async () => {
    const { f, pass } = await startKeyuser(`${PWUSER_PASSWORD}\n`);
    await connect(f, "dkey");
    expect(await pass.runs()).toEqual([]);
    await f.callTool("ssh_run_sudo", { host: "dkey", command: "true" });
    await f.callTool("ssh_run_sudo", { host: "dkey", command: "true" });
    expect(await pass.runs()).toEqual(["show -- dkey/keyuser", "show -- dkey/keyuser"]);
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

  test("a wrong password: sudo's own error, as an error result", async () => {
    const { f } = await startKeyuser("not-the-password\n");
    await connect(f, "dkey");
    const result = await f.callTool("ssh_run_sudo", { host: "dkey", command: "id -u" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/incorrect password attempt\n\[exit 1\]$/);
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

    test("a leak in a command that exits with 255 is withheld and closes the Connection, also when its control socket is missing", async () => {
      const { f } = await startFailingAfterRead("ENOENT");
      try {
        expect(textOf(await sudo(f, `echo ${PWUSER_PASSWORD}; exit 255`))).toBe(EXPOSED);
        await expectClosed(f);
      } finally {
        spawnSync("/usr/bin/pkill", ["-f", "--", f.controlDir]);
      }
    });

    test("output that timed out is checked too", async () => {
      const { f } = await start();
      await connect(f);
      expect(textOf(await sudo(f, `echo ${PWUSER_PASSWORD}; sleep 10`, { timeout: 1 }))).toBe(EXPOSED);
      await expectClosed(f);
    });

    test("output the MCP server cut to its 1 MB, starting with a suffix of the password, is withheld", async () => {
      const { f } = await start();
      await connect(f);
      // The kept 1 MB starts with "Test-123"; what the agent would see is filler only.
      const result = await sudo(f, "printf 'zzzzTest-123'; head -c 1048568 /dev/zero | tr '\\0' y");
      expect(textOf(result)).toBe(EXPOSED);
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
});
