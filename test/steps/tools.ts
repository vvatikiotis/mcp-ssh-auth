/**
 * Step definitions of `features/tools.feature`, but for the scenarios on the control socket, which are in
 * `tools-control-socket.ts`. The Hosts are those of `example-hosts.ts`.
 *
 * The harness is the shipped settings file of Claude Code and the shipped pi extension, called as pi calls it. What
 * Claude Code itself does with its settings file is tried by hand: `docs/macos-checks.md`.
 *
 * `Given the MCP server runs` is in `process.ts`.
 *
 * example-host-7, whose Login user is named root, logs in with a password at first, which the Docker sshd refuses for
 * root. One scenario lets it use the key.
 *
 * "Nothing runs" is checked on a Connection where the same call with the right arguments does run: no program starts,
 * `pass` included, the API gets no request, and no local file appears.
 */
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import approvals from "../../harness/pi/ssh-secrets-mcp-approvals.ts";
import { connectExampleHost4 } from "../api-server.ts";
import type { DockerSshd } from "../docker-sshd.ts";
import { type Fixture, onLocal, runsAsRoot, startFixture, textOf } from "../fixture.ts";
import {
  API_ENTRY,
  connect,
  connected,
  CREDENTIAL,
  type DocString,
  expectFailure,
  listHosts,
  mastersIn,
  onlyOne,
  openWithoutCredential,
  type ProgramsWorld,
  type Server,
  type ServerOptions,
  startWithOwnPrograms,
  type Tried,
} from "./example-hosts.ts";
import type { ScenarioWorld } from "./servers.ts";
import {
  loginsSeen,
  neededArguments,
  notOpen,
  type ProgramWatch,
  replaceInSshConfig,
  startOnLocalSshd,
  SUDO_TOOLS,
  TOOLS_ON_A_CONNECTION,
  watchPrograms,
} from "./tool-calls.ts";
import { type ClientsWorld, givenHeldDownloads } from "./transfer-clients.ts";
import { type GetWorld, startGets } from "./transfer-get.ts";
import { givenGetCalls, givenPutCalls, type StoppedWorld } from "./transfer-limits.ts";
import type { UndoWorld } from "./transfer-undo.ts";

interface World extends ProgramsWorld {
  server: Server;
  f: Fixture;
  asked: string[];
  watch: ProgramWatch;
  readsSoFar: () => Promise<number>;
  invalid: ReadonlyArray<InvalidCall>;
  withoutConnection?: true;
}

/** The table under a step; `rows` leaves out the header. */
export type DataTable = { rows: () => ReadonlyArray<ReadonlyArray<string>> };

const HOST = "example-host-2";
const TAR_HINT = "File transfers copy single files only: pack a folder into an archive with ssh_run and tar.";
const REMOTE = "/var/tmp/sst-tools";
const ONCE_ONLY = [...SUDO_TOOLS, "ssh_connect_root"];
const ALLOWED = ["ssh_hosts", "ssh_run", "ssh_close", "api_get"];

type PiHandler = Parameters<Parameters<typeof approvals>[0]["on"]>[1];

interface PiSession {
  readonly prompts: ReadonlyArray<{ readonly title: string; readonly options: ReadonlyArray<string> }>;
  readonly lets: (tool: string, choice: string) => Promise<boolean>;
}

const piSession = (): PiSession => {
  const handlers: PiHandler[] = [];
  approvals({ on: (_event, handler) => void handlers.push(handler) });
  const toolCall = onlyOne(handlers, "handlers of pi's tool_call event");
  const prompts: Array<PiSession["prompts"][number]> = [];
  const lets = async (tool: string, choice: string) => {
    const select = async (title: string, options: string[]) => {
      prompts.push({ title, options });
      return onlyOne(options.filter((option) => option.startsWith(choice)), `options that start with '${choice}' for ${tool}`);
    };
    const result = await toolCall({ toolName: `mcp__ssh_secrets_mcp__${tool}`, input: {} }, { hasUI: true, ui: { select } });
    if (result !== undefined) expect(result).toEqual({ block: true, reason: `${tool} was denied by the Operator` });
    return result === undefined;
  };
  return { prompts, lets };
};

const Settings = Schema.Struct({
  permissions: Schema.Struct({ allow: Schema.Array(Schema.String), ask: Schema.Array(Schema.String), deny: Schema.Array(Schema.String) }),
});

const claudeCodeRules = async () => {
  const file = join(import.meta.dirname, "..", "..", "harness", "claude-code", "settings.json");
  const text = await onLocal((fs) => fs.readFileString(file));
  const { permissions } = Schema.decodeUnknownSync(Schema.fromJsonString(Settings))(text);
  const prefix = "mcp__ssh-secrets-mcp";
  const ours = (rules: ReadonlyArray<string>) =>
    rules.filter((rule) => rule.startsWith(prefix)).map((rule) => rule.replace(`${prefix}__`, "")).sort();
  return { allow: ours(permissions.allow), ask: ours(permissions.ask), deny: ours(permissions.deny) };
};

const makeRemoteFolder = (world: ScenarioWorld, docker: DockerSshd) => {
  docker.exec(`install -d -o example-user ${REMOTE}`);
  world.context.onTestFinished(() => {
    docker.exec(`rm -rf ${REMOTE}`);
  });
};

