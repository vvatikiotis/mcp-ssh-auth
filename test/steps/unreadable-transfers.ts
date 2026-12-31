/**
 * Step definitions of `features/unreadable.feature` on file transfers. The Host is example-host-2, the Docker sshd. Each call
 * names a remote path that works, so it fails for the local path only.
 *
 * The folders that file transfers never touch are in the working directory of the MCP server, but for `/opt/homebrew` and
 * `/usr/local`. Those two are the Operator's own, so they stay as they are: Node's `realpath` answers for them as the
 * scenario says.
 *
 * In the errors of `LocalPath`, as in `features/`, `<path>` stands for its `path` and `<code>` for the error code.
 */
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { type FailingCode, failingFileSystem } from "../failing-file-system.ts";
import { type Fixture, onLocal } from "../fixture.ts";
import { HOST } from "./connect-hosts.ts";
import { connected, type DocString, expectText, lock, type Server, startWithOwnPrograms, type Tried } from "./example-hosts.ts";
import { expectRefused, GET_TOOLS, isPut, PUT_TOOLS, type Tool, TOOLS, transfer, type TransferWorld, worked, writeLocal } from "./transfer-calls.ts";
import { expectEachPathRefused, expectMayBeUsed, neverTouch, placesIn, startAroundEveryPlace } from "./transfer-paths.ts";
import {
  attempt,
  attemptIn,
  attemptsOf,
  type Break,
  breaksPaths,
  expectErrors,
  expectNothingDone,
  failWithoutCode,
  type Fault,
  MISSING,
  NO_CODE,
  resolveAs,
  type Undo,
  UNREADABLE,
  type UnreadableWorld,
  type Way,
} from "./unreadable-paths.ts";

interface World extends TransferWorld, UnreadableWorld {
  breaks: Break;
}

const HOMEBREW = ["/opt/homebrew", "/usr/local"];

const remoteOf = (tool: Tool) => {
  if (isPut(tool)) return "/var/tmp/sst-unreadable";
  return tool === "ssh_get" ? "/etc/hosts" : "/etc/shadow";
};

/** A transfer through the local path `local`, with each of `tools`. */
export const transferWith = async (f: Fixture, tools: ReadonlyArray<Tool>, local: string) => {
  const tried: Tried[] = [];
  for (const tool of tools) tried.push({ name: tool, result: await transfer(f, tool, local, remoteOf(tool)) });
  return tried;
};

const expectDownloads = async (f: Fixture, local: string) => {
  for (const { name, result } of await transferWith(f, GET_TOOLS, local)) worked(result, name);
};

const giveUp = (code: string) => () => Promise.reject(Object.assign(new Error(code), { code }));

const startWithEveryPlace = async (world: World) => {
  world.breaks = await breaksPaths(world);
  world.server = await startAroundEveryPlace(world);
  const { f } = world.server;
  await onLocal((fs) => Effect.forEach(placesIn(f), (folder) => fs.makeDirectory(folder, { recursive: true })));
  await writeLocal(join(f.workDir, "work", "file"), "local\n");
};

Given(/^a folder that file transfers never touch \(see `id-transfer-local-path-places`\)$/, startWithEveryPlace);

const expectBothFormsRefused = async (f: Fixture, folder: string, resolved: string) => {
  const refused = (file: string) => ({ path: file, file, text: neverTouch(file, folder) });
  await expectEachPathRefused(f, [refused(join(folder, "file")), refused(join(resolved, "file"))]);
};

Then("it is checked as written and with links resolved", async (world: World) => {
  const { f } = world.server;
  for (const [n, folder] of placesIn(f).entries()) {
    const resolved = join(f.dir, `resolved-${n}`);
    await onLocal((fs) => Effect.andThen(fs.rename(folder, resolved), fs.symlink(resolved, folder)));
    await expectBothFormsRefused(f, folder, resolved);
  }
  for (const [n, folder] of HOMEBREW.entries()) {
    const resolved = join(f.dir, `homebrew-${n}`);
    await expectMayBeUsed(f, `homebrew-${n}/file`);
    const undo = resolveAs(world, folder, () => Promise.resolve(resolved));
    await expectEachPathRefused(f, [{ path: join(resolved, "file"), file: join(resolved, "file"), text: neverTouch(join(resolved, "file"), folder) }]);
    await undo();
  }
  await expectMayBeUsed(f, "home/project/file");
});

interface Place {
  readonly folder: string;
  readonly breaks: (code: (typeof MISSING)[number] | (typeof UNREADABLE)[number]) => Promise<Undo> | Undo;
}

