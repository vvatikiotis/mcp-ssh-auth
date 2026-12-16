import { Effect } from "effect";
import type { AllowlistEntry, Config } from "./config.ts";
import { findPassEntries } from "./pass-store.ts";
import { resolveHost, type SshConfigOptions } from "./ssh-config.ts";

export interface HostsOptions {
  readonly ssh: SshConfigOptions;
  readonly passStore: string;
  /** Whether a Connection to the alias is open. */
  readonly isConnectionOpen: (alias: string) => boolean;
}

/**
 * One entry of the `ssh_hosts` result. Field names are what the agent sees, in this order. An alias that cannot be
 * connected to, or whose `pass` entry cannot be looked up, has a `problem`, and only the fields known before it.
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
  readonly login_method?: "key-only" | "keys then password";
  /** Only when two or more `pass` entries match: then "ambiguous", and `pass_entries` lists them. */
  readonly pass_entry?: "ambiguous";
  readonly pass_entries?: ReadonlyArray<string>;
  readonly problem?: string;
}

const listHost = (entry: AllowlistEntry, options: HostsOptions): Effect.Effect<HostListing> =>
  Effect.gen(function* () {
    const base = { host: entry.alias };
    const tail = { sudo_allowed: entry.sudo, connection_open: options.isConnectionOpen(entry.alias) };
    const resolved = yield* Effect.result(resolveHost(entry.alias, options.ssh));
    if (resolved._tag === "Failure") return { ...base, ...tail, problem: resolved.failure.message };
    const host = resolved.success;
    if (!host.explicitUser) {
      const problem = `~/.ssh/config sets no User for '${entry.alias}'. ssh_connect will refuse it rather than log in as the local username.`;
      return { ...base, ...host.route, ...tail, problem };
    }
    const found = yield* Effect.result(findPassEntries(options.passStore, entry.alias, host.loginUser));
    if (found._tag === "Failure") {
      const problem = `${found.failure.message} ssh_connect (unless the Host is key-only) and the sudo tools will fail rather than act as if there were none.`;
      const loginMethod = host.keyOnly ? { login_method: "key-only" as const } : {};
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
      login_method: host.keyOnly || entries.length === 0 ? "key-only" : "keys then password",
      ...passEntry,
    };
  });

/** The `ssh_hosts` result: one entry per Allowlist alias, in the order of the config file. */
export const listHosts = (config: Config, options: HostsOptions): Effect.Effect<ReadonlyArray<HostListing>> =>
  Effect.forEach(config.hosts, (entry) => listHost(entry, options), { concurrency: 8 });
