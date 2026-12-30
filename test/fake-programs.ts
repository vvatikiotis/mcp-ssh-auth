/** Fake `pass` and `gpg` programs that print a chosen entry, and record how each run of them was made. */
import { join } from "node:path";
import { Effect } from "effect";
import { onLocal } from "./fixture.ts";

export interface ProgramRun {
  /** The path the program was run by. */
  readonly calledAs: string;
  /** Its arguments, with one space between them. */
  readonly args: string;
  readonly pid: number;
  /** Its whole environment, but for the variables a shell sets itself. */
  readonly env: Readonly<Record<string, string>>;
  /** What the first folder of its `PATH` held: each name, and for a link where it leads, as `gpg -> /usr/bin/gpg`. */
  readonly firstPathFolder: ReadonlyArray<string>;
}

export interface FakePrograms {
  /** The folder that holds the programs' folders. */
  readonly dir: string;
  /** Add a program in the subfolder `folder` of `dir`; returns its path. */
  readonly add: (folder: string, name: "pass" | "gpg" | "gpg2") => Promise<string>;
  /** From now on, each run waits `delayS` seconds, then prints `output` exactly. */
  readonly answer: (output: string, delayS: number) => Promise<void>;
  /** Every run so far, in order. */
  readonly runs: () => Promise<ReadonlyArray<ProgramRun>>;
  readonly remove: () => Promise<void>;
}

const SET_BY_THE_SHELL = ["PWD", "OLDPWD", "SHLVL", "_"];

const script = (dir: string) => `#!/bin/sh
n=0
for run in "${dir}/runs"/*; do n=$((n + 1)); done
while ! /bin/mkdir "${dir}/runs/$n" 2>/dev/null; do n=$((n + 1)); done
run="${dir}/runs/$n"
/usr/bin/env > "$run/env"
printf '%s' "$0" > "$run/calledAs"
printf '%s' "$*" > "$run/args"
printf '%s' "$$" > "$run/pid"
first=\${PATH%%:*}
for file in "$first"/* "$first"/.[!.]*; do
  if [ -L "$file" ]; then
    echo "\${file##*/} -> $(/usr/bin/readlink "$file")"
  elif [ -e "$file" ]; then
    echo "\${file##*/}"
  fi
done > "$run/firstPathFolder"
: > "$run/recorded"
/bin/sleep "$(/bin/cat "${dir}/delay")"
/bin/cat "${dir}/output"
`;

const lines = (text: string) => text.split("\n").filter(Boolean);

const envOf = (text: string) =>
  Object.fromEntries(
    lines(text)
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const)
      .filter(([name]) => !SET_BY_THE_SHELL.includes(name)),
  );

/** An empty set of programs, whose runs print nothing until `answer` says what. */
export const startFakePrograms = async (): Promise<FakePrograms> => {
  const dir = await onLocal((fs) => Effect.flatMap(fs.makeTempDirectory({ prefix: "sst-programs-" }), fs.realPath));
  const answer = (output: string, delayS: number) =>
    onLocal((fs) =>
      Effect.andThen(fs.writeFileString(join(dir, "output"), output), fs.writeFileString(join(dir, "delay"), String(delayS))),
    );
  await onLocal((fs) => fs.makeDirectory(join(dir, "runs")));
  await answer("", 0);
  return {
    dir,
    answer,
    add: (folder, name) =>
      onLocal((fs) =>
        Effect.gen(function* () {
          const path = join(dir, folder, name);
          yield* fs.makeDirectory(join(dir, folder), { recursive: true });
          yield* fs.writeFileString(path, script(dir), { mode: 0o755 });
          return path;
        }),
      ),
    runs: () =>
      onLocal((fs) =>
        Effect.gen(function* () {
          const recorded = yield* Effect.filter(yield* fs.readDirectory(join(dir, "runs")), (n) => fs.exists(join(dir, "runs", n, "recorded")));
          return yield* Effect.forEach(
            recorded.sort((a, b) => Number(a) - Number(b)),
            (n) =>
              Effect.gen(function* () {
                const read = (file: string) => fs.readFileString(join(dir, "runs", n, file));
                return {
                  calledAs: yield* read("calledAs"),
                  args: yield* read("args"),
                  pid: Number(yield* read("pid")),
                  env: envOf(yield* read("env")),
                  firstPathFolder: lines(yield* read("firstPathFolder")).sort(),
                };
              }),
          );
        }),
      ),
    remove: () => onLocal((fs) => fs.remove(dir, { recursive: true, force: true })),
  };
};
