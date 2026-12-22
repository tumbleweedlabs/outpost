# Competitor Research: Insync

> **Wayfinder ticket:** [#1275](https://github.com/tumbleweedlabs/outpost/issues/1275) (under map [#1256](https://github.com/tumbleweedlabs/outpost/issues/1256))
> **Informs:** [#1263](https://github.com/tumbleweedlabs/outpost/issues/1263) (`outpost-drive-core`), [#1267](https://github.com/tumbleweedlabs/outpost/issues/1267) (Offline Manager tray, conflicts & Share Links), [#1268](https://github.com/tumbleweedlabs/outpost/issues/1268) (Linux file managers), [#1269](https://github.com/tumbleweedlabs/outpost/issues/1269) (Linux packaging & plugin distribution)
> **Primary sources checked:** Official Insync APT/YUM repositories (`apt.insync.io`, `yum.insync.io`), official Insync Linux packages (`cdn.insynchq.com`), Insync's open-source Dolphin plugin repo (`github.com/insynchq/dolphin-insync-plugin`), official Insync forums and release notes (`forums.insynchq.com`), `www.insynchq.com/downloads/linux`, and Arch User Repository (AUR) `PKGBUILD` recipes.
> **Verification note (2026-12-22):** `help.insynchq.com` returned `HTTP 502 Bad Gateway` during live verification; claims about closed-source macOS/Windows GUI screens that depend solely on Help Center screenshots are marked as unverified where direct inspection was not possible.

## Vocabulary Mapping to Outpost `GLOSSARY.md`

Insync is a commercial, closed-source multi-cloud folder sync client (Google Drive, OneDrive/SharePoint, Dropbox) built on Python + Qt/Chromium Embedded Framework (CEF), with GPLv2-licensed Linux file-manager plugins. Its mental model differs fundamentally from **Outpost Drive**'s virtual-drive + on-demand architecture:

| Outpost Canonical Term | Insync Equivalent / Reality | Key Difference |
| --- | --- | --- |
| **Outpost Drive** (virtual mount) | **Base Folder** + **Local/Cloud Selective Sync** | No virtual filesystem or on-demand placeholders; every synced item is a full local mirror on disk. |
| **Available Offline** | **Synced** (checked in Selective Sync) | Binary only — there is no distinction between an explicit offline pin and an evictable automatic cache. |
| **Free Up Space** | **Selectively Unsync** | Deletes the local copy and hides the item from the local file manager entirely (it stays visible only in Insync's in-app Cloud Browser). |
| **Pending Changes** | **Sync queue / Feed / Errors & Conflicts** | Local mutations waiting to upload or blocked by an unresolved conflict; no separate offline-queue view with cancel/retry controls like mobile Pending Changes. |
| **Share Link** | **Share / Open share dialog / Get link** | Provider-specific sharing dialogs; Insync 3 dropped Insync 1.x's direct one-click "Copy link" context menu in favor of opening a share dialog, drawing multi-year user complaints. |

---

## 1. Product Architecture & Mount Mechanism

Insync does **not** implement a virtual drive or on-demand placeholder filesystem on any platform — no FUSE on Linux, no Apple File Provider (`NSFileProviderReplicatedExtension`) on macOS, and no Windows Cloud Files API (`CldApi.dll`) on Windows.

- **Local folder mirroring across all three OSes:** Insync runs a local sync engine (packaged via PyInstaller, using Python + Qt on Linux and CEF/`cefpython3` on Windows, evidenced by crash tracebacks in [`ideskwin\app.py` / `cefpython3`](https://forums.insynchq.com/t/windows-11-insync-does-not-start-python-related-issue-with-new-build/36835) and [`ideskasync/coreloop.py`](https://forums.insynchq.com/t/insync-headless-fails-to-register-atexit-under-investigation-roll-back-to-3-2-7-for-now/36572)) that watches ordinary local directories using OS filesystem watchers (e.g. `inotify` on Linux — see the [v3.9.12 inotify watch fix](https://forums.insynchq.com/t/new-insync-version-3-9-12-linux/37449)) and mirrors files against cloud APIs.
- **Base Folder + Arbitrary Folder Mapping (2-way & 1-way sync):** Unlike a single virtual mount root, Insync pairs a default **Base Folder** with **Cloud Selective Sync** (map different cloud folders to different local drives/paths) and **Local Selective Sync** (sync existing local folders outside the Base Folder without moving them), plus per-folder **2-way** or **1-way** sync rules and **file matching** to adopt pre-existing local trees without re-downloading ([`www.insynchq.com/downloads/linux`](https://www.insynchq.com/downloads/linux); [file-matching forum thread](https://forums.insynchq.com/t/sync-already-existing-populated-folder-without-having-to-re-download-everything-first-solved-via-file-matching-feature/1671)).
- **No on-demand placeholders (confirmed not on roadmap as of mid-2024, still absent in late 2026):** Users have requested OneDrive-style placeholders / Linux FUSE on-demand mounts since 2015 ([FUSE on-demand request](https://forums.insynchq.com/t/mount-google-drive-folder-on-linux-via-fuse-and-sync-on-demand/15122), [Smart Sync request](https://forums.insynchq.com/t/smart-sync-functionality/10848), [Files on Demand request](https://forums.insynchq.com/t/files-on-demand-please/15856)). In July 2024 Insync support confirmed on-demand placeholders were *"currently not in our road map for development yet"* ([On-Demand Sync like OneDrive](https://forums.insynchq.com/t/on-demand-sync-like-onedrive/19847)), and discussions through November 2026 confirm Insync remains full-local-mirror only.
- **Separate per-OS release trains:** Releases diverge across OSes — as of December 2026, Linux desktop is on `3.9.12` ([v3.9.12 Linux](https://forums.insynchq.com/t/new-insync-version-3-9-12-linux/37449)), macOS is on `3.9.9` ([v3.9.9 Mac](https://forums.insynchq.com/t/new-insync-version-3-9-9-mac/36858)), Windows is on `3.8.11` ([v3.8.11 Windows](https://forums.insynchq.com/t/new-insync-version-3-8-11-windows/36822)), and Linux headless is on `3.2.12` ([Headless v3.2.12](https://forums.insynchq.com/t/new-headless-version-3-2-12/37334)).

---

## 2. Available Offline & Free Up Space Workflows

Because Insync has no virtual placeholders, it collapses Outpost's two-layer model (**Available Offline** + disposable automatic cache + **Free Up Space** returning items to cloud-only stubs) into a single binary toggle: **synced locally vs. absent locally**.

- **Marking items Available Offline (Selective Sync):** Users open Insync's in-app **Cloud Browser** (a full-window remote tree browser inside the desktop app) and select folders or individual files to sync down to disk. Everything checked is permanently downloaded and kept current on disk — effectively always **Available Offline**.
- **Folder inheritance & partial folders:** When a user syncs only selected children inside a parent directory ("partial folder"), Insync tracks partial vs. full sync state and historically exposed a preference for whether new remote children added under partial folders sync down automatically. When selective-sync state drifts or resets (for example, the May 2026 regression where OneDrive suddenly began syncing *all* cloud folders on two Linux machines), users with small disks hit immediate disk exhaustion and had to remove and re-add the account ([OneDrive syncing ALL files and folders](https://forums.insynchq.com/t/onedrive-syncing-all-files-and-folders/37234)).
- **Free Up Space ("Selectively Unsync") UX trap:** Unchecking an item or invoking **Selectively Unsync** removes the local file/folder from disk while keeping the cloud copy intact. Because there are no placeholders, the item **disappears from the user's file manager completely**. Users repeatedly mistake "Selectively Unsync" for "stop syncing this folder but keep my local files" and panic when their local directory vanishes ([Selective Unsync thread](https://forums.insynchq.com/t/selective-unsync/2556); [Removing files with Selective Sync does not free up hard drive space](https://forums.insynchq.com/t/removing-files-with-selective-sync-does-not-free-up-hard-drive-space/611), where users also hit OS Trash retention preventing reclaimed space).
- **No automatic cache or eviction:** Because Insync never hydrates files on demand, there is no automatic LRU cache, no storage cap, and no eviction UX. Disk-usage management is strictly manual via Selective Sync and glob-based **Ignore Rules** (which only apply to *new* files, not already-synced items — exact current UI text unverified due to Help Center 502).

---

## 3. Conflict Detection, Attribution & Resolution UX

Insync's conflict system evolved in direct reaction to early user outrage over silent overwrites in Insync 1.x/3.0, and became one of its most discussed features when the **Conflicts feed and conflict-handling settings** shipped in [Insync 3.1.2 (April 2020)](https://forums.insynchq.com/t/new-insync-version-3-1-2/15832).

- **Historical silent-overwrite backlash:** Before v3.1.2, Insync silently uploaded the local copy as a new cloud revision without warning the user ([No warning when file conflicts arise - DANGER!](https://forums.insynchq.com/t/no-warning-when-file-conflicts-arise-danger/12559)). Users rightly argued that relying on time-limited cloud version history with zero local alert causes silent data loss.
- **Conflict categories & rule matrix:** Insync tracks conflicts across modification collisions (local edit vs. cloud edit), edit-vs-delete collisions (e.g., *"local edit at the same time as cloud delete"* — [Conflict resolution queue thread](https://forums.insynchq.com/t/conflict-resolution-add-new-option-resolve-all-conflicts-in-the-queue-with-this-option/16967)), and same-name collisions. For modification conflicts, users configure a global default rule:
  - **Always ask** (halts the item and queues it in the **Conflicts** feed for manual action),
  - **Keep local changes and upload**, or
  - **Keep cloud changes and download** ([Problem with Conflicts Handling](https://forums.insynchq.com/t/problem-with-conflicts-handling/15872)).
- **Missing "Keep newest" & missing "Keep both" ergonomics:** Immediately after v3.1.2 shipped, multi-machine users complained there was no *"Keep newest by timestamp"* option and that choosing between local vs. cloud blindly without knowing which machine edited last was error-prone ([Problem with Conflicts Handling](https://forums.insynchq.com/t/problem-with-conflicts-handling/15872)). For same-name / duplicate-name conflicts on Google Drive, Insync appends ` (2)`, ` (3)` (`File (2).jpg`) rather than a clear conflict tag or timestamp + device attribution, which collides with normal filenames and makes conflicts hard to spot ([Revise naming convention for conflict files](https://forums.insynchq.com/t/revise-naming-convention-for-conflict-files/19369)).
- **Painful bulk resolution:** When dozens of identical conflicts occur at once under **Always ask**, users had to click through them one by one or temporarily alter their global rule because the Conflicts feed lacked a one-shot *"Resolve all conflicts in the queue with this action"* control ([Add "Resolve all conflicts in the queue"](https://forums.insynchq.com/t/conflict-resolution-add-new-option-resolve-all-conflicts-in-the-queue-with-this-option/16967); [Bulk Handling Conflicts](https://forums.insynchq.com/t/bulk-handling-conflicts/19204)).
- **Attribution & side-by-side comparison:** *Uncertainty note:* Because `help.insynchq.com` was unreachable and Insync is closed-source, whether recent 3.9.x builds show per-device attribution or built-in diff/compare inside the Conflicts feed could not be directly verified; forum threads through 2023–2024 mention filename/side choice (`Keep local` / `Keep cloud`) without any built-in diff viewer or originating-device label.

---

## 4. File-Manager Status Icons/Overlays & Context Menus

Insync's Linux file-manager integration is its standout engineering artifact — and also a textbook warning on packaging, IPC, and ABI drift. We inspected the actual official `.deb` packages from `apt.insync.io` / `cdn.insynchq.com`, the Fedora 42 RPM metadata from `yum.insync.io`, and the first-party C++ source of [`insynchq/dolphin-insync-plugin`](https://github.com/insynchq/dolphin-insync-plugin).

### Exact Overlay Emblem State Set

Because Insync has no on-demand placeholders, it has **no "online-only / cloud" or "auto-cached" state**. Its daemon IPC (`GET-FILE-STATUS`) returns only **4 strings**: `"SYNCED"`, `"SYNCING"`, `"ERROR"`, or `"UNKNOWN"` (no emblem).

| IPC Status | Folder Shared? (`IS-FILE-SHARED`) | Emblem Icon Name Pattern (`<fm>` = `nautilus` / `nemo` / `caja` / `dolphin`) | Meaning |
| --- | --- | --- | --- |
| `SYNCED` | No | `<fm>-emblem-insync-synced` | Synced & local |
| `SYNCED` | Yes (dirs only) | `<fm>-emblem-insync-synced-shared` | Synced shared folder (Python plugins only; **not wired in Dolphin C++**) |
| `SYNCING` | No / Yes | `<fm>-emblem-insync-syncing` / `...-shared` | Active transfer / **Pending Changes** |
| `ERROR` | No / Yes | `<fm>-emblem-insync-error` / `...-shared` | Sync error or conflict |
| `UNKNOWN` | — | *(none)* | Outside synced tree or ignored |

*Note:* The plugin packages also ship PNGs named `<fm>-emblem-insync-synced-callbacks.png` and `...-active.png` (no SVGs), which are not referenced by the inspected Python or Dolphin C++ plugin code. In [`overlayiconinsyncplugin.cpp`](https://github.com/insynchq/dolphin-insync-plugin/blob/master/overlayiconinsyncplugin.cpp), Dolphin only checks `SYNCED`, `SYNCING`, and `ERROR` — it never calls `IS-FILE-SHARED` even though the `.deb` bundles the `-shared` icon assets.

### Thin-Client Unix-Socket IPC Architecture (Linux)

All five Linux plugins are thin shims that talk to the Insync daemon over a hardcoded Unix domain socket at `/tmp/insync<uid>.sock` (`AF_UNIX`, `SOCK_STREAM`, JSON request/response):

1. `{"command": "GET-FILE-STATUS", "full_path": "<realpath>"}` → `"SYNCED" | "SYNCING" | "ERROR" | "UNKNOWN"`
2. `{"command": "IS-FILE-SHARED", "full_path": "<realpath>"}` → boolean (called only for directories in Nautilus/Nemo/Caja)
3. `{"command": "CONTEXT-MENU-ITEMS", "full_path": "<realpath>"}` → `[title, [[label, method], ...]]`
4. `{"method": "<method>", "full_path": "<path>"}` → executes the chosen action inside the daemon

**Design strength:** The daemon dynamically drives all context-menu labels, separators, and disabled states (`CONTEXT-MENU-ITEMS`), so the five plugins contain zero business logic and stay ~100–220 LOC each.

**Serious implementation flaws verified directly in the shipped plugin code:**
- **Single-file selection only:** Every single Linux plugin — Nautilus, Nemo, Caja, Thunar, *and* Dolphin ([`fileitemactioninsyncplugin.cpp`](https://github.com/insynchq/dolphin-insync-plugin/blob/master/fileitemactioninsyncplugin.cpp)) — explicitly bails out when `len(files) != 1` (`// For simplicity, let's just handle a single file for now` / `# TODO what can we do with mutiple files here`). Selecting 2+ files hides the entire Insync context menu.
- **No push invalidation in Dolphin:** `OverlayIconInsyncPlugin` never emits `KOverlayIconPlugin::overlaysChanged()`, and opens a **new blocking `QLocalSocket`** (`waitForConnected(100ms)` + `waitForReadyRead(100ms)`) for every file in a directory, while leaking a heap-allocated `new QJsonDocument(command)` on every call in [`insyncdolphinpluginhelper.cpp`](https://github.com/insynchq/dolphin-insync-plugin/blob/master/insyncdolphinpluginhelper.cpp) and reading only a single packet (`while (waitForReadyRead) { ... break; }`).
- **Unguarded crash risk in Dolphin:** `FileItemActionInsyncPlugin::getContextMenuActions` calls `menuinfo.at(0)` and `menuinfo.at(1)` without checking list length, matching user reports that Insync's official Plasma 6 build omitted community crash fixes ([Plasma 6 Dolphin thread, post #103](https://forums.insynchq.com/t/insync-dolphin-does-not-work-with-plasma-6-new-version-available/19800)).
- **Hardcoded `/tmp/insync<uid>.sock`:** Uses `/tmp` instead of `$XDG_RUNTIME_DIR`, creating friction with private-`/tmp` sandboxes and Flatpak.
- **Thunar limitation:** `insync-thunar-plugin.py` implements `Thunarx.MenuProvider` only (context menu, no emblems), because Thunar's `thunarx` extension API does not provide overlay emblems.

### Linux Package Split & ABI / Distro Lessons

Insync ships **separate optional subpackages** in its `contrib` APT component ([`apt.insync.io` Ubuntu Noble `Packages`](https://apt.insync.io/ubuntu/dists/noble/contrib/binary-amd64/Packages)), Fedora YUM/DNF repos ([`yum.insync.io` Fedora 42](https://yum.insync.io/fedora/42/repodata/repomd.xml)), and community-repackaged AUR recipes:

| Package | File Manager | Extension Mechanism | APT Depends (`noble/contrib`) | Packaging / ABI Traps Observed |
| --- | --- | --- | --- | --- |
| `insync-nautilus` | GNOME Files (Nautilus) | Python (`Nautilus.MenuProvider`, `Nautilus.InfoProvider`) | `insync, nautilus, python3-nautilus \| python-nautilus` | Broke across Nautilus 43 / `nautilus-python` 4.0 signature change (dropped `window` arg from `get_file_items`); now checks `int(Nautilus._version.split(".")[0]) < 4`. Still prints debug noise to stdout and includes Python 2 shims. |
| `insync-dolphin` | KDE Dolphin (Plasma 5) | C++ Qt5/KF5 `.so` + `.desktop` service file | `insync, dolphin` | Broke completely on Plasma 6 (March 2024); official fix took **~2 years** (April 2026) ([103-post thread](https://forums.insynchq.com/t/insync-dolphin-does-not-work-with-plasma-6-new-version-available/19800)). |
| `insync-dolphin-kde6` | KDE Dolphin (Plasma 6) | C++ Qt6/KF6 `.so` (`KOverlayIconPlugin` + `KAbstractFileItemActionPlugin` with embedded JSON) | `insync, dolphin` | **Severe packaging bug:** built with FPM and tagged `Architecture: all` (APT) and `noarch` (Fedora RPM) *despite containing x86_64 ELF `.so` binaries* installed into Debian's `/usr/lib/x86_64-linux-gnu/qt6/plugins/kf6/`! Arch's [AUR `insync-dolphin`](https://aur.archlinux.org/cgit/aur.git/plain/PKGBUILD?h=insync-dolphin) must manually relocate `/usr/lib/x86_64-linux-gnu/qt6` → `/usr/lib/qt6`. Having both `insync-dolphin` and `insync-dolphin-kde6` in the same repo also confused openSUSE/KDE users ([wrong emblems in Plasma 6](https://forums.insynchq.com/t/wrong-insync-emblems-in-dolphin-kde-plasma-6/37232)). |
| `insync-nemo` | Cinnamon Nemo | Python (`Nemo 3.0`, `MenuProvider` + `InfoProvider`) | `insync, nemo, python-nemo \| nemo-python` | Bundles duplicate `nemo-emblem-insync-*` icons in `3.9.5+` (older `3.7.9` relied on `insync-emblem-icons`). |
| `insync-thunar` | Xfce Thunar | Python (`Thunarx.MenuProvider` only) | `insync, thunar, thunarx-python, gir1.2-thunarx-3.0` | Context menu only (no overlay icons). Fedora 42 repo mis-places `x86_64` RPM inside `noarch/` directory even though the payload is pure Python. |
| `insync-caja` | MATE Caja | Python (`Caja.MenuProvider`, `InfoProvider`) | `insync, caja, python3-caja \| python-caja` | Same single-file menu limitation and duplicated `caja-emblem-insync-*` icons. |
| `insync-emblem-icons` | Shared (legacy) | Static PNG/SVG icons (`3.4.2.40983`) | *(none)* | Superseded in `3.9.5+` by duplicating identically themed icons with per-file-manager prefixes inside each plugin package to fix missing-emblem bugs ([v3.9.5 release notes](https://forums.insynchq.com/t/new-insync-version-3-9-5/36062)). |

### macOS & Windows Overlays

- **macOS:** Uses Apple's legacy **Finder Sync Extension** (`FIFinderSync`), not modern File Provider. Historically plagued by macOS unchecking the extension on reboot/OS updates ([Finder extension disabled thread](https://forums.insynchq.com/t/is-your-insync-finder-sync-extension-getting-disabled-regularly-try-this-build-version-1-3-12-36117/7577), [Missing Finder icon integration](https://forums.insynchq.com/t/missing-finder-icon-integration-on-mac-v1-5-1-on-mojave/12661)).
- **Windows:** Uses legacy Explorer `IShellIconOverlayIdentifier` COM handlers — **not** the Cloud Files API `System.StorageProviderUIStatus` column. Because Windows enforces a hard **15-slot global limit** across all shell overlay handlers, Insync's badges silently disappear whenever Dropbox, OneDrive, or TortoiseGit claim the first 15 registry keys, forcing Insync to document manual `regedit` hacks under `HKLM\...\ShellIconOverlayIdentifiers` ([Official Windows overlay workaround](https://forums.insynchq.com/t/windows-workaround-for-file-folder-badges-not-appearing-due-to-overlay-icons-limitation/7117)).

---

## 5. Tray / Menu-Bar UX & Share Links

- **Tray / menu-bar model:** Insync runs a background daemon with a system tray (Linux/Windows) or menu bar (macOS) icon. Unlike lightweight tray popovers (e.g. Dropbox/OneDrive), clicking Insync's tray icon opens a **full desktop application window** containing the multi-account Cloud Browser, Activity/Progress feed, Errors/Actions Required list, and Conflicts feed.
- **Fragile desktop tray integration:**
  - On **Linux Wayland/GNOME** and tray-less desktops (like Pantheon/elementary OS), the tray icon frequently disappears or leaves users unable to open the window at all because re-launching `insync` exits silently when an instance is already running ([Show UI when no status area](https://forums.insynchq.com/t/insync-3-0-linux-show-ui-when-no-status-area/14377); [KDE Plasma Wayland tray icon missing](https://forums.insynchq.com/t/kde-plasma-wayland-tray-icon-missing-with-workaround/17696); [No window decorations & no top-bar icon on GNOME Wayland](https://forums.insynchq.com/t/no-window-decorations-on-gnome-using-wayland/34886)). Even Insync's August 2026 [Flatpak Beta](https://forums.insynchq.com/t/insync-for-flatpak-beta/37274) immediately hit missing tray icons on KDE/Bazzite.
  - On **macOS 27 (October 2026)**, clicking the menu-bar icon broke so only "Quit" appeared, forcing users to open the main window via Spotlight ([Window does not open on macOS 27](https://forums.insynchq.com/t/the-window-does-not-open-when-clicking-macos-27/37324)).
- **Share Links UX regression:** Insync 1.5 let users copy a **Share Link** straight to the clipboard from the file manager context menu. Insync 3 replaced this with opening an in-app **Share dialog** (and broke link-sharing in Nautilus completely for stretches), prompting repeated complaints from users wanting a fast one-click "Copy link" action and CLI parity ([Insync 3 link sharing?](https://forums.insynchq.com/t/insync-3-link-sharing/14553); [Link Sharing not available in Nautilus menu](https://forums.insynchq.com/t/ubuntu-20-10-link-sharing-not-available-in-nautilus-menu/18747); [Get sharing link in terminal](https://forums.insynchq.com/t/get-sharing-link-in-terminal/18853)).
- **Headless / CLI story (split codebase & version lag):**
  - Insync 3.0 launched *without* CLI/headless support, forcing server users back onto legacy 1.5.7 ([Please give back insync-headless in 3.0](https://forums.insynchq.com/t/please-give-back-insync-headless-command-line-tool-in-3-0-version/15110); [FEEDBACK WANTED: Insync 3 headless](https://forums.insynchq.com/t/feedback-wanted-insync-3-headless/15488)).
  - Insync later shipped a separate `insync-headless` package on a lagging `3.2.x` version train (`3.2.12.10784` as of October 2026, built against Debian Buster / Fedora 31 bases even inside Ubuntu Noble and Fedora 42 repos — [`apt.insync.io` `non-free/Packages`](https://apt.insync.io/ubuntu/dists/noble/non-free/binary-amd64/Packages), [Headless 3.2.12 release](https://forums.insynchq.com/t/new-headless-version-3-2-12/37334)).
  - Desktop `insync` and `insync-headless` do **not** share full CLI parity (e.g. no CLI command to mint a **Share Link**, stale Linux man pages — [Incorrect man page on Linux](https://forums.insynchq.com/t/incorrect-man-page-on-linux/36209)), and `insync-headless` suffered major auth-token expiry storms ([84-post auth token expired thread](https://forums.insynchq.com/t/headless-linux-your-authentication-token-has-expired/19127)) and startup crashes ([atexit crash, roll back to 3.2.7](https://forums.insynchq.com/t/insync-headless-fails-to-register-atexit-under-investigation-roll-back-to-3-2-7-for-now/36572)).

---

## 6. Top Recurring User Complaints & Engineering Pitfalls

Ranked by prominence across Insync's official forums (`top.json`), AUR packaging patches, and 2024–2026 release notes:

1. **Per-distro repo breakage & bundled-library ABI rot (the #1 Linux complaint):**
   - Insync bundles old shared libraries (`libstdc++.so.6`, `libgdk_pixbuf-2.0.so.0`, `libpangoft2-1.0.so.0`, `libcrypt.so.1`) inside `/usr/lib/insync/`. On rolling or newer distros, these clash with host Mesa/GTK/glibc and crash the GUI or file dialogs. Arch's [AUR `insync` PKGBUILD](https://aur.archlinux.org/cgit/aur.git/plain/PKGBUILD?h=insync) has to **delete three bundled `.so` files, symlink `libcrypt.so.2` → `libcrypt.so.1`, symlink `gdk-pixbuf` `loaders.cache`, and force `QT_QPA_PLATFORM=xcb`** just to run cleanly!
   - Because Insync maintains separate distro-codename repos (`ubuntu/noble`, `fedora/44`, etc.), every new Fedora, Ubuntu, Mint, or openSUSE release breaks `dnf`/`apt` updates or TLS/OAuth login until Insync manually publishes a matching repo ([Ubuntu Jammy, 76 posts](https://forums.insynchq.com/t/insync-not-working-with-ubuntu-jammy-fixed/18219); [Fedora 41 repo failure, 38 posts](https://forums.insynchq.com/t/fedora-41-insync-repo-failure-build-repo-updated/20313); [Fedora 44 auth failure](https://forums.insynchq.com/t/fixed-update-to-v3-9-10-cannot-get-insync-to-auth-google-on-fedora-44/37206); [openSUSE Leap 16](https://forums.insynchq.com/t/not-starting-on-opensuse-leap-16/36737); [expired APT GPG key, 39 posts](https://forums.insynchq.com/t/apt-key-expired-with-solution/16476)).
2. **Multi-year lag on desktop-environment transitions (Wayland, Plasma 6, HiDPI):**
   - `insync-dolphin` was broken on KDE Plasma 6 for **two full years** (March 2024 – April 2026) ([103-post thread](https://forums.insynchq.com/t/insync-dolphin-does-not-work-with-plasma-6-new-version-available/19800)).
   - Wayland breaks window decorations and tray icons on GNOME ([34886](https://forums.insynchq.com/t/no-window-decorations-on-gnome-using-wayland/34886)), forcing `QT_QPA_PLATFORM=xcb`; X11 HiDPI cursor bugs lingered across 3.9.5 → 3.9.11 ([v3.9.5](https://forums.insynchq.com/t/new-insync-version-3-9-5/36062), [v3.9.11](https://forums.insynchq.com/t/new-insync-version-3-9-11-linux/37260)).
3. **Startup scanning freezes, `inotify` stalls & high-CPU sync loops:**
   - In October 2026, users traced severe whole-desktop freezes during Insync's startup `Scanning...` phase on Linux to repeated `statfs()` calls hitting slow `efivarfs` mounts ([Insync 3.9.11 Linux freezes — efivarfs/statfs](https://forums.insynchq.com/t/insync-3-9-11-linux-freezes-root-cause-identified-workaround-confirmed/37355)).
   - Stale `inotify` watches caused Linux syncing to stop silently until fixed in [v3.9.12](https://forums.insynchq.com/t/new-insync-version-3-9-12-linux/37449), alongside recurring 100% CPU `Scanning...` loops ([16448](https://forums.insynchq.com/t/insync-stuck-with-high-cpu-usage/16448)).
4. **Silent/unexpected local deletions & selective-sync regressions:**
   - Release notes for [v3.9.12 (Dec 2026)](https://forums.insynchq.com/t/new-insync-version-3-9-12-linux/37449) still fix bugs like *"local files being trashed when the OneDrive base folder is not found"* and *"in-progress downloads deleted during a folder refresh"*, and May 2026 users hit selective-sync resets that pulled down entire cloud drives or deleted local files ([37234](https://forums.insynchq.com/t/onedrive-syncing-all-files-and-folders/37234)).
5. **Fragile embedded-runtime updates on Windows & macOS:**
   - Windows updates broke Insync's bundled PyInstaller + `cefpython3` DLL loader in March 2026 ([36835](https://forums.insynchq.com/t/windows-11-insync-does-not-start-python-related-issue-with-new-build/36835), [36833](https://forums.insynchq.com/t/new-dll-import-failed-related-to-cefpython-new-build-posted/36833)), and Windows Smart App Control blocked unsigned/low-reputation binaries ([36733](https://forums.insynchq.com/t/windows-smart-app-control/36733)).
6. **Flatpak sandbox wall:**
   - A 122-post, 9-year-old request ([Insync as Flatpak](https://forums.insynchq.com/t/insync-as-flatpak-linux/9615)) finally reached beta in August 2026 ([37274](https://forums.insynchq.com/t/insync-for-flatpak-beta/37274)), immediately encountering `/dev` sandbox restrictions, missing tray icons, and inability to install host file-manager plugins — directly validating Outpost's decision to avoid Flatpak for Wave 1 FUSE + host plugins.

---

## 7. Concrete Takeaways for Outpost Drive

### Adopt

1. **Daemon-driven thin file-manager plugins over a single local IPC protocol (#1268):**
   - Insync's *best* architectural idea is keeping Nautilus, Nemo, Caja, Thunar, and Dolphin plugins as tiny (~100–200 LOC) stateless clients that query the local daemon for overlay status and dynamic context-menu definitions. Outpost Drive should adopt this thin-plugin pattern so **Folio, Dolphin, Nautilus, Nemo, and Thunar** share one versioned local IPC contract (placed in `$XDG_RUNTIME_DIR/outpost-drive/ipc.sock`, *not* `/tmp/`) without duplicating sync or Share Link logic across five toolkits.
2. **Optional per-file-manager subpackages (#1269):**
   - Splitting `outpost-drive` (core daemon + CLI + tray) from optional `outpost-drive-dolphin`, `outpost-drive-nautilus`, `outpost-drive-nemo`, `outpost-drive-thunar`, and `outpost-drive-omarchy` avoids pulling Qt6/KF6 onto GNOME machines or `python3-nautilus` onto KDE machines.
3. **Explicit Conflict Queue with user-visible alerts + safe defaults (#1263, #1267):**
   - Insync's pre-3.1.2 disaster proves you must **never** silently overwrite conflicts and hope the user checks version history. Surface every conflict prominently in the Offline Manager tray, file-manager emblem, and CLI, and pair it with **clear conflict naming** (including timestamp + device attribution, never ambiguous `File (2).jpg`), **side-by-side metadata comparison** (timestamp, size, device), **Keep Both**, and **batch "Apply to all N similar conflicts"** actions.
4. **One binary, one version train for GUI + headless/CLI (#1267, #1269):**
   - Never fork a separate `outpost-drive-headless` release train like Insync's lagging `3.2.x` package. Ship one `outpost-drive` Rust daemon + CLI that works identically over SSH/systemd and under a desktop session, with full CLI parity — including `outpost-drive share-link <path>` (directly addressing the terminal workflow Insync users had to build third-party tools for).
5. **One-click "Copy Share Link" in context menus (#1267, #1268):**
   - Insync 3's removal of one-click link copying in favor of a heavy modal generated years of complaints. Outpost Drive's context menu should offer direct **Copy Share Link** (copying immediately with a desktop notification/toast, plus a secondary option to manage link settings/revoke in the Offline Manager or web UI).

### Avoid

1. **Avoid full-mirror-only sync without placeholders (#1263):**
   - Insync's lack of FUSE / File Provider / Cloud Files placeholders makes **Free Up Space** destructive-feeling (files vanish from the file manager) and forces users to live inside an in-app Cloud Browser. Outpost Drive's virtual mount lets **Free Up Space** evict local bytes while keeping the file visible and instantly openable on demand, cleanly separating user-marked **Available Offline** pins from the automatic LRU cache.
2. **Avoid blocking per-file sockets, missing push invalidation, and single-file menu bailouts (#1268):**
   - Unlike `insynchq/dolphin-insync-plugin`, Outpost's Dolphin (`KOverlayIconPlugin` + `KAbstractFileItemActionPlugin`) and Nautilus/Nemo/Caja plugins must:
     - maintain a persistent or pooled async/framed IPC connection with **batch status lookup** and **push invalidation** (`overlaysChanged` in Dolphin, `invalidate_extension_info` in Nautilus);
     - support **multi-file selection** (`Make Available Offline`, `Free Up Space` on N selected items — never `if len(files) != 1: return None`);
     - ship an explicit, distinct overlay state set covering **online-only**, **Available Offline**, **syncing / Pending Changes**, and **error / conflict** (with no misleading `-shared` assets left unwired).
3. **Avoid Insync's FPM / `noarch` / bundled-C-library packaging traps (#1269):**
   - Never ship compiled Qt6/KF6 `.so` plugins inside `Architecture: all` / `noarch` packages or hardcode Debian's `/usr/lib/x86_64-linux-gnu/` multiarch path; build architecture-specific `.deb`, `.rpm`, and Arch `PKGBUILD` plugins cleanly against each target's native `KDE_INSTALL_PLUGINDIR` (`/usr/lib/x86_64-linux-gnu/qt6/plugins` on Debian/Ubuntu, `/usr/lib64/qt6/plugins` on Fedora, `/usr/lib/qt6/plugins` on Arch) and keep the C++ Dolphin plugin minimal so KF6 ABI churn is easy to rebuild in CI.
   - Never bundle host graphics/GTK/C++ runtime libraries (`libstdc++`, `libgdk_pixbuf`, `libpangoft2`, `libcrypt`) into a PyInstaller/Qt soup; a lean native Rust core + clean distro-neutral binary eliminates the entire class of Arch/Fedora/openSUSE startup crashes and Wayland `QT_QPA_PLATFORM=xcb` hacks.
   - Never gate `apt`/`dnf` repo availability on hand-minted per-codename repos that break every six months on Fedora/Ubuntu upgrades — use distribution-agnostic repo channels where possible (with CI smoke tests on new distro releases) and automated GPG key rotation well before expiry.
4. **Avoid silent unmount/missing-root deletion disasters & `efivarfs` scans (#1263):**
   - Guard against Insync's v3.9.12 failure modes: never treat a missing/unmounted root or vanished `inotify` watch as a mass delete, and never call `statfs()` across unrelated system mounts (like `/sys/firmware/efi/efivars`) during startup scans.
5. **Avoid tray-only UI lockouts (#1267):**
   - Always make re-running `outpost-drive ui` (or clicking the desktop launcher) bring the Offline Manager window to the foreground even on tray-less Wayland compositors or when a system tray icon fails to register.
