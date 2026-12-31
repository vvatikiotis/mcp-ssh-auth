/**
 * Step definitions of `features/unreadable.feature` on what reading an entry needs: `~/.gnupg/gpg-agent.conf`, the pinentry,
 * `pass` and `gpg`. The MCP server looks for `pass` and `gpg` in two folders. The first is empty, the second holds the fake
 * programs and a pinentry that is no terminal one. So a call that went on past a path that it cannot read would run the
 * fake `pass`, and work.
 */
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { failingFileSystem } from "../failing-file-system.ts";
import { type FixtureOptions, onLocal } from "../fixture.ts";
import { start } from "./config.ts";
import { tryEach } from "./credentials.ts";
import {
  callEveryTool,
  connect,
  expectText,
  openWithoutCredential,
  programsOf,
  readsSoFar,
  type Server,
  startServer,
  startWithOwnPrograms,
} from "./example-hosts.ts";
import type { ScenarioWorld } from "./servers.ts";
import { expectRefused } from "./transfer-calls.ts";
import {
  attempt,
  type Break,
  breaksPaths,
  expectErrors,
  expectNothingDone,
  failWithoutCode,
  type Fault,
  MISSING,
  missingWays,
  NO_CODE,
  type Undo,
  unreadableWays,
  UNREADABLE,
  type UnreadableWorld,
  type Way,
} from "./unreadable-paths.ts";

/** An MCP server that reads entries, and the local files that it needs for that. */
export interface Reading {
  readonly server: Server;
  /** `~/.gnupg/gpg-agent.conf`. */
  readonly conf: string;
  /** The first folder that is searched for `pass` and `gpg`: an empty one. */
  readonly first: string;
  /** gpg-agent's default pinentry: a program next to `gpg`. */
  readonly pinentry: string;
  readonly breaks: Break;
  /** Until the function that it returns has run, `~/.gnupg/gpg-agent.conf` fails without a code. */
  readonly confWithoutCode: () => Undo;
}

interface World extends UnreadableWorld {
  reading: Reading;
}

/** An MCP server with an open Connection to the Hosts that need no Credential. */
export const startReading = async (world: UnreadableWorld): Promise<Reading> => {
  const breaks = await breaksPaths(world);
  const programs = await programsOf(world);
  const [first, second] = [join(programs.dir, "first"), join(programs.dir, "second")];
  await onLocal((fs) => fs.makeDirectory(first));
  for (const name of ["pass", "gpg"] as const) await programs.add("second", name);
  const pinentry = join(second, "pinentry");
  await onLocal((fs) => fs.writeFileString(pinentry, "#!/bin/sh\n", { mode: 0o755 }));
  let withoutCode = false;
  const server = await startServer(world, "", {
    searchFolders: [first, second],
    fileSystem: failingFileSystem((method, path) =>
      method === "readFile" && path.endsWith("/gpg-agent.conf") && withoutCode ? NO_CODE : undefined,
    ),
  });
  await openWithoutCredential(server);
  return {
    server,
    conf: join(server.f.home, ".gnupg", "gpg-agent.conf"),
    first,
    pinentry,
    breaks,
    confWithoutCode: () => {
      withoutCode = true;
      return () => {
        withoutCode = false;
      };
    },
  };
};

const LOGINS: ReadonlyMap<string, readonly [host: string, user: string]> = new Map([
  ["ssh_connect", ["example-host-2", "example-user"]],
  ["ssh_connect_root", ["example-host-7", "root"]],
]);

/** The error of a call that cannot read its Credential because of `why`. */
export const readingFails = (why: string) => (tool: string) => {
  const login = LOGINS.get(tool);
  if (login === undefined) return `${why} Nothing was ${tool.startsWith("api_") ? "sent" : "run"}.`;
  const [host, user] = login;
  return `Login to '${host}' as '${user}' failed: ${why}\n${user}@127.0.0.1: Permission denied (publickey,password).`;
};

const faultOf = ({ server }: Pick<Reading, "server">, what: string, { code, make }: Way, why: string): Fault => ({
  what,
  code,
  make,
  calls: () => tryEach(server),
  text: readingFails(why),
});

/** Each Credential can be read: a login and a call of the API work. */
export const expectReads = async (world: UnreadableWorld, { f, docker, local, api }: Server) => {
  const before = await readsSoFar(world);
  expectText(
    [{ name: "ssh_connect", result: await connect({ f, docker, local, api }, "example-host-2") }],
    `Connected to 'example-host-2' as example-user (address ${docker.address}; login: password from pass entry example-host-2/example-user).`,
  );
  await f.callTool("ssh_close", { host: "example-host-2" });
  expectText([{ name: "api_get", result: await f.callTool("api_get", { profile: "app", path: "/a" }) }], "HTTP 200 OK\nok");
  expect(await readsSoFar(world), "entries read").toBe(before + 2);
};