const everyPlace = (world: World, f: Fixture): ReadonlyArray<Place> => [
  ...placesIn(f).map((folder): Place => ({ folder, breaks: (code) => world.breaks(folder, code) })),
  ...HOMEBREW.map((folder): Place => ({ folder, breaks: (code) => resolveAs(world, folder, giveUp(code)) })),
];

const unresolvedPlaces = (world: World, { f }: Server): ReadonlyArray<Fault> =>
  everyPlace(world, f).flatMap(({ folder, breaks }) => {
    const fault = (code: string, make: Way["make"]): Fault => ({
      what: folder,
      code,
      make,
      calls: () => transferWith(f, TOOLS, "work/file"),
      text: () => `REFUSED: local path 'work/file': ${folder}, which file transfers never touch, cannot be resolved: ${code}.`,
    });
    return [...UNREADABLE.map((code) => fault(code, () => breaks(code))), fault(NO_CODE, () => failWithoutCode(world, folder))];
  });

Given("a folder that file transfers never touch exists but cannot be resolved", async (world: World) => {
  await startWithEveryPlace(world);
  await connected(world.server, HOST);
  await attemptIn(world, world.server, join(world.server.f.workDir, "work"), unresolvedPlaces(world, world.server));
});

Then("the transfer is refused, naming the folder and the error code", async (world: World) => {
  expect(world.attempts).toHaveLength(3 * 10);
  expectErrors(world);
  expectNothingDone(world);
  await expectDownloads(world.server.f, "work/file");
});

Given("a folder that file transfers never touch is missing", startWithEveryPlace);

Then("only the written form is checked: there is nothing to resolve", async (world: World) => {
  const { f } = world.server;
  for (const { folder, breaks } of everyPlace(world, f)) {
    for (const code of MISSING) {
      const undo = await breaks(code);
      const file = join(folder, "file");
      for (const { name, result } of await transferWith(f, TOOLS, file)) {
        expectRefused(result, `${name}, ${folder}, ${code}`, `REFUSED: local path '${file}': ${neverTouch(file, folder)}.`);
      }
      await expectMayBeUsed(f, "work/file");
      await undo();
    }
  }
});

interface LocalPath {
  readonly tools: ReadonlyArray<Tool>;
  readonly local: string;
  readonly error: string;
  readonly path: string;
}

const localFault = (f: Fixture, { tools, local, error, path }: LocalPath, { code, make }: Way): Fault => ({
  what: local,
  code,
  make,
  calls: () => transferWith(f, tools, local),
  text: () => error.replace("<path>", path).replace("<code>", code),
});

const NO_LOCAL_FOLDER = "The local folder <path> does not exist. File transfers do not create local folders: create it first.";
const LOCAL_FOLDER = "The local folder <path> cannot be resolved: <code>.";
const WORKING_DIRECTORY = "The working directory <path> cannot be resolved: <code>.";
const LOCAL_FILE = "The local file <path> cannot be checked: <code>.";

const expectStatedError = (error: string) => (world: World, stated: string) => {
  expect(stated).toBe(error);
  expectErrors(world);
  expectNothingDone(world);
};

const startWithLocalFile = async (world: World, local: string, fileSystem: Parameters<typeof startWithOwnPrograms>[1]["fileSystem"]) => {
  world.breaks = await breaksPaths(world);
  const { server } = await startWithOwnPrograms(world, fileSystem === undefined ? {} : { fileSystem });
  world.server = server;
  await connected(server, HOST);
  await writeLocal(join(server.f.workDir, local), "local\n");
  return server.f;
};

Given("the local file's folder in a file transfer does not exist", async (world: World) => {
  const f = await startWithLocalFile(world, "out/sub/file", undefined);
  const out = join(f.workDir, "out");
  const paths = [
    { local: "out/file", path: out },
    { local: join(out, "file"), path: out },
    { local: "out/sub/file", path: join(out, "sub") },
  ];
  const faults = paths.flatMap((one) =>
    MISSING.map((code) => localFault(f, { ...one, tools: TOOLS, error: NO_LOCAL_FOLDER }, { code, make: () => world.breaks(out, code) })),
  );
  await attempt(world, world.server, faults);
});

Then(/^the call fails: "(The local folder <path> does not exist\. .*)"$/, expectStatedError(NO_LOCAL_FOLDER));

const unresolvedLocalFolder = (world: World, f: Fixture): ReadonlyArray<Fault> => {
  const out = join(f.workDir, "out");
  const paths = [
    { local: "out/file", path: out },
    { local: "out/sub/file", path: join(out, "sub") },
  ];
  return paths.flatMap((one) => {
    const folder = { ...one, tools: TOOLS, error: LOCAL_FOLDER };
    return [
      ...UNREADABLE.map((code) => localFault(f, folder, { code, make: () => world.breaks(out, code) })),
      localFault(f, folder, { code: NO_CODE, make: () => failWithoutCode(world, one.path) }),
    ];
  });
};

