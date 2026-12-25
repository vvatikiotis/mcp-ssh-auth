import { join } from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, FileSystem } from "effect";

const toolsFeature = join(import.meta.dirname, "..", "features", "tools.feature");

/** The table of `id-tools-list` in features/tools.feature: each of the MCP server's tools and its default approval. */
export async function approvalsTable(): Promise<Array<{ tool: string; approval: string }>> {
  const feature = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return yield* fs.readFileString(toolsFeature);
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  );
  const scenario = feature.split("@id-tools-list ")[1]?.split("@id-")[0] ?? "";
  return scenario.split("\n").flatMap((line) => {
    const [, tool, approval] = /^\s*\| `([a-z_]+)[(`].*\| (allow|ask) *\|$/.exec(line) ?? [];
    return tool === undefined || approval === undefined ? [] : [{ tool, approval }];
  });
}
