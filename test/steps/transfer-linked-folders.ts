/**
 * Step definitions of `features/transfer.feature` on a remote path of `ssh_put_sudo` or `ssh_get_sudo` in which a folder is
 * a symlink. The Host is example-host-2, the Docker sshd. Each path is tried with both tools, and `expectHostUnchanged`
 * and the working directory show that neither wrote or read anything.
 */
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { shQuote } from "../../src/shell.ts";
import { onLocal } from "../fixture.ts";
import { type DocString, onlyOne } from "./example-hosts.ts";
import { isPut, type Tool } from "./transfer-calls.ts";
import {
  expectError,
  expectHostUnchanged,
  failedText,
  forEachTool,
  prepareHost,
  REMOTE,
  startTransfers,
  transfer,
  type TransferWorld,
} from "./transfer-files.ts";

const SUDO_TOOLS: ReadonlyArray<Tool> = ["ssh_put_sudo", "ssh_get_sudo"];

const REAL = `${REMOTE}/real`;
const ODD = `-n "b" 'c' * $d \\n \\c`;
const TWO_LINES = "two\nlines\n";

const LINKS = [
  { path: "/home/example-user/app", target: "/etc" },
  { path: `${REMOTE}/absolute`, target: REAL },
  { path: `${REMOTE}/relative`, target: "real/sub" },
  { path: `${REMOTE}/to-link`, target: "relative" },
  { path: `${REAL}/back`, target: "../real" },
  { path: `${REMOTE}/to-root`, target: "/" },
  { path: `${REMOTE}/to-nothing`, target: `${REMOTE}/none` },
  { path: `${REMOTE}/${ODD}`, target: `real/${ODD}` },
  { path: `${REMOTE}/to-two-lines`, target: `real/${TWO_LINES}` },
];

const PATHS = [
  { path: "/home/example-user/app/app.conf", real: "/etc/app.conf" },
  { path: "/home/example-user/app/shadow-", real: "/etc/shadow-" },
  { path: `${REMOTE}/absolute/file`, real: `${REAL}/file` },
  { path: `${REMOTE}/absolute/new`, real: `${REAL}/new` },
  { path: `${REMOTE}/absolute/sub/file`, real: `${REAL}/sub/file` },
  { path: `${REMOTE}/absolute/none/file`, real: `${REAL}/none/file` },
  { path: `${REMOTE}/relative/file`, real: `${REAL}/sub/file` },
  { path: `${REMOTE}/to-link/file`, real: `${REAL}/sub/file` },
  { path: `${REAL}/back/file`, real: `${REAL}/file` },
  { path: `${REMOTE}/absolute/back/sub/file`, real: `${REAL}/sub/file` },
  { path: `${REMOTE}/to-root/etc/shadow-`, real: "/etc/shadow-" },
  { path: `${REMOTE}/to-nothing/file`, real: `${REMOTE}/none/file` },
  { path: `${REMOTE}//absolute/.//file`, real: `${REAL}/file` },
  { path: `${REMOTE}/absolute/`, real: REAL },
  { path: `${REMOTE}/absolute/.`, real: REAL },
  { path: `${REMOTE}/${ODD}/file`, real: `${REAL}/${ODD}/file` },
  { path: `${REMOTE}/to-two-lines/file`, real: `${REAL}/${TWO_LINES}/file` },
];

Given("an `ssh_put_sudo` or `ssh_get_sudo` call", async (world: TransferWorld) => {
  await startTransfers(world, {});
});

Given("a folder in its remote path is a symlink", async (world: TransferWorld) => {
  prepareHost(world, ["/home/example-user/app"], [
    ...[REAL, `${REAL}/sub`, `${REAL}/${ODD}`, `${REAL}/${TWO_LINES}`].map((folder) => `mkdir -- ${shQuote(folder)} && echo old > ${shQuote(`${folder}/file`)}`),
    ...LINKS.map(({ path, target }) => `ln -s -- ${shQuote(target)} ${shQuote(path)} && chown -h example-user ${shQuote(path)}`),
  ]);
  world.tried = await forEachTool(SUDO_TOOLS, PATHS, (tool, { path }, n) =>
    transfer(world, tool, path, { local_path: isPut(tool) ? "upload" : `downloaded-${n}` }),
  );
});

Then("the call fails, naming the real path, and no file is written or read at the real path", async (world: TransferWorld) => {
  expectHostUnchanged(world);
  expect(await onLocal((fs) => fs.readDirectory(world.server.f.workDir))).toEqual(["upload"]);
  expect(world.tried).toHaveLength(SUDO_TOOLS.length * PATHS.length);
  for (const { path, real } of PATHS) {
    const ofPath = world.tried.filter((one) => one.path === path);
    expect(ofPath.map(({ tool }) => tool)).toEqual(SUDO_TOOLS);
    for (const one of ofPath) {
      expectError(one, failedText(one.tool, path, `REFUSED: a folder in the path ${path} is a symlink; the real path is ${real}. Give the real path.`));
    }
  }
});

Then(
  /^for `ssh_put_sudo` to example-host-2:(\/\S+), where `\/home\/example-user\/app` is a symlink to `\/etc`, the error is:$/,
  (world: TransferWorld, path: string, error: DocString) => {
    expectError(onlyOne(world.tried.filter((one) => one.tool === "ssh_put_sudo" && one.path === path), path), error.toString());
  },
);
