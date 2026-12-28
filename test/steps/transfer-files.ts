/**
 * Step definitions of `features/transfer.feature` on what an upload makes of the remote file, and on the paths of the Host
 * that the Login user cannot use. The scenarios on the local file of a download are in `transfer-get.ts`.
 *
 * The Host is example-host-2, the Docker sshd, with the paths that the scenarios name. The steps read its files outside
 * any Connection: `hostState` gives every file and folder that a transfer could change, but the file that sudo makes at its
 * first use, with the SHA-256 of each file under 1 MB, so "without writing" means that nothing there differs.
 *
 * Each call uploads another remote file, so the first backup of one file never changes the result for another. In
 * place of `/usr/bin/stat`, a script runs what the folder STAT holds for the name of the file, and keeps what the file held
 * at that time in SEEN. Root without the rights to open every folder, as on a network file system, is a sudo that drops
 * two capabilities. Where the Allowlist does not allow sudo, the errors name the sudo tool all the same.
 */
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { Given, Then, When } from "quickpickle";
import { expect } from "vitest";
import { shQuote } from "../../src/shell.ts";
import type { DockerSshd } from "../docker-sshd.ts";
import { onLocal, textOf } from "../fixture.ts";
import { type ConnectWorld, HOST } from "./connect-hosts.ts";
import { connected, type DocString, onlyOne, readsSoFar, type Server, type ServerOptions, startWithOwnPrograms, type Tried } from "./example-hosts.ts";
import { addToShellFile, wrapPrograms } from "./sudo.ts";
import { watchPrograms } from "./tool-calls.ts";

/** The tools that upload. */
export const PUT_TOOLS = ["ssh_put", "ssh_put_sudo"] as const;
/** The tools that download. */
export const GET_TOOLS = ["ssh_get", "ssh_get_sudo"] as const;
/** One of the tools that upload. */
export type PutTool = (typeof PUT_TOOLS)[number];
/** One of the transfer tools. */
export type TransferTool = PutTool | (typeof GET_TOOLS)[number];

/** A call of a transfer tool, and its result. */
export interface Transfer extends Tried {
  readonly tool: TransferTool;
  /** The path on the Host. */
  readonly path: string;
}

/** The world of a scenario on transfers. */
export interface TransferWorld extends ConnectWorld {
  server: Server;
  tried: ReadonlyArray<Transfer>;
  /** What `hostState` gave before the calls. */
  before: string;
  expectCallFailed: () => void;
  tryPath: (path: string) => Promise<Transfer>;
}

interface World extends TransferWorld {
  readsBefore: number;
  startedBefore: number;
}

/** A folder of example-user on example-host-2, for the remote files of a scenario. */
export const REMOTE = "/srv/sst-files";
const FAKES = "/var/tmp/sst-transfer";
const STAT = `${FAKES}/stat`;
const SEEN = `${FAKES}/seen`;
const BACKUPS = { ssh_put: "/home/example-user/.ssh-secrets-mcp-backups", ssh_put_sudo: "/var/backups/ssh-secrets-mcp" };
const LOCAL = "uploaded";

/** The SHA-256 of `text`, in hex. */
export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const PLACES = "/srv /etc /tmp /home/example-user /var/backups /var/log";
const NOT_OF_SUDO = "! -name .sudo_as_admin_successful";

const hostState = (docker: DockerSshd) => {
  const state = docker.exec(
    `find ${PLACES} ${NOT_OF_SUDO} \\( -type d -printf '%p %y %i %U:%G %m\\n' \\) -o ${NOT_OF_SUDO} -printf '%p %y %i %U:%G %m %T@ %l\\n' | sort && ` +
      `find ${PLACES} ${NOT_OF_SUDO} -type f -size -1048576c -exec sha256sum {} + | sort`,
  );
  expect(state).toContain(`${REMOTE} d `);
  return state;
};

/** The Host is as it was before the calls. */
export const expectHostUnchanged = ({ docker, before }: TransferWorld) => {
  expect(hostState(docker)).toBe(before);
};

/** An MCP server with an open Connection to example-host-2, and the local file `upload`. */
export const startTransfers = async (world: TransferWorld, options: ServerOptions): Promise<Server> => {
  const { server } = await startWithOwnPrograms(world, options);
  const { docker, f } = server;
  world.server = server;
  world.docker = docker;
  world.context.onTestFinished(() => {
    docker.exec(`rm -rf ${REMOTE} ${FAKES} ${BACKUPS.ssh_put} ${BACKUPS.ssh_put_sudo} /tmp/ssh-secrets-mcp-*`);
  });
  docker.exec(`install -d -o example-user -g example-user ${REMOTE} && install -d -m 0777 ${FAKES} ${STAT} ${SEEN}`);
  await onLocal((fs) => fs.writeFileString(join(f.workDir, "upload"), LOCAL));
  await connected(server, HOST);
  world.watch = watchPrograms(world);
  return server;
};

/** Run `setUp` on the Host, and remove `paths` after the scenario. */
export const prepareHost = (world: TransferWorld, paths: ReadonlyArray<string>, setUp: ReadonlyArray<string>) => {
  world.context.onTestFinished(() => {
    world.docker.exec(`rm -rf -- ${paths.map(shQuote).join(" ")}`);
  });
  world.docker.exec(setUp.join(" && "));
  world.before = hostState(world.docker);
};

/** Call `tool` for the remote file `path`; `args` are its other arguments. */
export const transfer = async (world: TransferWorld, tool: TransferTool, path: string, args: Record<string, unknown>): Promise<Transfer> => {
  const result = await world.server.f.callTool(tool, { host: HOST, remote_path: path, ...args });
  return { name: `${tool} ${path} ${JSON.stringify(args)}`, tool, path, result };
};

