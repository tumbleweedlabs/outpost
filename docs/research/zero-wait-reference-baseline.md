# Baseline Reference Workspace Latency, SQL Query Plans & Network Bottlenecks

- **Parent map:** [Zero-Wait UX Across Web, Mobile, and Server Architecture & Specification (#1361)](https://github.com/tumbleweedlabs/outpost/issues/1361)
- **Research ticket:** [#1362](https://github.com/tumbleweedlabs/outpost/issues/1362)
- **Measured commit:** `3aa22d302` (`main`)
- **Host environment:** macOS (`darwin/arm64`), Go `modernc.org/sqlite` (pure-Go SQLite), Headless Chromium (`chromium_headless_shell-1255`), production Vite 8.4.0 Web build

---

## Executive Summary

Measuring a live seeded **Reference Workspace** (10,000 emails, 5,000 Drive files, 1,000 Notes, 1,000 Calendar events, 1,000 Contacts, plus realistic Mail Views, Mail VIPs, Tasks, and Calendar reminders) exposed eight primary bottlenecks—including three surprises that code inspection alone would have missed:

1. **Calendar serial pagination (`occurrenceSourceBatch = 16`) is the worst latency multiplier in the product.** Fetching 1 week takes **11** HTTP round-trips, 1 month takes **14** round-trips, and ±6 months takes **95** round-trips (**1,138.2 KB** raw JSON, **167.4 ms** idle, **1,042.1 ms** p95 under stress). Every single page re-scans all 1,000 `calendar_events` rows in SQLite and builds a temporary B-tree sort. On top of that, `/api/v1/calendar/birthdays` paginates **8** more serial round-trips per Calendar load, turning a warm switch to Calendar into **23–31 API requests** (**3.87 s** on Fast 3G, **5.88 s** on Slow 3G).
2. **Notes has a 48×–107× concurrency cliff caused by a Go mutex, not SQLite.** Both `ListNotes?preview=true` (`internal/drive/notes.go:332`) and `POST /api/v1/notes/batch` (`internal/drive/notes_batch.go:51`) hold `s.lockWorkspace(workspaceID)`—an exclusive per-Workspace `sync.Mutex` (`internal/drive/mutation.go:44-63`)—across the entire read transaction. Under 12 concurrent readers, `GET /api/v1/notes?preview=true&limit=50` degrades from **13.74 ms** to **657.97 ms p50 / 915.98 ms p95**, and `POST /api/v1/notes/batch` (50 notes) degrades from **4.15 ms** to **445.29 ms p50 / 707.6 ms p95**.
3. **Every window focus / tab return triggers a 25–43 request refetch storm.** `queryClient` (`web/src/routing/router.tsx:50`) leaves TanStack Query's defaults (`staleTime: 0`, `refetchOnWindowFocus: true`), and `WorkspaceChrome` mounts persistent shell queries (Mail badges, Admin storage notices, reminders) that all refetch on `visibilitychange`. Switching back to the Outpost tab fires **25–27 API requests** on Mail, Drive, Notes, Contacts, and Tasks (**188 KB** on Tasks alone) and **43 API requests** on Calendar.
4. **Warm App switches are never zero-network today (4–23 API requests every time).** `<Outlet />` (`web/src/shell/workspace.tsx:214`) unmounts the previous App on navigation, and `staleTime: 0` refetches every query on remount. Even revisiting an already-loaded Mail View fires 1–2 network requests (`40–44 KB`).
5. **The Go HTTP router sends zero HTTP compression and forces `Cache-Control: private, no-store` everywhere.** `internal/httpapi/router.go:177-190` mounts no gzip or brotli middleware, and no collection endpoint supports `ETag` / `If-None-Match` (`304 Not Modified`). Cold-loading `/mail` downloads **2,316.2 KB uncompressed** across **221 requests** (51 API + 170 Vite chunks), taking **13.34 seconds** on Fast 3G. Large JSON payloads bloat by **6×–14×** on the wire (e.g., Calendar ±6 months is `1,138.2 KB` raw vs `79.3 KB` gzipped; Drive `recursive=true` is `3,003.6 KB` raw vs `490.0 KB` gzipped).
6. **Mail View and Mail VIP list queries ignore their indexes and scan the Workspace's `mail_messages` table.** Contrary to the initial assumption that `lower(trim(m.from_address))` is unindexed, migrations `00124_mail_vips.sql` and `00126_mail_purchases.sql` already define expression indexes (`idx_mail_messages_workspace_from_norm` and `idx_mail_messages_workspace_from_sort`). `CountUnreadVIPMail` uses `idx_mail_messages_workspace_from_norm`, **but** `ListMailViewMessagesBefore`, `ListMailViewConversationHeadsBefore`, `ListVIPMailMessagesBefore`, and `ListVIPMailConversationHeadsBefore` all drive from `idx_mail_messages_ws_sort` to avoid a sort. On sparse views, SQLite walks all 10,000 messages—and in `ListMailViewConversationHeadsBefore`, runs the correlated thread `NOT EXISTS` subquery and `json_each(sr.actions_json)` before even checking `mail_view_memberships`.
7. **Always-on polling fires 34 API requests in 32 idle seconds on `/mail`.** Background intervals include `/api/v1/admin/storage/usage` every **5 s** for Admins (`web/src/admin/storage-queries.ts:12`), `/api/v1/calendar/reminders` every **15 s** (taking **5** serial pages per poll even when 0 reminders are due!), `/api/v1/tasks/reminders` every **15 s**, `/api/v1/me/storage/usage` every **15 s**, and `/api/v1/drive/watch` every **15 s** while on Drive.
8. **SQLite WAL held zero `SQLITE_BUSY` errors under heavy write stress.** Across 5,003 concurrent 25-row write transactions (`2.59 ms` average) alongside 4,227+ concurrent reader requests, `SQLITE_BUSY` was **0**. Current stress slowdowns come from CPU-heavy SQL scans/temp B-trees and the Go-level `lockWorkspace` mutex, not SQLite writer lock exhaustion.

---

## 1. Reference Workspace Fixture & Seeder Gaps

### 1.1 Raw `cmd/outpost-seed` Output

Running `cmd/outpost-seed` with default ADR-0017 flags in a fresh temporary directory produced a **72 MiB** `outpost.db` in **41.0 s** (`peak_heap_bytes: 87.0 MiB`, `sqlite_busy_logs: 0`):

| Domain | Seeded Counts (`outpost-seed` defaults) | Source |
| :--- | :--- | :--- |
| **Email** | 10,000 messages (4,307 Inbox, 659 unread Inbox), 3,987 threads, 6 folders, 2,427 cached blobs, 10,000 FTS rows | `internal/seed/mail.go:42-50` |
| **Drive** | 5,000 files, 68 folders (5 root folders), 6,068 `drive_items` total, 6,068 FTS rows | `internal/seed/seed.go:30`, `drive_notes.go` |
| **Notes** | 1,000 `.md` notes, 1,000 `note_metadata` rows (1,000/1,000 with cached `preview_markdown`), 1,000 FTS rows | `internal/seed/seed.go:31`, `drive_notes.go` |
| **Calendar** | 1,000 events across 4 Calendars (150 recurring, 235 with `ATTENDEE`, **0 with `VALARM`**), 1,000 FTS rows | `internal/seed/calendar_contacts.go:74-240` |
| **Contacts** | 1,000 contacts across 3 Address Books (`Contacts`: 0, `Personal`: 500, `Work`: 500), 8 Contact Groups, ~200 birthdays | `internal/seed/calendar_contacts.go:275-470` |
| **Tasks** | **0** | Not seeded in `seed.Run` (`internal/seed/seed.go:154-260`) |
| **Mail Views / Rules / VIPs** | **0** `mail_view_memberships`, **0** `mail_rules`, **0** `mail_vips` | Synthetic `fakemail` lacks view headers; no rules/VIPs created |
| **Sync log** | 9,307 `workspace_changes` rows | Auto-appended during seed |

### 1.2 Seeder Gaps Found (and Augmented Benchmark Fixture)

Because default `outpost-seed` leaves **Tasks**, **Mail Views**, **Mail Rules**, **Mail VIPs**, and **Calendar `VALARM`s** empty (and leaves the default `Contacts` Address Book at 0 rows), running benchmarks against a raw seed silently misses several critical hot paths.

For all measurements below, we cloned the seeded data directory and added realistic load on top of the exact 72 MiB Reference Workspace:
- **Built-in Mail Views**: populated `mail_view_memberships` for Inbox messages (`notifications`: ~860, `newsletters`: ~860, `purchases`: ~430, `invites`: ~215).
- **Rule-backed Mail Views**: 4 enabled `mail_rules` with `show_as_view = 1` (2 Inbox-only, 1 `archive` rule with ~600 archived memberships, 1 `move_to_folder` rule with ~500 filed memberships) so `json_each(sr.actions_json)` executes on live data.
- **Mail VIPs**: 30 VIPs (25 Contact-backed VIPs whose vCards include the top 10 real senders from `mail_messages`, plus 5 raw-email VIPs).
- **Tasks**: 300 active top-level Tasks across the 4 default Stages + 50 Subtasks + 200 Archived Tasks (with Tags, Priorities, due dates, start dates, and 50 active reminders).
- **Calendar `VALARM`s**: added `BEGIN:VALARM` (`TRIGGER:-PT15M`) to 50 recurring and 100 timed events so reminder polling hits real multi-page batches.

---

## 2. Go Server Hot Read Paths: Timings, Payloads & SQL Query Plans

### 2.1 Live Benchmark Summary (Idle vs. Stress/Load)

- **Condition 1 (Idle / Low-Traffic):** Single authenticated client on loopback (`127.0.0.1`), 25 iterations per endpoint (7 iterations for multi-page full snapshots) after warmup.
- **Condition 2 (Stress / Load):** 12 concurrent authenticated reader goroutines continuously hitting mixed Mail/Calendar/Contacts/Tasks/Drive/Notes endpoints **simultaneously** with a background writer committing 25-row `workspace_changes` batches in `WriteTx` every 5 ms (**5,003 commits**, `2.59 ms` mean commit time, **4,227** background reader requests completed, **0** `SQLITE_BUSY` log lines).

| Endpoint | Pages | Items | Raw KB | Gzip KB (ratio) | Idle p50 / p95 (ms) | Stress p50 / p95 (ms) | `Cache-Control` / `ETag` / `Encoding` |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| **Mail** `GET /api/v1/mail/views` | 1 | 9 | 1.4 | 0.4 (3.5×) | 14.55 / 15.73 | 74.55 / 179.85 | `private, no-store` / none / none |
| **Mail** `GET /conversations?folder_id={inbox}` | 1 | 50 | 40.0 | 5.4 (7.4×) | 25.73 / 30.72 | 143.92 / 164.08 | `private, no-store` / none / none |
| **Mail** `GET /views/notifications/conversations` | 1 | 50 | 40.1 | 5.5 (7.3×) | 13.18 / 14.78 | 61.33 / 65.36 | `private, no-store` / none / none |
| **Mail** `GET /views/notifications/messages` | 1 | 50 | 46.1 | 6.0 (7.7×) | 2.27 / 3.02 | 8.25 / 9.13 | `private, no-store` / none / none |
| **Mail** `GET /views/{rule}/conversations` (`json_each`) | 1 | 50 | 41.2 | 5.5 (7.5×) | 17.05 / 18.13 | 81.76 / 86.15 | `private, no-store` / none / none |
| **Mail** `GET /views/vip/conversations` (30 VIPs) | 1 | 50 | 40.0 | 5.4 (7.4×) | 11.97 / 13.91 | 86.04 / 142.70 | `private, no-store` / none / none |
| **Mail** `GET /views/vip/messages` (30 VIPs) | 1 | 50 | 46.1 | 5.4 (8.5×) | 1.59 / 2.53 | 10.88 / 45.00 | `private, no-store` / none / none |
| **Calendar** `GET /occurrences` (1 week, full) | **11** | 47 | 28.4 | 3.6 (7.9×) | 18.73 / 20.75 | 99.18 / 113.46 | `private, no-store` / none / none |
| **Calendar** `GET /occurrences` (1 month, full) | **14** | 185 | 109.7 | 9.2 (11.9×) | 24.94 / 26.40 | 149.06 / 250.50 | `private, no-store` / none / none |
| **Calendar** `GET /occurrences` (±6m, 4×91d) | **95** | 2,045 | **1,138.2** | **79.3 (14.4×)** | **167.38 / 171.83** | **896.95 / 1,042.12** | `private, no-store` / none / none |
| **Calendar** `GET /reminders` (15m poll, 0 due) | **5** | 0 | 0.6 | 0.2 (3.0×) | 13.87 / 15.39 | 54.20 / 96.98 | `private, no-store` / none / none |
| **Contacts** `GET /address-books` | 1 | 3 | 0.6 | 0.3 (2.0×) | 0.41 / 0.74 | 2.65 / 5.47 | *omitted* / none / none |
| **Contacts** `GET /contacts/index` (all 1,000) | 1 | — | 2.9 | 0.9 (3.2×) | 0.74 / 1.40 | 3.46 / 9.84 | *omitted* / none / none |
| **Contacts** `GET /contacts?sort=first&limit=50` | 1 | 50 | 17.1 | 2.3 (7.4×) | 0.89 / 1.63 | 5.80 / 12.35 | *omitted* / none / none |
| **Contacts** `GET /contacts/{id}` | 1 | 1 | 0.9 | 0.5 (1.8×) | 0.28 / 0.66 | 1.45 / 4.90 | *omitted* / **ETag** / none |
| **Tasks** `GET /tasks/columns` | 1 | 4 | 1.0 | 0.3 (3.3×) | 0.51 / 0.83 | 2.21 / 4.62 | `private, no-store` / none / none |
| **Tasks** `GET /tasks/counts` | 1 | — | 0.1 | 0.1 (1.0×) | 0.43 / 0.75 | 2.69 / 6.42 | `private, no-store` / none / none |
| **Tasks** `GET /tasks?view=board` (full) | 2 | 270 | **174.5** | **16.6 (10.5×)** | 6.01 / 6.99 | 19.77 / 35.46 | `private, no-store` / none / none |
| **Tasks** `GET /tasks?view=today` | 1 | 135 | 77.6 | 7.4 (10.5×) | 2.59 / 3.48 | 9.44 / 24.22 | `private, no-store` / none / none |
| **Tasks** `GET /tasks?view=upcoming` | 1 | 30 | 18.8 | 1.9 (9.9×) | 1.64 / 2.51 | 5.18 / 9.76 | `private, no-store` / none / none |
| **Tasks** `GET /tasks/reminders` (15m poll) | 1 | 0 | 0.0 | 0.1 | 0.45 / 1.06 | 2.26 / 3.82 | `private, no-store` / none / none |
| **Drive** `GET /drive/items` (root, all) | 1 | 5 | 1.3 | 0.4 (3.3×) | 3.57 / 4.44 | 31.37 / 42.99 | `private, no-store` / none / none |
| **Drive** `GET /drive/items` (root, `folders_only`) | 1 | 5 | 1.3 | 0.4 (3.3×) | 3.49 / 4.05 | 31.11 / 37.44 | `private, no-store` / none / none |
| **Drive** `GET /drive/items?recursive=true` (p1, 500) | 1 | 500 | 245.1 | 32.5 (7.5×) | 3.98 / 5.03 | 12.76 / 28.54 | `private, no-store` / none / none |
| **Drive** `GET /drive/items?recursive=true` (all 6,068) | 7 | 6,068 | **3,003.6** | **490.0 (6.1×)** | 50.32 / 51.12 | 149.90 / 155.01 | `private, no-store` / none / none |
| **Notes** `GET /notes/folders` | 1 | 1 | 0.7 | 0.3 (2.3×) | 12.08 / 13.19 | **119.30 / 143.98** | `private, no-store` / none / none |
| **Notes** `GET /notes?preview=true&limit=50` (SQLite cache) | 1 | 50 | 37.9 | 4.1 (9.2×) | 13.74 / 14.57 | **657.97 / 915.98** | `private, no-store` / none / none |
| **Notes** `GET /notes?preview=true&limit=50` (SSD fallback) | 1 | 50 | 37.9 | 4.1 (9.2×) | 9.89 / 10.97 | — | `private, no-store` / none / none |
| **Notes** `POST /notes/batch` (50 notes) | 1 | 50 | 63.2 | 7.5 (8.4×) | 4.15 / 4.89 | **445.29 / 707.60** | `private, no-store` / none / none |
| **Notes** `POST /notes/batch` (100 notes) | 1 | 100 | 126.4 | 13.8 (9.2×) | 8.27 / 8.57 | **273.11 / 335.50** | `private, no-store` / none / none |
| **Sync** `GET /sync/changes?since=0&limit=200` | 1 | 200 | 43.0 | 4.4 (9.8×) | 0.85 / 1.29 | 1.16 / 2.60 | *omitted* / none / none |

---

### 2.2 Mail Views & Mail VIP (`internal/mail/views.go`, `internal/mail/vips.go`, `mail_views.sql`, `mail_vips.sql`)

#### Observed Query Plans (captured via `modernc.org/sqlite` `EXPLAIN QUERY PLAN`)

**1. `CountUnreadMailViews` (`internal/db/queries/mail_views.sql:113-141`)**
```text
SEARCH v USING COVERING INDEX idx_mail_view_memberships_view_source (workspace_id=?)
SEARCH m USING INDEX sqlite_autoindex_mail_messages_3 (workspace_id=? AND id=?)
SEARCH f USING INDEX sqlite_autoindex_mail_folders_3 (workspace_id=? AND id=?)
CORRELATED SCALAR SUBQUERY 1
  SEARCH sr USING INDEX sqlite_autoindex_mail_rules_1 (id=?)
  SCAN sa VIRTUAL TABLE INDEX 1:
USE TEMP B-TREE FOR count(DISTINCT)
USE TEMP B-TREE FOR count(DISTINCT)
```
Every unread non-Inbox membership for a Mail Rule-backed view parses `sr.actions_json` via `json_each` row-by-row, and SQLite allocates two temporary B-trees for `COUNT(DISTINCT m.id)` and `COUNT(DISTINCT thread_id)`. Combined with `resolveWorkspaceVIPsTx` + `CountUnreadVIPMail`, `GET /api/v1/mail/views` (`internal/mail/views.go:496-565`) takes **14.55 ms** idle and **74.55 ms p50 / 179.85 ms p95** under stress—and the same logic runs on every SSE `publishViewCounts` event (`internal/mail/views.go:584-656`).

**2. `ListMailViewMessagesBefore` & `ListMailViewConversationHeadsBefore` (`internal/db/queries/mail_views.sql:153-253`)**
```text
-- ListMailViewConversationHeadsBefore (Rule-backed view):
SEARCH m USING INDEX idx_mail_messages_ws_sort (workspace_id=? AND (sort_at,id)<(?,?))
CORRELATED SCALAR SUBQUERY 3
  SEARCH n USING INDEX idx_mail_messages_thread (workspace_id=? AND thread_id=? AND sort_at>?)
  SEARCH nv USING INDEX sqlite_autoindex_mail_view_memberships_1 (workspace_id=? AND view_id=? AND message_id=?)
  SEARCH nf USING INDEX sqlite_autoindex_mail_folders_3 (workspace_id=? AND id=?)
  CORRELATED SCALAR SUBQUERY 2
    SEARCH sr USING INDEX sqlite_autoindex_mail_rules_1 (id=?)
    SCAN sa VIRTUAL TABLE INDEX 1:
SEARCH f USING INDEX sqlite_autoindex_mail_folders_3 (workspace_id=? AND id=?)
CORRELATED SCALAR SUBQUERY 1
  SEARCH sr USING INDEX sqlite_autoindex_mail_rules_1 (id=?)
  SCAN sa VIRTUAL TABLE INDEX 1:
SEARCH v USING COVERING INDEX idx_mail_view_memberships_view_source (workspace_id=? AND view_id=? AND source=? AND message_id=?)
```
**Key finding:** SQLite chooses `idx_mail_messages_ws_sort` to satisfy `ORDER BY m.sort_at DESC, m.id DESC LIMIT 51` instead of driving from `mail_view_memberships`. Worse, in `ListMailViewConversationHeadsBefore`, SQLite places the `mail_view_memberships` join **last** (node 254), *after* running the `NOT EXISTS` thread subquery (node 34) and the folder + `json_each` rule subquery (nodes 177–232) on candidate rows from `mail_messages`.
- When a Mail View is dense (~860 matches), it stops early after scanning ~300–500 messages (**13.18 ms** idle for `notifications`, **17.05 ms** for a Rule View).
- When a Mail View is **sparse** (0–10 matches out of 10,000 messages), SQLite walks **all 10,000 rows** in `mail_messages`. Measured directly in `sqlite3`, a 0-match Rule View takes **26.3 ms** in C SQLite (~45–60 ms in pure-Go `modernc.org/sqlite`) to return an empty page.
- In addition, `ListViewConversations` (`internal/mail/views.go:810-926`) runs 2–3 follow-up batch queries (`ListMailConversationStats`, `listThreadDraftSummariesTx`, and for Rule Views `ListMailTriageMessagesByThreads`), explaining why conversation lists take **13.18–17.05 ms** vs **2.27 ms** for flat `ListViewMessages`.

**3. Mail VIP (`internal/mail/vips.go:151-201`, `internal/db/queries/mail_vips.sql:72-134`)**
- **Correction to initial hypothesis:** `lower(trim(m.from_address))` is **not** unindexed. Migrations `internal/db/migrations/00124_mail_vips.sql:34` and `00126_mail_purchases.sql:26` create:
  - `idx_mail_messages_workspace_from_norm ON mail_messages(workspace_id, lower(trim(from_address))) WHERE is_draft = 0`
  - `idx_mail_messages_workspace_from_sort ON mail_messages(workspace_id, lower(trim(from_address)), sort_at DESC, id DESC) WHERE is_draft = 0 AND from_address <> ''`
- `CountUnreadVIPMail` **does use** `idx_mail_messages_workspace_from_norm`:
  ```text
  USE TEMP B-TREE FOR count(DISTINCT)
  USE TEMP B-TREE FOR count(DISTINCT)
  SEARCH m USING INDEX idx_mail_messages_workspace_from_norm (workspace_id=? AND <expr>=?)
  LIST SUBQUERY 1
    SCAN json_each VIRTUAL TABLE INDEX 1:
  SEARCH f USING INDEX sqlite_autoindex_mail_folders_3 (workspace_id=? AND id=?)
  ```
- **However, `ListVIPMailMessagesBefore` and `ListVIPMailConversationHeadsBefore` completely ignore `idx_mail_messages_workspace_from_sort`:**
  ```text
  SEARCH m USING INDEX idx_mail_messages_ws_sort (workspace_id=? AND (sort_at,id)<(?,?))
  LIST SUBQUERY 1
    SCAN json_each VIRTUAL TABLE INDEX 1:
    CREATE BLOOM FILTER
  CORRELATED SCALAR SUBQUERY 3
    SEARCH n USING INDEX idx_mail_messages_thread (workspace_id=? AND thread_id=? AND sort_at>?)
    LIST SUBQUERY 2
      SCAN json_each VIRTUAL TABLE INDEX 1:
      CREATE BLOOM FILTER
    SEARCH nf USING INDEX sqlite_autoindex_mail_folders_3 (workspace_id=? AND id=?)
  SEARCH f USING INDEX sqlite_autoindex_mail_folders_3 (workspace_id=? AND id=?)
  ```
  Because `IN (SELECT value FROM json_each(?))` produces multiple lookup keys, SQLite cannot satisfy `ORDER BY m.sort_at DESC, m.id DESC` from `idx_mail_messages_workspace_from_sort` without a sort, so it falls back to walking `idx_mail_messages_ws_sort` across the entire Workspace (**11.7 ms** in C SQLite for a sparse 1-email VIP returning 0 rows).
- **Per-request vCard parsing overhead:** Every call to `ListViews`, `listViewCounts`, `ListViewMessages("vip")`, and `ListViewConversations("vip")` calls `resolveWorkspaceVIPsTx` (`internal/mail/vips.go:151-196`), which executes `ListMailVIPRowsWithContacts` (`mail_vips.sql:3-20`) pulling the full raw `contacts.card` text (including any base64 embedded photos) and parses every VIP Contact's vCard in Go via `contacts.Project(card)` (`internal/mail/vips.go:72`).

---

### 2.3 Calendar (`internal/calendar/occurrences.go`, `reminders_store.go`, `calendar.sql`, `calendar_birthdays.go`)

**Observed Query Plans:**
```text
-- ListCalendarOccurrenceSources (internal/db/queries/calendar.sql:55-60):
SEARCH calendar_events USING INDEX calendar_event_workspace_uid (workspace_id=?)
USE TEMP B-TREE FOR ORDER BY

-- ListCalendarReminderSources (internal/db/queries/calendar_reminders.sql:4-18):
SEARCH calendar_events USING INDEX calendar_event_workspace_uid (workspace_id=?)
CORRELATED SCALAR SUBQUERY 1
  SEARCH c USING INDEX sqlite_autoindex_calendars_1 (id=?)
USE TEMP B-TREE FOR ORDER BY
```

**Four compounding bottlenecks:**
1. **No `(workspace_id, id)` index + `OR recurring = 1` prevents indexed range scans.** `calendar_events` has `calendar_agenda (workspace_id, starts_at, id)` and `calendar_event_workspace_uid (workspace_id, uid)`, but no `(workspace_id, id)` index. Combined with `AND (recurring = 1 OR (starts_at < ? AND ...))`, SQLite scans **all 1,000 events** in the Workspace via `calendar_event_workspace_uid`, filters in memory, and builds a **`TEMP B-TREE FOR ORDER BY id`** on **every single page**.
2. **`occurrenceSourceBatch = 16` (`internal/calendar/occurrences.go:15`, `219`) multiplies that scan by 11×–95×.** Both `ListOccurrences` and `ListReminders` (`internal/calendar/reminders_store.go:41`) cap each HTTP response at 16 source events—even when the client requests `limit=50` or `limit=200` and even when recurring events produce 0 occurrences in the requested week:
   - **1 week** (47 occurrences): **11 HTTP pages** (`18.73 ms` idle, `99.18 ms` stress; **1.65 s** of pure RTT at 150 ms latency).
   - **1 month** (185 occurrences): **14 HTTP pages** (`24.94 ms` idle, `149.06 ms` p50 / `250.5 ms` p95 stress; **2.1 s** of pure RTT at 150 ms).
   - **±6 months** (4 × 91-day calls, since `calendarOccurrenceInput` caps each call at 93 days in `internal/httpapi/calendar_occurrences.go:15`): **95 HTTP pages**, 2,045 occurrences, **1,138.2 KB** raw (`79.3 KB` gzip), **167.38 ms** idle / **1,042.12 ms p95** under stress (~95,000 rows scanned in SQLite for a 1,000-row table!).
   - **15-second reminder poll (`GET /api/v1/calendar/reminders`)**: with 50 recurring `VALARM` events, every poll executes **5 serial HTTP pages** (`13.87 ms` idle, `96.98 ms` p95 stress) just to return **0** due reminders. Each page also runs `LIKE '%BEGIN:VALARM%'` + 4 nested `replace()` calls over raw iCal strings (`calendar_reminders.sql:14-17`).
3. **Per-page attendee & calendar N+1 queries (`internal/calendar/occurrences.go:54-118`).** For every 16-row batch, `occurrenceAttendeeAddressesTx` re-queries `AccountAddressTx` + `GetCalendar` for each distinct Calendar in the batch (up to 6 queries/page), runs an individual `GetCalendarEventInvitation` query for every event containing `ATTENDEE` (~4–6 queries/page; 235 total across the Workspace), and calls `workspaceSelfAddressesTx` once per page whenever any event has an attendee. Across ±6 months (95 pages), this adds **~900+ redundant SQL queries**.
4. **Birthdays pagination (`internal/httpapi/calendar_birthdays.go:29-54`).** `GET /api/v1/calendar/birthdays` scans Contact cards in 50-row pages (`Follow next_cursor even if a page has no matching birthdays`), adding **8 serial HTTP round-trips** to every Calendar Week/Month/Agenda load on a 1,000-Contact Workspace.

---

### 2.4 Contacts, Tasks, Drive, and Notes

#### Contacts (`internal/contacts/index.go`, `contacts_store.go`, `contacts.sql`)
- **Query plans are clean:** `ListWorkspaceContactIndexFirstName` and `ListWorkspaceContactsFirstName` use `contacts_workspace_sort_first` (and `contacts_sort_first` when scoped to an Address Book) with **no temp B-tree**.
- **Timings are already fast:** `/address-books` (`0.41 ms`), `/contacts/index` across all 1,000 contacts (`0.74 ms` idle, `3.46 ms` stress, `2.9 KB` raw), directional window page 1 (`0.89 ms` idle, `17.1 KB` raw), and `/contacts/{id}` (`0.28 ms` idle).
- **Caching gap:** Contacts list/index endpoints emit no `Cache-Control` header and no `ETag`; `/contacts/{id}` sets an `ETag` (`internal/httpapi/contacts.go:175`) but does not honor `If-None-Match` (`304`).

#### Tasks (`internal/tasks/list.go`, `recurrence.go`, `tasks.sql`, `task_reminders.sql`)
- **Query plans:**
  ```text
  -- ListWorkspaceActiveTasks (tasks.sql:165-171):
  SEARCH tasks USING INDEX idx_tasks_workspace_deleted (workspace_id=? AND deleted_at=?)
  USE TEMP B-TREE FOR ORDER BY

  -- CountTasksToday (tasks.sql:187-210):
  SEARCH t USING INDEX idx_tasks_workspace_due (workspace_id=? AND due_date>? AND due_date<?)
  CORRELATED SCALAR SUBQUERY 1
    SEARCH p USING INDEX sqlite_autoindex_tasks_1 (id=?)

  -- ListTaskReminderCandidates (task_reminders.sql:2-29):
  SEARCH t USING INDEX idx_tasks_workspace_due (workspace_id=? AND due_date>? AND due_date<?)
  USE TEMP B-TREE FOR LAST 2 TERMS OF ORDER BY
  ```
- **In-memory filtering & full-board fetches:** `ListTasks` (`internal/tasks/list.go:181-311`) loads **all** active Tasks for the Workspace (`ListWorkspaceActiveTasks`) into Go, filters for `board`/`today`/`upcoming` in memory, sorts in Go, and then slices the page. `enrichTaskResourcesTx` (`internal/tasks/recurrence.go:810-828`) batches tags, links, Waiting On blockers, follow metadata, and completion summaries without N+1 queries, so 300 active + 50 subtasks stays quick (`6.01 ms` idle / `19.77 ms` stress for full Board). However, the Board payload is **174.5 KB uncompressed** (`16.6 KB` gzip = **10.5×**), and Web's `taskListQuery` (`web/src/tasks/api/queries.ts:138-162`) paginates all pages eagerly into memory—while `TaskReminderToasts` (`web/src/tasks/reminder-toasts.tsx:201-207`) *also* fetches every active Task on initial Workspace mount (even when landing on `/mail`) solely to compute `follow_event_deleted` Bell notices!

#### Drive (`internal/drive/view_listing.go`, `drive_views.sql`, `web/src/drive/`)
- **Folder view vs. `recursive=true` query plans:**
  ```text
  -- ListVisibleDriveViewChildren (drive_views.sql:2-27):
  SEARCH drive_items USING INDEX drive_items_listing (workspace_id=? AND parent_id=? AND (sort_key,id)>(?,?))
  CORRELATED SCALAR SUBQUERY 1 (drive_stars)
  CORRELATED SCALAR SUBQUERY 2 (COUNT(*) direct children via drive_items_parent)
  CORRELATED SCALAR SUBQUERY 3 (EXISTS subfolder via drive_items_listing)
  CORRELATED SCALAR SUBQUERY 4 (MAX(modified_ns) across ALL descendants via sqlite_autoindex_drive_items_2)

  -- ListDriveRecursiveItems (drive_views.sql:145-160):
  SEARCH drive_items USING INDEX sqlite_autoindex_drive_items_3 (workspace_id=? AND id>?)
  CORRELATED SCALAR SUBQUERY 1 (drive_stars)
  ```
- **Root duplicate fetches & descendant scans:** Every root Drive listing runs Subquery 4 (`MAX(modified_ns)` over `rel_path > dir || '/' AND rel_path < dir || '0'`), scanning all 5,000+ descendant files across the 5 root folders (`3.57 ms` idle, `31.37 ms` stress). On Web, opening Drive triggers **two** simultaneous root queries—`DriveBrowser` (`web/src/drive/browser.tsx:180`, `folders_only=false`) and `DriveFolderTree` (`web/src/drive/folder-tree.tsx:96`, `folders_only=true`)—doubling the exact same root folder scan.
- **`recursive=true` is fast in SQLite, heavy on wire without gzip:** Full snapshot of all 6,068 `drive_items` takes **7 pages** (`limit=1000`) and **50.32 ms** idle (`149.90 ms` stress), but transfers **3,003.6 KB uncompressed** vs **490.0 KB gzipped**.

#### Notes (`internal/drive/notes.go`, `notes_batch.go`, `internal/drive/mutation.go`, `notes.sql`)
- **Query plan scans all Drive files:**
  ```text
  -- ListNotesInRegisteredFolders (notes.sql:19-68):
  SEARCH i USING INDEX visible_drive_items_by_folded_name (workspace_id=?)
  CORRELATED SCALAR SUBQUERY 1
    SEARCH drive_items USING INDEX sqlite_autoindex_drive_items_2 (workspace_id=? AND rel_path=?)
  SEARCH p USING COVERING INDEX sqlite_autoindex_note_pins_1 (workspace_id=? AND item_id=?) LEFT-JOIN
  SEARCH drive_items USING COVERING INDEX sqlite_autoindex_drive_items_3 (workspace_id=? AND id=?)
  USE TEMP B-TREE FOR ORDER BY
  ```
  SQLite walks all **6,000** visible files in `drive_items` (including all 5,000 non-note Drive files!), filters `lower(i.name) LIKE '%.md'`, checks `active_note_folders`, re-joins `drive_items` by ID, and builds a temp B-tree sort (`13.74 ms` idle). `GET /api/v1/notes/folders` (`CountNotesByParent`, `notes.sql:155-166`) does the same 6,000-row scan (`12.08 ms` idle, `119.30 ms` stress).
- **Severe Go mutex serialization cliff under load:**
  - `ListNotes` (`internal/drive/notes.go:331-333`): `if opts.Preview { unlock = s.lockWorkspace(workspaceID) }`
  - `GetNotesBatch` (`internal/drive/notes_batch.go:51`): `unlock := s.lockWorkspace(workspaceID)`
  - `lockWorkspace` (`internal/drive/mutation.go:44-63`) acquires an **exclusive `sync.Mutex`** (not an `RWMutex`), serializing all concurrent `ListNotes?preview=true`, `GetNotesBatch`, and Drive/Notes writes for that Workspace. Under 12 concurrent readers, `GET /api/v1/notes?preview=true&limit=50` jumps **48×** (`13.74 ms` → `657.97 ms` p50 / `915.98 ms` p95) and `POST /api/v1/notes/batch` (50 notes) jumps **107×** (`4.15 ms` → `445.29 ms` p50 / `707.60 ms` p95).
- **Preview disk fallback & batch reads:** All 1,000 seeded Notes have cached `note_metadata.preview_markdown`; forcing `preview_markdown = NULL` to exercise local SSD fallback measured **9.89 ms p50** (50 sequential file reads). On S3 storage (`fillS3NotePreviews`, `internal/drive/notes.go:416`), uncached previews would trigger up to 50 remote S3 `GetObject` calls. `GetNotesBatch` (`internal/drive/notes_batch.go:65-77`, `102-145`) runs up to 100 individual `findVisibleItem` SQL queries in a loop inside `ReadTx` and reads files sequentially (`4.15 ms` for 50 notes, `8.27 ms` for 100 notes on local SSD).

---

### 2.5 Transport, Caching, SQLite Pool & Realtime

- **Zero HTTP compression (`internal/httpapi/router.go:177-190`):** Neither JSON API responses nor embedded SPA static assets are compressed by the Go server (`Content-Encoding` is empty). Across the hot endpoints, gzip reduces JSON wire bytes by **6.1×–14.4×** and JS bundles by **3.1×**.
- **Universal `Cache-Control: private, no-store` & missing conditional GET (`304`):** Mail, Calendar, Tasks, Drive, and Notes JSON routes hardcode `private, no-store` (`internal/mail/routes.go:24`, `internal/tasks/routes.go:22`, `internal/httpapi/drive.go:116`, `internal/httpapi/notes.go:158`). Only binary/preview endpoints (`drive_thumbnail.go:118`, `shares_preview.go:142`) implement `If-None-Match` → `304 Not Modified`. No list or collection endpoint returns an `ETag` or accepts `If-None-Match`.
- **SSE replay cap (`DefaultMaxReplay = 200`, `internal/sse/hub.go:35`):** On reconnect with `Last-Event-ID`, `ReplayChanges` (`internal/sync/sync.go:315-346`) fetches up to `maxReplay + 1` rows; if more than 200 `workspace_changes` occurred while disconnected (e.g., one 200-email IMAP sync burst or a bulk Drive upload), the server emits `resync.required` (`reason: "gap_too_large"`). On Web, `dispatcher.ts:585-589` responds by calling `refreshAll()`, invalidating every mounted query across all Apps at once.
- **SQLite pool & PRAGMAs (`internal/db/db.go:97-158`):** WAL mode, `busy_timeout(5000)`, `foreign_keys(ON)`, `synchronous(NORMAL)`, 1 writer connection, `max(4, NumCPU)` reader connections with `SetMaxIdleConns(2)`. Note two small gaps: `SetMaxIdleConns(2)` closes/reopens reader connections under bursts >2 concurrent readers, and `ANALYZE` / `PRAGMA optimize` is never run anywhere in `internal/db/`. Still, zero `SQLITE_BUSY` errors occurred across 5,003 stress writes.
- **Always-on client polling overhead:** Sitting completely idle on `/mail` for **32 seconds** fired **34 HTTP API requests (69.4 KB)**:
  - `GET /api/v1/admin/storage/usage`: **7 reqs** (`refetchInterval: 5_000` in `web/src/admin/storage-queries.ts:12`, mounted in `<AdminNotices>` on every App for Admins).
  - `GET /api/v1/calendar/reminders`: **10 reqs** (2 polls × 5 serial pages; `pollInterval = 15_000`, `refetchIntervalInBackground: true` in `web/src/calendar/reminder-toasts.tsx:33,152-153`).
  - `GET /api/v1/tasks/reminders`: **2 reqs** (`pollInterval = 15_000`, `refetchIntervalInBackground: true` in `web/src/tasks/reminder-toasts.tsx:41,168-169`).
  - `GET /api/v1/me/storage/usage`: **2 reqs** (`refetchInterval: 15_000` in `web/src/settings/storage-queries.ts:12`).
  - Plus **13** Mail queries triggered by SSE/refetch events during the window. While on Drive, `web/src/drive/watch.tsx:12` adds another **15 s** poller (`GET /api/v1/drive/watch`).

---

## 3. Web Client Baselines Across All Four Conditions

All Web metrics below were measured live in Headless Chromium (`chromium_headless_shell-1255`) serving the production Vite build (`web/dist` built from commit `3aa22d302`) directly from Outpost's Go HTTP router against the augmented Reference Workspace.

> **Live vs. Emulated Boundary:** **Idle/Broadband** and **Server Stress** were measured natively against live Go + SQLite + Chromium. **Slow Network** (Fast 3G: 1.6 Mbps / 750 Kbps / 150 ms RTT; Slow 3G: 400 Kbps / 400 ms RTT) and **Low-End Device** (6× CPU throttle on desktop `1440×900` and phone `390×844` viewports) were measured live using Chrome DevTools Protocol `Network.emulateNetworkConditions` and `Emulation.setCPUThrottlingRate`. Real low-RAM mobile browsers (iOS Safari / budget Android Chrome memory pressure) and real HTTP/2 TLS reverse-proxy multiplexing were not exercised on physical hardware and should be validated during implementation.

### 3.1 Cold Load (`/mail`, empty browser cache)

| Condition | Settle Time | FCP | Total Reqs (API + Assets) | Wire Bytes (API + Assets) | DOM Nodes / JS Heap |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **Idle / Broadband** | **441.7 ms** | 148.0 ms | **221** (51 API + 170 assets) | **2,316.2 KB** (477.6 + 1,838.6) | 1,406 nodes / 19.6 MB |
| **Fast 3G (1.6 Mbps, 150 ms RTT)** | **13,336.7 ms** | — | **215** (45 API + 170 assets) | **2,110.7 KB** (272.1 + 1,838.6) | — |
| **Low-End Device (6× CPU)** | **1,046.1 ms** | — | **219** (49 API + 170 assets) | **2,114.4 KB** (275.8 + 1,838.6) | 1,406 nodes / 31.3 MB |

**Why Cold Load fires 221 requests and 2.3 MB:**
1. **170 uncompressed Vite chunks (`1,838.6 KB` raw):** Major chunks on `/mail` include `index-*.js` (`514.5 KB` / `169.2 KB` gz), `mail-page-*.js` (`234.3 KB` / `66.4 KB` gz), `workspace-*.js` (`139.1 KB` / `40.4 KB` gz), plus 167 granular split chunks competing over HTTP/1.1's 6-connection limit.
2. **51 API requests (with heavy duplication):** On `/mail` cold load, `TaskReminderToasts` (`web/src/tasks/reminder-toasts.tsx:201-207`) eagerly fetches **all** active Tasks (`GET /api/v1/tasks?limit=200` × 2 pages, repeated twice = **4 requests / ~350 KB**!), `CalendarReminderToasts` fires **5** paginated `/calendar/reminders` requests, and initial mount + SSE open duplicates `/mail/outbox` (×3), `/mail/accounts` (×2), `/mail/folders` (×2), `/mail/vips` (×2), `/mail/follow-ups` (×2), `/mail/drafts/view` (×2), `/mail/scheduled` (×2), `/me/capabilities` (×2), and `/me/storage/usage` (×2).

### 3.2 Warm App Switching Across All 6 Apps

Measured after every App had already been visited once (so JS chunks and TanStack Query cache entries are already in memory, `assetReqs = 0` on warm switch):

| Target App | Idle 1st Visit (Reqs / Bytes) | Idle **Warm** Switch (API Reqs / Bytes) | **Fast 3G** Warm Switch | **Slow 3G** Warm Switch | **6× CPU** Desktop | **6× CPU** Phone (`390×844`) |
| :--- | :--- | :--- | ---: | ---: | ---: | ---: |
| **Mail** | 441.7 ms (cold) | **164.7 ms** (10 API / 47.9 KB) | **616.6 ms** (10 API) | **1,847.6 ms** (11 API) | 475.8 ms (10 API) | 226.3 ms (10 API) |
| **Drive** | 88.5 ms (4 API + 32 assets / 526 KB) | **413.0 ms** (5 API / 4.8 KB) | **265.5 ms** (4 API) | **667.4 ms** (4 API) | 366.3 ms (4 API + chunks) | — |
| **Notes** | 333.3 ms (10 API + 12 assets / 954 KB) | **183.8 ms** (7 API / 46.9 KB) | — | — | **1,148.6 ms** (10 API + CM6) | — |
| **Calendar** | 198.9 ms (23 API + 26 assets / 691 KB) | **180.1 ms** (**23 API** / 59.3 KB) | **3,865.7 ms** (31 API) | **5,882.1 ms** (24 API) | 419.0 ms | **549.4 ms** (23 API, Agenda) |
| **Contacts** | 82.0 ms (4 API + 4 assets / 136 KB) | **98.6 ms** (4 API / 1.3 KB*) | — | — | 468.0 ms | — |
| **Tasks** | 83.1 ms (5 API + 3 assets / 298 KB) | **99.9 ms** (5 API / **176.8 KB**) | **2,115.2 ms** (1st, 5 API + 6 assets) | — | 239.5 ms | 224.3 ms (5 API) |

*\*Default `Contacts` Address Book has 0 seeded contacts; switching to `Personal` (500 contacts) fetches `17.1 KB` for page 1 + `2.9 KB` for `/contacts/index`.*

**Notable warm-switch waste:**
- **Drive** fires **2** identical-root `/api/v1/drive/items` calls (`folders_only=false` and `folders_only=true`).
- **Notes** fires **2** calls to `GET /api/v1/notes/{id}` and **2** calls to `GET /api/v1/drive/items?folders_only=true&parent_id=...` on warm return, and mounting CodeMirror 6 (`markdown-editor-*.js`, `739.9 KB` raw / `246.7 KB` gz) takes **1.15 s** under 6× CPU throttling.
- **Calendar** fires **12** serial `/calendar/occurrences` pages + **8** serial `/calendar/birthdays` pages + `/calendars` + `/sync/connections` + `/tasks?due_from=...` on every warm switch (**16** `/occurrences` pages + **8** `/birthdays` pages in Month view!).

### 3.3 Mail View Switching

| Mail View | 1st Visit (Settle / API Reqs / Bytes) | Warm Revisit (Settle / API Reqs / Bytes) | Endpoints Fired |
| :--- | :--- | :--- | :--- |
| **VIP** | 81.2 ms / 1 req / 41.2 KB | 90.2 ms / 1 req / 40.2 KB | `GET /api/v1/mail/views/vip/conversations?limit=50` |
| **Notifications** | 65.9 ms / 1 req / 41.3 KB | 442.1 ms* / 2 reqs / 40.8 KB | `GET /api/v1/mail/views/notifications/conversations?limit=50` |
| **Newsletters** | 84.1 ms / 1 req / 41.4 KB | — | `GET /api/v1/mail/views/newsletters/conversations?limit=50` |
| **Purchases** | 80.5 ms / 1 req / 41.2 KB | — | `GET /api/v1/mail/views/purchases/conversations?limit=50` |
| **Filed Reports (Rule View)** | 131.1 ms / 2 reqs / 45.0 KB | 83.0 ms / 2 reqs / 43.9 KB | `GET /api/v1/mail/rules` + `GET /api/v1/mail/views/{rule_id}/conversations?limit=50` |

*\*Included a concurrent 5-second `GET /api/v1/admin/storage/usage` poll.*

### 3.4 Window-Focus / Tab-Return Refetch Storm

Simulating a real tab switch back to Outpost (`document.visibilityState: 'hidden' → 'visible'` + `visibilitychange` on `window`, which triggers TanStack Query's `FocusManager` at `node_modules/@tanstack/query-core/build/modern/focusManager.js:17`):

| Active App on Tab Return | API Reqs Fired | API Bytes | Breakdown |
| :--- | ---: | ---: | :--- |
| **Mail** | **27** | 53.3 KB | 21 shell/reminder/admin/mail-host reqs + 6 active Mail view reqs |
| **Drive** | **25** | 15.8 KB | 21 shell reqs + 2× `/drive/items`, `/drive/watch`, `/notes/folders` |
| **Notes** | **25** | 54.3 KB | 21 shell reqs + 2× `/drive/items`, `/notes/folders`, `/notes` |
| **Calendar** | **43** | 70.6 KB | 21 shell reqs + **12× `/calendar/occurrences`**, **8× `/calendar/birthdays`**, `/calendars`, `/tasks` |
| **Contacts** (`Personal`, 500) | **25** | 33.3 KB | 21 shell reqs + `/address-books`, `/contacts/index`, `/contacts`, `/groups` |
| **Tasks** (Board, 270) | **25** | **188.0 KB** | 21 shell reqs + `/tasks/columns`, `/tasks/tags`, 2× `/tasks?view=board` |

The root cause is `web/src/routing/router.tsx:50` (`new QueryClient({ defaultOptions: { queries: { retry: 1 } } })`) combined with `refetchOnWindowFocus: 'always'` in `web/src/calendar/reminder-toasts.tsx:154` and `web/src/tasks/reminder-toasts.tsx:170`.

### 3.5 Un-Virtualized Lists: DOM Node Cost & Virtualization Payoff

Measured live at `1440×900` against the Reference Workspace (and compared against Contacts' existing fixed-height virtualizer in `web/src/contacts/contact-list.tsx:601-650`):

| App List (Source) | Virtualized Today? | Measured Rendered Rows | Row DOM Nodes (Nodes / Row) | Total Page DOM Nodes | Projected Nodes at 500–1,000 Loaded Rows | Virtualization Payoff |
| :--- | :--- | ---: | ---: | ---: | ---: | :--- |
| **Contacts** (`contact-list.tsx:614`) | **Yes** (windowed) | 19 (of 500) | 127 (**6.7** / row) | **787** | **~787** (constant!) | Baseline reference |
| **Tasks Board** (`board-column.tsx:409`) | No | **270** (all eager!) | **3,915** (**14.5** / card) | **4,721** | ~7,250–14,500 | **High (immediate)** — `taskListQuery` loads *every* page eagerly on mount; already 4,721 DOM nodes at 270 cards (`18.5 ms` max frame on 6× CPU scroll) |
| **Tasks List** (`list-view.tsx:657`) | No | 195 (open groups) | 1,410 (**7.2** / row) | 1,867 | ~3,600–7,200 | **Medium-High** — same eager full-list fetch as Board |
| **Drive Table / Grid** (`entries.tsx:119,173,223`) | No | 50 (page 1) | **1,350** (**27.0** / row) | 1,857 | **~13,500–27,000** | **High** — heaviest per-row DOM cost (`27` nodes/row); large folders (>100 files) and Recent infinite scroll blow up layout fast |
| **Notes List** (`navigation.tsx:459`) | No | 50 → 111 | 850 → **1,887** (**17.0** / row) | 1,627 → **2,664** (58.6 MB heap) | **~8,500–17,000** | **High** — scrolling through 1,000 Reference Notes accumulates 17,000+ DOM nodes |
| **Mail List** (`mail-list-pane.tsx:794,824`) | No | 50 (page 1) | 643 (**12.9** / row) | 1,418 | **~6,450–12,900** | **High** — heavy infinite-scroll inbox triage across 3,987 threads (grouped date headers require variable-height or sticky-group virtualization) |
| **Calendar Agenda** (`schedule.tsx:708-735`) | No | 90 (window) | 290 (**3.2** / row) | 1,122 | ~1,600 at 500 events | **Low** — tiny DOM footprint per row; only needed if Agenda becomes an unbounded multi-month infinite scroll |

**Recommendation on virtualization order:** Virtualize **Tasks Board/List**, **Drive Table/Grid**, **Notes List**, and **Mail List** (4 lists). Skip **Calendar Agenda** unless its window changes from bounded date ranges to continuous multi-month scrolling.

---

## 4. Recommended Benchmark Methodology & Budget Architecture

### 4.1 Existing Harness Gaps (`cmd/outpost-seed` & `cmd/outpost-loadgate`)

Outpost already has a release load gate (`make load-gate` → `cmd/outpost-loadgate`, `internal/loadgate/`) that seeds a Reference Workspace, checks cold starts, idle RSS (`<= 85 MB`), `SQLITE_BUSY == 0`, and records per-runner p95 baselines in `internal/loadgate/baseline.json`. Two gaps must be closed so downstream zero-wait tickets measure the real hot paths:
1. **Extend `cmd/outpost-seed` (`internal/seed/seed.go`)** to seed deterministic **Tasks** (300 active + 50 subtasks + 200 archived), **Mail Views** (built-in classifications + 4 Rule-backed views including `archive` and `move_to_folder`), **Mail VIPs** (25 Contact-backed + 5 raw emails matching seeded senders), and **Calendar `VALARM`s** (50 recurring + 100 timed), plus at least 100 contacts in the default Address Book or default Web to All Contacts.
2. **Extend `internal/loadgate/load.go:50-56` (`listPaths`)** — currently it only tests `/drive/items`, `/mail/conversations`, `/mail/messages`, `/notes` (without `preview=true`), and `/calendar/events` (not `/occurrences`). Add `/mail/views`, `/mail/views/{id}/conversations`, `/mail/views/vip/conversations`, `/calendar/occurrences` (1 month + ±6m), `/calendar/reminders`, `/contacts/index`, `/tasks?view=board`, `/drive/items?recursive=true`, `/notes?preview=true`, and `POST /notes/batch`.

### 4.2 Hard CI Gates vs. Drift-Tracked Timing Benchmarks

`internal/loadgate/baseline.json` already proves why wall-clock timings must **not** be hard per-PR CI merge blockers: on identical code, `list_p95_ms` is **85.77 ms** on `local-darwin-arm64` vs **1,054.28 ms** on `github-ubuntu-latest` (**12.3× variance** across shared runners). Separate verification into two tiers:

#### Tier 1 — Deterministic Hard Per-PR CI Gates (Zero Timing Flakiness)
1. **Go SQL Query-Plan & Pagination-Count Tests (`go test`):**
   - Run `EXPLAIN QUERY PLAN` assertions against a small deterministic fixture verifying no `USE TEMP B-TREE` or full `mail_messages` / `calendar_events` / `drive_items` scans on hot queries.
   - Assert exact HTTP page counts & SQL query counts: Calendar 1-month `<= 2` pages (down from 14), ±6-month `<= 4` pages (down from 95), Calendar reminders poll `= 1` page (down from 5), Birthdays 1-month `<= 1` page (down from 8).
   - Assert `Content-Encoding: gzip` on compressible JSON/JS responses and `304 Not Modified` on `If-None-Match` conditional GETs once implemented.
2. **Playwright Network Request-Count & DOM-Cap E2E Gate (`web/e2e/zero-wait.e2e.ts`):**
   - Intercept `/api/v1/**` in Chromium against a seeded Workspace and assert hard integer counts:
     - **0 blocking API requests** on warm App switches across all 6 Apps (and `<= 1` background delta/revalidation call only if stale).
     - **0 redundant refetches** on `visibilitychange` tab return when SSE is connected.
     - **0 duplicate root Drive fetches** (`folders_only=false` + `folders_only=true`).
     - **0 background polling loops** on idle `/mail` once reminders/storage notices are SSE-driven.
     - **DOM node ceiling** (`<= 1,500` total DOM nodes on Tasks Board with 270+ cards, Mail/Notes/Drive after scrolling 200+ rows).
3. **Bundle & Import Boundary Gate:** Keep `web/scripts/check-bundle.mjs` (`make check-bundle`).

#### Tier 2 — Non-Blocking Drift-Tracked Timing Benchmarks (Nightly `main` + Release Candidates)
1. **Go Server Benchmarks (`make load-gate` + `go test -bench=. ./internal/...`):** Run the extended `outpost-loadgate` on a consistent runner class, recording per-endpoint p50/p95/max JSON artifacts and flagging >`1.5×` regressions against `internal/loadgate/baseline.json`.
2. **Playwright Chromium Throttled Matrix:** Run a dedicated Playwright script (using CDP `client.send('Network.emulateNetworkConditions', ...)` and `Emulation.setCPUThrottlingRate`) across the four Reference Workspace profiles:
   - **Idle / Broadband:** `1440×900`, unthrottled network & CPU, idle server.
   - **Stress / Load:** `1440×900`, concurrent Go sync/write load active on the Instance.
   - **Slow Network:** Fast 3G (`1.6 Mbps` down / `750 Kbps` up / `150 ms` RTT) and Slow 3G (`400 Kbps` / `400 ms` RTT).
   - **Low-End Device:** `6×` CPU throttling on `1440×900` desktop and `390×844` phone (`data-surface="phone"`).

### 4.3 Evidence-Backed Starting Budgets (for Spec #1361 Downstream Tickets)

| Metric | Measured Baseline Today | Best-Case Target | Max-Allowable Ceiling | Enforcement Tier |
| :--- | :--- | :--- | :--- | :--- |
| Warm App switch blocking API reqs | 4–23 reqs | **0 reqs** | **0 reqs** | **Tier 1 (Hard CI)** |
| Tab-return (`visibilitychange`) API reqs (SSE live) | 25–43 reqs | **0 reqs** | **0 reqs** | **Tier 1 (Hard CI)** |
| Idle background API reqs per 60s (SSE live) | ~64 reqs/min | **0 reqs/min** | **<= 2 reqs/min** | **Tier 1 (Hard CI)** |
| Calendar `/occurrences` pages (1 month / ±6m) | 14 / 95 pages | **1 / <= 4 pages** | **<= 2 / <= 4 pages** | **Tier 1 (Hard CI)** |
| Calendar `/reminders` pages per check | 5 pages | **1 page** (or SSE push) | **1 page** | **Tier 1 (Hard CI)** |
| Warm App switch visual settle (Idle / 6× CPU) | 99–413 ms / 240–1,149 ms | **< 16 ms** / **< 50 ms** | **< 50 ms** / **< 150 ms** | Tier 2 (Drift) |
| Warm App switch settle (Fast 3G / Slow 3G) | 266–3,866 ms / 667–5,882 ms | **< 16 ms** (from IDB/Activity) | **< 100 ms** | Tier 2 (Drift) |
| Cold load `/mail` settle (Idle / Fast 3G) | 442 ms / 13.34 s | **< 250 ms** / **< 2.5 s** | **< 500 ms** / **< 4.0 s** | Tier 2 (Drift) |
| Go hot read endpoint p95 (Idle / Stress, `arm64`) | up to 172 ms / 1,042 ms | **< 15 ms** / **< 50 ms** | **< 30 ms** / **< 100 ms** | Tier 2 (Drift) |
| List rendered DOM nodes (500+ items loaded) | 4,721–13,500+ nodes | **< 1,000 nodes** | **< 1,500 nodes** | **Tier 1 (Hard CI)** |
