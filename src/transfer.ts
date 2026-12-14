/**
 * `ssh_put` and `ssh_get` as the Login user: one regular file each way, through the open Connection. The file
 * travels on the ssh command's stdin or stdout; a short shell script on the Host checks the remote path, keeps a
 * backup, writes the file in place and checks its SHA-256.
 */
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Effect } from "effect";
import { type Connections, sshEnv, sshReason, ToolError, type ToolResult } from "./connections.ts";
import { type LocalPathRules, resolveLocalPath } from "./local-paths.ts";
import { runProcess } from "./run-process.ts";
import { remoteArgs, type SshTarget } from "./ssh-args.ts";
import { SSH_BIN } from "./ssh-config.ts";

/** The largest file either tool moves, in bytes (100 MB). */
export const TRANSFER_MAX_BYTES = 100 * 1024 * 1024;
/** One transfer may take this long, in milliseconds. */
export const TRANSFER_TIMEOUT_MS = 120_000;
/** Undoing a stopped `ssh_put` on the Host may take this long. */
const UNDO_TIMEOUT_MS = 30_000;
/** A new file's mode when `mode` is not given. */
const DEFAULT_MODE = "0644";

export interface TransfersOptions {
  readonly connections: Connections;
  readonly localPaths: LocalPathRules;
  readonly timeoutMs: number;
}

export interface PutRequest {
  readonly host: string;
  readonly localPath: string;
  readonly remotePath: string;
  readonly mode: string | undefined;
}

export interface GetRequest {
  readonly host: string;
  readonly remotePath: string;
  readonly localPath: string;
  readonly overwrite: boolean;
}

export interface Transfers {
  readonly put: (request: PutRequest) => Effect.Effect<ToolResult, ToolError>;
  readonly get: (request: GetRequest) => Effect.Effect<ToolResult, ToolError>;
}

export const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

const megabytes = (bytes: number) => `${bytes / 1024 / 1024} MB`;

/** Runs the script with `/bin/sh` in place of the login shell, so its process id leads the session's process group. */
const shCommand = (script: string) => `exec /bin/sh -c ${shQuote(script)}`;

const TAR_HINT = "File transfers copy single files only: pack a folder into an archive with ssh_run and tar";

/**
 * The `ssh_put` script. It reads the file from stdin into a private folder `work`, which also records how far
 * it got (`pid`, then `backup` or `new`), so that `undoScript` can put things back after a timeout or abort.
 * Prints `backup <path>` and `kept <owner, group, mode>` for an existing file, then `sha256 <hex>`.
 */
const putScript = (o: { target: string; sha256: string; mode: string | undefined; stamp: string; work: string }) => `set -u
t=${shQuote(o.target)}; want=${o.sha256}; mode=${o.mode ?? ""}; w=${o.work}
fail() { printf '%s\\n' "$*" >&2; exit 2; }
sum() { sha256sum < "$1" | cut -d' ' -f1; }
if [ -L "$t" ]; then fail "REFUSED: $t is a symlink to $(readlink -f -- "$t"). Give the real path."; fi
if [ -d "$t" ]; then fail "$t is a directory. ${TAR_HINT}."; fi
d=$(dirname -- "$t")
[ -d "$d" ] || fail "The remote folder $d does not exist; ssh_put does not create folders."
if [ -e "$t" ]; then
  [ -f "$t" ] || fail "REFUSED: $t is not a regular file (a FIFO, device or socket)."
  info=$(stat -c '%U %G %a' -- "$t" 2>/dev/null || stat -f '%Su %Sg %Lp' -- "$t") || fail "Cannot read the owner, group and mode of $t."
  set -- $info
  own="owner $1, group $2, mode $(printf '%04d' "$3")"
  [ -z "$mode" ] || fail "REFUSED: $t exists ($own). mode is only for a new file: an existing file keeps its owner, group and mode. Nothing was written; leave out mode to overwrite it."
  [ -w "$t" ] || fail "$t ($own) is not writable by the Login user $(id -un). ssh_put_sudo writes through sudo."
else
  [ -w "$d" ] || fail "The Login user $(id -un) cannot create files in $d. ssh_put_sudo writes through sudo."
fi
(umask 077; mkdir -- "$w") || fail "Cannot create the private temporary folder $w on the Host."
trap 'rm -rf -- "$w"' EXIT
echo $$ > "$w/pid"
cat > "$w/data" || fail "The upload to $w failed; $t was not changed."
[ "$(sum "$w/data")" = "$want" ] || fail "The upload arrived incomplete or changed (SHA-256 mismatch); $t was not changed."
rollback() {
  if [ -f "$w/backup" ]; then
    if cat -- "$b" > "$t" && [ "$(sum "$t")" = "$(sum "$b")" ]; then fail "$1; restored the old file from the backup $b."; fi
    fail "$1; RESTORING FAILED: $t may be damaged. The old file is in $b."
  fi
  rm -f -- "$t" && fail "$1; removed the new file."
  fail "$1; could not remove the new file $t."
}
if [ -e "$t" ]; then
  b=$HOME/.ssh-secrets-mcp-backups/${o.stamp}$t
  { (umask 077; mkdir -p -- "$(dirname -- "$b")") && cp -p -- "$t" "$b"; } || fail "The backup to $b failed; $t was not changed."
  printf '%s\\n' "$b" > "$w/backup"
  echo "backup $b"
  echo "kept $own"
  cat -- "$w/data" > "$t" || rollback "Writing $t failed"
else
  (umask 077; set -C; : > "$t") || fail "Cannot create $t; it was not changed."
  : > "$w/new"
  cat -- "$w/data" > "$t" || rollback "Writing $t failed"
  chmod -- "\${mode:-${DEFAULT_MODE}}" "$t" || rollback "Setting the mode of $t failed"
fi
s=$(sum "$t")
[ "$s" = "$want" ] || rollback "The SHA-256 of $t after writing is \${s:-unknown}, not $want"
echo "sha256 $s"
`;

