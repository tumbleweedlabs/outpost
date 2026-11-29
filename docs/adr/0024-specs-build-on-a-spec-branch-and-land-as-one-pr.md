---
status: accepted
---

# Specs build on a spec branch and land as one PR

Agents build a spec's tickets in parallel. The required checks on `master` are `go` and `contract`. They run on GitHub-hosted runners, which are metered for this private repository, and one pass takes about 35 runner-minutes. Two facts shape the decision. Tickets of one spec depend on each other, so they need a shared place to integrate early. And only the CI run on the branch that is about to land decides anything.

So a spec's tickets integrate on a shared branch as they finish, and CI runs when the finished branch is ready for `master`.

## Decision

- **A spec is built on its own spec branch.** `spec/<issue>-<slug>` is cut from `origin/master` and pushed when the spec is split into tickets. The spec issue names it on a `Branch:` line, and a ticket finds it through its parent. The copy on GitHub is the one that counts: new worktrees start from it, so every merge into it is pushed straight away.
- **Each ticket is built on its own branch and worktree, cut from the spec branch.** When it passes local verification and its one critic review, it is merged into the spec branch and gets the `on-spec-branch` label. A solo worker merges and pushes its own ticket; under an orchestrator the worker reports back and the orchestrator merges and pushes. A ticket may start once each ticket it depends on is on the spec branch or on `master`.
- **Pushing to a spec branch runs no CI.** Each ticket runs the checks for what it touched and `make check-new-tests` against the spec branch. The full local preflight runs once, before the spec PR opens.
- **The spec lands as one PR.** When the work is ready, `master` is merged in, the preflight passes, and one PR from the spec branch closes the spec and every ticket on the branch. A ticket with no parent spec (a bug, a flaky test) lands as its own PR from a branch cut from `origin/master`.
- **A critic reviews each ticket once.** The critic is a capable model from a different provider than the one that wrote the code. The worker that built the ticket requests it and settles its findings. A spec built with `/implement-spec` also gets that skill's `/code-review` of the finished branch, which sees the tickets together.
- **CI runs when a PR to `master` opens, and again on each push to it.** `ci.yml` runs `go` and `contract` on GitHub-hosted runners against the PR merged with `master` as `master` stood when the run started. Auto-merge is armed when the PR opens and lands it with a merge commit once both checks pass.
- **A PR merges on its last green run, even if `master` has moved since.** The `Protect master` ruleset requires a PR and the two checks. It does not require the branch to contain the newest `master`. The session that opens a PR merges `origin/master` in right before opening it, and a later push to `master` changes nothing for the open PR. Two PRs that each pass alone can still break `master` together, for example by both adding a migration with the same number. Nothing tests `master` after a merge, and we accept that risk. When two code PRs are open at once, the second merges `master` in before it lands, or `ci.yml` is dispatched on `master` afterwards.
- **A session watches its PR until it merges,** then confirms the issue closures and writes the completion report. Before starting new work, a session lands any PR to `master` that is still open.
- **Changes to docs and agent rules alone may go straight to `master`.** The ruleset requires a PR and the two checks, and lets the repository admin role, which agents push as, bypass it. A change that touches no code, tests, workflows or build files needs no PR, CI run or critic review. Everything else lands through a PR, which is the only place CI runs. Nothing enforces that line; we accept the risk.
- **Nothing hunts flaky tests on a schedule.** `make check-new-tests` reruns new and changed tests before handoff. A test that fails in CI and passes on a rerun gets a `Flaky test: <package>.<Test>` issue.

## Tried and dropped

- **Reviewed tickets kept local and landed by one owner**, first one at a time (#222), then as scripted merge groups (#227, #228). It integrated late. Tickets built in parallel against an old `master` drifted apart, and landing them took trial merges, hand-resolved conflicts, a homemade merge queue and bisect. Git's stored conflict resolutions (rerere) twice silently dropped verified work, which is why every merge here runs with `rerere.enabled=false`. A spec branch differs in the part that hurt: tickets integrate as each one finishes, on a branch that lives on GitHub.
- **One PR per ticket.** Every ticket paid a full CI pass, and a ticket could not start until its blockers had landed. Each session also merged `master` back into its own PR whenever another PR landed. Over Nov 27–28 that cost 200 CI runs, up to 12 for one ticket (#160).
- **A landing queue** (`advance-queue.yml`, Nov 29). A workflow updated the oldest PR with auto-merge armed, dispatched its one CI pass, retried a failure once and parked the PR after a second. It did its job while many ticket PRs waited in line. With one PR per spec there is rarely a line, and the queue cost more than the refresh it saved: a personal access token that expires, an hourly schedule of about 720 billed minutes a month, two labels (`parked`, `needs-integration`), and a commit-status workaround in `ci.yml`. Two facts from it are worth keeping. Events created with a workflow's own `GITHUB_TOKEN` cannot start other workflows, so any automation that updates a PR branch needs a personal token before CI will run on the result. And GitHub leaves `workflow_dispatch` check runs out of a PR's required checks. The workflow is in `git show 182f251:.github/workflows/advance-queue.yml`.
- **Self-hosted runners for the required checks.** Two runners on the development machine ran the Go suite in about 3 minutes where a hosted runner takes about 25, which mattered at 200 runs in two days. At a few PRs a week it no longer pays for what it brought: runner services to maintain, CI that stops when the machine sleeps, timing-sensitive tests that failed only on the loaded machine, and PR code executing on a personal computer. The setup is in `git show 182f251:docs/adr/0023-required-ci-runs-on-a-self-hosted-runner.md`.
- **A nightly stress run** (#234) ran the race-enabled Go suite three times in shuffled order on those runners and filed `Flaky test:` issues. It went with the runners. On hosted runners it would cost about 1,500 metered minutes a month.
- **Requiring a PR to be up to date with `master`** (the ruleset's strict setting). Every push to `master`, a docs push included, put each open PR behind, and someone had to merge `master` in and pay for another 35 runner-minutes. Automating that refresh is what the landing queue was for. With one PR per spec, the collision the rule prevents is rare. Turn it back on if `master` breaks from two PRs that passed alone.
- **GitHub's merge queue.** Not available for this private repository.

## Consequences

- CI runs once per spec, not once per ticket. A failure shows up later and across a larger diff, so the full local preflight before the spec PR is the real gate and nobody skips it.
- A long-lived spec branch drifts from `master`. `master` is merged into it before each wave of work and again right before the PR opens.
- One CI pass is about 35 metered runner-minutes: `go` takes about 25 and `contract` about 10, side by side. Every push to an open PR runs both again.
- `master` is not tested after a merge. A break from two overlapping PRs shows up in the next PR's CI run, or in a run dispatched on `master` by hand.
- A PR whose session ended before it merged sits until the next session looks for open PRs.
- `scripts/land-group` stays only for recovering a backlog of reviewed tickets that piled up locally.