/** `~/.gnupg/gpg-agent.conf` cannot be read, in each way. */
export const unreadableConf = (reading: Reading): ReadonlyArray<Fault> => {
  const { conf, breaks, confWithoutCode } = reading;
  const ways: ReadonlyArray<Way> = [...UNREADABLE.map((code) => ({ code, make: () => breaks(conf, code) })), { code: NO_CODE, make: confWithoutCode }];
  return ways.map((way) =>
    faultOf(
      reading,
      "gpg-agent.conf",
      way,
      `Cannot read Credentials: ${conf} cannot be read (${way.code}), so the MCP server cannot tell which pinentry gpg-agent uses. The Operator makes it readable by this OS user.`,
    ),
  );
};

Given(/^`~\/\.gnupg\/gpg-agent\.conf` \(see `id-credentials-terminal-pinentry`\) exists but cannot be read$/, async (world: World) => {
  world.reading = await startReading(world);
  await attempt(world, world.reading.server, unreadableConf(world.reading));
});

Then("reading an entry fails at once, naming the file and the error code", expectErrors);

/** With `~/.gnupg/gpg-agent.conf` missing, gpg-agent's default pinentry lets the MCP server read entries. */
export const expectReadsWithoutConf = async (world: UnreadableWorld, { server, conf, breaks }: Reading) => {
  for (const { make } of missingWays(breaks, conf)) {
    const undo = await make();
    await expectReads(world, server);
    await undo();
  }
};

Then("the MCP server never assumes gpg-agent's default pinentry instead", async (world: World) => {
  expectNothingDone(world);
  await expectReadsWithoutConf(world, world.reading);
});

Given("`~\\/.gnupg\\/gpg-agent.conf` is missing", async (world: World) => {
  world.reading = await startReading(world);
});

const defaultPinentryIs = async ({ first, pinentry, breaks }: Reading, name: string) => {
  const undo = await breaks(pinentry, "ENOENT");
  await onLocal((fs) => Effect.andThen(fs.writeFileString(join(first, name), "#!/bin/sh\n", { mode: 0o755 }), fs.symlink(join(first, name), pinentry)));
  return async () => {
    await onLocal((fs) => fs.remove(pinentry));
    await undo();
  };
};

const DEFAULT = "gpg-agent's default";

Then("gpg-agent's default pinentry is checked", async (world: World) => {
  const { reading } = world;
  const { server, conf, pinentry, breaks } = reading;
  const terminal = MISSING.flatMap((code) =>
    ["pinentry-tty", "pinentry-curses"].map((name) =>
      faultOf(
        reading,
        `the default ${name}, without gpg-agent.conf`,
        {
          code,
          make: async () => {
            const [confBack, pinentryBack] = [await breaks(conf, code), await defaultPinentryIs(reading, name)];
            return async () => {
              await confBack();
              await pinentryBack();
            };
          },
        },
        `gpg-agent uses a terminal pinentry (${pinentry}, ${DEFAULT}), which cannot ask for the gpg passphrase without a terminal. ` +
          `A GUI pinentry is required: set pinentry-program to pinentry-mac in ${conf}.`,
      ),
    ),
  );
  await attempt(world, server, terminal);
  expectErrors(world);
  expectNothingDone(world);
  await expectReadsWithoutConf(world, reading);
});

/** The pinentry to check cannot be resolved, in each way: the one in `~/.gnupg/gpg-agent.conf`, and gpg-agent's default. */
export const unresolvedPinentry = (world: UnreadableWorld, reading: Reading): ReadonlyArray<Fault> => {
  const { conf, first, pinentry, breaks } = reading;
  const configured = join(first, "configured-pinentry");
  const unresolved = (path: string, where: string, problem: string) =>
    `Cannot read Credentials: the pinentry ${path} (${where}) ${problem}, so the MCP server cannot tell whether it needs a terminal. ` +
    `The Operator fixes it, or sets pinentry-program to pinentry-mac in ${conf}.`;
  const both = (code: string, breakIt: (path: string) => Promise<Undo> | Undo) => [
    faultOf(
      reading,
      "the configured pinentry",
      {
        code,
        make: async () => {
          const text = await onLocal((fs) => fs.readFileString(conf));
          await onLocal((fs) => fs.writeFileString(conf, `pinentry-program ${configured}\n`));
          const undo = await breakIt(configured);
          return async () => {
            await undo();
            await onLocal((fs) => fs.writeFileString(conf, text));
          };
        },
      },
      unresolved(configured, `set in ${conf}`, `cannot be resolved (${code})`),
    ),
    faultOf(
      reading,
      "the default pinentry",
      {
        code,
        make: async () => {
          const [confBack, undo] = [await breaks(conf, "ENOENT"), await breakIt(pinentry)];
          return async () => {
            await undo();
            await confBack();
          };
        },
      },
      unresolved(pinentry, DEFAULT, `cannot be checked (${code})`),
    ),
  ];
  return [
    ...UNREADABLE.flatMap((code) => both(code, (path) => breaks(path, code))),
    ...both(NO_CODE, (path) => failWithoutCode(world, path)),
  ];
};

