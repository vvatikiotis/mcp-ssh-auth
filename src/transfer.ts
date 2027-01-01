/**
 * `ssh_put` and `ssh_get` as the Login user, and `ssh_put_sudo` and `ssh_get_sudo` through sudo: one regular file
 * each way, through the open Connection. The file travels on the ssh command's stdin or stdout; a short shell script
 * on the Host checks the remote path, keeps a backup, writes the file in place and checks its SHA-256. Through sudo,
 * stdin carries the sudo password instead, so `ssh_put_sudo` first uploads the file as the Login user to a private
 * folder, and the script, run through sudo, copies it from there, reading it as the Login user.
 */
import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Clock, DateTime, Effect, FileSystem, Redacted } from "effect";
import type { SecureRandom } from "effect/crypto";
import {
  COMMAND_OUTCOME_UNKNOWN,
  type Connections,
  type FirstBackup,
  type HostRequest,
  type OpenConnection,
  sshEnv,
  sshReason,
  type Upload,
} from "./connections.ts";
import { ToolError, type ToolResult } from "./tool-result.ts";
import { type LocalPathRules, resolveLocalPath } from "./local-paths.ts";
import { cleanUp, codeOf, errorCode, isMissing, nodeError } from "./files.ts";
import { randomText } from "./random-text.ts";
import type { RunResult } from "./run-process.ts";
import { shQuote, sudoCommand, sudoThen } from "./shell.ts";
import { mustWithhold } from "./withheld.ts";
import { clientNotStarted, runRemote, type ConnectionHandle } from "./ssh-args.ts";

/** The largest file either tool moves, in bytes (100 MB). */
export const TRANSFER_MAX_BYTES = 100 * 1024 * 1024;
/** One transfer may take this long, in milliseconds: an upload's wait for another one, and both steps of `ssh_put_sudo`. */
export const TRANSFER_TIMEOUT_MS = 120_000;
/** Undoing a stopped `ssh_put` on the Host may take this long. */
const UNDO_TIMEOUT_MS = 30_000;
/** A new file's mode when `mode` is not given. */
const DEFAULT_MODE = "0644";
/** The owner of a file `ssh_put_sudo` creates, when `owner` is not given. */
const DEFAULT_SUDO_OWNER = "root:root";
/** Where `ssh_put` keeps backups on the Host (a shell word), and how its results name that folder. */
const USER_BACKUPS = { word: '"$HOME"/.ssh-secrets-mcp-backups', shown: "~/.ssh-secrets-mcp-backups" };
/** Where `ssh_put_sudo` keeps backups on the Host. */
const SUDO_BACKUPS = { word: "/var/backups/ssh-secrets-mcp", shown: "/var/backups/ssh-secrets-mcp" };

export interface TransfersOptions {
  readonly connections: Connections;
  /** The MCP server's environment, which every ssh it starts inherits, with `PATH` set to SAFE_PATH. */
  readonly env: NodeJS.ProcessEnv;
  readonly localPaths: LocalPathRules;
  readonly timeoutMs: number;
  /** Writes one line to the MCP server's stderr, such as a clean-up that failed. */
  readonly warn: (line: string) => void;
}

export interface PutRequest extends HostRequest {
  readonly localPath: string;
  readonly remotePath: string;
  readonly mode: string | undefined;
  /** `ssh_put_sudo`: write through sudo. A new file belongs to `owner` (`user` or `user:group`; default root:root). */
  readonly sudo?: { readonly owner: string | undefined };
}

export interface GetRequest extends HostRequest {
  readonly remotePath: string;
  readonly localPath: string;
  readonly overwrite: boolean;
  /** `ssh_get_sudo`: read through sudo. */
  readonly sudo: boolean;
}

export interface Transfers {
  readonly put: (request: PutRequest) => Effect.Effect<ToolResult, ToolError, FileSystem.FileSystem | SecureRandom.SecureRandom>;
  readonly get: (request: GetRequest) => Effect.Effect<ToolResult, ToolError, FileSystem.FileSystem | SecureRandom.SecureRandom>;
}

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

const megabytes = (bytes: number) => `${bytes / 1024 / 1024} MB`;

/** Runs the script with `/bin/sh` in place of the login shell, so its process id leads the session's process group. */
const shCommand = (script: string) => `exec /bin/sh -c ${shQuote(script)}`;

const TAR_HINT = "File transfers copy single files only: pack a folder into an archive with ssh_run and tar";

/**
 * Shell functions of `putScript` and `undoScript` on a setuid or setgid file of `ssh_put`, whose mode Linux changes when
 * a user other than root writes it. `$w/mode` holds the mode, for no other file. `keep_mode`: set the mode of `$t`
 * again if it changed. `restore`: put the backup `$b` back into `$t`, with that mode.
 */
const KEEP_MODE = `has_mode() {
  case $1 in [4567]???) [ -u "$t" ];; esac && case $1 in [2367]???) [ -g "$t" ];; esac
}
keep_mode() {
  [ -f "$w/mode" ] || return 0
  IFS= read -r m < "$w/mode"
  has_mode "$m" || { chmod -- "$m" "$t" && has_mode "$m"; }
}
restore() { cat -- "$b" > "$t" && { keep_mode || :; }; }
`;

/**
 * Shell functions of `putScript`. `clears_mode <mode>`: true if a write by the user it runs as, not root, may clear the
 * setuid or setgid bit of a file with `<mode>`. `can_keep_mode <mode>`: true if that user can write such a file `$t` so
 * that it has `<mode>` afterwards. For setgid it must be a member of the group of the file. A write clears setuid, and
 * setgid with group execute: only the owner can set them again.
 */
const CAN_KEEP_MODE = `clears_mode() { case $1 in [2-7]???) [ "$(id -u)" != 0 ];; *) return 1;; esac; }
group_id() { set -f; set -- $(ls -nd -- "$1"); set +f; echo "$4"; }
can_keep_mode() {
  case $1 in [2367]???) case " $(id -G) " in *" $(group_id "$t") "*) ;; *) return 1;; esac;; esac
  case $1 in [23]?[0246]?) ;; *) [ -O "$t" ];; esac
}
`;

/**
 * The shell function `undo` of `putScript` and `undoScript`: from what the work folder `$w` records, restore the file
 * `$t` from its backup (one that exists, once the write started) or remove a new file, as on a failed write, and
 * delete a temporary backup unless restoring failed, and a backup it had not finished. Prints what it did, and sets
 * `damaged` when restoring failed.
 */
const UNDO = `${KEEP_MODE}undo() {
  temporary=
  if [ -f "$w/temporary" ]; then IFS= read -r temporary < "$w/temporary"; fi
  if [ -f "$w/writing" ] && [ -f "$w/backup" ]; then
    IFS= read -r b < "$w/backup"
    if [ ! -f "$b" ]; then echo "Not restored: the backup $b is gone; check $t."
    elif ! restore; then damaged=1; echo "RESTORING FAILED: $t may be damaged. The old file is in $b."
    elif [ -z "$temporary" ]; then echo "Restored $t from the backup $b."
    else
      : > "$w/done"
      if rm -rf -- "$temporary"; then echo "Restored $t from the temporary backup $b, then deleted it."
      else echo "Restored $t from the temporary backup $b; deleting it failed."
      fi
    fi
  elif [ -f "$w/new" ]; then
    if rm -f -- "$t"; then echo "Removed the new file $t."; else echo "Could not remove the new file $t."; fi
  else
    if [ -n "$temporary" ]; then rm -rf -- "$temporary"; fi
    if [ ! -f "$w/backup" ] && [ -f "$w/backup-started" ]; then IFS= read -r unfinished < "$w/backup-started"; rm -f -- "$unfinished"; fi
    echo "$t was not changed."
  fi
}
`;

/**
 * The shell function `procstat <pid>` of `putScript` and `undoScript`: prints the process group and the start time of
 * the process `<pid>`, fields 5 and 22 of `/proc/<pid>/stat`, or fails when it cannot read both as numbers.
 */
const PROC_STAT = `procstat() {
  IFS= read -r st 2>/dev/null < "/proc/$1/stat" || return
  st=\${st##*) }; set -f; set -- $st; set +f
  [ $# -ge 20 ] || return
  case $3 in ''|*[!0-9]*) return 1;; esac
  case \${20} in ''|*[!0-9]*) return 1;; esac
  printf '%s %s\\n' "$3" "\${20}"
}
`;

