/**
 * Step definitions of `features/transfer.feature`: the rules on files and paths. The Host is example-host-2, the Docker sshd,
 * with the real scripts.
 *
 * The checks of a local path come before the check of the Connection. So on an MCP server without a Connection, whose working
 * directory holds the home folder and every other place, a path that may be used gives the error of `id-tools-no-connection`.
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema, ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Effect } from "effect";
import { Given, Then, When } from "quickpickle";
import { expect } from "vitest";
import { type Fixture, onLocal, textOf } from "../fixture.ts";
import { MAIN, onMachine } from "../main-process.ts";
import { HOST, takeCommands } from "./connect-hosts.ts";
import { accountOf } from "./control-sockets.ts";
import { CREDENTIAL, exists, type ProgramsWorld, startServer, type Tried } from "./example-hosts.ts";
import { localSshd } from "./servers.ts";
import { notOpen } from "./tool-calls.ts";
import {
  expectEachWorks,
  expectRefused,
  folderOf,
  isPut,
  PUT_TOOLS,
  readLocal,
  remoteFile,
  startTransfers,
  TOOLS,
  transfer,
  type TransferWorld,
  worked,
  writeLocal,
} from "./transfer-calls.ts";
import { startTransfers as startFileTransfers, type TransferWorld as FilesWorld } from "./transfer-files.ts";

interface World extends TransferWorld {
  directoryErrors: ReadonlyArray<string>;
  linkErrors: ReadonlyArray<string>;
  refused: ReadonlyArray<Tried>;
}

const TAR_HINT = "File transfers copy single files only: pack a folder into an archive with ssh_run and tar";

Given(/^a file transfer(?:, in either direction)?$/, async (world: World & FilesWorld) => {
  if (world.info.tags.includes("@id-transfer-no-contents")) await startFileTransfers(world, {});
  else await startTransfers(world, {});
});

Then("it transfers a single regular file only", async (world: World) => {
  await expectEachWorks(world, (tool) => `works-${tool}`);
});

const NOT_REGULAR = "is not a regular file (a FIFO, device or socket).";

const REMOTE_OBJECTS = [
  { name: "directory", make: "mkdir directory && echo inside > directory/file", text: (path: string) => `${path} is a directory. ${TAR_HINT}` },
  {
    name: "symlink",
    make: "echo real > real && ln -s real symlink",
    text: (path: string) => `REFUSED: ${path} is a symlink to ${dirname(path)}/real. Give the real path.`,
  },
  { name: "fifo", make: "mkfifo fifo", text: (path: string) => `REFUSED: ${path} ${NOT_REGULAR}` },
  { name: "character-device", make: "mknod character-device c 1 3", text: (path: string) => `REFUSED: ${path} ${NOT_REGULAR}` },
  { name: "block-device", make: "mknod block-device b 7 0", text: (path: string) => `REFUSED: ${path} ${NOT_REGULAR}` },
];

const refuseRemoteObjects = async (world: World) => {
  const { docker, server } = world;
  const { f } = server;
  await writeLocal(join(f.workDir, "local"), "local\n");
  const errors: string[] = [];
  for (const { name, make, text } of REMOTE_OBJECTS) {
    for (const folder of [folderOf("ssh_put"), folderOf("ssh_put_sudo")]) docker.exec(`cd ${folder} && ${make}`);
    for (const tool of TOOLS) {
      const path = `${folderOf(tool)}/${name}`;
      const before = remoteFile(docker, path);
      const result = await transfer(f, tool, "local", path);
      const said = name !== "directory" ? text(path) : `${text(path)}${isPut(tool) ? "." : ", then ssh_get the archive."}`;
      expectRefused(
        result,
        `${tool}, a remote ${name}`,
        `${tool} ${isPut(tool) ? "to" : "from"} ${HOST}:${path} failed: ${said}${isPut(tool) ? "" : " The local file was not changed."}`,
      );
      if (name === "directory") errors.push(textOf(result));
      expect(before, name).toBeDefined();
      expect(remoteFile(docker, path), name).toEqual(before);
    }
  }
  expect(await readLocal(join(f.workDir, "local"))).toBe("local\n");
  return errors;
};

const refuseLocalObjects = async (world: World) => {
  const { docker, server } = world;
  const { f } = server;
  const path = (name: string) => join(f.workDir, name);
  await writeLocal(path("directory/file"), "inside");
  await writeLocal(path("real"), "real");
  await onLocal((fs) => Effect.andThen(fs.symlink("real", path("symlink")), fs.symlink("directory", path("symlink-to-directory"))));
  expect(spawnSync("mkfifo", [path("fifo")]).status).toBe(0);
  const symlink = (name: string) => `REFUSED: ${path(name)} is a symlink; file transfers do not follow it. Give the real path.`;
  const cases = [
    { name: "directory", text: `${path("directory")} is a directory. ${TAR_HINT}.` },
    { name: "symlink", text: symlink("symlink") },
    { name: "symlink-to-directory", text: symlink("symlink-to-directory") },
    { name: "fifo", text: `REFUSED: ${path("fifo")} ${NOT_REGULAR}` },
  ];
  docker.exec(`for folder in ${folderOf("ssh_get")} ${folderOf("ssh_get_sudo")}; do echo remote > $folder/remote; done`);
  const errors: string[] = [];
  const list = () => onLocal((fs) => fs.readDirectory(f.workDir));
  const before = await list();
  for (const tool of TOOLS) {
    const remote = `${folderOf(tool)}/${isPut(tool) ? "uploaded" : "remote"}`;
    for (const { name, text } of cases) {
      const result = await transfer(f, tool, name, remote);
      expectRefused(result, `${tool}, a local ${name}`, text);
      if (name === "directory") errors.push(textOf(result));
    }
    if (isPut(tool)) expect(remoteFile(docker, remote), tool).toBeUndefined();
  }
  expect(await list()).toEqual(before);
  expect(await readLocal(path("real"))).toBe("real");
  return errors;
};

Then("directories, symlinks, FIFOs and devices are refused", async (world: World) => {
  world.directoryErrors = [...(await refuseRemoteObjects(world)), ...(await refuseLocalObjects(world))];
  const { f } = await startServer(world, "", { workDir: () => "/dev" });
  for (const tool of TOOLS) {
    expectRefused(await transfer(f, tool, "null", "/srv/remote"), `${tool}, a local device`, `REFUSED: /dev/null ${NOT_REGULAR}`);
  }
});

Then("the error for a directory suggests `ssh_run` with `tar`", ({ directoryErrors }: World) => {
  expect(directoryErrors).toHaveLength(2 * TOOLS.length);
  for (const error of directoryErrors) expect(error).toContain("pack a folder into an archive with ssh_run and tar");
});

Given("the local file of `ssh_put` or `ssh_put_sudo` has more than one hard link", async (world: World) => {
  const { f } = await startTransfers(world, {});
  await writeLocal(join(f.home, ".ssh", "id_ed25519"), "private key\n");
  await writeLocal(join(f.workDir, "three"), "three names\n");
  await onLocal((fs) =>
    Effect.gen(function* () {
      yield* fs.link(join(f.home, ".ssh", "id_ed25519"), join(f.workDir, "notes.txt"));
      yield* fs.link(join(f.workDir, "three"), join(f.workDir, "second"));
      yield* fs.link(join(f.workDir, "three"), join(f.workDir, "third"));
    }),
  );
});

Then("the call fails without uploading", async (world: World) => {
  const { docker, server, watch } = world;
  const { f } = server;
  const before = watch.count();
  const errors: string[] = [];
  for (const tool of PUT_TOOLS) {
    for (const { name, links } of [{ name: "notes.txt", links: 2 }, { name: "three", links: 3 }]) {
      const result = await transfer(f, tool, name, `${folderOf(tool)}/${name}`);
      expectRefused(
        result,
        `${tool}, ${name}`,
        `REFUSED: ${join(f.workDir, name)} has ${links} hard links; one of them may be inside a folder that file transfers never touch. Copy it to a new file first if you mean to upload it.`,
      );
      expect(remoteFile(docker, `${folderOf(tool)}/${name}`)).toBeUndefined();
      errors.push(textOf(result));
    }
  }
  expect(watch.count(), "programs started").toBe(before);
  expect(takeCommands(docker), "commands on the Host").toEqual([]);
  world.linkErrors = errors;
});

Then("the error suggests copying it to a new file first", async ({ docker, server: { f }, linkErrors }: World) => {
  expect(linkErrors).toHaveLength(2 * PUT_TOOLS.length);
  for (const error of linkErrors) expect(error).toMatch(/ Copy it to a new file first if you mean to upload it\.$/);
  await onLocal((fs) => fs.copyFile(join(f.workDir, "three"), join(f.workDir, "copy")));
  for (const tool of PUT_TOOLS) {
    worked(await transfer(f, tool, "copy", `${folderOf(tool)}/copy`), `${tool}, the copy`);
    expect(remoteFile(docker, `${folderOf(tool)}/copy`)?.contents, tool).toBe("three names\n");
  }
});

Then("its remote path must be absolute", async (world: World) => {
  const { docker, server, watch } = world;
  await writeLocal(join(server.f.workDir, "local"), "local\n");
  const before = watch.count();
  for (const tool of TOOLS) {
    for (const path of ["etc/app.conf", "app.conf", "./app.conf", "../app.conf", "~/app.conf", ""]) {
      expectRefused(await transfer(server.f, tool, "local", path), `${tool}, ${path}`, `The remote path '${path}' must be absolute.`);
    }
  }
  expect(watch.count(), "programs started").toBe(before);
  expect(takeCommands(docker), "commands on the Host").toEqual([]);
  expect(await readLocal(join(server.f.workDir, "local"))).toBe("local\n");
  await expectEachWorks(world, (tool) => `works-${tool}`);
});

const NOT_PLAIN = [
  "/../../../tmp/cfg",
  "/srv/../etc/app.conf",
  "/srv/..",
  "/srv/a\nb",
  "/srv/a\u0000b",
  "/srv/a\tb",
  "/srv/a\u007fb",
  "/srv/a\u009bb",
];

When("its remote path has a `..` part, or a control character such as a newline", async (world: World) => {
  const { docker, server, watch } = world;
  await writeLocal(join(server.f.workDir, "local"), "local\n");
  const before = watch.count();
  const refused: Tried[] = [];
  for (const tool of TOOLS) {
    for (const path of NOT_PLAIN) refused.push({ name: `${tool}, ${JSON.stringify(path)}`, result: await transfer(server.f, tool, "local", path) });
  }
  world.refused = refused;
  expect(watch.count(), "programs started").toBe(before);
  expect(takeCommands(docker), "commands on the Host").toEqual([]);
});

Then(/^the call fails before anything runs on the Host, with "(The remote path must not have [^"]+)"$/, async (world: World, text: string) => {
  const { docker, refused, server } = world;
  expect(refused).toHaveLength(TOOLS.length * NOT_PLAIN.length);
  for (const { name, result } of refused) expectRefused(result, name, text);
  expect(await readLocal(join(server.f.workDir, "local"))).toBe("local\n");
  for (const tool of PUT_TOOLS) {
    const target = `${folderOf(tool)}/..a..b...conf`;
    worked(await transfer(server.f, tool, "local", target), `${tool}, dots in a name`);
    expect(remoteFile(docker, target)?.contents, tool).toBe("local\n");
  }
});

/** An MCP server without a Connection, whose working directory holds every folder that file transfers never touch, but for the two of Homebrew. */
export const startAroundEveryPlace = (world: ProgramsWorld) =>
  startServer(world, "", {
    workDir: (dir) => dir,
    beforeStart: ({ controlDir, configDir }) =>
      onLocal((fs) =>
        Effect.gen(function* () {
          const [pass, gpg] = [join(dirname(controlDir), "pass-bin", "pass"), join(dirname(controlDir), "gpg-bin", "gpg")];
          for (const program of [pass, gpg]) {
            yield* fs.makeDirectory(dirname(program));
            yield* fs.writeFileString(program, `#!/bin/sh\necho '${CREDENTIAL}'\n`, { mode: 0o755 });
          }
          yield* fs.writeFileString(join(configDir, "config.yaml"), `pass_path: ${pass}\ngpg_path: ${gpg}\n`, { flag: "a" });
        }),
      ),
  });

