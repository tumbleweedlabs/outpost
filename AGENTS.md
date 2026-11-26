## Agent skills

### Issue tracker

Issues and specs are tracked in GitHub Issues (`tumbleweedlabs/outpost`) via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`GLOSSARY.md` and `docs/adr/` at the repo root). See `docs/agents/domain.md`.

### Branch, worktree & PR workflow

- **One ticket per isolated worktree & PR**: Implement each ticket in its own isolated git worktree on a dedicated branch (`feat/<issue>-<slug>`) branched from `origin/master`. Do not stack multiple tickets onto a shared long-lived branch in the main checkout.
- **Merge as tickets finish**: Open a single-ticket PR referencing only `Closes #<issue>` (plus `Part of #<parent>` when applicable—never `Closes` on umbrella specs or unfinished sibling tickets), review/verify it, and merge into `master` on completion so blocked child issues unlock cleanly.
- **Umbrella specs**: Once a spec issue is decomposed into leaf tickets, remove `ready-for-agent` from the parent spec so only actionable leaf tickets carry it.

### Task completion

Summarize what shipped, what you verified, and any remaining blockers. For tracked work, link the PR and issue and report their verified merge and closure status. End with the next actionable step or phase, its issue link when available, and whether it is ready to start.

### Frontend standards (`modern-web-guidance`)

- **Consult `modern-web-guidance` first**: For any HTML, CSS, DOM, or client-side web UI work (modals/dialogs/popovers, forms, validation, theming/dark mode, layout, container queries, scrollbars, accessibility, animations, dates/timezones, performance), search and retrieve the relevant guides via the `modern-web-guidance` skill (`npx -y modern-web-guidance@latest search "<query>"` → `retrieve "<id>"`) *before* writing code or adding JS libraries. Do **not** run `legacy-scan` on routine feature/fix work (reserve it for explicit codebase modernization audits).
- **Browser support policy**: Outpost targets modern Chromium-based browsers (Chrome, Brave, Edge, Arc, Vivaldi, Chromium — see `ADR-0008`). **Baseline Widely Available** and Chromium-supported **Newly Available** web platform features are safe without heavy polyfills; prefer native platform primitives and lightweight graceful degradation over external JS polyfill libraries.

## Asking questions

When asking the user to make a design or architecture decision (including grilling rounds):

- **Print the full question in chat first**: always print the full question, context, and options in normal chat text before presenting clickable options with `ask_question` (the clickable picker can truncate long option labels). Keep `ask_question` option labels short and scannable.
- **Lead with the plain-English decision**: open with what changes for the user, operator, or product before naming protocols, algorithms, or libraries.
- **Gloss technical terms inline**: whenever an acronym or spec term matters (e.g., WAL, PKCE, AEAD, DEK), add a short plain-English phrase right beside it explaining what it does in practice.
- **Separate baseline from fork**: list shared defaults once, and frame the options strictly around what actually differs and the concrete trade-off of each choice.
- **Ground recommendations in practical impact**: justify the recommended option in concrete terms for Outpost's use case — day-to-day UX, self-hosting maintenance, real failure modes, and what you give up with the alternatives.