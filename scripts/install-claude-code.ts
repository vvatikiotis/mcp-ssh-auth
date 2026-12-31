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
import { isAbsolute, join, normalize } from "node:path";
import {
  InstallError,
  isObject,
  type Json,
  type JsonObject,
  objectAt,
  type PassKeys,
  parseJsonFile,
  readPassKeys,
  readSettings,
  readShippedObject,
  realPlace,
  replaceSettings,
  shellWord,
  stableNodePath,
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

const comparable = (path: string) => path.replace(/^\/System\/Volumes\/Data(?=\/)/, "").toLowerCase();

const asFolder = (path: string) => path.replace(/\/*$/, "/");

const spellingsOf = async (path: string) => [path, await realPlace(path)].map(comparable);

async function reOpens(allowed: string, denied: string): Promise<boolean> {
  const beforeGlob = /^[^*?[]*/.exec(allowed)?.[0] ?? "";
  const isPartOfName = beforeGlob !== allowed && !beforeGlob.endsWith("/");
  const deniedFolders = (await spellingsOf(denied)).map(asFolder);
  const allowedStarts = (await spellingsOf(sandboxPath(beforeGlob))).map((path) => (isPartOfName ? path : asFolder(path)));
  return allowedStarts.some((start) => deniedFolders.some((folder) => folder.startsWith(start) || start.startsWith(folder)));
}

const denyReadOf = (settings: Json): string[] => {
  const denyRead = objectAt(objectAt(settings, "sandbox"), "filesystem")["denyRead"];
  return Array.isArray(denyRead) ? denyRead.filter((entry) => typeof entry === "string") : [];
};

async function checkAllowRead(file: string, allowRead: Json | undefined, denyRead: ReadonlyArray<string>) {
  if (allowRead === undefined) return;
  if (!Array.isArray(allowRead) || !allowRead.every((entry) => typeof entry === "string")) {
    throw new InstallError(`${file}: sandbox.filesystem.allowRead must be a list of paths. Change it and run this again.`);
  }
  for (const allowed of allowRead) {
    for (const place of denyRead.map(sandboxPath)) {
      if (!(await reOpens(allowed, place))) continue;
      throw new InstallError(`${file}: sandbox.filesystem.allowRead entry "${allowed}" re-opens ${place}, which must stay unreadable. Remove it and run this again.`);
    }
  }
}

/** The `sandbox.network` settings that must be unset, with what each would let happen. */
const networkOpenings = [
  ["allowUnixSockets", "the harness's tools reach the MCP server's sockets"],
  ["allowAllUnixSockets", "the harness's tools reach the MCP server's sockets"],
  ["allowMachLookup", "a sandboxed command use services outside the sandbox"],
] as const;

/**
 * Throws if the merged settings undo what the shipped ones keep away from the harness's tools: an opened Unix
 * socket or service, file rules that are switched off, or an allowRead that re-opens a place of `shippedDenyRead`. That
 * is the place itself, a folder above it or a path in it, in any letter case, through a link, or by a glob whose text
 * before its first `*`, `?` or `[` can lead there.
 */
async function check(file: string, settings: Json, shippedDenyRead: ReadonlyArray<string>) {
  const sandbox = objectAt(settings, "sandbox");
  const network = objectAt(sandbox, "network");
  const { disabled = false, allowRead } = objectAt(sandbox, "filesystem");
  for (const [key, effect] of networkOpenings) {
    if (key in network) {
      throw new InstallError(`${file}: sandbox.network.${key} must be unset: it would let ${effect}. Remove it and run this again.`);
    }
  }
  if (disabled !== false) {
    throw new InstallError(`${file}: sandbox.filesystem.disabled must be false, so that the sandbox's file rules apply. Change it and run this again.`);
  }
  await checkAllowRead(file, allowRead, shippedDenyRead);
}

/** The shipped sandbox settings that the Operator's settings may leave unset but never set otherwise. */
const sandboxLocks = [
  ["allowUnsandboxedCommands", false, "so that the agent cannot ask to run a Bash command outside the sandbox"],
  ["failIfUnavailable", true, "so that Bash fails rather than running without the sandbox when it cannot start"],
  ["allowAppleEvents", false, "so that a sandboxed command cannot control programs outside the sandbox"],
] as const;

/**
 * Throws if the Operator's settings set one of `sandboxLocks` otherwise (the merge would silently undo their choice),
 * or have entries in `sandbox.excludedCommands`, whose commands Claude Code runs outside the sandbox.
 */
function checkExisting(file: string, existing: JsonObject | undefined) {
  const sandbox = existing?.["sandbox"];
  if (!isObject(sandbox)) return;
  for (const [key, value, why] of sandboxLocks) {
    if (key in sandbox && sandbox[key] !== value) {
      throw new InstallError(`${file}: sandbox.${key} must be ${value}, ${why}. Change it and run this again.`);
    }
  }
  const excluded = sandbox["excludedCommands"];
  if (excluded !== undefined && !(Array.isArray(excluded) && excluded.length === 0)) {
    throw new InstallError(
      `${file}: sandbox.excludedCommands must be empty: Claude Code runs the commands in it outside the sandbox. Remove its entries and run this again.`,
    );
  }
}

async function main() {
  const shipped = await readShippedObject(repo, join("harness", "claude-code", "settings.json"));
  const target = join(homedir(), ".claude", "settings.json");
  const settings = await readSettings(target);
  const keys = await readPassKeys(join(homedir(), ".config", "ssh-secrets-mcp", "config.yaml"));
  const existing = settings.existing && parseJsonFile(target, settings.existing.text);
  checkExisting(target, existing);
  const uid = process.getuid?.();
  if (uid === undefined) throw new InstallError("ssh-secrets-mcp needs a POSIX system (macOS).");
  const added = merge(shipped, settingsFor(keys, uid));
  const merged = merge(existing, added);
  await check(target, merged, denyReadOf(added));
  await replaceSettings(settings, `${JSON.stringify(merged, null, 2)}\n`);
  console.log(`Installed the ssh-secrets-mcp settings in ${target}.`);
  console.log("Register the MCP server at user level (once):");
  console.log(`  claude mcp add --scope user ssh-secrets-mcp -- ${shellWord(await stableNodePath(process.execPath))} ${shellWord(join(repo, "src", "main.ts"))}`);
}

try {
  await main();
} catch (e) {
  if (!(e instanceof InstallError)) throw e;
  console.error(`Nothing installed. ${e.message}`);
  process.exitCode = 1;
}
