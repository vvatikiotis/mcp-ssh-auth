/** Shell command text for the Host. */

/** One shell word in single quotes: the shell takes it literally. */
export const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** One shell word, for a command the Operator copies: as it is when the shell takes it literally, else in single quotes. */
export const shellWord = (s: string) => (/^[A-Za-z0-9_./@%+=:,-]+$/.test(s) ? s : shQuote(s));

const sudoInvocation = (command: string) =>
  `/usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/sudo -S -k -p '' -- /bin/sh -c ${shQuote(`exec </dev/null; ${command}`)}`;

/**
 * `command` through sudo, with the sudo password on stdin. `exec` and absolute paths, so a `sudo` or `env` function,
 * alias or planted program in the Login user's shell files does not get the password; `-k` asks for the password
 * every time, `-p ''` prints no prompt. The inner shell replaces its stdin with /dev/null before the command runs,
 * so the command cannot read the password, also when sudo does not ask for it (`NOPASSWD`).
 */
export const sudoCommand = (command: string) => `exec ${sudoInvocation(command)}`;

/**
 * `command` through sudo as in `sudoCommand`, but run by the Login user's `/bin/sh`, which then runs `after` as the
 * Login user, also when the Connection vanished, and exits with sudo's exit status. The outer `exec` and the absolute
 * paths stay, so the Login user's shell files still never see the password: a non-interactive `/bin/sh` reads none.
 */
export const sudoThen = (command: string, after: string) =>
  `exec /bin/sh -c ${shQuote(`${sudoInvocation(command)}; s=$?; ${after}; exit $s`)}`;
