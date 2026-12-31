/**
 * Step definitions of `features/connect.feature` on the time limits of `ssh_connect`, the idle close and `ssh_close`. Each
 * case is tried with both tools, `ssh_connect` and `ssh_connect_root`.
 *
 * The limits that run out during the login are the real ones, because the login has its own timers: those scenarios take 10
 * to 20 s. The limits before the login run on a test clock, except for one real slow `Match exec`. The 30 minutes of the idle
 * close are read from the options that ssh gets; the close itself is seen with an idle time of a few seconds, while
 * `ssh_hosts` is called every 0.5 s: that is no use of a Connection.
 *
 * A measured time may be 0.2 s under its limit, for the start of the timer. The error of ssh's 10 s comes before the cap of
 * 11 s, and the error of the cap at most 1.5 s after it. "Without connecting" is seen in the sshd's log after one real login more, so that the log is complete. A slow `Match exec` is a
 * shell loop that ends when the scenario removes its script.
 */
import type { Socket } from "node:net";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, FileSystem, Layer } from "effect";
import { Given, Then, When } from "quickpickle";
import { expect } from "vitest";
import { shQuote } from "../../src/shell.ts";
import { elapse, type Fixture, isWaiting, onLocal, testClock, textOf } from "../fixture.ts";
import type { TestSshd } from "../sshd.ts";
import { start } from "./config.ts";
import { fakeSsh, write } from "./config-include.ts";
import { expectNoneOpen, HOST, isMasterLogin } from "./connect-hosts.ts";
import { couldNotCheck, isIdU } from "./connect-host-text.ts";
import {
  allowlist,
  blockAt,
  TOOLS,
  KNOWN_LINE,
  loginFailed,
  MARKER,
  matchExec,
  otherLines,
  tcpHost,
  USER,
  withEachTool,
} from "./connect-login-errors.ts";
import {
  CREDENTIAL,
  type DocString,
  exists,
  expectText,
  listHosts,
  mastersIn,
  onlyOne,
  type ProgramsWorld,
  programsOf,
  type Server,
  startWithOwnPrograms,
  type Tried,
} from "./example-hosts.ts";
import { LEFT_OUT, print } from "./hosts.ts";
import { localSshd } from "./servers.ts";
import { notOpen, type ProgramWatch, watchPrograms } from "./tool-calls.ts";
import { effectiveOptions } from "./tools-control-socket.ts";
import { startTransfers, type TransferWorld } from "./transfer-calls.ts";

interface Timed extends Tried {
  readonly seconds: number;
}

interface World extends ProgramsWorld {
  watch: ProgramWatch;
  tried: ReadonlyArray<Tried>;
  refused: ReadonlyArray<Tried>;
  timed: ReadonlyArray<Timed>;
  local: TestSshd;
  before: Awaited<ReturnType<TestSshd["authCount"]>>;
  problems: ReadonlyArray<{ readonly problem: unknown; readonly tried: ReadonlyArray<Tried> }>;
  linesPrinted: ReadonlyArray<ReadonlyArray<string>>;
  server: Server;
  masters: ReadonlyArray<string>;
}

const pause = (seconds: number) => Effect.runPromise(Effect.sleep(seconds * 1000));

const timing = async (name: string, call: Promise<Tried["result"]>): Promise<Timed> => {
  const started = performance.now();
  const result = await call;
  return { name, result, seconds: (performance.now() - started) / 1000 };
};

const expectSeconds = ({ name, seconds }: Timed, limit: number, under: number) => {
  expect(seconds, name).toBeGreaterThan(limit - 0.2);
  expect(seconds, name).toBeLessThan(under);
};

const LATE = 1.5;

const UNTIL_REMOVED = 'while [ -e "$0" ]; do sleep 0.2; done';

const CAP_S = 11;

