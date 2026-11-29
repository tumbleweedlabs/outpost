# Landing a ticket

Each ticket lands as its own PR
([ADR-0022](../adr/0022-each-ticket-lands-as-its-own-pr.md)), advanced by the
landing queue
([ADR-0024](../adr/0024-a-landing-queue-runs-one-ci-pass-per-ticket.md)). The
`Protect master` ruleset requires a PR whose branch is up to date with
`master` and passing `go` and `contract` checks. Opening a PR runs no CI: the
queue dispatches the one required pass when the PR reaches the front, freshly
updated from `master`. GitHub's native merge queue is unavailable for this
private repository; `advance-queue.yml` fills that role.

## Start

First look for open PRs labeled `parked` or `needs-integration` and repair
those — they are closer to done than anything you would start. Then pick a
ticket that is unblocked: every issue it is blocked by is closed by a merged
PR. Work on unblocked tickets in parallel freely. A ticket with an open
dependency waits; it never starts from another ticket's branch.

## Verify and review

Develop in the ticket worktree. Run the closest Go package, real-HTTP test or
Chromium scenario while iterating. Before review, verify each affected layer.
For changes spanning layers, builds, CI or uncertain scope, run the full
[local preflight](../../README.md#local-verification). The preflight is the
only verification before the queue's single CI pass, so don't skimp on it —
and remember CI builds only what you commit and push. Then run
`make check-new-tests BASE=origin/master`, which reruns the tests you added or
changed until a flaky one shows itself; a flake caught here costs minutes,
one caught in the queue costs a parked PR. Settle the one ticket review,
recheck the affected behavior and commit.

If the ticket adds a migration, run `git fetch origin` and
`scripts/renumber-migrations origin/master` before opening the PR (see
[Renumber a migration](#renumber-a-migration)), so it doesn't start out
colliding with one `master` already has.

## Publish and merge

1. Push the branch and open the PR: `Closes #<issue>`, plus `Part of #<parent>`
   for a leaf of an umbrella spec.
2. Arm auto-merge: `gh pr merge <n> -R tumbleweedlabs/outpost --auto --merge
   --delete-branch`. Arming enrolls the PR in the landing queue. Passing `-R`
   keeps `gh` from switching the ticket worktree to `master`, which is checked
   out elsewhere. A merge commit keeps the reviewed commit reachable from
   `master`; leave squash and rebase unused.
3. Kick the queue once:
   `gh workflow run advance-queue.yml -R tumbleweedlabs/outpost`.
4. Stop changing the branch — the queue drives from here. It updates the
   branch when the PR reaches the front, dispatches the `go` + `contract` run,
   auto-merge lands it on green, and the merge advances the next PR. Keep
   watching the PR until it merges (in T3 Code, `watch_pull_request`); touch
   it again only when:
   - the run fails even after the queue's one automatic retry → see
     [Failed checks](#failed-checks);
   - the PR is labeled `needs-integration` → see
     [Resolve a conflict](#resolve-a-conflict-needs-integration).
5. Confirm the merge and the issue closure, write the completion report, then
   remove the ticket worktree.

## Resolve a conflict (`needs-integration`)

The queue merges `master` into branches server-side, so you merge by hand only
when GitHub reports a conflict. Use
`git -c rerere.enabled=false merge origin/master`: this host enables rerere
globally, and a stale recorded resolution can silently drop work from either
side.

- **Generated contracts** (`api/openapi.json`, `web/src/api/schema.d.ts`,
  `internal/db/sqlcgen/**`): take either side, then regenerate with
  `make generate-openapi` and
  `go run github.com/sqlc-dev/sqlc/cmd/sqlc@v1.31.1 generate`.
- **Migrations**: see [Renumber a migration](#renumber-a-migration).
- **Other conflicts**: resolve them so both sides keep their behavior.

Recheck the affected behavior and push. The queue clears the label and
re-queues the PR on its own. An integration fix keeps the ticket's one review.

## Renumber a migration

Migration numbers are provisional until the ticket lands
([ADR-0025](../adr/0025-migration-numbers-are-assigned-when-a-branch-is-updated.md)).
Two PRs that each add migration `000NN` merge without a git conflict, so the
clash shows up as a failed `TestMigrationNumbersUniqueAndContiguous` and a
parked PR. To fix it, in the ticket worktree:

1. `git fetch origin` and `git -c rerere.enabled=false merge origin/master`.
2. `scripts/renumber-migrations origin/master`. It renames the branch's new
   migrations to the numbers after `master`'s highest, keeping their order,
   and does nothing when nothing collides. If it stops because a file names an
   old filename or a bare `000NN` number, switch that reference to the migration's
   name (`testutil.MigrationsBefore(t, "<name>")`) and rerun.
3. Regenerate sqlc: `go run github.com/sqlc-dev/sqlc/cmd/sqlc@v1.31.1 generate`.
4. Rerun `go test ./internal/db/` and the ticket's populated-upgrade test, then
   commit and push.

## Failed checks

The queue reruns a failed pass once by itself. A second failure parks the PR
(`parked` label, one comment naming the run) and the queue advances past it,
so a red PR never blocks the line.

- **`TestMigrationNumbersUniqueAndContiguous` failed**: another ticket took
  your migration number first → [Renumber a migration](#renumber-a-migration).
- **A test failed**: reproduce it locally with the focused test. If it fails,
  fix it on the branch and push. If it passes locally, it failed twice up
  there, so don't shrug it off as flaky: look for an open
  `Flaky test: <package>.<Test>` issue from the nightly stress run (comment on
  it, or file the test fix as its own ticket if there is none), then rerun
  with `gh run rerun <run-id> --failed`.
- **No test failed** (a lost runner, a failed setup step): check the runners
  (below), then rerun the failed job. If GitHub reports an outage or billing
  block, stop publishing and tell the user. Leave the PR open.

Remove the `parked` label only after you have pushed new commits or the rerun
is green — unparking over the same failed run just parks the PR again. The PR
then rejoins the queue at its place.

## Checks that never start

Required CI runs on self-hosted runners on the development machine while the
`CI_RUNS_ON` repository variable is set
([ADR-0023](../adr/0023-required-ci-runs-on-a-self-hosted-runner.md)). The
queue does not dispatch while that variable is set and no runner is online —
an asleep machine pauses the queue rather than parking healthy PRs. If a
dispatched `go` or `contract` stays queued, check the runners with
`gh api repos/tumbleweedlabs/outpost/actions/runners --jq '.runners[] | "\(.name) \(.status)"'`.
When they are offline, either ask the user to bring them back with
`sudo systemctl start outpost-ci-runner@{1,2}` (it needs their sudo password),
or move CI to hosted runners with
`gh variable delete CI_RUNS_ON -R tumbleweedlabs/outpost`. A queued job keeps
the runner it was queued for, so after deleting the variable cancel the run
(`gh run cancel <run-id>`) and rerun it (`gh run rerun <run-id>`). Tell the
user the variable is deleted so they can restore it when the runners are back.
Don't wait on jobs that can't start.

## The queue's token

`advance-queue.yml` authenticates with the `QUEUE_TOKEN` repository secret: a
fine-grained PAT owned by the user with **Pull requests: write**, **Actions:
write**, **Contents: write** (branch updates push a merge commit) and
**Administration: read** (runner status) on this repository. It exists because events
created with a workflow's own `GITHUB_TOKEN` cannot start other workflows —
without it, dispatched CI would never run. Fine-grained PATs expire within a
year. When the queue fails with an auth error, ask the user to mint a
replacement (github.com → Settings → Developer settings → Fine-grained
tokens) and store it with
`gh secret set QUEUE_TOKEN -R tumbleweedlabs/outpost`.

## Recovering a backlog

`scripts/land-group` lands up to four reviewed tickets that piled up locally
as one merge group. It is for recovery only, not the normal path. Run it
without arguments for its commands. The full merge-group procedure, including
conflicts, ejection, bisect and pipelining, is in
`git show 3f08000:docs/agents/landing.md`. It needs an owner claim:

```sh
landing="$(git rev-parse --path-format=absolute --git-common-dir)/outpost-landing"
mkdir -p "$landing" && mkdir "$landing/active-owner"
echo "<human or thread identifier>" >"$landing/active-owner/identity"
```

If the claim already exists, coordinate with the owner it names. Release it
when the backlog is landed: remove the identity file and
`rmdir "$landing/active-owner"`.
