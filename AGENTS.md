## Agent skills

### Issue tracker

Issues and specs are tracked in GitHub Issues (`tumbleweedlabs/outpost`) via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`GLOSSARY.md` and `docs/adr/` at the repo root). See `docs/agents/domain.md`.

## Interactive questioning

- Ask **one question at a time** — never send a batch of questions at once (overrides skills like `grilling`).
- Print the full question in chat first (so long text is never truncated), then call `ask_question` with only the answer choices, `(Recommended)` first — the user will type directly in chat for free-form replies.
- Log each decision as the user answers before asking the next question, until you have what you need.
