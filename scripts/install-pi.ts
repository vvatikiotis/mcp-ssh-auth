/**
 * Installs the shipped pi setup (harness/pi/) at user level: the approval extension in ~/.pi/agent/extensions/, and
 * the guardrails rules merged into ~/.pi/agent/extensions/guardrails.json. See harness/pi/README.md.
 *
 * Usage: node scripts/install-pi.ts
 *
 * Reads `pass_store`, `pass_path` and `gpg_path` from ~/.config/ssh-secrets-mcp/config.yaml: the `pass` store they
 * name gets no access like ~/.password-store, and the folders of `pass` and `gpg` are read-only like /opt/homebrew.
 * Run it again after changing those keys. With `PI_CODING_AGENT_DIR` set, it installs there instead, and makes that
 * folder's extensions/, settings.json and mcp.json read-only like ~/.pi/agent's.
 */

import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  InstallError,
  isObject,
  type Json,
  type JsonObject,
  type PassKeys,
  parseJsonFile,
  readIfExists,
  readPassKeys,
  stableNodePath,
  writeAtomically,
} from "./install-shared.ts";

const repo = join(import.meta.dirname, "..");
const shippedDir = join(repo, "harness", "pi");
const EXTENSION = "ssh-secrets-mcp-approvals.ts";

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

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Patterns for the file `path`, or with `folder` for the folder `path` and everything in it. guardrails tries a path
 * in its `~/` form and its absolute form, so a path under the home folder gets both.
 */
function pathPatterns(path: string, folder = true): Json[] {
  const home = homedir();
  const spellings = [path];
  if (path.startsWith(`${home}/`)) spellings.push(`~/${path.slice(home.length + 1)}`);
  return spellings.map((s) => ({ pattern: `^${escapeRegex(s)}${folder ? "(/|$)" : "$"}`, regex: true }));
}

/**
 * The shipped settings with the folders that `keys` name added to the pass store rule and the read-only rule, and,
 * when `PI_CODING_AGENT_DIR` moves pi's config folder away from ~/.pi/agent, its extensions folder, settings.json and
 * mcp.json added to the rule for pi's settings.
 */
function withLocalPaths(shipped: JsonObject, keys: PassKeys, piDir: string | undefined): JsonObject {
  const extra: Record<string, Json[]> = {
    [`${OURS}-pass-store`]: keys.pass_store ? pathPatterns(keys.pass_store) : [],
    [`${OURS}-read-only`]: [keys.pass_path, keys.gpg_path].flatMap((p) => (p ? pathPatterns(dirname(p)) : [])),
    [`${OURS}-pi-settings`]: piDir
      ? [
          ...pathPatterns(join(piDir, "extensions")),
          ...pathPatterns(join(piDir, "settings.json"), false),
          ...pathPatterns(join(piDir, "mcp.json"), false),
        ]
      : [],
  };
  const rules = arrayAt(objectAt(shipped, "policies"), "rules").map((rule) => {
    const id = isObject(rule) ? rule["id"] : undefined;
    if (!isObject(rule) || typeof id !== "string" || !extra[id]?.length) return rule;
    return { ...rule, patterns: [...arrayAt(rule, "patterns"), ...extra[id]] };
  });
  return { ...shipped, policies: { ...objectAt(shipped, "policies"), rules } };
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

/** pi's config folder: `PI_CODING_AGENT_DIR` if set, as pi and guardrails read it, else ~/.pi/agent. */
const agentDir = () => process.env["PI_CODING_AGENT_DIR"] || join(homedir(), ".pi", "agent");

async function main() {
  const extensions = join(agentDir(), "extensions");
  const keys = await readPassKeys(join(homedir(), ".config", "ssh-secrets-mcp", "config.yaml"));
  const raw = JSON.parse(await readFile(join(shippedDir, "guardrails.json"), "utf8")) as JsonObject;
  const shipped = withLocalPaths(raw, keys, process.env["PI_CODING_AGENT_DIR"]);
  const target = join(extensions, "guardrails.json");
  const current = await readIfExists(target);
  const merged = merge(current === undefined ? undefined : parseJsonFile(target, current), shipped);
  check(target, merged);
  await mkdir(extensions, { recursive: true });
  await copyFile(join(shippedDir, EXTENSION), join(extensions, EXTENSION));
  if (current !== undefined) await writeFile(`${target}.bak`, current);
  await writeAtomically(target, `${JSON.stringify(merged, null, 2)}\n`);
  console.log(`Installed the ssh-secrets-mcp approval extension and guardrails rules in ${extensions}.`);
  console.log("Install the guardrails package, if pi does not have it yet (once):");
  console.log("  pi install npm:@aliou/pi-guardrails");
  console.log("Register the MCP server at user level (once):");
  console.log(`  pi mcp add ssh-secrets-mcp -- ${await stableNodePath(process.execPath)} ${join(repo, "src", "main.ts")}`);
  console.log("Then restart pi, or run /reload in it.");
}

try {
  await main();
} catch (e) {
  if (!(e instanceof InstallError)) throw e;
  console.error(`Nothing installed. ${e.message}`);
  process.exitCode = 1;
}
