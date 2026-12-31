/**
 * What the settings of Claude Code say about a file, for the tests of the shipped ones, as its documentation gives it
 * ("Read and Edit" of the permissions page, and `sandbox.filesystem` of the settings reference): in a `Read` or `Edit`
 * rule `//` starts an absolute path and `~/` one in the home folder, `*` stays inside a folder name and `/**` is
 * everything in a folder; a path of the sandbox covers all that is in it. Whether Claude Code obeys them is tried by
 * hand: `docs/macos-checks.md`.
 */
const inHome = (path: string, home: string) => path.replace(/^~(?=\/|$)/, home);

/** Whether a rule for `tool`, one of `rules`, matches the file `path`. */
export const ruleMatches = (rules: ReadonlyArray<string>, tool: "Read" | "Edit", path: string, home: string): boolean =>
  rules.some((rule) => {
    const pattern = new RegExp(`^${tool}\\((//|~/)(.+)\\)$`).exec(rule);
    if (pattern === null) return false;
    const start = pattern[1] === "//" ? "/" : `${home}/`;
    const names = `${start}${pattern[2]}`.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*?/g, (stars) => (stars === "**" ? ".+" : "[^/]*"));
    return new RegExp(`^${names}$`).test(path);
  });

/** Whether one of `places`, paths of the sandbox settings, is the file or folder `path` or a folder it is in. */
export const sandboxCovers = (places: ReadonlyArray<string>, path: string, home: string): boolean =>
  places.map((place) => inHome(place, home)).some((place) => path === place || path.startsWith(`${place}/`));
