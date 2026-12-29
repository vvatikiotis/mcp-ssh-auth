/**
 * Step definitions of `features/transfer.feature`: the sentences on copies of the file that an upload may leave on the Host.
 * The Host is example-host-2, the Docker sshd, with the real scripts.
 *
 * Two commands remove the upload folder of `ssh_put_sudo`: the Login user's shell at the end of the write step, and then the
 * MCP server's own. The folder is left only when both fail. The 30 s of the second one run out on fake timers, while a shell
 * script runs in place of the local ssh client.
 */
import { join } from "node:path";
import { Given, Then } from "quickpickle";
import { expect, vi } from "vitest";
import { textOf } from "../fixture.ts";
import { HOST } from "./connect-hosts.ts";
import { connected, CREDENTIAL, type DocString, exists } from "./example-hosts.ts";
import { NO_FAKE_TIME_PER_POLL, useFakeTimeouts } from "./fake-time.ts";
import { endsOnSigterm } from "./run.ts";
import { EXPOSED } from "./sudo.ts";
import { controlSocketOf, killMasters } from "./tools-control-socket.ts";
import {
  BACKUPS,
  earlierBackupText,
  filledIn,
  firstBackupPath,
  firstBackupText,
  folderOf,
  HOLD,
  hook,
  idOf,
  type Kind,
  NEVER_ABORTED,
  OPENED,
  type PreparedPut,
  preparePut,
  put,
  readLocal,
  REMOVAL_FAILS,
  RM_FAILS,
  remoteFile,
  setTmpdir,
  startTransfers,
  type Step,
  step,
  STEPS,
  uploadedText,
} from "./transfer-calls.ts";
import { DELETING_FAILS } from "./transfer-later-uploads.ts";
import { expectEndsAfter } from "./transfer-limits.ts";
import { copyLeft, uploadFolderLeft, valuesOf } from "./transfer-undo-fails.ts";
import {
  EXITS_255,
  prepareSudoPut,
  type SudoPut,
  sudoPut,
  sudoPutWith,
  uncheckedError,
  uncheckedSockets,
  UPLOAD_STEPS,
  type UploadWorld,
  VANISHES_IN_UPLOAD,
  vanishInUploadStep,
  whileUnchecked,
} from "./transfer-upload.ts";

interface Left {
  readonly name: string;
  readonly text: string;
  readonly rest: string;
  readonly copies: ReadonlyArray<string>;
}

interface World extends UploadWorld {
  left: ReadonlyArray<Left & { readonly id: string }>;
  all: ReadonlyArray<Left>;
}

const FOLDER_STAYS: ReadonlyArray<Step> = [step(() => "rm -rf -- /tmp/ssh-secrets-mcp-up-* by *; s=*", RM_FAILS), REMOVAL_FAILS];

const uploadFolder = ({ id }: Pick<SudoPut, "id">) => `/tmp/ssh-secrets-mcp-up-${id}`;

const backedUp = (one: Pick<PreparedPut, "tool" | "target">) => firstBackupText(one.tool, firstBackupPath(one));

const leftBy = (upload: SudoPut, rest: string) => ({ ...upload, rest, copies: [uploadFolderLeft(upload)] });

const removeAsSaid = async (world: World, { name, text }: SudoPut, folder: string) => {
  const { docker, server } = world;
  expect(remoteFile(docker, folder), `${name}: the folder that is left`).toMatchObject({ type: "directory", owner: "example-user:example-user", mode: "700" });
  expect(remoteFile(docker, `${folder}/data`)?.contents, name).toMatch(/^new /);
  const command = text.slice(text.lastIndexOf(": rm -rf -- ") + 2);
  expect(textOf(await server.f.callTool("ssh_run", { host: HOST, command })), `${name}: ${command}`).toBe("[exit 0]");
  expect(remoteFile(docker, folder), `${name}: after the command of the sentence`).toBeUndefined();
};

const removalFails = async (world: World) => {
  const upload = await sudoPutWith(world, "rm failed", await prepareSudoPut(world, "existing"), FOLDER_STAYS);
  expect(upload.isError, upload.text).toBe(false);
  await removeAsSaid(world, upload, uploadFolder(upload));
  return leftBy(upload, uploadedText(world, upload, backedUp(upload)));
};

