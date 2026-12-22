# Research: Omarchy Native Plugin Development, Theming, Bar Integration, and Agent Skills

- **Ticket:** [tumbleweedlabs/outpost#1259](https://github.com/tumbleweedlabs/outpost/issues/1259) (parent map: [#1256](https://github.com/tumbleweedlabs/outpost/issues/1256))
- **Unblocks:** [tumbleweedlabs/outpost#1266](https://github.com/tumbleweedlabs/outpost/issues/1266) (*Design Omarchy native plugin and Folio experience*) and informs [#1269](https://github.com/tumbleweedlabs/outpost/issues/1269) (*Design Linux packaging, distribution, plugin installation, and updates*)
- **Target baseline:** Omarchy 4.6+ (`omacom/omarchy` `quattro` branch; latest release checked: [`v4.6.1`](https://github.com/omacom/omarchy/releases/tag/v4.6.1), released 2026-12-10)

---

## Executive Summary

1. **Waybar is gone in Omarchy 4.x ("Quattro", including 4.6+):** Starting with [`v4.0.0`](https://github.com/omacom/omarchy/releases/tag/v4.0.0), Omarchy replaced Waybar, Walker, swayosd, mako, and standalone tray/lock/polkit daemons with **`omarchy-shell`** — a single long-running [Quickshell](https://quickshell.org/) (QtQuick / QML, Qt Meta-Object Language) process where the bar (`omarchy.bar`), panels, overlays, menu (`omarchy.menu`), notifications (`omarchy.notifications`), lock screen, and background services all run as plugins. There are no Waybar files left in `omacom/omarchy`.
   - `omarchy.bar` still supports lightweight inline `"type": "command"` bar entries that accept Waybar-style JSON (`{"text", "tooltip", "class"}`), but that is only a one-off user script escape hatch. Rich cloud-drive status and popups (Offline Manager, conflict resolution, **Share Link** management) should be built as a first-class **`omarchy-shell` QML plugin** (`kinds: ["service", "bar-widget"]`) backed by the `outpost-drive` command-line interface (CLI) / local inter-process communication (IPC), mirroring Omarchy's built-in `omarchy.dropbox` and 37signals' `37signals.basecamp`.
2. **Omarchy 4.6+ has two separate native plugin systems that Outpost Drive needs:**
   - **`omarchy-shell` plugins** (top bar widget, shared multi-monitor service, theme-following panels/popups): QML/JavaScript folders discovered **only** from `$OMARCHY_PATH/shell/plugins/` (first-party) and `~/.config/omarchy/plugins/<id>/` (user-installed third-party). There is **no** system-wide `/usr/share/omarchy/plugins/` drop-in directory for Arch / Arch User Repository (AUR) packages.
   - **Folio plugins** (`omacom/folio`, Omarchy 4.6's new Qt6 file manager replacing Nautilus): executable commands printing JSON (`manifest.json` with `"folio": 1`), discovered from **both** `/usr/share/folio/plugins/<id>/` (package-installable via AUR / Arch) and `~/.local/share/folio/plugins/<id>/` (user override). Folio's bundled `dropbox` plugin is a direct cloud-drive blueprint.
3. **Zero-duplicate tray suppression must happen in `outpost-drive`:** `omarchy.tray` hides duplicate StatusNotifierItem (SNI) icons using a hardcoded allowlist (`widgetsForTrayItems` in `TrayModel.js`) covering only `omarchy.dropbox` and `superwhisper.panel`. Third-party plugins cannot register into that list without an upstream Omarchy change. `outpost-drive` can reliably suppress its generic SNI tray by checking whether `omarchy-shell` is running **and** the Outpost Drive shell plugin is enabled on the bar (`omarchy-shell shell listPlugins` → `enabled: true`, `~/.config/omarchy/shell.json` live watch, and/or an active daemon IPC lease from the plugin's `Service.qml`), paired with a manual override.
4. **Live theming works natively in QML and across standalone toolkits via `omarchy-ui`:** Inside `omarchy-shell`, `qs.Ui` (`Panel`, `KeyboardPanel`, `PopupCard`, `ConfirmDialog`, `Button`, `Dropdown`, `Toggle`, `TextField`, `BarIconButton`) and `qs.Commons` (`Commons.Color`, `Style`, `Border`, `Commons.Translations`) follow theme, font, spacing, motion, and 50-language / right-to-left (RTL) changes live. For any standalone window outside `omarchy-shell` (such as a shared Offline Manager or conflict comparison dialog), Omarchy maintains **`omacom/omarchy-ui`**, which provides Rust (`crates/omarchy-theme`, `omarchy-rune`, `omarchy-gpui`, `omarchy-gtk`, `tauri-plugin-omarchy`), Qt Quick, GTK 4, KDE/Qt Widgets, Web/Electron, and C bindings over the exact same live theme token contract.
5. **Omarchy ships official agent skills — adopt `omarchy-make-plugin` selectively:** `omacom/omarchy` ships 10 end-user/builder skills under `default/agents/skills/` and 12 repo-internal skills under `agents/skills/`. **`omarchy-make-plugin`** is directly valuable for building and verifying our QML plugin (Qt 6.12 `Commons.Color` rule, `Text.PlainText` security rule, `Style.duration(ms)` motion rules, `Commons.Translations` i18n, and `omarchy agent look plugin`). Do **not** install all 10 Omarchy skills globally into Outpost's repo (most are end-user OS customization guides). Note that Omarchy ships **no** Folio plugin skill; pair `omarchy-make-plugin` with a small Outpost-local skill/guide combining `omacom/folio/docs/plugins.md`, `omacom/omarchy-plugin-marketplace/SECURITY.md`, and `GLOSSARY.md`.

---

## 1. Native Plugin Architecture, Packaging, Registration & Updates

### 1.1 `omarchy-shell` Plugin Architecture (Omarchy 4.0–4.6+)

In Omarchy 4.6+, the desktop shell is a single Quickshell process (`omarchy-shell`, launched by Hyprland autostart via `omarchy-launch-shell`) whose bar, menus, notifications, overlays, panels, lock screen, polkit agent, dock, and background services are all loaded as plugins ([`docs/omarchy-shell.md`](https://github.com/omacom/omarchy/blob/quattro/docs/omarchy-shell.md), [`manual/46-shell-plugins.md`](https://github.com/omacom/omarchy/blob/quattro/manual/46-shell-plugins.md)).

#### Manifest Schema (`schemaVersion: 1`)

Every plugin is a directory with a root `manifest.json` validated identically by both the shell (`shell/services/PluginRegistry.qml`) and the CLI (`bin/omarchy-plugin-validate`):

```json
{
  "schemaVersion": 1,
  "id": "com.tumbleweedlabs.outpost-drive",
  "name": "Outpost Drive",
  "version": "1.0.0",
  "author": "Tumbleweed Labs",
  "license": "MIT",
  "description": "Outpost Drive status, Available Offline controls, conflict resolution, and Share Links.",
  "kinds": ["service", "bar-widget"],
  "entryPoints": {
    "service": "Service.qml",
    "barWidget": "Panel.qml"
  },
  "barWidget": {
    "displayName": "Outpost Drive",
    "description": "Sync status, Available Offline management, conflict resolution, and Share Links.",
    "category": "Files",
    "aliases": ["outpost", "drive"],
    "allowMultiple": false,
    "defaultSection": "right",
    "defaults": {
      "refreshIntervalSec": 60
    },
    "schema": [
      {
        "key": "refreshIntervalSec",
        "type": "integer",
        "label": "Refresh interval (seconds)",
        "min": 10,
        "max": 3600,
        "step": 10,
        "defaultValue": 60
      }
    ]
  }
}
```

Key validation rules enforced by [`bin/omarchy-plugin-validate`](https://github.com/omacom/omarchy/blob/quattro/bin/omarchy-plugin-validate) and [`shell/services/PluginRegistry.qml`](https://github.com/omacom/omarchy/blob/quattro/shell/services/PluginRegistry.qml):

- **`schemaVersion`**: Must be the exact JSON number `1` (the string `"1"` is rejected).
- **Required fields**: `id`, `name`, `version`, `kinds` (non-empty array), `entryPoints` (object).
- **Plugin `id`**: Matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, cannot contain `..`, and cannot use the reserved `omarchy.*` namespace. The marketplace recommends a permanent, globally unique, lowercase namespaced ID such as `io.github.tumbleweedlabs.outpost-drive` or `com.tumbleweedlabs.outpost-drive` — retired IDs are never reused ([`SUBMISSION.md`](https://github.com/omacom/omarchy-plugin-marketplace/blob/main/SUBMISSION.md)).
- **Supported `kinds` and required `entryPoints` keys**:
  - `bar-widget` → `entryPoints.barWidget`
  - `bar` → `entryPoints.bar` (replaces `omarchy.bar`; only one full bar is active at a time)
  - `panel` → `entryPoints.panel` (floating window, e.g., on-screen display)
  - `overlay` → `entryPoints.overlay` (fullscreen overlay)
  - `menu` → `entryPoints.menu` (summoned menu surface)
  - `service` → `entryPoints.service` (headless singleton, no UI)
- **Entry point paths**: Relative paths inside the plugin directory, no leading `/`, no `..`, no newlines, and every declared file must exist.
- **No symlinks inside a plugin folder**: `omarchy-plugin-validate` fails if any symlink exists anywhere inside the plugin directory (excluding `.git`).
- **`barWidget.defaultSection`**: Must be one of `left`, `centerBegin`, `center`, `centerEnd`, `tray`, or `right`. Note that `"center"` is normalized to `"centerEnd"` (beside the clock) so a new widget never knocks the clock off center.
- **`keepLoaded: true`**: Optional top-level key that keeps a panel/overlay loaded between summons and keeps a `service` mounted across plugin hot-reloads (changes then take effect on shell restart).
- **Inline settings**: `barWidget.defaults` and `barWidget.schema` declare typed settings stored inline on the plugin's entry inside `~/.config/omarchy/shell.json` (no nested `config:` object).

#### Host Facades, Unsandboxed Execution & Replacement Bar Caveat

- **Unsandboxed execution**: Third-party plugins run directly inside the long-lived `omarchy-shell` process with the User's full file and process permissions ([`docs/omarchy-shell.md`](https://github.com/omacom/omarchy/blob/quattro/docs/omarchy-shell.md)).
- **Capability-scoped facades**: On load, the host injects `omarchyPath`, `shell`, `manifest`, and registries (`pluginRegistry` / `barWidgetRegistry`). Third-party plugins receive scoped facades that expose only their own service and lifecycle and block direct access to authentication services (`omarchy.lock`, `omarchy.polkit`). Omarchy explicitly documents that facades are API boundaries, not same-process QML sandboxes.
- **Third-party replacement bar caveat**: Under a non-built-in `kind: "bar"` plugin, third-party bar widgets receive a **service-less** entry facade (a replacement bar cannot manufacture another plugin's live service handle). Service-backed third-party widgets therefore retain full companion-service integration only under the trusted built-in `omarchy.bar` ([`docs/omarchy-shell.md`](https://github.com/omacom/omarchy/blob/quattro/docs/omarchy-shell.md)). If Outpost Drive uses `kinds: ["service", "bar-widget"]`, `Panel.qml` should degrade gracefully (e.g., fall back to direct CLI calls or a local service instance) if the host service handle is absent.

#### Discovery Paths, Hot Reload & Arch / AUR Packaging Implications

Inspecting [`shell/services/scan-plugins`](https://github.com/omacom/omarchy/blob/quattro/shell/services/scan-plugins) and [`shell/services/PluginRegistry.qml`](https://github.com/omacom/omarchy/blob/quattro/shell/services/PluginRegistry.qml) reveals a critical packaging constraint:

| Plugin system | System package path | User path | Live reload |
| --- | --- | --- | --- |
| **`omarchy-shell`** (bar widget, service, popups) | `$OMARCHY_PATH/shell/plugins/` (**first-party only**, package-owned by Omarchy) | `~/.config/omarchy/plugins/<plugin-id>/` (**only** third-party scan path) | Yes — `inotifywait -m -r` on `~/.config/omarchy/plugins` (ignores `.git` and `__pycache__`) |
| **Folio** (file manager sidebar, context menu, details column) | `/usr/share/folio/plugins/<id>/` (root-owned, writable by nobody else) | `~/.local/share/folio/plugins/<id>/` (user-owned, overrides packaged copy of same id) | On Folio start and on `F5` |

**Concrete implications for Outpost Drive's Arch / AUR packaging (#1269) and Omarchy install UX (#1266):**

1. **No `/usr/share/omarchy/plugins/` drop-in directory exists in Omarchy 4.6.1.** An Arch / AUR package for `outpost-drive` **cannot** drop an `omarchy-shell` plugin into `/usr/share/` and have `omarchy-shell` discover it automatically. (Never write into `/usr/share/omarchy/shell/plugins/`, which is owned by the Omarchy package and overwritten on `omarchy update`.)
2. **Folio plugins *are* system-package friendly:** An Arch / AUR package for `outpost-drive` *can* install `/usr/share/folio/plugins/outpost-drive/` directly (root-owned, `0755`/`0644`, executable scripts `0755`), and Folio loads it automatically whenever `requires` (e.g., `["outpost-drive"]`) is on `PATH` ([`omacom/folio/docs/plugins.md`](https://github.com/omacom/folio/blob/main/docs/plugins.md)).
3. **Standard distribution for the `omarchy-shell` plugin is a public Git repository + the Omarchy Plugin Marketplace:**
   - **Install:** `omarchy plugin add https://github.com/tumbleweedlabs/omarchy-outpost-drive-plugin.git --enable` (or `--section right --yes` for scripted/non-interactive installs; local checkout paths also work for development). `omarchy-plugin-add` checks the URL via `omarchy-git-url-check`, warns about unsandboxed code, clones to `~/.config/omarchy/plugins/<id>/`, runs `omarchy-plugin-validate`, calls `omarchy-shell shell rescanPlugins`, and runs `omarchy-plugin-enable` ([`bin/omarchy-plugin-add`](https://github.com/omacom/omarchy/blob/quattro/bin/omarchy-plugin-add)).
   - **Registration:** Enabled state lives solely in `~/.config/omarchy/shell.json` (`bar.layout.<section>` for bar widgets, `plugins[]` for non-widget kinds). Third-party enabled ⇔ present in `shell.json` ([`docs/omarchy-shell.md`](https://github.com/omacom/omarchy/blob/quattro/docs/omarchy-shell.md)).
   - **Update:** `omarchy plugin update [<id>] [--yes]` fetches `origin HEAD`, shows a diff, runs `git merge --ff-only`, re-runs `omarchy-plugin-validate` (rolling back on failure), and calls `omarchy-shell shell reloadPlugins`. It works **only** on git checkouts (`~/.config/omarchy/plugins/<id>/.git`) ([`bin/omarchy-plugin-update`](https://github.com/omacom/omarchy/blob/quattro/bin/omarchy-plugin-update)).
   - **Remove:** `omarchy plugin remove <id>` disables the plugin, then deletes a git checkout, unlinks a symlink, or moves a hand-made folder to a timestamped backup ([`manual/46-shell-plugins.md`](https://github.com/omacom/omarchy/blob/quattro/manual/46-shell-plugins.md)).
   - **In-desktop UI:** Users can also browse, add, enable, disable, and remove plugins under **Omarchy menu (`Super + Space`) → Setup › Plugins** ([`bin/omarchy-menu-plugin`](https://github.com/omacom/omarchy/blob/quattro/bin/omarchy-menu-plugin)).
   - **Note on monorepo vs dedicated repo:** The Omarchy Plugin Marketplace requires a public GitHub repository with **one `manifest.json` at the repository root** ([`SUBMISSION.md`](https://github.com/omacom/omarchy-plugin-marketplace/blob/main/SUBMISSION.md)). Because `tumbleweedlabs/outpost` is a monorepo, publishing to `plugins.omarchy.org` requires either mirroring the plugin directory to a dedicated public GitHub repo (e.g., `tumbleweedlabs/omarchy-outpost-drive-plugin`) or shipping the plugin files in the AUR package under `/usr/share/outpost-drive/omarchy-plugin/` with an explicit user command (e.g., `outpost-drive omarchy install`) that copies or symlinks it into `~/.config/omarchy/plugins/<id>/` and calls `omarchy-shell shell rescanPlugins` + `omarchy plugin enable` (note: a packaged symlink/copy would update with the AUR package instead of `omarchy plugin update`, whereas a dedicated marketplace repo integrates natively with `plugins.omarchy.org` and `omarchy plugin add/update`).

#### Omarchy Plugin Marketplace & Automated Security Baseline

The official catalog at [plugins.omarchy.org](https://plugins.omarchy.org) is backed by [`omacom/omarchy-plugin-marketplace`](https://github.com/omacom/omarchy-plugin-marketplace) ([`SUBMISSION.md`](https://github.com/omacom/omarchy-plugin-marketplace/blob/main/SUBMISSION.md), [`SECURITY.md`](https://github.com/omacom/omarchy-plugin-marketplace/blob/main/SECURITY.md), [`VERIFICATION.md`](https://github.com/omacom/omarchy-plugin-marketplace/blob/main/VERIFICATION.md)):

- **Listing requirements:** Public GitHub repo root URL, root `manifest.json`, root `README.md` with install/remove instructions and external dependencies, root `LICENSE`, globally unique non-`omarchy.*` ID, and a root preview image (`preview.png`, `.jpg`, `.webp`, `.avif`, or `.gif` — up to 50 MB / 40 MP per frame). Allowed categories include `Productivity`, `System`, `Widgets`, `Desktop`, `Developer Tools`, `Appearance`, `Hardware`, `Kids`, `Other`; tags include `bar`, `quickshell`, `system`, `hyprland`, etc.
- **Automated Security Baseline (exact-SHA static scan, no code execution):**
  - **Findings that block or require fixes:** `curl-pipe-shell`, `cargo-git-unpinned`, `remote-git-execution-unpinned`, `sudoers-dangerous-passwordless-command`, `privileged-process-control-from-shared-temp` (`/tmp` PID files passed to `sudo`/`pkexec`).
  - **Review capabilities (trigger `review-required` instead of automatic `passed`):** `installer`, `package-manager`, `privilege` (non-negated `sudo`/`pkexec`), `remote-build`, `bundled-executable-binary` (ELF/PE/Mach-O inside the repo), `service-management` (unit files or `systemctl`/`systemd-run` references), `sudoers-modification`.
  - **Design takeaway for Outpost Drive:** Keep the Omarchy shell plugin **pure QML + JS + SVG + i18n JSON**, calling the externally installed `outpost-drive` CLI (installed separately via AUR / package manager, exactly like [`basecamp/omarchy-basecamp-plugin`](https://github.com/basecamp/omarchy-basecamp-plugin) depends on `basecamp-cli`). Do **not** bundle compiled binaries, installer scripts, or `systemctl` calls inside the plugin repo — that gives a clean `passed` automated baseline result for automatic `Snapshot verified` status after maintainer approval.
  - **Update workflow & installation boundary:** Every upstream commit after approval flips the marketplace badge to `Update unverified` until a maintainer promotes the new 40-char commit SHA via the marketplace's `verify-plugin.yml` issue form. Note also that `omarchy plugin add` and `omarchy plugin update` currently clone/pull mutable upstream HEAD rather than pinning an exact SHA ([`VERIFICATION.md`](https://github.com/omacom/omarchy-plugin-marketplace/blob/main/VERIFICATION.md#installation-boundary)).

#### First-Party & Partner Reference Blueprints

| Reference plugin | Repo / path | Pattern worth copying for Outpost Drive |
| --- | --- | --- |
| **`omarchy.dropbox`** | [`shell/plugins/panels/dropbox/`](https://github.com/omacom/omarchy/tree/quattro/shell/plugins/panels/dropbox) | First-party cloud-drive `bar-widget` (`category: "Files"`, `defaultSection: "right"`): `Panel.qml` (`qs.Ui` `Panel`) + `Service.qml` + pure `Model.js` + `DropboxIcon.qml` + CLI helper. Shows optimistic pause/resume state, sync progress, quota, recent files, and full keyboard cursor navigation. |
| **`37signals.basecamp`** | [`basecamp/omarchy-basecamp-plugin`](https://github.com/basecamp/omarchy-basecamp-plugin) | Partner third-party multi-kind plugin (`kinds: ["service", "bar-widget"]`): shared `Service.qml` across all monitors, independent per-monitor `Panel.qml`, delegates all auth & API work to an external CLI (`basecamp-cli`) without touching tokens, includes `./tests/run` and `./demo/run` (fictional demo fixture!). |
| **`port-forward`** | [`omacom/omarchy-port-forward-plugin`](https://github.com/omacom/omarchy-port-forward-plugin) | Official Omacom bar widget with status glyphs (`○` off, `◐` connecting, `◉` attention/urgent, `●` active, `✕` error), inline edit/delete forms, and keyboard shortcuts inside a bar panel. |
| **Folio `dropbox`** | [`omacom/folio/plugins/dropbox/`](https://github.com/omacom/folio/tree/main/plugins/dropbox) | Official Folio cloud-drive plugin (`"folio": 1`): `poll` marks the folder in sidebar with custom SVG icon (`24x24`, `stroke-width="1.6"`, auto-tinted to theme) and toggles available actions + a `"state"` field that invalidates Folio's file-details cache when sync finishes; `actions` adds a `Share` menu item (`copy` + `notice`); `details` prints `[["Dropbox", status]]` rows in the Columns details pane. |

---

## 2. UI & OS Touchpoints

### 2.1 Bar Status Indicator, Tooltips & Multi-Monitor State (`omarchy.bar`)

- **Component contract:** Use `Panel` (from [`shell/Ui/Panel.qml`](https://github.com/omacom/omarchy/blob/quattro/shell/Ui/Panel.qml)) or `BarWidget` + `BarIconButton` / `WidgetButton` (from `qs.Ui`). Using `BarIconButton` or `WidgetButton` is **required** to honor the bar's shared optical icon sizing contract (`Style.bar.iconSize`, default `12` logical px in a `16` px canvas, scaled with font size unless `scale-with-font = false`) and to support all four bar edges (`top`, `bottom`, `left`, `right`) ([`shell/plugins/bar/README.md`](https://github.com/omacom/omarchy/blob/quattro/shell/plugins/bar/README.md#icon-geometry)).
- **Status visual mapping:**
  - Normal/idle: `bar.foreground` (`barForeground`).
  - Paused / offline / disconnected: dimmed foreground (`Qt.darker(barForeground, 1.55)` — exact pattern in `omarchy.dropbox/Panel.qml`).
  - Syncing / **Pending Changes**: subtle animated or distinct glyph / optional compact label (`labelText` on `BarIconButton`; auto-hidden on vertical bars, `bar.vertical`).
  - Conflict / error badge: `bar.urgent` (or `active: true` on `WidgetButton`, which draws in the theme's urgent color).
- **Shared tooltips:** `WidgetButton` and `BarIconButton` automatically drive `bar.showTooltip(target, text)` / `bar.hideTooltip(target)` using the shell's theme-following tooltip surface (`Commons.Color.tooltip.*`).
- **One shared daemon/IPC bridge across monitors:** Declare `"kinds": ["service", "bar-widget"]` (like `37signals.basecamp`) so `Service.qml` maintains one connection/polling or streaming subscription to `outpost-drive` (for example, `outpost-drive status --watch --json` or Unix socket events) and shares sync state, conflicts, offline list, and **Share Link** list across every monitor's bar instance, while each monitor's `Panel.qml` opens/closes independently.
- **Built-in IPC target:** Extending `qs.Ui.Panel` with `ipcTarget: "<plugin-id>"` automatically registers `open`, `close`, `show`, `hide`, and `toggle` via `ShellIpc` — callable from Hyprland keybindings, Omarchy menu entries, or notification buttons via `omarchy-shell <plugin-id> toggle` (or custom `ShellIpc` methods to jump straight to a tab such as Conflicts, Offline Manager, or Share Links).
- **Why not inline `"type": "command"` (Waybar-style JSON)?** `omarchy.bar` supports inline `shell.json` entries like `{ "id": "outpost", "type": "command", "exec": "...", "interval": 5 }` accepting `{"text", "tooltip", "class"}`, but they cannot host interactive popups, panels, keyboard navigation, or shared services. They are strictly a fallback for minimalist users who customize `shell.json` by hand.

### 2.2 Omarchy Menu Integration (`omarchy.menu`)

Inspecting [`docs/menu.md`](https://github.com/omacom/omarchy/blob/quattro/docs/menu.md) and [`shell/plugins/menu/Menu.qml`](https://github.com/omacom/omarchy/blob/quattro/shell/plugins/menu/Menu.qml) establishes these exact mechanics and constraints:

- **Only two JSON with comments (JSONC) files are loaded (watched live via `FileView`):**
  1. `$OMARCHY_PATH/default/omarchy/omarchy-menu.jsonc` (package-owned, read-only)
  2. `~/.config/omarchy/extensions/omarchy-menu.jsonc` (single user-owned override/extension file)
- **No `.d/` drop-in directory exists.** A third-party plugin or Arch package **cannot** drop a standalone menu fragment file into `~/.config/omarchy/extensions/omarchy-menu.d/`.
- **Parser caveats:** Only whole-line `//` comments are stripped; an inline trailing comment breaks parsing, and a parse error silently drops **all** user menu entries while keeping defaults working.
- **Schema capabilities:** Dotted object keys define the hierarchy (e.g., `"drive"` → `"drive.offline"`, `"drive.conflicts"`, `"drive.links"`). Entries support `icon`, `label`, `title`, `description`, `action` (run detached via `Quickshell.execDetached`), `target` (link to submenu), `when` / `checked` / `disabled` (batched bash guards), and `alt` / `ctrl` modifier stand-ins. Runtime `provider`s are hardcoded in `Menu.qml` (`apps`, `fonts`, `power-profiles`, `kernels`, `languages`); third-party extensions cannot declare custom providers.
- **Zero-touch app discoverability:** The built-in `apps` provider automatically indexes standard `.desktop` files into the unified `Super + Space` menu (searchable by `Name` and `Keywords`, without capturing built-in menu routes).
- **Policy constraint:** The Omarchy Plugin Marketplace explicitly requires that a plugin **"does not overwrite user configuration without explicit consent"** ([`SUBMISSION.md`](https://github.com/omacom/omarchy-plugin-marketplace/blob/main/SUBMISSION.md)). Therefore, our plugin should **never** auto-edit `~/.config/omarchy/extensions/omarchy-menu.jsonc` on install. Instead:
  - Expose summonable IPC routes on the plugin (e.g., `omarchy-shell com.tumbleweedlabs.outpost-drive openConflicts`),
  - Offer an opt-in snippet or explicit user command (e.g., `outpost-drive omarchy install-menu-entries`) that safely merges entries with user confirmation, and
  - Optionally ship `.desktop` action entries for key views so `Super + Space` search finds **Outpost Drive** immediately even without editing `omarchy-menu.jsonc`.

### 2.3 Theme-Following Popups, Dialogs, Pickers & Notifications

Omarchy 4.6+ provides **four** native, theme-following UI mechanisms — covering every surface #1266 needs:

#### A. In-Shell QML Panels & Dialogs (`qs.Ui` + `qs.Commons`) — Primary Surface

Available directly inside `omarchy-shell` plugins ([`shell/Ui/`](https://github.com/omacom/omarchy/tree/quattro/shell/Ui), [`shell/Commons/`](https://github.com/omacom/omarchy/tree/quattro/shell/Commons), [`docs/omarchy-shell.md`](https://github.com/omacom/omarchy/blob/quattro/docs/omarchy-shell.md)):

- **Container primitives:** `KeyboardPanel` (bar-anchored, keyboard-driven panel that grows from its bar icon, morphs smoothly into neighboring panels, and auto-resizes to late content — used by `omarchy.dropbox`, `37signals.basecamp`, `omarchy.network`, `omarchy.tailscale`), `PopupCard` (simpler click-to-open card), `OverlayWindow` (fullscreen scrim/overlay), `ConfirmDialog` (confirmation prompt), `BorderSurface` / `BorderOverlay` (honors shell theme gradient & per-side borders).
- **Control primitives:** `Button`, `ButtonGroup`, `HeroButton`, `PanelActionButton`, `Toggle`, `ToggleSwitch`, `Dropdown`, `SearchableDropdown`, `MultiSelect`, `TextField`, `FilterInput`, `NumberField`, `PanelSlider`, `PanelSectionHeader`, `PanelSeparator`, `PopupMenuRow`, `PanelToolTip`, `WheelScroll`.
- **Mandatory Qt 6.12 palette import rule:** Because Qt 6.12 introduces its own `Color` type, all plugin QML **must** import `qs.Commons` with an alias and read `Commons.Color.*`:
  ```qml
  import QtQuick
  import qs.Commons
  import qs.Commons as Commons
  import qs.Ui
  ```
  - Colors: `Commons.Color.foreground`, `background`, `accent`, `urgent`, and per-surface tokens (`Commons.Color.bar.*`, `Commons.Color.popups.*`, `Commons.Color.tooltip.*`, `Commons.Color.notifications.*`, `Commons.Color.menu.*`).
  - Layout & Typography: `Style.spacing.*` (`panelPadding`, `panelGap`, `rowGap`, `controlHeight`, `popupPadding`, etc.) and `Style.space(px)` (automatically honors `[spacing] scale` and `[font] base-size`), `Style.font.*` (`caption` through `displayLarge`, monospace family from fontconfig), `Style.cornerRadius`, `Style.gapsOut` (aligns popouts with Hyprland `general:gaps_out`).
  - Motion: Always wrap animation durations in `Style.duration(ms)` (returns `0` when `omarchy toggle animations` disables animations) and ease with `Style.easeOut` or `Easing.OutCubic` (under 300 ms, ~180 ms in / 120 ms out, scale 0.95–0.97 → 1, never from 0) ([`default/agents/skills/omarchy-make-plugin/SKILL.md`](https://github.com/omacom/omarchy/blob/quattro/default/agents/skills/omarchy-make-plugin/SKILL.md)).
  - Internationalization (i18n): Ship `i18n/<lang>.json` (CLDR — Common Locale Data Repository — plural objects) and read via `Commons.Translations`, `Commons.I18n.formatNumber`, `Qt.locale(Commons.I18n.formatLocale)`, and `Commons.I18n.rightToLeft` / `Util.readingKey(event)` so plugins follow `Setup > Region > Language` live across all 50 languages without a restart.
- **Mandatory QML UI Safety rules** ([`omarchy-make-plugin/SKILL.md`](https://github.com/omacom/omarchy/blob/quattro/default/agents/skills/omarchy-make-plugin/SKILL.md#plugin-ui-safety)):
  - Always set `textFormat: Text.PlainText` on every `Text` element displaying dynamic text (filenames, device names, **Share Link** labels, error messages). QML defaults to `Text.AutoText`, which interprets HTML-like filenames such as `<img src="https://...">` as rich text and can trigger network fetches.
  - Neutralize markup before passing dynamic text to Omarchy-owned sinks (shared tooltips, notifications) whose internal `textFormat` the plugin cannot control, and add regression tests for markup-shaped filenames.
  - Never interpolate untrusted filenames or paths into shell strings; pass discrete argv arrays to `Process { command: ["outpost-drive", ...] }` or use `Util.shellQuote(...)`.

#### B. System dmenu Pickers & Text Prompts (`omarchy-menu-select` / `omarchy-menu-input`)

For quick scripted/CLI prompts without custom UI, `omarchy.menu` doubles as the system's theme-following picker ([`docs/menu.md`](https://github.com/omacom/omarchy/blob/quattro/docs/menu.md#select-and-input-modes)):

- `omarchy-menu-select "<title>"`: Reads newline-separated `label`, `glyph\tlabel`, or `glyph\tlabel\tsubtext` rows on stdin, supports `-- --multiple` with `--selected <value>` and `--on-change <json-argv>`, and returns the chosen `label\tsubtext` (exit `1` on cancel).
- `omarchy-menu-input`: Single-line theme-following text prompt (useful for naming/setting expiry or password on a **Share Link** from a lightweight action if needed).

#### C. Rich Theme-Following Notifications (`omarchy-notification-send`)

`omarchy.notifications` owns `org.freedesktop.Notifications` over D-Bus (Desktop Bus) and draws theme-following stacked cards (`Commons.Color.notifications.*`, Hyprland `decoration:rounding`) ([`docs/notifications.md`](https://github.com/omacom/omarchy/blob/quattro/docs/notifications.md)):

- Prefer `bin/omarchy-notification-send` over raw `notify-send` (or emit the same typed D-Bus hints directly from `outpost-drive` over `org.freedesktop.Notifications.Notify`).
- Supports `-g`/`--glyph`, `-i`/`--icon`, `--app-name`, `-u low|normal|critical`, `--transient`, and safe argv-based click/button hints:
  - `--exec <program> [args...]` (`omarchy-exec-argv` hint)
  - `--action "<Label>" <program> [words...] --with <untrusted-args...>` (`omarchy-actions` hint, up to 3 buttons — e.g., **"Resolve Conflict"** summoning the plugin's conflict panel, **"Show in Folio"** opening the file's folder).
- Unlike libnotify actions, `omarchy-actions` / `omarchy-exec-argv` are executed directly by the shell and persisted across shell restarts, so oneshot CLI senders can exit immediately.
- On login / boot, wait for the notification daemon with `omarchy-notification-wait` before emitting startup alerts.

#### D. Standalone Theme-Following Windows Outside `omarchy-shell` (`omacom/omarchy-ui`)

If Outpost Drive needs a larger dedicated window (for example, the shared Offline Manager or a side-by-side Conflict Resolution view launched from the plugin or generic tray), Omarchy publishes a first-party cross-framework UI SDK: **[`omacom/omarchy-ui`](https://github.com/omacom/omarchy-ui)** ([`README.md`](https://github.com/omacom/omarchy-ui/blob/main/README.md), [`spec/following.md`](https://github.com/omacom/omarchy-ui/blob/main/spec/following.md)).

- Resolves the exact canonical token contract from `~/.local/state/omarchy/current/theme/{colors.toml,shell.toml}`, `~/.config/omarchy/shell.toml`, `~/.config/omarchy/language`, `~/.config/fontconfig/`, and Hyprland's `.socket2.sock` (`configreloaded>>`), with zero polling, 150 ms event coalescing, and a 280 ms `ease` color fade (instant under reduced motion).
- Ships official bindings for **Rust** (`crates/omarchy-theme` core resolver/watcher with zero UI dependency, `omarchy-rune`, `omarchy-gpui`, `omarchy-gtk` via `gtk/rust/omarchy-gtk`, `tauri-plugin-omarchy`), **Qt Quick** (`Omarchy.Ui`), **GTK 4 / libadwaita** (`libomarchy-gtk-1`), **KDE / Qt Widgets**, **Electron / Web** (`@omarchy/ui`), **Terminal** (`omarchy-ratatui`, `omarchy-ui/tui/bubbletea`, `omarchy-textual`), and **C FFI** (`libomarchy-theme` + `omarchy-theme --watch --state` CLI).
- This gives #1266 and #1267 a clean escape hatch if any workflow (such as multi-file conflict triage or large Offline Manager trees) outgrows a bar-anchored `KeyboardPanel`, while staying visually indistinguishable from native Omarchy apps.

### 2.4 Reliable Runtime Detection & Generic Tray Suppression

#### Why `omarchy.tray` Will Not Hide Outpost Drive's Generic Tray Automatically

In [`shell/plugins/bar/widgets/TrayModel.js`](https://github.com/omacom/omarchy/blob/quattro/shell/plugins/bar/widgets/TrayModel.js), `omarchy.tray` avoids duplicate icons using a hardcoded table:

```js
var widgetsForTrayItems = [
  { widget: "omarchy.dropbox", item: "dropbox" },
  { widget: "superwhisper.panel", item: "superwhisper" }
]
```

When `ownedByOmarchy(item, layout)` matches an entry in that table and the widget is present in `bar.layout`, `omarchy.tray` hides the app's StatusNotifierItem (SNI). **There is no manifest key or runtime API for a third-party plugin to register an SNI item for suppression.** Without an upstream PR to `omacom/omarchy`, running both the Outpost Drive Omarchy plugin and the generic Outpost Drive SNI tray will display two icons on the bar unless `outpost-drive` suppresses its own generic tray.

#### Recommended Multi-Signal Runtime Detection Contract

To guarantee **zero duplicate tray icons** when the Omarchy plugin is active while **always falling back** to the generic tray when the plugin is absent, disabled, or `omarchy-shell` is not running (e.g., another desktop environment, or Omarchy's minimal Tiny/Monk mode which uses `omarchy-tiny-status` instead of `omarchy-shell`), `outpost-drive` should evaluate three conditions together (with a clean manual override such as `--tray=auto|always|never` or config/env `OUTPOST_DRIVE_TRAY`):

1. **Is `omarchy-shell` live in the current session?**
   - Resolve `OMARCHY_PATH` from the environment (falling back to `/etc/omarchy.conf` or `/usr/share/omarchy` if present).
   - Check the live shell IPC socket directly (matching [`bin/omarchy-shell`](https://github.com/omacom/omarchy/blob/quattro/bin/omarchy-shell)):
     `${XDG_RUNTIME_DIR}/omarchy-shell-<md5("$OMARCHY_PATH/shell\n$WAYLAND_DISPLAY")[:16]>.sock`,
     or run `omarchy-shell shell ping` (exits `0` only when `omarchy-shell` is running and ready).
   - *Note:* Do **not** rely solely on `$OMARCHY_PATH` or `/etc/omarchy.conf` existing on disk — a User on an Omarchy machine could log into Tiny mode or another Wayland compositor where `omarchy-shell` is not running.
2. **Is the Outpost Drive Omarchy shell plugin installed *and* enabled on the bar?**
   - **Authoritative live check:** Run `omarchy-shell shell listPlugins` (JSON array from [`shell/shell.qml:2231`](https://github.com/omacom/omarchy/blob/quattro/shell/shell.qml#L2231)). Each entry has `{ id, name, kinds, enabled, active, canDisable, firstParty, clonedFrom }`. For a `bar-widget`, `enabled` is computed specifically via `shell.pluginRegistry.inBar(id)` — meaning `true` **only** when the widget is actively placed in `bar.layout` (not merely installed in `~/.config/omarchy/plugins/`).
   - **Zero-polling live watch:** Watch `~/.config/omarchy/shell.json` (and `~/.config/omarchy/plugins/<plugin-id>/manifest.json`) with inotify. Whenever `shell.json` changes (e.g., the User runs `omarchy plugin disable` or drags the widget off/on), re-check `bar.layout.{left,centerBegin,center,centerEnd,tray,right}` + `omarchy-shell shell ping` and dynamically unregister or re-register the generic SNI tray without restarting `outpost-drive`.
3. **Optional live IPC lease from the plugin (strongest liveness guarantee):**
   - Because the Omarchy plugin's `Service.qml` talks directly to the `outpost-drive` daemon over local IPC, the plugin can register an active `native_shell_ui` client session/lease while mounted in `omarchy-shell` (and drop it on `Component.onDestruction`).
   - Combining **active plugin IPC lease OR (`omarchy-shell` live AND plugin `enabled: true` in `listPlugins`)** ensures:
     - Zero startup race (daemon knows immediately at boot before `Service.qml` connects, via `listPlugins` / `shell.json`),
     - Instant recovery if the plugin crashes or fails to load (no lease + recheck brings the generic tray back or surfaces an explicit state),
     - Instant toggle when the User enables/disables the plugin in `Setup › Plugins`, and
     - Predictable escape hatch via `--tray=always` / `--tray=never` (or `OUTPOST_DRIVE_TRAY=always|never`).

---

## 3. Official Omarchy Agent Skills: Inventory & Workflow Assessment

### 3.1 Where Official Omarchy Agent Skills Live

`omacom/omarchy` ships **two separate sets** of official agent skills (do not confuse them with third-party community skill repos):

1. **Shipped End-User & Builder Skills ([`default/agents/skills/`](https://github.com/omacom/omarchy/tree/quattro/default/agents/skills), 10 skills):**
   Installed with Omarchy and symlinked automatically by [`bin/omarchy-agent-skills-link`](https://github.com/omacom/omarchy/blob/quattro/bin/omarchy-agent-skills-link) into `~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`, `~/.pi/agent/skills`, `~/.gemini/config/skills`, and `~/.hermes/skills` (preserving any user-owned skill of the same name).
2. **Repo-Internal Omarchy Maintainer Skills ([`agents/skills/`](https://github.com/omacom/omarchy/tree/quattro/agents/skills), 12 Markdown guides):**
   Internal engineering guides for modifying `omacom/omarchy` itself.

#### Inventory of Shipped Skills (`default/agents/skills/`)

| Skill | What it covers | Relevance to Outpost Drive Wave 1 |
| --- | --- | --- |
| **`omarchy-make-plugin`** | Writing `omarchy-shell` QML plugins: `manifest.json`, `BarWidget`/`WidgetButton`/`PopupCard`/`KeyboardPanel`, Qt 6.12 `Commons.Color` rule, Nerd Font glyph lookup, `omarchy plugin validate`, `omarchy agent look plugin <dir> [--set k=v]`, **Plugin UI Safety** (`Text.PlainText`, markup neutralization, no shell interpolation), **Plugin Motion** (`Style.duration`, `Style.easeOut`), and **Translations** (`Commons.Translations`, 50 languages, CLDR plurals, RTL). | **High — directly applicable** to building and verifying the Outpost Drive Omarchy shell plugin. |
| **`omarchy-make-app`** (`SKILL.md`, `patterns.md`, `templates.md`, `scaffold/`) | Building standalone C++/Qt Quick Omarchy apps (cites Folio, Plain, Omawrite, etc.), Qt Quick pitfalls (`LayoutMirroring` on Popups, `QIcon`, `moc` raw-string traps), offscreen UI tests, and `omarchy-pkgs` packaging. | **Medium (reference only)** — helpful Qt Quick/QML pitfall checklist if we write non-trivial QML or a standalone Qt window, but **does not** cover writing Folio plugins. |
| **`omarchy`** (`SKILL.md` + `shell.md`, `theming.md`, `hooks.md`, `apps.md`, `system.md`, `hyprland.md`, `capture.md`) | End-user desktop customization on an installed Omarchy machine (`shell.json`, `omarchy bar`, themes, `hooks/*.d/`, Hyprland, system commands). Explicitly scoped *"for end-user customization on installed systems"*. | **Low / Reference only** — useful as lookup docs for `omarchy bar` / `hooks/*.d/`, but risky to load globally into an app codebase because its triggers fire on general desktop/config keywords. |
| **`omarchy-computer`** | Operating GUI apps on a live Omarchy desktop via `omarchy agent computer` (screenshots, window tree, clicks, typing). | **Test-host only** — useful on an actual Omarchy Linux test machine for visual/interactive verification of the plugin and Folio. |
| **`omarchy-browser`** | Driving a hidden agent Chromium instance via `omarchy agent browser`. | **Not relevant** (Outpost already has Playwright E2E and browser tooling). |
| **`omarchy-contribute`** | Filing issues and opening upstream PRs against `omacom/omarchy`. | **Situational** — useful only if we open an upstream PR (e.g., adding `outpost-drive` to `TrayModel.js` or `omarchy-pkgs`). |
| **`omarchy-make-theme`**, **`omarchy-make-game`**, **`omarchy-phone`**, **`omarchy-diagnose-crash`** | Creating Omarchy themes, three.js browser games, Android phone control, and `coredumpctl` crash diagnosis. | **Not relevant** to Outpost Drive Wave 1 (aside from `omarchy-diagnose-crash` if debugging a native crash on Linux). |

#### Inventory of Repo-Internal Skills (`agents/skills/`)

The 12 internal guides are `shell-dev.md`, `motion.md`, `visual-verification.md`, `command-metadata.md`, `icon-font.md`, `acceptance-tests.md`, `install-scripts.md`, `migrations.md`, `mise-tools.md`, `audio-tuning.md`, `snapdragon-power-tuning.md`, and `oligarchy-tests.md`. Most are Omarchy-distro internals; **`motion.md`**, **`shell-dev.md`**, and **`visual-verification.md`** add useful deeper context for QML shell work, though `omarchy-make-plugin` already summarizes the plugin-facing rules.

#### Third-Party Community Skills (Unofficial)

Community repositories such as `tcballard/build-omarchy-plugins`, `robzolkos/omarchy-skill`, and `wbso-ai/omarchy-plugin-security-skill` exist on GitHub. They are **not** official Omacom skills and can drift behind Omarchy 4.6+ changes (such as the Qt 6.12 `Commons.Color` requirement or V3 marketplace security baseline). Prefer primary official sources over third-party wrappers.

### 3.2 Notable Gap: Folio Integration Has No Official Agent Skill

Neither `omacom/omarchy` nor `omacom/folio` ships an agent skill for writing Folio plugins (`omacom/folio` has no `AGENTS.md`, `CLAUDE.md`, or `skills/` directory). The authoritative primary sources for Folio integration are:

- [`omacom/folio/docs/plugins.md`](https://github.com/omacom/folio/blob/main/docs/plugins.md) (complete `"folio": 1` manifest, `poll`, `section`, `view`, `actions`, `details`, SVG icon rules, `i18n`, timeouts, and security/ownership checks)
- [`omacom/folio/plugins/dropbox/`](https://github.com/omacom/folio/tree/main/plugins/dropbox) (the canonical cloud-drive Folio plugin implementation)

Separately, for standalone theme-following windows, [`omacom/omarchy-ui/AGENTS.md`](https://github.com/omacom/omarchy-ui/blob/main/AGENTS.md) is the authoritative agent guide.

### 3.3 Concrete Workflow Recommendation for Outpost Wave 1

1. **Do not dump all 10 Omarchy skills globally into Outpost's repo or global harness.** Most are end-user Omarchy administration skills whose trigger phrases would add noise across unrelated Go, web, and mobile Outpost tasks.
2. **Adopt `omarchy-make-plugin` directly (scoped to Omarchy plugin work):**
   - On Omarchy Linux dev/test machines, `omarchy-agent-skills-link` already symlinks the version-matched `omarchy-make-plugin` skill automatically into `~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`, and `~/.gemini/config/skills`.
   - For cross-platform dev machines (such as macOS) and reproducible AI sessions inside `tumbleweedlabs/outpost`, capture a concise **Outpost-owned directory guide / local skill** colocated with our Omarchy + Folio plugin source (not global) that distills:
     - Upstream `omarchy-make-plugin` rules (Qt 6.12 `Commons.Color`, `qs.Ui` primitives, `Text.PlainText` safety, `Style.duration(ms)` motion, `Commons.Translations` i18n, and `omarchy plugin validate` + `omarchy agent look plugin --set ...` verification),
     - Marketplace security baseline guardrails from `omacom/omarchy-plugin-marketplace/SECURITY.md` (pure QML/JS, no bundled binaries/installers/sudoers/`systemctl` calls),
     - Folio `"folio": 1` plugin rules from `omacom/folio/docs/plugins.md` (strict permissions, 2 s details budget, 10 s poll budget, `"state"` cache invalidation trick from `plugins/dropbox`, `24x24` `1.6` stroke SVG icon), and
     - Outpost Drive's `GLOSSARY.md` vocabulary (**Outpost Drive**, **Available Offline**, **Free Up Space**, **Pending Changes**, **Share Link**, **Instance**, **Workspace**, **User**) and CLI/IPC contract.
3. **Adopt `omarchy agent look plugin` and `omarchy plugin validate` as required Linux verification steps:**
   - `omarchy plugin validate <dir>` enforces the exact `PluginRegistry.qml` schema locally.
   - `omarchy agent look plugin <dir> --set <prop>=<val> --out <png>` renders the bar widget against the live theme in an isolated bar strip without mutating the running desktop bar, prints every QML error/warning, and lets both humans and agents visually verify idle, syncing, offline, and conflict/error states ([`bin/omarchy-agent-look-plugin`](https://github.com/omacom/omarchy/blob/quattro/bin/omarchy-agent-look-plugin)).
   - Mirror `basecamp/omarchy-basecamp-plugin`'s `./tests/run` (Node unit tests for pure `Model.js` + QML service tests) and `./demo/run` (fictional **Showcase Workspace**-style demo data) so model logic and markup-safety regressions run fast in CI without needing a live Wayland compositor.

---

## 4. Open Questions & Uncertainties (For #1266 and #1269)

- **Dedicated Git repo vs AUR-installed plugin folder:** Because `omarchy-shell` only scans `~/.config/omarchy/plugins/<id>/` and `plugins.omarchy.org` requires a root `manifest.json` in a dedicated public GitHub repo, #1266 / #1269 should decide whether to mirror the Omarchy plugin to a dedicated public repo (enabling `plugins.omarchy.org` listing + `omarchy plugin add/update`) *and/or* ship a copy in the `outpost-drive` AUR package with an explicit `outpost-drive omarchy install` command.
- **Exact `TrayModel.js` behavior with third-party plugins:** Confirmed from source that `widgetsForTrayItems` is hardcoded in Omarchy 4.6.1 (`omarchy.dropbox`, `superwhisper.panel`). Whether Omacom would accept an upstream PR adding an extensible manifest field (e.g., `replacesTrayItems`) or an `outpost-drive` entry is untested; client-side suppression in `outpost-drive` avoids any upstream dependency.
- **Symlink handling for top-level plugin directories:** `omarchy-plugin-validate` explicitly rejects symlinks *inside* a plugin folder, while `omarchy-plugin-catalog` uses `find -L "$user_dir"` and `omarchy-plugin-remove` explicitly unlinks a symlinked plugin directory; `scan-plugins` uses Perl `-d $sub` and `-f "$sub/manifest.json"` (which follow symlinks on the top-level plugin folder itself, unlike `collect_firstparty` which explicitly skips `-l`). If #1269 ever considers symlinking `/usr/share/outpost-drive/omarchy-plugin` → `~/.config/omarchy/plugins/<id>`, test live on Omarchy 4.6.1 — especially `inotifywait` hot-reload and `omarchy plugin validate` behavior against a symlinked root.
- **Standalone window toolkit for heavy flows:** `KeyboardPanel` in `omarchy-shell` handles drop-down panels (status, recent/offline list, **Share Link** creation/copy/revoke, quick conflict choice) natively. Whether side-by-side conflict diffing or large **Available Offline** folder trees stay inside `KeyboardPanel` / `OverlayWindow` or launch an `omarchy-ui`-themed standalone window (e.g., via `crates/omarchy-theme` or `omarchy-gtk` / `tauri-plugin-omarchy`) is an explicit UX decision for #1266 and #1267.

---

## 5. Primary Sources

- **Omarchy core (`omacom/omarchy`, `quattro` branch, `v4.6.1`):**
  - Shell & plugin architecture: [`docs/omarchy-shell.md`](https://github.com/omacom/omarchy/blob/quattro/docs/omarchy-shell.md)
  - User manual — Shell Plugins: [`manual/46-shell-plugins.md`](https://github.com/omacom/omarchy/blob/quattro/manual/46-shell-plugins.md)
  - User manual — The Top Bar: [`manual/09-the-top-bar.md`](https://github.com/omacom/omarchy/blob/quattro/manual/09-the-top-bar.md)
  - First-party plugin catalog & bar widget reference: [`shell/plugins/README.md`](https://github.com/omacom/omarchy/blob/quattro/shell/plugins/README.md), [`shell/plugins/bar/README.md`](https://github.com/omacom/omarchy/blob/quattro/shell/plugins/bar/README.md)
  - Plugin registry, scanner & shell IPC: [`shell/services/PluginRegistry.qml`](https://github.com/omacom/omarchy/blob/quattro/shell/services/PluginRegistry.qml), [`shell/services/scan-plugins`](https://github.com/omacom/omarchy/blob/quattro/shell/services/scan-plugins), [`shell/shell.qml`](https://github.com/omacom/omarchy/blob/quattro/shell/shell.qml#L2231), [`bin/omarchy-shell`](https://github.com/omacom/omarchy/blob/quattro/bin/omarchy-shell)
  - Plugin CLI commands: [`bin/omarchy-plugin-add`](https://github.com/omacom/omarchy/blob/quattro/bin/omarchy-plugin-add), [`bin/omarchy-plugin-validate`](https://github.com/omacom/omarchy/blob/quattro/bin/omarchy-plugin-validate), [`bin/omarchy-plugin-enable`](https://github.com/omacom/omarchy/blob/quattro/bin/omarchy-plugin-enable), [`bin/omarchy-plugin-list`](https://github.com/omacom/omarchy/blob/quattro/bin/omarchy-plugin-list), [`bin/omarchy-plugin-update`](https://github.com/omacom/omarchy/blob/quattro/bin/omarchy-plugin-update), [`bin/omarchy-plugin-catalog`](https://github.com/omacom/omarchy/blob/quattro/bin/omarchy-plugin-catalog), [`bin/omarchy-menu-plugin`](https://github.com/omacom/omarchy/blob/quattro/bin/omarchy-menu-plugin), [`bin/omarchy-agent-look-plugin`](https://github.com/omacom/omarchy/blob/quattro/bin/omarchy-agent-look-plugin)
  - Tray & SNI suppression logic: [`shell/plugins/bar/widgets/TrayModel.js`](https://github.com/omacom/omarchy/blob/quattro/shell/plugins/bar/widgets/TrayModel.js), [`shell/plugins/bar/widgets/Tray.qml`](https://github.com/omacom/omarchy/blob/quattro/shell/plugins/bar/widgets/Tray.qml)
  - First-party Dropbox panel blueprint: [`shell/plugins/panels/dropbox/`](https://github.com/omacom/omarchy/tree/quattro/shell/plugins/panels/dropbox)
  - UI component & Commons libraries: [`shell/Ui/`](https://github.com/omacom/omarchy/tree/quattro/shell/Ui), [`shell/Ui/Panel.qml`](https://github.com/omacom/omarchy/blob/quattro/shell/Ui/Panel.qml), [`shell/Commons/`](https://github.com/omacom/omarchy/tree/quattro/shell/Commons)
  - Menu, theming, notifications & file layout docs: [`docs/menu.md`](https://github.com/omacom/omarchy/blob/quattro/docs/menu.md), [`shell/plugins/menu/Menu.qml`](https://github.com/omacom/omarchy/blob/quattro/shell/plugins/menu/Menu.qml), [`config/omarchy/extensions/omarchy-menu.jsonc`](https://github.com/omacom/omarchy/blob/quattro/config/omarchy/extensions/omarchy-menu.jsonc), [`docs/theming.md`](https://github.com/omacom/omarchy/blob/quattro/docs/theming.md), [`docs/notifications.md`](https://github.com/omacom/omarchy/blob/quattro/docs/notifications.md), [`docs/file-layout.md`](https://github.com/omacom/omarchy/blob/quattro/docs/file-layout.md)
  - Official agent skills & linker: [`default/agents/skills/`](https://github.com/omacom/omarchy/tree/quattro/default/agents/skills), [`default/agents/skills/omarchy-make-plugin/SKILL.md`](https://github.com/omacom/omarchy/blob/quattro/default/agents/skills/omarchy-make-plugin/SKILL.md), [`default/agents/skills/omarchy-make-app/SKILL.md`](https://github.com/omacom/omarchy/blob/quattro/default/agents/skills/omarchy-make-app/SKILL.md), [`default/agents/skills/omarchy/SKILL.md`](https://github.com/omacom/omarchy/blob/quattro/default/agents/skills/omarchy/SKILL.md), [`agents/skills/`](https://github.com/omacom/omarchy/tree/quattro/agents/skills), [`bin/omarchy-agent-skills-link`](https://github.com/omacom/omarchy/blob/quattro/bin/omarchy-agent-skills-link)
  - Releases: [`v4.0.0`](https://github.com/omacom/omarchy/releases/tag/v4.0.0), [`v4.6.0`](https://github.com/omacom/omarchy/releases/tag/v4.6.0), [`v4.6.1`](https://github.com/omacom/omarchy/releases/tag/v4.6.1)
- **Omarchy Plugin Marketplace (`omacom/omarchy-plugin-marketplace`):**
  - [`SUBMISSION.md`](https://github.com/omacom/omarchy-plugin-marketplace/blob/main/SUBMISSION.md), [`SECURITY.md`](https://github.com/omacom/omarchy-plugin-marketplace/blob/main/SECURITY.md), [`VERIFICATION.md`](https://github.com/omacom/omarchy-plugin-marketplace/blob/main/VERIFICATION.md)
- **Omarchy UI SDK (`omacom/omarchy-ui`):**
  - [`README.md`](https://github.com/omacom/omarchy-ui/blob/main/README.md), [`AGENTS.md`](https://github.com/omacom/omarchy-ui/blob/main/AGENTS.md), [`spec/following.md`](https://github.com/omacom/omarchy-ui/blob/main/spec/following.md)
- **Folio file manager (`omacom/folio`):**
  - [`docs/plugins.md`](https://github.com/omacom/folio/blob/main/docs/plugins.md), [`plugins/dropbox/`](https://github.com/omacom/folio/tree/main/plugins/dropbox)
- **Partner & official example plugins:**
  - [`basecamp/omarchy-basecamp-plugin`](https://github.com/basecamp/omarchy-basecamp-plugin) (`manifest.json`, `README.md`, `Service.qml`, `Panel.qml`)
  - [`omacom/omarchy-port-forward-plugin`](https://github.com/omacom/omarchy-port-forward-plugin) (`manifest.json`, `README.md`)
