import { join } from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, FileSystem } from "effect";
import { expect, test } from "vitest";
import { readText } from "../src/files.ts";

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
