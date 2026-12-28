/**
 * Step definitions of `features/transfer.feature` on what a download makes of the local file, and on what the results of
 * transfers show. The Host and the calls are those of `transfer-files.ts`.
 *
 * `localState` gives every file and folder in the working directory, with its contents, so "unchanged" means that nothing
 * there differs, and that no partial download is left.
 *
 * What happens "during the download" is a shell command that runs in the local ssh client's place once the real ssh has
 * written the whole file, and before the MCP server sees it end. In place of `/usr/bin/cat` on the Host, a script first runs
 * what the file BEFORE_CAT holds, with the arguments of `cat`. Writing the local file fails in `failing-file-system.ts`,
 * after a part of it was written; `beforeLink` runs just before a download without `overwrite` is moved into place.
 * The steps never write to NOT_WRITTEN, a real folder of this machine: no download may reach it.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { Effect, Option } from "effect";
import { Given, Then, When } from "quickpickle";
import { expect } from "vitest";
import { shQuote } from "../../src/shell.ts";
import { type Failure, failingFileSystem, type FailingMethod } from "../failing-file-system.ts";
import { type Fixture, onLocal, runsAsRoot, textOf } from "../fixture.ts";
import { HOST } from "./connect-hosts.ts";
import { connected, type DocString, mastersIn, onlyOne, programsOf, type ServerOptions, startWithOwnPrograms, temporaryFolder } from "./example-hosts.ts";
import { isRemoteCommand } from "./run.ts";
import { wrapPrograms } from "./sudo.ts";
import { realSsh } from "./tools-control-socket.ts";
import {
  expectError,
  expectHostUnchanged,
  failedText,
  forEachTool,
  GET_TOOLS,
  keptText,
  makeClosedFolders,
  prepareHost,
  PUT_TOOLS,
  put,
  REMOTE,
  sha256,
  squashRoot,
  startTransfers,
  type Transfer,
  transfer,
  type TransferWorld,
  tryClosedFolders,
} from "./transfer-files.ts";

/** The world of a scenario on downloads. */
export interface GetWorld extends TransferWorld {
  localBefore: ReadonlyArray<LocalFile>;
  downloads: ReadonlyArray<Download>;
  faults: Faults;
  /** The error of the scenario when the local file cannot be written. */
  writeError: string;
}

interface Faults {
  failing: { readonly method: FailingMethod; readonly how: Failure } | undefined;
  beforeLink: string | undefined;
}

type GetTool = (typeof GET_TOOLS)[number];

interface Download extends Transfer {
  readonly localPath: string;
}

interface LocalFile {
  readonly name: string;
  readonly type: string;
  readonly inode: bigint | undefined;
  readonly links: bigint | undefined;
  readonly mode: string;
  readonly changed: number | undefined;
  readonly contents: string;
}

const SOURCE = `${REMOTE}/source`;
const NEW = "new contents\n";
const OLD = "old contents\n";
const BEFORE_CAT = "/var/tmp/sst-transfer/before-cat";
const LIMIT = 104_857_600;

const write = (path: string, text: string) => onLocal((fs) => fs.writeFileString(path, text));

const read = (path: string) => onLocal((fs) => fs.readFileString(path));

const localState = (folder: string): Promise<ReadonlyArray<LocalFile>> =>
  onLocal((fs) =>
    Effect.gen(function* () {
      const names = (yield* fs.readDirectory(folder, { recursive: true })).sort();
      return yield* Effect.forEach(names, (name) =>
        Effect.gen(function* () {
          const path = join(folder, name);
          const info = yield* fs.lstat(path);
          const contents = info.type === "File" ? sha256(yield* fs.readFileString(path)) : "";
          return {
            name,
            type: info.type,
            inode: Option.getOrUndefined(info.ino),
            links: Option.getOrUndefined(info.nlink),
            mode: (info.mode & 0o7777).toString(8),
            changed: Option.getOrUndefined(info.mtime)?.getTime(),
            contents,
          };
        }),
      );
    }),
  );

/** An MCP server with an open Connection to example-host-2, where SOURCE is the file to download. */
export const startGets = async (world: GetWorld, options: ServerOptions) => {
  const server = await startTransfers(world, options);
  prepareHost(world, [], [`printf %s ${shQuote(NEW)} > ${SOURCE} && chmod 0644 ${SOURCE}`]);
  return server;
};