const writeLocal = (f: Fixture, name: string, text: string) => onLocal((fs) => fs.writeFileString(join(f.workDir, name), text));
const readLocal = (f: Fixture, name: string) => onLocal((fs) => fs.readFileString(join(f.workDir, name)));

const succeeded = async (f: Fixture, tool: string, args: Record<string, unknown>) => {
  const result = await f.callTool(tool, args);
  const text = textOf(result);
  expect(result.isError ?? false, `${tool}: ${text}`).toBe(false);
  return text;
};

const argumentsOn = ({ docker }: Server) =>
  neededArguments({ host: HOST, address: docker.address, rootHost: "example-host-8", profile: "app", remote: REMOTE });

const start = async (world: World, options: ServerOptions = {}) => {
  const { server, programs } = await startWithOwnPrograms(world, options);
  makeRemoteFolder(world, server.docker);
  world.server = server;
  world.f = server.f;
  world.readsSoFar = async () => (await programs.runs()).length;
  return server;
};

const readRow = (cells: ReadonlyArray<string>) => {
  const [signature, does, approval] = cells;
  const parsed = /^`([a-z_]+)(?:\(([a-z_?, ]+)\))?`$/.exec(String(signature));
  if (parsed === null || does === undefined || approval === undefined) throw new Error(`not a row of the table: ${cells.join(" | ")}`);
  const args = parsed[2] === undefined ? [] : parsed[2].split(", ");
  return {
    name: String(parsed[1]),
    args: args.map((arg) => arg.replace("?", "")),
    needed: args.filter((arg) => !arg.endsWith("?")),
    does,
    approval,
  };
};

const containing = (text: string): unknown => expect.stringContaining(text);

const listsTheAllowlist = async (world: World) => {
  const { f, docker, local } = world.server;
  const keyOnly = { login_method: "key-only", login_note: containing("password login is off") };
  const keysOnly = { login_method: "keys", login_note: containing("ssh_connect offers no password") };
  const closed = [
    { host: HOST, login_user: "example-user", address: docker.address, sudo_allowed: true, connection_open: false, login_method: "keys then password" },
    { host: "example-host-4", login_user: local.user, address: local.address, sudo_allowed: false, connection_open: false, ...keyOnly },
    { host: "example-host-5", login_user: "keyuser", address: docker.address, sudo_allowed: true, connection_open: false, ...keyOnly },
    { host: "example-host-8", login_user: "toor", address: docker.address, sudo_allowed: false, connection_open: false, ...keysOnly },
  ];
  expect(await listHosts(f)).toEqual(closed);
  await connected(world.server, "example-host-5");
  expect(await listHosts(f)).toEqual(closed.map((entry) => (entry.host === "example-host-5" ? { ...entry, connection_open: true } : entry)));

  const jump = await startFixture({
    config: "hosts:\n  example-host-3: { sudo: false }\n",
    sshConfig: docker.hostBlock("example-host-3", "example-user", "  ProxyJump example-host-5"),
  });
  world.context.onTestFinished(() => jump.close());
  expect(await listHosts(jump)).toEqual([
    {
      host: "example-host-3",
      login_user: "example-user",
      address: docker.address,
      via: "example-host-5",
      sudo_allowed: false,
      connection_open: false,
      ...keysOnly,
    },
  ]);
};

const writes = async (f: Fixture, api: Server["api"]) => {
  api.reset();
  const methods = ["POST", "PUT", "PATCH", "DELETE"];
  for (const method of methods) await succeeded(f, "api_write", { profile: "bearer", method, path: "/a" });
  expect(api.seen.map((request) => `${request.method} ${request.url}`)).toEqual(methods.map((method) => `${method} /a`));
  for (const method of ["GET", "HEAD", "OPTIONS"]) {
    expect((await f.callTool("api_write", { profile: "bearer", method, path: "/a" })).isError, method).toBe(true);
  }
  expect(api.seen).toHaveLength(methods.length);
};

