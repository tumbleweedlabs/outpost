# Outpost Drive for macOS — Signed Bundle Spike & Runtime Verification (#1346)

This directory hosts the macOS 15+ native Outpost Drive implementation (Spec #1345). Before building the shared Keychain, File Provider extension, menu-bar app, and CLI packages, ticket #1346 built a minimal signed macOS bundle scaffold under [`drive/macos/spike/`](spike/) and executed live signed runtime checks against Apple's real macOS frameworks.

## Tested Environment

- **Host OS:** macOS `27.2.1` (build `26B131`, Apple Silicon `arm64`)
- **Toolchain:** Xcode `27.2` (`27B52`), Apple Swift `6.4.2`, macOS SDK `MacOSX27.2.sdk` (deployment target `macos15.0`)
- **Signing Identity:** local `Apple Development` certificate for Team ID `89YC3TME7T` (reported by Xcode `IDEProvisioningTeamByIdentifier` as `teamType = "Personal Team"`, `isFreeProvisioningTeam = 1`; `build-spike.sh` auto-discovers the first valid `Apple Development` identity unless `OUTPOST_SPIKE_SIGN_IDENTITY` is set)
- **Provisioning Profiles minted via `xcodebuild -allowProvisioningUpdates -allowProvisioningDeviceRegistration`:**
  - Wildcard Mac profile (`Mac Team Provisioning Profile: *`): grants `com.apple.application-identifier = 89YC3TME7T.*` and `keychain-access-groups = ["89YC3TME7T.*"]`
  - Explicit testing-mode profile (`89YC3TME7T.com.tumbleweedlabs.outpost.drive.spike`): grants `com.apple.developer.fileprovider.testing-mode = true` alongside `keychain-access-groups = ["89YC3TME7T.*"]`

> **macOS 15 Sequoia caveats:** These live probes ran on macOS 27.2.1 (targeting deployment target `15.0`). Three behaviors should be re-checked on a macOS 15.x machine when available:
> 1. **App Group container prompts:** macOS 15 Sequoia introduced TCC-style prompts when an app accesses another app's group container or an unprovisioned `group.*` container. Using a Team-ID-prefixed App Group (`$(TeamIdentifierPrefix)<bundle-id>`, here `89YC3TME7T.com.tumbleweedlabs.outpost.drive.spike`) produced zero prompts on macOS 27.2.1 and matches Apple's documented prompt-free macOS convention; avoid iOS-style `group.*` on macOS.
> 2. **Finder delete dialog with `supportsSyncingTrash = false`:** Apple's `NSFileProviderDomain.h` explicitly notes that when `supportsSyncingTrash = NO`, *"the system will decide how to handle the trashing operation (not guaranteed by API contract)"*. Programmatic `FileManager.default.trashItem(at:)` and POSIX delete behavior are verified below, while interactive Finder confirmation dialog UX still requires a human click in Finder (see the Human-Assisted Runbook).
> 3. **System Settings File Provider location:** On macOS 15+, File Provider extensions live under **System Settings → General → Login Items & Extensions → File Providers** (for non-testing-mode builds).

---

## Scaffold Layout

Under [`drive/macos/spike/`](spike/):

- **`OutpostDriveSpike.app`** (`com.tumbleweedlabs.outpost.drive.spike`): App Sandbox + Hardened Runtime + `network.client` + `network.server` + `files.user-selected.read-write` + Team-ID App Group + embedded Mac provisioning profile + Data Protection Keychain Access Group (and optional `com.apple.developer.fileprovider.testing-mode`).
- **`Contents/PlugIns/OutpostDriveSpikeFileProvider.appex`** (`com.tumbleweedlabs.outpost.drive.spike.file-provider`): App Sandbox + Hardened Runtime + `com.apple.fileprovider-nonui` + `NSExtensionFileProviderDocumentGroup` + restricted `NSFileProviderServiceSource` XPC (`isRestricted = true`) + `NSFileProviderCustomAction` + embedded provisioning profile + Data Protection Keychain Access Group.
- **`Contents/Helpers/outpost-drive.app`** (`com.tumbleweedlabs.outpost.drive.spike.cli`): Prefixed bundle ID per Apple TN3125, embedded Mac provisioning profile, Hardened Runtime, shared App Group, shared Data Protection Keychain Access Group (non-sandboxed).
- **`Contents/MacOS/outpost-drive`**: Bare in-bundle CLI executable inside the outer `.app` (Hardened Runtime + shared App Group, non-sandboxed, no `keychain-access-groups`), added after the live spike revealed an Apple contract collision between TN3125 nested `.app` bundles and `FileProvider.framework`'s `NSFileProviderManager` lookup (detailed below).

---

## Live Runtime Spike Results & Chosen Fallbacks

Every automated result below is asserted (exit code + JSON payload/nonce check) by [`drive/macos/spike/scripts/run-spike.sh`](spike/scripts/run-spike.sh). Standalone diagnostic experiments that are not part of the automated runner are explicitly marked as **(standalone probe)**.

| # | Spike Item | Live Result (macOS 27.2.1) | Observed Evidence & Chosen Architecture / Fallback |
|---|---|---|---|
| 1 | **Nested CLI (`Contents/Helpers/outpost-drive.app`) Data Protection Keychain (`kSecUseDataProtectionKeychain`) + App Group across `.app`, `.appex`, and CLI** | **PASS** (3-way Keychain & App Group, nonce-verified) | With embedded Mac provisioning profiles, `.app`, `.appex`, and `Contents/Helpers/outpost-drive.app` all wrote and read back the exact same unique nonce in the Data Protection Keychain (`kSecUseDataProtectionKeychain = true`, `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, `kSecAttrSynchronizable = false`, `accessGroup = 89YC3TME7T.com.tumbleweedlabs.outpost.drive.spike`) with `OSStatus 0` (`errSecSuccess`) and zero prompts. All three read/wrote the Team-ID App Group container with `NSURLIsExcludedFromBackupKey = true`. **Fallback verified end-to-end:** bare `Contents/MacOS/outpost-drive` (which receives `errSecMissingEntitlement -34018` on direct Keychain access) retrieved the real Keychain nonce stored by `.appex` over restricted `NSFileProviderServiceSource` XPC (`xpc fallback-token --expect-value`). |
| 2a | **CLI via `$PATH` symlink invoking `NSFileProviderManager` (`add`/`remove`, `getUserVisibleURL`, `NSExtensionFileProviderDocumentGroup`)** | **PARTIAL → SPLIT ARCHITECTURE + SELF-REEXEC CHOSEN** | **Two critical Apple quirks discovered and asserted by `run-spike.sh`:** (1) `Contents/Helpers/outpost-drive.app` (nested `.app` bundle) passes Data Protection Keychain + App Group + `NSFileProviderManager.domains()`, **but FAILS `NSFileProviderManager(for: domain)` instance calls** (`getUserVisibleURL`, `waitForStabilization`, `enumeratorForMaterializedItems`, `service(named:for:)`) with `NSCocoaErrorDomain(4097)` / `NSFileProviderErrorDomain(-2001)`. `FileProvider.framework` logs `NSFileProviderManager used from an application or its extension (com.tumbleweedlabs.outpost.drive.spike.cli) that doesn't contain a file provider (contains {()})` because it inspects `LSApplicationRecord` of the nearest enclosing `.app` bundle (`outpost-drive.app`). Conversely, bare **`Contents/MacOS/outpost-drive`** inside the main `.app` **PASSES `domain add`, `domain remove`, `domain list`, `getUserVisibleURL`, `waitForStabilization`, `enumeratorForMaterializedItems`, and restricted `NSFileProviderServiceSource` XPC**, while claiming `keychain-access-groups` on a bare Mach-O caused AMFI `SIGKILL` (exit `137`, **standalone probe** matching Apple TN3125), and without it Keychain returns `-34018` (asserted in `run-spike.sh`). (2) When launched via a raw `$PATH` symlink (`--no-reexec`), macOS sets `Bundle.main.bundleURL` to the symlink's directory and `Bundle.main.bundleIdentifier` to `nil`, which breaks cold `NSFileProviderManager.add(domain)` with `-2001`. Adding a 10-line `execv(resolvedPath, argv)` self-reexec on startup whenever `Bundle.main.bundleIdentifier == nil` restores `Bundle.main` in place so **plain `ln -s` `$PATH` symlinks pass cold `domain add`, `domain remove`, `domain list`, `getUserVisibleURL`, `waitForStabilization`, `enumeratorForMaterializedItems`, and restricted XPC**. **Additional findings:** `NSFileProviderManager.documentStorageURL` is `API_UNAVAILABLE(macos)` (macOS uses `NSExtensionFileProviderDocumentGroup` via `containerURL(forSecurityApplicationGroupIdentifier:)`); `fileproviderd` requires the host `.app` in `/Applications` or `~/Applications` (running from a repo `build/` path returned `-2001`, **standalone probe**). **Chosen architecture for #1348/#1349/#1356:** expose `Contents/MacOS/outpost-drive` (with self-`execv` on symlink launch) as the `$PATH`-symlinked CLI for all `NSFileProviderManager`, App Group, and restricted XPC operations, and use restricted `.appex`/`.app` XPC when mounted plus `Contents/Helpers/outpost-drive.app` as the profile-backed Data Protection Keychain helper during signed-out `login`/credential bootstrap. |
| 2b | **Calling `disconnect` and `remove` from inside `.appex`** | **PASS** (`disconnect`, `.removeAll`, and `.preserveDirtyUserData`) | Inside sandboxed `.appex`, `run-spike.sh` asserts all three succeed: `NSFileProviderManager(for: domain)?.disconnect(reason:options:[.temporary])` + `reconnect()`, `NSFileProviderManager.remove(domain, mode: .removeAll)`, and `NSFileProviderManager.remove(domain, mode: .preserveDirtyUserData)` (verified returning an on-disk preserved CloudStorage folder). **Critical quirk discovered (standalone probe + regression-guarded in `run-spike.sh`):** constructing a default `NSFileProviderDomain(identifier:displayName:)` without setting `domain.supportsSyncingTrash = false` and calling `disconnect`/`reconnect` **silently flips `supportsSyncingTrash` back to `true`** in `fileproviderd`. Setting `domain.supportsSyncingTrash = false` on every constructed domain keeps it `false` across `disconnect`/`reconnect`. Every call site in #1351/#1354/#1356 MUST use one shared domain factory. |
| 3 | **Blocking Trash gate: live delete behavior with `domain.supportsSyncingTrash = false`** | **PROGRAMMATIC PROBE PASS; HUMAN FINDER CONFIRMATION PENDING** | Apple's `NSFileProviderDomain.h` states that with `supportsSyncingTrash = NO`, *"the system will decide how to handle the trashing operation (not guaranteed by API contract)"*. With `domain.supportsSyncingTrash = false` active in `fileproviderd` and `.appex`: (1) `FileManager.default.trashItem(at:)` fails on **both** a file (`spike-delete-me.txt`) and a folder (`spike-delete-folder/`) with `NSCocoaErrorDomain(3328)` (`NSFeatureUnsupportedError`: *"couldn't be moved to the trash because the volume 'Macintosh HD' doesn't have one"*); (2) POSIX `unlink`/`rm -rf` succeeds and invokes `.appex`'s `deleteItem` (`supportsSyncingTrash=false, options=1`, zero `reparentToTrash` calls). **Blocking human check required before #1352/#1354:** run Check 1 in the Human-Assisted Runbook below to observe the live Finder UI confirmation dialog and verify that clicking Delete routes cleanly to `deleteItem` without jamming macOS Dock Empty Trash. |
| 4 | **Sandboxed `.app` reading the preserved folder returned by `NSFileProviderManager.remove(..., mode: .preserveDirtyUserData)`** | **PASS (requires security scope, content-verified)** | Created `dirty-hold-unsent.txt` (held unsynced via `.serverUnreachable` in `createItem`, observed via per-event `DispatchSource` watcher), then called `NSFileProviderManager.remove(domain, mode: .preserveDirtyUserData)` from sandboxed `OutpostDriveSpike.app`. Direct `FileManager` access failed with `EPERM` (`directReadOK = false`), while wrapping explicit `contentsOfDirectory` + `Data(contentsOf:)` in **`preservedURL.startAccessingSecurityScopedResource()`** succeeded (`securityScopeStarted = true`, `scopedReadOK = true`) and verified the exact file name and nonce bytes inside `~/Library/CloudStorage/OutpostDriveSpike-OutpostDriveSpike (<timestamp>)`. **Contract for #1351:** always acquire security scope before reading/filtering/removing `preservedLocation`, and copy genuinely dirty files into the backup-excluded App Group container (or persist a security-scoped bookmark) if preserved across restarts. |
| 5a | **Waking closed companion `.app` from sandboxed `.appex`** | **PASS via URL scheme** (`openApplication` strips args) | Confirmed `NSRunningApplication.runningApplications(withBundleIdentifier:)` was empty beforehand (`wasClosedBeforeWake = true`). Sandboxed `.appex` called `NSWorkspace.shared.open(URL(string: "outpost-drive-spike://wake?nonce=...&autoQuit=1")!)`: **PASSED** — macOS launched `OutpostDriveSpike.app`, delivered the URL to `application(_:open:)`, and `.app` wrote the wake receipt file. Calling `NSWorkspace.shared.openApplication(at:configuration:)` launched `.app`, **but LaunchServices stripped `configuration.arguments`** from the sandboxed `.appex` caller (asserted expected-fail in `run-spike.sh`). **Chosen approach for #1354:** write a hand-off record into the App Group container first, then wake the companion `.app` via custom URL scheme (`outpost-drive://...`); keep `com.apple.fileprovider-actionsui` only as a backup if a future macOS release restricts URL-scheme launch from `.appex`. |
| 5b | **App Transport Security (ATS) for loopback `http://127.0.0.1` and `http://[::1]`** | **PASS** across `.app`, `.appex`, and CLI | With zero `NSAppTransportSecurity` overrides (strict default ATS), `URLSession` reached both `http://127.0.0.1:<port>` and `http://[::1]:<port>` (`HTTP 200`) from sandboxed `.app`, sandboxed `.appex`, and CLI. No blanket `NSAllowsArbitraryLoads` or `NSAllowsLocalNetworking` exception is needed for RFC 8252 loopback OAuth or local dev servers. |
| 5c | **macOS App Group permission prompt** | **PASS (0 prompts)** | Using Team-ID-prefixed App Group `89YC3TME7T.com.tumbleweedlabs.outpost.drive.spike` across `.app`, `.appex`, and CLI produced zero OS permission prompts on macOS 27.2.1. |
| 5d | **Finder "Keep Downloaded" visibility via `enumeratorForMaterializedItems()` / extended attributes** | **MATERIALIZATION VISIBLE; PIN STATE NOT EXPOSED (manual Finder pin check pending)** | `spike-pinned.txt` (`contentPolicy = .downloadEagerlyAndKeepDownloaded`) materialized automatically (`isDataless = false`, `allocatedBytes = 4096`), while lazy `spike-hello.txt` stayed dataless (`SF_DATALESS` `0x40000000` + `UF_COMPRESSED`, `allocatedBytes = 0`) until read. However: (1) `enumeratorForMaterializedItems()` reported `contentPolicy = 0` (`.inherited`) for **both** `spike-pinned.txt` and on-demand-read `spike-hello.txt`; (2) APFS flags (`flagsRaw = 64`) and extended attributes (`com.apple.FinderInfo` only) were identical on both materialized files. **Chosen design for #1351/#1353:** use `enumeratorForMaterializedItems()` as OS-truth for materialized disk usage / global Free Up Space, and keep Outpost's own durable `Available Offline` marks in the backup-excluded App Group container. Run Check 2 in the Human-Assisted Runbook below to verify whether Finder's manual right-click **Keep Downloaded** adds any extra xattr. |
| 5e | **`com.apple.developer.fileprovider.testing-mode` on Apple Development profile (`89YC3TME7T`)** | **PASS (GRANTED)** | `xcodebuild -allowProvisioningUpdates -allowProvisioningDeviceRegistration` automatically minted an explicit Mac Development provisioning profile for Team `89YC3TME7T` containing `<key>com.apple.developer.fileprovider.testing-mode</key><true/>`. Registering a domain with `domain.testingModes = [.alwaysEnabled]` immediately set `userEnabled = true` and mounted `~/Library/CloudStorage/OutpostDriveSpike-OutpostDriveSpike` with zero System Settings approval. This unlocks automated local signed tests in #1357. |

---

## Automated Commands (Zero `sleep` Waits)

All scripted assertions and Swift tests use synchronous socket binding, `NSFileProviderManager.waitForStabilization()`, and kernel `DispatchSource.makeFileSystemObjectSource` directory watchers over atomic per-event files — zero `time.Sleep`, `Thread.sleep`, `Task.sleep`, or shell `sleep` calls.

```bash
# 1. Run pure-Swift SpikeCore, directory-watcher, and plist/entitlement contract tests
swift test --package-path drive/macos/spike

# 2. Build and sign the full bundle scaffold (auto-detects valid unexpired macOS profiles)
./drive/macos/spike/scripts/build-spike.sh --require-profiles --testing-mode

# 3. Run the 14-step automated live runtime spike suite on macOS (cleans up ~/Applications on exit)
./drive/macos/spike/scripts/run-spike.sh
```

---

## Human-Assisted Runbook

### 1. One-Time Apple Provisioning Profile Setup (Team ID `89YC3TME7T`)

If running on a fresh Mac that does not yet have macOS Development provisioning profiles cached in `~/Library/Developer/Xcode/UserData/Provisioning Profiles/`:

1. Confirm Xcode is signed in to the Apple account for Team `89YC3TME7T` (**Xcode → Settings → Accounts**) and a valid `Apple Development` certificate exists (`security find-identity -v -p codesigning`).
2. Generate the spike Xcode project and let Xcode register this Mac and mint the macOS Development provisioning profiles automatically (including `keychain-access-groups` and `com.apple.developer.fileprovider.testing-mode`):
   ```bash
   python3 drive/macos/spike/scripts/generate-xcodeproj.py --testing-mode
   xcodebuild \
     -project drive/macos/spike/build/xcode/OutpostDriveSpike.xcodeproj \
     -scheme OutpostDriveSpike \
     -configuration Debug \
     -destination "platform=macOS" \
     -derivedDataPath "$PWD/drive/macos/spike/build/xcode/DerivedData" \
     -allowProvisioningUpdates \
     -allowProvisioningDeviceRegistration \
     build
   ```
3. Verify the generated profile(s) grant the expected entitlements, then run the profile-backed build:
   ```bash
   for p in "$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles/"*.provisionprofile; do
     echo "=== $(basename "$p") ==="
     security cms -D -i "$p" 2>/dev/null | plutil -extract Entitlements xml1 -o - -
   done
   ./drive/macos/spike/scripts/build-spike.sh --require-profiles --testing-mode
   ```
   (`codesign --verify --deep --strict` validates signature integrity; `build-spike.sh` validates profile expiry, Team ID, `keychain-access-groups`, and `com.apple.developer.fileprovider.testing-mode` before embedding.)

> If using manual profiles from the Apple Developer Portal instead, download the Mac App Development `.provisionprofile` files for `com.tumbleweedlabs.outpost.drive.spike`, `.file-provider`, and `.cli` (or a wildcard `89YC3TME7T.*` profile) into `drive/macos/spike/profiles/` (gitignored) and run `build-spike.sh --require-profiles`.

### 2. System Settings Approval (Non-Testing-Mode Builds Only)

When testing without `--testing-mode` (`./drive/macos/spike/scripts/run-spike.sh --no-testing-mode --keep-domain`):

1. Open **System Settings → General → Login Items & Extensions → File Providers**.
2. Toggle **Outpost Drive Spike** ON.
3. Confirm activation from Terminal:
   ```bash
   drive/macos/spike/build/bin/outpost-drive domain list
   # Expected: outpost-drive-spike-domain(trash=false,userEnabled=true,disconnected=false)
   ```

### 3. Interactive Finder Checks (Blocking Trash Gate, Keep Downloaded, Copy Share Link)

Mount the spike domain with a fresh catalog (`spike-hello.txt`, `spike-pinned.txt`, `spike-delete-me.txt`, and `spike-delete-folder/`) and keep it mounted for Finder inspection:

```bash
./drive/macos/spike/scripts/run-spike.sh --keep-domain
open "$HOME/Library/CloudStorage/OutpostDriveSpike-OutpostDriveSpike"
```

1. **Blocking Trash Gate (`supportsSyncingTrash = false`):**
   - In Terminal, arm the zero-sleep event watcher before deleting:
     ```bash
     drive/macos/spike/build/bin/outpost-drive watch-event --clear --category deleteItem --timeout 60
     ```
   - In Finder, select `spike-delete-me.txt` (and then `spike-delete-folder`) and press **Cmd+Delete** (or right-click → **Move to Trash** / **Delete Immediately**).
   - **Record:** the exact macOS dialog wording shown by Finder, whether clicking Delete completes cleanly without jamming macOS Dock Empty Trash, and confirm the Terminal watcher prints `Observed event deleteItem on item spike-delete-me` (with zero `reparentToTrash` events in `outpost-drive xpc events`).
2. **Finder "Keep Downloaded" pin-state check:**
   - `--keep-domain` resets `spike-state/` so `spike-hello.txt` starts fresh and dataless. Confirm it is dataless first, then right-click `spike-hello.txt` in Finder → **Keep Downloaded**:
     ```bash
     drive/macos/spike/build/bin/outpost-drive inspect "$HOME/Library/CloudStorage/OutpostDriveSpike-OutpostDriveSpike/spike-hello.txt"
     # Right-click spike-hello.txt -> Keep Downloaded in Finder, then re-run:
     drive/macos/spike/build/bin/outpost-drive inspect "$HOME/Library/CloudStorage/OutpostDriveSpike-OutpostDriveSpike/spike-hello.txt"
     drive/macos/spike/build/bin/outpost-drive domain materialized
     ```
   - **Record:** whether Finder adds any extra xattr (beyond `com.apple.FinderInfo`) or changes `contentPolicy` when manually pinned via Finder.
3. **Finder right-click "Copy Share Link (Spike)" when companion `.app` is closed:**
   - Ensure `OutpostDriveSpike.app` is not running (`pkill -x OutpostDriveSpike || true`).
   - Arm the zero-sleep watcher (clearing prior events first):
     ```bash
     drive/macos/spike/build/bin/outpost-drive watch-event --clear --category performAction-wake --timeout 60
     ```
   - In Finder, right-click `spike-pinned.txt` → **Copy Share Link (Spike)**.
   - Confirm the watcher reports `Wake succeeded` (and `OutpostDriveSpike.app` launched and wrote a wake receipt).

### 4. Cleanup After Manual Finder Checks

```bash
"$HOME/Applications/OutpostDriveSpike.app/Contents/MacOS/OutpostDriveSpike" --probe domain-remove-all
"$HOME/Applications/OutpostDriveSpike.app/Contents/MacOS/OutpostDriveSpike" --probe keychain-delete
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$HOME/Applications/OutpostDriveSpike.app"
rm -rf "$HOME/Applications/OutpostDriveSpike.app" "$HOME/Library/Group Containers/89YC3TME7T.com.tumbleweedlabs.outpost.drive.spike"
```