const get = async (world: GetWorld, tool: GetTool, localPath: string, args: Record<string, unknown>, path = SOURCE): Promise<Download> => ({
  ...(await transfer(world, tool, path, { local_path: localPath, ...args })),
  localPath,
});

const downloadedText = ({ server: { f } }: GetWorld, tool: GetTool, localPath: string, replaced: boolean) =>
  `Downloaded ${HOST}:${SOURCE} as ${tool === "ssh_get" ? "example-user" : "root through sudo"} to ${join(f.workDir, localPath)}` +
  `${replaced ? ", replacing the local file" : ""}.\nSize: 13 bytes. SHA-256: ${sha256(NEW)}.`;

const expectDownloaded = async (world: GetWorld, tool: GetTool, { name, localPath, result }: Download, replaced: boolean) => {
  expect(textOf(result), name).toBe(downloadedText(world, tool, localPath, replaced));
  expect(result.isError ?? false, name).toBe(false);
  expect(await read(join(world.server.f.workDir, localPath)), name).toBe(NEW);
};

const expectNothingLocal = async (world: GetWorld) => {
  expect(await localState(world.server.f.workDir)).toEqual(world.localBefore);
};

const rememberLocal = async (world: GetWorld) => {
  world.localBefore = await localState(world.server.f.workDir);
  expect(world.localBefore.map(({ name }) => name)).toContain("upload");
};

const writeOld = async ({ server: { f } }: GetWorld, names: ReadonlyArray<string>) => {
  for (const name of names) await write(join(f.workDir, name), OLD);
};

const whenEachDownloadEnds = ({ watch }: GetWorld, command: string) => {
  watch.replace((args) => (isRemoteCommand(args) ? `${realSsh(args)}; code=$?; ${command}; exit $code` : undefined));
};

const asUsual = ({ watch }: GetWorld) => {
  watch.replace(() => undefined);
};

const wrapCat = (world: GetWorld) => {
  wrapPrograms(world, world.docker, { cat: `if [ -f ${BEFORE_CAT} ]; then . ${BEFORE_CAT}; fi` });
};

const beforeCat = ({ docker }: GetWorld, script: string) => docker.exec(`printf %s ${shQuote(script)} > ${BEFORE_CAT}`);

const catAsUsual = ({ docker }: GetWorld) => docker.exec(`rm -f ${BEFORE_CAT}`);

const expectAllFailed = (tried: ReadonlyArray<Transfer>) => {
  expect(tried.length).toBeGreaterThan(0);
  for (const { name, result } of tried) expect(result.isError, `${name}: ${textOf(result)}`).toBe(true);
};

Given("an `ssh_get` call for a file that the Login user cannot read", async (world: GetWorld) => {
  await startTransfers(world, { sudoOnExampleHost2: false });
  prepareHost(world, ["/etc/app"], [
    "install -d -m 0755 /etc/app && echo secret > /etc/app/secret.conf && chmod 0600 /etc/app/secret.conf",
    `echo secret > ${REMOTE}/own && chown example-user ${REMOTE}/own && chmod 0200 ${REMOTE}/own`,
  ]);
  await writeOld(world, ["old"]);
  await rememberLocal(world);
  const tried: Transfer[] = [];
  for (const path of ["/etc/app/secret.conf", `${REMOTE}/own`]) tried.push(await get(world, "ssh_get", "old", { overwrite: true }, path));
  world.tried = tried;
  world.expectCallFailed = () => {
    expectAllFailed(tried);
    for (const one of tried) {
      expectError(one, failedText("ssh_get", one.path, `${one.path} is not readable by the Login user example-user. ssh_get_sudo reads through sudo.`));
    }
    expectHostUnchanged(world);
  };
});

Given("an `ssh_get` call for a path in a folder that the Login user cannot open", async (world: GetWorld) => {
  await startTransfers(world, {});
  makeClosedFolders(world);
  await writeOld(world, ["old"]);
  await rememberLocal(world);
  world.tryPath = (path) => get(world, "ssh_get", "old", { overwrite: true }, path);
});

Then("the call fails, and it never says that the file does not exist", async (world: GetWorld) => {
  await tryClosedFolders(world, "ssh_get_sudo reads through sudo.");
  await expectNothingLocal(world);
});

Then(
  /^`ssh_get_sudo` still says that the file does not exist when root itself cannot open a folder of the path \(for example on a network file system\)$/,
  async (world: GetWorld) => {
    await squashRoot(world);
    const path = "/srv/squashed/app.conf";
    expectError(await get(world, "ssh_get_sudo", "new", {}, path), failedText("ssh_get_sudo", path, `${path} does not exist.`));
    await expectNothingLocal(world);
  },
);