/**
 * The last line `undoScript` prints on stdout when it did not undo, a process of the write may still run: this prefix,
 * then `killed` (the group still ran 5 s after `SIGKILL`), `record` (the record is not a group of 2 or more) or `leader`
 * (the leader ended while the group runs).
 */
const NOT_UNDONE = "ssh-secrets-mcp-not-undone-";

/** The last line `undoScript` prints when restoring the file failed. */
const RESTORING_FAILED = "ssh-secrets-mcp-restoring-failed";

/**
 * The shell function `closed_folder <path>` of `putScript` and `getScript`: true if the user it runs as cannot open a
 * folder on the way to the absolute `<path>`, so no test of `<path>` can tell whether it exists; `$p` is then the real
 * path of that folder. It follows each symlink by hand, as the closed folder may be behind it.
 *
 * The shell function `real_path <path>` prints the real path of a symlink. Where `readlink -f` prints nothing, as a part
 * of that path is missing or closed, it takes the folder and the rest of the path at which `closed_folder` stopped.
 */
const CLOSED_FOLDER = `closed_folder() {
  p=; rest=$1; links=0
  while :; do
    while [ "\${rest#/}" != "$rest" ]; do rest=\${rest#/}; done
    [ -n "$rest" ] || return 1
    if [ ! -x "\${p:-/}" ]; then p=\${p:-/}; return 0; fi
    case $rest in */*) ;; *) return 1;; esac
    case $rest in
      ./*) rest=\${rest#*/}; continue;;
      ../*) p=\${p%/*}; rest=\${rest#*/}; continue;;
    esac
    parent=$p; p=$p/\${rest%%/*}; rest=\${rest#*/}
    if [ ! -L "$p" ]; then [ -d "$p" ] || return 1; continue; fi
    [ $links -lt 40 ] || return 1
    links=$((links + 1))
    link=$(readlink -- "$p") || return 1
    rest=$link/$rest
    case $link in /*) p=;; *) p=$parent;; esac
  done
}
real_path() { readlink -f -- "$1" || { closed_folder "$1/."; real=$p/$rest; printf '%s\\n' "\${real%/.}"; }; }
`;

/**
 * Shell functions of `putScript` and `getScript` through sudo, after `CLOSED_FOLDER`. `has_link <path>`: true if a part of
 * the absolute `<path>` that a `/` follows is a symlink. `linked_folder <path>`: true if a folder on the way to `<path>`
 * is one; `$real` is then the end of a sentence on it, with the real path of `<path>` or that it cannot be found.
 */
const LINKED_FOLDER = `has_link() {
  part=$1
  while part=\${part%/*}; [ -n "$part" ]; do [ ! -L "$part" ] || return 0; done
  return 1
}
linked_folder() {
  has_link "$1" || return 1
  real=$(real_path "$1" 2>/dev/null)
  case $real in
    /*) if has_link "$real/"; then real=", and its real path cannot be found"; else real="; the real path is $real"; fi;;
    *) real=", and its real path cannot be found";;
  esac
}
`;

/** What `ssh_put_sudo` and `ssh_get_sudo` say after `linked_folder <path>` was true: a part of a shell word in double quotes. */
const linkedFolder = (path: string) => `REFUSED: a folder in the path ${path} is a symlink$real. Give the real path.`;

/** What `ssh_put` and `ssh_get` say, as the Login user, after `closed_folder <path>` was true: a part of a shell word in double quotes. */
const closedFolder = (path: string) => `The Login user $(id -un) cannot open the folder $p, so it is not known if ${path} exists.`;

/**
 * Through sudo, the command of `putScript` that copies the upload into `$w/data`: it reads `<upload>/data` as the
 * Login user, who controls that folder, and keeps at most `size` bytes. Fails first, without reading, when sudo set
 * no numeric `SUDO_UID` and `SUDO_GID` or the Host has no `/usr/sbin/chroot`.
 */
const readUpload = (o: { upload: string; size: number }) => `digits() { case $1 in ''|*[!0-9]*) return 1;; esac; }
digits "\${SUDO_UID-}" && digits "\${SUDO_GID-}" || fail "Cannot tell which user ran sudo on the Host (SUDO_UID or SUDO_GID is not set), and ssh_put_sudo reads the upload as that user; $t was not changed."
[ -x /usr/sbin/chroot ] || fail "The Host has no /usr/sbin/chroot (GNU coreutils), which ssh_put_sudo needs to read the upload as the Login user; $t was not changed."
/usr/sbin/chroot --userspec="$SUDO_UID:$SUDO_GID" / dd if=${shQuote(`${o.upload}/data`)} iflag=nonblock bs=65536 status=none | /usr/bin/head -c ${o.size} > "$w/data"`;

/** The commands of `putScript` that refuse an existing file `$t` which `ssh_put` cannot write without changing its mode. */
const REFUSE_LOST_MODE = `  if clears_mode "\${info##* }"; then
    can_keep_mode "\${info##* }" || fail "$t ($own) would lose its mode when the Login user $(id -un) writes it. ssh_put_sudo writes through sudo."
  fi
`;

/**
 * The commands of `putScript` that read the owner, group and mode of an existing file again after the upload, refuse it as
 * `REFUSE_LOST_MODE` does, and record a mode for `keep_mode`.
 */
const RECORD_MODE = `  info=$(stats "$t") || fail "Cannot read the owner, group and mode of $t."
  own=$(describe "$info")
${REFUSE_LOST_MODE}  if clears_mode "\${info##* }"; then
    printf '%s\\n' "\${info##* }" > "$w/mode" || fail "Cannot write to the private temporary folder $w on the Host; $t was not changed."
  fi
`;

/**
 * The command of `putScript` that gives a new file in a setgid folder, where it got the group of the folder, the group it
 * gets elsewhere: the default group of the Login user, or root's for `ssh_put_sudo` with an `owner` that names no group.
 */
const setDefaultGroup = (owner: string | undefined) => {
  if (owner?.includes(":")) return "";
  return `  [ ! -g "$d" ] || chgrp -- ${owner === undefined ? '"$(id -g)"' : "0"} "$t" || rollback "Setting the group of $t failed"
`;
};

/**
 * The script of `ssh_put` and `ssh_put_sudo`. It copies the file into a private folder `work` (from stdin, or through
 * sudo from the folder `upload` that the Login user filled), which also records how far it got (first `group`, its
 * process group and the start time of that group's leader; then `mode`, `temporary`, `backup-started` and `backup`, then
 * `writing`, or `new`; and `done` once it printed its last line or rolled back, before it deletes the temporary
 * backup), so that `UNDO` can put things back: run by `undoScript` after a timeout or abort, or by the script itself
 * when it exits before it is done (SIGHUP, SIGINT, SIGTERM, or a line it cannot print once the Connection vanished; it
 * ignores SIGPIPE, and on its way out those three signals too, so that none of them stops its undoing). It creates that folder and records `group` first, before it checks the remote path.
 *
 * An existing file is backed up into the Connection's folder `<root>/<stamp>`, unless `recorded` (this Connection
 * recorded its first backup, or created it) or a backup of it is there already, which it never replaces. Otherwise it
 * goes to the temporary folder `<root>/<stamp>-temporary-<id>`, which is deleted once the file is written or restored.
 * Prints the line `scriptStarted(id)` first, as the Login user's shell files may print lines of their own before it.
 * Then `backup <path>` for a backup it kept, `earlier-backup <path>` for one already in the Connection's folder, and
 * `existing-file <owner, group, mode>`; `new-file <owner, group, mode>` for a new file; `temporary-backup-left
 * <folder>` for a temporary folder it could not delete; then `sha256 <hex>`.
 */
