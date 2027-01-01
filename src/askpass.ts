import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, FileSystem, type PlatformError } from "effect";
import { cleanUp, nodeError } from "./files.ts";

/** The askpass helper that ssh runs for a password prompt. See the comments in the script. */
export const ASKPASS_SCRIPT = fileURLToPath(new URL("./askpass.sh", import.meta.url));

/**
 * The helper's bytes. The MCP server reads them once, when it starts: a later change to the file has no effect. A
 * failure is a defect, with the Node error: the helper is part of the MCP server.
 */
export const readAskpass: Effect.Effect<Uint8Array, never, FileSystem.FileSystem> = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFile(ASKPASS_SCRIPT);
}).pipe(Effect.catchTag("PlatformError", (e) => Effect.die(nodeError(e))));

/**
 * A private copy of the helper (`bytes`, from readAskpass) for one login, in a new folder of mode 0700 in the OS's
 * temporary folder; remove the folder afterwards. When it fails, no folder is left; `warn` gets one line if that
 * clean-up failed.
 */
export const writeAskpassCopy = (
  bytes: Uint8Array,
  warn: (line: string) => void,
): Effect.Effect<{ readonly dir: string; readonly file: string }, PlatformError.PlatformError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectory({ directory: tmpdir(), prefix: "ssh-secrets-mcp-askpass-" });
    const file = join(dir, "askpass.sh");
    yield* fs
      .writeFile(file, bytes, { mode: 0o700, flag: "wx" })
      .pipe(Effect.onError(() => cleanUp(dir, { recursive: true }, warn)));
    return { dir, file };
  });