const connectToStalling = async (world: World, onConnect: (socket: Socket) => void) => {
  const host = await tcpHost(world, onConnect);
  const timed = await Promise.all(
    TOOLS.map(async (tool) => {
      const f = await start(world, { config: allowlist(HOST), sshConfig: blockAt(HOST, host.port) });
      const one = await timing(tool, f.callTool(tool, { host: HOST, address: host.address }));
      await expectNoneOpen(f, "after the calls");
      return one;
    }),
  );
  expect(host.reached()).toBe(TOOLS.length);
  return timed;
};

Given("an `ssh_connect` call", (world: World) => {
  world.watch = watchPrograms(world);
});

Then("ssh's `ConnectTimeout` is {int} s \\(reaching the Host and the handshake, not the key exchange)", async (world: World, seconds: number) => {
  world.watch.replace((args) => (isMasterLogin(args) ? "exit 255" : undefined));
  const blocks = [[], ["  ConnectTimeout 3"], ["  ConnectTimeout 60"]];
  for (const lines of blocks) {
    const f = await start(world, { config: allowlist(HOST), sshConfig: blockAt(HOST, 22, lines) });
    await withEachTool((tool) => f.callTool(tool, { host: HOST, address: "127.0.0.1:22" }), "for its options");
  }
  const logins = world.watch.started.filter(({ args }) => isMasterLogin(args));
  expect(logins).toHaveLength(blocks.length * TOOLS.length);
  for (const { args } of logins) expect(effectiveOptions(args)).toContain(`connecttimeout ${seconds}`);
  world.watch.replace(() => undefined);

  const [inHandshake, inKeyExchange] = await Promise.all([
    connectToStalling(world, () => undefined),
    connectToStalling(world, (socket) => socket.write("SSH-2.0-OpenSSH_9.9\r\n")),
  ]);
  expect(inHandshake).toHaveLength(TOOLS.length);
  expect(inKeyExchange).toHaveLength(TOOLS.length);
  for (const one of inHandshake) expect(textOf(one.result), one.name).toContain(` failed: timed out after ${seconds} s.\n`);
  for (const one of inKeyExchange) expect(textOf(one.result), one.name).toBe(`${loginFailed(HOST, USER)}timed out after ${CAP_S} s.`);
});

Then(
  "the whole `ssh_connect` call is capped at {int} s, not counting the time spent reading the entry \\(see `id-credentials-read-time-not-counted`)",
  async (world: World, seconds: number) => {
    const readSeconds = 2;
    await (await programsOf(world)).answer(`${CREDENTIAL}\n`, readSeconds);
    const slowLogin = (args: ReadonlyArray<string>) => `sleep 5; exec /usr/bin/ssh ${args.map(shQuote).join(" ")}`;
    world.watch.replace((args) => (isIdU(args) ? "exec sleep 40" : isMasterLogin(args) ? slowLogin(args) : undefined));
    const connectWith = async (tool: string) => {
      const { f, docker } = (await startWithOwnPrograms(world, {})).server;
      const calls = [
        { host: "example-host-8", user: "toor", limit: seconds },
        { host: HOST, user: USER, limit: seconds + readSeconds },
      ];
      const check = async ({ host, user, limit }: (typeof calls)[number]) => {
        const one = await timing(`${tool} ${host}`, f.callTool(tool, { host, address: docker.address }));
        expectSeconds(one, limit, limit + LATE);
        expect(textOf(one.result)).toBe(couldNotCheck(host, user, `it timed out (the ${seconds} s limit of ssh_connect ran out)`));
      };
      await Promise.all(calls.map(check));
      await expectNoneOpen(f, "after the calls");
    };
    await Promise.all(TOOLS.map(connectWith));
  },
);

Given("a Host that never answers", async (world: World) => {
  world.timed = await connectToStalling(world, () => undefined);
});