/** Upload the local file `upload` to `path`; `args` are the other arguments. */
export const put = (world: TransferWorld, tool: PutTool, path: string, args: Record<string, unknown>) =>
  transfer(world, tool, path, { local_path: "upload", ...args });

/** The error of `tool` for `path`, for the reason `why`. */
export const failedText = (tool: TransferTool, path: string, why: string) =>
  tool === "ssh_put" || tool === "ssh_put_sudo"
    ? `${tool} to ${HOST}:${path} failed: ${why}`
    : `${tool} from ${HOST}:${path} failed: ${why} The local file was not changed.`;

/** `tried` is the error `text`. */
export const expectError = ({ name, result }: Tried, text: string) => {
  expect(textOf(result), name).toBe(text);
  expect(result.isError, name).toBe(true);
};

const allEnded = async <Result>(lanes: ReadonlyArray<Promise<ReadonlyArray<Result>>>): Promise<ReadonlyArray<Result>> => {
  await Promise.allSettled(lanes);
  return (await Promise.all(lanes)).flat();
};

/** Run `attempt` for each of `cases`: one case after the other for each of `tools`, and the tools at the same time. */
export const forEachTool = async <Tool extends string, Case, Result>(
  tools: ReadonlyArray<Tool>,
  cases: ReadonlyArray<Case>,
  attempt: (tool: Tool, one: Case, n: number) => Promise<Result>,
): Promise<ReadonlyArray<Result>> => {
  expect(tools.length * cases.length).toBeGreaterThan(0);
  return allEnded(
    tools.map(async (tool) => {
      const ofTool: Result[] = [];
      for (const [n, one] of cases.entries()) ofTool.push(await attempt(tool, one, n));
      return ofTool;
    }),
  );
};

const uploadedText = ({ server: { f } }: TransferWorld, tool: PutTool, path: string, lastLine: string) =>
  `Uploaded ${join(f.workDir, "upload")} to ${HOST}:${path} as ${tool === "ssh_put" ? "example-user" : "root through sudo"}.\n` +
  `Size: 8 bytes. SHA-256: ${sha256(LOCAL)} (checked on the Host).\n${lastLine}`;

const expectUploaded = (world: TransferWorld, tool: PutTool, { name, path, result }: Transfer, lastLine: string) => {
  expect(textOf(result), name).toBe(uploadedText(world, tool, path, lastLine));
  expect(result.isError ?? false, name).toBe(false);
  expect(world.docker.exec(`cat ${path}`), name).toBe(LOCAL);
};

const onTheHost = (docker: DockerSshd, path: string) => {
  const words = docker.exec(`find ${path} -maxdepth 0 -printf 'owner %u, group %g, mode %04m'`);
  expect(words).toMatch(/^owner \S+, group \S+, mode [0-7]{4}$/);
  return words;
};

const backupOf = (docker: DockerSshd, tool: PutTool, path: string) => {
  const stamp = onlyOne(docker.exec(`ls ${BACKUPS[tool]}`).split("\n").filter(Boolean), `backup folders of ${tool}`);
  return `${BACKUPS[tool]}/${stamp}${path}`;
};

/** The last line of the result of the first upload of an existing file. */
export const keptText = (docker: DockerSshd, tool: PutTool, path: string, words: string) =>
  `Backup of the old file: ${backupOf(docker, tool, path)}. The file kept its ${words}.`;

const ALL_TOOLS = [...PUT_TOOLS, ...GET_TOOLS];

const LINKS = [
  { name: "to-file", target: `${REMOTE}/real/file`, real: `${REMOTE}/real/file` },
  { name: "relative", target: "real/file", real: `${REMOTE}/real/file` },
  { name: "to-link", target: "relative", real: `${REMOTE}/real/file` },
  { name: "to-folder", target: `${REMOTE}/real`, real: `${REMOTE}/real` },
  { name: "to-nothing", target: `${REMOTE}/real/none`, real: `${REMOTE}/real/none` },
  { name: "to-root", target: "/", real: "/" },
  { name: "relative-to-root", target: "../..", real: "/" },
  { name: "to-missing-folder", target: "real/../none/file", real: `${REMOTE}/none/file` },
  { name: "to-closed-folder", target: "/srv/private/app.conf", real: "/srv/private/app.conf" },
  { name: "relative-to-closed-folder", target: "../private/app.conf", real: "/srv/private/app.conf" },
];

Given("a file transfer, in either direction, to or from a remote symlink", async (world: World) => {
  await startTransfers(world, {});
  prepareHost(world, ["/srv/private"], [
    `mkdir ${REMOTE}/real && echo old > ${REMOTE}/real/file && chmod 0666 ${REMOTE}/real/file`,
    "install -d -m 0700 /srv/private && echo old > /srv/private/app.conf",
    ...LINKS.map(({ name, target }) => `ln -s ${target} ${REMOTE}/${name}`),
  ]);
  world.tried = await forEachTool(ALL_TOOLS, LINKS, (tool, { name }) =>
    transfer(world, tool, `${REMOTE}/${name}`, { local_path: tool.startsWith("ssh_put") ? "upload" : `${tool}-${name}` }),
  );
});

Then("it is refused, naming the real path", async (world: World) => {
  expect(world.tried).toHaveLength(ALL_TOOLS.length * LINKS.length);
  expectHostUnchanged(world);
  expect(await onLocal((fs) => fs.readDirectory(world.server.f.workDir))).toEqual(["upload"]);
  for (const { name, real } of LINKS) {
    const ofLink = world.tried.filter(({ path }) => path === `${REMOTE}/${name}`);
    expect(ofLink).toHaveLength(ALL_TOOLS.length);
    for (const one of ofLink) {
      expectError(one, failedText(one.tool, one.path, `REFUSED: ${one.path} is a symlink to ${real}. Give the real path.`));
    }
  }
});

Given("`ssh_put` or `ssh_put_sudo` writes a new file", async (world: World) => {
  await startTransfers(world, {});
});

