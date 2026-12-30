/**
 * Two ways not to wait for a limit that is too long:
 * - `useFakeTimeouts`: fake timers, which stand still while a real program runs. For the exact time of a limit.
 * - `useEndableTimeouts`: real timers, of which a step ends some at once. For what real programs do after a limit ran out.
 */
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

/** Watch the timeouts set from now on, until the end of the scenario. `end` ends each one of exactly `ms` that still runs, and says how many. */
export const useEndableTimeouts = (world: ScenarioWorld) => {
  const running = new Map<NodeJS.Timeout, { readonly ms: number | undefined; readonly run: () => void }>();
  const { setTimeout: setReal, clearTimeout: clearReal } = globalThis;
  vi.stubGlobal("setTimeout", (callback: (...args: ReadonlyArray<unknown>) => void, ms?: number, ...args: ReadonlyArray<unknown>) => {
    const run = () => {
      running.delete(timer);
      callback(...args);
    };
    const timer = setReal(run, ms);
    running.set(timer, { ms, run });
    return timer;
  });
  vi.stubGlobal("clearTimeout", (timer: NodeJS.Timeout | undefined) => {
    if (timer !== undefined) running.delete(timer);
    clearReal(timer);
  });
  world.context.onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const end = (ms: number) => {
    const ending = [...running].filter(([, timeout]) => timeout.ms === ms);
    for (const [timer, { run }] of ending) {
      clearReal(timer);
      run();
    }
    return ending.length;
  };
  return { end };
};
