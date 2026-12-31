/** What both harness installers share: JSON values, refusals, reading the config file's `pass` keys, safe writes. */
import { chmod, mkdir, open, readFile, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { parse } from "yaml";
import { checkPassKeyPaths, unknownConfigKey } from "../src/config.ts";
import { errorCode } from "../src/files.ts";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export const isObject = (v: Json | undefined): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);

/** The object at `key` of `v`; empty when there is none. */
export const objectAt = (v: Json | undefined, key: string): JsonObject => {
  const child = isObject(v) ? v[key] : undefined;
  return isObject(child) ? child : {};
};

/** The installer refuses: nothing is installed, and the Operator gets `message`. */
export class InstallError extends Error {}

/** The file's text, or undefined when there is none; refuses a file that exists but cannot be read. */
export async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (e) {
    if (errorCode(e) === "ENOENT") return undefined;
    throw refusal(file, "read", e);
  }
}

/** The refusal for a file step that failed on `path`, naming the error code and what the Operator can do about it. */
function refusal(path: string, step: "read" | "created" | "written", e: unknown): InstallError {
  const code = errorCode(e);
  const denied = code === "EACCES" || code === "EPERM";
  const fix = !denied ? "Fix that" : step === "read" ? "Make it readable by this OS user" : "Make its folder writable by this OS user";
  return new InstallError(`${path}: cannot be ${step} (${code ?? "no error code"}). ${fix} and run this again.`, { cause: e });
}

/** Creates the folder `dir` and any missing parents; refuses when it cannot. */
async function createFolder(dir: string) {
  await mkdir(dir, { recursive: true }).catch((e: unknown) => {
    throw refusal(dir, "created", e);
  });
}

/** A settings file of the Operator, which an installer adds to. */
export interface SettingsFile {
  /** The file to write: the settings file, or the file it leads to when it is a link. */
  readonly path: string;
  /** Undefined when there is none. */
  readonly existing: { readonly text: string; readonly mode: number } | undefined;
}

/** The settings file `file`, with its text and permission bits (`mode & 0o777`); refuses one that exists but cannot be read. */
export async function readSettings(file: string): Promise<SettingsFile> {
  const text = await readIfExists(file);
  const target = await readlink(file).catch(() => undefined);
  const path = target === undefined ? file : await realPlace(isAbsolute(target) ? target : join(await realPlace(dirname(file)), target));
  return { path, existing: text === undefined ? undefined : { text, mode: (await stat(file)).mode & 0o777 } };
}

/**
 * Writes `text` to the settings file, after its earlier text to `<path>.bak` when there was one; both get the
 * permission bits that it had. Creates its folder. Refuses when it cannot.
 */
export async function replaceSettings({ path, existing }: SettingsFile, text: string) {
  await createFolder(dirname(path));
  if (existing !== undefined) {
    try {
      await writeFile(`${path}.bak`, existing.text, { mode: existing.mode });
      await chmod(`${path}.bak`, existing.mode);
    } catch (e) {
      throw refusal(`${path}.bak`, "written", e);
    }
  }
  await writeAtomically(path, text, existing?.mode);
}

/** The JSON in `text`, or undefined when it is not valid JSON. */
function parseJson(text: string): Json | undefined {
  try {
    return JSON.parse(text) as Json;
  } catch {
    return undefined;
  }
}

/** The JSON object in `file`'s text; refuses when it is not valid JSON or not an object. */
export function parseJsonFile(file: string, text: string): JsonObject {
  const json = parseJson(text);
  if (json === undefined) throw new InstallError(`${file}: not valid JSON. Fix the file and run this again.`);
  if (!isObject(json)) throw new InstallError(`${file}: not a JSON object. Fix the file and run this again.`);
  return json;
}

/** `path` as one word of a shell command: in single quotes when it holds a character that a shell can read otherwise. */
export const shellWord = (path: string): string => (/^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);

/** Where `path` really is, with the links followed in the part of it that exists. */
export async function realPlace(path: string): Promise<string> {
  const real = await realpath(path).catch(() => undefined);
  if (real !== undefined || path === dirname(path)) return real ?? path;
  return join(await realPlace(dirname(path)), basename(path));
}

