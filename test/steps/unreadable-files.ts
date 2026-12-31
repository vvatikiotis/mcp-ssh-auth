/**
 * Step definitions of the general rule of `features/unreadable.feature`: what a file or a folder that is missing means, and
 * what happens when it cannot be read. The other step files of this feature have the faults of each topic; these steps try
 * a real one of every topic, and what no other scenario of the feature tries: the config file, `pass_store`, a `ca_file`, the
 * `pass` store, `~/.claude.json`, and a local file whose own permissions refuse it.
 *
 * The calls that need a Credential come first, as `ssh_connect` can only log in to example-host-2 while no Connection to it is
 * open. A transfer resolves the `pass` store before it looks up an entry, as a folder that it never touches. So a store that is
 * a link loop fails the transfer there.
 */
import { dirname, join } from "node:path";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { failingFileSystem } from "../failing-file-system.ts";
import { onLocal } from "../fixture.ts";
import { callsOn, profileText, startWithApi } from "./config.ts";
import { write } from "./config-include.ts";
import { HOST } from "./connect-hosts.ts";
import { connect, connected, expectFailure, expectText, listHosts, lock, onlyOne, readsSoFar, type Server, type Tried } from "./example-hosts.ts";
import { neededArguments, notOpen, SUDO_TOOLS } from "./tool-calls.ts";
import { GET_TOOLS, PUT_TOOLS, TOOLS, worked, writeLocal } from "./transfer-calls.ts";
import { uncheckedError } from "./unreadable-control-socket.ts";
import {
  everyToolFails,
  expectReads,
  expectReadsWithoutConf,
  type Reading,
  readingFails,
  startReading,
  startsWithout,
  uncheckedCandidate,
  unreadableConf,
  unresolvedPinentry,
} from "./unreadable-credentials.ts";
import {
  attempt,
  attemptsOf,
  type Break,
  expectErrors,
  expectNothingDone,
  failWithoutCode,
  type Fault,
  MISSING,
  missingWays,
  NO_CODE,
  type Undo,
  UNREADABLE,
  type UnreadableWorld,
  unreadableWays,
  type Way,
} from "./unreadable-paths.ts";
import { expectChecksFail, expectNothingFrom, type SshConfigWorld, unreadAfterSsh } from "./unreadable-ssh-config.ts";
import { transferWith } from "./unreadable-transfers.ts";

interface World extends UnreadableWorld, SshConfigWorld {
  server: Server;
  reading: Reading;
  unreadConfigs: Awaited<ReturnType<typeof unreadAfterSsh>>;
}

const KEY_ONLY = "example-host-5";

const openSocketOf = async (server: Server) => {
  const { f } = server;
  const others = await f.sockets();
  await connected(server, HOST);
  const added = (await f.sockets()).filter((name) => name.startsWith("ctl-") && !others.includes(name));
  return join(f.socketDir, onlyOne(added, "new control sockets"));
};

const sudoOnKeyOnly = async ({ f, docker }: Server) => {
  const args = neededArguments({ host: KEY_ONLY, address: docker.address, rootHost: KEY_ONLY, profile: "app", remote: "/var/tmp" });
  const tried: Tried[] = [];
  for (const tool of SUDO_TOOLS) tried.push({ name: tool, result: await f.callTool(tool, args[tool]) });
  return tried;
};

type BreakAtStart = (path: string) => Promise<Undo> | Undo;

const everyToolFailsWithout = (world: World, code: string, breakIt: BreakAtStart, problem: string) => {
  let failing = "";
  return everyToolFails(
    world,
    {
      config: "hosts:\n  example-host-2: { sudo: true }\n",
      beforeStart: async ({ configDir }) => {
        failing = join(configDir, "config.yaml");
        await breakIt(failing);
      },
      ...(code === NO_CODE ? { fileSystem: failingFileSystem((method, path) => (method === "readFile" && path === failing ? NO_CODE : undefined)) } : {}),
    },
    `the config file, ${code}`,
    problem,
  );
};

