# Outpost product feedback — Round 2

## Workspace

### 1. Reorder Pillars in the Navigation Rail

Order the five Pillars in the Navigation Rail as:
1. **Mail**
2. **Calendar**
3. **Contacts**
4. **Drive**
5. **Notes**

### 2. Match the Notes icon in the Navigation Rail to User Settings

Update the **Notes** icon in the Navigation Rail (`BookOpen`) to match the icon used for Notes in **User Settings** (`NotebookPen`).

### 3. Give the Workspace Header action cluster breathing room and a circular Notification Bell

Add spacing between the **+ New** split button, Notification Bell, and User profile avatar so the right side of the Workspace Header feels less cramped. Place the Notification Bell inside a circular button the same size as the User profile avatar.

### 4. Match the User profile tooltip to Pillar tooltips

Replace the browser-native `title` tooltip on the User profile avatar with the same shared Outpost tooltip component used across the Pillars.

### 5. Replace row checkboxes with Click / Ctrl / Shift selection across all Pillars

Remove row checkboxes on desktop across **Mail**, **Drive**, **Notes**, and **Contacts**. Standardize selection on native desktop conventions: single click to select, `Ctrl` (`⌘` on Mac) + click to toggle individual items, and `Shift` + click for range selection, automatically revealing the bulk action bar when multiple items are selected. On touch devices, use a **long-press** to enter multi-select mode so taps toggle items.

### 6. Fix shortcuts invoked while the `?` Keyboard Shortcuts card is focused

Pressing a shortcut shown in the contextual `?` card should trigger that action in the active Pillar instead of falling through to browser defaults (for example, opening `?` in Drive and pressing `Ctrl+A` currently selects all text on the web page instead of selecting all files).

### 7. Double-click sidebar folders to expand or collapse

In every sidebar folder tree across Outpost (**Mail**, **Drive**, and **Notes**), double-clicking a folder that has subfolders toggles it open or closed (without needing to click the disclosure chevron directly).

### 8. Add first-class right-click context menus across all Pillars

Extend Outpost's existing Base UI context menu (currently only on Drive rows and Notes rows) across all actionable items and sidebar collections in every Pillar:
- **Mail:** Right-clicking single or multi-selected messages (for actions such as Reply, Pin, Flag, Mark read/unread, Snooze, Move, Spam, Delete) and Mail sidebar folders.
- **Calendar:** Right-clicking events, empty time slots (*New event*), and sidebar calendars.
- **Contacts:** Right-clicking single or multi-selected contacts and sidebar Address Books/Groups.
- **Drive & Notes:** Right-clicking folders in the sidebar trees (matching the existing list-row menus).

Context menus should be multi-select aware (right-clicking a selected item acts on the whole selection; right-clicking an unselected item targets that item). Keep the native browser right-click menu intact on text inputs, editors, and readable message/note body content (so spellcheck, Copy/Paste, and link actions keep working), with `Shift+Right-Click` available as an escape hatch to the browser menu.

### 9. Remove the bottom-left `?` button from the Navigation Rail and anchor the shortcuts card top-right

Remove the `?` keyboard shortcuts button from the bottom of the Navigation Rail so keyboard shortcuts live solely in the **User menu** (and via pressing `?`). Anchor the contextual keyboard shortcuts card in the **top-right corner** near the User menu—where the cursor already is when clicked—keeping the Navigation Rail clean and distraction-free.

## Email

### 1. Mark spam messages as read

When a User marks a message or conversation as spam, automatically mark it as read at the same time.

### 2. Pin messages to the top of the inbox

Add the ability to **Pin** messages in Mail, kept separate from **Flagged** (which continues to sync over IMAP). Pinned messages sort to the very top of the inbox with a clear theme-colored pin indicator. Moving or deleting a pinned message automatically unpins it.

### 3. Replace the account color dot with a distinct visual tag

Replace the colored dot next to the sender's name with a different visual treatment—such as a small vertical color tag—so it is never confused with an unread-message dot (as in Apple Mail). Show the account tag only in mixed-account Unified views (All Inboxes, Flagged, All Mail), and reserve any dot to the left of the sender strictly for unread messages so it disappears once the message is read.

### 4. Add Compact and Comfortable inbox views with sender avatars

Offer **Compact** and **Comfortable** density modes for the Mail message list. **Compact** stays text-only; **Comfortable** displays a circular sender avatar beside each message, pulling from **Outpost Contacts** photos first, falling back to colored initials, and optionally loading verified **BIMI** brand logos while respecting Outpost's remote-image privacy setting (no Gravatar or third-party avatar lookups).

### 5. Allow dragging messages onto folders, Spam, and Flagged

Let Users drag single or multi-selected messages onto folders, **Spam**, **Trash**, and **Flagged** in the Mail sidebar.

### 6. Allow reordering Mail Accounts

Let Users reorder their connected Mail Accounts in Mail.

### 7. Align folder tree chevrons to the left

Move the Inbox and subfolder expand/collapse chevrons to the left side of each row so they match the account expand chevron and standard tree browsing.

### 8. Fix full-width highlight on the selected message

Make the selected message's background fill span the full width of the message card instead of stopping at the left edge where the checkbox column sat.

### 9. Use Up and Down arrow keys to move message selection

Pressing **Up** or **Down** arrow keys in the Mail message list should change the selected message rather than scrolling the inbox container.

### 10. Auto-focus the To field when composing a new message

Opening a new Mail compose dialog should automatically place cursor focus in the **To** field.

### 11. Polish the compose Send button and remove its inline shortcut hint

Round all four corners of the compose **Send** button (matching the **+ New** split button) instead of leaving the right corners square, and remove the inline `Ctrl+Return` shortcut text from inside the button so it matches the rest of the UI.

### 12. Dim and blur the background when compose is expanded

