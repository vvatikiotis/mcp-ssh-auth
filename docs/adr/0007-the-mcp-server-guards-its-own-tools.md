# The MCP server guards its own tools; the harness and the OS guard the harness's tools

The threat is a Misled agent: it actively tries to obtain a Credential or Access token with any tool it has, because injected content (a web page, a file, an API response) told it to. Two kinds of tools reach the agent, and each kind has its own guard:

- _The MCP server's tools_ (`ssh_*`, `api_*`) run in the MCP server process, which enforces their rules itself. It withholds every result that holds a Credential or Access token in a form that ordinary programs write (`features/withheld.feature`).
- _The harness's tools_ (shell, file tools, anything else the harness provides) run under the harness's rules, which never see what the MCP server's tools do. The harness and the OS, not the MCP server, stop them from reaching the `pass` store, gpg-agent, private SSH keys or the MCP server's control sockets, and from changing the config folder `~/.config/ssh-secrets-mcp/` or `~/.ssh/config`. The project ships the harness settings for this (`features/harness-setup.feature`).

The guard is split because an MCP server sees only the calls to its own tools.

The Operator keeps the OS and its programs safe, `pass`, `gpg` and the folders they are found in included (`/opt/homebrew`, `/usr/local`, the folders of `pass_path` and `gpg_path`). Protecting the whole OS is not this project's job.

Out of scope:

- Malware running as the Operator's OS account: it can already use the Operator's gpg-agent.
- Other local OS users. The control socket folder still keeps them out, because it is in `/tmp`, which every OS user can write to.
- What a Misled agent does on a Host or an API with the access the Operator gave it, such as deleting files or reading private data. The Allowlist, the Login user's rights and the approvals limit that.

## Considered Options

- Blocking the harness's tools from inside the MCP server. Rejected: it cannot see or stop a call to the harness's shell or file tools.
- Running the MCP server as a separate OS user. Deferred, not rejected: it would close the gap in pi below, except for pi's own settings. But the harness starts the MCP server over stdio as the Operator (ADR 0002). A second OS user needs its own Secrets store, gpg-agent and SSH keys, and a way for the harness to start a process as that user: too much setup for each Operator in version 1.
- Locking the install folders (`/opt/homebrew`, `/usr/local`, the folders of `pass_path` and `gpg_path`) in the shipped harness settings. We did this, and dropped it, because in pi the agent could not install programs there (`brew install`, `npm install -g`). In Claude Code the sandbox blocks Bash there anyway, unless the Operator adds the folder to `sandbox.filesystem.allowWrite`.

## Consequences

- An agent that replaces `pass` or `gpg` in an install folder can record Credentials.
- Known gap in pi: guardrails matches the text of a tool call. It refuses a call that names a protected file or program in a usual way. A Misled agent can get past it with another way to name it, for example a relative path after `cd`, a shell pattern in the protected name, a whole parent folder, or a script assembled at run time. So it can read private SSH keys, ask gpg-agent to decrypt, and change the config folder, `~/.ssh/config` or pi's own settings. More text rules would not close this; only an OS boundary would, such as the separate OS user above (except for pi's own settings, because pi still runs as the Operator).
- Known gap in Claude Code: Claude Code's docs say that its sandbox is not a security boundary. We know of no way past the shipped settings, but there may be one. For a stronger limit, run Claude Code in a container or a virtual machine.
- Known gap with sudo: a Misled agent that changed the Login user's shell files with `ssh_run` can make approving sudo reveal the password (`features/sudo.feature`).
