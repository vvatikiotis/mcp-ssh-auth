/**
 * The home folders the MCP server does not start in. ssh expands `~`, and a path relative to `~/.ssh`, under `$HOME`
 * (OpenSSH 10.2) or the home folder of the Operator's account (other builds), and a glob reads glob characters, a
 * backslash and characters outside ASCII differently from platform to platform. ssh, pass and the MCP server read some
 * files under `$HOME` and some under the account's home folder, so the two must be the same folder.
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

/** `path` with `.`, `..` and trailing slashes removed, links not followed. */
const plain = (path: string): string => {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "" && part !== ".") parts.push(part);
  }
  return `${path.startsWith("/") ? "/" : ""}${parts.join("/")}`;
};

/** The error for the first character in `folder` that ssh may expand differently, or undefined if it holds none. */
const characterProblem = (folder: string): string | undefined => {
  for (const char of folder) {
    const kind = kindOf(char);
    if (kind !== undefined) {
      return `ssh-secrets-mcp cannot run with the home folder ${folder}: its path holds '${char}', ${kind}, which ssh may expand differently from platform to platform. ${WHAT_TO_DO}`;
    }
  }
  return undefined;
};

/**
 * The error that stops the MCP server from starting, or undefined: first, the folder and its first character that ssh
 * may expand differently, in `$HOME` (unset: undefined) or the account's home folder; then a `$HOME` that is not the
 * account's home folder, compared as paths with `.`, `..` and trailing slashes removed, links not followed.
 */
export const homeFolderProblem = (home: string | undefined, accountHome: string): string | undefined => {
  for (const folder of [home, accountHome]) {
    if (folder === undefined) continue;
    const problem = characterProblem(folder);
    if (problem !== undefined) return problem;
  }
  if (home !== undefined && plain(home) !== plain(accountHome)) {
    return `ssh-secrets-mcp cannot run with HOME=${home}: the home folder of the Operator's account is ${accountHome}. ssh, pass and the MCP server would read some files under one and some under the other. Leave HOME set to ${accountHome} (Operator-Guide.md, "Home folder").`;
  }
  return undefined;
};
