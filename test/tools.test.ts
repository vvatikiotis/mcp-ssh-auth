import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import type { TestClock } from "effect/testing";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { elapse, type Fixture, startFixture, testClock, textOf } from "./fixture.ts";

let fixture: Fixture | undefined;
let fakeSshGFolders: string[] = [];
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
  await Promise.all(fakeSshGFolders.map((folder) => rm(folder, { recursive: true, force: true })));
  fakeSshGFolders = [];
});

const fakeSshG = async (script: string) => {
  const folder = await mkdtemp(join(tmpdir(), "ssh-secrets-mcp-ssh-g-"));
  fakeSshGFolders.push(folder);
  const path = join(folder, "ssh-g");
  await writeFile(path, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return path;
};

describe("pass_store, pass_path and gpg_path", () => {
  const hosts = "hosts:\n  example-host-2: { sudo: true }\n";

  test("good pass_path and gpg_path are accepted", async () => {
    fixture = await startFixture({ config: `${hosts}pass_path: /bin/sh\ngpg_path: /bin/sh\n`, sshConfig });
    expect((await fixture.callTool("ssh_hosts")).isError).toBeFalsy();
  });
});

const sshConfig = `
Host example-host-2
  HostName 192.0.2.10
  User example-user

Host example-host
  HostName example-host.example.test
  Port 2222
  User admin
  ProxyJump bastion
  IdentityFile ~/.ssh/id_example-host
`;

const hostsOf = async (f: Fixture) => {
  const result = await f.callTool("ssh_hosts");
  expect(result.isError).toBeFalsy();
  return JSON.parse(textOf(result)) as unknown;
};

describe("ssh_hosts", () => {
  test("login_note follows login_method in each entry", async () => {
    fixture = await startFixture({ config: "hosts:\n  example-host: { sudo: false }\n", sshConfig });
    const text = textOf(await fixture.callTool("ssh_hosts"));
    expect(text).toMatch(/"login_method": "key-only",\n\s*"login_note": "/);
  });

  describe("when ssh -G fails after printing its version and debug lines", () => {
    const sshVersionAndDebugLines = "OpenSSH_9.9p2, OpenSSL 3.5.0 1 Jul 2025\ndebug1: Reading configuration data /etc/ssh/ssh_config\ndebug3: kex names ok";
    const sshGPrintingVersionAndDebugThen = (script: string) =>
      fakeSshG(`printf '%s\\n' '${sshVersionAndDebugLines.split("\n").join("' '")}' >&2\n${script}`);
    const startWith = (sshG: string, clock: TestClock.TestClock) =>
      startFixture({ config: "hosts:\n  example-host-2: { sudo: false }\n", sshGBin: sshG, clock });
    const failedWith = (reason: string) => [
      {
        host: "example-host-2",
        sudo_allowed: false,
        connection_open: false,
        problem: `ssh -G cannot resolve 'example-host-2': ${reason} ('ssh -G example-host-2' shows the same error; Operator-Guide.md, "Error messages").`,
      },
    ];

    test("a run past the 10 s time limit gives the reason line ssh printed before it", async () => {
      const clock = testClock();
      const sshG = await sshGPrintingVersionAndDebugThen(`echo 'Match exec: waiting for the VPN' >&2\n: > "$0.printed"\nexec sleep 30`);
      fixture = await startWith(sshG, clock);
      const hosts = hostsOf(fixture);
      await expect.poll(() => access(`${sshG}.printed`).then(() => true, () => false), { timeout: 10_000 }).toBe(true);
      await elapse(clock, 10_000);
      expect(await hosts).toEqual(failedWith("Match exec: waiting for the VPN"));
    });
  });

  test("a User that names the local username is explicit when the config sets it", async () => {
    const me = userInfo().username;
    fixture = await startFixture({
      config: "hosts:\n  mine: { sudo: false }\n  wild: { sudo: false }\n",
      sshConfig: `Host mine\n  HostName 192.0.2.14\n  User ${me}\n\nHost *\n  User ${me}\n`,
    });
    const [mine, wild] = (await hostsOf(fixture)) as Array<Record<string, unknown>>;
    expect(mine).toMatchObject({ host: "mine", login_user: me });
    expect(mine).not.toHaveProperty("problem");
    expect(wild).toMatchObject({ host: "wild", login_user: me });
    expect(wild).not.toHaveProperty("problem");
  });
});

describe("ssh_hosts follows Include in ~/.ssh/config", () => {
  const me = userInfo().username;
  let inc: string;
  beforeEach(async () => {
    inc = await mkdtemp(join(tmpdir(), "ssh-secrets-mcp-include-"));
  });
  afterEach(async () => {
    await rm(inc, { recursive: true, force: true });
  });
  /** Writes the files into the include folder; names may have subfolders. */
  const files = async (contents: Record<string, string>) => {
    for (const [name, text] of Object.entries(contents)) {
      await mkdir(dirname(join(inc, name)), { recursive: true });
      await writeFile(join(inc, name), text);
    }
  };
  const exampleHost2 = "Host example-host-2\n  HostName 192.0.2.10\n";
  const listExampleHost2 = async (sshConfig: string) => {
    fixture = await startFixture({
      config: "hosts:\n  example-host-2: { sudo: false }\n",
      sshConfig,
      passEntries: [`example-host-2/${me}`],
    });
    const [entry] = (await hostsOf(fixture)) as Array<Record<string, unknown>>;
    return entry;
  };

  test("braces in an Include path are literal, as in ssh", async () => {
    await files({ "conf.d/a.conf": "" });
    const entry = await listExampleHost2(`${exampleHost2}  User ${me}\n  Include ${inc}/conf.d/{a,b}.conf\n`);
    expect(entry).toMatchObject({ login_user: me, login_method: "keys then password" });
    expect(entry).not.toHaveProperty("problem");
  });

  test("an Include in an included file with a path over 200 bytes is followed", async () => {
    const long = `${"a".repeat(120)}/${"b".repeat(120)}.conf`;
    await files({
      [long]: `Host example-host-2\n  Include ${inc}/key.conf\n`,
      "key.conf": `User ${me}\nIdentityFile ~/.ssh/id_example-host-2\n`,
    });
    const entry = await listExampleHost2(`Include ${inc}/${long}\n${exampleHost2}`);
    expect(entry).toMatchObject({ login_user: me, login_method: "key-only" });
    expect(entry).not.toHaveProperty("problem");
  });

  test("an Include loop is reported in the alias's entry, not followed forever", async () => {
    await files({ "loop.conf": `Include ${inc}/loop.conf\n` });
    const entry = await listExampleHost2(`${exampleHost2}  User ${me}\n  Include ${inc}/loop.conf\n`);
    expect(entry).toEqual({
      host: "example-host-2",
      sudo_allowed: false,
      connection_open: false,
      problem: `ssh -G cannot resolve 'example-host-2': Too many recursive configuration includes ('ssh -G example-host-2' shows the same error; Operator-Guide.md, "Error messages").`,
    });
  });
});

describe("error results", () => {
  test("carry an error's message only, never what its cause holds", async () => {
    // The debug line is left out of the message, but stays in the error ssh -G failed with: the cause.
    const sshG = await fakeSshG("echo 'debug1: password=cause-only-secret' >&2\necho 'no such host' >&2\nexit 255");
    fixture = await startFixture({ config: "hosts:\n  example-host-2: { sudo: false }\n", sshGBin: sshG });
    const text = textOf(await fixture.callTool("ssh_connect", { host: "example-host-2", address: "192.0.2.10:22" }));
    expect(text).toMatch(/^ssh -G cannot resolve 'example-host-2': no such host /);
    expect(text).not.toContain("cause-only-secret");
  });
});
