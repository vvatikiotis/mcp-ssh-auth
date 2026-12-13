/**
 * Installs the shipped pi setup (harness/pi/) at user level: the approval extension in ~/.pi/agent/extensions/, and
 * the guardrails rules merged into ~/.pi/agent/extensions/guardrails.json. See harness/pi/README.md.
 *
 * Usage: node scripts/install-pi.ts
 *
 * Reads `pass_store`, `pass_path` and `gpg_path` from ~/.config/ssh-secrets-mcp/config.yaml: the `pass` store they
 * name gets no access like ~/.password-store, and the folders of `pass` and `gpg` are read-only like /opt/homebrew.
 * Run it again after changing those keys.
 */

import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { parse } from "yaml";

const repo = join(import.meta.dirname, "..");
const shippedDir = join(repo, "harness", "pi");
const EXTENSION = "ssh-secrets-mcp-approvals.ts";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const isObject = (v: Json | undefined): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
const objectAt = (v: Json | undefined, key: string): JsonObject => {
  const child = isObject(v) ? v[key] : undefined;
  return isObject(child) ? child : {};
};
const arrayAt = (v: Json | undefined, key: string): Json[] => {
  const child = isObject(v) ? v[key] : undefined;
  return Array.isArray(child) ? child : [];
};

/** Shipped rules have ids, and shipped auto-deny patterns descriptions, that start with this. */
const OURS = "ssh-secrets-mcp";
const ours = (entry: Json, key: "id" | "description") => {
  const value = isObject(entry) ? entry[key] : undefined;
  return typeof value === "string" && value.startsWith(OURS);
};

/**
 * Adds the shipped guardrails settings to `existing`: the shipped rules and auto-deny patterns replace any earlier
 * copy of them (an earlier install), the Operator's own stay, and the shipped `enabled` and `features` switches win.
 */
function merge(existing: Json | undefined, shipped: JsonObject): JsonObject {
  const base = isObject(existing) ? existing : {};
  return {
    ...base,
    enabled: shipped["enabled"] ?? true,
    features: { ...objectAt(base, "features"), ...objectAt(shipped, "features") },
    policies: {
      ...objectAt(base, "policies"),
      rules: [...arrayAt(objectAt(base, "policies"), "rules").filter((r) => !ours(r, "id")), ...arrayAt(objectAt(shipped, "policies"), "rules")],
    },
    permissionGate: {
      ...objectAt(base, "permissionGate"),
      autoDenyPatterns: [
        ...arrayAt(objectAt(base, "permissionGate"), "autoDenyPatterns").filter((p) => !ours(p, "description")),
        ...arrayAt(objectAt(shipped, "permissionGate"), "autoDenyPatterns"),
      ],
    },
  };
}

class InstallError extends Error {}

/** The config keys that change the rules: absolute paths, or undefined when unset. */
interface PassKeys {
  readonly pass_store?: string;
  readonly pass_path?: string;
  readonly gpg_path?: string;
}

async function readPassKeys(file: string): Promise<PassKeys> {
  const text = await readIfExists(file);
  if (text === undefined) return {};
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

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Patterns for the folder `folder` and everything in it. guardrails tries a path in its `~/` form and its absolute
 * form, so a folder under the home folder gets both.
 */
function folderPatterns(folder: string): Json[] {
  const home = homedir();
  const spellings = [folder];
  if (folder.startsWith(`${home}/`)) spellings.push(`~/${folder.slice(home.length + 1)}`);
  return spellings.map((s) => ({ pattern: `^${escapeRegex(s)}(/|$)`, regex: true }));
}

/** The shipped settings with the folders that `keys` name added to the pass store rule and the read-only rule. */
function withPassKeys(shipped: JsonObject, keys: PassKeys): JsonObject {
  const extra: Record<string, Json[]> = {
    [`${OURS}-pass-store`]: keys.pass_store ? folderPatterns(keys.pass_store) : [],
    [`${OURS}-read-only`]: [keys.pass_path, keys.gpg_path].flatMap((p) => (p ? folderPatterns(dirname(p)) : [])),
  };
  const rules = arrayAt(objectAt(shipped, "policies"), "rules").map((rule) => {
    const id = isObject(rule) ? rule["id"] : undefined;
    if (!isObject(rule) || typeof id !== "string" || !extra[id]?.length) return rule;
    return { ...rule, patterns: [...arrayAt(rule, "patterns"), ...extra[id]] };
  });
  return { ...shipped, policies: { ...objectAt(shipped, "policies"), rules } };
}

/** The file's text, or undefined when there is none. */
async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

function parseGuardrails(file: string, text: string): Json {
  try {
    return JSON.parse(text) as Json;
  } catch {
    throw new InstallError(`${file}: not valid JSON. Fix the file and run this again.`);
  }
}

/**
 * Throws if the merged settings undo the auto-deny patterns: guardrails lets a command that matches an allowed
 * pattern through before it looks at them, and a pattern is a substring by default, so `git` would let
 * `git status; pass show x` run.
 */
function check(file: string, settings: JsonObject) {
  if (arrayAt(objectAt(settings, "permissionGate"), "allowedPatterns").length > 0) {
    throw new InstallError(
      `${file}: permissionGate.allowedPatterns must be empty: a command that matches one skips the auto-deny patterns that refuse running pass, decrypting with gpg and naming the control socket folder. Remove them and run this again.`,
    );
  }
}

/** Writes `text` to `file` through a temp file, so a crash never leaves half a file. */
async function writeAtomically(file: string, text: string) {
  const temp = `${file}.tmp-${process.pid}`;
  await writeFile(temp, text);
  await rename(temp, file);
}

/** pi's config folder: `PI_CODING_AGENT_DIR` if set, as pi and guardrails read it, else ~/.pi/agent. */
const agentDir = () => process.env["PI_CODING_AGENT_DIR"] || join(homedir(), ".pi", "agent");

async function main() {
  const extensions = join(agentDir(), "extensions");
  const keys = await readPassKeys(join(homedir(), ".config", "ssh-secrets-mcp", "config.yaml"));
  const shipped = withPassKeys(JSON.parse(await readFile(join(shippedDir, "guardrails.json"), "utf8")) as JsonObject, keys);
  const target = join(extensions, "guardrails.json");
  const current = await readIfExists(target);
  const merged = merge(current === undefined ? undefined : parseGuardrails(target, current), shipped);
  check(target, merged);
  await mkdir(extensions, { recursive: true });
  await copyFile(join(shippedDir, EXTENSION), join(extensions, EXTENSION));
  if (current !== undefined) await writeFile(`${target}.bak`, current);
  await writeAtomically(target, `${JSON.stringify(merged, null, 2)}\n`);
  console.log(`Installed the ssh-secrets-mcp approval extension and guardrails rules in ${extensions}.`);
  console.log("Install the guardrails package, if pi does not have it yet (once):");
  console.log("  pi install npm:@aliou/pi-guardrails");
  console.log("Register the MCP server at user level (once):");
  console.log(`  pi mcp add ssh-secrets-mcp -- ${process.execPath} ${join(repo, "src", "main.ts")}`);
  console.log("Then restart pi, or run /reload in it.");
}

try {
  await main();
} catch (e) {
  if (!(e instanceof InstallError)) throw e;
  console.error(`Nothing installed. ${e.message}`);
  process.exitCode = 1;
}
