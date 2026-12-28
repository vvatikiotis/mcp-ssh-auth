/** Fake timers for limits that are too long to wait for. They stand still while a real program runs. */
import { vi } from "vitest";
import type { ScenarioWorld } from "./servers.ts";

/** The interval of an `expect.poll` on fake timers: Vitest moves them on by it at each try. */
export const NO_FAKE_TIME_PER_POLL = 0;

/** Make the timeouts set from now on fake, until `vi.useRealTimers()` or the end of the scenario. */
export const useFakeTimeouts = (world: ScenarioWorld) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  world.context.onTestFinished(() => {
    vi.useRealTimers();
  });
  let now = 0;
  const advanceTo = (ms: number) => {
    vi.advanceTimersByTime(ms - now);
    now = ms;
  };
  return { advanceTo, advanceBy: (ms: number) => advanceTo(now + ms) };
};
