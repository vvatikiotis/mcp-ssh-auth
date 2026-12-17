/**
 * SPEC.md "Tools and default approvals": a Connection that vanished fails the call, and ssh does not log in again by
 * any method. Every ssh call that is not the master goes through the master's control socket; when the socket is gone,
 * ssh would fall back to a connection of its own. These calls must not reach the Host, or a jump host, at all.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sshEnv } from "../src/connections.ts";
import { runProcess } from "../src/run-process.ts";
import { remoteArgs } from "../src/ssh-args.ts";
import { SSH_BIN } from "../src/ssh-config.ts";
import { startSshd, type TestSshd } from "./sshd.ts";

let sshd: TestSshd;
let dir: string;
beforeAll(async () => {
  sshd = await startSshd();
  dir = await mkdtemp("/tmp/sst-nofb.");
});
afterAll(async () => {
  await sshd.stop();
  await rm(dir, { recursive: true, force: true });
});

/** TCP connections and logins the test sshd has seen so far, from its log. */
const seen = async () => {
  // sshd writes its log lines asynchronously; give the last one a moment.
  await new Promise((r) => setTimeout(r, 300));
  const log = await readFile(join(sshd.dir, "sshd.log"), "utf8").catch(() => "");
  const lines = log.split("\n");
  return {
    connections: lines.filter((l) => /Connection from /.test(l)).length,
    logins: lines.filter((l) => /Accepted /.test(l)).length,
  };
};

describe.each([
  ["a direct Route", ""],
  ["a ProxyJump Route", "  ProxyJump jump"],
  ["a ProxyCommand Route", "  ProxyCommand /usr/bin/ssh -F CONFIG -W %h:%p jump"],
])("a remote command through a missing master, on %s", (_name, extra) => {
  test("fails without connecting to the Host or a jump host", async () => {
    const config = join(dir, `ssh_config_${Math.random().toString(36).slice(2)}`);
    await writeFile(config, sshd.hostBlock("jump") + sshd.hostBlock("example-host-4", { extra: extra.replace("CONFIG", config) }));
    const before = await seen();
    const result = await Effect.runPromise(
      runProcess(
        SSH_BIN,
        remoteArgs({ configFile: config, controlPath: join(dir, "no-such-socket"), loginUser: sshd.user, alias: "example-host-4" }, "echo ran"),
        { env: sshEnv(process.env), timeoutMs: 15_000, warn: () => {} },
      ),
    );
    expect(result.code).toBe(255);
    expect(result.out).not.toContain("ran\n");
    expect(await seen()).toEqual(before);
  });
});