const LOG = "/var/log/app.log";

Given("an `ssh_get` or `ssh_get_sudo` call for a file within the limit of `id-transfer-size-limit`", async (world: GetWorld) => {
  await startTransfers(world, {});
  wrapCat(world);
  prepareHost(world, [LOG], [`echo small > ${LOG} && chmod 0666 ${LOG}`]);
  await writeOld(world, ["old"]);
  await rememberLocal(world);
});

const sizeOnTheHost = ({ docker }: GetWorld, path: string) => Number(docker.exec(`find ${path} -printf %s`));

When("the file grows past that limit during the download", async (world: GetWorld) => {
  const { docker } = world;
  const small = () => docker.exec(`echo small > ${LOG}`);
  const growTo = (size: number) => beforeCat(world, `truncate -s ${size} "$2"`);
  const tried: Transfer[] = [];
  growTo(LIMIT + 1);
  for (const tool of GET_TOOLS) {
    for (const localPath of ["old", "new"]) {
      small();
      tried.push(await get(world, tool, localPath, { overwrite: localPath === "old" }, LOG));
      expect(sizeOnTheHost(world, LOG)).toBe(LIMIT + 1);
    }
  }
  world.tried = tried;
  world.expectCallFailed = () => {
    expectAllFailed(tried);
    for (const one of tried) expectError(one, failedText(one.tool, LOG, "the file grew past the 100 MB limit during the download."));
  };
  await expectNothingLocal(world);
  growTo(LIMIT);
  small();
  const atTheLimit = await get(world, "ssh_get", "new", {}, LOG);
  expect(textOf(atTheLimit.result)).toMatch(/^Downloaded .*\nSize: 104857600 bytes\. SHA-256: [0-9a-f]{64}\.$/);
});

Then(/^for `ssh_get` from example-host-2:\/var\/log\/app\.log the error is:$/, (world: GetWorld, error: DocString) => {
  const ofGet = world.tried.filter(({ tool }) => tool === "ssh_get");
  expect(ofGet).toHaveLength(2);
  for (const one of ofGet) expectError(one, error.toString());
});

Given("an `ssh_get` or `ssh_get_sudo` call to an existing local file", async (world: GetWorld) => {
  await startGets(world, {});
  await writeOld(world, ["old"]);
  await rememberLocal(world);
});

Given("`overwrite` is not `true`", async (world: GetWorld) => {
  const before = world.watch.count();
  world.downloads = await forEachTool(GET_TOOLS, [{}, { overwrite: false }, { overwrite: "true" }, { overwrite: 1 }], (tool, args) =>
    get(world, tool, "old", args),
  );
  expect(world.watch.count(), "programs started").toBe(before);
});

Then("the call refuses it", async (world: GetWorld) => {
  const path = join(world.server.f.workDir, "old");
  expect(world.downloads).toHaveLength(8);
  for (const [n, one] of world.downloads.entries()) {
    const notBoolean = n % 4 > 1;
    if (notBoolean) expect(textOf(one.result), one.name).toMatch(new RegExp(`^Invalid arguments for ${one.tool}: .*\\["overwrite"\\]$`));
    else expectError(one, `The local file ${path} exists. Set overwrite: true to replace it. Nothing was downloaded.`);
    expect(one.result.isError, one.name).toBe(true);
  }
  await expectNothingLocal(world);
  for (const tool of GET_TOOLS) await expectDownloaded(world, tool, await get(world, tool, "old", { overwrite: true }), true);
});

interface FailedDownload {
  readonly name: string;
  readonly path: string;
  readonly fail: (world: GetWorld) => void;
  readonly text: RegExp;
}

