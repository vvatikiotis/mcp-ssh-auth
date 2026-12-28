/**
 * How the tests start `src/main.ts` as a harness does, with a temporary folder as the account's home folder. The real
 * one comes from the passwd entry, which HOME does not change: the MCP server reads it through `userInfo`, and ssh to
 * find ~/.ssh/config. So the Operator's own files are never read.
 */
import { join } from "node:path";

/** Node arguments that run `script`, a module, before the process's entry point. */
export const importing = (script: string): ReadonlyArray<string> => ["--import", `data:text/javascript,${encodeURIComponent(script)}`];

const accountHomeIs = (home: string) => `
    import childProcess from "node:child_process";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import os from "node:os";
    const home = ${home};
    const { userInfo } = os;
    os.userInfo = (options) => ({ ...userInfo(options), homedir: home });
    const config = () => (fs.existsSync(home + "/.ssh/config") ? home + "/.ssh/config" : "none");
    const fromHome = (file, args) => (file === "/usr/bin/ssh" ? ["-F", config(), ...args] : args);
    for (const name of ["execFile", "spawn"]) {
      const run = childProcess[name];
      childProcess[name] = (file, args, ...rest) => run(file, fromHome(file, args), ...rest);
    }
    syncBuiltinESMExports();
  `;

/** Node arguments that make the folder in HOME the account's home folder, for `userInfo` and for the ssh that reads ~/.ssh/config. */
export const ACCOUNT_HOME_IS_HOME: ReadonlyArray<string> = importing(accountHomeIs("process.env.HOME"));

/** What the operating system tells `src/main.ts` of the machine and of the Operator's account. */
export interface Machine {
  readonly accountHome: string;
  /**
   * The user id, with which the MCP server names its control socket folder: one that no account has keeps a test out of
   * the Operator's own folder. The files of the OS user that runs the tests belong to it. `undefined`: the OS gives none.
   */
  readonly uid: number | undefined;
  readonly platform: string;
  /** A file that gets one line for each ssh the MCP server spawns: its arguments, as JSON. */
  readonly sshRuns: string;
}

/** Node arguments that start `src/main.ts` on `machine`. */
export const onMachine = ({ accountHome, ...machine }: Machine): ReadonlyArray<string> =>
  importing(`${accountHomeIs(JSON.stringify(accountHome))}
    const { uid, platform, sshRuns } = ${JSON.stringify(machine)};
    const { lstat } = fs;
    const { spawn } = childProcess;
    const ownUid = process.getuid();
    fs.lstat = (path, ...rest) => {
      const done = rest.pop();
      lstat(path, ...rest, (error, stats) => {
        if (stats !== undefined && Number(stats.uid) === ownUid) stats.uid = typeof stats.uid === "bigint" ? BigInt(uid) : uid;
        done(error, stats);
      });
    };
    childProcess.spawn = (file, args, ...rest) => {
      if (file === "/usr/bin/ssh") fs.appendFileSync(sshRuns, JSON.stringify(args) + "\\n");
      return spawn(file, args, ...rest);
    };
    process.getuid = uid === undefined ? undefined : () => uid;
    Object.defineProperty(process, "platform", { value: platform });
    syncBuiltinESMExports();
  `);

/** Node arguments that end the process as a bug does, with an uncaught error, when it gets SIGUSR2. */
export const CRASHES_ON_SIGUSR2: ReadonlyArray<string> = importing(`
    process.on("SIGUSR2", () => {
      throw new Error("a bug in the MCP server");
    });
  `);

/** Node arguments that keep every program from starting: an environment too long for the OS, set in the process itself. */
export const NO_PROGRAM_STARTS: ReadonlyArray<string> = importing(`process.env.SST_TOO_LONG = "x".repeat(3_000_000);`);

/**
 * Node arguments with which Effect makes a wrong JSON Schema from the arguments of `ssh_run`, as a bug in the MCP
 * server's Schema could: `wrong` replaces the keys it gives in that JSON Schema.
 */
export const wrongJsonSchema = (wrong: { readonly properties?: unknown; readonly required?: unknown }): ReadonlyArray<string> =>
  importing(`
    import { registerHooks } from "node:module";
    const wrapped = (url) => "data:text/javascript," + encodeURIComponent(\`
      import * as effect from "\${url}";
      export * from "\${url}";
      export const Schema = {
        ...effect.Schema,
        toJsonSchemaDocument: (schema) => {
          const document = effect.Schema.toJsonSchemaDocument(schema);
          const { command } = document.schema.properties ?? {};
          return command === undefined ? document : { ...document, schema: { ...document.schema, ...${JSON.stringify(wrong)} } };
        },
      };
    \`);
    registerHooks({
      resolve: (specifier, context, nextResolve) => {
        const resolved = nextResolve(specifier, context);
        const byToolArgs = specifier === "effect" && context.parentURL?.endsWith("/src/tool-args.ts");
        return byToolArgs ? { url: wrapped(resolved.url), shortCircuit: true } : resolved;
      },
    });
  `);

/** The entry point a harness starts. */
export const MAIN = join(import.meta.dirname, "..", "src", "main.ts");
