---
status: accepted
---

# Migration numbers are assigned when a branch is updated

Migrations keep sequential goose numbers (`internal/db/migrations/000NN_<name>.sql`) so every install applies them in the same order. Parallel tickets each take the next free number on their base, so two of them often pick the same one. The filenames differ, so git merges both without a conflict, and the clash used to surface late as a hand-made integration commit ("Integrate Contact Groups with schema 29").

## Decision

- **A ticket's migration number is provisional until it lands.** A worker takes the next free number on its base. If `master` gains that number first, the worker runs `scripts/renumber-migrations origin/master` after merging `master` in. The script moves the branch's new migrations, in their order, to the numbers after `master`'s highest, and refuses if another file still names an old filename or a bare `000NN` number. It doesn't look for bare versions such as `pre-migration-v35`; the upgrade tests catch those.
- **Tests refer to migrations by name.** Upgrade tests build their older schema with `testutil.MigrationsBefore(t, "<name>")` and read the expected backup version from `testutil.MigrationVersionBefore`, so a renumber needs no test edits.
- **CI catches what git misses.** `TestMigrationNumbersUniqueAndContiguous` fails when two migrations share a number or a number is skipped. Under the landing queue ([ADR-0024](0024-a-landing-queue-runs-one-ci-pass-per-ticket.md)), a PR whose branch picked up a same-numbered migration from `master` fails that test and is parked; the worker renumbers and pushes.

## Considered options

- **Timestamp versions with goose's out-of-order mode.** Rejected: two installs that upgrade at different times could apply the same migrations in different orders, so a schema could depend on when an install happened to update. Sequential numbers give every install one order.
- **Renumbering by hand during integration.** Rejected: it is the slow, error-prone step this replaces, and it missed literal numbers in tests.
