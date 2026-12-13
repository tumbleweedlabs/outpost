# App-Wide Exploratory Playwright Audit & Report-Only CSP Log

**Issue:** [#826](https://github.com/tumbleweedlabs/outpost/issues/826) (parent map [#824](https://github.com/tumbleweedlabs/outpost/issues/824))
**Scope:** All 9 Outpost apps (**Email**, **Calendar**, **Contacts**, **Tasks**, **Drive**, **Notes**, **Workbench**, **User settings**, **Admin settings**) audited in Chromium against isolated throwaway test instances via `web/e2e/instance.ts` (`make build` binaries, `outpost-fakemail`, and seeded local data). Theme contrast checks were excluded as out of scope.

---

## Executive Summary

Across all 9 apps and 6 active audit categories, the exploratory Playwright run found **16 concrete UI defects** (**15 `Fix in spec`**, **1 `Log in PR — backend/redesign`**), **0 outside network requests**, and **0 Report-Only CSP console violations** (verified on both HTTP and HTTPS).

- **Keyboard focus (4 findings):** Clicking a link inside an HTML email's sandboxed `srcdoc` iframe traps keyboard focus on the `<iframe>` so `#`/`e`/`j`/`k` stop working; pressing `Escape` inside CodeMirror editors (Notes Styled/Raw/Scratchpad, Drive Markdown, Workbench Scratchpad) does not leave the editor; and dismissing Tasks quick-add (`c` → `Escape`) drops focus to `document.body`.
- **Frame bounds & double scroll bars (4 findings):** Four surfaces render nested vertical scrollbars because fixed `calc(100dvh - ...)` heights or single-bar document layouts collide with inner scrolling panes: Email HTML reading pane (`+257px` desktop / `+346px` phone), Tasks Board (`+113px` document overflow alongside scrolling columns), Admin Logs (`+40px` desktop / `+308px` phone alongside `.admin-logs-viewport`), and Drive's embedded Markdown editor (`+75px` desktop / `+112px` phone alongside `.cm-scroller`).
- **Phone width `390x844` (1 unique finding + 3 cross-viewport scroll defects):** Zero pages overflowed horizontally (`scrollWidth === clientWidth` across all 9 apps), bottom navigation (`.rail-pillars`) never overlapped toasts or main controls, and full-screen sheets cleanly covered bottom navigation (`z-index: 30 > 5`). One phone-specific layout bug surfaced: Drive renders an empty `44px` `.pillar-bar` stacked directly above the Markdown editor's `Back to folder` bar.
- **Dialogs — `Escape` + focus return (3 findings):** `Dialog` and `Sheet` wrappers do not automatically capture the opener element as a fallback `finalFocus` (unlike `Popover`), causing Admin Users' `Add user` dialog and `UserSheet` to drop focus to `document.body` on `Escape`; opening Workbench via `workbench-toggle` keeps focus outside the drawer so immediate `Escape` does not close it; and pressing `Escape` inside Task dialog's description editor swallows the first keypress even when autocomplete is closed.
- **No outside network requests (0 findings):** All 9 apps made zero off-origin requests under default Admin settings (remote image proxy on), including after clicking **Load images** on an HTML email containing a remote `<img>`.
- **Tag pills `#tag` (4 findings):** Inline `#tags` render as plain unstyled text in Notes Styled mode and Drive Markdown editor, Notes/Workbench Scratchpad, Notes list card previews, and Unified Search result snippets (where Notes tags also lose their `#` prefix).
- **Report-Only CSP violations (0 violations):** Zero console errors and zero `securitypolicyviolation` DOM events across all 9 apps (including HTML email iframe + proxied images, Tiptap compose, Drive Markdown + PDF.js preview, CodeMirror editors, Emoji picker, and all User/Admin settings routes).

---

## Summary Matrix (9 Apps × 6 Active Checks + CSP Log)

Cells show **PASS** or the finding IDs (`KF-*`, `FB-*`, `PW-*`, `DL-*`, `TP-*`). Cross-viewport impacts are noted in parentheses without double-counting.

| App | Keyboard focus | Frame bounds & double scroll | Phone width (`390x844`) | Dialogs (`Escape` + focus) | No outside network | Tag pills (`#tag`) | CSP violations (log-only) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Email** | **FAIL** (`KF-1`) | **FAIL** (`FB-1`) | PASS *(see `FB-1`)* | PASS | PASS | N/A | 0 |
| **Calendar** | PASS | PASS *(Month/Agenda/Trash doc-scroll cleanly)* | PASS | PASS | PASS | N/A | 0 |
| **Contacts** | PASS | PASS | PASS | PASS | PASS | N/A | 0 |
| **Tasks** | **FAIL** (`KF-4`) | **FAIL** (`FB-2`) | PASS | **FAIL** (`DL-3`) | PASS | PASS *(cards/list/dialog/chips)* | 0 |
| **Drive** | **FAIL** (`KF-2`) | **FAIL** (`FB-4`) | **FAIL** (`PW-1`, *see `FB-4`*) | PASS | PASS | **FAIL** (`TP-1`) | 0 |
| **Notes** | **FAIL** (`KF-2`) | PASS | PASS | PASS | PASS | **FAIL** (`TP-1`, `TP-2`, `TP-3`) | 0 |
| **Workbench** | **FAIL** (`KF-3`) | PASS *(docked `overlapPx: 0`)* | PASS *(hidden on phone)* | **FAIL** (`DL-2`) | PASS | **FAIL** (`TP-2`) | 0 |
| **User settings** | PASS | PASS *(doc-scroll cleanly)* | PASS | PASS | PASS | N/A | 0 |
| **Admin settings** | PASS | **FAIL** (`FB-3`) | PASS *(see `FB-3`)* | **FAIL** (`DL-1`) | PASS | N/A | 0 |
| **Shell / Unified Search** | PASS | PASS | PASS | PASS | PASS | **FAIL** (`TP-4`) | 0 |

---

## Findings by Category

### 1. Keyboard Focus (4 findings)

#### KF-1 — Email: Sandboxed HTML iframe traps focus after link click; `#`, `e`, `j`, `k` stop working
- **App:** Email
- **Category:** Keyboard focus
- **Severity:** High
- **Recommended disposition:** `Fix in spec`
- **Repro steps:**
  1. Open `/mail` with an HTML message containing a link (`<a href="...">Read the full story</a>`).
  2. Click the message row to open it in `mail-reading-pane`.
  3. Click the link inside `iframe[data-testid="mail-html-frame"]` (opens in a new tab).
  4. Close or leave the new tab and return to the Outpost tab.
  5. Press `j`, `k`, `#`, or `e`.
- **DOM / measurement evidence:**
  - Before clicking the link: `document.activeElement` is `BUTTON.mail-message-row`.
  - After clicking the link and returning to the app: `document.activeElement` stays stuck on `IFRAME[data-testid="mail-html-frame"].mail-html-frame`.
  - Pressing `j`, `k`, `#`, and `e` produces zero state changes (`rowCount` stays `22`, selected row stays `"Long Q2 HTML Newsletter"`, no Trash/Archive toast appears).
  - Clicking back on the message list row restores `BUTTON.mail-message-row` focus; `j`, `k`, and `#` then work immediately (`rowCount: 22 -> 21`, toast `"Moved 1 conversation to TrashUndo"`).
- **Likely cause:**
  - [`web/src/mail/html-body.tsx:229-239`](../../web/src/mail/html-body.tsx#L229-L239) renders `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox" srcDoc={doc.html} />`. Clicking anywhere inside the iframe transfers browser focus to the opaque-origin frame, so subsequent keystrokes stay inside the iframe and never reach `window`'s `onGlobalKeyDown` listener in [`web/src/shortcuts/use-shortcuts.ts:246-268`](../../web/src/shortcuts/use-shortcuts.ts#L246-L268).
  - When the user returns to the Outpost tab (`window` `focus` / `visibilitychange` when `document.activeElement` is `.mail-html-frame`), nothing blurs the iframe or returns focus to the reading pane / selected message row.

#### KF-2 — Notes & Drive: `Escape` inside CodeMirror editors does not exit edit mode, blocking global/Pillar shortcuts
- **App:** Notes (Styled mode, Raw mode, Scratchpad) & Drive (embedded Markdown editor)
- **Category:** Keyboard focus
- **Severity:** Medium
- **Recommended disposition:** `Fix in spec`
- **Repro steps:**
  1. Open a note in `/notes` (Styled mode or Raw mode), Notes Scratchpad (`notes-nav-scratchpad`), or a `.md` file in `/drive`.
  2. Click inside the CodeMirror editor (`.cm-content`) and type text.
  3. Press `Escape` to leave the editor.
  4. Press `?` (or any single-key Pillar shortcut).
- **DOM / measurement evidence:**
  - Notes Styled mode after `Escape`: `document.activeElement` remains `DIV.cm-content.cm-lineWrapping` (`inEditor: true`); `?` does not open the shortcuts dialog (`shortcutCardOpenAfterStyledEsc: false`). Clicking outside on `.notes-list-pane` moves focus to `MAIN.workspace-main` (`inEditor: false`), after which `?` opens the dialog (`true`).
  - Notes Raw mode after `Escape`: `inEditor: true`, `shortcutCardOpenAfterRawEsc: false`.
  - Notes Scratchpad after `Escape`: `inEditor: true`, `shortcutCardAfterScratchEsc: false`.
  - Drive Markdown editor (`00-README.md`) after `Escape`: `inEditor: true`, `driveMdShortcutsAfterEsc: false`, and pressing `?` literally types `?` into the file (`"drive-test?olling test"`, visible at the bottom of the phone screenshot under `PW-1`).
- **Likely cause:**
  - [`web/src/notes/editor-buffer.ts:45-51`](../../web/src/notes/editor-buffer.ts#L45-L51) and [`web/src/notes/editor-buffer.ts:352-356`](../../web/src/notes/editor-buffer.ts#L352-L356) (and standalone editors in [`web/src/notes/markdown-editor.tsx:545-558`](../../web/src/notes/markdown-editor.tsx#L545-L558)) register `editorDefaultKeymap` without an `Escape`-to-blur command when no autocomplete/menu/table-cell overlay is active. Because focus stays inside `.cm-editor`, `isTextEntryTarget` in [`web/src/shortcuts/use-shortcuts.ts:20-22,54-58`](../../web/src/shortcuts/use-shortcuts.ts#L20-L58) suppresses all unmodified/Shift shortcuts.

#### KF-3 — Workbench: `Escape` inside Workbench Scratchpad neither blurs the editor nor closes the floating drawer
- **App:** Workbench
- **Category:** Keyboard focus
- **Severity:** Medium
- **Recommended disposition:** `Fix in spec`
- **Repro steps:**
  1. Open `/calendar`, click `workbench-toggle`, and switch to the **Scratchpad** tab (`workbench-tab-scratchpad`).
  2. Click inside `workbench-scratchpad-editor .cm-content` and type text (e.g., `Workbench scratch #work/q2`).
  3. Press `Escape`, then press `?`.
- **DOM / measurement evidence:**
  - After pressing `Escape`: `workbench-drawer` remains open (`wbDrawerVisibleAfterEscInEditor: true`), `document.activeElement` stays on `DIV.cm-content.cm-lineWrapping` (`inWorkbench: true, inEditor: true`), and `?` does not open the shortcuts dialog (`shortcutCardAfterWbEsc: false`).
- **Likely cause:**
  - When typing `#work/q2`, autocomplete (`completionStatus(view.state) !== null`) causes [`web/src/notes/markdown-editor.tsx:551-555`](../../web/src/notes/markdown-editor.tsx#L551-L555) to `stopPropagation()` on `Escape` (preventing `handleDrawerKeyDown` in [`web/src/workbench/workbench-drawer.tsx:259-286`](../../web/src/workbench/workbench-drawer.tsx#L259-L286) from running), and on subsequent `Escape` without autocomplete, CodeMirror still holds focus instead of blurring or handing off cleanly (see also `DL-3`).

#### KF-4 — Tasks: Dismissing quick-add (`c` → `Escape`) drops keyboard focus to `document.body`
- **App:** Tasks
- **Category:** Keyboard focus
- **Severity:** Low
- **Recommended disposition:** `Fix in spec`
- **Repro steps:**
  1. Open `/tasks` and select/focus a task card.
  2. Press `c` to open `tasks-quick-add-input`, type `temp draft`, and press `Escape`.
- **DOM / measurement evidence:**
  - `tasks-quick-add-input` closes, and `document.activeElement` falls back to `BODY` (`tasksActiveAfterQaEsc: { tag: "BODY", testid: null }`). Single-key shortcuts like `?` still work from `BODY`, but card-relative arrow/`j`/`k` focus context is lost.
- **Likely cause:**
  - [`web/src/tasks/quick-add.tsx:424-433`](../../web/src/tasks/quick-add.tsx#L424-L433) closes the quick-add input on `Escape` without restoring focus to the previously focused task card or the column's `+` button.

---

### 2. Frame Bounds & Double Scroll Bars (4 findings)

#### FB-1 — Email: Long HTML Email produces nested double vertical scrollbars on desktop and phone
- **App:** Email
- **Category:** Frame bounds & double scroll bars
- **Severity:** High
- **Recommended disposition:** `Fix in spec`
- **Repro steps:**
  1. Open `/mail` at `1440x900`, `1280x800`, or `390x844` (with default Master Key notice or remote-images blocked notice visible).
  2. Open a long HTML email (`Long Q2 HTML Newsletter`, ~45 paragraphs).
- **DOM / measurement evidence:**
  - `1440x900`: `document.documentElement` overflow is `0px`, but `div.mail-reader-body` overflows vertically by **`+257px`** while its child `iframe[data-testid="mail-html-frame"]` **also** scrolls internally (`scrollHeight: 3198px`, `clientHeight: 597px`).
  - `1280x800`: `div.mail-reader-body` overflows vertically by **`+257px`** while `mail-html-frame` scrolls internally (`scrollHeight: 4278px`, `clientHeight: 497px`).
  - `390x844` (phone): `div.mail-reader-body` overflows vertically by **`+346px`** while `mail-html-frame` has `height: 623px` and scrolls internally.
- **Likely cause:**
  - [`web/src/mail/html-body.css:34-42`](../../web/src/mail/html-body.css#L34-L42) hardcodes `.mail-html-frame { block-size: max(24rem, calc(100dvh - 15rem)); }` inside `.mail-reader-body` ([`web/src/mail/mail.css:750-753`](../../web/src/mail/mail.css#L750-L753), `overflow-y: auto`). The fixed `15rem` (`240px`) subtraction underestimates the combined height of the Workspace Header, optional `.shell-notice`, reading pane toolbar, message subject/sender header, and `.mail-remote-notice`, guaranteeing that `.mail-html-frame` overflows `.mail-reader-body` and creates two vertical scrollbars side by side.
- **Screenshots:**

![Email HTML double scrollbar at 1440x900](./app-wide-playwright-audit/email-html-double-scrollbar-1440x900.png)

![Email HTML double scrollbar on phone 390x844](./app-wide-playwright-audit/email-html-double-scrollbar-phone-390x844.png)

#### FB-2 — Tasks: Board view overflows the viewport by `+113px`, creating double vertical scrollbars alongside scrolling columns
- **App:** Tasks
- **Category:** Frame bounds & double scroll bars
- **Severity:** High
- **Recommended disposition:** `Fix in spec`
- **Repro steps:**
  1. Open `/tasks` (Board view) with 8+ tasks in `Inbox` and `To Do` at `1440x900` or `1280x800` (with or without Workbench docked).
- **DOM / measurement evidence:**
  - `1440x900`: `document.documentElement` overflows vertically by **`+113px`** (`+100px` with Workbench docked), while both `div.tasks-column-cards` containers **also** scroll internally (`+73px` each).
  - `1280x800`: `document.documentElement` overflows vertically by **`+113px`** alongside `div.tasks-column-cards` (`+173px` each).
  - Scrolling the outer window by `60px` pushes the Tasks pillar bar (`Columns | List`) up behind the sticky Workspace Header (visible at the top right of the screenshot below).
- **Likely cause:**
  - [`web/src/tasks/board.css:14-23`](../../web/src/tasks/board.css#L14-L23) sets `.tasks-column { max-block-size: calc(100dvh - 9rem); }`, while `/tasks` does not lock `.workspace` to `block-size: 100dvh` ([`web/src/styles.css:165-169`](../../web/src/styles.css#L165-L169) uses `min-block-size: 100dvh`). Because Workspace Header (`56px`) + optional `.shell-notice` + Tasks pillar bar (`44px`) + `.work-surface` margin (`24px`) + `.tasks-board` padding (`24px`) exceed `9rem` (`144px`), the columns push the document past `100dvh` while still scrolling internally.
- **Screenshot:**

![Tasks Board double scrollbar at 1440x900](./app-wide-playwright-audit/tasks-board-double-scrollbar-1440x900.png)

#### FB-3 — Admin settings: Logs (`/admin/logs`) overflows viewport alongside `.admin-logs-viewport`, creating double scrollbars
- **App:** Admin settings
- **Category:** Frame bounds & double scroll bars
- **Severity:** Medium
- **Recommended disposition:** `Fix in spec`
- **Repro steps:**
  1. Open `/admin/logs` at `1440x900`, `1280x800`, or `390x844`.
- **DOM / measurement evidence:**
  - `1440x900`: `document.documentElement` overflows vertically by **`+40px`** (same with Workbench docked) right alongside `div[data-testid="logs-viewport"].admin-logs-viewport` (`+51,935px`), clipping the bottom edge of the log box off-screen.
  - `1280x800`: `document.documentElement` overflows vertically by **`+40px`** alongside `.admin-logs-viewport` (`+68,415px`).
  - `390x844` (phone): `document.documentElement` overflows vertically by **`+308px`** alongside `.admin-logs-viewport`.
- **Likely cause:**
  - [`web/src/admin/logs.css:81-88`](../../web/src/admin/logs.css#L81-L88) sets `.admin-logs-viewport { block-size: clamp(16rem, calc(100dvh - 20rem), 44rem); }`. On desktop with the Workspace Header, optional `.shell-notice`, Admin bar, panel padding, and Level/Part filter controls (~`360px`), subtracting only `20rem` (`320px`) consistently exceeds `100dvh` by `40px`. On phone, the stacked filter controls add even more height above the fixed-height log viewport.
- **Screenshots:**

![Admin Logs double scrollbar at 1440x900](./app-wide-playwright-audit/admin-logs-double-scrollbar-1440x900.png)

![Admin Logs double scrollbar on phone 390x844](./app-wide-playwright-audit/admin-logs-phone-double-scroll-390x844.png)

#### FB-4 — Drive: Embedded Markdown editor produces double vertical scrollbars on desktop and phone
- **App:** Drive
- **Category:** Frame bounds & double scroll bars
- **Severity:** Medium
- **Recommended disposition:** `Fix in spec`
- **Repro steps:**
  1. Open `/drive`, enter `Files`, and click a multi-line Markdown file (`00-README.md`, 40+ lines).
- **DOM / measurement evidence:**
  - `1440x900`: `document.documentElement` overflows vertically by **`+75px`** while `div.cm-scroller` inside `note-editor-pane` **also** scrolls internally (`+1566px`).
  - `390x844` (phone): `document.documentElement` overflows vertically by **`+112px`** while `div.cm-scroller` scrolls internally (`+2096px`).
- **Likely cause:**
  - [`web/src/drive/browser.tsx:1233-1240`](../../web/src/drive/browser.tsx#L1233-L1240) renders `<PillarLayout barLayout="single">` (which keeps `.workspace` document-scrolling instead of the `block-size: 100dvh` lock in [`web/src/shell/pillar-bar.css:98-111`](../../web/src/shell/pillar-bar.css#L98-L111)), yet mounts [`<NoteEditorPane surface="drive" />`](../../web/src/drive/browser.tsx#L1296) which expects a viewport-locked flex parent so `.cm-scroller` owns vertical scrolling alone.

*Note on intentional document scrolling (not bugs):* Calendar Month (`+342px`/`+442px`), Calendar Agenda (`+274px`/`+374px`), Calendar Trash (`+1016px`/`+1116px`), Tasks List (`+189px`/`+289px`), Drive folder listing (`+1110px`/`+1210px`), User settings subpages, and Admin settings subpages (other than `/admin/logs`) all use `document.documentElement` as their **single** vertical scroll container with zero nested inner scroll panes. Docked Workbench at `1440x900` showed `docOverflowX: 0` and `overlapPx: 0` (`mainRight: 1080`, `wbLeft: 1080`) across all tested routes.

---

### 3. Phone Width (`390x844`) (1 unique finding + 3 cross-viewport findings)

Across all 9 apps at `390x844`:
- **Horizontal page overflow:** `0px` (`docOverflowX === 0`) on every tested screen and dialog across all 9 apps.
- **Workspace Header & bottom nav:** `.workspace-header` stayed within `390px` (`scrollW: 390`) with zero clipped header buttons; `.rail-pillars` bottom nav stayed cleanly at `top: 783, bottom: 844, height: 61`.
- **Toasts:** Triggered task completion toast rendered at `top: 726, bottom: 772`, clearing `.rail-pillars` (`top: 783`) by `11px` (`toastOverlapsNav: false`).
- **Full-screen sheets:** `admin-user-sheet` (`size="full"`) renders at `z-index: 30` cleanly above `.rail-pillars` (`z-index: 5`; `document.elementFromPoint(195, 815)` hits `DIV.sheet-body`).
- **Compose formatting toolbar:** `.compose-toolbar` scrolls horizontally (`scrollW: 433` vs `clientW: 372`), which is intentional per [`web/src/mail/compose/compose.css:351-366`](../../web/src/mail/compose/compose.css#L351-L366) ("the formatting row scrolls sideways in one line").
- **Cross-viewport scroll bugs also hitting phone:** `FB-1` (Email HTML reading view `+346px` nested scroll), `FB-3` (Admin Logs `+308px` nested scroll), and `FB-4` (Drive Markdown `+112px` nested scroll).

#### PW-1 — Drive: Empty `44px` `.pillar-bar` stacks above the Drive Markdown editor toolbar on phone
- **App:** Drive
- **Category:** Phone width (`390x844`)
- **Severity:** Medium
- **Recommended disposition:** `Fix in spec`
- **Repro steps:**
  1. Set viewport to `390x844`.
  2. Navigate to `/drive` → `Files` → click `00-README.md`.
- **DOM / measurement evidence:**
  - Directly below `.shell-notice`, an empty `44px`-tall gray `.pillar-bar` remains mounted above the `<-- Back to folder` / `Styled | Raw` editor bar (`note-editor-pane`), stacking two toolbars and pushing the editor downward (`docOverflowY: 112` alongside `div.cm-scroller +2096`).
- **Likely cause:**
  - [`web/src/drive/browser.tsx:1165-1240`](../../web/src/drive/browser.tsx#L1165-L1240) hides `driveBar` content when `editingMarkdown` is true (`showBrowserChrome` is false), yet `<PillarLayout barLayout="single">` still renders the empty `.pillar-bar` strip on phone above `<NoteEditorPane surface="drive" />`.
- **Screenshot:**

![Drive Markdown editor on phone 390x844 with empty stacked bar and double scroll](./app-wide-playwright-audit/drive-markdown-phone-double-scroll-390x844.png)

---

### 4. Dialogs — `Escape` + Focus Return (3 findings)

Representative dialogs, sheets, popovers, and menus tested across all 9 apps:
- **PASS (closed cleanly on `Escape` AND returned focus to exact trigger):** Shell User menu, Shell Notifications popover, Email Compose sheet, Email New folder dialog, Calendar New event dialog, Calendar New calendar dialog, Calendar Event details popover, Calendar Empty Trash confirm dialog, Contacts New address book dialog, Contacts Actions menu, Tasks Add tag dialog, Drive File actions menu, Notes View options menu, Notes Move note dialog, Workbench drawer (when focus is already inside Tasks tab), User settings Change password dialog, User settings Create app password dialog, User settings Add calendar account dialog, Admin settings Provider setup dialog.

#### DL-1 — Admin settings (`Dialog` & `Sheet` shared wrapper): `Add user` dialog and `UserSheet` drop focus to `document.body` on `Escape`
- **App:** Admin settings (and any `Dialog`/`Sheet` caller omitting `finalFocus`)
- **Category:** Dialogs (`Escape` + focus return)
- **Severity:** High
- **Recommended disposition:** `Fix in spec`
- **Repro steps:**
  1. Open `/admin/users`.
  2. Focus and click **Add user**, verify `add-user-dialog` opens with focus on the email input, then press `Escape`.
  3. Focus and click a user row link (`admin-user-row`), verify `admin-user-sheet` opens, then press `Escape`.
- **DOM / measurement evidence:**
  - `Add user` dialog: `closed: true`, `activeAfterEsc: { tag: "BODY", isBody: true, returnedExact: false }`.
  - `Admin user details sheet`: `closedOnEsc: true`, `activeAfterEsc: { tag: "BODY", isBody: true, returnedToExactTrigger: false }`.
- **Likely cause:**
  - Unlike [`web/src/components/ui/popover.tsx:71-76,139`](../../web/src/components/ui/popover.tsx#L71-L76), which automatically captures `opener = document.activeElement` during render and passes `finalFocus={finalFocus ?? (trigger ? undefined : opener)}`, neither [`web/src/components/ui/dialog.tsx:15-29`](../../web/src/components/ui/dialog.tsx#L15-L29) nor [`web/src/components/ui/sheet.tsx:47-66`](../../web/src/components/ui/sheet.tsx#L47-L66) captures a fallback opener (despite `sheet.tsx:6` documenting that "focus returns to what opened it").
  - Callers in [`web/src/admin/users.tsx:171,176-184,398,405,594,708`](../../web/src/admin/users.tsx#L171-L184) (as well as [`web/src/admin/smtp.tsx:206`](../../web/src/admin/smtp.tsx#L206), [`web/src/admin/oidc.tsx:259`](../../web/src/admin/oidc.tsx#L259), [`web/src/admin/storage-usage.tsx:83`](../../web/src/admin/storage-usage.tsx#L83), [`web/src/admin/setting-rows.tsx:86`](../../web/src/admin/setting-rows.tsx#L86), and [`web/src/admin/workspace-storage.tsx:27`](../../web/src/admin/workspace-storage.tsx#L27)) conditionally mount `<Dialog>` / `<Sheet>` without `finalFocus`. In `AddUserDialog`, `<Field name="email" ... autoFocus />` ([`web/src/admin/users.tsx:475`](../../web/src/admin/users.tsx#L475)) moves focus before Base UI records the previous element; in `UserSheet`, closing navigates back to `/admin/users` and unmounts the sheet synchronously without restoring focus to the row link.

#### DL-2 — Workbench: Clicking `workbench-toggle` does not move focus into the drawer, so immediate `Escape` fails to close it
- **App:** Workbench
- **Category:** Dialogs (`Escape` + focus return)
- **Severity:** Medium
- **Recommended disposition:** `Fix in spec`
- **Repro steps:**
  1. Open `/calendar` at `1440x900`.
  2. Focus and click `workbench-toggle` to open the floating Workbench drawer.
  3. Immediately press `Escape`.
- **DOM / measurement evidence:**
  - While open: `focusInsideOpen: { tag: "BUTTON", testid: "workbench-toggle", inDialog: false }`.
  - After pressing `Escape`: `closedOnEsc: false` (drawer stays open).
  - By contrast, focusing `workbench-tab-tasks` inside the drawer and pressing `Escape` closes the drawer cleanly and returns focus to `workbench-toggle` (`closed: true`, `returnedExact: true`).
- **Likely cause:**
  - [`web/src/workbench/workbench-drawer.tsx:259-286`](../../web/src/workbench/workbench-drawer.tsx#L259-L286) attaches `handleDrawerKeyDown` only to `<aside data-workbench>`. Because opening the non-modal drawer does not move focus into the drawer (and no `window` `Escape` handler closes an unfocused floating drawer), pressing `Escape` immediately after toggling Workbench does nothing.

#### DL-3 — Tasks: Pressing `Escape` inside Task dialog's description editor swallows the first keypress even without autocomplete
- **App:** Tasks
- **Category:** Dialogs (`Escape` + focus return)
- **Severity:** Low
- **Recommended disposition:** `Fix in spec`
- **Repro steps:**
  1. Open `/tasks` and double-click a task card to open `task-dialog`.
  2. Click inside `task-dialog-description .cm-content` and type ` extra desc` (no `#`, no `@`, no `:` autocomplete menu open).
  3. Press `Escape` once, then press `Escape` a second time.
- **DOM / measurement evidence:**
  - Before 1st `Escape`: `active: "cm-content cm-lineWrapping"`, `hasAutocomplete: false`, `selText: ""`.
  - After 1st `Escape`: `dialogVisible: true`, `activeTag: "DIV"`, `activeCls: "cm-content cm-lineWrapping"` (nothing visibly dismissed or blurred).
  - After 2nd `Escape`: `dialogVisible: false`, `activeTag: "ARTICLE"`, `activeTestid: "task-card-T-15"` (clean close and focus return).
- **Likely cause:**
  - [`web/src/tasks/dialog/body.tsx:217-236`](../../web/src/tasks/dialog/body.tsx#L217-L236) embeds CodeMirror inside native `<dialog>` ([`web/src/tasks/dialog/host.tsx:130-139`](../../web/src/tasks/dialog/host.tsx#L130-L139)) which relies on the browser's native `cancel` event on `Escape`. CodeMirror's `editorDefaultKeymap` / autocomplete keymap consumes the first `Escape` keydown inside `.cm-content` before the browser dispatches `cancel` on `<dialog>`.

---

### 5. No Outside Network Requests (0 findings)

- **Status:** **PASS** across all 9 apps under default Admin settings (`mail.remote_image_proxy` on).
- **Evidence:** `context.on('request')` recorded **`0` requests** with `url.origin !== origin` across Email (including opening an HTML message with `<img src="https://tracker.example/banner.png">` blocked AND clicking **Load images**, which fetched through Outpost's same-origin proxy), Calendar (Week, Month, Agenda, Trash), Contacts, Tasks (Board, List, Dialog), Drive (listing, Markdown editor, PDF.js preview), Notes (Styled, Raw, Scratchpad), Workbench (Tasks, Scratchpad), all 11 User settings routes, and all 11 Admin settings routes.

---

### 6. Tag Pills (`#tag`) Audit (4 findings)

#### Surface-by-Surface Breakdown

| Surface | Renders as pill? | Evidence |
| --- | --- | --- |
| Notes — Sidebar (`details.notes-tag-browser`) | **Yes** | `.notes-tag-pill` (`bg: rgba(15,23,42,0.075)`, `border-radius: 999px`) |
| Notes — Styled editor (`note-editor-pane`) | **No** (`TP-1`) | Plain text in `<div class="cm-line">` |
| Notes — Raw editor | N/A (literal Markdown) | Intentional raw source text |
| Notes — List cards (`.notes-preview`) | **No** (`TP-3`) | Plain text in `<span class="notes-preview">` |
| Notes — Scratchpad (`notes-scratchpad-editor`) | **No** (`TP-2`) | Plain text in `<div class="cm-line">` |
| Drive — Embedded Markdown editor (`surface="drive"`) | **No** (`TP-1`) | Plain text in `<div class="cm-line">` |
| Tasks — Board cards (`.task-tags`) | **Yes** | `.task-tag` / `.task-tag-more` (`bg: rgba(15,23,42,0.075)`, `border-radius: 999px`) |
| Tasks — List view (`.tasks-row-tags`) | **Yes** | `.task-tag` (`border-radius: 999px`) |
| Tasks — Active filter chips (`tasks-tag-filter-chips`) | **Yes** | `.task-chip.tasks-tag-filter-chip` (`border-radius: 999px`) |
| Tasks — Quick-add live preview (`tasks-quick-add-chips`) | **Yes** | `.task-chip` wrapping `<span>#tag</span>` |
| Tasks — Detail dialog tag editor (`task-dialog-tags`) | **Yes** | `.task-chip` (`border-radius: 999px`) |
| Tasks — Detail dialog description | Intentional plain text | Story 22 (`web/e2e/tasks-tags.e2e.ts:139`) keeps `#` literal in task descriptions |
| Tasks — Sidebar (`tasks-sidebar-tags`) | Nav tree rows | `.tasks-side-link.tasks-side-tag` hierarchical tree links (no pill fill) |
| Workbench — Tasks filter popover | **Yes** | `.workbench-filter-tag-pill` (`bg: rgb(245,246,248)`, `border-radius: 999px`) |
| Workbench — Tasks panel rows | Not shown | Compact Workbench rows omit inline tags |
| Workbench — Scratchpad (`workbench-scratchpad-editor`) | **No** (`TP-2`) | Plain text in `<div class="cm-line">` |
| Unified Search dropdown (`header-search-dropdown`) | **No** (`TP-4`) | Plain `<bdi>` text; Notes hits also strip `#` |

#### TP-1 — Notes & Drive: Inline `#tags` render as plain unstyled text in Styled Markdown editor
- **App:** Notes & Drive
- **Category:** Tag pills (`#tag`)
- **Severity:** High
- **Recommended disposition:** `Fix in spec`
- **Repro steps:**
  1. Open a note containing `#work/q2`, `#project/outpost`, and `#urgent` in `/notes` (Styled mode) or `/drive` (`00-README.md`).
  2. Place the caret on a different line (e.g., the heading).
- **DOM / measurement evidence:**
  - Notes Styled editor: `<div class="cm-line">Cross-pillar brief tagged #work/q2 and #project/outpost and #urgent.</div>` (`styledTagCount: 0`, `bg: rgba(0,0,0,0)`, `borderRadius: 0px`).
  - Drive Markdown editor: `<div class="cm-line">A Drive markdown file with #project/outpost and #urgent tags.</div>`.
- **Likely cause:**
  - [`web/src/notes/styled-markdown.ts:30-37`](../../web/src/notes/styled-markdown.ts#L30-L37) defines inline `Decoration.mark` styles for `InlineCode`, `StrongEmphasis`, `Emphasis`, `Strikethrough`, `ObsidianHighlight`, and `ObsidianWikilink`, but has **no decoration or CSS rule for `#tag` tokens**.
- **Screenshot:**

![Notes Styled editor and Notes list cards rendering #tags as plain text next to sidebar tag pills](./app-wide-playwright-audit/notes-styled-and-list-plain-tags.png)

#### TP-2 — Notes & Workbench: Scratchpad renders `#tags` as plain unstyled text
- **App:** Notes & Workbench
- **Category:** Tag pills (`#tag`)
- **Severity:** High
- **Recommended disposition:** `Fix in spec` (shared fix with `TP-1`)
- **Repro steps:**
  1. Open Notes Scratchpad (`notes-nav-scratchpad`) or Workbench Scratchpad (`workbench-tab-scratchpad`).
  2. Type `Follow up on #work/q2 and #project/outpost and #urgent` and move the caret to another line.
- **DOM / measurement evidence:**
  - Notes Scratchpad: `<div class="cm-line">Line with #work/q2 and #project/outpost</div>` (`styledTagCount: 0`).
  - Workbench Scratchpad: `<div class="cm-line">Follow up on #work/q2 and #project/outpost and #urgent</div>`.
- **Likely cause:**
  - Both Scratchpad editors mount `standaloneEditor` with `styledMarkdown` in [`web/src/notes/markdown-editor.tsx:534`](../../web/src/notes/markdown-editor.tsx#L534), inheriting the missing `#tag` pill decoration from [`web/src/notes/styled-markdown.ts`](../../web/src/notes/styled-markdown.ts).
- **Screenshots:**

![Notes Scratchpad rendering #tags as plain text](./app-wide-playwright-audit/notes-scratchpad-plain-tags.png)

![Workbench Scratchpad rendering #tags as plain text](./app-wide-playwright-audit/workbench-scratchpad-plain-tags.png)

#### TP-3 — Notes: Note list card previews render `#tags` as plain unstyled text
- **App:** Notes
- **Category:** Tag pills (`#tag`)
- **Severity:** Medium
- **Recommended disposition:** `Fix in spec`
- **Repro steps:**
  1. Open `/notes` with notes whose opening paragraph contains `#daily` or `#work/q2`.
- **DOM / measurement evidence:**
  - `<span class="notes-preview">Log entry for day 15 with #daily and #work/q2.</span>` (`bg: rgba(0,0,0,0)`, `borderRadius: 0px`), directly next to the sidebar's pill-styled `.notes-tag-pill` buttons (visible in the `TP-1` screenshot above).
- **Likely cause:**
  - [`web/src/notes/note-preview.tsx:6`](../../web/src/notes/note-preview.tsx#L6) renders the extracted preview text directly (`return <span className="notes-preview">{text}</span>;`) without tokenizing inline `#tags` into pills or rendering structured tag pills on the card.

#### TP-4 — Shell / Unified Search: `#tag` snippets render as plain text, and Notes hits drop the `#` prefix
- **App:** Shell (Unified Search spanning Notes & Tasks)
- **Category:** Tag pills (`#tag`)
- **Severity:** Medium
- **Recommended disposition:** `Log in PR — backend/redesign`
- **Repro steps:**
  1. Press `Cmd/Ctrl+K` to open `header-search-input`.
  2. Type `#work` and inspect the **Notes** and **Tasks** groups in `header-search-dropdown`.
- **DOM / measurement evidence:**
  - Notes hits show tags as a flat space-separated string with no `#` prefix and no pill styling: `frontmatter/tag project/outpost urgent work/q2` and `daily work/q2`.
  - Tasks hits show `<bdi>Description with #<mark class="search-highlight-mark">work</mark>/q2 and #urgent inline tag reference for task 10.</bdi>` as plain unstyled text.
- **Likely cause:**
  - [`web/src/shell/header-search.tsx:879`](../../web/src/shell/header-search.tsx#L879) renders `entry.snippet` purely via `<HighlightedTextView>`, fed by [`web/src/notes/search-adapter.ts:78`](../../web/src/notes/search-adapter.ts#L78) and [`web/src/shell/tasks-search-adapter.ts:111`](../../web/src/shell/tasks-search-adapter.ts#L111). Rendering real `#tag` pills in Unified Search requires returning structured `tags[]` on search hits (backend + UI row redesign) rather than parsing FTS snippet strings client-side.
- **Screenshot:**

![Unified Search dropdown showing Notes tags without # or pills](./app-wide-playwright-audit/unified-search-plain-tags.png)

---

### 7. Report-Only CSP Console Violations (Log-Only)

**Total violations observed: `0`** (zero `console` CSP messages, zero `securitypolicyviolation` DOM events, zero `pageerror` exceptions).

#### Observed Response Headers (verified on `/mail` document response)
- `Content-Security-Policy`: `frame-ancestors 'none'`
- `Content-Security-Policy-Report-Only`:
  ```text
  default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob:; connect-src 'self'; worker-src 'self' blob:; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'
  ```
  (Defined in [`internal/httpapi/security_headers.go:13-20`](../../internal/httpapi/security_headers.go#L13-L20).)

#### Surfaces Audited for CSP Violations
1. **Email:** HTML email in sandboxed `srcdoc` iframe with remote images blocked; clicking **Load images** through the default remote image proxy; opening the Tiptap rich-text Compose sheet.
2. **Calendar:** Week, Month, Agenda, and Calendar Trash views.
3. **Contacts:** List and contact detail card.
4. **Tasks:** Board view and Task detail dialog (CodeMirror description editor).
5. **Drive:** Folder listing, embedded Markdown editor (`00-README.md`), and PDF.js preview (`01-Sample.pdf`).
6. **Notes:** Styled editor, Raw editor, Scratchpad, and Emoji picker (`Insert emoji`).
7. **Workbench:** Floating & docked drawer (Tasks tab + Scratchpad tab).
8. **User settings:** All 11 subroutes (`/settings`, `/storage`, `/mail`, `/date-time`, `/calendar`, `/tasks`, `/notes`, `/notifications`, `/calendar-contacts`, `/security`, `/shortcuts`).
9. **Admin settings:** All 11 subroutes (`/admin/users`, `/general`, `/sign-in`, `/connected-accounts`, `/storage`, `/email`, `/system`, `/jobs`, `/logs`, `/audit`, `/backups`).
10. **HTTPS proxy mode:** Verified all 8 core app routes under `httpsProxy: true` (`https://127.0.0.1:<port>`): **0 violations**.

*(Reminder per `internal/httpapi/security_headers.go:17-19`: if an Admin disables `mail.remote_image_proxy`, direct-mode remote images inside HTML mail `srcdoc` iframes would report `img-src` violations under `img-src 'self' data: blob:`. CSP enforcement remains out of scope for this spec.)*

---

## Structuring Permanent CI Playwright Audit Checks (`web/e2e/`)

Per `AGENTS.md` (fast, parallel, self-contained Chromium scenarios, feature-owned files, observable waits instead of sleeps):

1. **Keep assertions in each feature's own `web/e2e/<feature>.e2e.ts` file** rather than creating one monolithic 9-app megatest that slows down sharded CI:
   - **Email (`web/e2e/mail-html.e2e.ts`):** Add assertions for (a) clicking a same-origin link inside `mail-html-frame`, returning to the page, and pressing `j`/`#` (`KF-1`), and (b) `.mail-reader-body` having `scrollHeight <= clientHeight + 1` on `1440x900` and `1280x800` for a long HTML email (`FB-1`).
   - **Tasks (`web/e2e/tasks.e2e.ts` & `web/e2e/tasks-dialog.e2e.ts`):** Assert `document.documentElement.scrollHeight <= clientHeight + 1` on Board view with tall columns (`FB-2`), single-`Escape` dialog close from `task-dialog-description` (`DL-3`), and focus return after `c` → `Escape` (`KF-4`).
   - **Notes (`web/e2e/notes-styled.e2e.ts`):** Assert `#tag` pill decoration in Styled mode and Scratchpad (`TP-1`, `TP-2`), card preview pill/display (`TP-3`), and `Escape` leaving CodeMirror so `?` opens the shortcut card (`KF-2`).
   - **Drive (`web/e2e/drive.e2e.ts`):** Assert zero double scrollbars and no empty stacked `.pillar-bar` on `390x844` when editing a `.md` file (`FB-4`, `PW-1`), plus `Escape` exiting the editor (`KF-2`).
   - **Workbench (`web/e2e/workbench.e2e.ts`):** Assert `workbench-toggle` click → immediate `Escape` closes the drawer (`DL-2`) and `Escape` inside Scratchpad exits/closes cleanly (`KF-3`), plus `#tag` pills in Scratchpad (`TP-2`).
   - **Admin (`web/e2e/admin-users.e2e.ts` & `web/e2e/admin-logs.e2e.ts`):** Assert `Add user` dialog and `UserSheet` restore focus to their trigger on `Escape` (`DL-1`), and `/admin/logs` has `document.documentElement.scrollHeight <= clientHeight + 1` on `1440x900` and `1280x800` (`FB-3`).
2. **Put shared DOM audit helpers in `web/e2e/instance.ts`:**
   - Reuse the existing `blockExternalRequests` (already active on every `context` fixture in `web/e2e/instance.ts:215-219`) and `trackCSPViolations` (`web/e2e/instance.ts:981-990`).
   - Add two small helpers to `web/e2e/instance.ts`:
     - `expectNoDoubleScroll(page, containerSelector?)` — asserts no nested vertical scroll pairs (`document.documentElement` or intermediate wrappers overflowing alongside inner `overflow-y: auto|scroll` panes or `iframe`s).
     - `expectNoHorizontalOverflow(page)` — asserts `document.documentElement.scrollWidth <= document.documentElement.clientWidth` (reusable in existing phone scenarios like `mail-phone.e2e.ts` and `security.e2e.ts`).
3. **Follow CI speed & stability rules:**
   - Use `test.use({ preSeedAdmin: true })` wherever only an authenticated admin is needed (avoids per-test bootstrap cost).
   - Never use `page.waitForTimeout(...)`; wait on observable locators (`expect(...).toBeVisible()`, `expect(locator).toBeFocused()`, `expect.poll(...)`).
   - Stress every new or changed E2E file with `make check-new-tests BASE=origin/<spec-branch>` before handoff.
