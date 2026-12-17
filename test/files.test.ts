import { join } from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, FileSystem } from "effect";
import { expect, test } from "vitest";
import { codeOf, exists, readText } from "../src/files.ts";

test("readText keeps a byte order mark at the start of a file", async () => {
  const text = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = join(yield* fs.makeTempDirectoryScoped({ prefix: "ssh-mcp-files-" }), "config");
        yield* fs.writeFile(file, new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("Host x\n")]));
        return yield* readText(file);
      }),
    ).pipe(Effect.provide(NodeFileSystem.layer)),
  );
  expect(text).toBe("\uFEFFHost x\n");
});

test("exists is false only for a missing path; a path that cannot be checked fails with its error code", async () => {
  const results = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ssh-mcp-files-" });
        const file = join(dir, "file");
        yield* fs.writeFileString(file, "x");
        const loop = join(dir, "loop");
        yield* fs.symlink(loop, loop);
        const check = (path: string) =>
          exists(path).pipe(
            Effect.map(String),
            Effect.catchTag("PlatformError", (e) => Effect.succeed(`fails: ${codeOf(e)}`)),
          );
        return {
          file: yield* check(file),
          missing: yield* check(join(dir, "missing")),
          underFile: yield* check(join(file, "child")),
          loop: yield* check(loop),
        };
      }),
    ).pipe(Effect.provide(NodeFileSystem.layer)),
  );
  expect(results).toEqual({ file: "true", missing: "false", underFile: "false", loop: "fails: ELOOP" });
});
