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

/** One character of a glob, and whether a backslash made it literal. */
interface GlobChar {
  readonly c: string;
  readonly quoted: boolean;
}

/** The character classes of a glob set (`[[:alpha:]]`), in ASCII: code point ranges. */
const CHAR_CLASSES: Record<string, ReadonlyArray<readonly [number, number]>> = {
  alnum: [[0x30, 0x39], [0x41, 0x5a], [0x61, 0x7a]],
  alpha: [[0x41, 0x5a], [0x61, 0x7a]],
  blank: [[0x09, 0x09], [0x20, 0x20]],
  cntrl: [[0x00, 0x1f], [0x7f, 0x7f]],
  digit: [[0x30, 0x39]],
  graph: [[0x21, 0x7e]],
  lower: [[0x61, 0x7a]],
  print: [[0x20, 0x7e]],
  punct: [[0x21, 0x2f], [0x3a, 0x40], [0x5b, 0x60], [0x7b, 0x7e]],
  space: [[0x09, 0x0d], [0x20, 0x20]],
  upper: [[0x41, 0x5a]],
  xdigit: [[0x30, 0x39], [0x41, 0x46], [0x61, 0x66]],
};

const regExpChar = (c: string) => `\\u{${c.codePointAt(0)!.toString(16)}}`;

/**
 * One segment of a glob (no `/`), as ssh's glob reads it: `*`, `?`, and a set in brackets (`!` negates it; ranges and
 * character classes), with a backslash making the next character literal; no braces, and `**` is `*`. `magic` is
 * false for a segment that is a plain name (`literal`); `pattern` is undefined for a segment that matches nothing.
 */
const globSegment = (segment: string): { magic: boolean; literal: string; pattern?: RegExp } => {
  const chars: GlobChar[] = [];
  const all = Array.from(segment);
  for (let i = 0; i < all.length; i++) {
    const quoted = all[i] === "\\" && i + 1 < all.length;
    chars.push({ c: quoted ? all[++i]! : all[i]!, quoted });
  }
  const is = (ch: GlobChar | undefined, c: string) => ch !== undefined && !ch.quoted && ch.c === c;
  let source = "";
  let magic = false;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (is(ch, "*")) [source, magic] = [`${source}.*`, true];
    else if (is(ch, "?")) [source, magic] = [`${source}.`, true];
    else if (!is(ch, "[")) source += regExpChar(ch.c);
    else {
      let j = i + 1;
      const negated = is(chars[j], "!");
      if (negated) j++;
      if (j >= chars.length || !chars.slice(j + 1).some((next) => is(next, "]"))) {
        source += regExpChar("[");
        continue;
      }
      magic = true;
      const ranges: Array<readonly [number, number]> = [];
      let c = chars[j++];
      do {
        if (c === undefined) return { magic, literal: "" };
        if (is(c, "[") && is(chars[j], ":")) {
          // A character class, `[:name:]`; an unknown name makes the whole glob match nothing.
          while (is(c, "[") && is(chars[j], ":")) {
            const rest = chars.slice(j + 1);
            const colon = rest.findIndex((next) => next.c === ":");
            if (colon < 0 || rest[colon + 1]?.c !== "]") break;
            const named = CHAR_CLASSES[rest.slice(0, colon).map((next) => next.c).join("")];
            if (named === undefined) return { magic, literal: "" };
            ranges.push(...named);
            j += colon + 3;
            c = chars[j++];
          }
          if (c === undefined) return { magic, literal: "" };
          if (is(c, "]")) break;
        }
        const from = c.c.codePointAt(0)!;
        if (is(chars[j], "-") && chars[j + 1] !== undefined && !is(chars[j + 1], "]")) {
          ranges.push([from, chars[j + 1]!.c.codePointAt(0)!]);
          j += 2;
        } else {
          ranges.push([from, from]);
        }
        c = chars[j++];
      } while (!is(c, "]"));
      const members = ranges
        .filter(([from, to]) => from <= to)
        .map(([from, to]) => `${regExpChar(String.fromCodePoint(from))}-${regExpChar(String.fromCodePoint(to))}`);
      source += `[${negated ? "^" : ""}${members.join("")}]`;
      i = j - 1;
    }
  }
  return {
    magic,
    literal: chars.map((ch) => ch.c).join(""),
    pattern: new RegExp(`^${source}$`, "su"),
  };
};

/**
 * The paths that exist and that an `Include` argument names, as ssh expands it: `~` is `$HOME`, a relative path is in
 * `~/.ssh`, and a glob gives the paths it matches, as ssh's glob does: a name starting with `.` only for a pattern
 * starting with `.` (and `.` and `..` then too), a folder too, and only folders for a pattern ending in `/`. Each
 * path is as ssh names it, `..` kept. Empty for a path ssh expands further (tokens, environment variables, `~user`).
 */
const includePaths = async (arg: string): Promise<string[]> => {
  if (arg.includes("%") || arg.includes("${")) return [];
  const home = process.env.HOME ?? userInfo().homedir;
  let path: string;
  if (arg === "~" || arg.startsWith("~/")) path = `${home}/${arg.slice(1).replace(/^\/+/, "")}`;
  else if (arg.startsWith("~")) return [];
  else path = arg.startsWith("/") ? arg : `${home}/.ssh/${arg}`;
  const [root, ...segments] = path.split("/");
  let paths = [root!];
  for (const segment of segments) {
    const { magic, literal, pattern } = globSegment(segment);
    if (!magic) {
      paths = paths.map((parent) => `${parent}/${literal}`);
      continue;
    }
    if (pattern === undefined) return [];
    const matches: string[] = [];
    for (const parent of paths) {
      const names = [".", "..", ...(await readdir(parent || "/").catch(() => []))];
      const hidden = segment.startsWith(".");
      const matched = names.filter((name) => (hidden || !name.startsWith(".")) && pattern.test(name));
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
 * matching one, that ssh did not report including, or if the scanned file has an `Include` and ssh's debug output does
 * not name it as read (`scannedFileRead`): then the scan cannot know what ssh read.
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
          // ssh's files for this Include come next; each is scanned, so that the next Include finds its own files.
          const fromHere = (inc: Inclusion | undefined): inc is Inclusion =>
            inc?.depth === depth && inc.line === index + 1 && namesFile(inc.parent, file);
          const reported = new Set<string>();
          for (let inc = inclusions[next]; fromHere(inc); inc = inclusions[next]) {
            next++;
            reported.add(resolve(inc.file));
            if (yield* scan(inc.file, depth + 1, inBlock && !inc.parseOnly, inc.parseOnly)) found = true;
          }
          const paths = yield* Effect.promise(() => Promise.all(include.map(includePaths)));
          for (const path of paths.flat().map((named) => resolve(named))) {
            if (!reported.has(path)) {
              return yield* new SshResolveError({
                message: `Cannot tell which files ~/.ssh/config includes for '${alias}': ssh did not report ${path}, which exists (Include at ${file} line ${index + 1}).`,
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