const putScript = (o: {
  tool: string;
  file: string;
  sha256: string;
  /** The arguments given that only a new file takes, such as "mode" or "mode and owner"; empty: none. */
  newFileArgs: string;
  mode: string | undefined;
  /** Through sudo: who owns a new file, the folder whose `data` holds the uploaded file, and the local file's size. */
  sudo: { owner: string; upload: string; size: number } | undefined;
  stamp: string;
  recorded: boolean;
  id: string;
  work: string;
}) => {
  const backups = o.sudo ? SUDO_BACKUPS : USER_BACKUPS;
  const keptBackup = `  b=${backups.word}/${o.stamp}$t
  if [ -e "$b" ] || [ -L "$b" ]; then
    { [ -f "$b" ] && [ ! -L "$b" ]; } || fail "The backup to $b failed: it exists and is not a regular file; $t was not changed."
    echo "earlier-backup $b" || exit 2
    backup_to_temporary
  else
    (umask 077; mkdir -p -- "$(dirname -- "$b")" && set -C && : > "$b") || fail "The backup to $b failed; $t was not changed."
    printf '%s\\n' "$b" > "$w/backup-started"
    cp -p -- "$t" "$b" || { rm -f -- "$b"; fail "The backup to $b failed; $t was not changed."; }
    echo "backup $b" || exit 2
  fi
`;
  const are = o.newFileArgs.includes(" and ") ? "are" : "is";
  return `set -u
trap '' PIPE
t=${shQuote(o.file)}; want=${o.sha256}; mode=${o.mode ?? DEFAULT_MODE}; w=${o.work}; temporary=; finished=; own=
fail() { finished=1; printf '%s\\n' "$*" >&2; exit 2; }
sum() { sha256sum < "$1" | cut -d' ' -f1; }
(umask 077; mkdir -- "$w") || fail "Cannot create the private temporary folder $w on the Host."
${UNDO}trap 'trap "" HUP INT TERM; [ -n "$finished" ] || [ -f "$w/done" ] || undo >&2; rm -rf -- "$w"' EXIT
trap 'exit 2' HUP INT TERM
${PROC_STAT}g=$(procstat $$) && g=\${g%% *} && [ "$g" -ge 2 ] && leader=$(procstat "$g") || fail "Cannot read the process group of the script on the Host from /proc, which ${o.tool} needs to stop the script after a timeout; $t was not changed."
{ printf '%s %s\\n' "$g" "\${leader#* }" > "$w/group.new" && mv -f -- "$w/group.new" "$w/group"; } 2> /dev/null || fail "Cannot write to the private temporary folder $w on the Host; $t was not changed."
if stat -c '%U %G %a' -- / > /dev/null 2>&1; then statf() { stat -c '%U %G %a' -- "$1"; }
elif stat -f '%Su %Sg %Lp' -- / > /dev/null 2>&1; then statf() { stat -f '%Su %Sg %Lp' -- "$1"; }
else fail "Cannot read the owner, group and mode of files on the Host: its stat takes neither -c (GNU) nor -f (BSD). $t was not changed."
fi
printf '\\n%s\\n' ${scriptStarted(o.id)} || exit 2
stats() {
  st=$(statf "$1") || return
  set -f; set -- $st; set +f
  [ $# -eq 3 ] || return
  case $3 in *[!0-7]*) return 1;; esac
  printf '%s %s %s\\n' "$1" "$2" "$3"
}
describe() { set -f; set -- $1; set +f; printf 'owner %s, group %s, mode %04d' "$1" "$2" "$3"; }
${CLOSED_FOLDER}if [ -L "$t" ]; then fail "REFUSED: $t is a symlink to $(real_path "$t"). Give the real path."; fi
${o.sudo ? `${LINKED_FOLDER}if linked_folder "$t"; then fail "${linkedFolder("$t")}"; fi
` : ""}if [ -d "$t" ]; then fail "$t is a directory. ${TAR_HINT}."; fi
${o.sudo ? "" : `${CAN_KEEP_MODE}if closed_folder "$t"; then fail "${closedFolder("$t")} ssh_put_sudo writes through sudo."; fi
`}d=$(dirname -- "$t")
[ -d "$d" ] || fail "The remote folder $d does not exist; ${o.tool} does not create folders. Create it first (mkdir -p, with ssh_run or ssh_run_sudo)."
if [ -e "$t" ]; then
  [ -f "$t" ] || fail "REFUSED: $t is not a regular file (a FIFO, device or socket)."
  info=$(stats "$t") || fail "Cannot read the owner, group and mode of $t."
  own=$(describe "$info")
${o.newFileArgs ? `  fail "REFUSED: $t exists ($own). ${o.newFileArgs} ${are} only for a new file: an existing file keeps its owner, group and mode. Nothing was written; leave out ${o.newFileArgs} to overwrite it."
` : ""}${o.sudo ? "" : `  [ -w "$t" ] || fail "$t ($own) is not writable by the Login user $(id -un). ssh_put_sudo writes through sudo."
${REFUSE_LOST_MODE}`}${o.sudo ? "" : `else
  [ -w "$d" ] || fail "The Login user $(id -un) cannot create files in $d. ssh_put_sudo writes through sudo."
`}fi
${o.sudo ? readUpload(o.sudo) : `cat > "$w/data"`} || fail "The upload to $w failed; $t was not changed."
[ "$(sum "$w/data")" = "$want" ] || fail "The upload arrived incomplete or changed (SHA-256 mismatch); $t was not changed."
backup_to_temporary() {
  temporary=${backups.word}/${o.stamp}-temporary-${o.id}; b=$temporary$t
  printf '%s\\n' "$temporary" > "$w/temporary"
  { (umask 077; mkdir -p -- "$(dirname -- "$b")") && cp -p -- "$t" "$b"; } || { rm -rf -- "$temporary"; fail "The temporary backup to $b failed; $t was not changed."; }
}
delete_temporary() { : > "$w/done"; if rm -rf -- "$temporary"; then printf ', then deleted it'; else printf '; deleting it failed'; fi; }
rollback() {
  if [ -f "$w/backup" ]; then
    if restore && [ "$(sum "$t")" = "$(sum "$b")" ]; then
      [ -n "$temporary" ] && fail "$1; restored the old file from the temporary backup $b$(delete_temporary)."
      fail "$1; restored the old file from the backup $b."
    fi
    fail "$1; RESTORING FAILED: $t may be damaged. The old file is in $b."
  fi
  rm -f -- "$t" && fail "$1; removed the new file."
  fail "$1; could not remove the new file $t."
}
if [ -e "$t" ] || [ -L "$t" ]; then
  [ -n "$own" ] || fail "$t was created during the upload; it was not changed."
${o.sudo ? "" : RECORD_MODE}${o.recorded ? "  backup_to_temporary\n" : keptBackup}  printf '%s\\n' "$b" > "$w/backup"
  echo "existing-file $own" || exit 2
  : > "$w/writing"
  cat -- "$w/data" > "$t" || rollback "Writing $t failed"
else
  (umask 077; set -C; : > "$t") || fail "Cannot create $t; it was not changed."
  : > "$w/new"
${o.sudo ? `  chown -- ${shQuote(o.sudo.owner)} "$t" || rollback "Setting the owner of $t to ${o.sudo.owner} failed"
` : ""}${setDefaultGroup(o.sudo?.owner)}  cat -- "$w/data" > "$t" || rollback "Writing $t failed"
  chmod -- "$mode" "$t" || rollback "Setting the mode of $t failed"
  info=$(stats "$t") || rollback "Cannot read the owner, group and mode of $t"
  echo "new-file $(describe "$info")" || exit 2
fi
s=$(sum "$t")
[ "$s" = "$want" ] || rollback "The SHA-256 of $t after writing is \${s:-unknown}, not $want"
keep_mode || rollback "Setting the mode of $t failed"
echo "sha256 $s" || exit 2
: > "$w/done"
if [ -n "$temporary" ]; then rm -rf -- "$temporary" || echo "temporary-backup-left $temporary"; fi
`;
};

/**
 * Through sudo, stdin carries the password, so `ssh_put_sudo` first uploads the file as the Login user, into a new
 * private folder `upload`. Prints the folder's absolute path: the script run through sudo has no TMPDIR. Removes the
 * folder itself when the upload does not match `sha256`, or when it cannot print that path.
 */