const FAILED_DOWNLOADS: ReadonlyArray<FailedDownload> = [
  { name: "a missing file", path: `${REMOTE}/none`, fail: () => undefined, text: / does not exist\. The local file was not changed\.$/ },
  { name: "a folder", path: REMOTE, fail: () => undefined, text: / is a directory\. .* The local file was not changed\.$/ },
  {
    name: "a file that cannot be read to its end",
    path: SOURCE,
    fail: (world) => beforeCat(world, `head -c 5 "$2"; echo 'cat: Input/output error' >&2; exit 1`),
    text: / failed: cat: Input\/output error The local file was not changed\.$/,
  },
  {
    name: "an ssh that fails after the whole file",
    path: SOURCE,
    fail: (world) => {
      whenEachDownloadEnds(world, "exit 3");
    },
    text: / failed: exit 3 The local file was not changed\.$/,
  },
  {
    name: "an ssh that a signal stops after the whole file",
    path: SOURCE,
    fail: (world) => {
      whenEachDownloadEnds(world, "kill -KILL $$");
    },
    text: / failed: the local ssh client was stopped by a signal\. The local file was not changed\.$/,
  },
  {
    name: "a Connection that vanishes after the whole file",
    path: SOURCE,
    fail: (world) => {
      const master = onlyOne(mastersIn(world.server.f), "masters");
      whenEachDownloadEnds(world, `kill -KILL ${master}; while ps -o stat= -p ${master} | grep -q '^[^Z]'; do sleep 0.05; done; exit 255`);
    },
    text: /^The Connection to 'example-host-2' vanished during the transfer, and ssh did not log in again\. Call ssh_connect to open a new Connection\.$/,
  },
];

When("the download fails", async (world: GetWorld) => {
  const { server } = world;
  wrapCat(world);
  await writeOld(world, ["old"]);
  await rememberLocal(world);
  const tried: Download[] = [];
  for (const { name, path, fail, text } of FAILED_DOWNLOADS) {
    for (const tool of GET_TOOLS) {
      for (const localPath of ["old", "new"]) {
        if (mastersIn(server.f).length === 0) await connected(server, HOST);
        fail(world);
        const failed = await get(world, tool, localPath, { overwrite: localPath === "old" }, path);
        asUsual(world);
        catAsUsual(world);
        expect(textOf(failed.result), `${tool}, ${name}`).toMatch(text);
        tried.push(failed);
      }
    }
  }
  world.downloads = tried;
});

Then("the local file is unchanged", async (world: GetWorld) => {
  expect(world.downloads).toHaveLength(FAILED_DOWNLOADS.length * GET_TOOLS.length * 2);
  expectAllFailed(world.downloads);
  await expectNothingLocal(world);
});

Given("an `ssh_get` or `ssh_get_sudo` call to an existing local file, with `overwrite: true`", async (world: GetWorld) => {
  await startGets(world, {});
  const { f } = world.server;
  await writeOld(world, GET_TOOLS);
  for (const tool of GET_TOOLS) await onLocal((fs) => fs.link(join(f.workDir, tool), join(f.workDir, `other-${tool}`)));
  await rememberLocal(world);
});

const fileIn = (state: ReadonlyArray<LocalFile>, name: string) => onlyOne(state.filter((file) => file.name === name), name);

Then(
  "the download replaces the local file with a new one and never writes into the old one, so other hard links to the old file keep their content",
  async (world: GetWorld) => {
    for (const tool of GET_TOOLS) await expectDownloaded(world, tool, await get(world, tool, tool, { overwrite: true }), true);
    const after = await localState(world.server.f.workDir);
    expect(after.map(({ name }) => name)).toEqual(world.localBefore.map(({ name }) => name));
    for (const tool of GET_TOOLS) {
      const other = fileIn(world.localBefore, `other-${tool}`);
      expect(other).toMatchObject({ links: 2n, contents: sha256(OLD) });
      expect(fileIn(after, `other-${tool}`)).toEqual({ ...other, links: 1n });
      expect(fileIn(after, tool)).toMatchObject({ links: 1n, contents: sha256(NEW) });
      expect(fileIn(after, tool).inode).not.toBe(other.inode);
    }
  },
);

Then("the downloaded file gets mode `0600`, also when it replaces one", async (world: GetWorld) => {
  const { f } = world.server;
  const modes = [undefined, 0o644, 0o777, 0o400, 0o600];
  await forEachTool(GET_TOOLS, modes, async (tool, mode) => {
    const name = `${tool}-${String(mode)}`;
    const path = join(f.workDir, name);
    if (mode !== undefined) {
      await write(path, OLD);
      await onLocal((fs) => fs.chmod(path, mode));
    }
    await expectDownloaded(world, tool, await get(world, tool, name, { overwrite: mode !== undefined }), mode !== undefined);
  });
  const files = (await localState(f.workDir)).filter(({ name }) => name !== "upload");
  expect(files).toHaveLength(GET_TOOLS.length * modes.length);
  for (const { name, mode } of files) expect(mode, name).toBe("600");
});

