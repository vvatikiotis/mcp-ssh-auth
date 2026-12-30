/**
 * Step definitions of `features/transfer.feature`: the upload step of `ssh_put_sudo`, which uploads the file to a private folder
 * as the Login user, and what the write step needs to read that folder. The Host is example-host-2, the Docker sshd, with the
 * real scripts.
 *
 * - No command of the upload step names the remote path of its call. So these scenarios make one `ssh_put_sudo` call after the
 *   other, and UPLOAD_STEPS strike for the next call.
 * - The work folder that the script of the write step removes at its end holds a file `data` once the script read the upload.
 * - After a call, the MCP server removes the upload folder itself. Where a scenario is about the removal by the Host's script,
 *   the command of the MCP server fails.
 * - The Host gets only a part of LARGE, 16 MB, before the script that receives it goes on.
 * - AFTER_THE_STEP runs the whole upload step in a shell of its own, and then exits with 255 in place of ssh.
 */
import { basename } from "node:path";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import type { DockerSshd } from "../docker-sshd.ts";
import { failingFileSystem } from "../failing-file-system.ts";
import { textOf } from "../fixture.ts";
import { expectLogins, HOST, takeCommands } from "./connect-hosts.ts";
import { connected, type DocString, onlyOne } from "./example-hosts.ts";
import { isRemoteCommand } from "./run.ts";
import { loginsSeen } from "./tool-calls.ts";
import { controlSocketOf, exitMaster, expectStillOpen, killMasters, otherAnswers } from "./tools-control-socket.ts";
import {
  APP_CONF,
  backupsOf,
  expectNothingLeft,
  filledIn,
  HOLD,
  type Kind,
  hook,
  NEVER_ABORTED,
  preparePut,
  type PreparedPut,
  put,
  type RemoteFile,
  remoteFile,
  REMOVAL_FAILS,
  runOutOfTime,
  startTransfers,
  type Step,
  step,
  type TransferWorld,
  type Uploaded,
} from "./transfer-calls.ts";
import { without } from "./transfer-limits.ts";
import { expectUsualRefusals, hookSudo, makeRefusedPaths } from "./transfer-record.ts";
import { uploadFolderLeft } from "./transfer-undo-fails.ts";

/** A call of `ssh_put_sudo`, and what the Host held before and after it. */
export interface SudoPut extends Uploaded {
  readonly name: string;
  /** The random part of the names that the call uses on the Host. */
  readonly id: string;
  readonly text: string;
  readonly isError: boolean;
  readonly before: RemoteFile | undefined;
  readonly after: RemoteFile | undefined;
  /** The commands of the call on the Host that ran sudo. */
  readonly throughSudo: ReadonlyArray<string>;
}

/** The world of a scenario on the upload step. */
export interface UploadWorld extends TransferWorld {
  /** The path of the control socket. */
  socket: string;
  /** From this program on, the control socket cannot be checked once a command ran on the Host. */
  uncheckedFrom: number | undefined;
}

interface Expected extends SudoPut {
  readonly expected: string;
}

interface World extends UploadWorld {
  uploads: ReadonlyArray<SudoPut>;
  refusalsFirst: () => Promise<void>;
  appConfErrors: ReadonlyArray<string>;
  outcomes: ReadonlyArray<Expected & { readonly checks: string }>;
  checkTimedOut: SudoPut;
}

/** The steps of the Host's script of the upload step, in their order. */
export const UPLOAD_STEPS = {
  beforeScript: (action: string) => step(() => "shell *-c 'u=*", action),
  receiving: (action: string) => step(() => "cat *>/tmp/ssh-secrets-mcp-up-*/data *", action),
  received: (action: string) => step(() => "sha256sum *</tmp/ssh-secrets-mcp-up-*/data *", action),
} as const;

const makeAppConf = ({ docker }: TransferWorld): Pick<PreparedPut, "target" | "contents"> => {
  docker.exec(`echo old > ${APP_CONF} && chown www-data:adm ${APP_CONF} && chmod 0640 ${APP_CONF}`);
  return { target: APP_CONF, contents: "new\n" };
};

const UPLOAD_NAME = /ssh-secrets-mcp-up-([0-9a-f]{16})/;

