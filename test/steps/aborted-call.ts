/** The step that `features/api.feature` and `features/credentials.feature` share: the abort of a tool call. */
import { When } from "quickpickle";
import { abortApiCalls } from "./api-failures.ts";
import { abortReads } from "./credentials.ts";

type World = Parameters<typeof abortApiCalls>[0] & Parameters<typeof abortReads>[0];

When("the tool call is aborted", (world: World) => (world.info.tags.includes("@area-api") ? abortApiCalls(world) : abortReads(world)));
