/**
 * Step definitions of `features/transfer.feature`: the copies of the file that a stopped upload may leave on the Host. The
 * Host is example-host-2, the Docker sshd, with the real scripts. The Login user's shell sets a TMPDIR of its own, and
 * sudo sets another one for root's script.
 */
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { textOf } from "../fixture.ts";
import { HOST } from "./connect-hosts.ts";
import { connected, type DocString, onlyOne } from "./example-hosts.ts";
import {
  eachStop,
  expectNothingLeft,
  filledIn,
  folderOf,
  type Hold,
  holdPuts,
  hook,
  PUT_TOOLS,
  type PutTool,
  remoteFile,
  REMOVAL_FAILS,
  setTmpdir,
  startTransfers,
  STEPS,
  stopPuts,
  workFolderOf,
} from "./transfer-calls.ts";
import {
  cannotTellCases,
  errorsOf,
  exit255Writes,
  optionsWithUncheckableSocket,
  signalClients,
  signalWrites,
  type UncheckableWorld,
  vanishWrites,
} from "./transfer-clients.ts";
import { type UnknownPut, type UnknownWorld, uploadFolderLeft } from "./transfer-undo-fails.ts";
import { exitsInUndo, groupOf, LIMIT } from "./transfer-undo.ts";

interface World extends UnknownWorld, UncheckableWorld {
  uploadFoldersLeft: ReadonlyArray<UnknownPut>;
}

const LOGIN_USERS_TMPDIR = `${folderOf("ssh_put")}/tmp`;
const SUDOS_TMPDIR = "/var/tmp/sst-sudo";
const SUDOERS = "/etc/sudoers.d/sst-transfer";
const SUDOS_ENVIRONMENT = "/etc/sst-transfer.env";

const setTmpdirOfSudo = async ({ context, docker, server: { f } }: World) => {
  context.onTestFinished(() => {
    docker.exec(`rm -rf ${SUDOERS} ${SUDOS_ENVIRONMENT} ${SUDOS_TMPDIR}`);
  });
  docker.exec(
    `install -d -m 1777 ${SUDOS_TMPDIR} && echo 'TMPDIR=${SUDOS_TMPDIR}' > ${SUDOS_ENVIRONMENT} && ` +
      `echo 'Defaults env_file=${SUDOS_ENVIRONMENT}' > ${SUDOERS} && chmod 0440 ${SUDOERS}`,
  );
  const result = await f.callTool("ssh_run_sudo", { host: HOST, command: 'echo "$TMPDIR"' });
  expect(textOf(result), "the TMPDIR that sudo sets").toBe(`${SUDOS_TMPDIR}\n[exit 0]`);
};

const heldAtWritten = (tool: PutTool): Hold => ({ tool, kind: "existing", at: STEPS.written, faults: [] });

const undoFails = async (world: World, tool: PutTool): Promise<ReadonlyArray<UnknownPut>> => {
  const stops = eachStop("timeout", ["existing"], STEPS.written, [exitsInUndo("")]).filter((stop) => stop.tool === tool);
  const stopped = await stopPuts(world, stops, () => undefined);
  for (const one of stopped) one.hook.release();
  await expectNothingLeft(world.docker);
  return stopped.map(({ target, contents, id, error }) => ({ tool, target, contents, id, error: String(error), reason: "exit 7" }));
};

const cannotTellWrites = async (world: World, tool: PutTool) => {
  const failed: UnknownPut[] = [];
  for (const { put: fail } of await cannotTellCases(world)) failed.push(await fail(tool));
  return failed;
};