const idSince = ({ watch }: TransferWorld, from: number) => {
  const ids = watch.started.slice(from).flatMap(({ args }) => UPLOAD_NAME.exec(String(args.at(-1)))?.[1] ?? []);
  return onlyOne([...new Set(ids)], "the names of upload folders");
};

/** Upload with `ssh_put_sudo`, and run `during` while the call runs. */
export const sudoPut = async (
  world: TransferWorld,
  name: string,
  { target, contents }: Pick<PreparedPut, "target" | "contents">,
  during: () => Promise<void>,
): Promise<SudoPut> => {
  const { docker, watch } = world;
  const from = watch.started.length;
  takeCommands(docker);
  const before = remoteFile(docker, target);
  const call = put(world, "ssh_put_sudo", target, contents, NEVER_ABORTED);
  call.catch(() => undefined);
  await during();
  const result = await call;
  return {
    name,
    tool: "ssh_put_sudo",
    target,
    contents,
    id: idSince(world, from),
    text: textOf(result),
    isError: result.isError ?? false,
    before,
    after: remoteFile(docker, target),
    throughSudo: takeCommands(docker).filter((command) => command.includes("/usr/bin/sudo")),
  };
};

const nothingDone = () => Promise.resolve();

/** Upload with `ssh_put_sudo` while each of `faults` strikes on the Host. */
export const sudoPutWith = async (
  world: TransferWorld,
  name: string,
  what: Pick<PreparedPut, "target" | "contents">,
  faults: ReadonlyArray<Step>,
): Promise<SudoPut> => {
  const hooks = faults.map((fault) => hook(world.docker, fault, what.target));
  const upload = await sudoPut(world, name, what, nothingDone);
  for (const { struck } of hooks) await struck();
  return upload;
};

/** A file of its own for an `ssh_put_sudo` call. */
export const prepareSudoPut = (world: TransferWorld, kind: Kind) => preparePut(world, { tool: "ssh_put_sudo", kind });

const expectNotWritten = ({ docker }: TransferWorld, uploads: ReadonlyArray<SudoPut>) => {
  expect(uploads.length).toBeGreaterThan(0);
  for (const { name, tool, target, isError, before, after } of uploads) {
    expect(isError, name).toBe(true);
    expect(after, name).toEqual(before);
    expect(backupsOf(docker, tool, target), name).toEqual([]);
  }
};

const expectNoWriteStep = (world: TransferWorld, uploads: ReadonlyArray<SudoPut>) => {
  expectNotWritten(world, uploads);
  for (const { name, throughSudo } of uploads) expect(throughSudo, `${name}: the write step`).toEqual([]);
};

const LISTS_ITS_WORK_FOLDER = step(
  (path) => `rm -rf -- /tmp/ssh-secrets-mcp-put-* by *${path}*`,
  'here="holds: $(ls -A "$3" | tr "\\n" " ")"; struck',
);

const readsTheUpload = async (world: World, name: string, kind: Kind) => {
  const what = await prepareSudoPut(world, kind);
  const atTheEnd = hook(world.docker, LISTS_ITS_WORK_FOLDER, what.target);
  const upload = await sudoPut(world, name, what, nothingDone);
  const held = await atTheEnd.struck();
  expect(held, name).toMatch(/^holds: .*\bgroup /);
  return { upload, read: / data /.test(held) };
};

const failsWithoutReading = async (world: World, name: string, kinds: ReadonlyArray<Kind>) => {
  const uploads: SudoPut[] = [];
  for (const kind of kinds) {
    const { upload, read } = await readsTheUpload(world, `${name}, ${kind}`, kind);
    expect(read, `${upload.name}: the script read the upload`).toBe(false);
    expect(upload.throughSudo, upload.name).toHaveLength(1);
    uploads.push(upload);
  }
  return uploads;
};

const startReading = async (world: World) => {
  await startTransfers(world, {});
  await makeRefusedPaths(world);
  const { upload, read } = await readsTheUpload(world, "nothing is wrong", "existing");
  expect(upload.isError, upload.text).toBe(false);
  expect(read, "the script reads the upload").toBe(true);
};

const NOT_SET = "unset SUDO_UID SUDO_GID";