const TRIALS: ReadonlyArray<{ readonly name: string; readonly does: string; readonly tried: (world: World) => Promise<void> }> = [
  {
    name: "ssh_hosts",
    does: "Lists the Allowlist: alias, Login user, Route (`address` and `via`), sudo allowed, login method and `login_note`, whether a Connection is open",
    tried: listsTheAllowlist,
  },
  {
    name: "ssh_connect",
    does: "Opens a Connection",
    tried: async ({ server }) => {
      const before = mastersIn(server.f).length;
      await connected(server, HOST);
      expect(mastersIn(server.f)).toHaveLength(before + 1);
    },
  },
  {
    name: "ssh_connect_root",
    does: "Opens a Connection with a root Login user",
    tried: async ({ server: { f, docker } }) => {
      const host = "example-host-8";
      expect(await succeeded(f, "ssh_connect_root", { host, address: docker.address })).toMatch(/^Connected to 'example-host-8' as toor /);
      expect(await succeeded(f, "ssh_run", { host, command: "id -u" })).toBe("0\n[exit 0]");
    },
  },
  {
    name: "ssh_run",
    does: "Runs a command as the Login user",
    tried: async ({ server: { f } }) => {
      expect(await succeeded(f, "ssh_run", { host: HOST, command: "id -un" })).toBe("example-user\n[exit 0]");
    },
  },
  {
    name: "ssh_run_sudo",
    does: "Runs a command through sudo",
    tried: async ({ server: { f } }) => {
      expect(await succeeded(f, "ssh_run_sudo", { host: HOST, command: 'echo "$(id -un) $SUDO_USER"' })).toBe("root example-user\n[exit 0]");
    },
  },
  {
    name: "ssh_put",
    does: "Uploads one file as the Login user",
    tried: async ({ server: { f, docker } }) => {
      await writeLocal(f, "upload", "uploaded");
      await succeeded(f, "ssh_put", { host: HOST, local_path: "upload", remote_path: `${REMOTE}/put` });
      expect(docker.exec(`stat -c %U ${REMOTE}/put; cat ${REMOTE}/put`)).toBe("example-user\nuploaded");
    },
  },
  {
    name: "ssh_get",
    does: "Downloads one file as the Login user",
    tried: async ({ server: { f } }) => {
      await succeeded(f, "ssh_get", { host: HOST, remote_path: `${REMOTE}/put`, local_path: "got" });
      expect(await readLocal(f, "got")).toBe("uploaded");
      const refused = await f.callTool("ssh_get", { host: HOST, remote_path: "/etc/shadow", local_path: "shadow" });
      expectFailure({ name: "ssh_get", result: refused }, "/etc/shadow is not readable by the Login user example-user.");
    },
  },
  {
    name: "ssh_put_sudo",
    does: "Uploads one file through sudo",
    tried: async ({ server: { f, docker } }) => {
      docker.exec(`install -d -m 0755 ${REMOTE}/of-root`);
      const target = `${REMOTE}/of-root/put`;
      await succeeded(f, "ssh_put_sudo", { host: HOST, local_path: "upload", remote_path: target });
      expect(docker.exec(`stat -c %U ${target}; cat ${target}`)).toBe("root\nuploaded");
    },
  },
  {
    name: "ssh_get_sudo",
    does: "Downloads one file through sudo",
    tried: async ({ server: { f, docker } }) => {
      await succeeded(f, "ssh_get_sudo", { host: HOST, remote_path: "/etc/shadow", local_path: "shadow" });
      expect(await readLocal(f, "shadow")).toBe(docker.exec("cat /etc/shadow"));
    },
  },
  {
    name: "ssh_close",
    does: "Closes a Connection",
    tried: async ({ server: { f } }) => {
      const before = mastersIn(f).length;
      expect(await succeeded(f, "ssh_close", { host: HOST })).toBe(`Closed the Connection to '${HOST}'.`);
      expect(mastersIn(f)).toHaveLength(before - 1);
    },
  },
  {
    name: "api_get",
    does: "`GET` on an API profile",
    tried: async ({ server: { f, local, api } }) => {
      await connectExampleHost4(f, local);
      api.reset();
      expect(await succeeded(f, "api_get", { profile: "bearer", path: "/a" })).toBe("HTTP 200 OK\nok");
      expect(api.seen.map((request) => `${request.method} ${request.url}`)).toEqual(["GET /a"]);
    },
  },
  {
    name: "api_write",
    does: "`POST`, `PUT`, `PATCH` or `DELETE` on an API profile",
    tried: ({ server: { f, api } }) => writes(f, api),
  },
];

Then("it offers these tools, each with its default approval:", async (world: World, table: DataTable) => {
  const rows = table.rows().map(readRow);
  const { f, docker } = world.server;
  makeRemoteFolder(world, docker);
  const { tools } = await f.client.listTools();
  expect(tools.map(({ name }) => name).sort()).toEqual(rows.map(({ name }) => name).sort());
  for (const { name, args, needed } of rows) {
    const { inputSchema } = onlyOne(tools.filter((tool) => tool.name === name), name);
    expect(inputSchema.properties, name).toBeDefined();
    expect(Object.keys({ ...inputSchema.properties }), name).toEqual(args);
    expect(inputSchema.required, name).toEqual(needed.length === 0 ? undefined : needed);
  }

  const withApproval = (approval: string) => rows.filter((row) => row.approval === approval).map(({ name }) => name);
  expect([...withApproval("allow"), ...withApproval("ask")]).toHaveLength(rows.length);
  expect(await claudeCodeRules()).toEqual({ allow: withApproval("allow").sort(), ask: withApproval("ask").sort(), deny: [] });
  for (const { name, approval } of rows) {
    const pi = piSession();
    expect(await pi.lets(name, "Allow once"), name).toBe(true);
    expect(pi.prompts, name).toHaveLength(approval === "ask" ? 1 : 0);
  }

  for (const { name, does } of rows) {
    const trial = onlyOne(TRIALS.filter((one) => one.does === does), `trials of '${does}'`);
    expect(name, does).toBe(trial.name);
    await trial.tried(world);
  }
});

const callEachTool = async (server: Server): Promise<Tried[]> => {
  const tried: Tried[] = [];
  for (const [name, args] of Object.entries(argumentsOn(server))) tried.push({ name, result: await server.f.callTool(name, args) });
  return tried;
};

Given("a call of one of the MCP server's tools", async (world: World) => {
  const server = await start(world, { clientCapabilities: { elicitation: {}, sampling: {}, roots: {} } });
  world.asked = [];
  server.f.client.fallbackRequestHandler = async ({ method }) => {
    world.asked.push(method);
    return {};
  };
  await openWithoutCredential(server);
});

