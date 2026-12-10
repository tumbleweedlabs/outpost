---
status: accepted
---

# Notes Editor UX and Obsidian-Compatible Markdown Round-Tripping

Outpost Notes will use **CodeMirror 6** (`@codemirror/view`, `@codemirror/state`, `@codemirror/lang-markdown`, `@codemirror/lang-yaml` `yamlFrontmatter`, `@lezer/markdown` `GFM` + custom Obsidian Flavored Markdown extensions, MIT) in a **single-buffer Styled (Live Preview) ↔ Raw Markdown Source `Compartment` architecture** that delivers a calm, document-first notes-app experience while guaranteeing **100% byte-for-byte lossless plain-Markdown round-tripping** with zero churn on untouched lines. Each **User** can switch Notes' own sidebar layout between a **Compact** single folder-and-note tree and a **Comfortable** Apple Notes–style Folders rail plus note preview cards, without altering [ADR-0008](0008-web-ui-shell-navigation-and-design-system.md)'s single tuned density across the other pillars.

## Summary of Architecture

- **Core editor engine & lossless plain-Markdown guarantees**:
  - **CodeMirror 6 single-text-buffer model**: Edits the raw UTF-8 Markdown document directly rather than parsing into and re-serializing a normalized rich-text AST. Untouched lines remain byte-identical on save — preserving original line endings (`LF`/`CRLF`), YAML frontmatter key order, inline `#` comments, quoting style, mixed list markers (`*` vs. `-`), mixed emphasis delimiters (`_italic_` vs. `*italic*`), table alignment, and arbitrary Obsidian Flavored Markdown (OFM) constructs without introducing noisy Git/Syncthing/Obsidian diffs.
  - **Language parser stack**: `@codemirror/lang-yaml` `yamlFrontmatter` wrapping `@codemirror/lang-markdown` (`markdownLanguage`, `GFM`, lazy-loaded `@codemirror/language-data` fenced code highlighting) plus custom `@lezer/markdown` extensions for OFM syntax (`[[wikilinks]]`, `![[embeds]]`, `> [!callouts]`, `==highlights==`, `%%comments%%`, `#tags`).
  - **Instant single-buffer mode switching (`Compartment`)**: A single quiet **`Markdown` / `Styled`** toggle (`Cmd/Ctrl+E`) reconfigures the Live Preview `Compartment` in place on the same `EditorView` — switching cleanly between document-first Live Preview and monospace Raw Markdown Source (with line numbers and syntax highlighting) while preserving cursor position, selection, scroll position, and full undo/redo history.
