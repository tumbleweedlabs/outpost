# Outpost Drive for macOS — Signed Daily-Driver Verification Harness & Runbook

This runbook records live signed `Apple Development` verification results for Outpost Drive Wave 2 (Ticket `#1357`, Spec `#1345`, [ADR-0039](../../../../docs/adr/0039-outpost-drive-native-virtual-drive-architecture.md)) and provides exact steps for both automated runs and interactive Finder + Menu-Bar GUI checks.

## Zero-Sleep Automated Verification Architecture

[`run-daily-driver.sh`](run-daily-driver.sh) + [`verify_daily_driver.py`](verify_daily_driver.py) build and run the real signed `Outpost Drive.app` (with `com.apple.developer.fileprovider.testing-mode = true`), embedded `OutpostDriveFileProvider.appex`, `Contents/Helpers/outpost-drive.app`, and `$PATH`-symlinked `Contents/MacOS/outpost-drive` CLI against a real compiled `outpost` HTTPS server (with an ephemeral self-signed PEM CA) fronted by a controllable local raw-TLS TCP proxy for deterministic offline/reconnect tests.

Zero `time.sleep` / `Thread.sleep` / shell `sleep` waits are used anywhere. Every synchronization step waits strictly on observable events:

- `outpost serve` JSON stdout `"listening with TLS"`
- Backend live SSE (`GET /api/v1/events?pillars=drive`) via `threading.Condition`
- `outpost-drive status --watch --json` streaming NDJSON frames (kernel `DispatchSource`, advancing `start_index` before every re-login / unlock / revocation)
- `outpost-drive sync now` (`NSFileProviderManager.waitForStabilization()`)
- macOS `select.kqueue()` (`EVFILT_VNODE` for mountpoint/App Group transitions and `EVFILT_PROC` for app exit)
- Apple's `fileproviderctl evaluate <path>` for live Finder decorations and custom actions

**Safety guard:** Before installing or clearing anything, the harness refuses to run if `~/Applications/Outpost Drive.app` or `~/Library/Group Containers/89YC3TME7T.com.tumbleweedlabs.outpost.drive` already exists, unless you explicitly pass `--allow-overwrite-existing`. The harness also saves and restores the user's clipboard contents on exit.

---

## Automated Commands

```bash
# 1. Run full automated signed daily-driver verification (builds outpost + signed Outpost Drive.app,
#    executes all 13 live scenarios, and cleans up ~/Applications, domain, Keychain, and App Group on exit)
./drive/macos/Tests/daily-driver/run-daily-driver.sh

# 2. Save structured JSON results alongside console output
./drive/macos/Tests/daily-driver/run-daily-driver.sh --report-json /tmp/outpost-dd-report.json

# 3. Reuse an existing signed bundle in drive/macos/build/DerivedData-signed
./drive/macos/Tests/daily-driver/run-daily-driver.sh --skip-build

# 4. Run automated checks and then leave a fresh signed-in test server, Finder mount, and menu-bar app
#    running until Ctrl+C (when Ctrl+C is pressed, the harness tears everything down cleanly)
./drive/macos/Tests/daily-driver/run-daily-driver.sh --keep-domain

# 5. Explicitly allow overwriting an existing local Outpost Drive install or App Group container
./drive/macos/Tests/daily-driver/run-daily-driver.sh --allow-overwrite-existing
```

---

## Recorded Live Pass Results

- **Recorded UTC:** `2026-12-24T21:42:32Z`
- **Host OS:** macOS `27.2.1` (build `26B131`, Apple Silicon `arm64`)
- **Signing Identity / Team:** `Apple Development` (Team ID `89YC3TME7T`, `com.apple.developer.fileprovider.testing-mode = true`)
- **Command:** `./drive/macos/Tests/daily-driver/run-daily-driver.sh --report-json /tmp/outpost-dd-report.json`
- **Result:** **13 / 13 PASS (0 failed)** — clean exit teardown verified (`~/Applications/Outpost Drive.app` and `~/Library/Group Containers/89YC3TME7T.com.tumbleweedlabs.outpost.drive` removed on exit, clipboard restored)

