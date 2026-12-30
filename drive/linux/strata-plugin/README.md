# Outpost Drive plugin for Strata

This Luau plugin (`api_version = 3`, `kinds = ["annotations", "sidebar"]`) integrates Outpost Drive into [Strata](https://github.com/lgse/strata) without spawning subprocesses:

- **Dedicated `CLOUD` sidebar section** (`claim_mounted_shares = true`) that claims your mounted Outpost Drive FUSE folder out of Strata's **Devices** section (removing duplicate rows and accidental eject buttons), shows live sync/conflict badges only when active, and hides automatically when unmounted.
- **Per-item sync badges** for **Online only**, **Downloading**, **Uploading**, **Available offline**, **Pending sync**, **Sync error**, and **Sync conflict** (synced cached files stay clean without clutter badges).
- **Dimmed rows** for **Online only** items so you can tell at a glance what is not stored locally.
- **Sortable Sync Status column** in List view, shown automatically inside Outpost Drive folders and hidden everywhere else.
- **Header bar status pills** when syncing, paused, offline, locked, or when **Sync Conflicts** need attention.

## How it works

- **Annotations:** reads the hidden, read-only `.outpost-drive-status.json` file exposed by `outpost-drive-fuse` directly inside each mounted folder using `strata.fs.read_text`. Outside Outpost Drive mounts it stays completely inactive.
- **Sidebar:** when `outpost-drive` is running and this plugin is installed in `~/.config/strata/plugins/com.tumbleweedlabs.outpost-drive/`, the daemon writes `sidebar_locator.luau` once and updates `sidebar_state.json` atomically on mount, unmount, and sync status changes. For read-only or custom plugin installs, you can set **Drive mount path** in **Settings → Plugins → Outpost Drive**.

## Install

Copy the plugin directory into Strata's user plugins folder (use a regular copy rather than symlinks, because Strata ignores symlinked `locales/` files and `outpost-drive` refuses symlinked plugin directories):

```bash
# From a native package install (/usr/share/outpost-drive/strata/plugin)
mkdir -p ~/.config/strata/plugins/com.tumbleweedlabs.outpost-drive
cp -a /usr/share/outpost-drive/strata/plugin/. ~/.config/strata/plugins/com.tumbleweedlabs.outpost-drive/
```

Or from a source checkout:

```bash
mkdir -p ~/.config/strata/plugins/com.tumbleweedlabs.outpost-drive
cp -a drive/linux/strata-plugin/. ~/.config/strata/plugins/com.tumbleweedlabs.outpost-drive/
```

Then open **Settings → Plugins** in Strata and turn on **Outpost Drive**.

## Updating manual installs

If you previously copied an older version of this plugin into `~/.config/strata/plugins/com.tumbleweedlabs.outpost-drive/`, re-run whichever copy command you used under Install after upgrading Outpost Drive so `"error"` (**Sync error**) badges render properly — older plugin copies silently omit unknown item states.
