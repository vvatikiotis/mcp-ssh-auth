/**
 * What the step files of `features/unreadable.feature` share: how a file or a folder comes to be missing, or to exist but
 * not be readable, and what the calls did meanwhile.
 *
 * A symlink takes the place of the path. It leads into a locked folder (`EACCES`), to itself (`ELOOP`), or below a file
 * (`ENOTDIR`), so each way to read or resolve the path gives that error code, and what was there keeps its mode.
 *
 * No real file gives an error without a code. `failWithoutCode` makes the calls of Node fail that the MCP server does not
 * make through its `FileSystem`; `failing-file-system.ts` has the others.
 */
import { join } from "node:path";
import { Effect } from "effect";
import { expect } from "vitest";
import { nodeFailsWithoutCode, nodeResolvesAs, onLocal, runsAsRoot, textOf } from "../fixture.ts";
import { type ConnectWorld, recordCommands, takeCommands } from "./connect-hosts.ts";
import { lock, mastersIn, type ProgramsWorld, readsSoFar, type Server, temporaryFolder, type Tried } from "./example-hosts.ts";
import type { ScenarioWorld } from "./servers.ts";
import { localFiles } from "./transfer-get.ts";

/** The error codes of a path that is missing. */
export const MISSING = ["ENOENT", "ENOTDIR"] as const;
/** The error codes that a real path gives when it exists but cannot be read or resolved. */
export const UNREADABLE = ["EACCES", "ELOOP"] as const;
/** What an error says of an error without a code. */
export const NO_CODE = "no error code";

type Code = (typeof MISSING)[number] | (typeof UNREADABLE)[number];

/** Undo a change. */
export type Undo = () => Promise<void> | void;

/** Until the function that it returns has run, reading or resolving `path` fails with `code`. */
export type Break = (path: string, code: Code) => Promise<Undo>;

/** How a scenario breaks paths. */
export const breaksPaths = async (world: ScenarioWorld): Promise<Break> => {
  world.context.skip(runsAsRoot, "root can read every file");
  const folder = await temporaryFolder(world, "sst-broken-");
  const targets = { ENOTDIR: join(folder, "file", "below"), EACCES: join(folder, "locked", "file"), ELOOP: join(folder, "loop") };
  await onLocal((files) =>
    Effect.gen(function* () {
      yield* files.writeFileString(join(folder, "file"), "a file\n");
      yield* files.makeDirectory(join(folder, "locked"));
      yield* files.symlink(targets.ELOOP, targets.ELOOP);
    }),
  );
  await lock(world, join(folder, "locked"));
  let broken = 0;
  return async (path, code) => {
    broken += 1;
    const aside = `${path}.aside-${broken}`;
    const there = await onLocal((files) => files.lstat(path).pipe(Effect.as(true), Effect.orElseSucceed(() => false)));
    if (there) await onLocal((files) => files.rename(path, aside));
    if (code !== "ENOENT") await onLocal((files) => files.symlink(targets[code], path));
    return async () => {
      if (code !== "ENOENT") await onLocal((files) => files.remove(path));
      if (there) await onLocal((files) => files.rename(aside, path));
    };
  };
};

/** Until the function that it returns has run, or the scenario ends, Node resolves `path` as `resolve` says. One at a time. */
export const resolveAs = (world: ScenarioWorld, path: string, resolve: () => Promise<string>): Undo => {
  const undo = nodeResolvesAs(path, resolve);
  world.context.onTestFinished(undo);
  return undo;
};

/** Until the function that it returns has run, or the scenario ends, reading or resolving `path` fails without a code. One at a time. */
export const failWithoutCode = (world: ScenarioWorld, path: string): Undo => {
  const undo = nodeFailsWithoutCode(path);
  world.context.onTestFinished(undo);
  return undo;
};

/** One way in which a path cannot be used. */
export interface Way {
  /** The error code, or NO_CODE. */
  readonly code: string;
  /** Make it so. */
  readonly make: () => Promise<Undo> | Undo;
}

/** The ways in which `path` exists but cannot be read or resolved. */
export const unreadableWays = (world: ScenarioWorld, breaks: Break, path: string): ReadonlyArray<Way> => [
  ...UNREADABLE.map((code) => ({ code, make: () => breaks(path, code) })),
  { code: NO_CODE, make: () => failWithoutCode(world, path) },
];

/** The ways in which `path` is missing. */
export const missingWays = (breaks: Break, path: string): ReadonlyArray<Way> => MISSING.map((code) => ({ code, make: () => breaks(path, code) }));

/** A path that cannot be read, or not checked, and the calls that need it. */
export interface Fault extends Way {
  /** What cannot be read, or not checked. */
  readonly what: string;
  readonly calls: () => Promise<ReadonlyArray<Tried>>;
  /** The whole error of a call of this tool. */
  readonly text: (tool: string) => string;
}

interface Attempt extends Fault {
  readonly tried: ReadonlyArray<Tried>;
  readonly before: unknown;
  readonly after: unknown;
}

/** The world of a scenario whose calls must fail and do nothing. */
export interface UnreadableWorld extends ConnectWorld, ProgramsWorld {
  /** Undefined until the first call of `attemptIn`. */
  attempts?: ReadonlyArray<Attempt>;
}

/** What `attemptIn` recorded: never empty. */
export const attemptsOf = ({ attempts = [] }: UnreadableWorld) => {
  expect(attempts.length, "attempts").toBeGreaterThan(0);
  return attempts;
};

const whatWasDone = async (world: UnreadableWorld, { f, docker, api }: Server, localFolder: string) => ({
  reads: await readsSoFar(world),
  requests: api.seen.length,
  masters: mastersIn(f),
  connections: (await f.sockets()).filter((name) => name.startsWith("ctl-")),
  local: await localFiles(localFolder),
  onTheHost: takeCommands(docker),
});

/**
 * Make each of `faults` on `server`, one after the other, and record what its calls did, after what is recorded already;
 * `localFolder` is where they would write.
 */
export const attemptIn = async (world: UnreadableWorld, server: Server, localFolder: string, faults: ReadonlyArray<Fault>) => {
  const { attempts: earlier = [] } = world;
  if (earlier.length === 0) recordCommands(world, server.docker);
  else takeCommands(server.docker);
  const attempts: Attempt[] = [];
  for (const fault of faults) {
    const before = await whatWasDone(world, server, localFolder);
    const undo = await fault.make();
    const tried = await fault.calls();
    await undo();
    attempts.push({ ...fault, tried, before, after: await whatWasDone(world, server, localFolder) });
  }
  world.attempts = [...earlier, ...attempts];
};

/** `attemptIn` the working directory. */
export const attempt = (world: UnreadableWorld, server: Server, faults: ReadonlyArray<Fault>) => attemptIn(world, server, server.f.workDir, faults);

/** Each call failed with its whole error. */
export const expectErrors = (world: UnreadableWorld) => {
  for (const { what, code, tried, text } of attemptsOf(world)) {
    const name = `${what}, ${code}`;
    expect(tried.length, name).toBeGreaterThan(0);
    for (const { name: tool, result } of tried) {
      expect(textOf(result), `${tool}, ${name}`).toBe(text(tool));
      expect(result.isError, `${tool}, ${name}`).toBe(true);
    }
  }
};

/** No call read an entry, sent a request, opened or closed a Connection, wrote a local file, or ran a command on the Host. */
export const expectNothingDone = (world: UnreadableWorld) => {
  for (const { what, code, before, after } of attemptsOf(world)) expect(after, `${what}, ${code}`).toEqual(before);
};
