/**
 * Where `ssh_put` may read and `ssh_get` may write on the local machine. The MCP server writes downloaded files
 * from its own process, which the harness's protections do not cover, so it enforces these rules itself.
 */
import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { Effect } from "effect";
import { ToolError } from "./tool-result.ts";

export interface LocalPathRules {
  /** The folder the harness started the MCP server in. Every local path must resolve inside it. */
  readonly workingDir: string;
  /** The Operator's home folder. */
  readonly home: string;
  /**
   * Folders a local path is never inside, besides `~/.ssh`, `~/.gnupg`, `~/.config/ssh-secrets-mcp`,
   * `/opt/homebrew` and `/usr/local`: the `pass` store, the control socket folder, the config file's folder, and the
   * folders of `pass_path` and `gpg_path`.
   */
  readonly forbidden: ReadonlyArray<string>;
}

/** Folder names a local path never goes through: a file there could change the harness's approvals or tools. */
const HARNESS_FOLDERS = [".claude", ".pi"];

/**
 * Compared without case: macOS file systems usually ignore it, so `~/.SSH` is `~/.ssh`. On a file system that
 * keeps case this refuses a few more paths, never fewer.
 */
const fold = (path: string) => path.toLowerCase();
const isInside = (path: string, folder: string) =>
  fold(path) === fold(folder) || fold(path).startsWith(fold(folder.endsWith(sep) ? folder : folder + sep));

/** The folder and the folder with symlinks resolved (macOS `/tmp` is `/private/tmp`). */
const bothForms = async (folder: string) => [folder, await realpath(folder).catch(() => folder)];

/** Why `path` (absolute) is refused, if it is. */
const violation = async (path: string, rules: LocalPathRules): Promise<string | undefined> => {
  const harnessFolder = path.split(sep).find((part) => HARNESS_FOLDERS.includes(fold(part)));
  if (harnessFolder !== undefined) {
    return `${path} goes through a ${harnessFolder} folder; a file there could change the harness's approvals or add an MCP server`;
  }
  if (fold(basename(path)) === ".mcp.json") {
    return `${path} is a .mcp.json file; it could add an MCP server to the harness`;
  }
  for (const claudeJson of await bothForms(join(rules.home, ".claude.json"))) {
    if (fold(path) === fold(claudeJson)) return `${path} is ~/.claude.json; it could change the harness's approvals or add an MCP server`;
  }
  const folders = [
    join(rules.home, ".ssh"),
    join(rules.home, ".gnupg"),
    join(rules.home, ".config", "ssh-secrets-mcp"),
    "/opt/homebrew",
    "/usr/local",
    ...rules.forbidden,
  ];
  for (const folder of folders) {
    for (const form of await bothForms(folder)) {
      if (isInside(path, form)) return `${path} is inside ${folder}, which file transfers never touch`;
    }
  }
  return undefined;
};

/**
 * The local file `input` names, with symlinks in its folders resolved; its last part is kept as it is, so the
 * caller sees a symlink there and refuses it. Fails unless the path is inside the working directory and outside
 * every forbidden place, checked as written and as resolved. The file's folder must exist.
 */
export const resolveLocalPath = (input: string, rules: LocalPathRules): Effect.Effect<string, ToolError> =>
  Effect.gen(function* () {
    const refuse = (why: string) => new ToolError({ message: `REFUSED: local path '${input}': ${why}.` });
    if (input === "") return yield* refuse("it is empty");
    const written = resolve(rules.workingDir, input);
    const writtenWhy = yield* Effect.promise(() => violation(written, rules));
    if (writtenWhy !== undefined) return yield* refuse(writtenWhy);
    const folder = yield* Effect.promise(() => realpath(dirname(written)).catch(() => undefined));
    if (folder === undefined) {
      return yield* new ToolError({
        message: `The local folder ${dirname(written)} does not exist. File transfers do not create local folders.`,
      });
    }
    const resolved = join(folder, basename(written));
    const workingDir = yield* Effect.promise(() => realpath(rules.workingDir).catch(() => rules.workingDir));
    if (!resolved.startsWith(workingDir + sep)) {
      return yield* refuse(`it resolves to ${resolved}, outside the working directory ${workingDir}`);
    }
    const resolvedWhy = yield* Effect.promise(() => violation(resolved, rules));
    if (resolvedWhy !== undefined) return yield* refuse(resolvedWhy);
    return resolved;
  });
