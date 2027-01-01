/**
 * The askpass helper as ssh runs it: the prompt as its argument, settings in its environment. A fake `pass`
 * records its arguments, and prints what the test gives it. The prompts it answers are in `features/connect.feature`.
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

/** A fake `pass` that records its arguments, then prints `output` (a printf format) and exits with `code`. */
const fakePass = async (output: string, code = 0) => {
  const folder = await mkdtemp(join(dir, "pass-"));
  const file = join(folder, "pass");
  await writeFile(
    file,
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${folder}/argv'\nprintf '${output}'\nexit ${code}\n`,
  );
  await chmod(file, 0o755);
  return { file, folder };
};

interface AskOptions {
  readonly pass?: string;
  readonly fail?: string;
}

const ask = async (options: AskOptions = {}) => {
  const pass = options.pass ?? (await fakePass("Secret-1\\nsecond line\\n")).file;
  const r = spawnSync("/bin/sh", [ASKPASS_SCRIPT, "Password: "], {
    env: {
      PATH: "/usr/bin:/bin",
      SOMETHING_ELSE: "from the harness",
      SSH_SECRETS_MCP_EXPECT: "example-user@192.0.2.10",
      SSH_SECRETS_MCP_PROXIED: "",
      SSH_SECRETS_MCP_ENTRY: "example-user/example-host-2/example-user",
      SSH_SECRETS_MCP_PASS: pass,
      SSH_SECRETS_MCP_PATH: "/opt/pass-folder:/usr/bin:/bin",
      SSH_SECRETS_MCP_HOME: "/home/operator",
      SSH_SECRETS_MCP_STORE: "/home/operator/store",
      SSH_SECRETS_MCP_TAG: TAG,
      SSH_SECRETS_MCP_ONCE: join(await mkdtemp(join(dir, "once-")), "answered"),
      ...(options.fail === undefined ? {} : { SSH_SECRETS_MCP_FAIL: options.fail }),
    },
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

const answered = (out: string) => ({ code: 0, out });
const REFUSED = { code: 1, out: "" };

describe("reading the entry", () => {
  test("one trailing \\r is removed from the first line", async () => {
    expect(await ask({ pass: (await fakePass("crlf-pw\\r\\r\\nnext\\r\\n")).file })).toMatchObject(
      answered("crlf-pw\r\n"),
    );
  });

  test("an entry with no newline at all is answered", async () => {
    expect(await ask({ pass: (await fakePass("only")).file })).toMatchObject(answered("only\n"));
  });

  test("reading is announced on stderr, with the tag, before and after", async () => {
    const { err } = await ask();
    expect(err).toBe(`ssh-secrets-mcp ${TAG} read-start\nssh-secrets-mcp ${TAG} read-end\n`);
  });

  test("pass failing sends nothing and reports an error naming the entry", async () => {
    const result = await ask({ pass: (await fakePass("partial\\n", 2)).file });
    expect(result).toMatchObject(REFUSED);
    expect(result.err).toContain(`ssh-secrets-mcp ${TAG} error pass could not read entry example-user/example-host-2/example-user (exit 2).\n`);
  });

  test("a failure set by the MCP server is reported instead of reading", async () => {
    const pass = await fakePass("Secret-1\\n");
    const result = await ask({ pass: pass.file, fail: "gpg-agent uses a terminal pinentry." });
    expect(result).toMatchObject(REFUSED);
    expect(result.err).toBe(`ssh-secrets-mcp ${TAG} error gpg-agent uses a terminal pinentry.\n`);
    await expect(readFile(join(pass.folder, "argv"))).rejects.toThrow();
  });
});

test("a login's copy of the helper is in a new folder of the OS's temporary folder, and only its owner can enter or run it", async () => {
  vi.stubEnv("TMPDIR", dir);
  const copy = await Effect.runPromise(
    Effect.flatMap(readAskpass, (bytes) => writeAskpassCopy(bytes, () => {})).pipe(Effect.provide(NodeFileSystem.layer)),
  ).finally(() => vi.unstubAllEnvs());
  expect(copy.dir.startsWith(join(dir, "ssh-secrets-mcp-askpass-"))).toBe(true);
  expect(copy.file).toBe(join(copy.dir, "askpass.sh"));
  expect((await stat(copy.dir)).mode & 0o777).toBe(0o700);
  expect((await stat(copy.file)).mode & 0o777).toBe(0o700);
  expect(await readFile(copy.file)).toEqual(await readFile(ASKPASS_SCRIPT));
});