const NOT_NUMERIC = [
  "unset SUDO_UID",
  "unset SUDO_GID",
  "SUDO_UID=",
  "SUDO_GID=",
  "SUDO_UID=example-user",
  "SUDO_GID=-1",
  "SUDO_UID='0 0'",
];

Given("sudo sets no numeric `SUDO_UID` and `SUDO_GID`", async (world: World) => {
  await startReading(world);
  const sudoFirstRuns = hookSudo(world);
  sudoFirstRuns(NOT_SET);
  const uploads = [...(await failsWithoutReading(world, NOT_SET, ["existing", "new"]))];
  for (const line of NOT_NUMERIC) {
    sudoFirstRuns(line);
    uploads.push(...(await failsWithoutReading(world, line, ["existing"])));
  }
  world.uploads = uploads;
  world.refusalsFirst = () => expectUsualRefusals(world, NOT_NUMERIC.join(", "));
});

const CHROOT = "/usr/sbin/chroot";

Given("the Host has no `\\/usr\\/sbin\\/chroot`", async (world: World) => {
  await startReading(world);
  await without(world, CHROOT, async () => {
    world.uploads = await failsWithoutReading(world, "no chroot", ["existing", "new"]);
  });
  world.refusalsFirst = () => without(world, CHROOT, () => expectUsualRefusals(world, "no chroot"));
});

const withValues = (text: string, { target, id }: SudoPut) => filledIn(text, { host: HOST, path: target, folder: `/tmp/ssh-secrets-mcp-up-${id}` });

Then(
  /^the write step of `ssh_put_sudo` fails without reading, after the checks of the remote path, with "(ssh_put_sudo to <host>:<path> failed: [^"]+)"$/,
  async (world: World, text: string) => {
    expectNotWritten(world, world.uploads);
    for (const upload of world.uploads) expect(upload.text, upload.name).toBe(withValues(text, upload));
    await world.refusalsFirst();
    await expectNothingLeft(world.docker);
  },
);

const endSessionsOnTheHost = (docker: DockerSshd) => {
  docker.exec("pkill -KILL -f '^sshd: example-user'");
};

interface Vanish {
  readonly name: string;
  readonly at: Step;
  readonly vanish: (world: UploadWorld) => Promise<void> | void;
}

const BEFORE_THE_SCRIPT: Vanish = {
  name: "the master exits before the Host's script starts",
  at: UPLOAD_STEPS.beforeScript(HOLD),
  vanish: async ({ server: { f } }) => {
    exitMaster({ socket: await controlSocketOf(f) });
  },
};

/** The Connection vanishes while the Host receives the file. */
export const VANISHES_IN_UPLOAD: Vanish = {
  name: "the master is killed while the Host receives the file",
  at: UPLOAD_STEPS.receiving(HOLD),
  vanish: ({ server: { f } }) => killMasters(f),
};

const ENDED_BY_THE_HOST: Vanish = {
  name: "the Host ends the Connection once it has the file",
  at: UPLOAD_STEPS.received(HOLD),
  vanish: ({ docker }) => {
    endSessionsOnTheHost(docker);
  },
};

/** Hold the upload step of a call at a step, and let the Connection vanish. `ended` runs before the Host's script goes on. */
export const vanishInUploadStep = async (
  world: UploadWorld,
  { name, at, vanish }: Vanish,
  what: Pick<PreparedPut, "target" | "contents">,
  ended: (upload: SudoPut) => void,
) => {
  const held = hook(world.docker, at, what.target);
  const upload = await sudoPut(world, name, what, async () => {
    await held.struck();
    await vanish(world);
  });
  ended(upload);
  held.release();
  await connected(world.server, HOST);
  return upload;
};

const withoutUploadLeft = ({ name, text, id }: SudoPut) => {
  const end = `\n${uploadFolderLeft({ id })}`;
  expect(text.endsWith(end), `${name}: ${text}`).toBe(true);
  return text.slice(0, -end.length);
};

