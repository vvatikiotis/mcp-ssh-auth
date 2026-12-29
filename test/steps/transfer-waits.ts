/**
 * Step definitions of `features/transfer.feature`: uploads that wait for another upload of the same remote path. The Host is
 * example-host-2, the Docker sshd, with the real scripts; example-host-5 is another Connection to it, as keyuser.
 *
 * - An upload that waits has started no command on the Host. No event shows that it waits. So a step starts it, then uploads
 *   other files with both tools from start to end, and reads which commands the Host ran meanwhile: only theirs.
 * - An upload that never started leaves the Host to the next upload of its file: only the commands of that one run.
 * - Until a scenario ends, keyuser may use sudo with the CREDENTIAL.
 * - The MCP server reports that the 120 s of a waiting upload ran out once the first upload ends. The clock that shows
 *   it is the test clock.
 */
import { basename } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Effect } from "effect";
import { Given, Then, When } from "quickpickle";
import { expect } from "vitest";
import { shQuote } from "../../src/shell.ts";
import { textOf } from "../fixture.ts";
import { HOST, takeCommands } from "./connect-hosts.ts";
import { connected, CREDENTIAL } from "./example-hosts.ts";
import {
  backedUpFiles,
  BACKUPS,
  backupsOf,
  earlierBackupText,
  expectNothingLeft,
  expectRefused,
  firstBackupPath,
  firstBackupText,
  hook,
  NEVER_ABORTED,
  OPENED,
  type PreparedPut,
  preparePut,
  put,
  PUT_TOOLS,
  type PutTool,
  putWorks,
  remoteFile,
  setClock,
  startTransfers,
  type Step,
  STEPS,
  type TransferWorld,
  uploadedText,
  worked,
  writeLocal,
} from "./transfer-calls.ts";
import { expectTotal } from "./transfer-limits.ts";
import { oldContents } from "./transfer-undo.ts";

interface Running extends Pick<PreparedPut, "target" | "before"> {
  readonly name: string;
  readonly tool: PutTool;
  readonly contents: string;
  readonly call: Promise<CallToolResult>;
  readonly held: ReturnType<typeof hook>;
}

interface Waiting {
  readonly first: Running;
  readonly tool: PutTool;
  readonly contents: string;
  readonly call: Promise<CallToolResult>;
  readonly abort: () => void;
}

interface World extends TransferWorld {
  firsts: ReadonlyArray<Running>;
  waiting: ReadonlyArray<Waiting>;
  others: ReadonlyArray<Running>;
}

const startFirst = async (world: World, tool: PutTool, at: Step): Promise<Running> => {
  const { target, before } = await preparePut(world, { tool: "ssh_put", kind: "existing" });
  const held = hook(world.docker, at, target);
  const contents = `first, with ${tool}\n`;
  const call = put(world, tool, target, contents, NEVER_ABORTED);
  call.catch(() => undefined);
  await held.struck();
  return { name: `${tool} first`, tool, target, before, contents, call, held };
};

const startSecond = (world: World, first: Running, tool: PutTool): Waiting => {
  const controller = new AbortController();
  const contents = `second, with ${tool}\n`;
  const call = put(world, tool, first.target, contents, controller.signal);
  call.catch(() => undefined);
  return { first, tool, contents, call, abort: () => controller.abort() };
};

const COMMANDS = { ssh_put: 1, ssh_put_sudo: 3 };

const expectOthersWait = async (world: World) => {
  const { docker } = world;
  takeCommands(docker);
  for (const tool of PUT_TOOLS) {
    const { target, contents } = await preparePut(world, { tool, kind: "new" });
    await putWorks(world, tool, target, contents);
    const commands = takeCommands(docker);
    expect(commands.filter((command) => command.includes(target)), `the writes of ${tool}`).toHaveLength(1);
    expect(commands, `the commands of ${tool}`).toHaveLength(COMMANDS[tool]);
  }
};