/** The refusal for `file`, at `repo`/`file` a file this repository ships: names `problem` and how to restore the file. */
function shippedRefusal(repo: string, file: string, problem: string, cause: unknown): InstallError {
  return new InstallError(
    `${join(repo, file)}: ${problem}. This repository ships that file, so this checkout is incomplete or changed. ` +
      `Restore it with "git -C ${shellWord(repo)} checkout -- ${file}" ("git -C ${shellWord(repo)} status" shows what else changed) and run this again.`,
    { cause },
  );
}

/** A file this repository ships, as read: its text and its permission bits (`mode & 0o777`). */
export interface ShippedFile {
  readonly text: string;
  readonly mode: number;
}

/**
 * The text and permission bits of `file`, a path relative to `repo` of a file this repository ships, both from one
 * open of it; refuses when it cannot be read.
 */
export async function readShipped(repo: string, file: string): Promise<ShippedFile> {
  try {
    const handle = await open(join(repo, file));
    try {
      const { mode } = await handle.stat();
      return { text: await handle.readFile("utf8"), mode: mode & 0o777 };
    } finally {
      await handle.close();
    }
  } catch (e) {
    throw shippedRefusal(repo, file, `cannot be read (${errorCode(e) ?? "no error code"})`, e);
  }
}

/** The JSON object in `file`, a shipped file (see `readShipped`); refuses when it cannot be read or is not one. */
export async function readShippedObject(repo: string, file: string): Promise<JsonObject> {
  const json = parseJson((await readShipped(repo, file)).text);
  if (json === undefined) throw shippedRefusal(repo, file, "not valid JSON", undefined);
  if (!isObject(json)) throw shippedRefusal(repo, file, "not a JSON object", undefined);
  return json;
}

/** The config keys that change the harness settings: absolute paths, or undefined when unset. */
export interface PassKeys {
  readonly pass_store?: string;
  readonly pass_path?: string;
  readonly gpg_path?: string;
}

const isMapping = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The `pass_store`, `pass_path` and `gpg_path` of the config file, normalised, without a trailing `/`; none when the
 * file is missing or empty. Refuses a file that is not valid YAML or not a mapping, a key the MCP server does not know
 * (at the top level or in a Host entry), or a key that is not an absolute path, as the MCP server would.
 */
export async function readPassKeys(file: string): Promise<PassKeys> {
  const text = await readIfExists(file);
  if (text === undefined) return {};
  let raw: unknown;
  try {
    raw = parse(text) ?? {};
  } catch (e) {
    const why = (e instanceof Error ? e.message : String(e)).split("\n")[0]?.replace(/:$/, "") ?? "";
    throw new InstallError(`${file}: not valid YAML: ${why}. Fix the file and run this again.`, { cause: e });
  }
  if (!isMapping(raw)) throw new InstallError(`${file}: the file must be a YAML mapping. Fix the file and run this again.`);
  const unknown = unknownConfigKey(raw);
  if (unknown !== undefined) throw new InstallError(`${file}: ${unknown}: unknown field. Fix the file and run this again.`);
  const checked = checkPassKeyPaths(raw);
  if ("problem" in checked) throw new InstallError(`${file}: ${checked.problem}`);
  return Object.fromEntries(Object.entries(checked).map(([key, value]) => [key, normalize(value).replace(/(.)\/+$/, "$1")]));
}

/**
 * Replaces `file` with what `fill` writes to a temp file beside it, so a crash never leaves half a file. When a step
 * fails, removes the temp file and refuses: `file` is as it was.
 */
async function replaceAtomically(file: string, fill: (temp: string) => Promise<void>) {
  const temp = `${file}.tmp-${process.pid}`;
  try {
    await fill(temp);
    await rename(temp, file);
  } catch (e) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw refusal(file, "written", e);
  }
}

/**
 * Writes `text` to `file` atomically (see `replaceAtomically`). With `mode`, `file` gets those permission bits,
 * whatever the umask; when it is undefined, the umask sets them.
 */
export const writeAtomically = (file: string, text: string, mode: number | undefined) =>
  replaceAtomically(file, async (temp) => {
    await writeFile(temp, text, mode === undefined ? {} : { mode });
    if (mode !== undefined) await chmod(temp, mode);
  });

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
