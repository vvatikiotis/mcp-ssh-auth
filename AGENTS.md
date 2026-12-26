# ssh-secrets-mcp

## Docs

- `features/`: the authoritative behavior spec, as Gherkin scenarios, one file per area. Load the `behavior-specification` skill before editing it. The threat model is ADR 0007.
- `GLOSSARY.md`: domain terms and their definitions. Versions, support status and storage rules go in `features/`.
- `Operator-Guide.md`: what the Operator sets up by hand (the home folder, `~/.ssh/config`), and what to do when the MCP server refuses a Host. It restates rules of `features/` for the Operator; `features/` stays the authority.
- `docs/macos-checks.md`: the Operator's steps for the checks only a Mac can run, the release check and the macOS checks, with a results template. It restates rules of `features/` as steps; `features/` stays the authority on behavior. It is the authority on when the checks run, what blocks a release, and the record of past runs.
- `harness/claude-code/README.md` and `harness/pi/README.md`: what the shipped settings of each harness set, and how to install them. They restate rules of `features/harness-setup.feature`, which stays the authority.
- `docs/adr/`: hard-to-reverse decisions, written to the ADR format of the user-level `domain-modeling` skill: a changed decision gets a new ADR, and the old one is deleted.
- `CODING_STANDARDS.md`: how the code is written, with the worked testing examples in `docs/TESTING_STANDARDS.md`. Read both before changing code. The pre-commit hook runs `pnpm typecheck` and `pnpm lint`; run `pnpm test` yourself before committing a code change. On every machine, the tests on the Docker sshd, a Linux Host (`ssh_put` and `ssh_get` on the Host, the sudo tools, password login and root login), need Docker running and the image built with `pnpm test:image`, again after `test/docker/Dockerfile` changes; without them they are skipped, not failed. In CI, a missing image fails the run.
- `IMPLEMENTATION_STANDARDS.md`: the few rules the agent that writes the code must know before it starts. `tdd` reads it before it writes code, and the code review checks it.

## Reading `features/`

Before a behaviour change:

1. Read in full each feature file of the areas the change touches.
2. Search `features/` and the other docs that the ripple rule below lists for each glossary term, config key, tool name and quoted message the change touches. Read each scenario or section a hit lands in.

The reading is done when every scenario and section holding a hit has been read.

## Writing the docs

- Use each concept's glossary term, every time, in every doc. Bold marks glossary terms only.
- Name tools as the threat model (ADR 0007) does: _the MCP server's tools_ and _the harness's tools_.
- `features/` states behavior and its status only: no dates, runs, test counts, branches or harness versions; that history lives in issues, PRs and commits.
- Every approved change ripples. When the **Operator** approves a change to a rule, name or value, find every passage in `features/`, `GLOSSARY.md`, `Operator-Guide.md`, `docs/macos-checks.md`, `harness/claude-code/README.md`, `harness/pi/README.md`, `docs/adr/`, `CODING_STANDARDS.md`, `IMPLEMENTATION_STANDARDS.md`, `docs/TESTING_STANDARDS.md` and this file that restates or depends on it, and update them in the same edit. The edit is done when a search of all of them for the old wording finds only what you meant to keep.
- Before committing a change to these docs, run `pnpm docs:check`. It reports, with file and line, the banned phrases listed in `scripts/docs-check.ts`, bold words that are not glossary terms, links or quoted section names (`see "Heading"`, `in "Heading"`) that match no heading, scenario IDs (`id-<area>-<slug>`) and feature files that do not exist, and a date (`YYYY-MM-DD`) in `features/`. In `docs/macos-checks.md` it checks only the scenario IDs and feature files, and it does not scan `docs/agents/`, whose bold marks workflow steps such as Resolve, not glossary terms. The pre-commit hook (`scripts/git-hooks/pre-commit`, installed by `pnpm install`) runs it before every commit that touches these docs.

## Decisions

The **Operator** decides what the MCP server does; agents propose.

- Change `features/`, `GLOSSARY.md`, `Operator-Guide.md`, `docs/adr/`, `CODING_STANDARDS.md`, `IMPLEMENTATION_STANDARDS.md` and `docs/TESTING_STANDARDS.md` only to write down a change the **Operator** approved. Anything else you would change there, a `pnpm docs:check` fix included, is a decision to confirm.
- When the code needs a choice that `features/` does not settle, make the smallest choice that fits the spec and record it as a decision to confirm.
- Decisions to confirm go in the PR body. Tickets close only when the **Operator** merges the PR, except a wayfinding ticket whose answer needs no decision from the **Operator**. See `docs/agents/decisions.md`.

## Agent skills

### Issue tracker

Issues live in GitHub Issues on `vvatikiotis/mcp-ssh-auth`, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The default labels, each named after its role. See `docs/agents/triage-labels.md`.

### Spec

The spec is the Gherkin scenarios in `features/`. Untagged scenarios must pass. `@approved` (agreed, not passing yet) and `@proposed` (not agreed yet) are skipped in CI. An `@approved` scenario that is also `@manual` is one only a check by hand can try: `docs/macos-checks.md` is its check, and it keeps both tags.

- Run the unit tests and the scenarios as CI does: `pnpm test`
- Run only the scenarios, with the same tags skipped: `pnpm test:features`
- Run one scenario by ID, skipped tags included: `pnpm vitest run --project features -t '@id-<area>-<slug>[ )]'`

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
