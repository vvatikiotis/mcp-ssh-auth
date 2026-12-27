/** What passCommand checks and sets up before each read, beyond the scenarios of `features/credentials.feature`. */
import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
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

test("only this user can enter the private folder of gpg links, also after its mode was changed", async () => {
  await mkdir(options.gpgFolder, { mode: 0o755 });
  await Effect.runPromise(passCommand(options).pipe(Effect.provide(services)));
  expect((await stat(options.gpgFolder)).mode & 0o777).toBe(0o700);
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