const MODES = [
  { args: {}, mode: "0644" },
  { args: { mode: "0644" }, mode: "0644" },
  { args: { mode: "600" }, mode: "0600" },
  { args: { mode: "0640" }, mode: "0640" },
  { args: { mode: "0444" }, mode: "0444" },
  { args: { mode: "777" }, mode: "0777" },
  { args: { mode: "4755" }, mode: "4755" },
];

Then("it gets `mode` \\(default `0644`)", async (world: World) => {
  world.tried = await forEachTool(PUT_TOOLS, MODES, async (tool, { args, mode }, n) => {
    const uploaded = await put(world, tool, `${REMOTE}/${tool}-${n}`, args);
    expect(uploaded.result.isError ?? false, `${uploaded.name}: ${textOf(uploaded.result)}`).toBe(false);
    expect(onTheHost(world.docker, uploaded.path), uploaded.name).toMatch(new RegExp(` mode ${mode}$`));
    return uploaded;
  });
});

const isPutTool = (tool: TransferTool): tool is PutTool => tool === "ssh_put" || tool === "ssh_put_sudo";

Then("the result names the owner, group and mode the file got", (world: World) => {
  expect(world.tried).toHaveLength(PUT_TOOLS.length * MODES.length);
  for (const one of world.tried) {
    if (!isPutTool(one.tool)) throw new Error(one.name);
    expectUploaded(world, one.tool, one, `New file: ${onTheHost(world.docker, one.path)}.`);
  }
});

Then("an existing file is named in the same words, in the line about its backup \\(see `id-transfer-backup-first-change`)", async (world: World) => {
  const { docker } = world;
  docker.exec(
    PUT_TOOLS.map((tool) => `echo old > ${REMOTE}/${tool} && chown example-user:daemon ${REMOTE}/${tool} && chmod 0640 ${REMOTE}/${tool}`).join(" && "),
  );
  for (const tool of PUT_TOOLS) {
    const path = `${REMOTE}/${tool}`;
    expectUploaded(world, tool, await put(world, tool, path, {}), keptText(docker, tool, path, "owner example-user, group daemon, mode 0640"));
  }
});

const beforeTheHost = async (world: World) => {
  await startTransfers(world, {});
  world.before = hostState(world.docker);
  world.readsBefore = await readsSoFar(world);
  world.startedBefore = world.watch.count();
};

const BAD_MODES = ["rw-r--r--", "", "6", "64", "00644", "0o644", "0648", "644 ", "644\n", "-644", "u+x", "0644; id"];

Given("an `ssh_put` or `ssh_put_sudo` call whose `mode` is not three or four octal digits", async (world: World) => {
  await beforeTheHost(world);
  world.tried = await forEachTool(PUT_TOOLS, BAD_MODES, (tool, mode, n) => put(world, tool, `${REMOTE}/${tool}-${n}`, { mode }));
  for (const [n, one] of world.tried.entries()) {
    const mode = BAD_MODES[n % BAD_MODES.length];
    expectError(one, `mode must be three or four octal digits, such as 0644; got '${mode}'. Nothing was written.`);
  }
});

const BAD_OWNERS = ["www-data:", "", ":", ":www-data", "www-data:www-data:x", "www data", "-R root", "--reference=/etc/shadow", "root; id", "$(id)", "www-data\n", "a/b"];

Given("an `ssh_put_sudo` call whose `owner` is not `user` or `user:group`", async (world: World) => {
  await beforeTheHost(world);
  world.tried = await forEachTool(["ssh_put_sudo"], BAD_OWNERS, (tool, owner, n) => put(world, tool, `${REMOTE}/${tool}-${n}`, { owner }));
  for (const [n, one] of world.tried.entries()) {
    expectError(one, `owner must be 'user' or 'user:group', such as www-data:www-data; got '${BAD_OWNERS[n]}'. Nothing was written.`);
  }
});

Then("the call fails before the MCP server contacts the Host", async (world: World) => {
  expect(world.tried.length).toBeGreaterThan(0);
  for (const { name, result } of world.tried) expect(result.isError, name).toBe(true);
  expect(world.watch.count(), "programs started").toBe(world.startedBefore);
  expect(await readsSoFar(world), "reads of the entry").toBe(world.readsBefore);
  expectHostUnchanged(world);
  const good = await put(world, "ssh_put_sudo", `${REMOTE}/good`, { mode: "0600", owner: "www-data" });
  expectUploaded(world, "ssh_put_sudo", good, "New file: owner www-data, group root, mode 0600.");
  expect(world.watch.count(), "programs that a good call starts").toBeGreaterThan(world.startedBefore);
});

Then("for `mode: {string}` the error is:", (world: World, mode: string, error: DocString) => {
  const ofMode = world.tried.filter((_, n) => BAD_MODES[n % BAD_MODES.length] === mode);
  expect(ofMode).toHaveLength(PUT_TOOLS.length);
  for (const one of ofMode) expectError(one, error.toString());
});

Then("for `owner: {string}` the error is:", (world: World, owner: string, error: DocString) => {
  expectError(onlyOne(world.tried.filter((_, n) => BAD_OWNERS[n] === owner), owner), error.toString());
});

const SETGID = `${REMOTE}/setgid`;

const makeSetgidFolder = (world: World) => prepareHost(world, [], [`install -d -o example-user -g daemon -m 2755 ${SETGID}`]);

Given("`ssh_put` writes a new file", async (world: World) => {
  await startTransfers(world, {});
  makeSetgidFolder(world);
});

Then("it belongs to the Login user and their default group", async (world: World) => {
  for (const path of [`${REMOTE}/new`, `${SETGID}/new`]) {
    const uploaded = await put(world, "ssh_put", path, {});
    expectUploaded(world, "ssh_put", uploaded, `New file: ${onTheHost(world.docker, path)}.`);
    expect(onTheHost(world.docker, path), path).toBe("owner example-user, group example-user, mode 0644");
  }
});

