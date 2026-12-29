/** The step that `features/sudo.feature` and `features/transfer.feature` share: the write step of `ssh_put_sudo`. */
import { Given } from "quickpickle";
import { givenRecordedWriteStep, type SudoWorld } from "./sudo.ts";
import { givenWriteStep, type ReadWorld } from "./transfer-read.ts";

Given("the write step of `ssh_put_sudo`", (world: SudoWorld & ReadWorld) =>
  world.info.tags.includes("@area-transfer") ? givenWriteStep(world) : givenRecordedWriteStep(world),
);