const onThisMachine = (command: string) => {
  const { status, stderr } = spawnSync("/bin/sh", ["-c", command], { encoding: "utf8" });
  expect(status, stderr).toBe(0);
};

const startWithFaults = async (world: GetWorld) => {
  const faults: Faults = { failing: undefined, beforeLink: undefined };
  world.faults = faults;
  const fileSystem = failingFileSystem((method, path) => {
    if (method === "link" && faults.beforeLink !== undefined) onThisMachine(faults.beforeLink);
    if (faults.failing?.method !== method || (method === "writeFile" && !path.endsWith(".part"))) return undefined;
    if (method === "writeFile") onThisMachine(`printf part > ${shQuote(path)}`);
    return faults.failing.how;
  });
  await startGets(world, { fileSystem });
};

const MADE = "made meanwhile\n";

Given(
  "no local file existed when the call began, `overwrite` is not set, and one was created at that path before the download was written",
  async (world: GetWorld) => {
    await startWithFaults(world);
    const { f } = world.server;
    const makeFile = (path: string) => `printf %s ${shQuote(MADE)} > ${shQuote(path)} && chmod 0640 ${shQuote(path)}`;
    const tried: Download[] = [];
    for (const tool of GET_TOOLS) {
      for (const args of [{}, { overwrite: false }]) {
        const during = `during-${tried.length}`;
        whenEachDownloadEnds(world, makeFile(join(f.workDir, during)));
        tried.push(await get(world, tool, during, args));
        asUsual(world);
        const atTheEnd = `at-the-end-${tried.length}`;
        world.faults.beforeLink = makeFile(join(f.workDir, atTheEnd));
        tried.push(await get(world, tool, atTheEnd, args));
        world.faults.beforeLink = undefined;
      }
    }
    world.downloads = tried;
  },
);

Then(/^the call fails, leaving that file as it is: "(The local file <path> was created .*)"$/, async (world: GetWorld, error: string) => {
  const { f } = world.server;
  expect(world.downloads).toHaveLength(8);
  for (const one of world.downloads) expectError(one, error.replace("<path>", join(f.workDir, one.localPath)));
  const files = (await localState(f.workDir)).filter(({ name }) => name !== "upload");
  expect(files.map(({ name }) => name)).toEqual(world.downloads.map(({ localPath }) => localPath).sort());
  for (const file of files) expect(file).toMatchObject({ mode: "640", contents: sha256(MADE), links: 1n });
});

interface Move {
  readonly name: string;
  readonly localPath: string;
  readonly before: string;
  readonly during: string;
  readonly from: string;
  readonly to: string;
  readonly fromAfter: string;
}

const MOVES: ReadonlyArray<Move> = [
  {
    name: "a symlink that leads to another folder",
    localPath: "linked/file",
    before: "mkdir first second && ln -s first linked",
    during: "rm linked && ln -s second linked",
    from: "first",
    to: "second",
    fromAfter: "first",
  },
  {
    name: "a folder that is moved, with a symlink in its place",
    localPath: "folder/file",
    before: "mkdir folder second",
    during: "mv folder first && ln -s second folder",
    from: "folder",
    to: "second",
    fromAfter: "first",
  },
  {
    name: "a symlink further up",
    localPath: "linked/sub/file",
    before: "mkdir -p first/sub second/sub && ln -s first linked",
    during: "rm linked && ln -s second linked",
    from: "first/sub",
    to: "second/sub",
    fromAfter: "first/sub",
  },
];

const MOVED_DOWNLOADS = GET_TOOLS.flatMap((tool) => MOVES.flatMap((move) => [true, false].map((overwrite) => ({ tool, move, overwrite }))));

const filesBelow = async (folder: string, seenThroughSymlink: string) =>
  (await localState(folder)).filter(({ name, type }) => type === "File" && name !== seenThroughSymlink).map(({ name, contents }) => ({ name, contents }));

const inFolder = (folder: string, commands: string) => `(cd ${shQuote(folder)} && ${commands})`;