const uploadScript = (upload: string, sha256: string) => `u=${upload}; want=${sha256}
trap '' PIPE
(umask 077; mkdir -- "$u") || { echo "Cannot create the private temporary folder $u on the Host." >&2; exit 2; }
trap 'rm -rf -- "$u"' EXIT
trap 'exit 2' HUP INT TERM
cat > "$u/data" || { echo "The upload to $u failed." >&2; exit 2; }
[ "$(sha256sum < "$u/data" | cut -d' ' -f1)" = "$want" ] || { echo "The upload to $u arrived incomplete or changed (SHA-256 mismatch)." >&2; exit 2; }
echo "upload $u" || exit 2
trap - EXIT
`;

/**
 * The sentence on a copy of the file that may be left on the Host in `folder` (a shell word): the Login user's (the
 * work folder of `ssh_put`, the upload folder of `ssh_put_sudo`), or root's (the work folder of `ssh_put_sudo`).
 */
const copyLeft = (folder: string, owner: "login-user" | "root") =>
  owner === "root"
    ? `A copy of the file may be left on the Host, in a folder only root can read. Remove it with ssh_run_sudo: rm -rf -- ${folder}`
    : `A copy of the file may be left on the Host, in a folder only the Login user and root can read. Remove it with ssh_run: rm -rf -- ${folder}`;

/**
 * What `ssh_put`, and the write step of `ssh_put_sudo`, say when the Connection vanished, or may have, during the
 * write: `outcome`, what the file may be and where its old content is; `damaged`, the same when restoring it failed;
 * `vanished`, the whole error; `copy`, the sentence on the work folder. Every path is built here, never taken from the Host's output.
 */
const writeVanished = (o: {
  readonly host: string;
  readonly path: string;
  readonly hash: string;
  readonly root: string;
  readonly stamp: string;
  readonly id: string;
  readonly work: string;
  readonly throughSudo: boolean;
}) => {
  const backups = `${o.root}/${o.stamp}${o.path} or ${o.root}/${o.stamp}-temporary-${o.id}${o.path}`;
  const outcome =
    `${o.path} may be unchanged, fully written (SHA-256 ${o.hash}), or partly written. ` +
    `If it existed before, its old content is in the backup ${backups}.`;
  return {
    outcome,
    damaged: `Restoring the old file failed: ${o.path} may be damaged. Its old content is in the backup ${backups}.`,
    vanished: `The Connection to '${o.host}' vanished while ${o.path} was being written, and ssh did not log in again. ${outcome} Call ssh_connect to open a new Connection.`,
    copy: copyLeft(o.work, o.throughSudo ? "root" : "login-user"),
  };
};

/**
 * After a timeout or abort: stop every process of the `ssh_put` script's process group, if its leader still runs with
 * the recorded start time, then `undo` unless it was done. Prints what it did, and then the line
 * `RESTORING_FAILED` when restoring the file failed; or, after removing the work folder, a `NOT_UNDONE` line naming why it
 * did not undo.
 */
const undoScript = (file: string, work: string) => `t=${shQuote(file)}; w=${work}
if [ ! -d "$w" ] || [ -L "$w" ] || [ ! -O "$w" ]; then echo "The remote step had already ended, or had not started, so there was nothing to undo; check $t."; exit 0; fi
not_undone() { rm -rf -- "$w"; printf '\\n%s\\n' ${NOT_UNDONE}$1; exit 0; }
${PROC_STAT}if [ -f "$w/group" ]; then
  g=; start=
  read -r g start < "$w/group"
  case $g in ''|*[!0-9]*) not_undone record;; esac
  case $start in ''|*[!0-9]*) not_undone record;; esac
  [ "$g" -ge 2 ] 2>/dev/null || not_undone record
  leader=$(procstat "$g") || leader=
  if [ -n "$leader" ] && [ "\${leader#* }" = "$start" ]; then
    kill -KILL -"$g" 2>/dev/null
    n=0; while kill -0 -"$g" 2>/dev/null; do
      [ $n -lt 50 ] || not_undone killed
      sleep 0.1; n=$((n + 1))
    done
  elif kill -0 -"$g" 2>/dev/null; then not_undone leader
  fi
fi
${UNDO}if [ -f "$w/done" ]; then echo "The remote step had already ended, so there was nothing to undo; check $t."; else damaged=; undo; [ -z "$damaged" ] || printf '\\n%s\\n' ${RESTORING_FAILED}; fi
rm -rf -- "$w"
`;

/** The `ssh_get` and `ssh_get_sudo` script: prints the file on stdout, or a reason on stderr. */
const getScript = (tool: string, path: string, sudo: boolean) => `f=${shQuote(path)}
${CLOSED_FOLDER}${sudo ? LINKED_FOLDER : ""}if [ -L "$f" ]; then echo "REFUSED: $f is a symlink to $(real_path "$f"). Give the real path." >&2; exit 2
${sudo ? `elif linked_folder "$f"; then printf '%s\\n' "${linkedFolder("$f")}" >&2; exit 2
` : ""}elif [ -d "$f" ]; then echo "$f is a directory. ${TAR_HINT}, then ssh_get the archive." >&2; exit 2
${sudo ? "" : `elif [ ! -e "$f" ] && closed_folder "$f"; then echo "${closedFolder("$f")} ssh_get_sudo reads through sudo." >&2; exit 2
`}elif [ ! -e "$f" ]; then echo "$f does not exist." >&2; exit 2
elif [ ! -f "$f" ]; then echo "REFUSED: $f is not a regular file (a FIFO, device or socket)." >&2; exit 2
elif [ ! -r "$f" ]; then echo "$f is not readable by the Login user $(id -un). ssh_get_sudo reads through sudo." >&2; exit 2
fi
n=$(wc -c < "$f" | tr -d ' ')
if [ "$n" -gt ${TRANSFER_MAX_BYTES} ]; then echo "$f is $n bytes, over the ${megabytes(TRANSFER_MAX_BYTES)} limit of ${tool}. Split it with ssh_run (split) and get the parts." >&2; exit 2; fi
exec cat -- "$f"
`;

const checkRemotePath = (path: string) =>
  Effect.gen(function* () {
    if (!path.startsWith("/")) return yield* new ToolError({ message: `The remote path '${path}' must be absolute.`, cause: undefined });
    if (path.split("/").includes("..") || /\p{Cc}/u.test(path)) {
      return yield* new ToolError({
        message: "The remote path must not have a '..' part or a control character. Give the plain path.",
        cause: undefined,
      });
    }
  });

/** `ssh_put_sudo`'s `owner`: `user` or `user:group`, as names or numbers. */
const checkOwner = (owner: string | undefined) =>
  owner === undefined || /^[A-Za-z0-9_][A-Za-z0-9_.-]*\$?(:[A-Za-z0-9_][A-Za-z0-9_.-]*\$?)?$/.test(owner)
    ? Effect.succeed(owner ?? DEFAULT_SUDO_OWNER)
    : Effect.fail(
        new ToolError({
          message: `owner must be 'user' or 'user:group', such as www-data:www-data; got '${owner}'. Nothing was written.`,
          cause: undefined,
        }),
      );

/** A new file's mode: three or four octal digits. */
const checkMode = (mode: string | undefined) =>
  mode === undefined || /^[0-7]{3,4}$/.test(mode)
    ? Effect.succeed(mode === undefined ? undefined : mode.padStart(4, "0"))
    : Effect.fail(
        new ToolError({
          message: `mode must be three or four octal digits, such as 0644; got '${mode}'. Nothing was written.`,
          cause: undefined,
        }),
      );

/** Why a local file is not a regular file that a transfer may use, if it is not. */
const notRegular = (path: string, type: FileSystem.File.Type) => {
  switch (type) {
    case "File":
      return undefined;
    case "Directory":
      return `${path} is a directory. ${TAR_HINT}.`;
    case "SymbolicLink":
      return `REFUSED: ${path} is a symlink; file transfers do not follow it. Give the real path.`;
    case "BlockDevice":
    case "CharacterDevice":
    case "FIFO":
    case "Socket":
    case "Unknown":
      return `REFUSED: ${path} is not a regular file (a FIFO, device or socket).`;
  }
};

/** The type of an opened file, as far as `notRegular` tells types apart. */
const typeOf = (info: Stats): FileSystem.File.Type =>
  info.isDirectory() ? "Directory" : info.isSymbolicLink() ? "SymbolicLink" : info.isFile() ? "File" : "Unknown";

