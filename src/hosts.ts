import { Effect, type FileSystem } from "effect";
import type { AllowlistEntry, Config } from "./config.ts";
import { findPassEntries, passCommandLine } from "./pass-store.ts";
import { identityFileBlocks, resolveHost, type SshConfigOptions } from "./ssh-config.ts";
import type { ToolError } from "./tool-result.ts";

export interface HostsOptions {
  readonly ssh: SshConfigOptions;
  readonly passStore: string;
  /** Whether a Connection to the alias is open; fails when its control socket cannot be checked. */
  readonly isConnectionOpen: (alias: string) => Effect.Effect<boolean, ToolError, FileSystem.FileSystem>;
}

/**
 * One entry of the `ssh_hosts` result. Field names are what the agent sees, in this order. An alias that cannot be
 * connected to, or whose `pass` entry cannot be looked up, has a `problem`, and only the fields known before it. An
 * alias whose Connection's control socket cannot be checked also has a `problem`, after any other.
 */
export interface HostListing {
  readonly host: string;
  readonly login_user?: string;
  /** `hostname:port`. */
  readonly address?: string;
  /** The `ProxyJump` or `ProxyCommand`; absent when unset. */
  readonly via?: string;
  readonly sudo_allowed: boolean;
  readonly connection_open: boolean;
  readonly login_method?: "key-only" | "keys" | "keys then password";
  /** Only for `key-only` and `keys`: what that login method means for login and sudo. */
  readonly login_note?: string;
  /** Only when two or more `pass` entries match: then "ambiguous", and `pass_entries` lists them. */
  readonly pass_entry?: "ambiguous";
  readonly pass_entries?: ReadonlyArray<string>;
  readonly problem?: string;
}

/** The login method of a key-only Host, whose own block sets `IdentityFile` in `files`, and what to change for password login. */
const keyOnly = (files: ReadonlyArray<string>) => ({
  login_method: "key-only" as const,
  login_note:
    `Its own Host ${identityFileBlocks(files)} IdentityFile: password login is off, and its pass entry is never read for login. ` +
    `For password login, take IdentityFile out of ${files.length === 1 ? "that block" : "those blocks"} (an IdentityFile in a Host * block does not turn password login off).`,
});

/** The login method of a Host that is not key-only, from the `pass` entries that match it, with a note when there is none. */
const loginWith = (alias: string, loginUser: string, entries: ReadonlyArray<string>, passStore: string) =>
  entries.length === 0
    ? {
        login_method: "keys" as const,
        login_note:
          `No pass entry named ${alias}/${loginUser}, or ending with /${alias}/${loginUser}, exists: ssh_connect offers no password, ` +
          `and the sudo tools fail. For password login or sudo, the Operator adds that entry: ${passCommandLine(passStore, "insert", `${alias}/${loginUser}`)}.`,
      }
    : { login_method: "keys then password" as const };

const describeHost = (
  entry: AllowlistEntry,
  options: HostsOptions,
  connectionOpen: boolean,
): Effect.Effect<HostListing, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const base = { host: entry.alias };
    const tail = { sudo_allowed: entry.sudo, connection_open: connectionOpen };
    const resolved = yield* Effect.result(resolveHost(entry.alias, options.ssh));
    if (resolved._tag === "Failure") return { ...base, ...tail, problem: resolved.failure.message };
    const host = resolved.success;
    if (!host.explicitUser) {
      const problem = `~/.ssh/config sets no User for '${entry.alias}' in the Host's own block or in a 'Host *' block, and ssh would log in as the local username. ssh_connect will refuse it. The Operator adds 'User <name>' to the Host's own block.`;
      return { ...base, ...host.route, ...tail, problem };
    }
    const found = yield* Effect.result(findPassEntries(options.passStore, entry.alias, host.loginUser));
    if (found._tag === "Failure") {
      const problem = `${found.failure.message} ssh_connect (unless the Host is key-only) and the sudo tools will fail rather than act as if there were none.`;
      const loginMethod = host.identityFileIn.length > 0 ? keyOnly(host.identityFileIn) : {};
      return { ...base, login_user: host.loginUser, ...host.route, ...tail, ...loginMethod, problem };
    }
    const entries = found.success;
    // Listed only when ambiguous: the login method already says whether there is one.
    const passEntry = entries.length > 1 ? { pass_entry: "ambiguous" as const, pass_entries: entries } : {};
    return {
      ...base,
      login_user: host.loginUser,
      ...host.route,
      ...tail,
      ...(host.identityFileIn.length > 0 ? keyOnly(host.identityFileIn) : loginWith(entry.alias, host.loginUser, entries, options.passStore)),
      ...passEntry,
    };
  });

const listHost = (entry: AllowlistEntry, options: HostsOptions): Effect.Effect<HostListing, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const open = yield* Effect.result(options.isConnectionOpen(entry.alias));
    if (open._tag === "Success") return yield* describeHost(entry, options, open.success);
    const listing = yield* describeHost(entry, options, true);
    return { ...listing, problem: listing.problem === undefined ? open.failure.message : `${listing.problem} ${open.failure.message}` };
  });

/** The `ssh_hosts` result: one entry per Allowlist alias, in the order of the config file. */
export const listHosts = (
  config: Config,
  options: HostsOptions,
): Effect.Effect<ReadonlyArray<HostListing>, never, FileSystem.FileSystem> =>
  Effect.forEach(config.hosts, (entry) => listHost(entry, options), { concurrency: 8 });