const apiFailsWithoutCaFile = async (world: World, breakIt: BreakAtStart, problem: string) => {
  const fields = { host: "example-host-4", base_url: "https://localhost:8443", auth: "{ type: bearer, entry: api/app }", deny_paths: "[]", ca_file: "ca.pem" };
  let undo: Undo = () => undefined;
  const { f } = await startWithApi(world, `api:\n${profileText("app", fields)}`, {
    beforeStart: async ({ configDir }) => {
      await write(join(configDir, "ca.pem"), "no certificate\n");
      undo = await breakIt(join(configDir, "ca.pem"));
    },
  });
  await undo();
  const reads = await readsSoFar(world);
  const path = join(dirname(f.configFile), "ca.pem");
  expectText(
    await callsOn(f, "app"),
    `API profile 'app' is not usable: ${f.configFile}: api.app.ca_file: '${path}' ${problem}. Fix the file and restart the MCP server.`,
  );
  expect(await readsSoFar(world), "entries read").toBe(reads);
};

Given(
  /^a file or folder that the MCP server reads, or resolves \(links followed\), is missing \(it does not exist, or a part of its path is not a folder\)$/,
  async (world: World) => {
    world.reading = await startReading(world);
    world.server = world.reading.server;
  },
);

const missingAtStart = async (world: World, breaks: Break) => {
  for (const code of MISSING) {
    const make = (path: string) => breaks(path, code);
    await everyToolFailsWithout(world, code, make, "the file is missing; create it with a hosts: section (the Allowlist)");
    await apiFailsWithoutCaFile(world, make, "does not exist");
  }
  const path = join(world.reading.first, "configured");
  await startsWithout(world, "pass_store", path, missingWays(breaks, path), () => "does not exist or is not a folder");
  for (const key of ["pass_path", "gpg_path"]) await startsWithout(world, key, path, missingWays(breaks, path), () => "does not exist");
};

const missingWhenReading = async (world: World, reading: Reading) => {
  const { server, conf, first, breaks } = reading;
  await expectReadsWithoutConf(world, reading);
  const undoFirst = await breaks(first, "ENOTDIR");
  await expectReads(world, server);
  await undoFirst();

  const text = await onLocal((fs) => fs.readFileString(conf));
  for (const name of ["pinentry-tty", "pinentry-mac"]) {
    const pinentry = join(first, name);
    await onLocal((fs) => fs.writeFileString(conf, `pinentry-program ${pinentry}\n`));
    for (const { make } of missingWays(breaks, pinentry)) {
      const undo = await make();
      if (name === "pinentry-mac") await expectReads(world, server);
      else {
        const why =
          `gpg-agent uses a terminal pinentry (${pinentry}, set in ${conf}), which cannot ask for the gpg passphrase without a terminal. ` +
          `A GUI pinentry is required: set pinentry-program to pinentry-mac in ${conf}.`;
        expectText([{ name, result: await connect(server, HOST) }], readingFails(why)("ssh_connect"));
      }
      await undo();
    }
  }
  await onLocal((fs) => fs.writeFileString(conf, text));
};

const missingInTransfers = async ({ server: { f } }: World, breaks: Break) => {
  const [folder, file] = [join(f.workDir, "out"), join(f.workDir, "out", "file")];
  await writeLocal(file, "local\n");
  for (const { make } of missingWays(breaks, folder)) {
    const undo = await make();
    expectText(
      await transferWith(f, TOOLS, "out/file"),
      `The local folder ${folder} does not exist. File transfers do not create local folders: create it first.`,
    );
    await undo();
  }
  await onLocal((fs) => fs.remove(file));
  expectText(await transferWith(f, PUT_TOOLS, "out/file"), `The local file ${file} does not exist.`);
  for (const place of [".ssh", ".claude.json"]) {
    for (const { make } of missingWays(breaks, join(f.home, place))) {
      const undo = await make();
      for (const { name, result } of await transferWith(f, GET_TOOLS, "out/file")) worked(result, `${name}, without ~/${place}`);
      await undo();
    }
  }
};

