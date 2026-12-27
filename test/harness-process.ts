/** An MCP server process started as a harness starts it: a child of the test, which talks MCP to it over its stdio. */
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { type CallToolResult, CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { Effect } from "effect";

export interface HarnessProcess {
  readonly pid: number;
  /** Whether it answered the MCP `initialize`. False: it ended, or it gave no answer in 15 s and was killed. */
  readonly started: Promise<boolean>;
  /** Its exit status, once it ended and its output was read; null when a signal ended it. */
  readonly ended: Promise<number | null>;
  /** Everything it wrote so far. */
  readonly output: { readonly stdout: string; readonly stderr: string };
  readonly client: Client;
  readonly callTool: (name: string, args?: Record<string, unknown>) => Promise<CallToolResult>;
  readonly signal: (signal: NodeJS.Signals) => void;
  /** Close its stdin, as a harness that exits does. */
  readonly closeStdin: () => void;
  /** End it, with SIGKILL when it does not end by itself. */
  readonly stop: () => Promise<void>;
}

const START_LIMIT_MS = 15_000;

/** Start `node` with these arguments and exactly this environment, and initialize an MCP session. */
export const startHarnessProcess = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>>): HarnessProcess => {
  const child = spawn(process.execPath, args, { env, stdio: "pipe" });
  const output = { stdout: "", stderr: "" };
  const messages = new ReadBuffer();
  const transport: Transport = {
    start: () => Promise.resolve(),
    send: (message) => {
      child.stdin.write(serializeMessage(message));
      return Promise.resolve();
    },
    close: () => {
      child.stdin.end();
      return Promise.resolve();
    },
  };
  child.stdin.on("error", () => {});
  child.stderr.on("data", (chunk: Buffer) => (output.stderr += chunk.toString()));
  child.stdout.on("data", (chunk: Buffer) => {
    output.stdout += chunk.toString();
    messages.append(chunk);
    for (let message = messages.readMessage(); message !== null; message = messages.readMessage()) transport.onmessage?.(message);
  });
  const ended = new Promise<number | null>((resolve) => {
    child.on("close", (status) => {
      transport.onclose?.();
      resolve(status);
    });
  });
  const client = new Client({ name: "test", version: "0" });
  const started = client.connect(transport, { timeout: START_LIMIT_MS }).then(
    () => true,
    () => {
      child.kill("SIGKILL");
      return false;
    },
  );
  return {
    pid: child.pid ?? -1,
    started,
    ended,
    output,
    client,
    callTool: async (name, args = {}) => CallToolResultSchema.parse(await client.callTool({ name, arguments: args })),
    signal: (signal) => {
      child.kill(signal);
    },
    closeStdin: () => {
      child.stdin.end();
    },
    stop: async () => {
      child.kill("SIGTERM");
      const kill = Effect.sync(() => {
        child.kill("SIGKILL");
      });
      await Effect.runPromise(Effect.promise(() => ended).pipe(Effect.asVoid, Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => kill })));
      await ended;
    },
  };
};
