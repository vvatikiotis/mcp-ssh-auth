import { access, chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import type { TestClock } from "effect/testing";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { elapse, type Fixture, runsAsRoot, startFixture, testClock, textOf } from "./fixture.ts";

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

describe("tool list", () => {
  test("ssh_hosts is listed with readOnlyHint", async () => {
    fixture = await startFixture({ config: "hosts: {}\n" });
    const { tools } = await fixture.client.listTools();
    const sshHosts = tools.find((t) => t.name === "ssh_hosts");
    expect(sshHosts?.annotations?.readOnlyHint).toBe(true);
  });
});

describe("config file errors", () => {
  test("a missing config file fails every tool call, naming the file", async () => {
    fixture = await startFixture({ config: null });
    const result = await fixture.callTool("ssh_hosts");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `${fixture.configFile}: the file is missing; create it with a hosts: section (the Allowlist). Fix the file and restart the MCP server.`,
    );
  });

  test("a config file whose folder is not a folder is missing too", async () => {
    fixture = await startFixture({
      config: null,
      beforeStart: async ({ configDir }) => {
        await rm(configDir, { recursive: true });
        await writeFile(configDir, "");
      },
    });
    expect(textOf(await fixture.callTool("ssh_hosts"))).toBe(
      `${fixture.configFile}: the file is missing; create it with a hosts: section (the Allowlist). Fix the file and restart the MCP server.`,
    );
  });

  test("a file that is not valid YAML fails every tool call, naming the file and the problem", async () => {
    fixture = await startFixture({ config: "hosts:\n  example-host-2: { sudo: true\n" });
    const text = textOf(await fixture.callTool("ssh_hosts"));
    expect(text).toMatch(new RegExp(`^${escape(fixture.configFile)}: not valid YAML: .*line 3`, "s"));
    expect(text).toMatch(/Fix the file and restart the MCP server\.$/);
  });

  test("a key given twice is not valid YAML", async () => {
    fixture = await startFixture({ config: "hosts:\n  example-host-2: { sudo: true }\n  example-host-2: { sudo: false }\n" });
    const text = textOf(await fixture.callTool("ssh_hosts"));
    expect(text).toMatch(new RegExp(`^${escape(fixture.configFile)}: not valid YAML: `));
  });

  test("the file is read once, at start: a later fix needs a restart", async () => {
    fixture = await startFixture({ config: "hosts:\n  example-host-2: {}\n" });
    await writeFile(fixture.configFile, "hosts:\n  example-host-2: { sudo: true }\n");
    const result = await fixture.callTool("ssh_hosts");
    expect(textOf(result)).toMatch(/hosts\.example-host-2\.sudo: missing\. Fix the file and restart the MCP server\.$/);
  });

  test.each([
    ["no hosts: section", "api: {}\n", "hosts: missing"],
    ["an empty file", "", "hosts: missing"],
    ["a file that is a list", "- example-host-2\n", "the file must be a YAML mapping"],
    ["hosts: not a mapping", "hosts: [example-host-2]\n", "hosts: must be a mapping"],
    ["an entry that is not a mapping", "hosts:\n  example-host-2: true\n", "hosts.example-host-2: must be a mapping"],
    ["a missing sudo", "hosts:\n  example-host-2: {}\n", "hosts.example-host-2.sudo: missing"],
    ["a sudo that is not a boolean", "hosts:\n  example-host-2: { sudo: yes please }\n", "hosts.example-host-2.sudo: must be true or false"],
    ["an unknown field", "hosts:\n  example-host-2: { sudo: true, address: 192.0.2.15 }\n", "hosts.example-host-2.address: unknown field; an Allowlist entry has only sudo"],
    ["an alias starting with -", "hosts:\n  -oProxyCommand=x: { sudo: true }\n", "hosts.-oProxyCommand=x: not a valid Host alias (letters, digits, ., _ and -, not starting with - or .)"],
    ["an alias with a wildcard", "hosts:\n  'example*': { sudo: true }\n", "hosts.example*: not a valid Host alias (letters, digits, ., _ and -, not starting with - or .)"],
    ["an alias with a space", "hosts:\n  'example 2': { sudo: true }\n", "hosts.example 2: not a valid Host alias (letters, digits, ., _ and -, not starting with - or .)"],
    ["an alias with an @", "hosts:\n  example-user@example-host-2: { sudo: true }\n", "hosts.example-user@example-host-2: not a valid Host alias (letters, digits, ., _ and -, not starting with - or .)"],
    ["an unknown top-level key (a typo of pass_store)", "hosts: {}\npass_stor: /x\n", "pass_stor: unknown field; the known ones are hosts, api, pass_store, pass_path and gpg_path"],
    ["an unknown top-level key beside a good file", "hosts:\n  example-host-2: { sudo: true }\napi: {}\ntimeout: 30\n", "timeout: unknown field; the known ones are hosts, api, pass_store, pass_path and gpg_path"],
  ])("%s fails every tool call, naming the field and the problem", async (_name, config, problem) => {
    fixture = await startFixture({ config });
    const result = await fixture.callTool("ssh_hosts");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`${fixture.configFile}: ${problem}. Fix the file and restart the MCP server.`);
  });
});

