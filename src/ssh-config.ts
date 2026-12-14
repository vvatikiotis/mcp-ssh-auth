import { execFile } from "node:child_process";
import { lstat, readdir, readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { resolve } from "node:path";
import { Data, Effect } from "effect";

/** Every ssh call uses this root-owned binary, never a `PATH` lookup. */
export const SSH_BIN = "/usr/bin/ssh";
/** The `PATH` of every child process. */
export const SAFE_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
/** `ssh -G` reads local files only; it should return at once. */
const SSH_G_TIMEOUT_MS = 10_000;

export interface SshConfigOptions {
  /** An ssh config file passed with `-F`. Unset: ssh reads its usual files. */
  readonly file?: string;
  /** The file scanned for `User` and `IdentityFile` lines, with the files it includes: `file`, or `~/.ssh/config`. */
  readonly scannedFile: string;
  /** The local username, which ssh falls back to when no `User` is set. */
  readonly localUser: string;
  /** The program run as `ssh -G`. Default: SSH_BIN. Tests only. */
  readonly sshGBin?: string;
}

/** Where a Connection to a Host really goes, as `ssh -G` reports it. */
export interface Route {
  /** `hostname:port`. */
  readonly address: string;
  /** The `ProxyJump` or `ProxyCommand`; absent when unset or `none`. */
  readonly via?: string;
}

export interface ResolvedHost {
  readonly loginUser: string;
  /** `hostname` from `ssh -G`: the host part of the password prompt. */
  readonly hostname: string;
  readonly route: Route;
  /** The jump hosts of the `ProxyJump`, by name or address as written there; empty for none or a `ProxyCommand`. */
  readonly jumpHosts: ReadonlyArray<string>;
  /** `~/.ssh/config` sets a `User` for the alias (its own block or `Host *`). */
  readonly explicitUser: boolean;
  /** The alias's own block sets `IdentityFile`: password login is off. */
  readonly keyOnly: boolean;
}

/** `ssh -G` could not resolve the alias. */
export class SshResolveError extends Data.TaggedError("SshResolveError")<{ readonly message: string }> {}

/** The values `ssh -G` printed for `key`; `none` counts as unset. */
const valueOf = (out: string, key: string): string | undefined => {
  const value = out.match(new RegExp(`^${key} (.+)$`, "m"))?.[1]?.trim();
  return value === "none" ? undefined : value;
};

/** The host of each hop of a `ProxyJump` (`[ssh://][user@]host[:port]`, comma-separated). */
const jumpHostsOf = (proxyJump: string | undefined): string[] =>
  (proxyJump ?? "")
    .split(",")
    .filter(Boolean)
    .map((hop) => {
      const target = hop.trim().replace(/^ssh:\/\//, "").replace(/^.*@/, "");
      const bracketed = /^\[(.+)\](?::\d+)?$/.exec(target);
      if (bracketed) return bracketed[1]!;
      return target.split(":").length === 2 ? target.slice(0, target.lastIndexOf(":")) : target;
    });

/** What `ssh -G` printed: the options on stdout, and on stderr its debug output, which names each file it included. */
interface SshGOutput {
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Run `ssh -G` for one alias. With `-vvv` ssh names each file it includes (`debug3: … Including file …`), with the
 * path as ssh expanded it: globs, `~`, paths relative to `~/.ssh`, tokens and environment variables.
 */
const sshG = (alias: string, options: SshConfigOptions) =>
  Effect.callback<SshGOutput, SshResolveError>((resume, signal) => {
    const args = [...(options.file === undefined ? [] : ["-F", options.file]), "-vvv", "-G", "--", alias];
    execFile(
      options.sshGBin ?? SSH_BIN,
      args,
      { env: { ...process.env, PATH: SAFE_PATH }, timeout: SSH_G_TIMEOUT_MS, signal },
      (error, stdout, stderr) => {
        if (!error) return resume(Effect.succeed({ stdout, stderr }));
        const reason = stderr
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line !== "" && !line.startsWith("debug"))
          .filter((line) => !line.startsWith("Pseudo-terminal will not be allocated"))
          .join("; ");
        resume(Effect.fail(new SshResolveError({ message: `ssh -G cannot resolve '${alias}': ${reason || error.message}` })));
      },
    );
  });

/** One file that ssh included, from its debug output. */
interface Inclusion {
  /** The including file, as ssh names it (cut to 200 bytes). */
  readonly parent: string;
  /** The line of the `Include` in the including file. */
  readonly line: number;
  readonly file: string;
  /** The depth of the including file: 0 for the config file itself. */
  readonly depth: number;
  /** The `Include` is in a block that does not apply to the alias, so nothing in the file applies to it. */
  readonly parseOnly: boolean;
}

/** The files ssh included, in the order it read them: depth first, each glob's files in lexical order. */
const inclusionsOf = (stderr: string): Inclusion[] =>
  [...stderr.matchAll(/^debug3: (.+) line (\d+): Including file (.+) depth (\d+)( \(parse only\))?$/gm)].map((m) => ({
    parent: m[1]!,
    line: Number(m[2]),
    file: m[3]!,
    depth: Number(m[4]),
    parseOnly: m[5] !== undefined,
  }));

/** Whether ssh's debug output names `file` as a config file it read (`debug1: Reading configuration data <file>`). */
const readsFile = (stderr: string, file: string): boolean =>
  [...stderr.matchAll(/^debug1: Reading configuration data (.+)$/gm)].some((m) => resolve(m[1]!) === resolve(file));

/** Whether ssh's name of an including file is this file; ssh cuts the name to 200 bytes. */
const namesFile = (parent: string, file: string): boolean =>
  parent === file || (Buffer.byteLength(parent) >= 197 && file.startsWith(parent.replace(/\uFFFD$/, "")));

const readConfigFile = (file: string) => Effect.promise(() => readFile(file, "utf8").catch(() => ""));

/** Split the arguments of a config line as ssh does: quotes, backslash escapes, and a `#` starting a comment. */
const argvSplit = (s: string): string[] => {
  const args: string[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === " " || s[i] === "\t") continue;
    if (s[i] === "#") break;
    let arg = "";
    let quote = "";
    for (; i < s.length; i++) {
      const c = s[i]!;
      const after = s[i + 1];
      const escapes = after === "'" || after === '"' || after === "\\" || (quote === "" && after === " ");
      if (c === "\\" && escapes) arg += s[++i];
      else if (quote === "" && (c === " " || c === "\t")) break;
      else if (quote === "" && (c === '"' || c === "'")) quote = c;
      else if (c === quote) quote = "";
      else arg += c;
    }
    args.push(arg);
  }
  return args;
};

/** The arguments of an `Include` line (`Include path…` or `Include=path…`); undefined for any other line. */
const includeArgs = (line: string): string[] | undefined => {
  const rest = /^\s*Include(?:\s*=\s*|\s+)(.*)$/i.exec(line.trimEnd())?.[1];
  return rest === undefined ? undefined : argvSplit(rest);
};

/** Whether the check skips an `Include` argument: ssh expands it further (tokens, environment variables, `~user`). */
const skipped = (arg: string): boolean =>
  arg.includes("%") || arg.includes("${") || (arg.startsWith("~") && arg !== "~" && !arg.startsWith("~/"));

/**
 * Why ssh may expand an `Include` argument differently from the check, if it may: what the argument holds. A bracket
 * set runs from `[` (and `!`) to the first `]` after its first member, as in ssh's glob.
 */
const mayDiffer = (arg: string): string | undefined => {
  if (arg.includes("\\")) return "a backslash";
  if (arg.split("/").includes("..")) return "a .. path part";
  for (let i = 0; i < arg.length; i++) {
    if (arg[i] !== "[") continue;
    const start = arg[i + 1] === "!" ? i + 2 : i + 1;
    const end = arg.indexOf("]", start + 1);
    if (end < 0) return "a [ with no closing ]";
    const members = arg.slice(start, end);
    if (members.includes("[:")) return "a character class in a bracket set";
    if (members.includes("/")) return "a / inside a bracket set";
    i = end;
  }
  return undefined;
};

const regExpChar = (c: string) => `\\u{${c.codePointAt(0)!.toString(16)}}`;

/**
 * One part of a glob (no `/`) as ssh's glob reads it: `*`, `?`, and a bracket set (`!` negates it, `a-z` is a range);
 * no braces, and `**` is `*`. Undefined for a part that is a plain name. The part has passed `mayDiffer`: no
 * backslash, no character class, and each `[` is closed.
 */
const globPattern = (part: string): RegExp | undefined => {
  if (!/[*?[]/.test(part)) return undefined;
  const chars = Array.from(part);
  let source = "";
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    if (c === "*") source += ".*";
    else if (c === "?") source += ".";
    else if (c !== "[") source += regExpChar(c);
    else {
      const negated = chars[i + 1] === "!";
      const start = negated ? i + 2 : i + 1;
      const end = chars.indexOf("]", start + 1);
      const members: string[] = [];
      for (let j = start; j < end; j++) {
        const from = chars[j]!;
        const to = chars[j + 1] === "-" && j + 2 < end ? chars[(j += 2)]! : from;
        if (from.codePointAt(0)! <= to.codePointAt(0)!) members.push(`${regExpChar(from)}-${regExpChar(to)}`);
      }
      source += `[${negated ? "^" : ""}${members.join("")}]`;
      i = end;
    }
  }
  return new RegExp(`^${source}$`, "su");
};

/** A folder that a glob part is matched against, holding a name outside ASCII, which ssh may match differently. */
interface NonAsciiFolder {
  readonly nonAscii: string;
}

/**
 * The paths that exist and that an `Include` argument names, as ssh expands it: `~` is `$HOME`, a relative path is in
 * `~/.ssh`, and a glob gives the paths it matches, as ssh's glob does: a name starting with `.` only for a pattern
 * starting with `.` (and `.` and `..` then too), a folder too, and only folders for a pattern ending in `/`. The
 * argument is not skipped and has passed `mayDiffer`. A glob part matched against a folder holding a name outside
 * ASCII gives that folder instead: ssh's glob compares bytes, this one code points.
 */
const includePaths = async (arg: string): Promise<string[] | NonAsciiFolder> => {
  const home = process.env.HOME ?? userInfo().homedir;
  const [base, rest] =
    arg === "~" || arg.startsWith("~/")
      ? [home, arg.slice(1).replace(/^\/+/, "")]
      : arg.startsWith("/")
        ? ["", arg.slice(1)]
        : [`${home}/.ssh`, arg];
  let paths = [base];
  for (const part of rest.split("/")) {
    const pattern = globPattern(part);
    if (pattern === undefined) {
      paths = paths.map((parent) => `${parent}/${part}`);
      continue;
    }
    const matches: string[] = [];
    for (const parent of paths) {
      const folder = parent || "/";
      const names = await readdir(folder, { encoding: "buffer" }).catch(() => []);
      if (names.some((name) => name.some((byte) => byte >= 0x80))) return { nonAscii: folder };
      const hidden = part.startsWith(".");
      const matched = [".", "..", ...names.map((name) => name.toString("latin1"))].filter(
        (name) => (hidden || !name.startsWith(".")) && pattern.test(name),
      );
      matches.push(...matched.map((name) => `${parent}/${name}`));
    }
    paths = matches;
  }
  const exist = await Promise.all(paths.map((p) => lstat(p).then(() => true, () => false)));
  return paths.filter((_, index) => exist[index]);
};

/**
 * True if a `Host`/`Match` block naming the alias sets the keyword (uncommented). With `includeWildcard`, `Host *`
 * blocks count too. Lines before the first block never count. As in ssh, a keyword is followed by spaces or by an `=`
 * with optional spaces around it (`Host=vm8`, `User = egov`). Each `Include` is followed as ssh followed it
 * (`inclusions`): the lines of an included file before its first `Host`/`Match` belong to the block holding the
 * `Include`, a `Host`/`Match` line in it starts a block that ends with that file, and nothing counts in a file that ssh
 * included from a block that does not apply to the alias. Fails if an `Include` names an existing path, or a glob
 * matching one, that ssh did not report including, if an `Include` argument is one ssh may expand differently from
 * the check (`mayDiffer`, or a glob part matched against a folder holding a name outside ASCII), or if the scanned file
 * has an `Include` and ssh's debug output does not name it as read (`scannedFileRead`): then the scan cannot know what
 * ssh read.
 */
const blockSets = (
  scannedFile: string,
  scannedFileRead: boolean,
  inclusions: ReadonlyArray<Inclusion>,
  alias: string,
  keyword: string,
  includeWildcard: boolean,
): Effect.Effect<boolean, SshResolveError> => {
  const setting = new RegExp(`^${keyword}(?:\\s*=\\s*|\\s+)\\S`, "i");
  let next = 0;
  // Every line is scanned, even after the keyword is found, so that every Include is checked.
  const scan = (
    file: string,
    depth: number,
    inherited: boolean,
    parseOnly: boolean,
  ): Effect.Effect<boolean, SshResolveError> =>
    Effect.gen(function* () {
      let inBlock = inherited;
      let found = false;
      for (const [index, line] of (yield* readConfigFile(file)).split("\n").entries()) {
        const text = line.replace(/#.*/, "").trim();
        const header = text.match(/^(Host|Match)(?:\s*=\s*|\s+)(.+)$/i);
        const include = header ? undefined : includeArgs(line);
        if (header) {
          const tokens = (header[2] ?? "").split(/\s+/);
          const wildcard = includeWildcard && header[1]?.toLowerCase() === "host" && tokens.includes("*");
          inBlock = !parseOnly && (tokens.includes(alias) || wildcard);
        } else if (include) {
          if (depth === 0 && !scannedFileRead) {
            return yield* new SshResolveError({
              message: `Cannot tell which files ~/.ssh/config includes for '${alias}': ssh's debug output has changed (it does not say it read ${file}), so the MCP server cannot know what ssh read.`,
            });
          }
          const at = `(Include at ${file} line ${index + 1})`;
          const args = include.filter((arg) => !skipped(arg));
          for (const arg of args) {
            const reason = mayDiffer(arg);
            if (reason !== undefined) {
              return yield* new SshResolveError({
                message: `Cannot tell which files ~/.ssh/config includes for '${alias}': the Include argument '${arg}' holds ${reason}, which ssh may expand differently ${at}.`,
              });
            }
          }
          // ssh's files for this Include come next; each is scanned, so that the next Include finds its own files.
          const fromHere = (inc: Inclusion | undefined): inc is Inclusion =>
            inc?.depth === depth && inc.line === index + 1 && namesFile(inc.parent, file);
          const reported = new Set<string>();
          for (let inc = inclusions[next]; fromHere(inc); inc = inclusions[next]) {
            next++;
            reported.add(resolve(inc.file));
            if (yield* scan(inc.file, depth + 1, inBlock && !inc.parseOnly, inc.parseOnly)) found = true;
          }
          for (const arg of args) {
            const paths = yield* Effect.promise(() => includePaths(arg));
            if ("nonAscii" in paths) {
              return yield* new SshResolveError({
                message: `Cannot tell which files ~/.ssh/config includes for '${alias}': ssh may match the Include argument '${arg}' differently against ${paths.nonAscii}, which holds a name outside ASCII ${at}.`,
              });
            }
            const missed = paths.map((named) => resolve(named)).find((path) => !reported.has(path));
            if (missed !== undefined) {
              return yield* new SshResolveError({
                message: `Cannot tell which files ~/.ssh/config includes for '${alias}': ssh did not report ${missed}, which exists ${at}.`,
              });
            }
          }
        } else if (inBlock && setting.test(text)) {
          found = true;
        }
      }
      return found;
    });
  return scan(scannedFile, 0, false, false);
};

/** Resolve an alias with `ssh -G`, and read what its ssh config block sets. */
export const resolveHost = (alias: string, options: SshConfigOptions): Effect.Effect<ResolvedHost, SshResolveError> =>
  Effect.gen(function* () {
    const { stdout: out, stderr } = yield* sshG(alias, options);
    const inclusions = inclusionsOf(stderr);
    const scannedFileRead = readsFile(stderr, options.scannedFile);
    const scannedFileSets = (keyword: string, includeWildcard: boolean) =>
      blockSets(options.scannedFile, scannedFileRead, inclusions, alias, keyword, includeWildcard);
    const loginUser = valueOf(out, "user") ?? "";
    const proxyJump = valueOf(out, "proxyjump");
    const via = proxyJump ?? valueOf(out, "proxycommand");
    const hostname = valueOf(out, "hostname") ?? "";
    const address = `${hostname}:${valueOf(out, "port")}`;
    return {
      loginUser,
      hostname,
      route: via === undefined ? { address } : { address, via },
      jumpHosts: jumpHostsOf(proxyJump),
      explicitUser: loginUser !== options.localUser || (yield* scannedFileSets("User", true)),
      keyOnly: yield* scannedFileSets("IdentityFile", false),
    };
  });
