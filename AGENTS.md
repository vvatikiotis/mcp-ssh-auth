# ssh-secrets-mcp

## Docs

- `SPEC.md`: the authoritative behavior spec. Load the `behavior-specification` skill before editing it. `SPEC.md` is frozen until #116 closes: record behaviour changes on #116.
- `GLOSSARY.md`: domain terms and their definitions. Versions, support status and storage rules go in `SPEC.md`.
- `Operator-Guide.md`: what the Operator sets up by hand (the home folder, `~/.ssh/config`), and what to do when the MCP server refuses a Host. It restates rules of `SPEC.md` for the Operator; `SPEC.md` stays the authority.
- `docs/macos-checks.md`: the Operator's steps for the checks only a Mac can run, the release check and the macOS checks, with a results template. It restates rules of `SPEC.md` as steps; `SPEC.md` stays the authority on behavior. It is the authority on when the checks run, what blocks a release, and the record of past runs.
- `harness/claude-code/README.md` and `harness/pi/README.md`: what the shipped settings of each harness set, and how to install them. They restate rules of `SPEC.md` ("Harness setup"); `SPEC.md` stays the authority.
- `docs/adr/`: hard-to-reverse decisions, written to the ADR format of the user-level `domain-modeling` skill: a changed decision gets a new ADR, and the old one is deleted.
- `CODING_STANDARDS.md`: how the code is written, with the worked testing examples in `docs/TESTING_STANDARDS.md`. Read both before changing code. The pre-commit hook runs `pnpm typecheck` and `pnpm lint`; run `pnpm test` yourself before committing a code change. On every machine, the tests on the Docker sshd, a Linux Host (`ssh_put` and `ssh_get` on the Host, the sudo tools, password login and root login), need Docker running and the image built with `pnpm test:image`, again after `test/docker/Dockerfile` changes; without them they are skipped, not failed.
- `IMPLEMENTATION_STANDARDS.md`: the few rules the agent that writes the code must know before it starts. `tdd` reads it before it writes code, and the code review checks it.

## Reading `SPEC.md`

`SPEC.md` is long. In this repo, these steps replace the `behavior-specification` skill's step of reading the whole file:

1. List its sections with `grep -n '^#' SPEC.md`, and read in full each section the change touches.
2. Search `SPEC.md` and the other docs that the ripple rule below lists for each glossary term, config key, tool name and quoted message the change touches. Read each section a hit lands in.
3. Read the whole file only for a change that crosses most sections, or a review of the whole spec.

The reading is done when every section holding a hit has been read.

## Writing the docs

- Use each concept's glossary term, every time, in every doc. Bold marks glossary terms only, plus the **Given**/**When**/**Then**/**And** keywords that the `behavior-specification` skill asks for.
- Name tools as the threat model in `SPEC.md` does: _the MCP server's tools_ and _the harness's tools_.
- `SPEC.md` states behavior and its status only: no dates, runs, test counts, branches or harness versions; that history lives in issues, PRs and commits.
- Every approved change ripples. When the **Operator** approves a change to a rule, name or value, find every passage in `SPEC.md`, `GLOSSARY.md`, `Operator-Guide.md`, `docs/macos-checks.md`, `harness/claude-code/README.md`, `harness/pi/README.md`, `docs/adr/`, `CODING_STANDARDS.md`, `IMPLEMENTATION_STANDARDS.md`, `docs/TESTING_STANDARDS.md` and this file that restates or depends on it, and update them in the same edit. The edit is done when a search of all of them for the old wording finds only what you meant to keep.
- Before committing a change to these docs, run `pnpm docs:check` (it does not scan `docs/macos-checks.md`, nor `docs/agents/`, whose bold marks workflow steps such as Resolve, not glossary terms). It reports, with file and line, the banned phrases listed in `scripts/docs-check.ts`, bold words that are neither glossary terms nor the keywords above, links or quoted section names (`see "Heading"`, `in "Heading"`) that match no heading, and a date (`YYYY-MM-DD`) in `SPEC.md`. The pre-commit hook (`scripts/git-hooks/pre-commit`, installed by `pnpm install`) runs it before every commit that touches these docs.

## Decisions

The **Operator** decides what the MCP server does; agents propose.

- Change `SPEC.md`, `GLOSSARY.md`, `Operator-Guide.md`, `docs/adr/`, `CODING_STANDARDS.md`, `IMPLEMENTATION_STANDARDS.md` and `docs/TESTING_STANDARDS.md` only to write down a change the **Operator** approved. Anything else you would change there, a `pnpm docs:check` fix included, is a decision to confirm.
- When the code needs a choice that `SPEC.md` does not settle, make the smallest choice that fits the spec and record it as a decision to confirm.
- Decisions to confirm go in the PR body. Tickets close only when the **Operator** merges the PR, except a wayfinding ticket whose answer needs no decision from the **Operator**. See `docs/agents/decisions.md`.

## Agent skills

### Issue tracker

Issues live in GitHub Issues on `vvatikiotis/mcp-ssh-auth`, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The default labels, each named after its role. See `docs/agents/triage-labels.md`.

### Spec

The spec is the Gherkin scenarios in `features/`. Untagged scenarios must pass. `@approved` (agreed, not passing yet) and `@proposed` (not agreed yet) are skipped in CI.

- Run the scenarios as CI does: `pnpm test:features`
- Run one scenario by ID, skipped tags included: `pnpm vitest run --project features -t '@id-<area>-<slug>[ )]'`

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