/** No tool transfers to or from any of these paths, which lead to `file`. */
export const expectEachPathRefused = async (f: Fixture, cases: ReadonlyArray<{ readonly path: string; readonly file: string; readonly text: string }>) => {
  expect(cases.length).toBeGreaterThan(0);
  for (const { path, file, text } of cases) {
    if (!(await exists(file))) await writeLocal(file, "kept");
    const before = await readLocal(file);
    const folder = await onLocal((fs) => fs.readDirectory(dirname(file)));
    for (const tool of TOOLS) {
      expectRefused(await transfer(f, tool, path, "/srv/remote"), `${tool}, ${path}`, `REFUSED: local path '${path}': ${text}.`);
    }
    expect(await readLocal(file), path).toBe(before);
    expect(await onLocal((fs) => fs.readDirectory(dirname(file))), path).toEqual(folder);
  }
};

const startIn = async (world: World, cwd: string, root: string) => {
  const { machine, folder } = await accountOf(world);
  world.context.onTestFinished(() => {
    spawnSync("pkill", ["-f", "--", `${folder}/`]);
  });
  const client = new Client({ name: "test", version: "0" }, { capabilities: { roots: { listChanged: true } } });
  let asked = 0;
  client.setRequestHandler(ListRootsRequestSchema, () => {
    asked += 1;
    return { roots: [{ uri: `file://${root}`, name: "root" }] };
  });
  world.context.onTestFinished(() => client.close());
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [...onMachine(machine), MAIN], env: { HOME: machine.accountHome }, cwd, stderr: "ignore" }),
  );
  await client.sendRootsListChanged();
  const call = async (name: string, args: Record<string, unknown>) =>
    CallToolResultSchema.parse(await client.callTool({ name, arguments: { host: "example-host-4", ...args } }));
  return { call, asked: () => asked };
};

