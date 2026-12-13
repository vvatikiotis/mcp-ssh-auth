import { chmod, mkdir, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { controlDirPath, makeControlDir } from "../src/control-dir.ts";

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "ssh-secrets-mcp-test-"));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const modeOf = async (path: string) => (await stat(path)).mode & 0o777;

describe("control socket folder", () => {
  test("is /tmp/ssh-secrets-mcp-<uid>", () => {
    expect(controlDirPath(501)).toBe("/tmp/ssh-secrets-mcp-501");
  });

  test("is created with mode 0700", async () => {
    const path = join(base, "control");
    const oldUmask = process.umask(0o000);
    try {
      await Effect.runPromise(makeControlDir(path));
    } finally {
      process.umask(oldUmask);
    }
    expect(await modeOf(path)).toBe(0o700);
  });

  test("an existing folder of ours with a wider mode is set to 0700", async () => {
    const path = join(base, "control");
    await mkdir(path);
    await chmod(path, 0o755);
    await Effect.runPromise(makeControlDir(path));
    expect(await modeOf(path)).toBe(0o700);
  });

  test("a symlink in its place is refused", async () => {
    const path = join(base, "control");
    await mkdir(join(base, "elsewhere"));
    await symlink(join(base, "elsewhere"), path);
    const error = await Effect.runPromise(Effect.flip(makeControlDir(path)));
    expect(error.message).toBe(`Control socket folder ${path} is not a folder owned by this user; not using it.`);
  });

  test("socket names change each time the MCP server starts", async () => {
    const path = join(base, "control");
    const first = await Effect.runPromise(makeControlDir(path));
    const second = await Effect.runPromise(makeControlDir(path));
    const names = new Set([first.socketPath(), first.socketPath(), second.socketPath(), second.socketPath()]);
    expect(names.size).toBe(4);
  });

  test("socket paths fit the 104-byte macOS limit, with /private and ssh's temporary suffix", async () => {
    const dir = await Effect.runPromise(makeControlDir(join(base, "control")));
    const longestUid = controlDirPath(4294967295);
    const name = dir.socketPath().slice(join(base, "control").length);
    // ssh first binds `<ControlPath>.<16 random characters>`, then renames it; sun_path holds 103 bytes and a NUL.
    const worst = `/private${longestUid}${name}.XXXXXXXXXXXXXXXX`;
    expect(Buffer.byteLength(worst)).toBeLessThanOrEqual(103);
  });
});