const missingSocket = async (world: World, breaks: Break) => {
  const { f } = world.server;
  for (const code of MISSING) {
    const undo = await breaks(await openSocketOf(world.server), code);
    expect(await listHosts(f), code).toContainEqual(expect.objectContaining({ host: HOST, connection_open: false }));
    expectText([{ name: `ssh_run, ${code}`, result: await f.callTool("ssh_run", { host: HOST, command: "true" }) }], notOpen(HOST));
    await undo();
  }
};

const missingStore = async ({ server }: World, breaks: Break) => {
  const { f } = server;
  for (const { code, make } of missingWays(breaks, f.passStore)) {
    const undo = await make();
    expectFailure({ name: `ssh_connect, ${code}`, result: await connect(server, HOST) }, /no pass entry <…>\/example-host-2\/example-user exists, so no password was offered/);
    for (const { name, result } of await sudoOnKeyOnly(server)) {
      expectFailure({ name: `${name}, ${code}`, result }, /^sudo is unavailable on 'example-host-5': no pass entry <…>\/example-host-5\/keyuser holds the sudo password /);
    }
    await undo();
  }
};

Then("that keeps the meaning the scenarios in `features\\/` give it", async (world: World) => {
  const { reading } = world;
  const { breaks } = reading;
  await missingAtStart(world, breaks);
  await expectNothingFrom(world, breaks);
  await missingWhenReading(world, reading);
  await missingSocket(world, breaks);
  await connected(world.server, HOST);
  await missingInTransfers(world, breaks);
  await world.server.f.callTool("ssh_close", { host: HOST });
  await missingStore(world, breaks);
});

const unresolvedPlace = (local: string, place: string, code: string) =>
  `REFUSED: local path '${local}': ${place}, which file transfers never touch, cannot be resolved: ${code}.`;

const storeFault = (server: Server, { code, make }: Way, fix: string): Fault => {
  const problem = (host: string, user: string) =>
    `The pass store '${server.f.passStore}' cannot be read (${code}), so the pass entry of '${host}' as '${user}' cannot be looked up.${fix}`;
  return {
    what: "the pass store",
    code,
    make,
    calls: async () => [{ name: "ssh_connect", result: await connect(server, HOST) }, ...(await sudoOnKeyOnly(server))],
    text: (tool) => (tool === "ssh_connect" ? `${problem(HOST, "example-user")} Not connecting.` : `${problem(KEY_ONLY, "keyuser")} Nothing was run.`),
  };
};

const loopingStore = (server: Server, way: Way): Fault => {
  const fault = storeFault(server, way, "");
  const local = new Map([["ssh_put_sudo", "upload"], ["ssh_get_sudo", "got-sudo"]]);
  return {
    ...fault,
    text: (tool) => {
      const path = local.get(tool);
      return path === undefined ? fault.text(tool) : unresolvedPlace(path, server.f.passStore, way.code);
    },
  };
};

const credentialFaults = (world: World, reading: Reading): ReadonlyArray<Fault> => {
  const { server, breaks } = reading;
  const { passStore } = server.f;
  return [
    ...[unreadableConf(reading), unresolvedPinentry(world, reading), uncheckedCandidate(world, reading)].flatMap((faults) =>
      faults.filter(({ code }) => code === "EACCES").slice(0, 1),
    ),
    storeFault(server, { code: "EACCES", make: () => lock(world, passStore) }, " The Operator makes it, and every folder in it, readable by this OS user."),
    loopingStore(server, { code: "ELOOP", make: () => breaks(passStore, "ELOOP") }),
  ];
};