Given("the Connection vanishes during the upload step of `ssh_put_sudo`", async (world: World) => {
  const { docker } = await startTransfers(world, {});
  const logins = loginsSeen(docker);
  const uploads: SudoPut[] = [];
  for (const [vanish, kind] of [
    [BEFORE_THE_SCRIPT, "new"],
    [VANISHES_IN_UPLOAD, "existing"],
    [ENDED_BY_THE_HOST, "existing"],
  ] as const) {
    uploads.push(await vanishInUploadStep(world, vanish, await prepareSudoPut(world, kind), () => undefined));
  }
  const example = await vanishInUploadStep(world, VANISHES_IN_UPLOAD, makeAppConf(world), () => undefined);
  world.uploads = [...uploads, example];
  world.appConfErrors = [withoutUploadLeft(example)];
  expectNoWriteStep(world, world.uploads);
  await expectLogins(docker, logins, world.uploads.length);
});

Then(
  /^the call fails with "(The Connection to '<host>' vanished during the upload to a temporary folder, before <path> was written: [^"]+)"$/,
  async (world: World, text: string) => {
    expect(world.uploads).toHaveLength(4);
    for (const upload of world.uploads) expect(withoutUploadLeft(upload), upload.name).toBe(withValues(text, upload));
    await expectNothingLeft(world.docker);
  },
);

/** The file system of an MCP server whose control socket `world.uncheckedFrom` can make one that cannot be checked. */
export const uncheckedSockets = (world: UploadWorld) => {
  world.uncheckedFrom = undefined;
  const ranSince = (from: number) => world.watch.started.slice(from).some(({ args }) => isRemoteCommand(args));
  return failingFileSystem((method, path) =>
    method === "access" && basename(path).startsWith("ctl-") && world.uncheckedFrom !== undefined && ranSince(world.uncheckedFrom) ? "EACCES" : undefined,
  );
};

/** Run `call` while its control socket cannot be checked. */
export const whileUnchecked = async <Result>(world: UploadWorld, call: () => Promise<Result>) => {
  world.uncheckedFrom = world.watch.started.length;
  const result = await call();
  world.uncheckedFrom = undefined;
  return result;
};

/** The first and the last sentence of the error on example-host-2 when the control socket cannot be checked. */
export const uncheckedError = ({ server: { f }, socket }: UploadWorld) => ({
  start: `Cannot tell whether the Connection to '${HOST}' vanished: ssh exited with 255, and its control socket ${socket} cannot be checked: EACCES.`,
  operatorChecks:
    `The Operator checks the control socket folder and the MCP server's subfolder with 'ls -ld ${f.controlDir} ${f.socketDir}' ` +
    '(Operator-Guide.md, "A control socket cannot be checked").',
});

/** ssh exits with 255 before the Host's script starts. */
export const EXITS_255 = "struck; exit 255";
const AFTER_THE_STEP = 'struck; bash -c "$BASH_EXECUTION_STRING"; exit 255';

const failedCheck = (socket: string, why: string) =>
  `Cannot tell whether the Connection to '${HOST}' vanished: ssh exited with 255, and ssh -O check on its control socket ${socket} failed: ${why}.`;

const CHECK_TIMES_OUT = "exec sleep 60";

Given(
  /^ssh exits with 255 after the upload step of `ssh_put_sudo`, and the MCP server cannot tell whether the Connection vanished \(see `id-tools-exit-255-socket-unchecked` and `id-tools-check-other-answer`\)$/,
  async (world: World) => {
    const { f } = await startTransfers(world, { fileSystem: uncheckedSockets(world) });
    const { watch } = world;
    world.socket = await controlSocketOf(f);
    const { start, operatorChecks } = uncheckedError(world);
    const outcomes: World["outcomes"][number][] = [];
    for (const action of [EXITS_255, AFTER_THE_STEP]) {
      const what = await prepareSudoPut(world, "existing");
      const upload = await whileUnchecked(world, () => sudoPutWith(world, `no check of the socket: ${action}`, what, [UPLOAD_STEPS.beforeScript(action)]));
      outcomes.push({ ...upload, expected: start, checks: ` ${operatorChecks}` });
    }
    const answered = async (name: string, script: (args: ReadonlyArray<string>) => string, what: Pick<PreparedPut, "target" | "contents">, action: string, during: () => Promise<void>) => {
      watch.replace((args) => (args.includes("-O") ? script(args) : undefined));
      const ending = hook(world.docker, UPLOAD_STEPS.beforeScript(action), what.target);
      const upload = await sudoPut(world, name, what, during);
      await ending.struck();
      watch.replace(() => undefined);
      return upload;
    };
    for (const { script, why } of otherAnswers(world.socket)) {
      const upload = await answered(why, script, await prepareSudoPut(world, "existing"), AFTER_THE_STEP, nothingDone);
      outcomes.push({ ...upload, expected: failedCheck(world.socket, why), checks: "" });
    }
    const from = watch.started.length;
    const timedOut = await answered("no answer", () => CHECK_TIMES_OUT, makeAppConf(world), EXITS_255, async () => {
      await expect.poll(() => watch.started.slice(from).some(({ args }) => args.includes("-O")), { timeout: 10_000 }).toBe(true);
      expect(world.endTimeouts(10_000), "the checks that ran out of time").toBe(1);
    });
    world.checkTimedOut = timedOut;
    world.outcomes = [...outcomes, { ...timedOut, expected: failedCheck(world.socket, "timed out after 10 s"), checks: "" }];
  },
);

