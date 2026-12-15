# ssh-secrets-mcp

## Docs

- `SPEC.md`: the authoritative behavior spec. Load the `behavior-specification` skill before editing it.
- `GLOSSARY.md`: domain terms and their definitions. Versions, support status and storage rules go in `SPEC.md`.
- `Operator-Guide.md`: what the Operator sets up by hand (the home folder, `~/.ssh/config`), and what to do when the MCP server refuses a Host. It restates rules of `SPEC.md` for the Operator; `SPEC.md` stays the authority.
- `docs/macos-checks.md`: the Operator's steps for the checks only a Mac can run, the release check (#19) and the macOS checks (#20), with a results template for the issues. It restates rules of `SPEC.md` as steps; `SPEC.md` stays the authority. Delete it once both issues are closed.
- `docs/adr/`: hard-to-reverse decisions, written to the ADR format of the user-level `domain-modeling` skill: a changed decision gets a new ADR, and the old one is deleted.

## Writing the docs

- Use each concept's glossary term, every time, in every doc. Bold marks glossary terms only, plus the **Given**/**When**/**Then**/**And** keywords that the `behavior-specification` skill asks for.
- Name tools as the threat model in `SPEC.md` does: _the MCP server's tools_ and _the harness's tools_.
- Every change ripples. When a rule, name or value changes, find every passage in `SPEC.md`, `GLOSSARY.md`, `Operator-Guide.md`, `docs/macos-checks.md`, `docs/adr/` and this file that restates or depends on it, and update them in the same edit. The edit is done when a search of all of them for the old wording finds only what you meant to keep.
- Before committing a change to these docs, run `pnpm docs:check`. It reports, with file and line, the banned phrases listed in `scripts/docs-check.ts`, bold words that are neither glossary terms nor the keywords above, and links or quoted section names (`see "Heading"`, `in "Heading"`) that match no heading. To run it before every commit that touches these docs: `git config core.hooksPath scripts/git-hooks`.

## Agent skills

### Issue tracker

Issues live in GitHub Issues on `vvatikiotis/mcp-ssh-auth`, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default labels, each named after its role: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human` and `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
