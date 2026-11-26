## Agent skills

### Issue tracker

Issues and specs are tracked in GitHub Issues (`tumbleweedlabs/outpost`) via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`GLOSSARY.md` and `docs/adr/` at the repo root). See `docs/agents/domain.md`.

## Asking questions

When asking the user to make a design or architecture decision (including grilling rounds):

- **Print the full question in chat first**: always print the full question, context, and options in normal chat text before presenting clickable options with `ask_question` (the clickable picker can truncate long option labels). Keep `ask_question` option labels short and scannable.
- **Lead with the plain-English decision**: open with what changes for the user, operator, or product before naming protocols, algorithms, or libraries.
- **Gloss technical terms inline**: whenever an acronym or spec term matters (e.g., WAL, PKCE, AEAD, DEK), add a short plain-English phrase right beside it explaining what it does in practice.
- **Separate baseline from fork**: list shared defaults once, and frame the options strictly around what actually differs and the concrete trade-off of each choice.
- **Ground recommendations in practical impact**: justify the recommended option in concrete terms for Outpost's use case — day-to-day UX, self-hosting maintenance, real failure modes, and what you give up with the alternatives.