/**
 * Password login from the `pass` store, through ssh_connect. A Host that asks for a password is the Docker sshd
 * (`pwuser`); most tests give the MCP server a fake `pass` (`pass_path`) so they can control what it prints. One test
 * reads a real entry with the real `pass` and a throwaway gpg keyring.
 */
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
}

/** A fake `pass` that records each run, then prints `output` (a printf format). */
const fakePass = async (output: string): Promise<FakePass> => {
  const folder = await mkdtemp(join(scratch, "bin-"));
  const path = join(folder, "pass");
  await writeFile(path, `#!/bin/sh\necho run >> '${folder}/runs'\nprintf '${output}'\n`);
  await chmod(path, 0o755);
  const runs = async () => (await readFile(join(folder, "runs"), "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  return { path, runs };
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
  const connect = (f: Fixture) => f.callTool("ssh_connect", { host: "example-host-5", address: sshd.address });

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
  });

  test("answers the `<user>@<host>'s password:` prompt when keyboard-interactive is off", async () => {
    const pass = await fakePass(`${PWUSER_PASSWORD}\\n`);
    const f = await start({ pass: pass.path, block: "  KbdInteractiveAuthentication no" });
    expect(textOf(await connect(f))).toMatch(/^Connected to 'example-host-5' as pwuser/);
    expect(await pass.runs()).toBe(1);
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
