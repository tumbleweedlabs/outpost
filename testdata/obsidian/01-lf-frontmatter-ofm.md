---
title: "Architecture Plan" # keep this inline YAML comment
status: active
owner: "alex"
aliases:
  - "Outpost Notes"
  - ADR-0012
tags:
  - architecture/notes
  - obsidian-interop # untouched YAML comment
updated: 2026-11-27
---

# Outpost Notes Round-Trip Plan

Untouched prose must _never_ rewrite *preserving* delimiters, **bold** emphasis, or ~~strikethrough~~.

- [ ] Keep dash bullets untouched
* [x] Keep asterisk bullets untouched
  * Nested asterisk item with ==highlighted text== and #inline/tag

> [!tip] Lossless Editing
> Raw bytes stay intact across Styled and Raw switches, including [[Daily/2026-11-27#Focus|Today]] and ![[attachments/diagram.png|520]].

%%Hidden Obsidian comment that must stay verbatim on disk%%

| Column A    | Column B   |
| ----------- | ---------- |
| Keep spaces | `code`     |

```yaml
# Fenced code block should remain verbatim
mode: styled
```