Then("the harness decides its approval, not the MCP server", async (world: World) => {
  const tried = await callEachTool(world.server);
  const { tools } = await world.server.f.client.listTools();
  expect(tried.map(({ name }) => name).sort()).toEqual(tools.map(({ name }) => name).sort());
  for (const { name, result } of tried) expect(result.isError ?? false, `${name}: ${textOf(result)}`).toBe(false);

  const { allow, ask } = await claudeCodeRules();
  expect([...allow, ...ask].sort()).toEqual(tools.map(({ name }) => name).sort());
  for (const tool of ask) {
    const pi = piSession();
    expect(await pi.lets(tool, "Deny"), tool).toBe(false);
    expect(await pi.lets(tool, "Allow once"), tool).toBe(true);
  }
});

Then("the MCP server does not use MCP elicitation", async (world: World) => {
  expect(world.asked, "requests that the MCP server sent to the harness").toEqual([]);
  const { transport } = world.server.f.client;
  transport?.onmessage?.({ jsonrpc: "2.0", id: 1, method: "elicitation/create", params: {} });
  await expect.poll(() => world.asked).toEqual(["elicitation/create"]);
});

const expectAskedAtEachCall = async (tools: ReadonlyArray<string>) => {
  const { allow, ask } = await claudeCodeRules();
  const pi = piSession();
  for (const tool of tools) {
    expect(ask, tool).toContain(tool);
    expect(allow, tool).not.toContain(tool);
    const before = pi.prompts.length;
    expect(await pi.lets(tool, "Allow once"), tool).toBe(true);
    expect(await pi.lets(tool, "Deny"), tool).toBe(false);
    expect(pi.prompts.slice(before).map(({ options }) => options), tool).toEqual([
      ["Allow once", "Deny"],
      ["Allow once", "Deny"],
    ]);
  }
};

Given("a call of a sudo tool on a Connection", async (world: World) => {
  const server = await start(world);
  await openWithoutCredential(server);
  await connected(server, HOST);
});

const SUDO_REMEMBERS = "/etc/sudoers.d/sst-tools";

const letSudoRememberItsPassword = (world: World) => {
  const { docker } = world.server;
  docker.exec(`echo 'Defaults timestamp_type=global' > ${SUDO_REMEMBERS} && chmod 0440 ${SUDO_REMEMBERS} && visudo -c`);
  world.context.onTestFinished(() => {
    docker.exec(`rm -f ${SUDO_REMEMBERS}`);
  });
};

Then("sudo is approved for that call, not once per Connection", async (world: World) => {
  await expectAskedAtEachCall(SUDO_TOOLS);
  letSudoRememberItsPassword(world);
  const { f } = world.server;
  const withoutPassword = () => f.callTool("ssh_run", { host: HOST, command: "sudo -n id -un" });
  const args = argumentsOn(world.server);
  for (const tool of SUDO_TOOLS) {
    const before = await world.readsSoFar();
    await succeeded(f, tool, args[tool]);
    expect(await world.readsSoFar(), `${tool} reads the sudo password`).toBe(before + 1);
    expectFailure({ name: `ssh_run after ${tool}`, result: await withoutPassword() }, /a password is required\n\[exit 1\]$/);
  }
});

Given("a pi session", () => undefined);

Then(
  /^the Operator can allow a tool for the session, except the `_sudo` tools and `ssh_connect_root` \(see `features\/harness-setup\.feature`\)$/,
  async () => {
    const forTheSession = Object.keys(argumentNames()).filter((tool) => !ALLOWED.includes(tool) && !ONCE_ONLY.includes(tool));
    expect(forTheSession).toEqual(["ssh_connect", "ssh_put", "ssh_get", "api_write"]);
    for (const tool of forTheSession) {
      const pi = piSession();
      expect(await pi.lets(tool, `Allow ${tool} for this session`), tool).toBe(true);
      expect(await pi.lets(tool, "Deny"), `${tool}, the second call`).toBe(true);
      expect(pi.prompts, tool).toHaveLength(1);
      for (const other of [...forTheSession, ...ONCE_ONLY].filter((name) => name !== tool)) {
        expect(await pi.lets(other, "Deny"), `${other}, after ${tool} was allowed for the session`).toBe(false);
      }
      expect(await piSession().lets(tool, "Deny"), `${tool}, in another session`).toBe(false);
    }
    await expectAskedAtEachCall(ONCE_ONLY);
  },
);

const argumentNames = () => neededArguments({ host: "", address: "", rootHost: "", profile: "", remote: "" });

Given("a call that gives root access", async (world: World) => {
  await start(world);
});

Then(
  /^it is never approved for more than one call, except a Connection with a root Login user, which the Operator approves as such with `ssh_connect_root` \(see `features\/connect\.feature`\)$/,
  async (world: World) => {
    await expectAskedAtEachCall(ONCE_ONLY);
    const { server } = world;
    const { f, docker } = server;
    await replaceInSshConfig(f, "  PubkeyAuthentication no\n", "");
    const refusals = {
      "example-host-7": "'example-host-7' logs in as root. Not connecting: use ssh_connect_root for a root Login user.",
      "example-host-8":
        "'example-host-8' logs in as 'toor', whose user id is 0 (root). Closed the new Connection: use ssh_connect_root for a root Login user.",
    };
    for (const [host, refusal] of Object.entries(refusals)) {
      const refused = await connect(server, host);
      expect(refused.isError, host).toBe(true);
      expect(textOf(refused)).toBe(refusal);
      expect(mastersIn(f), host).toEqual([]);
      expect(await succeeded(f, "ssh_connect_root", { host, address: docker.address })).toMatch(new RegExp(`^Connected to '${host}' as `));
      expect(await succeeded(f, "ssh_run", { host, command: "id -u" })).toBe("0\n[exit 0]");
      expect(await succeeded(f, "ssh_run", { host, command: "id -u" })).toBe("0\n[exit 0]");
      await succeeded(f, "ssh_close", { host });
    }
    const pi = piSession();
    await pi.lets("ssh_connect_root", "Allow once");
    expect(onlyOne(pi.prompts, "prompts").title).toMatch(/^ROOT LOGIN: every ssh_run on this Connection runs as root without a prompt\.\n/);
    expect(await pi.lets("ssh_run", "Allow once")).toBe(true);
    expect(pi.prompts).toHaveLength(1);
  },
);