Given("the local file's folder in a file transfer exists but cannot be resolved", async (world: World) => {
  const f = await startWithLocalFile(world, "out/sub/file", undefined);
  await attempt(world, world.server, unresolvedLocalFolder(world, f));
});

Then(/^the call fails: "(The local folder <path> cannot be resolved: <code>\.)"$/, expectStatedError(LOCAL_FOLDER));

Then(
  /^for `(\/Users\/example-user\/project\/out)`, with the error code `EACCES`, the error is:$/,
  async (world: World, folder: string, error: DocString) => {
    const { f } = world.server;
    const [example] = attemptsOf(world).filter(({ what, code }) => what === "out/file" && code === "EACCES");
    if (example === undefined) throw new Error("no call with EACCES");
    expect(example.tried).toHaveLength(TOOLS.length);
    expectText(example.tried, error.toString().replace(folder, join(f.workDir, "out")));
    await expectDownloads(f, "out/file");
  },
);

const unresolvedWorkingDirectory = (world: World, f: Fixture): ReadonlyArray<Fault> => {
  const { workDir } = f;
  const above = dirname(workDir);
  const remove = async () => {
    await onLocal((fs) => fs.remove(workDir));
    return () => onLocal((fs) => fs.makeDirectory(workDir));
  };
  const rename = async () => {
    await onLocal((fs) => fs.rename(workDir, `${workDir}-renamed`));
    return () => onLocal((fs) => fs.rename(`${workDir}-renamed`, workDir));
  };
  const ways = [
    { code: "ENOENT", make: remove },
    { code: "ENOENT", make: rename },
    { code: "EACCES", make: () => lock(world, above) },
    { code: "ENOTDIR", make: () => world.breaks(above, "ENOTDIR") },
    { code: "ELOOP", make: () => world.breaks(workDir, "ELOOP") },
    { code: NO_CODE, make: () => failWithoutCode(world, workDir) },
  ];
  return ["file", join(workDir, "file")].flatMap((local) =>
    ways.map((way) => localFault(f, { tools: TOOLS, local, error: WORKING_DIRECTORY, path: workDir }, way)),
  );
};

Given(
  /^the working directory cannot be resolved \(it was removed or renamed after the MCP server started, or a folder above it lost search permission\)$/,
  async (world: World) => {
    world.breaks = await breaksPaths(world);
    const { server } = await startWithOwnPrograms(world, { workDir: (dir) => join(dir, "above", "work") });
    world.server = server;
    await connected(server, HOST);
    await attempt(world, server, unresolvedWorkingDirectory(world, server.f));
  },
);

Then(/^every file transfer fails: "(The working directory <path> cannot be resolved: <code>\.)"$/, async (world: World, error: string) => {
  expect(world.attempts).toHaveLength(12);
  expectStatedError(WORKING_DIRECTORY)(world, error);
  await expectDownloads(world.server.f, "file");
});

const givenUncheckedLocalFile = (tools: ReadonlyArray<Tool>, nothing: string) => async (world: World) => {
  let failing: { readonly code: FailingCode; readonly path: string } | undefined;
  const fileSystem = failingFileSystem((method, path) => (method === "lstat" && path === failing?.path ? failing.code : undefined));
  const f = await startWithLocalFile(world, "locked/file", fileSystem);
  const path = join(f.workDir, "locked", "file");
  const file = { tools, local: "locked/file", error: `${LOCAL_FILE} ${nothing}`, path };
  const injected = (code: FailingCode) =>
    localFault(f, file, {
      code,
      make: () => {
        failing = { code, path };
        return () => {
          failing = undefined;
        };
      },
    });
  await attempt(world, world.server, [localFault(f, file, { code: "EACCES", make: () => lock(world, dirname(path)) }), injected("EPERM"), injected(NO_CODE)]);
};

const expectLocalFileNamed = async (world: World) => {
  expect(world.attempts).toHaveLength(3);
  expectErrors(world);
  expectNothingDone(world);
  await expectDownloads(world.server.f, "locked/file");
};

Given("the local file of `ssh_put` or `ssh_put_sudo` exists but cannot be checked", givenUncheckedLocalFile(PUT_TOOLS, "Nothing was uploaded."));

Then("the call fails without uploading, naming the file and the error code", expectLocalFileNamed);

Given("the local file of `ssh_get` or `ssh_get_sudo` exists but cannot be checked", givenUncheckedLocalFile(GET_TOOLS, "Nothing was downloaded."));

Then("the call fails before downloading, naming the file and the error code", expectLocalFileNamed);
