---
status: accepted
---

# Tasks reach the other Pillars through the Tasks calendar, Add to Tasks and two-way links

Tasks live in their own Pillar ([ADR-0028](0028-tasks-storage-api-and-realtime.md), [ADR-0029](0029-tasks-pillar-ui.md)), but most tasks are about something elsewhere in Outpost: an email to answer, a meeting to prepare for, a Note to finish, a person to chase. This record covers how Tasks show up in Calendar, Mail, Notes, Drive and Contacts, how reminders reach the User, and how links to items in other Pillars survive those items moving.

## Decision

### The Tasks calendar

- **Tasks appear on the Calendar through one built-in, read-only calendar called "Tasks".** It sits in the Calendar sidebar with its own checkbox, works like Birthdays, and is shown by default. Its on/off state is a preference, as Birthdays' is. It has no events of its own and can't be edited, shared or deleted.
- **It shows every open Task and Subtask with a due date,** plus the ones finished that day, crossed out. Tasks with no due date never appear.
- **Every task is the same height as an all-day chip.** A date-only task sits in the all-day strip. A task with a due time sits at that time in the day and week views, still at chip height, so a task never looks like a booked block of time.
- **Clicking a task opens the task dialog over the Calendar.** Its checkbox checks it off.
- **Dragging a task to another day or time is a Snooze.** It changes the current due date, and the reminder moves with it. A repeating task's schedule stays as it was.
- **An overdue task stays on the day it was due, in red.** It doesn't pile up on today, which is the Today view's job.
- **A repeating task shows only its current due date.** The next occurrence appears on the Calendar when it comes back on the Board and in the Task List, as [ADR-0028](0028-tasks-storage-api-and-realtime.md) describes, and not before.

### Reminders

- **A task with a due time reminds at that time by default.** The choices are at the time, or 5, 15, 30 or 60 minutes before, or 1 day before.
- **A date-only task reminds only when the User adds a reminder.** The choices are on the day or the day before, at a set time of day. That time, and which of the two is the default, are User settings, decided in [Design Tasks User Settings and task export](https://github.com/tumbleweedlabs/outpost/issues/572).
- **Task reminders behave exactly like Calendar reminders.** Clicking one opens the task, and × dismisses it. The bell gets a **Tasks** group whose entries have one "Open task" button. Check off and Snooze stay in the task dialog. Nothing in the app has action buttons on reminders today, and if quick actions are ever added, Calendar and Tasks get them together.
- **There is no daily summary.** The Rail badge already shows how many tasks are due today or overdue.

### Add to Tasks

- **Emails, Calendar events, Notes, Drive files and Contacts get an "Add to Tasks" button with two choices:**
  - **New task** opens the Task List's quick-add, filled in with the item's title and a chip linking to the item. The User can change the title or type a date or `#tag` before pressing Enter, and the task lands in Inbox like every quick-add. On a Contact, the quick-add is filled in with "Waiting on @Name" instead.
  - **Add to a task…** opens a small search of open and finished tasks, by title or `T-` number, leaving out archived ones. With nothing typed it lists Today's tasks and the tasks opened most recently. Picking a task adds the item as one of its links and shows a "Linked to T-12 · Undo" toast. On a Contact it adds the Contact as a link, and the User can make them a Waiting On from inside the task.
- **In Mail the button sits in the conversation toolbar** and links to the one message it was used on. Opening that link shows the conversation, scrolled to that message.

### Links in both directions

- **Every item a task links to lists its linked tasks,** each with a checkbox, beside its "Add to Tasks" button:
  - a Note's side panel, next to its related notes
  - an event's popover
  - an email's conversation header
  - a Drive file's details
  - a Contact's page, which also lists the tasks waiting on that Contact
- **"+ Add link" uses the app-wide search** ([ADR-0010](0010-per-pillar-and-unified-cross-pillar-search.md)), extended to take a kind filter and to find Tasks. Results are grouped by kind (Notes, Files, Events, Emails, Contacts, Tasks) with a filter row to narrow them to one. With nothing typed it shows items opened recently. "Browse Drive…" opens the existing Drive picker for files the User would rather find by folder.

### Links that follow emails and events

- **An email link remembers the Mail Account and the message's Message-ID,** the permanent identifier the sender's mail program puts on every email, as well as the current copy's `msg_` ID and the subject, sender and date for display.
  - Outpost gives each stored copy of an email its own `msg_` ID. Filing an email inside Outpost keeps that ID. Filing it in another mail app makes sync store a new copy with a new ID, and the old one stops working. The Message-ID is the same in every folder.
  - **Opening a link tries the stored `msg_` ID first.** If that copy is gone, the server looks for the same Message-ID anywhere in that Mail Account, updates the link to the copy it finds and opens it.
  - **Found only in Trash**, the link shows "In Trash". **Found nowhere**, it shows "Deleted · Re: Invoice from Dana, 3 Dec". It comes back to life if the email reappears, for example when a removed Mail Account is added again.
  - **The tasks linked to an email are looked up by Message-ID,** so they show on every copy of it, in every folder.
  - **An email with no Message-ID** is linked by its `msg_` ID alone.
- **An event link does the same with the event's UID,** the permanent identifier every calendar event carries, so an event moved to another calendar in another app keeps its links.
- **Notes, Drive files, Contacts and Tasks need no fallback.** Their IDs stay the same when they are renamed or moved.

### `[[`, `#` and `@`

- **`[[` in a task's description works as it does in Notes.** `[[Trip plan]]` finds a Note by title, path or alias, with the same autocomplete Notes uses, and `[[T-12]]` opens a task. As [ADR-0028](0028-tasks-storage-api-and-realtime.md) says, these are clickable text, not links of the task.
- **Note files never get task links in their text.** In Obsidian or any other Markdown app a `[[T-12]]` would show as a link to a missing note ([ADR-0012](0012-notes-editor-ux-and-obsidian-markdown-round-tripping.md)). A Note shows its linked tasks through its side panel instead.
- **The Notes editor gets a `#` autocomplete** from the same merged tag list Tasks uses (`GET /api/v1/tags`), so Notes and Tasks suggest the same Tags.
- **`@` finds only Contacts that already exist,** by name or email, and never creates one. People who aren't saved go in Waiting On as plain text. When a Contact is deleted, its chip stays as a greyed last-known name, as deleted links do.

## Tried and dropped

- **Action buttons on task reminders (Check off, Snooze 1 hour, Tomorrow 9:00).** No other reminder or bell entry in Outpost has them, so they would have made Tasks behave differently from Calendar.
- **Timed tasks drawn as slim blocks at their time.** Different heights for timed and date-only tasks gave tasks two looks on the Calendar.
- **Drawing future repeats of a repeating task.** A daily task would fill every day with copies that can't be checked off, and Snooze moves only the current date.
- **"Add to Tasks" as a one-click create with an Undo toast.** It was faster, but the User couldn't fix the title or add a date, and couldn't add the item to a task that already exists.
- **A separate search built only for links.** It would have drifted away from the app-wide search.
- **Linking emails by `msg_` ID alone.** Filing the email in another mail app would have broken the link.

## Consequences

- Unified Search needs a kind filter and a Tasks source, and the header search can start using it.
- Mail, Calendar, Notes, Drive and Contacts each gain an "Add to Tasks" button and a linked-tasks list, so the Tasks build touches every Pillar's UI.
- The server needs a lookup from an item to the tasks that link to it, keyed by Message-ID for emails and UID for events.
- Until Web Push lands ([ADR-0026](0026-web-push-notifications.md)), task reminders appear only while a tab is open, as Calendar reminders do today.