const expectEndOf = ({ name, result }: Transfer, end: DocString) => {
  expect(textOf(result).split("\n").slice(2).join("\n"), name).toBe(end.toString());
};

Then(
  "for a new file on example-host-2, Login user example-user \\(default group example-user), without `mode`, the result ends:",
  async (world: World, end: DocString) => {
    expectEndOf(await put(world, "ssh_put", `${REMOTE}/example`, {}), end);
  },
);

Given("`ssh_put_sudo` writes a new file", async (world: World) => {
  await startTransfers(world, {});
  makeSetgidFolder(world);
});

const OWNERS = [
  { args: {}, folder: REMOTE, words: "owner root, group root" },
  { args: {}, folder: SETGID, words: "owner root, group root" },
  { args: { owner: "example-user" }, folder: REMOTE, words: "owner example-user, group root" },
  { args: { owner: "example-user:daemon" }, folder: REMOTE, words: "owner example-user, group daemon" },
  { args: { owner: "33" }, folder: REMOTE, words: "owner www-data, group root" },
  { args: { owner: "33:1" }, folder: REMOTE, words: "owner www-data, group daemon" },
  { args: { owner: "example-user:1" }, folder: REMOTE, words: "owner example-user, group daemon" },
  { args: { owner: "www-data" }, folder: SETGID, words: "owner www-data, group root" },
];

Then(
  /^it belongs to `owner`, given as `user` or `user:group`, by name or number \(default `root:root`; `user` alone leaves the group `root`\)$/,
  async (world: World) => {
    for (const [n, { args, folder, words }] of OWNERS.entries()) {
      const path = `${folder}/${n}`;
      const uploaded = await put(world, "ssh_put_sudo", path, args);
      expectUploaded(world, "ssh_put_sudo", uploaded, `New file: ${onTheHost(world.docker, path)}.`);
      expect(onTheHost(world.docker, path), uploaded.name).toBe(`${words}, mode 0644`);
    }
    const withoutName = `${REMOTE}/without-name`;
    await put(world, "ssh_put_sudo", withoutName, { owner: "64001:64002" });
    expect(onTheHost(world.docker, withoutName)).toBe("owner 64001, group 64002, mode 0644");
  },
);

Then("for a new file with `owner: {string}` and `mode: {string}`, the result ends:", async (world: World, owner: string, mode: string, end: DocString) => {
  expectEndOf(await put(world, "ssh_put_sudo", `${REMOTE}/example`, { owner, mode }), end);
});

interface StatFault {
  readonly out: string;
  readonly err: string;
  readonly status: number;
}

const wrapStat = (world: World) => {
  const hook = `"${STAT}/\${last##*/}"`;
  wrapPrograms(world, world.docker, { stat: `for last; do :; done\nif [ "$1" = -c ] && [ -f ${hook} ]; then . ${hook}; fi` });
};

const failStat = ({ docker }: TransferWorld, faults: ReadonlyArray<readonly [path: string, fault: StatFault]>) => {
  const commands = faults.map(([path, { out, err, status }]) => {
    const name = basename(path);
    const script = `cat -- "$last" > ${SEEN}/${name}; printf %s ${shQuote(out)}; printf %s ${shQuote(err)} >&2; exit ${status}`;
    return `printf %s ${shQuote(script)} > ${STAT}/${name}`;
  });
  docker.exec(commands.join(" && "));
};

const heldAtStat = ({ docker }: TransferWorld, path: string) => docker.exec(`cat ${SEEN}/${basename(path)}`);

const cannotRead = (path: string) => `Cannot read the owner, group and mode of ${path}`;

const denied = (path: string) => `stat: cannot stat '${path}': Permission denied\n`;

const newFileOf = (tool: PutTool) => `${REMOTE}/new-${tool}`;
const existingFileOf = (tool: PutTool) => `${REMOTE}/existing-${tool}`;

const makeExistingFiles = (world: World) =>
  prepareHost(world, ["/srv/app.conf"], PUT_TOOLS.map((tool) => `printf old > ${existingFileOf(tool)} && chown example-user:daemon ${existingFileOf(tool)}`));

Given("`ssh_put` or `ssh_put_sudo` has written a new file", async (world: World) => {
  await startTransfers(world, {});
  wrapStat(world);
  world.before = hostState(world.docker);
});

When("the owner, group and mode of that file cannot be read on the Host", (world: World) => {
  failStat(
    world,
    PUT_TOOLS.flatMap((tool) => [
      [newFileOf(tool), { out: "", err: denied(newFileOf(tool)), status: 1 }],
      [`${newFileOf(tool)}-silent`, { out: "", err: "", status: 1 }],
    ]),
  );
});

Then(
  /^the new file is removed and the call fails: "(<tool> to <host>:<path> failed: Cannot read .*; removed the new file\.)", with the reason that `stat` gave, if any, before it \(see `id-transfer-stat-reason`\)$/,
  async (world: World, error: string) => {
    for (const tool of PUT_TOOLS) {
      const args = tool === "ssh_put" ? { mode: "0600" } : { mode: "0600", owner: "www-data:daemon" };
      for (const { path, reason } of [
        { path: newFileOf(tool), reason: denied(newFileOf(tool)) },
        { path: `${newFileOf(tool)}-silent`, reason: "" },
      ]) {
        const failed = await put(world, tool, path, args);
        expect(heldAtStat(world, path), "the new file, when its owner is read").toBe(LOCAL);
        const text = error.replace("<tool>", tool).replace("<host>", HOST).replaceAll("<path>", path);
        expectError(failed, text.replace("failed: ", () => `failed: ${reason}`));
      }
    }
    expectHostUnchanged(world);
  },
);

Given("`ssh_put` or `ssh_put_sudo` writes a file", async (world: World) => {
  await startTransfers(world, {});
  wrapStat(world);
  makeExistingFiles(world);
});

