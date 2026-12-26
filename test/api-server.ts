/**
 * What the API tests share: a small HTTP server on the test sshd's loopback that plays the API and records each
 * request, a fake `pass` that prints a chosen entry, and an MCP server whose config file names both.
 */
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { type Fixture, type FixtureOptions, startFixture, textOf } from "./fixture.ts";
import type { TestSshd } from "./sshd.ts";

/** A GUI pinentry in the fixture's ~/.gnupg/gpg-agent.conf, so reading is allowed. */
export const GUI_PINENTRY = "pinentry-program /opt/homebrew/bin/pinentry-mac\n";

export interface SeenRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  body: string;
}

export type Respond = (req: SeenRequest, res: ServerResponse) => void;

/** The API: answers each request with `respond` once its whole body has arrived, and records what it got. */
export interface TestApi {
  readonly port: number;
  readonly seen: SeenRequest[];
  respond: Respond;
  /** Requests whose connection closed before an answer. */
  readonly aborted: SeenRequest[];
  /** Forget the requests seen, and answer with the default `respond` again. */
  readonly reset: () => void;
  readonly stop: () => Promise<void>;
}

/** Answers every request with 200 and `ok`. */
export const answerOk: Respond = (_req, res) => res.end("ok");

export async function startTestApi(defaultRespond: Respond = answerOk): Promise<TestApi> {
  const seen: SeenRequest[] = [];
  const aborted: SeenRequest[] = [];
  const server = createServer((req, res) => {
    const request: SeenRequest = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: "" };
    seen.push(request);
    res.on("close", () => {
      if (!res.writableFinished) aborted.push(request);
    });
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (request.body += chunk));
    req.on("end", () => api.respond(request, res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const api: TestApi = {
    port: (server.address() as AddressInfo).port,
    seen,
    aborted,
    respond: defaultRespond,
    reset: () => {
      seen.length = 0;
      aborted.length = 0;
      api.respond = defaultRespond;
    },
    stop: async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
  return api;
}

/** A fake `pass` in a new folder under `dir`: it records its arguments, and prints `output` exactly. */
export async function fakePass(dir: string, output: string) {
  const folder = await mkdtemp(join(dir, "bin-"));
  const path = join(folder, "pass");
  await writeFile(join(folder, "output"), output);
  await writeFile(path, `#!/bin/sh\necho "$*" >> '${folder}/runs'\ncat '${folder}/output'\n`);
  await chmod(path, 0o755);
  const runs = async () => (await readFile(join(folder, "runs"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { path, runs };
}

/** Run `use` with the path of a fake `pass` that prints `output` exactly, then remove it. */
export async function withFakePass<A>(output: string, use: (passPath: string) => Promise<A>): Promise<A> {
  const dir = await mkdtemp(join(tmpdir(), "sst-pass-"));
  try {
    return await use((await fakePass(dir, output)).path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * An MCP server whose Allowlist holds `example-host-4` (the test sshd), whose `pass` is `passPath`, and whose `api:` section is
 * `api` (indented under it). Not connected yet.
 */
export const startApiFixture = (sshd: TestSshd, passPath: string, api: string, options: Partial<FixtureOptions> = {}) =>
  startFixture({
    config: `hosts:\n  example-host-4: { sudo: false }\npass_path: ${passPath}\napi:\n${api}`,
    sshConfig: sshd.hostBlock("example-host-4"),
    gpgAgentConf: GUI_PINENTRY,
    ...options,
  });

/** Open the Connection to `example-host-4`. */
export const connectExampleHost4 = async (f: Fixture, sshd: TestSshd) => {
  const connected = await f.callTool("ssh_connect", { host: "example-host-4", address: sshd.address });
  expect(textOf(connected)).toMatch(/^Connected to 'example-host-4'/);
};