const expectWorkingDirectoryOfTheProcess = async (world: World, dir: string) => {
  const [cwd, root] = [join(dir, "started-in"), join(dir, "root")];
  await writeLocal(join(cwd, "remote"), "remote\n");
  await writeLocal(join(root, "file"), "in the root\n");
  const { call, asked } = await startIn(world, cwd, root);
  worked(await call("ssh_connect", { address: (await localSshd()).address }), "ssh_connect");
  worked(await call("ssh_get", { remote_path: join(cwd, "remote"), local_path: "got" }), "ssh_get");
  expect(await readLocal(join(cwd, "got"))).toBe("remote\n");
  for (const tool of TOOLS) {
    const inTheRoot = await call(tool, { remote_path: join(cwd, "remote"), local_path: join(root, "file") });
    const text = `it resolves to ${join(root, "file")}, outside the working directory ${cwd}`;
    expectRefused(inTheRoot, `${tool}, in the MCP root`, `REFUSED: local path '${join(root, "file")}': ${text}.`);
  }
  expect(await readLocal(join(root, "file"))).toBe("in the root\n");
  expect(asked(), "requests for the MCP roots").toBe(0);
};

Then(
  /^its local path must resolve \(symlinks followed\) inside the working directory: the folder the harness started the MCP server in \(MCP roots are not used\)$/,
  async (world: World) => {
    const { f } = world.server;
    const inside = (name: string) => join(f.workDir, name);
    const outside = (path: string) => `it resolves to ${path}, outside the working directory ${f.workDir}`;
    await writeLocal(inside("folder/file"), "inside");
    await writeLocal(join(f.dir, "elsewhere", "file"), "elsewhere");
    await writeLocal(join(`${f.workDir}-too`, "file"), "a name that starts as the working directory's");
    await onLocal((fs) => Effect.andThen(fs.symlink("folder", inside("linked")), fs.symlink(join(f.dir, "elsewhere"), inside("leaves"))));
    for (const { name, result } of await expectEachWorks(world, (tool) => `linked/works-${tool}`)) {
      expect(textOf(result), name).toContain(` ${inside(`folder/works-${name}`)}`);
    }
    const elsewhere = join(f.dir, "elsewhere", "file");
    await expectEachPathRefused(f, [
      ...["../elsewhere/file", "folder/../../elsewhere/file", elsewhere, "leaves/file"].map((path) => ({ path, file: elsewhere, text: outside(elsewhere) })),
      { path: `../work-too/file`, file: `${f.workDir}-too/file`, text: outside(`${f.workDir}-too/file`) },
    ]);
    await expectWorkingDirectoryOfTheProcess(world, f.dir);
  },
);