Given("the MCP server offers its tools", async (world: World) => {
  world.f = (await startOnLocalSshd(world, [])).f;
});

const annotationsOf = async (f: Fixture) => (await f.client.listTools()).tools.map(({ name, annotations }) => ({ name, annotations }));

const READ_ONLY = ["ssh_hosts", "api_get"];

Then("`ssh_hosts` and `api_get` carry the MCP annotation `readOnlyHint`", async (world: World) => {
  const carrying = (await annotationsOf(world.f)).filter(({ annotations }) => annotations?.readOnlyHint === true);
  expect(carrying.map(({ name }) => name)).toEqual(READ_ONLY);
});

Then("every other tool keeps the MCP default, destructive", async (world: World) => {
  const others = (await annotationsOf(world.f)).filter(({ name }) => !READ_ONLY.includes(name));
  expect(others).toHaveLength(10);
  for (const { name, annotations } of others) expect(annotations, name).toBeUndefined();
});

interface InvalidCall {
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly problem: string;
}

const startWatched = async (world: World) => {
  const server = await start(world);
  await openWithoutCredential(server);
  await connected(server, HOST);
  world.watch = watchPrograms(world);
};

const validCalls = ({ docker }: Server) => ({
  ...neededArguments({ host: HOST, address: docker.address, rootHost: "example-host-8", profile: "app", remote: REMOTE }),
  ssh_connect: { host: "example-host-6", address: docker.address },
});

const expectNothingRuns = async (world: World, calls: ReadonlyArray<InvalidCall>) => {
  const { f, docker, api } = world.server;
  expect(calls.length).toBeGreaterThan(0);
  const state = async () => ({
    programs: world.watch.count(),
    reads: await world.readsSoFar(),
    requests: api.seen.length,
    local: await onLocal((fs) => fs.readDirectory(f.workDir)),
    remote: docker.exec(`ls -A ${REMOTE}`),
    sockets: await f.sockets(),
  });
  const before = await state();
  for (const { tool, args, problem } of calls) {
    const result = await f.callTool(tool, args);
    expect(result.isError, `${tool}: ${problem}`).toBe(true);
    expect(textOf(result)).toBe(`Invalid arguments for ${tool}: ${problem}`);
  }
  expect(await state()).toEqual(before);

  for (const [tool, args] of Object.entries(validCalls(world.server))) {
    const count = world.watch.count();
    await succeeded(f, tool, args);
    expect(world.watch.count(), `programs started by a valid call of ${tool}`).toBeGreaterThan(count);
  }
  const after = await state();
  expect(after.reads).toBeGreaterThan(before.reads);
  expect(after.requests).toBe(before.requests + 2);
  expect(after.local).toEqual([...before.local, "got", "got-sudo"].sort());
  expect(after.remote).toBe("put\nput-sudo\n");
};

Given("a call of one of the MCP server's tools without an argument that the tool needs", async (world: World) => {
  await startWatched(world);
  world.invalid = Object.entries(validCalls(world.server)).flatMap(([tool, args]) =>
    Object.keys(args).map((missing) => ({
      tool,
      args: Object.fromEntries(Object.entries(args).filter(([name]) => name !== missing)),
      problem: `Missing key at ["${missing}"]`,
    })),
  );
  expect(world.invalid).toHaveLength(26);
});

Given("a call of one of the MCP server's tools with an argument that the tool does not know", async (world: World) => {
  await startWatched(world);
  const calls = validCalls(world.server);
  const withUnknown = (tool: keyof typeof calls, name: string) => ({
    tool,
    args: { ...calls[tool], [name]: "x" },
    problem: `Expected no excess property at ["${name}"]`,
  });
  world.invalid = [
    ...Object.entries(calls).map(([tool, args]) => ({
      tool,
      args: { ...args, surprise: "x" },
      problem: 'Expected no excess property at ["surprise"]',
    })),
    withUnknown("ssh_put", "owner"),
    withUnknown("ssh_run", "sudo"),
    withUnknown("api_get", "body"),
  ];
});

Then('nothing runs, and the call fails with "Invalid arguments for <tool>: <problem>", which names the argument', async (world: World) => {
  await expectNothingRuns(world, world.invalid);
});

const expectExample = (world: World, tool: string, argument: string, error: DocString) => {
  const example = onlyOne(
    world.invalid.filter((call) => call.tool === tool && call.problem.includes(`"${argument}"`)),
    `calls of ${tool} on ${argument}`,
  );
  expect(`Invalid arguments for ${example.tool}: ${example.problem}`).toBe(error.toString());
};

Then("for `ssh_connect` without `address` the error is:", (world: World, error: DocString) => {
  expectExample(world, "ssh_connect", "address", error);
});

