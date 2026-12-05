---
name: spec-to-tickets
description: "Run /to-spec and /to-tickets with a cross-provider critic review and user alignment gate after each stage, then hand off a copy-ready /implement-spec command."
disable-model-invocation: true
---

# Spec to Tickets

Take the current conversation (or a referenced feedback/notes file) from raw decisions to a reviewed GitHub spec, reviewed vertical-slice tickets on a spec branch, and a copy-ready `/implement-spec` command.

Use the project's single sources of truth rather than guessing:
- Spec drafting: `~/.agents/skills/to-spec/SKILL.md`
- Ticket slicing: `~/.agents/skills/to-tickets/SKILL.md`
- Critic pairing, questioning style, and spec-branch rules: `AGENTS.md`
- Issue tracker and spec-branch commands: `docs/agents/issue-tracker.md` and `docs/agents/landing.md`
- Domain vocabulary and architecture: `GLOSSARY.md` and `docs/adr/`

## Cross-provider critic rule

Both review gates below use one fresh read-only critic from a **different provider** than your own, at `high` reasoning effort:
1. Call `orchestrator_capabilities` once per thread to find the newest model matching the **Critic review** table in `AGENTS.md`.
2. Start a fresh delegate with `delegate_task` (provider, model, and reasoning effort set explicitly). The critic reads the codebase and reports findings only; it edits nothing.
3. If the critic model is unavailable, tell the user and ask how they want to proceed instead of silently swapping models.

## Steps

### 1. Draft the spec (`/to-spec`)

Read and follow `~/.agents/skills/to-spec/SKILL.md` using the current conversation and any file or reference the user passed. Explore the codebase, align with `GLOSSARY.md` and relevant ADRs, sketch the testing seams, and produce the complete spec draft.

Hold GitHub publication until Step 2 reaches user alignment.

**Done when:** The full spec draft and proposed testing seams exist and every item in the user's input is accounted for.

### 2. Critic review of the spec and user alignment

Immediately dispatch a fresh cross-provider critic with the spec draft, testing seams, and input source. Ask the critic to check against the real codebase, `GLOSSARY.md`, ADRs, and `AGENTS.md` rules for:
- wrong, redundant, or missing testing seams (including workspace isolation, Admin privacy, interop, and e2e file placement);
- gaps, contradictions, or hidden scope against the input requirements;
- stale assumptions about current code or ADRs that need rewriting first.

Present the critic's findings in plain language (`AGENTS.md`, "Writing to the user" and "Asking questions"), stating which findings you adopt and which you decline with concrete reasons. Surface any open product decisions for the user to settle.

Iterate until the user explicitly confirms alignment on the spec. Once aligned:
- Publish the spec issue to GitHub (`docs/agents/issue-tracker.md`).
- If ADR rewrites are required before tickets start, flag them clearly (and apply them per `AGENTS.md` if the user agrees).

**Done when:** The user has explicitly approved the revised spec and the spec issue is live on GitHub.

### 3. Draft the ticket breakdown (`/to-tickets`)

Read and follow `~/.agents/skills/to-tickets/SKILL.md` against the published spec issue. Lay out the numbered tracer-bullet vertical slices, each showing:
- **Title**, **Blocked by**, and **What it delivers**;
- **Files / modules touched** (confirming parallel tickets edit disjoint files per `AGENTS.md`);
- **Review tier** (`UI-only` vs. `Critic review` per `AGENTS.md`) and whether it builds in `~/outpost-live` or needs `make test-interop`.

Hold GitHub ticket publication until Step 4 reaches user alignment.

**Done when:** Every user story and implementation decision in the spec maps to at least one drafted ticket, with explicit blocking edges and parallel file boundaries.

### 4. Critic review of the tickets and user alignment

Immediately dispatch a fresh cross-provider critic with the published spec issue number, the drafted ticket breakdown, and the repo path. Ask the critic to check against the real codebase and `AGENTS.md` for:
- coverage gaps or ambiguities against the spec's user stories and acceptance criteria;
- parallel file-collision risks (tickets marked parallel that will touch the same files);
- oversized slices that will not fit cleanly in one fresh context window;
- missing or spurious blocking edges, wrong `UI-only` vs. `Critic review` tags, or broken existing tests not accounted for.

Present the critic's findings and your revised breakdown to the user in plain language and iterate until the user explicitly confirms alignment.

Once aligned:
1. Cut and push `spec/<spec-issue>-<slug>` from `origin/master` and add ``Branch: `spec/<spec-issue>-<slug>` `` as line 1 of the spec issue body (`docs/agents/landing.md`).
2. Publish every ticket in dependency order (blockers first) as sub-issues of the spec (`--parent <spec-issue>`) with native `--blocked-by` edges and the `ready-for-agent` label (`docs/agents/issue-tracker.md`).
3. Remove `ready-for-agent` from the parent spec issue (`AGENTS.md`).
4. Link the spec and created tickets to the thread when issue-linking tools are available.

**Done when:** The spec branch is pushed with its `Branch:` line set on the spec issue, every approved ticket is published with native parent and blocking links, and the parent spec no longer carries `ready-for-agent`.

### 5. Notify the user with a copy-ready handoff

Summarize in plain language:
- the spec issue link and spec branch name;
- total tickets published and the Wave 1 unblocked tickets ready to start immediately;
- any declined critic findings (with one-line reasons) for final visibility.

End your message with a standalone fenced code block containing **only** the `/implement-spec` command so the user can copy it in one click:

```text
/implement-spec #<spec-issue> <short-subject>
```

**Done when:** The user has the summary and the standalone one-click copyable `/implement-spec` command.
