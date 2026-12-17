/**
 * The askpass helper as ssh runs it: the prompt as its argument, settings in its environment. A fake `pass`
 * records its arguments and environment, and prints what the test gives it.
 */
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { ASKPASS_SCRIPT, readAskpass, writeAskpassCopy } from "../src/askpass.ts";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "askpass-test-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const TAG = "t3st7ag";

/** A fake `pass` that records argv and env, then prints `output` (a printf format) and exits with `code`. */
const fakePass = async (output: string, code = 0) => {
  const folder = await mkdtemp(join(dir, "pass-"));
  const file = join(folder, "pass");
  await writeFile(
    file,
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${folder}/argv'\nenv > '${folder}/env'\nprintf '${output}'\nexit ${code}\n`,
  );
  await chmod(file, 0o755);
  return { file, folder };
};

interface AskOptions {
  readonly pass?: string;
  readonly proxied?: boolean;
  readonly fail?: string;
  readonly once?: string;
}

const ask = async (prompt: string, options: AskOptions = {}) => {
  const pass = options.pass ?? (await fakePass("Secret-1\\nsecond line\\n")).file;
  const r = spawnSync("/bin/sh", [ASKPASS_SCRIPT, prompt], {
    env: {
      PATH: "/usr/bin:/bin",
      SOMETHING_ELSE: "from the harness",
      SSH_SECRETS_MCP_EXPECT: "example-user@192.0.2.10",
      SSH_SECRETS_MCP_PROXIED: options.proxied ? "1" : "",
      SSH_SECRETS_MCP_ENTRY: "example-user/example-host-2/example-user",
      SSH_SECRETS_MCP_PASS: pass,
      SSH_SECRETS_MCP_PATH: "/opt/pass-folder:/usr/bin:/bin",
      SSH_SECRETS_MCP_HOME: "/home/operator",
      SSH_SECRETS_MCP_STORE: "/home/operator/store",
      SSH_SECRETS_MCP_TAG: TAG,
      SSH_SECRETS_MCP_ONCE: options.once ?? join(await mkdtemp(join(dir, "once-")), "answered"),
      ...(options.fail === undefined ? {} : { SSH_SECRETS_MCP_FAIL: options.fail }),
    },
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

const answered = (out: string) => ({ code: 0, out });
const REFUSED = { code: 1, out: "" };

describe("prompts", () => {
  test.each([
    ["example-user@192.0.2.10's password: "],
    ["(example-user@192.0.2.10) Password: "],
    ["example-user@192.0.2.10's PASSWORD:"],
    ["(example-user@192.0.2.10) password:\t "],
  ])("%j is answered with the first line of the entry", async (prompt) => {
    expect(await ask(prompt)).toMatchObject(answered("Secret-1\n"));
  });

  test("a bare Password: is answered only without a proxy", async () => {
    expect(await ask("Password: ")).toMatchObject(answered("Secret-1\n"));
    expect(await ask("Password: ", { proxied: true })).toMatchObject(REFUSED);
  });

  test("the expected prompts are answered with a proxy too", async () => {
    expect(await ask("example-user@192.0.2.10's password: ", { proxied: true })).toMatchObject(answered("Secret-1\n"));
  });

  test.each([
    ["another Login user", "root@192.0.2.10's password: "],
    ["another host", "example-user@192.0.2.11's password: "],
    ["a jump host", "(jump@bastion) Password: "],
    ["a longer user", "xexample-user@192.0.2.10's password: "],
    ["a regex match only", "example-user@10a1b2c3's password: "],
    ["a key passphrase", "Enter passphrase for key '/home/u/.ssh/id_ed25519': "],
    ["an OTP", "Verification code: "],
    ["a host key", "Are you sure you want to continue connecting (yes/no/[fingerprint])? "],
    ["a new password", "New password: "],
    ["a current password", "Current password: "],
    ["text after the colon", "example-user@192.0.2.10's password: extra"],
    ["two lines", "example-user@192.0.2.10's password:\nPassword: "],
  ])("%s gets no answer and reads nothing", async (_name, prompt) => {
    const pass = await fakePass("Secret-1\\n");
    expect(await ask(prompt, { pass: pass.file })).toMatchObject(REFUSED);
    await expect(readFile(join(pass.folder, "argv"))).rejects.toThrow();
  });
});

describe("reading the entry", () => {
  test("runs pass show by absolute path with only HOME, the fixed PATH and PASSWORD_STORE_DIR", async () => {
    const pass = await fakePass("Secret-1\\n");
    await ask("Password: ", { pass: pass.file });
    expect(await readFile(join(pass.folder, "argv"), "utf8")).toBe("show\n--\nexample-user/example-host-2/example-user\n");
    const env = (await readFile(join(pass.folder, "env"), "utf8"))
      .trim()
      .split("\n")
      .filter((line) => !/^(PWD|SHLVL|_)=/.test(line)) // set by the shell itself
      .sort();
    expect(env).toEqual(["HOME=/home/operator", "PASSWORD_STORE_DIR=/home/operator/store", "PATH=/opt/pass-folder:/usr/bin:/bin"]);
  });

  test("one trailing \\r is removed from the first line", async () => {
    expect(await ask("Password: ", { pass: (await fakePass("crlf-pw\\r\\r\\nnext\\r\\n")).file })).toMatchObject(
      answered("crlf-pw\r\n"),
    );
  });

  test("an entry with no newline at all is answered", async () => {
    expect(await ask("Password: ", { pass: (await fakePass("only")).file })).toMatchObject(answered("only\n"));
  });

  test("reading is announced on stderr, with the tag, before and after", async () => {
    const { err } = await ask("Password: ");
    expect(err).toBe(`ssh-secrets-mcp ${TAG} read-start\nssh-secrets-mcp ${TAG} read-end\n`);
  });

  test("an empty first line sends nothing and reports an error naming the entry", async () => {
    const result = await ask("Password: ", { pass: (await fakePass("\\nafter-empty\\n")).file });
    expect(result).toMatchObject(REFUSED);
    expect(result.err).toContain(`ssh-secrets-mcp ${TAG} error pass entry example-user/example-host-2/example-user has an empty first line; nothing was sent.\n`);
  });

  test("pass failing sends nothing and reports an error naming the entry", async () => {
    const result = await ask("Password: ", { pass: (await fakePass("partial\\n", 2)).file });
    expect(result).toMatchObject(REFUSED);
    expect(result.err).toContain(`ssh-secrets-mcp ${TAG} error pass could not read entry example-user/example-host-2/example-user (exit 2).\n`);
  });

  test("a failure set by the MCP server is reported instead of reading", async () => {
    const pass = await fakePass("Secret-1\\n");
    const result = await ask("Password: ", { pass: pass.file, fail: "gpg-agent uses a terminal pinentry." });
    expect(result).toMatchObject(REFUSED);
    expect(result.err).toBe(`ssh-secrets-mcp ${TAG} error gpg-agent uses a terminal pinentry.\n`);
    await expect(readFile(join(pass.folder, "argv"))).rejects.toThrow();
  });

  test("only one password attempt: a second prompt gets no answer", async () => {
    const once = join(await mkdtemp(join(dir, "once-")), "answered");
    expect(await ask("(example-user@192.0.2.10) Password: ", { once })).toMatchObject(answered("Secret-1\n"));
    expect(await ask("example-user@192.0.2.10's password: ", { once })).toMatchObject(REFUSED);
  });
});

test("a login's copy of the helper is in a new folder of the OS's temporary folder, and only its owner can enter or run it", async () => {
  vi.stubEnv("TMPDIR", dir);
  const copy = await Effect.runPromise(
    Effect.flatMap(readAskpass, writeAskpassCopy).pipe(Effect.provide(NodeFileSystem.layer)),
  ).finally(() => vi.unstubAllEnvs());
  expect(copy.dir.startsWith(join(dir, "ssh-secrets-mcp-askpass-"))).toBe(true);
  expect(copy.file).toBe(join(copy.dir, "askpass.sh"));
  expect((await stat(copy.dir)).mode & 0o777).toBe(0o700);
  expect((await stat(copy.file)).mode & 0o777).toBe(0o700);
  expect(await readFile(copy.file)).toEqual(await readFile(ASKPASS_SCRIPT));
});
