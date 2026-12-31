/** What passCommand checks and sets up before each read, beyond the scenarios of `features/credentials.feature`. */
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, expect, test } from "vitest";
import { passCommand } from "../src/credentials.ts";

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