/**
 * After a timeout or abort: stop the `ssh_put` script if it still runs, then restore the backup or remove the new
 * file, as on a failed write. Prints what it did.
 */
const undoScript = (target: string, work: string) => `t=${shQuote(target)}; w=${work}
if [ ! -d "$w" ]; then echo "The remote step had already ended, so there was nothing to undo; check $t."; exit 0; fi
if [ -f "$w/pid" ]; then
  read -r p < "$w/pid"
  kill -KILL -"$p" 2>/dev/null || kill -KILL "$p" 2>/dev/null
  n=0; while kill -0 "$p" 2>/dev/null && [ $n -lt 50 ]; do sleep 0.1; n=$((n + 1)); done
fi
if [ -f "$w/backup" ]; then
  IFS= read -r b < "$w/backup"
  if cat -- "$b" > "$t"; then echo "Restored $t from the backup $b."; else echo "RESTORING FAILED: $t may be damaged. The old file is in $b."; fi
elif [ -f "$w/new" ]; then
  if rm -f -- "$t"; then echo "Removed the new file $t."; else echo "Could not remove the new file $t."; fi
else
  echo "$t was not changed."
fi
rm -rf -- "$w"
`;

/** The `ssh_get` script: prints the file on stdout, or a reason on stderr. */
const getScript = (path: string) => `f=${shQuote(path)}
if [ -L "$f" ]; then echo "REFUSED: $f is a symlink to $(readlink -f -- "$f"). Give the real path." >&2; exit 2
elif [ -d "$f" ]; then echo "$f is a directory. ${TAR_HINT}, then ssh_get the archive." >&2; exit 2
elif [ ! -e "$f" ]; then echo "$f does not exist." >&2; exit 2
elif [ ! -f "$f" ]; then echo "REFUSED: $f is not a regular file (a FIFO, device or socket)." >&2; exit 2
elif [ ! -r "$f" ]; then echo "$f is not readable by the Login user $(id -un). ssh_get_sudo reads through sudo." >&2; exit 2
fi
n=$(wc -c < "$f" | tr -d ' ')
if [ "$n" -gt ${TRANSFER_MAX_BYTES} ]; then echo "$f is $n bytes, over the ${megabytes(TRANSFER_MAX_BYTES)} limit of ssh_get. Split it with ssh_run (split) and get the parts." >&2; exit 2; fi
exec cat -- "$f"
`;

const checkRemotePath = (path: string) =>
  path.startsWith("/")
    ? Effect.void
    : Effect.fail(new ToolError({ message: `The remote path '${path}' must be absolute.` }));

/** A new file's mode: three or four octal digits. */
const checkMode = (mode: string | undefined) =>
  mode === undefined || /^[0-7]{3,4}$/.test(mode)
    ? Effect.succeed(mode === undefined ? undefined : mode.padStart(4, "0"))
    : Effect.fail(new ToolError({ message: `mode must be three or four octal digits, such as 0644; got '${mode}'. Nothing was written.` }));

