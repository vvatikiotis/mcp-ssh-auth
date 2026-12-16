/**
 * The home folders the MCP server does not start in. ssh expands `~`, and a path relative to `~/.ssh`, under `$HOME`
 * (OpenSSH 10.2) or the home folder of the Operator's account (other builds), and a glob reads glob characters, a
 * backslash and characters outside ASCII differently from platform to platform.
 */

/** What a character that ssh may expand differently is, or undefined for any other character. */
const kindOf = (char: string): string | undefined => {
  if (char === "*" || char === "?" || char === "[") return "a glob character";
  if (char === "\\") return "a backslash";
  const code = char.codePointAt(0);
  if (code !== undefined && code > 0x7f) return "a character outside ASCII";
  return undefined;
};

/** The Operator's fix, from Operator-Guide.md. */
const WHAT_TO_DO =
  'Use an account whose home folder path holds none of *, ?, [, a backslash or a character outside ASCII, and leave HOME set to it (Operator-Guide.md, "Home folder").';

/**
 * The error that stops the MCP server from starting, naming the folder and its first character that ssh may expand
 * differently; undefined if neither `$HOME` (unset: undefined) nor the account's home folder holds one.
 */
export const homeFolderProblem = (home: string | undefined, accountHome: string): string | undefined => {
  for (const folder of [home, accountHome]) {
    if (folder === undefined) continue;
    for (const char of folder) {
      const kind = kindOf(char);
      if (kind !== undefined) {
        return `ssh-secrets-mcp cannot run with the home folder ${folder}: its path holds '${char}', ${kind}, which ssh may expand differently from platform to platform. ${WHAT_TO_DO}`;
      }
    }
  }
  return undefined;
};