describe("pass_store, pass_path and gpg_path", () => {
  const hosts = "hosts:\n  example-host-2: { sudo: true }\n";

  test.each([
    ["pass_store not absolute", "pass_store: store\n", "pass_store: must be an absolute path"],
    ["pass_store not a string", "pass_store: 5\n", "pass_store: must be an absolute path"],
    ["pass_store missing", "pass_store: /nonexistent/store\n", "pass_store: '/nonexistent/store' does not exist or is not a folder"],
    ["pass_store a file", "pass_store: /bin/sh\n", "pass_store: '/bin/sh' does not exist or is not a folder"],
    ["pass_path not absolute", "pass_path: bin/pass\n", "pass_path: must be an absolute path"],
    ["pass_path missing", "pass_path: /nonexistent/pass\n", "pass_path: '/nonexistent/pass' does not exist"],
    ["pass_path not executable", "pass_path: /etc/hosts\n", "pass_path: '/etc/hosts' is not an executable file"],
    ["gpg_path a folder", "gpg_path: /usr/bin\n", "gpg_path: '/usr/bin' is not an executable file"],
    ["gpg_path missing", "gpg_path: /nonexistent/gpg\n", "gpg_path: '/nonexistent/gpg' does not exist"],
  ])("%s fails every tool call, naming the field and the problem", async (_name, extra, problem) => {
    fixture = await startFixture({ config: hosts + extra });
    const result = await fixture.callTool("ssh_hosts");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`${fixture.configFile}: ${problem}. Fix the file and restart the MCP server.`);
  });

  test("pass_store replaces the default pass store", async () => {
    const other = await mkdtemp(join(tmpdir(), "ssh-secrets-mcp-store-"));
    try {
      for (const folder of ["elsewhere", "other"]) {
        await mkdir(join(other, folder, "example-host-2"), { recursive: true });
        await writeFile(join(other, folder, "example-host-2", "example-user.gpg"), "not really encrypted");
      }
      fixture = await startFixture({
        config: `${hosts}pass_store: ${other}\n`,
        sshConfig,
        passEntries: ["default/example-host-2/example-user"],
      });
      // Two entries, so ssh_hosts lists them: both from pass_store, none from the default store.
      const [exampleHost2] = (await hostsOf(fixture)) as Array<Record<string, unknown>>;
      expect(exampleHost2).toMatchObject({ pass_entry: "ambiguous", pass_entries: ["elsewhere/example-host-2/example-user", "other/example-host-2/example-user"] });
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  test.skipIf(runsAsRoot)("a pass_path that exists but cannot be checked fails every tool call, naming it and the error code", async () => {
    let locked = "";
    fixture = await startFixture({
      config: null,
      beforeStart: async ({ configDir }) => {
        locked = join(dirname(configDir), "locked");
        await mkdir(locked);
        await writeFile(join(locked, "pass"), "#!/bin/sh\n", { mode: 0o755 });
        await writeFile(join(configDir, "config.yaml"), `${hosts}pass_path: ${join(locked, "pass")}\n`);
        await chmod(locked, 0o000);
      },
    });
    await chmod(locked, 0o700);
    const result = await fixture.callTool("ssh_hosts");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `${fixture.configFile}: pass_path: '${join(locked, "pass")}' cannot be checked (EACCES). Fix the file and restart the MCP server.`,
    );
  });

  test.skipIf(runsAsRoot)("a pass_store that exists but cannot be checked fails every tool call, naming it and the error code", async () => {
    let locked = "";
    fixture = await startFixture({
      config: null,
      beforeStart: async ({ configDir }) => {
        locked = join(dirname(configDir), "locked");
        await mkdir(join(locked, "store"), { recursive: true });
        await writeFile(join(configDir, "config.yaml"), `${hosts}pass_store: ${join(locked, "store")}\n`);
        await chmod(locked, 0o000);
      },
    });
    await chmod(locked, 0o700);
    const result = await fixture.callTool("ssh_hosts");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `${fixture.configFile}: pass_store: '${join(locked, "store")}' cannot be checked (EACCES). Fix the file and restart the MCP server.`,
    );
  });

  test("good pass_path and gpg_path are accepted", async () => {
    fixture = await startFixture({ config: `${hosts}pass_path: /bin/sh\ngpg_path: /bin/sh\n`, sshConfig });
    expect((await fixture.callTool("ssh_hosts")).isError).toBeFalsy();
  });
});

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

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

/** The login_note of a key-only Host whose own block sets IdentityFile in `where` ("block in <file> sets", or "blocks in … set"). */
const keyOnlyNote = (where: string, those = "that block") =>
  `Its own Host ${where} IdentityFile: password login is off, and its pass entry is never read for login. ` +
  `For password login, take IdentityFile out of ${those} (an IdentityFile in a Host * block does not turn password login off).`;
/** The ssh config file the fixture's `ssh -G` reads, which the MCP server scans in place of ~/.ssh/config. */
const scannedFile = () => join(fixture?.dir ?? "", "ssh_config");
const keysNote = (alias: string, user: string, passStore: string) =>
  `No pass entry named ${alias}/${user}, or ending with /${alias}/${user}, exists: ssh_connect offers no password, and the sudo tools fail. ` +
  `For password login or sudo, the Operator adds that entry: PASSWORD_STORE_DIR=${passStore} pass insert ${alias}/${user}.`;

const hostsOf = async (f: Fixture) => {
  const result = await f.callTool("ssh_hosts");
  expect(result.isError).toBeFalsy();
  return JSON.parse(textOf(result)) as unknown;
};

