#!/usr/bin/env bash
set -euo pipefail

# Zero-sleep automated macOS runtime spike runner for Outpost Drive (#1346).
# Uses observable events, DispatchSource filesystem watchers on per-event files,
# and NSFileProviderManager.waitForStabilization() — zero sleep/time.Sleep waits.
# Every assertion is checked explicitly; any unexpected failure exits non-zero.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SPIKE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
BUILD_DIR="${OUTPOST_SPIKE_BUILD_DIR:-$SPIKE_DIR/build}"
INSTALL_DIR="${OUTPOST_SPIKE_INSTALL_DIR:-$HOME/Applications}"
TEAM_ID="${OUTPOST_SPIKE_TEAM_ID:-89YC3TME7T}"
APP_BUNDLE_ID="${OUTPOST_SPIKE_APP_BUNDLE_ID:-com.tumbleweedlabs.outpost.drive.spike}"
APP_GROUP_ID="${TEAM_ID}.${APP_BUNDLE_ID}"
EXT_BUNDLE_ID="${APP_BUNDLE_ID}.file-provider"
APP_BUNDLE="$INSTALL_DIR/OutpostDriveSpike.app"
SKIP_BUILD="0"
TESTING_MODE="1"
KEEP_DOMAIN="0"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-build) SKIP_BUILD="1"; shift ;;
    --no-testing-mode) TESTING_MODE="0"; shift ;;
    --keep-domain) KEEP_DOMAIN="1"; shift ;;
    --install-dir) INSTALL_DIR="$2"; APP_BUNDLE="$INSTALL_DIR/OutpostDriveSpike.app"; shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

PASS_COUNT=0
FAIL_COUNT=0

assert_pass() {
  local label="$1"
  shift
  local out rc
  set +e
  out="$("$@" 2>&1)"
  rc=$?
  set -e
  echo "$out"
  if [[ "$rc" -eq 0 ]]; then
    PASS_COUNT=$((PASS_COUNT + 1))
    echo "  [ASSERT PASS] $label"
  else
    FAIL_COUNT=$((FAIL_COUNT + 1))
    echo "  [ASSERT FAIL] $label (exit=$rc)" >&2
  fi
}

assert_expected_fail() {
  local label="$1"
  local pattern="$2"
  shift 2
  local out rc
  set +e
  out="$("$@" 2>&1)"
  rc=$?
  set -e
  echo "$out"
  if [[ "$rc" -ne 0 ]] && grep -qE -- "$pattern" <<< "$out"; then
    PASS_COUNT=$((PASS_COUNT + 1))
    echo "  [ASSERT PASS (expected-fail)] $label"
  else
    FAIL_COUNT=$((FAIL_COUNT + 1))
    echo "  [ASSERT FAIL] $label (expected non-zero exit matching '$pattern', got exit=$rc)" >&2
  fi
}

if [[ "$SKIP_BUILD" == "0" ]]; then
  if [[ "$TESTING_MODE" == "1" ]]; then
    "$SCRIPT_DIR/build-spike.sh" --require-profiles --testing-mode
  else
    "$SCRIPT_DIR/build-spike.sh"
  fi
fi

# macOS fileproviderd requires the containing .app to reside in /Applications or ~/Applications.
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
mkdir -p "$INSTALL_DIR" "$BUILD_DIR/bin"
"$LSREGISTER" -u "$BUILD_DIR/OutpostDriveSpike.app" >/dev/null 2>&1 || true
if [[ -d "$APP_BUNDLE" ]]; then
  "$LSREGISTER" -u "$APP_BUNDLE" >/dev/null 2>&1 || true
  rm -rf "$APP_BUNDLE"
fi
ditto "$BUILD_DIR/OutpostDriveSpike.app" "$APP_BUNDLE"
rm -rf "$HOME/Library/Group Containers/$APP_GROUP_ID/spike-state"

APP_BIN="$APP_BUNDLE/Contents/MacOS/OutpostDriveSpike"
EXT_BUNDLE="$APP_BUNDLE/Contents/PlugIns/OutpostDriveSpikeFileProvider.appex"
ln -sfn "$APP_BUNDLE/Contents/MacOS/outpost-drive" "$BUILD_DIR/bin/outpost-drive"
ln -sfn "$APP_BUNDLE/Contents/Helpers/outpost-drive.app/Contents/MacOS/outpost-drive" "$BUILD_DIR/bin/outpost-drive-helper"
export PATH="$BUILD_DIR/bin:$PATH"