Then("the error gives the {int} s of ssh's `ConnectTimeout`, then ssh's line", ({ timed }: World, seconds: number) => {
  expect(timed).toHaveLength(TOOLS.length);
  for (const one of timed) {
    expect(one.result.isError, one.name).toBe(true);
    expectSeconds(one, seconds, seconds + 1);
    expect(textOf(one.result).split("\n"), one.name).toEqual([
      expect.stringMatching(new RegExp(` timed out after ${seconds} s\\.$`)),
      "Connection timed out during banner exchange",
    ]);
  }
});

Then("for example-host-2 as example-user, with ssh's line `Connection timed out during banner exchange`, the error is:", ({ timed }: World, error: DocString) => {
  expectText(timed, error.toString());
});

When(
  "ssh printed lines, they follow the error, by the rules of `id-connect-known-errors` and `id-connect-other-lines`.",
  (world: World) => {
    world.linesPrinted = [[MARKER, KNOWN_LINE]];
  },
);

Given("an `ssh_connect` call that started the login", (world: World) => {
  world.watch = watchPrograms(world);
});

Given("the {int} s cap of `id-connect-timeouts` runs out first \\(for example a slow `Match exec`)", async (world: World, seconds: number) => {
  const { address, port } = await localSshd();
  const connectWith = async (tool: string, lines: ReadonlyArray<string>) => {
    const inSshG = 'if mkdir "$0.first" 2>/dev/null; then sleep 5; exit 1; fi';
    const inLogin = `if mkdir "$0.second" 2>/dev/null; then\n${print(lines)}${UNTIL_REMOVED}\nfi`;
    const slow = `${inSshG}\n${inLogin}`;
    const f = await start(world, { config: allowlist(HOST), sshConfig: (await matchExec(world, slow)) + blockAt(HOST, port) });
    const one = await timing(tool, f.callTool(tool, { host: HOST, address }));
    await expectNoneOpen(f, "after the calls");
    return one;
  };
  const connectAll = (lines: ReadonlyArray<string>) => Promise.all(TOOLS.map((tool) => connectWith(tool, lines)));
  const [tried, ...withLines] = await Promise.all([[], ...world.linesPrinted].map(connectAll));
  if (tried === undefined) throw new Error("no call");
  world.tried = tried;
  world.timed = withLines.flat();
  expect(world.watch.started.filter(({ args }) => isMasterLogin(args)), "each login started").toHaveLength(2 * TOOLS.length);
  for (const one of [...tried, ...world.timed]) expectSeconds(one, seconds, seconds + LATE);
});

Then("the error gives the {int} s of the cap", ({ tried, timed }: World, seconds: number) => {
  for (const { name, result } of [...tried, ...timed]) expect(result.isError, name).toBe(true);
  expectText(timed, `${loginFailed(HOST, USER)}timed out after ${seconds} s.\n${KNOWN_LINE}\n${otherLines("1 other line", HOST)}`);
});

const expectOnlyThisConnection = async (world: World) => {
  const { local, before } = world;
  const f = await start(world, { config: allowlist(HOST), sshConfig: local.hostBlock(HOST) });
  expect(textOf(await f.callTool("ssh_connect", { host: HOST, address: local.address }))).toMatch(/^Connected to /);
  expect(await local.authCount()).toMatchObject({ connections: before.connections + 1 });
};

const beforeCalls = async (world: World) => {
  world.local = await localSshd();
  world.before = await world.local.authCount();
};

const problemOf = async (f: Fixture) => onlyOne(await listHosts(f), "Hosts")["problem"];