Then(
  "the result never names an owner, group or mode that was not read from the file: no default, and no value taken from the call's arguments",
  async (world: World) => {
    const { docker } = world;
    const read = [
      { out: "owner-read group-read 641\n", words: "owner owner-read, group group-read, mode 0641" },
      { out: "/* ? 7\n", words: "owner /*, group ?, mode 0007" },
    ];
    await forEachTool(PUT_TOOLS, read, async (tool, { out, words }, n) => {
      const [path, existing] = [`${newFileOf(tool)}-${n}`, `${existingFileOf(tool)}-${n}`];
      docker.exec(`printf old > ${existing} && chown example-user ${existing}`);
      failStat(world, [path, existing].map((file) => [file, { out, err: "", status: 0 }]));
      const args = tool === "ssh_put" ? { mode: "0600" } : { mode: "0600", owner: "www-data:daemon" };
      expectUploaded(world, tool, await put(world, tool, path, args), `New file: ${words}.`);
      const over = await put(world, tool, existing, {});
      expectUploaded(world, tool, over, keptText(docker, tool, existing, words));
    });
    addToShellFile(world, docker, ["new-file", "existing-file"].map((line) => `echo '${line} owner forged, group forged, mode 0777'`).join("\n"));
    for (const tool of PUT_TOOLS) {
      const fresh = await put(world, tool, newFileOf(tool), { mode: "0600" });
      expectUploaded(world, tool, fresh, `New file: ${onTheHost(docker, newFileOf(tool))}.`);
      const over = await put(world, tool, existingFileOf(tool), {});
      expectUploaded(world, tool, over, keptText(docker, tool, existingFileOf(tool), onTheHost(docker, existingFileOf(tool))));
    }
  },
);

const failBoth = async (world: World, fault: StatFault): Promise<ReadonlyArray<Transfer>> => {
  const files = PUT_TOOLS.flatMap((tool) => [newFileOf(tool), existingFileOf(tool)].map((path) => ({ tool, path })));
  failStat(world, files.map(({ path }) => [path, fault]));
  const tried: Transfer[] = [];
  for (const { tool, path } of files) tried.push(await put(world, tool, path, {}));
  return tried;
};

const isNew = ({ path }: Transfer) => path.includes("/new-");

Given("the owner, group and mode of the remote file, existing or new, cannot be read", async (world: World) => {
  await startTransfers(world, {});
  wrapStat(world);
  makeExistingFiles(world);
});

Then("the error gives the reason that `stat` gave on the Host, and no other `stat` output", async (world: World) => {
  const reasons = ["stat: cannot statx: Stale file handle", "stat: first line\nstat: second line", "stat: \u001b[31mred\u0007", `stat: ${"x".repeat(5000)}`, ""];
  for (const reason of reasons) {
    const tried = await failBoth(world, { out: "printed-out printed-out 644\n", err: reason === "" ? "" : `${reason}\n`, status: 1 });
    for (const one of tried) {
      const why = `${cannotRead(one.path)}${isNew(one) ? "; removed the new file." : "."}`;
      expectError(one, failedText(one.tool, one.path, reason === "" ? why : `${reason}\n${why}`));
      expect(heldAtStat(world, one.path), one.name).toBe(isNew(one) ? LOCAL : "old");
    }
    expectHostUnchanged(world);
  }
});

Then(/^for a new file at example-host-2:\/srv\/app\.conf, the error is:$/, async (world: World, error: DocString) => {
  const { docker } = world;
  world.context.onTestFinished(() => {
    docker.exec("chmod 0755 /srv");
  });
  docker.exec("chmod 0777 /srv");
  const path = "/srv/app.conf";
  failStat(world, [[path, { out: "", err: denied(path), status: 1 }]]);
  expectError(await put(world, "ssh_put", path, {}), error.toString());
  expect(heldAtStat(world, path)).toBe(LOCAL);
  expect(docker.exec("ls /srv")).not.toContain("app.conf");
});

Given("`stat` exits without error for the remote file, existing or new", async (world: World) => {
  await startTransfers(world, {});
  wrapStat(world);
});

const BAD_STAT_OUTPUTS = [
  "",
  "\n",
  "root\n",
  "root root\n",
  "root 644\n",
  "root root 644 644\n",
  "root root 644\nroot root 644\n",
  "root root rw-r--r--\n",
  "root root 648\n",
  "root root -644\n",
  "root root 0x1a4\n",
  "root root 644\u001b[0m\n",
  "root root 644\r\n",
];

const badOutputFiles = BAD_STAT_OUTPUTS.flatMap((out, n) =>
  PUT_TOOLS.flatMap((tool) => [`${newFileOf(tool)}-${n}`, `${existingFileOf(tool)}-${n}`].map((path) => ({ tool, path, out }))),
);

When("it prints anything other than three fields, an owner, a group and a mode of octal digits", async (world: World) => {
  prepareHost(world, [], badOutputFiles.filter(({ path }) => path.includes("/existing-")).map(({ path }) => `printf old > ${path} && chmod 0666 ${path}`));
  failStat(world, badOutputFiles.map(({ path, out }) => [path, { out, err: "", status: 0 }]));
  const lanes = PUT_TOOLS.flatMap((tool) => [`${newFileOf(tool)}-`, `${existingFileOf(tool)}-`]);
  world.tried = await allEnded(
    lanes.map(async (lane) => {
      const tried: Transfer[] = [];
      for (const { tool, path } of badOutputFiles.filter((file) => file.path.startsWith(lane))) tried.push(await put(world, tool, path, {}));
      return tried;
    }),
  );
});

Then("the owner, group and mode count as not read", (world: World) => {
  expect(world.tried).toHaveLength(BAD_STAT_OUTPUTS.length * PUT_TOOLS.length * 2);
  for (const one of world.tried) {
    expect(one.result.isError, one.name).toBe(true);
    expect(heldAtStat(world, one.path), one.name).toBe(isNew(one) ? LOCAL : "old");
  }
});