const connectionFaults = async (world: World, { server, breaks }: Reading): Promise<ReadonlyArray<Fault>> => {
  const { f } = server;
  const socket = await openSocketOf(server);
  const [folder, claudeJson] = [join(f.workDir, "out"), join(f.home, ".claude.json")];
  const file = join(folder, "file");
  await writeLocal(file, "local\n");
  const transfers = (what: string, tools: typeof TOOLS, { code, make }: Way, text: string): Fault => ({
    what,
    code,
    make,
    calls: () => transferWith(f, tools, "out/file"),
    text: () => text,
  });
  return [
    ...[f.workDir, folder].flatMap((path) =>
      UNREADABLE.map((code) =>
        transfers(path, TOOLS, { code, make: () => breaks(path, code) }, `The ${path === folder ? "local folder" : "working directory"} ${path} cannot be resolved: ${code}.`),
      ),
    ),
    transfers(file, PUT_TOOLS, { code: "EACCES", make: () => lock(world, folder) }, `The local file ${file} cannot be checked: EACCES. Nothing was uploaded.`),
    transfers(file, GET_TOOLS, { code: "EACCES", make: () => lock(world, folder) }, `The local file ${file} cannot be checked: EACCES. Nothing was downloaded.`),
    transfers(file, PUT_TOOLS, { code: "EACCES", make: () => lock(world, file) }, `EACCES: permission denied, open '${file}'`),
    ...unreadableWays(world, breaks, claudeJson).map((way) =>
      transfers(claudeJson, TOOLS, way, unresolvedPlace("out/file", claudeJson, way.code)),
    ),
    ...[
      { code: "EACCES", make: () => lock(world, f.socketDir) },
      { code: "ELOOP", make: () => breaks(socket, "ELOOP") },
    ].map((way) => ({
      ...way,
      what: socket,
      calls: async () => [{ name: "ssh_run", result: await f.callTool("ssh_run", { host: HOST, command: "true" }) }],
      text: () => uncheckedError(f, HOST, socket, way.code),
    })),
  ];
};

Given(
  /^a file or folder that the MCP server reads, or resolves \(links followed\), exists but cannot be read or resolved \(for example its permissions refuse it, or a link loops\)$/,
  async (world: World) => {
    world.reading = await startReading(world);
    const { reading } = world;
    world.server = reading.server;
    await attempt(world, reading.server, credentialFaults(world, reading));
    await attempt(world, reading.server, await connectionFaults(world, reading));
    world.unreadConfigs = await unreadAfterSsh(world, reading.breaks);
  },
);

Then(
  /^the call, or the check, fails, naming the path and the error code \("no error code" when the error has none\)$/,
  async (world: World) => {
    const { breaks, first } = world.reading;
    expect(attemptsOf(world)).toHaveLength(5 + 12);
    expectErrors(world);
    expect(world.unreadConfigs).toHaveLength(6 + 3 * UNREADABLE.length);
    await expectChecksFail(world.unreadConfigs);
    for (const code of UNREADABLE) {
      const make = (path: string) => breaks(path, code);
      await everyToolFailsWithout(world, code, make, `the file cannot be read (${code})`);
    }
    await everyToolFailsWithout(world, NO_CODE, () => () => undefined, `the file cannot be read (${NO_CODE})`);
    await apiFailsWithoutCaFile(world, (path) => failWithoutCode(world, path), `cannot be read (${NO_CODE})`);
    const path = join(first, "configured");
    await startsWithout(world, "pass_store", path, unreadableWays(world, breaks, path), (code) => `cannot be checked (${code})`);
  },
);

Then("it never acts as if the file were missing or empty, and never falls back to a default", async (world: World) => {
  const { server } = world;
  expectNothingDone(world);
  worked(await server.f.callTool("ssh_run", { host: HOST, command: "true" }), "ssh_run");
  for (const { name, result } of await transferWith(server.f, GET_TOOLS, "out/file")) worked(result, name);
  await server.f.callTool("ssh_close", { host: HOST });
  await expectReads(world, server);
});