const OTHER_TMPDIR = `${folderOf("ssh_put")}/tmp`;

const removalFailsInOtherFolder = async (world: World) => {
  const { docker } = world;
  setTmpdir(docker, OTHER_TMPDIR);
  const faults = [step(() => `rm -rf -- ${OTHER_TMPDIR}/ssh-secrets-mcp-up-* by *; s=*`, RM_FAILS), REMOVAL_FAILS];
  const upload = await sudoPutWith(world, "rm failed, with a TMPDIR", await prepareSudoPut(world, "existing"), faults);
  expect(upload.isError, upload.text).toBe(false);
  await removeAsSaid(world, upload, `${OTHER_TMPDIR}/ssh-secrets-mcp-up-${upload.id}`);
  return leftBy(upload, uploadedText(world, upload, backedUp(upload)));
};

const removalFailsAfterAnError = async (world: World) => {
  const what = await prepareSudoPut(world, "new");
  world.docker.exec(`mkdir ${what.target}`);
  const upload = await sudoPutWith(world, "rm failed, after an error", what, FOLDER_STAYS);
  expect(upload.isError, upload.text).toBe(true);
  await removeAsSaid(world, upload, uploadFolder(upload));
  const isFolder = `${what.target} is a directory. File transfers copy single files only: pack a folder into an archive with ssh_run and tar.`;
  const saidByRm = `rm: cannot remove '${uploadFolder(upload)}': Operation not permitted`;
  return leftBy(upload, `ssh_put_sudo to ${HOST}:${what.target} failed: ${isFolder}\n${saidByRm}`);
};

const isRemoval = (args: ReadonlyArray<string>) => String(args.at(-1)).startsWith("exec /bin/sh -c 'rm -rf -- ");

const removalTimesOut = async (world: World) => {
  const { server, watch } = world;
  const what = await prepareSudoPut(world, "existing");
  const pidFile = join(server.f.dir, "removal");
  watch.replace((args) => (isRemoval(args) ? endsOnSigterm(pidFile) : undefined));
  const { advanceTo } = useFakeTimeouts(world);
  const upload = await sudoPut(world, "rm timed out", what, async () => {
    await expect.poll(() => exists(pidFile), { interval: NO_FAKE_TIME_PER_POLL, timeout: 20_000 }).toBe(true);
    await expectEndsAfter(world, [Number(await readLocal(pidFile))], 30, advanceTo);
  });
  vi.useRealTimers();
  watch.replace(() => undefined);
  expect(upload.isError, upload.text).toBe(false);
  return leftBy(upload, uploadedText(world, upload, backedUp(upload)));
};

const vanishedInUpload = (target: string) =>
  `The Connection to '${HOST}' vanished during the upload to a temporary folder, before ${target} was written: ${target} was not changed, and ssh did not log in again. Call ssh_connect to open a new Connection.`;

const vanishInUpload = async (world: World) => {
  const upload = await vanishInUploadStep(world, VANISHES_IN_UPLOAD, await prepareSudoPut(world, "existing"), () => undefined);
  return leftBy(upload, vanishedInUpload(upload.target));
};

Given(
  "removing the folder of the upload step of `ssh_put_sudo` did not work \\(the Connection vanished, `rm` failed, or `rm` timed out)",
  async (world: World) => {
    await startTransfers(world, {});
    world.left = [
      await vanishInUpload(world),
      await removalFails(world),
      await removalFailsAfterAnError(world),
      await removalTimesOut(world),
      await removalFailsInOtherFolder(world),
    ];
  },
);

Then("the result or the error adds, naming the folder of that call:", ({ left }: World, sentence: DocString) => {
  expect(left).toHaveLength(5);
  expect(new Set(left.map(({ id }) => id)).size).toBe(5);
  for (const { name, text, rest, id } of left) expect(text, name).toBe(`${rest}\n${filledIn(String(sentence), { id })}`);
});

type Named = Pick<PreparedPut, "tool" | "target" | "contents"> & { readonly id: string };

const OUTCOME =
  "<path> may be unchanged, fully written (SHA-256 <sha256>), or partly written. If it existed before, its old content is in the backup " +
  "<root>/<stamp><path> or <root>/<stamp>-temporary-<id><path>.";

