/**
 * Step definitions of `features/control-sockets.feature`.
 *
 * Never the Operator's own control socket folder, which may hold the sockets of a running MCP server:
 * - Processes of `src/main.ts` run as an OS user with a uid that no account has: `process.getuid` gives it, and `lstat`
 *   gives it as the owner of every file. So they choose the default folder of that uid, which the steps remove.
 * - Every other MCP server gets a control socket folder in a temporary folder.
 *
 * A half-built subfolder is a real one: a process of `test/stdio-server.ts` stops where it would rename it into place.
 * To see that nothing is closed, one holds a hard link to the control socket of an open Connection. A busy process, one
 * that refuses the first check, is a killed one at whose path the test listens before the second check.
 */
import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { createServer } from "node:net";
import { basename, dirname, join } from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Effect, FileSystem, Layer, Option } from "effect";
import { SecureRandom } from "effect/crypto";
import { Given, Then, When } from "quickpickle";
import { expect, vi } from "vitest";
import { ALIVE_SOCKET, BUILDING_PREFIX } from "../../src/control-dir.ts";
import { connectExampleHost4, GUI_PINENTRY, startApiFixture } from "../api-server.ts";
import { type Fixture, isWaiting, onLocal, startFixture, testClock, textOf } from "../fixture.ts";
import { ACCOUNT_HOME_IS_HOME, MAIN } from "../main-process.ts";
import { apiProfile, expectFailure, onlyOne, type ProgramsWorld, programsOf, type Tried } from "./example-hosts.ts";
import { localSshd, testApi } from "./servers.ts";

interface Account {
  readonly uid: number;
  readonly home: string;
  readonly folder: string;
}

interface Process {
  readonly subfolder: string;
  readonly call: (name: string, args: Record<string, unknown>) => Promise<string>;
  readonly kill: () => Promise<void>;
}

interface Sockets {
  readonly control: string;
  readonly forward: string;
  readonly alive: string;
}

interface Rename {
  readonly from: string;
  readonly to: string;
  readonly inFolder: ReadonlyArray<string>;
  readonly answered: boolean;
}

interface HalfBuilt {
  readonly name: string;
  readonly process: "running" | "busy" | "killed" | "ended before it listened";
  readonly ageMs: number;
  readonly controlSocket?: string;
}

interface Found extends HalfBuilt {
  readonly before: ReadonlyArray<string>;
  readonly after: ReadonlyArray<string> | "removed";
  readonly answers: boolean;
}

interface Refused {
  readonly name: string;
  readonly folder: string;
  readonly before: ReadonlyArray<string>;
  readonly after: ReadonlyArray<string>;
  readonly tried: ReadonlyArray<Tried>;
}

interface World extends ProgramsWorld {
  account: Account;
  first: Process;
  other: Process;
  sockets: Sockets;
  rename: Rename;
  stale: ReadonlyArray<HalfBuilt>;
  withConnection: Fixture;
  found: ReadonlyArray<Found>;
  refused: ReadonlyArray<Refused>;
}

const preload = (script: string) => ["--import", `data:text/javascript,${encodeURIComponent(script)}`];

const runsAsUid = (uid: number) =>
  preload(`
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    process.getuid = () => ${uid};
    const { lstat } = fs;
    fs.lstat = (path, options, done) =>
      lstat(path, options, (error, info) => {
        if (info !== undefined) info.uid = typeof info.uid === "bigint" ? ${uid}n : ${uid};
        done(error, info);
      });
    syncBuiltinESMExports();
  `);

const NO_UMASK = preload("process.umask(0);");

const hasPid = (pid: number) => preload(`Object.defineProperty(process, "pid", { value: ${pid} });`);

const STOPS_BEFORE_THE_RENAME = preload(`
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  fs.rename = () => {
    process.stdout.write("built");
    setInterval(() => {}, 60_000);
  };
  syncBuiltinESMExports();
`);

const exists = (path: string) => onLocal((fs) => fs.exists(path));

const list = (folder: string) => onLocal((fs) => fs.readDirectory(folder)).then((names) => names.sort());

const typeOf = (path: string) => onLocal((fs) => Effect.map(fs.lstat(path), ({ type }) => type));

