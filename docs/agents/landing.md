# Landing a ticket

Each ticket lands as its own PR, merged by the session that implemented it
([ADR-0022](../adr/0022-each-ticket-lands-as-its-own-pr.md)). The
`Protect master` ruleset requires a PR whose branch is up to date with
`master` and passing `go` and `contract` checks. GitHub's native merge queue is
unavailable for this private repository.

## Start

Pick a ticket that is unblocked: every issue it is blocked by is closed by a
merged PR. Work on unblocked tickets in
parallel freely. A ticket with an open dependency waits; it never starts from
another ticket's branch.

## Verify and review

Develop in the ticket worktree. Run the closest Go package, real-HTTP test or
Chromium scenario while iterating. Before review, verify each affected layer.
For changes spanning layers, builds, CI or uncertain scope, run the full
[local preflight](../../README.md#local-verification). Settle the one ticket
review, recheck the affected behavior and commit.

## Publish and merge

1. Fetch `origin/master`. If it moved, update the branch first (below).
2. Push the branch and open the PR: `Closes #<issue>`, plus `Part of #<parent>`
   for a leaf of an umbrella spec.
3. Merge with a merge commit once `go` and `contract` pass on the current head.
   If `gh api repos/tumbleweedlabs/outpost --jq .allow_auto_merge` prints
   `true`, run `gh pr merge <n> -R tumbleweedlabs/outpost --auto --merge
   --delete-branch` right after opening the PR. Otherwise watch the PR and run
   `gh pr merge <n> -R tumbleweedlabs/outpost --merge --delete-branch` when it
   is green. Passing `-R` keeps `gh` from switching the ticket worktree to
   `master`, which is checked out elsewhere. A merge commit keeps the reviewed commit reachable from `master`;
   leave squash and rebase unused.
4. Confirm the merge and the issue closure, write the completion report, then
   remove the ticket worktree.

## Update the branch when `master` moves

GitHub blocks the merge while the branch is behind `master`, and auto-merge
waits. Merge `origin/master` into the branch, which leaves the reviewed commit
intact. Use `git -c rerere.enabled=false merge origin/master`: this host
enables rerere globally, and a stale recorded resolution can silently drop
work from either side.

- **Generated contracts** (`api/openapi.json`, `web/src/api/schema.d.ts`,
  `internal/db/sqlcgen/**`): take either side, then regenerate with
  `make generate-openapi` and
  `go run github.com/sqlc-dev/sqlc/cmd/sqlc@v1.31.1 generate`.
- **Migrations**: if `master` gained a migration with your number, renumber
  yours to the next free number. Update any `000NN_` literals in tests that
  refer to it, regenerate sqlc, and recheck the populated upgrade from the new
  predecessor.
- **Other conflicts**: resolve them so both sides keep their behavior.

Rerun the checks the update affects, push, and let CI run again. An update is
integration-only and keeps the ticket's one review.

## Checks that never start

Required CI runs on self-hosted runners on the development machine while the
`CI_RUNS_ON` repository variable is set
([ADR-0023](../adr/0023-required-ci-runs-on-a-self-hosted-runner.md)). If
`go` or `contract` stays queued, check the runners with
`gh api repos/tumbleweedlabs/outpost/actions/runners --jq '.runners[] | "\(.name) \(.status)"'`.
When they are offline, either ask the user to bring them back with
`sudo systemctl start outpost-ci-runner@{1,2}` (it needs their sudo password),
or move CI to hosted runners with
`gh variable delete CI_RUNS_ON -R tumbleweedlabs/outpost`. A queued job keeps
the runner it was queued for, so after deleting the variable cancel the run
(`gh run cancel <run-id>`) and rerun it (`gh run rerun <run-id>`). Tell the
user the variable is deleted so they can restore it when the runners are back.
Don't wait on jobs that can't start.

## Failed checks

- **A test failed**: reproduce it locally with the focused test. If it fails,
  fix it on the branch and push. If it passes locally, treat it as flaky:
  rerun the failed job once with `gh run rerun <run-id> --failed`, and file
  the test fix as its own ticket.
- **No test failed** (a lost runner, a failed setup step): rerun the failed
  job once. If it fails the same way again, or GitHub reports an outage or
  billing block, stop publishing and tell the user. Leave the PR open.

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
