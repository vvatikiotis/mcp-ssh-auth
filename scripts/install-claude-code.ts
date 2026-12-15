/**
 * Installs the shipped Claude Code settings (harness/claude-code/settings.json) into the Operator's user-level
 * ~/.claude/settings.json, and prints the command that registers the MCP server. See harness/claude-code/README.md.
 *
 * Usage: node scripts/install-claude-code.ts
 *
 * Reads `pass_store`, `pass_path` and `gpg_path` from ~/.config/ssh-secrets-mcp/config.yaml: the `pass` store they
 * name is denied like ~/.password-store, and the folders of `pass` and `gpg` are made read-only like /opt/homebrew.
 * Run it again after changing those keys.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import {
  InstallError,
  isObject,
  type Json,
  type PassKeys,
  parseJsonFile,
  readIfExists,
  readPassKeys,
  stableNodePath,
  writeAtomically,
} from "./install-shared.ts";
import { controlDirPath } from "../src/control-dir.ts";

const repo = join(import.meta.dirname, "..");

/**
 * Adds `shipped` to `existing`: objects merge key by key, arrays keep the existing entries and gain the missing
 * shipped ones, and any other shipped value replaces the existing one.
 */
function merge(existing: Json | undefined, shipped: Json): Json {
  if (isObject(existing) && isObject(shipped)) {
    const out = { ...existing };
    for (const [key, value] of Object.entries(shipped)) out[key] = merge(existing[key], value);
    return out;
  }
  if (Array.isArray(existing) && Array.isArray(shipped)) {
    const seen = new Set(existing.map((v) => JSON.stringify(v)));
    return [...existing, ...shipped.filter((v) => !seen.has(JSON.stringify(v)))];
  }
  return shipped;
}

/**
 * The settings that `keys` and this user add to the shipped ones. Permission rules spell an absolute path with `//`.
 * The control socket folder holds the uid, so the sandbox gets it here (`/private/tmp` is where macOS's `/tmp` leads);
 * the shipped `Edit` rules cover it for every uid.
 */
function settingsFor(keys: PassKeys, uid: number): Json {
  const deny: string[] = [];
  const denyRead: string[] = [];
  const denyWrite: string[] = [controlDirPath(uid), `/private${controlDirPath(uid)}`];
  if (keys.pass_store) {
    denyRead.push(keys.pass_store);
    deny.push(`Read(/${keys.pass_store}/**)`, `Edit(/${keys.pass_store}/**)`);
  }
  for (const program of [keys.pass_path, keys.gpg_path]) {
    if (!program) continue;
    const folder = dirname(program);
    denyWrite.push(folder);
    deny.push(`Edit(/${folder}/**)`);
  }
  return { permissions: { deny }, sandbox: { filesystem: { denyRead, denyWrite } } };
}

/** A sandbox path as an absolute path: `~` is the home folder, and a relative path is relative to ~/.claude. */
function sandboxPath(path: string): string {
  const home = homedir();
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return isAbsolute(path) ? normalize(path) : join(home, ".claude", path);
}

const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/**
 * Throws if the merged settings undo what the shipped ones keep away from the harness's tools: an opened Unix
 * socket, or an allowRead that re-opens a denied read place (other than the shipped ~/.ssh/config).
 */
function check(file: string, settings: Json, shippedAllowRead: ReadonlyArray<string>) {
  const sandbox = isObject(settings) ? settings["sandbox"] : undefined;
  const network = isObject(sandbox) ? sandbox["network"] : undefined;
  const filesystem = isObject(sandbox) ? sandbox["filesystem"] : undefined;
  for (const key of ["allowUnixSockets", "allowAllUnixSockets"]) {
    if (isObject(network) && key in network) {
      throw new InstallError(`${file}: sandbox.network.${key} must be unset: it would let the harness's tools reach the MCP server's sockets. Remove it and run this again.`);
    }
  }
  const strings = (v: Json | undefined) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
  const denied = strings(isObject(filesystem) ? filesystem["denyRead"] : undefined).map(sandboxPath);
  for (const allowed of strings(isObject(filesystem) ? filesystem["allowRead"] : undefined)) {
    if (shippedAllowRead.includes(allowed)) continue;
    const place = denied.find((d) => overlaps(sandboxPath(allowed), d));
    if (place !== undefined) {
      throw new InstallError(`${file}: sandbox.filesystem.allowRead entry "${allowed}" re-opens ${place}, which must stay unreadable. Remove it and run this again.`);
    }
  }
}

/** The shipped sandbox settings that the Operator's settings may leave unset but never set otherwise. */
const sandboxLocks = [
  ["allowUnsandboxedCommands", false, "so that a Bash command can never run outside the sandbox"],
  ["failIfUnavailable", true, "so that Bash fails rather than running without the sandbox when it cannot start"],
] as const;

/** Throws if the Operator's settings set one of `sandboxLocks` otherwise: the merge would silently undo their choice. */
function checkExisting(file: string, existing: Json | undefined) {
  const sandbox = isObject(existing) ? existing["sandbox"] : undefined;
  if (!isObject(sandbox)) return;
  for (const [key, value, why] of sandboxLocks) {
    if (key in sandbox && sandbox[key] !== value) {
      throw new InstallError(`${file}: sandbox.${key} must be ${value}, ${why}. Change it and run this again.`);
    }
  }
}

function shippedAllowRead(shipped: Json): string[] {
  const sandbox = isObject(shipped) ? shipped["sandbox"] : undefined;
  const filesystem = isObject(sandbox) ? sandbox["filesystem"] : undefined;
  const allowRead = isObject(filesystem) ? filesystem["allowRead"] : undefined;
  return Array.isArray(allowRead) ? allowRead.filter((x) => typeof x === "string") : [];
}

async function main() {
  const shipped = JSON.parse(await readFile(join(repo, "harness", "claude-code", "settings.json"), "utf8")) as Json;
  const target = join(homedir(), ".claude", "settings.json");
  const current = await readIfExists(target);
  const keys = await readPassKeys(join(homedir(), ".config", "ssh-secrets-mcp", "config.yaml"));
  const existing = current === undefined ? undefined : parseJsonFile(target, current);
  checkExisting(target, existing);
  const uid = process.getuid?.();
  if (uid === undefined) throw new InstallError("ssh-secrets-mcp needs a POSIX system (macOS).");
  const merged = merge(merge(existing, shipped), settingsFor(keys, uid));
  check(target, merged, shippedAllowRead(shipped));
  await mkdir(dirname(target), { recursive: true });
  if (current !== undefined) await writeFile(`${target}.bak`, current);
  await writeAtomically(target, `${JSON.stringify(merged, null, 2)}\n`);
  console.log(`Installed the ssh-secrets-mcp settings in ${target}.`);
  console.log("Register the MCP server at user level (once):");
  console.log(`  claude mcp add --scope user ssh-secrets-mcp -- ${await stableNodePath(process.execPath)} ${join(repo, "src", "main.ts")}`);
}

try {
  await main();
} catch (e) {
  if (!(e instanceof InstallError)) throw e;
  console.error(`Nothing installed. ${e.message}`);
  process.exitCode = 1;
}
