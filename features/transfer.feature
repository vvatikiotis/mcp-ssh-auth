@area-transfer
Feature: Transferring files
  As an Operator
  I want the agent to upload and download single files, with a backup of each remote file it changes
  So that a failed or stopped upload leaves a way back to the old file, and a download never writes to a place that holds Credentials or the harness's settings

  Without an open Connection, `id-tools-no-connection` applies.

  Out of scope: folder transfer.

  @id-transfer-regular-files-only
  Scenario: Single regular files only
    Given a file transfer
    Then it transfers a single regular file only
    And directories, symlinks, FIFOs and devices are refused
    And the error for a directory suggests `ssh_run` with `tar`

  @id-transfer-hard-links
  Scenario: A local file with more than one hard link
    Another name of the same file may be inside one of the places listed in `id-transfer-local-path-places`, and no check of the path can see that.
    For example, after `ln ~/.ssh/id_ed25519 ./notes.txt`, `ssh_put(local_path: "notes.txt", …)` is refused.

    Given the local file of `ssh_put` or `ssh_put_sudo` has more than one hard link
    Then the call fails without uploading
    And the error suggests copying it to a new file first

  @id-transfer-remote-path-absolute
  Scenario: Remote paths are absolute
    Given a file transfer
    Then its remote path must be absolute

  @id-transfer-remote-path-plain
  Scenario: Remote paths have no `..` part and no control character
    The path of a backup holds the remote path, so a `..` part would take the backup out of its folder.

    Given a file transfer
    When its remote path has a `..` part, or a control character such as a newline
    Then the call fails before anything runs on the Host, with "The remote path must not have a '..' part or a control character. Give the plain path."

  @id-transfer-local-path-places
  Scenario: Where a local path may be
    The MCP server enforces all of this itself: it writes downloaded files from its own process, which the harness's protections (see `features/harness-setup.feature`) do not cover.

    Given a file transfer
    Then its local path must resolve (symlinks followed) inside the working directory: the folder the harness started the MCP server in (MCP roots are not used)
    And never inside the `pass` store, `~/.ssh`, `~/.gnupg`, the control socket folder, `~/.config/ssh-secrets-mcp/`, `/opt/homebrew`, `/usr/local`, or the folders of `pass_path` and `gpg_path` if set

  @id-transfer-local-path-harness-files
  Scenario: A local path never reaches the harness's settings
    A downloaded file there could change the harness's approvals or add an MCP server.

    Given a file transfer
    Then its local path never contains a `.claude` or `.pi` folder, never names a file called `.mcp.json`, and is never `~/.claude.json`

  @id-transfer-size-limit
  Scenario: The size limit
    Given a file transfer, in either direction
    Then the size limit is 100 MB (104,857,600 bytes; a file of exactly that size is allowed)

  @id-transfer-linux-host
  Scenario: Transfers need a Linux Host
    Known limit: on any other Host, transfers are not supported.

    Given a file transfer
    Then it needs a Linux Host with GNU coreutils (`sha256sum`, `readlink -f`, `stat -c`; for `ssh_put_sudo`, `chroot --userspec` at `/usr/sbin/chroot`) and a readable `/proc`
    And on a Host whose `stat` takes neither `-c` (GNU) nor `-f` (BSD), `ssh_put` to `/srv/app.conf` on example-host-2 fails before writing, with:
      """
      ssh_put to example-host-2:/srv/app.conf failed: Cannot read the owner, group and mode of files on the Host: its stat takes neither -c (GNU) nor -f (BSD). /srv/app.conf was not changed.
      """

  @id-transfer-timeout
  Scenario: The timeout of a transfer
    Given a file transfer
    Then its timeout is 120 s
    And for `ssh_put_sudo` the 120 s are the total for the wait for another upload (see `id-transfer-wait-abort`) and both steps
    And the time spent reading the `pass` entry is not counted (see `id-credentials-read-time-not-counted`)

  @id-transfer-upload-step-timeout
  Scenario: The upload step of `ssh_put_sudo` uses all the time
    Given an `ssh_put_sudo` call
    When its 120 s run out before the upload step ends
    Then the write step does not start
    And for example-host-2:/srv/app.conf the error is:
      """
      ssh_put_sudo to example-host-2:/srv/app.conf timed out after 120 s. /srv/app.conf was not changed.
      """

  @id-transfer-put-timeout-undo
  Scenario: An upload times out or is aborted
    Given an `ssh_put` or `ssh_put_sudo` call
    When it times out, or the tool call is aborted
    Then it restores the backup or removes a new file, as on a failed write
    And `id-transfer-not-undone` and `id-transfer-undo-fails` say what happens when it cannot

  @id-transfer-get-timeout
  Scenario: A download times out or is aborted
    Given an `ssh_get` or `ssh_get_sudo` call
    When it times out, or the tool call is aborted
    Then the local file is left unchanged

  @id-transfer-timeout-connection-broken
  Scenario: A transfer times out and the Connection is broken too
    The MCP server does not check the Connection after the timeout: the next call finds out whether it vanished.

    Given `ssh_put`, `ssh_put_sudo`, `ssh_get` or `ssh_get_sudo` runs on a Connection
    When its 120 s run out, and the Connection vanished or it is not known whether it did (see `id-tools-exit-255-socket-unchecked` and `id-tools-check-other-answer`)
    Then the error is the one after a timeout, never the one of a lost Connection
    And after an upload it says what undoing did, or that undoing failed (see `id-transfer-undo-fails`)
    And after a download it is "<tool> from <host>:<path> timed out after 120 s. The local file was not changed."

  @id-transfer-undo-after-temp-backup-deleted
  Scenario: Undoing runs after the script deleted its temporary backup
    The script marks the temporary backup as gone before it deletes it, and undoing restores the file only from a backup that exists.

    Given a timeout or abort of `ssh_put` or `ssh_put_sudo`
    When undoing runs after the Host's script deleted its temporary backup
    Then the file is not restored from it, and stays as the script wrote and checked it
    And the error does not name the deleted backup

  @id-transfer-undo-after-last-line
  Scenario: Undoing runs after the script printed its last line
    Given a timeout or abort of `ssh_put` or `ssh_put_sudo`
    When undoing runs after the script printed its last line, and the script's work folder still exists
    Then it undoes nothing
    And after a timeout the error is "<tool> to <host>:<path> timed out after 120 s. The remote step had already ended, so there was nothing to undo; check <path>."

  @id-transfer-undo-no-work-folder
  Scenario: Undoing finds no work folder
    The script creates its work folder first and removes it last, so undoing cannot tell a script that ended from one that did not start.

    Given a timeout or abort of `ssh_put` or `ssh_put_sudo`
    When undoing finds no work folder of the call
    Then it undoes nothing
    And after a timeout the error is "<tool> to <host>:<path> timed out after 120 s. The remote step had already ended, or had not started, so there was nothing to undo; check <path>."

  @id-transfer-undo-backup-gone
  Scenario: Undoing finds the recorded backup gone
    Given a timeout or abort of `ssh_put` or `ssh_put_sudo`
    When undoing finds the recorded backup gone, and the script had not printed its last line
    Then the file is not touched
    And after a timeout the error is "<tool> to <host>:<path> timed out after 120 s. Not restored: the backup <backup> is gone; check <path>."

  @id-transfer-undo-before-write
  Scenario: A timeout or abort before the write started
    Given a timeout or abort of `ssh_put` or `ssh_put_sudo` before the write of the file started
    Then undoing restores nothing
    And after a timeout the error is "<tool> to <host>:<path> timed out after 120 s. <path> was not changed.", or the error of `id-transfer-undo-no-work-folder` when the work folder does not exist
    And a finished first backup stays in the Connection's folder as its first backup

  @id-transfer-undo-kills-group
  Scenario: Undoing first stops the Host's script
    The script records its process group when it starts.

    Given a timeout or abort of `ssh_put` or `ssh_put_sudo`
    When undoing runs
    Then it first stops every process of the Host's script
    And undoing sends `SIGKILL` to that whole group, then waits up to 5 s for the group to end
    And through sudo, the group also holds sudo and the Login user's `/bin/sh` that started it, and they stop too

  @id-transfer-undo-leader-start-time
  Scenario: Undoing kills a process group only while its leader runs
    The script also records the start time of the group's leader.

    Given a timeout or abort of `ssh_put` or `ssh_put_sudo`
    When undoing runs
    Then it sends `SIGKILL` only when the leader still runs with that start time, so a process group number that the Host gave out again is never killed

  @id-transfer-undo-leader-ended-empty
  Scenario: The leader has ended and the group is empty
    Given a timeout or abort of `ssh_put` or `ssh_put_sudo`
    And the leader of the script's process group has ended and the group is empty
    When undoing runs
    Then undoing undoes as usual

  @id-transfer-script-first-step
  Scenario: The script's first step
    The upload step of `ssh_put_sudo` is not covered: it runs as the Login user, and its `cat` ends by itself when the ssh client ends.

    Known limit: a stall before root's script starts (inside sudo) is not stopped.

    Given the Host's script of `ssh_put` or `ssh_put_sudo` starts
    Then it creates its private work folder and records its process group as its first step, before the checks of the remote path, so undoing can stop it at any point
    And so "Cannot create the private temporary folder <work folder> on the Host." and the `/proc` error of `id-transfer-proc-unreadable` come before the error on `stat`, and before every refusal of the remote path
    And the texts of those refusals do not change, and the script still removes its work folder after them
    And through sudo, the `SUDO_UID`/`SUDO_GID` and `/usr/sbin/chroot` errors still come after the checks of the remote path

  @id-transfer-record-unwritable
  Scenario: The script cannot write the record
    Given the Host's script of `ssh_put` or `ssh_put_sudo` cannot write the record into its work folder
    Then it fails before any write with "<tool> to <host>:<path> failed: Cannot write to the private temporary folder <work folder> on the Host; <path> was not changed."

  @id-transfer-no-record
  Scenario: The work folder holds no record
    The script writes the whole record at once, so undoing never reads half of one.

    Given a timeout or abort of `ssh_put` or `ssh_put_sudo`
    And the work folder holds no record (the script stopped before it wrote one)
    When undoing runs
    Then undoing signals no process, and undoes as usual

  @id-transfer-not-undone
  Scenario: Undoing does not undo
    Given a timeout or abort of `ssh_put` or `ssh_put_sudo`
    And the group still runs 5 s after the `SIGKILL`, or the recorded process group is not a number of 2 or more, or the leader has ended and the group is not empty
    When undoing runs
    Then undoing does not undo: it does not restore the file, does not remove a new file, and keeps the temporary backup
    And it removes only its own work folder
    And undoing never sends a signal to `-1` or `0`
    And the error reads:
      """
      <tool> to <host>:<path> timed out after 120 s. <Not undone text> <path> may be unchanged, fully written (SHA-256 <sha256>), or partly written. If it existed before, its old content is in the backup <root>/<stamp><path> or <root>/<stamp>-temporary-<id><path>.
      """
    And the MCP server builds every path in it, never from what the Host printed
    And the Not undone text names the case:
      | Case                                                   | Not undone text                                                                                                                                         |
      | the group still runs 5 s after the `SIGKILL`           | Not undone: a process of the write on the Host still ran 5 s after undoing killed it, so it could still change <path>.                                 |
      | the record is not a process group of 2 or more         | Not undone: the record of the write's process group on the Host is damaged, so undoing could not stop the write, and it could still change <path>.     |
      | the leader has ended and the group is not empty        | Not undone: the process that started the write on the Host ended while other processes of the write still run, so they could still change <path>.     |
    And undoing tells the MCP server the case only on the last line of its output, so a line the Login user's shell files print cannot fake it

  @id-transfer-undo-fails
  Scenario: The command that undoes the write fails
    Given a timeout of `ssh_put` or `ssh_put_sudo`
    When the command that undoes the write fails or times out itself
    Then the error reads:
      """
      <tool> to <host>:<path> timed out after 120 s. Undoing the write failed (<reason>). <path> may be unchanged, fully written (SHA-256 <sha256>), or partly written. If it existed before, its old content is in the backup <root>/<stamp><path> or <root>/<stamp>-temporary-<id><path>.
      """
    And `<reason>` is `timed out`, or the error output of that command, or `exit <n>` when it printed none
    And the MCP server builds every path in it, as in `id-transfer-vanished-during-write`, never from what the Host printed
    And the error ends with the copy that may be left on the Host (see `id-transfer-copy-left-put` and `id-transfer-copy-left-put-sudo`)

  @id-transfer-aborted-not-undone
  Scenario: The tool call was aborted, and undoing does not undo or fails
    Given the tool call of `ssh_put` or `ssh_put_sudo` was aborted, and undoing does not undo (see `id-transfer-not-undone`)
    Then the MCP server writes one line to stderr, as for a failed clean-up (see `id-process-clean-up-fails`):
      """
      ssh-secrets-mcp: <tool> to <host>:<path> was aborted. <Not undone text> <path> may be unchanged, fully written (SHA-256 <sha256>), or partly written. If it existed before, its old content is in the backup <root>/<stamp><path> or <root>/<stamp>-temporary-<id><path>.
      """
    And when the command that undoes the write fails instead, the line is:
      """
      ssh-secrets-mcp: <tool> to <host>:<path> was aborted. Undoing the write failed (<reason>). <path> may be unchanged, fully written (SHA-256 <sha256>), or partly written. If it existed before, its old content is in the backup <root>/<stamp><path> or <root>/<stamp>-temporary-<id><path>.
      """
    And there `<reason>` is only `timed out`, `exit <n>`, `the local ssh client did not start` or `the local ssh client was stopped by a signal`: the line never holds text that the Host printed, so no sudo password can reach the harness's log
    And the line does not name the copy that may be left on the Host
    And every other text of undoing after an abort is dropped, as the call returns no result, except for `id-transfer-aborted-restore-fails`

  @id-transfer-aborted-restore-fails
  Scenario: The tool call was aborted, and restoring the old file fails
    Known limit: if the script on the Host ends before undoing starts, for example because the Login user's shell files are slow, it has already tried to restore the file itself. No line is written then, also if that failed.

    Given the tool call of `ssh_put` or `ssh_put_sudo` was aborted, and restoring the file from its backup fails
    Then the MCP server writes one line to stderr:
      """
      ssh-secrets-mcp: <tool> to <host>:<path> was aborted. Restoring the old file failed: <path> may be damaged. Its old content is in the backup <root>/<stamp><path> or <root>/<stamp>-temporary-<id><path>.
      """
    And the line never holds text that the Host printed

  @id-transfer-proc-unreadable
  Scenario: The script cannot read its process group from `/proc`
    Given the Host's script of `ssh_put` or `ssh_put_sudo` cannot read its process group from `/proc`
    Then it fails before any write with "<tool> to <host>:<path> failed: Cannot read the process group of the script on the Host from /proc, which <tool> needs to stop the script after a timeout; <path> was not changed."
    And the same error covers a start time of the group's leader that cannot be read, and a process group below 2

  @id-transfer-put-steps
  Scenario: How an upload writes the file
    Given an `ssh_put` or `ssh_put_sudo` call
    Then it uploads to a private temporary file on the Host, backs up an existing file (see `id-transfer-backup-first-change`), overwrites it in place (same inode, owner, mode), and checks the SHA-256

  @id-transfer-put-failed-write
  Scenario: A failed write or a checksum mismatch
    Given an `ssh_put` or `ssh_put_sudo` call
    When the write fails, or the checksum does not match
    Then it restores the file from its backup, or removes a new file

  @id-transfer-put-no-remote-folder
  Scenario: A missing remote folder
    Given an `ssh_put` or `ssh_put_sudo` call to a remote folder that is missing
    Then the folder is not created

  @id-transfer-put-stderr
  Scenario: Text on stderr never changes the result of an upload
    Given another program prints on the Host's stderr during `ssh_put` or `ssh_put_sudo`, for example one that the Login user's `~/.bashrc` started in the background
    Then the MCP server reads what its own scripts printed from stdout alone, so the result is the same as without that text
    And the search for the sudo password still covers both stdout and stderr (see `id-sudo-password-exposed` and `id-sudo-password-exposed-upload`)

  @id-transfer-script-signals
  Scenario: The signals the Host's script handles
    Known limit: the script sees that the Connection vanished only when it next prints a line, at the latest once the file is written and checked; until then it keeps writing. A Connection lost without the Host seeing it (no TCP close), or a script killed with SIGKILL, leaves the file and the copies on the Host as they are.

    Given the Host's script that writes the file (all of `ssh_put`; the write step of `ssh_put_sudo`)
    Then it ignores SIGPIPE
    And it exits on SIGHUP, SIGINT and SIGTERM, and when it cannot print a line of output, as after the Connection vanished

  @id-transfer-script-exit-early
  Scenario: The script exits before its last line
    Given the script exits before it has printed its last line, the SHA-256 of the written file
    Then on its way out it does what undoing after a timeout does: it restores the file from its backup, or removes a new file; it deletes the temporary backup; and it removes its private work folder
    And it restores the file only once the write of the file has started

  @id-transfer-script-exit-before-write
  Scenario: The script exits before the write started
    Given the script exits before it has printed its last line, the SHA-256 of the written file
    And the write of the file had not started
    Then the file is unchanged, and the script only deletes the temporary backup, or a first backup that it had not finished, and removes its work folder

  @id-transfer-script-exit-after-last-line
  Scenario: The script exits after its last line
    Given the script has printed its last line
    When it exits
    Then it undoes nothing, and then deletes the temporary backup

  @id-transfer-script-own-error
  Scenario: The script failed with an error of its own
    Given the script failed with an error of its own (it rolled back a failed write, or refused the call)
    Then it undoes nothing more, and only removes its work folder

  @id-transfer-sigterm-during-write
  Scenario: SIGTERM during the write
    Given the script gets SIGTERM during the write, and the Connection stays open
    Then the file is restored from its backup, or a new file is removed, and the call fails with what undoing did
    And the error does not name the signal
    And for `ssh_put_sudo` to example-host-2:/srv/app.conf the error is:
      """
      ssh_put_sudo to example-host-2:/srv/app.conf failed: Restored /srv/app.conf from the backup /var/backups/ssh-secrets-mcp/<YYYY>-<MM>-<DD>T09-30-05-123Z/srv/app.conf.
      """

  @id-transfer-script-second-signal
  Scenario: A second signal while the script undoes the write
    Given the script gets SIGHUP, SIGINT or SIGTERM during the write, and undoes it
    When a second such signal comes before the undoing ends
    Then the script still undoes the write to the end: the file is restored in full from its backup, or a new file is removed

  @id-transfer-no-later-undo
  Scenario: The MCP server does not undo a write later
    Given the Connection vanished during a write
    When the next `ssh_connect` runs
    Then it does not restore the file

  @id-transfer-vanished-during-write
  Scenario: The Connection vanishes while the file is written
    The MCP server does not know the Login user's home folder.

    Given the Connection vanishes during `ssh_put`, or during the write step of `ssh_put_sudo`
    Then the call fails with:
      """
      The Connection to '<host>' vanished while <path> was being written, and ssh did not log in again. <path> may be unchanged, fully written (SHA-256 <sha256>), or partly written. If it existed before, its old content is in the backup <root>/<stamp><path> or <root>/<stamp>-temporary-<id><path>. Call ssh_connect to open a new Connection.
      """
    And `<sha256>` is the SHA-256 of the local file
    And `<root>` is the call's backup folder (see `id-transfer-backup-root`), `<stamp>` the time the Connection opened, and `<id>` the call's own random part, the `<random>` of its temporary backup
    And the MCP server builds every part of these paths itself, never from a path the Host printed
    And for `ssh_put`, `<root>` is shown as `~/.ssh-secrets-mcp-backups`
    And for `ssh_put` to example-host-2:/srv/app.conf the error is:
      """
      The Connection to 'example-host-2' vanished while /srv/app.conf was being written, and ssh did not log in again. /srv/app.conf may be unchanged, fully written (SHA-256 <sha256>), or partly written. If it existed before, its old content is in the backup ~/.ssh-secrets-mcp-backups/<YYYY>-<MM>-<DD>T09-30-05-123Z/srv/app.conf or ~/.ssh-secrets-mcp-backups/<YYYY>-<MM>-<DD>T09-30-05-123Z-temporary-<id>/srv/app.conf. Call ssh_connect to open a new Connection.
      """

  @id-transfer-write-cannot-tell
  Scenario: ssh exits with 255 after the write, and the MCP server cannot tell whether the Connection vanished
    Given ssh exits with 255 after the write, and the MCP server cannot tell whether the Connection vanished (see `id-tools-exit-255-socket-unchecked` and `id-tools-check-other-answer`)
    Then the error's sentence "The command may or may not have run." becomes the two sentences "<path> may be unchanged, fully written (SHA-256 <sha256>), or partly written." and "If it existed before, its old content is in the backup <root>/<stamp><path> or <root>/<stamp>-temporary-<id><path>." of `id-transfer-vanished-during-write`, placed before the sentence on what the Operator checks when the error has one

  @id-transfer-signal-write
  Scenario: A signal stops the local ssh client while the file is written
    Given `ssh_put`, or the write step of `ssh_put_sudo`, runs
    When a signal that the MCP server did not send stops the local ssh client
    Then the call fails with:
      """
      <tool> to <host>:<path> failed: the local ssh client was stopped by a signal. <path> may be unchanged, fully written (SHA-256 <sha256>), or partly written. If it existed before, its old content is in the backup <root>/<stamp><path> or <root>/<stamp>-temporary-<id><path>.
      """
    And the MCP server builds every path in it, as in `id-transfer-vanished-during-write`, never from what the Host printed
    And the error ends with the copy that may be left on the Host (see `id-transfer-copy-left-put` and `id-transfer-copy-left-put-sudo`)

  @id-transfer-exit-255-write
  Scenario: ssh exits with 255 while the file is written, and the Connection is open
    ssh catches some signals, such as `SIGTERM`, and exits with 255. The script on the Host never exits with 255.

    Given `ssh_put`, or the write step of `ssh_put_sudo`, runs
    When ssh exits with 255, and the Connection is still open (see `id-tools-check-open`)
    Then the call fails with:
      """
      <tool> to <host>:<path> failed: <reason>. <path> may be unchanged, fully written (SHA-256 <sha256>), or partly written. If it existed before, its old content is in the backup <root>/<stamp><path> or <root>/<stamp>-temporary-<id><path>.
      """
    And `<reason>` is the error output, without a closing period, or `exit 255` when there is none
    And the MCP server builds every path in it, as in `id-transfer-vanished-during-write`, never from what the Host printed
    And the error ends with the copy that may be left on the Host (see `id-transfer-copy-left-put` and `id-transfer-copy-left-put-sudo`)

  @id-transfer-signal-upload
  Scenario: A signal stops the local ssh client during the upload step
    Given the upload step of `ssh_put_sudo` runs
    When a signal that the MCP server did not send stops the local ssh client
    Then the write step does not run, and the call fails with "ssh_put_sudo to <host>:<path> failed: the local ssh client was stopped by a signal. <path> was not changed."

  @id-transfer-signal-get
  Scenario: A signal stops the local ssh client during a download
    Given an `ssh_get` or `ssh_get_sudo` call
    When a signal that the MCP server did not send stops the local ssh client
    Then the call fails with "<tool> from <host>:<path> failed: the local ssh client was stopped by a signal. The local file was not changed."

  @id-transfer-client-not-started
  Scenario: The local ssh client of a transfer cannot start
    Given the local ssh client of `ssh_put`, of the upload step of `ssh_put_sudo`, of `ssh_get` or of `ssh_get_sudo` cannot start (see `id-run-client-not-started`)
    Then nothing runs on the Host
    And an upload fails with "The local ssh client did not start: <reason>. Nothing was run on '<host>'. <path> was not changed."
    And a download fails with "The local ssh client did not start: <reason>. Nothing was run on '<host>'. The local file was not changed."
    And after an upload step that did not start, the MCP server does not try to remove the upload folder, and the error names no copy

  @id-transfer-write-step-client-not-started
  Scenario: The local ssh client of the write step cannot start
    The upload step already ran on the Host, so the error does not say that nothing was run there.

    Given the upload step of `ssh_put_sudo` succeeded
    And the local ssh client of the write step cannot start (see `id-run-client-not-started`)
    Then the call fails with "The local ssh client did not start: <reason>. sudo did not run on '<host>'. <path> was not changed."
    And the sentence of `id-transfer-upload-folder-not-removed` follows on its own line when removing the upload folder did not work

  @id-transfer-copy-left-put
  Scenario: The copy that the script of `ssh_put` may leave on the Host
    Given the error of `id-transfer-vanished-during-write`, `id-transfer-write-cannot-tell`, `id-transfer-undo-fails`, `id-transfer-signal-write` or `id-transfer-exit-255-write` for `ssh_put`
    Then it ends with the copy that the script may leave on the Host, on its own line:
      """
      A copy of the file may be left on the Host, in a folder only the Login user and root can read. Remove it with ssh_run: rm -rf -- "${TMPDIR:-/tmp}"/ssh-secrets-mcp-put-<id>
      """
    And the folder it names is the one the script creates: `ssh_put` runs it as the Login user, with the Login user's `TMPDIR`

  @id-transfer-copy-left-put-sudo
  Scenario: The copy that the script of `ssh_put_sudo` may leave on the Host
    Given the error of `id-transfer-vanished-during-write`, `id-transfer-write-cannot-tell`, `id-transfer-undo-fails`, `id-transfer-signal-write` or `id-transfer-exit-255-write` for `ssh_put_sudo`
    Then it ends with the copy that the script may leave on the Host, on its own line:
      """
      A copy of the file may be left on the Host, in a folder only root can read. Remove it with ssh_run_sudo: rm -rf -- /tmp/ssh-secrets-mcp-put-<id>
      """
    And then the sentence on the upload folder of `id-transfer-upload-folder-not-removed`, when removing that folder did not work
    And the folder it names is the one the script creates: through sudo, root's script always uses `/tmp`, whatever `TMPDIR` sudo sets

  @id-transfer-get-vanished
  Scenario: The Connection vanishes during a download
    Given the Connection vanishes during `ssh_get` or `ssh_get_sudo`
    Then the call fails with "The Connection to '<host>' vanished during the transfer, and ssh did not log in again. Call ssh_connect to open a new Connection.", the vanished error of every transfer

  @id-transfer-put-sudo-two-steps
  Scenario: `ssh_put_sudo` works in two steps
    Once sudo ends after the write step, the Login user's `/bin/sh` removes the folder of the upload step (see `id-sudo-put-write-step` and `id-sudo-put-write-step-undone`).

    Given an `ssh_put_sudo` call
    Then first, as the Login user, it uploads the file to a private temporary folder on the Host, `"${TMPDIR:-/tmp}"/ssh-secrets-mcp-up-<id>`
    And then, through sudo, it writes the file to the remote path
    And after both steps, also when the call failed or was aborted, it removes that folder as the Login user, through the same Connection

  @id-transfer-upload-folder-name
  Scenario: The upload step names another folder
    The MCP server takes the folder from the last line `upload <folder>` that the upload step prints.

    Given an `ssh_put_sudo` call
    And the folder named by the last line `upload <folder>` of the upload step is not `ssh-secrets-mcp-up-<id>`, the name of the call's own folder
    Then the write step does not run, and the call fails with:
      """
      ssh_put_sudo to <host>:<path> failed: The upload step named a folder other than this call's ssh-secrets-mcp-up-<id>, so something in the Login user's shell files on '<host>' may print lines of its own. sudo did not run; <path> was not changed. The Operator checks the Login user's shell files on '<host>' (Operator-Guide.md, "Sudo password exposed", step 1).
      """
    And the error never repeats the line the Host printed
    And the MCP server still removes the call's own upload folder, and the sentence of `id-transfer-upload-folder-not-removed` follows on its own line when that removal did not work
    And when a program that the Login user's `~/.bashrc` starts in the background prints `upload /etc` last, for example-host-2:/srv/app.conf, the error is:
      """
      ssh_put_sudo to example-host-2:/srv/app.conf failed: The upload step named a folder other than this call's ssh-secrets-mcp-up-<id>, so something in the Login user's shell files on 'example-host-2' may print lines of its own. sudo did not run; /srv/app.conf was not changed. The Operator checks the Login user's shell files on 'example-host-2' (Operator-Guide.md, "Sudo password exposed", step 1).
      """

  @id-transfer-upload-folder-name-checked-when
  Scenario: When the name of the upload folder is checked
    Given the upload step of an `ssh_put_sudo` call ends
    Then the name is checked only when the upload step succeeded and printed an `upload /…` line
    And an upload step that failed keeps its own error

  @id-transfer-write-step-reads-as-login-user
  Scenario: The write step reads the upload as the Login user
    The Login user controls the folder, its parent folders and every line the upload step prints. `dd`'s folder differs between Hosts.
    For example, a line in the Login user's `~/.bashrc` replaces `data` with a symlink to `/etc/shadow`. The read is refused (Permission denied), and the call fails with the SHA-256 mismatch error: /srv/app.conf was not changed.

    Given the write step of `ssh_put_sudo`
    Then it reads `<folder>/data` as the Login user, never as root: `/usr/sbin/chroot --userspec="$SUDO_UID:$SUDO_GID" / dd … iflag=nonblock`
    And root keeps at most the size of the local file
    And a symlink, a named pipe (FIFO) or a device there opens only what the Login user can open
    And it never stalls the read, and it never fills the Host's `/tmp`
    And `dd` is found through sudo's `PATH`

  @id-transfer-write-step-read-fails
  Scenario: The read of the write step fails or is cut
    Given the write step of `ssh_put_sudo`
    And its read fails or is cut
    Then the call ends in the SHA-256 mismatch error, with `dd`'s own line before it

  @id-transfer-write-step-root-copy-fails
  Scenario: Root cannot write its copy
    Given the write step of `ssh_put_sudo`
    And root cannot write its copy into its work folder (for example when `/tmp` is full)
    Then the error is "ssh_put_sudo to <host>:<path> failed: The upload to /tmp/ssh-secrets-mcp-put-<id> failed; <path> was not changed.", with the copy's own error output, if any, on the lines between `failed: ` and `The upload`
    And that error comes only in this case

  @id-transfer-sudo-uid-unset
  Scenario: sudo sets no numeric `SUDO_UID` and `SUDO_GID`
    Given sudo sets no numeric `SUDO_UID` and `SUDO_GID`
    Then the write step of `ssh_put_sudo` fails without reading, after the checks of the remote path, with "ssh_put_sudo to <host>:<path> failed: Cannot tell which user ran sudo on the Host (SUDO_UID or SUDO_GID is not set), and ssh_put_sudo reads the upload as that user; <path> was not changed."

  @id-transfer-no-chroot
  Scenario: The Host has no `/usr/sbin/chroot`
    Given the Host has no `/usr/sbin/chroot`
    Then the write step of `ssh_put_sudo` fails without reading, after the checks of the remote path, with "ssh_put_sudo to <host>:<path> failed: The Host has no /usr/sbin/chroot (GNU coreutils), which ssh_put_sudo needs to read the upload as the Login user; <path> was not changed."

  @id-transfer-vanished-during-upload
  Scenario: The Connection vanishes during the upload step
    A Connection that vanishes during the write step fails the call with the error of `id-transfer-vanished-during-write`.

    Given the Connection vanishes during the upload step of `ssh_put_sudo`
    Then the call fails with "The Connection to '<host>' vanished during the upload to a temporary folder, before <path> was written: <path> was not changed, and ssh did not log in again. Call ssh_connect to open a new Connection."
    And for example-host-2:/srv/app.conf the error is:
      """
      The Connection to 'example-host-2' vanished during the upload to a temporary folder, before /srv/app.conf was written: /srv/app.conf was not changed, and ssh did not log in again. Call ssh_connect to open a new Connection.
      """

  @id-transfer-upload-cannot-tell
  Scenario: ssh exits with 255 after the upload step, and the MCP server cannot tell whether the Connection vanished
    Given ssh exits with 255 after the upload step of `ssh_put_sudo`, and the MCP server cannot tell whether the Connection vanished (see `id-tools-exit-255-socket-unchecked` and `id-tools-check-other-answer`)
    Then the error's sentence "The command may or may not have run." becomes "The upload to a temporary folder may or may not have run; <path> was not changed.", placed before the sentence on what the Operator checks when the error has one
    And for example-host-2:/srv/app.conf, when `ssh -O check` gives no answer within 10 s, the error is:
      """
      Cannot tell whether the Connection to 'example-host-2' vanished: ssh exited with 255, and ssh -O check on its control socket /tmp/ssh-secrets-mcp-501/Ab12Cd34Ef56Gh78/ctl-Ij90Kl12Mn34Op56 failed: timed out after 10 s. The upload to a temporary folder may or may not have run; /srv/app.conf was not changed.
      """

  @id-transfer-upload-folder-not-removed
  Scenario: Removing the folder of the upload step did not work
    Given removing the folder of the upload step of `ssh_put_sudo` did not work (the Connection vanished, `rm` failed, or `rm` timed out)
    Then the result or the error adds, naming the folder of that call:
      """
      A copy of the file may be left on the Host, in a folder only the Login user and root can read. Remove it with ssh_run: rm -rf -- "${TMPDIR:-/tmp}"/ssh-secrets-mcp-up-<id>
      """

  @id-transfer-upload-folder-not-removed-also
  Scenario: The sentence on the upload folder after a successful write, a vanished Connection, or a sudo leak
    Given removing the folder of the upload step of `ssh_put_sudo` did not work
    And the write succeeded, or the Connection vanished during the upload step or the write step, or the call failed with the "SUDO PASSWORD EXPOSED" error (see `id-sudo-password-exposed` and `id-sudo-password-exposed-upload`)
    Then the result or the error still adds the sentence of `id-transfer-upload-folder-not-removed`

  @id-transfer-copy-left-sentences-last
  Scenario: The sentences on copies left on the Host come last
    Each ends with a command, so text after it on its line would read as part of the command.

    Given a result or an error that holds sentences on copies left on the Host
    Then they come last, each on its own line, the sentence of `id-transfer-upload-folder-not-removed` last of all: after "Call ssh_connect to open a new Connection.", after the sentence on what the Operator checks, and as the last lines of a successful result

  @id-transfer-upload-ends-early
  Scenario: The upload step ends before it names its folder, or the upload is changed
    The MCP server cannot see that removal, nor the one by the Login user's `/bin/sh` after the write step.

    Known limit: a Connection lost without the Host seeing it (no TCP close) keeps the folder until sshd ends the session after its own timeout.

    Known limit: a Connection that vanishes between the two steps leaves the folder with a full copy of the file.

    Given the upload step of `ssh_put_sudo` ends before it gives the MCP server the folder's name (the Connection vanished, or the call timed out or was aborted), or the uploaded file's SHA-256 differs from the local file's
    Then the Host's script removes the folder itself, when sshd ends the session
    And the sentence of `id-transfer-upload-folder-not-removed` stays

  @id-transfer-upload-sha-mismatch
  Scenario: The upload arrived incomplete or changed
    Given the uploaded file's SHA-256 differs from the local file's, and the Connection is still open
    Then the call fails with "ssh_put_sudo to <host>:<path> failed: The upload to <folder> arrived incomplete or changed (SHA-256 mismatch). <path> was not changed."
    And for example-host-2:/srv/app.conf the error is:
      """
      ssh_put_sudo to example-host-2:/srv/app.conf failed: The upload to /tmp/ssh-secrets-mcp-up-<id> arrived incomplete or changed (SHA-256 mismatch). /srv/app.conf was not changed.
      """

  @id-transfer-backup-root
  Scenario: The backup folder of each upload tool
    Given an upload
    Then `<root>` is `~/.ssh-secrets-mcp-backups` for `ssh_put` and `/var/backups/ssh-secrets-mcp` for `ssh_put_sudo`

  @id-transfer-backup-folder
  Scenario: The backup folder of a Connection
    For example, a Connection to example-host-2 opened at 09:30:05.123 UTC on some day `<YYYY>-<MM>-<DD>`. Eleven minutes later, `ssh_put` to `/srv/app.conf` backs the file up to `~/.ssh-secrets-mcp-backups/<YYYY>-<MM>-<DD>T09-30-05-123Z/srv/app.conf`.

    Given `ssh_connect` opens a Connection
    Then it reads the time once, when the Connection opens, and keeps it with the Connection
    And every `ssh_put` and `ssh_put_sudo` on that Connection backs up into `<root>/<the time the Connection opened>/<remote path>`
    And a backup of `ssh_put_sudo` keeps the owner, group and mode of the file, and one of `ssh_put` keeps them as far as the Login user can set them
    And the folders that a backup makes have mode 0700
    And the time is in UTC, to the millisecond, with `-` in place of `:` and `.`

  @id-transfer-backup-first-change
  Scenario: The first change of an existing file on a Connection
    Given an open Connection
    When `ssh_put` or `ssh_put_sudo` first changes an existing file on it
    Then the file is backed up into the Connection's folder, the backup is kept, and the result reads "Backup of the old file: <path>. The file kept its owner <user>, group <group>, mode <mode>."

  @id-transfer-backup-first-upload-ended
  Scenario: A first upload that ended before it backed the file up
    Given a first upload of a file on a Connection that ended before it backed the file up (it was refused, or timed out during the upload)
    Then the file counts as not changed: the next upload of it makes the first backup

  @id-transfer-backup-created-then-failed
  Scenario: An upload created a file and then failed
    Given an upload created a file and then failed, removing the new file
    Then the file counts as not created by this Connection: when it exists at the next upload, that upload makes the first backup

  @id-transfer-backup-only-first-kept
  Scenario: Only the first backup is kept
    For example, two uploads of `/srv/app.conf` on one Connection. The Connection's folder holds `/srv/app.conf` as it was before the first upload, and nothing else.

    Known limit: if a failed call did not restore the file, the backup that the other tool then makes holds what the failed call left, and later results name that backup. The true first backup stays, and the error of the failed call names it (after an abort, the line on stderr does).

    Given `ssh_put` or `ssh_put_sudo` already made the first backup of a file on this Connection, also in a call that then failed and restored the file from it, or created the file in a call that succeeded
    When either tool uploads it again
    Then only the first backup is kept: it shows the file as it was before this Connection first changed it, and it stays where that upload put it, also when the other tool made it in a call that succeeded
    And the upload makes a temporary backup instead, at `<root>/<the time the Connection opened>-temporary-<random>/<remote path>`, used only to restore the file, and deletes it when the call succeeds
    And the result names the first backup: "The backup from before this Connection first changed the file stays in <path>. The file kept its owner <user>, group <group>, mode <mode>."
    And when the other tool made the first backup in a call that failed, the upload makes a backup of its own instead: the MCP server records no backup path from a call that failed

  @id-transfer-backup-created-by-connection
  Scenario: A file that this Connection created
    Given this Connection created the file
    When either tool uploads it again
    Then it has no first backup, and the result reads "No backup: this Connection created the file. The file kept its owner <user>, group <group>, mode <mode>."

  @id-transfer-backup-never-replaced
  Scenario: A backup in the Connection's folder is never replaced
    Known limit: the MCP server does not record an aborted upload. When an aborted upload of `ssh_put` or `ssh_put_sudo` kept a backup of the file, and the other tool then uploads the file on that Connection, it looks for the first backup only in its own `<root>`, and keeps a second backup there.

    Given a backup of the file is already in the Connection's folder (an aborted upload made it)
    Then it counts as the first backup
    And it is never replaced

  @id-transfer-backup-path-not-regular
  Scenario: Something other than a regular file is at the path of the first backup
    Given something other than a regular file is at the path of the first backup (a folder, or a symlink, also one that points nowhere)
    Then the call fails without writing: "<tool> to <host>:<path> failed: The backup to <backup> failed: it exists and is not a regular file; <path> was not changed."

  @id-transfer-same-path-waits
  Scenario: Two uploads of the same remote path on one Connection
    Given an upload of a remote path runs on a Connection
    When `ssh_put` or `ssh_put_sudo` uploads the same remote path, as given, on that Connection
    Then the second upload starts on the Host only after the first has ended, so the two never both make the first backup

  @id-transfer-other-paths-no-wait
  Scenario: Uploads of other paths, or on other Connections
    Given an upload of a remote path runs on a Connection
    When an upload of another path, or an upload on another Connection, starts
    Then it does not wait

  @id-transfer-wait-abort
  Scenario: A call that waits
    Given an upload waits for another upload of the same remote path, as in `id-transfer-same-path-waits`
    Then it can be aborted
    And its 120 s count from the start of the call, the wait included (see `id-transfer-timeout`)

  @id-transfer-wait-timeout
  Scenario: The 120 s run out while an upload waits
    Given an upload waits for another upload of the same remote path, as in `id-transfer-same-path-waits`
    And the 120 s run out while it waits
    Then it fails without starting: "ssh_put to <host>:<remote path> timed out after 120 s waiting for another upload of <remote path> on this Connection. <remote path> was not changed."

  @id-transfer-later-upload-fails
  Scenario: A later upload of a file fails
    Given a later upload of a file on the same Connection
    When the write fails, the checksum does not match, the call times out or it is aborted
    Then the file is restored from the temporary backup to its state before that upload, the temporary backup is deleted, and the first backup is unchanged
    And for `ssh_put` to example-host-2:/srv/app.conf that timed out, the error is:
      """
      ssh_put to example-host-2:/srv/app.conf timed out after 120 s. Restored /srv/app.conf from the temporary backup /home/example-user/.ssh-secrets-mcp-backups/<YYYY>-<MM>-<DD>T09-30-05-123Z-temporary-<random>/srv/app.conf, then deleted it.
      """

  @id-transfer-later-upload-restore-fails
  Scenario: Restoring from the temporary backup fails
    Given a later upload of a file on the same Connection
    When the write fails, the checksum does not match, the call times out or it is aborted
    And restoring fails
    Then the temporary backup is kept, and the error names it, as it names a kept backup
    And after an abort, which returns no error, the line of `id-transfer-aborted-restore-fails` names it

  @id-transfer-temp-backup-not-deleted
  Scenario: The temporary backup cannot be deleted
    Given a later upload of a file on the same Connection
    And the temporary backup cannot be deleted
    Then the result or the error says so, naming it

  @id-transfer-new-connection-new-folder
  Scenario: A new Connection backs up into a new folder
    Given a new Connection to the Host (after `ssh_close`, after the Connection closed when idle or vanished, or through `ssh_connect_root`)
    Then its uploads back up into a new folder, named after the time it opened
    And the folders of earlier Connections stay as they are

  @id-transfer-remote-symlink
  Scenario: A remote symlink
    Given a file transfer, in either direction, to or from a remote symlink
    Then it is refused, naming the real path

  @id-transfer-sudo-folder-symlink
  Scenario: A folder in the remote path of a sudo transfer is a symlink
    The approval prompt shows the path of the call, and root follows the link to another file.

    Known limit: the check comes before the transfer. Who can change a folder in the path can put a symlink there after the check.

    Given an `ssh_put_sudo` or `ssh_get_sudo` call
    And a folder in its remote path is a symlink
    Then the call fails, naming the real path, and no file is written or read at the real path
    And for `ssh_put_sudo` to example-host-2:/home/example-user/app/app.conf, where `/home/example-user/app` is a symlink to `/etc`, the error is:
      """
      ssh_put_sudo to example-host-2:/home/example-user/app/app.conf failed: REFUSED: a folder in the path /home/example-user/app/app.conf is a symlink; the real path is /etc/app.conf. Give the real path.
      """

  @id-transfer-new-file-mode
  Scenario: The mode of a new file
    Given `ssh_put` or `ssh_put_sudo` writes a new file
    Then it gets `mode` (default `0644`)
    And the result names the owner, group and mode the file got
    And an existing file is named in the same words, in the line about its backup (see `id-transfer-backup-first-change`)

  @id-transfer-mode-invalid
  Scenario: A `mode` in a wrong format
    Given an `ssh_put` or `ssh_put_sudo` call whose `mode` is not three or four octal digits
    Then the call fails before the MCP server contacts the Host
    And for `mode: "rw-r--r--"` the error is:
      """
      mode must be three or four octal digits, such as 0644; got 'rw-r--r--'. Nothing was written.
      """

  @id-transfer-owner-invalid
  Scenario: An `owner` in a wrong format
    Given an `ssh_put_sudo` call whose `owner` is not `user` or `user:group`
    Then the call fails before the MCP server contacts the Host
    And for `owner: "www-data:"` the error is:
      """
      owner must be 'user' or 'user:group', such as www-data:www-data; got 'www-data:'. Nothing was written.
      """

  @id-transfer-new-file-owner-put
  Scenario: The owner of a new file written with `ssh_put`
    Given `ssh_put` writes a new file
    Then it belongs to the Login user and their default group
    And for a new file on example-host-2, Login user example-user (default group example-user), without `mode`, the result ends:
      """
      New file: owner example-user, group example-user, mode 0644.
      """

  @id-transfer-new-file-owner-put-sudo
  Scenario: The owner of a new file written with `ssh_put_sudo`
    Given `ssh_put_sudo` writes a new file
    Then it belongs to `owner`, given as `user` or `user:group`, by name or number (default `root:root`; `user` alone leaves the group `root`)
    And for a new file with `owner: "www-data"` and `mode: "0600"`, the result ends:
      """
      New file: owner www-data, group root, mode 0600.
      """

  @id-transfer-new-file-stat-fails
  Scenario: The owner, group and mode of a new file cannot be read
    Given `ssh_put` or `ssh_put_sudo` has written a new file
    When the owner, group and mode of that file cannot be read on the Host
    Then the new file is removed and the call fails: "<tool> to <host>:<path> failed: Cannot read the owner, group and mode of <path>; removed the new file.", with the reason that `stat` gave, if any, before it (see `id-transfer-stat-reason`)

  @id-transfer-result-only-read-values
  Scenario: The result names only values read from the file
    Given `ssh_put` or `ssh_put_sudo` writes a file
    Then the result never names an owner, group or mode that was not read from the file: no default, and no value taken from the call's arguments

  @id-transfer-stat-reason
  Scenario: The reason `stat` gave
    Given the owner, group and mode of the remote file, existing or new, cannot be read
    Then the error gives the reason that `stat` gave on the Host, and no other `stat` output
    And for a new file at example-host-2:/srv/app.conf, the error is:
      """
      ssh_put to example-host-2:/srv/app.conf failed: stat: cannot stat '/srv/app.conf': Permission denied
      Cannot read the owner, group and mode of /srv/app.conf; removed the new file.
      """

  @id-transfer-stat-bad-output
  Scenario: `stat` prints something other than three fields
    Given `stat` exits without error for the remote file, existing or new
    When it prints anything other than three fields, an owner, a group and a mode of octal digits
    Then the owner, group and mode count as not read
    And an existing file is not written, and the call fails with "<tool> to <host>:<path> failed: Cannot read the owner, group and mode of <path>."
    And a new file is removed, and the call fails with "<tool> to <host>:<path> failed: Cannot read the owner, group and mode of <path>; removed the new file."

  @id-transfer-existing-file-keeps
  Scenario: An existing file keeps its owner, group and mode
    Given `ssh_put` or `ssh_put_sudo` writes an existing file
    Then it keeps its owner, group and mode

  @id-transfer-put-mode-lost
  Scenario: `ssh_put` to an existing file whose mode the write would lose
    Linux clears the setuid and setgid bits of a file when a user other than root writes it. Only the owner of the file can set them again, and setgid only as a member of the file's group.

    Given the Login user of `ssh_put` can write an existing file, but the file would not have its mode after the write
    Then the call fails without writing and without a backup
    And for /srv/tool on example-host-2, Login user example-user, the error is:
      """
      ssh_put to example-host-2:/srv/tool failed: /srv/tool (owner www-data, group www-data, mode 4777) would lose its mode when the Login user example-user writes it. ssh_put_sudo writes through sudo.
      """

  @id-transfer-put-created-during
  Scenario: The remote file is created during the upload
    Given `ssh_put` or `ssh_put_sudo` uploads to a path where nothing exists
    When something is created at that path after the script on the Host checked it, and before it writes there
    Then the call fails without writing: "<tool> to <host>:<path> failed: <path> was created during the upload; it was not changed."

  @id-transfer-existing-file-mode-owner
  Scenario: `mode` or `owner` passed for an existing file
    Given `mode` or `owner` is passed for an existing file
    Then the call fails without writing, naming the file's current owner, group and mode

  @id-transfer-put-not-writable
  Scenario: `ssh_put` to an existing file that the Login user cannot write
    Given an `ssh_put` call to an existing file that the Login user cannot write
    Then the call fails without writing
    And for example-host-2:/etc/app.conf, Login user example-user, the error is:
      """
      ssh_put to example-host-2:/etc/app.conf failed: /etc/app.conf (owner root, group root, mode 0644) is not writable by the Login user example-user. ssh_put_sudo writes through sudo.
      """

  @id-transfer-put-folder-not-writable
  Scenario: `ssh_put` of a new file in a folder where the Login user cannot create files
    Given an `ssh_put` call to a new file in a folder where the Login user cannot create files
    Then the call fails without writing
    And for example-host-2:/etc/new.conf, Login user example-user, the error is:
      """
      ssh_put to example-host-2:/etc/new.conf failed: The Login user example-user cannot create files in /etc. ssh_put_sudo writes through sudo.
      """

  @id-transfer-put-folder-closed
  Scenario: `ssh_put` to a path in a folder that the Login user cannot open
    Given an `ssh_put` call to a path in a folder that the Login user cannot open
    Then the call fails without writing, and it never says that the file or the folder does not exist
    And for example-host-2:/srv/private/app.conf, Login user example-user, the error is:
      """
      ssh_put to example-host-2:/srv/private/app.conf failed: The Login user example-user cannot open the folder /srv/private, so it is not known if /srv/private/app.conf exists. ssh_put_sudo writes through sudo.
      """
    And when a symlink in the path leads into the closed folder, the error names the closed folder, not the symlink
    And `ssh_put_sudo` still says that the folder does not exist when root itself cannot open a folder of the path (for example on a network file system)

  @id-transfer-get-not-readable
  Scenario: `ssh_get` of a file that the Login user cannot read
    Given an `ssh_get` call for a file that the Login user cannot read
    Then the call fails
    And for example-host-2:/etc/app/secret.conf, Login user example-user, the error is:
      """
      ssh_get from example-host-2:/etc/app/secret.conf failed: /etc/app/secret.conf is not readable by the Login user example-user. ssh_get_sudo reads through sudo. The local file was not changed.
      """

  @id-transfer-get-folder-closed
  Scenario: `ssh_get` of a path in a folder that the Login user cannot open
    Given an `ssh_get` call for a path in a folder that the Login user cannot open
    Then the call fails, and it never says that the file does not exist
    And for example-host-2:/srv/private/app.conf, Login user example-user, the error is:
      """
      ssh_get from example-host-2:/srv/private/app.conf failed: The Login user example-user cannot open the folder /srv/private, so it is not known if /srv/private/app.conf exists. ssh_get_sudo reads through sudo. The local file was not changed.
      """
    And when a symlink in the path leads into the closed folder, the error names the closed folder, not the symlink
    And `ssh_get_sudo` still says that the file does not exist when root itself cannot open a folder of the path (for example on a network file system)

  @id-transfer-get-file-grows
  Scenario: The remote file grows past the size limit during the download
    Given an `ssh_get` or `ssh_get_sudo` call for a file within the limit of `id-transfer-size-limit`
    When the file grows past that limit during the download
    Then the call fails
    And for `ssh_get` from example-host-2:/var/log/app.log the error is:
      """
      ssh_get from example-host-2:/var/log/app.log failed: the file grew past the 100 MB limit during the download. The local file was not changed.
      """

  @id-transfer-get-existing-local
  Scenario: A download to an existing local file
    Given an `ssh_get` or `ssh_get_sudo` call to an existing local file
    And `overwrite` is not `true`
    Then the call refuses it

  @id-transfer-get-failed
  Scenario: A failed download
    Given an `ssh_get` or `ssh_get_sudo` call
    When the download fails
    Then the local file is unchanged

  @id-transfer-get-overwrite
  Scenario: A download with `overwrite: true`
    Given an `ssh_get` or `ssh_get_sudo` call to an existing local file, with `overwrite: true`
    Then the download replaces the local file with a new one and never writes into the old one, so other hard links to the old file keep their content

  @id-transfer-get-mode
  Scenario: The mode of a downloaded file
    Given an `ssh_get` or `ssh_get_sudo` call
    Then the downloaded file gets mode `0600`, also when it replaces one

  @id-transfer-get-created-during
  Scenario: A local file created during the download
    Given no local file existed when the call began, `overwrite` is not set, and one was created at that path before the download was written
    Then the call fails, leaving that file as it is: "The local file <path> was created during the download; it was not replaced. Set overwrite: true to replace it."

  @id-transfer-get-local-path-moved
  Scenario: The local path leads to another place after the download
    Given an `ssh_get` or `ssh_get_sudo` call
    When the MCP server resolves `local_path` again after the download, before it writes the local file, and it leads to another place than before
    Then the call fails: "REFUSED: local path '<local_path>' now resolves to <new path>, not <old path>. The local file was not changed."
    And when the new place breaks a rule of `id-transfer-local-path-places` or `id-transfer-local-path-harness-files`, the call fails with the usual error of that rule instead

  @id-transfer-get-write-fails
  Scenario: Writing the local file fails any other way
    Given writing the local file of `ssh_get` or `ssh_get_sudo` fails any other way
    Then the call fails: "Writing the local file <path> failed: <reason>. It was not changed."
    And this includes a failure that carries no operating-system error code (one that is not an error object, or is empty): it never counts as the file having been created during the download, and it never crashes the call

  @id-transfer-no-contents
  Scenario: Results never show file contents
    Given a file transfer
    Then its result shows paths, size and SHA-256, never file contents
