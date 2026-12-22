# Competitor Research: iCloud Drive

Research for Wayfinder ticket [#1270](https://github.com/tumbleweedlabs/outpost/issues/1270) (under map [#1256](https://github.com/tumbleweedlabs/outpost/issues/1256)), informing [#1263](https://github.com/tumbleweedlabs/outpost/issues/1263) (`outpost-drive-core`), [#1267](https://github.com/tumbleweedlabs/outpost/issues/1267) (Offline Manager tray UI, conflicts, and Share Links), and [#1268](https://github.com/tumbleweedlabs/outpost/issues/1268) (Linux file-manager integration).

All concepts below are mapped onto Outpost's canonical `GLOSSARY.md` vocabulary (**Outpost Drive**, **Available Offline**, **Free Up Space**, **Pending Changes**, **Share Link**) to allow clean side-by-side comparison across all six competitor studies.

## Terminology Mapping

| Outpost Term (`GLOSSARY.md`) | iCloud Drive (macOS 15+) | iCloud for Windows (v10+ / Store) |
| --- | --- | --- |
| **Available Offline** (user-marked, protected from auto-eviction) | **Keep Downloaded** (Finder checkmark toggle; `FPPinOperation` / `com.apple.fileprovider.pinned`) | **Always keep on this device** (File Explorer checkmark toggle; Cloud Files pinned attribute) |
| **Auto-cache** (materialized on access, evictable by OS) | **Downloaded** (via open or **Download Now**, when *Optimize Mac Storage* is ON) | **Downloaded** (green checkmark in white circle; evictable by Windows Storage Sense) |
| **Online-only placeholder** | **In iCloud** (APFS dataless file with `SF_DATALESS`) | **Cloud** (Windows Cloud Files placeholder) |
| **Free Up Space** | **Remove Download** (evicts local data; requires *Optimize Mac Storage* ON) | **Free up space** (dehydrates local data **and** unpins if previously pinned) |
| **Pending Changes** | **Waiting to Upload** (dotted cloud icon; no dedicated queue UI) | **Waiting to download** / syncing (blue circular arrows; no dedicated queue UI) |
| **Share Link** | **Share a Link** (*People you choose* or *Anyone with the link*) | **Share with iCloud Drive → Share a Link** |

---

## 1. Product Architecture & Mount Mechanism

### macOS (File Provider + APFS Dataless Files)
- **Legacy vs. modern stack:** Historically, iCloud Drive relied on the per-user `bird` daemon and hidden `.filename.icloud` stub files inside `~/Library/Mobile Documents/com~apple~CloudDocs/`. Starting in **macOS 14 Sonoma** (carried into macOS 15 Sequoia, macOS 26 Tahoe, and macOS 27), Apple migrated iCloud Drive onto the native **`FileProvider` framework** (`fileproviderd` + `com.apple.CloudDocs.iCloudDriveFileProvider`, working alongside `bird` and `cloudd`) and **APFS dataless files** (`SF_DATALESS` flag in `stat.st_flags`) ([Apple TN3150](https://developer.apple.com/documentation/technotes/tn3150-getting-ready-for-data-less-files); [Eclectic Light Company, Nov 2023](https://eclecticlight.co/2023/11/21/icloud-drive-in-sonoma-fileprovider-and-eviction/)).
- **Two operating modes controlled by *Optimize Mac Storage*:** Empirical analysis of macOS 14/15 unified logs shows that toggling *Optimize Mac Storage* switches iCloud Drive between two distinct File Provider modes ([Eclectic Light Company, Sep 2024](https://eclecticlight.co/2024/09/30/how-icloud-has-changed-in-sequoia-pinning-and-more/)):
  - **Optimize Mac Storage OFF (replicated mode):** Local and remote trees stay mirrored; local files cannot be evicted to dataless placeholders.
  - **Optimize Mac Storage ON (nonreplicated mode):** Files can be evicted locally to `SF_DATALESS` placeholders and materialized transparently on read/open.
  - *API asymmetry note:* Apple's public macOS File Provider API ([`NSFileProviderReplicatedExtension`](https://developer.apple.com/documentation/fileprovider/nsfileproviderreplicatedextension)) exposes replicated extensions (with per-item [`NSFileProviderContentPolicy`](https://developer.apple.com/documentation/fileprovider/nsfileprovidercontentpolicy)), while iCloud Drive itself relies on first-party/private hooks to toggle between replicated and nonreplicated behavior on macOS ([Eclectic Light Company, Sep 2024](https://eclecticlight.co/2024/09/30/how-icloud-has-changed-in-sequoia-pinning-and-more/)).
- **Mount anchor & system folder redirection:** iCloud Drive remains anchored at `~/Library/Mobile Documents/com~apple~CloudDocs/` and appears as a first-class location in the Finder sidebar ([Apple Support: Work with folders and files in iCloud Drive](https://support.apple.com/guide/mac-help/work-with-folders-and-files-in-icloud-drive-mchl1a02d711/mac)). Turning on **Desktop & Documents Folders** relocates `~/Desktop` and `~/Documents` into iCloud Drive; media libraries (Photos, iMovie, Aperture) inside those folders are marked **Ineligible** rather than synced ([Apple Support HT/109344](https://support.apple.com/en-us/109344)). Although macOS 15 added File Provider external-volume caching support for third-party providers, iCloud Drive does not expose external-drive relocation in UI ([Eclectic Light Company, Sep 2024](https://eclecticlight.co/2024/09/30/how-icloud-has-changed-in-sequoia-pinning-and-more/)).

### Windows (Windows Cloud Files API / Files On-Demand)
- **Mount mechanism:** Since the June 2019 Microsoft Store relaunch (iCloud for Windows 10+, replacing legacy full-mirror Win32 v7), Apple built iCloud Drive on Microsoft's **Windows Cloud Files API** (`cfapi.h` / `CldApi.dll`, kernel minifilter `cldflt.sys`, and `Windows.Storage.Provider` sync-root registration) — the same Files On-Demand platform powering OneDrive ([Windows Experience Blog, Jun 2019](https://blogs.windows.com/windowsexperience/2019/06/11/apples-all-new-icloud-for-windows-app-now-available-in-the-microsoft-store/); [Microsoft Learn: Build a Cloud Sync Engine](https://learn.microsoft.com/en-us/windows/win32/cfapi/build-a-cloud-file-sync-engine)).
- **Behavior:** Packaged as an MSIX app from the Microsoft Store. Registers an `iCloud Drive` sync root under the user's home folder and surfaces it in the File Explorer navigation pane. Online-only files exist as ~1 KB NTFS placeholder headers that hydrate on demand when opened ([Microsoft Learn](https://learn.microsoft.com/en-us/windows/win32/cfapi/build-a-cloud-file-sync-engine); [Apple Support: iCloud for Windows User Guide](https://support.apple.com/guide/icloud-windows/welcome/icloud)).

### Linux
- **No official native client.** Apple only offers browser access via `https://www.icloud.com/iclouddrive/`.
- **Unofficial community options:** `rclone` added a Tier 4 `iclouddrive` backend in v1.69 using reverse-engineered web Secure Remote Password (SRP) authentication against Apple's web API ([Rclone iCloud Drive docs](https://rclone.org/iclouddrive/)). It requires the user's primary Apple Account password plus interactive 2FA (app-specific passwords are rejected), and its trust token expires every 30 days, requiring manual re-authentication (`rclone reconnect`). It provides no native desktop file-manager integration or conflict UI.

---

## 2. Available Offline & Free Up Space Workflows

### Marking & Folder Inheritance
- **macOS (15+ Sequoia and later):** Prior to macOS 15, iCloud Drive offered **no per-file Available Offline pin** when *Optimize Mac Storage* was on — users could only run **Download Now**, which macOS could silently re-evict later. macOS 15 introduced **Keep Downloaded** in the Finder context menu ([Apple Support: mchl1a02d711](https://support.apple.com/guide/mac-help/work-with-folders-and-files-in-icloud-drive-mchl1a02d711/mac)):
  - Marking a file or folder downloads evicted items immediately and protects them from automatic eviction even under disk pressure.
  - **Folder inheritance:** Marking a folder pins the folder itself, recursively pins all existing files and nested subfolders inside it, and applies to newly added items inside that folder ([Eclectic Light Company, Sep 2024](https://eclecticlight.co/2024/09/30/how-icloud-has-changed-in-sequoia-pinning-and-more/)).
  - **Per-device scope (with an internal nuance):** User-facing behavior is per-device (pinning on Mac does not force downloads on iPhone/iPad), though unified-log inspection shows `iCloudDriveFileProvider` recording pin flags (`com.apple.fileprovider.pinned` extended attribute, via `FPPinOperation`/`FPUnpinOperation`) in its internal `FSTree` ([Eclectic Light Company, Sep 2024](https://eclecticlight.co/2024/09/30/how-icloud-has-changed-in-sequoia-pinning-and-more/)).
  - **Multi-select bug/quirk:** Empirical testing on macOS 15 found that selecting **more than 10 items** in Finder hides **Keep Downloaded** (and **Remove Download**) from the contextual menu ([Eclectic Light Company, Sep 2024](https://eclecticlight.co/2024/09/30/how-icloud-has-changed-in-sequoia-pinning-and-more/)). *Uncertainty: Apple has not published release notes confirming whether this 10-item cap was lifted in macOS 26/27.*
- **Windows:** Users right-click any file, folder, or the entire `iCloud Drive` root in File Explorer and select **Always keep on this device** ([Apple Support: icw8531ad6b7](https://support.apple.com/guide/icloud-windows/keep-files-downloaded-icw8531ad6b7/icloud)). Folder marking recursively pins descendants via the Windows Cloud Files pin attribute.

### Distinguishing User-Marked Available Offline vs. Auto-Cache
- **Per-item visual distinction exists:**
  - On macOS, **Keep Downloaded** displays a dedicated pin glyph next to the filename, whereas auto-cached (**Downloaded**) items show no inline badge (only appearing as *Downloaded* in the opt-in `iCloud Status` column) ([Apple Support: mchlc994344b](https://support.apple.com/guide/mac-help/check-icloud-drive-file-folder-status-mac-mchlc994344b/mac)).
  - On Windows, File Explorer's `Status` column distinguishes **Available Offline** (solid green circle with white checkmark) from auto-cached **Downloaded** items (white circle with green checkmark) ([Apple Support: icw9b88b74a9](https://support.apple.com/guide/icloud-windows/view-download-and-sharing-status-icw9b88b74a9/icloud)).
- **No aggregate disk-usage visibility (major UX gap):**
  - Neither macOS nor Windows exposes a central view showing total local bytes consumed by **Available Offline** items versus evictable auto-cache, nor a list of pinned folders.
  - On macOS, Finder's `Get Info` dialog does not even show whether an item is pinned, and `System Settings → General → Storage` merges local iCloud Drive data into opaque "iCloud Drive" / "Purgeable" / "System Data" totals. On a small boot SSD (e.g., 100 GB free with 1 TB in iCloud), pinning folders can silently exhaust local space and block macOS updates without any upfront budget warning ([Eclectic Light Company, Sep 2024](https://eclecticlight.co/2024/09/30/how-icloud-has-changed-in-sequoia-pinning-and-more/)).

### Free Up Space & Eviction UX
- **Two different mental models across OSes:**
  - **macOS separates unpinning from eviction:** Choosing **Keep Downloaded** again unchecks the pin (leaving the file locally cached as evictable); reclaiming space immediately requires a second action, **Remove Download**, which only works when *Optimize Mac Storage* is ON ([Apple Support: mchl1a02d711](https://support.apple.com/guide/mac-help/work-with-folders-and-files-in-icloud-drive-mchl1a02d711/mac)).
  - **Windows combines unpinning + eviction in Free Up Space:** Right-clicking a file or folder and choosing **Free up space** dehydrates local bytes back to a cloud placeholder — and Apple explicitly documents that *"If the item was pinned, it will be unpinned"* ([Apple Support: icw55f49dfab](https://support.apple.com/guide/icloud-windows/remove-files-downloaded-from-icloud-icw55f49dfab/icloud)). Users can also unpin without deleting local bytes by unchecking **Always keep on this device** ([Apple Support: icw8531ad6b7](https://support.apple.com/guide/icloud-windows/keep-files-downloaded-icw8531ad6b7/icloud)).
- **Automatic eviction policy:**
  - On macOS, automatic eviction has **no user-configurable cache cap or age slider** — macOS evicts unpinned files opportunistically only under internal APFS low-space heuristics ([Apple Support: mchl1a02d711](https://support.apple.com/guide/mac-help/work-with-folders-and-files-in-icloud-drive-mchl1a02d711/mac); [TidBITS, Mar 2024](https://tidbits.com/2024/03/18/follow-these-steps-to-clear-space-on-your-mac/)).
  - On Windows, automatic dehydration delegates to **Windows Storage Sense**, where users can pick an inactivity window (e.g., 1, 14, 30, or 60 days) for unpinned cloud placeholders ([Apple Support: icw55f49dfab](https://support.apple.com/guide/icloud-windows/remove-files-downloaded-from-icloud-icw55f49dfab/icloud)).

---

## 3. Conflict Detection, Attribution & Resolution UX

### Detection & When Users Find Out
- Conflicts arise when the same file is modified on two or more devices while offline or before sync propagates ([Apple Support: mh40780](https://support.apple.com/guide/mac-help/document-versions-conflict-icloud-drive-mac-mh40780/mac)).
- **Lazy, open-time-only surfacing:** iCloud Drive has **no proactive conflict notification, no Finder/Explorer conflict badge, and no central Conflicts inbox**. On macOS, Apple's conflict dialog only appears *the next time the user opens the conflicting document* — and primarily for apps built on `NSDocument` / `UIDocument` and `NSFileVersion` ([Apple Support: mh40780](https://support.apple.com/guide/mac-help/document-versions-conflict-icloud-drive-mac-mh40780/mac); [Apple Developer: `NSFileVersion.unresolvedConflictVersionsOfItem(at:)`](https://developer.apple.com/documentation/foundation/nsfileversion/unresolvedconflictversionsofitem(at:))).

### Attribution & Comparison
- **Metadata available to native apps:** `NSFileVersion` exposes `modificationDate` and [`localizedNameOfSavingComputer`](https://developer.apple.com/documentation/foundation/nsfileversion/localizednameofsavingcomputer), which macOS's native conflict sheet displays beneath each version's thumbnail so users can see when and from which device each copy was saved.
- **No side-by-side comparison:** In the conflict dialog, users can only double-click an individual version's icon to preview it separately; there is no built-in diff or side-by-side viewer ([Apple Support: mh40780](https://support.apple.com/guide/mac-help/document-versions-conflict-icloud-drive-mac-mh40780/mac)).

### Resolution Choices & Destruction Risk
- The macOS dialog provides checkboxes next to each competing version and a **Keep** button ([Apple Support: mh40780](https://support.apple.com/guide/mac-help/document-versions-conflict-icloud-drive-mac-mh40780/mac)):
  - **Keep one:** Every unselected version is **immediately deleted across all iCloud devices** (Mac, iPhone, iPad).
  - **Keep multiple:** macOS preserves every checked version by appending sequential integers (`"Seven Wonders"`, `"Seven Wonders 2"`), leaving the user to open both and manually merge edits.

### Non-Apple Apps & Cross-Platform Reality
- Apps that do not use Cocoa `NSDocument`/`NSFileVersion` coordination — including Markdown editors like Obsidian, code editors, SQLite databases, and Git repositories — frequently bypass the conflict sheet entirely, especially across macOS + Windows setups. Instead, iCloud silently spawns duplicate files (`Note 2.md`, `Note (1).md`) with **zero device or timestamp attribution**, or corrupts multi-file directories such as `.git/objects` ([Obsidian Forum #48358](https://forum.obsidian.md/t/icloud-on-windows-creates-duplicate-files/48358)).

---

## 4. File-Manager Status Icons/Overlays & Context Menus

### Exact Status Icon Sets

#### macOS Finder (`iCloud Status` column & inline filename glyphs)
Per [Apple Support: Check your iCloud Drive file and folder status on Mac (`mchlc994344b`)](https://support.apple.com/guide/mac-help/check-icloud-drive-file-folder-status-mac-mchlc994344b/mac):

| State | Visual Indicator | Mapped Outpost Concept |
| --- | --- | --- |
| **In iCloud** | Cloud with downward arrow | Online-only placeholder |
| **Downloaded** | Shown in opt-in `iCloud Status` column; **hidden next to filename in normal views** | Auto-cached (local, evictable) |
| **Keep Downloaded** | Pinned download glyph next to filename | **Available Offline** |
| **Waiting to Upload** | Dotted cloud outline | **Pending Changes** |
| **Pie chart** | Gradually filling progress circle (per item and next to `iCloud Drive` in sidebar) | Actively syncing (upload/download) |
| **Ineligible** | Crossed-out cloud | Sync blocked (e.g., >50 GB single item or Photos/iMovie library) |
| **Out of Space** | Cloud with full/alert indicator (per item and in sidebar) | Remote quota full |

*Notable omissions:* No **Conflict** icon and no generic **Sync Error** icon (stalled transfers stay indefinitely on *Waiting to Upload*).

#### Windows File Explorer (`Status` column via Cloud Files API)
Per [Apple Support: View download and sharing status in iCloud for Windows (`icw9b88b74a9`)](https://support.apple.com/guide/icloud-windows/view-download-and-sharing-status-icw9b88b74a9/icloud):

| State | Visual Indicator | Mapped Outpost Concept |
| --- | --- | --- |
| **Cloud** | Cloud outline | Online-only (or folder containing unhydrated items) |
| **Waiting to download** | Blue circular arrows | Queued / syncing |
| **Downloading** | Progress bar | Actively downloading |
| **Downloaded** | Green checkmark in white circle | Auto-cached (local, evictable) |
| **Pinned** | White checkmark in green circle | **Available Offline** |
| **Shared by you** | Blue shared-person icon | Owner **Share Link** / share active |
| **Shared with you** | Orange shared-person icon | Incoming share |

*Notable omissions:* No **Conflict**, **Ineligible**, or **Sync Error** icon in the documented Explorer state set.

### Clarity vs. Clutter
- **macOS excels at low visual noise:** By deliberately hiding the *Downloaded* icon next to filenames unless the user turns on the `iCloud Status` list column, Finder stays calm and draws the eye only to exceptions (online-only, **Available Offline**, **Pending Changes**, active transfers, and errors) ([Apple Support: mchlc994344b](https://support.apple.com/guide/mac-help/check-icloud-drive-file-folder-status-mac-mchlc994344b/mac)).
- **Windows avoids overlay-slot exhaustion but is noisier:** Because iCloud for Windows uses the native Cloud Files `Status` column instead of legacy Shell Icon Overlay Handlers, it completely avoids Windows's notorious 15-overlay-slot limit that breaks older sync clients. However, every synced row displays a green badge, and telling a hollow green checkmark (auto-cache) apart from a filled green checkmark (**Available Offline**) is subtle for non-technical users.

### OS Wiring & Context Menus
- **macOS Finder:** Deeply wired through `FileProvider` and Finder's native sync chrome (`fileproviderctl evaluate` inspects Finder actions/decorations). Context menu exposes: **Download Now**, **Keep Downloaded** (toggle), **Remove Download**, and **Share → Share a Link / Manage Shared File|Folder** ([Apple Support: mchl1a02d711](https://support.apple.com/guide/mac-help/work-with-folders-and-files-in-icloud-drive-mchl1a02d711/mac); [mchl91854a7a](https://support.apple.com/guide/mac-help/share-and-collaborate-on-files-and-folders-mchl91854a7a/mac)).
- **Windows File Explorer:** Wired through Windows Cloud Files API (`CldApi.dll`) plus MSIX shell extensions. Context menu exposes: **Always keep on this device**, **Free up space**, and **Share with iCloud Drive → Share a Link / Manage Shared File|Folder** ([Apple Support: icw8531ad6b7](https://support.apple.com/guide/icloud-windows/keep-files-downloaded-icw8531ad6b7/icloud); [icw55f49dfab](https://support.apple.com/guide/icloud-windows/remove-files-downloaded-from-icloud-icw55f49dfab/icloud); [icw3796339dd](https://support.apple.com/guide/icloud-windows/share-files-and-folders-icw3796339dd/icloud)).
- **Linux file managers:** Zero coverage (no Folio, Dolphin, Nautilus, Nemo, or Thunar plugins).

---

## 5. Tray / Menu-Bar UX, Share Links & CLI Parity

### Tray / Menu-Bar UX
- **macOS has no menu-bar icon or companion tray app.** This is one of iCloud Drive's sharpest departures from Dropbox, OneDrive, and Nextcloud:
  - **Sync status:** Surfaced only as a tiny pie chart beside `iCloud Drive` in the Finder sidebar (hovering exposes an `(i)` button that opens a minimal popover with aggregate upload/download progress) and the Finder bottom status bar (`View → Show Status Bar`) ([Apple Support: mchl1a02d711](https://support.apple.com/guide/mac-help/work-with-folders-and-files-in-icloud-drive-mchl1a02d711/mac); [mchlc994344b](https://support.apple.com/guide/mac-help/check-icloud-drive-file-folder-status-mac-mchlc994344b/mac)).
  - **Missing controls:** No global **Pause/Resume sync**, no bandwidth throttle, no per-file transfer queue, no error/retry list, and no **Conflicts** view. Users on metered hotspots routinely toggle Wi-Fi or buy third-party firewalls (Little Snitch, TripMode) to pause `nsurlsessiond`/`bird`.
  - **Storage breakdown:** `System Settings → [Apple Account] → iCloud → Storage` breaks down **remote** iCloud quota by service (Photos, Drive, Backups), not local disk usage (**Available Offline** vs. auto-cache).
- **Windows system tray:** The Microsoft Store `iCloud` app places a minimalist icon in the Windows notification area and opens a settings dashboard, with Windows toast alerts for select failures (e.g., >256-character paths). Like macOS, it provides no transfer queue, no conflict inbox, no bandwidth cap, and no local pinned-vs-cache breakdown; users frequently report tray status freezing or disagreeing with File Explorer.

### Share Links UX
- **Creation & permissions:** Initiated inline from Finder (`Share → Share a Link`), Windows File Explorer (`Share with iCloud Drive → Share a Link`), or `iCloud.com` ([Apple Support: mchl91854a7a](https://support.apple.com/guide/mac-help/share-and-collaborate-on-files-and-folders-mchl91854a7a/mac); [icw3796339dd](https://support.apple.com/guide/icloud-windows/share-files-and-folders-icw3796339dd/icloud)):
  - **Access:** *People you choose* (invite-only, with optional *Allow access requests*) or *Anyone with the link*.
  - **Permissions:** *Can edit* or *Can view or download*. Co-owners can manage participants; only the owner can **Stop Sharing** (immediately deactivating the **Share Link** and ejecting active viewers).
- **Key limitations & privacy trade-offs:**
  - **No link expiration, password protection, or download limits.**
  - **No nested file sharing:** You cannot share an individual file inside an already-shared folder — permissions are inherited strictly from the shared folder ([Apple Support: icw3796339dd](https://support.apple.com/guide/icloud-windows/share-files-and-folders-icw3796339dd/icloud)).
  - **No centralized Share Links revocation dashboard in Finder/Explorer:** Revoking requires finding each item (or checking the `Shared` view) and opening *Manage Shared File/Folder → Stop Sharing* one by one.
  - **Account friction & E2EE downgrade:** Invited participants must sign in with an Apple Account or confirm their email address ([Apple Support: mchl91854a7a](https://support.apple.com/guide/mac-help/share-and-collaborate-on-files-and-folders-mchl91854a7a/mac)). Enabling **Anyone with the link** disables end-to-end encryption even when Advanced Data Protection is turned on, and exposes the shared item to Apple harmful-content scanning on OS 27.3+ ([Apple Support: 149168](https://support.apple.com/en-us/149168)).

### CLI Parity
- **macOS (`brctl` and `fileproviderctl`):** macOS ships low-level diagnostic utilities, **not** a user-facing sync CLI. Direct inspection of `brctl --help` and `fileproviderctl --help` on modern macOS confirms that Apple **removed** the older `brctl download`, `brctl evict`, and `fileproviderctl materialize` verbs after migrating iCloud Drive to `FileProvider`:
  - `brctl` now exposes only `diagnose`, `log`, `dump`, `status`, `accounts`, `quota`, and `monitor`.
  - `fileproviderctl` exposes only `dump`, `diagnose`, `evaluate`, `check | repair` (FPCK), and `obfuscate`.
  - Result: **zero official CLI parity** for marking **Available Offline**, running **Free Up Space**, resolving conflicts, or creating/revoking **Share Links**.
- **Windows:** No official CLI.

---

## 6. Top Recurring User Complaints & Engineering Pitfalls

1. **Silent sync stalls with zero actionable diagnostics (`bird` / `fileproviderd`):** Users routinely see "Waiting to Upload" or a stalled Finder progress pie for hours/days with no failing filename, no HTTP/storage error reason, and no Retry button. Recovery devolves into `brctl log`, `killall bird` / `sudo killall fileproviderd`, or toggling iCloud Drive off/on (which creates local archive copies and forces massive re-indexing).
2. **Dataless materialization / hydration storms (`TN3150`):** Apple's own [TN3150](https://developer.apple.com/documentation/technotes/tn3150-getting-ready-for-data-less-files) documents that even benign calls like `FileManager.contentsOfDirectory(atPath:)` or `fileExists(atPath:)` can invoke `apfs_materialize_dataless_file_ext`, stalling UI threads, throwing `ETIMEDOUT`, or triggering watchdog crashes. Real-world backup utilities, antivirus scanners, CLI tools (`grep`, `rg`, `find`), QuickLook thumbnailers, and Spotlight (`mds`/`mdworker`) frequently trigger unintentional mass downloads unless they explicitly check `SF_DATALESS` or set `IOPOL_MATERIALIZE_DATALESS_FILES_OFF`.
3. **Time Machine backup blockades:** After the Sonoma `FileProvider` migration, users repeatedly hit `"Time Machine cannot back up because some iCloud Drive files have not finished syncing"`, stalling local backups indefinitely when even one placeholder is stuck in reconciliation ([Eclectic Light Company, Oct 2023](https://eclecticlight.co/2023/10/16/sonomas-changes-to-icloud-may-stop-time-machine-backups-completing/)).
4. **Opaque APFS "Purgeable" space & unbudgeted pinning:** Because macOS hides how many gigabytes are pinned (**Available Offline**) vs. auto-cached vs. APFS local snapshots, users hit sudden "Startup Disk Almost Full" errors and cannot easily audit what is consuming local SSD space ([Eclectic Light Company, Sep 2024](https://eclecticlight.co/2024/09/30/how-icloud-has-changed-in-sequoia-pinning-and-more/); [TidBITS, Mar 2024](https://tidbits.com/2024/03/18/follow-these-steps-to-clear-space-on-your-mac/)).
5. **No ignore rules (brittle `.nosync` hack) & 50 GB ceiling:** iCloud Drive has no `.icloudignore` file. Putting developer directories (`node_modules`, `.git`, build outputs) inside `Desktop` or `Documents` hammers `fileproviderd`/`bird` CPU and corrupts Git repos. Appending `.nosync` to folder names breaks tool paths and behaves erratically under FileProvider. Single files/folders over 50 GB are rejected as **Ineligible** ([Apple Support: mchlc994344b](https://support.apple.com/guide/mac-help/check-icloud-drive-file-folder-status-mac-mchlc994344b/mac)).
6. **Silent duplicate conflicts on non-Apple tools:** Rapid auto-saving tools (Obsidian, VS Code, SQLite) across macOS and Windows bypass `NSDocument` conflict dialogs and silently scatter `file 2` / `file (1)` duplicates without device attribution ([Obsidian Forum #48358](https://forum.obsidian.md/t/icloud-on-windows-creates-duplicate-files/48358)).
7. **No Pause/Resume or bandwidth cap:** Zero native way to pause large uploads on cellular hotspots or throttle background traffic.
8. **iCloud for Windows fragility:** Frequent reports of permanent "Initializing" hangs after Store updates, stalls on paths exceeding 256 characters, tray-vs-Explorer status desynchronization, and Windows Storage Sense interfering with MSIX local sync caches under `%LOCALAPPDATA%`.
9. **No Linux support:** Leaves Linux users on browser uploads or 30-day expiring `rclone` SRP sessions ([Rclone](https://rclone.org/iclouddrive/)).

---

## 7. Concrete Takeaways for Outpost Drive (Adopt vs. Avoid)

### Patterns to Adopt
- **Calm, exception-first status icons (#1268):** Follow macOS Finder's restraint — do **not** plaster noisy green checkmarks on every normal synced file where the file manager allows omitting a default badge (or keep auto-cached visually quiet). Make **Online-only**, **Available Offline**, **Pending Changes**, **Syncing**, and **Conflict/Error** immediately scannable, and use native OS status columns on Wave 2 macOS (`FileProvider`) and Wave 3 Windows (`CldApi.dll`) rather than legacy overlay-icon hacks.
- **Strict separation of Available Offline vs. evictable auto-cache (#1263, #1267):** Adopt recursive folder inheritance for **Available Offline** and Windows's clean one-click **Free Up Space** mental model (while explicitly distinguishing *"Clear auto-cache"* from *"Unmark & evict Available Offline"* so users never lose offline pins by accident).
- **Modern OS VFS hooks without hidden stub files (#1263):** On Wave 2 macOS (`NSFileProviderReplicatedExtension` + `NSFileProviderContentPolicy`) and Wave 3 Windows (`CldApi.dll`), rely on real OS placeholder files (`SF_DATALESS` / NTFS cloud placeholders) rather than legacy `.icloud`-style hidden rename stubs, while keeping Wave 1 Linux FUSE3 metadata-only on `readdir`/`stat`/`getxattr`.
- **Inline Share Link creation right in the file-manager context menu (#1268, #1267):** One right-click action (*Copy Share Link*) directly on a file or folder matches iCloud Drive's strongest day-to-day convenience — when paired with a central management list in the tray.

### Anti-Patterns to Avoid
- **Never ship without a tray UI, transfer queue, error inspector, or Pause/Resume (#1267):** iCloud Drive's biggest usability failure on macOS is hiding sync state behind an inscrutable sidebar pie chart. Outpost Drive's Offline Manager tray MUST expose exact in-flight transfers, actionable per-item error messages with Retry, **Pending Changes** status, and a real Pause/Resume toggle.
- **Never hide local disk accounting for Available Offline vs. auto-cache (#1263, #1267):** Unlike iCloud Drive's invisible pin footprint and opaque "Purgeable" space, Outpost Drive MUST show exact local bytes for **Available Offline** vs. auto-cache, enforce a user-configurable auto-cache cap that never evicts **Available Offline** items, and list every marked folder/file with one-click eviction.
- **Never rely on lazy open-time conflict modals or silent `file 2` duplicates (#1263, #1267):** Proactively detect `412`/`write_etag` conflicts in `outpost-drive-core`, surface a first-class conflict badge + tray **Conflicts** section showing timestamp + device attribution for both versions, let users open either version to compare, and offer **Keep mine / Keep the server's / Keep both** without silently deleting losing copies before review.
- **Never trigger hydration on metadata scans or thumbnailers (#1263, #1268):** Internalize Apple `TN3150` from day one across Linux FUSE3, macOS File Provider, and Windows `CldApi.dll`: serve all `stat`, `readdir`, and attribute calls from local SQLite metadata without fetching block data, and guard against aggressive thumbnailer/indexer read storms.
- **Never drop CLI parity or cap multi-select actions (#1268, #1267):** Unlike Apple removing `brctl download`/`evict` and hiding Finder's *Keep Downloaded* past 10 selected items, keep full CLI parity for **Available Offline**, **Free Up Space**, **Pending Changes**, conflicts, and **Share Links**, plus an **"Add folder"** picker in the tray for unsupported Linux file managers.
- **Never scatter Share Link revocation or require accounts for public links (#1267):** Provide a central **Share Links** list (copy + revoke) inside the Offline Manager tray, allow sharing individual files regardless of parent folder sharing, and keep Outpost's clean, account-free **Share Link** model.