echo "================================================================"
echo "Outpost Drive macOS Runtime Spike (#1346)"
echo "macOS         : $(sw_vers -productVersion) ($(sw_vers -buildVersion))"
echo "App Bundle    : $APP_BUNDLE"
echo "In-App CLI    : $(command -v outpost-drive) -> $(readlink "$(command -v outpost-drive)")"
echo "Nested Helper : $(command -v outpost-drive-helper) -> $(readlink "$(command -v outpost-drive-helper)")"
echo "================================================================"

echo ""
echo "[1/14] Register bundle with LaunchServices (-f -R -trusted) & pluginkit"
"$LSREGISTER" -f -R -trusted "$APP_BUNDLE"
pluginkit -a "$EXT_BUNDLE"
pluginkit -e use -i "$EXT_BUNDLE_ID" || true
pluginkit -m -i "$EXT_BUNDLE_ID" -A -D -v

echo ""
echo "[2/14] CLI identity through \$PATH symlink (raw --no-reexec vs self-reexec)"
assert_expected_fail "nested helper via raw \$PATH symlink (--no-reexec) has nil Bundle.main.bundleIdentifier" '"bundleID" : "<nil>"' outpost-drive-helper whoami --no-reexec
assert_pass "nested helper via \$PATH symlink with self-reexec resolves prefixed bundle ID" outpost-drive-helper whoami
assert_expected_fail "in-app CLI via raw \$PATH symlink (--no-reexec) has nil Bundle.main.bundleIdentifier" '"bundleID" : "<nil>"' outpost-drive whoami --no-reexec
assert_expected_fail "in-app CLI via \$PATH symlink with self-reexec resolves outer app bundle ID" '"bundleID" : "com.tumbleweedlabs.outpost.drive.spike"' outpost-drive whoami

echo ""
echo "[3/14] App Group read/write (.app + nested CLI + in-app CLI)"
NONCE="spike-$(date +%s)-$$"
assert_pass ".app App Group write/read" "$APP_BIN" --probe appgroup --nonce "app-$NONCE"
assert_pass "nested CLI App Group write/read" outpost-drive-helper appgroup --nonce "helper-$NONCE"
assert_pass "in-app CLI App Group write/read" outpost-drive appgroup --nonce "cli-$NONCE"

echo ""
echo "[4/14] Data Protection Keychain (.app <-> nested CLI, value-verified; bare CLI gets -34018)"
assert_pass ".app Keychain write" "$APP_BIN" --probe keychain-write --nonce "kc-app-$NONCE"
assert_pass "nested CLI Keychain read matches .app nonce" outpost-drive-helper keychain read --expect-value "kc-app-$NONCE"
assert_pass "nested CLI Keychain write" outpost-drive-helper keychain write --nonce "kc-helper-$NONCE"
assert_pass ".app Keychain read matches nested CLI nonce" "$APP_BIN" --probe keychain-read --expect-value "kc-helper-$NONCE"
assert_expected_fail "bare in-app CLI without keychain-access-groups gets errSecMissingEntitlement (-34018)" "-34018" outpost-drive keychain read

echo ""
echo "[5/14] Loopback ATS (http://127.0.0.1 & http://[::1]) in .app + CLI"
assert_pass ".app strict ATS loopback IPv4+IPv6" "$APP_BIN" --probe ats
assert_pass "CLI strict ATS loopback IPv4+IPv6" outpost-drive ats

echo ""
echo "[6/14] CLI via \$PATH symlink: domain add + remove (non-testing), then active domain mount"
"$APP_BIN" --probe domain-remove-all >/dev/null 2>&1 || true
assert_pass "in-app CLI via \$PATH symlink calls domain add" outpost-drive domain add --supports-trash=false
assert_pass "in-app CLI via \$PATH symlink lists added domain" outpost-drive domain list
assert_pass "in-app CLI via \$PATH symlink calls domain remove" outpost-drive domain remove --mode removeAll

