## Agent skills

### Issue tracker

Issues and specs are tracked in GitHub Issues (`tumbleweedlabs/outpost`) via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`), plus the workflow label `on-spec-branch`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`GLOSSARY.md` and `docs/adr/` at the repo root). See `docs/agents/domain.md`.

An ADR states the decision as it stands today. When a decision changes, rewrite its ADR in place, keep a short "Tried and dropped" section for the lessons that still matter, and delete an ADR that no longer applies, fixing every link to it. Git history keeps the old text.

### Spec branches, worktrees & PRs

A spec is built on one shared branch and lands as one PR ([ADR-0024](docs/adr/0024-specs-build-on-a-spec-branch-and-land-as-one-pr.md)). [The landing procedure](docs/agents/landing.md) has the commands for every step below.

- **Land stuck PRs before you build.** Before starting new work, look for open PRs to `main` that are red or conflicted, and land those first — they are closer to done than anything you would start. Leave a draft, or a PR whose checks are still running, to the session that opened it. When you can't tell whether a session is still working on a stuck PR, ask the user before you push to it.
- **Each spec has a spec branch.** `spec/<issue>-<slug>` is cut from `origin/main` and pushed when the spec is split into tickets. The spec issue names it on a `Branch:` line at the top of its body, and a ticket finds its branch through its parent spec. The copy on GitHub is the one that counts, because new worktrees start from it.
- **Start only unblocked tickets.** A ticket is ready when every ticket it depends on is closed, or is open with the `on-spec-branch` label on the same spec branch.
- **Run tickets in parallel only when their files differ.** Before starting a wave, list the files each ready ticket will edit. Tickets that share no file run in parallel, any number at once. Tickets that share a file run in sequence: cut the next one once the one before it is on the spec branch, so it starts from that work instead of being merged with it by hand.
- **Build small tickets yourself.** A ticket you expect to change one or two files is built by the session that holds it, the orchestrator included, in its own worktree. A fresh worker reads the repository for minutes before its first edit, which costs more than a small change. Delegate larger tickets, so several build at once.
- **One ticket per worktree and branch.** Build each ticket in its own git worktree on `feat/<ticket>-<slug>`, cut from `origin/<spec branch>`.
- **A finished ticket goes onto the spec branch.** After local verification and the one critic review:
  - *Working alone (`/implement`):* fetch, merge `origin/<spec branch>` into your ticket branch, re-run the checks the merge affects, and push with `git push origin HEAD:<spec branch>`. If the push is rejected, another ticket got there first: fetch, merge and push again. The spec branch only ever moves forward, so a force-push is never the fix.
  - *Under an orchestrator (`/implement-spec`):* settle your critic review, commit on your ticket branch and report back. The orchestrator merges it into the spec branch, pushes, and confirms its copy matches GitHub's before starting more workers.

  Then label the ticket `on-spec-branch`, write the completion report and settle the thread. None of that waits for the user to look at the work or approve it. The ticket stays open until the spec PR merges to `main`, and that merge closes it. Never close a ticket by hand because its work is finished.
- **Keep the spec branch close to `main`.** Merge `origin/main` into the spec branch before each wave of tickets and again right before opening the spec PR, so the checks test the spec against current `main`.
- **Land the spec as one PR, when the user asks for it.** Finishing the last ticket does not open the PR: the user reviews the work in the live Instance first and says when to land. Then push the spec branch and open one PR from it to `main`. It says `Closes #<ticket>` for every ticket on the branch, and `Closes #<spec>` when that is all of them (`Part of #<spec>` otherwise). Run `make ci-local`, which tests the pushed branch merged with `main` in a Linux container on the Mac and posts the required `go` and `contract` checks on the PR; GitHub's runners don't run them by themselves. Arm auto-merge, which lands it with a merge commit when both pass, and watch it until it merges. If a check fails, fix it on the branch, push and run `make ci-local` again. The PR merges on its last green run even when `main` has moved since, so when another code PR is open, let it merge and merge `origin/main` in before you open yours. `make ci-local` on this PR is the first full test run the work gets, and the PR opens ready for review, with no draft PR along the way.
- **Fixes collect on a fixes branch, never in a PR of their own.** A ticket with no parent spec (a bug, a flaky test, a small change) goes onto the open fixes branch, `fixes/<version>` (for example `fixes/v0.2`). When none is open, cut one from `origin/main` and push it. The fixes branch works exactly like a spec branch: each fix is built on `feat/<issue>-<slug>` cut from it, gets the same checks and critic review, goes onto it with the `on-spec-branch` label, and reaches the live checkout. It lands as one PR when the user asks, closing every issue on it. Never open a PR for a single fix unless the user asks. Everywhere these rules say spec branch, a fixes branch counts as one.
- **Docs and agent rules may go straight to `main`.** A change that touches no code, tests, workflows or build files (`AGENTS.md`, `docs/`, `GLOSSARY.md`, `CHANGELOG.md`, `README.md`) may be committed and pushed to `main` with no PR, `make ci-local` run or critic review. When GitHub rejects that push, stop and tell the user. Everything else lands through a PR, unless the user asks for a direct push by name.
- **Migrations**: a new migration takes the next number on your base, and its number may change before it lands ([ADR-0025](docs/adr/0025-migration-numbers-are-assigned-when-a-branch-is-updated.md)). Tests refer to migrations by name (`testutil.MigrationsBefore`), never by number or filename prefix. When the branch you merged in already has your number, run `scripts/renumber-migrations <that branch>` as [the landing procedure](docs/agents/landing.md#renumber-a-migration) describes.
- **Specs carry no `ready-for-agent` label.** Once a spec issue is split into tickets, remove `ready-for-agent` from the spec so only actionable tickets carry it.
- **No AI attribution in commits or PRs.** Never add `Co-Authored-By` trailers or AI tool badges/footers (such as "Generated with Claude Code" or "Created in T3 Code") to commit messages, PR descriptions, or repo files.

### Live Instance and feedback

The user is the designer and reviews the work in a running app. A change they ask for has to be on their screen within minutes, and work they have not asked about yet has to be there to look at as soon as it exists.

- **The live Instance.** `make dev` runs the app with no Docker: UI edits show on save and Go edits restart the backend in seconds ([docs/development.md](docs/development.md#live-development)). The user's always-on copy is a login service that runs from the checkout `~/outpost-live` and keeps its data in `~/outpost-dev-data`. `make dev-address` prints its address. Leave the service, its checkout and its data in place, and test on other ports with other data (`OUTPOST_DEV_PORT`, `OUTPOST_DEV_BACKEND_PORT`, `OUTPOST_DEV_DATA_DIR`).
- **Test Instances are HTTPS, self-signed.** The live Instance, and any Instance you start for the user to open, is served at an `https://` address with a certificate signed by the runner's own certificate authority, so sessions, cookies and origin checks behave as they do on a real Instance. `make dev` and the login service do this by themselves ([docs/development.md](docs/development.md#live-development)). The authority is the `ca.crt` and `ca.key` in `<data>/.dev/tls`, and it is what the user's devices trust. Keep that folder as it is through restarts, restores and reinstalls: a new authority brings the browser warning back on every device. A throwaway Instance with its own data folder makes its own authority, so check it with `curl --cacert <data>/.dev/tls/ca.crt`.
- **Build what the user sees in the live checkout.** A ticket that changes the UI is built in `~/outpost-live` on its ticket branch (`git switch -c feat/<ticket>-<slug> origin/<spec branch>`), so every save reaches the user's browser. One ticket uses that checkout at a time. Every other ticket builds in its own worktree.
- **Keep the live checkout current.** When a ticket goes onto the spec branch, put the live checkout on the spec branch's newest commit, unless another ticket is being built there ([the landing procedure](docs/agents/landing.md#live-checkout) has the command).
- **Screen first.** For a ticket with new UI, put the screen up with placeholder data before building the backend and the tests. Tell the user it is there and keep building. Do not wait for an answer.
- **Prototypes are built in the real app,** on the real routes and components, so an accepted prototype is the starting code and what the user approved is what ships.
- **One sitting of feedback is one ticket.** The user looks at finished work when they choose. The notes they give in one sitting become one new ticket on the same spec branch: open it at the first note and add each later note as an acceptance criterion. Build it in the live checkout and make each change as its note arrives, so the user sees it on save. The sitting ends when the user says they are done or moves to other work. Then verify the ticket and put it on the spec branch, and a note that arrives later starts the next ticket. A note that is not UI-only (see "Critic review") gets its own ticket, so the rest of the sitting stays UI-only. When the user names a ticket to rework, remove its `on-spec-branch` label and build the rework on that ticket. There is no queue of finished tickets waiting for approval.
- **Checks match the size of the change.** While building, compile or type-check (`go build ./...`, `npm --prefix web run typecheck`) and run the tests that cover what you changed, by name: `go test -race -run '^(TestA|TestB)$' ./internal/<pkg>/`, or the one `web/e2e` file that holds the scenario (`npm --prefix web run test:e2e -- e2e/<file>`). Run a whole Go package only when it finishes under a minute (`internal/app` takes ~2 minutes and runs whole in `make ci-local`). An orchestrator's brief names the tests each worker runs. The full suite runs once, in `make ci-local` on the spec PR. The Docker image is built and smoke-tested at release time only, never to show a change.

### Testing

- **Every test proves real behavior.** Write tests for observable behavior, edge cases, and failure modes that fail when the underlying code breaks. Skip trivial wrappers, constants, framework or standard-library behavior, and mocked-out tests that pass even if the real feature is broken. Give each test (or table case) a distinct case to prove at its layer, and keep pure logic in fast unit tests instead of repeating it in `internal/app` or Playwright tests.
- **Reuse fast test fixtures.** Go tests use `dbtest.Open` or `dbtest.SeedMigratedDB` (automatic in `testutil.NewTestInstance`) instead of running `db.Migrate()` per test, default to `t.Parallel()` and single-user fixtures (`newSingleUserFixture` / `apiclient.NewSingleUserFixture`) unless checking multi-user or admin boundaries, and add SQL backfill, FTS, or table-rebuild migration checks as a stage in `internal/db/migrations_backfill_test.go` (pure DDL migrations need no upgrade test).
- **Keep Chromium scenarios parallel and cheap.** Set `test.use({ preSeedAdmin: true })` in E2E files that only need a logged-in admin, keep every test self-contained (`fullyParallel: true`), and keep Surface-style coverage in `web/e2e/settings.e2e.ts` and import-boundary checks in `web/src/import-boundaries.test.ts` rather than per-feature CSS or Surface-matrix loops.
- **Tests wait on what they check.** A test waits on an observable event, row, response or SSE message, never on `time.Sleep` or a fixed wall-clock deadline. The checks run while every core is busy, where a sleep that is long enough on a quiet machine is too short.
- **Browser scenarios live in their feature's file.** A feature's Chromium scenarios go in that feature's `web/e2e/<feature>.e2e.ts` file, never in a shared file. Add a new feature file when none fits. Playwright runs the files in parallel, and helpers that several files need go in `web/e2e/instance.ts`.
- **Stress new tests before handoff.** After local verification and before the critic review, run `make check-new-tests BASE=origin/<spec branch>` (`BASE=origin/main` for the whole spec or fixes branch before its PR opens). It reruns each top-level Go test you added or changed with `go test -race -count=5 -shuffle=on`, and each changed `web/e2e/*.e2e.ts` file with `--repeat-each=3`. What passes runs once more on a busy processor (`scripts/under-load`). Fix any failure, then paste its summary into the review request and the completion report. It finishes at once when no test changed.
- **Run the interop tests for sync, DAV and mail changes.** A spec that touches sync, DAV server or mail code (`internal/providersync`, `internal/sync`, `internal/dav`, `internal/mail`) labels its PR `interop` so GitHub runs `make test-interop`, or runs it locally before the PR opens. Nothing runs these tests on a schedule. `make check-new-tests` never builds the `interop` tag, so it can report PASS for a changed interop test without running it: `make test-interop` is the check for those tests.
- **A flaky test gets an issue.** When a test fails in `make ci-local` and passes on a rerun, open a `Flaky test: <package>.<Test>` issue labeled `bug` and `needs-triage` with the failing output from the job's log, or comment on the one that exists. Nothing hunts for flaky tests on a schedule, so this report is the only record.

### Per-feature files

- **Isolation cases go in the feature's file.** A new endpoint that takes an ID registers its workspace isolation case in `internal/app/isolation_<feature>_test.go`, through `registerIsolationCases` in that file's `init()`. `TestOpenAPIWorkspaceIDIsolation` fails for an operation with no case, and a second case for the same operation panics.
- **Admin content checks go in the feature's file.** A new Admin feature registers its privacy check in `internal/app/<feature>_test.go`, through `registerAdminContentCheck` in that file's `init()`, so `TestAdminContentPrivacy` verifies its surface never leaks another Workspace's marker strings; non-OpenAPI Admin routes also register in `init()` through `registerAdminAccessRoutes`.
- **Feature CSS lives beside the feature.** A feature's rules go in a CSS file next to its module (`web/src/drive/drive.css`), imported by that module, inside the feature's own `components.<feature>` layer. `web/src/styles.css` keeps the design tokens, the base and shell styles, and the layer order.

### Critic review (once per ticket)

Each ticket gets exactly **one** review, by a critic: a capable model from a different provider than the one that wrote the code. It happens after the work passes local verification and before the ticket goes onto the spec branch.

**A UI-only ticket on a spec branch gets no critic.** A ticket is UI-only when its whole diff is under `web/` and changes only how the app looks, reads or is laid out: markup, styles, copy, client-side interaction. The whole-spec review and the user's look in the live Instance check it. A ticket gets the critic when it changes Go code, a migration, the API contract, or what the app stores, deletes, sends or permits, wherever that code lives. When you cannot tell, request the critic. Wherever these rules name the critic review as a step, a UI-only ticket skips it, and its completion report says it was UI-only.

**The review is per ticket, never per change.** A commit, a tweak, a fix or a round of edits is never reviewed on its own. Nothing earns a ticket a second review: not the fixes from its first review, not a merge, and not rework after the user sends the ticket back. Feedback that becomes a new ticket gets that ticket's one review.

| Model that wrote the ticket's code  | Critic                                                                 |
| ----------------------------------- | ---------------------------------------------------------------------- |
| Anthropic (Claude / Opus)           | Gemini 4 Neon (`gemini-4-neon`, `antigravity`), `thought_level` `high` |
| Google (Gemini / Neon, Antigravity) | Claude Opus 5.5 (`claude-opus-5-5`, `claudeAgent`), `effort` `high`    |
| OpenAI (GPT)                        | Latest Claude Opus (`claude-opus-5-5`, `claudeAgent`), `effort` `high` |

As of 2026-12-07 those are `gemini-4-neon` (`antigravity`, `thought_level: "high"`) and `claude-opus-5-5` (`claudeAgent`, `effort: "high"`). Check what is newest and verify provider/option names with `orchestrator_capabilities` instead of trusting this line.

1. **Request it once.** The worker that built the ticket requests its own critic and settles the findings, so the work, the review and the fixes stay in one thread. That holds under an orchestrator too: the orchestrator's brief tells each worker to request its critic when the work passes local verification, and a worker reports back only after settling it. A worker that cannot start a delegate says so in its report, and the orchestrator requests the critic and hands that worker the findings. In T3 Code, start one fresh delegate with `delegate_task`, with the provider, model and reasoning effort set explicitly. Give it the ticket and its acceptance criteria, the base ref (`origin/<spec branch>`), the worktree path, and what you verified, including the `make check-new-tests` summary. Ask for correctness bugs, gaps against the acceptance criteria, and breaches of this file's rules, each with a severity and a `file:line`. Name the testing rule above: ask it to flag any test that waits on `time.Sleep` or a fixed wall-clock deadline. The critic reads and reports only.
2. **Settle the findings.** Fix each finding you agree with. For each one you decline, write a plain-English explanation of what the suggestion would do in practice and why you declined it. Re-run the checks the fixes affect. Settling is the implementer's call alone: the critic's report is final input, so fixes and rebuttals stay with you, not sent back to the critic.
3. **Commit and finish.** Commit, put the ticket onto the spec branch as described above, and report under "Task completion".

The one review is final for the ticket. Merging the spec branch or `main` in, fixes from step 2, and integration-only changes such as regenerated contracts or renumbered migrations do not earn another critic review. If the critic's model is unavailable, carry on and say so in the completion report, without swapping in another model.

The critic review is separate from the whole-spec review: one `/code-review` of the finished spec or fixes branch against `origin/main`. It looks at all the tickets together, UI-only ones included, and can find what no single ticket's critic could see. `/implement-spec` ends with it. When the spec was built without that skill, or tickets went onto the branch after that review, run it before the spec PR opens. Fix its findings before the PR opens.

**If you are the critic**, report your findings and stop. Fixing, re-reviewing, and starting other agents belong to the implementer.

### Task completion

This is your one final report to the user. For a ticket on a spec or fixes branch, write it once the critic review is settled and the ticket is on the spec branch, then settle the thread without waiting for a reply. For a spec or fixes PR, write it once the PR is merged.

Summarize what shipped, what you verified (including the `make check-new-tests` summary), and any remaining blockers. For a ticket on a spec, link the issue and name the spec branch and the commit that put the work there. For a PR, link it and the issues it closes and report their verified merge and closure status. Report the review outcome: which model was the critic, how many findings there were, which you fixed, and which you declined. For every declined finding (including nits and whole-spec review findings), explain in plain English what the suggestion would change in practice and why you declined it, so the user can make the final call without digging into the code. End with the next actionable step or phase, its issue link when available, and whether it is ready to start.

### Frontend standards (`modern-web-guidance`)

- **Consult `modern-web-guidance` first**: For any HTML, CSS, DOM, or client-side web UI work (modals/dialogs/popovers, forms, validation, theming/dark mode, layout, container queries, scrollbars, accessibility, animations, dates/timezones, performance), search and retrieve the relevant guides via the `modern-web-guidance` skill (`npx -y modern-web-guidance@latest search "<query>"` → `retrieve "<id>"`) *before* writing code or adding JS libraries. Do **not** run `legacy-scan` on routine feature/fix work (reserve it for explicit codebase modernization audits).
- **Support all three Surface styles**: Every frontend UI change must render cleanly and stay visually distinct across all three Surface styles (`data-surface="inset"` Inset & Cards, `data-surface="hybrid"` Inset & Flat, and `data-surface="flat"` Flat Architectural) in both light and dark modes, without unconditionally flattening `.work-surface` or multi-pane layouts.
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