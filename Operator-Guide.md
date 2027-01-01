# Operator Guide

What the Operator sets up by hand for the MCP server to work, and what to do when it refuses a Host. The scenarios in `features/` are the authority on behavior; this guide says how to meet it. A name such as `id-process-home-mismatch` is a scenario there. Installing the harness setup is in `harness/claude-code/README.md` and `harness/pi/README.md`.

## Home folder

The MCP server does not start when the path of `$HOME`, or of the home folder of the Operator's account, holds `*`, `?`, `[`, a backslash, or a character outside ASCII (an accented letter, for example): ssh expands `~` under that folder, and globs read such characters differently from platform to platform (`id-process-home-folder-characters`). The harness then shows the MCP server as failed, and its log holds one line:

```text
ssh-secrets-mcp cannot run with the home folder /Users/josé: its path holds 'é', a character outside ASCII, which ssh may expand differently from platform to platform. Use an account whose home folder path holds none of *, ?, [, a backslash or a character outside ASCII, and leave HOME set to it (Operator-Guide.md, "Home folder").
```

Neither absolute paths nor plain `Include` paths get around it. Use an account whose home folder path holds none of these characters, and leave `HOME` set to it.

The MCP server does not start either when `HOME` is set to another folder than the home folder of the Operator's account: it would read the config file and the `pass` store under `HOME`, but `~/.ssh/config`, `~/.gnupg` and the folders file transfers never touch under the account's home folder (`id-process-home-mismatch`). A trailing slash does not count, but a `HOME` that is a link to the account's home folder does. Its log then holds one line:

```text
ssh-secrets-mcp cannot run with HOME=/tmp/other: the home folder of the Operator's account is /Users/example-user. ssh, pass and the MCP server would read some files under one and some under the other. Leave HOME set to /Users/example-user (Operator-Guide.md, "Home folder").
```

Leave `HOME` set to the home folder of the account.

## `~/.ssh/config`

The MCP server takes each Host's address, port, Login user and Route from `~/.ssh/config`, through `ssh -G` (`features/connect.feature`). It also reads the file itself, with every file it includes, to see which Host blocks set `User` and `IdentityFile` (`id-config-include-follows-ssh`). When it cannot be sure what ssh reads, it refuses the Host rather than guess: `ssh_hosts` shows the problem in that Host's entry, and `ssh_connect` fails with it. Only the Operator edits `~/.ssh/config`; the harness setup keeps the agent from changing it.

### Every Host needs a `User`

Set `User` in the Host's own block or in a `Host *` block. Without one, ssh would log in as the local username, so the MCP server refuses the Host:

```text
~/.ssh/config sets no User for 'example-host' in the Host's own block or in a 'Host *' block, and ssh would log in as the local username 'example-user'. Not connecting. The Operator adds 'User <name>' to the Host's own block.
```

A Host's own block is a block whose `Host` or `Match` line holds the full alias as a word of its own (`features/connect.feature`). A pattern block, such as `Host web-*`, is not. A `User` there counts only when it differs from the local username (`id-connect-no-user`).

```sshconfig
Host example-host
  HostName 192.0.2.10
  User example-user
```

### Key-only Hosts

A Host whose own block sets `IdentityFile` is key-only: password login is off, and its `pass` entry is never read for login. An `IdentityFile` in a `Host *` block or in a pattern block, such as `Host web-*`, does not count. Every other Host tries keys first, then the password from its `pass` entry, if it has one (`id-connect-key-only-login`, `id-connect-other-login`). `ssh_hosts` names each Host's login method, as the next section shows.

```sshconfig
Host example-host-2
  HostName 192.0.2.12
  User example-user
  IdentityFile ~/.ssh/id_example-host-2
```

### Login methods in `ssh_hosts`

`ssh_hosts` gives each Host a `login_method`, and for `key-only` and `keys` a `login_note` that says why and what to change (`features/hosts.feature`).

| `login_method` | Meaning | To change it |
|---|---|---|
| `key-only` | The Host's own block sets `IdentityFile`. Password login is off, and its `pass` entry is never read for login. `login_note` names the file that holds that line, which may be a file `~/.ssh/config` includes, and every such file when there are several. | To allow a password, remove `IdentityFile` from the Host's own block, in each file `login_note` names. One in `Host *` does not count. |
| `keys` | No `pass` entry for the Host and its Login user, so no password is offered and the sudo tools fail. | Add the entry with the command `login_note` gives, `PASSWORD_STORE_DIR=<pass store> pass insert <alias>/<login-user>`, with the Login user's password as its first line. |
| `keys then password` | Keys first, then the password from the `pass` entry. | Nothing to change. |

If `pass_entry` is `ambiguous`, `pass_entries` lists the matching entries. Keep one of them, or the sudo tools refuse the Host, and so does `ssh_connect` unless the Host is key-only.

### `Keyword=value` lines

