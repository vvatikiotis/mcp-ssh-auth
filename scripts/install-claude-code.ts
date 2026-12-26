/**
 * Installs the shipped Claude Code settings (harness/claude-code/settings.json) into the Operator's user-level
 * ~/.claude/settings.json, and prints the command that registers the MCP server. See harness/claude-code/README.md.
 *
 * Usage: node scripts/install-claude-code.ts
 *
 * Reads `pass_store` from ~/.config/ssh-secrets-mcp/config.yaml: the `pass` store it names is denied like
 * ~/.password-store. Run it again after changing that key.
 */

import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import {
  backUp,
  createFolder,
  InstallError,
  isObject,
  type Json,
  type PassKeys,
  parseJsonFile,
  readIfExists,
  readPassKeys,
  readShippedObject,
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
 * socket, or an allowRead that re-opens a denied read place.
 */
function check(file: string, settings: Json) {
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
    const place = denied.find((d) => overlaps(sandboxPath(allowed), d));
    if (place !== undefined) {
      throw new InstallError(`${file}: sandbox.filesystem.allowRead entry "${allowed}" re-opens ${place}, which must stay unreadable. Remove it and run this again.`);
    }
  }
}

/** The shipped sandbox settings that the Operator's settings may leave unset but never set otherwise. */
const sandboxLocks = [
  ["allowUnsandboxedCommands", false, "so that the agent cannot ask to run a Bash command outside the sandbox"],
  ["failIfUnavailable", true, "so that Bash fails rather than running without the sandbox when it cannot start"],
] as const;

/**
 * Throws if the Operator's settings set one of `sandboxLocks` otherwise (the merge would silently undo their choice),
 * or have entries in `sandbox.excludedCommands`, whose commands Claude Code runs outside the sandbox.
 */
function checkExisting(file: string, existing: Json | undefined) {
  const sandbox = isObject(existing) ? existing["sandbox"] : undefined;
  if (!isObject(sandbox)) return;
  for (const [key, value, why] of sandboxLocks) {
    if (key in sandbox && sandbox[key] !== value) {
      throw new InstallError(`${file}: sandbox.${key} must be ${value}, ${why}. Change it and run this again.`);
    }
  }
  const excluded = sandbox["excludedCommands"];
  if (Array.isArray(excluded) && excluded.length > 0) {
    throw new InstallError(
      `${file}: sandbox.excludedCommands must be empty: Claude Code runs the commands in it outside the sandbox. Remove its entries and run this again.`,
    );
  }
}

async function main() {
  const shipped = await readShippedObject(repo, join("harness", "claude-code", "settings.json"));
  const target = join(homedir(), ".claude", "settings.json");
  const current = await readIfExists(target);
  const keys = await readPassKeys(join(homedir(), ".config", "ssh-secrets-mcp", "config.yaml"));
  const existing = current === undefined ? undefined : parseJsonFile(target, current);
  checkExisting(target, existing);
  const uid = process.getuid?.();
  if (uid === undefined) throw new InstallError("ssh-secrets-mcp needs a POSIX system (macOS).");
  const merged = merge(merge(existing, shipped), settingsFor(keys, uid));
  check(target, merged);
  await createFolder(dirname(target));
  await backUp(target, current);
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
