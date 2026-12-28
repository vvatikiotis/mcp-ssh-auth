import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, onTestFinished, test } from "vitest";
import type { McpServerOptions } from "../src/server.ts";
import { onLocal } from "./fixture.ts";
import { startHarnessProcess } from "./harness-process.ts";

const closeFailsServer = join(import.meta.dirname, "stdio-server-close-fails.ts");

describe("an MCP server process that cannot close everything on exit", () => {
  test("writes one line to stderr, and still exits with 0", async () => {
    // Short: socket paths must fit the Unix socket limit.
    const dir = await onLocal((fs) => fs.makeTempDirectory({ directory: "/tmp", prefix: "sst-close." }));
    onTestFinished(() => onLocal((fs) => fs.remove(dir, { recursive: true, force: true })));
    const options: Omit<McpServerOptions, "env" | "warn"> = {
      configFile: join(dir, "config.yaml"),
      passStore: join(dir, "password-store"),
      controlDir: join(dir, "control"),
      home: dir,
      localUser: userInfo().username,
    };
    await onLocal((fs) => Effect.andThen(fs.writeFileString(options.configFile, "hosts: {}\n"), fs.makeDirectory(options.passStore)));
    const server = startHarnessProcess([closeFailsServer, JSON.stringify(options)], { HOME: dir, PATH: "/usr/bin:/bin", TMPDIR: tmpdir() });
    onTestFinished(server.stop);
    expect(await server.started, server.output.stderr).toBe(true);
    server.signal("SIGTERM");
    expect(await server.ended).toBe(0);
    expect(server.output.stderr).toBe("ssh-secrets-mcp: could not close everything on exit: stdio would not close\n");
  });
});