When(
  "the MCP server resolves `local_path` again after the download, before it writes the local file, and it leads to another place than before",
  async (world: GetWorld) => {
    const { f } = world.server;
    const tried: Download[] = [];
    for (const [n, { tool, move, overwrite }] of MOVED_DOWNLOADS.entries()) {
      const folder = join(f.workDir, String(n));
      await onLocal((fs) => fs.makeDirectory(folder));
      onThisMachine(inFolder(folder, move.before));
      if (overwrite) {
        await write(join(folder, move.from, "file"), OLD);
        await write(join(folder, move.to, "file"), MADE);
      }
      whenEachDownloadEnds(world, inFolder(folder, move.during));
      tried.push(await get(world, tool, `${n}/${move.localPath}`, { overwrite }));
      asUsual(world);
      const unchanged = [
        { name: `${move.fromAfter}/file`, contents: sha256(OLD) },
        { name: `${move.to}/file`, contents: sha256(MADE) },
      ];
      expect(await filesBelow(folder, move.localPath), `${tool}, ${move.name}`).toEqual(overwrite ? unchanged : []);
    }
    world.downloads = tried;
  },
);

Then(/^the call fails: "(REFUSED: local path .* now resolves to .*)"$/, (world: GetWorld, error: string) => {
  const { f } = world.server;
  expect(world.downloads).toHaveLength(MOVED_DOWNLOADS.length);
  for (const [n, one] of world.downloads.entries()) {
    const { from, to } = onlyOne(MOVED_DOWNLOADS.slice(n, n + 1), "moves").move;
    const text = error
      .replace("<local_path>", one.localPath)
      .replace("<new path>", join(f.workDir, String(n), to, "file"))
      .replace("<old path>", join(f.workDir, String(n), from, "file"));
    expectError(one, text);
  }
});

const NOT_WRITTEN = "/usr/local";

const inside = (folder: string) => `is inside ${folder}, which file transfers never touch`;
const throughHarnessFolder = (name: string) =>
  `goes through a ${name} folder; a file there could change the harness's approvals or add an MCP server`;

interface BadPlace {
  readonly folder: string;
  readonly file: string;
  readonly why: string;
}

const badPlaces = (f: Fixture): ReadonlyArray<BadPlace> => [
  ...[f.passStore, join(f.home, ".ssh"), join(f.home, ".gnupg"), f.controlDir, join(f.home, ".config", "ssh-secrets-mcp")].map((folder) => ({
    folder,
    file: "file",
    why: inside(folder),
  })),
  { folder: join(f.home, ".ssh", "sub"), file: "file", why: inside(join(f.home, ".ssh")) },
  ...[".claude", ".pi"].map((name) => ({ folder: join(f.dir, "project", name), file: "file", why: throughHarnessFolder(name) })),
  { folder: join(f.dir, "project", ".claude", "sub"), file: "file", why: throughHarnessFolder(".claude") },
  { folder: f.home, file: ".claude.json", why: "is ~/.claude.json; it could change the harness's approvals or add an MCP server" },
];

const startIn = async (world: GetWorld, workDir: (dir: string) => string) => {
  const { server } = await startWithOwnPrograms(world, { workDir });
  world.server = server;
  await connected(server, HOST);
  return server.f;
};

const tryBadPlaces = async (world: GetWorld, places: ReadonlyArray<BadPlace & { readonly outside: boolean }>) => {
  const { workDir } = world.server.f;
  const [linked, good] = [join(workDir, "linked"), join(workDir, "good")];
  await onLocal((fs) => fs.makeDirectory(good));
  expect(places.length).toBeGreaterThan(0);
  for (const { folder, file, why, outside } of places) {
    const writable = folder !== NOT_WRITTEN;
    await write(join(good, file), OLD);
    if (writable) {
      await onLocal((fs) => fs.makeDirectory(folder, { recursive: true }));
      await write(join(folder, file), OLD);
    }
    const namesBefore = await onLocal((fs) => fs.readDirectory(folder));
    for (const tool of GET_TOOLS) {
      onThisMachine(`ln -sfn ${shQuote(good)} ${shQuote(linked)}`);
      whenEachDownloadEnds(world, `ln -sfn ${shQuote(folder)} ${shQuote(linked)}`);
      const refused = await get(world, tool, `linked/${file}`, { overwrite: true });
      asUsual(world);
      const path = join(folder, file);
      expectError(refused, `REFUSED: local path 'linked/${file}': ${outside ? `it resolves to ${path}, ${why}` : `${path} ${why}`}.`);
      expect(await onLocal((fs) => fs.readDirectory(folder)), folder).toEqual(namesBefore);
      expect(await onLocal((fs) => fs.readDirectory(good)), folder).toEqual([file]);
      expect(await read(join(good, file)), folder).toBe(OLD);
      if (writable) expect(await read(path), folder).toBe(OLD);
    }
    await onLocal((fs) => fs.remove(join(good, file)));
  }
};

