/**
 * What the API tests share: a small HTTP server on the test sshd's loopback that plays the API and records each
 * request, a fake `pass` that prints a chosen entry, and an MCP server whose config file names both.
 */
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TLSSocket } from "node:tls";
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
  /** Over TLS, the SNI value that the client sent; false for none. */
  readonly servername?: string | false | null;
}

export type Respond = (req: SeenRequest, res: ServerResponse) => void;

/** What an API got, and how it answers: each request with `respond`, once its whole body has arrived. */
export interface RecordedApi {
  readonly seen: SeenRequest[];
  respond: Respond;
  /** Requests whose connection closed before an answer. */
  readonly aborted: SeenRequest[];
  /** Forget the requests seen, and answer with the default `respond` again. */
  readonly reset: () => void;
}

/** An API on a port of the loopback. */
export interface TestApi extends RecordedApi {
  readonly port: number;
  readonly stop: () => Promise<void>;
}

/** Answers every request with 200 and `ok`. */
export const answerOk: Respond = (_req, res) => res.end("ok");

/** An API that no server listens for yet: `listener` is for an HTTP or HTTPS server. */
export const recordRequests = (defaultRespond: Respond) => {
  const seen: SeenRequest[] = [];
  const aborted: SeenRequest[] = [];
  const api: RecordedApi = {
    seen,
    aborted,
    respond: defaultRespond,
    reset: () => {
      seen.length = 0;
      aborted.length = 0;
      api.respond = defaultRespond;
    },
  };
  const listener = (req: IncomingMessage, res: ServerResponse) => {
    const request: SeenRequest = {
      method: req.method ?? "",
      url: req.url ?? "",
      headers: req.headers,
      body: "",
      ...(req.socket instanceof TLSSocket && { servername: req.socket.servername }),
    };
    seen.push(request);
    res.on("close", () => {
      if (!res.writableFinished) aborted.push(request);
    });
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (request.body += chunk));
    req.on("end", () => api.respond(request, res));
  };
  return { api, listener };
};

export async function startTestApi(defaultRespond: Respond = answerOk): Promise<TestApi> {
  const { api, listener } = recordRequests(defaultRespond);
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(api, {
    port: (server.address() as AddressInfo).port,
    stop: async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  });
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
