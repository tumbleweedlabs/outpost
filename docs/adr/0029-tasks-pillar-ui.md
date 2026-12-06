---
status: accepted
---

# Tasks open in a dialog over a minimal Board, with a fixed floating Task List

The Tasks Pillar is a Kanban Board of compact Cards, also viewable as a List. Two layouts were possible. The Board could keep a detail pane beside it, which makes it quick to go from card to card. Or each task could open in a focused dialog over the Board. Tasks picks the dialog and makes up for it with next and previous controls. Everything else follows the shell in [ADR-0008](0008-web-ui-shell-navigation-and-design-system.md) and the storage rules in [ADR-0028](0028-tasks-storage-api-and-realtime.md).

## Decision

### Layout and sidebar

- **The usual Pillar shape:** a toolbar row, a collapsible sidebar and the main area. A Columns / List switch sits in the toolbar.
- **The sidebar** lists Board, then Today, Upcoming, Archive and Trash, then a Tags section with nested tags and counts, as in Notes.
- **Tag filter.** Clicking a tag filters the Board or List to tasks carrying that tag or a tag nested under it, and a chip with × appears in the toolbar. Cmd-clicking a second tag shows tasks with either tag. Anything more complex goes through search.
- **Phones** get List view only, and a task opens full screen.

### Board and Columns

- "+ Column" sits at the end of the Board. Double-click a Column's name to rename it, and drag its header to reorder it. Each header shows a count and a menu with Delete. Done's menu also holds "Archive all done".
- **Quick-add in a Column.** A "+" in each header opens a quick-add box at the top of that Column. Enter adds the card and keeps the box open for the next one. The box understands `#tag`, `@contact`, `[[link]]` and dates like "fri" or "tomorrow 5pm", and those tokens become chips. Text with nothing left once the tokens are taken out, like just `#home`, adds nothing.
- **The Card face** shows:
  - the title
  - one meta row: due date (red when overdue), a priority mark for High and Medium only, a repeat icon, small icons for a description or links, and the `T-` number in faint text at the end
  - up to two tags, then "+N"
  - a finished recurring card waiting in Done shows "Back <date>"
- **Subtasks on the card** are checkbox lines that can be checked off in place. Up to five open ones show, and "+N more" opens the card up to show the rest until you leave the Board. Finished Subtasks are hidden behind a "2/7 done" toggle. The card never scrolls on its own. Subtasks are added in the dialog or by dragging.
- **Blocked cards** stay in their Column, show "Waiting on T-14 · Dana" (with "+N" for more) on a bottom line, and use a new theme colour, the *waiting surface*: a slightly sunken background that works in light and dark mode and with any accent colour. The text stays at full contrast.
- **Dragging:**
  - Dropping between cards moves the card there, with a line marking where it lands.
  - The landing spot comes from the pointer's height across the whole Column, not from the card under it, so crossing the gap between cards or passing over the dragged card never flickers the line. The line is drawn over the layout, so showing it never moves a card. No line shows for a drop that would leave the card where it is, and the dragged card fades while it moves.
  - Holding a dragged card over the middle of another card for about half a second arms "Make subtask". The target card then grows smoothly to show an empty Subtask slot, and shrinks back if you move away. When the system asks for less motion, it grows without animating.
  - **List view drags too.** A row drops between rows, or into another group to change Column, with the same line. Dropping into Done checks the task off. "Make subtask" is Board-only.
  - Every drag has a keyboard or menu way to do the same: `Shift+arrows` to move, and "Make subtask of…" to nest.

### Views

- **Today** lists everything due today or overdue, the same set the Rail badge counts, grouped into Overdue and Today. Subtasks appear on their own lines with their parent's name. Tasks checked off today stay visible, crossed out, until tomorrow.
- **Upcoming** lists tasks waiting to show on the Board, grouped by the day they will show and with the due date beside each. That covers tasks with a future Start date and finished recurring tasks waiting to come back. "Show now" brings one onto the Board early.
- **List** shows the same tasks as rows, grouped by Column in Board order by default, with Done collapsed. It can instead be grouped by due date, priority, tag or nothing, and sorted by manual order, due date, priority or newest. It remembers the choice.
- **Archive** is a list grouped by month finished, with Unarchive. **Trash** is a list with Restore, Delete forever and Empty Trash.

### The task dialog

