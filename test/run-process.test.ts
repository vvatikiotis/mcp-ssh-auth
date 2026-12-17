/**
 * runProcess ending a program that ran out of time. The OS refusing a signal to the program's process group (EPERM,
 * as for a group that is not this user's) cannot be produced for a group the MCP server started itself, so
 * `process.kill`, the OS's kill(2), refuses it here.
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
    if (pid < 0 && signal === "SIGTERM") {
      refused = -pid;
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