Then("for `ssh_run` with the argument `sudo` the error is:", (world: World, error: DocString) => {
  expectExample(world, "ssh_run", "sudo", error);
});

const moreProfiles = (port: number) =>
  ["denies", "leaky"]
    .map(
      (name) =>
        `  ${name}:\n    host: example-host-4\n    base_url: http://localhost:${port}\n    auth: { type: bearer, entry: ${API_ENTRY} }\n    deny_paths: ["/api/v2/admin/**"]\n`,
    )
    .join("") + "  bad:\n    host: example-host-4\n";

Given("no open Connection to the Host a call needs", async (world: World) => {
  const server = await start(world, { moreProfiles });
  await connected(server, "example-host-5");
  await writeLocal(server.f, "upload", "uploaded");
  world.watch = watchPrograms(world);
  world.withoutConnection = true;
});

const expectNotOpen = async (world: World) => {
  const { server, watch } = world;
  const args = argumentsOn(server);
  const before = watch.count();
  for (const tool of TOOLS_ON_A_CONNECTION) {
    const result = await server.f.callTool(tool, args[tool]);
    expect(result.isError, tool).toBe(true);
    expect(textOf(result), tool).toBe(notOpen(tool.startsWith("api_") ? "example-host-4" : HOST));
  }
  expect(watch.count(), "programs started").toBe(before);
  expect(server.api.seen).toEqual([]);
};

const openAndClose = async ({ server }: World) => {
  const { f, local } = server;
  await connected(server, HOST);
  await connectExampleHost4(f, local);
  for (const host of [HOST, "example-host-4"]) await succeeded(f, "ssh_close", { host });
};

Then(
  "every tool except `ssh_hosts`, `ssh_connect`, `ssh_connect_root` and `ssh_close` fails and tells the agent to call `ssh_connect` \\(or `ssh_connect_root`) first",
  async (world: World) => {
    const { f } = world.server;
    const { tools } = await f.client.listTools();
    const exceptions = ["ssh_hosts", "ssh_connect", "ssh_connect_root", "ssh_close"];
    expect(tools.map(({ name }) => name).sort()).toEqual([...TOOLS_ON_A_CONNECTION, ...exceptions].sort());
    await expectNotOpen(world);
    await openAndClose(world);
    await expectNotOpen(world);
    const args = argumentsOn(world.server);
    for (const tool of ["ssh_hosts", "ssh_connect_root", "ssh_connect"] as const) await succeeded(f, tool, args[tool]);
    await succeeded(f, "ssh_run", args.ssh_run);
    await succeeded(f, "ssh_close", args.ssh_close);
  },
);

Then("`ssh_close` reports that none is open", async (world: World) => {
  const reports = async () => {
    for (const host of [HOST, "example-host-4"]) {
      expect(await succeeded(world.server.f, "ssh_close", { host })).toBe(`No Connection to '${host}' is open; nothing to close.`);
    }
  };
  await reports();
  await openAndClose(world);
  await reports();
});

Given("a call of a tool other than `ssh_connect` and `ssh_connect_root`", async (world: World) => {
  const { f } = await start(world);
  await writeLocal(f, "upload", "uploaded");
});

const seenByTheHosts = async ({ docker, local }: Server) => ({
  docker: loginsSeen(docker),
  local: await local.authCount(),
});

Then("it never opens a Connection", async ({ server }: World) => {
  const { f, local } = server;
  const others = Object.entries(argumentsOn(server)).filter(([tool]) => !["ssh_connect", "ssh_connect_root"].includes(tool));
  expect(others).toHaveLength(10);
  const atFirst = await seenByTheHosts(server);
  for (const [tool, args] of others) {
    const { isError } = await f.callTool(tool, args);
    expect(isError ?? false, tool).toBe(!["ssh_hosts", "ssh_close"].includes(tool));
    expect(mastersIn(f), tool).toEqual([]);
    expect(await f.sockets(), tool).toEqual([]);
  }

  await connected(server, HOST);
  await connectExampleHost4(f, local);
  const opened = await seenByTheHosts(server);
  expect(opened.local.connections).toBe(atFirst.local.connections + 1);
  const masters = mastersIn(f);
  expect(masters).toHaveLength(2);
  for (const [tool, args] of others) {
    await succeeded(f, tool, args);
    expect(masters, tool).toEqual(expect.arrayContaining(mastersIn(f)));
  }
  expect(mastersIn(f)).toHaveLength(1);

  await connected(server, HOST);
  await expect.poll(() => seenByTheHosts(server), { timeout: 10_000 }).toEqual({ docker: atFirst.docker + 2, local: opened.local });
});

interface Refused {
  readonly tools: ReadonlyArray<string>;
  readonly args: Record<string, unknown>;
  readonly error: string;
}

const expectRefusedFirst = async ({ server: { f }, watch }: World, valid: Record<string, unknown>, cases: ReadonlyArray<Refused>) => {
  const before = watch.count();
  for (const { tools, args, error } of cases) {
    for (const tool of tools) {
      const result = await f.callTool(tool, { ...valid, ...args });
      expect(result.isError, `${tool}: ${error}`).toBe(true);
      expect(textOf(result), tool).toBe(error.replace("<tool>", tool));
    }
  }
  for (const tool of new Set(cases.flatMap(({ tools }) => tools))) {
    const result = await f.callTool(tool, valid);
    expect(textOf(result), `${tool}, with nothing else wrong`).toBe(notOpen("profile" in valid ? "example-host-4" : HOST));
  }
  expect(watch.count(), "programs started").toBe(before);
};