Given(
  "`ssh -G` runs past its time limit of {int} s \\(for example a slow `Match exec`) and gives no reason",
  async (world: World, seconds: number) => {
    await beforeCalls(world);
    const { local } = world;
    const args = { host: HOST, address: local.address };
    const problems: World["problems"][number][] = [];
    for (const lines of LEFT_OUT) {
      const clock = testClock();
      const sshGBin = await fakeSsh(world, `${print(lines)}: > "$0.printed"\nexec sleep 60`);
      const f = await start(world, { config: allowlist(HOST), sshConfig: local.hostBlock(HOST), sshGBin, clock });
      const runOut = async <A>(call: Promise<A>) => {
        call.catch(() => undefined);
        await expect.poll(() => exists(`${sshGBin}.printed`), { timeout: 10_000 }).toBe(true);
        await onLocal((fs) => fs.remove(`${sshGBin}.printed`));
        await elapse(clock, seconds * 1000);
        return call;
      };
      const problem = await runOut(problemOf(f));
      problems.push({ problem, tried: await withEachTool((tool) => runOut(f.callTool(tool, args)), `after ${lines.join("; ")}`) });
      await runOut(expectNoneOpen(f, "after the calls"));
    }

    const f = await start(world, { config: allowlist(HOST), sshConfig: (await matchExec(world, UNTIL_REMOVED)) + local.hostBlock(HOST) });
    const [problem, ...timed] = await Promise.all([problemOf(f), timing("a real Match exec", f.callTool("ssh_connect", args))]);
    for (const one of timed) expectSeconds(one, seconds, seconds + LATE);
    world.problems = [...problems, { problem, tried: timed }];
    world.refused = world.problems.flatMap(({ tried }) => tried);
    expect(world.watch.started.filter(({ args }) => isMasterLogin(args)), "no login started").toEqual([]);
    await expectOnlyThisConnection(world);
  },
);

Then(
  "the call fails without connecting, with the same text as the `problem` of `ssh_hosts` \\(see `id-hosts-unresolved-timeout`)",
  ({ problems }: World) => {
    expect(problems).toHaveLength(LEFT_OUT.length + 1);
    for (const { problem, tried } of problems) {
      for (const { name, result } of tried) {
        expect(result.isError, name).toBe(true);
        expect(textOf(result), name).toBe(problem);
      }
    }
  },
);

const hangingPassStore = (hangs: () => boolean, onLookup: () => void) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (fs) =>
      FileSystem.FileSystem.of({
        ...fs,
        readDirectory: (path, options) =>
          Effect.suspend(() => {
            if (!path.endsWith("/password-store")) return fs.readDirectory(path, options);
            onLookup();
            return hangs() ? Effect.never : fs.readDirectory(path, options);
          }),
      }),
    ),
  ).pipe(Layer.provide(NodeFileSystem.layer));

Given(
  "the {int} s cap of `id-connect-timeouts` runs out before the login starts \\(in `ssh -G`, or while the MCP server looks up the Host's `pass` entry)",
  async (world: World, seconds: number) => {
    await beforeCalls(world);
    const { local } = world;
    const tried: Tried[] = [];
    for (const inSshG of [0, 9]) {
      const clock = testClock();
      let lookups = 0;
      let hangs = true;
      const sshGBin = await fakeSsh(world, 'while [ ! -e "$0.go" ]; do sleep 0.05; done\nexec /usr/bin/ssh "$@"');
      const f = await start(world, {
        config: allowlist(HOST),
        sshConfig: local.hostBlock(HOST, { identityFile: false }),
        sshGBin,
        fileSystem: hangingPassStore(
          () => hangs,
          () => {
            lookups += 1;
          },
        ),
        clock,
      });
      const runOut = async (tool: string) => {
        const before = lookups;
        const call = f.callTool(tool, { host: HOST, address: local.address });
        call.catch(() => undefined);
        await expect.poll(() => isWaiting(clock, seconds * 1000), { timeout: 10_000 }).toBe(true);
        await Effect.runPromise(clock.adjust(inSshG * 1000));
        await write(`${sshGBin}.go`, "");
        await expect.poll(() => lookups, { timeout: 10_000 }).toBe(before + 1);
        await onLocal((fs) => fs.remove(`${sshGBin}.go`));
        await elapse(clock, (seconds - inSshG) * 1000);
        return call;
      };
      tried.push(...(await withEachTool(runOut, `${inSshG} s in ssh -G`)));
      hangs = false;
      await write(`${sshGBin}.go`, "");
      await expectNoneOpen(f, "after the calls");
    }
    world.refused = tried;
  },
);