/** Why a local file is not a regular file that a transfer may use, if it is not. */
const notRegular = (path: string, info: { isDirectory(): boolean; isSymbolicLink(): boolean; isFile(): boolean }) =>
  info.isDirectory()
    ? `${path} is a directory. ${TAR_HINT}.`
    : info.isSymbolicLink()
      ? `REFUSED: ${path} is a symlink; file transfers do not follow it. Give the real path.`
      : info.isFile()
        ? undefined
        : `REFUSED: ${path} is not a regular file (a FIFO, device or socket).`;

/** Read the local file for `ssh_put`: a regular file, not through a symlink, at most TRANSFER_MAX_BYTES. */
const readLocalFile = (path: string) =>
  Effect.tryPromise({
    try: async () => {
      const info = await lstat(path).catch(() => undefined);
      if (!info) throw new Error(`The local file ${path} does not exist.`);
      const why = notRegular(path, info);
      if (why) throw new Error(why);
      // O_NOFOLLOW and the second check: the path cannot have become a symlink or something else since.
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const opened = await handle.stat();
        const changed = notRegular(path, opened);
        if (changed) throw new Error(changed);
        if (opened.size > TRANSFER_MAX_BYTES) {
          throw new Error(
            `${path} is ${opened.size} bytes, over the ${megabytes(TRANSFER_MAX_BYTES)} limit of ssh_put. Split or compress it and upload the parts.`,
          );
        }
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    },
    catch: (e) => new ToolError({ message: e instanceof Error ? e.message : String(e) }),
  });

/** A backup folder name: the time, to the millisecond, in UTC. */
const timestamp = () => new Date().toISOString().replace(/[:.]/g, "-");