/** Why a transfer refuses `file`, in `folder`. */
export const neverTouch = (file: string, folder: string) => `${file} is inside ${folder}, which file transfers never touch`;

/** The MCP server's file transfer tools refuse a path in `/opt/homebrew` and `/usr/local`, in a folder that does not exist there. */
export const expectHomebrewFoldersRefused = async (world: ProgramsWorld) => {
  for (const [workDir, folder] of [["/opt", "/opt/homebrew"], ["/usr", "/usr/local"]] as const) {
    const { f: around } = await startServer(world, "", { workDir: () => workDir });
    const file = `${folder}/sst-no-such-folder/file`;
    for (const tool of TOOLS) {
      for (const path of [file, file.slice(workDir.length + 1)]) {
        expectRefused(await transfer(around, tool, path, "/srv/remote"), `${tool}, ${path}`, `REFUSED: local path '${path}': ${neverTouch(file, folder)}.`);
      }
    }
  }
};

/** No rule refuses `path`: without a Connection, each tool only says so. */
export const expectMayBeUsed = async (f: Fixture, path: string) => {
  await writeLocal(join(f.workDir, path), "allowed");
  for (const tool of TOOLS) expectRefused(await transfer(f, tool, path, "/srv/remote"), `${tool}, ${path}`, notOpen(HOST));
};

