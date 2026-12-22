# Competitor Research: Microsoft OneDrive (Virtual Drive UX & Architecture)

- **Research Ticket:** [#1271](https://github.com/tumbleweedlabs/outpost/issues/1271) (under Wayfinder Map [#1256](https://github.com/tumbleweedlabs/outpost/issues/1256))
- **Scope:** Microsoft OneDrive desktop virtual drive (**Files On-Demand** on Windows and macOS, plus the Linux official gap and third-party ecosystem).
- **Evidence base:** Primary Microsoft Learn developer/IT documentation, Microsoft Support documentation, Microsoft Tech Community engineering posts, Apple File Provider documentation, and upstream Linux client repositories. Because OneDrive's desktop sync engine is closed-source, any internal mechanics not documented by Microsoft are marked plainly as **Unverified / closed-source**.

## Terminology Mapping (OneDrive → Outpost Canonical Vocabulary)

| OneDrive Term | Outpost Canonical Term | Notes |
| --- | --- | --- |
| OneDrive Files On-Demand folder | **Outpost Drive** | Virtualized on-demand drive surface presented in the OS file manager. |
| **Always keep on this device** (`FILE_ATTRIBUTE_PINNED` / "Always available") | **Available Offline** | User-marked file or folder kept locally and updated proactively; exempt from automatic cache eviction. |
| **Locally available** (auto-hydrated after open) | Automatic cache | Opened online-only file cached on disk; eligible for automatic eviction (Windows Storage Sense / macOS `fileproviderd`). |
| **Online-only** (placeholder / stub) | Online-only placeholder | Metadata-only entry taking ~0 bytes of content storage until opened. |
| **Free up space** (`FILE_ATTRIBUTE_UNPINNED` / dehydrate) | **Free Up Space** | Reclaims local disk space by dropping cached content back to an online-only placeholder without deleting the remote item. |
| **Sync pending** / uploading local edits | **Pending Changes** | Local changes waiting for the **Instance** to accept them. |
| **Share** / **Copy link** ("Anyone with the link") | **Share Link** | URL granting access to a specific Drive item outside the owner's **Workspace**. |

---

## 1. Product architecture & mount mechanism (Windows, macOS, Linux)

OneDrive does not use a single cross-platform filesystem driver. Microsoft splits the architecture cleanly along native OS virtual-filesystem APIs on Windows and macOS, and provides **no official desktop client on Linux**.

### Windows: Cloud Files API (`CldApi.dll` + `cldflt.sys`)
- **Kernel boundary:** Built on the Windows **Cloud Files API** introduced in Windows 10 version 1709 ([Build a Cloud Sync Engine](https://learn.microsoft.com/en-us/windows/win32/cfapi/build-a-cloud-file-sync-engine), [Cloud Files Functions](https://learn.microsoft.com/en-us/windows/win32/cfapi/cloud-files-functions)). The in-box kernel minifilter driver **`cldflt.sys`** (`HKLM\SYSTEM\CurrentControlSet\Services\CldFlt`, `Start = 2`) intercepts file I/O inside registered sync roots on NTFS ([Query and set Files On-Demand states in Windows](https://learn.microsoft.com/en-us/sharepoint/files-on-demand-windows)).
- **Placeholders:** Online-only items are real NTFS entries backed by cloud reparse points that consume ~1 KB of NTFS header metadata rather than file payload ([Build a Cloud Sync Engine](https://learn.microsoft.com/en-us/windows/win32/cfapi/build-a-cloud-file-sync-engine)). Any Win32, Command Prompt, or packaged app opening a placeholder triggers a kernel-to-user-mode `CF_CALLBACK` (e.g., `CF_CALLBACK_TYPE_FETCH_DATA`) handled by OneDrive's user-mode sync engine via `CfConnectSyncRoot` / `CfExecute` ([`CF_CALLBACK_TYPE`](https://learn.microsoft.com/en-us/windows/win32/api/cfapi/ne-cfapi-cf_callback_type), [`CfRegisterSyncRoot`](https://learn.microsoft.com/en-us/windows/win32/api/cfapi/nf-cfapi-cfregistersyncroot)).
- **Shell registration:** OneDrive registers its root through WinRT [`StorageProviderSyncRootManager`](https://learn.microsoft.com/en-us/uwp/api/windows.storage.provider.storageprovidersyncrootmanager) and `CfRegisterSyncRoot`, placing a first-class branded node in File Explorer's navigation pane and wiring Explorer's **Status** column, inline hydration progress bars, and context menus natively.
- **Sync engine deployment:** Runs as a user-mode Win32 desktop process (`OneDrive.exe`, per-user under `%LocalAppData%\Microsoft\OneDrive` or per-machine under `Program Files`), not a UWP app (Cloud Files sync engines require desktop/Desktop Bridge packaging; [Build a Cloud Sync Engine](https://learn.microsoft.com/en-us/windows/win32/cfapi/build-a-cloud-file-sync-engine)).

### macOS: Apple File Provider (`NSFileProviderReplicatedExtension`)
- **Modern architecture (macOS 12.1+):** Starting with macOS 12.1 Monterey, Microsoft migrated OneDrive off its legacy Finder Sync Extension + kernel/FS-hook model onto Apple's native **File Provider** framework (`NSFileProviderReplicatedExtension`) ([Inside the new Files On-Demand Experience on macOS](https://techcommunity.microsoft.com/blog/onedriveblog/inside-the-new-files-on-demand-experience-on-macos/3058922), [Apple `NSFileProviderReplicatedExtension`](https://developer.apple.com/documentation/fileprovider/nsfileproviderreplicatedextension)).
- **Mandatory mount location & filesystem:** Apple's File Provider anchors the sync root inside `~/Library/CloudStorage/OneDrive-<Account>` on an **APFS** volume and surfaces it under **Locations** in the Finder sidebar ([Save disk space with OneDrive Files On-Demand for Mac](https://support.microsoft.com/en-us/onedrive/save-disk-space-with-onedrive-files-on-demand-for-mac)). Files On-Demand is mandatory under File Provider and cannot be disabled as a separate sync architecture.
- **External drives:** Because File Provider tightly couples the domain to `~/Library/CloudStorage` and APFS, moving the sync root to an external volume is heavily restricted—requiring APFS formatting, breaking if the volume disconnects, and historically producing duplicate/disconnected Finder locations or falling back to internal SSD storage ([Microsoft Q&A on macOS external drive / File Provider](https://learn.microsoft.com/en-us/answers/questions/5999727/how-to-resolve-a-onedrive-sync-issue)).

### Linux: No Official Client; Fragmented Third-Party Ecosystem
- **Official status:** Microsoft does **not** ship an official native OneDrive sync or virtual-drive client for Linux; Linux users have only the web app natively, despite longstanding top-voted requests on the [Microsoft Feedback Portal (OneDrive)](https://feedbackportal.microsoft.com/feedback/forum/e45j7a07-881c-ec11-b6e7-0022481f8472).
- **Third-party Linux architectures fill the gap in three distinct ways:**
  1. **Local folder mirror (`abraunegg/onedrive`):** Actively maintained open-source D-language CLI/systemd daemon ([github.com/abraunegg/onedrive](https://github.com/abraunegg/onedrive)). Full bi-directional, upload-only, or download-only mirror for Personal, Business, and SharePoint—**no on-demand virtual filesystem** (files must be mirrored locally, filtered via `sync_list`).
  2. **Native FUSE on-demand mount (`jstaf/onedriver` & `rclone mount`):**
     - [`jstaf/onedriver`](https://github.com/jstaf/onedriver) is a dedicated Go FUSE filesystem for OneDrive that hydrates files on open without syncing the whole library, with a small GTK setup GUI (lacks SharePoint libraries and file-manager overlays).
     - [`rclone mount`](https://rclone.org/commands/rclone_mount/) with [`onedrive`](https://rclone.org/onedrive/) backend and `--vfs-cache-mode full` mounts OneDrive via FUSE backed by a sparse local disk cache (`--vfs-cache-max-size`, `--vfs-cache-max-age`), giving full random read/write compatibility but no user-facing **Available Offline** UI or file-manager integration.
  3. **Commercial folder mirror with file-manager plugins (Insync):** Proprietary paid client ([insynchq.com/linux](https://www.insynchq.com/linux)) that syncs selectively to a local folder (no FUSE virtual drive) and ships separate distro packages for native file-manager overlays and menus (`insync-nautilus`, `insync-dolphin`, `insync-nemo`, `insync-caja`, `insync-thunar`).

---

## 2. Available Offline & Free Up Space workflows

OneDrive is the industry archetype for the **three-state availability model** (Online-only / Auto-cached / **Available Offline**), though its implementation diverges meaningfully between Windows and macOS.

### Marking files and folders & three-state semantics
- **Three states on Windows and macOS** ([Windows Files On-Demand](https://support.microsoft.com/en-us/onedrive/save-disk-space-with-onedrive-files-on-demand-for-windows), [Mac Files On-Demand](https://support.microsoft.com/en-us/onedrive/save-disk-space-with-onedrive-files-on-demand-for-mac)):
  1. **Online-only** (placeholder): Zero content bytes on disk; opening requires network access.
  2. **Locally available** (automatic cache): Created implicitly when a user opens an online-only file. Usable offline, **but eligible for automatic eviction** back to online-only.
  3. **Always available** (**Available Offline**): Created explicitly when the user selects **Always keep on this device**. Stays hydrated and is **exempt from automatic eviction**.
- **OS attribute mapping (Windows):** Mapped directly to NTFS attributes ([File Attribute Constants](https://learn.microsoft.com/en-us/windows/win32/fileio/file-attribute-constants), [Set Files On-Demand states in Windows](https://learn.microsoft.com/en-us/sharepoint/files-on-demand-windows)):
  - **Available Offline:** `FILE_ATTRIBUTE_PINNED` (`0x00080000`) — set via Explorer or `attrib +p <path>`.
  - **Automatic cache ("Clearpin"):** Neither pinned nor unpinned — `attrib -p <path>` (Microsoft notes an online-only file must be pinned first to become locally available via CLI).
  - **Free Up Space:** `FILE_ATTRIBUTE_UNPINNED` (`0x00100000`) — triggers dehydration (`CfUpdatePlaceholder` / auto-dehydration policy) via Explorer or `attrib +u <path>`.
  - `FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS` (`0x00400000`) is kernel-managed to signal a non-resident placeholder.
- **OS policy mapping (macOS):** Under Apple File Provider, OneDrive maps **Available Offline** to pinned/keep-downloaded content policies (Apple provides [`NSFileProviderContentPolicy.downloadEagerlyAndKeepDownloaded`](https://developer.apple.com/documentation/fileprovider/nsfileprovidercontentpolicy) to prevent system eviction, and [`evictItem(identifier:completionHandler:)`](https://developer.apple.com/documentation/fileprovider/nsfileprovidermanager/evictitem(identifier:completionhandler:)) for **Free Up Space**). OneDrive also ships a macOS CLI wrapper (`/Applications/OneDrive.App/Contents/MacOS/OneDrive /pin | /clearpin | /unpin <path> [/r]`; [Set Files On-Demand states in macOS](https://learn.microsoft.com/en-us/sharepoint/files-on-demand-mac)) and a global **"Download all OneDrive files now"** action in Preferences.

### Folder inheritance & moves/deletes
- **Folder inheritance:** Marking a folder **Always keep on this device** (**Available Offline**) recursively downloads its contents and sets inheritance so **new files created remotely inside that folder automatically download as Available Offline** ([Mac Files On-Demand](https://support.microsoft.com/en-us/onedrive/save-disk-space-with-onedrive-files-on-demand-for-mac)). Conversely, individual files inside an online-only folder can still be marked **Available Offline** independently.
- **Moves & deletes:** Moving an online-only file *within* the OneDrive root moves the cloud item without hydrating it; dragging it *outside* the root hydrates it to the destination and removes it from OneDrive ([Mac Files On-Demand](https://support.microsoft.com/en-us/onedrive/save-disk-space-with-onedrive-files-on-demand-for-mac)). Deleting an online-only file deletes it remotely across all devices (recoverable from OneDrive's web recycle bin for 30 days) without putting it in the local OS trash, whereas deleting a locally hydrated file also places a copy in the local recycle bin/trash.
- **Separate "Choose folders" (selective hide) vs. Files On-Demand:** OneDrive retains an older **Settings → Account → Choose folders** feature that completely hides unchecked folders from File Explorer/Finder (useful for privacy on shared machines, or hiding huge trees), creating two overlapping mental models for "what is on my computer."

### Disk-usage visibility & automatic eviction
- **Eviction on Windows (Storage Sense):** OneDrive delegates automatic cache eviction to Windows **Storage Sense** (**Settings → System → Storage → Storage Sense → Locally available cloud content**), which dehydrates untouched auto-cached files after `1`, `14`, `30`, or `60` days (or `Never`) ([Manage drive space with Storage Sense](https://support.microsoft.com/en-us/windows/experience/storage-filemanagement/manage-drive-space-with-storage-sense), [Windows 10 and Storage Sense](https://techcommunity.microsoft.com/blog/filecab/windows-10-and-storage-sense/428270), [Policy CSP - Storage](https://learn.microsoft.com/en-us/windows/client-management/mdm/policy-csp-storage)). **Available Offline** (`FILE_ATTRIBUTE_PINNED`) files are **strictly exempt** from Storage Sense dehydration.
- **Eviction on macOS (`fileproviderd`):** macOS automatically evicts non-pinned auto-cached files under disk pressure via the system File Provider daemon (`fileproviderd`). Exact size thresholds and LRU heuristics inside `fileproviderd` are Apple-internal (**Unverified / closed-source**), and users have no per-app cache size cap slider in OneDrive.
- **Disk-usage visibility gap:** File Explorer's Properties dialog shows `Size` (logical cloud size) vs. `Size on disk` (`0 bytes` for placeholders). However, **OneDrive's own desktop Settings UI only shows cloud quota usage** (e.g., "42 GB of 1 TB used in OneDrive")—it provides **no local disk breakdown** separating **Available Offline** bytes from automatic cache bytes, and no single list of all folders currently marked **Available Offline**.

---

## 3. Conflict detection, attribution & resolution UX

OneDrive's conflict experience is split sharply between Microsoft Office documents (first-class) and every other file type (crude fork-and-rename).

### How conflicts are detected
- When a device edits a file offline or concurrently with another device/web session, the upload fails an optimistic concurrency check against the server's current version/ETag (**Exact sync-engine wire protocol is closed-source/unverified**; observable behavior is documented across [Duplicate files in OneDrive](https://support.microsoft.com/en-us/onedrive/duplicate-files-in-onedrive) and [Fix OneDrive sync problems](https://support.microsoft.com/en-us/office/fix-onedrive-sync-problems-0899b115-05f7-45ec-95b2-e4cc8c4670b2)).

### Two completely different resolution paths
1. **Office files (Word, Excel, PowerPoint):** When **"Use Office applications to sync Office files that I open"** is enabled, Office uses direct co-authoring/merge pipelines. Under OneDrive's conflict setting, users can choose either **"Let me choose to merge changes or keep both copies"** (prompting inside the Office app to review/merge) or **"Always keep both copies (rename the copy on this computer)"**.
2. **All non-Office files (Markdown, PDFs, code, images, SQLite, archives):** OneDrive does **not** offer a rich pre-fork comparison modal or visual diff. By default—or whenever a sync conflict occurs on non-Office files—it **silently forks** by renaming the local conflicting copy with the **device's computer name** appended (e.g., `budget-DESKTOP-4K9A2.xlsx` or `notes-MacBookPro.md`), uploads both, and leaves the user to notice the duplicate in their folder ([Duplicate files in OneDrive](https://support.microsoft.com/en-us/onedrive/duplicate-files-in-onedrive), [Microsoft Q&A on merge/duplicate sync conflicts](https://learn.microsoft.com/en-us/answers/questions/5232641/is-there-a-way-to-merge-the-files-or-not-resync-wi)).

### Attribution, comparison & choices
- **Attribution:** Device attribution is encoded **solely in the forked filename** (`-<ComputerName>`). There is no structured conflict metadata panel showing *"Local copy edited on ThinkPad at 14:22 vs. Server copy edited on Pixel at 14:19"*. Users must inspect raw filesystem modification timestamps in Explorer/Finder.
- **Side-by-side comparison:** **None** in the OneDrive client for non-Office files. Microsoft's official guidance is manual: open both files side-by-side yourself, copy changes over, and delete the `-ComputerName` duplicate.
- **Resolution choices:** For non-Office files, OneDrive's Activity Center occasionally surfaces a sync-conflict notice offering **Keep both** (the fork) or **Replace** when a conflict blocks upload, but routinely auto-forks without asking, polluting folders with `-ComputerName` clones—especially when credential caching glitches trigger false conflicts ([Duplicate files in OneDrive](https://support.microsoft.com/en-us/onedrive/duplicate-files-in-onedrive)).

---

## 4. File-manager status icons/overlays & context menus

### Why Windows ditched Icon Overlays for the "Status" column
Historically, Windows Explorer limited all shell icon overlay handlers (`IShellIconOverlayIdentifier`) to **15 system-wide slots** (with ~4 reserved by Windows itself), causing OneDrive, Dropbox, Google Drive, and TortoiseGit to fight over alphabetical registry ordering using leading spaces (e.g., `"  OneDrive1"`) ([The Old New Thing: Why is there a limit of 15 shell icon overlays?](https://devblogs.microsoft.com/oldnewthing/20091209-00/?p=15723), [The Old New Thing: OneDrive and the Status column](https://devblogs.microsoft.com/oldnewthing/20190313-00/?p=101094)).

With the Cloud Files API, Microsoft replaced overlay icons with a dedicated **Status** column in File Explorer powered by `Windows.Storage.Provider` (`StorageProviderStatusUI`, `PKEY_StorageProviderUIStatus`) ([Build a Cloud Sync Engine](https://learn.microsoft.com/en-us/windows/win32/cfapi/build-a-cloud-file-sync-engine), [`StorageProviderStatusUI`](https://learn.microsoft.com/en-us/uwp/api/windows.storage.provider.storageproviderstatusui)). Multiple status badges (e.g., online-only cloud + shared person icon) can now render cleanly side-by-side without clobbering the file icon or competing for 15 global slots.

### Exact icon state set (File Explorer & Finder)
Documented in [What do the OneDrive icons mean?](https://support.microsoft.com/en-us/onedrive/what-do-the-onedrive-icons-mean) and [Mac Files On-Demand](https://support.microsoft.com/en-us/onedrive/save-disk-space-with-onedrive-files-on-demand-for-mac):

| State (Outpost Term) | Windows File Explorer (Status column) | macOS Finder (File Provider) | Clarity Assessment |
| --- | --- | --- | --- |
| **Online-only placeholder** | Blue cloud outline | Cloud icon with downward arrow (Apple File Provider standard) | Very clear on both OSes. |
| **Auto-cached (locally available)** | White circle with green outline + green check | No cloud badge / plain or dark-grey outline check (varies by macOS release) | **Confusing on Windows & macOS:** on Windows the outline-green vs. solid-green circle is subtle at 16px; on macOS File Provider the visual distinction between auto-cached and **Available Offline** has repeatedly regressed/shifted across macOS versions. |
| **Available Offline** | Solid green circle with white check | Circle with checkmark (or pinned badge in newer File Provider builds) | Distinct on Windows once learned; frequently misunderstood by users who assume any green check means safe offline forever. |
| **Syncing / Pending Changes** | Circular blue arrows | Circular arrows / Finder progress pie | Clear while active; painful when stuck indefinitely on "Sync pending". |
| **Sync error / conflict** | Red circle with white `X` | Red circle with white `X` (menu bar) / Finder error badge | Clear, but gives no inline reason without opening Activity Center. |
| **Shared item** | Person silhouette beside status icon | Shared badge (Finder / column) | Useful at-a-glance indicator that a **Share Link** or share exists. |
| **Admin-blocked / excluded** | Grey circle with flat bar | Grey circle with flat bar | Niche enterprise state (e.g., blocked `.pst` files). |
| **Shared folder shortcut** | Folder with chain link | Folder with chain link | Specific to SharePoint/OneDrive shortcuts. |

### Context menus & OS wiring
- **Windows:** Registering a Cloud Files sync root automatically injects the native hydration verbs (**Always keep on this device**, **Free up space**) into File Explorer's right-click menu. Custom provider verbs (**Share**, **View online**, **Version history**) are wired via COM local servers implementing [`IExplorerCommand`](https://learn.microsoft.com/en-us/windows/win32/api/shobjidl_core/nn-shobjidl_core-iexplorercommand) (with Windows 11 `ShareHandler` registry binding for the native top-level **Share** verb; [Build a Cloud Sync Engine](https://learn.microsoft.com/en-us/windows/win32/cfapi/build-a-cloud-file-sync-engine)). Copy/move/delete hooks use `IStorageProviderCopyHook`.
- **macOS:** Under File Provider, Finder owns the core offline verbs (**Always keep on this device**, **Free up space** / Apple's **Keep Downloaded** / **Remove Download** wording depending on macOS version), while OneDrive exposes **Share**, **View online**, and **Version history** via File Provider / Finder action extensions. Because Finder owns the chrome, third-party macOS file managers rarely see full OneDrive context menus or status columns.
- **Linux:** Zero official integration. Among third-party clients, `abraunegg/onedrive` and `rclone` have **no** file-manager overlays/menus; `jstaf/onedriver` exposes a plain FUSE mount with no overlays; only proprietary **Insync** ships per-file-manager packages (`insync-nautilus`, `insync-dolphin`, `insync-nemo`, `insync-caja`, `insync-thunar`), and its own docs note that Flatpak sandboxing breaks host file-manager plugin communication ([Insync Linux](https://www.insynchq.com/linux)).

---

## 5. Tray / menu-bar UX & Share Links

### Tray / menu-bar Activity Center popover
Clicking the OneDrive cloud icon in the Windows system tray or macOS menu bar opens the **Activity Center** flyout ([What do the OneDrive icons mean?](https://support.microsoft.com/en-us/onedrive/what-do-the-onedrive-icons-mean)):
- **Tray icon states:** Clean cloud (up to date), circular arrows (syncing / "Processing changes"), pause bars (paused for 2 / 8 / 24 hours), red circle + `X` (sync error), yellow triangle / brown exclamation (account/storage warning), red "no entry" (account frozen), blue `i` (promotional/feature nags — a frequent user irritant), grey crossed-out/faded cloud (signed out).
- **Status & activity feed:** Header displays current state ("Your files are synced", "Uploading X of Y files — Z MB/s", "Processing changes") followed by a chronological feed of recently synced/edited files and quick buttons (**Open folder**, **View online**, **Recycle bin**, gear menu → **Settings**).
- **Error visibility:** Sync errors surface as a red banner at the top of the popover ("Sync issues — View sync problems") opening a flat list of blocked files with basic error text (invalid character, path too long, file in use, conflict) and a "Try again" or "Rename" action.
- **Storage visibility:** Settings → **Account** shows **cloud storage quota only** (e.g., GB used of total plan) and a link to web storage management. There is **no local cache / Available Offline disk-usage breakdown** and **no Offline Manager list** inside the tray or Settings.

### Share Links UX
- **Creating a Share Link:** Right-click file/folder in File Explorer or Finder → **Share** opens an embedded web-backed Share dialog (supporting *Copy link*, permission level *Can edit* / *Can review* / *Can view* / *Can't download*, expiration date, and password on paid plans; [Share files and folders in Microsoft OneDrive](https://support.microsoft.com/en-us/onedrive/share-files-and-folders-in-microsoft-onedrive)). Note: OneDrive for work/school restricts sharing to **one item at a time**.
- **Revoking / auditing Share Links:** **Not surfaced in the tray popover.** To audit or revoke active **Share Links**, users must either right-click the specific item → **Share** → **Manage access**, or open OneDrive on the web → **Details pane** → **Manage access** → click `X` (**Remove link**) ([Share files and folders in Microsoft OneDrive](https://support.microsoft.com/en-us/onedrive/share-files-and-folders-in-microsoft-onedrive)). There is no desktop-side "All Active Share Links" inventory.

### CLI & automation parity
OneDrive has **no unified first-class user CLI**, only fragmented admin/troubleshooting hooks:
- **Windows state CLI:** Native `attrib +p` / `attrib -p` / `attrib +u` (plus `/s` for recursion) manages **Available Offline** and **Free Up Space** states cleanly ([Set Files On-Demand states in Windows](https://learn.microsoft.com/en-us/sharepoint/files-on-demand-windows)).
- **Windows app switches:** `OneDrive.exe /reset`, `/shutdown`, `/background` — troubleshooting/deployment switches only ([Reset OneDrive](https://support.microsoft.com/en-us/onedrive/reset-onedrive)).
- **macOS state CLI & reset:** `/Applications/OneDrive.App/Contents/MacOS/OneDrive /pin | /clearpin | /unpin <path> [/r]` ([Set Files On-Demand states in macOS](https://learn.microsoft.com/en-us/sharepoint/files-on-demand-mac)) and `ResetOneDriveApp.command` / `ResetOneDriveAppStandalone.command` buried inside the `.app` bundle ([Reset OneDrive](https://support.microsoft.com/en-us/onedrive/reset-onedrive)).
- **Enterprise policy:** Extensive Group Policy / Intune ADMX controls (`FilesOnDemandEnabled`, `DehydrateSyncedTeamSites`, `BlockKnownFolderMove`, `AutomaticUploadBandwidthPercentage`; [Use OneDrive policies to control sync settings](https://learn.microsoft.com/en-us/sharepoint/use-group-policy)).

---

## 6. Top recurring user complaints & engineering pitfalls

Across Microsoft Support advisories, Microsoft Q&A, Tech Community threads, and the Feedback Portal, eight engineering pitfalls recur relentlessly:

1. **Unintended hydration storms from scanners, indexers, and dev tools:**
   - Any process opening a placeholder without [`FILE_FLAG_OPEN_NO_RECALL`](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew) (antivirus real-time scanners, backup agents, photo catalogers, `ripgrep`, `git status`, IDE indexers, thumbnailers) triggers `cldflt.sys` / File Provider to silently download gigabytes of online-only files.
   - Windows introduced an interactive **"Automatic file downloads"** toast allowing users to cancel and block an offending app (`HKCU\Software\Policies\Microsoft\CloudFiles\BlockedApps`), yet users repeatedly report the blocklist is purely reactive (only appears after downloads start) and fails to stop certain background/system processes ([Build a Cloud Sync Engine](https://learn.microsoft.com/en-us/windows/win32/cfapi/build-a-cloud-file-sync-engine), [Microsoft Q&A: OneDrive not blocking apps](https://learn.microsoft.com/en-us/answers/questions/3226596/onedrive-not-blocking-apps-from-downloading-files), [Microsoft Q&A: Permanently stop apps downloading](https://learn.microsoft.com/en-us/answers/questions/4070444/how-to-permanently-stop-apps-from-downloading-oned)).
2. **Stuck on "Processing changes" / "Sync pending" indefinitely:**
   - One of the highest-volume OneDrive complaints across Windows and macOS; Microsoft maintains a dedicated troubleshooting article specifically for it ([OneDrive is stuck on "Processing changes"](https://support.microsoft.com/en-us/office/onedrive-is-stuck-on-processing-changes-b386b813-9b66-4e47-8c4c-2b45533edccd)). Triggered by large file counts (100k+ files), locked/open files, post-upgrade re-scans, or corrupted local sync databases—often only resolved by nuking state via `OneDrive.exe /reset` or `ResetOneDriveApp.command`.
3. **Silent conflict proliferation (`-ComputerName` duplicates):**
   - For non-Office files, concurrent edits or stale cached credentials silently spawn `file-ComputerName.ext` clones with no structured conflict queue, no timestamp comparison, and no one-click resolution ([Duplicate files in OneDrive](https://support.microsoft.com/en-us/onedrive/duplicate-files-in-onedrive)). Tools that write frequently (Obsidian vaults, SQLite databases, Git repos) are notorious for rapid duplicate explosion.
4. **macOS File Provider migration & eviction friction:**
   - Forcing the sync root to `~/Library/CloudStorage`, breaking existing symlinks and external-drive setups, confusing Finder status icons, and occasional desyncs where newly added items inside an **Available Offline** folder fail to inherit pinned state or get unexpectedly evicted generated massive backlash in Microsoft's own [macOS Files On-Demand announcement thread](https://techcommunity.microsoft.com/blog/onedriveblog/inside-the-new-files-on-demand-experience-on-macos/3058922).
   - macOS Spotlight also cannot full-text search the contents of online-only placeholders ([Mac Files On-Demand](https://support.microsoft.com/en-us/onedrive/save-disk-space-with-onedrive-files-on-demand-for-mac)).
5. **Known Folder Move (KFM) silently hijacking `Desktop` / `Documents` / `Pictures`:**
   - Aggressive onboarding defaults redirect standard user folders into `OneDrive\Documents` / `OneDrive\Desktop`, breaking games, apps that store local configs/databases in `Documents`, and causing users to think files vanished when turning backup off ([Back up your folders with OneDrive](https://support.microsoft.com/en-us/onedrive/back-up-your-folders-with-onedrive), [Redirect and move Windows known folders to OneDrive](https://learn.microsoft.com/en-us/sharepoint/redirect-known-folders)).
6. **Restrictive path length & cross-OS filename rejections:**
   - OneDrive enforces a 400-character total encoded path limit (with Windows local Win32 apps still tripping at 260 chars), rejects Windows-illegal characters (`" * : < > ? / \ |`), trailing spaces/dots, and reserved DOS names (`CON`, `PRN`, `AUX`, `NUL`, `COM1–9`, `LPT1–9`) ([Restrictions and limitations in OneDrive and SharePoint](https://support.microsoft.com/en-us/office/restrictions-and-limitations-in-onedrive-and-sharepoint-64883a5d-228e-48f5-b3d2-eb39e07630fa), [File path length limits](https://support.microsoft.com/en-us/onedrive/what-are-file-path-length-limits)). Files created legally on macOS/Linux with `:` or `?` fail to sync cleanly.
7. **Auth / credential-cache corruption:**
   - Stale entries in Windows Credential Manager or macOS Keychain routinely cause silent auth loops or duplicate `-ComputerName` forks rather than surfacing a clear re-auth prompt ([Duplicate files in OneDrive](https://support.microsoft.com/en-us/onedrive/duplicate-files-in-onedrive)).
8. **Promotional nags in the tray icon & no official Linux support:**
   - Using the system tray badge (blue `i` icon) for upsells and feature tips erodes trust in sync alerts ([What do the OneDrive icons mean?](https://support.microsoft.com/en-us/onedrive/what-do-the-onedrive-icons-mean)), while Linux users remain permanently on third-party tools with inconsistent feature coverage.

---

## 7. Concrete takeaways for Outpost Drive (adopt vs. avoid)

### Patterns to Adopt
- **Three-state model with strict eviction immunity (`#1263`):** Adopt OneDrive's clean mental split between **Online-only**, **Auto-cached**, and user-marked **Available Offline**—and enforce OneDrive's strongest invariant: **Available Offline** items must never count toward or be evicted by the auto-cache cap. Support folder-level **Available Offline** inheritance for newly synced children, plus marking individual files **Available Offline** inside online-only folders.
- **Native OS virtual-FS seams in Waves 2–3 (`#1263`):** Keep `outpost-drive-core` decoupled from OS mount mechanics so Wave 2 macOS cleanly maps **Available Offline** / **Free Up Space** onto `NSFileProviderReplicatedExtension` + `NSFileProviderContentPolicy.downloadEagerlyAndKeepDownloaded` / `evictItem`, and Wave 3 Windows cleanly maps onto `CldApi.dll` (`cldflt.sys`) + `FILE_ATTRIBUTE_PINNED` / `FILE_ATTRIBUTE_UNPINNED` + `StorageProviderSyncRootManager` (never legacy 15-slot icon overlays).
- **Hydration-storm guardrails (`#1263`, `#1268`):** Learn from OneDrive's painful `FILE_FLAG_OPEN_NO_RECALL` and thumbnailer/indexer hydration storms:
  - Serve server-generated thumbnails/metadata without hydrating full blobs wherever possible (mirroring OneDrive's "thumbnails for 300+ file types" without download).
  - Add rate-limiting / suspicious-burst detection or process-aware hydration protection in the Linux FUSE layer (and respect `NO_RECALL` / thumbnailer hints) so a rogue scanner or `ripgrep` cannot silently drain bandwidth and blow the cache cap.
- **Dedicated status column / distinct 3-state iconography (`#1268`):** Avoid OneDrive's subtle outline-check vs. filled-check ambiguity. Make **Available Offline** (solid check/badge), **Auto-cached** (subtle local/cached dot or distinct muted check), **Online-only** (cloud), **Pending Changes** (upload/sync), and **Conflict/Error** (high-contrast warning) unmistakably distinct at 16px, and wire Windows via the native **Status** column rather than shell icon overlays.
- **Scriptable CLI parity from day one (`#1263`, `#1267`):** Windows `attrib +p/+u` and macOS `OneDrive /pin /unpin` are beloved by power users. Expose first-class `outpost-drive` CLI subcommands for **Available Offline**, **Free Up Space**, status, conflicts, and **Share Links** across Linux, macOS, and Windows.

### Anti-Patterns to Avoid
- **Never auto-fork silent `-ComputerName` duplicates without a conflict queue (`#1263`, `#1267`):** OneDrive's worst daily-driver UX failure for non-Office users is dropping `foo-DESKTOP-XYZ.md` silently in folders with no comparison UI. Outpost Drive should detect `412` / `write_etag` conflicts explicitly, preserve both copies with structured **timestamp + device attribution**, surface them in a dedicated **Conflicts** view in the tray/CLI, allow one-click opening of either version, and offer **Keep mine / Keep the server's / Keep both**.
- **Never hide local disk usage behind cloud-only quota bars (`#1267`):** OneDrive shows cloud GB used while hiding how much local disk is consumed by **Available Offline** vs. automatic cache. Outpost Drive's Offline Manager tray must show an explicit local breakdown (**Available Offline** size vs. auto-cache size vs. cap), list marked folders, and offer one-click **Free Up Space**.
- **Never bury Share Link revocation in per-file web menus (`#1267`):** OneDrive forces users to hunt down individual files or open the web UI to audit/revoke links. Outpost Drive's tray should include a dedicated **Active Share Links** list with one-click copy and revoke, alongside context-menu **Copy Share Link** (`#1268`).
- **Never hijack OS home folders (`Desktop`, `Documents`, `Pictures`) silently (`#1263`, `#1267`):** Keep **Outpost Drive** strictly anchored to its explicit mount (`~/Outpost Drive`)—never silently redirect system known folders.
- **Never mix "Choose folders" hidden-sync with Files On-Demand (`#1263`):** Two overlapping local-presence controls confuse users; rely on a single unified on-demand namespace + explicit **Available Offline** marks.
- **Never rely on opaque "Processing changes" spinners or hidden reset scripts (`#1267`):** Always expose exact **Pending Changes** counts, per-file failure reasons, and safe self-healing recovery without forcing users to run hidden reset scripts.
- **Never put promotional/tip badges on the tray icon (`#1267`):** Reserve tray warning badges strictly for genuine sync errors, conflicts, auth expiry, or storage limits.
- **Don't break Linux file-manager plugins with sandbox boundaries (`#1268`):** As Insync's Linux Flatpak constraint proves, native host file-manager plugins (Folio, Dolphin `KOverlayIconPlugin`, Nautilus `nautilus-python`) must communicate cleanly over a stable local IPC socket and remain installable outside sandbox walls, with the tray's **"Add folder"** picker as a reliable fallback for unsupported file managers.