const writeOutcome = (one: Named) => filledIn(OUTCOME, valuesOf(one));

const vanishedInWrite = (one: Named) =>
  `The Connection to '${HOST}' vanished while ${one.target} was being written, and ssh did not log in again. ${writeOutcome(one)} Call ssh_connect to open a new Connection.`;

const vanishInWrite = async (world: World) => {
  const what = await prepareSudoPut(world, "existing");
  const held = hook(world.docker, STEPS.written, what.target);
  const upload = await sudoPut(world, "vanished in the write step", what, async () => {
    await held.struck();
    await killMasters(world.server.f);
  });
  held.release();
  await connected(world.server, HOST);
  return { ...upload, rest: vanishedInWrite(upload), copies: [copyLeft(upload), uploadFolderLeft(upload)] };
};

const EXPOSED_IN_UPLOAD =
  `SUDO PASSWORD EXPOSED: the output of the upload step on '${HOST}' contained the sudo password, before sudo ran in this call, so something on the Host may have captured it earlier. ` +
  `Output withheld, and the Connection to '${HOST}' was closed. The Operator checks the Login user's shell files on '${HOST}' ` +
  'before approving sudo there again (Operator-Guide.md, "Sudo password exposed").';

const PRINTS_PASSWORD = `echo '${CREDENTIAL}' >&2; struck`;

const exposeInUpload = async (world: World) => {
  const faults = [UPLOAD_STEPS.beforeScript(PRINTS_PASSWORD), REMOVAL_FAILS];
  const upload = await sudoPutWith(world, "exposed in the upload step", await prepareSudoPut(world, "existing"), faults);
  expect(upload.throughSudo, upload.name).toEqual([]);
  await connected(world.server, HOST);
  return leftBy(upload, EXPOSED_IN_UPLOAD);
};

const exposeInWrite = async (world: World) => {
  const faults = [step(STEPS.beforeScript.pattern, PRINTS_PASSWORD), ...FOLDER_STAYS];
  const upload = await sudoPutWith(world, "exposed in the write step", await prepareSudoPut(world, "existing"), faults);
  await connected(world.server, HOST);
  return leftBy(upload, EXPOSED);
};

Given("removing the folder of the upload step of `ssh_put_sudo` did not work", async (world: World) => {
  await startTransfers(world, {});
});

Given(
  /^the write succeeded, or the Connection vanished during the upload step or the write step, or the call failed with the "SUDO PASSWORD EXPOSED" error \(see `id-sudo-password-exposed` and `id-sudo-password-exposed-upload`\)$/,
  async (world: World) => {
    world.left = [
      await removalFails(world),
      await vanishInUpload(world),
      await vanishInWrite(world),
      await exposeInUpload(world),
      await exposeInWrite(world),
    ];
  },
);

const expectSentencesLast = (all: ReadonlyArray<Left>) => {
  for (const { name, text, rest, copies } of all) {
    expect(copies.length, name).toBeGreaterThan(0);
    expect(text, name).toBe([rest, ...copies].join("\n"));
  }
};

Then("the result or the error still adds the sentence of `id-transfer-upload-folder-not-removed`", ({ left }: World) => {
  expect(left).toHaveLength(5);
  expectSentencesLast(left);
  for (const { name, copies, id } of left) expect(copies.at(-1), name).toBe(uploadFolderLeft({ id }));
});

const uncheckedInWrite = async (world: World) => {
  const what = await prepareSudoPut(world, "existing");
  const faults = [step(STEPS.beforeScript.pattern, EXITS_255), REMOVAL_FAILS];
  const upload = await whileUnchecked(world, () => sudoPutWith(world, "ssh_put_sudo, unchecked in the write step", what, faults));
  const { start, operatorChecks } = uncheckedError(world);
  return { ...upload, rest: `${start} ${writeOutcome(upload)} ${operatorChecks}`, copies: [copyLeft(upload), uploadFolderLeft(upload)] };
};

const uncheckedInUpload = async (world: World) => {
  const what = await prepareSudoPut(world, "existing");
  const faults = [UPLOAD_STEPS.beforeScript(EXITS_255), REMOVAL_FAILS];
  const upload = await whileUnchecked(world, () => sudoPutWith(world, "ssh_put_sudo, unchecked in the upload step", what, faults));
  const { start, operatorChecks } = uncheckedError(world);
  return leftBy(upload, `${start} The upload to a temporary folder may or may not have run; ${what.target} was not changed. ${operatorChecks}`);
};

