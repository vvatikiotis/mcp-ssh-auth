/** The step that `features/api.feature` and `features/tools.feature` share: the error on a socket that cannot be checked. */
import { Then } from "quickpickle";
import { expectForwardSocketError, type ForwardWorld } from "./api-forward.ts";
import type { DocString } from "./example-hosts.ts";
import { expectExampleError, type UncheckedSocketWorld } from "./tools-control-socket.ts";

Then("on example-host-2, with the error code `EACCES`, the error is:", (world: ForwardWorld & UncheckedSocketWorld, error: DocString) => {
  if (world.info.tags.includes("@area-api")) expectForwardSocketError(world, error);
  else expectExampleError(world, error);
});
