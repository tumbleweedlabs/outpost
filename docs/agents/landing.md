# Landing tickets in merge groups

Workers verify, review and commit tickets locally, then hand them to one
landing owner. The owner lands up to four reviewed tickets at a time as a
**merge group**: one local preflight, one hosted CI run and one group PR.
`scripts/land-group` does the mechanical steps. The `Protect master` ruleset
(PR required, up-to-date `go` and `contract` checks) is unchanged. GitHub's
native merge queue is unavailable for this private repository, so the script
plays that role (#227).

The script prints what to run next. Exit status 2 means it stopped for an
owner decision: a conflict to resolve, checks still pending, or a failure to
bisect.

## Worker: verify and hand off

Develop in the ticket worktree. Run the closest Go package, real-HTTP test or
Chromium scenario while iterating. Before review, verify each affected layer.
For changes spanning layers, builds, CI or uncertain scope, run the full
[local preflight](../../README.md#local-verification). Settle the one ticket
review, recheck the affected behavior and commit. Workers never push ticket
branches or open PRs. Keep the worktree and branch until the ticket merges.

Send the landing owner the issue, its dependencies, the worktree, branch and
exact commit, the test commands and their results, the review disposition and
any existing PR. After the owner acknowledges, start another ticket.

## Owner: claim the role

All worktrees of this checkout share one landing directory. Separate clones or
machines hand off to the same owner explicitly.

```sh
landing="$(git rev-parse --path-format=absolute --git-common-dir)/outpost-landing"
mkdir -p "$landing" && mkdir "$landing/active-owner"
echo "<human or thread identifier>" >"$landing/active-owner/identity"
```

The `mkdir` claim is atomic across worktrees, and the script refuses to run
without it. If the directory exists, read the identity and coordinate with that
owner. A new claim may briefly have no identity; leave it in place. If a claim
looks abandoned, confirm the prior session has stopped and arrange an explicit
takeover: replace the identity, then reconcile each open group's branch, PR
head, checks and merge state with `scripts/land-group list` before assembling
another group. When the queue drains, remove the identity file and
`rmdir "$landing/active-owner"`.

Run the script from an up-to-date checkout of `master`.

## Acknowledge and list

```sh
scripts/land-group ack 180 --worktree <path> --depends 179 --parent 168 \
    --test "go test -race ./internal/app" passed \
    --test "make -j2 preflight" passed \
    --review "7 findings: 6 fixed, 1 declined (reason)"
```

Add `--pr <n>` when the ticket already has its own PR.

`ack` reads the branch and reviewed SHA from the worktree (or `--branch` and
`--sha`) and checks that they match. It refuses closed issues and umbrella
issues with sub-issues. It writes `$landing/tickets/<issue>.json` atomically
with the evidence and the ready time. Acknowledging a returned ticket again
replaces its record.

`scripts/land-group list` prints waiting tickets in ready order. A ticket is
**eligible** when each dependency is closed, sits in an open group (`after
land/<k>`), or is another eligible ticket that will merge before it in the same
group (`with #N`). The list also shows returned tickets and open groups with
their hosted run counts.

## Assemble

```sh
scripts/land-group assemble <group> [<issue>...]
```

Without issues, the script takes up to four eligible tickets in ready order,
each together with any waiting tickets it depends on.
It creates (or reuses) the worktree `<checkout>-land-<group>` on `land/<group>`
from `origin/master` and checks each branch head against its reviewed SHA. It
merges the tickets in dependency order with `git merge --no-ff`, message
`Land #N: <issue title>` and `Closes #N`.

Conflicts limited to `api/openapi.json`, `web/src/api/schema.d.ts` and
`internal/db/sqlcgen/**` are resolved by keeping one side and regenerating with
`make generate-openapi` and `go run github.com/sqlc-dev/sqlc/cmd/sqlc@v1.31.1
generate`. Any other conflict stops the script, names the files and leaves the
merge in the group worktree. Either resolve it there, commit, and run
`assemble <group> --continue`, or return the ticket with
`scripts/land-group eject <group> <issue> --reason "<why>"`, which rebuilds the
group without it. Tickets in the group that depend on an ejected ticket go back
to waiting.

A ticket keeps its one review through landing. Integration-only changes, such
as regenerated contracts or renumbered migrations, do not earn another review.
A returned ticket goes back to its implementer, who integrates `master`,
rechecks and hands it off again.

## Verify, publish and merge

```sh
scripts/land-group verify <group>    # make -j2 preflight in the group worktree
scripts/land-group publish <group>   # push land/<group> and open "Land #a, #b"
scripts/land-group merge <group>     # once go and contract pass on the head
```

`verify` saves a timestamped `$landing/groups/<group>.preflight-*.log` and
records the tree hash it verified. `publish` refuses a tree that differs from the verified one,
a branch behind `origin/master`, and commits other than ticket merges and
merges of `master`. The PR body has one section per ticket with the evidence
from its handoff, the local preflight result and a separate `Closes #N` line.
It never closes the `--parent` umbrella, which appears only as `Part of #N`.

CI runs once on the group candidate. Watch for the check event, then run
`merge`. It merges with `gh pr merge --merge --delete-branch`, never squash or
rebase, so each ticket's merge commit keeps its reviewed SHA reachable from
`master`. It confirms every ticket issue closed, records the merge SHA and time
on each ticket record and removes the group worktree. Then write one completion
report per landed ticket.

If a ticket already has its own PR, the group merge makes its reviewed SHA
reachable from `master` and GitHub marks that PR merged. `publish` links it
from the group PR body. Leave such PRs idle until then.

## Failures

```sh
scripts/land-group bisect <group> [--run <run-id>] [--log <file>]
```

For a failing local preflight or hosted check, `bisect` collects the failing
Go tests, Vitest specs and Chromium specs from the log, from the failed or
timed-out runs of the group PR's checks, or from the given run. `--plan` prints
them without running anything. It re-runs only those on the group head, then
on each prefix: the base plus ticket 1, plus tickets 1–2, and so on. A test
that a later ticket adds counts as passing on earlier prefixes. It ejects the
first ticket whose prefix fails, marks it returned with the first failing
assertion and the log path, and reassembles the group without it. If the base
fails too, no ticket is ejected. If only the head fails, the tickets clash with
the `master` that `refresh` merged; resolve that by hand. Verify and publish the group again. The new hosted run is recorded
with its reason.

When nothing reproduces locally:

- **No test failed** (a runner lost, a setup step failed): infrastructure. The
  script runs `gh run rerun --failed` once per candidate and records the extra
  run. A second infrastructure failure, a hosted outage or a billing block
  pauses the queue. Hold all publication until service resumes and keep open
  group PRs for resumption.
- **A test failed** but passes locally: flaky. Repeat the focused test against
  fresh state and check the observable event, row or response it waits on.
  Fix the test in its own ticket.

If the failure has no test to run, `bisect` runs the failing job's make target
(`ci-go`, `ci-contract`) instead.

## Pipelining

While group k waits for CI, build the next group on top of it:

```sh
scripts/land-group assemble <k+1> --base land/<k> [<issue>...]
scripts/land-group verify <k+1>
```

Tickets that depend on group k's tickets are eligible here. After k merges,
`scripts/land-group refresh <k+1>` merges `origin/master` into the group
branch. If the tree hash still equals the verified one, it reuses the preflight
result and publishes at once. Otherwise it verifies again, then publishes.
Use `refresh` the same way whenever `master` advances under a published group.
If group k is reassembled, group k+1 cannot publish until it is reassembled
too.

## #222 pilot results

Landing one ticket at a time (#222) brought hosted CI from up to 12 runs per
ticket to 8 runs for the six tickets it landed: four took one run during the
pilot, #222 had
one superseded run, and #178 needed a fixture repair. The median ready-to-merge
time was 51 minutes, and the queue moved 3–4 tickets an hour while up to six
reviewed tickets waited. Merge groups replaced the procedure before the tenth
merge. Per-ticket counts and times are on #222.
