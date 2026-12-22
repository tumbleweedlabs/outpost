# Linux File Manager Extensions and Overlays for Outpost Drive

Research findings for [issue #1258](https://github.com/tumbleweedlabs/outpost/issues/1258) (under [map #1256](https://github.com/tumbleweedlabs/outpost/issues/1256)), informing [issue #1266](https://github.com/tumbleweedlabs/outpost/issues/1266) (Omarchy native plugin & Folio experience) and [issue #1268](https://github.com/tumbleweedlabs/outpost/issues/1268) (Linux file manager integration).

All claims below were verified against upstream repositories, source code, and official documentation as of December 2026.

---

## Executive Summary & Comparison Matrix

| File Manager | Desktop / Stack | Right-Click Context Menus | Per-File Sync Overlays / Emblems | Dynamic Per-File Filtering (Path + Sync State) | Refresh / Push Model | Packaging & ABI Cost | Wave 1 Reach Assessment |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Folio** ("Files", `folio`) | Omarchy 4.6+ (C++ / Qt Quick) | Native JSON manifest `actions` (`main` + `share` menus) | **None** in Grid/List/Columns views; sidebar folder mark + Columns-view `details` rows only | Folder-prefix (`under`) + MIME/file/single + plugin-global `actions` list (no per-file state hiding yet) | Timer polling (`every`: 5–86400s), `F5`, and post-action re-poll (`watch` PR #78 open/unmerged) | **Zero ABI** — plain folder + executables + `manifest.json` | **First-class (Omarchy)** — ship native Folio plugin + accept no per-file emblems unless upstream adds a hook |
| **Dolphin** | KDE Plasma 6 (C++ / Qt 6 / KF6) | `.desktop` ServiceMenus **or** `KAbstractFileItemActionPlugin` (C++ / `KF6::KIOWidgets`) | **`KOverlayIconPlugin`** (C++ / `KF6::KIOCore`, up to 4 corner theme icons) | ServiceMenus: **No** (no path/state filter). `KAbstractFileItemActionPlugin`: **Yes** | `overlaysChanged(url, overlays)` signal over `QLocalSocket` push | **High ABI / packaging** — C++ `.so` per distro Qt 6 baseline; system `$QT_PLUGIN_PATH` required by default | **First-class (KDE)** — pair `KOverlayIconPlugin` + `KAbstractFileItemActionPlugin` on one shared helper/socket |
| **Nautilus** (43+ / 49+) | GNOME (GTK4 / libnautilus-extension 4.0 & 4.1) | `nautilus-python` `MenuProvider` | `nautilus-python` `InfoProvider` + `file.add_emblem()` (themed icons) | **Yes** (path + sync state via Unix socket) | `file.invalidate_extension_info()` on GLib main loop via `GLib.io_add_watch` | **Low** — pure Python script in `~/.local/share/nautilus-python/extensions/` (requires `nautilus-python` package) | **First-class (GNOME)** — single Python extension gives full overlays + state-aware menus |
| **Nemo** | Cinnamon (GTK3 / `Nemo 3.0`) | `nemo-python` `MenuProvider` (or `.nemo_action` drop-ins) | `nemo-python` `InfoProvider` + `file.add_emblem()` | **Yes** | `file.invalidate_extension_info()` | **Trivial** — reuses Nautilus Python codebase with a ~2-line namespace shim | **Very cheap win** — full overlays + menus essentially for free alongside Nautilus |
| **Caja** | MATE (GTK3 / `Caja 2.0`) | `python-caja` `MenuProvider` | `python-caja` `InfoProvider` + `file.add_emblem()` | **Yes** | `file.invalidate_extension_info()` | **Trivial** — same shared Nautilus Python codebase + namespace shim | **Very cheap win** — same shared Python extension as Nautilus/Nemo |
| **Thunar** | Xfce (GTK3 / `thunarx-3`) | `thunarx-3` C plugin (`ThunarxMenuProvider`) or `thunarx-python` | **No extension API** (reads GVfs `metadata::emblems` only — unsafe for live sync state) | **Yes** via `thunarx-3` C plugin; **No** via `uca.xml` (monolithic user XML) | Menus queried live on right-click; no overlay push | **Medium** — small C `.so` (since `thunarx-python` is absent from official Fedora repos) | **Optional / Defer** — menus-only needs C packaging; skip `uca.xml` and GVfs metadata hacks |
| **PCManFM-Qt** | LXQt (Qt 6 / `libfm-qt`) | DES-EMA `.desktop` drop-ins (`file-manager/actions/`) | **No extension API** (reads GVfs `metadata::emblems` only) | Folder prefix (`Folders=`) + D-Bus (`ShowIfRegistered=`) + shell (`ShowIfTrue=`) | Re-evaluated on menu open; no overlay push | **Low** — static `.desktop` drop-in files | **Cheap menu-only option** — easy drop-in if basic actions suffice; otherwise defer to tray |

---

## 1. Omarchy's Folio ("Files")

**Primary repository:** [github.com/omacom/folio](https://github.com/omacom/folio) (C++17 + Qt 6 Quick / QML, MIT-licensed, packaged as `folio` in [omacom/omarchy-pkgs](https://github.com/omacom/omarchy-pkgs)). Shipped as Omarchy's default graphical file manager replacing Nautilus starting with [Omarchy v4.6.0](https://github.com/omacom/omarchy/releases/tag/v4.6.0) (December 5, 2026).

### Architecture: External Command + JSON Plugin Host

Folio **never loads shared libraries or plugin code in-process**. Every plugin is a directory containing a `manifest.json` (`"folio": 1`) and executable helper commands that Folio spawns off the UI thread and parses JSON from stdout. The bundled Tailscale, Dropbox, LocalSend, and Transcode integrations use this exact public interface ([`docs/plugins.md`](https://github.com/omacom/folio/blob/main/docs/plugins.md), [`src/plugins.h`](https://github.com/omacom/folio/blob/main/src/plugins.h), merged [PR #33](https://github.com/omacom/folio/pull/33) and [PR #57](https://github.com/omacom/folio/pull/57)).

**Discovery, security, and process isolation** ([`docs/plugins.md`](https://github.com/omacom/folio/blob/main/docs/plugins.md), [`src/plugins.cpp`](https://github.com/omacom/folio/blob/main/src/plugins.cpp)):
- **System plugins:** `/usr/share/folio/plugins/<id>/`
- **User plugins:** `~/.local/share/folio/plugins/<id>/` (`$XDG_DATA_HOME/folio/plugins/<id>/`). A user plugin with the same `<id>` completely overrides a packaged one.
- **Dev override:** `FOLIO_PLUGINS_PATH` replaces `/usr/share/folio/plugins` (user directory still wins).
- **Strict permissions check:** The plugin directory, `manifest.json`, and any plugin-relative command (`./cmd`, `bin/cmd`) plus its parent folders must be owned by the current User or `root` and must not be writable by group or others (`g-w,o-w`), or Folio silently skips it (logging to stderr).
- **Process isolation & limits:** Commands are executed directly without a shell (paths arrive intact as argv), in their own process group (killed together on timeout or Folio exit), with stdout capped at **1 MB** and stderr forwarded to Folio's stderr/journal (lines truncated at 1000 bytes).
- **Environment variables passed to every command:** `FOLIO_PLUGIN_DIR`, `FOLIO_LANGUAGE` (Omarchy locale code, e.g. `en`, `da`, `pt-BR`), plus `FOLIO_TARGET` and `FOLIO_TARGET_NAME` for submenu actions.
- **Reload:** On startup and whenever the User presses `F5`.

### Supported Plugin Hooks (`manifest.json` v1)

Verified against [`docs/plugins.md`](https://github.com/omacom/folio/blob/main/docs/plugins.md) and [`src/plugins.h`](https://github.com/omacom/folio/blob/main/src/plugins.h):

1. **`requires`**: List of executables that must exist on `PATH` when plugins load (otherwise the plugin stays disabled).
2. **`poll`**: `{"command": [...], "every": <seconds>}`
   - `every` defaults to `15`, clamped to `5..86400` seconds (`src/plugins.cpp`).
   - Runs on startup, every `every` seconds, on `F5`, and immediately after one of the plugin's actions finishes.
   - **10-second timeout**; single-flight per plugin. Folio renders the sidebar and menus strictly from the cached in-memory poll result — opening a menu never spawns a command.
   - Returns JSON with three optional keys:
     - `items`: Entries for the plugin's sidebar `section`, main-pane `view` (`plugin:<id>`), and `"to": "items"` action submenus. Each item has `id`, `name`, `icon`, optional `subtitle`, `details` (`[[label, value], ...]`), and `open` (`{"path": ...}`, `{"mount": ...}`, or `{"run": [...]}`).
     - `places`: Marks an **existing sidebar row** (Home folders, pinned folders, drives) with a custom icon and optional short `status` + `tone` (`quiet`, `warning`, or `error`), e.g.:
       ```json
       {"places": [{"path": "~/OutpostDrive", "icon": "outpost.svg", "status": "syncing", "tone": "warning"}]}
       ```
     - `actions`: Array of action `id`s currently enabled plugin-wide. Omitting `actions` enables all declared actions; a failing poll disables all actions.
3. **`actions`**: Right-click context menu entries on real files and folders (never shown in Trash or plugin views):
   - `menu`: `"main"` (default — placed after Compress/Extract/Burn, before Share) or `"share"` (under the Share submenu).
   - Selection filters: `under` (folder prefixes; every selected item must be inside, supports `~`), `types` (MIME types/globs checked by filename only, including `inode/directory`), `files: true` (hide when folders are selected), `single: true` (single selection only).
   - Submenus: Either `"to": "items"` (dynamic items from `poll`) or `"targets": [{"id", "name"}, ...]` (fixed submenu list, as used by [`plugins/transcode/manifest.json`](https://github.com/omacom/folio/blob/main/plugins/transcode/manifest.json)).
   - Execution: No timeout for foreground actions (`busy` template shown in status bar with `%1`); `"detach": true` fires and forgets (useful for opening an Outpost Drive popup like Conflict Resolution or Share Link management).
   - Structured JSON result on stdout: `{"copy": "...", "notice": "...", "path": "...", "error": "..."}`. Text fields support `[template, arg1, ...]` with `i18n/<code>.json` catalogs.
4. **`details`**: `{"command": [...], "under": [...], "types": [...]}`
   - Runs off the UI thread (**2-second timeout**) when the **Columns view details pane** displays a matching file or folder.
   - Prints `[[label, value], ...]` rows appended below Folio's own metadata rows ([`src/PreviewPane.qml`](https://github.com/omacom/folio/blob/main/src/PreviewPane.qml)).
   - Cached per `(plugin, path, mtime)`. Invalidated on `F5` or whenever the plugin's `poll` stdout changes (even if an ignored field like `"state"` changes — see the Dropbox pattern below).
5. **Icons**: Either built-in glyph names or plugin-local `.svg` files drawn on a `24x24` grid with ~`1.6` stroke width. Folio recolors the SVG shape to the active Omarchy theme color.

### How Folio's Bundled Dropbox Plugin Works

Directly inspected from [`plugins/dropbox/manifest.json`](https://github.com/omacom/folio/blob/main/plugins/dropbox/manifest.json), [`status`](https://github.com/omacom/folio/blob/main/plugins/dropbox/status), [`link`](https://github.com/omacom/folio/blob/main/plugins/dropbox/link), and [`filestatus`](https://github.com/omacom/folio/blob/main/plugins/dropbox/filestatus):

- **`manifest.json`**: Declares `poll` (`./status`), one `share` menu action (`Dropbox Link`, `under: ["~/Dropbox/"]`, `single: true`), and `details` (`./filestatus`, `under: ["~/Dropbox/"]`).
- **`status`**: Emits `{"places": [{"path": "~/Dropbox", "icon": "dropbox.svg"}], "actions": ["link"], "state": "..."}` when Dropbox runs (or `"actions": []` when stopped). Notably, [PR #69](https://github.com/omacom/folio/pull/69) deliberately removed `"syncing"`/`"stopped"` text from Dropbox's sidebar row so it would not crowd the folder name, while keeping an ignored `"state"` key in JSON solely so a poll diff invalidates cached `details` rows after a sync completes.
- **`link`**: Calls `dropbox-cli sharelink "$1"` and returns `{"copy": link, "notice": ["Dropbox link for %1 copied.", name]}`.
- **`filestatus`**: Calls `dropbox-cli filestatus "$1"` and returns `[["Dropbox", status]]` (`up to date`, `syncing`, or `unsyncable`).

### Critical Gaps & Open Upstream PRs in Folio

1. **No per-file sync-status overlays or emblems in Grid, List, or Columns views.**
   Verified directly in [`src/foldermodel.h`](https://github.com/omacom/folio/blob/main/src/foldermodel.h) (`FolderModel::Role` contains only Name, Path, IsDir, Size, Modified, Kind, Mime, Extension, ItemCount, Selected, Icon, Depth, Expanded — no overlay/emblem role), [`src/FileRow.qml`](https://github.com/omacom/folio/blob/main/src/FileRow.qml), [`src/FileTile.qml`](https://github.com/omacom/folio/blob/main/src/FileTile.qml), and [`src/plugins.h`](https://github.com/omacom/folio/blob/main/src/plugins.h). There is no open PR adding per-file icon overlays in `omacom/folio` today.
2. **No per-file conditional action visibility.**
   `poll`'s `"actions"` list enables/disables an action ID across the entire plugin (e.g., daemon running vs. stopped), not per selected file. Outpost Drive cannot currently hide "Make Available Offline" on an already-hydrated file or hide "Free Up Space" on an online-only file inside Folio's right-click menu; both actions (or a submenu via `"targets"`) remain visible under `~/OutpostDrive/` and handle no-op states gracefully via `notice`.
3. **Relevant open (unmerged) Folio PRs to watch** (do not depend on these in Wave 1 until merged):
   - [PR #78](https://github.com/omacom/folio/pull/78) (closes [#77](https://github.com/omacom/folio/issues/77)): Long-running `watch` command that emits lines to immediately trigger a re-poll and refresh `details` rows (prototyped against Dropbox's `~/.dropbox/iface_socket`).
   - [PR #603](https://github.com/omacom/folio/pull/603) (closes [#566](https://github.com/omacom/folio/issues/566)): `location` hook showing a short folder status on the right edge of the path bar across all three views.
   - [PR #604](https://github.com/omacom/folio/pull/604) (closes [#558](https://github.com/omacom/folio/issues/558)): `"empty": true` opt-in for plugin actions on empty folder space.
   - [PR #621](https://github.com/omacom/folio/pull/621) (closes [#402](https://github.com/omacom/folio/issues/402)): `only`/`except` path filters on `"to": "items"` submenu targets.

### What Outpost Drive Can Ship Natively in Folio Today (Zero Upstream Changes)

- **Sidebar integration:** Custom monochrome `outpost-drive.svg` mark on the User's Outpost Drive root folder (via `places`), plus optional quiet/warning/error status if desired (or left clean like Dropbox when Waybar already carries global status).
- **Right-click actions (CLI-driven):** Scoped to `under: ["~/OutpostDrive/"]` (or configured mount path):
  - `menu: "main"`: `Make Available Offline`, `Free Up Space` (or an `Outpost Drive` submenu using `"targets"`), and `Resolve Conflict…` (`detach: true` to open the themed Omarchy conflict popup).
  - `menu: "share"`: `Copy Share Link` (`single: true`, returning `{"copy": url, "notice": ...}` via `outpost-drive share create/copy`).
- **Columns-view Details rows (`details`):** Fast `<10ms` CLI/IPC lookup showing `[["Outpost Drive", "Available Offline" | "Online only" | "Auto-cached" | "Syncing" | "Pending Changes" | "Sync Conflict"]]`.
- **Optional `plugin:outpost-drive` view/section:** Could surface items with **Pending Changes** or **Sync Conflict** directly in Folio's sidebar/main pane if desired during #1266 design.

---

## 2. KDE Dolphin (Plasma 6 / Qt 6)

### Sync-Status Overlays: `KOverlayIconPlugin`

Verified against KDE KIO [`koverlayiconplugin.h`](https://invent.kde.org/frameworks/kio/-/blob/master/src/core/koverlayiconplugin.h), Dolphin [`kfileitemmodelrolesupdater.cpp`](https://invent.kde.org/system/dolphin/-/blob/master/src/kitemviews/kfileitemmodelrolesupdater.cpp), Dolphin [`kstandarditemlistwidget.cpp`](https://invent.kde.org/system/dolphin/-/blob/master/src/kitemviews/kstandarditemlistwidget.cpp), and KCoreAddons [`kpluginmetadata.cpp`](https://invent.kde.org/frameworks/kcoreaddons/-/blob/master/src/lib/plugin/kpluginmetadata.cpp).

- **API (`KF6::KIOCore`):** Subclass `KOverlayIconPlugin` with `Q_PLUGIN_METADATA(IID "...")`, build via `kcoreaddons_add_plugin(... INSTALL_NAMESPACE "kf6/overlayicon")`, and implement:
  - `QStringList getOverlays(const QUrl &item) override`
  - Emit `void overlaysChanged(const QUrl &url, const QStringList &overlays)` asynchronously when state arrives or changes.
- **How Dolphin loads it:** `KFileItemModelRolesUpdater` calls `KPluginMetaData::findPlugins("kf6/overlayicon", {}, KPluginMetaData::AllowEmptyMetaData)` and instantiates each plugin via `QPluginLoader`, connecting `overlaysChanged` to `slotOverlaysChanged`.
- **Critical install-path finding:** `KPluginMetaDataPrivate::forEachPlugin("kf6/overlayicon", ...)` searches `QCoreApplication::libraryPaths()` + `"/kf6/overlayicon"` ([`kpluginmetadata.cpp`](https://invent.kde.org/frameworks/kcoreaddons/-/blob/master/src/lib/plugin/kpluginmetadata.cpp)). That resolves to the distro's system Qt 6 plugin directory plus any directory in `$QT_PLUGIN_PATH`:
  - Arch Linux: `/usr/lib/qt6/plugins/kf6/overlayicon/`
  - Fedora: `/usr/lib64/qt6/plugins/kf6/overlayicon/`
  - Debian / Ubuntu: `/usr/lib/<multiarch-triplet>/qt6/plugins/kf6/overlayicon/` (e.g., `x86_64-linux-gnu`)
  - **User-local caveat:** Dolphin does **not** scan `~/.local/lib/...` by default unless `QT_PLUGIN_PATH` is exported in the Plasma session environment (e.g. via `~/.config/environment.d/`). System packaging (`.deb`, `.rpm`, Arch/AUR package) is therefore the reliable path for Dolphin C++ plugins.
- **Critical icon-resolution finding:** Although `koverlayiconplugin.h` comments that `getOverlays` can return *"a path to an icon, or the icon name"*, Dolphin's actual painter in [`KStandardItemListWidget::drawOverlays()`](https://invent.kde.org/system/dolphin/-/blob/master/src/kitemviews/kstandarditemlistwidget.cpp) resolves every entry via **`QIcon::fromTheme(overlay)`** (scaling to 8/16/22/32/64px by zoom level and anchoring to up to 4 icon corners: `BottomLeftCorner`, `BottomRightCorner`, `TopRightCorner`, `TopLeftCorner`). Always install custom overlay SVGs/PNGs as named icons into the `hicolor` icon theme (`/usr/share/icons/hicolor/...` or `~/.local/share/icons/hicolor/...`) and return icon theme names — do not rely on passing raw filesystem paths.
- **Non-blocking UI thread contract:** `getOverlays()` runs synchronously on Dolphin's GUI thread for every visible item. As documented in `koverlayiconplugin.h` and proven in [Nextcloud's `ownclouddolphinoverlayplugin.cpp`](https://github.com/nextcloud/desktop/blob/master/shell_integration/dolphin/ownclouddolphinoverlayplugin.cpp):
  1. Keep an in-memory `QHash<QByteArray, State>` cache in the plugin.
  2. Ignore non-local URLs and paths outside registered Outpost Drive mount roots immediately.
  3. On cache miss, enqueue an async status query over a persistent `QLocalSocket` (to the Outpost Drive daemon in `$XDG_RUNTIME_DIR`) and return `{}` immediately.
  4. When the daemon responds or pushes a state change on the socket, update the hash and emit `overlaysChanged(QUrl::fromLocalFile(path), overlays)`.

### Context Menus: ServiceMenus (`.desktop`) vs. `KAbstractFileItemActionPlugin`

Verified against KDE KIO [`kfileitemactions.cpp`](https://invent.kde.org/frameworks/kio/-/blob/master/src/widgets/kfileitemactions.cpp), [`kabstractfileitemactionplugin.h`](https://invent.kde.org/frameworks/kio/-/blob/master/src/widgets/kabstractfileitemactionplugin.h), and [KDE Developer Docs: Creating Dolphin Service Menus](https://develop.kde.org/docs/extend/dolphin/service-menus/).

1. **ServiceMenus (`.desktop` files):**
   - **Paths:** Searched via `QStandardPaths::locateAll(QStandardPaths::GenericDataLocation, "kio/servicemenus")` — i.e., `~/.local/share/kio/servicemenus/` (user-local) and `/usr/share/kio/servicemenus/` (system). Note that user-local `.desktop` files must be executable (`chmod +x`) or KDE ignores them as untrusted.
   - **Pros:** Zero C++/ABI coupling, trivially installed user-locally, invokes `outpost-drive` CLI directly via `Exec=... %F`.
   - **Hard limitation (verified in `KFileItemActionsPrivate::shouldDisplayServiceMenu`):** KF6 ServiceMenus only filter by `MimeType`, `X-KDE-Protocol(s)`, `X-KDE-RequiredNumberOfUrls` / `MinNumberOfUrls` / `MaxNumberOfUrls`, and `X-KDE-AuthorizeAction`. They **cannot** restrict visibility to paths inside the Outpost Drive mount or adapt to per-file sync state. Every Outpost Drive menu item would clutter right-click menus on every file across the entire machine.
2. **`KAbstractFileItemActionPlugin` (C++ / `KF6::KIOWidgets`):**
   - Installed to `kf6/kfileitemaction` (same `$QT_PLUGIN_PATH` lookup as `kf6/overlayicon`).
   - Receives `KFileItemListProperties` (all selected URLs) in `actions(fileItemInfos, parentWidget)`.
   - Shares the same tiny helper library + persistent `QLocalSocket` connection as `KOverlayIconPlugin` (exact pattern used by [Nextcloud's `ownclouddolphinactionplugin.cpp`](https://github.com/nextcloud/desktop/blob/master/shell_integration/dolphin/ownclouddolphinactionplugin.cpp)).
   - Returns `{}` immediately when any selected path is outside Outpost Drive, queries the daemon with a strict ~100ms timeout (or reads from the shared local cache) so Dolphin never stalls, and renders state-accurate entries (`Make Available Offline` vs. `Free Up Space`, `Copy Share Link`, `Resolve Conflict`).

**Recommendation for Dolphin:** Since Outpost Drive already ships a C++ Qt 6/KF6 package for `KOverlayIconPlugin`, pair it with a tiny `KAbstractFileItemActionPlugin` sharing the same socket helper library (just like Nextcloud) rather than polluting global right-click menus with unfiltered ServiceMenus. Keep a fallback ServiceMenu only if we ever need an unprivileged no-root install path (with clear caveats).

### Qt 6 / KF6 ABI Stability Across Distros

Verified against [Qt 6 `QPluginLoader` / binary compatibility rules](https://doc.qt.io/qt-6/qpluginloader.html) and [KDE Frameworks Policies](https://community.kde.org/Frameworks/Policies) / [Binary Compatibility Issues With C++](https://community.kde.org/Policies/Binary_Compatibility_Issues_With_C++):

- **Backward-compatible within major version 6:** Both Qt 6 and KDE Frameworks 6 maintain binary compatibility across minor and patch releases within the 6.x series.
- **Strictly NOT forward-compatible in `QPluginLoader`:** Qt embeds the compiled Qt version and build key into `Q_PLUGIN_METADATA`. `QPluginLoader` **refuses to load** any plugin built against a *higher* Qt minor version than the host Dolphin process (e.g., a plugin built with Qt 6.8 is rejected on Qt 6.6; a plugin built with Qt 6.6 loads cleanly on Qt 6.8+). Debug/Release build keys must also match.
- **Packaging consequence (for #1269):** Do **not** distribute a single `.so` compiled on a bleeding-edge distro (like Arch) for Ubuntu LTS or Debian Stable. Either compile per-distro packages (AUR/PKGBUILD on Arch, RPM/COPR on Fedora, `.deb` on Ubuntu/Debian) or compile universal binaries in a container pinned to the oldest supported Qt 6 / KF6 minor version (e.g., Debian/Ubuntu LTS baseline) — per-distro packaging is cleaner and avoids `libstdc++` / `glibc` symbol-version drift as well.

---

## 3. GNOME Nautilus (43+ / GTK4 and 49+ / API 4.1)

Verified against [`GNOME/nautilus-python`](https://gitlab.gnome.org/GNOME/nautilus-python) (v4.2.0), [`GNOME/nautilus`](https://gitlab.gnome.org/GNOME/nautilus) (`libnautilus-extension` and `src/nautilus-file.c`, `nautilus-grid-cell.c`, `nautilus-name-cell.c`), [`GNOME/gtk`](https://gitlab.gnome.org/GNOME/gtk/-/blob/main/gtk/gtkicontheme.c), and [Nextcloud's `syncstate.py`](https://github.com/nextcloud/desktop/blob/master/shell_integration/nautilus/syncstate.py).

### Extension Loading & API Version Compatibility (4.0 vs. 4.1)

- **Install directories** ([`src/nautilus-python.c`](https://gitlab.gnome.org/GNOME/nautilus-python/-/blob/master/src/nautilus-python.c)):
  1. `~/.local/share/nautilus-python/extensions/` (`$XDG_DATA_HOME/nautilus-python/extensions/`) — user-local, no root needed.
  2. `<nautilus-python-prefix>/share/nautilus-python/extensions/` (typically `/usr/share/nautilus-python/extensions/`).
  3. Each `$XDG_DATA_DIRS` entry + `/nautilus-python/extensions/`.
  - Prerequisite: the distro's `nautilus-python` (Fedora/Arch) / `python3-nautilus` (Debian/Ubuntu) C bridge package must be installed, and Nautilus must be restarted (`nautilus -q`) after first install.
- **Important Nautilus 49 (`4.1` API) detail:** In [`nautilus-python` `meson.build`](https://gitlab.gnome.org/GNOME/nautilus-python/-/blob/master/meson.build) and [`src/nautilus-python.c`](https://gitlab.gnome.org/GNOME/nautilus-python/-/blob/master/src/nautilus-python.c), when built against `libnautilus-extension-4 >= 49`, `nautilus-python` pre-loads `gi.require_version('Nautilus', '4.1')` before importing extension scripts (whereas Nautilus 43–48 uses `'4.0'`).
  - **Trap to avoid:** Do **not** hardcode `gi.require_version('Nautilus', '4.0')` at the top of the extension — that raises `ValueError: Namespace Nautilus is already loaded with version 4.1` on Nautilus 49+! Simply `from gi.repository import GObject, GLib, Nautilus` (since `nautilus-python` has already pinned the active version).
- **MenuProvider signature change (Nautilus 43+ / 4.0+):** The `window` argument was removed:
  - `get_file_items(self, files)`
  - `get_background_items(self, current_folder)`
  - Accepting `*args` and taking `files = args[-1]` (the pattern used in Nextcloud's `syncstate.py`) lets the exact same code run on Nautilus 4.0/4.1, Nemo 3.0, and Caja 2.0.

### Overlays via `InfoProvider` + `file.add_emblem()`

- **API** ([`nautilus-info-provider.h`](https://gitlab.gnome.org/GNOME/nautilus/-/blob/main/libnautilus-extension/nautilus-info-provider.h), [`nautilus-file-info.h`](https://gitlab.gnome.org/GNOME/nautilus/-/blob/main/libnautilus-extension/nautilus-file-info.h)):
  - Synchronous style: `update_file_info(self, file)` checks an in-memory cache; if cached, calls `file.add_emblem(name)` immediately; if uncached, sends a non-blocking request on the daemon Unix socket and returns immediately.
  - Async style: `update_file_info_full(self, provider, handle, closure, file)` returns `Nautilus.OperationResult.IN_PROGRESS`, later calling `Nautilus.info_provider_update_complete_invoke(closure, provider, handle, Nautilus.OperationResult.COMPLETE)` (and implementing `cancel_update`). For a fast local cache + push daemon, the immediate-return + `invalidate_extension_info()` push model (used by Nextcloud) is simpler and never leaves Nautilus waiting on pending operations if the daemon restarts.
- **How Nautilus resolves and renders custom emblems** ([`src/nautilus-file.c`](https://gitlab.gnome.org/GNOME/nautilus/-/blob/main/src/nautilus-file.c), [`src/nautilus-grid-cell.c`](https://gitlab.gnome.org/GNOME/nautilus/-/blob/main/src/nautilus-grid-cell.c), [`src/nautilus-name-cell.c`](https://gitlab.gnome.org/GNOME/nautilus/-/blob/main/src/nautilus-name-cell.c)):
  - For each keyword passed to `file.add_emblem(keyword)`, `nautilus_file_get_emblem_icons()` creates a `GThemedIcon` searching `emblem-<keyword>` first, then `<keyword>`.
  - Both Grid view (`NautilusGridCell`) and List view (`NautilusNameCell`) verify `gtk_icon_theme_has_gicon(theme, icon)` and append `GtkImage` widgets into `emblems_box`. If the icon name is missing from the active theme, Nautilus emits a `g_warning` and skips it.
  - **Custom emblem install paths** ([`gtk/gtkicontheme.c`](https://gitlab.gnome.org/GNOME/gtk/-/blob/main/gtk/gtkicontheme.c)): GTK4 searches `~/.local/share/icons/`, `~/.icons/`, `$XDG_DATA_DIRS/icons/`, and `$XDG_DATA_DIRS/pixmaps/`. Installing custom SVGs into:
    - User-local: `~/.local/share/icons/hicolor/scalable/emblems/outpost-drive-<state>.svg` (plus PNG sizes such as `16x16` / `32x32` if desired)
    - System: `/usr/share/icons/hicolor/scalable/emblems/outpost-drive-<state>.svg`
    makes them discoverable via `hicolor` fallback under any GNOME icon theme. Run `gtk-update-icon-cache -f -t <hicolor-dir>` (or `gtk4-update-icon-cache`) on system installs where an `icon-theme.cache` exists; user-local `~/.local/share/icons/hicolor/` works without a prebuilt cache file, though GTK4 may require a Nautilus restart to pick up brand-new icon directories.

### Push Refresh & Main-Loop Rules (`invalidate_extension_info`)

- Calling `file.invalidate_extension_info()` clears `extension_emblems` and `extension_attributes` on the `NautilusFile` and schedules a fresh `InfoProvider.update_file_info` callback ([`src/nautilus-file.c`](https://gitlab.gnome.org/GNOME/nautilus/-/blob/main/src/nautilus-file.c)).
- **Thread safety:** All `Nautilus.FileInfo` calls (`add_emblem`, `invalidate_extension_info`, `is_gone`) must execute on the GLib main loop. Registering the daemon's `AF_UNIX` socket with `GLib.io_add_watch(sock, GLib.IO_IN, on_readable)` keeps all IPC handling single-threaded, event-driven, and non-blocking on the GLib main loop without needing worker threads or locks.
- **Avoid infinite invalidation loops & leaks:**
  - When a push update arrives for a tracked `NautilusFileInfo`, update the local state dict first, mark `skip_next_fetch = True`, and call `file.invalidate_extension_info()`. When Nautilus re-invokes `update_file_info(file)`, apply the cached emblem immediately without re-querying the daemon.
  - Periodically prune tracked entries where `file.is_gone()` returns `True` (or store weak/bounded maps) so long-running Nautilus processes do not retain closed-folder `NautilusFileInfo` handles.

---

## 4. Secondary Linux File Managers (Cheap Reach Assessment)

### Nemo (Cinnamon) — Very Cheap, Full Parity

- **Python extension (`nemo-python`):** Verified in [`linuxmint/nemo-extensions/nemo-python/src/nemo-python.c`](https://github.com/linuxmint/nemo-extensions/blob/master/nemo-python/src/nemo-python.c).
  - Loads `gi.require_version('Nemo', '3.0')` (GTK3).
  - Extension search paths: `$DATADIR/nemo-python/extensions/` (system) and `~/.local/share/nemo-python/extensions/` (user).
  - Supports the exact same `MenuProvider`, `InfoProvider`, `file.add_emblem()`, and `file.invalidate_extension_info()` interfaces as Nautilus, with `get_file_items(self, window, files)` (handled transparently by `*args` -> `files = args[-1]`).
  - Proven in production by [Nextcloud's `createnemoplugin.sh`](https://github.com/nextcloud/desktop/blob/master/shell_integration/nautilus/createnemoplugin.sh), which literally derives the Nemo extension from the Nautilus script via namespace substitution (`Nautilus` -> `Nemo`).
- **Declarative `.nemo_action` fallback:** Verified in [`sample.nemo_action`](https://github.com/linuxmint/nemo/blob/master/files/usr/share/nemo/actions/sample.nemo_action) and [`nemo-action-manager.c`](https://github.com/linuxmint/nemo/blob/master/libnemo-private/nemo-action-manager.c). Drop-in files in `~/.local/share/nemo/actions/` and `/usr/share/nemo/actions/` support `Selection=`, `Extensions=any;`, `Dependencies=`, and `Conditions=exec <prog>;` / `Conditions=dbus <name>;`. However, `.nemo_action` provides **no overlays** and `Conditions=exec` spawns a subprocess on right-click — `nemo-python` is strictly better and practically free to maintain alongside Nautilus.

### Caja (MATE) — Very Cheap, Full Parity

- **Python extension (`python-caja`):** Verified in [`mate-desktop/python-caja/src/caja-python.c`](https://github.com/mate-desktop/python-caja/blob/master/src/caja-python.c).
  - Loads `gi.require_version('Caja', '2.0')` (GTK3).
  - Extension search paths: `$DATADIR/caja-python/extensions/` (system) and `~/.local/share/caja-python/extensions/` (user).
  - Same `MenuProvider` (`get_file_items(self, window, files)`), `InfoProvider`, `file.add_emblem()`, and `file.invalidate_extension_info()` API.
  - Proven by [Nextcloud's `createcajaplugin.sh`](https://github.com/nextcloud/desktop/blob/master/shell_integration/nautilus/createcajaplugin.sh) — literally the same shared Nautilus Python script with `Nautilus` -> `Caja`.

### Thunar (Xfce) — Medium Effort (Menus Only; No Overlay API)

- **Extension API (`thunarx-3`):** Verified in [`thunarx/thunarx.h`](https://gitlab.xfce.org/xfce/thunar/-/blob/master/thunarx/thunarx.h) and [`thunarx/thunarx-file-info.h`](https://gitlab.xfce.org/xfce/thunar/-/blob/master/thunarx/thunarx-file-info.h).
  - Provides `ThunarxMenuProvider`, `ThunarxPropertyPageProvider`, `ThunarxPreferencesProvider`, and `ThunarxRenamerProvider`.
  - **No `InfoProvider` and no `add_emblem` API exist in `thunarx-3`.**
- **Why overlays are NOT viable cleanly in Thunar:** Verified in [`thunar/thunar-file.c`](https://gitlab.xfce.org/xfce/thunar/-/blob/master/thunar/thunar-file.c) (`thunar_file_get_emblem_names`), Thunar only renders custom emblems stored in GIO/GVfs `metadata::emblems` (plus built-in symlink/permission emblems). Writing `metadata::emblems` from the daemon to fake sync badges is fragile: it requires `gvfsd-metadata`, persists stale badges on disk if the daemon stops or crashes, and can collide with User-applied emblems.
- **Packaging friction with `thunarx-python`:** [`bindings/thunarx-python`](https://gitlab.xfce.org/bindings/thunarx-python/-/blob/master/src/thunarx-python.c) loads `~/.local/share/thunarx-python/extensions/` and `$XDG_DATA_DIRS/thunarx-python/extensions/`, and is packaged in Debian/Ubuntu and Arch AUR, **but is not shipped in official Fedora repositories** (uncertain/community-only via COPR). A reliable Thunar context-menu integration therefore requires compiling a small C `thunarx-3` shared library installed to `/usr/lib*/thunarx-3/`.
- **Why Thunar Custom Actions (`uca.xml`) should NOT be edited:** Verified in [`thunar-uca/thunar-uca-model.c`](https://gitlab.xfce.org/xfce/thunar/-/blob/master/thunar-uca/thunar-uca-model.c), Thunar loads a **single** `Thunar/uca.xml` via `xfce_resource_lookup(XFCE_RESOURCE_CONFIG, "Thunar/uca.xml")` rather than merging a drop-in directory. Mutating `~/.config/Thunar/uca.xml` risks clobbering User custom actions and offers no path-scoping or sync-state filtering.
- **Verdict:** Defer Thunar in Wave 1 (rely on the system tray + CLI), or build a small menu-only C `thunarx-3` plugin later if Xfce demand justifies packaging a second C `.so`.

### PCManFM-Qt (LXQt) — Cheap Menu-Only Drop-Ins; No Overlay API

- **Overlays:** Verified in [`lxqt/libfm-qt/src/core/fileinfo.h`](https://github.com/lxqt/libfm-qt/blob/master/src/core/fileinfo.h) and [`fileinfo.cpp`](https://github.com/lxqt/libfm-qt/blob/master/src/core/fileinfo.cpp). `libfm-qt` has **no** overlay plugin interface; `Fm::FileInfo` only reads GIO `metadata::emblems` (same GVfs metadata caveats as Thunar).
- **Context menus (DES-EMA `.desktop` drop-ins):** Verified in [`src/customactions/fileaction.cpp`](https://github.com/lxqt/libfm-qt/blob/master/src/customactions/fileaction.cpp) and [`fileactioncondition.cpp`](https://github.com/lxqt/libfm-qt/blob/master/src/customactions/fileactioncondition.cpp).
  - Loads `.desktop` action files from `~/.local/share/file-manager/actions/` and `$XDG_DATA_DIRS/file-manager/actions/`.
  - Supports `Folders=` (path scoping!), `MimeTypes=`, `SelectionCount=`, `TryExec=`, `ShowIfRegistered=` (synchronous D-Bus `NameHasOwner` check), `ShowIfRunning=` (spawns `pgrep`), and `ShowIfTrue=` (runs synchronously via `system()` — avoid per-click shelling out).
- **Verdict:** Very cheap to ship static `.desktop` drop-ins scoped with `Folders=` + `TryExec=outpost-drive` (and optional `ShowIfRegistered=` if the daemon claims a D-Bus name), giving basic menu actions with zero C++ or Python dependencies — though still no overlays or per-file sync-state toggling.

---

## 5. Key Facts & Design Inputs for Blocked Tickets

### For [#1266](https://github.com/tumbleweedlabs/outpost/issues/1266) (Omarchy Native Plugin & Folio Experience)

1. **Expectation reset on Folio overlays:** Folio (`omacom/folio`) has **no per-file overlay/emblem hook** in Grid, List, or Columns views today. Design the Wave 1 Folio experience around what Folio *does* support natively:
   - Sidebar row mark (`places` with custom 24×24 monochrome `outpost-drive.svg`).
   - Right-click actions (`main` and `share` menus, `under: ["<mount>/"]`) calling `outpost-drive` CLI directly (`Make Available Offline`, `Free Up Space`, `Copy Share Link`, `Resolve Conflict…`).
   - Columns-view `details` rows showing exact per-file state (`Available Offline`, `Online only`, `Auto-cached`, `Syncing`, `Pending Changes`, `Sync Conflict`).
   - Optionally a `plugin:outpost-drive` sidebar section/view for items with **Pending Changes** or **Sync Conflict** — plus Waybar + Omarchy menu popups for ambient global sync status and conflict/offline management.
2. **Polling vs. push in Folio:** Until upstream [PR #78](https://github.com/omacom/folio/pull/78) (`watch`) merges, Folio's `details` cache invalidates on `F5`, file `mtime` change, or a diff in the plugin's `poll` JSON output (5s minimum interval). Including a compact monotonic generation/state string in `poll` output (like Dropbox's `"state"` field) guarantees `details` refreshes promptly after sync transitions.

### For [#1268](https://github.com/tumbleweedlabs/outpost/issues/1268) (Linux File Manager Integration)

1. **One daemon IPC protocol serves all first-class & cheap-reach file managers:**
   - **Persistent `AF_UNIX` socket** in `$XDG_RUNTIME_DIR/outpost-drive/ipc.sock` with:
     - `REGISTER_ROOTS` (so plugins instantly ignore paths outside the Outpost Drive mount without IPC round-trips),
     - Non-blocking `GET_STATUS <path>` -> `STATUS <state> <path>` + unsolicited `STATUS` push broadcasts on state transitions,
     - `GET_ACTIONS <paths...>` (or local state -> action derivation) so Dolphin (`KAbstractFileItemActionPlugin`) and Nautilus/Nemo/Caja (`MenuProvider`) show state-accurate actions (`Make Available Offline` vs. `Free Up Space`, `Copy Share Link`, `Resolve Conflict`) without ever blocking the file manager UI thread.
   - **Fast `outpost-drive` CLI subcommands** over the same socket for Folio (`poll`, `details`, `actions`) and any declarative `.desktop` drop-ins (PCManFM-Qt or optional Dolphin ServiceMenu fallback).
2. **Share one Python extension across Nautilus, Nemo, and Caja:**
   - Write one clean Python extension (using `GLib.io_add_watch` on the Unix socket, `get_file_items(self, *args)`, no hardcoded `gi.require_version('Nautilus', '4.0')`, and `file.is_gone()` cache pruning) and install thin namespace-adapted copies for **Nautilus** (`nautilus-python`), **Nemo** (`nemo-python`), and **Caja** (`python-caja`). That gets 3 file managers with full overlays + state-aware menus for the maintenance cost of 1.
3. **Dolphin needs system-packaged Qt 6/KF6 plugins, not just a ServiceMenu:**
   - ServiceMenus (`~/.local/share/kio/servicemenus/`) cannot filter by mount path or sync state. Pair `KOverlayIconPlugin` (`kf6/overlayicon`) with `KAbstractFileItemActionPlugin` (`kf6/kfileitemaction`) sharing one helper library, install custom overlay icons into the `hicolor` icon theme (resolved via `QIcon::fromTheme`), and build per-distro packages (due to Qt 6 `QPluginLoader` minor-version forward-incompatibility and `$QT_PLUGIN_PATH` lookup).
4. **Shared custom overlay icon set (`hicolor` theme):**
   - Both Dolphin (`QIcon::fromTheme`) and Nautilus/Nemo/Caja (`GtkIconTheme`) resolve named SVG/PNG icons installed under `icons/hicolor/scalable/emblems/` (and/or `16x16`/`32x32`), allowing one shared Outpost Drive badge icon pack across KDE, GNOME, Cinnamon, and MATE.
5. **Defer Thunar overlays (and likely Thunar plugin) in Wave 1:**
   - Thunar and PCManFM-Qt have no clean overlay API; PCManFM-Qt can optionally get zero-code DES-EMA `.desktop` menu drop-ins in `~/.local/share/file-manager/actions/`, while Thunar can defer to the system tray + CLI until a C `thunarx-3` menu plugin is warranted.