const loginUserPut = async (world: World, name: string, at: Step, during: () => Promise<void>, rest: (one: Named) => string): Promise<Left> => {
  const what = await preparePut(world, { tool: "ssh_put", kind: "existing" });
  const hooked = hook(world.docker, at, what.target);
  const call = put(world, "ssh_put", what.target, what.contents, NEVER_ABORTED);
  call.catch(() => undefined);
  await hooked.struck();
  await during();
  const text = textOf(await call);
  hooked.release();
  const named = { ...what, id: idOf(world, what.target) };
  return { name, text, rest: rest(named), copies: [copyLeft(named)] };
};

const uncheckedAsLoginUser = (world: World) => {
  const { start, operatorChecks } = uncheckedError(world);
  const at = step(STEPS.beforeScript.pattern, EXITS_255);
  return whileUnchecked(world, () =>
    loginUserPut(world, "ssh_put, unchecked", at, () => Promise.resolve(), (one) => `${start} ${writeOutcome(one)} ${operatorChecks}`),
  );
};

const NAMES_OTHER_FOLDER = `bash -c "$BASH_EXECUTION_STRING"; echo 'upload /etc'; struck; exit 0`;

const otherFolderNamed = async (world: World) => {
  const what = await prepareSudoPut(world, "existing");
  const upload = await sudoPutWith(world, "another folder is named", what, [UPLOAD_STEPS.beforeScript(NAMES_OTHER_FOLDER), REMOVAL_FAILS]);
  return leftBy(
    upload,
    `ssh_put_sudo to ${HOST}:${what.target} failed: The upload step named a folder other than this call's ssh-secrets-mcp-up-${upload.id}, ` +
      `so something in the Login user's shell files on '${HOST}' may print lines of its own. sudo did not run; ${what.target} was not changed. ` +
      `The Operator checks the Login user's shell files on '${HOST}' (Operator-Guide.md, "Sudo password exposed", step 1).`,
  );
};

const bothBackupsLeft = async (world: World, kind: Kind) => {
  const what = await prepareSudoPut(world, kind);
  const faults = [DELETING_FAILS, ...FOLDER_STAYS];
  const upload = await sudoPutWith(world, "a result that also names a temporary backup", what, faults);
  expect(upload.isError, upload.text).toBe(false);
  const lines = [
    earlierBackupText(what.tool, firstBackupPath(what)),
    `The temporary backup ${BACKUPS.ssh_put_sudo}/${OPENED}-temporary-${upload.id} could not be deleted.`,
  ];
  return leftBy(upload, uploadedText(world, upload, lines.join("\n")));
};

Given("a result or an error that holds sentences on copies left on the Host", async (world: World) => {
  const { f } = await startTransfers(world, { fileSystem: uncheckedSockets(world) });
  world.socket = await controlSocketOf(f);
  world.all = [
    await uncheckedInUpload(world),
    await uncheckedInWrite(world),
    await uncheckedAsLoginUser(world),
    await otherFolderNamed(world),
    await removalFails(world),
    await bothBackupsLeft(world, "changed before"),
    await vanishInUpload(world),
    await vanishInWrite(world),
    await loginUserPut(world, "ssh_put, vanished", step(STEPS.written.pattern, HOLD), () => killMasters(f), vanishedInWrite),
  ];
});

Then(
  /^they come last, each on its own line, the sentence of `id-transfer-upload-folder-not-removed` last of all: after "(Call ssh_connect to open a new Connection\.)", after the sentence on what the Operator checks, and as the last lines of a successful result$/,
  ({ all }: World, callConnect: string) => {
    expectSentencesLast(all);
    expect(all.filter(({ rest }) => rest.endsWith(` ${callConnect}`))).toHaveLength(3);
    expect(all.filter(({ rest }) => / The Operator checks [^:]*\)\.$/.test(rest))).toHaveLength(4);
    expect(all.filter(({ rest }) => rest.startsWith("Uploaded "))).toHaveLength(2);
  },
);
