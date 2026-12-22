# Competitor Research: Maestral (Virtual Drive UX & Architecture)

**Research ticket:** [tumbleweedlabs/outpost#1274](https://github.com/tumbleweedlabs/outpost/issues/1274) (under [Map #1256](https://github.com/tumbleweedlabs/outpost/issues/1256))
**Target:** [Maestral](https://maestral.app) — open-source Python Dropbox client for Linux and macOS ([`samschott/maestral`](https://github.com/samschott/maestral), [`samschott/maestral-qt`](https://github.com/samschott/maestral-qt), [`samschott/maestral-cocoa`](https://github.com/samschott/maestral-cocoa)).
**Project status note:** All three repositories were archived by author Sam Schott on **2026-07-28** ([`maestral` README](https://github.com/samschott/maestral/blob/main/README.md), latest tagged release [`v1.9.5`](https://github.com/samschott/maestral/releases/tag/v1.9.5) on 2025-10-04, `main` at `1.9.7.dev0` / `maestral-qt` `1.9.8`). Maestral remains a high-signal reference for Outpost Drive because it is the closest open-source blueprint for a lightweight **daemon + CLI + thin GUI** sync architecture on Linux and macOS—and its issue tracker documents every pain point of skipping virtual files and file-manager plugins.

## Terminology Mapping to Outpost `GLOSSARY.md`

| Outpost Canonical Term | Maestral Equivalent / Gap | Notes |
| --- | --- | --- |
| **Outpost Drive** | Local Dropbox folder (default `~/Dropbox (Maestral)`) | Plain local directory mirrored two-way; no virtual filesystem or OS Cloud Files mount. |
| **Available Offline** | *Included* item (default state for everything not in `excluded_items`) | Inverse model: everything in Dropbox downloads locally unless explicitly excluded via Selective Sync. |
| **Free Up Space** | *Selective Sync exclude* (`excluded_items` / `maestral excluded add`) | **Destructive to local visibility:** deletes the local copy and hides it from the local filesystem completely (no online-only placeholder left behind). |
| **Pending Changes** | Active `SyncEvent` queue in memory + `pending_downloads` in `.state` | Maestral does not have a durable offline write journal; while offline or stopped, local filesystem `ctime`/inode diffs are scanned on reconnect, and queued uploads are visible only via CLI (`maestral activity`), not in the tray GUI. |
| **Share Link** | *Shared Link* (`maestral sharelink create / list / revoke`) | CLI and Python daemon API only; absent from both `maestral-qt` and `maestral-cocoa` GUIs and file managers. |
| **Sync Conflict** (Outpost Calendar/Contacts concept; Drive conflict copy) | *Conflicted copy* (`"<name> (<Owner>'s conflicted copy YYYY-MM-DD).ext"`), plus `(selective sync conflict)`, `(case conflict)`, `(unicode conflict)` | Automatic file-duplication rename; no structured conflict queue or side-by-side resolution UI. |

---

## 1. Product Architecture & Mount Mechanism

Maestral is a **traditional two-way local folder mirror**, not a virtual drive or on-demand filesystem ([`README.md`](https://github.com/samschott/maestral/blob/main/README.md), [issue #462](https://github.com/samschott/maestral/issues/462), [issue #561](https://github.com/samschott/maestral/issues/561)).

### Platform & Mount Strategy

- **Linux:** Plain local directory (default `~/Dropbox (Maestral)` or `~/Dropbox (<ConfigName>)`) watched via `watchdog.observers.inotify.InotifyObserver` ([`src/maestral/fsevents/__init__.py`](https://github.com/samschott/maestral/blob/main/src/maestral/fsevents/__init__.py)). No FUSE mount, no sparse placeholders, and no on-demand hydration.
- **macOS:** Plain local directory watched via `watchdog.observers.fsevents.FSEventsObserver` ([`src/maestral/fsevents/__init__.py`](https://github.com/samschott/maestral/blob/main/src/maestral/fsevents/__init__.py)). Does **not** use Apple's File Provider API (`NSFileProviderReplicatedExtension`); the app bundle is a BeeWare Toga/Rubicon-ObjC Cocoa menu-bar app ([`maestral-cocoa/pyproject.toml`](https://github.com/samschott/maestral-cocoa/blob/main/pyproject.toml)).
- **Other Unix / fallback:** Uses a custom `OrderedPollingObserver` (`DirectorySnapshotDiff` emitting `Deleted -> Modified -> Moved -> Created`) when neither Linux `inotify` nor macOS `FSEvents` is available ([`src/maestral/fsevents/polling.py`](https://github.com/samschott/maestral/blob/main/src/maestral/fsevents/polling.py)).
- **Windows:** Unsupported ([issue #66](https://github.com/samschott/maestral/issues/66)). Sam Schott documented the concrete blockers in #66: Unix domain sockets (`AF_UNIX`) for daemon IPC, reliance on POSIX `ctime` (metadata-change time) to detect offline renames/edits (Windows `ctime` is creation time), platform appdirs/autostart/notifications, and no `CldApi.dll` integration.
- **Network / external drives:** Explicitly unsupported for live sync because `inotify` does not fire on network/distributed filesystems; Maestral suggests disabling uploads (`maestral config set upload False`) for one-way mirrors ([`docs/locations`](https://maestral.app/docs/locations)).

### Daemon / CLI / GUI Split

Maestral's strongest architectural decision is a clean separation between a headless sync daemon and thin, interchangeable frontends:

1. **Headless daemon (`maestral.daemon` + `maestral.main.Maestral`):**
   - Runs as a single-instance background process per account configuration (`--config-name`, default `maestral`), guarded by an `fcntl`-based `InterProcessLock` (`<runtime_dir>/maestral/<config>.lock`) ([`src/maestral/daemon.py`](https://github.com/samschott/maestral/blob/main/src/maestral/daemon.py)).
   - Exposes the entire `Maestral` Python API over a **Unix domain socket** (`<runtime_dir>/maestral/<config>.sock`) using **Pyro5** (Python Remote Objects) running inside an `asyncio` loop (integrated with Cocoa's `CFRunLoop` via `rubicon-objc` on macOS) ([`src/maestral/daemon.py`](https://github.com/samschott/maestral/blob/main/src/maestral/daemon.py)).
   - Persists configuration in `$XDG_CONFIG_HOME/maestral/<config>.ini` (Linux) / `~/Library/Application Support/maestral/<config>.ini` (macOS), and persistent sync state in `$XDG_DATA_HOME/maestral/<config>.state` (INI) plus `<config>.db` (SQLite storing `IndexEntry`, 7-day `SyncEvent` history up to 1,000 rows, and `HashCacheEntry` for Dropbox content hashes) ([`docs/background/state_files.rst`](https://github.com/samschott/maestral/blob/main/docs/background/state_files.rst), [`docs/background/config_files.rst`](https://github.com/samschott/maestral/blob/main/docs/background/config_files.rst), [`src/maestral/models.py`](https://github.com/samschott/maestral/blob/main/src/maestral/models.py)).
   - Multi-account works by running one isolated daemon, socket, SQLite DB, and local folder per config name (`maestral start -c work`) ([`README.md`](https://github.com/samschott/maestral/blob/main/README.md)).
2. **CLI (`maestral` via Click + Rich):**
   - Connects to the live daemon through `MaestralProxy(config_name)`. Read/config commands pass `fallback=True` so they can instantiate `Maestral` in-process when the daemon is stopped; live control commands (`pause`, `resume`, `status`, `activity`, `excluded remove`) require the running daemon (`fallback=False`) ([`src/maestral/daemon.py`](https://github.com/samschott/maestral/blob/main/src/maestral/daemon.py), [`src/maestral/cli/cli_core.py`](https://github.com/samschott/maestral/blob/main/src/maestral/cli/cli_core.py), [`src/maestral/cli/cli_settings.py`](https://github.com/samschott/maestral/blob/main/src/maestral/cli/cli_settings.py)).
3. **Pluggable GUI frontends (`maestral_gui` entry points):**
   - `maestral gui` discovers installed frontends via Python package entry points (`entry_points(group="maestral_gui")`), starts the daemon if not already running, and hands the GUI both `config_name` and `Start` status (`Ok` vs `AlreadyRunning`) ([`src/maestral/cli/cli_core.py`](https://github.com/samschott/maestral/blob/main/src/maestral/cli/cli_core.py)).
   - **Lifecycle ownership rule:** If the GUI attached to an *already running* daemon (e.g., started by `systemd` or `maestral start`), the tray menu says **"Quit Maestral GUI"** and exiting leaves the daemon syncing in the background. If the GUI started the daemon itself, it says **"Quit Maestral"** and stops both on exit ([`maestral_qt/main.py`](https://github.com/samschott/maestral-qt/blob/main/src/maestral_qt/main.py), [`maestral_cocoa/app.py`](https://github.com/samschott/maestral-cocoa/blob/main/src/maestral_cocoa/app.py)).
   - **Linux GUI:** `maestral-qt` using **PyQt6** (`setup.cfg` requires `PyQt6`, though older `maestral.app/docs/installation` text still mentions PyQt5) ([`maestral-qt/setup.cfg`](https://github.com/samschott/maestral-qt/blob/main/setup.cfg)).
   - **macOS GUI:** `maestral-cocoa` using BeeWare **Toga** (`toga-cocoa`, native AppKit widgets, `LSUIElement = true`) packaged with Briefcase + Sparkle auto-updater (~65 MB universal bundle vs. ~160 MB PyPI install with Qt on Linux) ([`maestral-cocoa/pyproject.toml`](https://github.com/samschott/maestral-cocoa/blob/main/pyproject.toml), [`maestral.app/download`](https://maestral.app/download)).

### Sync Engine Mechanics & Public API Constraints

- **Alternating sync cycles:** Download sync (`list_folder/longpoll` + `list_folder/continue` in ~400-item batches) and upload sync run in alternating cycles (up to 6 worker threads for file transfers; moves are synchronous) ([`docs/background/sync_logic.rst`](https://github.com/samschott/maestral/blob/main/docs/background/sync_logic.rst), [issue #428](https://github.com/samschott/maestral/issues/428)).
- **No binary delta sync:** The public Dropbox API does not expose block-level binary diffs; Maestral uploads/downloads whole files, skipping identical content via Dropbox's 4 MB-block `content_hash` cached in SQLite ([`README.md`](https://github.com/samschott/maestral/blob/main/README.md), [`src/maestral/sync.py`](https://github.com/samschott/maestral/blob/main/src/maestral/sync.py)).
- **Symlinks & DMCA:** Can download symlinks as metadata, but cannot upload newly created symlinks (public Dropbox API limitation; triggers a sync issue). Cannot download DMCA-flagged files ([`docs/symlinks`](https://maestral.app/docs/symlinks), [`docs/sync-issues`](https://maestral.app/docs/sync-issues)).

---

## 2. Available Offline & Free Up Space Workflows

Because Maestral has **no virtual files, no placeholders, and no automatic local cache**, it cannot implement Outpost Drive's three-state model (*online-only cloud* vs. *auto-cached* vs. *user-marked **Available Offline***). Instead, it splits space control into two separate exclusion mechanisms:

### A. Selective Sync (Inverse of **Available Offline** / Destructive **Free Up Space**)

- **Default behavior:** Every file and folder in Dropbox is implicitly **Available Offline** (fully mirrored on disk) unless listed in `sync.excluded_items` ([`docs/selective-sync`](https://maestral.app/docs/selective-sync), [issue #561](https://github.com/samschott/maestral/issues/561)).
- **Marking / excluding ("Free Up Space"):**
  - **Setup wizard:** Asks whether to sync all top-level folders or uncheck folders before initial download ([`src/maestral/cli/cli_core.py`](https://github.com/samschott/maestral/blob/main/src/maestral/cli/cli_core.py)).
  - **GUI:** **Preferences → Selective Sync** opens a lazy-loaded remote tree (`SelectiveSyncDialog` in Qt and Cocoa) with tri-state checkboxes (`ON` / `OFF` / `MIXED` for `included` / `excluded` / `partially excluded`) ([`maestral_qt/selective_sync_dialog.py`](https://github.com/samschott/maestral-qt/blob/main/src/maestral_qt/selective_sync_dialog.py), [`maestral_cocoa/selective_sync.py`](https://github.com/samschott/maestral-cocoa/blob/main/src/maestral_cocoa/selective_sync.py)).
  - **CLI:** `maestral excluded add <path>`, `maestral excluded remove <path>`, `maestral excluded list`, and `maestral ls -l` (which prints `✓`, `excluded`, or `partially excluded` per item) ([`src/maestral/cli/cli_settings.py`](https://github.com/samschott/maestral/blob/main/src/maestral/cli/cli_settings.py), [`src/maestral/cli/cli_info.py`](https://github.com/samschott/maestral/blob/main/src/maestral/cli/cli_info.py)).
- **Folder inheritance & partial re-inclusion:**
  - Excluding a folder excludes all descendants, deduplicates redundant child paths via `clean_excluded_items_list()`, removes the subtree from the SQLite index, and **deletes the local directory immediately** (with `fs_events.ignore(...)` so the local deletion is not uploaded) ([`src/maestral/main.py`](https://github.com/samschott/maestral/blob/main/src/maestral/main.py#L1087-L1149)).
  - Re-including a nested child inside an excluded parent (`include_items`) automatically removes the parent from `excluded_items`, fetches the parent's remote listing, and **re-adds every sibling** to `excluded_items` so only the requested child and its ancestor chain are downloaded—leaving the parent in `"partially excluded"` state ([`src/maestral/main.py`](https://github.com/samschott/maestral/blob/main/src/maestral/main.py#L1150-L1221)).
  - **No allow-list / include-list mode:** Because exclusions are a deny-list, newly created remote folders automatically download to disk. Users who want to keep only one folder **Available Offline** must maintain cron scripts or manually exclude new siblings ([issue #828](https://github.com/samschott/maestral/issues/828)).
- **Busy-lock restriction on eviction:** Both `exclude_items` and `include_items` call `sync_lock.acquire(blocking=False)` and fail with `BusyError("Please try again when idle")` if a sync cycle is active—which previously trapped users who filled their disk during a download and tried to exclude folders to recover space ([`src/maestral/main.py`](https://github.com/samschott/maestral/blob/main/src/maestral/main.py#L1120-L1135), [issue #394](https://github.com/samschott/maestral/issues/394)).

### B. `.mignore` (Local-Only Exclusions)

- A gitignore-style file at `<dropbox_path>/.mignore` (`pathspec` `gitwildmatch`, case-sensitive) keeps local build artifacts or private files on disk without uploading them ([`docs/mignore`](https://maestral.app/docs/mignore), [`src/maestral/sync.py`](https://github.com/samschott/maestral/blob/main/src/maestral/sync.py#L1143-L1166)).
- **Dangerous surprise:** Adding a pattern to `.mignore` that matches already-synced items **deletes those items from remote Dropbox** while keeping them locally ([`docs/mignore`](https://maestral.app/docs/mignore)).

### C. Disk Usage Visibility & Eviction Limits

- **No local disk breakdown:** Neither GUI nor CLI reports local disk usage, cache size, or per-folder local footprint. The tray menu and Preferences window show only **remote Dropbox account quota** (`account.usage`, e.g., `"39.2% of 2TB used"`) ([`docs/background/state_files.rst`](https://github.com/samschott/maestral/blob/main/docs/background/state_files.rst), [`maestral_qt/main.py`](https://github.com/samschott/maestral-qt/blob/main/src/maestral_qt/main.py)).
- **No automatic cache or LRU eviction:** Because every included file is a full local copy and there is no virtual-file cache, there is no configurable cache cap, automatic eviction, or non-destructive **Free Up Space** workflow.

---

## 3. Conflict Detection, Attribution & Resolution UX

Maestral follows Dropbox's **fork-to-conflicted-copy** model and does **not** offer a first-class conflict resolution UI.

### Detection Mechanism

1. **Upload conflicts (server-side CAS via `rev`):**
   - Before uploading, Maestral checks remote `content_hash` (`_check_requires_upload`); identical content skips upload and refreshes the local `rev`.
   - For modified files, Maestral uploads with `WriteMode.Update`, `update_rev=local_entry.rev`, and `autorename=True` (and `WriteMode.Add` with `autorename=True` for locally new files) ([`src/maestral/sync.py`](https://github.com/samschott/maestral/blob/main/src/maestral/sync.py#L2470-L2522)).
   - If the server `rev` changed concurrently, **Dropbox itself renames the uploaded file to a conflicted copy**; Maestral inspects `md_new.path_display` in `_handle_upload_conflict()`, detects the server-assigned rename, and mirrors that rename onto the local file ([`src/maestral/sync.py`](https://github.com/samschott/maestral/blob/main/src/maestral/sync.py#L2703-L2746)).
   - For deletes, Maestral passes `parent_rev=local_rev` to Dropbox's delete endpoint so deleting a file that changed remotely is rejected and skipped rather than silently clobbering newer remote edits ([`src/maestral/sync.py`](https://github.com/samschott/maestral/blob/main/src/maestral/sync.py#L2680-L2696)).
2. **Download conflicts (client-side `rev` + `content_hash` + `ctime`):**
   - In `_check_download_conflict()`, Maestral compares remote `rev` vs. indexed `local_rev`, then compares `content_hash`, then checks `_ctime_newer_than_last_sync()` (recursively checking child `st_ctime` for folders) ([`src/maestral/sync.py`](https://github.com/samschott/maestral/blob/main/src/maestral/sync.py#L3207-L3330), [`docs/background/sync_logic.rst`](https://github.com/samschott/maestral/blob/main/docs/background/sync_logic.rst)).
   - If local unsynced changes collide with a remote modification, Maestral renames the local item using `_local_cc_filename()` before moving the downloaded remote version into place, and schedules the renamed conflicted copy for upload via `rescan()` ([`src/maestral/sync.py`](https://github.com/samschott/maestral/blob/main/src/maestral/sync.py#L3492-L3570)).
3. **Special local conflict suffixes:**
   - **Selective sync conflict:** Creating or moving a local file/folder at a path excluded by selective sync renames it locally with suffix `(selective sync conflict)` ([`src/maestral/sync.py`](https://github.com/samschott/maestral/blob/main/src/maestral/sync.py#L2256-L2287)).
   - **Case / Unicode normalization conflict:** On case-sensitive Linux filesystems, creating `Readme.txt` alongside `readme.txt` renames the new item with `(case conflict)`, `(unicode conflict)`, or `(normalization conflict)` ([`src/maestral/sync.py`](https://github.com/samschott/maestral/blob/main/src/maestral/sync.py#L2208-L2254), [`docs/filesystem`](https://maestral.app/docs/filesystem)).

### Attribution, User Visibility & Resolution Choices

- **Attribution (User + Date, no Device name):** Download conflicts embed the Dropbox account display name (if available) and local date (`YYYY-MM-DD`) in the filename: `<stem> (<Owner>'s conflicted copy 2026-04-01)<ext>` (or `conflicted copy 2026-04-01` if owner lookup is unavailable) ([`src/maestral/sync.py`](https://github.com/samschott/maestral/blob/main/src/maestral/sync.py#L3492-L3499)). Neither timestamp-to-the-minute nor originating device name is shown in Maestral's own conflict naming (upload conflicts inherit whatever Dropbox's server generates).
- **User visibility is weak and transient:**
  - `SyncStatus.Conflict` is **not** added to `sync_errors` (which only holds failed sync items like invalid filenames, permissions, or symlinks). Therefore, conflicts do **not** trigger the tray's `Show Sync Issues (N)...` counter or red/bell badge.
  - Instead, conflicts only fire a normal desktop notification (`"Items synced"` / `notify_user(conflicts)`) if `notification_level <= FILECHANGE (15)` and notifications are not snoozed, plus an entry in 7-day sync history (`Show Recent Changes...` / `maestral history`) ([`src/maestral/sync.py`](https://github.com/samschott/maestral/blob/main/src/maestral/sync.py#L1858-L1859), [`src/maestral/sync.py`](https://github.com/samschott/maestral/blob/main/src/maestral/sync.py#L3087-L3175)).
- **Resolution choices:** None in the GUI. Users must notice the `conflicted copy` file in their file manager, manually compare, and delete the unwanted copy.
- **CLI revision diff & restore (bright spot):** For UTF-8 plain text (`text/*`), Maestral offers `maestral revs <path>`, `maestral diff <path>` (interactive revision picker + colored unified diff via `difflib` against remote revs or the local file), and `maestral restore <path> -v <rev>` ([`src/maestral/cli/cli_maintenance.py`](https://github.com/samschott/maestral/blob/main/src/maestral/cli/cli_maintenance.py), [`src/maestral/main.py`](https://github.com/samschott/maestral/blob/main/src/maestral/main.py#L842-L950)). Note that this works on Dropbox revision history of a single path, not automatically pairing a conflicted-copy sibling with its original.

---

## 4. File-Manager Status Icons/Overlays & Context Menus

### What Maestral Ships: Intentionally None

Maestral ships **zero** native file-manager plugins—no status icon overlays/emblems and no context-menu items on Linux (Nautilus, Dolphin, Nemo, Thunar, Caja) or macOS (Finder Sync extension) ([issue #334](https://github.com/samschott/maestral/issues/334), [issue #443](https://github.com/samschott/maestral/issues/443), [issue #561](https://github.com/samschott/maestral/issues/561)).

### Why Maestral Omitted Them (Primary Author Rationale)

Sam Schott explained the decision explicitly across three issues:
1. **Packaging & installation friction on Linux ([issue #334](https://github.com/samschott/maestral/issues/334)):** Nautilus (`nautilus-python` / C extension) and Dolphin (`KOverlayIconPlugin` / ServiceMenus) require installing artifacts into distro-specific system paths, which `pip install` inside a Python virtualenv cannot do reliably ("it already struggles to put desktop files in the right place and is completely hopeless for virtual environments").
2. **macOS Finder Sync extension build complexity ([issue #443](https://github.com/samschott/maestral/issues/443), [issue #213](https://github.com/samschott/maestral/issues/213)):** Finder Sync extensions must be compiled as separate native Swift/Obj-C helper app bundles embedded inside the parent `.app` bundle, breaking Maestral's pure-Python BeeWare Briefcase build pipeline.
3. **Maintenance surface ([issue #561](https://github.com/samschott/maestral/issues/561)):** As a solo side project, maintaining per-file-manager extensions across GNOME, KDE, MATE, and macOS was deemed unsustainable.

### The Daemon Hook Surface It *Does* Expose (and Its Limits)

Rather than shipping plugins, Maestral intentionally exposed a minimal query contract for community scripts/plugins ([issue #334](https://github.com/samschott/maestral/issues/334), [`src/maestral/cli/cli_info.py`](https://github.com/samschott/maestral/blob/main/src/maestral/cli/cli_info.py)):
- **`maestral filestatus <local_path>` / `Maestral.get_file_status(local_path)`:** Returns one of exactly **5 recursive states** (`uploading`, `downloading`, `error`, `up to date`, `unwatched`). Priority on folders: `uploading`/`downloading` > `error` > `up to date` (recursive folder roll-up added in v1.4.4) ([`src/maestral/main.py`](https://github.com/samschott/maestral/blob/main/src/maestral/main.py#L639-L699)).
- **`status_change_longpoll(timeout=60)`:** Blocks (throttled to at most once per second) until *any* daemon status changes, allowing a Python plugin to avoid tight polling loops—though there is **no per-path push invalidation or event subscription stream**, so a plugin must re-query all visible directory items on every global status change ([`src/maestral/main.py`](https://github.com/samschott/maestral/blob/main/src/maestral/main.py#L519-L535), [issue #334 comment](https://github.com/samschott/maestral/issues/334)).
- **Community workarounds:** Users built ad-hoc scripts—e.g., a Dolphin ServiceMenu gist to open files on dropbox.com, a Caja emblem plugin polling `get_file_status`, and a Nautilus script shelling out to `maestral sharelink list/create`—highlighting real user demand, especially after GNOME/Fedora API changes broke the official `nautilus-dropbox` package ([issue #334](https://github.com/samschott/maestral/issues/334)).

---

## 5. Tray / Menu-Bar UX & Share Links

### Tray / Menu-Bar UX (`maestral-qt` & `maestral-cocoa`)

Both GUIs are deliberately **menu-only** system-tray / status-bar apps (`QSystemTrayIcon` + `QMenu` on Linux; `NSStatusItem` via Toga on macOS)—no rich popover card or embedded transfer list ([`maestral_qt/main.py`](https://github.com/samschott/maestral-qt/blob/main/src/maestral_qt/main.py), [`maestral_cocoa/app.py`](https://github.com/samschott/maestral-cocoa/blob/main/src/maestral_cocoa/app.py)). Sam Schott specifically noted that GNOME's AppIndicator extension lacks reliable support for rich custom tray popovers ([issue #428](https://github.com/samschott/maestral/issues/428)).

- **6 distinct tray icon states** (with light & dark monochrome SVGs on Linux, template PDFs on macOS):
  1. `idle` (also used for `CONNECTED`)
  2. `syncing`
  3. `paused`
  4. `disconnected` (used for `CONNECTING`)
  5. `info` (bell/badge variant — shown when `IDLE` *and* `len(sync_errors) > 0`)
  6. `error` (fatal error requiring user action, e.g., revoked token or missing folder)
  ([`maestral_qt/main.py`](https://github.com/samschott/maestral-qt/blob/main/src/maestral_qt/main.py#L75-L84), [`maestral_cocoa/app.py`](https://github.com/samschott/maestral-cocoa/blob/main/src/maestral_cocoa/app.py#L84-L93)).
- **Menu layout when linked:**
  - `Open Dropbox Folder` / `Launch Dropbox Website`
  - Account email & remote storage usage (`39.2% of 2TB used`) — disabled info rows
  - Current status text (e.g., `Up to date`, `Syncing ↑ 6/240...`, `Indexing 4530...`, `Paused`) — disabled info row, refreshed on `aboutToShow` / `on_menu_open`
  - `Show Sync Issues (N)...` (opens a separate `SyncIssueWindow` polling every 1s with per-item `View in folder` / `View on dropbox.com` actions; **does not list conflicts**) ([`maestral_qt/sync_issues_window.py`](https://github.com/samschott/maestral-qt/blob/main/src/maestral_qt/sync_issues_window.py))
  - `Pause Syncing` / `Resume Syncing`
  - `Show Recent Changes...` (opens `ActivityWindow` showing past `get_history()` events—not live in-flight **Pending Changes**—with `View in folder` / `View on dropbox.com`) ([`maestral_qt/activity_window.py`](https://github.com/samschott/maestral-qt/blob/main/src/maestral_qt/activity_window.py))
  - `Snooze Notifications` submenu (`30 min`, `1 hour`, `8 hours`, `Turn on notifications`)
  - `Rebuild Index...`
  - `Preferences...` (account info, unlink, local folder move, **Selective Sync** dialog, bandwidth limits, start on login, notifications toggle, update check interval) ([`maestral_qt/settings_window.py`](https://github.com/samschott/maestral-qt/blob/main/src/maestral_qt/settings_window.py))
  - `Check for Updates...` / `Help Center` / `Quit Maestral` (or `Quit Maestral GUI`)
- **Fatal error dialogs:** Revoked/expired tokens trigger `RelinkDialog`; missing Dropbox folder triggers `DropboxLocationDialog`; unknown exceptions open a stacktrace dialog ([`maestral_qt/main.py`](https://github.com/samschott/maestral-qt/blob/main/src/maestral_qt/main.py#L486-L545)).
- **Missing from GUI:** Live per-file transfer progress / **Pending Changes** queue (CLI-only via `maestral activity`, requested in [issue #428](https://github.com/samschott/maestral/issues/428) and [issue #859](https://github.com/samschott/maestral/issues/859)), local disk usage, conflict list, and **Share Links**.

### Share Links Support (CLI-Only)

- **No GUI support:** A code search across both `samschott/maestral-qt` and `samschott/maestral-cocoa` returns **0** matches for shared links.
- **Full CLI parity (`maestral sharelink`):** Implemented after [issue #213](https://github.com/samschott/maestral/issues/213) ([`src/maestral/cli/cli_core.py`](https://github.com/samschott/maestral/blob/main/src/maestral/cli/cli_core.py#L438-L520), [`src/maestral/main.py`](https://github.com/samschott/maestral/blob/main/src/maestral/main.py#L1322-L1391)):
  - `maestral sharelink create <path> [-p PASSWORD] [-e YYYY-MM-DD]` — prints the **Share Link** URL to stdout (easy to pipe to `wl-copy`/`pbcopy`; note Dropbox Basic accounts reject password/expiry).
  - `maestral sharelink list [<path>...] [-l|--long]` — lists active **Share Links** (up to 1,000), showing URL, Item, Access (`public`/`team`/`password`), and Expiry in `-l` table view.
  - `maestral sharelink revoke <url>...` — revokes one or more **Share Links**.

### CLI + Systemd + Daemon IPC Design (Standout Pattern)

Maestral's headless Linux operations are unusually clean and well-engineered:
- **Rich, scriptable CLI:** 24 subcommands grouped into Core (`start`, `stop`, `gui`, `pause`, `resume`, `auth`, `sharelink`), Information (`status`, `filestatus`, `activity`, `history`, `ls`, `config-files`), Settings (`autostart`, `excluded`, `notify`, `bandwidth-limit`), and Maintenance (`move-dir`, `rebuild-index`, `revs`, `diff`, `restore`, `log`, `config`, `completion`) ([`src/maestral/cli/cli_main.py`](https://github.com/samschott/maestral/blob/main/src/maestral/cli/cli_main.py)). `maestral ls` adapts output when stdout is not a TTY (one name per line) ([`src/maestral/cli/cli_info.py`](https://github.com/samschott/maestral/blob/main/src/maestral/cli/cli_info.py)).
- **Zero-dependency `sd_notify` + watchdog:** Instead of requiring `python-systemd` C bindings, Maestral implements `SystemdNotifier` in ~25 lines of stdlib `socket.AF_UNIX` `SOCK_DGRAM` writing `READY=1`, `STOPPING=1`, and periodic `WATCHDOG=1` every `WATCHDOG_USEC / 2` to `$NOTIFY_SOCKET` ([`src/maestral/utils/integration.py`](https://github.com/samschott/maestral/blob/main/src/maestral/utils/integration.py), [`src/maestral/daemon.py`](https://github.com/samschott/maestral/blob/main/src/maestral/daemon.py)).
- **Parameterized systemd user template:** `maestral autostart -Y` generates `~/.local/share/systemd/user/maestral-daemon@.service` with `Type=notify`, `WatchdogSec=30`, `ExecStart=... start --foreground --config-name %i`, `ExecStop=... stop --config-name %i`, and an `ExecStopPost` failure alert via `notify-send` ([`src/maestral/autostart.py`](https://github.com/samschott/maestral/blob/main/src/maestral/autostart.py), [`docs/autostart`](https://maestral.app/docs/autostart)).
- **Separate daemon vs. GUI autostart:** CLI `maestral autostart` registers the systemd user service (Linux) or `launchd` daemon agent (macOS), whereas GUI "Start on login" registers an XDG `.desktop` entry (`~/.config/autostart/maestral-<config>.desktop` with `X-GNOME-Autostart-Delay=2` and `X-KDE-autostart-after=panel`) or macOS GUI `launchd` agent—and if both are enabled, the GUI simply attaches to the already-running daemon ([`maestral_qt/autostart.py`](https://github.com/samschott/maestral-qt/blob/main/src/maestral_qt/autostart.py), [`docs/autostart`](https://maestral.app/docs/autostart)).
- **IPC caveat (`Pyro5` + `pickle`):** Maestral serializes custom API objects/exceptions over its Unix domain socket with `pickle.loads()` and a stub `check_signature()` function (`pass`) ([`src/maestral/daemon.py`](https://github.com/samschott/maestral/blob/main/src/maestral/daemon.py#L101-L133)). That couples clients strictly to Python + matching Maestral versions (causing version-mismatch breakage like [`maestral-qt#25`](https://github.com/samschott/maestral-qt/issues/25), [`maestral-qt#31`](https://github.com/samschott/maestral-qt/issues/31)) and prevents non-Python file-manager plugins (e.g., C++/Qt Dolphin plugins or Rust tools) from speaking the IPC protocol natively.

---

## 6. Top Recurring User Complaints & Engineering Pitfalls

Derived directly from `samschott/maestral` and `samschott/maestral-qt` GitHub issues and official docs:

1. **Linux system tray fragility (GNOME, KDE, Wayland, startup races):**
   - Missing/invisible tray icons across GNOME 3+, KDE Plasma, Fedora, and Wayland ([issue #46](https://github.com/samschott/maestral/issues/46), [issue #8](https://github.com/samschott/maestral/issues/8), [issue #284](https://github.com/samschott/maestral/issues/284), [issue #445](https://github.com/samschott/maestral/issues/445)). GNOME dropped native tray support (requiring `gnome-shell-extension-appindicator`), Qt's `QSystemTrayIcon` hit SVG/HighDPI/platform-plugin regressions (`QTBUG-61898` workaround polling `isSystemTrayAvailable()` every 1s in [`maestral_qt/main.py`](https://github.com/samschott/maestral-qt/blob/main/src/maestral_qt/main.py#L170-L176)), and pip-installed PyQt6 frequently failed to launch with missing system `libxcb-cursor0` / `libxcb-xinerama0` libraries ([issue #545](https://github.com/samschott/maestral/issues/545), [`maestral-qt#29`](https://github.com/samschott/maestral-qt/issues/29)).
2. **Linux packaging & Python dependency rot:**
   - Shipping primarily via PyPI/venv (~160 MB with PyQt) instead of native distro packages, Flatpak, or AppImage caused recurring breakage whenever upstream Python, `PyQt`, `dropbox`, or `keyring` updated ([issue #356](https://github.com/samschott/maestral/issues/356), [issue #969](https://github.com/samschott/maestral/issues/969), [issue #509](https://github.com/samschott/maestral/issues/509), [issue #723](https://github.com/samschott/maestral/issues/723), [issue #860](https://github.com/samschott/maestral/issues/860)).
3. **Lack of on-demand / virtual files ("Smart Sync") & no include-list mode:**
   - Users with large Dropbox accounts repeatedly asked for online-only placeholders ([issue #462](https://github.com/samschott/maestral/issues/462), [issue #561](https://github.com/samschott/maestral/issues/561)) or an include-only sync mode ([issue #828](https://github.com/samschott/maestral/issues/828)); filling local disk during sync even locked users out of excluding folders due to `BusyError` ([issue #394](https://github.com/samschott/maestral/issues/394)).
4. **Linux `inotify` watch exhaustion & unexpected watcher scope:**
   - Mirroring deep trees requires one kernel `inotify` watch per directory; hitting `fs.inotify.max_user_watches` breaks live sync until the user edits `/etc/sysctl.conf` with `sudo` ([issue #305](https://github.com/samschott/maestral/issues/305), [issue #241](https://github.com/samschott/maestral/issues/241), [`docs/inotify-limits`](https://maestral.app/docs/inotify-limits)).
5. **Keyring / Secret Service landmines on Linux:**
   - D-Bus activation of `org.freedesktop.secrets` starts `gnome-keyring-daemon` even when a user switched to KeePassXC, blocking KeePassXC from claiming the bus ([issue #352](https://github.com/samschott/maestral/issues/352)). Headless sessions silently fall back to plaintext `~/.local/share/python_keyring/keyring_pass.cfg`, and `keyring` library updates broke daemon startup ([`docs/keyring`](https://maestral.app/docs/keyring), [issue #723](https://github.com/samschott/maestral/issues/723)).
6. **Sync correctness & safety pitfalls (mass deletion, 0-byte uploads, false conflicts, infinite indexing):**
   - **Accidental mass remote deletion:** If the local Dropbox directory went missing (e.g., unmounted drive or user error) and a remote download recreated the parent directory before the local-existence check ran, Maestral interpreted the nearly-empty directory as the user deleting all other files and propagated deletions to Dropbox ([issue #295](https://github.com/samschott/maestral/issues/295), [issue #452](https://github.com/samschott/maestral/issues/452)).
   - **Zero-byte uploads & re-upload loops:** Bugs in retry logic on data-corruption/macOS bundle edits (e.g., Scrivener `.scriv`, iWork packages) left 0-byte remote files or triggered full re-uploads ([issue #925](https://github.com/samschott/maestral/issues/925), [issue #926](https://github.com/samschott/maestral/issues/926), [issue #850](https://github.com/samschott/maestral/issues/850)).
   - **False folder conflicts & stuck indexing:** Recursive `ctime` heuristics produced false nested folder conflicts ([issue #116](https://github.com/samschott/maestral/issues/116)), and large/malformed accounts hit endless `"Indexing remote Dropbox"` or multi-core CPU/RAM spikes during initial hashing ([issue #491](https://github.com/samschott/maestral/issues/491), [issue #205](https://github.com/samschott/maestral/issues/205), [issue #998](https://github.com/samschott/maestral/issues/998)).
   - **Network saturation:** 6 concurrent upload threads saturated asymmetric home uplinks and caused cascading timeouts before bandwidth throttling was added ([issue #438](https://github.com/samschott/maestral/issues/438)).
7. **Silent/opaque conflicts & missing file-manager integration:**
   - Users repeatedly requested Nautilus/Dolphin/Finder status badges and right-click **Share Link** creation ([issue #334](https://github.com/samschott/maestral/issues/334), [issue #443](https://github.com/samschott/maestral/issues/443), [issue #213](https://github.com/samschott/maestral/issues/213)) and complained that the tray menu hid live upload queues ([issue #428](https://github.com/samschott/maestral/issues/428), [issue #859](https://github.com/samschott/maestral/issues/859)).
8. **Duplicate login items & background crashes on macOS:**
   - Registering a `launchd` plist ("Allow in the Background") alongside a user-added "Open at Login" item spawned two menu-bar icons on macOS Sonoma ([issue #986](https://github.com/samschott/maestral/issues/986)), while `rubicon-objc` FFI memory issues caused unexplained background crashes across macOS sleep/wake cycles ([issue #939](https://github.com/samschott/maestral/issues/939), [issue #808](https://github.com/samschott/maestral/issues/808)).

*Uncertainty note:* Because `samschott/maestral` was archived in July 2026 and we inspected source code, docs, and GitHub issues rather than running a live Dropbox-linked instance, runtime memory/CPU benchmarks under 2026 kernels/macOS releases are not empirically re-measured here.

---

## 7. Concrete Takeaways for Outpost Drive (Adopt vs. Avoid)

### Patterns to Adopt

1. **Daemon-first architecture with independent lifecycle ownership (for #1263 & #1267):**
   - Decouple the headless sync daemon (`outpost-drive-daemon`) from the tray GUI and CLI, communicating over a local Unix domain socket (Linux/macOS) / named pipe (Windows).
   - Adopt Maestral's **attach-or-spawn ownership rule**: if the tray UI attaches to an already-running systemd/launchd daemon, quitting the tray exits only the UI; if the tray spawned the daemon, quitting stops both.
   - Adopt Maestral's **multi-config isolation** (per-`Instance`/per-`User` socket, lockfile, SQLite DB, and state directory) from day one so additive multi-account later requires zero schema rewrite.
2. **Zero-dependency `systemd` user-service & `sd_notify` integration (for #1263 & #1267):**
   - Implement direct `SOCK_DGRAM` `$NOTIFY_SOCKET` support (`READY=1`, `WATCHDOG=1`, `STOPPING=1`) in Rust with no C library dependency, plus a templated user unit (`outpost-drive@.service`) and `ExecStopPost` failure notification.
   - Keep `X-GNOME-Autostart-Delay` / `X-KDE-autostart-after=panel` (or equivalent tray-availability retry loop) so the tray icon survives Linux login races.
3. **First-class, scriptable CLI with machine-friendly output (for #1263, #1267, #1268):**
   - Mirror Maestral's clean CLI ergonomics (`status`, `filestatus`, `activity`, `history`, `sharelink create/list/revoke`, `pause/resume`, `diff/restore`), adapting output when stdout is non-TTY. Even users with GUIs rely on CLI parity for headless servers, SSH sessions, and custom file-manager scripts.
4. **Content-hash deduplication & server-side CAS on writes/deletes (for #1263):**
   - Always check content hash before re-uploading unchanged bytes, and send conditional `write_etag` / `parent_rev` on both updates *and* deletes so offline deletes can never silently wipe newer server edits.
5. **Recursive folder status roll-up with clear precedence (for #1268):**
   - Maestral's `get_file_status` precedence (`uploading`/`downloading` > `error` > `up to date`) is a clean baseline for Outpost Drive's expanded overlay contract (adding online-only cloud, **Available Offline**, auto-cached, **Pending Changes**, and conflict).

### Anti-Patterns to Avoid

1. **Do NOT use language-specific RPC (`Pyro5` + `pickle`) or global-only `status_change_longpoll` (for #1263 & #1268):**
   - Use a **language-neutral, versioned local IPC protocol** (e.g., JSON-RPC / length-prefixed Protobuf over Unix socket) with **per-directory push invalidation / event subscriptions**. That lets Folio, C++/Qt6 Dolphin (`KOverlayIconPlugin`), Python Nautilus (`nautilus-python`), the tray app, and the CLI share one fast, non-blocking IPC seam without polling every visible file on every global sync tick.
2. **Do NOT rely on a plain local folder mirror + deny-list selective sync (for #1263):**
   - Maestral's issue tracker proves that mirror-only + `excluded_items` fails large libraries (no on-demand hydration, no include-only mode, `inotify` watch exhaustion, destructive **Free Up Space** that makes files vanish locally). Outpost Drive's virtual filesystem (FUSE on Linux, File Provider on macOS, `CldApi.dll` on Windows) with explicit **Available Offline** marks separate from a capped LRU auto-cache directly solves Maestral's #1 architectural limitation—and avoids consuming `inotify` watches for the entire tree.
3. **Do NOT block **Free Up Space** behind the main sync lock (for #1263 & #1267):**
   - Never repeat Maestral's `BusyError` trap ([issue #394](https://github.com/samschott/maestral/issues/394)) where a full disk during download prevented users from freeing space. Evicting auto-cache and unmarking **Available Offline** items must remain available even while sync is active or paused.
4. **Do NOT bury conflicts as silent renamed files outside the Issues/Conflicts UI (for #1263 & #1267):**
   - Unlike Maestral (which omits `SyncStatus.Conflict` from `sync_errors` and leaves users hunting for `conflicted copy` filenames), Outpost Drive must treat conflicts as first-class records with timestamp + device attribution, visible count badges, one-click open of both versions, and **Keep mine / Keep the server's / Keep both**.
5. **Do NOT ship a menu-only tray that hides Pending Changes and Share Links (for #1267):**
   - Maestral users repeatedly asked for in-flight **Pending Changes** visibility and GUI **Share Link** management—and GNOME's AppIndicator limitations were the main reason Maestral avoided rich popovers. For Outpost Drive's Offline Manager tray UI, plan explicitly for how the tray opens a real window/panel on GNOME/Wayland (rather than assuming every Linux panel supports custom tray-attached popovers) and expose **Pending Changes**, **Available Offline** vs. auto-cache disk breakdown, Conflicts, and **Share Links** in the GUI as well as the CLI.
6. **Do NOT skip native file-manager integration or rely on `pip`-style packaging on Linux (for #1268):**
   - Maestral's omission of Nautilus/Dolphin plugins stemmed directly from Python virtualenv packaging constraints. Shipping native distro packages (and coordinating first-class Folio, Dolphin Qt6 `KOverlayIconPlugin`/ServiceMenus, and Nautilus `nautilus-python` integration, with the tray's "Add folder" picker as fallback) avoids the single biggest UX gap Maestral users hit when migrating off official Dropbox.
7. **Guard rigorously against missing-root mass deletion and Linux Secret Service races (for #1263 & #1267):**
   - Treat an empty or unmounted root directory as a fatal mount/state error—never recreate a parent folder during download and then infer local deletions ([issue #295](https://github.com/samschott/maestral/issues/295)).
   - Handle Linux Secret Service gracefully (avoid silently spawning a conflicting keyring daemon or silently dropping to plaintext without clear user consent/visibility) and avoid double-registering macOS Login Items + `launchd` background items ([issue #986](https://github.com/samschott/maestral/issues/986)).