When a User expands the Mail compose window, dim and blur the rest of the application behind it for distraction-free writing.

### 13. Make Escape close an untouched compose dialog or minimize an edited one

Pressing **Escape** inside the compose dialog should close it immediately when zero keystrokes have been entered, and minimize it when content has been entered.

### 14. Add Empty Trash and Empty Spam actions

Add **Empty Trash** and **Empty Spam** actions to permanently delete all messages in those folders (with a confirmation dialog since permanent deletion cannot be undone). Make both available from the folder's right-click context menu and its `⋯` menu in the Mail sidebar (as well as inside the Trash/Spam view when non-empty). Emptying Spam permanently deletes those messages directly rather than moving them to Trash.

## Drive

### 1. Hide expand chevrons on folders without subfolders

In the Drive sidebar folder tree, hide the expand chevron on folders that do not contain any subfolders.

### 2. Add a `v` keyboard shortcut to move files

Add a move shortcut in Drive (matching Mail's `v` shortcut) that opens a type-to-filter folder picker dialog indexing subfolders so Users can move files quickly from the keyboard.

### 3. Auto-hide the File Uploads / Activity dialog once transfers succeed

Automatically close the **File Uploads / Activity** dialog when all transfers complete without errors. Keep it open only while transfers are still running or when an error needs attention.

## Notes

### 1. Expand drag-and-drop in Notes to match Drive

Bring Notes drag-and-drop up to parity with Drive, including dragging the currently open note, multi-selected notes, and folders into other folders.

### 2. Hide expand chevrons on folders without subfolders

In the Notes sidebar folder tree, hide the expand chevron on folders that do not contain any subfolders.

### 3. Show body preview text in Comfortable view

Keep **Compact** view as it is today, and have **Comfortable** view show one to two lines of body preview text below the main title.

### 4. Keep checklist items rendered when the cursor is at the start of the line in Styled view

Fix a visual bug in Notes **Styled** view where placing the cursor at the beginning of a checklist item causes the checkbox to collapse back into raw `- [ ]` Markdown syntax instead of staying rendered as a checkbox.

[Checklist raw-markdown cursor bug screenshot](/home/tumbleweed/.t3/userdata/attachments/d38cc0ed-82eb-45a9-a7cb-c2cadbee86f3-b03e9230-5720-45cb-accc-9760ad4439ff.png)

### 5. "Show in Drive" should select the file without opening its preview card

Choosing **Show in Drive** from a note's menu currently switches to Drive and opens the file preview card. Instead, it should open the note's folder in Drive and simply select and scroll to the file in the Drive listing.

## Calendar

### 1. First-class URL discovery and meeting link promotion in Calendar events and invites

Detect and linkify every `http(s)` URL inside an event's **Location** and **Description** (in addition to its `URL` field) so links are directly clickable from the Calendar popover, event detail, and Mail invite card, opening safely in a new tab. Promote recognized video meeting links (Zoom, Google Meet, Microsoft Teams, Webex, Jitsi, and `.ics` conference fields such as `CONFERENCE` / `X-GOOGLE-CONFERENCE`) found anywhere on the event into a prominent one-click **Join meeting** button.

*(Also see User Settings #1 for Default Calendar.)*

## Contacts

### 1. Drag contacts onto groups or other Address Books

Let Users drag single or multi-selected contacts onto groups or into another Address Book. When dragging a contact into a different Address Book, ask whether to **Copy** or **Move** it.

## User Settings

### 1. Configure default Mail Account / startup inbox and default Calendar

Add a **Default Mail Account / startup inbox** setting in **User Settings → Mail** (controlling which inbox Mail opens to by default and the default **From** account for new messages) and a **Default Calendar** setting in **User Settings → Calendar** (pre-selected for new events and accepted email invites).

### 2. Add Omarchy-inspired themes (with Light and Dark variants)

Expand Outpost's Appearance palette library with new Omarchy-inspired themes: **Starship**, **Retro 82**, **Lumon**, **Jade Horse**, **Hackerman**, and **Ethereal**, and align existing **Nord** (currently *Nordic Frost*) and **Catppuccin** palettes closely with their Omarchy counterparts. Every theme must ship with both a matched **Light** and **Dark** variant so Light / Dark / System mode works seamlessly across all palettes.

### 3. Register Outpost as the default mail and calendar client

Give Users a first-class way to make Outpost the browser's default handler for email links (`mailto:`) and calendar subscription links (`webcal:`), from **User Settings → Mail** and **User Settings → Calendar**. Email links open a pre-filled compose window; calendar links open the subscribe flow with the address filled in. Browser-level registration only; an installable app is out of scope for this round.

### 4. Desktop notifications when no Outpost tab is open

New-mail notifications and Calendar reminders work today only while an Outpost tab is open. Add Web Push so a User who turns on desktop notifications keeps receiving them with every Outpost tab closed, as long as the browser is running.

## Admin

### 1. Break Admin Monitoring into one graph per metric with Y-axis scales and average lines

Split combined Admin Monitoring charts into individual single-metric graphs (such as separate Processor, Memory, Requests, and Errors graphs, and optionally separate or clearly labeled Bandwidth In/Out) so each chart is immediately readable without decoding overlapping colors. Add a left Y-axis scale to every graph (for example, `0–100%` for CPU) and a horizontal dashed line showing the window average.

### 2. Clear failed Background Jobs and auto-prune job history

Add per-job **Clear** and **Clear all failed** actions in **Admin → Background Jobs** so Admins can dismiss acknowledged failures from the active Failed view, paired with a one-click **Export (JSON/CSV)** button to save failure details before clearing. Auto-prune completed and cleared job records in SQLite after 30 days (matching Outpost's existing log-pruning maintenance jobs, with no separate rotating backup file on disk).