Then(
  "when the new place breaks a rule of `id-transfer-local-path-places` or `id-transfer-local-path-harness-files`, the call fails with the usual error of that rule instead",
  async (world: GetWorld) => {
    const f = await startIn(world, (dir) => dir);
    const outside = [NOT_WRITTEN, await temporaryFolder(world, "sst-outside-")].map((folder) => ({
      folder,
      file: "file",
      why: `outside the working directory ${f.workDir}`,
      outside: true,
    }));
    await tryBadPlaces(world, [...badPlaces(f).map((place) => ({ ...place, outside: false })), ...outside]);
    const { dir } = await programsOf(world);
    await startIn(world, () => dir);
    const programFolders = ["own-pass", "own-gpg"].map((name) => join(dir, name));
    await tryBadPlaces(
      world,
      programFolders.map((folder) => ({ folder, file: "file", why: inside(folder), outside: false })),
    );
  },
);

interface WriteFault {
  readonly method: FailingMethod;
  readonly overwrite: boolean;
  readonly how: Failure;
  readonly reason: (path: string) => string;
}

const STEPS_OF_WRITING = [
  { method: "writeFile", syscall: "open", overwrite: false },
  { method: "writeFile", syscall: "open", overwrite: true },
  { method: "link", syscall: "link", overwrite: false },
  { method: "rename", syscall: "rename", overwrite: true },
] as const;

const CAUSES = [
  { cause: "a text", reason: "a text" },
  { cause: "", reason: "" },
  { cause: null, reason: "null" },
  { cause: new Error(""), reason: "" },
  { cause: new Error("no code"), reason: "no code" },
];

const WRITE_FAULTS: ReadonlyArray<WriteFault> = STEPS_OF_WRITING.flatMap(({ method, syscall, overwrite }) => [
  ...(["ENOSPC", "EPERM"] as const).map((how) => ({ method, overwrite, how, reason: (path: string) => `${how}: ${syscall} '${path}'` })),
  ...CAUSES.map(({ cause, reason }) => ({ method, overwrite, how: { cause }, reason: () => reason })),
  { method, overwrite, how: { cause: undefined }, reason: (path: string) => `Unknown: FileSystem.${method} (${path})` },
]);

Given("writing the local file of `ssh_get` or `ssh_get_sudo` fails any other way", async (world: GetWorld) => {
  await startWithFaults(world);
  await writeOld(world, ["old"]);
  await rememberLocal(world);
});

const withPartName = (text: string) => text.replace(/\.(old|new)\.ssh-secrets-mcp-[0-9a-f]{12}\.part/g, ".<name>.part");

const tryWriteFaults = async (world: GetWorld, faults: ReadonlyArray<WriteFault>, error: string) => {
  const { workDir } = world.server.f;
  expect(faults.length).toBeGreaterThan(0);
  for (const { method, overwrite, how, reason } of faults) {
    for (const tool of GET_TOOLS) {
      const localPath = overwrite ? "old" : "new";
      const path = join(workDir, localPath);
      world.faults.failing = { method, how };
      const failed = await get(world, tool, localPath, { overwrite });
      world.faults.failing = undefined;
      const written = method === "writeFile" ? join(workDir, ".<name>.part") : path;
      expect(withPartName(textOf(failed.result)), `${failed.name}, ${method}`).toBe(error.replace("<path>", path).replace("<reason>", reason(written)));
      expect(failed.result.isError, failed.name).toBe(true);
      await expectNothingLocal(world);
    }
  }
};

const hasCode = ({ how }: WriteFault) => typeof how === "string";

Then(/^the call fails: "(Writing the local file <path> failed: <reason>\. It was not changed\.)"$/, async (world: GetWorld, error: string) => {
  world.writeError = error;
  await tryWriteFaults(world, WRITE_FAULTS.filter(hasCode), error);
  if (runsAsRoot) return;
  const { workDir } = world.server.f;
  onThisMachine(`chmod 0500 ${shQuote(workDir)}`);
  const tried = await forEachTool(GET_TOOLS, ["old", "new"], (tool, localPath) => get(world, tool, localPath, { overwrite: localPath === "old" }));
  onThisMachine(`chmod 0755 ${shQuote(workDir)}`);
  expect(tried).toHaveLength(4);
  for (const { name, localPath, result } of tried) {
    const reason = `EACCES: permission denied, open '${join(workDir, ".<name>.part")}'`;
    expect(withPartName(textOf(result)), name).toBe(error.replace("<path>", join(workDir, localPath)).replace("<reason>", reason));
    expect(result.isError, name).toBe(true);
  }
  await expectNothingLocal(world);
});