const expectBadOutput = (world: World, error: string, isOfKind: (one: Transfer) => boolean) => {
  const ofKind = world.tried.filter(isOfKind);
  expect(ofKind).toHaveLength(BAD_STAT_OUTPUTS.length * PUT_TOOLS.length);
  for (const one of ofKind) expectError(one, error.replace("<tool>", one.tool).replace("<host>", HOST).replaceAll("<path>", one.path));
  expectHostUnchanged(world);
};

Then(/^an existing file is not written, and the call fails with "(<tool> to <host>:<path> failed: .*)"$/, (world: World, error: string) => {
  expectBadOutput(world, error, (one) => !isNew(one));
});

Then(/^a new file is removed, and the call fails with "(<tool> to <host>:<path> failed: .*)"$/, (world: World, error: string) => {
  expectBadOutput(world, error, isNew);
});

Given("`ssh_put` or `ssh_put_sudo` writes an existing file", async (world: World) => {
  await startTransfers(world, {});
});

const EXISTING = [
  { owner: "example-user:example-user", mode: "0600", tools: PUT_TOOLS },
  { owner: "example-user:daemon", mode: "0640", tools: PUT_TOOLS },
  { owner: "daemon:www-data", mode: "0666", tools: PUT_TOOLS },
  { owner: "root:example-user", mode: "0664", tools: PUT_TOOLS },
  { owner: "www-data:daemon", mode: "0400", tools: ["ssh_put_sudo"] },
  { owner: "root:root", mode: "4755", tools: ["ssh_put_sudo"] },
  { owner: "example-user:example-user", mode: "2644", tools: PUT_TOOLS },
  { owner: "daemon:sudo", mode: "2664", tools: PUT_TOOLS },
  { owner: "example-user:example-user", mode: "4755", tools: PUT_TOOLS },
  { owner: "example-user:example-user", mode: "2755", tools: PUT_TOOLS },
] satisfies ReadonlyArray<{ owner: string; mode: string; tools: ReadonlyArray<PutTool> }>;

const keepsModeAsRoot = async ({ docker, server: { f } }: World) => {
  const [host, path] = ["example-host-8", `${REMOTE}/as-root`];
  expect(textOf(await f.callTool("ssh_connect_root", { host, address: docker.address }))).toMatch(/^Connected/);
  for (const [owner, mode] of [["www-data:www-data", "4755"], ["daemon:sudo", "2755"]]) {
    docker.exec(`printf old > ${path} && chown ${owner} ${path} && chmod ${mode} ${path}`);
    const before = onTheHost(docker, path);
    const uploaded = await f.callTool("ssh_put", { host, local_path: "upload", remote_path: path });
    expect(textOf(uploaded)).toContain(` The file kept its ${before}.`);
    expect(onTheHost(docker, path)).toBe(before);
    expect(docker.exec(`cat ${path}`)).toBe(LOCAL);
  }
};

Then("it keeps its owner, group and mode", async (world: World) => {
  const { docker } = world;
  const files = EXISTING.map((file, n) => ({ ...file, pathOf: (tool: PutTool) => `${existingFileOf(tool)}-${n}` }));
  docker.exec(
    files
      .flatMap(({ owner, mode, tools, pathOf }) => tools.map(pathOf).map((path) => `printf old > ${path} && chown ${owner} ${path} && chmod ${mode} ${path}`))
      .join(" && "),
  );
  await allEnded(
    PUT_TOOLS.map(async (tool) => {
      for (const { owner, mode, pathOf } of files.filter(({ tools }) => tools.some((one) => one === tool))) {
        const path = pathOf(tool);
        const words = `owner ${owner.replace(":", ", group ")}, mode ${mode}`;
        const uploaded = await put(world, tool, path, {});
        expect(onTheHost(docker, path), uploaded.name).toBe(words);
        expectUploaded(world, tool, uploaded, keptText(docker, tool, path, words));
      }
      return [];
    }),
  );
  await keepsModeAsRoot(world);
});

const MODES_LOST = [
  { path: "/srv/tool", owner: "www-data:www-data", mode: "4777" },
  { path: `${REMOTE}/setgid-of-another-user`, owner: "daemon:example-user", mode: "2775" },
  { path: `${REMOTE}/setgid-in-another-group`, owner: "example-user:daemon", mode: "2755" },
  { path: `${REMOTE}/setgid-file-in-another-group`, owner: "example-user:daemon", mode: "2644" },
];

Given("the Login user of `ssh_put` can write an existing file, but the file would not have its mode after the write", async (world: World) => {
  await startTransfers(world, {});
  prepareHost(
    world,
    ["/srv/tool"],
    MODES_LOST.map(({ path, owner, mode }) => `printf old > ${path} && chown ${owner} ${path} && chmod ${mode} ${path}`),
  );
  world.tried = await forEachTool(["ssh_put"], MODES_LOST, (tool, { path }) => put(world, tool, path, {}));
});

Then("the call fails without writing and without a backup", (world: World) => {
  expect(world.tried).toHaveLength(MODES_LOST.length);
  for (const one of world.tried) {
    const why = `${one.path} (${onTheHost(world.docker, one.path)}) would lose its mode when the Login user example-user writes it. ssh_put_sudo writes through sudo.`;
    expectError(one, failedText("ssh_put", one.path, why));
  }
  expect(world.before).not.toContain(BACKUPS.ssh_put);
  expectHostUnchanged(world);
});

Then(/^for (\/\S+) on example-host-2, Login user example-user, the error is:$/, (world: World, path: string, error: DocString) => {
  expectExample(world, path, error);
});

const CREATE = `${FAKES}/create`;