Then(
  /^the error's sentence "The command may or may not have run\." becomes "(The upload to a temporary folder may or may not have run; [^"]+)", placed before the sentence on what the Operator checks when the error has one$/,
  async (world: World, sentence: string) => {
    expect(new Set(world.outcomes.map(({ checks }) => checks === ""))).toEqual(new Set([true, false]));
    for (const one of world.outcomes) expect(one.text, one.name).toBe(`${one.expected} ${withValues(sentence, one)}${one.checks}`);
    expectNoWriteStep(world, world.outcomes);
    await expectStillOpen(world);
    await expectNothingLeft(world.docker);
  },
);

Then(/^for example-host-2:\/srv\/app\.conf, when `ssh -O check` gives no answer within 10 s, the error is:$/, (world: World, text: DocString) => {
  const { checkTimedOut, socket } = world;
  expect(checkTimedOut.target).toBe(APP_CONF);
  expect(checkTimedOut.text).toBe(String(text).replace("/tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/ctl-Ij90Kl12Mn34Op56", socket));
});

const uploadFolderOf = ({ docker }: TransferWorld, { id }: Pick<SudoPut, "id">) => remoteFile(docker, `/tmp/ssh-secrets-mcp-up-${id}`);

const isRemoved = (world: TransferWorld, { name, id }: Pick<SudoPut, "name" | "id">) =>
  expect.poll(() => uploadFolderOf(world, { id }), { timeout: 10_000, message: `${name}: the upload folder` }).toBeUndefined();

const CHANGED = 'printf x >> "$(readlink /proc/$$/fd/0)"; struck';
const INCOMPLETE = '"$real" "$@" | head -c -1; struck; exit 0';

const DAMAGES = [
  { name: "changed", at: UPLOAD_STEPS.received(CHANGED) },
  { name: "incomplete", at: UPLOAD_STEPS.receiving(INCOMPLETE) },
];

const mismatch = "failed: The upload to <folder> arrived incomplete or changed (SHA-256 mismatch). <path> was not changed.";

const abortInUploadStep = async (world: World) => {
  const { docker, watch } = world;
  const { target, contents, before } = await prepareSudoPut(world, "existing");
  const from = watch.started.length;
  const [held, removal] = [hook(docker, UPLOAD_STEPS.received(HOLD), target), hook(docker, REMOVAL_FAILS, target)];
  const controller = new AbortController();
  const call = put(world, "ssh_put_sudo", target, contents, controller.signal);
  call.catch(() => undefined);
  await held.struck();
  controller.abort();
  await expect(call).rejects.toThrow();
  await removal.struck();
  const aborted = { name: "aborted", id: idSince(world, from) };
  expect(uploadFolderOf(world, aborted)?.type, "aborted, before the Host's script goes on").toBe("directory");
  held.release();
  await isRemoved(world, aborted);
  expect(remoteFile(docker, target), "aborted").toEqual(before);
};

