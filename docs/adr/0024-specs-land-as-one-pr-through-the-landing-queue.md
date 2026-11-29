---
status: accepted
---

# Specs build on a spec branch and land as one PR through the landing queue

Agents build a spec's tickets in parallel. The required checks on `master` are `go` and `contract`, and one CI run occupies both self-hosted runners ([ADR-0023](0023-required-ci-runs-on-a-self-hosted-runner.md)), so PRs land one at a time. Two facts shape the decision. Tickets of one spec depend on each other, so they need a shared place to integrate early. And under the up-to-date rule only the final CI run, on a branch freshly updated from `master`, decides anything.

So a spec's tickets integrate on a shared branch as they finish, and CI runs once, when the finished branch is ready for `master`.

## Decision

- **A spec is built on its own spec branch.** `spec/<issue>-<slug>` is cut from `origin/master` and pushed when the spec is split into tickets. The spec issue names it on a `Branch:` line, and a ticket finds it through its parent. The copy on GitHub is the one that counts: new worktrees start from it, so every merge into it is pushed straight away.
- **Each ticket is built on its own branch and worktree, cut from the spec branch.** When it passes local verification and its one critic review, it is merged into the spec branch and gets the `on-spec-branch` label. A solo worker merges and pushes its own ticket; under an orchestrator the worker reports back and the orchestrator merges and pushes. A ticket may start once each ticket it depends on is on the spec branch or on `master`.
- **Pushing to a spec branch runs no CI.** Each ticket runs the checks for what it touched and `make check-new-tests` against the spec branch. The full local preflight runs once, before the spec PR opens.
- **The spec lands as one PR.** When the work is ready, `master` is merged in, the preflight passes, and one PR from the spec branch closes the spec and every ticket on the branch. A ticket with no parent spec (a bug, a flaky test) lands as its own PR from a branch cut from `origin/master`.
- **A critic reviews each ticket once.** The critic is a capable model from a different provider than the one that wrote the code. The worker that built the ticket requests it and settles its findings. A spec built with `/implement-spec` also gets that skill's `/code-review` of the finished branch, which sees the tickets together.
- **Opening a PR runs no CI.** `ci.yml` has no `pull_request` trigger. The required `go` and `contract` checks sit as "Expected", which blocks the merge.
- **The landing queue is a live query, not stored state.** It is the set of open, non-draft PRs based on `master` with auto-merge armed, oldest first. Arming auto-merge enrolls a PR. Merging or disarming removes it.
- **`advance-queue.yml` advances one PR per run.** On every push to `master`, and hourly as recovery, it updates the oldest armed PR from `master` through the update-branch API with `expected_head_sha`, waits for the new head, and dispatches `ci.yml` on the branch. That is the PR's one CI pass, always against current `master`. Auto-merge lands the PR on green, and the merge triggers the next advance. Runs serialize under a repository-wide concurrency group and never cancel each other. A run exits without acting while another PR's dispatched CI is in flight.
- **Failures don't block the line.** A failed pass is rerun once automatically. A second failure parks the PR (`parked` label, one comment) and the queue moves past it. A confirmed merge conflict gets `needs-integration` and is skipped; the label clears once the conflict is gone. Before starting new work, a session repairs any parked or conflicted PR.
- **Sessions leave an armed PR alone.** After arming auto-merge and kicking the queue once, a session touches the PR again only on a parked failure or a conflict. It still confirms the merge and the issue closures and writes the completion report.
- **The queue always runs on hosted runners**, the one exception to ADR-0023. It is seconds of API calls (about 720 billed minutes a month at the hourly schedule) and must stay alive when the development machine sleeps. It never dispatches CI while `CI_RUNS_ON` points at self-hosted runners and none is online, so an asleep machine pauses the queue instead of parking healthy PRs.
- **The queue authenticates with `QUEUE_TOKEN`**, a fine-grained PAT (Pull requests: write, Actions: write, Contents: write, Administration: read) stored as a repository secret. Events created with a workflow's own `GITHUB_TOKEN` cannot start other workflows, so without it the dispatched CI would never run. Administration: read exists only to read runner status. Contents: write is there because a branch update pushes a merge commit.
- **Changes to docs and agent rules alone may go straight to `master`.** The `Protect master` ruleset requires a PR and the two checks, and lets the repository admin role, which agents push as, bypass it. A change that touches no code, tests, workflows or build files needs no PR, CI run or critic review. Everything else lands through a PR, which is the only place CI runs. Nothing enforces that line; we accept the risk.

## Tried and dropped

- **Reviewed tickets kept local and landed by one owner**, first one at a time (#222), then as scripted merge groups (#227, #228). It integrated late. Tickets built in parallel against an old `master` drifted apart, and landing them took trial merges, hand-resolved conflicts, a homemade merge queue and bisect. Git's stored conflict resolutions (rerere) twice silently dropped verified work, which is why every merge here runs with `rerere.enabled=false`. A spec branch differs in the part that hurt: tickets integrate as each one finishes, on a branch that lives on GitHub.
- **One PR per ticket.** Every ticket paid a full CI pass and a turn in a serial queue, and a ticket could not start until its blockers had cleared that queue. Before the queue existed, each session also merged `master` back into its own PR whenever another PR landed. Over Nov 27–28 that cost 200 CI runs, up to 12 for one ticket (#160).
- **Rationing that self-update loop** (only the oldest green PR updates). It still needs coordination across sessions and dies with the session that was meant to act.
- **Dropping the up-to-date rule and testing on `master` after each merge.** Two stale PRs can each merge the same migration number under different filenames, several armed PRs can land before the first post-merge check finishes, and nobody enforces a fix-forward promise once the sessions are gone. Reconsider only with explicit acceptance of red-`master` windows, per-push concurrency keys on `master` CI and a named recovery owner. The trigger is measured (runner-minutes per merged PR, arming-to-merge latency), not a PR having waited a while.
- **A CI run at PR open as well.** It repeats the local preflight and the next merge invalidates it. The one gap is code that passes locally but was never committed; that surfaces at the front of the queue and parks. If it ever happens, a 1–3 minute `go build` smoke job on open is the measured response.
- **GitHub's merge queue.** Not available for this private repository.

## Consequences

- CI runs once per spec, not once per ticket. A failure shows up later and across a larger diff, so the full local preflight before the spec PR is the real gate and nobody skips it.
- A long-lived spec branch drifts from `master`. `master` is merged into it before each wave of work and again before the PR opens.
- One CI pass is about 50 job-minutes at worst under the 40- and 10-minute job limits, and 12–15 typical. Landing stays serial, which matches what the two runners can do.
- A direct push to `master` while a PR's CI pass is in flight makes that pass stale, and the queue runs it again.
- GitHub leaves `workflow_dispatch` check runs out of a PR's status rollup, so each `ci.yml` job reports its verdict as a commit status on the head SHA. The Actions app posts it, which matches the ruleset's integration pinning.
- `QUEUE_TOKEN` expires (fine-grained PATs last at most a year). The queue failing with an auth error means minting a new token, not a code bug.
- `scripts/land-group` stays only for recovering a backlog of reviewed tickets that piled up locally.
