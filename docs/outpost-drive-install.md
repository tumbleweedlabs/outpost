# Install Outpost Drive

Outpost Drive mounts your Outpost Drive files and `Notes/` folder as a normal folder on your computer (`~/Outpost Drive` on Linux via FUSE3, or under **Locations → Outpost Drive** in Finder at `~/Library/CloudStorage/` on macOS 15+ via Apple File Provider). Files download on demand when you open them, folders you mark **Available Offline** stay synced locally, edits made offline queue as **Pending Changes**, and any **Sync Conflicts** keep your local file intact until you choose how to resolve them.

- [Linux (Arch/Omarchy, Debian/Ubuntu, Fedora, Strata, AppImage)](#split-packages-pick-only-what-matches-your-desktop)
- [macOS 15+ (Developer / Local Build)](#macos-15-developer--local-build)

## Split packages: pick only what matches your desktop

Outpost Drive splits its Linux packages so your desktop never pulls in toolkits it does not use:

| Package | What it includes | When to install it |
| --- | --- | --- |
| `outpost-drive` | `outpost-drive` CLI and FUSE3 daemon, `systemd --user` service, single `Outpost Drive` `.desktop` launcher, shared theme-aware icons and file emblems, Folio file-manager plugin (`/usr/share/folio/plugins/outpost-drive/`), Strata annotation plugin and Custom Actions (`/usr/share/outpost-drive/strata/`), and on Arch Linux a copy of the Omarchy plugin (`/usr/share/outpost-drive/omarchy-plugin/`). **Zero Qt, GTK, or WebKit dependencies.** | Required on every Linux install. |
| `outpost-drive-tray` | Optional Offline Manager window (`outpost-drive-ui`, built with WebKitGTK 4.1 / GTK3). Launches only when you click the tray icon or launcher and closes completely when dismissed. | Install on GNOME, KDE Plasma, Cinnamon, MATE, and other standard desktops. **Skip on Omarchy** (use the native Omarchy bar plugin instead) and **skip on headless servers**. |
| `outpost-drive-dolphin` | Native Qt6 / KDE Frameworks 6 sync emblems and right-click actions for KDE Dolphin. Built per distro and CPU architecture. | Install if you use KDE Dolphin. |
| `outpost-drive-nautilus` | Python sync emblems and right-click actions for GNOME Files (Nautilus 4.0 and Nautilus 49+ API 4.1). | Install if you use GNOME Files (Nautilus). |
| `outpost-drive-nemo` | Python sync emblems and right-click actions for Cinnamon Nemo. | Install if you use Nemo. |
| `outpost-drive-caja` | Python sync emblems and right-click actions for MATE Caja. | Install if you use Caja. |

Folio and Strata users do not need an extra file-manager package — the Folio plugin and Strata files are bundled directly inside `outpost-drive` with zero extra GUI dependencies.

---

## Arch Linux and Omarchy

Outpost Drive is published as a split AUR (Arch User Repository) package (`pkgbase=outpost-drive`).

### Omarchy 4.6+ (recommended setup)

Omarchy ships Folio as its file manager and `omarchy-shell` for its top bar, so you only need the core `outpost-drive` package (zero Qt, GTK, or WebKit runtime dependencies once installed):

```bash
yay -S --removemake outpost-drive
```

(Or use `paru -S --cleanafter outpost-drive`. Because all six AUR subpackages are built from one split source `PKGBUILD`, building from source temporarily pulls in Qt6, KDE Frameworks 6, GTK3, and WebKitGTK as build-time `makedepends`; `--removemake` / `--cleanafter` removes those build dependencies automatically as soon as the build finishes.)

Then add and enable the native Omarchy bar plugin (`com.tumbleweedlabs.outpost-drive`) from the published plugin repository:

```bash
omarchy plugin add https://github.com/tumbleweedlabs/omarchy-outpost-drive-plugin.git --enable
```

If you prefer installing from the local pure-QML copy shipped by the Arch `outpost-drive` package at `/usr/share/outpost-drive/omarchy-plugin/` (without symlinks, which Omarchy's plugin validator rejects):

```bash
mkdir -p ~/.config/omarchy/plugins/com.tumbleweedlabs.outpost-drive
cp -a /usr/share/outpost-drive/omarchy-plugin/. ~/.config/omarchy/plugins/com.tumbleweedlabs.outpost-drive/
omarchy plugin validate ~/.config/omarchy/plugins/com.tumbleweedlabs.outpost-drive
omarchy plugin rescan
omarchy plugin enable com.tumbleweedlabs.outpost-drive
omarchy restart shell
```

Whenever you update files in `~/.config/omarchy/plugins/com.tumbleweedlabs.outpost-drive/`, run `omarchy restart shell` so the live bar picks up the changes.

What works automatically on Omarchy:

- **Folio integration:** `outpost-drive` installs the Folio plugin to `/usr/share/folio/plugins/outpost-drive/`. Restart Folio if it is already open to see the sidebar status icon, right-click actions (**Make Available Offline**, **Free Up Space**, **Copy Share Link**, **Resolve conflicts**), and Columns details.
- **No duplicate tray icon:** In the default `tray.mode = "auto"`, `outpost-drive` detects that `omarchy-shell` is running with `com.tumbleweedlabs.outpost-drive` enabled and automatically hides its generic system tray icon. If you disable or remove the Omarchy plugin, the generic tray icon returns immediately.
- **Single launcher:** Launching **Outpost Drive** from your app launcher (`outpost-drive open-ui`) opens and focuses the Omarchy bar panel when the plugin is active.

To override tray behavior manually, edit `~/.config/outpost-drive/config.toml`:

```toml
[tray]
mode = "auto" # "auto" (default), "always", or "never"
```

When running the daemon directly, you can also pass `OUTPOST_DRIVE_TRAY=always outpost-drive daemon` (or `OUTPOST_DRIVE_TRAY=never`), or add `Environment=OUTPOST_DRIVE_TRAY=always` under `[Service]` via `systemctl --user edit outpost-drive.service`.

### Standard Arch Linux desktops (GNOME, KDE Plasma, Cinnamon, MATE)

Install `outpost-drive`, the Offline Manager window (`outpost-drive-tray`), and the plugin for your file manager:

```bash
# GNOME (Nautilus)
yay -S outpost-drive outpost-drive-tray outpost-drive-nautilus

# KDE Plasma (Dolphin)
yay -S outpost-drive outpost-drive-tray outpost-drive-dolphin

# Cinnamon (Nemo)
yay -S outpost-drive outpost-drive-tray outpost-drive-nemo

# MATE (Caja)
yay -S outpost-drive outpost-drive-tray outpost-drive-caja
```

Restart your file manager after installing its plugin so it picks up the new extension:

```bash
nautilus -q   # GNOME Files
nemo -q       # Cinnamon Nemo
caja -q       # MATE Caja
```

On KDE Plasma, close and reopen Dolphin windows (or log out and back in if KIO plugins were cached).

---

## Debian and Ubuntu

### Signed APT repository (recommended for automatic updates)

Add the Outpost Drive GPG signing key and APT source for your distribution codename (for example `trixie` on Debian 13, or `noble` on Ubuntu 24.04):

```bash
sudo install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://tumbleweedlabs.github.io/outpost/apt/outpost-drive.gpg.asc \
  | sudo gpg --dearmor -o /etc/apt/keyrings/outpost-drive.gpg
sudo chmod 0644 /etc/apt/keyrings/outpost-drive.gpg

CODENAME=$(. /etc/os-release && echo "$VERSION_CODENAME")
echo "deb [signed-by=/etc/apt/keyrings/outpost-drive.gpg] https://tumbleweedlabs.github.io/outpost/apt ${CODENAME} main" \
  | sudo tee /etc/apt/sources.list.d/outpost-drive.list >/dev/null

sudo apt-get update
```

Install the core package plus whichever desktop components match your system:

```bash
# GNOME (Debian / Ubuntu)
sudo apt-get install outpost-drive outpost-drive-tray outpost-drive-nautilus

# KDE Plasma 6 (Dolphin — requires Debian 13 or Ubuntu 24.10+ with KDE Frameworks 6;
# Ubuntu 24.04 ships KF5 Dolphin 23.08 and cannot load KF6 plugins)
sudo apt-get install outpost-drive outpost-drive-tray outpost-drive-dolphin

# Cinnamon (Nemo)
sudo apt-get install outpost-drive outpost-drive-tray outpost-drive-nemo

# MATE (Caja)
sudo apt-get install outpost-drive outpost-drive-tray outpost-drive-caja

# Headless / CLI-only server or minimal desktop (no GTK or WebKit)
sudo apt-get install outpost-drive
```

Restart your file manager (`nautilus -q`, `nemo -q`, `caja -q`, or reopen Dolphin) after installing its plugin.

### Standalone `.deb` packages

Each `drive-v*` release on [GitHub Releases](https://github.com/tumbleweedlabs/outpost/releases) also attaches standalone `.deb` packages and signed `SHA256SUMS`. Always download the `.deb` matching both your CPU architecture (`amd64` or `arm64`) and distribution release (especially for `outpost-drive-dolphin`, which links against your distro's Qt6 and KDE Frameworks 6 libraries):

```bash
sudo apt-get install ./outpost-drive_<version>_<arch>.deb ./outpost-drive-tray_<version>_<arch>.deb ./outpost-drive-nautilus_<version>_all.deb
```

---

## Fedora

(On RHEL or Enterprise Linux derivatives without Fedora repositories, use the portable AppImage below or build from source.)

### Signed DNF repository (recommended for automatic updates)

Add the Outpost Drive RPM repository and import its GPG signing key:

```bash
sudo tee /etc/yum.repos.d/outpost-drive.repo >/dev/null <<'EOF'
[outpost-drive]
name=Outpost Drive
baseurl=https://tumbleweedlabs.github.io/outpost/rpm/fedora/$releasever/$basearch
enabled=1
gpgcheck=1
repo_gpgcheck=1
gpgkey=https://tumbleweedlabs.github.io/outpost/rpm/outpost-drive.gpg.asc
EOF

sudo dnf makecache
```

Install the core package plus your desktop components:

```bash
# GNOME (Nautilus)
sudo dnf install outpost-drive outpost-drive-tray outpost-drive-nautilus

# KDE Plasma (Dolphin)
sudo dnf install outpost-drive outpost-drive-tray outpost-drive-dolphin

# Cinnamon (Nemo)
sudo dnf install outpost-drive outpost-drive-tray outpost-drive-nemo

# MATE (Caja)
sudo dnf install outpost-drive outpost-drive-tray outpost-drive-caja

# Headless / CLI-only (no GTK or WebKit)
sudo dnf install outpost-drive
```

Restart your file manager (`nautilus -q`, `nemo -q`, `caja -q`, or reopen Dolphin) after installation.

### Standalone `.rpm` packages

Each `drive-v*` release on [GitHub Releases](https://github.com/tumbleweedlabs/outpost/releases) attaches per-distro `.rpm` files (`x86_64` and `aarch64`):

```bash
sudo dnf install ./outpost-drive-<version>.<arch>.rpm ./outpost-drive-tray-<version>.<arch>.rpm ./outpost-drive-dolphin-<version>.<arch>.rpm
```

---

## Strata file manager

If you use [Strata](https://github.com/lgse/strata) on Arch/Omarchy, Debian/Ubuntu, or Fedora, everything you need is already included in the core `outpost-drive` package under `/usr/share/outpost-drive/strata/` (no extra subpackage or GUI dependency required).

Outpost Drive proactively pre-populates the shared XDG thumbnail cache (`~/.cache/thumbnails/large`) for standard images, videos, and PDFs as you browse folders, and guards Strata's one-shot sandboxed thumbnail helpers (including STL thumbnails and child decoders such as `ffmpeg`, `magick`, `dcraw`, and `unsquashfs`) so large **Online only** files are not downloaded unnecessarily while explicit previews still open normally. (Note: Strata's persistent `--browser-worker` pool shares one command line between folder thumbnails and explicit previews, so uncached camera RAW files or items without a pre-populated XDG thumbnail may still read through it.)

1. **Install the Luau annotation plugin** (per-item sync badges, dimmed **Online only** items, sortable **Sync Status** column, and header sync/conflict badges with zero subprocesses):

   ```bash
   mkdir -p ~/.config/strata/plugins/com.tumbleweedlabs.outpost-drive
   cp -a /usr/share/outpost-drive/strata/plugin/. ~/.config/strata/plugins/com.tumbleweedlabs.outpost-drive/
   ```

   Use a regular copy (`cp -a`) rather than symlinks, because Strata ignores symlinked `locales/` files. Then open **Settings → Plugins** in Strata and enable **Outpost Drive**.

2. **Install the right-click Custom Actions** (**Make Available Offline**, **Free Up Space**, **Copy Share Link**, and **Resolve Conflict…** under the **Actions** submenu):

   ```bash
   mkdir -p ~/.config/strata/actions
   chmod 0700 ~/.config/strata/actions
   for action in outpost-make-available-offline outpost-free-up-space outpost-copy-share-link outpost-resolve-conflicts; do
     rm -rf ~/.config/strata/actions/"$action"
     cp -a /usr/share/outpost-drive/strata/actions/"$action" ~/.config/strata/actions/"$action"
     chmod 0700 ~/.config/strata/actions/"$action"
     chmod 0600 ~/.config/strata/actions/"$action"/action.toml
     chmod 0700 ~/.config/strata/actions/"$action"/run.sh
   done
   ```

   Use regular copies with owner-only permissions rather than symlinks, because Strata refuses symlinked action directories, manifests, and entrypoints. Re-run both copy commands after upgrading `outpost-drive` to pick up updated Strata plugin or action files.

---

## Portable AppImage

If you are on an unsupported Linux distribution or want to run Outpost Drive without root privileges, download `Outpost-Drive-<version>-<arch>.AppImage` (`x86_64` or `aarch64`) from [GitHub Releases](https://github.com/tumbleweedlabs/outpost/releases).

### Prerequisites

- **glibc** matching or newer than the release baseline (check the release notes for the exact minimum glibc version; release AppImages are built on the oldest supported LTS baseline).
- **libdbus (`libdbus-1`)** installed on the host (required by the CLI and daemon for Secret Service and session D-Bus).
- **FUSE3** (`fuse3` / `fusermount3`) installed on the host so Outpost Drive can mount `~/Outpost Drive` (and run Type 2 AppImages directly; if `/dev/fuse` is unavailable for the AppImage wrapper itself, prefix commands with `APPIMAGE_EXTRACT_AND_RUN=1`).
- **GTK3 and WebKitGTK 4.1** installed on the host if you want to open the bundled Offline Manager window (CLI and daemon commands work without them).

### Running the AppImage

```bash
chmod +x Outpost-Drive-*.AppImage

# Sign in to your Outpost Instance
./Outpost-Drive-*.AppImage login --server https://cloud.example.com

# Run the FUSE3 background daemon
./Outpost-Drive-*.AppImage daemon

# Open the Offline Manager window (default when run with no arguments)
./Outpost-Drive-*.AppImage
```

You can also pass any CLI subcommand (`status`, `offline`, `free-up-space`, `conflicts`, `share`, `sync`).

### Limitations compared to native packages

- **No system file-manager plugins:** Because the AppImage does not install into `/usr/share/` or `/usr/lib/`, it cannot register Nautilus, Dolphin, Folio, Nemo, or Caja overlays and right-click menus. Use the native Arch, Debian/Ubuntu, or Fedora packages for file-manager integration.
- **Manual background service setup:** Native packages install `/usr/lib/systemd/user/outpost-drive.service` automatically. With an AppImage (for example placed at `$HOME/.local/bin/Outpost-Drive.AppImage`), create `~/.config/systemd/user/outpost-drive.service` pointing both `ExecStartPre` and `ExecStart` at your AppImage with explicit subcommands (`daemon`, never bare invocation which opens the UI window):

  ```ini
  [Unit]
  Description=Outpost Drive virtual filesystem daemon (AppImage)
  After=xdg-desktop-portal.service

  [Service]
  Type=notify
  NotifyAccess=main
  ExecStartPre=-%h/.local/bin/Outpost-Drive.AppImage unmount --stale-only
  ExecStart=%h/.local/bin/Outpost-Drive.AppImage daemon
  KillMode=process
  KillSignal=SIGTERM
  TimeoutStopSec=15s
  Restart=on-failure
  RestartSec=5s

  [Install]
  WantedBy=default.target
  ```

  Then run `systemctl --user daemon-reload && systemctl --user enable --now outpost-drive.service`.

---

## First-time setup: sign in and enable the user service

1. **Sign in via your browser (OAuth 2.0 PKCE):**

   ```bash
   outpost-drive login --server https://cloud.example.com
   ```

   On a headless machine or over SSH, pass `--no-browser` so Outpost Drive prints the sign-in URL for you to open in a browser on another device:

   ```bash
   outpost-drive login --server https://cloud.example.com --no-browser
   ```

   After approving sign-in on that other device, the browser redirects to `http://127.0.0.1:<port>/oauth/callback?...` (which shows a connection error on the remote browser — that is expected). Copy that full redirect URL from your browser's address bar and paste it back into the waiting `outpost-drive login` terminal to finish sign-in.

2. **Start and enable the `systemd --user` background service:**

   ```bash
   systemctl --user daemon-reload
   systemctl --user enable --now outpost-drive.service
   ```

   The service starts offline-first under `default.target` without waiting for network connectivity, so `~/Outpost Drive` mounts immediately from your local cache and **Available Offline** files at login.

3. **Verify everything is healthy:**

   ```bash
   outpost-drive status
   systemctl --user status outpost-drive.service
   ```

   Your Drive files and `Notes/` folder are now mounted at `~/Outpost Drive`.

---

## Custom CA certificates and headless credential storage

### Self-hosted private CA certificates

Outpost Drive enforces HTTPS for every non-loopback Instance and never offers a setting to ignore TLS errors. If your Outpost Instance uses a private Certificate Authority (CA), pass its PEM certificate during sign-in:

```bash
outpost-drive login --server https://outpost.internal --ca-cert /etc/ssl/certs/my-homelab-ca.pem
```

You can also set or change the certificate path later in the Offline Manager **Preferences** panel or in `~/.config/outpost-drive/config.toml`:

```toml
ca_cert_path = "/etc/ssl/certs/my-homelab-ca.pem"
```

After editing `config.toml`, reload or restart the user service:

```bash
systemctl --user restart outpost-drive.service
```

### Headless Linux without Secret Service / KWallet

By default, Outpost Drive stores OAuth tokens in your desktop's native keyring (Secret Service or KWallet) and refuses to fall back to plaintext storage if no keyring is running.

On headless servers or minimal window managers without a Secret Service daemon, explicitly opt in to the encrypted `0600` file keystore (XChaCha20-Poly1305).

#### Option A: Unattended boot with `systemd-creds` (requires systemd 256+, such as Debian 13, Arch, or Fedora 41+)

1. Create a sealed user credential key:

   ```bash
   mkdir -p ~/.config/outpost-drive
   head -c 32 /dev/urandom | systemd-creds encrypt --user --name=outpost-drive-keystore-key - \
     ~/.config/outpost-drive/keystore.cred
   ```

2. Add a `systemd --user` drop-in with `systemctl --user edit outpost-drive.service`:

   ```ini
   [Service]
   LoadCredentialEncrypted=outpost-drive-keystore-key:%E/outpost-drive/keystore.cred
   ExecStart=
   ExecStart=/usr/bin/outpost-drive daemon --allow-file-keystore
   ```

3. Sign in under `systemd-run` (using an absolute path because `systemd-run -p` does not expand `%E` specifiers) so `outpost-drive login` seals your credentials with the same `systemd-creds` key:

   ```bash
   systemd-run --user --pty --wait \
     -p "LoadCredentialEncrypted=outpost-drive-keystore-key:${HOME}/.config/outpost-drive/keystore.cred" \
     outpost-drive login --server https://cloud.example.com --no-browser --allow-file-keystore
   systemctl --user daemon-reload
   systemctl --user enable --now outpost-drive.service
   ```

4. On headless servers where you want Outpost Drive to start at boot and stay mounted after SSH logout, enable systemd lingering for your user:

   ```bash
   sudo loginctl enable-linger "$USER"
   ```

#### Option B: Passphrase-unlocked file keystore (for systemd < 256, such as Ubuntu 24.04 with systemd 255)

If your host has systemd older than 256 (so `systemd-creds --user` is unavailable), seal the file keystore with a passphrase instead:

```bash
# Sign in and choose an encryption passphrase (read from stdin to avoid argv/history exposure)
outpost-drive login --server https://cloud.example.com --no-browser --allow-file-keystore --passphrase-stdin
```

To start the daemon, provide that passphrase via `--passphrase-env` (for example from a `0600` environment file loaded by a `systemd --user` drop-in `EnvironmentFile=%h/.config/outpost-drive/keystore.env` and `ExecStart=/usr/bin/outpost-drive daemon --allow-file-keystore --passphrase-env OUTPOST_DRIVE_PASSPHRASE`, or interactively in your session).

---

## Upgrading

Package-managed installs never overwrite themselves in the background — upgrade through your normal package manager:

- **Arch / Omarchy:** `yay -Syu` (or `paru -Syu`)
- **Debian / Ubuntu:** `sudo apt-get update && sudo apt-get upgrade`
- **Fedora:** `sudo dnf upgrade`
- **AppImage:** Replace the `.AppImage` file with the new release from GitHub Releases and restart the daemon.

After upgrading, restart the user daemon so the new binary takes over cleanly (the unit uses `KillMode=process`, so open file-manager windows are not killed during restart):

```bash
systemctl --user restart outpost-drive.service
```

### Controlling update notices

Outpost Drive checks GitHub Releases once a day for newer versions (skipped when signed out, and automatically disabled if your Outpost Instance disables external lookups). To disable the daily release check locally, add this to `~/.config/outpost-drive/config.toml`:

```toml
[updates]
check_enabled = false
```

Compatibility warnings from your Outpost Instance itself are always shown so you know ahead of time when a client or server upgrade is needed.

---

## Uninstalling and cleaning up local data

1. **Sign out first** so your OAuth device token is revoked cleanly and any unsent **Pending Changes** are handled safely:

   ```bash
   outpost-drive logout
   ```

   If you have unsent **Pending Changes** or unresolved **Sync Conflicts**, `logout` stops and lets you either wait for sync, export copies to `~/Outpost Drive (Unsaved Backup)` (`outpost-drive logout --export-unsaved`), or discard them (`outpost-drive logout --discard`).

2. **Stop and disable the user service:**

   ```bash
   systemctl --user disable --now outpost-drive.service
   ```

3. **Remove the packages:**

   - **Arch / Omarchy:**
     ```bash
     # Remove Omarchy bar plugin if installed
     omarchy plugin remove com.tumbleweedlabs.outpost-drive
     # Remove installed Outpost Drive packages
     sudo pacman -Rns outpost-drive
     ```
     (Include any optional subpackages you installed, such as `outpost-drive-tray` or `outpost-drive-dolphin`.)
   - **Debian / Ubuntu:**
     ```bash
     sudo apt-get remove --purge 'outpost-drive*'
     ```
     To also remove the APT repository and signing key:
     ```bash
     sudo rm -f /etc/apt/sources.list.d/outpost-drive.list /etc/apt/keyrings/outpost-drive.gpg
     ```
   - **Fedora:**
     ```bash
     sudo dnf remove 'outpost-drive*'
     ```
     To also remove the DNF repository:
     ```bash
     sudo rm -f /etc/yum.repos.d/outpost-drive.repo
     ```

4. **Local directories (keep vs. remove):**

   Uninstalling packages leaves your home directory untouched. Signing out with `outpost-drive logout` already wipes tokens, cached files, and **Available Offline** copies, leaving only your config and empty mount directory. If you want to remove every remaining local file after unmounting:

   ```bash
   rm -rf ~/.config/outpost-drive ~/.local/share/outpost-drive ~/.cache/outpost-drive
   rmdir ~/"Outpost Drive" 2>/dev/null || true
   ```

   Verify `mountpoint -q ~/"Outpost Drive"` is false before removing the mount directory.

---

## Why there is no Flatpak

Outpost Drive intentionally does not ship as a Flatpak. Flatpak's application sandbox is fundamentally at odds with how a native Linux virtual drive works:

- **Host FUSE3 mount:** Mounting `~/Outpost Drive` so every native editor, terminal, and file manager on the host sees real files requires direct user-space FUSE3 access outside a Flatpak sandbox.
- **Resident `systemd --user` service:** Outpost Drive runs as an offline-first user daemon from login without launching a GUI shell.
- **Host file-manager plugins:** Nautilus, Dolphin, Folio, Nemo, and Caja load extensions from host system paths (`/usr/share/*-python/extensions/`, `/usr/lib*/qt6/plugins/kf6/`, `/usr/share/folio/plugins/`) that Flatpak containers cannot register into.

Native split packages (AUR, `.deb`, `.rpm`) give full desktop integration with minimal dependencies, and the portable AppImage covers distros without native packages.

---

## macOS 15+ (Developer / Local Build)

Outpost Drive for macOS 15+ is a native SwiftUI/AppKit menu-bar app (`Outpost Drive.app`) with an embedded sandboxed File Provider extension (`OutpostDriveFileProvider.appex`) and a full-parity bundled `outpost-drive` CLI.

> **Distribution status:** Public Developer ID distribution signing, Apple notarization (`xcrun notarytool`), stapled DMG installers, the Homebrew Cask, and `drive-v*` macOS release workflows ship in **Wave 4**. Until Wave 4 ships, build and sign `Outpost Drive.app` locally with your Xcode `Apple Development` certificate using the steps below.

### Prerequisites

- **macOS 15.0 (Sequoia) or newer** (Apple Silicon or Intel).
- **Xcode 16+** signed into an Apple account with a valid **Apple Development** certificate (`security find-identity -v -p codesigning`).
- Outpost repository checkout (pinned XcodeGen is downloaded automatically on first run by `drive/macos/scripts/ensure-xcodegen.sh`).

### 1. Build, sign, and install `Outpost Drive.app` locally

1. Build a signed `Outpost Drive.app` bundle (replace `TEAM_ID` with your 10-character Apple Team ID):

   ```bash
   make drive-macos-build-signed TEAM_ID=YOUR_TEAM_ID
   ```

   (For automated local testing without a System Settings approval prompt on teams whose provisioning profile grants `com.apple.developer.fileprovider.testing-mode`, pass `TESTING_MODE=1`.)

2. Quit any running **Outpost Drive** instance first (`pkill -x "Outpost Drive" || true`), then copy the built bundle into `/Applications` (or `~/Applications`) — macOS `fileproviderd` requires the host `.app` to live in an Applications folder before activating its File Provider extension:

   ```bash
   rm -rf "$HOME/Applications/Outpost Drive.app"
   ditto "drive/macos/build/DerivedData-signed/Build/Products/Debug/Outpost Drive.app" \
     "$HOME/Applications/Outpost Drive.app"
   ```

3. Open **Outpost Drive** from Applications (or `open "$HOME/Applications/Outpost Drive.app"`). The Outpost icon appears in the macOS menu bar and opens the 5-tab Offline Manager (**Status**, **Offline**, **Conflicts**, **Share Links**, **Preferences**).

4. On standard (non-testing-mode) builds, enable the File Provider extension once in **System Settings → General → Login Items & Extensions → File Providers → Outpost Drive**.

### 2. Set up the `outpost-drive` CLI on your `$PATH`

`Outpost Drive.app` bundles the full-parity `outpost-drive` CLI at `Contents/MacOS/outpost-drive` (backed by `Contents/Helpers/outpost-drive.app` for Data Protection Keychain access).

- **From the app (recommended):** Open the menu-bar Offline Manager → **Preferences** → click **Install CLI…** and pick a folder on your `$PATH` (such as `~/.local/bin` or `/usr/local/bin`).
- **From Terminal:** Create a symlink to `Contents/MacOS/outpost-drive`:

  ```bash
  mkdir -p ~/.local/bin
  ln -sfn "$HOME/Applications/Outpost Drive.app/Contents/MacOS/outpost-drive" ~/.local/bin/outpost-drive
  ```

  Make sure `~/.local/bin` is on your `$PATH` (for zsh, add `export PATH="$HOME/.local/bin:$PATH"` to `~/.zshrc`), then confirm:

  ```bash
  outpost-drive --version
  outpost-drive diagnostics
  ```

### 3. Sign in and everyday macOS usage

1. **Sign in via browser OAuth 2.0 PKCE** (either from the menu-bar **Status** tab or from Terminal):

   ```bash
   outpost-drive login --server https://cloud.example.com
   ```

   For self-hosted private Certificate Authorities, pass `--ca-cert /path/to/ca.pem` (or import the PEM file in **Preferences → Custom CA Certificate**). Outpost Drive never offers an option to ignore TLS errors.

2. **Browse in Finder and editors:** Open **Outpost Drive** in Finder's **Locations** sidebar (mounted under `~/Library/CloudStorage/`). Files start as online-only APFS placeholders and download automatically when opened in Obsidian, VS Code, LibreOffice, Preview, or Quick Look.

3. **Offline files and disk space:** Right-click in Finder and choose **Keep Downloaded** / **Remove Download**, or use the **Offline** tab and CLI (`outpost-drive offline <path>`, `outpost-drive free-up-space [path]`, `outpost-drive cache status`).

4. **Share Links:** Right-click any item in Finder and choose **Copy Share Link** (or run `outpost-drive share create <path> --copy`) to copy an active Share Link directly to the macOS clipboard.

5. **Machine-readable CLI & automation (`--json`):** Every verb supports `--json` for scripts and local coding agents:

   ```bash
   outpost-drive status --json
   outpost-drive status --watch --json
   outpost-drive cache status --json
   outpost-drive sync now --json
   outpost-drive conflicts list --json
   outpost-drive share list --json
   ```

6. **Safe sign-out and local cleanup:**

   ```bash
   # Checks for unsent Pending Changes or unresolved Sync Conflicts first
   outpost-drive logout

   # Export unsent offline copies before signing out
   outpost-drive logout --export-unsaved
   ```

   To remove a local developer install completely after signing out, quit **Outpost Drive**, remove `~/Applications/Outpost Drive.app` (or `/Applications/Outpost Drive.app`), remove your `~/.local/bin/outpost-drive` symlink, and optionally remove the App Group state container (`~/Library/Group Containers/<TEAM_ID>.com.tumbleweedlabs.outpost.drive`).