Then(
  /^this includes a failure that carries no operating-system error code \(one that is not an error object, or is empty\): it never counts as the file having been created during the download, and it never crashes the call$/,
  async (world: GetWorld) => {
    await tryWriteFaults(world, WRITE_FAULTS.filter((fault) => !hasCode(fault)), world.writeError);
    for (const tool of GET_TOOLS) await expectDownloaded(world, tool, await get(world, tool, "old", { overwrite: true }), true);
  },
);

const LINE = "a-line-of-the-file";
const CONTENTS = `${LINE} 1\n${LINE} 2\n`;
const SIZE_AND_HASH = `Size: 42 bytes. SHA-256: ${sha256(CONTENTS)}`;

Given("a file transfer", async (world: GetWorld) => {
  await startTransfers(world, {});
});

const transfersOfContents = async (world: GetWorld) => {
  const tried: Transfer[] = [];
  for (const tool of PUT_TOOLS) {
    for (const kind of ["new", "old"]) tried.push(await put(world, tool, `${REMOTE}/${kind}-${tool}`, {}));
  }
  for (const tool of GET_TOOLS) {
    for (const kind of ["new", "old"]) tried.push(await get(world, tool, `${kind}-${tool}`, { overwrite: kind === "old" }));
  }
  return tried;
};

Then("its result shows paths, size and SHA-256, never file contents", async (world: GetWorld) => {
  const { docker, server } = world;
  const { workDir } = server.f;
  const prepareFiles = async () => {
    for (const name of ["upload", ...GET_TOOLS.map((tool) => `old-${tool}`)]) await write(join(workDir, name), CONTENTS);
    const remote = [SOURCE, ...PUT_TOOLS.map((tool) => `${REMOTE}/old-${tool}`)];
    docker.exec(remote.map((path) => `printf %s ${shQuote(CONTENTS)} > ${path} && chown example-user:example-user ${path} && chmod 0644 ${path}`).join(" && "));
  };
  await prepareFiles();
  const worked = await transfersOfContents(world);
  const as = (tool: string) => (tool.endsWith("_sudo") ? "root through sudo" : "example-user");
  const words = (user: string) => `owner ${user}, group ${user}, mode 0644`;
  const uploaded = PUT_TOOLS.flatMap((tool) => {
    const start = (kind: string) =>
      `Uploaded ${join(workDir, "upload")} to ${HOST}:${REMOTE}/${kind}-${tool} as ${as(tool)}.\n${SIZE_AND_HASH} (checked on the Host).\n`;
    return [
      `${start("new")}New file: ${words(tool === "ssh_put" ? "example-user" : "root")}.`,
      `${start("old")}${keptText(docker, tool, `${REMOTE}/old-${tool}`, words("example-user"))}`,
    ];
  });
  const downloaded = GET_TOOLS.flatMap((tool) =>
    [`new-${tool}`, `old-${tool}, replacing the local file`].map(
      (to) => `Downloaded ${HOST}:${SOURCE} as ${as(tool)} to ${join(workDir, to)}.\n${SIZE_AND_HASH}.`,
    ),
  );
  expect(worked.map(({ result }) => textOf(result))).toEqual([...uploaded, ...downloaded]);
  wrapCat(world);
  await onLocal((fs) => Effect.forEach(GET_TOOLS, (tool) => fs.remove(join(workDir, `new-${tool}`))));
  docker.exec(`rm ${PUT_TOOLS.map((tool) => `${REMOTE}/new-${tool}`).join(" ")}`);
  await prepareFiles();
  beforeCat(world, `if [ -n "$2" ]; then head -c 30 "$2"; echo 'cat: Input/output error' >&2; exit 1; fi`);
  const failed = await transfersOfContents(world);
  expect(failed).toHaveLength(8);
  for (const { name, result } of failed) expect(textOf(result), name).toMatch(/^ssh_(put|get)(_sudo)? (to|from) .* failed: .*(Writing \/srv\S+ failed|cat: Input\/output error)/);
  for (const { name, result } of [...worked, ...failed]) expect(JSON.stringify(result), name).not.toContain(LINE);
  expectAllFailed(failed);
});