if [[ "$TESTING_MODE" == "1" ]]; then
  assert_pass ".app registers active testing-mode domain (supportsSyncingTrash=false)" "$APP_BIN" --probe domain-add --supports-trash=false --testing-mode
else
  assert_pass ".app registers domain (supportsSyncingTrash=false)" "$APP_BIN" --probe domain-add --supports-trash=false
fi
assert_pass "in-app CLI lists active domain" outpost-drive domain list
assert_pass "nested helper lists active domain (class method works)" outpost-drive-helper domain list
assert_expected_fail "nested helper fails NSFileProviderManager(for:) getUserVisibleURL (4097/-2001)" "4097|-2001" outpost-drive-helper domain url
assert_expected_fail "nested helper fails restricted XPC (-2001)" "-2001" outpost-drive-helper xpc ping

URL_JSON="$(outpost-drive domain url)"
echo "$URL_JSON"
MOUNT_PATH="$(python3 -c 'import json,sys; print(json.loads(sys.stdin.read()).get("metadata",{}).get("url",""))' <<< "$URL_JSON")"
if [[ -n "$MOUNT_PATH" ]]; then
  PASS_COUNT=$((PASS_COUNT + 1))
  echo "  [ASSERT PASS] in-app CLI getUserVisibleURL -> $MOUNT_PATH"
else
  FAIL_COUNT=$((FAIL_COUNT + 1))
  echo "  [ASSERT FAIL] in-app CLI getUserVisibleURL returned empty path" >&2
fi
assert_pass "in-app CLI NSExtensionFileProviderDocumentGroup access" outpost-drive domain docgroup
assert_pass "in-app CLI waitForStabilization" outpost-drive domain stabilize

echo ""
echo "[7/14] Restricted NSFileProviderServiceSource XPC from CLI -> .appex (AppGroup, 3-way Keychain, ATS, real XPC token handoff)"
assert_pass "XPC ping to .appex" outpost-drive xpc ping
assert_pass ".appex App Group write/read" outpost-drive xpc appgroup --nonce "appex-$NONCE"
assert_pass ".appex Keychain read matches nested CLI nonce" outpost-drive xpc keychain --expect-value "kc-helper-$NONCE"
assert_pass ".appex Keychain write" outpost-drive xpc keychain --write-nonce "kc-appex-$NONCE"
assert_pass ".app Keychain read matches .appex nonce" "$APP_BIN" --probe keychain-read --expect-value "kc-appex-$NONCE"
assert_pass "nested CLI Keychain read matches .appex nonce" outpost-drive-helper keychain read --expect-value "kc-appex-$NONCE"
assert_pass "bare CLI receives real Keychain token over restricted XPC fallback" outpost-drive xpc fallback-token --expect-value "kc-appex-$NONCE"
assert_pass ".appex strict ATS loopback IPv4+IPv6" outpost-drive xpc ats

echo ""
echo "[8/14] Waking closed companion .app from sandboxed .appex (urlScheme PASS vs bundleURL stripped args)"
pkill -x OutpostDriveSpike >/dev/null 2>&1 || true
assert_pass ".appex wakes closed .app via custom URL scheme" outpost-drive xpc wake-app --mode urlScheme --timeout 10
pkill -x OutpostDriveSpike >/dev/null 2>&1 || true
assert_expected_fail ".appex openApplication(bundleURL) strips arguments from sandboxed caller" '"wakeReceiptObserved" : "false"' outpost-drive xpc wake-app --mode bundleURL --timeout 3
pkill -x OutpostDriveSpike >/dev/null 2>&1 || true

echo ""
echo "[9/14] Calling NSFileProviderManager.disconnect (.app + .appex) & verifying supportsSyncingTrash stays false"
assert_pass ".app disconnect(.temporary) + reconnect" "$APP_BIN" --probe domain-disconnect
assert_pass ".appex self-disconnect + reconnect" outpost-drive xpc self-disconnect
assert_pass "waitForStabilization after disconnect/reconnect" outpost-drive domain stabilize
LIST_AFTER_DISC="$(outpost-drive domain list)"
echo "$LIST_AFTER_DISC"
if grep -q 'trash=false' <<< "$LIST_AFTER_DISC"; then
  PASS_COUNT=$((PASS_COUNT + 1))
  echo "  [ASSERT PASS] supportsSyncingTrash stayed false after disconnect/reconnect"
