---
name: design-council
description: "Convene a neutral, three-model design council (Neon, Opus, and Astra at high reasoning) to deliberate independently, cross-examine, agree on the best plan forward, and present actionable recommendations."
disable-model-invocation: true
---

# Design Council

Convene three fresh, independent models — **Neon**, **Opus**, and **Astra**, each at `high` reasoning — to deliberate on a topic, architecture decision, plan, spec, or issue, converge on the best path forward, and report back a numbered list of agreed recommendations for the user to approve before any work is done.

## Core rules

1. **Neutral facilitator, three fresh seats.** Your current thread acts strictly as a neutral moderator and synthesizer. Never fill a council seat yourself; always spawn fresh Neon, Opus, and Astra delegates via `delegate_task`.
2. **Keep session context out of the council's brief.** Never forward chat history, earlier back-and-forth, user hunches, or your own opinions to the council. Extract only a clean, neutral problem statement, hard requirements/constraints, and exact pointers to files, docs, or issues so every seat evaluates the problem honestly and without anchoring.
3. **Strictly read-only during deliberation.** Neither you nor any council member edits files, commits code, or creates/updates issues or PRs until the user explicitly approves what to act on. Report purely in chat — do not write deliberation files to the repo.
4. **No silent model swaps.** If any of the three providers or models is unavailable, disabled, or errors out, stop and ask the user whether to proceed with the remaining two, substitute another model, or cancel.
5. **Portable by default.** If the current repository defines project conventions or records (such as `AGENTS.md`, `GLOSSARY.md`, `docs/adr/`, or an issue tracker), point the council to them and follow them when writing reports or executing approved work. Never assume paths that do not exist in the repo.

## Steps

### 1. Resolve the three council models

Call `orchestrator_capabilities` once to find the newest model and exact high-reasoning option for each seat:

- **Neon** (`providerInstanceId: "antigravity"`): newest `gemini-*-neon` model (for example `gemini-4-neon`), with `thought_level: "high"`.
- **Opus** (`providerInstanceId: "claudeAgent"`): newest `claude-opus-*` model (for example `claude-opus-5-5`), with `effort: "high"`.
- **Astra** (`providerInstanceId: "codex"`): newest `gpt-*-astra` model (for example `gpt-6.2-astra`), with `reasoningEffort: "high"`.

Verify exact provider IDs, model IDs, and option keys from `orchestrator_capabilities` rather than assuming defaults. If any of the three seats cannot run (`canRunChildTask: false`, disabled provider, or missing model), stop immediately and ask the user how to proceed.

### 2. Build a clean, neutral brief

Gather only objective inputs needed to frame the problem accurately:
- The topic, proposal, plan, spec, file path(s), or issue/PR reference the user asked the council to deliberate on.
- Hard constraints or requirements explicitly stated by the user (clearly distinguished from open choices).
- Exact pointers to relevant repo files, docs, ADRs, glossary, or issues/PRs (if the input exists only in chat, distill its factual content neutrally without leading phrasing or preferences).

Write one **identical Neutral Brief** for all three delegates that:
- States the problem, scope, and hard constraints plainly and neutrally (zero session commentary, zero "we're leaning toward X").
- Instructs the delegate to inspect the real codebase, docs, and referenced issues/PRs directly as needed, **strictly read-only** (no edits, no mutating commands).
- Gives every seat the same balanced checklist of angles to weigh:
  1. User and product impact (day-to-day UX, clarity, ergonomics).
  2. Fit with the real codebase, existing conventions, and architecture.
  3. Failure modes, edge cases, and long-term maintenance cost.
  4. Whether a simpler approach delivers the same outcome with less complexity.
- Requests a concise, structured Round 1 response:
  - **Recommended approach** (concrete plan and key decisions)
  - **Rationale** (grounded in the actual code, docs, and constraints)
  - **Key trade-offs & risks** (what we give up and what could go wrong)
  - **Simpler alternative considered** (and why chosen or rejected)
  - **Open questions / assumptions** (anything needing user input)

### 3. Round 1 — Independent positions (parallel)