const modeOf = (path: string) => onLocal((fs) => Effect.map(fs.lstat(path), ({ mode }) => mode & 0o777));

const octal = (digits: number) => Number.parseInt(String(digits), 8);

const answers = (socket: string) =>
  NodeSocket.makeNet({ path: socket }).pipe(
    Effect.flatMap((client) => Effect.scoped(client.reader)),
    Effect.isSuccess,
  );

const LOWEST_10_DIGIT_UID = 4_000_000_000;
const UID_LIMIT = 4_294_967_295;

const accountOf = async (world: World): Promise<Account> => {
  const uid = randomInt(LOWEST_10_DIGIT_UID, UID_LIMIT);
  const folder = `/tmp/ssh-secrets-mcp-${uid}`;
  expect(await exists(folder)).toBe(false);
  world.context.onTestFinished(() => onLocal((fs) => fs.remove(folder, { recursive: true, force: true })));

  const programs = await programsOf(world);
  const [pass, sshd, api] = [await programs.add("own-pass", "pass"), await localSshd(), await testApi()];
  api.reset();
  const home = await onLocal((fs) => fs.makeTempDirectory({ prefix: "sst-home-" }));
  world.context.onTestFinished(() => onLocal((fs) => fs.remove(home, { recursive: true, force: true })));
  const write = (path: string, text: string) =>
    onLocal((fs) =>
      Effect.andThen(fs.makeDirectory(dirname(join(home, path)), { recursive: true, mode: 0o700 }), fs.writeFileString(join(home, path), text)),
    );
  await write(".ssh/config", sshd.hostBlock("example-host-4"));
  await write(".gnupg/gpg-agent.conf", GUI_PINENTRY);
  await write(
    ".config/ssh-secrets-mcp/config.yaml",
    `hosts:\n  example-host-4: { sudo: false }\npass_path: ${pass}\napi:\n${apiProfile(api.port)}`,
  );
  return { uid, home, folder };
};

const startProcess = async (world: World, { uid, home, folder }: Account, nodeArgs: ReadonlyArray<string>): Promise<Process> => {
  const before = (await exists(folder)) ? await list(folder) : [];
  const args = [...ACCOUNT_HOME_IS_HOME, ...runsAsUid(uid), ...NO_UMASK, ...nodeArgs, MAIN];
  const transport = new StdioClientTransport({ command: process.execPath, args, env: { HOME: home } });
  const client = new Client({ name: "test", version: "0" });
  const closed = new Promise<void>((resolve) => {
    client.onclose = resolve;
  });
  await client.connect(transport);
  world.context.onTestFinished(() => client.close());
  const { pid } = transport;
  if (pid === null) throw new Error("the MCP server process has no process ID");
  expect(await exists(folder), `${folder} is there`).toBe(true);
  const name = onlyOne((await list(folder)).filter((entry) => !before.includes(entry)), "new subfolders");
  return {
    subfolder: join(folder, name),
    call: async (tool, toolArgs) => {
      const { content } = await client.callTool({ name: tool, arguments: toolArgs });
      return JSON.stringify(content);
    },
    kill: async () => {
      process.kill(pid, "SIGKILL");
      await closed;
    },
  };
};

const newSocketOf = async (folder: string, act: () => Promise<void>) => {
  const socketsNow = async () => {
    const paths = (await list(folder)).map((name) => join(folder, name));
    const types = await Promise.all(paths.map(typeOf));
    return paths.filter((_, i) => types[i] === "Socket");
  };
  const before = await socketsNow();
  await act();
  return onlyOne((await socketsNow()).filter((path) => !before.includes(path)), `new sockets in ${folder}`);
};

const makeSockets = async ({ subfolder, call }: Process): Promise<Sockets> => {
  const { address } = await localSshd();
  const alive = join(subfolder, ALIVE_SOCKET);
  expect(await typeOf(alive)).toBe("Socket");
  const control = await newSocketOf(subfolder, async () => {
    expect(await call("ssh_connect", { host: "example-host-4", address })).toMatch(/Connected to 'example-host-4'/);
  });
  const forward = await newSocketOf(subfolder, async () => {
    expect(await call("api_get", { profile: "app", path: "/a" })).toMatch(/HTTP 200 OK/);
  });
  return { control, forward, alive };
};

