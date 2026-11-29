---
status: accepted
---

# A landing queue runs one CI pass per ticket

ADR-0022 brought back one PR per ticket, merged by its own session, with the `Protect master` ruleset requiring every branch to be up to date with `master` and green before merging. With around five agent PRs open in parallel, that rule made every merge invalidate every other PR's passing checks, and each session dutifully merged `master` back in and reran CI. Over Nov 27–28 that cost 200 CI runs — up to 12 for one ticket (#160) — on two self-hosted runners where a single run occupies both (one job each for `go` and `contract`), so PRs landed one at a time behind a pile of doomed reruns. Sessions also babysat the loop, and a green PR whose session had ended sat unmerged until someone noticed. GitHub's native merge queue is not available for this private repository.

The insight behind this decision: under the up-to-date rule, only the final CI run — on the branch freshly updated from `master` — ever decides anything. A run at PR-open time repeats what the local preflight already verified and is invalidated by the next merge. So we run only the final pass, and let GitHub itself drive the loop.

## Decision

- **Opening a PR runs no CI.** `ci.yml` has no `pull_request` trigger; the required `go` and `contract` checks sit as "Expected", which blocks the merge. Local preflight before the ticket review is the only pre-queue verification, and stays mandatory.
- **The queue is a live query, not a thing.** The landing queue is the set of open, non-draft PRs based on `master` with auto-merge armed, oldest first. Arming auto-merge enrolls a PR; merging or disarming removes it. No stored state anywhere.
- **`advance-queue.yml` advances one PR per run.** On every push to `master` (and hourly as recovery), it updates the oldest armed PR from `master` via the update-branch API with `expected_head_sha`, waits for the new head, and dispatches `ci.yml` on the branch — the ticket's one CI pass, always against current `master`. Auto-merge lands the PR on green; the merge triggers the next advance. Runs serialize under a repository-wide concurrency group, never cancelling, and a run exits without acting when another PR's dispatched CI is still in flight.
- **Failures don't block the line.** A failed pass is rerun once automatically (flakes are our common case); a second failure parks the PR (`parked` label, one comment) and the queue advances past it. A confirmed merge conflict gets `needs-integration` and is skipped; the label clears automatically once the conflict is gone. Before starting a new ticket, a session repairs any parked or conflicted PR first — that work is closer to done than anything it would start.
- **Sessions stop self-updating branches.** The flow is: review settled, push, open the PR, arm auto-merge, kick the queue once, stop. A session touches its PR again only on a parked failure or a conflict. This supersedes ADR-0022's clauses that the implementing session updates its branch when `master` moves and that there is no landing queue. The rest of ADR-0022 stands: one PR per ticket, owned end to end by its session, which still confirms the merge, the issue closure, and writes the completion report.
- **The queue always runs hosted** — the exception to ADR-0023. It is seconds of API calls (~720 billed minutes/month at the hourly schedule), and it must stay alive when the development machine sleeps. It never dispatches CI while `CI_RUNS_ON` points at self-hosted runners and none is online, so an asleep machine pauses the queue instead of parking healthy PRs.
- **It authenticates with `QUEUE_TOKEN`**, a fine-grained PAT (Pull requests: write, Actions: write, Contents: write, Administration: read) stored as a repository secret, because events created with a workflow's own `GITHUB_TOKEN` cannot start other workflows — the dispatched CI would never run. Administration: read exists only to read runner status; Contents: write because a branch update pushes a merge commit.

## Considered options

- **Keep the self-update loop and ration it** (only the oldest green PR updates). Rejected: it still needs cross-session coordination, dies with the session that was supposed to act, and keeps two runs per ticket.
- **Drop the up-to-date requirement and test on `master` after each merge** ("Option B"). Rejected for now, deliberately: two stale PRs can each merge the same migration number under different filenames, several armed PRs can land before the first post-merge check finishes, and a fix-forward promise has no enforcer when sessions are dead. Reconsider only with explicit acceptance of red-`master` windows, and only after #231 (migration renumbering), #232/#233 (per-feature test and style files), per-push concurrency keys on `master` CI, and a named recovery owner. The trigger for reconsidering is measured — runner-minutes per merged ticket and arming-to-merge latency — not a PR having waited a while.
- **A CI run at PR open as well** (early signal). Dropped: it duplicates the local preflight and is invalidated by the next merge. The one gap — code that passes locally but was never committed — surfaces at the front of the queue and parks; if that ever actually happens, a 1–3 minute `go build` smoke job on open is the measured response.
- **GitHub's merge queue.** Still unavailable for this private repository.

## Consequences

- One CI pass per ticket (~50 job-minutes at worst under the 40- and 10-minute job limits, 12–15 typical), plus one more only after an auto-retry or a parked fix. Landing stays serial — about one ticket per `go`-job duration — which matches the two runners' real throughput; the reruns that used to clog them are gone.
- `docs/agents/landing.md` describes arming and the queue instead of the update loop; `AGENTS.md` gains the repair-before-new-work rule.
- The queue PR itself, and any rollout verification, dispatches `ci.yml` manually — the same mechanism the queue uses.
- GitHub leaves `workflow_dispatch` check runs out of a PR's status rollup even when the check suite names the PR, so a dispatched run would never satisfy the required contexts on its own. Each `ci.yml` job therefore reports its verdict as a commit status on the head SHA; the Actions app posts it, which matches the ruleset's integration pinning.
- `QUEUE_TOKEN` expires (fine-grained PATs last at most a year); the queue failing with an auth error means minting a new token, not a code bug.
