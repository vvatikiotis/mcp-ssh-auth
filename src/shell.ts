/** Shell command text for the Host. */

/** One shell word in single quotes: the shell takes it literally. */
export const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * `command` through sudo, with the sudo password on stdin. `exec` and absolute paths, so a `sudo` or `env` function,
 * alias or planted program in the Login user's shell files does not get the password; `-k` asks for the password
 * every time, `-p ''` prints no prompt. The inner shell replaces its stdin with /dev/null before the command runs,
 * so the command cannot read the password, also when sudo does not ask for it (`NOPASSWD`).
 */
export const sudoCommand = (command: string) =>
  `exec /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/sudo -S -k -p '' -- /bin/sh -c ${shQuote(`exec </dev/null; ${command}`)}`;