ssh accepts `=` between a keyword and its value, with or without spaces around it. So does the MCP server: `Host=example-host-2`, `User = example-user` and `IdentityFile= ~/.ssh/id_example-host-2` read the same as the forms with spaces only.

### New host keys

`ssh_connect` fails on an unknown or changed host key. Check the key, then accept it by running `ssh <alias>` once by hand.

The MCP server refuses an unknown key of the Host itself, whatever `~/.ssh/config` sets. For a jump host, ssh follows the jump host's own block: with `StrictHostKeyChecking no` there, ssh accepts an unknown key of the jump host. Do not set it in the block of a jump host.

### `Include` lines

The MCP server needs to read every file ssh reads, to find the `User` and `IdentityFile` lines in it. It takes the list of included files from ssh's own debug output, and checks that list against the `Include` lines, expanded itself. ssh's glob differs between platforms (Linux and macOS), so the MCP server accepts only `Include` arguments that every ssh expands the same way. Any other argument fails the check, even when it matches no file, and even inside a Host block for another Host: one such line refuses every Host.

Accepted:

| `Include` argument | Example |
|---|---|
| A plain path to a file. A relative path is in `~/.ssh`. | `Include hosts/example-user.conf`, `Include ~/.ssh/hosts/example-user.conf`, `Include /Users/example-user/ssh/example-user.conf` |
| A glob in the last part of the path, of ASCII letters, digits, `.`, `_`, `-`, `*`, `?` and bracket sets that list ASCII letters and digits | `Include conf.d/*.conf`, `Include conf.d/host-[ab]?.conf` |
| A path with `%` tokens, environment variables (`${…}`) or `~user`. The MCP server does not expand these; it relies on ssh's list. | `Include ~/.ssh/%h.conf` |

Refused, and what to write instead:

| Refused | Example | Write instead |
|---|---|---|
| A `..` path part | `Include ../shared/config` | The absolute path: `Include /Users/example-user/shared/config` |
| A backslash | `Include conf.d/a\*.conf` | Rename the file so it needs no backslash |
| A glob character outside the last path part | `Include */config` | One plain path per file, or move the files into one folder: `Include conf.d/*.conf` |
| A trailing `/` | `Include conf.d/*/` | Name files, not folders |
| `**` | `Include conf.d/**.conf` | `Include conf.d/*.conf` |
| A last path part starting with `.` | `Include conf.d/.*` | Rename the files so they do not start with `.` |
| A range in a bracket set | `Include conf.d/[a-c].conf` | List the characters: `Include conf.d/[abc].conf` |
| A negated bracket set | `Include conf.d/[!a].conf` | A glob that matches only the files you mean, or one plain path per file |
| A character class | `Include conf.d/[[:alpha:]]*.conf` | List the characters, or use `*` |
| Another character in a glob: a space, `+`, `{`, a letter outside ASCII | `Include conf.d/café-*.conf` | Rename the files, or use plain paths |
| A `[` with no closing `]`, or a `/` inside a bracket set | `Include conf.d/[a.conf` | Rename the file, or use a plain path |
| A plain path that names a folder, or a glob that matches one (links followed) | `Include conf.d` | Name the files: `Include conf.d/*.conf`, and keep folders out of the names the glob matches |
| A glob matched in a folder holding a name outside ASCII (an accented letter, or a name that is not valid UTF-8) | `Include conf.d/*.conf` with `conf.d/café.conf` present | Rename or move that file, even if the glob does not match it |

### Error messages

Each message names the Host. Those about an `Include` line end with the file and line of the `Include`.

| Message starts with | Meaning | What to do |
|---|---|---|
| `~/.ssh/config sets no User for '<alias>'` | No `User` in the Host's own block or in a `Host *` block, and ssh would log in as the local username | Add `User <name>` to the Host's own block |
| `ssh -G cannot resolve '<alias>'` | `ssh -G` failed for this Host; ssh's own reason follows, or, when ssh gives none, `ssh -G timed out after 10 s`, `ssh -G was stopped by <SIGNAL>` or `ssh -G exited with code <n> and gave no reason`, or Node's error message when ssh did not start or printed more than 1 MiB | Fix what ssh reports. `ssh -G <alias>` shows the same error |
| `Cannot tell which files ~/.ssh/config includes for '<alias>': the Include argument '<arg>' holds <reason>` | One of the refused forms above | Rewrite the `Include` as the table above says |
| `… the Include argument '<arg>' names the folder …` or `… matches the folder …` | The `Include` reaches a folder | Name files instead |
| `… ssh may match the Include argument '<arg>' differently against <folder>, which holds a name outside ASCII` | A name outside ASCII in a folder that a glob is matched in | Rename or move every file there whose name is outside ASCII, even one the glob does not match |
| `… <file> cannot be read: <code>` | `~/.ssh/config`, or a file it includes, exists but this OS user cannot read it | Make it, and every folder above it, readable by this OS user (`chmod u+r <file>`). For `ELOOP`, repair the link, which loops |
| `… the Include argument '<arg>' names <path>, which cannot be checked` (or `matches`) | A path the `Include` names, or a folder above it, cannot be checked: its permissions refuse it, or a link loops | Make it, and every folder above it, readable by this OS user |
| `… ssh did not report <path>, which exists` | ssh's list of included files is missing a file that the `Include` names | Run `ssh -vvv -G <alias>` and look for an `Including file` line for that path. If ssh prints none, its debug output has changed: report it |
| `… ssh reports <path>, which does not exist` | ssh included a file under a name that is not on disk. ssh can write a name outside ASCII in another form: `café.conf` becomes `caf\303\251.conf` on Linux, and on macOS without a UTF-8 locale | Give the file, and every folder above it, a name of ASCII characters |
| `… ssh's debug output has changed (it does not say it read <file>)` | This ssh does not print `Reading configuration data` lines, so the MCP server cannot tell what ssh read | Report it, with `ssh -V`. Until the MCP server handles that ssh, Hosts work only without `Include` lines: copy the included blocks into `~/.ssh/config` |