- **A wide, centred dialog of one fixed size,** about 56rem by 40rem and never more than 85% of the window's height. It stays the same size for every task, so stepping from task to task doesn't make it jump, and its columns scroll on their own. `Esc` or a click outside closes it. Each task has its own address (`/tasks/T-12`), so links and search results open the dialog directly.
- **Left column:**
  - the `T-` number and title
  - the description, in the Notes Markdown editor in a lighter mode
  - the Subtask list with "+ Add subtask"
  - the links, each showing "In Trash" or "Deleted" when that applies, with an × to remove one. "+ Add link" opens a search across Notes, Drive files, events, Emails, Contacts and other Tasks. Typing `[[` in a title and "Add to Tasks" from another Pillar are the other ways in. [ADR-0030](0030-tasks-across-the-pillars.md) covers that search, "Add to Tasks" and the Tasks calendar.
- **Right column:**
  - Column, Due date, Show on Board from, Repeat, Priority, Tags and Waiting On
  - Date fields reuse Calendar's mini-month and quick time entry, and Repeat is a simpler version of Calendar's recurrence editor.
  - Contact, Tag and text blockers each have an × to clear them.
- **Footer:** created and updated dates, and "Done 14 times · last on 2 Dec" for recurring tasks. The menu holds Archive, Delete and Copy link.
- **"Show on Board from"** is the dialog's label for the Start date, because "Start date" reads like when the work must begin. A one-off task takes a date or none. A recurring task offers "Start of the week it's due" (the default) or "N days before due".
- **No Save button.** Every change saves as it is made. Closing after clearing the title puts the old title back, and a new task closed without any text is dropped.
- **Next and previous.** ↑/↓ buttons in the header open the previous or next card in Board order: down a Column, then on into the next one. In a list they follow the list. Inside a Subtask they step through its parent's Subtasks. `j`/`k` and the arrow keys do the same while nobody is typing, and `x` checks off the open task without closing it.
- **Subtasks open in the same dialog** with a breadcrumb back to the parent ("T-12 Plan trip › T-15 Book flights"). `Esc` returns to the parent first, then closes. Dialogs never stack.

### The floating Task List

- **One fixed place: the bottom-right corner.** It can't be dragged or resized. Other floating pieces line up to its left, from the right edge: Task List, Mail composer, then the Activity & Uploads tray. When the window is too narrow for them side by side, the Task List folds to its bar while the composer is open, and comes back when the composer closes.
- **States, copied from the Mail composer:**
  - **Docked:** 320px wide, growing with the list to about 420px tall and then scrolling.
  - **Minimized:** a slim bar reading "Tasks · 3 today", the same size as a minimized composer (320px wide, 42px tall).
  - **Expanded:** a large centred sheet for focused work. It is still a list, with room for each row's Column.
  - **Popped out:** its own browser window.
  - **Hidden.**

  Only one thing is expanded at a time: expanding the Task List sends an expanded composer back to its corner, and the reverse.
- **`]` and the header icon** show or hide it and put the cursor in quick-add. `Esc` steps back one level at a time: it closes an open Task dialog first, then shrinks an expanded list, then returns focus to the page without hiding the list.
- **What it lists:** Today (the default), Upcoming, Inbox or any Column, picked from a menu in its header. Upcoming rows show the day each task comes back ("Shows Dec 8"). Rows never show tags.
- **Quick-add always lands in Inbox.** A task added while another list is showing flashes "Added to Inbox · T-42", which opens the task when clicked. A typed date gives the task a due date.
- **It stays small.** You can quick-add, check off with Undo, and click a task to open the Task dialog over the current Pillar. Each row shows the checkbox, title, due date, and small blocked and repeat icons. Dragging, Subtask expanding and inline editing happen only on the Board. The header has Minimize, Expand, Pop out, Hide and "Open Board".
- **Hidden in the Tasks Pillar.** Going to Tasks hides both the list and the header icon, and `]` does nothing there. Leaving Tasks brings them back as they were.
- **Shown or hidden, and which list it shows, belong to the account** and appear in Settings → Tasks. Docked, minimized or expanded is remembered per device, as the composer's is. A new User starts with it shown and minimized, so the feature is found.
- **Phones** have no floating Task List. Quick-add lives in `+`.

### Settings

