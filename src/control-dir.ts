import { randomBytes } from "node:crypto";
import { connect, createServer, type Server } from "node:net";
import { join } from "node:path";
import { Clock, Data, Effect, FileSystem, Option } from "effect";
import { nodeError } from "./files.ts";
import { runProcess } from "./run-process.ts";
import { SAFE_PATH, SSH_BIN } from "./ssh-config.ts";

/** The control socket folder of the OS user `uid`. */
export const controlDirPath = (uid: number) => `/tmp/ssh-secrets-mcp-${uid}`;

/**
 * The socket in each subfolder that its process listens on while it runs. The kernel stops it answering when the
 * process ends, even on SIGKILL, so another process can tell a running one from an ended one, whatever became of
 * the ended one's process ID.
 */
export const ALIVE_SOCKET = "alive";

export interface ControlDir {
  /** The control socket folder, shared by every MCP server process of this OS user. */
  readonly path: string;
  /** This process's own subfolder of it: every socket of this process is in here. */
  readonly subfolder: string;
  /** A new path for a master's control socket: random, so it cannot be predicted and differs on every start. */
  readonly controlSocketPath: () => string;
  /** A new path for an API forward's socket, likewise random. */
  readonly forwardSocketPath: () => string;
  /** The process is exiting, its Connections closed: stop answering on the alive socket and remove the subfolder. */
  readonly remove: () => Effect.Effect<void>;
}

/** The control socket folder cannot be used. */
export class ControlDirError extends Data.TaggedError("ControlDirError")<{ readonly message: string; readonly cause?: unknown }> {}

/**
 * 12 random bytes as 16 base64url characters. Short, so a socket path (subfolder, prefix and name) stays within the
 * 104-byte macOS limit even with `/private` in front and ssh's 17-character temporary suffix after it.
 */
const randomName = () => randomBytes(12).toString("base64url");

/** Name prefixes, so a process cleaning up an ended one's subfolder sends `ssh -O exit` to control sockets only. */
const CONTROL_PREFIX = "ctl-";
const FORWARD_PREFIX = "fwd-";

/**
 * A subfolder is built under a name starting with this, then renamed into place once its alive socket listens.
 * Other processes leave such a folder alone while it is young (see `HALF_BUILT_AGE_MS`), so a subfolder is never
 * taken for an ended process's while it is being made; an older one whose process has ended is removed.
 */
export const BUILDING_PREFIX = ".";

/** A half-built subfolder last changed this long ago or less may still be being built, so it is left alone. */
const HALF_BUILT_AGE_MS = 60_000;

/** `ssh -O exit` talks to a local socket only; it should return at once. */
const EXIT_TIMEOUT_MS = 10_000;
/** A running process answers on its alive socket at once; one that does not answer in time is left alone. */
const ALIVE_TIMEOUT_MS = 2_000;

/**
 * On macOS a running process refuses a check when its alive socket's listen queue is full, so a refused check is
 * tried again: this many checks in all, this far apart.
 */
const ALIVE_CHECKS = 3;
const ALIVE_RETRY_MS = 100;

/** One check of a subfolder's alive socket. */
const checkAlive = (subfolder: string) =>
  new Promise<"answered" | "refused" | "gone" | "other">((resolve) => {
    const socket = connect(join(subfolder, ALIVE_SOCKET));
    const done = (result: "answered" | "refused" | "gone" | "other") => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => done("other"), ALIVE_TIMEOUT_MS);
    socket.on("connect", () => done("answered"));
    socket.on("error", (e: NodeJS.ErrnoException) =>
      done(e.code === "ECONNREFUSED" ? "refused" : e.code === "ENOENT" ? "gone" : "other"),
    );
  });

/**
 * Whether the process of a subfolder has ended: its alive socket is gone (at once, on any check), or all
 * `ALIVE_CHECKS` checks, `ALIVE_RETRY_MS` apart, are refused. Anything else (a check answered, a timeout, another
 * error) counts as running, so that subfolder is left alone.
 */
const hasEnded = async (subfolder: string) => {
  for (let check = 1; ; check++) {
    const result = await checkAlive(subfolder);
    if (result !== "refused") return result === "gone";
    if (check === ALIVE_CHECKS) return true;
    await new Promise((resolve) => setTimeout(resolve, ALIVE_RETRY_MS));
  }
};

/** Close the Connections of an ended process (each master ends its forwards with it), then remove its subfolder. */
const cleanUp = (subfolder: string, env: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const entries = yield* fs.readDirectoryEntries(subfolder).pipe(Effect.orElseSucceed((): FileSystem.DirectoryEntry[] => []));
    yield* Effect.forEach(
      entries.filter((e) => e.type === "Socket" && e.name.startsWith(CONTROL_PREFIX)),
      (e) =>
        runProcess(
          SSH_BIN,
          ["-F", "/dev/null", "-o", `ControlPath=${join(subfolder, e.name)}`, "-O", "exit", "--", "ssh-secrets-mcp"],
          { env: { ...env, PATH: SAFE_PATH }, timeoutMs: EXIT_TIMEOUT_MS },
        ),
      { concurrency: "unbounded", discard: true },
    );
    yield* fs.remove(subfolder, { recursive: true, force: true }).pipe(Effect.ignore);
  });

