/** Entry point: a harness starts this process and talks MCP to it over stdio. */
import { homedir } from "node:os";
import { join } from "node:path";
import { controlDirPath } from "./control-dir.ts";
import { serveStdio } from "./stdio.ts";

const uid = process.getuid?.();
if (uid === undefined) throw new Error("ssh-secrets-mcp needs a POSIX system (macOS).");

await serveStdio({
  configFile: join(homedir(), ".config", "ssh-secrets-mcp", "config.yaml"),
  passStore: join(homedir(), ".password-store"),
  controlDir: controlDirPath(uid),
});
