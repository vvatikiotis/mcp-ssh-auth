# Decisions to confirm

A decision to confirm is any choice an agent made that `features/`, `GLOSSARY.md` and `docs/adr/` do not back (a limit, a default, an error message, a check beyond the spec), and any edit to those docs, `Operator-Guide.md`, `CODING_STANDARDS.md`, `IMPLEMENTATION_STANDARDS.md` or `docs/TESTING_STANDARDS.md` that the Operator has not approved.

## Recording

- The agent that makes the choice lists it in its commit message under `Decisions to confirm:` and in its report.
- The agent that opens or updates the PR keeps a `## Decisions to confirm` section in the PR body: every decision on the branch, numbered, or `None.`. The section is complete when it covers the `Decisions to confirm:` list of every commit on the branch.
- Each item reads:
  `N. <What was decided>. Why: <reason>. Alternatives: <the others>. Commit: <subject> (<SHA>), files: <paths>. Ticket: #<n>.`
  PRs into `main` are rebase-merged, which changes the SHAs, so the commit subject is what finds the commit on `main`.

## The gate

- The PR body has `Closes #<n>` for each ticket it finishes. Tickets close when the Operator merges the PR. Agents close no ticket themselves; the one exception is a wayfinding ticket whose answer needs no decision from the Operator (see **Resolve** in `docs/agents/issue-tracker.md`).
- The Operator rules on each item in the PR. Before the merge, on the same branch:
  - Accepted: write it into `features/` with the `behavior-specification` skill loaded. If it is hard to reverse, the Operator runs `/grill-with-docs`, which writes the ADR. Mark the item accepted, with that commit.
  - Rejected: revert or change the code as the Operator says, or open a ticket for it. Mark the item rejected.
- The PR is ready to merge when every item is marked.
