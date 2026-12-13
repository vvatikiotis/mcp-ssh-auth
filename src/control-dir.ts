import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Data, Effect } from "effect";

/** The control socket folder of the OS user `uid`. */
export const controlDirPath = (uid: number) => `/tmp/ssh-secrets-mcp-${uid}`;

export interface ControlDir {
  readonly path: string;
  /** A new socket path: random, so it cannot be predicted and differs on every start. */
  readonly socketPath: () => string;
}

/** The control socket folder cannot be used. */
export class ControlDirError extends Data.TaggedError("ControlDirError")<{ readonly message: string }> {}

/**
 * 12 random bytes as 16 base64url characters. Short, so a socket path stays within the 104-byte
 * macOS limit even with `/private` in front and ssh's 17-character temporary suffix after it.
 */
const randomName = () => randomBytes(12).toString("base64url");

/** Create the folder with mode 0700, or take over an existing folder of this user and set it to 0700. */
export const makeControlDir = (path: string): Effect.Effect<ControlDir, ControlDirError> =>
  Effect.tryPromise({
    try: async () => {
      await mkdir(path, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "EEXIST") throw e;
      });
      const info = await lstat(path);
      if (!info.isDirectory() || info.uid !== process.getuid?.()) {
        throw new ControlDirError({
          message: `Control socket folder ${path} is not a folder owned by this user; not using it.`,
        });
      }
      await chmod(path, 0o700);
      return { path, socketPath: () => join(path, randomName()) };
    },
    catch: (e) =>
      e instanceof ControlDirError
        ? e
        : new ControlDirError({ message: `Control socket folder ${path} cannot be created: ${String(e)}` }),
  });