else
  FAIL_COUNT=$((FAIL_COUNT + 1))
  echo "  [ASSERT FAIL] supportsSyncingTrash flipped after disconnect/reconnect" >&2
fi

echo ""
echo "[10/14] Materialized enumeration & APFS dataless/xattr inspection"
assert_pass "inspect lazy spike-hello.txt before read" outpost-drive inspect "$MOUNT_PATH/spike-hello.txt"
assert_pass "inspect eager spike-pinned.txt" outpost-drive inspect "$MOUNT_PATH/spike-pinned.txt"
assert_pass "materialized set before reading spike-hello.txt" outpost-drive domain materialized
cat "$MOUNT_PATH/spike-hello.txt" >/dev/null
assert_pass "waitForStabilization after reading spike-hello.txt" outpost-drive domain stabilize
assert_pass "inspect spike-hello.txt after read" outpost-drive inspect "$MOUNT_PATH/spike-hello.txt"
assert_pass "materialized set after reading spike-hello.txt" outpost-drive domain materialized

echo ""
echo "[11/14] Trash gate (FileManager.trashItem vs POSIX unlink on file + folder with supportsSyncingTrash=false)"
TRASH_FILE_OUT="$(swift -e '
import Foundation
let url = URL(fileURLWithPath: CommandLine.arguments[1])
do {
    var resulting: NSURL?
    try FileManager.default.trashItem(at: url, resultingItemURL: &resulting)
    print("trashItem SUCCEEDED resulting=\(resulting?.path ?? "<nil>")")
    exit(0)
} catch {
    let ns = error as NSError
    print("trashItem FAILED domain=\(ns.domain) code=\(ns.code) desc=\(ns.localizedDescription)")
    exit(1)
}
' "$MOUNT_PATH/spike-delete-me.txt" 2>&1 || true)"
echo "$TRASH_FILE_OUT"
if grep -q "code=3328" <<< "$TRASH_FILE_OUT"; then
  PASS_COUNT=$((PASS_COUNT + 1))
  echo "  [ASSERT PASS] FileManager.trashItem(file) returned NSCocoaErrorDomain(3328)"
else
  FAIL_COUNT=$((FAIL_COUNT + 1))
  echo "  [ASSERT FAIL] Expected FileManager.trashItem(file) code=3328" >&2
fi

TRASH_DIR_OUT="$(swift -e '
import Foundation
let url = URL(fileURLWithPath: CommandLine.arguments[1])
do {
    var resulting: NSURL?
    try FileManager.default.trashItem(at: url, resultingItemURL: &resulting)
    print("trashItem(dir) SUCCEEDED resulting=\(resulting?.path ?? "<nil>")")
    exit(0)
} catch {
    let ns = error as NSError
    print("trashItem(dir) FAILED domain=\(ns.domain) code=\(ns.code) desc=\(ns.localizedDescription)")
    exit(1)
}
' "$MOUNT_PATH/spike-delete-folder" 2>&1 || true)"
echo "$TRASH_DIR_OUT"
if grep -q "code=3328" <<< "$TRASH_DIR_OUT"; then
  PASS_COUNT=$((PASS_COUNT + 1))
  echo "  [ASSERT PASS] FileManager.trashItem(folder) returned NSCocoaErrorDomain(3328)"
else
  FAIL_COUNT=$((FAIL_COUNT + 1))
  echo "  [ASSERT FAIL] Expected FileManager.trashItem(folder) code=3328" >&2
fi

rm -f "$MOUNT_PATH/spike-hello.txt"
rm -rf "$MOUNT_PATH/spike-delete-folder"
assert_pass "waitForStabilization after POSIX delete" outpost-drive domain stabilize
assert_pass "appex received deleteItem event (supportsSyncingTrash=false)" outpost-drive watch-event --category deleteItem --timeout 5

