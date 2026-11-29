## Agent skills

### Issue tracker

Issues and specs are tracked in GitHub Issues (`tumbleweedlabs/outpost`) via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`GLOSSARY.md` and `docs/adr/` at the repo root). See `docs/agents/domain.md`.

### Branch, worktree & PR workflow

- **One ticket per isolated worktree**: Implement each ticket in its own isolated git worktree on a dedicated branch (`feat/<issue>-<slug>`) branched from `origin/master`. Do not stack multiple tickets onto a shared long-lived branch in the main checkout.
- **Workers verify, review, commit and hand off.** Run the affected checks, settle the one ticket review and commit locally. Hand the reviewed commit and its evidence to the repository's landing owner. Workers never push ticket branches or open PRs. For solo work, claim the owner role as well. Follow [the landing procedure](docs/agents/landing.md) for handoff, failures and takeover.
- **The landing owner lands tickets in merge groups** with `scripts/land-group`: up to four reviewed tickets per group, merged onto `land/<group>`, checked with one local preflight and merged through one group PR.
- **Run hosted CI once per group candidate.** If checks fail, run `scripts/land-group bisect` to find and eject the failing ticket locally instead of pushing guesses. Merge when both required checks pass on the current, up-to-date candidate. Merging does not trigger a second CI run.
- **Close leaf tickets through the group PR.** It carries a separate `Closes #<issue>` line for each leaf ticket in the group, plus `Part of #<parent>` when applicable. It never closes an umbrella spec or an unfinished sibling.
- **Umbrella specs**: Once a spec issue is decomposed into leaf tickets, remove `ready-for-agent` from the parent spec so only actionable leaf tickets carry it.

### Ticket review (one Opus 5.5 pass)

Each ticket gets exactly **one** review, by Claude Opus 5.5 (`claude-opus-5-5`). It happens after the work passes local verification and before you commit the final state and hand off.

1. **Request it once.** Start one fresh review delegate on Opus 5.5. In T3 Code that means `delegate_task` with the provider and model set explicitly, and you start a fresh delegate even if you are Opus 5.5 yourself. Give it the issue and its acceptance criteria, the base ref (`origin/master`), the worktree path, and what you verified. Ask for correctness bugs, gaps against the acceptance criteria, and breaches of this file's rules, each with a severity and a `file:line`. The reviewer reads and reports only.
2. **Settle the findings.** Fix each finding you agree with. For each one you decline, write a one-line reason. Re-run the checks the fixes affect. Settling is your call alone: the reviewer's report is final input, so fixes and rebuttals stay with you, not sent back to the reviewer.
3. **Commit and hand off.** Commit locally and hand off to the landing owner. The owner handles "Task completion" after the ticket's group merges.

The one review is final for the ticket. A rebase, a re-handoff after ejection, fixes from step 2, or integration-only changes made while landing, such as regenerated contracts or renumbered migrations, do not earn another review. If Opus 5.5 is unavailable, carry on and say so in the completion report. Do not swap in another model.

**If you are the reviewer**, report your findings and stop. Fixing, re-reviewing, and starting other agents belong to the implementer.

### Task completion

The landing owner writes one final report per landed ticket after its group merges, including that ticket's review disposition from the handoff. The implementer's acknowledged handoff is sufficient to begin another ticket.

Summarize what shipped, what you verified, and any remaining blockers. For tracked work, link the group PR and the issue and report their verified merge and closure status. Report the review outcome: how many findings there were, which you fixed, and which you declined, each with its one-line reason, so the user makes the final call on declined findings. End with the next actionable step or phase, its issue link when available, and whether it is ready to start.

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