/** Why `ssh_get` without `overwrite` did not write a local file that appeared after its first check. */
const createdDuringDownload = (dest: string) =>
  `The local file ${dest} was created during the download; it was not replaced. Set overwrite: true to replace it.`;

/** Read the local file for `ssh_put` or `ssh_put_sudo`: a regular file with one link, not through a symlink, at most TRANSFER_MAX_BYTES. */
const readLocalFile = (path: string, tool: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const info = yield* fs.lstat(path).pipe(
      Effect.catchTag("PlatformError", (e) =>
        Effect.fail(
          new ToolError({
            message: isMissing(e) ? `The local file ${path} does not exist.` : `The local file ${path} cannot be checked: ${codeOf(e)}. Nothing was uploaded.`,
            cause: nodeError(e),
          }),
        ),
      ),
    );
    const why = notRegular(path, info.type);
    if (why) return yield* new ToolError({ message: why, cause: undefined });
    return yield* readOpened(path, tool);
  });

/** Open the local file without following a symlink, check it again, and read it. */
const readOpened = (path: string, tool: string) =>
  Effect.tryPromise({
    try: async () => {
      // O_NOFOLLOW and the second check: the path cannot have become a symlink or something else since.
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const opened = await handle.stat();
        const changed = notRegular(path, typeOf(opened));
        if (changed) throw new Error(changed);
        // Another name of the same file may be in a folder no path check can see, such as ~/.ssh.
        if (opened.nlink > 1) {
          throw new Error(
            `REFUSED: ${path} has ${opened.nlink} hard links; one of them may be inside a folder that file transfers never touch. Copy it to a new file first if you mean to upload it.`,
          );
        }
        if (opened.size > TRANSFER_MAX_BYTES) {
          throw new Error(
            `${path} is ${opened.size} bytes, over the ${megabytes(TRANSFER_MAX_BYTES)} limit of ${tool}. Split or compress it and upload the parts.`,
          );
        }
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    },
    catch: (e) => new ToolError({ message: e instanceof Error ? e.message : String(e), cause: e }),
  });

/** A Connection's backup folder name: the time it opened, to the millisecond, in UTC. */
const timestamp = (time: DateTime.Utc) => DateTime.formatIso(time).replace(/[:.]/g, "-");

/** The line that `putScript` prints before every other line on stdout. */
const scriptStarted = (id: string) => `ssh-secrets-mcp-put-started-${id}`;

/** The lines the `ssh_put` script printed; each may be missing. */
interface PutOutput {
  readonly backup: string | undefined;
  readonly earlierBackup: string | undefined;
  readonly existingFile: string | undefined;
  readonly newFile: string | undefined;
  readonly temporaryBackupLeft: string | undefined;
  /** The SHA-256 the script printed. */
  readonly checked: string | undefined;
}

/** What `putScript` printed. A path at which the call makes no backup is not from the script, so it is passed over. */
const parsePutOutput = (all: string, o: { id: string; stamp: string; remotePath: string; throughSudo: boolean }): PutOutput => {
  const [, out = ""] = all.split(`\n${scriptStarted(o.id)}\n`);
  const lines = out.split("\n");
  const after = (start: string, accepts: (value: string) => boolean) =>
    lines
      .filter((line) => line.startsWith(start))
      .map((line) => line.slice(start.length))
      .find(accepts);
  const isNotEmpty = (value: string) => value !== "";
  const isInBackups = (path: string) => (value: string) =>
    o.throughSudo ? value === `${SUDO_BACKUPS.shown}/${path}` : value.endsWith(`${USER_BACKUPS.shown.replace("~", "")}/${path}`);
  const isFirstBackup = isInBackups(`${o.stamp}${o.remotePath}`);
  return {
    backup: after("backup ", isFirstBackup),
    earlierBackup: after("earlier-backup ", isFirstBackup),
    existingFile: after("existing-file ", isNotEmpty),
    newFile: after("new-file ", isNotEmpty),
    temporaryBackupLeft: after("temporary-backup-left ", isInBackups(`${o.stamp}-temporary-${o.id}`)),
    checked: after("sha256 ", (value) => /^[0-9a-f]{64}$/.test(value)),
  };
};

type BackupNote =
  | { readonly _tag: "NewFile" }
  | { readonly _tag: "BackedUpNow"; readonly path: string }
  | { readonly _tag: "Earlier"; readonly first: FirstBackup };

const backupNote = (printed: PutOutput, recorded: FirstBackup | undefined): BackupNote | undefined => {
  if (printed.newFile !== undefined) return { _tag: "NewFile" };
  if (printed.backup !== undefined) return { _tag: "BackedUpNow", path: printed.backup };
  if (printed.earlierBackup !== undefined) return { _tag: "Earlier", first: { _tag: "Kept", path: printed.earlierBackup } };
  return recorded === undefined ? undefined : { _tag: "Earlier", first: recorded };
};

const firstBackupOf = (note: BackupNote): FirstBackup => {
  switch (note._tag) {
    case "NewFile":
      return { _tag: "Created" };
    case "BackedUpNow":
      return { _tag: "Kept", path: note.path };
    case "Earlier":
      return note.first;
  }
};

const backupLine = (note: BackupNote, ownerGroupMode: string) => {
  switch (note._tag) {
    case "NewFile":
      return `New file: ${ownerGroupMode}.`;
    case "BackedUpNow":
      return `Backup of the old file: ${note.path}. The file kept its ${ownerGroupMode}.`;
    case "Earlier":
      switch (note.first._tag) {
        case "Kept":
          return `The backup from before this Connection first changed the file stays in ${note.first.path}. The file kept its ${ownerGroupMode}.`;
        case "Created":
          return `No backup: this Connection created the file. The file kept its ${ownerGroupMode}.`;
      }
  }
};

interface PutReport {
  readonly note: BackupNote;
  readonly ownerGroupMode: string;
  readonly temporaryBackupLeft: string | undefined;
}

const putReport = (printed: PutOutput, note: BackupNote | undefined): PutReport | undefined => {
  const ownerGroupMode = printed.existingFile ?? printed.newFile;
  return ownerGroupMode === undefined || note === undefined
    ? undefined
    : { note, ownerGroupMode, temporaryBackupLeft: printed.temporaryBackupLeft };
};

/** The text of a successful `ssh_put` or `ssh_put_sudo`. */
const putSuccessText = (o: {
  readonly local: string;
  readonly where: string;
  readonly loginUser: string;
  readonly throughSudo: boolean;
  readonly size: number;
  readonly hash: string;
  readonly report: PutReport;
}) =>
  [
    `Uploaded ${o.local} to ${o.where} as ${o.throughSudo ? "root through sudo" : o.loginUser}.`,
    `Size: ${o.size} bytes. SHA-256: ${o.hash} (checked on the Host).`,
    backupLine(o.report.note, o.report.ownerGroupMode),
    ...(o.report.temporaryBackupLeft === undefined ? [] : [`The temporary backup ${o.report.temporaryBackupLeft} could not be deleted.`]),
  ].join("\n");

/** The text of a successful `ssh_get` or `ssh_get_sudo`. */
const getSuccessText = (o: {
  readonly where: string;
  readonly loginUser: string;
  readonly throughSudo: boolean;
  readonly dest: string;
  readonly replaced: boolean;
  readonly data: Buffer;
}) =>
  [
    `Downloaded ${o.where} as ${o.throughSudo ? "root through sudo" : o.loginUser} to ${o.dest}${o.replaced ? ", replacing the local file" : ""}.`,
    `Size: ${o.data.length} bytes. SHA-256: ${sha256(o.data)}.`,
  ].join("\n");

/**
 * True if what a step on the Host printed must be withheld because it carries the sudo password. Searches the combined
 * output, each stream alone (in the combined output, the other one may split a password), and the reason an error shows.
 */
const holdsPassword = (result: RunResult, password: Redacted.Redacted<string>) =>
  [result.out, result.stdoutTail, result.stderr, sshReason(result.stderr)].some((text) => mustWithhold(text, password, result.outTruncated));

/** What came of undoing a stopped `ssh_put` or `ssh_put_sudo`. */
interface Undone {
  /** What the error after a timeout says of it. */
  readonly text: string;
  /**
   * What the line on stderr after an abort says of it, never with text that the Host printed: nothing searches that
   * line for the sudo password. Unset when undoing worked: no line is written.
   */
  readonly abortText: string | undefined;
  /** The result of its command, for the withheld check. */
  readonly result: RunResult;
}

