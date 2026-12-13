import { readdir } from "node:fs/promises";
import { Effect } from "effect";

/**
 * The SSH/sudo entries of a Host in the `pass` store: every entry named `<alias>/<login-user>` or
 * ending with `/<alias>/<login-user>`. Only file names are read; nothing is decrypted.
 */
export const findPassEntries = (store: string, alias: string, loginUser: string): Effect.Effect<ReadonlyArray<string>> =>
  Effect.promise(async () => {
    const files = await readdir(store, { recursive: true }).catch(() => [] as string[]);
    const suffix = `/${alias}/${loginUser}.gpg`;
    return files
      .filter((f) => !f.startsWith(".git") && `/${f}`.endsWith(suffix))
      .map((f) => f.slice(0, -".gpg".length))
      .sort();
  });
