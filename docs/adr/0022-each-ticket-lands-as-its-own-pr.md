---
status: accepted
---

# Each ticket lands as its own PR on fast local CI

Hosted CI was slow (about 17 minutes for the race-enabled Go job) and counted against Actions minutes. To spend fewer runs, we kept reviewed tickets local and handed them to a single landing owner, first one at a time (#222) and then as scripted merge groups (#227, #228). That integrated work late. Tickets built in parallel against an old `master`, including tickets that depended on each other, drifted apart. Landing them took trial merges, hand-resolved conflicts, a homemade merge queue and bisect, and git's stored conflict resolutions twice silently dropped verified work. The cost we were avoiding was slow CI, so we fix CI and go back to the ordinary flow: each ticket is pushed, checked and merged by its own session as soon as it is ready.

## Decision

- **CI becomes fast and local.** Once #229 lands, the required `go` and `contract` jobs run on self-hosted runners on the development machine, with GitHub-hosted runners as the fallback. A CI run is then cheap, so we no longer ration it. Until then, the per-ticket flow below runs on hosted CI, and we accept one slow hosted run per ticket.
- **A ticket starts only when it is unblocked.** Every ticket it depends on must already be merged into `master`. Any number of unblocked tickets may be worked on in parallel. Never start a ticket on another ticket's unmerged branch, and never stack tickets.
- **Each ticket ships as its own PR, end to end, from its own session.** After local verification and its one review, the worker pushes the branch, opens a single-ticket PR (`Closes #N`, plus `Part of #parent` where it applies), and merges it with a merge commit once the required checks pass. The worker turns on auto-merge where the repository allows it.
- **The branch must be up to date with `master` before merging.** The `Protect master` ruleset is unchanged. When another ticket merges first, the worker updates its branch, fixes any conflict, renumbers its migration if one collides, and lets CI run again. That is how parallel tickets catch clashes that each passes on its own, such as two tickets adding the same migration number.
- **There is no landing owner, landing queue or merge group.** `scripts/land-group` stays only for recovering a backlog of reviewed tickets that piled up locally. It is not the normal path.

## Considered options

- **Keep merge groups and add self-hosted CI.** Rejected: the batching saved CI runs, and those are now cheap. It also kept the late integration, the single owner and the extra tooling to maintain.
- **Count the local preflight as the required checks**, posting `go` and `contract` statuses from the landing machine. Rejected for now: once self-hosted CI takes minutes, it saves little, and it needs the ruleset to trust statuses from any source.
- **Drop the up-to-date requirement and run CI on `master` after each merge**, reverting when it fails. Rejected: parallel tickets in this repository often collide on migration numbers and generated contracts, and up-to-date checks catch that before it reaches `master`.
- **A paid merge queue** (GitHub's merge queue is not available for this private repository). Not needed at our merge volume.

## Consequences

- `AGENTS.md` and `docs/agents/landing.md` go back to describing one PR per ticket, merged by its implementer. The landing-owner, queue and merge-group sections are removed.
- The per-ticket flow starts when this merges. #229 is the next ticket, because it removes most of the wait. #231 (migration numbering at landing) becomes renumbering when the branch is updated. #232 and #233 still matter, because they cut conflicts between parallel tickets. #238 and #242 matter only if `land-group` is used for a backlog again.
- `master` advances more often, in smaller steps, and a worker may update its branch more than once before merging.