/** The write's result, and what undoing it said if it timed out. */
interface Written {
  readonly _tag: "Written";
  readonly result: RunResult;
  readonly undone: Undone | undefined;
}

/** The "Not undone" text for the last line `undoScript` printed, or `undefined` when that line is no `NOT_UNDONE` line. */
const notUndoneText = (line: string | undefined, path: string): string | undefined =>
  line === `${NOT_UNDONE}killed`
    ? `Not undone: a process of the write on the Host still ran 5 s after undoing killed it, so it could still change ${path}.`
    : line === `${NOT_UNDONE}record`
      ? `Not undone: the record of the write's process group on the Host is damaged, so undoing could not stop the write, and it could still change ${path}.`
      : line === `${NOT_UNDONE}leader`
        ? `Not undone: the process that started the write on the Host ended while other processes of the write still run, so they could still change ${path}.`
        : undefined;

/** What the error says when the local ssh client of a transfer's first step on the Host did not start. */
const nothingRan = (reason: string, host: string) => `${clientNotStarted(reason)} Nothing was run on '${host}'.`;

/** What an error says when a signal that the MCP server did not send stopped the local ssh client, without its period. */
const STOPPED_BY_SIGNAL = "the local ssh client was stopped by a signal";

/** True if a signal stopped the local ssh client. The MCP server sends one itself after a timeout, or past `stdoutLimit`. */
const stoppedBySignal = (result: RunResult) =>
  result.code === null && result.notStarted === undefined && !result.timedOut && result.stdoutOverLimit !== true;

/** Why a command that did not end with exit status 0 failed, without text that the Host printed. */
const failureWithoutOutput = (result: RunResult) => {
  if (result.timedOut) return "timed out";
  if (result.notStarted !== undefined) return "the local ssh client did not start";
  return result.code === null ? STOPPED_BY_SIGNAL : `exit ${result.code}`;
};

interface RunOptions {
  readonly password?: Redacted.Redacted<string> | undefined;
  readonly input?: Uint8Array;
  readonly timeoutMs: number;
  readonly stdoutLimit?: number;
}

