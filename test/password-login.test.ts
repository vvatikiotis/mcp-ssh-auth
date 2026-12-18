/**
 * Password login from the `pass` store, through ssh_connect. A Host that asks for a password is the Docker sshd
 * (`pwuser`); most tests give the MCP server a fake `pass` (`pass_path`) so they can control what it prints
 * and how long it takes. One test reads a real entry with the real `pass` and a throwaway gpg keyring.
 */
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { type DockerSshd, dockerImageAvailable, PWUSER_PASSWORD, startDockerSshd } from "./docker-sshd.ts";
import { type Fixture, type FixtureOptions, startFixture, textOf } from "./fixture.ts";
import { startPassStore, type TestPassStore } from "./pass-store.ts";
import { startSshd, type TestSshd } from "./sshd.ts";

/** A GUI pinentry in the fixture's ~/.gnupg/gpg-agent.conf, so reading is allowed. */
const GUI_PINENTRY = "pinentry-program /opt/homebrew/bin/pinentry-mac\n";

let scratch: string;
beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "sst-fakepass-"));
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

interface FakePass {
  readonly path: string;
  /** How many times it was run. */
  readonly runs: () => Promise<number>;
  /** The process ids of its runs. */
  readonly pids: () => Promise<number[]>;
  /** The environment of its last run, sorted. */
  readonly env: () => Promise<string[]>;
}