describe("ssh_hosts", () => {
  test("returns one entry per Allowlist alias with its Route, sudo, login method and Connection", async () => {
    fixture = await startFixture({
      config: "hosts:\n  example-host-2: { sudo: true }\n  example-host: { sudo: false }\n",
      sshConfig,
      passEntries: ["example-user/example-host-2/example-user", "example-user/example-host-2/root", "other/example-host-3/example-user"],
    });
    expect(await hostsOf(fixture)).toEqual([
      {
        host: "example-host-2",
        login_user: "example-user",
        address: "192.0.2.10:22",
        sudo_allowed: true,
        login_method: "keys then password",
        connection_open: false,
      },
      {
        host: "example-host",
        login_user: "admin",
        address: "example-host.example.test:2222",
        via: "bastion",
        sudo_allowed: false,
        login_method: "key-only",
        login_note: keyOnlyNote(`block in ${scannedFile()} sets`),
        connection_open: false,
      },
    ]);
  });

  test("login_note follows login_method in each entry", async () => {
    fixture = await startFixture({ config: "hosts:\n  example-host: { sudo: false }\n", sshConfig });
    const text = textOf(await fixture.callTool("ssh_hosts"));
    expect(text).toMatch(/"login_method": "key-only",\n\s*"login_note": "/);
  });

  test("an alias ssh -G cannot resolve is reported in its entry; other entries still return", async () => {
    fixture = await startFixture({
      config: "hosts:\n  broken: { sudo: true }\n  example-host-2: { sudo: false }\n",
      sshConfig: `${sshConfig}\nHost broken\n  HostName %Z\n  User example-user\n`,
    });
    const [broken, exampleHost2] = (await hostsOf(fixture)) as Array<Record<string, unknown>>;
    expect(broken).toEqual({
      host: "broken",
      sudo_allowed: true,
      connection_open: false,
      problem: expect.stringMatching(/^ssh -G cannot resolve 'broken': .*%Z/),
    });
    expect(exampleHost2).toMatchObject({ host: "example-host-2", login_user: "example-user", address: "192.0.2.10:22" });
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

    test("a non-zero exit with no reason line names its exit code", async () => {
      fixture = await startWith(await sshGPrintingVersionAndDebugThen("exit 255"), testClock());
      expect(await hostsOf(fixture)).toEqual(failedWith("ssh -G exited with code 255 and gave no reason"));
    });

    test("a stop by a signal names the signal", async () => {
      fixture = await startWith(await sshGPrintingVersionAndDebugThen("kill -KILL $$"), testClock());
      expect(await hostsOf(fixture)).toEqual(failedWith("ssh -G was stopped by SIGKILL"));
    });

    test("a run past the 10 s time limit with no reason line says it timed out", async () => {
      const clock = testClock();
      fixture = await startWith(await sshGPrintingVersionAndDebugThen("exec sleep 30"), clock);
      const hosts = hostsOf(fixture);
      await elapse(clock, 10_000);
      expect(await hosts).toEqual(failedWith("ssh -G timed out after 10 s"));
    });

    test("a run past the 10 s time limit gives the reason line ssh printed before it", async () => {
      const clock = testClock();
      const sshG = await sshGPrintingVersionAndDebugThen(`echo 'Match exec: waiting for the VPN' >&2\n: > "$0.printed"\nexec sleep 30`);
      fixture = await startWith(sshG, clock);
      const hosts = hostsOf(fixture);
      await expect.poll(() => access(`${sshG}.printed`).then(() => true, () => false)).toBe(true);
      await elapse(clock, 10_000);
      expect(await hosts).toEqual(failedWith("Match exec: waiting for the VPN"));
    });

    test("debug output past 1 MiB gives Node's message, which holds no output of ssh", async () => {
      fixture = await startWith(await sshGPrintingVersionAndDebugThen("yes 'debug3: kex names ok' | head -c 1100000 >&2"), testClock());
      expect(await hostsOf(fixture)).toEqual(failedWith("stderr maxBuffer length exceeded"));
    });
  });

  test("an ssh -G that does not start gives Node's message, which holds no output of ssh", async () => {
    const folder = await mkdtemp(join(tmpdir(), "ssh-secrets-mcp-ssh-g-"));
    fakeSshGFolders.push(folder);
    const missingSsh = join(folder, "ssh");
    fixture = await startFixture({ config: "hosts:\n  example-host-2: { sudo: false }\n", sshGBin: missingSsh });
    expect(await hostsOf(fixture)).toEqual([
      {
        host: "example-host-2",
        sudo_allowed: false,
        connection_open: false,
        problem: `ssh -G cannot resolve 'example-host-2': spawn ${missingSsh} ENOENT ('ssh -G example-host-2' shows the same error; Operator-Guide.md, "Error messages").`,
      },
    ]);
  });

  test("an alias with no explicit User is reported in its entry; other entries still return", async () => {
    fixture = await startFixture({
      config: "hosts:\n  nouser: { sudo: true }\n  example-host-2: { sudo: false }\n",
      sshConfig: `${sshConfig}\nHost nouser\n  HostName 192.0.2.14\n`,
    });
    const [nouser, exampleHost2] = (await hostsOf(fixture)) as Array<Record<string, unknown>>;
    expect(nouser).toEqual({
      host: "nouser",
      address: "192.0.2.14:22",
      sudo_allowed: true,
      connection_open: false,
      problem: "~/.ssh/config sets no User for 'nouser' in the Host's own block or in a 'Host *' block, and ssh would log in as the local username. ssh_connect will refuse it. The Operator adds 'User <name>' to the Host's own block.",
    });
    expect(exampleHost2).toMatchObject({ host: "example-host-2", login_user: "example-user" });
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

  test("a single pass entry, or none, is not listed: only the login method says whether one exists, and a Host with none says what that means", async () => {
    fixture = await startFixture({
      config: "hosts:\n  example-host-2: { sudo: true }\n  example-host-3: { sudo: true }\n",
      sshConfig: `${sshConfig}\nHost example-host-3\n  HostName 192.0.2.11\n  User example-user\n`,
      passEntries: ["work/example-host-2/example-user"],
    });
    const [exampleHost2, exampleHost3] = (await hostsOf(fixture)) as Array<Record<string, unknown>>;
    expect(exampleHost2).toMatchObject({ login_method: "keys then password" });
    expect(exampleHost2).not.toHaveProperty("login_note");
    expect(exampleHost3).toMatchObject({ login_method: "keys", login_note: keysNote("example-host-3", "example-user", fixture.passStore) });
    for (const entry of [exampleHost2, exampleHost3]) {
      expect(entry).not.toHaveProperty("pass_entry");
      expect(entry).not.toHaveProperty("pass_entries");
    }
  });

  test("two or more matching pass entries show ambiguous with the list", async () => {
    fixture = await startFixture({
      config: "hosts:\n  example-host-2: { sudo: true }\n",
      sshConfig,
      passEntries: ["example-host-2/example-user", "work/example-host-2/example-user", "example-user/example-host-2/root"],
    });
    const [exampleHost2] = (await hostsOf(fixture)) as Array<Record<string, unknown>>;
    expect(exampleHost2).toMatchObject({ pass_entry: "ambiguous", pass_entries: ["example-host-2/example-user", "work/example-host-2/example-user"] });
  });

  test.skipIf(runsAsRoot)("a pass store that cannot be read is reported in each Host's entry; every entry still returns", async () => {
    fixture = await startFixture({
      config: "hosts:\n  example-host-2: { sudo: true }\n  example-host: { sudo: false }\n  nouser: { sudo: false }\n",
      sshConfig: `${sshConfig}\nHost nouser\n  HostName 192.0.2.14\n`,
      passEntries: ["example-user/example-host-2/example-user"],
    });
    await chmod(fixture.passStore, 0o000);
    const cannotLookUp = (host: string, user: string) =>
      `The pass store '${fixture?.passStore}' cannot be read (EACCES), so the pass entry of '${host}' as '${user}' cannot be looked up. ` +
      "The Operator makes it, and every folder in it, readable by this OS user. " +
      "ssh_connect (unless the Host is key-only) and the sudo tools will fail rather than act as if there were none.";
    expect(await hostsOf(fixture)).toEqual([
      {
        host: "example-host-2",
        login_user: "example-user",
        address: "192.0.2.10:22",
        sudo_allowed: true,
        connection_open: false,
        problem: cannotLookUp("example-host-2", "example-user"),
      },
      {
        host: "example-host",
        login_user: "admin",
        address: "example-host.example.test:2222",
        via: "bastion",
        sudo_allowed: false,
        connection_open: false,
        login_method: "key-only",
        login_note: keyOnlyNote(`block in ${scannedFile()} sets`),
        problem: cannotLookUp("example-host", "admin"),
      },
      {
        host: "nouser",
        address: "192.0.2.14:22",
        sudo_allowed: false,
        connection_open: false,
        problem: "~/.ssh/config sets no User for 'nouser' in the Host's own block or in a 'Host *' block, and ssh would log in as the local username. ssh_connect will refuse it. The Operator adds 'User <name>' to the Host's own block.",
      },
    ]);
  });

  test("a pass store folder that does not exist holds no entries: a Host that is not key-only logs in with keys, with no problem", async () => {
    fixture = await startFixture({ config: "hosts:\n  example-host-2: { sudo: true }\n", sshConfig });
    await rm(fixture.passStore, { recursive: true });
    expect(await hostsOf(fixture)).toEqual([
      {
        host: "example-host-2",
        login_user: "example-user",
        address: "192.0.2.10:22",
        sudo_allowed: true,
        login_method: "keys",
        login_note: keysNote("example-host-2", "example-user", fixture.passStore),
        connection_open: false,
      },
    ]);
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
  /**
   * example-host-2 has a pass entry, so its login method is key-only only when its own Host block sets IdentityFile.
   * `home`: the Operator's home folder, instead of the fixture's.
   */
  const listExampleHost2 = async (sshConfig: string, home?: string) => {
    fixture = await startFixture({
      config: "hosts:\n  example-host-2: { sudo: false }\n",
      sshConfig,
      passEntries: [`example-host-2/${me}`],
      ...(home === undefined ? {} : { home }),
    });
    const [entry] = (await hostsOf(fixture)) as Array<Record<string, unknown>>;
    return entry;
  };

  test("a User set only in a file included in the alias's Host block is explicit", async () => {
    await files({ "user.conf": `User ${me}\n` });
    const entry = await listExampleHost2(`${exampleHost2}  Include ${inc}/user.conf\n`);
    expect(entry).toMatchObject({ host: "example-host-2", login_user: me, login_method: "keys then password" });
    expect(entry).not.toHaveProperty("problem");
  });

  test("a User in a Host * block of an included file is explicit", async () => {
    await files({ "all.conf": `Host *\n  User ${me}\n` });
    const entry = await listExampleHost2(`Include ${inc}/all.conf\n${exampleHost2}`);
    expect(entry).toMatchObject({ login_user: me });
    expect(entry).not.toHaveProperty("problem");
  });

  test("an IdentityFile from an Include inside the alias's Host block makes it key-only, naming the included file", async () => {
    await files({ "key.conf": "IdentityFile ~/.ssh/id_example-host-2\n" });
    expect(await listExampleHost2(`${exampleHost2}  User ${me}\n  Include ${inc}/key.conf\n`)).toMatchObject({
      login_method: "key-only",
      login_note: keyOnlyNote(`block in ${inc}/key.conf sets`),
    });
  });

  test("a Host block for the alias in a file included at the top level is its own block", async () => {
    await files({ "hosts.conf": `${exampleHost2}  User ${me}\n  IdentityFile ~/.ssh/id_example-host-2\n` });
    const entry = await listExampleHost2(`Include ${inc}/hosts.conf\n`);
    expect(entry).toMatchObject({ login_user: me, address: "192.0.2.10:22", login_method: "key-only" });
    expect(entry).not.toHaveProperty("problem");
  });

  test("the key-only login_note names the included file that sets IdentityFile, not ~/.ssh/config", async () => {
    await files({ "conf.d/key.conf": `${exampleHost2}  User ${me}\n  IdentityFile ~/.ssh/id_example-host-2\n` });
    const entry = await listExampleHost2(`Include ${inc}/conf.d/*.conf\n`);
    expect(entry).toMatchObject({ login_note: keyOnlyNote(`block in ${inc}/conf.d/key.conf sets`) });
  });

  test("the key-only login_note writes a file under the home folder as ~/", async () => {
    await files({ "conf.d/key.conf": `${exampleHost2}  User ${me}\n  IdentityFile ~/.ssh/id_example-host-2\n` });
    const entry = await listExampleHost2(`Include ${inc}/conf.d/key.conf\n`, inc);
    expect(entry).toMatchObject({ login_note: keyOnlyNote("block in ~/conf.d/key.conf sets") });
  });

  test("the key-only login_note names every file whose block for the alias sets IdentityFile", async () => {
    await files({ "key.conf": "Host example-host-2\n  IdentityFile ~/.ssh/id_other\n" });
    const entry = await listExampleHost2(`${exampleHost2}  User ${me}\n  IdentityFile ~/.ssh/id_example-host-2\nInclude ${inc}/key.conf\n`);
    expect(entry).toMatchObject({ login_note: keyOnlyNote(`blocks in ${scannedFile()} and ${inc}/key.conf set`, "those blocks") });
  });

  test("lines before the first Host of a file included at the top level are not the alias's own block", async () => {
    await files({ "global.conf": `User ${me}\nIdentityFile ~/.ssh/id_all\n` });
    const entry = await listExampleHost2(`Include ${inc}/global.conf\n${exampleHost2}`);
    expect(entry).toMatchObject({ problem: expect.stringMatching(/^~\/\.ssh\/config sets no User for 'example-host-2' in the Host's own block /) });
  });

  // A file the glob does not match would set example-host-2's Port, which the address would show.
  test("a glob Include follows every matching file", async () => {
    await files({
      "conf.d/10-user.conf": `Host example-host-2\n  User ${me}\n`,
      "conf.d/20-key.conf": "Host example-host-2\n  IdentityFile ~/.ssh/id_example-host-2\n",
      "conf.d/30-port.txt": "Host example-host-2\n  Port 2222\n",
    });
    const entry = await listExampleHost2(`Include ${inc}/conf.d/*.conf\n${exampleHost2}`);
    expect(entry).toMatchObject({ login_user: me, login_method: "key-only", address: "192.0.2.10:22" });
    expect(entry).not.toHaveProperty("problem");
  });

  test("a glob Include with a bracket set and ? follows the files it matches, as ssh does", async () => {
    await files({
      "conf.d/host-a1.conf": `Host example-host-2\n  User ${me}\n`,
      "conf.d/host-b2.conf": "Host example-host-2\n  IdentityFile ~/.ssh/id_example-host-2\n",
      "conf.d/host-c1.conf": "Host example-host-2\n  Port 2222\n",
      "conf.d/host-a12.conf": "Host example-host-2\n  Port 2223\n",
    });
    const entry = await listExampleHost2(`Include ${inc}/conf.d/host-[ab]?.conf\n${exampleHost2}`);
    expect(entry).toMatchObject({ login_user: me, login_method: "key-only", address: "192.0.2.10:22" });
    expect(entry).not.toHaveProperty("problem");
  });

  // The check of the files ssh reports expands each glob itself: it must match no file that ssh does not.
  test.each([
    ["* skips dotfiles", "conf.d/*.conf", ["conf.d/.hidden.conf"]],
    ["? skips dotfiles", "conf.d/?a.conf", ["conf.d/.a.conf"]],
    ["braces are literal", "conf.d/{a,b}.conf", ["conf.d/a.conf"]],
  ])("an Include glob matches what ssh matches: %s", async (_, pattern, names) => {
    await files(Object.fromEntries(names.map((name) => [name, ""])));
    const entry = await listExampleHost2(`${exampleHost2}  User ${me}\n  Include ${inc}/${pattern}\n`);
    expect(entry).toMatchObject({ login_user: me, login_method: "keys then password" });
    expect(entry).not.toHaveProperty("problem");
  });

  // ssh reads such a file but applies nothing in it, not even a Host block for the alias.
  test("a User from an Include inside another Host's block does not count for the alias", async () => {
    await files({ "other.conf": `User ${me}\nHost example-host-2\n  User ${me}\n` });
    const entry = await listExampleHost2(`Host other\n  Include ${inc}/other.conf\n${exampleHost2}`);
    expect(entry).toMatchObject({ problem: expect.stringMatching(/^~\/\.ssh\/config sets no User for 'example-host-2' in the Host's own block /) });
  });

  test("an IdentityFile from an Include inside another Host's block does not make the alias key-only", async () => {
    await files({ "other.conf": "IdentityFile ~/.ssh/id_x\nHost example-host-2\n  IdentityFile ~/.ssh/id_example-host-2\n" });
    const entry = await listExampleHost2(`Host other\n  Include ${inc}/other.conf\n${exampleHost2}  User ${me}\n`);
    expect(entry).toMatchObject({ login_user: me, login_method: "keys then password" });
  });

  test("an Include inside a Host pattern block matching the alias: its Host block for the alias counts", async () => {
    await files({ "example.conf": `Host example-host-2\n  User ${me}\n  IdentityFile ~/.ssh/id_example-host-2\nHost other\n` });
    const entry = await listExampleHost2(`Host example*\n  Include ${inc}/example.conf\n${exampleHost2}`);
    expect(entry).toMatchObject({ login_user: me, login_method: "key-only" });
    expect(entry).not.toHaveProperty("problem");
  });

  test("a Host line in an included file ends the including block only inside that file", async () => {
    await files({ "ends.conf": "Host other\n  Port 2222\n" });
    const entry = await listExampleHost2(`${exampleHost2}  Include ${inc}/ends.conf\n  User ${me}\n  IdentityFile ~/.ssh/id_example-host-2\n`);
    expect(entry).toMatchObject({ login_user: me, login_method: "key-only" });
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

  /** Runs ssh -G as the MCP server does, but drops debug lines with any of `texts`, as if a later ssh did not write them. */
  const sshDropping = async (...texts: string[]) => {
    const script = join(inc, "ssh-dropping");
    const greps = texts.map((text) => ` -e "${text}"`).join("");
    await writeFile(
      script,
      `#!/bin/bash\nexec 3>&1\n/usr/bin/ssh "$@" 2>&1 1>&3 3>&- | grep -v${greps} >&2\nexit "\${PIPESTATUS[0]}"\n`,
      { mode: 0o755 },
    );
    return script;
  };

  describe("when ssh does not report the files it includes", () => {
    const silentSsh = () => sshDropping(" Including file ");
    const exampleHost2Including = (include: string) => `${exampleHost2}  User ${me}\n  Include ${include}\n`;
    /** The problem for an alias whose ssh config, at `line`, includes `path` without ssh reporting it. */
    const cannotTell = (f: Fixture, path: string, line: number) =>
      `Cannot tell which files ~/.ssh/config includes for 'example-host-2': ssh did not report ${path}, which exists (Include at ${join(f.dir, "ssh_config")} line ${line}). ` +
      "Run 'ssh -vvv -G example-host-2' and look for an 'Including file' line for it; if there is none, ssh's debug output has changed: report it.";
    /** `home`: the Operator's home folder, instead of the fixture's. */
    const start = async (sshConfig: string, home?: string) => {
      fixture = await startFixture({
        config: "hosts:\n  example-host-2: { sudo: false }\n",
        sshConfig,
        passEntries: [`example-host-2/${me}`],
        sshGBin: await silentSsh(),
        ...(home === undefined ? {} : { home }),
      });
      return fixture;
    };

    test("ssh_hosts reports a problem for the Host rather than offering the password", async () => {
      await files({ "key.conf": "IdentityFile ~/.ssh/id_example-host-2\n" });
      const f = await start(exampleHost2Including(`${inc}/key.conf`));
      expect(await hostsOf(f)).toEqual([
        { host: "example-host-2", sudo_allowed: false, connection_open: false, problem: cannotTell(f, `${inc}/key.conf`, 4) },
      ]);
    });

    test("ssh_connect fails with the same message and does not log in", async () => {
      await files({ "key.conf": "IdentityFile ~/.ssh/id_example-host-2\n" });
      const f = await start(exampleHost2Including(`${inc}/key.conf`));
      const result = await f.callTool("ssh_connect", { host: "example-host-2", address: "192.0.2.10:22" });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(cannotTell(f, `${inc}/key.conf`, 4));
      expect(await f.sockets()).toEqual([]);
    });

    test.each([
      ["a quoted path", (path: string) => `  Include "${path}"`],
      ["a path after an =", (path: string) => `  Include=${path}`],
    ])("an Include of %s is checked too", async (_, include) => {
      await files({ "key.conf": "IdentityFile ~/.ssh/id_example-host-2\n" });
      const f = await start(`${exampleHost2}  User ${me}\n${include(`${inc}/key.conf`)}\n`);
      const [entry] = (await hostsOf(f)) as Array<Record<string, unknown>>;
      expect(entry?.problem).toBe(cannotTell(f, `${inc}/key.conf`, 4));
    });

    test("a relative Include path is checked in ~/.ssh", async () => {
      const home = join(inc, "home");
      await files({ "home/.ssh/key.conf": "IdentityFile ~/.ssh/id_example-host-2\n" });
      const f = await start(exampleHost2Including("key.conf"), home);
      const [entry] = (await hostsOf(f)) as Array<Record<string, unknown>>;
      expect(entry?.problem).toBe(cannotTell(f, join(home, ".ssh/key.conf"), 4));
    });

    test("an Include of a glob matching a file ssh did not report is checked too", async () => {
      await files({ "conf.d/a.conf": "IdentityFile ~/.ssh/id_example-host-2\n" });
      const f = await start(exampleHost2Including(`${inc}/conf.d/*.conf`));
      const [entry] = (await hostsOf(f)) as Array<Record<string, unknown>>;
      expect(entry?.problem).toBe(cannotTell(f, `${inc}/conf.d/a.conf`, 4));
    });

    test.each([
      ["a bracket set", "conf.d/host-[ab]?.conf", "conf.d/host-b1.conf", "conf.d/host-b1.conf"],
    ])("an Include glob matching %s is checked", async (_, pattern, file, matched) => {
      await files({ [file]: "" });
      const f = await start(exampleHost2Including(`${inc}/${pattern}`));
      const [entry] = (await hostsOf(f)) as Array<Record<string, unknown>>;
      expect(entry?.problem).toBe(cannotTell(f, `${inc}/${matched}`, 4));
    });

    test("an Include of a path that does not exist, or of a glob matching nothing, is no problem", async () => {
      await files({ "other.txt": "" });
      const f = await start(exampleHost2Including(`${inc}/missing.conf ${inc}/*.conf`));
      const [entry] = (await hostsOf(f)) as Array<Record<string, unknown>>;
      expect(entry).toMatchObject({ login_user: me, login_method: "keys then password" });
      expect(entry).not.toHaveProperty("problem");
    });
  });

  describe("when ssh's debug output does not name the config file as read", () => {
    const start = async (sshConfig: string) => {
      fixture = await startFixture({
        config: "hosts:\n  example-host-2: { sudo: false }\n",
        sshConfig,
        passEntries: [`example-host-2/${me}`],
        sshGBin: await sshDropping(" Including file ", " Reading configuration data "),
      });
      return fixture;
    };

    test("a config file with an Include line is a problem for the Host", async () => {
      const f = await start(`${exampleHost2}  User ${me}\n  Include ${inc}/missing.conf\n`);
      const [entry] = (await hostsOf(f)) as Array<Record<string, unknown>>;
      expect(entry?.problem).toBe(
        `Cannot tell which files ~/.ssh/config includes for 'example-host-2': ssh's debug output has changed (it does not say it read ${join(f.dir, "ssh_config")}), so the MCP server cannot know what ssh read. Report it, with the output of 'ssh -V'; meanwhile, copy the included blocks into ~/.ssh/config.`,
      );
    });

    test("a config file without an Include line is no problem", async () => {
      const f = await start(`${exampleHost2}  User ${me}\n  # Include ${inc}/missing.conf\n  IdentityFile ~/.ssh/id_example-host-2\n`);
      const [entry] = (await hostsOf(f)) as Array<Record<string, unknown>>;
      expect(entry).toMatchObject({ login_user: me, login_method: "key-only" });
      expect(entry).not.toHaveProperty("problem");
    });
  });

  describe("an Include argument ssh may expand differently", () => {
    /** The problem for an alias whose ssh config file `file`, at `line`, includes `arg`. */
    const mayDiffer = (arg: string, reason: string, file: string, line: number) =>
      `Cannot tell which files ~/.ssh/config includes for 'example-host-2': the Include argument '${arg}' holds ${reason}, which ssh may expand differently (Include at ${file} line ${line}). Rewrite it as Operator-Guide.md, "\`Include\` lines", says.`;

    test.each([
      ["a character class in a bracket set", "conf.d/[[:alpha:]]*.conf", "conf.d/a.conf"],
      ["a character class in a bracket set", "conf.d/[[:digit:]].conf", undefined],
      ["a / inside a bracket set", "conf[./]d/a.conf", "conf.d/a.conf"],
      ["a [ with no closing ]", "conf.d/[a.conf", "conf.d/[a.conf"],
      ["a [ with no closing ]", "conf.d/[!].conf", "conf.d/[!].conf"],
      ["a backslash", "conf.d/a\\*.conf", "conf.d/a*.conf"],
      ["a .. path part", "conf.d/../a.conf", "a.conf"],
      ["a .. path part", "conf.d/missing/../*.conf", "conf.d/a.conf"],
      // ssh's argument splitting turns the two backslashes of the config line into one, which it passes to its glob.
      ["a backslash", "conf.d/a\\\\b.conf", "conf.d/a\\b.conf", "conf.d/a\\b.conf"],
      // Only globs that every platform's glob reads the same way are accepted.
      ["a glob character outside the last path part", "*/config", "a/config"],
      ["a glob character outside the last path part", "conf.d/*/x.conf", undefined],
      ["a trailing /", "conf.d/*/", "conf.d/sub/x.conf"],
      ["**", "conf.d/**.conf", "conf.d/a.conf"],
      ["a last path part starting with .", "conf.d/.*", "conf.d/.a.conf"],
      ["a negated bracket set", "conf.d/[!a].conf", "conf.d/b.conf"],
      ["a negated bracket set", "conf.d/[^a].conf", "conf.d/b.conf"],
      ["a range in a bracket set", "conf.d/[a-c].conf", "conf.d/b.conf"],
      ["a bracket set listing a character other than an ASCII letter or digit", "conf.d/[.]a.conf", "conf.d/.a.conf"],
      ["a bracket set listing a character other than an ASCII letter or digit", "conf.d/[a-].conf", "conf.d/-.conf"],
      [`a character other than an ASCII letter, a digit, ., _, -, *, ? or / ('{')`, "conf.d/{a,b}*.conf", "conf.d/a.conf"],
      [`a character other than an ASCII letter, a digit, ., _, -, *, ? or / ('é')`, "conf.d/café-*.conf", "conf.d/café-a.conf"],
      [`a character other than an ASCII letter, a digit, ., _, -, *, ? or / ('é')`, "café/*.conf", undefined],
    ])("fails the check: %s (%s)", async (reason, pattern, file, arg = pattern) => {
      if (file !== undefined) await files({ [file]: "" });
      const entry = await listExampleHost2(`${exampleHost2}  User ${me}\n  Include ${inc}/${pattern}\n`);
      expect(entry?.problem).toBe(mayDiffer(`${inc}/${arg}`, reason, join(fixture!.dir, "ssh_config"), 4));
    });

    test.each([
      ["a folder", async () => files({ "conf.d/a.conf": "", "conf.d/sub/x.conf": "" })],
      [
        "a link to a folder",
        async () => {
          await files({ "conf.d/a.conf": "", "other/x.conf": "" });
          await symlink(join(inc, "other"), join(inc, "conf.d/sub"));
        },
      ],
    ])("an accepted glob matching %s fails the check", async (_, make) => {
      await make();
      const entry = await listExampleHost2(`${exampleHost2}  User ${me}\n  Include ${inc}/conf.d/*\n`);
      expect(entry?.problem).toBe(
        `Cannot tell which files ~/.ssh/config includes for 'example-host-2': the Include argument '${inc}/conf.d/*' matches the folder ${inc}/conf.d/sub, which ssh may read differently on another platform (Include at ${join(fixture!.dir, "ssh_config")} line 4). Change the Include so that it names files only.`,
      );
    });

    test.each([
      ["a folder", async () => files({ "conf.d/a.conf": "" })],
      [
        "a link to a folder",
        async () => {
          await files({ "other/a.conf": "" });
          await symlink(join(inc, "other"), join(inc, "conf.d"));
        },
      ],
    ])("a plain path naming %s fails the check", async (_, make) => {
      await make();
      const entry = await listExampleHost2(`${exampleHost2}  User ${me}\n  Include ${inc}/conf.d\n`);
      expect(entry?.problem).toBe(
        `Cannot tell which files ~/.ssh/config includes for 'example-host-2': the Include argument '${inc}/conf.d' names the folder ${inc}/conf.d, which ssh may read differently on another platform (Include at ${join(fixture!.dir, "ssh_config")} line 4). Change the Include so that it names files only.`,
      );
    });

    test("an Include in a block that does not apply to the alias fails the check too", async () => {
      const entry = await listExampleHost2(`Host other\n  Include ${inc}/[[:alpha:]].conf\n${exampleHost2}  User ${me}\n`);
      expect(entry?.problem).toBe(
        mayDiffer(`${inc}/[[:alpha:]].conf`, "a character class in a bracket set", join(fixture!.dir, "ssh_config"), 2),
      );
    });

    test("an Include in a file ssh read from a block that does not apply to the alias fails the check too", async () => {
      await files({ "other.conf": `Include ${inc}/conf.d/../a.conf\n` });
      const entry = await listExampleHost2(`Host other\n  Include ${inc}/other.conf\n${exampleHost2}  User ${me}\n`);
      expect(entry?.problem).toBe(mayDiffer(`${inc}/conf.d/../a.conf`, "a .. path part", `${inc}/other.conf`, 1));
    });

    test.for([
      ["an accented letter", Buffer.from("café.conf")],
      ["a name that is not valid UTF-8", Buffer.from([0x61, 0xff, 0x2e, 0x63, 0x6f, 0x6e, 0x66])],
    ] as const)("a glob part matched against a folder holding %s fails the check", async ([, name], { skip }) => {
      await files({ "conf.d/a.conf": "" });
      try {
        await writeFile(Buffer.concat([Buffer.from(`${inc}/conf.d/`), name]), "");
      } catch (error) {
        // APFS (macOS) refuses a name that is not valid UTF-8, so no such folder can exist there.
        if ((error as NodeJS.ErrnoException).code === "EILSEQ") return skip("the file system refuses names that are not valid UTF-8");
        throw error;
      }
      const entry = await listExampleHost2(`${exampleHost2}  User ${me}\n  Include ${inc}/conf.d/*.conf\n`);
      expect(entry?.problem).toBe(
        `Cannot tell which files ~/.ssh/config includes for 'example-host-2': ssh may match the Include argument '${inc}/conf.d/*.conf' differently against ${inc}/conf.d, which holds a name outside ASCII (Include at ${join(fixture!.dir, "ssh_config")} line 4). Rename or move the files there whose names are outside ASCII, even those the glob does not match.`,
      );
    });

    test("a relative Include path with a .. part fails the check", async () => {
      const entry = await listExampleHost2(`${exampleHost2}  User ${me}\n  Include ../shared/config\n`);
      expect(entry?.problem).toBe(mayDiffer("../shared/config", "a .. path part", join(fixture!.dir, "ssh_config"), 4));
    });
  });

  describe.skipIf(runsAsRoot)("a file or folder that exists but cannot be read", () => {
    /**
     * Runs ssh -G as the MCP server does, then makes `file` unreadable: ssh read it, the check cannot. Unset: the
     * config file ssh was given with -F, its second argument.
     */
    const sshThenLocking = async (file?: string) => {
      const script = join(inc, "ssh-then-locking");
      const locked = file === undefined ? '"$2"' : `'${file}'`;
      await writeFile(script, `#!/bin/sh\n/usr/bin/ssh "$@"\nstatus=$?\nchmod 000 ${locked}\nexit "$status"\n`, { mode: 0o755 });
      return script;
    };
    const start = async (sshConfig: string, sshGBin?: string) => {
      fixture = await startFixture({
        config: "hosts:\n  example-host-2: { sudo: false }\n",
        sshConfig,
        passEntries: [`example-host-2/${me}`],
        ...(sshGBin === undefined ? {} : { sshGBin }),
      });
      return fixture;
    };
    /** Restores the mode of `paths` after `body`, so that they can be removed. */
    const restoring = async <A>(paths: ReadonlyArray<string>, body: () => Promise<A>): Promise<A> => {
      try {
        return await body();
      } finally {
        for (const path of paths) await chmod(path, 0o700);
      }
    };

    test("~/.ssh/config that cannot be read fails the check for the Host, naming the file and the error code", async () => {
      const f = await start(`${exampleHost2}  User ${me}\n`, await sshThenLocking());
      const entries = await restoring([scannedFile()], () => hostsOf(f));
      expect(entries).toMatchObject([
        {
          problem: `Cannot tell which files ~/.ssh/config includes for 'example-host-2': ${scannedFile()} cannot be read: EACCES. The Operator makes it readable by this OS user.`,
        },
      ]);
    });

    test("an included file that cannot be read fails the check for the Host, naming the file, the error code and the Include", async () => {
      await files({ "user.conf": `User ${me}\n` });
      const f = await start(`${exampleHost2}  Include ${inc}/user.conf\n`, await sshThenLocking(`${inc}/user.conf`));
      const entries = await restoring([`${inc}/user.conf`], () => hostsOf(f));
      expect(entries).toMatchObject([
        {
          problem: `Cannot tell which files ~/.ssh/config includes for 'example-host-2': ${inc}/user.conf cannot be read: EACCES (Include at ${scannedFile()} line 3). The Operator makes it readable by this OS user.`,
        },
      ]);
    });

    test("a plain Include path that cannot be checked fails the check for the Host, naming it and the error code", async () => {
      await files({ "locked/a.conf": "IdentityFile ~/.ssh/id_example-host-2\n" });
      await chmod(join(inc, "locked"), 0o000);
      const entry = await restoring([join(inc, "locked")], () => listExampleHost2(`${exampleHost2}  User ${me}\n  Include ${inc}/locked/a.conf\n`));
      expect(entry?.problem).toBe(
        `Cannot tell which files ~/.ssh/config includes for 'example-host-2': the Include argument '${inc}/locked/a.conf' names ${inc}/locked/a.conf, which cannot be checked: EACCES (Include at ${scannedFile()} line 4). The Operator makes it, and every folder above it, readable by this OS user.`,
      );
    });

    test("an accepted glob matched in a folder that cannot be read matches no files, as in ssh", async () => {
      await files({ "locked/a.conf": "IdentityFile ~/.ssh/id_example-host-2\n" });
      await chmod(join(inc, "locked"), 0o000);
      const entry = await restoring([join(inc, "locked")], () => listExampleHost2(`${exampleHost2}  User ${me}\n  Include ${inc}/locked/*.conf\n`));
      expect(entry).toMatchObject({ login_user: me, login_method: "keys then password" });
      expect(entry).not.toHaveProperty("problem");
    });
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

describe("ssh_hosts reads Keyword=value lines in ~/.ssh/config", () => {
  const me = userInfo().username;
  /** example-host-2 has a pass entry, so its login method is key-only only when its own block sets IdentityFile. */
  const listExampleHost2 = async (sshConfig: string) => {
    fixture = await startFixture({ config: "hosts:\n  example-host-2: { sudo: false }\n", sshConfig, passEntries: [`example-host-2/${me}`] });
    const [entry] = (await hostsOf(fixture)) as Array<Record<string, unknown>>;
    return entry;
  };

  test("Host=example-host-2 followed by IdentityFile=… makes example-host-2 key-only", async () => {
    const entry = await listExampleHost2(`Host=example-host-2\n  HostName 192.0.2.10\n  User ${me}\n  IdentityFile=~/.ssh/id_example-host-2\n`);
    expect(entry).toMatchObject({ login_user: me, address: "192.0.2.10:22", login_method: "key-only" });
  });

  test("Host=example-host-2 followed by User=… is an explicit User", async () => {
    const entry = await listExampleHost2(`Host=example-host-2\n  HostName 192.0.2.10\n  User=${me}\n`);
    expect(entry).toMatchObject({ login_user: me, login_method: "keys then password" });
    expect(entry).not.toHaveProperty("problem");
  });

  test("spaces before, after or around the = are read too", async () => {
    const entry = await listExampleHost2(`Host =example-host-2\n  HostName 192.0.2.10\n  User = ${me}\n  IdentityFile= ~/.ssh/id_example-host-2\n`);
    expect(entry).toMatchObject({ login_user: me, login_method: "key-only" });
    expect(entry).not.toHaveProperty("problem");
  });

  test("a Host=other line ends example-host-2's block: an IdentityFile after it does not make example-host-2 key-only", async () => {
    const entry = await listExampleHost2(`Host example-host-2\n  HostName 192.0.2.10\n  User ${me}\nHost=other\n  IdentityFile ~/.ssh/id_other\n`);
    expect(entry).toMatchObject({ login_user: me, login_method: "keys then password" });
  });

  test("a Match=… line naming example-host-2 starts a block of example-host-2", async () => {
    const entry = await listExampleHost2(
      `Host other\n  HostName 192.0.2.14\nMatch=host example-host-2\n  HostName 192.0.2.10\n  User ${me}\n  IdentityFile ~/.ssh/id_example-host-2\n`,
    );
    expect(entry).toMatchObject({ login_user: me, address: "192.0.2.10:22", login_method: "key-only" });
    expect(entry).not.toHaveProperty("problem");
  });
});

describe("control socket folder", () => {
  test("a folder that cannot be used fails every tool call", async () => {
    fixture = await startFixture({
      config: "hosts: {}\n",
      beforeStart: async ({ controlDir }) => {
        await writeFile(controlDir, "a file, not a folder");
      },
    });
    const result = await fixture.callTool("ssh_hosts");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `Control socket folder ${fixture.controlDir} is not a folder; not using it. The Operator checks it with 'ls -ld ${fixture.controlDir}', removes it, and restarts the MCP server, which then creates it.`,
    );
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
