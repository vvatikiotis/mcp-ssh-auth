/** Entry point: a harness starts this process and talks MCP to it over stdio. */
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { controlDirPath } from "./control-dir.ts";
import { homeFolderProblem } from "./home-folder.ts";
import { serveStdio } from "./stdio.ts";

// Before anything else: the only problem that stops the MCP server from starting. exitCode, not exit(), so that the
// error reaches stderr even where writes to a pipe are asynchronous (macOS).
const problem = homeFolderProblem(process.env.HOME, userInfo().homedir);
if (problem !== undefined) {
  process.stderr.write(`${problem}\n`);
  process.exitCode = 1;
} else {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("ssh-secrets-mcp needs a POSIX system (macOS).");

  await serveStdio({
    configFile: join(homedir(), ".config", "ssh-secrets-mcp", "config.yaml"),
    passStore: join(homedir(), ".password-store"),
    controlDir: controlDirPath(uid),
  });
}