const CREATED = [
  { what: "a file", args: {}, create: (path: string) => `printf old > ${path}` },
  { what: "a file, with mode", args: { mode: "0600" }, create: (path: string) => `printf old > ${path}` },
  { what: "a symlink to a file", args: {}, create: (path: string) => `printf old > ${path}.other; ln -s ${path}.other ${path}` },
  { what: "a symlink to nothing", args: {}, create: (path: string) => `ln -s ${path}.none ${path}` },
  { what: "a folder", args: {}, create: (path: string) => `mkdir ${path}` },
  { what: "a FIFO", args: {}, create: (path: string) => `mkfifo ${path}` },
];

Given("`ssh_put` or `ssh_put_sudo` uploads to a path where nothing exists", async (world: World) => {
  await startTransfers(world, {});
  const uploaded = "/tmp/ssh-secrets-mcp-put-*/data";
  wrapPrograms(world, world.docker, {
    sha256sum: `case $(readlink /proc/$$/fd/0) in ${uploaded}) if [ -f ${CREATE} ]; then . ${CREATE}; rm -f ${CREATE}; fi;; esac`,
  });
});

When("something is created at that path after the script on the Host checked it, and before it writes there", async (world: World) => {
  const { docker } = world;
  const tried: Transfer[] = [];
  for (const tool of PUT_TOOLS) {
    for (const [n, { what, args, create }] of CREATED.entries()) {
      const path = `${REMOTE}/${tool}-${n}`;
      docker.exec(`printf '%s\n' ${shQuote(create(path))} ${shQuote(`find ${path}* -printf '%p %y %i %s %T@\n' > ${SEEN}/${tool}-${n}`)} > ${CREATE}`);
      const one = await put(world, tool, path, args);
      expect(docker.exec(`find ${path}* -printf '%p %y %i %s %T@\n'`), `${tool}, ${what}`).toBe(docker.exec(`cat ${SEEN}/${tool}-${n}`));
      tried.push(one);
    }
  }
  world.tried = tried;
});

Then(/^the call fails without writing: "(<tool> to <host>:<path> failed: <path> was created during .*)"$/, (world: World, error: string) => {
  expect(world.tried).toHaveLength(PUT_TOOLS.length * CREATED.length);
  for (const one of world.tried) expectError(one, error.replace("<tool>", one.tool).replace("<host>", HOST).replaceAll("<path>", one.path));
  const written = world.docker.exec(`find ${REMOTE} ${BACKUPS.ssh_put} ${BACKUPS.ssh_put_sudo} -type f -printf '%p %s\n' 2>/dev/null; true`);
  expect(written).toContain(`${REMOTE}/ssh_put-0 3\n`);
  expect(written.split("\n").filter((line) => line !== "" && !line.endsWith(" 3"))).toEqual([]);
  expect(written).not.toContain("backups");
});

const NEW_FILE_ARGUMENTS = [
  { args: { mode: "0644" }, are: "mode is", tools: PUT_TOOLS },
  { args: { mode: "0604" }, are: "mode is", tools: PUT_TOOLS },
  { args: { owner: "root" }, are: "owner is", tools: ["ssh_put_sudo"] },
  { args: { owner: "example-user:daemon" }, are: "owner is", tools: ["ssh_put_sudo"] },
  { args: { mode: "0644", owner: "root" }, are: "mode and owner are", tools: ["ssh_put_sudo"] },
] satisfies ReadonlyArray<{ args: Record<string, string>; are: string; tools: ReadonlyArray<PutTool> }>;

Given("`mode` or `owner` is passed for an existing file", async (world: World) => {
  await startTransfers(world, {});
  const path = `${REMOTE}/app.conf`;
  prepareHost(world, [], [`printf old > ${path} && chown example-user:daemon ${path} && chmod 0604 ${path}`]);
  const tried: Transfer[] = [];
  for (const { args, are, tools } of NEW_FILE_ARGUMENTS) {
    for (const tool of tools) {
      const refused = await put(world, tool, path, args);
      const names = are.replace(/ (is|are)$/, "");
      const why =
        `REFUSED: ${path} exists (owner example-user, group daemon, mode 0604). ${are} only for a new file: an existing file keeps its ` +
        `owner, group and mode. Nothing was written; leave out ${names} to overwrite it.`;
      expectError(refused, failedText(tool, path, why));
      tried.push(refused);
    }
  }
  world.tried = tried;
});

const expectNothingWritten = (world: World) => {
  expect(world.tried.length).toBeGreaterThan(0);
  for (const { name, result } of world.tried) expect(result.isError, name).toBe(true);
  expectHostUnchanged(world);
};

Then("the call fails without writing, naming the file's current owner, group and mode", (world: World) => {
  expectNothingWritten(world);
  for (const { name, result } of world.tried) expect(textOf(result), name).toContain("(owner example-user, group daemon, mode 0604)");
});

Then("the call fails without writing", (world: World) => {
  expectNothingWritten(world);
});

const expectExample = (world: World, path: string, error: DocString) => {
  expectError(onlyOne(world.tried.filter((one) => one.path === path), path), error.toString());
};

Given("an `ssh_put` call to an existing file that the Login user cannot write", async (world: World) => {
  await startTransfers(world, { sudoOnExampleHost2: false });
  prepareHost(world, ["/etc/app.conf"], [
    "echo old > /etc/app.conf && chmod 0644 /etc/app.conf",
    `printf old > ${REMOTE}/own && chown example-user ${REMOTE}/own && chmod 0444 ${REMOTE}/own`,
    `printf old > ${REMOTE}/secret && chmod 0600 ${REMOTE}/secret`,
  ]);
  const tried: Transfer[] = [];
  for (const path of ["/etc/app.conf", `${REMOTE}/own`, `${REMOTE}/secret`]) {
    const refused = await put(world, "ssh_put", path, {});
    const why = `${path} (${onTheHost(world.docker, path)}) is not writable by the Login user example-user. ssh_put_sudo writes through sudo.`;
    expectError(refused, failedText("ssh_put", path, why));
    tried.push(refused);
  }
  world.tried = tried;
});

