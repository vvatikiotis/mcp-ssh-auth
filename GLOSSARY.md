# ssh-secrets-mcp

A local **MCP server** that lets an agent work on remote **Hosts** and their REST APIs while **Credentials** and **Access tokens** stay out of the agent's reach.

## Language

**Host**:
A `Host` alias in `~/.ssh/config` that the **Allowlist** names.
_Avoid_: server, machine, target

**Allowlist**:
The list of **Hosts** the **MCP server** may connect to, kept in a config file that only the **Operator** edits.
_Avoid_: whitelist, host list

**Route**:
Where a connection to a **Host** really goes: the address and port, and any jump host or proxy command on the way.
_Avoid_: target, destination

**Connection**:
One SSH master connection to a **Host**, opened by the **MCP server** after approval and reused for all later work on that **Host**.
_Avoid_: session, link

**API profile**:
A named REST API that is reached from one **Host** over its **Connection**, together with the **Credential** used to call it.
_Avoid_: endpoint, service, API config

**Credential**:
A secret kept in a **Secrets store**: an SSH password, a sudo password, or the secret of an **API profile**.
_Avoid_: secret (alone), key, token

**Access token**:
A short-lived secret that the **MCP server** obtains from an authorization server with a **Credential**.
_Avoid_: token (alone), session token

**Secrets store**:
A local password database that the **MCP server** reads **Credentials** from.
_Avoid_: secret store, vault, keychain, password manager

**Operator**:
The person who runs the harness, edits the config file and approves tool calls.
_Avoid_: user, human

**Login user**:
The account on a **Host** that a **Connection** logs in as.
_Avoid_: remote user, SSH user, user (alone)

**Misled agent**:
An agent that tries to obtain a **Credential** or **Access token** because injected content told it to; the threat this project defends against.
_Avoid_: malicious agent, rogue agent

**MCP server**:
The local process that one harness starts; it owns that harness's **Connections** and reads the **Credentials**.
_Avoid_: server (alone), daemon, backend

**Harness**:
The program the **Operator** runs an agent in, Claude Code or pi; it starts the **MCP server** and asks the **Operator** before the MCP server's tools run. Its own tools are the harness's tools.
_Avoid_: client, agent app, host app
