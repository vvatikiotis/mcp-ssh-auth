import { type ChildProcess, type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { Effect } from "effect";
import { codeOrMessage, errorCode } from "./files.ts";
import { TailBuffer } from "./tail-buffer.ts";

/** Combined stdout and stderr keep only their last 1 MB, so a long run cannot exhaust memory. */
export const KEPT_OUTPUT_BYTES = 1_048_576;
/** After SIGTERM to the process group, SIGKILL follows this long after, unless the group is gone by then. */
const KILL_GRACE_MS = 3_000;
/** During the kill grace, check this often whether the process group is gone. */
const GROUP_CHECK_MS = 100;
/** After the child exits, wait this long for its pipes to close before giving up on them. */
const PIPE_GRACE_MS = 500;

export interface RunResult {
  /** The exit code; `null` when a signal ended the process, or when it did not start (`notStarted`). */
  readonly code: number | null;
  /** stdout and stderr combined: the last KEPT_OUTPUT_BYTES. */
  readonly out: string;
  /** True if `out` lost its beginning. */
  readonly outTruncated: boolean;
  /** The last KEPT_OUTPUT_BYTES of stderr alone. */
  readonly stderr: string;
  /** The last KEPT_OUTPUT_BYTES of stdout alone; empty with `stdoutLimit`. */
  readonly stdoutTail: string;
  /** The bytes that `out`, `stdoutTail` and `stderr` decode as UTF-8, for the withheld check. */
  readonly bytes: { readonly out: Buffer; readonly stdoutTail: Buffer; readonly stderr: Buffer };
  readonly timedOut: boolean;
  /** Set when the program did not start: Node's reason, such as `spawn E2BIG`. `code` is then `null`, with no signal. */
  readonly notStarted?: string;
  /** With `stdoutLimit`: stdout alone, as bytes, cut at the limit; `out` then holds stderr only. */
  readonly stdout?: Buffer;
  /** With `stdoutLimit`: stdout passed the limit, so the process was ended. */
  readonly stdoutOverLimit?: boolean;
}

export interface RunOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  /** Called with each complete line of stderr, as it arrives. */
  readonly onStderrLine?: (line: string) => void;
  /** Aborting it ends the process (and its process group), as a timeout does, but without setting `timedOut`. */
  readonly kill?: AbortSignal;
  /** Written to the child's stdin, which is then closed. Unset: stdin is closed at once. */
  readonly input?: Uint8Array;
  /** Keep stdout apart, as bytes, up to this many; past it the process is ended. */
  readonly stdoutLimit?: number;
  /** Writes one line to the MCP server's stderr: ending the process group failed for a reason other than it being gone. */
  readonly warn: (line: string) => void;
}

const endedButRefused = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Signal the child's whole process group (it runs detached, as its leader). A signal that fails because the child has
 * already ended is no failure; any other failure writes one line through `warn`. macOS answers EPERM for the group of a
 * child that ended and that Node has not reaped yet, but not for the child itself.
 */
const killGroup = ({ pid }: ChildProcess, signal: NodeJS.Signals, warn: (line: string) => void) => {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch (e) {
    const code = errorCode(e);
    if (code === "ESRCH" || (code === "EPERM" && endedButRefused(pid))) return;
    warn(`ssh-secrets-mcp: could not send ${signal} to process group ${pid}: ${codeOrMessage(e)}`);
  }
};

const groupGone = (child: ChildProcess): boolean => {
  if (child.pid === undefined) return true;
  try {
    process.kill(-child.pid, 0);
    return false;
  } catch (e) {
    return errorCode(e) === "ESRCH";
  }
};

/**
 * Start the program. Node reports some failures of the OS to start it (`ENOENT`) through the child's "error" event, and
 * throws the others, such as `E2BIG` for arguments that are too long: those are returned. Any other error is a bug and
 * is thrown.
 */
