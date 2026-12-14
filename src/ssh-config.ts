import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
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
  /** The file scanned for `User` and `IdentityFile` lines: `file`, or `~/.ssh/config`. */
  readonly scannedFile: string;
  /** The local username, which ssh falls back to when no `User` is set. */
  readonly localUser: string;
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

/** Run `ssh -G` for one alias. */
const sshG = (alias: string, options: SshConfigOptions) =>
  Effect.callback<string, SshResolveError>((resume, signal) => {
    const args = [...(options.file === undefined ? [] : ["-F", options.file]), "-G", "--", alias];
    execFile(
      SSH_BIN,
      args,
      { env: { ...process.env, PATH: SAFE_PATH }, timeout: SSH_G_TIMEOUT_MS, signal },
      (error, stdout, stderr) => {
        if (!error) return resume(Effect.succeed(stdout));
        const reason = stderr
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line !== "" && !line.startsWith("Pseudo-terminal will not be allocated"))
          .join("; ");
        resume(Effect.fail(new SshResolveError({ message: `ssh -G cannot resolve '${alias}': ${reason || error.message}` })));
      },
    );
  });

/**
 * True if a `Host`/`Match` block naming the alias sets the keyword (uncommented). With
 * `includeWildcard`, `Host *` blocks count too. Lines before the first block never count.
 */
const blockSets = (configText: string, alias: string, keyword: string, includeWildcard: boolean): boolean => {
  const setting = new RegExp(`^${keyword}\\s+\\S`, "i");
  let inBlock = false;
  for (const line of configText.split("\n")) {
    const text = line.replace(/#.*/, "").trim();
    const header = text.match(/^(Host|Match)\s+(.+)$/i);
    if (header) {
      const tokens = (header[2] ?? "").split(/\s+/);
      const wildcard = includeWildcard && header[1]?.toLowerCase() === "host" && tokens.includes("*");
      inBlock = tokens.includes(alias) || wildcard;
    } else if (inBlock && setting.test(text)) {
      return true;
    }
  }
  return false;
};

const readScanned = (file: string) =>
  Effect.promise(() => readFile(file, "utf8").catch(() => ""));

/** Resolve an alias with `ssh -G`, and read what its ssh config block sets. */
export const resolveHost = (alias: string, options: SshConfigOptions): Effect.Effect<ResolvedHost, SshResolveError> =>
  Effect.gen(function* () {
    const out = yield* sshG(alias, options);
    const configText = yield* readScanned(options.scannedFile);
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
      explicitUser: loginUser !== options.localUser || blockSets(configText, alias, "User", true),
      keyOnly: blockSets(configText, alias, "IdentityFile", false),
    };
  });
