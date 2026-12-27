/**
 * How the tests start `src/main.ts` as a harness does, with a temporary folder as the account's home folder. The real
 * one comes from the passwd entry, which HOME does not change: the MCP server reads it through `userInfo`, and ssh to
 * find ~/.ssh/config. So the Operator's own files are never read.
 */
import { join } from "node:path";

/** Node arguments that make the folder in HOME the account's home folder, for `userInfo` and for the ssh that reads ~/.ssh/config. */
export const ACCOUNT_HOME_IS_HOME: ReadonlyArray<string> = [
  "--import",
  `data:text/javascript,${encodeURIComponent(`
    import childProcess from "node:child_process";
    import { existsSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import os from "node:os";
    const home = process.env.HOME;
    const { userInfo } = os;
    os.userInfo = (options) => ({ ...userInfo(options), homedir: home });
    const { execFile, spawn } = childProcess;
    const config = existsSync(home + "/.ssh/config") ? home + "/.ssh/config" : "none";
    const fromHome = (file, args) => (file === "/usr/bin/ssh" ? ["-F", config, ...args] : args);
    childProcess.execFile = (file, args, ...rest) => execFile(file, fromHome(file, args), ...rest);
    childProcess.spawn = (file, args, ...rest) => spawn(file, fromHome(file, args), ...rest);
    syncBuiltinESMExports();
  `)}`,
];

/** The entry point a harness starts. */
export const MAIN = join(import.meta.dirname, "..", "src", "main.ts");