/** A fake `pass` that records each run, waits `sleepS` seconds, then prints `output` (a printf format). */
const fakePass = async (output: string, sleepS = 0): Promise<FakePass> => {
  const folder = await mkdtemp(join(scratch, "bin-"));
  const path = join(folder, "pass");
  await writeFile(path, `#!/bin/sh\necho $$ >> '${folder}/pids'\nenv > '${folder}/env'\n${sleepS ? `sleep ${sleepS}\n` : ""}printf '${output}'\n`);
  await chmod(path, 0o755);
  const pids = async () =>
    (await readFile(join(folder, "pids"), "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map(Number);
  const env = async () =>
    (await readFile(join(folder, "env"), "utf8"))
      .trim()
      .split("\n")
      .filter((line) => !/^(PWD|SHLVL|_)=/.test(line)) // set by the shell itself
      .sort();
  return { path, pids, env, runs: async () => (await pids()).length };
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const waitFor = async (check: () => Promise<boolean>, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("timed out waiting");
};

const expectNoConnection = async (f: Fixture) => {
  expect(await f.sockets()).toEqual([]);
};

describe.skipIf(!dockerImageAvailable())("a Host that asks for a password (Docker sshd)", () => {
  let sshd: DockerSshd;
  beforeAll(async () => {
    sshd = await startDockerSshd();
  }, 60_000);
  afterAll(async () => {
    await sshd?.stop();
  });

  const start = async (options: Partial<FixtureOptions> & { pass?: string; extraConfig?: string; block?: string } = {}) => {
    const { pass, extraConfig, block, ...rest } = options;
    fixture = await startFixture({
      config: `hosts:\n  example-host-5: { sudo: true }\n${pass ? `pass_path: ${pass}\n` : ""}${extraConfig ?? ""}`,
      sshConfig: sshd.hostBlock("example-host-5", "pwuser", block) + onlyTestKey(),
      passEntries: ["example-user/example-host-5/pwuser"],
      gpgAgentConf: GUI_PINENTRY,
      ...rest,
    });
    return fixture;
  };
  /** Keys come from here only, never from ~/.ssh or an agent. pwuser has no key: keys first, then the password. */
  const onlyTestKey = () => `Host *\n  IdentityFile ${sshd.clientKey}\n  IdentitiesOnly yes\n`;
  const connect = (f: Fixture, signal?: AbortSignal) => f.callTool("ssh_connect", { host: "example-host-5", address: sshd.address }, signal);

  describe("with the real pass and gpg", () => {
    let passStore: TestPassStore;
    beforeAll(async () => {
      passStore = await startPassStore();
      passStore.insert("example-user/example-host-5/pwuser", `${PWUSER_PASSWORD}\nsecond line\n`);
    }, 60_000);
    afterAll(async () => {
      await passStore?.stop();
    });

    test("logs in with the first line of the Login user's entry; the Credential never reaches the agent", async () => {
      fixture = await startFixture({
        config: `hosts:\n  example-host-5: { sudo: true }\npass_store: ${passStore.store}\npass_path: ${passStore.passPath}\ngpg_path: ${passStore.gpgPath}\n`,
        sshConfig: sshd.hostBlock("example-host-5", "pwuser") + onlyTestKey(),
        gpgAgentConf: GUI_PINENTRY,
      });
      const hosts = textOf(await fixture.callTool("ssh_hosts"));
      const connected = await connect(fixture);
      expect(textOf(connected)).toBe(
        `Connected to 'example-host-5' as pwuser (address ${sshd.address}; login: password from pass entry example-user/example-host-5/pwuser).`,
      );
      const ran = await fixture.callTool("ssh_run", { host: "example-host-5", command: "id -un" });
      expect(textOf(ran)).toBe("pwuser\n[exit 0]");
      for (const text of [hosts, textOf(connected), textOf(ran)]) expect(text).not.toContain(PWUSER_PASSWORD);
    });

    /** A `gpg2` from another install, which pass would prefer over `gpg`: it leaves a marker and fails. */
    const decoyGpg2 = async () => {
      const folder = await mkdtemp(join(scratch, "other-install-"));
      const marker = join(folder, "gpg2-ran");
      await writeFile(join(folder, "gpg2"), `#!/bin/sh\ntouch '${marker}'\nexit 2\n`, { mode: 0o755 });
      return { folder, ran: () => existsSync(marker) };
    };

    /** Login (the askpass helper reads the entry) and sudo (the MCP server reads it) both need the Credential. */
    const loginAndSudo = async (f: Fixture) => {
      expect(textOf(await connect(f))).toMatch(/^Connected to 'example-host-5' as pwuser .*login: password from pass entry/);
      expect(textOf(await f.callTool("ssh_run_sudo", { host: "example-host-5", command: "id -u" }))).toBe("0\n[exit 0]");
    };

    test("a gpg2 on the fixed PATH is never run: pass runs gpg_path", async () => {
      const decoy = await decoyGpg2();
      fixture = await startFixture({
        config: `hosts:\n  example-host-5: { sudo: true }\npass_store: ${passStore.store}\npass_path: ${passStore.passPath}\ngpg_path: ${passStore.gpgPath}\n`,
        sshConfig: sshd.hostBlock("example-host-5", "pwuser") + onlyTestKey(),
        gpgAgentConf: GUI_PINENTRY,
        searchFolders: [decoy.folder, dirname(passStore.passPath), "/usr/bin", "/bin"],
      });
      await loginAndSudo(fixture);
      expect(decoy.ran()).toBe(false);
    });

    test("a gpg2 on the fixed PATH is never run: pass runs the first gpg found", async () => {
      const decoy = await decoyGpg2();
      fixture = await startFixture({
        config: `hosts:\n  example-host-5: { sudo: true }\npass_store: ${passStore.store}\n`,
        sshConfig: sshd.hostBlock("example-host-5", "pwuser") + onlyTestKey(),
        gpgAgentConf: GUI_PINENTRY,
        searchFolders: [dirname(passStore.gpgPath), decoy.folder, dirname(passStore.passPath), "/usr/bin", "/bin"],
      });
      await loginAndSudo(fixture);
      expect(decoy.ran()).toBe(false);
    });
  });

  test("answers the `<user>@<host>'s password:` prompt when keyboard-interactive is off", async () => {
    const pass = await fakePass(`${PWUSER_PASSWORD}\\n`);
    const f = await start({ pass: pass.path, block: "  KbdInteractiveAuthentication no" });
    expect(textOf(await connect(f))).toMatch(/^Connected to 'example-host-5' as pwuser/);
    expect(await pass.runs()).toBe(1);
  });

  test("pass runs with only HOME, the fixed PATH (the private gpg folder, then gpg_path's folder) and PASSWORD_STORE_DIR", async () => {
    const pass = await fakePass(`${PWUSER_PASSWORD}\\n`);
    const gpgFolder = await mkdtemp(join(scratch, "gpg-"));
    await writeFile(join(gpgFolder, "gpg"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
    const f = await start({ pass: pass.path, extraConfig: `gpg_path: ${join(gpgFolder, "gpg")}\n` });
    expect(textOf(await connect(f))).toMatch(/^Connected to 'example-host-5' as pwuser/);
    const passFolder = pass.path.slice(0, -"/pass".length);
    expect(await pass.env()).toEqual([
      `HOME=${f.home}`,
      `PASSWORD_STORE_DIR=${join(f.dir, "password-store")}`,
      `PATH=${join(f.socketDir, "gpg")}:${gpgFolder}:${passFolder}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
    ]);
    // The private folder: only this user can use it, and gpg and gpg2 in it both lead to gpg_path.
    expect((await stat(join(f.socketDir, "gpg"))).mode & 0o777).toBe(0o700);
    expect(await readlink(join(f.socketDir, "gpg", "gpg"))).toBe(join(gpgFolder, "gpg"));
    expect(await readlink(join(f.socketDir, "gpg", "gpg2"))).toBe(join(gpgFolder, "gpg"));
  });

  test("one password attempt: a wrong password fails the login after one read", async () => {
    const pass = await fakePass("wrong-password\\n");
    const f = await start({ pass: pass.path });
    const result = await connect(f);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(
      /^Login to 'example-host-5' as 'pwuser' failed: .*Permission denied.*\nThe keys and the password from pass entry example-user\/example-host-5\/pwuser were refused\. The Operator checks that its first line is the current password of 'pwuser' on 'example-host-5'\.$/s,
    );
    expect(textOf(result)).not.toContain("wrong-password");
    expect(await pass.runs()).toBe(1);
    await expectNoConnection(f);
  });

  test("time spent reading the entry is not counted in ssh_connect's 10 s", async () => {
    const pass = await fakePass(`${PWUSER_PASSWORD}\\n`, 11);
    const f = await start({ pass: pass.path });
    const started = Date.now();
    expect(textOf(await connect(f))).toMatch(/^Connected to 'example-host-5' as pwuser/);
    expect(Date.now() - started).toBeGreaterThan(11_000);
  }, 30_000);

  test("reading the entry times out, and the read is stopped", async () => {
    const pass = await fakePass(`${PWUSER_PASSWORD}\\n`, 30);
    const f = await start({ pass: pass.path, readTimeoutMs: 2_000 });
    const started = Date.now();
    const result = await connect(f);
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^Login to 'example-host-5' as 'pwuser' failed: reading pass entry example-user\/example-host-5\/pwuser timed out after 2 s\./);
    const [pid] = await pass.pids();
    await waitFor(async () => !alive(pid!));
    await expectNoConnection(f);
  });

  test("aborting the call cancels reading the entry", async () => {
    const pass = await fakePass(`${PWUSER_PASSWORD}\\n`, 30);
    const f = await start({ pass: pass.path });
    const controller = new AbortController();
    const call = connect(f, controller.signal);
    await waitFor(async () => (await pass.runs()) === 1);
    controller.abort();
    await expect(call).rejects.toThrow();
    const [pid] = await pass.pids();
    await waitFor(async () => !alive(pid!));
    await waitFor(async () => (await f.sockets()).length === 0);
  });

  test("an entry with an empty first line fails, naming the entry; nothing is sent", async () => {
    const pass = await fakePass("\\nafter-empty\\n");
    const f = await start({ pass: pass.path });
    const result = await connect(f);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(
      /^Login to 'example-host-5' as 'pwuser' failed: pass entry example-user\/example-host-5\/pwuser has an empty first line; nothing was sent\./,
    );
    await expectNoConnection(f);
  });

  test("a terminal pinentry fails at once, saying a GUI pinentry is required", async () => {
    const pass = await fakePass(`${PWUSER_PASSWORD}\\n`, 30);
    const f = await start({ pass: pass.path, gpgAgentConf: "pinentry-program /usr/bin/pinentry-curses\n" });
    const started = Date.now();
    const result = await connect(f);
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(
      `gpg-agent uses a terminal pinentry (/usr/bin/pinentry-curses, set in ${f.home}/.gnupg/gpg-agent.conf), which cannot ask for the gpg passphrase without a terminal. A GUI pinentry is required: set pinentry-program to pinentry-mac in ${f.home}/.gnupg/gpg-agent.conf.`,
    );
    expect(await pass.runs()).toBe(0);
    await expectNoConnection(f);
  });

  test("with no pinentry-program, gpg-agent's default pinentry next to gpg is checked", async () => {
    const pass = await fakePass(`${PWUSER_PASSWORD}\\n`);
    const gpgFolder = await mkdtemp(join(scratch, "gpg-"));
    await writeFile(join(gpgFolder, "gpg"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
    await writeFile(join(gpgFolder, "pinentry-tty"), "#!/bin/sh\n", { mode: 0o755 });
    const { symlink } = await import("node:fs/promises");
    await symlink(join(gpgFolder, "pinentry-tty"), join(gpgFolder, "pinentry"));
    const f = await start({ pass: pass.path, extraConfig: `gpg_path: ${join(gpgFolder, "gpg")}\n`, gpgAgentConf: "# nothing set\n" });
    const result = await connect(f);
    expect(textOf(result)).toContain(`gpg-agent uses a terminal pinentry (${join(gpgFolder, "pinentry")}, gpg-agent's default)`);
    expect(await pass.runs()).toBe(0);
  });

  test("pass or gpg not found: the login fails, naming the folders searched", async () => {
    const empty = await mkdtemp(join(scratch, "empty-"));
    const f = await start({ searchFolders: [empty, "/nonexistent"] });
    const result = await connect(f);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(
      new RegExp(
        `^Login to 'example-host-5' as 'pwuser' failed: Cannot read Credentials: pass was not found in ${empty}, /nonexistent\\. Install it there, or set pass_path in the config file\\.`,
      ),
    );
    await expectNoConnection(f);
  });

  test("gpg not found: the login fails, naming the folders searched", async () => {
    const pass = await fakePass(`${PWUSER_PASSWORD}\\n`);
    const empty = await mkdtemp(join(scratch, "empty-"));
    const f = await start({ pass: pass.path, searchFolders: [empty] });
    const result = await connect(f);
    expect(textOf(result)).toMatch(
      new RegExp(`failed: Cannot read Credentials: gpg was not found in ${empty}\\. Install it there, or set gpg_path in the config file\\.`),
    );
    expect(await pass.runs()).toBe(0);
  });

  test("two or more entries: ssh_connect fails listing them, without connecting", async () => {
    const pass = await fakePass(`${PWUSER_PASSWORD}\\n`);
    const f = await start({ pass: pass.path, passEntries: ["example-host-5/pwuser", "work/example-host-5/pwuser"] });
    const result = await connect(f);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      "The pass entry of 'example-host-5' as 'pwuser' is ambiguous: example-host-5/pwuser, work/example-host-5/pwuser " +
        "(every entry named example-host-5/pwuser, or ending with /example-host-5/pwuser, matches). Not connecting: the Operator keeps one of them.",
    );
    expect(await pass.runs()).toBe(0);
    await expectNoConnection(f);
  });

  test("no entry: login uses keys only, and says no password was offered", async () => {
    const pass = await fakePass(`${PWUSER_PASSWORD}\\n`);
    const f = await start({ pass: pass.path, passEntries: [] });
    const result = await connect(f);
    expect(textOf(result)).toMatch(/no pass entry <…>\/example-host-5\/pwuser exists, so no password was offered\. /);
    expect(textOf(result)).toMatch(/For password login, the Operator adds it: PASSWORD_STORE_DIR=\S+ pass insert example-host-5\/pwuser\.$/);
    expect(await pass.runs()).toBe(0);
  });
});

describe("keys first", () => {
  let sshd: TestSshd;
  beforeAll(async () => {
    sshd = await startSshd();
  });
  afterAll(async () => {
    await sshd.stop();
  });

  test("a Host that accepts the key never has its entry read", async () => {
    const pass = await fakePass("never-used\\n");
    fixture = await startFixture({
      config: `hosts:\n  example-host-4: { sudo: false }\npass_path: ${pass.path}\n`,
      sshConfig: sshd.hostBlock("example-host-4", { identityFile: false }) + `Host *\n  IdentityFile ${sshd.clientKey}\n  IdentitiesOnly yes\n`,
      passEntries: [`example-user/example-host-4/${sshd.user}`],
      gpgAgentConf: GUI_PINENTRY,
    });
    const result = await fixture.callTool("ssh_connect", { host: "example-host-4", address: sshd.address });
    expect(textOf(result)).toBe(`Connected to 'example-host-4' as ${sshd.user} (address ${sshd.address}; login: keys).`);
    expect(await pass.runs()).toBe(0);
    expect(existsSync(pass.path)).toBe(true);
  });
});