Given("an MCP server process runs", async (world: World) => {
  world.account = await accountOf(world);
  world.first = await startProcess(world, world.account, []);
});

Then("the control socket folder is `\\/tmp\\/ssh-secrets-mcp-<uid>\\/`, mode `{int}`", async (world: World, mode: number) => {
  const { folder } = world.account;
  expect(await typeOf(folder)).toBe("Directory");
  expect(await modeOf(folder)).toBe(octal(mode));

  await onLocal((fs) => fs.chmod(folder, 0o755));
  world.other = await startProcess(world, world.account, []);
  expect(await modeOf(folder), "a folder that is there already, with a wider mode").toBe(octal(mode));
});

Then(
  "the MCP server process keeps its ssh control sockets and its API forward sockets in its own subfolder there, with a random name, mode `{int}`",
  async (world: World, mode: number) => {
    const { first, other, account } = world;
    for (const server of [first, other]) {
      await makeSockets(server);
      expect(await modeOf(server.subfolder)).toBe(octal(mode));
      expect(basename(server.subfolder)).toMatch(/^[\w-]{16}$/);
    }
    expect(first.subfolder).not.toBe(other.subfolder);
    expect(await list(account.folder)).toEqual([first.subfolder, other.subfolder].map((path) => basename(path)).sort());
  },
);

const ELSEWHERE = "elsewhere";

const stateOf = async (path: string): Promise<string> => {
  const info = await onLocal((fs) => Effect.option(fs.lstat(path)));
  if (Option.isNone(info)) return "nothing";
  const { type, mode, mtime } = info.value;
  const entries = type === "Directory" ? await list(path) : [];
  return JSON.stringify({ type, mode, changed: Option.getOrUndefined(mtime), entries });
};

const statesOf = (folder: string) => Promise.all([stateOf(folder), stateOf(join(dirname(folder), ELSEWHERE))]);

interface NotOwned {
  readonly name: string;
  readonly ofAnotherUser?: true;
  readonly make: (fs: FileSystem.FileSystem, folder: string, elsewhere: string) => Effect.Effect<void, unknown>;
}

const NOT_OWNED: ReadonlyArray<NotOwned> = [
  {
    name: "a symlink to a folder of the Operator's OS user",
    make: (fs, folder, elsewhere) => Effect.andThen(fs.makeDirectory(elsewhere, { mode: 0o755 }), fs.symlink(elsewhere, folder)),
  },
  { name: "a symlink to nothing", make: (fs, folder, elsewhere) => fs.symlink(elsewhere, folder) },
  { name: "a file", make: (fs, folder) => fs.writeFileString(folder, "a file, not a folder") },
  { name: "a folder of another user", ofAnotherUser: true, make: (fs, folder) => fs.makeDirectory(folder, { mode: 0o755 }) },
];

const callEveryTool = async (f: Fixture): Promise<Tried[]> => {
  const { tools } = await f.client.listTools();
  const tried: Tried[] = [];
  for (const { name } of tools) tried.push({ name, result: await f.callTool(name) });
  return tried;
};

const startOn = async (world: World, { name, ofAnotherUser, make }: NotOwned): Promise<Refused> => {
  let before: ReadonlyArray<string> = [];
  const getuid = vi.spyOn(process, "getuid");
  if (ofAnotherUser) getuid.mockReturnValue(randomInt(LOWEST_10_DIGIT_UID, UID_LIMIT));
  const f = await startFixture({
    config: "hosts: {}\n",
    beforeStart: async ({ controlDir }) => {
      await onLocal((fs) => make(fs, controlDir, join(dirname(controlDir), ELSEWHERE)));
      before = await statesOf(controlDir);
    },
  }).finally(() => {
    getuid.mockRestore();
  });
  world.context.onTestFinished(() => f.close());
  const tried = await callEveryTool(f);
  return { name, folder: f.controlDir, before, after: await statesOf(f.controlDir), tried };
};

Given(
  /^the control socket folder is not a folder owned by the Operator's OS user \(for example a symlink, or a folder of another user\)$/,
  async (world: World) => {
    const refused: Refused[] = [];
    for (const notOwned of NOT_OWNED) refused.push(await startOn(world, notOwned));
    world.refused = refused;
  },
);