- **Settings → Tasks** is a page in the Apps group, between Calendar and Notes. Every Pillar has one.
  - **Auto-archive finished tasks:** on, after 2 weeks. The choices are After 1 week, After 2 weeks, After 1 month and Never.
  - **Reminders**, which set what a new task starts with. Each task can still change its own:
    - Tasks with a time: At the due time (the default), 5, 15, 30 or 60 minutes before, 1 day before, or No reminder.
    - Tasks with only a date: No reminder (the default), On the day, or The day before.
    - Time of day for date-only reminders: 9:00 by default.
  - **Task List:** "Show the Task List" and "List shown" (Today by default). They belong to the account, so every device matches, and the header icon, `]` and the menu in the list's header change these same settings.
- **Settings → Notifications** gets a Tasks section beside Calendar and Mail: desktop notifications, and Count (the default), Dot or Off for the badge on the Tasks icon.
- **Settings → Calendar** holds the switches for the Birthdays and Tasks calendars and the Import section ([ADR-0030](0030-tasks-across-the-pillars.md)).
- **Not settings:** the Columns a Board starts with (always Inbox, To Do, In Progress and Done, then edited on the Board), and "N days before due", which is set on each task.

### Selection, menus and shortcuts

- **Click selects, double-click or `Enter` opens,** on Board cards and List rows. The floating Task List is the exception: it has no selection, so one click opens a task there.
- **The keyboard works from the start.** The arrow keys and `j`/`k` work as soon as the page loads, and the first press selects the first card. `x` keeps the task selected as it moves to Done, so the keyboard isn't lost. Closing the dialog leaves its card selected, or the parent card when a Subtask was open.
- **Selection** is click, Cmd-click and Shift-click, as in Mail, Drive and Notes. The round checkbox only completes a task. With several selected, the toolbar offers Move, Tag, Priority, Due date, Archive and Delete.
- **The right-click menu** on a card or row holds Open, Check off, Move to ▸, Waiting on…, Snooze ▸, Priority ▸, Add tag…, Make subtask of…, Copy link, Copy `T-12`, Archive and Delete. The dialog's menu holds the same items, minus Open.
- **Shortcuts,** customizable like the others:
  - `j`/`k` or ↑/↓ walk every card in Board order, carrying on into the next Column at the end of one. ←/→ jump to the same spot in the next Column. `Enter` opens a card, and `Esc` closes it.
  - `x` checks off, `e` archives, `#` or `Delete` trashes, `b` snoozes (matching Mail), `w` opens "Waiting on…".
  - `Shift+←/→` moves a card between Columns, and `Shift+↑/↓` moves it within a Column.
  - `c` or `n` adds to Inbox.
- **Undo** follows every check-off, move, archive and delete.

## Tried and dropped

- **A detail pane beside the Board.** It makes moving between cards quicker, but it squeezes the Columns. The dialog with next and previous controls gives focus without that cost.
- **A full page per task.** Losing sight of the Board for every edit was too heavy.
- **Nesting on any drop over a card.** Quick drags across the Board would nest cards by accident, so nesting waits for a short pause.
- **A plain grey for blocked cards.** It doesn't adapt to the theme, and it reads as "disabled" when the card is still the User's work.
- **Hatched and warm-tint waiting surfaces.** Both were tried beside the sunken one in the prototype, and the sunken one was picked.
- **A dialog that sizes to each task.** Stepping between tasks made it grow and shrink under the pointer.
- **Tags in the Task List's menu.** Today is the clearest answer to "what do I do now", so the list sticks to Today, Upcoming and Columns. Tag filters live on the Board.
- **Double-click to open in the Task List.** With no selection there, a single click would do nothing.
- **A Task List you can drag anywhere and resize.** It added saved positions and sizes per device for little gain. One fixed corner is easier to find, and it sits beside the composer the way Gmail places several compose windows in a row.
- **A mini Board in the Task List.** Dragging and nesting in a 320px list repeats the Board badly. The list is for capture and checking off.
- **A scroll area inside cards.** It makes a scroll inside a scroll, which is fiddly with a trackpad.
- **A Task List hidden for new Users.** Behind a header icon and `]`, most Users would never find it.
- **Remembering per device whether the Task List shows, and what.** Hiding it on one computer and finding it still showing on another would be surprising.
- **Settings for starting Columns and a default "days before due".** Each would be used once at most, and both are easier to set where they show.
- **Task export.** The Instance backup and the API cover getting tasks out for now. Export and import are left for later.