Given("an `ssh_put` or `ssh_put_sudo` call", async (world: World & StoppedWorld & UndoWorld) => {
  if (world.withoutConnection === undefined) return givenPutCalls(world);
  const { f } = world.server;
  await onLocal((fs) =>
    Effect.gen(function* () {
      const path = (name: string) => join(f.workDir, name);
      yield* fs.makeDirectory(path("folder"));
      yield* fs.symlink("upload", path("symlink"));
      yield* fs.writeFileString(path("linked"), "linked");
      yield* fs.link(path("linked"), path("linked-too"));
      yield* fs.writeFileString(path("large"), "");
      yield* fs.truncate(path("large"), 100 * 1024 * 1024 + 1);
      yield* fs.writeFileString(path("unreadable"), "", { mode: 0o000 });
    }),
  );
});

const forbiddenLocalPaths = (f: Fixture) => [
  { args: { local_path: "" }, error: "REFUSED: local path '': it is empty." },
  {
    args: { local_path: "../outside" },
    error: `REFUSED: local path '../outside': it resolves to ${join(f.dir, "outside")}, outside the working directory ${f.workDir}.`,
  },
  {
    args: { local_path: ".claude/settings.json" },
    error: `REFUSED: local path '.claude/settings.json': ${join(f.workDir, ".claude/settings.json")} goes through a .claude folder; a file there could change the harness's approvals or add an MCP server.`,
  },
  {
    args: { local_path: "missing/file" },
    error: `The local folder ${join(f.workDir, "missing")} does not exist. File transfers do not create local folders: create it first.`,
  },
];

const NOT_ABSOLUTE = { args: { remote_path: "etc/app.conf" }, error: "The remote path 'etc/app.conf' must be absolute." };

Then(
  /^its checks of `remote_path`, `mode`, `owner`, `local_path` and the local file \(see `features\/transfer\.feature`\) run before the check of `id-tools-no-connection`, so their errors come first$/,
  async (world: World) => {
    const { f } = world.server;
    const file = (name: string) => join(f.workDir, name);
    const both = ["ssh_put", "ssh_put_sudo"];
    const cases = [
      NOT_ABSOLUTE,
      ...["rw-r--r--", "00644", "0644; id"].map((mode) => ({
        args: { mode },
        error: `mode must be three or four octal digits, such as 0644; got '${mode}'. Nothing was written.`,
      })),
      ...forbiddenLocalPaths(f),
      { args: { local_path: "none" }, error: `The local file ${file("none")} does not exist.` },
      { args: { local_path: "folder" }, error: `${file("folder")} is a directory. ${TAR_HINT}` },
      { args: { local_path: "symlink" }, error: `REFUSED: ${file("symlink")} is a symlink; file transfers do not follow it. Give the real path.` },
      {
        args: { local_path: "linked" },
        error: `REFUSED: ${file("linked")} has 2 hard links; one of them may be inside a folder that file transfers never touch. Copy it to a new file first if you mean to upload it.`,
      },
      {
        args: { local_path: "large" },
        error: `${file("large")} is 104857601 bytes, over the 100 MB limit of <tool>. Split or compress it and upload the parts.`,
      },
      ...(runsAsRoot ? [] : [{ args: { local_path: "unreadable" }, error: `EACCES: permission denied, open '${file("unreadable")}'` }]),
    ].map((bad) => ({ ...bad, tools: both }));
    const owners = ["www-data:", "www data", "root; id"].map((owner) => ({
      tools: ["ssh_put_sudo"],
      args: { owner },
      error: `owner must be 'user' or 'user:group', such as www-data:www-data; got '${owner}'. Nothing was written.`,
    }));
    await expectRefusedFirst(world, argumentsOn(world.server).ssh_put, [...cases, ...owners]);
  },
);

Given("an `ssh_get` or `ssh_get_sudo` call", async (world: World & GetWorld & StoppedWorld & ClientsWorld) => {
  if (world.info.tags.includes("@id-transfer-get-timeout")) return givenGetCalls(world);
  if (world.info.tags.includes("@id-transfer-signal-get")) return givenHeldDownloads(world);
  if (world.withoutConnection === undefined) {
    await startGets(world, {});
    return;
  }
  const { f } = world.server;
  await writeLocal(f, "app.conf", "old");
  await onLocal((fs) => Effect.andThen(fs.makeDirectory(join(f.workDir, "folder")), fs.symlink("app.conf", join(f.workDir, "symlink"))));
});

const localFileExists = (path: string) => `The local file ${path} exists. Set overwrite: true to replace it. Nothing was downloaded.`;

