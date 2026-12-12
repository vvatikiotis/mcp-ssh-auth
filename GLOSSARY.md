# ssh-pass-mcp

A local MCP server that lets an agent work on remote hosts and their REST APIs while passwords and API credentials stay out of the agent's reach.

## Language

**Host**:
A `Host` alias in `~/.ssh/config` that the **Allowlist** names.
_Avoid_: server, machine, target

**Allowlist**:
The list of **Hosts** the server may connect to, kept in a config file that only the human edits.
_Avoid_: whitelist, host list

**Route**:
Where a connection to a **Host** really goes: the address and port, and any jump host or proxy command on the way.
_Avoid_: target, destination

**Connection**:
One SSH session to a **Host**, opened by the server after approval and reused for all later work on that **Host**.
_Avoid_: session, link

**API profile**:
A named REST API that is reached from one **Host** over its **Connection**, together with the **Credential** used to call it.
_Avoid_: endpoint, service, API config

**Credential**:
A secret kept in the local `pass` store: an SSH password, a sudo password, or the secret of an **API profile**.
_Avoid_: secret (alone), key, token

**Misled agent**:
An agent that tries to obtain a secret because injected content told it to; the threat this project defends against.
_Avoid_: malicious agent, rogue agent
