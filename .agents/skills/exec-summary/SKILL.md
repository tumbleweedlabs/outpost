---
name: exec-summary
description: "Turn a long response (such as a /design-council report, spec, or proposal) into a plain-language, single-file HTML decision page in /tmp with Yes/No choices, split pickers, per-item notes, and one-click clipboard copy."
disable-model-invocation: true
---

# Exec Summary

Rewrite a long, dense response into a calm, plain-language, single-file HTML decision page in `/tmp` so the user can review each point, make decisions, add notes, and copy their answers back into chat in one click.

## Core rules

1. **Read-only on the repository.** Never write output files inside the repo. Write only the generated single-file HTML to `/tmp` via `scripts/render.py`.
2. **Plain language first (`/wait-what` rules).** Every headline, summary, and trade-off must follow:
   - **Context first:** open with 1–3 short sentences saying what is being decided and what changes if the user approves.
   - **ASD-STE100 Simplified Technical English:** short, active-voice sentences (aim for under 20 words); one clear meaning per word; concrete everyday verbs; zero filler, hedging, or AI-slop.
   - **Ubiquitous language:** check `GLOSSARY.md` (follow `GLOSSARY-MAP.md` if the repo has more than one) and use the repo's exact domain terms consistently. Gloss any unavoidable technical term or acronym inline right beside it in plain words.
3. **Bias toward getting decisions made.** Break the source into concrete, self-contained decision cards. Keep background context in the top brief — never pad the list with fake Yes/No cards for pure FYI facts.
4. **Preserve source numbering.** When summarizing a numbered list (such as `/design-council`'s Agreed recommendations `#1..#N`), keep the exact same numbers so the pasted reply maps straight back without confusion.
5. **Do not act yet.** Generating the decision page is strictly for review. Wait until the user pastes their copied decisions back before editing files, creating issues, or running mutating commands.

## Steps

### 1. Pick the source material

- **Default (no arguments):** summarize the most recent substantive assistant message in this thread (for example, a `/design-council` report, spec draft, architecture proposal, or review summary).
- **Explicit target:** if the user names a file, GitHub issue/PR, or topic, read that source first.
- Check `GLOSSARY.md` (if present in the repo) so every domain term matches the project's vocabulary.

### 2. Distill into the decision JSON schema

Translate the source into a clean JSON object following this exact structure:

```json
{
  "title": "Short plain-English title of what is being decided",
  "source": "Design Council · Outpost",
  "context": [
    "1–2 sentences explaining what problem this solves and what happens overall if you approve.",
    "Optional second short sentence for key scope or constraints."
  ],
  "recommendations": [
    {
      "id": "rec-1",
      "number": 1,
      "title": "Short imperative title (what changes)",
      "summary": "1–3 short plain-English sentences explaining the change and why.",
      "impact": "Optional one-sentence practical effect or main trade-off.",
      "debate": [
        "Optional collapsible note on how Neon, Opus, and Astra debated and resolved this point."
      ]
    }
  ],
  "splits": [
    {
      "id": "split-1",
      "number": 1,
      "title": "Unresolved A-vs-B decision needing the user's call",
      "summary": "One plain sentence framing what is at stake.",
      "options": [
        {
          "id": "opt-a",
          "label": "Short option name",
          "supporters": "Neon · Opus",
          "detail": "What this option does in practice and what you give up."
        },
        {
          "id": "opt-b",
          "label": "Short option name",
          "supporters": "Astra",
          "detail": "What this option does in practice and what you give up."
        }
      ]
    }
  ],
  "questions": [
    {
      "id": "q-1",
      "number": 1,
      "question": "Short direct question for the user?",
      "context": "Optional one-sentence reason why this answer matters.",
      "defaultAssumption": "Optional assumption the team will use if confirmed."
    }
  ],
  "nextSteps": [
    {
      "id": "spec-to-tickets",
      "label": "Run /spec-to-tickets",
      "detail": "Turn approved items into a spec and tickets.",
      "instruction": "Proceed with the approved items by running /spec-to-tickets."
    },
    {
      "id": "update-docs",
      "label": "Update specs / ADRs / issues",
      "detail": "Record the decisions before coding.",
      "instruction": "Update the relevant specs, ADRs, or issues with the approved items."
    },
    {
      "id": "implement",
      "label": "Implement approved items now",
      "detail": "Start building what I approved.",
      "instruction": "Proceed with implementing the approved items."
    },
    {
      "id": "discuss-first",
      "label": "Discuss holds & notes first",
      "detail": "Do not edit files yet — talk through my notes.",
      "instruction": "Do not make changes yet. Address my notes and held items first."
    }
  ]
}
```

Mapping rules:
- **`/design-council` reports:**
  - `Recommended plan` → `context`
  - `Agreed recommendations` → `recommendations` (keep exact item numbers)
  - `Where the council differed & how it resolved` → fold each point into the matching recommendation's `debate` field (so it stays collapsed unless the user expands it). If a debate applies across the whole plan rather than one card, summarize it briefly in the most relevant card or in `context`.
  - `Unresolved splits` → `splits` (omit `splits` or leave `[]` when the council converged with no splits)
  - `Open questions / assumptions` → `questions` (omit or leave `[]` if none)
  - `Next step` → tailor `nextSteps` to the concrete next actions offered in the report (or omit to use the built-in defaults above).
- **Other long responses (specs, reviews, RFCs, plans):**
  - Extract each concrete proposal into `recommendations`.
  - Put genuine either-or forks into `splits` and missing user preferences into `questions`.
  - Omit `splits` or `questions` when empty — those sections stay hidden automatically.
- Inline code: you may wrap file names, slash commands, or identifiers in single backticks (`` `GLOSSARY.md` ``); the template renders them safely as `<code>` tags. Do not include raw HTML or Markdown bold/link syntax inside JSON strings.

### 3. Render and open the single-file HTML in `/tmp`

Pipe the JSON to the bundled renderer script with `--open`:

```bash
python3 .agents/skills/exec-summary/scripts/render.py --open <<'EOF'
{ ... }
EOF
```

The script validates the JSON, stamps out a self-contained single HTML file at `/tmp/exec-summary-<slug>-<YYYYMMDD-HHMMSS>.html`, opens it in the user's default browser, and prints the exact file path to stdout.

### 4. Hand off concisely in chat

Send a short 2–3 line message in chat:
- Link the generated `/tmp/...html` file so the user can reopen it any time.
- Mention the count of recommendations (and any splits or open questions) included.
- Remind the user to make their picks, click **Copy decisions for agent**, and paste the result back here.

### 5. Act when decisions come back

When the user pastes the copied Markdown back into chat:
- Treat **Yes — Proceed** items and chosen **Unresolved Splits** as approved.
- Hold off on every **No — Not ready yet** and **Undecided** item — address the user's notes or questions on them instead of silently implementing them.
- Honor all per-item notes, open-question answers, **Last call notes**, and the selected **Next step** instruction.
