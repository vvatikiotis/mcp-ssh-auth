/**
 * The private gpg folder that passCommand sets up before each read: first on pass's fixed PATH, so it must hold only
 * the gpg and gpg2 links to the chosen gpg.
 */
import { chmod, mkdir, mkdtemp, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { passCommand } from "../src/credentials.ts";
import { runsAsRoot } from "./fixture.ts";

let dir: string;
let options: Parameters<typeof passCommand>[0];
const services = Layer.merge(NodeFileSystem.layer, NodeCrypto.layerSecureRandom);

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
    warn: () => {},
  };
  await mkdir(join(dir, "socket-subfolder"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const setUp = () => Effect.runPromise(passCommand(options).pipe(Effect.provide(services)));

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

/** The error passCommand fails with. */
const failure = () => Effect.runPromise(Effect.flip(passCommand(options)).pipe(Effect.provide(services)));

describe.skipIf(runsAsRoot)("a file that exists but cannot be read", () => {
  test("a ~/.gnupg/gpg-agent.conf that cannot be read fails at once, naming it and the error code", async () => {
    const conf = join(options.home, ".gnupg", "gpg-agent.conf");
    await mkdir(dirname(conf), { recursive: true });
    await writeFile(conf, "pinentry-program /opt/homebrew/bin/pinentry-mac\n", { mode: 0o000 });
    expect((await failure()).message).toBe(
      `Cannot read Credentials: ${conf} cannot be read (EACCES), so the MCP server cannot tell which pinentry gpg-agent uses. The Operator makes it readable by this OS user.`,
    );
  });

  test("a pinentry that exists but cannot be resolved fails at once, naming it and the error code", async () => {
    const conf = join(options.home, ".gnupg", "gpg-agent.conf");
    const pinentry = join(dir, "pinentry-loop");
    // A link to itself: resolving it loops.
    await symlink(pinentry, pinentry);
    await mkdir(dirname(conf), { recursive: true });
    await writeFile(conf, `pinentry-program ${pinentry}\n`);
    expect((await failure()).message).toBe(
      `Cannot read Credentials: the pinentry ${pinentry} (set in ${conf}) cannot be resolved (ELOOP), so the MCP server cannot tell whether it needs a terminal. The Operator fixes it, or sets pinentry-program to pinentry-mac in ${conf}.`,
    );
  });

  test("a pass in a search folder that cannot be checked fails, naming it and the error code; the search does not go on", async () => {
    const locked = join(dir, "locked");
    await mkdir(locked);
    await writeFile(join(locked, "pass"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await chmod(locked, 0o000);
    options = { ...options, searchFolders: [locked, join(dir, "bin")] };
    try {
      expect((await failure()).message).toBe(
        `Cannot read Credentials: ${join(locked, "pass")} cannot be checked (EACCES), so the search for pass stops there. The Operator makes it readable by this OS user, or sets pass_path in the config file.`,
      );
    } finally {
      await chmod(locked, 0o700);
    }
  });
});
