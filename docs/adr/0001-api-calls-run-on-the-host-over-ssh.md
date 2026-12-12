# REST API calls run with curl on the Host, over the SSH Connection

The server calls a REST API by running `/usr/bin/curl` on the Host, over the Connection it already owns, against a base URL as seen from that Host (often `http://localhost:…`). The Credential and the request text go to curl on stdin (`--config -`), never on a command line. This reuses the approved Connection, and a plain-HTTP API on the Host stays on that machine: only encrypted SSH crosses the network.

## Considered Options

- **SSH port forward (`ssh -L`) and an HTTP client on the local machine.** Works too, but adds a second transport to manage, and the user wants all work to go through the existing Connection.
- **Calling the API directly from the local machine.** Sends plain HTTP, with the Credential, across the network when the API has no TLS.

## Under review

SPEC.md question Q21 (2026-12-12): curl runs as the login user, whom the agent controls through `ssh_run`, so other processes of that user may obtain the Credential. The proposed alternative is an SSH port forward over the same Connection, with the server sending the request itself. Replace or confirm this ADR once Q21 is answered.