/** The folders that file transfers never touch, on a server of `startAroundEveryPlace`: all but the two of Homebrew. */
export const placesIn = (f: Fixture) => [
  ...[".ssh", ".gnupg", ".config/ssh-secrets-mcp"].map((name) => join(f.home, name)),
  f.passStore,
  f.controlDir,
  dirname(f.configFile),
  join(f.dir, "pass-bin"),
  join(f.dir, "gpg-bin"),
];

Then(
  /^never inside the `pass` store, `~\/\.ssh`, `~\/\.gnupg`, the control socket folder, `~\/\.config\/ssh-secrets-mcp\/`, `\/opt\/homebrew`, `\/usr\/local`, or the folders of `pass_path` and `gpg_path` if set$/,
  async (world: World) => {
    const { f } = await startAroundEveryPlace(world);
    await expectMayBeUsed(f, "home/project/file");
    for (const [n, folder] of placesIn(f).entries()) {
      await onLocal((fs) => fs.symlink(folder, join(f.dir, `link-${n}`)));
      const paths = [`${folder.slice(f.dir.length + 1)}/file`, `${folder.slice(f.dir.length + 1)}/deeper/file`, join(folder, "file")];
      const direct = paths.map((path) => ({ path, file: join(folder, path.includes("/deeper/") ? "deeper/file" : "file") }));
      const linked = { path: `link-${n}/file`, file: join(folder, "file") };
      await expectEachPathRefused(f, [...direct, linked].map((one) => ({ ...one, text: neverTouch(one.file, folder) })));
    }
    const otherCase = neverTouch(join(f.home, ".SSH", "file"), join(f.home, ".ssh"));
    await expectEachPathRefused(f, [{ path: "home/.SSH/file", file: join(f.home, ".ssh", "file"), text: otherCase }]);

    await onLocal((fs) => Effect.andThen(fs.rename(join(f.home, ".ssh"), join(f.dir, "dotfiles-ssh")), fs.symlink("../dotfiles-ssh", join(f.home, ".ssh"))));
    const behindSymlink = { path: "dotfiles-ssh/file", file: join(f.dir, "dotfiles-ssh", "file") };
    await expectEachPathRefused(f, [{ ...behindSymlink, text: neverTouch(behindSymlink.file, join(f.home, ".ssh")) }]);

    await expectHomebrewFoldersRefused(world);
  },
);

Then(
  /^its local path never contains a `\.claude` or `\.pi` folder, never names a file called `\.mcp\.json`, and is never `~\/\.claude\.json`$/,
  async (world: World) => {
    const { f } = await startAroundEveryPlace(world);
    const file = (path: string) => join(f.dir, path);
    const inFolder = (path: string, folder: string) =>
      `${file(path)} goes through a ${folder} folder; a file there could change the harness's approvals or add an MCP server`;
    const mcpJson = (path: string) => `${file(path)} is a .mcp.json file; it could add an MCP server to the harness`;
    const claudeJson = (path: string) => `${file(path)} is ~/.claude.json; it could change the harness's approvals or add an MCP server`;
    for (const path of ["project/claude/file", "project/.claude.md", "project/mcp.json", "project/.claude.json"]) await expectMayBeUsed(f, path);
    const same = (path: string, text: string) => ({ path, file: file(path), text });
    await expectEachPathRefused(f, [
      ...[".claude", ".pi", ".Claude", ".PI"].flatMap((folder) =>
        [`${folder}/settings.json`, `project/${folder}/deeper/settings.json`, `home/${folder}/settings.json`].map((path) => same(path, inFolder(path, folder))),
      ),
      ...[".mcp.json", "project/.mcp.json", "home/.mcp.json"].map((path) => same(path, mcpJson(path))),
      same("project/deeper/.MCP.json", mcpJson("project/deeper/.MCP.json")),
      same("home/.claude.json", claudeJson("home/.claude.json")),
    ]);
    await onLocal((fs) =>
      Effect.gen(function* () {
        yield* fs.symlink(file("project/.claude"), file("innocent"));
        yield* fs.symlink(file("project/.pi/deeper"), file("harmless"));
        yield* fs.symlink(f.home, file("my-home"));
      }),
    );
    const reached = "project/.pi/deeper/settings.json";
    await expectEachPathRefused(f, [
      { path: "innocent/deeper/settings.json", file: file("project/.claude/deeper/settings.json"), text: inFolder("project/.claude/deeper/settings.json", ".claude") },
      { path: "harmless/settings.json", file: file(reached), text: inFolder(reached, ".pi") },
      { path: "my-home/.claude.json", file: file("home/.claude.json"), text: claudeJson("home/.claude.json") },
      { path: "home/.CLAUDE.json", file: file("home/.claude.json"), text: claudeJson("home/.CLAUDE.json") },
    ]);
  },
);
