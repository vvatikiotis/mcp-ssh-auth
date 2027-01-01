/**
 * Step definitions of `features/process.feature` on the signal that stops a local program. The program stands in for the
 * ssh client of an `ssh_get`: it prints one byte more than the size limit, so the MCP server sends SIGTERM to its process
 * group at the last byte, and SIGKILL 3 s later if the group is still there.
 *
 * `process.kill`, which is the OS's kill(2), is watched. To signal a program that has ended, the watch first waits until
 * the program is a zombie; the thread that could reap it waits too. macOS then refuses the signal itself. Linux does not,
 * so there the watch gives the answer of macOS. The OS refuses no signal to a running program of the same user, so the
 * watch gives that answer too, for the process group and for the program.
 */
import { spawnSync } from "node:child_process";
import { Effect } from "effect";
import { Given, Then, When } from "quickpickle";
import { expect, vi } from "vitest";
import { connectExampleHost4 } from "../api-server.ts";
import { type Fixture, textOf } from "../fixture.ts";
import type { ProgramsWorld } from "./example-hosts.ts";
import { type ProgramWatch, startOnLocalSshd, watchPrograms } from "./tool-calls.ts";

type Signal = "SIGTERM" | "SIGKILL";

interface World extends ProgramsWorld {
  f: Fixture;
  watch: ProgramWatch;
  ended: ReadonlyArray<Stopped>;
}

/** What kill(2) answers for a signal, or for 0, which only asks: an error code, or nothing when it does as usual. */
type Answer = (signal: Signal | 0, pid: number, kill: typeof process.kill) => string | undefined;

interface Stopped {
  readonly sent: ReadonlyArray<{ readonly signal: Signal; readonly group: number }>;
  /** What the MCP server wrote to stderr meanwhile. */
  readonly lines: ReadonlyArray<string>;
}

const TOO_MUCH = "head -c 104857601 /dev/zero";
const STILL_RUNS = `${TOO_MUCH}; exec sleep 30`;
/** The MCP server writes any line on a signal in less than this. */
const LONG_AFTER_MS = 500;
/** A program whose signal was refused ends by itself after this. */
const SOON_MS = 10;

const waitUntilEnded = (pid: number) => {
  const state = () => spawnSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
  for (let tries = 0; !state().startsWith("Z"); tries += 1) {
    if (tries === 200) throw new Error(`the program ${pid} did not end: ${state()}`);
    spawnSync("/bin/sleep", ["0.05"]);
  }
};

const stopDownload = async ({ f, watch }: World, script: string, answer: Answer): Promise<Stopped> => {
  const sent: Stopped["sent"][number][] = [];
  const before = f.warnings.length;
  const kill = process.kill.bind(process);
  const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (signal !== 0 && signal !== "SIGTERM" && signal !== "SIGKILL") throw new Error(`signal ${signal}`);
    if (signal !== 0) sent.push({ signal, group: -pid });
    const code = answer(signal, pid, kill);
    if (code === undefined) return kill(pid, signal);
    throw Object.assign(new Error(`kill ${code}`), { code, syscall: "kill" });
  });
  watch.replace(() => script);
  try {
    const result = await f.callTool("ssh_get", { host: "example-host-4", remote_path: "/srv/grows", local_path: "grows" });
    expect(textOf(result)).toMatch(/^ssh_get from example-host-4:\/srv\/grows failed: the file grew past the 100 MB limit during the download\./);
    await Effect.runPromise(Effect.sleep(LONG_AFTER_MS));
  } finally {
    spy.mockRestore();
    watch.replace(() => undefined);
  }
  return { sent, lines: f.warnings.slice(before) };
};

Given("the MCP server sends a signal to stop a local program that it started", async (world: World) => {
  const { f, local } = await startOnLocalSshd(world, []);
  await connectExampleHost4(f, local);
  world.f = f;
  world.watch = watchPrograms(world);
});

const refusedAsEnded: Answer = (signal, pid, kill) => {
  if (signal === 0) return undefined;
  waitUntilEnded(-pid);
  if (process.platform === "darwin") expect(() => kill(pid, signal), "the answer of macOS").toThrow("EPERM");
  return "EPERM";
};

const alreadyGone: Answer = (signal, pid) => {
  if (signal === 0) return undefined;
  waitUntilEnded(-pid);
  return "ESRCH";
};

When("the signal fails because that program has already ended", async (world: World) => {
  world.ended = [await stopDownload(world, `exec ${TOO_MUCH}`, refusedAsEnded), await stopDownload(world, `exec ${TOO_MUCH}`, alreadyGone)];
});

Then("the MCP server writes nothing to stderr", ({ ended }: World) => {
  for (const { sent, lines } of ended) {
    expect(sent.map(({ signal }) => signal)).toEqual(["SIGTERM"]);
    expect(lines).toEqual([]);
  }
});

const refusedWhileRunning = (code: string, last: Signal): Answer => {
  let running = true;
  return (signal, pid, kill) => {
    if (!running) return undefined;
    if (signal === last) {
      void Effect.runPromise(Effect.sleep(SOON_MS)).then(() => {
        running = false;
        kill(pid, "SIGKILL");
      });
    }
    return code;
  };
};

Then("for any other failure it writes one line to stderr naming the signal, the process group and the error code", async (world: World) => {
  const cases = [
    { code: "EPERM", last: "SIGTERM", signals: ["SIGTERM"] },
    { code: "EPERM", last: "SIGKILL", signals: ["SIGTERM", "SIGKILL"] },
    { code: "EINVAL", last: "SIGTERM", signals: ["SIGTERM"] },
  ] as const;
  for (const { code, last, signals } of cases) {
    const { sent, lines } = await stopDownload(world, STILL_RUNS, refusedWhileRunning(code, last));
    expect(sent.map(({ signal }) => signal)).toEqual(signals);
    expect(lines).toEqual(sent.map(({ signal, group }) => `ssh-secrets-mcp: could not send ${signal} to process group ${group}: ${code}`));
  }
});
