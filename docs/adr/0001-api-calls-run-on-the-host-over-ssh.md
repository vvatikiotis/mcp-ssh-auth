# REST API calls run with curl on the Host, over the SSH Connection

The server calls a REST API by running `/usr/bin/curl` on the Host, over the Connection it already owns, against a base URL as seen from that Host (often `http://localhost:…`). The Credential and the request text go to curl on stdin (`--config -`), never on a command line. This reuses the approved Connection, and a plain-HTTP API on the Host stays on that machine: only encrypted SSH crosses the network.

## Considered Options

- **SSH port forward (`ssh -L`) and an HTTP client on the local machine.** Works too, but adds a second transport to manage, and the user wants all work to go through the existing Connection.
- **Calling the API directly from the local machine.** Sends plain HTTP, with the Credential, across the network when the API has no TLS.

## Under review

SPEC.md question Q21 (2026-12-12) recommends **reversing this decision** in favour of the port forward rejected above.

- **The problem.** curl runs on the Host as the login user, and the agent controls that user through `ssh_run`. So the agent can capture the Credential through `~/.curlrc`, through the login shell's files, or by reading curl's stdin through `/proc`.
- **The proposed replacement.** The server adds a port forward to the existing master Connection (no new login, no new approval) and sends the HTTP request itself. The Credential never leaves the local server process.
- **Why the original rejection no longer holds.** The forward still uses the existing Connection, and the plain-HTTP request still crosses the network only inside SSH. The extra complexity is what keeps the Credential away from processes the agent controls.

The user has not decided yet. Replace or confirm this ADR once Q21 is answered (see SPEC.md, "Proposed: open questions").