Then("the MCP server does not use it, and every tool call fails, naming the folder", (world: World) => {
  expect(world.refused).toHaveLength(NOT_OWNED.length);
  for (const { name, folder, before, after, tried } of world.refused) {
    expect(after, name).toEqual(before);
    expect(tried.map((one) => one.name), name).toContain("ssh_connect");
    for (const one of tried) expectFailure({ ...one, name: `${one.name}, ${name}` }, `Control socket folder ${folder} is `);
  }
});

Given("another MCP server process's subfolder in the control socket folder", async (world: World) => {
  world.account = await accountOf(world);
  world.first = await startProcess(world, world.account, hasPid(process.pid));
  world.other = await startProcess(world, world.account, hasPid(process.pid));
});

Given("that process's process ID has been reused", async (world: World) => {
  await world.first.kill();
  expect(await typeOf(join(world.first.subfolder, ALIVE_SOCKET))).toBe("Socket");
});

Then(
  /^an MCP server process can tell from that subfolder whether that process is still running \(see `features\/process\.feature`\)$/,
  async (world: World) => {
    const { account, other } = world;
    const next = await startProcess(world, account, []);
    expect(await list(account.folder)).toEqual([other.subfolder, next.subfolder].map((path) => basename(path)).sort());
    expect(await Effect.runPromise(answers(join(other.subfolder, ALIVE_SOCKET)))).toBe(true);
  },
);

const recordingRenames = (renames: Rename[]) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) =>
          Effect.gen(function* () {
            const [inFolder, answered] = [yield* fs.readDirectory(dirname(from)), yield* answers(join(from, ALIVE_SOCKET))];
            renames.push({ from, to, inFolder, answered });
            yield* fs.rename(from, to);
          }),
      });
    }),
  ).pipe(Layer.provide(NodeFileSystem.layer));

const buildThenRename = async (world: World) => {
  const renames: Rename[] = [];
  const f = await startFixture({ config: "hosts: {}\n", fileSystem: recordingRenames(renames) });
  world.context.onTestFinished(() => f.close());
  const rename = onlyOne(renames, "renames");
  expect(dirname(rename.from)).toBe(f.controlDir);
  expect(basename(rename.from)).toMatch(/^\./);
  expect(rename.inFolder, "nothing is there under another name before the rename").toEqual([basename(rename.from)]);
  expect(rename.to).toBe(f.socketDir);
  expect(basename(rename.to)).not.toMatch(/^\./);
  expect(await list(f.controlDir)).toEqual([basename(rename.to)]);
  world.rename = rename;
};

Given("an MCP server process built its subfolder under a name starting with `.`, then renamed it into place", buildThenRename);

Then(
  /^the socket it listens on \(see `features\/process\.feature`\) still answers at its path in the renamed subfolder$/,
  async (world: World) => {
    const { rename } = world;
    expect(rename.answered, "before the rename").toBe(true);
    expect(await Effect.runPromise(answers(join(rename.to, ALIVE_SOCKET)))).toBe(true);
  },
);

Given("each MCP server process builds its subfolder under a name starting with `.`, then renames it into place", buildThenRename);

const LAST_CHANGED_S = 1_700_000_000;
const MINUTE_MS = 60_000;
const CHECK_AGAIN_MS = 100;

const REFUSES_WHEN_OLD: Readonly<Record<HalfBuilt["process"], boolean>> = {
  running: false,
  busy: true,
  killed: true,
  "ended before it listened": false,
};

const STDIO_SERVER = join(import.meta.dirname, "..", "stdio-server.ts");

const halfBuild = async (world: World, controlDir: string, state: HalfBuilt["process"]): Promise<string> => {
  const dir = dirname(controlDir);
  const options = {
    configFile: join(dir, "config", "config.yaml"),
    passStore: join(dir, "password-store"),
    controlDir,
    home: join(dir, "home"),
    localUser: "example-user",
  };
  const args = [...STOPS_BEFORE_THE_RENAME, STDIO_SERVER, JSON.stringify(options)];
  const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "inherit"], env: {} });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const kill = async () => {
    child.kill("SIGKILL");
    await exited;
  };
  world.context.onTestFinished(kill);
  await Promise.race([
    new Promise((resolve) => child.stdout.once("data", resolve)),
    exited.then(() => Promise.reject(new Error("the MCP server process ended before it built its subfolder"))),
  ]);
  const folder = join(controlDir, onlyOne(await list(controlDir), "half-built subfolders"));
  if (state !== "running") await kill();
  if (state === "ended before it listened") await onLocal((fs) => fs.remove(join(folder, ALIVE_SOCKET)));
  return folder;
};

