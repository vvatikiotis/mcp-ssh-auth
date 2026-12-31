/**
 * What the step files of `features/tools.feature` share: a valid call of each of the MCP server's tools, and a watch on
 * the programs that the MCP server starts.
 */
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { expect, vi } from "vitest";
import { type TestApi, startApiFixture } from "../api-server.ts";
import type { DockerSshd } from "../docker-sshd.ts";
import { type Fixture, onLocal } from "../fixture.ts";
import type { TestSshd } from "../sshd.ts";
import { configOf } from "./config-include.ts";
import { apiProfile, type ProgramsWorld, programsOf } from "./example-hosts.ts";
import { localSshd, type ScenarioWorld, testApi } from "./servers.ts";

export interface Started {
  readonly args: ReadonlyArray<string>;
  /** What it wrote to stderr so far. */
  readonly stderr: () => string;
  /** Whether it ended. */
  readonly ended: () => boolean;
  /** Whether it ended and its output is closed: the MCP server reads no more of it. */
  readonly closed: () => boolean;
}

export interface ProgramWatch {
  /** Every program that ran with `spawn` so far, in order: all but `ssh -G`. */
  readonly started: ReadonlyArray<Started>;
  /** How many programs started so far, `ssh -G` included. */
  readonly count: () => number;
  /** From now on, a program for whose arguments `instead` gives a shell script is that script. */
  readonly replace: (instead: (args: ReadonlyArray<string>) => string | undefined) => void;
  /** From now on, the OS refuses to start a program for whose arguments `code` gives one of its error codes. */
  readonly refuse: (code: (args: ReadonlyArray<string>) => RefusalCode | undefined) => void;
}

/** Why the OS starts no program: no room for another process, an environment that is too long, or too many open files. */
export type RefusalCode = "EAGAIN" | "E2BIG" | "EMFILE";

/** Watch the programs that the MCP server starts, until the scenario ends. */
export const watchPrograms = (world: ScenarioWorld): ProgramWatch => {
  const started: Started[] = [];
  let scriptFor: (args: ReadonlyArray<string>) => string | undefined = () => undefined;
  let refusalOf: (args: ReadonlyArray<string>) => RefusalCode | undefined = () => undefined;
  const { spawn } = childProcess;
  const execFiles = vi.spyOn(childProcess, "execFile");
  const spawns = vi.spyOn(childProcess, "spawn").mockImplementation((program, args, options) => {
    const refusal = refusalOf(args);
    if (refusal === "E2BIG") return spawn(program, args, { ...options, env: { ...options.env, SST_TOO_LONG: "x".repeat(3_000_000) } });
    if (refusal === "EAGAIN") {
      const missing = spawn("/nonexistent/program", args, options);
      return missing.on("error", (error) => Object.assign(error, { code: refusal, message: `spawn ${program} ${refusal}` }));
    }
    if (refusal === "EMFILE") {
      const withoutStreams = new childProcess.ChildProcess();
      const error = Object.assign(new Error(`spawn ${program} ${refusal}`), { code: refusal, syscall: `spawn ${program}`, path: program });
      process.nextTick(() => withoutStreams.emit("error", error));
      return withoutStreams;
    }
    const script = scriptFor(args);
    const child = script === undefined ? spawn(program, args, options) : spawn("/bin/sh", ["-c", script], options);
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    let ended = false;
    let closed = false;
    child.on("exit", () => (ended = true));
    child.on("close", () => (closed = true));
    started.push({ args, stderr: () => stderr, ended: () => ended, closed: () => closed });
    return child;
  });
  syncBuiltinESMExports();
  world.context.onTestFinished(() => {
    spawns.mockRestore();
    execFiles.mockRestore();
    syncBuiltinESMExports();
  });
  return {
    started,
    count: () => started.length + execFiles.mock.calls.length,
    replace: (instead) => {
      scriptFor = instead;
    },
    refuse: (code) => {
      refusalOf = code;
    },
  };
};

export interface LocalServer {
  readonly f: Fixture;
  readonly local: TestSshd;
  readonly api: TestApi;
}

/** An MCP server with the API profile `app` on example-host-4, the local test sshd, whose block holds `lines` too. */
export const startOnLocalSshd = async (world: ProgramsWorld, lines: ReadonlyArray<string>): Promise<LocalServer> => {
  const [local, api, programs] = await Promise.all([localSshd(), testApi(), programsOf(world)]);
  api.reset();
  const pass = await programs.add("own-pass", "pass");
  const extra = lines.map((line) => `  ${line}`).join("\n");
  const f = await startApiFixture(local, pass, apiProfile(api.port), { sshConfig: local.hostBlock("example-host-4", { extra }) });
  world.context.onTestFinished(() => f.close());
  return { f, local, api };
};

/** Replace `from`, which must be there, in the `~/.ssh/config` of the scenario. */
export const replaceInSshConfig = async (f: Fixture, from: string, to: string) => {
  const text = await onLocal((fs) => fs.readFileString(configOf(f)));
  expect(text).toContain(from);
  await onLocal((fs) => fs.writeFileString(configOf(f), text.replace(from, to)));
};

/** How many connections the Docker sshd's log shows so far. */
export const loginsSeen = (docker: DockerSshd) => docker.log().split("\n").filter((line) => /Accepted |\[preauth\]/.test(line)).length;

interface Target {
  readonly host: string;
  readonly address: string;
  readonly rootHost: string;
  readonly profile: string;
  readonly remote: string;
}

/** For each of the MCP server's tools, only the arguments that it needs. */
export const neededArguments = ({ host, address, rootHost, profile, remote }: Target) => ({
  ssh_hosts: {},
  ssh_connect: { host, address },
  ssh_connect_root: { host: rootHost, address },
  ssh_run: { host, command: "id -un" },
  ssh_run_sudo: { host, command: "id -un" },
  ssh_put: { host, local_path: "upload", remote_path: `${remote}/put` },
  ssh_get: { host, remote_path: "/etc/hosts", local_path: "got" },
  ssh_put_sudo: { host, local_path: "upload", remote_path: `${remote}/put-sudo` },
  ssh_get_sudo: { host, remote_path: "/etc/shadow", local_path: "got-sudo" },
  ssh_close: { host },
  api_get: { profile, path: "/a" },
  api_write: { profile, method: "POST", path: "/a" },
});

export const SUDO_TOOLS = ["ssh_run_sudo", "ssh_put_sudo", "ssh_get_sudo"] as const;

/** The tools whose prompt in pi offers no allowance for the session. */
export const ONCE_ONLY: ReadonlyArray<string> = [...SUDO_TOOLS, "ssh_connect_root"];

/** The tools that need an open Connection. */
export const TOOLS_ON_A_CONNECTION = ["ssh_run", "ssh_put", "ssh_get", ...SUDO_TOOLS, "api_get", "api_write"] as const;

/** The error of a call on `host` without an open Connection. */
export const notOpen = (host: string) =>
  `No Connection to '${host}' is open. Call ssh_connect (or ssh_connect_root for a root Login user) first.`;
