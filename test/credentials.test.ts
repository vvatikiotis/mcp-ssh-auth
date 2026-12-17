/**
 * The private gpg folder that passCommand sets up before each read: first on pass's fixed PATH, so it must hold only
 * the gpg and gpg2 links to the chosen gpg.
 */
import { mkdir, mkdtemp, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, test } from "vitest";
import { passCommand } from "../src/credentials.ts";

let dir: string;
let options: Parameters<typeof passCommand>[0];

beforeEach(async () => {
  dir = await mkdtemp("/tmp/ssh-mcp-test-");
  const bin = join(dir, "bin");
  await mkdir(bin);
  for (const name of ["pass", "gpg"]) await writeFile(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  options = {
    home: join(dir, "home"),
    passStore: join(dir, "home", ".password-store"),
    searchFolders: [bin],
    gpgFolder: join(dir, "socket-subfolder", "gpg"),
  };
  await mkdir(join(dir, "socket-subfolder"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const setUp = () => Effect.runPromise(passCommand(options).pipe(Effect.provide(NodeFileSystem.layer)));

test("the private folder holds only gpg and gpg2, both leading to the chosen gpg", async () => {
  await setUp();
  expect((await readdir(options.gpgFolder)).sort()).toEqual(["gpg", "gpg2"]);
  for (const name of ["gpg", "gpg2"]) expect(await readlink(join(options.gpgFolder, name))).toBe(join(dir, "bin", "gpg"));
});

test("anything else put in the private folder is gone before the next read, and changed links lead to the chosen gpg again", async () => {
  await setUp();
  // A program named after a tool that pass runs, a folder, and a gpg2 that leads elsewhere.
  await writeFile(join(options.gpgFolder, "getopt"), "#!/bin/sh\necho planted\n", { mode: 0o755 });
  await mkdir(join(options.gpgFolder, "sub"));
  await writeFile(join(options.gpgFolder, "sub", "head"), "#!/bin/sh\n", { mode: 0o755 });
  await rm(join(options.gpgFolder, "gpg2"));
  await symlink("/bin/sh", join(options.gpgFolder, "gpg2"));
  await setUp();
  expect((await readdir(options.gpgFolder)).sort()).toEqual(["gpg", "gpg2"]);
  for (const name of ["gpg", "gpg2"]) expect(await readlink(join(options.gpgFolder, name))).toBe(join(dir, "bin", "gpg"));
});

test("a link another read is making, under its random name, is left alone", async () => {
  await setUp();
  const inProgress = join(options.gpgFolder, ".gpg2-0123456789abcdef");
  await symlink(join(dir, "bin", "gpg"), inProgress);
  await setUp();
  expect((await readdir(options.gpgFolder)).sort()).toEqual([".gpg2-0123456789abcdef", "gpg", "gpg2"]);
});
