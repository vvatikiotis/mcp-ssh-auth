/**
 * runProcess when a program cannot start, and ending a program that ran out of time. The OS refusing a signal to the program's process group (EPERM,
 * as for a group that is not this user's) cannot be produced for a group the MCP server started itself, so
 * `process.kill`, the OS's kill(2), refuses it here, and refuses a signal to the program itself, as the OS does then.
 */
import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import { runProcess } from "../src/run-process.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

test("a process group that refuses SIGTERM writes one line to stderr; SIGKILL still ends the program", async () => {
  const kill = process.kill.bind(process);
  let refused: number | undefined;
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid < 0 && signal === "SIGTERM") refused = -pid;
    if ((pid < 0 && signal === "SIGTERM") || (pid === refused && signal === 0)) {
      // What Node throws when kill(2) fails with EPERM.
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM", errno: -1, syscall: "kill" });
    }
    return kill(pid, signal);
  });
  const warnings: string[] = [];
  const result = await Effect.runPromise(
    runProcess("/bin/sleep", ["30"], { env: process.env, timeoutMs: 100, warn: (line) => warnings.push(line) }),
  );
  expect(result).toMatchObject({ code: null, timedOut: true });
  expect(warnings).toEqual([`ssh-secrets-mcp: could not send SIGTERM to process group ${refused}: EPERM`]);
});

/** Records each signal sent to a process group, and what kill(2) answered: "sent" or its error code. */
const recordGroupSignals = () => {
  const kill = process.kill.bind(process);
  const sent: Array<{ readonly signal: string | number | undefined; readonly outcome: string }> = [];
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid >= 0 || signal === 0) return kill(pid, signal);
    try {
      const done = kill(pid, signal);
      sent.push({ signal, outcome: "sent" });
      return done;
    } catch (e) {
      sent.push({ signal, outcome: e instanceof Error && "code" in e ? String(e.code) : "unknown" });
      throw e;
    }
  });
  return sent;
};

test("a process group that ends on SIGTERM gets no SIGKILL after the kill grace", async () => {
  const sent = recordGroupSignals();
  const result = await Effect.runPromise(
    runProcess("/bin/sleep", ["30"], { env: process.env, timeoutMs: 100, warn: () => {} }),
  );
  expect(result).toMatchObject({ code: null, timedOut: true });
  await Effect.runPromise(Effect.sleep("3500 millis"));
  expect(sent.map((s) => s.signal)).toEqual(["SIGTERM"]);
});

test("a process group that outlives its leader gets SIGKILL after the kill grace", async () => {
  const sent = recordGroupSignals();
  // The leader ends on SIGTERM; the sleep it started, in the same process group, ignores SIGTERM.
  const result = await Effect.runPromise(
    runProcess("/bin/sh", ["-c", `sh -c 'trap "" TERM; exec sleep 30' & wait`], {
      env: process.env,
      timeoutMs: 300,
      warn: () => {},
    }),
  );
  expect(result).toMatchObject({ timedOut: true });
  await vi.waitFor(() => expect(sent).toContainEqual({ signal: "SIGKILL", outcome: "sent" }), { timeout: 5_000 });
});

test("a program that does not exist gives the reason it did not start", async () => {
  const result = await Effect.runPromise(runProcess("/nonexistent/ssh", [], { env: process.env, warn: () => {} }));
  expect(result).toMatchObject({ code: null, timedOut: false, notStarted: "spawn /nonexistent/ssh ENOENT" });
});

test("a program with arguments too long for the OS gives the reason it did not start", async () => {
  const result = await Effect.runPromise(runProcess("/bin/echo", ["a".repeat(4_000_000)], { env: process.env, warn: () => {} }));
  expect(result).toMatchObject({ code: null, timedOut: false, notStarted: "spawn E2BIG" });
});

test("a program that a signal ends did start", async () => {
  const result = await Effect.runPromise(runProcess("/bin/sh", ["-c", "kill -KILL $$"], { env: process.env, warn: () => {} }));
  expect(result.code).toBeNull();
  expect(result.notStarted).toBeUndefined();
});
