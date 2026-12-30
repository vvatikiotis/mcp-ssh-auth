import { type ExecFileException, execFile } from "node:child_process";
import { resolve } from "node:path";
import { Data, Effect, FileSystem, type PlatformError } from "effect";
import { codeOf, errorCode, isMissing, nodeError, readText } from "./files.ts";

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
  /** The Operator's home folder: where `~` and a relative `Include` path expand, and what a file under it is written as (`~/…`). */
  readonly home: string;
  /** The program run as `ssh -G`. Default: SSH_BIN. Tests only. */
  readonly sshGBin?: string;
  /** The MCP server's environment, which every ssh it starts inherits, with `PATH` set to SAFE_PATH. */
  readonly env: NodeJS.ProcessEnv;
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
  /**
   * The files, as the Operator writes them (`~/` for the home folder), whose lines of the alias's own block set
   * `IdentityFile`, in the order ssh reads them. Not empty: the Host is key-only, and password login is off.
   */
  readonly identityFileIn: ReadonlyArray<string>;
}

/**
 * Where a key-only Host's own block sets `IdentityFile`, from its `identityFileIn`: "block in <file> sets", or for
 * several files "blocks in <a>, <b> and <c> set". The `login_note` of `ssh_hosts` and the error of a refused key-only
 * login both use it.
 */
export const identityFileBlocks = (files: ReadonlyArray<string>): string =>
  files.length === 1
    ? `block in ${files[0] ?? ""} sets`
    : `blocks in ${files.slice(0, -1).join(", ")} and ${files.at(-1) ?? ""} set`;

/** `ssh -G` could not resolve the alias. */
export class SshResolveError extends Data.TaggedError("SshResolveError")<{ readonly message: string; readonly cause: unknown }> {}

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
      const bracketed = /^\[(.+)\](?::\d+)?$/.exec(target)?.[1];
      if (bracketed !== undefined) return bracketed;
      return target.split(":").length === 2 ? target.slice(0, target.lastIndexOf(":")) : target;
    });

/** What `ssh -G` printed: the options on stdout, and on stderr its debug output, which names each file it included. */
interface SshGOutput {
  readonly stdout: string;
  readonly stderr: string;
}

const resolveError = (alias: string, reason: string, cause: unknown): SshResolveError =>
  new SshResolveError({
    message: `ssh -G cannot resolve '${alias}': ${reason} ('ssh -G ${alias}' shows the same error; Operator-Guide.md, "Error messages").`,
    cause,
  });

const includedAt = (file: string, line: number) => ` (Include at ${file} line ${line})`;

const unreadableError = (alias: string, file: string, at: string, e: PlatformError.PlatformError): SshResolveError => {
  const cause = nodeError(e);
  return new SshResolveError({
    message: `Cannot tell which files ~/.ssh/config includes for '${alias}': ${file} cannot be read: ${codeOf(cause)}${at}. The Operator makes it readable by this OS user.`,
    cause,
  });
};

const sshVersionLine = /^OpenSSH_[^,]+, /;

const reasonOf = (stderr: string): string =>
  stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("debug"))
    .filter((line) => !sshVersionLine.test(line))
    .filter((line) => !line.startsWith("Pseudo-terminal will not be allocated"))
    .join("; ");

const wholeLines = (stderr: string, error: ExecFileException): string =>
  error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? stderr.slice(0, stderr.lastIndexOf("\n") + 1) : stderr;

const failureOf = (error: ExecFileException, timedOut: boolean): string => {
  if (timedOut) return `ssh -G timed out after ${SSH_G_TIMEOUT_MS / 1000} s`;
  if (typeof error.signal === "string") return `ssh -G was stopped by ${error.signal}`;
  if (typeof error.code === "number") return `ssh -G exited with code ${error.code} and gave no reason`;
  return error.message;
};

interface SshGRun {
  readonly error: ExecFileException | null;
  readonly stdout: string;
  readonly stderr: string;
}