Given(/^the error of (`id-transfer-.*`) for `(ssh_put|ssh_put_sudo)`$/, async (world: World, scenarios: string, name: string) => {
  const tool = onlyOne(PUT_TOOLS.filter((one) => one === name), name);
  const { docker } = await startTransfers(world, { ...optionsWithUncheckableSocket(world), ...LIMIT });
  setTmpdir(docker, LOGIN_USERS_TMPDIR);
  if (tool === "ssh_put_sudo") await setTmpdirOfSudo(world);
  const errors = new Map([
    ["id-transfer-signal-write", await signalWrites(world, [heldAtWritten(tool)])],
    ["id-transfer-exit-255-write", await exit255Writes(world, [tool])],
    ["id-transfer-write-cannot-tell", await cannotTellWrites(world, tool)],
    ["id-transfer-undo-fails", await undoFails(world, tool)],
  ]);
  const removal = hook(docker, REMOVAL_FAILS, "");
  const notRemoved = tool === "ssh_put_sudo" ? await signalWrites(world, [heldAtWritten(tool)]) : [];
  if (tool === "ssh_put_sudo") await removal.struck();
  const vanished = await vanishWrites(world, [heldAtWritten(tool)]);
  await connected(world.server, HOST);
  const named = [...scenarios.matchAll(/`([^`]+)`/g)].map(([, id]) => id);
  expect(named.sort()).toEqual([...errors.keys(), "id-transfer-vanished-during-write"].sort());
  world.failed = [...[...errors.values()].flat(), ...(tool === "ssh_put" ? vanished : [])];
  world.uploadFoldersLeft = tool === "ssh_put" ? [] : [...notRemoved, ...vanished];
});

Then("it ends with the copy that the script may leave on the Host, on its own line:", (world: World, text: DocString) => {
  const { failed, uploadFoldersLeft } = world;
  expect(failed.length).toBeGreaterThan(5);
  for (const { error, id, tool } of failed) expect(error.split("\n").at(-1), `${tool}: ${error}`).toBe(filledIn(String(text), { id }));
  for (const { error, id, tool } of uploadFoldersLeft) expect(error.split("\n").at(-2), `${tool}: ${error}`).toBe(filledIn(String(text), { id }));
});

Then(
  "then the sentence on the upload folder of `id-transfer-upload-folder-not-removed`, when removing that folder did not work",
  ({ uploadFoldersLeft }: World) => {
    expect(uploadFoldersLeft).toHaveLength(2);
    for (const one of uploadFoldersLeft) expect(one.error.split("\n").at(-1)).toBe(uploadFolderLeft(one));
  },
);

const expectRemovesTheCopy = async (world: World, tool: PutTool, workFolder: (id: string) => string) => {
  const { docker, server } = world;
  const held = await holdPuts(world, [heldAtWritten(tool)]);
  signalClients(world, "KILL");
  const failed = onlyOne(await errorsOf(held, ""), "uploads");
  for (const { pid } of held) docker.exec(`kill -KILL -${groupOf(docker, pid)}`);
  const folder = workFolder(failed.id);
  expect(remoteFile(docker, folder), "the folder that the script made").toMatchObject({ type: "directory", mode: "700" });
  expect(remoteFile(docker, `${folder}/data`)?.contents).toBe(failed.contents);
  const runTool = tool === "ssh_put" ? "ssh_run" : "ssh_run_sudo";
  const [, command, ...others] = failed.error.split(` Remove it with ${runTool}: `);
  expect(command).toContain(failed.id);
  expect(others).toEqual([]);
  const removed = await server.f.callTool(runTool, { host: HOST, command });
  expect(textOf(removed)).toBe("[exit 0]");
  expect(remoteFile(docker, folder), "the folder, once the command of the error ran").toBeUndefined();
};

Then(
  "the folder it names is the one the script creates: `ssh_put` runs it as the Login user, with the Login user's `TMPDIR`",
  async (world: World) => {
    await expectRemovesTheCopy(world, "ssh_put", (id) => `${LOGIN_USERS_TMPDIR}/ssh-secrets-mcp-put-${id}`);
    expect(world.docker.exec(`ls -A ${LOGIN_USERS_TMPDIR}`)).toBe("");
  },
);

Then(
  "the folder it names is the one the script creates: through sudo, root's script always uses `\\/tmp`, whatever `TMPDIR` sudo sets",
  async (world: World) => {
    await expectRemovesTheCopy(world, "ssh_put_sudo", (id) => workFolderOf({ id }));
    expect(world.docker.exec(`ls -A ${SUDOS_TMPDIR}`)).toBe("");
  },
);