Then(/^for example-host-2:(\/\S+), Login user example-user, the error is:$/, (world: World, path: string, error: DocString) => {
  expectExample(world, path, error);
});

Given("an `ssh_put` call to a new file in a folder where the Login user cannot create files", async (world: World) => {
  await startTransfers(world, { sudoOnExampleHost2: false });
  prepareHost(world, [], [`install -d -o example-user -m 0555 ${REMOTE}/own`, `install -d -m 0755 ${REMOTE}/of-root`]);
  const tried: Transfer[] = [];
  for (const folder of ["/etc", `${REMOTE}/own`, `${REMOTE}/of-root`]) {
    const path = `${folder}/new.conf`;
    const refused = await put(world, "ssh_put", path, {});
    const why = `The Login user example-user cannot create files in ${folder}. ssh_put_sudo writes through sudo.`;
    expectError(refused, failedText("ssh_put", path, why));
    tried.push(refused);
  }
  world.tried = tried;
});

const ODD = `/srv/a "b" 'c' * $d`;

const CLOSED = [
  { path: "/srv/private/app.conf", closed: "/srv/private" },
  { path: "/srv/private/none", closed: "/srv/private" },
  { path: "/srv/private/sub/app.conf", closed: "/srv/private" },
  { path: "/srv/private/none/app.conf", closed: "/srv/private" },
  { path: "/srv/listed/app.conf", closed: "/srv/listed" },
  { path: `${ODD}/sub/app.conf`, closed: ODD },
];

const LINKED = [
  { name: "absolute", target: "/srv/private/sub" },
  { name: "relative", target: "../private/sub" },
  { name: "roundabout", target: "real/../../private/sub" },
  { name: "to-link", target: "absolute" },
  { name: "to-the-folder", target: "/srv/private" },
];

/** Folders on example-host-2 that the Login user cannot open, and symlinks that lead into them. */
export const makeClosedFolders = (world: TransferWorld) => {
  prepareHost(world, ["/srv/private", "/srv/listed", ODD, "/srv/squashed"], [
    ...["/srv/private", "/srv/listed", shQuote(ODD)].map((folder) => `mkdir -p ${folder}/sub && echo old > ${folder}/app.conf && echo old > ${folder}/sub/app.conf`),
    `chmod 0700 /srv/private ${shQuote(ODD)} && chmod 0744 /srv/listed`,
    "install -d -o daemon -m 0700 /srv/squashed && echo old > /srv/squashed/app.conf",
    `mkdir ${REMOTE}/real`,
    ...LINKED.map(({ name, target }) => `ln -s ${target} ${REMOTE}/${name}`),
  ]);
};

/** Every path in a closed folder fails with the error that names the folder; `then` is the end of that error. */
export const tryClosedFolders = async (world: TransferWorld, then: string) => {
  const tried: Transfer[] = [];
  for (const { path, closed } of CLOSED) {
    const refused = await world.tryPath(path);
    expectError(refused, failedText(refused.tool, path, `The Login user example-user cannot open the folder ${closed}, so it is not known if ${path} exists. ${then}`));
    expect(textOf(refused.result)).not.toMatch(/not exist|No such file/);
    tried.push(refused);
  }
  world.tried = tried;
};

Given("an `ssh_put` call to a path in a folder that the Login user cannot open", async (world: World) => {
  await startTransfers(world, {});
  makeClosedFolders(world);
  world.tryPath = (path) => put(world, "ssh_put", path, {});
});

Then("the call fails without writing, and it never says that the file or the folder does not exist", async (world: World) => {
  await tryClosedFolders(world, "ssh_put_sudo writes through sudo.");
  expectHostUnchanged(world);
});

Then("when a symlink in the path leads into the closed folder, the error names the closed folder, not the symlink", async (world: World) => {
  for (const { name } of LINKED) {
    const path = `${REMOTE}/${name}/app.conf`;
    const refused = await world.tryPath(path);
    const text = textOf(refused.result);
    const named = /cannot open the folder (.+), so it is not known if /.exec(text)?.[1];
    expect(named, text).toBe("/srv/private");
    expect(text).toContain(`${path} failed: The Login user example-user cannot open the folder ${named}, so it is not known if ${path} exists. `);
    expect(refused.result.isError, path).toBe(true);
  }
  expectHostUnchanged(world);
});

/** From now on, root on example-host-2 cannot open `/srv/squashed` through sudo, as on a network file system. */
export const squashRoot = async (world: TransferWorld) => {
  const setpriv = "/usr/bin/setpriv --bounding-set=-dac_override,-dac_read_search";
  wrapPrograms(world, world.docker, { sudo: `[ "$5" = -- ] && shift 5 && exec /usr/bin/sudo.real -S -k -p '' -- ${setpriv} "$@"` });
  const asRoot = await world.server.f.callTool("ssh_run_sudo", { host: HOST, command: "id -u; cat /srv/squashed/app.conf" });
  expect(textOf(asRoot)).toBe("0\ncat: /srv/squashed/app.conf: Permission denied\n[exit 1]");
  world.before = hostState(world.docker);
};

Then(
  /^`ssh_put_sudo` still says that the folder does not exist when root itself cannot open a folder of the path \(for example on a network file system\)$/,
  async (world: World) => {
    await squashRoot(world);
    const path = "/srv/squashed/sub/app.conf";
    const why = "The remote folder /srv/squashed/sub does not exist; ssh_put_sudo does not create folders. Create it first (mkdir -p, with ssh_run or ssh_run_sudo).";
    expectError(await put(world, "ssh_put_sudo", path, {}), failedText("ssh_put_sudo", path, why));
    expectHostUnchanged(world);
  },
);
