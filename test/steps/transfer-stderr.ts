/**
 * Step definitions of `features/transfer.feature`: another program prints on the Host's stderr during an upload. The Host
 * is example-host-2, the Docker sshd, with the real scripts.
 *
 * - NOISE holds the lines that the scripts print on stdout, with false values, then a piece of a line. In a text that joined
 *   both streams, the piece would stand before the script's next line, and the false lines before the true ones.
 * - The sudo password goes to one stream in two pieces, with text on the other stream between them: a text that joined both
 *   streams would not hold it.
 * - The noise comes just before the script prints a line, and the script waits, so that the MCP server reads the noise first.
 */
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { shQuote } from "../../src/shell.ts";
import { textOf } from "../fixture.ts";
import { HOST } from "./connect-hosts.ts";
import { connected, CREDENTIAL } from "./example-hosts.ts";
import {
  hook,
  NEVER_ABORTED,
  type PreparedPut,
  preparePut,
  put,
  PUT_TOOLS,
  remoteFile,
  startTransfers,
  type Step,
  step,
  STEPS,
  type TransferWorld,
  UPLOAD_STEP,
  worked,
} from "./transfer-calls.ts";
import { KINDS, written } from "./transfer-undo.ts";

const NOISE = ["", "upload /etc", "backup /etc/passwd", "existing-file false", "new-file false", `sha256 ${"0".repeat(64)}`, "a piece: "].join("\n");

const noisy = ({ pattern }: Step) => step(pattern, `printf %s ${shQuote(NOISE)} >&2; struck; sleep 0.3`);

const beforeNewFileLine = step((path) => `stat -c * -- ${path} *`, "");

const NOISY = {
  ssh_put: { existing: [STEPS.uploadChecked, STEPS.backupCopied, STEPS.written], new: [STEPS.uploadChecked, beforeNewFileLine, STEPS.written] },
  ssh_put_sudo: {
    existing: [UPLOAD_STEP, STEPS.uploadChecked, STEPS.backupCopied, STEPS.written],
    new: [UPLOAD_STEP, STEPS.uploadChecked, beforeNewFileLine, STEPS.written],
  },
};

const stepsOf = ({ tool, kind }: PreparedPut) => NOISY[tool][kind === "new" ? "new" : "existing"];

const upload = async (world: TransferWorld, prepared: PreparedPut, faults: ReadonlyArray<Step>) => {
  const { docker } = world;
  const hooks = faults.map((fault) => hook(docker, fault, prepared.target));
  const result = await put(world, prepared.tool, prepared.target, prepared.contents, NEVER_ABORTED);
  for (const one of hooks) await one.struck();
  return result;
};

Given(
  "another program prints on the Host's stderr during `ssh_put` or `ssh_put_sudo`, for example one that the Login user's `~\\/.bashrc` started in the background",
  async (world: TransferWorld) => {
    await startTransfers(world, {});
  },
);

Then(
  "the MCP server reads what its own scripts printed from stdout alone, so the result is the same as without that text",
  async (world: TransferWorld) => {
    const { docker } = world;
    for (const tool of PUT_TOOLS) {
      for (const kind of KINDS) {
        const name = `${tool}, ${kind}`;
        const [quiet, noise] = [await preparePut(world, { tool, kind }), await preparePut(world, { tool, kind })];
        const expected = await upload(world, { ...quiet, contents: noise.contents }, []);
        const result = await upload(world, noise, stepsOf(noise).map(noisy));
        worked(expected, name);
        worked(result, name);
        const fileName = ({ target }: PreparedPut) => target.slice(target.lastIndexOf("/") + 1);
        expect(textOf(result), name).toBe(textOf(expected).replaceAll(fileName(quiet), fileName(noise)));
        const after = remoteFile(docker, noise.target);
        expect(after, name).toEqual(written({ ...noise, after }));
      }
    }
  },
);

const [HALF, OTHER_HALF] = [CREDENTIAL.slice(0, 5), CREDENTIAL.slice(5)];

const splitBy = (stream: number, other: number) =>
  `struck; printf 'printed: ${HALF}' >&${stream}; sleep 0.3; printf 'noise' >&${other}; sleep 0.3; echo '${OTHER_HALF}' >&${stream}`;

const EXPOSED = [
  { prints: step(() => "shell *upload $u*", ""), exposedBy: /^SUDO PASSWORD EXPOSED: the output of the upload step on / },
  { prints: STEPS.backupCopied, exposedBy: /^SUDO PASSWORD EXPOSED: the output of sudo on / },
];

Then(
  "the search for the sudo password still covers both stdout and stderr \\(see `id-sudo-password-exposed` and `id-sudo-password-exposed-upload`)",
  async (world: TransferWorld) => {
    for (const { prints, exposedBy } of EXPOSED) {
      for (const [stream, other] of [[1, 2], [2, 1]] as const) {
        const prepared = await preparePut(world, { tool: "ssh_put_sudo", kind: "existing" });
        const result = await upload(world, prepared, [step(prints.pattern, splitBy(stream, other))]);
        expect(textOf(result), `on stream ${stream}`).toMatch(exposedBy);
        await connected(world.server, HOST);
      }
    }
  },
);
