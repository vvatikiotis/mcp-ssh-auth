/** Entry point: a harness starts this process and talks MCP to it over stdio. */
import { userInfo } from "node:os";
import { join } from "node:path";
import { controlDirPath } from "./control-dir.ts";
import { homeFolderProblem } from "./home-folder.ts";
import { serveStdio } from "./stdio.ts";

/**
 * Stop the MCP server from starting: exitCode, not exit(), so that the error reaches stderr even where writes to a pipe
 * are asynchronous (macOS).
 */
const refuseToStart = (problem: string) => {
  process.stderr.write(`${problem}\n`);
  process.exitCode = 1;
};

const keepDebuggerClosed = () => {};
process.on("SIGUSR1", keepDebuggerClosed);

// The problems that stop the MCP server from starting, no user id first, then the home folders.
const uid = process.getuid?.();
if (uid === undefined) {
  refuseToStart(
    `ssh-secrets-mcp cannot run on ${process.platform}: the operating system gives it no user id, which it needs for the control socket folder. Version 1 runs on macOS only.`,
  );
} else {
  const env = process.env;
  const account = userInfo();
  const problem = homeFolderProblem(env.HOME, account.homedir);
  if (problem !== undefined) {
    refuseToStart(problem);
  } else {
    await serveStdio({
      configFile: join(account.homedir, ".config", "ssh-secrets-mcp", "config.yaml"),
      passStore: join(account.homedir, ".password-store"),
      home: account.homedir,
      localUser: account.username,
      controlDir: controlDirPath(uid),
      env,
      warn: (line) => process.stderr.write(`${line}\n`),
    });
  }
}