export const makeTransfers = (options: TransfersOptions): Transfers => {
  const { connections } = options;
  const seconds = `${options.timeoutMs / 1000} s`;

  const vanishedError = (host: string) =>
    new ToolError({
      message: `The Connection to '${host}' vanished during the transfer, and ssh did not log in again. Call ssh_connect to open a new Connection.`,
      cause: undefined,
    });

  /** The Connection a transfer uses, and for a `_sudo` tool the sudo password; fails as `ssh_run_sudo` does. */
  const connectionFor = (
    request: HostRequest,
    sudo: boolean,
  ): Effect.Effect<
    { readonly connection: OpenConnection; readonly password: Redacted.Redacted<string> | undefined },
    ToolError,
    FileSystem.FileSystem | SecureRandom.SecureRandom
  > =>
    sudo ? connections.sudo(request) : connections.requireOpen(request.host).pipe(Effect.map((connection) => ({ connection, password: undefined })));

  /**
   * Run a script on the Host as the Login user, with `input` on stdin; or, given the sudo password, through sudo,
   * with the password on stdin.
   */
  const runScript = (handle: ConnectionHandle, script: string, o: RunOptions) =>
    runCommand(handle, o.password === undefined ? shCommand(script) : sudoCommand(shCommand(script)), o);

  /** Run a command built by `shCommand`, `sudoCommand` or `sudoThen` on the Host, as `runScript` does. */
  const runCommand = (handle: ConnectionHandle, command: string, o: RunOptions) =>
    runRemote(handle, command, {
      env: sshEnv(options.env),
      timeoutMs: o.timeoutMs,
      warn: options.warn,
      ...(o.password !== undefined ? { input: Buffer.from(`${Redacted.value(o.password)}\n`) } : o.input ? { input: o.input } : {}),
      ...(o.stdoutLimit === undefined ? {} : { stdoutLimit: o.stdoutLimit }),
    });

  /**
   * Stop a timed-out or aborted `ssh_put` or `ssh_put_sudo` on the Host and undo its write. `vanish`: what the
   * file may be and which copy may be left, when the write was not undone, or nobody knows.
   */
  const undoPut = (o: {
    readonly handle: ConnectionHandle;
    readonly remotePath: string;
    readonly work: string;
    readonly password: Redacted.Redacted<string> | undefined;
    readonly vanish: ReturnType<typeof writeVanished>;
  }) =>
    runScript(o.handle, undoScript(o.remotePath, o.work), { password: o.password, timeoutMs: UNDO_TIMEOUT_MS }).pipe(
      Effect.map((r): Undone => {
        const { outcome, damaged, copy } = o.vanish;
        if (r.code !== 0 || r.timedOut) {
          const failure = failureWithoutOutput(r);
          const reason = r.timedOut ? failure : sshReason(r.stderr) || failure;
          return {
            result: r,
            text: `Undoing the write failed (${reason}). ${outcome}\n${copy}`,
            abortText: `Undoing the write failed (${failure}). ${outcome}`,
          };
        }
        const lastLine = r.stdoutTail.trim().split("\n").at(-1);
        if (lastLine === RESTORING_FAILED) return { result: r, text: r.out.replace(`\n${RESTORING_FAILED}\n`, "").trim(), abortText: damaged };
        const text = r.out.trim();
        const notUndone = notUndoneText(lastLine, o.remotePath);
        if (notUndone === undefined) return { result: r, text, abortText: undefined };
        return { result: r, text: `${notUndone} ${outcome}`, abortText: `${notUndone} ${outcome}` };
      }),
    );

  /**
   * Turn the result of a write that did not succeed into the call's failure: withheld first, then not started, timed
   * out, vanished, stopped by a signal, exit 255, or failed.
   */
  const checkWriteSucceeded = (o: {
    readonly tool: string;
    readonly host: string;
    readonly where: string;
    readonly remotePath: string;
    readonly handle: ConnectionHandle;
    readonly password: Redacted.Redacted<string> | undefined;
    readonly result: RunResult;
    readonly undone: Undone | undefined;
    readonly vanish: ReturnType<typeof writeVanished>;
  }) =>
    Effect.gen(function* () {
      const { tool, host, where, remotePath, handle, password, result, undone, vanish } = o;
      if (password !== undefined && (holdsPassword(result, password) || (undone !== undefined && holdsPassword(undone.result, password)))) {
        return yield* connections.withhold(host, "sudo");
      }
      if (result.notStarted !== undefined) {
        // Through sudo, the upload step already ran on the Host.
        const why = password === undefined ? nothingRan(result.notStarted, host) : `${clientNotStarted(result.notStarted)} sudo did not run on '${host}'.`;
        return yield* new ToolError({ message: `${why} ${remotePath} was not changed.`, cause: undefined });
      }
      if (result.timedOut) {
        return yield* new ToolError({ message: `${tool} to ${where} timed out after ${seconds}. ${undone?.text}`, cause: undefined });
      }
      const gone = yield* connections
        .vanished(host, handle, result, vanish.outcome)
        .pipe(Effect.mapError((e) => new ToolError({ message: `${e.message}\n${vanish.copy}`, cause: e.cause })));
      if (gone) return yield* new ToolError({ message: `${vanish.vanished}\n${vanish.copy}`, cause: undefined });
      if (stoppedBySignal(result)) {
        return yield* new ToolError({
          message: `${tool} to ${where} failed: ${STOPPED_BY_SIGNAL}. ${vanish.outcome}\n${vanish.copy}`,
          cause: undefined,
        });
      }
      const reason = sshReason(result.stderr) || `exit ${result.code}`;
      // The script never exits with 255: ssh failed, or caught a signal such as SIGTERM, and the write may go on.
      if (result.code === 255) {
        return yield* new ToolError({
          message: `${tool} to ${where} failed: ${reason.replace(/\.$/, "")}. ${vanish.outcome}\n${vanish.copy}`,
          cause: undefined,
        });
      }
      if (result.code !== 0) return yield* new ToolError({ message: `${tool} to ${where} failed: ${reason}`, cause: undefined });
    });

  /** What the Host reported of a write that succeeded; fails when it did not confirm the SHA-256, or report the owner, group and mode. */
  const checkPutReport = (o: {
    readonly tool: string;
    readonly where: string;
    readonly hash: string;
    readonly printed: PutOutput;
    readonly note: BackupNote | undefined;
  }) =>
    Effect.gen(function* () {
      const { tool, where, hash, printed, note } = o;
      if (printed.checked !== hash) {
        return yield* new ToolError({
          message: `${tool} to ${where}: the Host did not confirm the SHA-256 ${hash}.${printed.backup ? ` Backup of the old file: ${printed.backup}.` : ""}`,
          cause: undefined,
        });
      }
      const report = putReport(printed, note);
      if (report === undefined) {
        return yield* new ToolError({
          message: `${tool} to ${where}: the Host did not report the owner, group and mode of the file.${printed.backup ? ` Backup of the old file: ${printed.backup}.` : ""}`,
          cause: undefined,
        });
      }
      return report;
    });

  const put: Transfers["put"] = ({ host, entry, localPath, remotePath, mode, sudo }) =>
    Effect.gen(function* () {
      const tool = sudo ? "ssh_put_sudo" : "ssh_put";
      yield* checkRemotePath(remotePath);
      const newMode = yield* checkMode(mode);
      const owner = sudo ? yield* checkOwner(sudo.owner) : undefined;
      const local = yield* resolveLocalPath(localPath, options.localPaths);
      const data = yield* readLocalFile(local, tool);
      const { connection, password } = yield* connectionFor({ host, entry }, sudo !== undefined);
      const { handle } = connection;
      const hash = sha256(data);
      const id = yield* randomText(8, "hex");
      // Through sudo, `env -i` clears TMPDIR: root's script would use /tmp anyway.
      const work = sudo ? `/tmp/ssh-secrets-mcp-put-${id}` : `"\${TMPDIR:-/tmp}"/ssh-secrets-mcp-put-${id}`;
      const where = `${host}:${remotePath}`;
      const stamp = timestamp(connection.openedAt);
      const vanish = writeVanished({
        host,
        path: remotePath,
        hash,
        root: (sudo ? SUDO_BACKUPS : USER_BACKUPS).shown,
        stamp,
        id,
        work,
        throughSudo: sudo !== undefined,
      });
      const undoing = { handle, remotePath, work, password, vanish };
      const deadline = (yield* Clock.currentTimeMillis) + options.timeoutMs;
      /** The time the call has left, for the next step on the Host. */
      const timeLeft = Effect.map(Clock.currentTimeMillis, (now) => deadline - now);
      const newFileArgs = [mode !== undefined ? "mode" : "", sudo?.owner !== undefined ? "owner" : ""]
        .filter((name) => name !== "")
        .join(" and ");

      /** Through sudo, the name of the Login user's upload folder, and the folder (a shell word). */
      const uploadName = `ssh-secrets-mcp-up-${id}`;
      const folder = `"\${TMPDIR:-/tmp}"/${uploadName}`;

      /**
       * Back up, write and check the file; on timeout, undo. `upload`: through sudo, the path of the Login user's
       * upload folder; the Login user's `/bin/sh` removes that folder when sudo ends.
       */
      const write = (upload: string | undefined, recorded: FirstBackup | undefined) =>
        Effect.gen(function* () {
          const script = putScript({
            tool,
            file: remotePath,
            sha256: hash,
            newFileArgs,
            mode: newMode,
            sudo: owner !== undefined && upload !== undefined ? { owner, upload, size: data.length } : undefined,
            stamp,
            recorded: recorded !== undefined,
            id,
            work,
          });
          // As the Login user the file goes on stdin; through sudo the password does, and the script reads `upload`.
          const command = password === undefined ? shCommand(script) : sudoThen(shCommand(script), `rm -rf -- ${folder}`);
          const result = yield* runCommand(handle, command, {
            password,
            ...(password === undefined ? { input: data } : {}),
            timeoutMs: Math.max(1, yield* timeLeft),
          }).pipe(
            // An aborted call: the ssh client is gone, but the script may still be writing on the Host.
            Effect.onInterrupt(() =>
              undoPut(undoing).pipe(
                Effect.tap((u) =>
                  u.abortText === undefined
                    ? Effect.void
                    : Effect.sync(() => options.warn(`ssh-secrets-mcp: ${tool} to ${where} was aborted. ${u.abortText}`)),
                ),
              ),
            ),
          );
          const undone = result.timedOut ? yield* undoPut(undoing) : undefined;
          return { _tag: "Written", result, undone } satisfies Written;
        });

      /**
       * Turn what the write printed into the call's result, and record the file's first backup. A call that failed records
       * none: a program of the Login user may have printed the line. The next upload's script finds a real one on the Host.
       */
      const finish = ({ result, undone }: Written, { recorded, record }: Upload) =>
        Effect.gen(function* () {
          const printed = parsePutOutput(result.stdoutTail, { id, stamp, remotePath, throughSudo: sudo !== undefined });
          const note = backupNote(printed, recorded);
          const report = yield* checkWriteSucceeded({ tool, host, where, remotePath, handle, password, result, undone, vanish }).pipe(
            Effect.andThen(checkPutReport({ tool, where, hash, printed, note })),
            Effect.tap((written) => record(firstBackupOf(written.note))),
          );
          return {
            text: putSuccessText({ local, where, loginUser: handle.loginUser, throughSudo: password !== undefined, size: data.length, hash, report }),
          };
        });

      const uploadTimedOut = new ToolError({
        message: `${tool} to ${where} timed out after ${seconds}. ${remotePath} was not changed.`,
        cause: undefined,
      });

      /** The absolute path of the Login user's upload folder, from the result of the upload step, or that step's failure. */
      const checkUploadResult = (up: RunResult) =>
        Effect.gen(function* () {
          if (up.timedOut) return yield* uploadTimedOut;
          if (yield* connections.vanished(host, handle, up, `The upload to a temporary folder may or may not have run; ${remotePath} was not changed.`)) {
            return yield* new ToolError({
              message: `The Connection to '${host}' vanished during the upload to a temporary folder, before ${remotePath} was written: ${remotePath} was not changed, and ssh did not log in again. Call ssh_connect to open a new Connection.`,
              cause: undefined,
            });
          }
          if (stoppedBySignal(up)) {
            return yield* new ToolError({
              message: `${tool} to ${where} failed: ${STOPPED_BY_SIGNAL}. ${remotePath} was not changed.`,
              cause: undefined,
            });
          }
          // The last such line: the Login user's shell files may print before the script runs.
          const uploaded = [...up.stdoutTail.matchAll(/^upload (\/.*)$/gm)].at(-1)?.[1];
          if (up.code !== 0 || uploaded === undefined) {
            return yield* new ToolError({
              message: `${tool} to ${where} failed: ${sshReason(up.stderr) || `exit ${up.code}`} ${remotePath} was not changed.`,
              cause: undefined,
            });
          }
          if (!uploaded.endsWith(`/${uploadName}`)) {
            return yield* new ToolError({
              message:
                `${tool} to ${where} failed: The upload step named a folder other than this call's ${uploadName}, so something in the Login user's shell files on '${host}' may print lines of its own. ` +
                `sudo did not run; ${remotePath} was not changed. The Operator checks the Login user's shell files on '${host}' (Operator-Guide.md, "Sudo password exposed", step 1).`,
              cause: undefined,
            });
          }
          return uploaded;
        });

      /**
       * Through sudo, both steps: upload the file as the Login user into `folder`, then write it. The write step does not
       * run after `Exposed`, an upload step that printed the sudo password, or `NotStarted`, one whose local ssh client
       * did not start.
       */
      const bothSteps = (password: Redacted.Redacted<string>, recorded: FirstBackup | undefined) =>
        Effect.gen(function* () {
          const up = yield* runScript(handle, uploadScript(folder, hash), { input: data, timeoutMs: Math.max(1, yield* timeLeft) });
          if (holdsPassword(up, password)) return { _tag: "Exposed" } as const;
          if (up.notStarted !== undefined) return { _tag: "NotStarted", reason: up.notStarted } as const;
          const uploaded = yield* checkUploadResult(up);
          if ((yield* timeLeft) <= 0) return yield* uploadTimedOut;
          return yield* write(uploaded, recorded);
        });

      /**
       * Through sudo: upload the file as the Login user, write it, and remove that upload in any case, also when the
       * call is aborted, unless the upload never started. When the removal did not work, the result or the error ends with `copyLeft`.
       */
      const uploadThenWrite = (password: Redacted.Redacted<string>, upload: Upload) =>
        Effect.gen(function* () {
          const { written, removed } = yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const written = yield* Effect.exit(restore(bothSteps(password, upload.recorded)));
              if (written._tag === "Success" && written.value._tag === "NotStarted") return { written, removed: true };
              const rm = yield* runScript(handle, `rm -rf -- ${folder}`, { timeoutMs: UNDO_TIMEOUT_MS });
              return { written, removed: rm.code === 0 && !rm.timedOut };
            }),
          );
          // Only now: withholding closes the Connection, which removing the folder needs.
          const finished = written.pipe(
            Effect.flatMap((w) => {
              switch (w._tag) {
                case "Exposed":
                  return connections.withhold(host, "upload");
                case "NotStarted":
                  return Effect.fail(new ToolError({ message: `${nothingRan(w.reason, host)} ${remotePath} was not changed.`, cause: undefined }));
                case "Written":
                  return finish(w, upload);
              }
            }),
          );
          if (removed) return yield* finished;
          const left = copyLeft(folder, "login-user");
          return yield* finished.pipe(
            Effect.map(({ text }) => ({ text: `${text}\n${left}` })),
            Effect.mapError((e) => new ToolError({ message: `${e.message}\n${left}`, cause: e.cause })),
          );
        });

      return yield* connection.upload(remotePath, (upload) =>
        Effect.gen(function* () {
          // The time ran out while another upload of the path held the lock: the script would get none.
          if ((yield* timeLeft) <= 0) {
            return yield* new ToolError({
              message: `${tool} to ${where} timed out after ${seconds} waiting for another upload of ${remotePath} on this Connection. ${remotePath} was not changed.`,
              cause: undefined,
            });
          }
          return password === undefined ? yield* finish(yield* write(undefined, upload.recorded), upload) : yield* uploadThenWrite(password, upload);
        }),
      );
    });

  /**
   * Write the downloaded bytes next to the local file, then move them into place: a failure leaves the local file
   * unchanged. Without `overwrite`, `link` refuses atomically if the file appeared during the download.
   */
  const writeLocal = (dest: string, data: Buffer, overwrite: boolean) =>
    Effect.acquireUseRelease(
      randomText(6, "hex").pipe(Effect.map((id) => join(dirname(dest), `.${basename(dest)}.ssh-secrets-mcp-${id}.part`))),
      (part) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFile(part, data, { mode: 0o600, flag: "wx" });
          if (overwrite) yield* fs.rename(part, dest);
          else yield* fs.link(part, dest);
        }).pipe(
          Effect.mapError((e) => {
            const cause = nodeError(e);
            return new ToolError({
              message:
                errorCode(cause) === "EEXIST"
                  ? createdDuringDownload(dest)
                  : `Writing the local file ${dest} failed: ${cause instanceof Error ? cause.message : String(cause)}. It was not changed.`,
              cause,
            });
          }),
        ),
      (part) => cleanUp(part, { recursive: false }, options.warn),
    );

  /**
   * The local file `ssh_get` writes: refused if it is not a regular file, or exists without `overwrite`, failing with
   * `existsMessage`, or if it cannot be checked, failing with a message that ends with `outcome`.
   */
  const checkDestination = (dest: string, overwrite: boolean, existsMessage: string, outcome: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const info = yield* fs.lstat(dest).pipe(
        Effect.map((found): FileSystem.File.Info | undefined => found),
        Effect.catchTag("PlatformError", (e) =>
          isMissing(e)
            ? Effect.succeed(undefined)
            : Effect.fail(
                new ToolError({ message: `The local file ${dest} cannot be checked: ${codeOf(e)}. ${outcome}`, cause: nodeError(e) }),
              ),
        ),
      );
      if (!info) return false;
      const why = notRegular(dest, info.type);
      if (why) return yield* new ToolError({ message: why, cause: undefined });
      if (!overwrite) return yield* new ToolError({ message: existsMessage, cause: undefined });
      return true;
    });

  /**
   * Turn the download's result into the call's failure: withheld first (sudo's error output holding the sudo password
   * closes the Connection; only the file holding it leaves it open), then not started, over the size limit, timed out,
   * vanished, stopped by a signal or failed. Otherwise, the downloaded bytes.
   */
  const checkGetResult = (o: {
    readonly tool: string;
    readonly host: string;
    readonly where: string;
    readonly handle: ConnectionHandle;
    readonly password: Redacted.Redacted<string> | undefined;
    readonly result: RunResult;
  }) =>
    Effect.gen(function* () {
      const { tool, host, where, handle, password, result } = o;
      if (password !== undefined && holdsPassword(result, password)) {
        return yield* connections.withhold(host, "sudo");
      }
      if (password !== undefined && (result.stdout?.includes(Redacted.value(password)) ?? false)) {
        return yield* new ToolError({
          message: `Output withheld: ${where} contains the sudo password used in this call. The local file was not changed; the Connection to '${host}' stays open.`,
          cause: undefined,
        });
      }
      if (result.notStarted !== undefined) {
        return yield* new ToolError({ message: `${nothingRan(result.notStarted, host)} The local file was not changed.`, cause: undefined });
      }
      if (result.stdoutOverLimit) {
        return yield* new ToolError({
          message: `${tool} from ${where} failed: the file grew past the ${megabytes(TRANSFER_MAX_BYTES)} limit during the download. The local file was not changed.`,
          cause: undefined,
        });
      }
      if (result.timedOut) {
        return yield* new ToolError({
          message: `${tool} from ${where} timed out after ${seconds}. The local file was not changed.`,
          cause: undefined,
        });
      }
      if (yield* connections.vanished(host, handle, result, COMMAND_OUTCOME_UNKNOWN)) return yield* vanishedError(host);
      if (stoppedBySignal(result)) {
        return yield* new ToolError({
          message: `${tool} from ${where} failed: ${STOPPED_BY_SIGNAL}. The local file was not changed.`,
          cause: undefined,
        });
      }
      if (result.code !== 0) {
        return yield* new ToolError({
          message: `${tool} from ${where} failed: ${sshReason(result.stderr) || `exit ${result.code}`} The local file was not changed.`,
          cause: undefined,
        });
      }
      return result.stdout ?? Buffer.alloc(0);
    });

  const get: Transfers["get"] = ({ host, entry, remotePath, localPath, overwrite, sudo }) =>
    Effect.gen(function* () {
      const tool = sudo ? "ssh_get_sudo" : "ssh_get";
      yield* checkRemotePath(remotePath);
      const dest = yield* resolveLocalPath(localPath, options.localPaths);
      yield* checkDestination(
        dest,
        overwrite,
        `The local file ${dest} exists. Set overwrite: true to replace it. Nothing was downloaded.`,
        "Nothing was downloaded.",
      );
      const {
        connection: { handle },
        password,
      } = yield* connectionFor({ host, entry }, sudo);
      const where = `${host}:${remotePath}`;
      const result = yield* runScript(handle, getScript(tool, remotePath, sudo), {
        password,
        timeoutMs: options.timeoutMs,
        stdoutLimit: TRANSFER_MAX_BYTES,
      });
      const data = yield* checkGetResult({ tool, host, where, handle, password, result });
      // Check again just before writing: a folder on the way may have been replaced during the download.
      const again = yield* resolveLocalPath(localPath, options.localPaths);
      if (again !== dest) {
        return yield* new ToolError({
          message: `REFUSED: local path '${localPath}' now resolves to ${again}, not ${dest}. The local file was not changed.`,
          cause: undefined,
        });
      }
      const replaced = yield* checkDestination(dest, overwrite, createdDuringDownload(dest), "It was not changed.");
      yield* writeLocal(dest, data, overwrite);
      return {
        text: getSuccessText({ where, loginUser: handle.loginUser, throughSudo: password !== undefined, dest, replaced, data }),
      };
    });

  return { put, get };
};