const expectHeld = ({ docker }: World, { target, before, name }: Running) => {
  expect(before?.type, name).toBe("regular file");
  expect(remoteFile(docker, target), name).toEqual(before);
};

Given("an upload of a remote path runs on a Connection", async (world: World) => {
  await startTransfers(world, {});
  const firsts: Running[] = [];
  for (const tool of [...PUT_TOOLS, ...PUT_TOOLS]) firsts.push(await startFirst(world, tool, STEPS.uploadChecked));
  world.firsts = firsts;
  for (const first of firsts) expectHeld(world, first);
});

When("`ssh_put` or `ssh_put_sudo` uploads the same remote path, as given, on that Connection", (world: World) => {
  world.waiting = world.firsts.map((first, n) => startSecond(world, first, n < PUT_TOOLS.length ? "ssh_put" : "ssh_put_sudo"));
});

Then(
  "the second upload starts on the Host only after the first has ended, so the two never both make the first backup",
  async (world: World) => {
    const { docker, firsts, waiting } = world;
    expect(waiting.map(({ first, tool }) => `${first.tool}, ${tool}`).sort()).toEqual([
      "ssh_put, ssh_put",
      "ssh_put, ssh_put_sudo",
      "ssh_put_sudo, ssh_put",
      "ssh_put_sudo, ssh_put_sudo",
    ]);
    await expectOthersWait(world);
    const atTheEnd = firsts.map(({ target }) => hook(docker, STEPS.workFolderRemoved, target));
    for (const { held } of firsts) held.release();
    for (const { struck } of atTheEnd) await struck();
    for (const { name, target, contents } of firsts) expect(remoteFile(docker, target)?.contents, name).toBe(contents);
    await expectOthersWait(world);
    for (const { release } of atTheEnd) release();

    for (const { first, tool, contents, call } of waiting) {
      const [firstText, secondText] = [textOf(await first.call), textOf(await call)];
      const backup = firstBackupPath(first);
      expect(firstText).toBe(uploadedText(world, first, firstBackupText("ssh_put", backup)));
      expect(secondText).toBe(uploadedText(world, { tool, target: first.target, contents }, earlierBackupText("ssh_put", backup)));
      expect(remoteFile(docker, first.target)).toEqual({ ...first.before, contents });
      expect(PUT_TOOLS.map((one) => backupsOf(docker, one, first.target))).toEqual(PUT_TOOLS.map((one) => (one === first.tool ? [OPENED] : [])));
      expect(remoteFile(docker, backup)?.contents).toBe(oldContents(first));
    }
    expect(backedUpFiles(docker, Object.values(BACKUPS))).toHaveLength(firsts.length);
    await expectNothingLeft(docker);
  },
);

const OTHER_HOST = "example-host-5";

const letKeyuserUseSudo = ({ context, docker }: World) => {
  context.onTestFinished(() => {
    docker.exec("usermod -p '*' -G '' keyuser; rm.real -rf /home/keyuser/.ssh-secrets-mcp-backups");
  });
  docker.exec(`echo ${shQuote(`keyuser:${CREDENTIAL}`)} | chpasswd && usermod -a -G sudo keyuser`);
};

interface Other extends Pick<PreparedPut, "target" | "before"> {
  readonly name: string;
  readonly host: string;
  readonly remote: string;
}

const startOther = async (world: World, tool: PutTool, { name, host, target, before, remote }: Other): Promise<Running> => {
  const { f } = world.server;
  const contents = `${name}, with ${tool}\n`;
  const local = `${basename(target)}-${tool}-${host}`;
  await writeLocal(`${f.workDir}/${local}`, contents);
  const held = hook(world.docker, STEPS.uploadChecked, remote);
  const call = f.callTool(tool, { host, local_path: local, remote_path: remote });
  call.catch(() => undefined);
  await held.struck();
  return { name: `${tool}, ${name}`, tool, target, before, contents, call, held };
};