const runSshG = (alias: string, options: SshConfigOptions, stop: AbortSignal) =>
  Effect.callback<SshGRun>((resume, signal) => {
    const args = [...(options.file === undefined ? [] : ["-F", options.file]), "-vvv", "-G", "--", alias];
    execFile(
      options.sshGBin ?? SSH_BIN,
      args,
      { env: { ...options.env, PATH: SAFE_PATH }, signal: AbortSignal.any([signal, stop]) },
      (error, stdout, stderr) => resume(Effect.succeed({ error, stdout, stderr })),
    );
  });

const checkRefusedFile = (alias: string, stderr: string) =>
  Effect.gen(function* () {
    const refused = stderr.search(/^(?!debug).* line \d+: Can't open user config file /m);
    const included = inclusionsOf(stderr.slice(0, Math.max(refused, 0))).at(-1);
    if (included === undefined) return;
    const { file, parent, line } = included;
    yield* readConfigFile(file).pipe(Effect.mapError((e) => unreadableError(alias, file, includedAt(parent, line), e)));
  });

/**
 * Run `ssh -G` for one alias. With `-vvv` ssh names each file it includes (`debug3: … Including file …`), with the
 * path as ssh expanded it: globs, `~`, paths relative to `~/.ssh`, tokens and environment variables.
 */
const sshG = (alias: string, options: SshConfigOptions) =>
  Effect.gen(function* () {
    const timeLimit = new AbortController();
    const killAtTimeLimit = Effect.sleep(SSH_G_TIMEOUT_MS).pipe(
      Effect.andThen(Effect.sync(() => timeLimit.abort())),
      Effect.andThen(Effect.never),
    );
    const { error, stdout, stderr } = yield* Effect.race(runSshG(alias, options, timeLimit.signal), killAtTimeLimit);
    if (error === null) return { stdout, stderr } satisfies SshGOutput;
    yield* checkRefusedFile(alias, stderr);
    return yield* resolveError(alias, reasonOf(wholeLines(stderr, error)) || failureOf(error, timeLimit.signal.aborted), error);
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
  [...stderr.matchAll(/^debug3: (.+) line (\d+): Including file (.+) depth (\d+)( \(parse only\))?$/gm)].flatMap(
    ([, parent, line, file, depth, parseOnly]) =>
      parent === undefined || file === undefined
        ? []
        : [{ parent, line: Number(line), file, depth: Number(depth), parseOnly: parseOnly !== undefined }],
  );

/** Whether ssh's debug output names `file` as a config file it read (`debug1: Reading configuration data <file>`). */
const readsFile = (stderr: string, file: string): boolean =>
  [...stderr.matchAll(/^debug1: Reading configuration data (.+)$/gm)].some(
    ([, read]) => read !== undefined && resolve(read) === resolve(file),
  );

/** Whether ssh's name of an including file is this file; ssh cuts the name to 200 bytes. */
const namesFile = (parent: string, file: string): boolean =>
  parent === file || (Buffer.byteLength(parent) >= 197 && file.startsWith(parent.replace(/\uFFFD$/, "")));

/**
 * The text of an ssh config file; empty when it is missing, or a folder, as ssh reads them (the check of the `Include`
 * that named a folder then fails, naming it). Fails when it exists but cannot be read.
 */
const readConfigFile = (file: string): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem> =>
  readText(file).pipe(
    Effect.catchTag("PlatformError", (e) => (isMissing(e) || errorCode(e) === "EISDIR" ? Effect.succeed("") : Effect.fail(e))),
  );

const nameExists = (path: string): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.lstat(path).pipe(
      Effect.as(true),
      Effect.catchTag("PlatformError", (e) => Effect.succeed(!isMissing(e))),
    );
  });

/** A path an `Include` argument names exists, but cannot be checked; `cause` is the Node error. */
class IncludePathError extends Data.TaggedError("IncludePathError")<{ readonly path: string; readonly cause: unknown }> {}

/** Whether a backslash escapes the character `after` it: a quote or a backslash, or a space outside quotes. */
const escapes = (after: string, quote: string): boolean =>
  after === "'" || after === '"' || after === "\\" || (quote === "" && after === " ");

interface ArgRead {
  readonly arg: string;
  /** The index of the space or tab that ended the argument, or the line's length. */
  readonly end: number;
}

/** Read the argument that starts at `start`; an unterminated quote ends with the line. */
const readArg = (s: string, start: number): ArgRead => {
  let arg = "";
  let quote = "";
  let i = start;
  for (; i < s.length; i++) {
    const c = s.charAt(i);
    const after = s[i + 1];
    if (c === "\\" && after !== undefined && escapes(after, quote)) {
      arg += after;
      i++;
    } else if (quote === "" && (c === " " || c === "\t")) break;
    else if (quote === "" && (c === '"' || c === "'")) quote = c;
    else if (c === quote) quote = "";
    else arg += c;
  }
  return { arg, end: i };
};

/** Split the arguments of a config line as ssh does: quotes, backslash escapes, and a `#` starting a comment. */
const argvSplit = (s: string): string[] => {
  const args: string[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === " " || s[i] === "\t") continue;
    if (s[i] === "#") break;
    const { arg, end } = readArg(s, i);
    args.push(arg);
    i = end;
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
 * set runs from `[` (and `!`) to the first `]` after its first member, as in ssh's glob. ssh's glob differs between
 * platforms, so a glob (an argument holding `*`, `?` or `[`) passes only if every platform's glob reads it the same
 * way: glob characters in its last part only, which does not start with `.`; only ASCII letters, digits, `.`, `_`, `-`,
 * `*`, `?`, `/`, a leading `~` and bracket sets of letters and digits; no `**`, no trailing `/`. The home folder a
 * glob may be expanded under holds none of `*`, `?`, `[`, a backslash or a character outside ASCII: the MCP server
 * does not start in such a home folder (`homeFolderProblem`).
 */
const mayDiffer = (arg: string): string | undefined => {
  if (arg.includes("\\")) return "a backslash";
  if (arg.split("/").includes("..")) return "a .. path part";
  const bracketSet = bracketSetProblem(arg);
  if (bracketSet !== undefined) return bracketSet;
  if (!/[*?[]/.test(arg)) return undefined;
  const last = arg.slice(arg.lastIndexOf("/") + 1);
  return globShapeProblem(arg, last) ?? lastPartBracketSetProblem(last) ?? characterProblem(arg);
};

/** Why a bracket set anywhere in an `Include` argument may be read differently, if it may. */
const bracketSetProblem = (arg: string): string | undefined => {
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

/** Why a glob's shape may be read differently, if it may; `last` is its last path part. */
const globShapeProblem = (arg: string, last: string): string | undefined => {
  if (arg.endsWith("/")) return "a trailing /";
  const parts = arg.split("/");
  if (parts.slice(0, -1).some((part) => /[*?[]/.test(part))) return "a glob character outside the last path part";
  if (arg.includes("**")) return "**";
  if (last.startsWith(".")) return "a last path part starting with .";
  return undefined;
};

/** Why a bracket set in a glob's last path part may be read differently, if it may. It has passed `bracketSetProblem`. */
const lastPartBracketSetProblem = (last: string): string | undefined => {
  for (let i = 0; i < last.length; i++) {
    if (last[i] !== "[") continue;
    if (last[i + 1] === "!" || last[i + 1] === "^") return "a negated bracket set";
    const end = last.indexOf("]", i + 2);
    const members = last.slice(i + 1, end);
    if (/.-./s.test(members)) return "a range in a bracket set";
    if (!/^[A-Za-z0-9]+$/.test(members)) return "a bracket set listing a character other than an ASCII letter or digit";
    i = end;
  }
  return undefined;
};

/** Why a character of a glob may be read differently, if one may. The glob has passed `lastPartBracketSetProblem`. */
const characterProblem = (arg: string): string | undefined => {
  // A leading ~ is the home folder; the bracket sets have passed.
  const other = /[^A-Za-z0-9._\-*?/]/u.exec(arg.replace(/^~(?=\/)/, "").replace(/\[[A-Za-z0-9]+\]/g, ""));
  if (other) return `a character other than an ASCII letter, a digit, ., _, -, *, ? or / ('${other[0]}')`;
  return undefined;
};

/**
 * The last part of an accepted glob as ssh's glob reads it: `*`, `?`, and bracket sets of ASCII letters and digits.
 * Undefined for a part that is a plain name. The argument has passed `mayDiffer`.
 */
const globPattern = (part: string): RegExp | undefined =>
  /[*?[]/.test(part)
    ? new RegExp(`^${part.replaceAll(".", "\\.").replaceAll("*", ".*").replaceAll("?", ".")}$`, "s")
    : undefined;

/**
 * The paths that exist and that an `Include` argument names, as ssh expands it: `~` is the home folder, which is
 * `$HOME` (the MCP server does not start otherwise, `homeFolderProblem`), a relative path is in `~/.ssh`, and a glob,
 * which has passed `mayDiffer` and so is a glob in its last part only, gives the names it matches in its folder, none
 * starting with `.`. Instead of paths: the folder, if it holds a name outside ASCII (ssh's glob compares bytes, this
 * one code points), or a folder that a plain path names or the glob matches (following links), which ssh may read
 * differently on another platform.
 */
const includePaths = (
  arg: string,
  home: string,
): Effect.Effect<
  { readonly paths: string[] } | { readonly nonAscii: string } | { readonly folder: string },
  IncludePathError,
  FileSystem.FileSystem
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    /** `false` for a missing path; a failure for one that cannot be checked. */
    const unlessMissing = (path: string, check: Effect.Effect<boolean, PlatformError.PlatformError>) =>
      check.pipe(
        Effect.catchTag("PlatformError", (e) =>
          isMissing(e) ? Effect.succeed(false) : Effect.fail(new IncludePathError({ path, cause: nodeError(e) })),
        ),
      );
    const isFolder = (path: string) => unlessMissing(path, fs.stat(path).pipe(Effect.map((info) => info.type === "Directory")));
    const path =
      arg === "~" || arg.startsWith("~/") ? `${home}${arg.slice(1)}` : arg.startsWith("/") ? arg : `${home}/.ssh/${arg}`;
    const slash = path.lastIndexOf("/");
    const pattern = globPattern(path.slice(slash + 1));
    if (pattern === undefined) {
      if (yield* isFolder(path)) return { folder: path };
      const exists = yield* unlessMissing(path, fs.lstat(path).pipe(Effect.as(true)));
      return { paths: exists ? [path] : [] };
    }
    const folder = path.slice(0, slash);
    // ssh's glob reads a folder it cannot read as one with no matches ("matched no files"), and goes on: so does the check.
    const names = yield* fs.readDirectory(folder || "/").pipe(Effect.orElseSucceed((): string[] => []));
    if (names.some((name) => [...name].some((c) => c.charCodeAt(0) > 0x7f))) return { nonAscii: folder || "/" };
    const paths = names.filter((name) => !name.startsWith(".") && pattern.test(name)).map((name) => `${folder}/${name}`);
    for (const matched of paths) {
      if (yield* isFolder(matched)) return { folder: matched };
    }
    return { paths };
  });

/** `file` as the Operator writes it: under `home`, as `~/…`. */
const asWritten = (file: string, home: string): string => {
  const path = resolve(file);
  const root = resolve(home);
  return path.startsWith(`${root}/`) ? `~/${path.slice(root.length + 1)}` : path;
};

/**
 * The files holding a line of a `Host`/`Match` block naming the alias that sets the keyword (uncommented), each once,
 * in the order scanned; empty if none. With `includeWildcard`, `Host *`
 * blocks count too. Lines before the first block never count. As in ssh, a keyword is followed by spaces or by an `=`
 * with optional spaces around it (`Host=example-host-2`, `User = example-user`). Each `Include` is followed as ssh followed it
 * (`inclusions`): the lines of an included file before its first `Host`/`Match` belong to the block holding the
 * `Include`, a `Host`/`Match` line in it starts a block that ends with that file, and nothing counts in a file that ssh
 * included from a block that does not apply to the alias. Fails if an `Include` names an existing path, or a glob
 * matching one, that ssh did not report including, if an `Include` argument is one ssh may expand differently from
 * the check (`mayDiffer`, a glob matched in a folder holding a name outside ASCII, or a plain path or a glob naming a
 * folder), if ssh reported a file under a name that does not exist, or if the scanned file has an `Include` and ssh's
 * debug output does not name it as read (`scannedFileRead`): then the scan cannot know what ssh read.
 */
const blockSets = (
  home: string,
  scannedFile: string,
  scannedFileRead: boolean,
  inclusions: ReadonlyArray<Inclusion>,
  alias: string,
  keyword: string,
  includeWildcard: boolean,
): Effect.Effect<ReadonlyArray<string>, SshResolveError, FileSystem.FileSystem> => {
  const setting = new RegExp(`^${keyword}(?:\\s*=\\s*|\\s+)\\S`, "i");
  let next = 0;
  const found = new Set<string>();
  /** Whether the block a `Host`/`Match` header starts applies to the alias. */
  const headerApplies = (header: RegExpMatchArray, parseOnly: boolean): boolean => {
    const tokens = (header[2] ?? "").split(/\s+/);
    const wildcard = includeWildcard && header[1]?.toLowerCase() === "host" && tokens.includes("*");
    return !parseOnly && (tokens.includes(alias) || wildcard);
  };
  /** The arguments of an `Include` that the check expands itself, checked before ssh's files for it are scanned. */
  const checkedIncludeArgs = (
    include: ReadonlyArray<string>,
    file: string,
    depth: number,
    at: string,
  ): Effect.Effect<string[], SshResolveError> =>
    Effect.gen(function* () {
      if (depth === 0 && !scannedFileRead) {
        return yield* new SshResolveError({
          message: `Cannot tell which files ~/.ssh/config includes for '${alias}': ssh's debug output has changed (it does not say it read ${file}), so the MCP server cannot know what ssh read. Report it, with the output of 'ssh -V'; meanwhile, copy the included blocks into ~/.ssh/config.`,
          cause: undefined,
        });
      }
      const args = include.filter((arg) => !skipped(arg));
      for (const arg of args) {
        const reason = mayDiffer(arg);
        if (reason !== undefined) {
          return yield* new SshResolveError({
            message: `Cannot tell which files ~/.ssh/config includes for '${alias}': the Include argument '${arg}' holds ${reason}, which ssh may expand differently ${at}. Rewrite it as Operator-Guide.md, "\`Include\` lines", says.`,
            cause: undefined,
          });
        }
      }
      return args;
    });
  /** Scan the files ssh reported for the `Include` at `line` of `file`: their paths. */
  const scanReported = (
    file: string,
    depth: number,
    line: number,
    inBlock: boolean,
  ): Effect.Effect<ReadonlySet<string>, SshResolveError, FileSystem.FileSystem> =>
    Effect.gen(function* () {
      // ssh's files for this Include come next; each is scanned, so that the next Include finds its own files.
      const fromHere = (inc: Inclusion | undefined): inc is Inclusion =>
        inc?.depth === depth && inc.line === line && namesFile(inc.parent, file);
      const reported = new Set<string>();
      for (let inc = inclusions[next]; fromHere(inc); inc = inclusions[next]) {
        next++;
        reported.add(resolve(inc.file));
        yield* scan(inc.file, depth + 1, inBlock && !inc.parseOnly, inc.parseOnly, includedAt(file, line));
      }
      return reported;
    });
  /** Fails if an argument's paths, as the check expands them, are ones ssh may read differently or did not report. */
  const checkPathsReported = (
    args: ReadonlyArray<string>,
    reported: ReadonlySet<string>,
    at: string,
  ): Effect.Effect<void, SshResolveError, FileSystem.FileSystem> =>
    Effect.gen(function* () {
      for (const arg of args) {
        const verb = /[*?[]/.test(arg) ? "matches" : "names";
        const named = yield* includePaths(arg, home).pipe(
          Effect.mapError(
            (e) =>
              new SshResolveError({
                message: `Cannot tell which files ~/.ssh/config includes for '${alias}': the Include argument '${arg}' ${verb} ${e.path}, which cannot be checked: ${codeOf(e.cause)} ${at}. The Operator makes it, and every folder above it, readable by this OS user.`,
                cause: e.cause,
              }),
          ),
        );
        if ("nonAscii" in named) {
          return yield* new SshResolveError({
            message: `Cannot tell which files ~/.ssh/config includes for '${alias}': ssh may match the Include argument '${arg}' differently against ${named.nonAscii}, which holds a name outside ASCII ${at}. Rename or move the files there whose names are outside ASCII, even those the glob does not match.`,
            cause: undefined,
          });
        }
        if ("folder" in named) {
          return yield* new SshResolveError({
            message: `Cannot tell which files ~/.ssh/config includes for '${alias}': the Include argument '${arg}' ${verb} the folder ${named.folder}, which ssh may read differently on another platform ${at}. Change the Include so that it names files only.`,
            cause: undefined,
          });
        }
        const missed = named.paths.map((path) => resolve(path)).find((path) => !reported.has(path));
        if (missed !== undefined) {
          return yield* new SshResolveError({
            message: `Cannot tell which files ~/.ssh/config includes for '${alias}': ssh did not report ${missed}, which exists ${at}. Run 'ssh -vvv -G ${alias}' and look for an 'Including file' line for it; if there is none, ssh's debug output has changed: report it.`,
            cause: undefined,
          });
        }
      }
    });
  /** Check and follow the `Include` on line `index + 1` of `file`. */
  const scanInclude = (
    include: ReadonlyArray<string>,
    file: string,
    index: number,
    depth: number,
    inBlock: boolean,
  ): Effect.Effect<void, SshResolveError, FileSystem.FileSystem> =>
    Effect.gen(function* () {
      const at = `(Include at ${file} line ${index + 1})`;
      const args = yield* checkedIncludeArgs(include, file, depth, at);
      const reported = yield* scanReported(file, depth, index + 1, inBlock);
      yield* checkPathsReported(args, reported, at);
      for (const path of reported) {
        if (yield* nameExists(path)) continue;
        return yield* new SshResolveError({
          message: `Cannot tell which files ~/.ssh/config includes for '${alias}': ssh reports ${path}, which does not exist ${at}. ssh can write a name outside ASCII in another form: give the file, and every folder above it, a name of ASCII characters.`,
          cause: undefined,
        });
      }
    });
  // Every line is scanned, even after the keyword is found, so that every Include is checked.
  const scan = (
    file: string,
    depth: number,
    inherited: boolean,
    parseOnly: boolean,
    /** Where the `Include` of this file is, as `includedAt` says it; empty for the scanned file. */
    at: string,
  ): Effect.Effect<void, SshResolveError, FileSystem.FileSystem> =>
    Effect.gen(function* () {
      let inBlock = inherited;
      const text = yield* readConfigFile(file).pipe(
        Effect.mapError((e) => unreadableError(alias, file, at, e)),
      );
      for (const [index, line] of text.split("\n").entries()) {
        const text = line.replace(/#.*/, "").trim();
        const header = text.match(/^(Host|Match)(?:\s*=\s*|\s+)(.+)$/i);
        const include = header ? undefined : includeArgs(line);
        if (header) {
          inBlock = headerApplies(header, parseOnly);
        } else if (include) {
          yield* scanInclude(include, file, index, depth, inBlock);
        } else if (inBlock && setting.test(text)) {
          found.add(asWritten(file, home));
        }
      }
    });
  return scan(scannedFile, 0, false, false, "").pipe(Effect.map(() => [...found]));
};

/** Resolve an alias with `ssh -G`, and read what its ssh config block sets. */
export const resolveHost = (alias: string, options: SshConfigOptions): Effect.Effect<ResolvedHost, SshResolveError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const { stdout: out, stderr } = yield* sshG(alias, options);
    const inclusions = inclusionsOf(stderr);
    const scannedFileRead = readsFile(stderr, options.scannedFile);
    const scannedFileSets = (keyword: string, includeWildcard: boolean) =>
      blockSets(options.home, options.scannedFile, scannedFileRead, inclusions, alias, keyword, includeWildcard);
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
      explicitUser: loginUser !== options.localUser || (yield* scannedFileSets("User", true)).length > 0,
      identityFileIn: yield* scannedFileSets("IdentityFile", false),
    };
  });