Then("the call fails without connecting", async (world: World) => {
  expect(world.refused).toHaveLength(2 * TOOLS.length);
  for (const { name, result } of world.refused) expect(result.isError, name).toBe(true);
  expect(world.watch.started.filter(({ args }) => isMasterLogin(args)), "no login started").toEqual([]);
  await expectOnlyThisConnection(world);
});

const CONNECTIONS = [
  { tool: "ssh_connect", host: "example-host-5" },
  { tool: "ssh_connect_root", host: "example-host-8" },
] as const;

const openConnections = async ({ f, docker }: Server) => {
  for (const { tool, host } of CONNECTIONS) {
    expect(textOf(await f.callTool(tool, { host, address: docker.address }))).toMatch(new RegExp(`^Connected to '${host}'`));
  }
};

const openHosts = async (f: Fixture) => (await listHosts(f)).filter((entry) => entry["connection_open"] === true).map((entry) => entry["host"]);

const BOTH_HOSTS = CONNECTIONS.map(({ host }) => host);

const expectBothClosed = async (f: Fixture) => {
  await expectNoneOpen(f, "after the calls");
  for (const host of BOTH_HOSTS) expect(textOf(await f.callTool("ssh_run", { host, command: "true" }))).toBe(notOpen(host));
};

Given("a Connection has been idle for {int} minutes", async (world: World, minutes: number) => {
  world.watch = watchPrograms(world);
  const { server: byDefault } = await startWithOwnPrograms(world, {});
  await openConnections(byDefault);
  const logins = world.watch.started.filter(({ args }) => isMasterLogin(args));
  expect(logins).toHaveLength(CONNECTIONS.length);
  for (const { args } of logins) expect(effectiveOptions(args)).toContain(`controlpersist ${minutes * 60}`);

  const idleSeconds = 4;
  const { server } = await startWithOwnPrograms(world, { idleTimeout: `${idleSeconds}s` });
  const { f } = server;
  await openConnections(server);
  const [used, busy] = BOTH_HOSTS;
  const long = f.callTool("ssh_run", { host: busy, command: `sleep ${idleSeconds + 2}` });
  long.catch(() => undefined);
  for (let second = 0; second < idleSeconds + 2; second += 1) {
    await pause(1);
    expect(textOf(await f.callTool("ssh_run", { host: used, command: "true" })), "each use restarts the idle time").toBe("[exit 0]");
  }
  expect(textOf(await long), "a command that runs is a use").toBe("[exit 0]");
  expect(await openHosts(f)).toEqual(BOTH_HOSTS);
  world.server = server;
});

Then("it closes", async ({ server }: World) => {
  const { f } = server;
  await expect.poll(() => openHosts(f), { timeout: 15_000, interval: 500 }).toEqual([]);
  await expect.poll(() => mastersIn(f), { timeout: 10_000 }).toEqual([]);
  await expectBothClosed(f);
  await openConnections(server);
});

Given("an open Connection", async (world: World & TransferWorld) => {
  if (world.info.tags.includes("@id-transfer-backup-first-change")) {
    await startTransfers(world, {});
    return;
  }
  const { server } = await startWithOwnPrograms(world, {});
  await openConnections(server);
  world.server = server;
});

When("`ssh_close` is called for its Host", async ({ server: { f } }: World) => {
  const [first, second] = BOTH_HOSTS;
  const before = mastersIn(f);
  expect(before).toHaveLength(2);
  expect(await f.callTool("ssh_close", { host: first })).not.toMatchObject({ isError: true });
  expect(await openHosts(f), "only its own Host's Connection closes").toEqual([second]);
  expect(mastersIn(f)).toHaveLength(1);
  expect(await f.callTool("ssh_close", { host: second })).not.toMatchObject({ isError: true });
});
