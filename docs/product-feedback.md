# Outpost product feedback

## Workspace

### 1. Move the User menu into the Workspace Header

Move the existing User menu from the lower-left corner to the top-right of the Workspace Header. Let Users add a profile picture (with initials as fallback) and use it to open the menu, with a subtle active ring on the avatar while viewing **User Settings** or **Admin**.

Move **User Settings** and **Admin** into the User menu. Show **User Settings** to every User and **Admin** only to Admins. Include **Sign out** in the menu.

[iCloud user menu screenshot for header reference](/home/tumbleweed/Pictures/Screenshots/screenshot-2026-11-28_19-08-58-chromium.png)

### 2. Add a Universal Create split button (`+ New`) to the Workspace Header

Place a single compact **+ New** split button (~30–32px tall on desktop, collapsing to **+** on narrow screens) in the Workspace Header near the notification bell and User menu, replacing per-Pillar primary create buttons across all five Pillars.

- **One-click default + sorted menu:** Clicking the left side of the split button launches the focused Pillar's primary create action in one click (label adapts per Pillar: *Compose*, *Upload*, *New note*, *New event*, *New contact*). In Drive, when viewing a non-folder view (*Recent*, *Starred*, *Shared*, *Trash*), show or ask for the destination folder. Clicking the right chevron opens the full menu with all create actions for the focused Pillar at the top (such as *New Calendar*, *New Address Book*, *New folder*, *Upload folder*, *Today's note*, and *New from template*), followed by a horizontal rule, and then only the single main create action for each unfocused Pillar below.
- **Keyboard shortcuts:** Bind `Ctrl+Alt+N` (`⌘⌥N` on Mac) to open the **+ New** menu from anywhere in the Workspace (even while typing in a text field, avoiding Chromium's reserved `Ctrl+N` and `Ctrl+Shift+N`). Keep single-key `c` (when not typing in a field) to start the active Pillar's default create action in one keystroke (in Drive, defaults to *Upload files* with destination indicator). Also support `create:` inside Unified Search (Workspace #10).
- **Cross-Pillar creation preserves unsaved work:** Picking a create action for an unfocused Pillar switches to that Pillar to create the item. Switching Pillars (via **+ New**, search, the notification bell, or the Navigation Rail) must preserve unsaved drafts in-session across Email, Notes, Calendar, and Contacts without silently dropping edits or blocking with prompts, and show a subtle dot on the Navigation Rail icon for any Pillar holding an unfinished draft. Full browser reloads or tab closes still warn if a Calendar or Contact form has unsaved edits.
- **Direct gestures and quiet collection triggers stay:** Keep direct-manipulation creation (clicking/dragging on the Calendar grid, dragging files into Drive) and small inline **+** icon buttons on sidebar section headers (such as Local calendars, Address Books, Notes folders, and Mail folders).

[iCloud Create New menu screenshot for header reference](/home/tumbleweed/Pictures/Screenshots/screenshot-2026-11-28_19-08-43-chromium.png)

### 3. Add a Show Password button to every password field

Mask passwords by default across every password and secret input in Outpost (including OIDC, Storage Backend secrets, Sync Connection credentials, App Passwords, and SMTP fields), routing them through one shared inline eye-icon toggle. **Show Password** reveals the entered value, and **Hide Password** masks it again without clearing the field or losing focus.

### 4. Move keyboard shortcut hints out of Ctrl+K search

**Ctrl+K** focuses global search and lets Users launch Pillars and actions. Showing keyboard shortcut hints inside the search menu is misleading because typing them enters text into the search field. Remove the shortcut hints from this menu. Keep **Keyboard shortcuts** inside the User menu and add a subtle **?** icon button at the bottom of the Navigation Rail on desktop so shortcuts stay visibly reachable from every Pillar without crowding the Workspace Header.

### 5. Make the `?` keyboard shortcuts card contextual and live

Pressing **?** opens the keyboard shortcuts card as a compact, non-modal panel showing **Global / Navigation** shortcuts alongside **only the currently focused Pillar's shortcuts** (with a link to **User Settings** to view or customize all Pillars). Users should be able to run a shortcut directly while the card is open—running a shortcut immediately closes the card (for example, opening the card with **?** and pressing the Email navigation shortcut jumps to Email), while guarding against destructive single-key actions firing accidentally.

### 6. Replace G-sequence shortcuts with `Alt+Shift+<letter>` shortcuts

Two-key sequences like **G** then **E** (to open Email) feel clunky and fail depending on where the cursor is focused. Standardize Pillar navigation on `Alt+Shift+<letter>` (`Alt+Shift+E` Email, `Alt+Shift+D` Drive, `Alt+Shift+N` Notes, `Alt+Shift+C` Calendar, `Alt+Shift+K` Contacts, `Alt+Shift+S` User Settings), which avoids Chromium's `Alt+D` (address bar) and `Alt+E` (browser menu) conflicts on Linux/Windows and macOS `Option` accent typing.

### 7. Use subtle hover-only scrollbars on content panes and hide them on nav chrome

Hide scrollbars completely on navigation chrome (Navigation Rail, sidebars, toolbars, and horizontal chip strips). On long scrollable content panes (Email lists, Drive tables, Calendar's 24-hour time grid, Notes and Contacts lists), render thin overlay scrollbars that appear only while hovering or scrolling, taking zero permanent gutter space while keeping scroll position visible and Calendar column alignment intact.

### 8. Make Escape clear search and filter inputs before unfocusing

When focus is in a search or filter input, pressing **Escape** clears the field if it contains text, and unfocuses the field if it is already empty (so pressing **Escape** twice clears text and then leaves the field). Do not apply this to general form fields, email subjects, contact editors, or Note bodies so **Escape** never accidentally wipes content a User meant to keep.

### 9. Make list and preview panes resizable in Notes and Contacts

Email lets the User drag to resize the width between the message list and the preview pane. Extract Email's accessible split-pane control into a shared component and give Notes and Contacts the same resizable pane behavior, remembering widths per Pillar.

### 10. Unify search in the Workspace Header

Replace the per-Pillar search bars and the Navigation Rail Search button with a single persistent search bar in the Workspace Header, focused by **Ctrl+K** (collapsing to a Search icon button that opens a full-width search bar on phones below 768px).

- **Option A — floating dropdown + Enter for full Pillar results:** Typing shows a calm floating dropdown without disturbing the open Pillar view, with a visible **`See all in [active Pillar] ↵`** row so pressing **Enter** with no specific hit highlighted reliably opens that Pillar's full results view. Once inside full Pillar results, the query and scope chip stay in the Workspace Header bar and further edits refine results live.
- **Active Pillar first, all Pillars searched (`/` for Pillar-scoped):** **Ctrl+K** searches all five Pillars by default, pinning the active Pillar's hits to the top and showing results from other Pillars below. Pressing **`/`** focuses the same bar pre-scoped to the active Pillar (`In: Email`).
- **Combined search and launcher:** Searches Workspace data first and matches Pillar/action commands below (or via `>`), with no keyboard shortcut hints in the menu (Workspace #4).
- **Scope chips, semantic filters, and `create:`:** Offer a one-click scope chip (`In: Email`) to narrow results to a specific Pillar, plus Gmail/Outlook-style semantic search filters (`has:attachment`, `from:Jenny`) and a `create:` operator. Pillar-specific operators auto-scope to their Pillar so other Pillars don't return zero-hit noise. Typing `create:` autocompletes from the same active-Pillar-first list as **+ New** (Workspace #2), filters live as you type (`create:ev`, `create:cal`), and launches that create flow on **Enter**—optionally pre-filling the title or name from any extra text (such as `create:note Q3 roadmap`). Support both typed operators (with autocomplete) and clickable filter chips inside the full Pillar results view.
- **Cross-Pillar navigation:** Clicking a result from another Pillar switches to that Pillar (preserving any unsaved draft per Workspace #2), opens the item, and closes the search dropdown (browser Back returns to the previous view).
- **Empty state:** Focusing the empty bar shows recent searches and quick Pillar/action links (without shortcut hints).
- **Keyboard cleanup:** Pressing **Escape** once clears the query while staying focused; pressing **Escape** a second time closes the dropdown and unfocuses the bar; pressing **Backspace** on an empty query removes an active Pillar scope chip.

### 11. Add tooltips to every Pillar button and shortcuts to frequent actions

Give every action button in a focused Pillar and the sidebar expand/collapse button a shared hover-and-focus tooltip (displaying its shortcut badge when bound). Assign keyboard shortcuts to frequent Pillar actions rather than forcing obscure bindings onto every low-frequency button.

### 12. Unify Workspace Header geometry, Pillar toolbars, buttons, and iconography

Currently every Pillar arranges its buttons, borders, sizing, and icons differently, with oversized solid/outlined buttons in some Pillars and plain text-only buttons in Contacts. Standardize all five Pillars onto one cohesive system:

- **Full-width Workspace Header above the Navigation Rail:** Span one calm 48px Workspace Header across the full window above the Navigation Rail (Outpost mark on the left, persistent Search in the center, Split **+ New**, notification bell, and User avatar on the right).
- **Single merged Pillar bar (~44px):** Below the Workspace Header, give each Pillar one aligned bar holding the sidebar toggle, Pillar title/context, view switchers, and action icons—aligning list and detail/editor pane headers on that same row in multi-pane Pillars, and letting selection actions temporarily replace the bar so a third horizontal row never stacks.
- **Compact desktop proportions, touch-aware hit targets:** Standardize desktop buttons at ~30–32px tall with light hairline borders where borders are needed, replacing oversized 40–44px desktop buttons. Gate 44px touch targets on `@media (pointer: coarse)` rather than screen width.
- **Borderless icon buttons & clear overflow labels:** Standardize secondary Pillar toolbar actions on compact, borderless icon buttons with visible hover, active, and focus states. Keep **Import** and **Export** labeled inside the `⋯` overflow menu (so arrow icons aren't confused with Upload/Download/Share), and keep visible text labels where an icon alone would be unclear (`Today`, `Day / Work Week / Week`).
- **Unified Lucide iconography:** Bring all five Pillars (including **Contacts**) onto one Lucide icon standard—`16px` at `1.5` stroke in toolbars (`1.75` for 12–14px micro-icons, verifying legibility on 1× displays) and `18px` in the Navigation Rail—with one shared icon vocabulary for recurring actions.

## Email

### 1. Show Email actions inline when space allows

Display Email toolbar actions directly inline in a fixed priority order when reader width allows, and collapse lower-frequency items into the `⋯` overflow menu only when space is constrained.

## Drive

### 1. Move storage usage out of Drive into User Settings + add Notification Bell

Remove the storage-used and usage-by-category displays from the Drive surface and move them into **User Settings**. Add a compact **notification bell** to the Workspace Header (next to the User menu) as the single quiet inbox/history for approaching storage limits (linking to **User Settings**), sync errors, Admin notices, and unacknowledged Calendar reminders. Keep live pop-up toasts (and desktop notifications when enabled) for due Calendar reminders so meetings aren't missed, and keep failed-upload errors inline beside the upload.

### 2. Allow dragging and dropping files into folders + add sidebar `My files` tree

Add a collapsible **My files** folder tree to Drive's sidebar (using the space freed by Drive #1), and let Users drag files smoothly by their name or icon and drop them onto folders in the listing, breadcrumbs, or sidebar tree to move them.

## Notes

### 1. Remove the color band in the Notes editor Raw view

In the **Raw** view of the Notes editor, remove the vertical color band behind the line-number gutter and show only the halftoned line numbers.

### 2. Show body text previews in the Notes list

Note list items currently say "No additional text" after the title when a Note doesn't start with a plain paragraph. Extract a plain-text snippet from the first readable content block after frontmatter and title (including headings, lists, and checklists), similar to Email preview text, and render nothing when a Note is truly empty.

### 3. Align the Notes footer and bottom spacing with the rest of Outpost

Standardize the quiet bottom-of-sidebar settings link across all five Pillars (matching Email's sidebar footer and User Settings #1) and remove the global `3.75rem` bottom padding on `.workspace-main` that leaves dead space below full-height Pillars such as Notes.

### 4. Tighten the Note Folder tree view

The folder tree view in Notes is too spacious and wastes screen real estate. Make desktop tree rows more compact (around 26–28px tall with tighter nesting indent, keeping 44px touch targets on coarse pointers).

## Calendar

### 1. Provide a Calendar out of the box

A newly provisioned Workspace should automatically create one writable local Calendar named **Calendar**, ready to use without setup. Let the User rename or delete it without re-creating it on future sign-ins. Do not backfill or prompt existing Workspaces.

### 2. Add a Work Week view

Offer a **Work Week** view alongside **Week**. Work Week should show Monday through Friday only (stepping 7 days per Previous/Next, and collapsing the view switcher into a compact dropdown on narrow widths).

### 3. Match the Calendar and Contacts Navigation Rail pin button to other Pillars

Calendar and Contacts currently diverge from Email, Notes, and Drive on the Navigation Rail toggle icon, label (**Expand Navigation Rail** vs. **Pin Navigation Rail and Show Labels**), and behavior. Unify all five Pillars onto one Navigation Rail toggle.

## Contacts

### 1. Provide an Address Book out of the box

A newly provisioned Workspace should automatically create one writable local Address Book named **Contacts**, ready to use without setup. Let the User rename or delete it without re-creating it on future sign-ins. Do not backfill or prompt existing Workspaces.

## User Settings

### 1. Keep all preferences in User Settings

Manage all User preferences in **User Settings** (accessible from the User menu), while administrative functions stay in **Admin**. Move Calendar's preferences into a dedicated **Calendar** tab in **User Settings** rather than keeping a separate preferences panel inside Calendar. Standardize a quiet bottom-of-sidebar link in every Pillar that jumps directly to that Pillar's section in **User Settings** (with browser Back returning to the same view).