echo ""
echo "[12/14] Sandboxed .app reading preserved folder from remove(..., mode: .preserveDirtyUserData)"
printf 'unsent-offline-edit-%s\n' "$NONCE" > "$MOUNT_PATH/dirty-hold-unsent.txt"
assert_pass "appex held dirty-hold-unsent.txt via .serverUnreachable" outpost-drive watch-event --category createItem-held-dirty --timeout 10
assert_pass "sandboxed .app read dirty-hold-unsent.txt from preservedLocation via security scope" "$APP_BIN" --probe domain-remove-preserve --expect-file "dirty-hold-unsent.txt" --expect-content "unsent-offline-edit-$NONCE"

echo ""
echo "[13/14] Calling NSFileProviderManager.remove (.removeAll AND .preserveDirtyUserData) from inside .appex"
assert_pass "re-add domain for .appex self-remove (.removeAll)" "$APP_BIN" --probe domain-add --supports-trash=false --testing-mode
assert_pass "stabilize before .appex self-remove (.removeAll)" outpost-drive domain stabilize
assert_pass ".appex self-remove (.removeAll)" outpost-drive xpc self-remove --mode removeAll

assert_pass "re-add domain for .appex self-remove (.preserveDirtyUserData)" "$APP_BIN" --probe domain-add --supports-trash=false --testing-mode
assert_pass "stabilize before dirty write for .appex self-remove" outpost-drive domain stabilize
URL_JSON_2="$(outpost-drive domain url)"
MOUNT_PATH_2="$(python3 -c 'import json,sys; print(json.loads(sys.stdin.read()).get("metadata",{}).get("url",""))' <<< "$URL_JSON_2")"
rm -rf "$HOME/Library/Group Containers/$APP_GROUP_ID/spike-state/events"
printf 'dirty-appex-remove-%s\n' "$NONCE" > "$MOUNT_PATH_2/dirty-hold-appex.txt"
assert_pass "appex held dirty-hold-appex.txt" outpost-drive watch-event --category createItem-held-dirty --timeout 10
SELF_PRESERVE_OUT="$(outpost-drive xpc self-remove --mode preserveDirtyUserData)"
echo "$SELF_PRESERVE_OUT"
PRESERVED_PATH_2="$(python3 -c 'import json,sys; print(json.loads(sys.stdin.read()).get("metadata",{}).get("preservedLocation",""))' <<< "$SELF_PRESERVE_OUT")"
if [[ -n "$PRESERVED_PATH_2" && "$PRESERVED_PATH_2" != "<nil>" && -d "$PRESERVED_PATH_2" ]]; then
  PASS_COUNT=$((PASS_COUNT + 1))
  echo "  [ASSERT PASS] .appex self-remove(.preserveDirtyUserData) preserved folder at $PRESERVED_PATH_2"
  rm -rf "$PRESERVED_PATH_2"
else
  FAIL_COUNT=$((FAIL_COUNT + 1))
  echo "  [ASSERT FAIL] .appex self-remove(.preserveDirtyUserData) did not produce preserved folder" >&2
fi

echo ""
echo "[14/14] Cleanup / optional interactive Finder domain mount"
"$APP_BIN" --probe keychain-delete >/dev/null 2>&1 || true

if [[ "$KEEP_DOMAIN" == "1" ]]; then
  echo "[Post] Resetting fresh virtual catalog & mounting domain for interactive Finder checks (--keep-domain)"
  rm -rf "$HOME/Library/Group Containers/$APP_GROUP_ID/spike-state"
  if [[ "$TESTING_MODE" == "1" ]]; then
    "$APP_BIN" --probe domain-add --supports-trash=false --testing-mode
  else
    "$APP_BIN" --probe domain-add --supports-trash=false
  fi
  outpost-drive domain url
else
  "$APP_BIN" --probe domain-remove-all >/dev/null 2>&1 || true
  "$LSREGISTER" -u "$APP_BUNDLE" >/dev/null 2>&1 || true
  rm -rf "$APP_BUNDLE" "$HOME/Library/Group Containers/$APP_GROUP_ID"
fi

echo ""
echo "================================================================"
echo "Spike assertions summary: PASS=$PASS_COUNT FAIL=$FAIL_COUNT"
echo "================================================================"
if [[ "$FAIL_COUNT" -ne 0 ]]; then
  exit 1
fi