Launch all three delegates in parallel with `delegate_task`:
- `mode: "async"`
- `role: "design"`
- `isolation: "shared"`
- Explicit `target` (`providerInstanceId`, `model`, `options`) for Neon, Opus, and Astra at `high` reasoning
- The exact same Neutral Brief in `task`

End your turn to wait for their completion wakeups, then collect each delegate's output via `task_status` (and `t3_thread_read` if a summary was truncated). Keep track of each delegate's child `threadId`.

If a delegate fails or errors out mid-run, stop and ask the user how to proceed before continuing.

### 4. Round 2 — Blinded cross-examination & convergence (parallel)

Prevent model-reputation bias by assigning anonymized labels (**Member A**, **Member B**, **Member C**) to the three Round 1 positions. Keep the model-to-label mapping private during deliberation; reveal real model names only in the final report to the user.

Send a follow-up prompt to each delegate's **existing child thread** in parallel via `t3_thread_send` (so each keeps the codebase context it already gathered without re-reading from scratch). Tell each delegate its own label ("You are Member X") and include the other two members' full Round 1 positions.

Ask each member to respond concisely with:
1. **Ideas adopted** from the other two positions that improve the plan.
2. **Critiques** of weak assumptions, over-engineering, codebase mismatches, or blind spots in the other positions (citing concrete files, constraints, or failure modes).
3. **Concessions & defenses** — what it is changing its mind on and what it still stands behind.
4. **Updated recommended plan** — aiming for genuine agreement on the strongest path forward, not polite compromise.

Note that `t3_thread_send` on a finished child thread starts a new task and returns its `taskId`. Wait for all three Round 2 completions and read their responses.

### 5. Conditional Round 3 — Deadlock breaker (only if needed)

Review the three Round 2 responses:
- **Converged:** If all three agree on the core direction and concrete recommendations (ignoring minor phrasing differences), skip Round 3 and go straight to Step 6.
- **Unresolved forks or new Round 2 synthesis:** If meaningful disagreements remain, or if one member proposed a strong new synthesis in Round 2 that the others haven't vetted, run **one** focused Round 3 on the same child threads (`t3_thread_send`), still anonymized as Member A / B / C:
  - Summarize briefly what is already agreed.
  - Isolate **only** the unresolved fork(s) or new Round 2 proposal.
  - Ask each member for a brief final position on those specific points — explicitly noting that staying split is completely fine when a fork is a genuine product or value call rather than a technical error.

Wait for all three Round 3 completions. **Stop after Round 3.** Never force fake unanimity; surface any remaining split honestly to the user.

### 6. Report to the user

Synthesize the council's outcome into one concise, plain-language message in chat (following the repo's writing standards if `AGENTS.md` defines them — plain English, no AI slop, gloss technical terms inline):

1. **Recommended plan** — short plain-English summary of the agreed direction.
2. **Agreed recommendations** — a **numbered list** of concrete, actionable items so the user can approve all of them or pick specific numbers (for example, "implement 1, 2, and 4").
3. **Where the council differed & how it resolved** — brief recap of the notable debates, trade-offs, and concessions, now attributing **Neon**, **Opus**, and **Astra** by name.
4. **Unresolved splits** *(include only if the council remained split after Round 3)* — present each unresolved decision plainly with each model's position and practical trade-off so the user can make the call.
5. **Open questions / assumptions** *(include only if relevant)* — anything the council flagged that depends on user preference or missing context.
6. **Next step** — ask the user directly if they want the recommendations acted on (all of them or selected numbers), and in what form (for example: updating specs, ADRs, or issues; kicking off `/spec-to-tickets`; or implementing the changes). Finish by asking: *"Would you like me to run an exec summary?"* (so they can review the recommendations and any unresolved splits in `/exec-summary`).

### 7. Act only after user confirmation

Wait for the user's decision before making any edits or running mutating commands. Once the user confirms which recommendations to move ahead with, execute them following the repository's normal workflow rules (such as `AGENTS.md` rules for spec branches, worktrees, ADRs, issue tracking, tests, and critic reviews).