Given("the pinentry to check exists but cannot be resolved", async (world: World) => {
  world.reading = await startReading(world);
  await attempt(world, world.reading.server, unresolvedPinentry(world, world.reading));
});

Then("reading an entry fails the same way as in `id-unreadable-gpg-agent-conf`", async (world: World) => {
  expect(world.attempts).toHaveLength(6);
  expectErrors(world);
  expectNothingDone(world);
  await expectReads(world, world.reading.server);
});

const PROGRAMS = ["pass", "gpg"] as const;

/** A candidate for `pass` or `gpg` in the first search folder cannot be checked, in each way. */
export const uncheckedCandidate = (world: UnreadableWorld, reading: Reading): ReadonlyArray<Fault> =>
  PROGRAMS.flatMap((name) => {
    const path = join(reading.first, name);
    return unreadableWays(world, reading.breaks, path).map((way) =>
      faultOf(
        reading,
        `a candidate for ${name}`,
        way,
        `Cannot read Credentials: ${path} cannot be checked (${way.code}), so the search for ${name} stops there. The Operator makes it readable by this OS user, or sets ${name}_path in the config file.`,
      ),
    );
  });

const configuredPrograms = async (world: UnreadableWorld, { first, pinentry }: Reading) => {
  const { server, pass, gpg } = await startWithOwnPrograms(world, { searchFolders: [first, dirname(pinentry)] });
  await openWithoutCredential(server);
  return { server, paths: { pass, gpg } };
};

const uncheckedConfigured = (
  world: UnreadableWorld,
  { breaks }: Reading,
  { server, paths }: Awaited<ReturnType<typeof configuredPrograms>>,
): ReadonlyArray<Fault> =>
  PROGRAMS.flatMap((name) =>
    unreadableWays(world, breaks, paths[name]).map((way) =>
      faultOf(
        { server },
        `${name}_path`,
        way,
        `Cannot read Credentials: ${paths[name]}, which ${name}_path names, cannot be checked (${way.code}). The Operator makes it readable by this OS user, or changes ${name}_path in the config file.`,
      ),
    ),
  );

/** Every tool fails with `problem` on an MCP server that starts with `options`. */
export const everyToolFails = async (world: ScenarioWorld, options: FixtureOptions, name: string, problem: string) => {
  const f = await start(world, options);
  const tried = await callEveryTool(f);
  expect(tried, name).toHaveLength(12);
  for (const one of tried) expectRefused(one.result, `${one.name}, ${name}`, `${f.configFile}: ${problem}. Fix the file and restart the MCP server.`);
};

/** An MCP server starts while `path`, which `key` of its config file names, cannot be used, in each of `ways`. */
export const startsWithout = async (world: ScenarioWorld, key: string, path: string, ways: ReadonlyArray<Way>, problem: (code: string) => string) => {
  for (const { code, make } of ways) {
    const undo = await make();
    await everyToolFails(world, { config: `hosts:\n  example-host-2: { sudo: true }\n${key}: ${path}\n` }, `${key}, ${code}`, `${key}: '${path}' ${problem(code)}`);
    await undo();
  }
};

Given(
  /^a candidate in a search folder \(see `id-credentials-search-folders`\), or `pass_path` or `gpg_path`, exists but cannot be checked$/,
  async (world: World) => {
    world.reading = await startReading(world);
    await attempt(world, world.reading.server, uncheckedCandidate(world, world.reading));
    const configured = await configuredPrograms(world, world.reading);
    await expectReads(world, configured.server);
    await attempt(world, configured.server, uncheckedConfigured(world, world.reading, configured));
  },
);

Then("the call, or the config file check, fails, naming the path and the error code", async (world: World) => {
  expect(world.attempts).toHaveLength(12);
  expectErrors(world);
  const { breaks, first } = world.reading;
  const path = join(first, "configured");
  for (const name of PROGRAMS) await startsWithout(world, `${name}_path`, path, unreadableWays(world, breaks, path), (code) => `cannot be checked (${code})`);
});

Then("the search does not go on to the next folder", async (world: World) => {
  expectNothingDone(world);
  await expectReads(world, world.reading.server);
});
