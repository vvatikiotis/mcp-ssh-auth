/**
 * The steps on a socket that cannot be checked that `features/api.feature`, `features/tools.feature` and
 * `features/unreadable.feature` share.
 */
import { Then } from "quickpickle";
import { expectForwardSocketError, type ForwardWorld } from "./api-forward.ts";
import type { DocString } from "./example-hosts.ts";
import { expectExampleError, expectUsable, type UncheckedSocketWorld, type UsableWorld } from "./tools-control-socket.ts";
import { expectConnectionError, expectCountedAsOpen, type SocketWorld } from "./unreadable-control-socket.ts";

Then("on example-host-2, with the error code `EACCES`, the error is:", (world: ForwardWorld & UncheckedSocketWorld & SocketWorld, error: DocString) => {
  if (world.info.tags.includes("@area-api")) expectForwardSocketError(world, error);
  else if (world.info.tags.includes("@area-unreadable")) expectConnectionError(world, error);
  else expectExampleError(world, error);
});

Then("the MCP server still counts the Connection as open", (world: UsableWorld & SocketWorld) =>
  world.info.tags.includes("@area-unreadable") ? expectCountedAsOpen(world) : expectUsable(world),
);