const listenAt = async (world: World, socket: string) => {
  await onLocal((fs) => fs.remove(socket));
  const server = createServer((client) => client.destroy());
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  world.context.onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
};

const startBeside = async (world: World, halfBuilt: HalfBuilt): Promise<Found> => {
  const { controlSocket } = halfBuilt;
  const clock = testClock();
  await Effect.runPromise(clock.setTime(LAST_CHANGED_S * 1000 + halfBuilt.ageMs));
  let folder = "";
  let before: ReadonlyArray<string> = [];
  let started = false;
  let refusedOnce = false;
  const starting = startFixture({
    config: "hosts: {}\n",
    clock,
    beforeStart: async ({ controlDir }) => {
      folder = await halfBuild(world, controlDir, halfBuilt.process);
      if (controlSocket !== undefined) await onLocal((fs) => fs.link(controlSocket, join(folder, basename(controlSocket))));
      before = await list(folder);
      await onLocal((fs) => fs.utimes(folder, LAST_CHANGED_S, LAST_CHANGED_S));
    },
  }).finally(() => {
    started = true;
  });
  const elapseUntilStarted = async () => {
    if (isWaiting(clock, CHECK_AGAIN_MS)) {
      if (halfBuilt.process === "busy" && !refusedOnce) await listenAt(world, join(folder, ALIVE_SOCKET));
      refusedOnce = true;
      await Effect.runPromise(clock.adjust(CHECK_AGAIN_MS));
    }
    return started;
  };
  world.context.onTestFinished(() => starting.then((f) => f.close(), () => undefined));
  await expect.poll(elapseUntilStarted, { timeout: 20_000 }).toBe(true);
  await starting;
  expect(refusedOnce, `${halfBuilt.name}: a check was refused`).toBe(REFUSES_WHEN_OLD[halfBuilt.process] && halfBuilt.ageMs > MINUTE_MS);
  return {
    ...halfBuilt,
    before,
    after: (await exists(folder)) ? await list(folder) : "removed",
    answers: await Effect.runPromise(answers(join(folder, ALIVE_SOCKET))),
  };
};

const startBesideEach = async (world: World, halfBuilt: ReadonlyArray<HalfBuilt>) => {
  const found: Found[] = [];
  for (const one of halfBuilt) found.push(await startBeside(world, one));
  return found;
};

Given("a `.` folder last changed more than {int} minute ago, whose process counts as ended", async (world: World, minutes: number) => {
  const sshd = await localSshd();
  world.withConnection = await startFixture({
    config: "hosts:\n  example-host-4: { sudo: false }\n",
    sshConfig: sshd.hostBlock("example-host-4"),
  });
  world.context.onTestFinished(() => world.withConnection.close());
  await connectExampleHost4(world.withConnection, sshd);
  const { sockets, socketDir } = world.withConnection;
  const controlSocket = join(socketDir, onlyOne(await sockets(), "control sockets"));
  const ageMs = minutes * MINUTE_MS + 1;
  world.stale = [
    { name: "its process ended before it listened", process: "ended before it listened", ageMs },
    { name: "its process was killed", process: "killed", ageMs, controlSocket },
  ];
});

When("an MCP server process starts", async (world: World) => {
  world.found = await startBesideEach(world, world.stale);
});

Then("it removes the folder", (world: World) => {
  expect(world.found.map(({ name, after }) => ({ name, after }))).toEqual(world.stale.map(({ name }) => ({ name, after: "removed" })));
});

Then("nothing is closed", async (world: World) => {
  const ran = await world.withConnection.callTool("ssh_run", { host: "example-host-4", command: "echo still open" });
  expect(textOf(ran)).toBe("still open\n[exit 0]");
});