| # | Scenario | Status | Elapsed | Observed Evidence |
| --- | --- | --- | --- | --- |
| 1 | Install signed `Outpost Drive.app`, LaunchServices, `pluginkit`, and `$PATH` symlink | **PASS** | `0.26s` | Installed `~/Applications/Outpost Drive.app`; unregistered sibling build-tree copies; `codesign --verify --deep --strict` passed; `$PATH` symlink resolved `Contents/MacOS/outpost-drive` (`outpost-drive 0.1.0 (macOS)`). |
| 2 | Live `outpost` HTTPS (ephemeral PEM CA), OAuth PKCE login, Finder Locations mount, and 3-process Keychain/App Group diagnostics | **PASS** | `1.49s` | Mounted at `~/Library/CloudStorage/OutpostDrive-OutpostDrive` (`sse_connected=True`); `outpost-drive diagnostics --json` returned `overall_ok=true` (App Group, Data Protection Keychain via nested helper, domain `supportsSyncingTrash=false`, restricted `.appex` XPC); `Signed-in devices` showed `oaf_01a2a9ff-f045-7b3e-9ff4-e34d19f2fab4` (`kind=drive`, `platform=macos`). |
| 3 | Live SSE remote → Finder sync, APFS dataless placeholders, CLI `offline` / `free-up-space` & `cache status` | **PASS** | `3.63s` | `readme.txt` and `large-sample.bin` arrived dataless (`SF_DATALESS`); after marking `readme.txt` Available Offline and reading `large-sample.bin`, `cache status` reported `materialized=69632B (offline=4096B, auto=65536B)`; global `free-up-space` evicted disposable file while keeping offline file materialized; per-path `free-up-space readme.txt` unmarked and evicted cleanly. |
| 4 | Simulated atomic replace & backup-by-rename (`vault-note.md` → `vault-note.md~`) preserving item ID & active Share Link | **PASS** | `63.39s` | Atomic temp-write + `os.replace` (`0.56s`) and backup-by-rename (`upload=0.10s`, `waitForStabilization=60.94s` — see note below) both preserved item ID `itm_01a2aa00-01c1-7a3d-813d-6de8cd437926` and active Share Link `shr_01a2aa00-03f6-7e30-b05e-cada96351369`; ignored `.~lock.vault-note.md#` and `vault-note.md~` were verified absent from the server before local unlink. |
| 5 | Finder **Copy Share Link** action evaluation & `NSPasteboard` handoff wake (menu-bar app OPEN and CLOSED) | **PASS** | `0.45s` | `fileproviderctl evaluate` confirmed `Copy Share Link` custom action registration on `vault-note.md`; `outpost-drive://copy-share-link` URL wake delivered the Share Link URL to `NSPasteboard` (`pbpaste`) both while `Outpost Drive.app` was open and after quitting it (launching the app cleanly). *(See note below on Apple's `performAction` boundary.)* |
| 6 | Offline `unsyncedEdits` eviction guard & offline edit → reconnect replay | **PASS** | `0.57s` | With TCP proxy offline, `outpost-drive free-up-space vault-note.md` exited `4` (`unsyncedEdits`) preserving dirty edit; bringing proxy online and triggering sync replayed the edit cleanly to the live server. |
| 7 | Live Sync Conflict Finder badge (exact decoration ID via `fileproviderctl`) & CLI **Keep Both** resolution | **PASS** | `2.83s` | Divergent offline + web edit on neutral filename `quarterly-plan.md` staged conflict `fp_ca425a7415027b812123461d338dd570`, surfaced exact decoration identifier `com.tumbleweedlabs.outpost.drive.file-provider.conflict` in `fileproviderctl evaluate`, and resolved via `outpost-drive conflicts resolve --keep-both` creating `quarterly-plan (Conflict from tw-macbook-pro.local 2026-12-24).md` while retaining server bytes on `quarterly-plan.md`. |
| 8 | Share-Link Trash-impact hold (`--keep-file` vs. `--confirm-trash`) | **PASS** | `8.66s` | Unlinking shared `vault-note.md` triggered `deletionRejected` and staged `hold_ced6fcec-4eae-4b9a-a893-de94cc01d5ce`; `--keep-file` kept file & Share Link intact (absent from Trash); repeating delete staged a distinct hold `hold_79ae42af-e085-46ae-8b0b-292f0aa76186`, and `--confirm-trash` moved `vault-note.md` to Drive Trash and revoked `shr_01a2aa00-03f6-7e30-b05e-cada96351369`. |
| 9 | Offline file create → manual sign-out zero data loss via `.preserveDirtyUserData` | **PASS** | `0.89s` | Offline `unsent-flight-draft.txt` blocked bare `outpost-drive logout` (exit `4`, `code=unsaved_changes`); `outpost-drive logout --export-unsaved` exported the exact nonce bytes via `.preserveDirtyUserData`, and fresh re-login verified a new mounted + SSE-connected frame. |
| 10 | Online SSE + token-confirmed `lock` (conflicts survive) → same-user unlock | **PASS** | `5.45s` | `POST /api/v1/me/devices/sign-out-others` delivered live SSE `auth.revoked`, confirmed `revocation_action=lock`, transitioned to `locked`, and preserved conflict `fp_dfebb939c10c22da4b7f26876d46581f`; same-user re-sign-in unlocked cleanly on a new status frame. |
| 11 | Online SSE + token-confirmed `wipe` with menu-bar app OPEN | **PASS** | `3.02s` | Single-device revoke (`DELETE /api/v1/me/devices/{id}`) while `Outpost Drive.app` was open and SSE-connected wiped conflict `fp_fd502d83dc0d90718fa2609cfac0695a`, Keychain credentials, Available Offline marks, on-disk App Group conflict files, and the File Provider domain. |
| 12 | Offline reconnect `lock` (conflicts survive → same-user unlock) & offline `lock`-to-`wipe` upgrade | **PASS** | `7.39s` | With TCP proxy offline (`sse_connected=False`), bulk sign-out locked on reconnect preserving conflict `fp_cdd0a151502590e3dbc47b548937fab5` across same-user unlock; offline bulk sign-out upgraded to `wipe` (`POST /api/v1/me/devices/{id}/wipe`) erased all credentials, conflicts, marks, and domain on reconnect. |
| 13 | Closed-app `.appex`-only terminal `wipe` while menu-bar app is closed (full erasure verified) | **PASS** | `2.76s` | With `Outpost Drive.app` quit (`pgrep` empty), revoking the active device triggered `.appex`-only wipe teardown (`connection_state=signed_out`, `mounted=False`) without launching the companion app, and verified Keychain credentials, conflict `fp_b8abb9f97e6ec584b8e971670b9751fc`, staged files, and Available Offline marks were physically removed. |

### Notes on Automated Scope & Observed Timing

- **Step 4 backup-by-rename timing (`upload=0.10s`, `stabilize=60.94s`):** Users do not experience a 60-second save delay — the actual replacement file upload committed on the live server in `0.10s`. The `60.94s` wait occurred inside Apple's `NSFileProviderManager.waitForStabilization()` (called by `outpost-drive sync now`) while the ignored `.~lock.vault-note.md#` and `vault-note.md~` files were still present in the File Provider working directory prior to unlink.
- **Step 5 Copy Share Link boundary:** Apple's File Provider SDK (`NSFileProviderReplicatedExtension.h`) provides no public `NSFileProviderManager` client API to invoke `performAction(identifier:onItemsWithIdentifiers:)` programmatically — only Finder/FileProviderUI calls it. Automated coverage therefore combines (a) direct live `adapter.performAction(copy-share-link)` invocation against real `outpost` in `LiveConflictsAndSharesIntegrationTests`, and (b) live signed `fileproviderctl evaluate` action registration + real `outpost-drive://copy-share-link` URL wake and `NSPasteboard` delivery (app open and closed) here. End-to-end Finder right-click + macOS notification banner is covered in the human GUI checklist below.

### Production Bugs Uncovered & Fixed During Live Signed Verification

1. **`DriveFileProviderDomainFactory.defaultTestingModesForCurrentProcess()`:** Signed `--testing-mode` builds now detect `com.apple.developer.fileprovider.testing-mode` via `SecTaskCopyValueForEntitlement` and automatically pass `[.alwaysEnabled]` when registering or repairing the domain (while production builds without the entitlement always pass `[]`).
2. **Interactive TTY `outpost-drive login --no-browser` deadlock (`OutpostDriveCLIRunner.swift`):** Replaced `withThrowingTaskGroup` with a once-gated `CheckedContinuation` (ignoring blank Enter lines) so a blocking `readLine()` on an interactive TTY never hangs CLI exit once the RFC 8252 loopback callback succeeds.
3. **CLI `sse_connected` status inheritance & crash safety (`DriveControlPlane.swift`, `ControlPlaneStateStore.swift`, `OutpostDriveAppServices.swift`):** Non-SSE CLI observers (`sseConnectedProvider == nil`) inherit the companion app's persisted `sse_connected` flag only while its recorded `sse_owner_pid` is still alive (`Darwin.kill(pid, 0)`), never overwrite `status-snapshot.json` on read-only `status()` calls, and `Outpost Drive.app` clears `sse_connected`/`sse_owner_pid` on shutdown.
4. **APFS materialized disk usage & bounded unmark-before-evict stabilization (`DriveDiskUsageAndProgressService.swift` & `DriveOfflineAndEvictionService.swift`):** Enriched sparse `enumeratorForMaterializedItems()` entries with bounded-parallel (max 8) `getUserVisibleURL` + metadata-only `lstat` (`st_blocks * 512` / `st_size`) for real APFS byte totals, and awaited bounded `waitForStabilizationBounded(timeoutSeconds: 5.0)` after clearing an `Available Offline` mark before `evictItem` so `fileproviderd` does not reject eviction with `NSFileProviderError.nonEvictable` and offline removal never hangs indefinitely.
5. **Atomic mid-revocation status transitions (`DriveControlPlane.swift` & `DriveRevocationCoordinator.swift`):** While `PendingRevocationMarker` (`.lock` or `.wipe`) is present after `OutpostAuthStoreCore` clears Keychain credentials, `DriveControlPlane` reports `.syncing` with live domain mount state instead of prematurely flickering `.signedOut` (before wipe clears conflicts/marks/domain) or `.locked` (before `controlStateStore` commits), and `performWipeLocked()` clears any stale mid-wipe `status-snapshot.json` after clearing the pending marker.

---

## Interactive Human-Only GUI Verification Checklist

The checks below exercise visual rendering, Finder right-click menus, native macOS notifications, OS Wi-Fi transitions, and real third-party desktop applications that cannot be driven reliably in headless automation. Run:

```bash
./drive/macos/Tests/daily-driver/run-daily-driver.sh --keep-domain
```

This leaves a signed-in local `outpost` server, signed `Outpost Drive.app`, and mounted Finder location active until you press `Ctrl+C` (which then cleans up the test app, domain, Keychain, and App Group automatically).

- [x] **Menu-Bar Popover (Dark Mode live; Light Mode unit-rendered):** Verified live in macOS 27.2.1 Dark Mode with the Outpost watchtower header, tracked uppercase status subtitle, Pause/Resume switch, and bordered pill tabs (**Status**, **Offline**, **Conflicts**, **Shares**, **Preferences**) with Graphite Dark tokens, untruncated Instance URL and tilde-shortened Folder path, live Share Links, custom CA fingerprint, and copyable CLI symlink command (Light Mode rendered in `SwiftUILightAndDarkRenderTests`; optional live Appearance toggle check remains for human review).
- [x] **Finder Locations Sidebar & Native Actions:** Verified live in macOS 27.2.1 Finder → **Locations → Outpost Drive** (with `externaldrive` SF Symbol icon via `CFBundleSymbolName` and live `Shared` labels). Right-click **Download Now** materialized `Large-Sample.bin` (`65536 B`, `blocks=128`, `com.apple.FinderInfo` only, `cache status` matched) and right-click **Remove Download** restored dataless placeholder (`SF_DATALESS`, `blocks=0`).
- [x] **Finder Right-Click Copy Share Link:** Verified live via Finder context menu **Copy Share Link** on `Large-Sample.bin` with `Outpost Drive.app` both **OPEN** and **CLOSED** (created Share Link on live server, woke closed `.app`, copied working URL into `NSPasteboard`, drained App Group handoff queue).
- [x] **Finder Delete Confirmation (`supportsSyncingTrash = false`):** Verified live via Finder **Cmd+Delete** on both `Disposable-Delete-Me.txt` and `Disposable-Folder`: Finder displayed *"Are you sure you want to delete '<name>'? This item will be deleted immediately. You can't undo this action."* with `[Cancel]` / red `[Delete]`; clicking **Delete** moved both cleanly into Outpost's 30-day recoverable server Trash without jamming macOS Dock Empty Trash.
- [ ] **Real Editor Saves (Obsidian, VS Code, LibreOffice):** Open a Markdown note in Obsidian and VS Code and a document in LibreOffice from **Locations → Outpost Drive**, save repeatedly, and confirm changes sync cleanly without duplicate files, broken Share Links, or uploaded `.~lock.*#` / `*~` artifacts.
- [ ] **Real Wi-Fi Offline/Reconnect & Live Light Appearance Check:** Toggle Mac Wi-Fi off, edit a file, verify eviction is refused while unsynced, toggle Wi-Fi back on to confirm automatic `NWPathMonitor` replay without running `outpost-drive sync now`, and optionally toggle macOS Appearance to Light to inspect the live popover.
- [x] **Menu-Bar UI Conflict Resolution:** Verified live on `Quarterly-Plan.md`: Finder displayed the conflict badge, the popover showed the conflict state and `Conflicts (1)` pill with side-by-side local/server preview card, and clicking **Keep both** inside the SwiftUI popover cleared the conflict badge, created `Quarterly-Plan (Conflict from tw-macbook-pro.local 2026-12-24).md` (`52 B`), restored the server version (`48 B`), and showed the green confirmation toast.
- [ ] **Manual Fallback Cleanup (only if `--keep-domain` was killed forcefully with `SIGKILL`):**
  ```bash
  "$HOME/Applications/Outpost Drive.app/Contents/MacOS/outpost-drive" logout --discard --json
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$HOME/Applications/Outpost Drive.app"
  rm -rf "$HOME/Applications/Outpost Drive.app" "$HOME/Library/Group Containers/89YC3TME7T.com.tumbleweedlabs.outpost.drive"
  ```
