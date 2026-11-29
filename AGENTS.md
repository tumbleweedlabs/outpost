## Agent skills

### Issue tracker

Issues and specs are tracked in GitHub Issues (`tumbleweedlabs/outpost`) via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`GLOSSARY.md` and `docs/adr/` at the repo root). See `docs/agents/domain.md`.

### Branch, worktree & PR workflow

- **Repair before you build.** Before starting a new ticket, look for open PRs labeled `parked` or `needs-integration` and finish those first — they are closer to done than anything you would start.
- **Start only unblocked tickets.** A ticket is ready when every ticket it depends on is merged into `master`. Work on any number of unblocked tickets in parallel, each on its own fresh branch.
- **One ticket per isolated worktree & PR**: Implement each ticket in its own isolated git worktree on a dedicated branch (`feat/<issue>-<slug>`) branched from `origin/master`. Do not stack multiple tickets onto a shared long-lived branch in the main checkout.
- **Ship your own ticket end to end.** After local verification and the one review, push the branch and open a single-ticket PR referencing only `Closes #<issue>` (plus `Part of #<parent>` when applicable—never `Closes` on umbrella specs or unfinished sibling tickets). Arm auto-merge and kick the landing queue; it updates the branch from `master`, runs the one `go` + `contract` pass, and merges with a merge commit. Act again only on a `parked` or `needs-integration` label. Follow [the landing procedure](docs/agents/landing.md).
- **Migrations**: a new migration takes the next number on your base, and its number may change before it lands ([ADR-0025](docs/adr/0025-migration-numbers-are-assigned-when-a-branch-is-updated.md)). Tests refer to migrations by name (`testutil.MigrationsBefore`), never by number or filename prefix. When `master` takes your number first, run `scripts/renumber-migrations origin/master` as [the landing procedure](docs/agents/landing.md#renumber-a-migration) describes.
- **Umbrella specs**: Once a spec issue is decomposed into leaf tickets, remove `ready-for-agent` from the parent spec so only actionable leaf tickets carry it.

### Testing

- **Tests wait on what they check.** A test waits on an observable event, row, response or SSE message, never on `time.Sleep` or a fixed wall-clock deadline. CI runs on a loaded development machine, where a sleep that is long enough locally is too short.
- **Stress new tests before handoff.** After local verification and before the ticket review, run `make check-new-tests BASE=origin/master`. It reruns each top-level Go test you added or changed with `go test -race -count=5 -shuffle=on`, and each changed `web/e2e/*.e2e.ts` file with `--repeat-each=3`. Fix any failure, then paste its summary into the review request and the completion report. It finishes at once when no test changed.
- **Flaky tests on `master` become issues.** `.github/workflows/stress.yml` runs the Go suite three times in shuffled order every night on the self-hosted runners and opens or updates one `Flaky test: <package>.<Test>` issue per failing test. Treat those issues like any other `needs-triage` bug.

### Ticket review (one Opus 5.5 pass)

Each ticket gets exactly **one** review, by Claude Opus 5.5 (`claude-opus-5-5`). It happens after the work passes local verification and before you commit the final state, push, or open the PR.

1. **Request it once.** Start one fresh review delegate on Opus 5.5. In T3 Code that means `delegate_task` with the provider and model set explicitly, and you start a fresh delegate even if you are Opus 5.5 yourself. Give it the issue and its acceptance criteria, the base ref (`origin/master`), the worktree path, and what you verified, including the `make check-new-tests` summary. Ask for correctness bugs, gaps against the acceptance criteria, and breaches of this file's rules, each with a severity and a `file:line`. Name the testing rule below: ask it to flag any test that waits on `time.Sleep` or a fixed wall-clock deadline. The reviewer reads and reports only.
2. **Settle the findings.** Fix each finding you agree with. For each one you decline, write a one-line reason. Re-run the checks the fixes affect. Settling is your call alone: the reviewer's report is final input, so fixes and rebuttals stay with you, not sent back to the reviewer.
3. **Commit and finish.** Commit, push, open the PR, and merge as described above. Then report under "Task completion".

The one review is final for the ticket. Updating the branch from `master`, fixes from step 2, or integration-only changes such as regenerated contracts or renumbered migrations do not earn another review. If Opus 5.5 is unavailable, carry on and say so in the completion report. Do not swap in another model.

**If you are the reviewer**, report your findings and stop. Fixing, re-reviewing, and starting other agents belong to the implementer.

### Task completion

This is your one final report to the user. For ticket work, write it after the ticket review is settled and the PR is merged.

Summarize what shipped, what you verified (including the `make check-new-tests` summary), and any remaining blockers. For tracked work, link the PR and issue and report their verified merge and closure status. Report the review outcome: how many findings there were, which you fixed, and which you declined, each with its one-line reason, so the user makes the final call on declined findings. End with the next actionable step or phase, its issue link when available, and whether it is ready to start.

### Frontend standards (`modern-web-guidance`)

- **Consult `modern-web-guidance` first**: For any HTML, CSS, DOM, or client-side web UI work (modals/dialogs/popovers, forms, validation, theming/dark mode, layout, container queries, scrollbars, accessibility, animations, dates/timezones, performance), search and retrieve the relevant guides via the `modern-web-guidance` skill (`npx -y modern-web-guidance@latest search "<query>"` → `retrieve "<id>"`) *before* writing code or adding JS libraries. Do **not** run `legacy-scan` on routine feature/fix work (reserve it for explicit codebase modernization audits).
- **Browser support policy**: Outpost targets modern Chromium-based browsers (Chrome, Brave, Edge, Arc, Vivaldi, Chromium — see `ADR-0008`). **Baseline Widely Available** and Chromium-supported **Newly Available** web platform features are safe without heavy polyfills; prefer native platform primitives and lightweight graceful degradation over external JS polyfill libraries.

## Writing to the user

Everything you write for the user (chat replies, reports, questions, PR and issue text) is plain and human:

- **Plain language (`bro` skill):** explain it as simply as the `bro` skill would. Lead with what it means for the user, and spell out jargon or drop it.
- **No AI patterns (`unslop` skill):** before sending a report, PR body or issue, edit it with the `unslop` skill.

## Asking questions

When asking the user to make a design or architecture decision (including grilling rounds):

- **Print the full question in chat first**: always print the full question, context, and options in normal chat text before presenting clickable options with `ask_question` (the clickable picker can truncate long option labels). Keep `ask_question` option labels short and scannable.
- **Lead with the plain-English decision**: open with what changes for the user, operator, or product before naming protocols, algorithms, or libraries.
- **Gloss technical terms inline**: whenever an acronym or spec term matters (e.g., WAL, PKCE, AEAD, DEK), add a short plain-English phrase right beside it explaining what it does in practice.
- **Separate baseline from fork**: list shared defaults once, and frame the options strictly around what actually differs and the concrete trade-off of each choice.
- **Ground recommendations in practical impact**: justify the recommended option in concrete terms for Outpost's use case — day-to-day UX, self-hosting maintenance, real failure modes, and what you give up with the alternatives.