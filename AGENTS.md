# ssh-secrets-mcp

## Docs

- `SPEC.md`: the authoritative behavior spec. Load the `behavior-specification` skill before editing it.
- `GLOSSARY.md`: domain terms and their definitions. Versions, support status and storage rules go in `SPEC.md`.
- `docs/adr/`: hard-to-reverse decisions, written to `.agents/skills/domain-modeling/ADR-FORMAT.md`. Where the user-level `domain-modeling` skill differs (it offers Status frontmatter), the repo's file wins: a changed decision gets a new ADR, and the old one is deleted.

## Writing the docs

- Use each concept's glossary term, every time, in every doc. Bold marks glossary terms only, plus the **Given**/**When**/**Then**/**And** keywords that the `behavior-specification` skill asks for.
- Name tools as the threat model in `SPEC.md` does: _the MCP server's tools_ and _the harness's tools_.
- Every change ripples. When a rule, name or value changes, find every passage in `SPEC.md`, `GLOSSARY.md`, `docs/adr/` and this file that restates or depends on it, and update them in the same edit. The edit is done when a search of all of them for the old wording finds only what you meant to keep.
