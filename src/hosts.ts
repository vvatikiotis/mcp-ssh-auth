import { Effect } from "effect";
import type { AllowlistEntry, Config } from "./config.ts";
import { findPassEntries } from "./pass-store.ts";
import { resolveHost, type SshConfigOptions } from "./ssh-config.ts";

export interface HostsDeps {
  readonly ssh: SshConfigOptions;
  readonly passStore: string;
  /** Whether a Connection to the alias is open. */
  readonly isConnectionOpen: (alias: string) => boolean;
}

/** One entry of the `ssh_hosts` result. Field names are what the agent sees. */
export type HostListing = Record<string, unknown>;

const listHost = (entry: AllowlistEntry, deps: HostsDeps): Effect.Effect<HostListing> =>
  Effect.gen(function* () {
    const base = { host: entry.alias };
    const tail = { sudo_allowed: entry.sudo, connection_open: deps.isConnectionOpen(entry.alias) };
    const resolved = yield* Effect.result(resolveHost(entry.alias, deps.ssh));
    if (resolved._tag === "Failure") return { ...base, ...tail, problem: resolved.failure.message };
    const host = resolved.success;
    if (!host.explicitUser) {
      const problem = `~/.ssh/config sets no User for '${entry.alias}'. ssh_connect will refuse it rather than log in as the local username.`;
      return { ...base, ...host.route, ...tail, problem };
    }
    const entries = yield* findPassEntries(deps.passStore, entry.alias, host.loginUser);
    // Listed only when ambiguous: the login method already says whether there is one.
    const passEntry = entries.length > 1 ? { pass_entry: "ambiguous", pass_entries: entries } : {};
    const loginMethod = host.keyOnly || entries.length === 0 ? "key-only" : "keys then password";
    return {
      ...base,
      login_user: host.loginUser,
      ...host.route,
      ...tail,
      login_method: loginMethod,
      ...passEntry,
    };
  });

/** The `ssh_hosts` result: one entry per Allowlist alias, in the order of the config file. */
export const listHosts = (config: Config, deps: HostsDeps): Effect.Effect<ReadonlyArray<HostListing>> =>
  Effect.forEach(config.hosts, (entry) => listHost(entry, deps), { concurrency: 8 });
