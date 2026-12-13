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

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { parse } from "yaml";

const repo = join(import.meta.dirname, "..");

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const isObject = (v: Json | undefined): v is { [key: string]: Json } =>
  typeof v === "object" && v !== null && !Array.isArray(v);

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

class InstallError extends Error {}

/** The config keys that change the settings: absolute paths, or undefined when unset. */
interface PassKeys {
  readonly pass_store?: string;
  readonly pass_path?: string;
  readonly gpg_path?: string;
}

async function readPassKeys(file: string): Promise<PassKeys> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
  let raw: Record<string, unknown>;
  try {
    raw = (parse(text) ?? {}) as Record<string, unknown>;
  } catch {
    throw new InstallError(`${file}: not valid YAML. Fix the file and run this again.`);
  }
  const keys: Record<string, string> = {};
  for (const key of ["pass_store", "pass_path", "gpg_path"] as const) {
    const value = raw[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || !isAbsolute(value)) throw new InstallError(`${file}: ${key}: must be an absolute path`);
    keys[key] = normalize(value).replace(/(.)\/+$/, "$1");
  }
  return keys;
}

/** The settings that `keys` add to the shipped ones. Permission rules spell an absolute path with `//`. */
function settingsFor(keys: PassKeys): Json {
  const deny: string[] = [];
  const denyRead: string[] = [];
  const denyWrite: string[] = [];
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

/** The current settings file, or undefined when there is none. */
async function readSettings(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

function parseSettings(file: string, text: string): Json {
  try {
    return JSON.parse(text) as Json;
  } catch {
    throw new InstallError(`${file}: not valid JSON. Fix the file and run this again.`);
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
  const current = await readSettings(target);
  const keys = await readPassKeys(join(homedir(), ".config", "ssh-secrets-mcp", "config.yaml"));
  const merged = merge(merge(current === undefined ? undefined : parseSettings(target, current), shipped), settingsFor(keys));
  check(target, merged, shippedAllowRead(shipped));
  await mkdir(dirname(target), { recursive: true });
  if (current !== undefined) await writeFile(`${target}.bak`, current);
  const temp = `${target}.tmp-${process.pid}`;
  await writeFile(temp, `${JSON.stringify(merged, null, 2)}\n`);
  await rename(temp, target);
  console.log(`Installed the ssh-secrets-mcp settings in ${target}.`);
  console.log("Register the MCP server at user level (once):");
  console.log(`  claude mcp add --scope user ssh-secrets-mcp -- ${process.execPath} ${join(repo, "src", "main.ts")}`);
}

try {
  await main();
} catch (e) {
  if (!(e instanceof InstallError)) throw e;
  console.error(`Nothing installed. ${e.message}`);
  process.exitCode = 1;
}
