# Triage Labels

The skills speak in terms of five canonical triage roles. This file maps those roles to the actual label strings used in this repo's issue tracker.

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from this table.

Edit the "Label in our tracker" column to match whatever vocabulary you actually use.

## Workflow labels

These are not triage roles. They mark where work stands on its way to `master` (see `docs/agents/landing.md`).

| Label               | Goes on | Meaning                                                                                                   |
| ------------------- | ------- | --------------------------------------------------------------------------------------------------------- |
| `on-spec-branch`    | Ticket  | The work is merged into its spec branch and waits for the spec PR. Tickets it blocks on that spec branch may start. It means nothing once the issue is closed. |
| `parked`            | PR      | The landing queue's CI pass failed twice. The owner fixes it and removes the label.                       |
| `needs-integration` | PR      | The PR conflicts with `master`. The queue clears the label once the conflict is gone.                     |