Then(
  /^its checks of `remote_path`, `local_path`, and the local file it would write, with `overwrite`, run before the check of `id-tools-no-connection`, so their errors come first$/,
  async (world: World) => {
    const { f } = world.server;
    const file = (name: string) => join(f.workDir, name);
    const cases = [
      NOT_ABSOLUTE,
      ...forbiddenLocalPaths(f),
      { args: { local_path: "app.conf" }, error: localFileExists(file("app.conf")) },
      { args: { local_path: "app.conf", overwrite: false }, error: localFileExists(file("app.conf")) },
      ...[true, false].flatMap((overwrite) => [
        { args: { local_path: "folder", overwrite }, error: `${file("folder")} is a directory. ${TAR_HINT}` },
        {
          args: { local_path: "symlink", overwrite },
          error: `REFUSED: ${file("symlink")} is a symlink; file transfers do not follow it. Give the real path.`,
        },
      ]),
    ].map((bad) => ({ ...bad, tools: ["ssh_get", "ssh_get_sudo"] }));
    const valid = argumentsOn(world.server).ssh_get;
    await expectRefusedFirst(world, valid, cases);
    for (const tool of ["ssh_get", "ssh_get_sudo"]) {
      const replacing = await f.callTool(tool, { ...valid, local_path: "app.conf", overwrite: true });
      expect(textOf(replacing), `${tool}, with overwrite: true`).toBe(notOpen(HOST));
    }
    expect(await readLocal(f, "app.conf")).toBe("old");
  },
);

Then(
  "for `ssh_get` to example-host-2, to a `local_path` that exists, without `overwrite`, the error is:",
  async ({ server }: World, error: DocString) => {
    const result = await server.f.callTool("ssh_get", { ...argumentsOn(server).ssh_get, local_path: "app.conf" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(error.toString().replace("/Users/example-user/app.conf", join(server.f.workDir, "app.conf")));
  },
);

Given("a call of a sudo tool", async ({ server }: World) => {
  const hosts = await listHosts(server.f);
  const entry = onlyOne(hosts.filter(({ host }) => host === "example-host-8"), "example-host-8");
  expect(entry).toMatchObject({ sudo_allowed: false, connection_open: false });
});

Then(
  "its check for an Allowlist entry with `sudo: false` runs before the check of `id-tools-no-connection`, so its error comes first",
  async ({ server, watch }: World) => {
    const { f } = server;
    const args = argumentsOn(server);
    const before = watch.count();
    for (const tool of SUDO_TOOLS) {
      const refused = await f.callTool(tool, { ...args[tool], host: "example-host-8" });
      expect(refused.isError, tool).toBe(true);
      expect(textOf(refused), tool).toBe(
        `sudo is not allowed on 'example-host-8': its Allowlist entry has sudo: false. Nothing was run. Only the Operator changes that, at hosts.example-host-8.sudo in ${f.configFile}.`,
      );
      expect(textOf(await f.callTool(tool, args[tool])), `${tool}, with sudo: true`).toBe(notOpen(HOST));
    }
    expect(watch.count(), "programs started").toBe(before);
  },
);

Given("an `api_*` call", async (world: World) => {
  const { f, local, api } = world.server;
  await connectExampleHost4(f, local);
  api.respond = (_request, response) => response.end(CREDENTIAL);
  expect(textOf(await f.callTool("api_get", { profile: "leaky", path: "/a" }))).toMatch(/ API profile 'leaky' is now blocked until the MCP server restarts/);
  await succeeded(f, "ssh_close", { host: "example-host-4" });
  api.reset();
});

const API_TOOLS = ["api_get", "api_write"];

Then(
  /^its checks of the `api:` section, the API profile \(not in the config file, bad, or blocked after a leak\) and the path, `deny_paths` included \(see `features\/api\.feature`\), run before the check of `id-tools-no-connection`, so their errors come first$/,
  async (world: World) => {
    const { f, api } = world.server;
    const valid = { profile: "denies", path: "/a" };
    const encoded = "path must not contain an encoded '/' (%2F) or '\\' (%5C); web servers disagree on what these mean. Nothing was sent.";
    const unusable = "path must not contain a control character or a space. Nothing was sent.";
    const cases = [
      { args: { profile: "none" }, error: "API profile 'none' is not in the config file (its API profiles: app, denies, leaky, bad). Nothing was sent." },
      { args: { profile: "bad" }, error: `API profile 'bad' is not usable: ${f.configFile}: api.bad.base_url: missing. Fix the file and restart the MCP server.` },
      { args: { profile: "leaky" }, error: "API profile 'leaky' is blocked after a leaked Credential or Access token, until the MCP server restarts." },
      { args: { path: "a" }, error: "path must start with '/'. Nothing was sent." },
      { args: { path: "/a b" }, error: unusable },
      { args: { path: "/a\nb" }, error: unusable },
      { args: { path: "/a%2Fb" }, error: encoded },
      { args: { path: "/a%5cb" }, error: encoded },
      { args: { path: "/a/../../b" }, error: "path '/a/../../b' climbs above '/' with '..'. Remove the '..' that climbs. Nothing was sent." },
      { args: { path: "/api/v2/admin/users" }, error: "path '/api/v2/admin/users' is blocked by deny_paths entry '/api/v2/admin/**'. Nothing was sent." },
    ];
    for (const [tool, more] of [["api_get", {}], ["api_write", { method: "POST" }]] as const) {
      await expectRefusedFirst(world, { ...valid, ...more }, cases.map((bad) => ({ ...bad, tools: [tool] })));
    }
    expect(api.seen).toEqual([]);

    const noMapping = await startFixture({ config: "hosts:\n  example-host-4: { sudo: false }\napi: none\n" });
    world.context.onTestFinished(() => noMapping.close());
    for (const tool of API_TOOLS) {
      const result = await noMapping.callTool(tool, { ...valid, ...(tool === "api_write" ? { method: "POST" } : {}) });
      expect(result.isError, tool).toBe(true);
      expect(textOf(result), tool).toBe(`${noMapping.configFile}: api: must be a mapping. Fix the file and restart the MCP server.`);
    }
  },
);
