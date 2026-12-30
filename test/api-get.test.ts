/**
 * api_get with a bearer API profile whose `pass` entry cannot be read. The local test sshd is the Host; a small HTTP
 * server on its loopback is the API.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { connectExampleHost4, startApiFixture, startTestApi, type TestApi } from "./api-server.ts";
import { type Fixture, textOf } from "./fixture.ts";
import { startSshd, type TestSshd } from "./sshd.ts";

let sshd: TestSshd;
let api: TestApi;
let scratch: string;

beforeAll(async () => {
  sshd = await startSshd();
  scratch = await mkdtemp(join(tmpdir(), "sst-api-"));
  api = await startTestApi();
});
afterAll(async () => {
  await api.stop();
  await sshd.stop();
  await rm(scratch, { recursive: true, force: true });
});

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
  api.reset();
});

const startWith = async (passPath: string) => {
  const profile = `  app:\n    host: example-host-4\n    base_url: http://localhost:${api.port}\n    auth: { type: bearer, entry: api/app }\n    deny_paths: []\n`;
  fixture = await startApiFixture(sshd, passPath, profile);
  await connectExampleHost4(fixture, sshd);
  return fixture;
};

describe("an entry pass cannot read", () => {
  test("fails the call, naming the entry and the command with which the Operator sees why; nothing is sent", async () => {
    const folder = await mkdtemp(join(scratch, "failing-"));
    const failing = join(folder, "pass");
    await writeFile(failing, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const f = await startWith(failing);
    const result = await f.callTool("api_get", { profile: "app", path: "/x" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `pass could not read entry api/app (exit 1). The Operator sees why with: PASSWORD_STORE_DIR=${f.passStore} pass show api/app > /dev/null. Nothing was sent.`,
    );
    expect(api.seen).toHaveLength(0);
  });
});