- **Calm, Notes-app-first writing UX (validated via [prototype/notes-editor](https://github.com/tumbleweedlabs/outpost/tree/prototype/notes-editor))**:
  - **Document-first Live Preview (not a code editor)**:
    - Headings render as clean editorial prose (`Inter`) with no monospace gutter markers (`H1`/`H2` badges rejected); leading `#` markers reveal only when the cursor touches the marker itself.
    - Inline formatting (`**bold**`, `*italic*`, `_italic_`, `~~strike~~`, `==highlight==`, `` `code` ``, `[[wikilinks]]`) reveals raw syntax strictly on the token the cursor touches — never dumping raw syntax across untouched prose.
    - **Tables** render as styled HTML tables (`StateField` block widget) when idle; clicking a table drops the cursor into the Markdown rows for lossless editing.
    - **Embedded Drive images** (`![[image.png|width]]` and `![alt](./relative/path)`) render cleanly inline without showing raw embed syntax above the image when idle; clicking the image reveals the embed line for path/width edits.
    - **Interactive GFM checkboxes** dispatch a surgical 1-character `[ ]` ↔ `[x]` CodeMirror transaction so toggling tasks leaves every other byte untouched and integrates natively with Undo.
    - **Obsidian Callouts** (`> [!tip]`, `> [!warning]`, `> [!info]`, `> [!note]`, `> [!danger]`) render as subtle accent-bordered cards; **hidden `%%comments%%`** collapse to a quiet minimal indicator in Live Preview while remaining verbatim on disk and visible in Raw Markdown mode.
  - **Low-friction formatting without a permanent ribbon**:
    - No Word-style permanent formatting toolbar and no side-by-side split-pane editor (rejected in prototyping as overly busy and IDE-like).
    - Instead, Live Preview provides a **floating formatting pill** on text selection (Bold, Italic, Strikethrough, Highlight, Inline Code, `[[Wikilink]]`), a compact formatting bar (including a lazy-loaded shared emoji picker button backed by MIT-licensed `emojibase-data`), a **`/` slash-insert menu** on empty lines (Headings, Checklist, Callouts, Code Block, Embed Drive Image, Table, Divider), live **`[[` / `![[` autocomplete** across all registered **`Note Folder`s** and Drive image attachments, and inline **`:shortcode:` emoji completion** (disabled inside YAML frontmatter, fenced code blocks, and inline code). Both the emoji picker and `:shortcode:` completion insert plain UTF-8 emoji characters directly into the Markdown buffer so 100% lossless round-tripping is completely unaffected.
  - **YAML Frontmatter & Properties**:
    - Raw `--- ... ---` frontmatter lines stay visually tucked away in Live Preview behind soft tag chips and a quiet collapsible **`Properties (N)`** disclosure panel, with a one-click **`Edit raw YAML`** escape hatch.
    - Edits made through the structured Properties UI apply **line-surgical YAML patches** (modifying only the targeted key/list lines) so inline YAML `# comments`, key ordering, and quoting on untouched properties remain intact.
  - **Quiet chrome, optional Outline/Backlinks & theme integration**:
    - Background **auto-save** runs silently (no manual Save button or technical `version_token` badges in normal writing flow; a whisper `"Saving…"` / `"Saved"` indicator appears only during writes).
    - A collapsible **Outline & Backlinks** side panel stays closed by default so the centered prose column breathes cleanly.
    - All CodeMirror 6 Live Preview styles, syntax highlighting, callouts, and tables consume [ADR-0008](0008-web-ui-shell-navigation-and-design-system.md)'s semantic CSS custom properties (`Inter` for prose, `JetBrains Mono` for code blocks and Raw Source mode) so every Light/Dark theme and shell layering style works seamlessly with zero JS re-renders.
- **Notes-only Compact vs. Comfortable layout toggle**:
  - Within Notes, each **`User`** can toggle their preferred navigation layout (persisted in per-`User` preferences):
    - **Compact** (*C1 — Quiet Prose*): Single collapsible **`Note Folder`** tree showing note titles without `.md` extensions — ideal for deep folder hierarchies or tiled half-screen windows.
    - **Comfortable** (*C2 — Apple Notes Sheet*): Dedicated **`Note Folder`** rail alongside a note-list column with clean preview cards (title, plain-text snippet, folder label, and timestamp).
  - This toggle is scoped specifically to Notes' navigation layout so [ADR-0008](0008-web-ui-shell-navigation-and-design-system.md)'s single tuned density remains unchanged across Email, Drive, Calendar, and Contacts in MVP.
- **Storage Backend sync, `SSE` external edits & `409 Conflict` UX**:
  - Integrates directly with [ADR-0006](0006-drive-notes-storage-backend-and-indexing.md): reads load an opaque `version_token`, and debounced auto-saves send `If-Match: <version_token>`.
  - When an external edit (e.g., from Obsidian Desktop or Syncthing) arrives over per-`User` **`SSE`** while the local buffer has no unsaved changes, the editor refreshes cleanly in place (clamping cursor/scroll safely) with a subtle non-intrusive toast.
  - When a save collides with a newer storage version (**`409 Conflict`**), auto-save pauses immediately and displays an inline conflict banner with a collapsible diff preview and the three ADR-0006 resolution actions: **Reload latest**, **Save as Conflict Copy** (`Note (conflict YYYY-MM-DD HH-MM).md`), or **Overwrite**.
- **Read-only public `Share Link` rendering**:
  - Public `/s/<token>` views of shared `.md` Notes ([ADR-0009](0009-share-links-security-permissions-and-lifecycle.md), [ADR-0011](0011-drive-native-file-preview-pipeline.md)) render through a lightweight sanitized HTML Markdown/OFM viewer sharing the same CSS typography tokens rather than loading the interactive CodeMirror 6 editor bundle, strictly enforcing ADR-0009's single-file boundary (never auto-exposing unshared external Drive embeds).

## Considered Options

- **AST-based WYSIWYG editors (TipTap/ProseMirror, Milkdown, Lexical, BlockNote)**: Deliver native rich-text editing out of the box, but parse Markdown into a normalized schema and re-serialize the full document on save — stripping YAML comments, normalizing `*` bullets and `_italic_` delimiters, dropping or mangling OFM constructs (`%%comments%%`, `==highlights==`, `![[embeds|width]]`), and requiring a separate raw source editor with separate undo/cursor state (detailed in [issue #4 research](https://github.com/tumbleweedlabs/outpost/blob/research/obsidian-markdown-editors/docs/research/obsidian-markdown-editors.md)).
- **Dual side-by-side Split Pane + permanent formatting toolbar + always-visible inspector (Prototype Variant B)**: Validated and explicitly rejected during prototyping as too cluttered and IDE-like for a calm daily Notes app.
- **IDE-style Live Preview chrome (monospace `H1`/`H2` gutter badges, raw pipe tables, visible `version_token`/Save controls, open diff drawer)**: Tested in initial prototype Variants A/C and refined away after confirming it made Notes feel like a code editor rather than a clean writing app.
- **Global per-`User` Compact / Comfortable density setting across all 5 pillars**: Considered instead of a Notes-only layout toggle, but deferred to preserve [ADR-0008](0008-web-ui-shell-navigation-and-design-system.md)'s single-density MVP scope and avoid multiplying layout QA across Email, Drive, Calendar, and Contacts.

## Consequences

- **Custom Live Preview decoration & widget maintenance**: Outpost owns a focused set of CodeMirror 6 `ViewPlugin` (inline/line markers) and `StateField` (HTML tables, Drive image embeds) extensions plus a line-surgical YAML frontmatter patcher, rather than inheriting off-the-shelf rich-text block widgets.
- **Unblocks Drive & Notes UI boundaries**: [Design Drive and Notes web UI MVP feature boundaries](https://github.com/tumbleweedlabs/outpost/issues/21) can now lock exact MVP Note actions (folder management, note renaming/moving, attachment save folder conventions, wikilink/backlink/tag scope, and Drive `.md` open-in-Notes handoff) on top of this editor architecture and the validated Compact vs. Comfortable Notes sidebar layouts.
- **Code-splitting & bundle discipline**: Per [ADR-0008](0008-web-ui-shell-navigation-and-design-system.md), CodeMirror 6, `@codemirror/language-data` language grammars, and the shared MIT-licensed `emojibase-data` emoji dataset stay strictly lazy-loaded via dynamic `import()` (under Notes/Drive code-preview routes and on first emoji picker open or `:shortcode:` trigger) so the core SPA shell, `/mail`, and public `Share Link` pages remain fast.
- **Primary source preserved**: The interactive Vite + React + CodeMirror 6 prototype (including the round-trip diff inspector, AST-churn comparison, and SSE/409 conflict simulator) is archived on the throwaway branch [`prototype/notes-editor`](https://github.com/tumbleweedlabs/outpost/tree/prototype/notes-editor) and intentionally excluded from `master`.
