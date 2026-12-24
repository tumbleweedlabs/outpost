# Research: React 19 `<Activity>` Keep-Alive, Router & Editors Compatibility, Notes Scroll Behavior, Chromium IndexedDB Multi-Tab Coordination, and Shared Device Sessions

**Ticket:** [#1363](https://github.com/tumbleweedlabs/outpost/issues/1363) (Parent map: [#1361](https://github.com/tumbleweedlabs/outpost/issues/1361))
**Scope:** Primary-source findings covering Outpost's web stack (`react` 19.3.1, `@tanstack/react-router` 1.170.46, `@codemirror/view` 6.44.2, `@tiptap/react` 3.34.0, modern Chromium per `ADR-0008`) and Go session mechanics (`internal/auth/`, `internal/httpapi/`, `ADR-0002`).

---

## Executive Summary

1. **React 19 `<Activity>` is the right keep-alive primitive for the six core Apps, with two non-obvious traps.** When an `<Activity>` switches to `mode="hidden"`, React applies `display: none !important` to its host DOM children, **cleans up all `useEffect`, `useLayoutEffect`, and `ref` callbacks**, and keeps component state and DOM nodes alive. Two consequences directly affect Outpost:
   - **Chromium resets `scrollTop`/`scrollLeft` to `0` when `display: none` destroys a layout box.** `<Activity>` preserves React state and form inputs, not scroll offsets inside hidden overflow containers. Each kept-alive App needs a small in-memory scroll-offset snapshot saved before hide and restored on reveal.
   - **Hidden App DOM nodes stay in the document.** Six shell-level CSS `:has(...)` rules (`pillar-bar.css`, `calendar.css`, `board.css`, `drive.css`, `notes.css`, `mail.css`), duplicate `id="pillar-sidebar"` attributes, and `document.querySelector(...)` calls in `web/e2e/settings.e2e.ts` will match hidden Apps unless scoped to the active slot.
2. **TanStack Router fits cleanly behind a shell-level App Activity Host.** All six Apps are already direct children of `workspace` in `web/src/routing/router.tsx`. Keeping each visited App mounted inside `<Activity>` under `WorkspaceChrome`—while freezing its last matched props/params/search when hidden and leaving `<Outlet />` for User Settings, Admin, and redirect routes—preserves typed search params, nested routes (`/notes/$noteId`, `/tasks/$taskRef`), deep links, and browser Back/Forward without fighting TanStack Router's active-match invariants.
3. **CodeMirror 6 currently destroys its `EditorView` on Activity hide; Tiptap and shortcuts already behave cleanly.**
   - `NoteMarkdownEditor` (`web/src/notes/markdown-editor.tsx:1019-1071`) creates `new EditorView` and calls `view.destroy()` inside `useLayoutEffect`, so hiding Notes under `<Activity>` would still tear down and rebuild CodeMirror on every switch unless `EditorView` lifecycle is detached from `useLayoutEffect` cleanup (preserving the view and calling `view.requestMeasure()` on reveal).
   - Docked Mail Compose lives in `MailDockedComposerMount` outside `<Outlet />`, and inline replies (`web/src/mail/compose/compose-sheet.tsx:686-698`, `web/src/mail/compose/reply.tsx:177-198`) already auto-dock on effect cleanup and re-undock on return—which pairs naturally with `<Activity>`.
   - `useShortcuts` (`web/src/shortcuts/use-shortcuts.ts:346-367`) and all per-App `window` `keydown` listeners register inside `useLayoutEffect`/`useEffect`, so `<Activity mode="hidden">` automatically detaches them with no ghost shortcuts.
4. **Notes' scroll-to-bottom jump on open is caused by cross-Note `localStorage` position persistence.** Commit `6aa393a2a` (#710) stores per-note `{ anchor, head, scrollTop, topPos }` in `localStorage['outpost.notes.positions.<userID>']` (`web/src/notes/resume.ts:43`) and restores it unconditionally in `resolveInitialEditorPosition` (`packages/notes-editor-core/src/position-math.ts:96-129`) on every mount, conflating App switches with fresh Note opens. Moving App-switch resume to `<Activity>` + an in-memory scroll/caret snapshot lets fresh Note opens always start at `defaultEditorAnchor` and `(0, 0)`.
5. **Chromium IndexedDB + `Web Locks` + `BroadcastChannel` can coordinate a single sync leader and cross-tab terminal wipe.** Standard Chromium origins get ~60% of disk (Incognito gets an in-memory ~5–6.7% of RAM per origin). Leader election via `navigator.locks` must release locks on `freeze` and `pagehide` (for bfcache safety) and never use `unload`. Terminal wipe on sign-out / `401` / revocation requires a global `401` response hook on `apiClient`, a `BroadcastChannel` wipe signal, and an atomic IndexedDB generation counter (mirroring `web/src/notes/note-recovery.ts:169-178`) so in-flight writes in sibling tabs cannot resurrect cleared data.
6. **A session cookie alone does NOT sign out on browser close in Chromium.** Chromium's **"Continue where you left off"** setting intentionally preserves cookies without `Expires`/`Max-Age` across full browser restarts. Reliable **Shared Device** auto sign-out needs a server-side `shared_device` flag with a short sliding inactivity TTL (e.g. 15–30 minutes) and short absolute cap, a session cookie omitting `Expires`/`Max-Age`, client-side inactivity + last-tab close revocation (`keepalive` fetch / `sendBeacon` gated by an active-tab count over `BroadcastChannel`/`Web Locks`), and a complete bypass of IndexedDB caching—leaving personal browser sessions untouched on their 30d/90d lifetime.

---

## 1. React 19 `<Activity mode="visible" | "hidden">` (`react` 19.3.1)

Outpost ships `react` `19.3.1` and `react-dom` `19.3.1` (`web/package.json:56-57`). `<Activity>` graduated from experimental in React 19.2 ([React 19.2 release notes](https://react.dev/blog/2025/10/01/react-19-2), [React `<Activity>` reference](https://react.dev/reference/react/Activity)).

### Exact lifecycle semantics

| Aspect | `mode="visible"` | Transition `visible` → `hidden` | While `mode="hidden"` | Transition `hidden` → `visible` |
| --- | --- | --- | --- | --- |
| **Host DOM** | Normal layout and paint | React sets `display: none !important` on direct host DOM children ([`<Activity>` reference](https://react.dev/reference/react/Activity)) | DOM nodes stay attached in the document | React removes its injected `display: none !important` |
| **React state (`useState`, `useReducer`, `useRef` data)** | Active | Preserved in Fiber memory | Preserved; state updates still queue and render at deferred (offscreen/idle) priority | Restored immediately with zero re-initialization |
| **`useLayoutEffect` & `useEffect`** | Mounted | **All effect cleanups run** (`useLayoutEffect` synchronously on commit, then `useEffect`) | Effects are unmounted; new effects do not run while hidden | **All effects re-run** (as if freshly mounted) |
| **DOM `ref`s** | Attached | **Ref cleanups run** (`ref` callback cleanup runs / object `ref.current` clears) | Detached | Refs re-attach before `useLayoutEffect` runs |
| **Initial mount as `hidden`** | — | — | Pre-renders children at low priority without mounting effects until first shown | Effects mount for the first time |
| **Pure text children** | Normal | — | Hidden `<Activity>` wrapping bare text renders nothing because there is no host element to apply `display: none` to ([`<Activity>` reference](https://react.dev/reference/react/Activity)) | — |

### Critical gotchas for Outpost

1. **Chromium does NOT preserve `scrollTop` / `scrollLeft` across `display: none`.**
   - While `<Activity>` preserves React state and `<input>`/`<textarea>` values, Blink destroys the element's layout object and `ScrollableArea` when `display: none` is applied, resetting `scrollTop` and `scrollLeft` to `0` on scrollable `<div>` containers when revealed ([Chromium bug / Blink layout behavior](https://issues.chromium.org/issues/40051660), [W3C CSSOM View Module](https://drafts.csswg.org/cssom-view/)).
   - **Implication:** Every kept-alive App's primary scroll containers (Mail message list + reading pane, Calendar time grid, Contacts virtualized list, Tasks Board/List, Drive table, Notes list + CodeMirror `.cm-scroller`) must snapshot scroll offsets synchronously before hiding (or continuously on passive `scroll` events, as `NotesPage`'s `listScroll` ref already does at `web/src/notes/notes-page.tsx:281,1384` and `Calendar`'s `scroll` ref does at `web/src/calendar/schedule.tsx:310`) and restore them inside `useLayoutEffect` on reveal.
2. **Focus, ARIA, and `inert` behavior.**
   - Applying `display: none !important` removes the hidden App subtree from the accessibility tree, hit-testing, and Tab order automatically (screen readers and `Tab` skip it just like `aria-hidden="true"` + `inert`).
   - However, if keyboard focus was inside an App when the user switches Apps via shortcut (`Alt+Shift+M`, `Ctrl+\``), hiding the focused element causes Chromium to drop `document.activeElement` to `document.body`. Switching back does not restore focus automatically unless the App or shell tracks focus intent.
   - **Duplicate DOM `id`s still collide globally** even under `display: none`! In `web/src/shell/pillar-frame.tsx:41,172`, every App's App Drawer currently renders the fixed `id="pillar-sidebar"` with `aria-controls="pillar-sidebar"`. Keeping 6 Apps mounted creates up to 6 elements with `id="pillar-sidebar"`, breaking `aria-controls` resolution and `document.getElementById`. Fix: scope the ID per App (`id={`pillar-sidebar-${pillar.path.slice(1)}`}`).
3. **DOM side effects inside `<video>`, `<audio>`, and `<iframe>` do NOT auto-pause.**
   - The official [`<Activity>` reference](https://react.dev/reference/react/Activity#caveats) specifically warns that `<video>`, `<audio>`, and `<iframe>` nodes keep their internal browser state running under `display: none` unless torn down or paused inside a `useLayoutEffect`/`useEffect` cleanup.
   - In Outpost, Mail renders sanitized HTML emails in a sandboxed `<iframe srcDoc>` (`web/src/mail/html-body.tsx`). Its `useEffect` (`web/src/mail/html-body.tsx:625-688`) already disconnects `ResizeObserver` and frame event listeners on cleanup and re-runs `probeEarlyDoc` + `measureNow()` when effects re-mount on reveal. Drive's `FilePreviewer` (PDF/video/audio) is a lightbox overlay that closes on navigation, though any embedded audio/video preview inside an App must pause in a `useLayoutEffect` cleanup.
4. **Effect-rerun discipline (StrictMode parity).**
   - Every `useEffect` and `useLayoutEffect` inside the 6 Apps will run **every time the App transitions `hidden` → `visible`**, not just once per session. Effects that assume "cleanup = permanent unmount" break if left unchanged (see exact codebase inventory in Section 3).
5. **Shell-level CSS `:has(...)` rules WILL match hidden `<Activity>` subtrees.**
   - CSS `:has()` matches DOM presence regardless of `display: none !important`. A full scan of `web/src/**/*.css` found **six shell/root `:has()` rule groups** that will misfire whenever a hidden App stays in the DOM:
     - `web/src/shell/pillar-bar.css:98,103`: `:root:not([data-surface="phone"]) .workspace:has([data-bar-layout="panes"])` (locks `.workspace` to `100dvh` whenever Mail, Contacts, or Notes is mounted, breaking document-scrolling views like User Settings, Admin, Calendar Agenda, and Drive).
     - `web/src/calendar/calendar.css:1014-1025`: `.workspace:has(.calendar-time-scroll)` (locks `.workspace` to `100dvh` when Calendar Day/Week is hidden).
     - `web/src/tasks/board.css:10-19`: `.workspace:has([data-pillar="tasks"] .tasks-board)` (locks `.workspace` to `100dvh` when Tasks Board is hidden).
     - `web/src/drive/drive.css:29-33,845-849`: `.workspace:has([data-pillar="drive"] .notes-editor-surface)` (locks `.workspace` when Drive Markdown editor is hidden).
     - `web/src/notes/notes.css:66`: `:root[data-surface="phone"]:has(.notes-workspace[data-phone-screen="note"]) :is(.workspace-header, .rail, .rail-pillars) { display: none; }` (hides the phone Workspace Header and Navigation Rail across *every* App if a Note stays open inside hidden Notes).
     - `web/src/mail/mail.css:1186-1199`: `:root[data-surface="phone"]:has(.mail-surface[data-mail-screen="message"]) :is(.workspace-header, .rail, .rail-pillars)` (same bug for Mail messages on phone).
   - **Fix:** Wrap each kept-alive App slot in `<div className="app-activity-slot" data-app={app} data-activity-state={active ? 'visible' : 'hidden'}>` (with `display: contents` when visible and `display: none` when hidden) and scope every `.workspace:has(...)` / `:root:has(...)` selector to `[data-activity-state="visible"]` (or `:not([data-activity-state="hidden"])`).

---

## 2. TanStack Router (`@tanstack/react-router` 1.170.46) Keep-Alive Seam

### How Outpost's routes are structured today

In `web/src/routing/router.tsx:207-487`, all six core Apps are direct children of the `workspace` layout route (`Workspace` → `WorkspaceChrome` in `web/src/shell/workspace.tsx:48-242`):

- `/mail` (`LazyMailPage`) — search params only (`q`, `message`, `folder`, `mail_view`, `view`, `sort`); no child routes (`router.tsx:220-255`).
- `/calendar` (`LazyCalendarPage`) — search params only (`validateCalendarSearch`); no child routes (`router.tsx:314-324`).
- `/contacts` (`LazyContactsPage`) — search params only (`contact`, `book`, `q`, `books`, `reveal`, `view`); no child routes (`router.tsx:369-424`).
- `/tasks` (`LazyTasksPage`) — search params (`validateTasksSearch`) + two empty-component child routes `tasksIndex` (`/`) and `taskDetail` (`/$taskRef`) whose components return `null` (`router.tsx:426-445`). `TasksPage` reads `$taskRef` via `useParams({ strict: false })` (`web/src/tasks/tasks-page.tsx:69`) and renders `<Outlet />` (`tasks-page.tsx:581`).
- `/notes` (`LazyNotesPage`) — search params (`validateNoteSearch`) + two empty-component child routes `notesIndex` (`/`) and `noteDetail` (`/$noteId`, with `{ line?: number }` search validation) whose components return `null` (`router.tsx:447-468`). `NotesPage` reads `$noteId` via `useParams({ strict: false })` (`web/src/notes/notes-page.tsx:119`) and `line` via `useSearch({ strict: false })` (`notes-page.tsx:120`, `markdown-editor.tsx:885`).
- `/drive` (`LazyDriveBrowser`) — search params only (`folder`, `view`, `file`, `preview`, `select`, `q`, `tags`, `type`, `scope`, `hidden`, `sort`); no child routes (`router.tsx:470-487`).
- Non-kept-alive siblings under `workspace`: `/settings/*`, `/admin/*`, `/mail/compose` (`mailto:` handler), `/calendar/subscribe` (`webcal:` handler), and `/ui-kit`.

### Why caching raw `<Outlet />` fails

TanStack Router's route-bound hooks (`mail.useSearch()`, `calendar.useSearch()`, `useMatch`, `useParams` with default `strict: true`) look up the route ID in the router's **currently active matches array** ([TanStack Router `useSearch` API](https://tanstack.com/router/latest/docs/framework/react/api/router/useSearchHook), [`useParams` API](https://tanstack.com/router/latest/docs/framework/react/api/router/useParamsHook)). If a route component stays mounted after its route is no longer matched:
1. Any strict route-bound `route.useSearch()` / `route.useParams()` call throws an invariant error when a background render runs unless `{ shouldThrow: false }` is passed or props are frozen.
2. Even non-strict `useParams({ strict: false })` (`NotesPage`, `TasksPage`), `useSearch({ strict: false })` (`NotesPage`, `NoteMarkdownEditor`), and `useLocation()` (`MailPage` line 102, `mail/search.tsx` line 174) react live to the *newly active* App's URL. For example, while Notes is hidden on `/mail`, `useParams({ strict: false }).noteId` becomes `undefined`, causing `NotesPage` to close its open note or trigger `arrivedBare` resume logic on a deferred background render!
3. **`useBlocker` stays registered only while its effect is mounted.** TanStack Router's `useBlocker` registers/unregisters via React effects; under `<Activity mode="hidden">`, its effect cleanup removes the blocker while hidden and re-registers it on reveal. However, when the user is **leaving** Notes or Contacts (while the App is still visible), `useBlocker` runs *before* the route changes:
   - `web/src/notes/note-editor-pane.tsx:294-305`: flushes pending rename + body save on navigation and only blocks if save fails / stays dirty. That stays desirable on App switch (or can become non-blocking auto-flush while keeping the dirty draft alive in `<Activity>`).
   - `web/src/contacts/use-contact-draft-guard.ts:150-166`: already explicitly skips blocking on cross-App navigation (`if (!formDirtyRef.current || current.pathname !== next.pathname) return false`), blocking only when switching to another Contact inside `/contacts`.

### Recommended keep-alive seam: Shell-level App Activity Host

Because `router.tsx` already separates route matching/search validation from the six page components (`LazyMailPage`, `LazyCalendarPage`, `LazyContactsPage`, `LazyTasksPage`, `LazyNotesPage`, `LazyDriveBrowser`), the cleanest integration seam requires **zero TanStack Router internals hacking**:

1. **Keep all routes, `validateSearch`, `beforeLoad`, `preload`, and nested URLs (`/notes/$noteId`, `/tasks/$taskRef`) in `web/src/routing/router.tsx`.** The six App routes keep their exact paths, search validators, and route preloads, but their route `component` returns `null` (or passes validated route state up to an active-route snapshot context) while `WorkspaceChrome` renders the **App Activity Host** alongside `<Outlet />` (which continues rendering `/settings/*`, `/admin/*`, `/mail/compose`, `/calendar/subscribe`, `/ui-kit`).
2. **Lazy-mount on first visit + freeze route props while hidden.**
   - Maintain a `mountedApps: Set<AppId>` in `WorkspaceChrome` (keyed by `user.id`, cleared on sign-out or user switch; optionally adaptive LRU eviction on phone / low-RAM devices if profiling warrants it).
   - For each mounted App, store its **last active route snapshot** (`search`, `params`, `pathname`, `historyKey`) in a ref/state updated *only* while that App is the active route.
   - Pass `search`, `params` (`noteId`, `openingLine`, `taskRef`), and `active` as props into each App wrapped in `<Activity mode={isActive ? 'visible' : 'hidden'}>` inside `<div className="app-activity-slot" data-app={id} data-activity-state={isActive ? 'visible' : 'hidden'}>`.
   - Replace the 4 internal `useParams({ strict: false })` / `useSearch({ strict: false })` / `useLocation()` reads inside kept-alive App trees (`notes-page.tsx:119-120`, `markdown-editor.tsx:885`, `tasks-page.tsx:69`, `mail-page.tsx:102`, `mail/search.tsx:174`) with those frozen route props so hidden Apps never react to another App's URL during deferred renders.
3. **Deep links, Back/Forward, and Navigation Rail click behavior:**
   - **Deep links & Browser Back/Forward:** URL remains the single source of truth. Navigating to `/notes/itm_123?line=42` or clicking Back from `/mail` to `/tasks/T-12` updates the router match → activates that App's `<Activity mode="visible">` → delivers the exact `params`/`search` snapshot for that history entry. `overlay-history.ts` (`web/src/lib/overlay-history.ts`) continues operating on `router.history` unchanged.
   - **Switching Apps via Navigation Rail / `Alt+Shift+<letter>` / `Ctrl+\``:** Remember each App's last URL in an in-memory per-session map (`lastUrlByApp: Record<AppId, { pathname, search }>`) so clicking Notes in the Navigation Rail returns directly to `/notes/itm_123` (preserving the open Note, URL, and Back history) instead of landing bare on `/notes` and triggering a `replace` redirect! Clicking the *already-active* App icon can continue its existing reset/scroll-to-top behavior.
4. **Effect on `surface-manifest` & Playwright E2E selectors (`web/e2e/`):**
   - `web/src/surface-manifest.test.ts` checks route coverage against `router.routeTree`, so keeping the exact route definitions in `router.tsx` keeps the unit test 100% intact.
   - **Breaking selector hazard in `web/e2e/settings.e2e.ts`:** `readInEverySurfaceStyle` (`settings.e2e.ts:49`) and `readPhoneLandmark` (`settings.e2e.ts:143`) call `document.querySelector(selector)!`, which returns the **first DOM match regardless of `display: none`**. During `walkSurfaceRows(page, surfaceWalks.apps, ids)` (`settings.e2e.ts:124-137`), `page.goto(...)` does a full document reload per row so only one App is mounted, **but** any client-side navigation E2E test (`notes-resume.e2e.ts`, `mail-*.e2e.ts`, etc.) that switches Apps and queries `[data-testid="pillar-frame"]`, `[data-testid="pillar-sidebar"]`, `[data-testid="sidebar-toggle"]`, or `.work-surface` will now see multiple DOM matches (one visible, up to 5 hidden).
   - **Playwright rule:** Playwright's `page.getByRole(...)` ignores `display: none` subtrees automatically, whereas `page.locator('[data-testid="pillar-frame"]')` and `document.querySelector(...)` do NOT. Update E2E helpers (and `settings.e2e.ts`) to select visible landmarks (`:not([data-activity-state="hidden"] *)` or Playwright's `.locator('visible=true')` / `[data-activity-state="visible"] ...`), and avoid bare `document.querySelector('.work-surface')` without visibility filtering.

---

## 3. Editors, Shortcuts, and Observers Under `<Activity>`

### CodeMirror 6 (`@codemirror/view` 6.44.2 — Notes, Drive Markdown, Scratchpad)

CodeMirror 6 relies on DOM geometry measurements for viewport rendering, line wrapping, and cursor placement ([CodeMirror 6 `EditorView.requestMeasure` docs](https://codemirror.net/docs/ref/#view.EditorView.requestMeasure)). Under `<Activity mode="hidden">`, there are **five specific traps** in Outpost's current code:

1. **`useLayoutEffect` destroys `EditorView` on hide (`web/src/notes/markdown-editor.tsx:688-738, 1019-1071`).**
   - Both `StandaloneMarkdownEditor` and `NoteMarkdownEditor` construct `new EditorView({ state, parent: host })` inside `useLayoutEffect` and call `view.destroy()` in the cleanup function.
   - Because `<Activity mode="hidden">` runs `useLayoutEffect` cleanups, switching Notes → Mail → Notes would **destroy and recreate CodeMirror on every switch**, losing undo history (`history()`), re-parsing Markdown, and flashing layout!
   - **Fix:** Create `EditorView` once per mounted host node (or attach it inside a component-lifetime ref/pool keyed by `docKey` with cleanup only on true unmount / `docKey` change, OR keep `EditorView` attached to an unmanaged inner DOM container retained in a `useRef` across Activity toggles so React's `ref` cleanup does not destroy the `EditorView`), disconnect only window/document listeners while hidden, and call `view.requestMeasure()` + restore saved `scrollTop`/`scrollLeft` inside `useLayoutEffect` when transitioning back to `mode="visible"`.
2. **Chromium resets `.cm-scroller.scrollTop` to `0` under `display: none`.**
   - On hide (`useLayoutEffect` cleanup), snapshot `{ scrollTop, scrollLeft, topPos, topOffset }` in memory before `display: none` takes effect; on reveal (`useLayoutEffect` setup), call `view.requestMeasure()` and restore scroll offsets (using `EditorPositionController`'s existing top-line anchor math so variable-height Styled headings/tables/images land on the exact pixel).
3. **Hidden `NotesPage` effect cleanups break drafts and warm-resume (`web/src/notes/`):**
   - `web/src/notes/note-editor-pane.tsx:287-291`: `useEffect(() => () => useNotesDraft.getState().clearItem(userID, itemID))` clears the Navigation Rail unsaved-draft dot whenever Notes hides! Move draft clearing to true note close / save clean rather than Activity hide.
   - `web/src/notes/use-note-session.ts:104-118`: `useEffect` cleanup releases the `sharedNoteSessionRegistry` lease with `{ flush: !readOnly }`. Flushing autosave on App switch is good, but keep the warm session retained (or avoid resetting `doc` to `null`) so returning to Notes never shows `"Opening note…"`.
   - `web/src/notes/notes-page.tsx:692-696`: `useEffect` cleanup discards blank `fresh.current` notes to Trash. Under `<Activity>`, switching briefly to Mail to copy text into a brand-new untitled note would trash it! Gate blank-note discard on switching to *another note* or true page unload, not Activity hide.
   - `web/src/notes/notes-page.tsx:701-732`: the `suspendedRef` `useLayoutEffect` workaround (originally added for `<Suspense>` hiding during lazy chunk load) runs on *every* `<Activity>` reveal and will fight the App Activity Host's URL restoration if `arrivedBare` is true. Remove or align it with the App Activity Host's `lastUrlByApp` map.
4. **Live sync while hidden:** If another tab or SSE updates an open note while Notes is hidden, `NoteSession` still runs in `sharedNoteSessionRegistry`, so `syncEditorDoc` can patch the preserved `EditorView` cleanly on reveal (followed by `view.requestMeasure()`).

### Tiptap / ProseMirror (`@tiptap/react` 3.34.0 — Mail Composer)

Outpost uses `@tiptap/react` `3.34.0` with `immediatelyRender: true` in three places:
- `ComposeEditor` (`web/src/mail/compose/editor.tsx:127-200`) inside `ComposeSheet`
- `QuotedOriginal` (`web/src/mail/compose/quoted-original.tsx:20-26`) inside `ComposeSheet`
- `SignatureEditor` (`web/src/mail/compose/signature-editor.tsx:21-41`) inside User Settings → Mail (not kept alive under `<Activity>`)

**How `<Activity>` affects Mail Compose:**
- **Docked Compose (`mode="docked"`) is completely outside `<Activity>`.** `MailDockedComposerMount` renders directly in `WorkspaceChrome` (`web/src/shell/workspace.tsx:222`, `web/src/mail/shell-slots.tsx:101-129`), so switching Apps never hides or touches the docked Tiptap instance.
- **Inline Reply (`mode="inline"`) already auto-docks on effect cleanup!** When Mail hides via `<Activity mode="hidden">`:
  1. `InlineReply`'s `useEffect` cleanup (`web/src/mail/compose/reply.tsx:177-198`) calls `release()` (unregistering the inline host).
  2. `ComposeSheet`'s `useEffect` cleanup (`web/src/mail/compose/compose-sheet.tsx:686-698`) captures the current HTML, draft ref, and ProseMirror `selection` (`{ from, to }`) and calls `dock(session.key, ...)` in a microtask.
  3. `MailDockedComposerMount` immediately mounts the docked `ComposeSheet` in the bottom-right corner with the exact draft and cursor position intact, so the User can reference Notes/Calendar/Drive while replying!
  4. Returning to Mail (`<Activity mode="visible">`) re-runs `InlineReply`'s `useEffect`, which calls `registerInlineHost(threadID)` and `undock(threadID)`, snapping the reply back inline.
- **Known Tiptap 3 + React 19 caveat (`EditorInstanceManager`):** `@tiptap/react` manages editor destruction on `useEffect` cleanup and has known React 19 StrictMode / rapid remount edge cases where `editor.isDestroyed` can briefly be true before a fresh instance binds ([Tiptap React docs](https://tiptap.dev/docs/editor/getting-started/install/react)). `ComposeEditor` (`web/src/mail/compose/editor.tsx:214,303,373`) already guards with `if (!editor || editor.isDestroyed) return`, and auto-docking ensures Tiptap is never kept inside a hidden `<Activity>` tree.

### `useShortcuts` & Window Keyboard Listeners

- **`useShortcuts` (`web/src/shortcuts/use-shortcuts.ts:320-368`):**
  - Registers and unregisters with `globalCoordinator` inside `useLayoutEffect` (`use-shortcuts.ts:346-367`).
  - When an App switches to `<Activity mode="hidden">`, React runs `useLayoutEffect` cleanup synchronously → calls `unregister()` → removes that App's shortcuts from `globalCoordinator` immediately!
  - When the App becomes `visible` again, `useLayoutEffect` re-runs → re-registers with its preserved `order` (`useState`, line 329) so priority ordering (such as ToastHost Undo `1e9` priority) stays intact.
  - **One subtlety:** `useShortcuts` reads `pathname` via `useLocation()` (`use-shortcuts.ts:334`) to compute `pillarScopeForPath(pathname)`. That stays safe because only the *visible* App's `useLayoutEffect` is registered, and `WorkspaceChrome`'s shared shell shortcuts (`web/src/shell/workspace.tsx:148`) stay mounted outside `<Activity>`.
- **Per-App raw `window.addEventListener('keydown', ...)` listeners:**
  - Verified across every App: `web/src/mail/use-mail-keyboard.ts:201-223`, `web/src/mail/drafts/drafts-view.tsx:425`, `web/src/contacts/use-contacts-shortcuts.ts:191-214`, `web/src/tasks/keys.ts:338`, `web/src/tasks/dialog/use-task-dialog-keyboard.ts:117`, `web/src/calendar/agenda.tsx:788,804,1476`, and `web/src/drive/browser.tsx:829` all attach and remove their listeners inside `useEffect`. Under `<Activity mode="hidden">`, every one of them detaches automatically on hide and re-attaches on reveal.
  - **One check needed:** `web/src/drive/views.tsx:179` attaches a module-level `document.addEventListener('keydown', ...)` once to track `pointerLast` (harmless global input-modality tracker, not App-specific).

### `ResizeObserver`

A full grep of `web/src/` found **14 `ResizeObserver` sites**:

| File | Hook | Behavior under `<Activity mode="hidden">` → `"visible"` | Risk / Fix |
| --- | --- | --- | --- |
| `web/src/notes/notes-page.tsx:96` | `useLayoutEffect` | Disconnects on hide; re-observes `#workspace-main` on reveal (`width > 0` guard) | Safe |
| `web/src/notes/format-bar.tsx:292` | `useLayoutEffect` | Disconnects on hide; re-measures on reveal (`containerWidth <= 0` guard) | Safe |
| `web/src/components/ui/split-pane.tsx:153` | `useEffect` | Disconnects on hide; re-measures `container` & `primaryPane` on reveal | **Guard zero size:** `measureLive()` (`split-pane.tsx:131-141`) returns `{ extent: 0, primary: 0 }` if called while hidden; add `if (box.width <= 0 && box.height <= 0) return null`. |
| `web/src/contacts/contact-list.tsx:412` | `useLayoutEffect` | Disconnects on hide; re-measures viewport height/scrollTop on reveal | **Scroll restore ordering:** must restore `node.scrollTop` *before* `update()` runs so virtualized window doesn't flash row 0. |
| `web/src/contacts/letter-rail.tsx:155` | `useLayoutEffect` | Disconnects on hide; re-measures on reveal | Safe if zero-height guarded |
| `web/src/mail/thread-bar.tsx:674` | `useLayoutEffect` | Disconnects on hide; re-measures bar width on reveal | Safe (already checks width) |
| `web/src/mail/html-body.tsx:409,638` | `useEffect` | Disconnects both `stageObserver` and `docObserver` on hide; re-probes & re-measures `<iframe srcDoc>` on reveal (`nextWidth > 0` guard at line 640) | **Verify `measureNow()` on reveal:** `layoutRef.current` resets to `null` on effect re-run (line 627), triggering one clean re-measure without reloading `srcDoc`. |
| `web/src/calendar/schedule.tsx:303` | `useLayoutEffect` | Disconnects on hide; re-observes sticky day header on reveal | **Scroll reset bug:** line 309-312 runs `useLayoutEffect(..., [])` to restore `scroll.current ?? openingHour`; since `scroll.current` is kept in a ref, this actually *helps* restore Calendar scroll after `display: none`! |
| `web/src/calendar/agenda.tsx:1665` | `useEffect` | Disconnects on hide; re-fits search panel if `searchOpen` on reveal | Safe |
| `web/src/mail/compose/inline-image-bar.tsx:324` | `useLayoutEffect` | Disconnects on hide; `showPopover`/`hidePopover` also cleans up at lines 302-317 | Safe |
| `web/src/calendar/reminder-toasts.tsx:438`, `web/src/tasks/reminder-toasts.tsx:479`, `web/src/mail/compose/send-toast.tsx:225` | `useEffect` | Mounted in `WorkspaceChrome` outside `<Activity>` | Unaffected |
| `web/src/preview/pdf-viewer.tsx:176`, `web/src/preview/file-previewer.tsx:387` | `useEffect` | Lightbox modal overlay | Unaffected |

### `usePhoneHeaderScroll` (`web/src/shell/phone-header-scroll.ts`)

`usePhoneHeaderScroll` is mounted in `WorkspaceChrome` (`web/src/shell/workspace.tsx:73`) **outside** `<Activity>`, watching `window` scroll and capture-phase `scroll` events inside `#workspace-main`, keyed by `scrollResetKey = ${pathname}${searchStr}`:
- On every App switch, `scrollResetKey` changes → `usePhoneHeaderScroll` resets `trackersRef`, sets `innerUserIntent = false`, and reveals the phone Workspace Header (`phone-header-scroll.ts:177-196`).
- Because `innerUserIntent` resets to `false` until the user touches/scrolls/presses a key, programmatic scroll restoration inside a revealed App (`el.scrollTop = saved`) will **not** accidentally hide the phone Workspace Header (`phone-header-scroll.ts:242-246`).
- **Phone caveat:** Because phones scroll the document (`window.scrollY`) rather than inner panes in several Apps (Notes editor, Contacts list, Tasks), switching Apps on phone shares one `window.scrollY`. The App Activity Host must save/restore `window.scrollY` per App on phone (and fix the two phone `:has(...)` header-hiding rules in `notes.css:66` and `mail.css:1186`).

---

## 4. Notes Scroll-to-Bottom Bug: Exact Root Cause & Clean Separation

### Exact code path causing opening a Note to jump to the bottom

Today, Web conflates **returning to the Notes App** with **opening a Note fresh**:

1. **Continuous `localStorage` persistence of per-note cursor and scroll position:**
   - Every time `NoteMarkdownEditor` mounts (`web/src/notes/markdown-editor.tsx:1040-1047`), it attaches `createEditorPositionController` (`web/src/notes/editor-position.ts:20`, `packages/notes-editor-core/src/editor-position.ts:145-417`).
   - Whenever the user scrolls, clicks, types at the end of a note, hides the tab, switches notes (`switchTarget`), or unmounts (`dispose`), the controller calls `flush()` (`packages/notes-editor-core/src/editor-position.ts:192-214`) and writes `{ anchor, head, scrollTop, scrollLeft, topPos, topOffset }` into `localStorage` under `outpost.notes.positions.<userID>` (`web/src/notes/resume.ts:43,115-149`), retaining up to `MAX_EDITOR_POSITIONS = 100` notes (`packages/notes-editor-core/src/position-math.ts:14`) across note switches, App switches, and reloads.
   - `suppressSaveUntilInteraction` is only `true` when `plan.kind === 'title'` (`autoFocusTitle === true`, `markdown-editor.tsx:1043`). For any existing note, simply scrolling down to read to the bottom or adding a line at the end writes that bottom offset permanently into `localStorage`.
2. **Unconditional restoration on every Note open:**
   - When the user later opens that Note (from the Notes list, Unified Search, Drive, or a wikilink without `?line=N`), `NoteMarkdownEditor` calls `resolveInitialPlan(...)` (`web/src/notes/markdown-editor.tsx:994-1010`), which reads `readEditorPosition(userID, itemKey)` from `localStorage` and calls `resolveInitialEditorPosition(...)` (`packages/notes-editor-core/src/position-math.ts:96-129`).
   - `resolveInitialEditorPosition` applies strict precedence: `1. title` → `2. jump (?line=N)` → **`3. remembered`** → `4. default` (`defaultEditorAnchor`, top of note).
   - Because `remembered` wins over `default`, `NoteMarkdownEditor` initializes CodeMirror with `initialSelection = { anchor: plan.anchor, head: plan.head }` at the bottom (`markdown-editor.tsx:1029-1035, 1091-1097`) **and** calls `controller.restore(plan.scrollTop, plan.scrollLeft, anchor)` (`markdown-editor.tsx:1043-1047, 1098-1102`), which dispatches `EditorView.scrollIntoView(clampedPos, { y: 'start', yMargin })` across up to 8 animation frames (`packages/notes-editor-core/src/editor-position.ts:229-277`).
   - On phone, `web/src/notes/notes-page.tsx:366-378` also checks `readEditorPosition(ctx.userID, rememberedKey)?.scrollTop > 0` and suppresses its own `window.scrollTo(0, 0)` so the saved bottom scroll wins there too.
3. **Why this existed:** Commit `6aa393a2a` (#710, locked in by `web/e2e/notes-resume.e2e.ts:127,241-260`) intentionally used one `localStorage` store to solve both App switches (Notes → Mail → Notes) and Note switches (Alpha → Beta → Alpha) before `<Activity>` existed. Because users normally finish reading or typing at the end of a Note, reopening any previously visited Note drops them at the bottom.

### How to separate App-switch preservation from fresh Note open cleanly

| Scenario | Desired behavior | Mechanism |
| --- | --- | --- |
| **Switch Apps (Notes → Mail → Notes)** | Preserve exact open Note, cursor/selection, undo history, and viewport scroll offset | `<Activity>` keeps `NotesPage` + `NoteEditorPane` + `EditorView` alive in memory; on Activity `visible` → `hidden`, snapshot `{ scrollTop, scrollLeft, topPos, topOffset }` in an in-memory ref on `NoteMarkdownEditor` (surviving Chromium's `display: none` scroll reset) and restore via `view.requestMeasure()` + anchor restore on `hidden` → `visible`. |
| **Open a Note fresh** (click another Note in Notes list, Unified Search, Drive, wikilink without `?line=N`, or cold page load) | Always start at the top (`defaultEditorAnchor`, skipping concealed YAML frontmatter and leading `# Title`; `scrollTop = 0`, `scrollLeft = 0`) | Stop reading `outpost.notes.positions.<userID>` for `surface === 'notes' | 'drive'` on fresh open. `resolveInitialEditorPosition` resolves `title` → `jump (?line=N)` → `default` (top of note) and calls `writeEditorScroll(view, 0, 0)`. |
| **Jump to heading / wikilink with `?line=N`** | Scroll and place cursor on line `N` | Existing `jump` precedence (`position-math.ts:109-112`) and `openingLine` effect (`markdown-editor.tsx:1165-1173`) unchanged. |
| **Toggle Styled ↔ Raw (`Cmd/Ctrl+E`)** | Preserve cursor and active line in viewport | Existing `modeCompartment.reconfigure(...)` in place (`markdown-editor.tsx:1138`) unchanged. |
| **Scratchpad (Notes pane & Workbench)** | Preserve scroll/cursor while open or across App switches | Handled by `<Activity>` (Notes Scratchpad) and persistent `Workbench` mount; optionally keep in-session or `localStorage` resume strictly for Scratchpad keys only, never Note keys. |

*Note for implementation:* `web/e2e/notes-resume.e2e.ts` currently asserts at lines 241–260 that switching `Alpha → Beta → Alpha` restores Alpha's deep scroll offset; that test will need to be updated to assert **App switch preserves cursor/scroll, fresh Note switch opens at top**.

---

## 5. Chromium IndexedDB & Multi-Tab Coordination

### Storage quotas, `estimate()`, eviction, and Incognito in Chromium

Primary sources: Chromium's [`storage/browser/quota/quota_settings.cc`](https://source.chromium.org/chromium/chromium/src/+/main:storage/browser/quota/quota_settings.cc), [MDN: Storage quotas and eviction criteria](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria), [MDN: `StorageManager.estimate()`](https://developer.mozilla.org/en-US/docs/Web/API/StorageManager/estimate), and [W3C IndexedDB 3.0](https://w3c.github.io/IndexedDB/).

- **Standard Chromium profile quota:**
  - Global temporary pool: **80% of total disk space** on the profile's volume (`kTemporaryPoolSizeRatio`).
  - Per-origin (storage key) quota: **60% of total disk space** (`kPerHostTemporaryRatio`), shared across IndexedDB, Cache API, and Origin Private File System (OPFS).
  - Because quota is computed from *total* disk size rather than free space, `estimate().quota` can exceed actual free disk space; writes can still fail with `QuotaExceededError` when the physical volume fills up.
- **Chromium Incognito mode:**
  - Stored in-memory only (not persisted to disk) and completely wiped when the last Incognito window closes.
  - Pool size is randomized between **15% and 20% of physical RAM** (`kIncognitoQuotaRatioLowerBound = 0.15`, `kIncognitoQuotaRatioUpperBound = 0.20`), and a single origin receives **`pool_size / 3`** (roughly 5%–6.7% of system RAM, capped internally). On an 8 GiB machine, an origin gets ~400–530 MiB; on a 4 GiB machine, ~200–266 MiB.
- **`navigator.storage.estimate()`:**
  - Returns `{ usage, quota }` as conservative, obfuscated approximations (anti-fingerprinting). Requires a secure context (`https://` or loopback `localhost`/`127.0.0.1` — which matches Outpost's HTTPS policy in `ADR-0002`).
  - Do **not** rely on `estimate()` alone for cache sizing: track an explicit byte budget inside Outpost's IndexedDB metadata store (bounded LRU cap, e.g., 50–100 MiB default per User, dynamically tightened when `estimate().quota` is small, such as Incognito or small VMs).
- **Eviction & `navigator.storage.persist()`:**
  - By default, origins are **best-effort**: under disk pressure, Chromium evicts the **entire origin's storage atomically** (LRU across origins), never deleting half an IndexedDB database.
  - Calling `navigator.storage.persist()` can mark the origin persistent (Chromium grants it silently based on engagement heuristics such as bookmarks, installed PWA, or notification permissions). Even with `persist()`, treat IndexedDB strictly as a **disposable read-through cache** (never the source of truth), and handle cold/evicted DB startup gracefully.
- **Failure modes & resilience:**
  - `QuotaExceededError` (on `put()` or transaction abort): immediately evict oldest LRU cache entries (e.g., email bodies, Drive thumbnails, older note bodies) and retry once; if still failing, degrade cleanly to in-memory TanStack Query cache without surfacing blocking errors.
  - `AbortError` / `InvalidStateError` / `UnknownError` (corrupted LevelDB backing store or browser closing): close handle, log once, and fall back to network reads (with optional one-shot `indexedDB.deleteDatabase` self-heal on open corruption).
  - `onblocked` / `onversionchange`: every open tab **must** attach `db.onversionchange = () => { db.close(); }` (as `web/src/notes/note-recovery.ts:89-92` already does) so schema upgrades or terminal `deleteDatabase()` calls never hang on sibling tabs.
  - **Relaxed durability:** In Chromium, `db.transaction(stores, 'readwrite', { durability: 'relaxed' })` skips per-transaction `fsync` (and is already Chromium's default for IDB), avoiding disk-write stalls during background warm-up bursts ([Chrome Developers: IndexedDB relaxed durability](https://developer.chrome.com/blog/indexeddb-durability-mode-now-defaults-to-relaxed)).

### Multi-tab leader election (`Web Locks` + `BroadcastChannel`) & bfcache / Page Lifecycle failover

Primary sources: [W3C Web Locks API](https://w3c.github.io/web-locks/), [MDN: Web Locks API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API), [MDN: BroadcastChannel API](https://developer.mozilla.org/en-US/docs/Web/API/Broadcast_Channel_API), [Chrome Developers: Page Lifecycle API](https://developer.chrome.com/docs/web-platform/page-lifecycle-api), [web.dev: Back/forward cache (bfcache)](https://web.dev/articles/bfcache).

Note that Outpost already uses `navigator.locks` + `BroadcastChannel` for tab-ID reservation in `web/src/notes/note-recovery.ts:27-70` (including a `BroadcastChannel` fallback when `navigator.locks` is unavailable in non-secure contexts).

**Recommended leader-election protocol for Outpost's Web sync coordinator:**

1. **Per-User exclusive leader lock:**
   - Each signed-in tab attempts `navigator.locks.request(\`outpost:sync-leader:${userID}\`, { mode: 'exclusive' }, async (lock) => { ... })` holding an inner deferred Promise until the tab steps down or closes.
   - Only the lock holder opens the `/api/v1/events` SSE stream, runs `/api/v1/sync/changes?since=<seq>` delta catch-up, and schedules background warm-up writes into IndexedDB.
   - Follower tabs skip opening duplicate SSE streams and warm-up fetches; they read from IndexedDB + listen on `BroadcastChannel(\`outpost:sync:${userID}\`)` for leader broadcasts (`cache.patched`, `sse.event`, `sse.status`, `session.ended`) and invalidate/patch their local TanStack Query cache immediately.
2. **Crash & tab-close failover (automatic):**
   - Per [W3C Web Locks § Termination of Locks](https://w3c.github.io/web-locks/), when a tab closes, crashes, or its document unloads, the browser automatically releases its held lock. The next queued follower tab's `navigator.locks.request(...)` callback fires immediately with zero heartbeat delay.
3. **Tab freeze & bfcache failover (explicit release required!):**
   - **Critical Chromium interaction:** Holding an active Web Lock or open IndexedDB transaction can prevent Chromium from freezing a background tab or placing it into bfcache—or conversely, if a tab *is* frozen / enters bfcache while holding a lock or open SSE connection, follower tabs can stall ([Chrome Developers: Page Lifecycle API](https://developer.chrome.com/docs/web-platform/page-lifecycle-api), [web.dev: bfcache](https://web.dev/articles/bfcache)).
   - **Never attach an `unload` listener** (it disqualifies bfcache).
   - **Handle `freeze` and `pagehide` explicitly:**
     - On `document.addEventListener('freeze', ...)` and `window.addEventListener('pagehide', ...)`: abort the SSE stream, close open IndexedDB handles, and **resolve the leader lock's inner Promise** so the lock releases cleanly and another active tab takes leadership immediately.
     - On `document.addEventListener('resume', ...)` and `window.addEventListener('pageshow', (e) => { if (e.persisted) ... })`: re-open IndexedDB, re-enter the `navigator.locks.request(...)` election queue, and trigger a catch-up read from IndexedDB / leader so any events missed while frozen are reconciled immediately.
   - **Background-tab yielding (optional optimization):** If the leader tab becomes `visibilityState === 'hidden'` while another tab is visible, the visible tab can still work cleanly as a follower (Chromium avoids freezing a tab that holds an active Web Lock and SSE fetch), OR the leader can step down if a visible follower requests leadership over `BroadcastChannel` (`leader.yield`). Keeping the lock until `freeze`/`pagehide` is simpler and avoids SSE churn during quick Alt+Tab switches, while `freeze`/`pagehide` guarantees zero deadlocks.
   - **Plain-HTTP non-loopback fallback:** `navigator.locks` requires a secure context. Outpost enforces HTTPS everywhere except same-machine loopback (`http://localhost` / `http://127.0.0.1` / `http://[::1]`, all of which *are* secure contexts in Chromium!). If `navigator.locks` is ever absent (e.g. legacy `warn` mode on LAN HTTP), fall back to per-tab direct SSE + `BroadcastChannel` cache-invalidation notices (no lock election).

### Cross-tab terminal wipe on sign-out, `401`, or session revocation

Inspecting Outpost's current web client reveals **three gaps** that must be closed for airtight cross-tab terminal wipe:

1. **No global `401` interceptor on `apiClient` today:** `packages/api-client/src/client.ts:30-57` creates `openapi-fetch` with cookie credentials and zero `onResponse` middleware. Today, a session ending only triggers `endSession` (`web/src/api/queries.ts:52-61`) via the SSE stream (`StreamAuthError` on `401`/`403` or `auth.expired` event in `web/src/realtime/events.ts:75,152` → `web/src/realtime/use-workspace-events.ts:24-26`) or explicit Sign out (`web/src/shell/workspace.tsx:151-178`). Adding an `onResponse` middleware to `web/src/api/client.ts` that detects `response.status === 401` (excluding unauthenticated auth endpoints like `/api/v1/auth/login`) guarantees immediate wipe even if SSE was disconnected.
2. **OIDC RP-Initiated Logout bypasses client wipe:** In `web/src/shell/workspace.tsx:156-168`, when OIDC is enabled, Sign out submits a native `<form method="post" action="/api/v1/auth/logout">` without clearing local IndexedDB first (`clearNoteDrafts` only runs in the non-OIDC branch at line 174!). Under IndexedDB caching, **both** built-in and OIDC sign-out must run the terminal wipe *before* submitting the logout form (or before redirecting).
3. **Preventing sibling-tab write resurrection during wipe:**
   - Use an **atomic generation-counter + wipe protocol** (extending the proven pattern already in `web/src/notes/note-recovery.ts:144-179`):
     1. Acquire a short-lived exclusive wipe lock (`navigator.locks.request(\`outpost:cache-wipe:${userID}\`)`), or run inside a single `readwrite` IndexedDB transaction that **increments a per-User `sessionGeneration` key** and clears all object stores for that `userID` (and deletes `outpost-note-recovery` drafts + `localStorage` caches for `userID`).
     2. Every cache write checks `storedGeneration === tabSessionGeneration` inside the same IndexedDB `readwrite` transaction and aborts if mismatched—making it mathematically impossible for a slow background warm-up request in Tab B to write stale data back after Tab A wiped it.
     3. Broadcast `{ type: 'auth.terminal_wipe', userID, reason }` over `BroadcastChannel('outpost:auth')` (plus a `localStorage` storage-event fallback if needed). Every sibling tab immediately aborts in-flight fetches, stops SSE, closes its IndexedDB handle, clears TanStack Query (`endSession`) + Zustand stores, unmounts all kept-alive `<Activity>` Apps (`Workspace` returns `null` when `profileQuery` becomes `null`, `web/src/shell/workspace.tsx:64`), and navigates to `/login`.
     4. For full DB removal (e.g. switching to a different User or after all stores clear), close handles on `onversionchange` and call `indexedDB.deleteDatabase(...)` so no stale schema or space lingers.

---

## 6. Shared Device Sign-In Session Mechanics

### How Outpost web sessions work today (`internal/auth/`, `internal/httpapi/`, `ADR-0002`)

- **Server-side sessions (`internal/auth/sessions.go:118-196, 444-472`):**
  - Stored hashed in SQLite `sessions` with `last_seen_at`, `idle_expires_at`, and `absolute_expires_at`.
  - Default durations (`sessionDurations()`, `sessions.go:456-472`): **30 days sliding idle** (`AuthSessionIdleDays`) and **90 days absolute** (`AuthSessionMaxDays`).
  - `AuthenticateSession` (`sessions.go:138-206`) rejects expired or revoked sessions (`!now.Before(idleExp) || !now.Before(absExp)`), then **slides `idle_expires_at` forward to `now + idleDur`** (capped at `absExp`) on every authenticated request via `TouchSession`.
- **Cookie emission (`internal/httpapi/auth_routes.go:763-781`, `internal/httpapi/oidc.go:113`, `internal/httpapi/auth.go:156`):**
  - `buildSessionCookie` **always emits a persistent cookie** with `Expires: absExp.UTC()` and `MaxAge: int(absExp.Sub(now).Seconds())`, plus `HttpOnly: true`, `SameSite: Lax`, `Path: "/"`, empty `Domain`, and `Secure: true` + `__Host-outpost_session` on HTTPS.
  - Note that `reissueLegacySessionCookieWithClock` (`internal/httpapi/auth.go:136-158`) also calls `buildSessionCookie` with `*cookieExp` (`p.SessionCookieExpiresAt`), and OIDC sign-in (`internal/httpapi/oidc.go:70-118`) creates a session via `svc.FinishOIDC` and emits the same persistent cookie.
- **Sign-in UI (`web/src/account/auth.tsx:50-117`):**
  - Renders built-in password form (`POST /api/v1/auth/login` → optional two-step `POST /api/v1/auth/login/totp` via `mfa_token` challenge) and optional OIDC button (`/api/v1/auth/oidc/start?next=...`).

### The Chromium "Continue where you left off" session-cookie caveat

Under [RFC 6265 § 5.3](https://datatracker.ietf.org/doc/html/rfc6265#section-5.3), omitting `Expires` and `Max-Age` marks a cookie as a "session cookie" that the user agent deletes when the "current session" ends—**but RFC 6265 leaves the definition of session end entirely to the browser**.

In Chromium (Chrome, Edge, Brave, Vivaldi, Arc):
- When the user has **"Continue where you left off"** enabled (or after a browser crash/update restart), Chromium treats restarting the browser as a continuation of the same session and **persists session cookies (`Expires`/`Max-Age` omitted) in its SQLite cookie store and restores them when tabs reopen** ([Chromium Issue #40217179 / #128513](https://issues.chromium.org/issues/40217179), [MDN: Using HTTP cookies](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Cookies#define_the_lifetime_of_a_cookie)).
- **Equally important:** Chromium's session restore **also restores `sessionStorage`** for restored tabs! Therefore, neither a session cookie alone nor a `sessionStorage` flag alone can reliably distinguish "user refreshed the page" from "user closed the browser with Continue where you left off enabled and someone else reopened it 2 minutes later".

### Reliable design for Outpost's always-visible "Shared device" checkbox

To guarantee **(a) zero IndexedDB / persistent browser caching**, **(b) reliable inactivity + browser-close auto sign-out on shared devices**, and **(c) personal browsers with the box unchecked are NEVER automatically signed out**, combine four complementary layers:

1. **Carry `shared_device: boolean` through all three web sign-in paths (server-authoritative):**
   - **Built-in password login:** add optional `shared_device?: boolean` to `POST /api/v1/auth/login` (`internal/auth/login.go`).
   - **Two-step TOTP MFA:** store `shared_device` on `mfa_challenges` so `POST /api/v1/auth/login/totp` inherits the user's checkbox choice without trusting the client to resend it.
   - **OIDC login:** pass `?shared_device=1` on `/api/v1/auth/oidc/start` (validated and stored in `oidc_states` alongside the state token) so the checkbox on `/login` applies identically to OIDC sign-ins—and stays visible above or beside both built-in and OIDC buttons (`web/src/account/auth.tsx:86-116`).
   - **Expose `session.shared_device` (and `session.idle_expires_at`) on `GET /api/v1/me`:** so the web client deterministically knows whether the active session is a Shared Device session (bypassing IndexedDB cache, `outpost.notes.last.*`, `outpost.notes.positions.*`, and `outpost.pillar-mru:*`, and enabling the shared-device lifecycle watcher) without relying on client-only flags that could drift.

2. **Server-side short inactivity TTL + strict activity gating (solves both inactivity AND "Continue where you left off" after a break):**
   - Add `shared_device BOOLEAN NOT NULL DEFAULT 0` to `sessions`.
   - When `shared_device = 1`, `prepareSession` (`internal/auth/sessions.go:416-435`) uses a **short server-enforced inactivity TTL** (e.g., **30 minutes** default, configurable or fixed) and a **short absolute cap** (e.g., **8–12 hours**), instead of 30d/90d.
   - **Critical detail on `TouchSession` (`internal/auth/sessions.go:167-180`):** Background SSE reconnects, polling, or `GET /api/v1/events` must **NOT** slide `idle_expires_at` forward for a `shared_device` session! Otherwise an unattended open tab on a library PC would stay signed in forever. Only genuine interactive API requests (or an explicit debounced user-activity heartbeat driven by pointer/key/scroll events while `document.visibilityState === 'visible'`) should slide `idle_expires_at` on `shared_device` sessions.
   - Personal sessions (`shared_device = 0`) keep their exact existing 30-day sliding / 90-day absolute behavior and are never touched by inactivity timers.

3. **Cookie attributes: omit `Expires` and `Max-Age` ONLY for `shared_device = 1`:**
   - In `buildSessionCookie` (`internal/httpapi/auth_routes.go:763-781`), when `sharedDevice` is `true`, emit `Expires: time.Time{}` and `MaxAge: 0` (session cookie). On standard Chromium profiles without "Continue where you left off" (and in Guest/Incognito profiles), closing the browser drops the cookie immediately.
   - When `sharedDevice` is `false` (personal browser), keep emitting persistent `Expires` + `MaxAge` set to `absExp` exactly as today.

4. **Last-tab / browser-close auto sign-out (closes the "Continue where you left off" gap):**
   - For `shared_device === true` sessions only, coordinate open Outpost tabs using `navigator.locks` (each tab holds a unique `outpost:shared-tab:<sessionId>:<tabId>` lock, or queries `navigator.locks.query()`).
   - **Distinguishing page reload from last-tab / browser close:**
     - On `pagehide` (with `!event.persisted`): if `shared_device === true`, fire a lightweight `fetch('/api/v1/auth/shared-session/closing', { method: 'POST', credentials: 'same-origin', keepalive: true })` (or `navigator.sendBeacon`—note `fetch(..., { keepalive: true })` preserves same-origin `Origin` header required by `verifyCookieCSRF` in `internal/httpapi/auth.go:53`!).
     - Why a short server-side grace window (e.g., **10–15 seconds**) instead of instant logout inside `pagehide`? Because a normal `F5` reload or same-origin full navigation (`window.location.replace`) also fires `pagehide` and opens a fresh page within ~1–3 seconds!
     - If the server records `closing_deadline = now + 15s` when `/shared-session/closing` fires—and **cancels** `closing_deadline` immediately if any tab sends an authenticated request or opens `/api/v1/events` within 15 seconds (such as a sibling tab still open or an `F5` reload completing)—then:
       - **Reload (`F5`)**: survives seamlessly (new page cancels deadline in <1s).
       - **Closing 1 of 2 tabs**: survives seamlessly (remaining tab cancels deadline on next heartbeat / `BroadcastChannel` check, or the closing tab skips the beacon entirely when `navigator.locks.query()` shows another live tab for that session).
       - **Closing the last tab or quitting Chromium (even with "Continue where you left off" enabled!)**: no tab cancels the deadline → 15 seconds later `AuthenticateSession` treats the session as expired/revoked! When Chromium restarts and restores the session cookie, the server returns `401` immediately, and the next person at the shared computer sees `/login`.
     - **Client-side inactivity prompt + logout:** Alongside the authoritative server idle TTL, the web shell runs a local user-activity tracker (only when `session.shared_device === true`, synced across tabs via `BroadcastChannel` so typing in Tab A resets Tab B's idle clock) that shows a quiet warning 2 minutes before expiry and calls `POST /api/v1/auth/logout` when idle time elapses, wiping in-memory state and navigating to `/login`.

### Privacy checklist for Shared Device sessions

When `session.shared_device === true`:
- **Skip IndexedDB completely:** do not open or write to the persistent Workspace read-through cache, and do not write `outpost-note-recovery` drafts (or keep drafts strictly in JS memory, warning the user if offline).
- **Skip `localStorage` user-identifying hints:** do not write `outpost.notes.last.<userID>`, `outpost.notes.positions.<userID>`, `outpost.pillar-mru:<userID>`, or recent-item/recent-search lists to `localStorage`.
- **On sign-in with "Shared device" checked:** proactively purge any pre-existing IndexedDB cache or `localStorage` keys for that `userID` on the browser before entering the Workspace (in case the user forgot to check the box on a prior visit to the same shared machine).

---

## Primary Sources Cited

- **React 19 `<Activity>`:**
  - Official Reference: <https://react.dev/reference/react/Activity>
  - React 19.2 Release Notes: <https://react.dev/blog/2025/10/01/react-19-2>
- **TanStack Router:**
  - `useSearch` Hook: <https://tanstack.com/router/latest/docs/framework/react/api/router/useSearchHook>
  - `useParams` Hook: <https://tanstack.com/router/latest/docs/framework/react/api/router/useParamsHook>
  - `useBlocker` Hook: <https://tanstack.com/router/latest/docs/framework/react/api/router/useBlockerHook>
- **CodeMirror 6 & Tiptap:**
  - CodeMirror 6 Reference (`EditorView.requestMeasure`, `scrollIntoView`): <https://codemirror.net/docs/ref/#view.EditorView.requestMeasure>
  - Tiptap React Integration (`useEditor`, `immediatelyRender`): <https://tiptap.dev/docs/editor/getting-started/install/react>
- **Chromium, MDN, W3C & IETF Specifications:**
  - Chromium Quota Settings source (`storage/browser/quota/quota_settings.cc`): <https://source.chromium.org/chromium/chromium/src/+/main:storage/browser/quota/quota_settings.cc>
  - MDN Storage Quotas & Eviction Criteria: <https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria>
  - MDN `StorageManager.estimate()`: <https://developer.mozilla.org/en-US/docs/Web/API/StorageManager/estimate>
  - Chrome Developers — IndexedDB Relaxed Durability: <https://developer.chrome.com/blog/indexeddb-durability-mode-now-defaults-to-relaxed>
  - W3C IndexedDB 3.0 Specification: <https://w3c.github.io/IndexedDB/>
  - W3C Web Locks API Specification: <https://w3c.github.io/web-locks/>
  - MDN Web Locks API: <https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API>
  - MDN BroadcastChannel API: <https://developer.mozilla.org/en-US/docs/Web/API/Broadcast_Channel_API>
  - Chrome Developers — Page Lifecycle API: <https://developer.chrome.com/docs/web-platform/page-lifecycle-api>
  - web.dev — Back/forward cache (bfcache): <https://web.dev/articles/bfcache>
  - W3C CSSOM View Module: <https://drafts.csswg.org/cssom-view/>
  - Chromium Issue #40051660 (`display: none` scroll offset reset): <https://issues.chromium.org/issues/40051660>
  - RFC 6265 — HTTP State Management Mechanism (§ 5.3 session cookies): <https://datatracker.ietf.org/doc/html/rfc6265#section-5.3>
  - Chromium Issue #40217179 ("Continue where you left off" preserves session cookies): <https://issues.chromium.org/issues/40217179>
  - MDN Using HTTP Cookies: <https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Cookies#define_the_lifetime_of_a_cookie>
- **Outpost Codebase:**
  - `web/package.json`, `web/src/routing/router.tsx`, `web/src/shell/workspace.tsx`, `web/src/shell/pillar-frame.tsx`, `web/src/shell/phone-header-scroll.ts`
  - `web/src/notes/notes-page.tsx`, `web/src/notes/note-editor-pane.tsx`, `web/src/notes/markdown-editor.tsx`, `web/src/notes/resume.ts`, `web/src/notes/editor-position.ts`, `web/src/notes/use-note-session.ts`, `web/src/notes/note-recovery.ts`, `web/src/notes/notes.css`, `web/e2e/notes-resume.e2e.ts`
  - `packages/notes-editor-core/src/editor-position.ts`, `packages/notes-editor-core/src/position-math.ts`, `packages/notes-editor-core/src/editor-buffer.ts`
  - `web/src/mail/mail-page.tsx`, `web/src/mail/shell-slots.tsx`, `web/src/mail/html-body.tsx`, `web/src/mail/compose/editor.tsx`, `web/src/mail/compose/compose-sheet.tsx`, `web/src/mail/compose/reply.tsx`, `web/src/mail/compose/signature-editor.tsx`, `web/src/mail/compose/quoted-original.tsx`, `web/src/mail/mail.css`
  - `web/src/shortcuts/use-shortcuts.ts`, `web/src/mail/use-mail-keyboard.ts`, `web/src/contacts/use-contacts-shortcuts.ts`, `web/src/tasks/keys.ts`, `web/src/calendar/agenda.tsx`, `web/src/calendar/schedule.tsx`, `web/src/contacts/contact-list.tsx`, `web/src/contacts/use-contact-draft-guard.ts`, `web/src/components/ui/split-pane.tsx`
  - `web/src/shell/pillar-bar.css`, `web/src/calendar/calendar.css`, `web/src/tasks/board.css`, `web/src/drive/drive.css`
  - `web/e2e/settings.e2e.ts`, `web/e2e/surface-manifest/index.ts`, `web/e2e/surface-manifest/mail-contacts-notes.ts`
  - `web/src/api/queries.ts`, `web/src/api/client.ts`, `packages/api-client/src/client.ts`, `web/src/realtime/events.ts`, `web/src/realtime/use-workspace-events.ts`, `web/src/realtime/dispatcher.ts`, `web/src/account/auth.tsx`
  - `internal/auth/sessions.go`, `internal/auth/login.go`, `internal/httpapi/auth.go`, `internal/httpapi/auth_routes.go`, `internal/httpapi/oidc.go`
  - `docs/adr/0002-multi-user-auth-and-credential-encryption.md`, `docs/adr/0008-web-ui-shell-navigation-and-design-system.md`