Given(
  "a `.` folder last changed {int} minute ago or less, or whose process counts as running",
  async (world: World, minutes: number) => {
    const limitMs = minutes * MINUTE_MS;
    world.found = await startBesideEach(world, [
      { name: "changed just now, not listening yet", process: "ended before it listened", ageMs: 0 },
      { name: "changed at the limit, not listening yet", process: "ended before it listened", ageMs: limitMs },
      { name: "changed at the limit, its process killed", process: "killed", ageMs: limitMs },
      { name: "changed over the limit, its process running", process: "running", ageMs: limitMs + 1 },
      { name: "changed over the limit, its process refusing the first check only", process: "busy", ageMs: limitMs + 1 },
      { name: "changed a day ago, its process running", process: "running", ageMs: 24 * 60 * MINUTE_MS },
    ]);
  },
);

Then("it is left alone", (world: World) => {
  expect(world.found.map(({ process: state }) => state)).toContain("busy");
  for (const { name, process: state, before, after, answers: answered } of world.found) {
    expect(after, name).toEqual(before);
    expect(answered, name).toBe(state === "running" || state === "busy");
  }
});

Given("an MCP server process makes a socket", async (world: World) => {
  world.account = await accountOf(world);
  world.first = await startProcess(world, world.account, []);
  world.sockets = await makeSockets(world.first);
});

const FIXED_BYTE = 0xff;
const NAME_FROM_FIXED_BYTES = "________________";

Then("its name cannot be predicted from the Host alias or the Login user", async (world: World) => {
  const sshd = await localSshd();
  const [api, programs] = [await testApi(), await programsOf(world)];
  const pass = await programs.add("own-pass", "pass");
  const fixedBytes = SecureRandom.make((size) => new Uint8Array(size).fill(FIXED_BYTE));
  const renames: Rename[] = [];
  const f = await startApiFixture(sshd, pass, apiProfile(api.port), {
    secureRandom: Layer.succeed(SecureRandom.SecureRandom, fixedBytes),
    fileSystem: recordingRenames(renames),
  });
  world.context.onTestFinished(() => f.close());
  await connectExampleHost4(f, sshd);
  expect(textOf(await f.callTool("api_get", { profile: "app", path: "/a" }))).toMatch(/^HTTP 200 OK/);
  const building = renames.map(({ from }) => from).filter((from) => dirname(from) === f.controlDir);
  expect(building, "the subfolder's name while the process builds it").toEqual([join(f.controlDir, `${BUILDING_PREFIX}${NAME_FROM_FIXED_BYTES}`)]);
  expect(await list(f.controlDir), "nothing but the random source makes the names").toEqual([NAME_FROM_FIXED_BYTES]);
  expect((await f.sockets()).sort()).toEqual([`ctl-${NAME_FROM_FIXED_BYTES}`, `fwd-${NAME_FROM_FIXED_BYTES}`]);
});

Then("socket names change each time the MCP server starts", async (world: World) => {
  const { sockets, first, account } = world;
  const next = await startProcess(world, account, []);
  const nextSockets = await makeSockets(next);
  expect(basename(next.subfolder)).not.toBe(basename(first.subfolder));
  expect(basename(nextSockets.control)).not.toBe(basename(sockets.control));
  expect(basename(nextSockets.forward)).not.toBe(basename(sockets.forward));
  expect(nextSockets.alive).not.toBe(sockets.alive);
});

const REAL_TMP = "/private";
const SSH_TEMPORARY_SUFFIX = ".0123456789abcdef";
const NUL_BYTES = 1;

Then("every socket path fits the {int}-byte limit on macOS", (world: World, limit: number) => {
  const { control, forward, alive } = world.sockets;
  expect(control).toMatch(/^\/tmp\/ssh-secrets-mcp-\d{10}\//);
  const whileBuilding = join(dirname(dirname(alive)), `${BUILDING_PREFIX}${basename(dirname(alive))}`, basename(alive));
  for (const path of [`${control}${SSH_TEMPORARY_SUFFIX}`, forward, alive, whileBuilding]) {
    expect(Buffer.byteLength(`${REAL_TMP}${path}`) + NUL_BYTES, path).toBeLessThanOrEqual(limit);
  }
});
