# Landing work

A spec is built on a spec branch and lands on `master` as one PR
([ADR-0024](../adr/0024-specs-build-on-a-spec-branch-and-land-as-one-pr.md)).
Pushing to a spec branch runs no CI. The two required checks, `go` and
`contract`, run on the Mac in a Linux container: `make ci-local` tests the
pushed commit merged with `origin/master` and posts both checks on it
(`scripts/ci-local`). Nothing runs them on GitHub by itself, so every push to
a PR needs another `make ci-local`. The `Protect master` ruleset requires a
PR with those two checks, forbids force-pushes and deletion, and lets the repository admin role bypass it for
[docs pushed straight to `master`](#straight-to-master).

In the commands below, `<spec branch>` is the name on the spec issue's
`Branch:` line, such as `spec/168-v0.2.0-alpha`.

## Start

First look for stuck PRs to `master` and land those — they are closer to done
than anything you would start:

```sh
gh pr list -R tumbleweedlabs/outpost --base master \
  --json number,title,isDraft,mergeStateStatus,statusCheckRollup \
  --jq '.[] | "#\(.number) \(.title): draft=\(.isDraft) \(.mergeStateStatus) checks=\([.statusCheckRollup[] | .conclusion // .status] | unique | join(","))"'
```

A draft, or a PR whose checks are still running, belongs to the session that
opened it: leave it alone. A PR is stuck when a check failed
([Failed checks](#failed-checks)) or it is `DIRTY`, which means it conflicts
with `master` ([Resolve a conflict](#resolve-a-conflict)).
Two sessions pushing to one PR undo each other's checks, so when you can't
tell whether a session is still working on a stuck PR, ask the user before
you push to it.

**Find the spec branch.** A ticket's spec is its parent issue:

```sh
gh issue view <ticket> -R tumbleweedlabs/outpost --json parent --jq .parent.number
gh issue view <spec> -R tumbleweedlabs/outpost --json body --jq .body | grep -m1 '^Branch:'
```

A ticket with no parent goes onto the fixes branch: see [Fixes branch](#fixes-branch).

**Start a spec branch** when the spec has none yet, usually right after it is
split into tickets:

```sh
git fetch origin
git push origin origin/master:refs/heads/spec/<issue>-<slug>
```

Then put ``Branch: `spec/<issue>-<slug>` `` on the first line of the spec
issue's body.

**Pick an unblocked ticket.** A ticket is ready when every issue it is blocked
by is closed, or is open with the `on-spec-branch` label on the same spec
branch. List the open blockers and check each one's labels:

```sh
gh issue view <ticket> -R tumbleweedlabs/outpost --json blockedBy \
  --jq '.blockedBy.nodes[] | select(.state == "OPEN") | .number'
gh issue view <blocker> -R tumbleweedlabs/outpost --json labels --jq '[.labels[].name]'
```

Unblocked tickets that edit different files run in parallel. Tickets that edit
the same file run one after another, each cut once the one before it is on the
spec branch (`AGENTS.md`). A ticket with a blocker that is not on the spec
branch yet waits; it never starts from another ticket's branch.

**Bring the spec branch up to `master`** before a wave of tickets starts: see
[Merge `master` into the spec branch](#merge-master-into-the-spec-branch).

**Create the ticket worktree** from GitHub's copy of the spec branch:

```sh
git fetch origin
git worktree add <path> -b feat/<ticket>-<slug> origin/<spec branch>
```

## Verify and review a ticket

Develop in the ticket worktree. A ticket that changes the UI is developed in
the live checkout instead, so the user sees each save ([Live
checkout](#live-checkout)). While iterating, run the tests that cover your
change by name (`AGENTS.md`, "Checks match the size of the change"). Before review, verify each layer the ticket
touches. Then run `make check-new-tests BASE=origin/<spec branch>`, which
reruns the tests you added or changed until a flaky one shows itself, then
once more on a busy processor, which is what GitHub's small runners are like. Nothing
runs in CI until the spec PR, so a flake caught here costs minutes and one
caught there costs the whole spec another 25-minute pass.

Settle the one critic review (`AGENTS.md`; a UI-only ticket has none), recheck
the affected behavior and commit.

## Put a ticket on the spec branch

**Working alone**, in the ticket worktree:

```sh
git fetch origin
git -c rerere.enabled=false merge origin/<spec branch>
# if the merge brought anything in: renumber a colliding migration (below),
# regenerate contracts, and re-run the checks the merge affects
git push origin HEAD:<spec branch>
```

If the push is rejected, another ticket landed on the spec branch first: run
the same four steps again. The spec branch only moves forward, so never
force-push it.

**Under an orchestrator**, the worker requests and settles its own critic
review, commits on its ticket branch, merges `origin/<spec branch>` in as
above, and reports back without pushing. The orchestrator's brief to each
worker says so, because a subagent starts no delegate unless its task tells
it to. The
orchestrator merges the ticket branch into its checkout of the spec branch
with `git -c rerere.enabled=false merge --no-ff feat/<ticket>-<slug>`, pushes,
and checks the two copies match before it starts another worker:

```sh
git push origin <spec branch>
git fetch origin
test "$(git rev-parse <spec branch>)" = "$(git rev-parse origin/<spec branch>)"
```

New worktrees start from GitHub's copy, so a merge that was not pushed is
invisible to the next worker.

Either way, finish the ticket:

```sh
gh issue edit <ticket> -R tumbleweedlabs/outpost --add-label on-spec-branch
gh issue comment <ticket> -R tumbleweedlabs/outpost --body "On <spec branch> at <commit>."
```

The ticket stays open until the spec PR merges, and that merge closes it. Do
not close it by hand. [Bring the live checkout up to date](#live-checkout),
write the completion report, [clear the finished
worktrees](#clear-finished-worktrees) and settle the thread. None of this
waits for the user to review or approve the work. Their feedback comes later, as a new ticket or as a request
to rework this one. For a rework, remove the `on-spec-branch` label, build it
on a fresh `feat/<ticket>-<slug>` branch and put it on the spec branch the
same way. A rework earns no second critic review.

## Live checkout

The user's live Instance (`make dev`, installed as a login service) runs from
the checkout `~/outpost-live`, a git worktree of this repository. Whatever is
in that folder is what the user sees, as soon as it is saved.

Between tickets it sits on the spec branch's newest commit with no branch
checked out. After a ticket goes onto the spec branch, move it forward:

```sh
git -C ~/outpost-live fetch origin
# A branch checked out there means a ticket is being built in it. Leave it.
git -C ~/outpost-live symbolic-ref -q HEAD || \
  git -C ~/outpost-live switch --detach origin/<spec branch>
```

The login service runs a copy of the runner (`cmd/outpost-dev`) built when it
was installed. When the commits you just moved to change `cmd/outpost-dev`,
build it again and restart the service, then check the address answers:

```sh
make -C ~/outpost-live dev-install
curl --cacert ~/outpost-dev-data/.dev/tls/ca.crt "$(make -s -C ~/outpost-live dev-address)/readyz"
```

`dev-install` writes the service's settings from your shell, so run it with
no `OUTPOST_*` variables set unless the user asked for one. It keeps the data
and the certificate authority in `~/outpost-dev-data/.dev/tls`.

To build a UI ticket there, check that no branch is checked out and the tree
is clean, then start the ticket branch in place:

```sh
git -C ~/outpost-live fetch origin
git -C ~/outpost-live switch -c feat/<ticket>-<slug> origin/<spec branch>
```

Verify, review and put the ticket on the spec branch from that folder as from
any ticket worktree, then run the first block again. The next
[`scripts/clean-worktrees --apply`](#clear-finished-worktrees) deletes the
ticket branch. Never remove this worktree, and run your own tests on other ports and
data (`OUTPOST_DEV_PORT`, `OUTPOST_DEV_BACKEND_PORT`, `OUTPOST_DEV_DATA_DIR`),
so the user's Instance and its data in `~/outpost-dev-data` stay as they are.
If another ticket is already being built there, build yours in a ticket
worktree and say in the report that it shows up in the live Instance once it
is on the spec branch.

## Clear finished worktrees

Finished worktrees pile up, each with its own `web/node_modules`. One script
removes them and their local branches:

```sh
scripts/clean-worktrees           # lists what it would remove and what it keeps, with reasons
scripts/clean-worktrees --apply   # removes it
```

Run it from the main checkout. It never removes the worktree it runs from, so
run from a ticket worktree it leaves that one behind. It removes a worktree
only when all of these hold:

- it is clean, untracked files included, and holds no ignored files other
  than build output (a `data/` folder or an `export.out` keeps it);
- its commits are on `origin/master` or an `origin/spec/*` branch;
- its ticket, the issue number in `<type>/<issue>-<slug>`, is closed or
  labeled `on-spec-branch`.

A `spec/*` worktree goes once its commits are on `origin/master` and its spec
issue is closed. The main checkout, the live checkout, a locked worktree
(`git worktree lock <path>`) and the worktree you run it from always stay. It
also deletes finished local ticket branches that have no worktree, and it
never touches a branch on GitHub.

A branch that names no ticket, or names the spec (`fix/168-spec-review`), is
kept until you name it: `scripts/clean-worktrees --apply fix/168-spec-review`.
Naming a branch skips the ticket check only. It still has to be clean and
merged.

## Merge `master` into the spec branch

Do this before each wave of tickets and right before opening the spec PR, in
a worktree that has the spec branch checked out and matches `origin`:

```sh
git fetch origin
git rev-list --count HEAD..origin/master   # 0 means nothing to do
git -c rerere.enabled=false merge origin/master
scripts/renumber-migrations origin/master
```

Resolve conflicts as in [Resolve a conflict](#resolve-a-conflict), regenerate
contracts if the merge touched them, run the checks for what the merge
changed, and push. Tickets already in flight pick the merge up when they merge
the spec branch in before pushing.

## Open the spec PR

Open it when the user asks for it. Tickets finishing does not open it: the
user reviews the work in the live Instance first and may add tickets.

1. [Merge `master` into the spec branch](#merge-master-into-the-spec-branch).
   Then run the whole-spec `/code-review` against `origin/master`, unless it
   already ran and no ticket has gone onto the branch since. Fix its findings
   before the next step.
2. Run `make check-new-tests BASE=origin/master`, which stresses every test
   the branch added or changed, then commit and push the spec branch.
   `make ci-local` in step 4 is the full test run, in a Linux container
   with every core busy, on exactly what you pushed. If the spec touches sync, DAV server or mail code
   (`internal/providersync`, `internal/sync`, `internal/dav`,
   `internal/mail`), add the `interop` label when you open the PR so GitHub
   runs `make test-interop`, or run it here. `make check-new-tests` can
   report PASS for an `interop`-tagged test without running it, so
   `make test-interop` is the check for those tests.
3. Check `master` once more. `make ci-local` tests your branch merged with
   whatever `origin/master` is when it starts:

   ```sh
   git fetch origin
   git diff --stat HEAD...origin/master   # what master gained since your merge
   ```

   Nothing, or only docs, needs nothing. If `master` gained code, merge it in
   again as in step 1 and rerun the checks that merge affects. If another
   code PR to `master` is open, let it merge first when you can, then do the
   same: see [When two code PRs overlap](#when-two-code-prs-overlap).
4. Open the PR against `master` and run `make ci-local` in the spec
   worktree. Its body has one
   `Closes #<ticket>` line for each ticket on the branch (the open sub-issues
   labeled `on-spec-branch`), and `Closes #<spec>` when every ticket of the
   spec is on it. If the spec has tickets still to build, write
   `Part of #<spec>` instead. `make ci-local` posts `go` and `contract` as
   pending, runs every job in a Linux container (about 10 minutes; the
   first run on a new Go, Node or Playwright version also builds the
   container image), then posts each check green or red. Docker must be
   running: `colima start` (the VM has 10 cores and 24 GB). Run it by
   itself, with no other build or test going.
5. Arm auto-merge: `gh pr merge <n> -R tumbleweedlabs/outpost --auto --merge
   --delete-branch`. Passing `-R` keeps `gh` from switching the worktree to
   `master`, which is checked out elsewhere. A merge commit keeps the reviewed
   commits reachable from `master`; leave squash and rebase unused.
6. Read the summary `make ci-local` prints. The work behind each check runs
   as several jobs side by side: `go-vet`, `go-rest` and six `go-app` slices
   of `internal/app` behind `go`, and `contract-checks` and `e2e` (every
   Chromium scenario) behind `contract`. It prints the end of each failing
   job's log, and keeps every log in `~/.cache/outpost-ci-local/<commit>-<time>/`.
   When both are green, watch the PR until it merges (in T3 Code,
   `watch_pull_request`). Act when:
   - a check fails → see [Failed checks](#failed-checks);
   - GitHub reports a conflict with `master` → see
     [Resolve a conflict](#resolve-a-conflict).
7. Confirm the merge and that every issue the PR said it closes is closed,
   write the completion report, then
   [clear the finished worktrees](#clear-finished-worktrees), which now
   include the spec worktree.

A spec whose PR merged with tickets still to build gets its branch back the
same way it started: cut `spec/<issue>-<slug>` from `origin/master` again
under the same name.

## Fixes branch

A ticket with no parent spec (a bug, a flaky test, a small change that touches
code) goes onto the open fixes branch, `fixes/<version>` (for example
`fixes/v0.2`), never into a PR of its own unless the user asks for one. Find
it with `git ls-remote --heads origin 'fixes/*'`. When none is open, cut one
from `origin/master` and push it:

```sh
git fetch origin
git push origin origin/master:refs/heads/fixes/<version>
```

From there a fix follows the spec steps with the fixes branch in place of the
spec branch: build it in its own worktree on `feat/<issue>-<slug>` cut from
`origin/fixes/<version>`, verify it, run
`make check-new-tests BASE=origin/fixes/<version>`, settle the critic review,
push it onto the fixes branch, label the issue `on-spec-branch`, and
[move the live checkout](#live-checkout) to the fixes branch. The issue stays
open until the fixes PR merges.

When the user asks to land the fixes, open the PR as in
[Open the spec PR](#open-the-spec-pr), with `Closes #<issue>` for every issue
on the branch. Once it merges, the next fix cuts a new fixes branch.

## Straight to `master`

A change that touches no code, tests, workflows or build files — `AGENTS.md`,
`docs/`, `GLOSSARY.md`, `CHANGELOG.md`, `README.md` — needs no PR, CI run or
critic review. Commit it on a branch cut from `origin/master` and push with
`git push origin HEAD:master`. If the push is rejected because `master` moved,
fetch, merge `origin/master` and push again.

The push gets past the ruleset because the repository admin role may bypass
it, and agents push as the user; GitHub prints "Bypassed rule violations" and
accepts it. If GitHub rejects the push with "Repository rule violations",
that bypass is missing.
Stop and tell the user, who owns the repository settings. Leave the ruleset
alone and open no PR unless they ask for one.

## When two code PRs overlap

A PR merges on its last green run, even if `master` has moved since. The
ruleset does not ask for the branch to contain the newest `master`, and a
docs push to `master` never matters to an open PR.

The one case to watch is two code PRs open at once. Each is tested against a
`master` without the other, so both can pass and still break `master`
together. Two migrations that took the same number is the usual way. Nothing
tests `master` after a merge; that risk is accepted.

- **Yours is still open when the other merges**: merge `master` in, in the
  PR's worktree, with `git fetch origin` and
  `git -c rerere.enabled=false merge origin/master`.
  [Renumber a migration](#renumber-a-migration) if both added one, regenerate
  contracts if the merge touched them, recheck what the merge affects, and
  push, then run `make ci-local` again. Auto-merge stays armed.
  The update earns no new critic review.
- **Both have already merged**: run the checks on `master` once with
  `make ci-local COMMIT=origin/master`, and fix a failure on the fixes
  branch.

## Resolve a conflict

GitHub will not merge a PR that conflicts with `master`, and `make ci-local`
stops on a commit that doesn't merge cleanly with `origin/master`. GitHub
reports the conflict as `DIRTY`:

```sh
gh pr view <n> -R tumbleweedlabs/outpost --json mergeStateStatus --jq .mergeStateStatus
```

Merge by hand with `git -c rerere.enabled=false merge <branch>`: this host
enables rerere globally, and a stale recorded resolution can silently drop
work from either side. That goes for every merge into or out of a spec branch
or a PR branch.

- **Generated contracts** (`api/openapi.json`, `web/src/api/schema.d.ts`,
  `internal/db/sqlcgen/**`): take either side, then regenerate with
  `make generate-openapi` and
  `go run github.com/sqlc-dev/sqlc/cmd/sqlc@v1.31.1 generate`.
- **Migrations**: see [Renumber a migration](#renumber-a-migration).
- **Other conflicts**: resolve them so both sides keep their behavior.

Recheck the affected behavior and push. An integration fix earns no new critic
review.

## Renumber a migration

Migration numbers are provisional until the work lands on `master`
([ADR-0025](../adr/0025-migration-numbers-are-assigned-when-a-branch-is-updated.md)).
Two branches that each add migration `000NN` merge without a git conflict, so
the clash shows up as a failed `TestMigrationNumbersUniqueAndContiguous`.
Renumber after every merge that brings in someone else's migrations. Here
`<base>` is the branch you just merged in: `origin/<spec branch>` in a ticket
worktree, `origin/master` on a spec or fixes branch.

1. `git fetch origin` and `git -c rerere.enabled=false merge <base>`.
2. `scripts/renumber-migrations <base>`. It renames the branch's new
   migrations to the numbers after the base's highest, keeping their order,
   and does nothing when nothing collides. If it stops because a file names an
   old filename or a bare `000NN` number, switch that reference to the migration's
   name (`testutil.MigrationsBefore(t, "<name>")`) and rerun.
3. Regenerate sqlc: `go run github.com/sqlc-dev/sqlc/cmd/sqlc@v1.31.1 generate`.
4. Rerun `go test ./internal/db/` and the populated-upgrade tests for the
   renamed migrations, then commit and push.

## Failed checks

A red check blocks the merge and auto-merge stays armed, so the PR lands by
itself once the checks are green.

- **`TestMigrationNumbersUniqueAndContiguous` failed**: `master` took one of
  your migration numbers first → [Renumber a migration](#renumber-a-migration).
- **A test failed**: reproduce it with the focused test. If it fails, fix it
  on the PR branch, push and run `make ci-local` again. If it passes, run
  `make ci-local` once more. A test that passes on that run is flaky: open a
  `Flaky test: <package>.<Test>` issue labeled `bug` and `needs-triage` with
  the failing output from the job's log, or comment on the one that exists.
  If it fails again, treat it as a real failure. A test that fails only in
  the container usually depends on Linux: run it there with
  `docker run --rm -it <image> bash`, using the image name `make ci-local`
  printed when it built it.
- **No test failed** (Docker stopped, a failed setup step, the image would
  not build): fix that and run `make ci-local` again. A run that stops early
  posts both checks as `error`.
- **The Mac can't run it** (away from it, Docker broken): merge
  `origin/master` into the branch and push, because a run started by hand
  tests the branch as it is. Then start the same jobs on GitHub's runners
  with `gh workflow run ci.yml -R tumbleweedlabs/outpost --ref <branch>`.
  Its last job posts `go` and `contract` as statuses on the branch's head
  commit. GitHub bills every minute of it, about 100 runner-minutes a run,
  so ask the user first.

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