/**
 * Remove a half-built subfolder whose process has ended, unless it was last changed `HALF_BUILT_AGE_MS` ago or less:
 * another process may still be building it, before its alive socket exists. It holds no control sockets, because
 * masters start only once a subfolder is renamed into place, so there is nothing to close.
 */
const removeHalfBuilt = (folder: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const info = yield* fs.lstat(folder).pipe(Effect.orElseSucceed(() => undefined));
    const changed = info === undefined ? undefined : Option.getOrUndefined(info.mtime)?.getTime();
    if (changed === undefined || (yield* Clock.currentTimeMillis) - changed <= HALF_BUILT_AGE_MS) return;
    if (yield* Effect.promise(() => hasEnded(folder))) yield* fs.remove(folder, { recursive: true, force: true }).pipe(Effect.ignore);
  });

/**
 * Clean up the subfolder of every other process that has ended, and every half-built one left by a process that
 * ended before renaming it into place.
 */
const cleanUpEnded = (path: string, own: string, env: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const entries = yield* fs.readDirectoryEntries(path);
    yield* Effect.forEach(
      entries.filter((e) => e.type === "Directory" && join(path, e.name) !== own),
      (e) => {
        const folder = join(path, e.name);
        return e.name.startsWith(BUILDING_PREFIX)
          ? removeHalfBuilt(folder)
          : Effect.promise(() => hasEnded(folder)).pipe(
              Effect.flatMap((ended) => (ended ? cleanUp(folder, env) : Effect.void)),
            );
      },
      { concurrency: "unbounded", discard: true },
    );
  });

/** The control socket folder cannot be set up, for the reason `cause` (a Node error) gives. */
const cannotSetUp = (path: string, cause: unknown) =>
  new ControlDirError({
    message: `Control socket folder ${path} cannot be set up: ${String(cause)}. Fix that and restart the MCP server.`,
    cause,
  });

/** Create the control socket folder with mode 0700, or take over an existing folder of this user and set it to 0700. */
const takeOver = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(path, { mode: 0o700 }).pipe(Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void));
    const info = yield* fs.lstat(path);
    const owner = Option.getOrUndefined(info.uid);
    const uid = process.getuid?.();
    if (info.type !== "Directory" || owner !== uid) {
      const what =
        info.type === "SymbolicLink"
          ? "a symlink, not a folder"
          : info.type === "Directory"
            ? `a folder of uid ${owner}, not of this OS user (uid ${uid})`
            : "not a folder";
      return yield* new ControlDirError({
        message: `Control socket folder ${path} is ${what}; not using it. The Operator checks it with 'ls -ld ${path}', removes it, and restarts the MCP server, which then creates it.`,
      });
    }
    yield* fs.chmod(path, 0o700);
  });

/** Build this process's subfolder under a temporary name, listen on its alive socket, then rename it into place. */
const makeSubfolder = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const name = randomName();
    const building = join(path, `${BUILDING_PREFIX}${name}`);
    const subfolder = join(path, name);
    yield* fs.makeDirectory(building, { mode: 0o700 });
    yield* fs.chmod(building, 0o700);
    const alive = createServer((socket) => socket.destroy());
    yield* Effect.tryPromise({
      try: () =>
        new Promise<void>((resolve, reject) => {
          alive.once("error", reject);
          alive.listen(join(building, ALIVE_SOCKET), () => resolve());
        }),
      catch: (e) => cannotSetUp(path, e),
    });
    // The alive socket only shows that the process runs; it must not keep the process running.
    alive.unref();
    yield* fs.rename(building, subfolder);
    return { subfolder, alive };
  });

const closeServer = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

/**
 * Create the control socket folder with mode 0700, or take over an existing folder of this user and set it to 0700.
 * Then make this process's own subfolder, and clean up the subfolders of processes that ended without doing so,
 * including half-built ones left by processes that ended before renaming them into place. `env` is the MCP server's
 * environment, which the `ssh -O exit` of that clean-up inherits, with `PATH` set to SAFE_PATH.
 */
export const makeControlDir = (
  path: string,
  env: NodeJS.ProcessEnv,
): Effect.Effect<ControlDir, ControlDirError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { subfolder, alive } = yield* takeOver(path).pipe(
      Effect.andThen(makeSubfolder(path)),
      Effect.catchTag("PlatformError", (e) => Effect.fail(cannotSetUp(path, nodeError(e)))),
    );
    yield* cleanUpEnded(path, subfolder, env).pipe(Effect.catchCause(() => Effect.void));
    return {
      path,
      subfolder,
      controlSocketPath: () => join(subfolder, `${CONTROL_PREFIX}${randomName()}`),
      forwardSocketPath: () => join(subfolder, `${FORWARD_PREFIX}${randomName()}`),
      remove: () =>
        Effect.promise(() => closeServer(alive)).pipe(
          Effect.andThen(fs.remove(subfolder, { recursive: true, force: true }).pipe(Effect.ignore)),
        ),
    };
  });
