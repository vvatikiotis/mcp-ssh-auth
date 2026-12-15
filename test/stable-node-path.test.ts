/** The node path the installers print in the registration command: it must survive `brew upgrade node`. */
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { stableNodePath } from "../scripts/install-shared.ts";

let prefix: string;

beforeEach(async () => {
  // realpath: on macOS /tmp is reached through a symlink, which would hide what is being tested.
  prefix = await realpath(await mkdtemp("/tmp/ssh-mcp-test-"));
});

afterEach(async () => {
  await rm(prefix, { recursive: true, force: true });
});

/** A Homebrew-style install of `formula` `version` under `prefix`: the versioned node, and the opt link to its keg. */
async function keg(formula: string, version: string) {
  const bin = join(prefix, "Cellar", formula, version, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "node"), "", { mode: 0o755 });
  await mkdir(join(prefix, "opt"), { recursive: true });
  await symlink(join("..", "Cellar", formula, version), join(prefix, "opt", formula));
  return join(bin, "node");
}

const linkBin = async (target: string) => {
  await mkdir(join(prefix, "bin"), { recursive: true });
  await symlink(target, join(prefix, "bin", "node"));
};

test("a versioned Homebrew node becomes <prefix>/bin/node when that leads to it", async () => {
  const node = await keg("node", "26.15.0");
  await linkBin(join("..", "Cellar", "node", "26.15.0", "bin", "node"));
  expect(await stableNodePath(node)).toBe(join(prefix, "bin", "node"));
});

test("a keg-only node, with no <prefix>/bin/node, becomes <prefix>/opt/<formula>/bin/node", async () => {
  const node = await keg("node@22", "22.18.0");
  expect(await stableNodePath(node)).toBe(join(prefix, "opt", "node@22", "bin", "node"));
});

test("when <prefix>/bin/node is another node, the opt path of the node that ran is used", async () => {
  const node = await keg("node@22", "22.18.0");
  await linkBin(await keg("node", "26.15.0"));
  expect(await stableNodePath(node)).toBe(join(prefix, "opt", "node@22", "bin", "node"));
});

test("when no stable path leads to it, the versioned path is kept", async () => {
  const bin = join(prefix, "Cellar", "node", "26.15.0", "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "node"), "", { mode: 0o755 });
  expect(await stableNodePath(join(bin, "node"))).toBe(join(bin, "node"));
});

test("a node outside a Cellar folder is printed as it is", async () => {
  expect(await stableNodePath("/usr/local/bin/node")).toBe("/usr/local/bin/node");
  const nvm = "/Users/op/.nvm/versions/node/v22.18.0/bin/node";
  expect(await stableNodePath(nvm)).toBe(nvm);
});