## API profiles that use `http`

`ssh_connect` warns you about each API profile of the Host whose `base_url` uses `http` (`id-connect-http-profile-warning`). With `http` the MCP server cannot check which program answers at that address. When the API is down, any program of the Login user can listen on its port and get the next request, with the Credential or Access token in it. With the name `localhost` this can also happen while the API runs: `localhost` can mean two addresses, `127.0.0.1` and `::1`, and the API may listen on only one of them. The agent can start such a program with `ssh_run`.

With `https` the MCP server checks the certificate before it sends the Credential, so such a program gets nothing (`id-api-https-verify-fails`).

1. Use `https` when the API offers it. For a self-signed or internal certificate, set `ca_file` in the profile. Keep the certificate's private key unreadable for the Login user.
2. When the API has no `https`, put a TLS proxy in front of it on the Host.
3. When you keep `http`, give the profile a Credential with few rights, used for nothing else.

## Sudo password exposed

A `_sudo` tool fails with "SUDO PASSWORD EXPOSED: …" when the output of sudo, or of the upload step of `ssh_put_sudo`, on a Host contained the sudo password of that call (`id-sudo-password-exposed`). The MCP server withheld that output and closed the Connection, but something on the Host may have captured the password. When the error names the output of the upload step, `ssh_put_sudo` found the password there before sudo ran in that call: something on the Host may have captured it in an earlier call (`id-sudo-password-exposed-upload`). Before approving sudo on that Host again:

1. Check the Login user's shell files on the Host (`.bashrc`, `.bash_profile`, `.profile`, `.zshrc`, and the files they read) for anything that changes how the commands the MCP server sends are run there, such as an alias or a function.
2. Change the password wherever else it is used, and update its `pass` entry.
3. The real fix: `NOPASSWD` for the Login user, or a password used only on that Host.

`ssh_put_sudo` also sends you to step 1, when it fails with "… The upload step named a folder other than this call's ssh-secrets-mcp-up-<id> …": the last line `upload <folder>` of its upload step named another folder (`id-transfer-upload-folder-name`). sudo did not run, so the password was not sent. Something in the Login user's shell files prints lines of its own: in step 1, look also for anything that prints, or that rewrites what the commands print.

A downloaded file that only holds the sudo password is different: `ssh_get_sudo` fails with "Output withheld: …", writes nothing locally, and keeps the Connection open. The file holds the password; nothing shows that the Host captured it.

## A control socket cannot be checked

A tool call fails with "Cannot tell whether the Connection to '<host>' …", or with "… cannot be checked: <code>" naming a socket, when the MCP server cannot check a socket in its subfolder of the control socket folder (`id-unreadable-control-socket-unchecked`). `ssh_hosts` gives the same text in the Host's `problem`. `EACCES` means a folder above the socket refuses search. For a Connection that is already open, the MCP server still counts it as open, so `ssh_connect` does not open a second one. When `ssh_connect` fails with "Login to '<host>' … succeeded, but the control socket … of the new Connection cannot be checked", no Connection is open: the MCP server sent the new master `ssh -O exit`, and `ssh_connect` can be retried once the check passes. Only the Operator can fix this: the harness's tools cannot write to the folder.

1. Run the `ls -ld` command the error gives. Both folders should be `drwx------` and owned by your OS user.
2. If a mode is wrong, set it back with `chmod 700 <folder>`.
3. Retry the call. Once the check passes, the Connection works again; close it with `ssh_close` if it is no longer needed.

If the check still fails, restart the harness. The master closes at its 30-minute idle limit at the latest.

## ssh-pass

The MCP server will replace the pi extension `ssh-pass` (`~/.pi/agent/extensions/ssh-pass`) once the MCP server is stable; the MCP server works in pi and Claude Code. Until it is stable, keep using ssh-pass in pi, but never in the same pi session as the MCP server.
