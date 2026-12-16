import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Path } from "effect";

/**
 * Copies what the installers run on (scripts/, src/, harness/, package.json) into the new folder `dest`, with
 * node_modules linked to this repository's, so a test can break a shipped harness file and run the copied installer.
 * Returns the copy's real path, the one the copied installer names in its messages (on macOS, /var is a link to /private/var).
 */
export const copyRepo = (dest: string): Promise<string> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const repo = path.join(import.meta.dirname, "..");
    yield* fs.makeDirectory(dest, { recursive: true });
    for (const part of ["scripts", "src", "harness", "package.json"]) yield* fs.copy(path.join(repo, part), path.join(dest, part));
    yield* fs.symlink(path.join(repo, "node_modules"), path.join(dest, "node_modules"));
    return yield* fs.realPath(dest);
  }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);
