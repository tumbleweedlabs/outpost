---
status: accepted
---

# Migration numbers are assigned when a branch is updated

Migrations keep sequential goose numbers (`internal/db/migrations/000NN_<name>.sql`) so every install applies them in the same order. Parallel tickets each take the next free number on their base, so two of them often pick the same one, and a spec branch can pick a number `master` takes first. The filenames differ, so git merges both without a conflict, and the clash used to surface late as a hand-made integration commit ("Integrate Contact Groups with schema 29").

## Decision

- **A migration's number is provisional until it lands on `master`.** A worker takes the next free number on its base. Whenever a branch merges in the branch it was cut from (a ticket branch merging its spec branch, a spec branch or one-off ticket merging `master`), the worker runs `scripts/renumber-migrations <that branch>`. The script moves the branch's new migrations, in their order, to the numbers after the merged branch's highest, and refuses if another file still names an old filename or a bare `000NN` number. It doesn't look for bare versions such as `pre-migration-v35`; the upgrade tests catch those.
- **Tests refer to migrations by name.** Upgrade tests build their older schema with `testutil.MigrationsBefore(t, "<name>")` and read the expected backup version from `testutil.MigrationVersionBefore`, so a renumber needs no test edits.
- **CI catches what git misses.** `TestMigrationNumbersUniqueAndContiguous` fails when two migrations share a number or a number is skipped. It runs in the local checks and again in the landing queue's CI pass ([ADR-0024](0024-specs-land-as-one-pr-through-the-landing-queue.md)), where a PR whose branch picked up a same-numbered migration from `master` fails it and is parked; the worker renumbers and pushes.

## Considered options

- **Timestamp versions with goose's out-of-order mode.** Rejected: two installs that upgrade at different times could apply the same migrations in different orders, so a schema could depend on when an install happened to update. Sequential numbers give every install one order.
- **Renumbering by hand during integration.** Rejected: it is the slow, error-prone step this replaces, and it missed literal numbers in tests.