const start = (cmd: string, args: ReadonlyArray<string>, options: RunOptions): ChildProcessByStdio<Writable | null, Readable, Readable> | Error => {
  try {
    return options.input === undefined
      ? spawn(cmd, args, { env: options.env, detached: true, stdio: ["ignore", "pipe", "pipe"] })
      : spawn(cmd, args, { env: options.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  } catch (e) {
    if (e instanceof Error && "syscall" in e) return e;
    throw e;
  }
};

const hasPipes = (child: ChildProcess) => child.stdout !== undefined && child.stderr !== undefined;

const didNotStart = ({ message }: Error): RunResult => {
  const line = `${message}\n`;
  const bytes = { out: Buffer.from(line), stdoutTail: Buffer.alloc(0), stderr: Buffer.from(line) };
  return { code: null, out: line, outTruncated: false, stderr: line, stdoutTail: "", bytes, timedOut: false, notStarted: message };
};

/**
 * Run a program and collect its output. The child leads its own process group, so a timeout or an
 * interruption (the tool call was aborted) also ends its children. The Effect ends when the child exits,
 * plus a short grace for the pipes, even if a surviving grandchild still holds them open.
 */
export const runProcess = (cmd: string, args: ReadonlyArray<string>, options: RunOptions): Effect.Effect<RunResult> =>
  Effect.callback<RunResult>((resume) => {
    const child = start(cmd, args, options);
    if (child instanceof Error) {
      resume(Effect.succeed(didNotStart(child)));
      return;
    }
    if (!hasPipes(child)) {
      child.once("error", (error) => resume(Effect.succeed(didNotStart(error))));
      return;
    }
    if (options.input !== undefined && child.stdin) {
      // The child may exit without reading all of it (a refused transfer): that is not an error here.
      child.stdin.on("error", () => {});
      child.stdin.end(options.input);
    }
    const out = new TailBuffer(KEPT_OUTPUT_BYTES);
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stdoutOverLimit = false;
    const stderr = new TailBuffer(KEPT_OUTPUT_BYTES);
    const stdoutTail = new TailBuffer(KEPT_OUTPUT_BYTES);
    let timedOut = false;
    let settled = false;
    let graceTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const killAfterGrace = (left: number) => {
      killTimer = setTimeout(
        () => {
          if (groupGone(child)) return;
          if (left <= GROUP_CHECK_MS) killGroup(child, "SIGKILL", options.warn);
          else killAfterGrace(left - GROUP_CHECK_MS);
        },
        Math.min(left, GROUP_CHECK_MS),
      );
      killTimer.unref();
    };
    const terminate = () => {
      killGroup(child, "SIGTERM", options.warn);
      if (killTimer === undefined) killAfterGrace(KILL_GRACE_MS);
    };
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            terminate();
          }, options.timeoutMs);
    const finish = (code: number | null, notStarted?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      child.stdout.destroy();
      child.stderr.destroy();
      const stdout = options.stdoutLimit === undefined ? {} : { stdout: Buffer.concat(stdoutChunks), stdoutOverLimit };
      const failure = notStarted === undefined ? {} : { notStarted };
      resume(
        Effect.succeed({
          code,
          out: out.text(),
          outTruncated: out.truncated,
          stderr: stderr.text(),
          stdoutTail: stdoutTail.text(),
          bytes: { out: out.bytes(), stdoutTail: stdoutTail.bytes(), stderr: stderr.bytes() },
          timedOut,
          ...failure,
          ...stdout,
        }),
      );
    };
    let partialLine = "";
    child.stdout.on("data", (d: Buffer) => {
      const limit = options.stdoutLimit;
      if (limit === undefined) {
        stdoutTail.push(d);
        out.push(d);
        return;
      }
      if (stdoutOverLimit) return;
      if (stdoutBytes + d.length > limit) {
        stdoutOverLimit = true;
        terminate();
        return;
      }
      stdoutChunks.push(d);
      stdoutBytes += d.length;
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr.push(d);
      out.push(d);
      if (!options.onStderrLine) return;
      const lines = (partialLine + d.toString("utf8")).split("\n");
      partialLine = lines.pop() ?? "";
      for (const line of lines) options.onStderrLine(line);
    });
    options.kill?.addEventListener("abort", () => {
      if (!settled) terminate();
    });
    child.on("error", (error) => {
      stderr.push(Buffer.from(`${error.message}\n`));
      out.push(Buffer.from(`${error.message}\n`));
      finish(null, child.pid === undefined ? error.message : undefined);
    });
    child.on("exit", (code) => {
      graceTimer = setTimeout(() => finish(code), PIPE_GRACE_MS);
    });
    child.on("close", (code) => finish(code));
    return Effect.sync(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      terminate();
    });
  });
