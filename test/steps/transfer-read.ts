/**
 * Step definitions of `features/transfer.feature`: the two steps of `ssh_put_sudo`, the folder that the upload step names,
 * and how the write step reads the upload. The Host is example-host-2, the Docker sshd, with the real scripts.
 *
 * - PRINTS_LAST: a program that the Login user's ~/.bashrc starts in the background prints its line once the upload script
 *   ended, so that line comes after the script's own.
 * - SWAPS: the Login user's ~/.bashrc changes the uploaded `data` just before the write step runs.
 * - `dd` is a wrapper on this Host, so `dd` names itself DD in its own line.
 */
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import type { DockerSshd } from "../docker-sshd.ts";
import { textOf } from "../fixture.ts";
import { HOST, takeCommands } from "./connect-hosts.ts";
import type { DocString } from "./example-hosts.ts";
import { wrapPrograms } from "./sudo.ts";
import { loginsSeen } from "./tool-calls.ts";
import { socketIn } from "./tools-control-socket.ts";
import {
  APP_CONF,
  expectNothingLeft,
  filledIn,
  folderOf,
  HOLD,
  hook,
  isWriteOf,
  NEVER_ABORTED,
  type PreparedPut,
  preparePut,
  put,
  type PutTool,
  type RemoteFile,
  remoteFile,
  REMOVAL_FAILS,
  setTmpdir,
  startTransfers,
  type Step,
  step,
  STEPS,
  type TransferWorld,
  worked,
  workFolderOf,
} from "./transfer-calls.ts";
import { isUploadStep } from "./transfer-limits.ts";
import { uploadFolderLeft } from "./transfer-undo-fails.ts";
import { failsToWrite, LIMIT, written } from "./transfer-undo.ts";
import { putFailed } from "./transfer-write.ts";

interface Upload extends PreparedPut {
  readonly id: string;
  readonly text: string;
  readonly after: RemoteFile | undefined;
}

/** The world of a scenario on how the write step reads the upload. */
export interface ReadWorld extends TransferWorld {
  uploads: ReadonlyArray<Upload>;
}

interface World extends ReadWorld {
  unread: ReadonlyArray<Unread & { readonly upload: Upload }>;
}

const TOOL: PutTool = "ssh_put_sudo";

const uploadIdOf = ({ watch }: TransferWorld) => {
  const command = String(watch.started.filter(({ args }) => isUploadStep(args)).at(-1)?.args.at(-1));
  const id = /ssh-secrets-mcp-up-([0-9a-f]{16})/.exec(command)?.[1];
  if (id === undefined) throw new Error("no upload step ran");
  return id;
};

const uploadWith = async (world: TransferWorld, faults: ReadonlyArray<Step>): Promise<Upload> => {
  const { docker } = world;
  const prepared = await preparePut(world, { tool: TOOL, kind: "existing" });
  const hooks = faults.map((fault) => hook(docker, fault, prepared.target));
  const result = await put(world, TOOL, prepared.target, prepared.contents, NEVER_ABORTED);
  for (const one of hooks) await one.struck();
  return { ...prepared, id: uploadIdOf(world), text: textOf(result), after: remoteFile(docker, prepared.target) };
};

const expectFails = (upload: Upload, why: string, name: string) => {
  expect(upload.text, name).toBe(putFailed(upload, why));
  expect(upload.before, name).toBeDefined();
  expect(upload.after, name).toEqual(upload.before);
};

const expectWorks = (upload: Upload, name: string) => {
  expect(upload.text, name).toMatch(/^Uploaded /);
  expect(upload.after, name).toEqual(written(upload));
};

const uploadHeld = step(() => "sha256sum *<*/ssh-secrets-mcp-up-*/data *", HOLD);

const removalOf = (id: string) => `example-user: exec /bin/sh -c 'rm -rf -- "\${TMPDIR:-/tmp}"/ssh-secrets-mcp-up-${id}'`;

const OWN_TMPDIR = `${folderOf("ssh_put")}/tmp`;

