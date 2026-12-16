/** What both harness installers share: JSON values, refusals, reading the config file's `pass` keys, safe writes. */
import { readFile, realpath, rename, writeFile } from "node:fs/promises";
import { normalize } from "node:path";
import { parse } from "yaml";
import { checkPassKeyPaths, unknownConfigKey } from "../src/config.ts";
import { errorCode } from "../src/files.ts";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export const isObject = (v: Json | undefined): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);

/** The installer refuses: nothing is installed, and the Operator gets `message`. */
export class InstallError extends Error {}

/** The file's text, or undefined when there is none; refuses a file that exists but cannot be read. */
export async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (e) {
    const code = errorCode(e);
    if (code === "ENOENT") return undefined;
    const fix = code === "EACCES" || code === "EPERM" ? "Make it readable by this OS user" : "Fix that";
    throw new InstallError(`${file}: cannot be read (${code ?? "no error code"}). ${fix} and run this again.`, { cause: e });
  }
}

/** The JSON in `file`'s text; refuses when it is not valid JSON. */
export function parseJsonFile(file: string, text: string): Json {
  try {
    return JSON.parse(text) as Json;
  } catch {
    throw new InstallError(`${file}: not valid JSON. Fix the file and run this again.`);
  }
}

/** The config keys that change the harness settings: absolute paths, or undefined when unset. */
export interface PassKeys {
  readonly pass_store?: string;
  readonly pass_path?: string;
  readonly gpg_path?: string;
}

/**
 * The `pass_store`, `pass_path` and `gpg_path` of the config file, normalised, without a trailing `/`; none when the
 * file is missing. Refuses a file that is not valid YAML, a key the MCP server does not know (at the top level or in a
 * Host entry), or a key that is not an absolute path, as the MCP server would.
 */
export async function readPassKeys(file: string): Promise<PassKeys> {
  const text = await readIfExists(file);
  if (text === undefined) return {};
  let raw: unknown;
  try {
    raw = parse(text) ?? {};
  } catch (e) {
    const why = (e instanceof Error ? e.message : String(e)).split("\n")[0]?.replace(/:$/, "") ?? "";
    throw new InstallError(`${file}: not valid YAML: ${why}. Fix the file and run this again.`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const unknown = unknownConfigKey(raw as Record<string, unknown>);
  if (unknown !== undefined) throw new InstallError(`${file}: ${unknown}: unknown field. Fix the file and run this again.`);
  const checked = checkPassKeyPaths(raw as Record<string, unknown>);
  if ("problem" in checked) throw new InstallError(`${file}: ${checked.problem}`);
  return Object.fromEntries(Object.entries(checked).map(([key, value]) => [key, normalize(value).replace(/(.)\/+$/, "$1")]));
}

/** Writes `text` to `file` through a temp file, so a crash never leaves half a file. */
export async function writeAtomically(file: string, text: string) {
  const temp = `${file}.tmp-${process.pid}`;
  await writeFile(temp, text);
  await rename(temp, file);
}

/**
 * The node to put in the registration command: `execPath`, unless it is a versioned Homebrew path
 * (`<prefix>/Cellar/<formula>/<version>/bin/node`), which the next `brew upgrade` deletes. Then the first of
 * `<prefix>/bin/node` and `<prefix>/opt/<formula>/bin/node` (a keg-only formula such as `node@22` has only the latter)
 * that leads to the same file, so the command keeps working across upgrades and still runs the node the installer ran.
 */
export async function stableNodePath(execPath: string): Promise<string> {
  const cellar = /^(.+)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(execPath);
  if (!cellar) return execPath;
  const [, prefix, formula] = cellar;
  const real = await realpath(execPath).catch(() => execPath);
  for (const candidate of [`${prefix}/bin/node`, `${prefix}/opt/${formula}/bin/node`]) {
    if ((await realpath(candidate).catch(() => undefined)) === real) return candidate;
  }
  return execPath;
}