When("an upload of another path, or an upload on another Connection, starts", async (world: World) => {
  const { docker, server, firsts } = world;
  letKeyuserUseSudo(world);
  await setClock(world, "2026-03-05T09:30:05.123Z");
  await connected(server, OTHER_HOST);
  const others: Running[] = [];
  for (const [n, first] of firsts.entries()) {
    const tool = n < PUT_TOOLS.length ? "ssh_put" : "ssh_put_sudo";
    const { target, before } = first;
    docker.exec(`chmod 0660 ${target}`);
    const another = await preparePut(world, { tool, kind: "existing" });
    others.push(
      await startOther(world, tool, { ...another, name: "another path", host: HOST, remote: another.target }),
      await startOther(world, tool, { target, before, name: "the same path, given in another way", host: HOST, remote: target.replace("/srv/", "/srv//") }),
      await startOther(world, tool, { target, before, name: "another Connection", host: OTHER_HOST, remote: target }),
    );
  }
  world.others = others;
});

Then("it does not wait", async (world: World) => {
  const { docker, firsts, others } = world;
  expect(others).toHaveLength(3 * firsts.length);
  for (const { target, before } of firsts) expect(remoteFile(docker, target)?.contents, "the first upload still runs").toBe(before?.contents);
  for (const { name, target, contents, call, held } of [...firsts, ...others]) {
    held.release();
    worked(await call, name);
    expect(remoteFile(docker, target)?.contents, name).toBe(contents);
  }
  await expectNothingLeft(docker);
});

Given("an upload waits for another upload of the same remote path, as in `id-transfer-same-path-waits`", async (world: World) => {
  await startTransfers(world, {});
  const waiting: Waiting[] = [];
  for (const tool of PUT_TOOLS) waiting.push(startSecond(world, await startFirst(world, tool, STEPS.written), tool));
  world.waiting = waiting;
  await expectOthersWait(world);
});

const endFirst = async ({ docker }: World, { name, target, contents, call, held }: Running) => {
  held.release();
  worked(await call, name);
  expect(remoteFile(docker, target)?.contents, name).toBe(contents);
};

const expectNeverStarted = async (world: World, { first, tool }: Waiting) => {
  const { docker, server } = world;
  takeCommands(docker);
  const third = { tool, target: first.target, contents: "third\n" };
  const text = await putWorks(world, tool, third.target, third.contents);
  expect(takeCommands(docker), `the commands of the next upload with ${tool}`).toHaveLength(COMMANDS[tool]);
  expect(text).toBe(uploadedText(world, third, earlierBackupText("ssh_put", firstBackupPath(first))));
  expect(server.f.warnings).toEqual([]);
};

Then("it can be aborted", async (world: World) => {
  for (const { call, abort } of world.waiting) {
    abort();
    await expect(call).rejects.toThrow();
  }
  await expectOthersWait(world);
  for (const one of world.waiting) {
    await endFirst(world, one.first);
    await expectNeverStarted(world, one);
  }
  await expectNothingLeft(world.docker);
});

Then("its 120 s count from the start of the call, the wait included \\(see `id-transfer-timeout`\\)", async (world: World) => {
  for (const tool of PUT_TOOLS) await expectTotal(world, tool, undefined, 70);
});

Given("the 120 s run out while it waits", ({ clock }: World) => Effect.runPromise(clock.adjust(120_000)));

Then(/^it fails without starting: "ssh_put (to <host>:<remote path> timed out after 120 s waiting [^"]+)"$/, async (world: World, text: string) => {
  expect(world.waiting.map(({ tool }) => tool)).toEqual(PUT_TOOLS);
  for (const one of world.waiting) {
    await endFirst(world, one.first);
    const expected = text.replaceAll("<remote path>", one.first.target).replace("<host>", HOST);
    expectRefused(await one.call, one.tool, `${one.tool} ${expected}`);
    expect(remoteFile(world.docker, one.first.target)?.contents).toBe(one.first.contents);
    await expectNeverStarted(world, one);
  }
  await expectNothingLeft(world.docker);
});