const timeOutInUploadStep = async (world: World) => {
  const what = await prepareSudoPut(world, "existing");
  const held = hook(world.docker, UPLOAD_STEPS.receiving(HOLD), what.target);
  const removal = hook(world.docker, REMOVAL_FAILS, what.target);
  const upload = await sudoPut(world, "timed out", what, async () => {
    await held.struck();
    runOutOfTime(world, 1);
  });
  await removal.struck();
  expect(uploadFolderOf(world, upload)?.type, "timed out, before the Host's script goes on").toBe("directory");
  held.release();
  await isRemoved(world, upload);
  return upload;
};

Given(
  /^the upload step of `ssh_put_sudo` ends before it gives the MCP server the folder's name \(the Connection vanished, or the call timed out or was aborted\), or the uploaded file's SHA-256 differs from the local file's$/,
  async (world: World) => {
    await startTransfers(world, {});
  },
);

const MASTER_KILLED_AT_END: Vanish = {
  name: "the master is killed once the Host has the file",
  at: UPLOAD_STEPS.received(HOLD),
  vanish: ({ server: { f } }) => killMasters(f),
};

const LARGE = "a line of a large file\n".repeat(700_000);

Then("the Host's script removes the folder itself, when sshd ends the session", async (world: World) => {
  const outcomes: Expected[] = [];
  const ending = (upload: SudoPut, expected: string) => outcomes.push({ ...upload, expected: withValues(expected, upload) });
  const vanishes = [
    ...[VANISHES_IN_UPLOAD, ENDED_BY_THE_HOST, MASTER_KILLED_AT_END].map((vanish) => ({ vanish, large: false })),
    { vanish: VANISHES_IN_UPLOAD, large: true },
  ];
  for (const { vanish, large } of vanishes) {
    const what = await prepareSudoPut(world, "existing");
    const upload = await vanishInUploadStep(world, vanish, large ? { ...what, contents: LARGE } : what, (ended) => {
      expect(uploadFolderOf(world, ended)?.type, `${ended.name}, before the Host's script goes on`).toBe("directory");
    });
    await isRemoved(world, upload);
    ending(
      upload,
      "The Connection to '<host>' vanished during the upload to a temporary folder, before <path> was written: <path> was not changed, and ssh did not log in again. Call ssh_connect to open a new Connection.",
    );
  }
  for (const { name, at } of DAMAGES) {
    const upload = await sudoPutWith(world, name, await prepareSudoPut(world, "existing"), [at, REMOVAL_FAILS]);
    await isRemoved(world, upload);
    ending(upload, `ssh_put_sudo to <host>:<path> ${mismatch}`);
  }
  await abortInUploadStep(world);
  ending(await timeOutInUploadStep(world), `ssh_put_sudo to <host>:<path> timed out after 120 s. <path> was not changed.`);
  expectNoWriteStep(world, outcomes);
  world.outcomes = outcomes.map((one) => ({ ...one, checks: "" }));
  await expectNothingLeft(world.docker);
});

Then("the sentence of `id-transfer-upload-folder-not-removed` stays", ({ outcomes }: World) => {
  expect(outcomes).toHaveLength(7);
  for (const one of outcomes) expect(one.text, one.name).toBe(`${one.expected}\n${uploadFolderLeft(one)}`);
});

Given("the uploaded file's SHA-256 differs from the local file's, and the Connection is still open", async (world: World) => {
  await startTransfers(world, {});
  const uploads: SudoPut[] = [];
  const examples: SudoPut[] = [];
  for (const { name, at } of DAMAGES) {
    for (const kind of ["existing", "new"] as const) {
      uploads.push(await sudoPutWith(world, `${name}, ${kind}`, await prepareSudoPut(world, kind), [at]));
    }
    examples.push(await sudoPutWith(world, `${name}, ${APP_CONF}`, makeAppConf(world), [at]));
  }
  world.uploads = [...uploads, ...examples];
  world.appConfErrors = examples.map(({ text, id }) => text.replace(`-up-${id}`, "-up-<id>"));
  await expectStillOpen(world);
});

Then(
  /^the call fails with "(ssh_put_sudo to <host>:<path> failed: The upload to <folder> arrived incomplete or changed [^"]+)"$/,
  async (world: World, text: string) => {
    expect(world.uploads).toHaveLength(6);
    for (const upload of world.uploads) expect(upload.text, upload.name).toBe(withValues(text, upload));
    expectNoWriteStep(world, world.uploads);
    await expectNothingLeft(world.docker);
  },
);