Then(
  /^first, as the Login user, it uploads the file to a private temporary folder on the Host, `("\$\{TMPDIR:-\/tmp\}"\/ssh-secrets-mcp-up-<id>)`$/,
  async (world: World, folder: string) => {
    const { docker } = world;
    for (const tmpdir of ["/tmp", OWN_TMPDIR]) {
      if (tmpdir !== "/tmp") setTmpdir(docker, tmpdir);
      const prepared = await preparePut(world, { tool: TOOL, kind: "existing" });
      takeCommands(docker);
      const uploading = hook(docker, uploadHeld, prepared.target);
      const writing = hook(docker, STEPS.written, prepared.target);
      const call = put(world, TOOL, prepared.target, prepared.contents, NEVER_ABORTED);
      call.catch(() => undefined);
      await uploading.struck();
      const id = uploadIdOf(world);
      const path = folder.replace('"${TMPDIR:-/tmp}"', () => tmpdir).replace("<id>", id);
      const onlyItsOwner = { type: "directory", owner: "example-user:example-user", mode: "700" };
      expect(remoteFile(docker, path), path).toMatchObject(onlyItsOwner);
      expect(remoteFile(docker, `${path}/data`)).toMatchObject({ owner: "example-user:example-user", contents: prepared.contents });
      const [command, ...others] = takeCommands(docker);
      expect(command).toMatch(/^example-user: exec \/bin\/sh -c 'u=/);
      expect(command).toContain(`u=${folder.replace("<id>", id)}; `);
      expect(command).not.toContain("sudo");
      expect(others).toEqual([]);
      expect(remoteFile(docker, prepared.target)).toEqual(prepared.before);
      uploading.release();
      await writing.struck();
      expect(remoteFile(docker, `${path}/data`)?.contents, "during the write step").toBe(prepared.contents);
      writing.release();
      worked(await call, tmpdir);
      expect(remoteFile(docker, path), "after both steps").toBeUndefined();
      expect(takeCommands(docker), tmpdir).toHaveLength(2);
    }
  },
);

Then("then, through sudo, it writes the file to the remote path", async (world: World) => {
  const { docker } = world;
  takeCommands(docker);
  const { target, contents, before } = await preparePut(world, { tool: TOOL, kind: "existing" });
  const writing = hook(docker, STEPS.writing, target);
  const call = put(world, TOOL, target, contents, NEVER_ABORTED);
  call.catch(() => undefined);
  const pid = Number.parseInt(await writing.struck(), 10);
  expect(docker.exec(`ps -o user= -p ${pid}`).trim()).toBe("root");
  writing.release();
  worked(await call, target);
  const after = remoteFile(docker, target);
  expect(after).toEqual(written({ tool: TOOL, before, after, contents }));
  const [, write, ...rest] = takeCommands(docker);
  expect(write).toMatch(/^example-user: exec \/bin\/sh -c '\/usr\/bin\/env -i PATH=\/usr\/bin:\/bin \/usr\/bin\/sudo -S -k -p /);
  expect(write).toContain(target);
  expect(rest).toEqual([removalOf(uploadIdOf(world))]);
});

const abortAt = async (world: World, at: Step) => {
  const { docker } = world;
  const { target, contents, before } = await preparePut(world, { tool: TOOL, kind: "existing" });
  const held = hook(docker, at, target);
  const controller = new AbortController();
  const call = put(world, TOOL, target, contents, controller.signal);
  call.catch(() => undefined);
  await held.struck();
  controller.abort();
  await expect(call).rejects.toThrow();
  const removal = removalOf(uploadIdOf(world));
  let commands: ReadonlyArray<string> = [];
  await expect.poll(() => (commands = [...commands, ...takeCommands(docker)]).at(-1), { timeout: 15_000 }).toBe(removal);
  await expect.poll(() => remoteFile(docker, `/tmp/ssh-secrets-mcp-up-${uploadIdOf(world)}`), { timeout: 10_000 }).toBeUndefined();
  held.release();
  await expectNothingLeft(docker);
  expect(remoteFile(docker, target)).toEqual(before);
};

Then(
  "after both steps, also when the call failed or was aborted, it removes that folder as the Login user, through the same Connection",
  async (world: World) => {
    const { docker, watch, server } = world;
    setTmpdir(docker, "/tmp");
    takeCommands(docker);
    const [logins, started] = [loginsSeen(docker), watch.started.length];
    for (const fault of [failsToWrite, step(uploadHeld.pattern, "struck; exit 1")]) {
      const failed = await uploadWith(world, [fault]);
      expect(failed.text).toContain(" failed: ");
      expect(takeCommands(docker).at(-1), failed.text).toBe(removalOf(failed.id));
      await expectNothingLeft(docker);
    }
    for (const at of [uploadHeld, STEPS.written]) await abortAt(world, at);
    const clients = watch.started.slice(started).filter(({ args }) => args.includes("-T"));
    expect(clients.length).toBeGreaterThan(8);
    expect(new Set(clients.map(({ args }) => socketIn(args))).size, "control sockets").toBe(1);
    expect(loginsSeen(docker), "logins").toBe(logins);
    expect(server.f.warnings).toEqual([]);
  },
);

const IN_UPLOAD_STEP = "shell *upload $u*";

const printsLast = (line: string) =>
  step(
    () => IN_UPLOAD_STEP,
    `id=\${BASH_EXECUTION_STRING#*ssh-secrets-mcp-up-}; id=\${id%%[!0-9a-f]*}; struck; (while kill -0 $$ 2>/dev/null; do sleep 0.02; done; echo "${line}") &`,
  );

const OTHER_FOLDERS = ["/etc", "/", "/tmp/ssh-secrets-mcp-up-0000000000000000", "/tmp/ssh-secrets-mcp-up-${id}x", "/tmp/ssh-secrets-mcp-up-$id/data"];

Given(
  "the folder named by the last line `upload <folder>` of the upload step is not `ssh-secrets-mcp-up-<id>`, the name of the call's own folder",
  async (world: World) => {
    const uploads: Upload[] = [];
    for (const folder of OTHER_FOLDERS) uploads.push(await uploadWith(world, [printsLast(`upload ${folder}`)]));
    world.uploads = uploads;
  },
);

const expectNamesAnotherFolder = (upload: Upload, text: DocString, after: string) => {
  const why = filledIn(String(text), { host: HOST, path: upload.target, id: upload.id });
  expect(upload.text).toBe(`${why}${after}`);
  expect(upload.after).toEqual(upload.before);
};

const NAMES_ANOTHER_FOLDER = "The upload step named a folder other than this call's ssh-secrets-mcp-up-";

Then("the write step does not run, and the call fails with:", async ({ watch, docker, uploads }: World, text: DocString) => {
  expect(uploads).toHaveLength(OTHER_FOLDERS.length);
  for (const upload of uploads) expectNamesAnotherFolder(upload, text, "");
  expect(watch.started.filter(({ args }) => isWriteOf("/srv/")(args))).toEqual([]);
  expect(takeCommands(docker).filter((command) => command.includes("/usr/bin/sudo"))).toEqual([]);
  await expectNothingLeft(docker);
});

Then("the error never repeats the line the Host printed", ({ uploads }: World) => {
  expect(uploads).toHaveLength(OTHER_FOLDERS.length);
  for (const { text } of uploads) expect(text).not.toMatch(/upload \/|\/etc|\/tmp|0000000000000000|\/data/);
});

Then(
  "the MCP server still removes the call's own upload folder, and the sentence of `id-transfer-upload-folder-not-removed` follows on its own line when that removal did not work",
  async (world: World) => {
    const { docker } = world;
    takeCommands(docker);
    const removed = await uploadWith(world, [printsLast("upload /etc")]);
    expect(takeCommands(docker).at(-1)).toBe(removalOf(removed.id));
    expect(remoteFile(docker, `/tmp/ssh-secrets-mcp-up-${removed.id}`)).toBeUndefined();
    const left = await uploadWith(world, [printsLast("upload /etc"), REMOVAL_FAILS]);
    expect(remoteFile(docker, `/tmp/ssh-secrets-mcp-up-${left.id}/data`)?.contents).toBe(left.contents);
    const [error, ...others] = left.text.split("\n");
    expect(error).toBe(removed.text.replace(removed.id, left.id).replace(removed.target, left.target).replace(removed.target, left.target));
    expect(others).toEqual([uploadFolderLeft(left)]);
  },
);

Then(
  "when a program that the Login user's `~\\/.bashrc` starts in the background prints `upload \\/etc` last, for example-host-2:\\/srv\\/app.conf, the error is:",
  async (world: World, text: DocString) => {
    const { docker } = world;
    const printing = hook(docker, printsLast("upload /etc"), APP_CONF);
    const result = await put(world, TOOL, APP_CONF, "new\n", NEVER_ABORTED);
    await printing.struck();
    expect(textOf(result)).toBe(filledIn(String(text), { id: uploadIdOf(world) }));
    expect(remoteFile(docker, APP_CONF)?.contents).toBe("old\n");
  },
);

Given("the upload step of an `ssh_put_sudo` call ends", async (world: World) => {
  await startTransfers(world, {});
});

Then("the name is checked only when the upload step succeeded and printed an `upload \\/…` line", async (world: World) => {
  for (const line of ["upload etc", "Upload /etc", " upload /etc", "uploaded /etc"]) {
    expectWorks(await uploadWith(world, [printsLast(line)]), `the last line is '${line}'`);
  }
  const named = await uploadWith(world, [printsLast("upload /etc")]);
  expect(named.text).toContain(NAMES_ANOTHER_FOLDER);
  const nothing = await uploadWith(world, [step(() => IN_UPLOAD_STEP, "struck; exec > /dev/null")]);
  expectFails(nothing, `exit 0 ${nothing.target} was not changed.`, "no line");
});

Then("an upload step that failed keeps its own error", async (world: World) => {
  const changed = await uploadWith(world, [printsLast("upload /etc"), step(uploadHeld.pattern, "struck; exit 1")]);
  const mismatch = `The upload to /tmp/ssh-secrets-mcp-up-${changed.id} arrived incomplete or changed (SHA-256 mismatch).`;
  expectFails(changed, `${mismatch} ${changed.target} was not changed.`, "a changed upload");
  const exited = await uploadWith(world, [step(() => IN_UPLOAD_STEP, "struck; echo 'upload /etc'; exit 7")]);
  expectFails(exited, `exit 7 ${exited.target} was not changed.`, "a shell that exits");
});

/** The write step of an upload, with a short time limit in the scenario where it could stall. */
export const givenWriteStep = async (world: ReadWorld) => {
  await startTransfers(world, world.info.tags.includes("@id-transfer-write-step-reads-as-login-user") ? LIMIT : {});
};

const swaps = (change: string) =>
  step(
    (path) => `shell *${path}*group.new*`,
    `id=\${BASH_EXECUTION_STRING#*ssh-secrets-mcp-up-}; id=\${id%%[!0-9a-f]*}; data=/tmp/ssh-secrets-mcp-up-$id/data; ${change}; struck`,
  );

const linksTo = (path: string) => swaps(`ln -sf ${path} "$data"`);

const mismatched = ({ target }: Pick<Upload, "target">) => `The upload arrived incomplete or changed (SHA-256 mismatch); ${target} was not changed.`;

const DD = "/usr/bin/dd.real";
const CUT_OFF = `${DD}: error writing 'standard output': Broken pipe\n`;

const ROOTS = `${folderOf("ssh_put_sudo")}/secret`;
const OF_GROUP_ROOT = `${folderOf("ssh_put")}/of-group-root`;
const LOGIN_USERS = `${folderOf("ssh_put")}/own`;

const expectRefusedToRead = async (world: World, change: Step, name: string) => {
  const refused = await uploadWith(world, [change]);
  const line = `${DD}: failed to open '/tmp/ssh-secrets-mcp-up-${refused.id}/data': Permission denied`;
  expectFails(refused, `${line}\n${mismatched(refused)}`, name);
};

const nextContents = ({ remoteFiles }: TransferWorld) => `new app-${remoteFiles + 1}.conf`;

Then(
  /^it reads `<folder>\/data` as the Login user, never as root: `\/usr\/sbin\/chroot --userspec="\$SUDO_UID:\$SUDO_GID" \/ dd … iflag=nonblock`$/,
  async (world: World) => {
    const { docker } = world;
    const { target, contents } = await preparePut(world, { tool: TOOL, kind: "existing" });
    const reading = hook(docker, step((path) => `dd * by *${path}*`, HOLD), target);
    const call = put(world, TOOL, target, contents, NEVER_ABORTED);
    call.catch(() => undefined);
    const line = await reading.struck();
    expect(line).toContain(` dd if=/tmp/ssh-secrets-mcp-up-${uploadIdOf(world)}/data iflag=nonblock `);
    expect(docker.exec(`ps -o user:32=,group:32= -p ${Number.parseInt(line, 10)}`).trim().split(/ +/)).toEqual(["example-user", "example-user"]);
    reading.release();
    worked(await call, target);

    docker.exec(`printf '%s\\n' '${nextContents(world)}' > ${ROOTS} && chmod 0600 ${ROOTS}`);
    await expectRefusedToRead(world, linksTo(ROOTS), "a file of root with the uploaded contents");
    await expectRefusedToRead(world, linksTo("/etc/shadow"), "/etc/shadow");
    docker.exec(`printf '%s\\n' '${nextContents(world)}' > ${OF_GROUP_ROOT} && chmod 0640 ${OF_GROUP_ROOT}`);
    await expectRefusedToRead(world, linksTo(OF_GROUP_ROOT), "a file that group root can read");
  },
);

const expectKeeps = async (world: World, change: Step) => {
  const { docker } = world;
  const { target, contents, before } = await preparePut(world, { tool: TOOL, kind: "existing" });
  const changing = hook(docker, change, target);
  const checking = hook(docker, STEPS.uploadChecked, target);
  const call = put(world, TOOL, target, contents, NEVER_ABORTED);
  call.catch(() => undefined);
  await changing.struck();
  await checking.struck();
  const kept = docker.exec(`stat.real -c %s ${workFolderOf({ id: uploadIdOf(world) })}/data`);
  checking.release();
  expect(Number(kept), "bytes in root's folder").toBe(contents.length);
  const text = textOf(await call);
  return { tool: TOOL, target, contents, before, text, after: remoteFile(docker, target) };
};

Then("root keeps at most the size of the local file", async (world: World) => {
  const endless = await expectKeeps(world, linksTo("/dev/zero"));
  expect(endless.text).toBe(putFailed(endless, `${CUT_OFF}${mismatched(endless)}`));
  expect(endless.after).toEqual(endless.before);
  const longer = await expectKeeps(world, swaps(`head -c 1000000 /dev/zero >> "$data"`));
  expect(longer.text).toMatch(/^Uploaded /);
  expect(longer.after?.contents).toBe(longer.contents);
});

const makeDevices = (docker: DockerSshd) => {
  docker.exec(`mkfifo -m 0600 ${ROOTS}-fifo && mknod -m 0600 ${ROOTS}-zero c 1 5`);
};

Then(/^a symlink, a named pipe \(FIFO\) or a device there opens only what the Login user can open$/, async (world: World) => {
  const { docker } = world;
  makeDevices(docker);
  for (const path of [`${ROOTS}-fifo`, `${ROOTS}-zero`]) await expectRefusedToRead(world, linksTo(path), path);
  docker.exec(`printf '%s\\n' '${nextContents(world)}' > ${LOGIN_USERS} && chown example-user ${LOGIN_USERS} && chmod 0600 ${LOGIN_USERS}`);
  expectWorks(await uploadWith(world, [linksTo(LOGIN_USERS)]), "a symlink to a file that the Login user can read");
});

const FIFO = 'rm.real -f "$data"; mkfifo "$data"';
const UNFINISHED_FIFO = `${FIFO}; (exec 3<> "$data"; printf new >&3; exec sleep 1000) < /dev/null > /dev/null 2>&1 & sleep 0.3`;

const unavailable = ({ id }: Upload) => `${DD}: error reading '/tmp/ssh-secrets-mcp-up-${id}/data': Resource temporarily unavailable\n`;

Then("it never stalls the read, and it never fills the Host's `\\/tmp`", async (world: World) => {
  const { docker } = world;
  const noWriter = await uploadWith(world, [swaps(FIFO)]);
  expectFails(noWriter, mismatched(noWriter), "a FIFO without a writer");
  const idleWriter = await uploadWith(world, [swaps(UNFINISHED_FIFO)]);
  expectFails(idleWriter, `${unavailable(idleWriter)}${mismatched(idleWriter)}`, "a FIFO whose writer waits");
  const used = () => Number(docker.exec("df --output=used -k /tmp | tail -n 1"));
  const before = used();
  const endless = await expectKeeps(world, linksTo("/dev/zero"));
  expect(endless.text).toBe(putFailed(endless, `${CUT_OFF}${mismatched(endless)}`));
  expect(used() - before, "KB used in /tmp").toBeLessThan(10_000);
});

const DD_LOG = `${folderOf("ssh_put")}/dd-ran`;
const FIRST_ON_SUDOS_PATH = "/usr/local/sbin/dd";

Then("`dd` is found through sudo's `PATH`", async (world: World) => {
  const { context, docker } = world;
  context.onTestFinished(() => {
    docker.exec(`rm -f ${FIRST_ON_SUDOS_PATH}`);
  });
  docker.exec(
    `printf '%s\\n' '#!/bin/sh' 'id -un >> ${DD_LOG}' 'exec /usr/bin/dd "$@"' > ${FIRST_ON_SUDOS_PATH} && chmod 0755 ${FIRST_ON_SUDOS_PATH}`,
  );
  expectWorks(await uploadWith(world, []), "a dd in the first folder of sudo's PATH");
  expect(remoteFile(docker, DD_LOG)?.contents).toBe("example-user\n");
  docker.exec(`rm.real -f ${FIRST_ON_SUDOS_PATH}`);
  expectWorks(await uploadWith(world, []), "the Host's own dd");
});

interface Unread {
  readonly name: string;
  readonly fault: Step;
  readonly line: (upload: Upload) => string;
}

const openFails = (why: string) => ({ id }: Upload) => `${DD}: failed to open '/tmp/ssh-secrets-mcp-up-${id}/data': ${why}\n`;

const UNREAD: ReadonlyArray<Unread> = [
  { name: "no data", fault: swaps('rm.real -f "$data"'), line: openFails("No such file or directory") },
  { name: "closed data", fault: swaps('chmod 000 "$data"'), line: openFails("Permission denied") },
  {
    name: "a folder",
    fault: swaps('rm.real -f "$data"; mkdir.real "$data"'),
    line: ({ id }) => `${DD}: error reading '/tmp/ssh-secrets-mcp-up-${id}/data': Is a directory\n`,
  },
  { name: "a read that is cut", fault: swaps(UNFINISHED_FIFO), line: unavailable },
  { name: "shorter data", fault: swaps('printf new > "$data"'), line: () => "" },
  { name: "a killed dd", fault: step((path) => `dd * by *${path}*`, "printf new; struck; kill -KILL $$"), line: () => "Killed\n" },
];

Given("its read fails or is cut", async (world: World) => {
  const unread: (Unread & { readonly upload: Upload })[] = [];
  for (const one of UNREAD) unread.push({ ...one, upload: await uploadWith(world, [one.fault]) });
  world.unread = unread;
});

Then("the call ends in the SHA-256 mismatch error, with `dd`'s own line before it", ({ unread }: World) => {
  expect(unread).toHaveLength(UNREAD.length);
  for (const { name, line, upload } of unread) expectFails(upload, `${line(upload)}${mismatched(upload)}`, name);
});

const makesCopy = (command: string) => step(STEPS.workFolderMade.pattern, `"$real" "$@"; ${command}; struck; exit 0`);

const NO_SPACE = makesCopy('ln -s /dev/full "$2/data"');

Given(/^root cannot write its copy into its work folder \(for example when `\/tmp` is full\)$/, async (world: World) => {
  world.uploads = [await uploadWith(world, [NO_SPACE]), await uploadWith(world, [makesCopy('mkdir.real "$2/data"')])];
});

Then(
  /^the error is "(ssh_put_sudo to <host>:<path> failed: )(The upload to \/tmp\/ssh-secrets-mcp-put-<id> failed; <path> was not changed\.)", with the copy's own error output, if any, on the lines between `failed: ` and `The upload`$/,
  async (world: World, start: string, end: string) => {
    const { docker } = world;
    const [noSpace, folder] = world.uploads;
    const expectCopyFails = (upload: Upload | undefined, output: RegExp) => {
      if (upload === undefined) throw new Error("no upload");
      const values = { host: HOST, path: upload.target, id: upload.id };
      const [first, last] = [filledIn(start, values), filledIn(end, values)];
      expect(upload.text.slice(0, first.length)).toBe(first);
      expect(upload.text.slice(-last.length)).toBe(last);
      expect(upload.text.slice(first.length, -last.length)).toMatch(output);
      expect(upload.after).toEqual(upload.before);
      expect(upload.before).toBeDefined();
    };
    expectCopyFails(noSpace, /^\/usr\/bin\/head: write error: No space left on device\n$/);
    expectCopyFails(folder, /^\/bin\/sh: \d+: cannot create \/tmp\/ssh-secrets-mcp-put-[0-9a-f]{16}\/data: Is a directory\n(?:\/usr\/bin\/dd\.real: error writing 'standard output': Broken pipe\n)?$/);
    await expectNothingLeft(docker);
    wrapPrograms(world, docker, { head: "cat > /dev/null; exit 1" });
    expectCopyFails(await uploadWith(world, []), /^$/);
    docker.exec("mv.real /usr/bin/head.real /usr/bin/head");
  },
);

Then("that error comes only in this case", async (world: World) => {
  for (const { fault, name } of UNREAD) {
    const upload = await uploadWith(world, [fault]);
    expect(upload.text, name).not.toContain("failed; ");
    expect(upload.text.endsWith(mismatched(upload)), name).toBe(true);
  }
  expectWorks(await uploadWith(world, []), "nothing fails");
});
