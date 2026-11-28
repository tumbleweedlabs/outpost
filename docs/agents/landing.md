# Landing a ticket

## Verify and hand off

Develop in the ticket worktree. Run the closest Go package, real-HTTP test or
Chromium scenario while iterating. Before review, verify each affected layer.
For changes spanning layers, builds, CI or uncertain scope, run the full
[local preflight](../../README.md#local-verification). Resolve review findings,
recheck the affected behavior and commit. Keep this worktree available until merge.

For a batch, designate one human or agent thread as landing owner. For solo
work the implementer serves as owner. All worktrees of this checkout share the
following local directory. Separate clones or machines must hand off to the
same owner explicitly.

```sh
landing="$(git rev-parse --path-format=absolute --git-common-dir)/outpost-landing"
mkdir -p "$landing"
```

Before acknowledging work, the designated owner runs
`mkdir "$landing/active-owner"` and writes their human or thread identifier
to `$landing/active-owner/identity`. The directory claim is atomic across
worktrees. If it exists, read the identity and coordinate with that owner.
A newly created directory may briefly have no identity. Leave it in place.
If the claim appears abandoned, confirm the prior session has stopped and
arrange an explicit takeover.

Workers send the owner the issue, dependencies, worktree, branch, exact commit,
test commands/results, review disposition and existing PR if any. The owner
acknowledges by adding a row to `$landing/queue.md` with that evidence and the
ready time. Only the owner edits the list. Workers can start other tickets after
acknowledgment. Keep waiting candidates local and leave existing remote PRs idle.
Start the list with this header. Keep finished rows as the pilot record.

```markdown
| Ready (UTC) | Issue / depends on | Worktree / branch / reviewed SHA | Tests and review | State | Integrated SHA / PR | Extra runs / reason | Merged (UTC) / SHA |
|---|---|---|---|---|---|---|---|
```

## Admit one candidate

1. Keep the ownership directory across CI waits. On explicit takeover, confirm
   the previous owner has stopped, replace the identity and reconcile the
   recorded active candidate's local branch, remote PR head, checks and merge
   state before admitting another ticket.
2. Select the oldest ready row with all dependencies merged. Record it as
   active before touching the branch. In its clean worktree, verify the branch
   and recorded commit, fetch master and integrate it locally. Inspect migration
   numbers, generated contracts and behavioral conflicts. Recheck affected
   layers and record the integrated commit. Reuse prior results for an unchanged
   tree. The ticket has already had its one review.
3. Push the candidate and create or reuse its single-ticket PR. Record the
   PR and head, watch for the check event and merge when required checks pass
   on the current candidate and GitHub permits the merge. If master advances,
   refresh just this ticket. Record the merge time and SHA before admitting
   another row. At an agreed handoff transfer the identity. When the queue drains, remove
   the identity file and use `rmdir "$landing/active-owner"` to release the claim.
4. For a test failure, save the first failing assertion, logs and trace, mark
   the row returned and let the implementer reproduce and fix it locally. When
   readmitted, push the verified fix to the same PR for one fresh CI run. Resume with
   the next eligible row. For flaky tests, repeat the focused test against fresh
   state and check the observable event, row or response involved. For a hosted
   outage or billing block, mark the queue paused and hold all publication
   until service resumes. Preserve the active PR for resumption.

## Ten-ticket pilot

The protected master branch requires an up-to-date PR and passing go and
contract jobs. CI runs on the PR candidate. Merging it ends verification.
Record why each additional candidate or infrastructure retry was needed.
After ten merges, compare hosted run counts, runner-minutes and ready-to-merge
times with the preceding ten merges where data is available. Count superseded runs and historical
post-merge runs separately. Aim for a single hosted PR run on first-pass
clean tickets, zero refreshes of waiting tickets and green checks on every merge.
Publish the ten-ticket summary and per-ticket timing and run counts on the pilot
issue (#222) before archiving the local list. Keep local paths and diagnostics
in the checkout.
