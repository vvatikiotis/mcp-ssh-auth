/**
 * A throwaway `pass` store, encrypted with a throwaway gpg key that has no passphrase. Never touches the
 * Operator's ~/.gnupg or ~/.password-store.
 *
 * Isolation (Linux): the keyring lives in a non-default GNUPGHOME, so its gpg-agent gets its own socket
 * (`/run/user/<uid>/gnupg/d.<hash>/`). Faking HOME alone is not enough: gpg would then use the default
 * socket, which is the Operator's own agent. Because `pass` runs with only HOME, PATH and PASSWORD_STORE_DIR,
 * the keyring reaches gpg through a wrapper script named `gpg`, given to the MCP server as `gpg_path`.
 */
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TestPassStore {
  /** The `pass` store: `pass_store` in config.yaml. */
  readonly store: string;
  /** The gpg wrapper: `gpg_path` in config.yaml. */
  readonly gpgPath: string;
  /** Add an entry with exactly these contents. */
  readonly insert: (entry: string, contents: string) => void;
  readonly stop: () => Promise<void>;
}

export async function startPassStore(): Promise<TestPassStore> {
  const dir = await mkdtemp(join(tmpdir(), "sst-pass-"));
  const gnupgHome = join(dir, "gnupg-test");
  const store = join(dir, "store");
  const bin = join(dir, "bin");
  await mkdir(gnupgHome, { mode: 0o700 });
  await mkdir(bin, { mode: 0o700 });
  const env = { PATH: "/usr/bin:/bin", HOME: dir, GNUPGHOME: gnupgHome, PASSWORD_STORE_DIR: store };
  const gpg = (...args: string[]) => execFileSync("/usr/bin/gpg", args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const stopAgent = () => execFileSync("/usr/bin/gpgconf", ["--kill", "gpg-agent"], { env, stdio: "ignore" });
  try {
    const socket = execFileSync("/usr/bin/gpgconf", ["--list-dirs", "agent-socket"], { env, encoding: "utf8" });
    // The Operator's agent socket has no `d.<hash>` folder; refuse to go on if this keyring would use it.
    if (process.platform === "linux" && !socket.includes("/d.")) throw new Error(`not an isolated gpg-agent socket: ${socket}`);
    const quiet = ["--batch", "--quiet", "--pinentry-mode", "loopback", "--passphrase", ""];
    gpg(...quiet, "--quick-gen-key", "ssh-secrets-mcp test <test@example.invalid>", "ed25519", "cert,sign", "0");
    const fpr = /^fpr:+([0-9A-F]+):/m.exec(gpg("--list-keys", "--with-colons"))?.[1];
    if (!fpr) throw new Error("no test key");
    gpg(...quiet, "--quick-add-key", fpr, "cv25519", "encr", "0");
    execFileSync("/usr/bin/pass", ["init", fpr], { env, stdio: "ignore" });
    const gpgPath = join(bin, "gpg");
    await writeFile(gpgPath, `#!/bin/sh\nGNUPGHOME='${gnupgHome}' exec /usr/bin/gpg "$@"\n`);
    await chmod(gpgPath, 0o755);
    return {
      store,
      gpgPath,
      insert: (entry, contents) => {
        execFileSync("/usr/bin/pass", ["insert", "-m", entry], { env, input: contents, stdio: ["pipe", "ignore", "ignore"] });
      },
      stop: async () => {
        stopAgent();
        await rm(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    stopAgent();
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