export const makeTransfers = (options: TransfersOptions): Transfers => {
  const { connections } = options;
  const seconds = `${options.timeoutMs / 1000} s`;

  const vanishedError = (host: string) =>
    new ToolError({
      message: `The Connection to '${host}' vanished during the transfer, and ssh did not log in again. Call ssh_connect to open a new Connection.`,
    });

  /** Stop a timed-out or aborted `ssh_put` on the Host and undo its write; says what happened. */
  const undoPut = (target: SshTarget, remotePath: string, work: string) =>
    runProcess(SSH_BIN, remoteArgs(target, shCommand(undoScript(remotePath, work))), {
      env: sshEnv(),
      timeoutMs: UNDO_TIMEOUT_MS,
    }).pipe(
      Effect.map((r) =>
        r.code === 0 && !r.timedOut
          ? r.out.trim()
          : `Undoing the write failed (${r.timedOut ? "timed out" : sshReason(r.stderr) || `exit ${r.code}`}); check ${remotePath} and the backups in ~/.ssh-secrets-mcp-backups on the Host.`,
      ),
    );

  const put: Transfers["put"] = ({ host, localPath, remotePath, mode }) =>
    Effect.gen(function* () {
      yield* checkRemotePath(remotePath);
      const newMode = yield* checkMode(mode);
      const local = yield* resolveLocalPath(localPath, options.localPaths);
      const data = yield* readLocalFile(local);
      const target = yield* connections.use(host);
      const hash = sha256(data);
      const work = `"\${TMPDIR:-/tmp}"/ssh-secrets-mcp-put-${randomBytes(8).toString("hex")}`;
      const script = putScript({ target: remotePath, sha256: hash, mode: newMode, stamp: timestamp(), work });
      const where = `${host}:${remotePath}`;

      const result = yield* runProcess(SSH_BIN, remoteArgs(target, shCommand(script)), {
        env: sshEnv(),
        input: data,
        timeoutMs: options.timeoutMs,
      }).pipe(
        // An aborted call: the ssh client is gone, but the script may still be writing on the Host.
        Effect.onInterrupt(() => undoPut(target, remotePath, work)),
      );
      if (result.timedOut) {
        const undone = yield* undoPut(target, remotePath, work);
        return yield* new ToolError({ message: `ssh_put to ${where} timed out after ${seconds}. ${undone}` });
      }
      if (yield* connections.vanished(host, target, result)) return yield* vanishedError(host);
      if (result.code !== 0) {
        return yield* new ToolError({
          message: `ssh_put to ${where} failed: ${sshReason(result.stderr) || `exit ${result.code ?? "unknown"}`}`,
        });
      }
      const backup = /^backup (.+)$/m.exec(result.out)?.[1];
      const kept = /^kept (.+)$/m.exec(result.out)?.[1];
      const checked = /^sha256 ([0-9a-f]{64})$/m.exec(result.out)?.[1];
      if (checked !== hash) {
        return yield* new ToolError({
          message: `ssh_put to ${where}: the Host did not confirm the SHA-256 ${hash}.${backup ? ` Backup of the old file: ${backup}.` : ""}`,
        });
      }
      return {
        text: [
          `Uploaded ${local} to ${where} as ${target.loginUser}.`,
          `Size: ${data.length} bytes. SHA-256: ${hash} (checked on the Host).`,
          backup ? `Backup of the old file: ${backup}. The file kept its ${kept}.` : `New file, mode ${newMode ?? DEFAULT_MODE}.`,
        ].join("\n"),
      };
    });

  /**
   * Write the downloaded bytes next to the local file, then move them into place: a failure leaves the local file
   * unchanged. Without `overwrite`, `link` refuses atomically if the file appeared during the download.
   */
  const writeLocal = (dest: string, data: Buffer, overwrite: boolean) =>
    Effect.acquireUseRelease(
      Effect.sync(() => join(dirname(dest), `.${basename(dest)}.ssh-secrets-mcp-${randomBytes(6).toString("hex")}.part`)),
      (part) =>
        Effect.tryPromise({
          try: async () => {
            await writeFile(part, data, { mode: 0o600, flag: "wx" });
            if (overwrite) await rename(part, dest);
            else await link(part, dest);
          },
          catch: (e) =>
            new ToolError({
              message:
                (e as NodeJS.ErrnoException).code === "EEXIST"
                  ? `The local file ${dest} was created during the download; it was not replaced. Set overwrite: true to replace it.`
                  : `Writing the local file ${dest} failed: ${e instanceof Error ? e.message : String(e)}. It was not changed.`,
            }),
        }),
      (part) => Effect.promise(() => rm(part, { force: true })),
    );

  /** The local file `ssh_get` writes: refused if it exists without `overwrite`, or is not a regular file. */
  const checkDestination = (dest: string, overwrite: boolean) =>
    Effect.gen(function* () {
      const info = yield* Effect.promise(() => lstat(dest).catch(() => undefined));
      if (!info) return false;
      const why = notRegular(dest, info);
      if (why) return yield* new ToolError({ message: why });
      if (!overwrite) {
        return yield* new ToolError({
          message: `The local file ${dest} exists. Set overwrite: true to replace it. Nothing was downloaded.`,
        });
      }
      return true;
    });

  const get: Transfers["get"] = ({ host, remotePath, localPath, overwrite }) =>
    Effect.gen(function* () {
      yield* checkRemotePath(remotePath);
      const dest = yield* resolveLocalPath(localPath, options.localPaths);
      yield* checkDestination(dest, overwrite);
      const target = yield* connections.use(host);
      const where = `${host}:${remotePath}`;
      const result = yield* runProcess(SSH_BIN, remoteArgs(target, shCommand(getScript(remotePath))), {
        env: sshEnv(),
        timeoutMs: options.timeoutMs,
        stdoutLimit: TRANSFER_MAX_BYTES,
      });
      if (result.stdoutOverLimit) {
        return yield* new ToolError({
          message: `ssh_get from ${where} failed: the file grew past the ${megabytes(TRANSFER_MAX_BYTES)} limit during the download. The local file was not changed.`,
        });
      }
      if (result.timedOut) {
        return yield* new ToolError({
          message: `ssh_get from ${where} timed out after ${seconds}. The local file was not changed.`,
        });
      }
      if (yield* connections.vanished(host, target, result)) return yield* vanishedError(host);
      if (result.code !== 0) {
        return yield* new ToolError({
          message: `ssh_get from ${where} failed: ${sshReason(result.stderr) || `exit ${result.code ?? "unknown"}`} The local file was not changed.`,
        });
      }
      const data = result.stdout ?? Buffer.alloc(0);
      // Check again just before writing: a folder on the way may have been replaced during the download.
      const again = yield* resolveLocalPath(localPath, options.localPaths);
      if (again !== dest) {
        return yield* new ToolError({
          message: `REFUSED: local path '${localPath}' now resolves to ${again}, not ${dest}. The local file was not changed.`,
        });
      }
      const replaced = yield* checkDestination(dest, overwrite);
      yield* writeLocal(dest, data, overwrite);
      return {
        text: [
          `Downloaded ${where} as ${target.loginUser} to ${dest}${replaced ? ", replacing the local file" : ""}.`,
          `Size: ${data.length} bytes. SHA-256: ${sha256(data)}.`,
        ].join("\n"),
      };
    });

  return { put, get };
};
