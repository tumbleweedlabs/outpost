#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SPIKE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
BUILD_DIR="${OUTPOST_SPIKE_BUILD_DIR:-$SPIKE_DIR/build}"
TEAM_ID="${OUTPOST_SPIKE_TEAM_ID:-89YC3TME7T}"
APP_BUNDLE_ID="${OUTPOST_SPIKE_APP_BUNDLE_ID:-com.tumbleweedlabs.outpost.drive.spike}"
SIGN_IDENTITY="${OUTPOST_SPIKE_SIGN_IDENTITY:-}"
PROFILE_MODE="auto"
TESTING_MODE="0"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --require-profiles) PROFILE_MODE="require"; shift ;;
    --no-profiles) PROFILE_MODE="none"; shift ;;
    --testing-mode) TESTING_MODE="1"; shift ;;
    --sign-identity) SIGN_IDENTITY="$2"; shift 2 ;;
    --team-id) TEAM_ID="$2"; shift 2 ;;
    --bundle-id) APP_BUNDLE_ID="$2"; shift 2 ;;
    --build-dir) BUILD_DIR="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$SIGN_IDENTITY" ]]; then
  SIGN_IDENTITY="$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"Apple Development:\([^"]*\)".*/Apple Development:\1/p' | head -n 1 || true)"
fi
if [[ -z "$SIGN_IDENTITY" ]]; then
  echo "ERROR: No valid 'Apple Development' signing identity found. Set OUTPOST_SPIKE_SIGN_IDENTITY or pass --sign-identity." >&2
  exit 1
fi

ARCH="$(uname -m)"
SDK_PATH="$(xcrun --show-sdk-path --sdk macosx)"
TARGET="${ARCH}-apple-macos15.0"

echo "==> Building OutpostDriveSpike scaffold"
echo "    Arch/Target : $TARGET"
echo "    SDK         : $SDK_PATH"
echo "    Team ID     : $TEAM_ID"
echo "    Bundle ID   : $APP_BUNDLE_ID"
echo "    Identity    : $SIGN_IDENTITY"

mkdir -p "$BUILD_DIR/obj" "$BUILD_DIR/entitlements" "$BUILD_DIR/bin"

expand_template() {
  local src="$1"
  local dst="$2"
  sed \
    -e "s|__TEAM_ID__|${TEAM_ID}|g" \
    -e "s|__APP_BUNDLE_ID__|${APP_BUNDLE_ID}|g" \
    "$src" > "$dst"
}

find_macos_profile() {
  local target_bundle="$1"
  local require_testing="$2"
  local expected_app_id="${TEAM_ID}.${target_bundle}"
  local required_kc_group="${TEAM_ID}.${APP_BUNDLE_ID}"
  local search_dirs=(
    "$SPIKE_DIR/profiles"
    "$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"
    "$HOME/Library/MobileDevice/Provisioning Profiles"
  )
  local wildcard_match=""
  for dir in "${search_dirs[@]}"; do
    [[ -d "$dir" ]] || continue
    for prof in "$dir"/*.provisionprofile "$dir"/*.mobileprovision; do
      [[ -f "$prof" ]] || continue
      local tmp_plist="$BUILD_DIR/obj/profile-inspect.plist"
      if ! security cms -D -i "$prof" > "$tmp_plist" 2>/dev/null; then
        continue
      fi
      local match_kind
      match_kind="$(python3 - "$tmp_plist" "$TEAM_ID" "$expected_app_id" "$required_kc_group" "$require_testing" <<'PY'
import datetime, plistlib, sys

plist_path, team_id, expected_app_id, required_kc_group, require_testing = sys.argv[1:6]
with open(plist_path, "rb") as f:
    data = plistlib.load(f)

# Must be a macOS profile
platforms = [str(p).lower() for p in data.get("Platform", [])]
if not any(p in ("osx", "macos") for p in platforms):
    sys.exit(0)

# Must not be expired
exp = data.get("ExpirationDate")
if isinstance(exp, datetime.datetime):
    now = datetime.datetime.now(datetime.timezone.utc)
    if exp.tzinfo is None:
        exp = exp.replace(tzinfo=datetime.timezone.utc)
    if exp <= now:
        sys.exit(0)

# Must belong to TEAM_ID
teams = data.get("TeamIdentifier", [])
if team_id not in teams:
    sys.exit(0)

ent = data.get("Entitlements", {})

# Must cover required keychain-access-groups
kc_groups = ent.get("keychain-access-groups", [])
kc_ok = any(g == required_kc_group or g == f"{team_id}.*" for g in kc_groups)
if not kc_ok:
    sys.exit(0)

# If testing mode is required, the profile MUST grant com.apple.developer.fileprovider.testing-mode
if require_testing == "1" and ent.get("com.apple.developer.fileprovider.testing-mode") is not True:
    sys.exit(0)

app_id = ent.get("com.apple.application-identifier") or ent.get("application-identifier") or ""
if app_id == expected_app_id:
    print("exact")
elif app_id == f"{team_id}.*":
    print("wildcard")
PY
)"
      if [[ "$match_kind" == "exact" ]]; then
        echo "$prof"
        return 0
      elif [[ "$match_kind" == "wildcard" && -z "$wildcard_match" ]]; then
        wildcard_match="$prof"
      fi
    done
  done
  if [[ -n "$wildcard_match" ]]; then
    echo "$wildcard_match"
    return 0
  fi
  return 1
}

APP_PROFILE=""
EXT_PROFILE=""
CLI_PROFILE=""
if [[ "$PROFILE_MODE" != "none" ]]; then
  APP_PROFILE="$(find_macos_profile "$APP_BUNDLE_ID" "$TESTING_MODE" || true)"
  EXT_PROFILE="$(find_macos_profile "${APP_BUNDLE_ID}.file-provider" "0" || true)"
  CLI_PROFILE="$(find_macos_profile "${APP_BUNDLE_ID}.cli" "0" || true)"
fi

USE_PROFILES="0"
if [[ -n "$APP_PROFILE" && -n "$EXT_PROFILE" && -n "$CLI_PROFILE" ]]; then
  USE_PROFILES="1"
  echo "    Profiles    : FOUND valid macOS provisioning profiles for .app, .appex, and nested CLI"
  echo "      .app   : $APP_PROFILE"
  echo "      .appex : $EXT_PROFILE"
  echo "      CLI    : $CLI_PROFILE"
elif [[ "$PROFILE_MODE" == "require" || "$TESTING_MODE" == "1" ]]; then
  echo "ERROR: Required macOS provisioning profile(s) missing (testing_mode=$TESTING_MODE)." >&2
  echo "  .app   (${TEAM_ID}.${APP_BUNDLE_ID}, testing_mode=$TESTING_MODE): ${APP_PROFILE:-MISSING}" >&2
  echo "  .appex (${TEAM_ID}.${APP_BUNDLE_ID}.file-provider): ${EXT_PROFILE:-MISSING}" >&2
  echo "  CLI    (${TEAM_ID}.${APP_BUNDLE_ID}.cli): ${CLI_PROFILE:-MISSING}" >&2
  echo "Run the provisioning profile setup steps in drive/macos/README.md or omit --testing-mode / --require-profiles." >&2
  exit 1
else
  echo "    Profiles    : NOT FOUND for all 3 macOS targets (using unrestricted Team-ID App Group + Hardened Runtime entitlements)"
  echo "      .app   : ${APP_PROFILE:-missing}"
  echo "      .appex : ${EXT_PROFILE:-missing}"
  echo "      CLI    : ${CLI_PROFILE:-missing}"
fi

# 1. Compile SpikeCore as a Swift module + object
echo "==> Compiling SpikeCore module"
CORE_SOURCES=("$SPIKE_DIR"/Sources/SpikeCore/*.swift)
swiftc \
  -sdk "$SDK_PATH" \
  -target "$TARGET" \
  -swift-version 6 \
  -parse-as-library \
  -whole-module-optimization \
  -module-name SpikeCore \
  -emit-module \
  -emit-module-path "$BUILD_DIR/obj/SpikeCore.swiftmodule" \
  -emit-object \
  -o "$BUILD_DIR/obj/SpikeCore.o" \
  "${CORE_SOURCES[@]}"

# Also build an application-extension-safe object for .appex
swiftc \
  -sdk "$SDK_PATH" \
  -target "$TARGET" \
  -swift-version 6 \
  -parse-as-library \
  -whole-module-optimization \
  -application-extension \
  -module-name SpikeCore \
  -emit-object \
  -o "$BUILD_DIR/obj/SpikeCoreAppEx.o" \
  "${CORE_SOURCES[@]}"

# 2. Assemble bundle layout
APP_BUNDLE="$BUILD_DIR/OutpostDriveSpike.app"
EXT_BUNDLE="$APP_BUNDLE/Contents/PlugIns/OutpostDriveSpikeFileProvider.appex"
CLI_BUNDLE="$APP_BUNDLE/Contents/Helpers/outpost-drive.app"

rm -rf "$APP_BUNDLE"
mkdir -p \
  "$APP_BUNDLE/Contents/MacOS" \
  "$EXT_BUNDLE/Contents/MacOS" \
  "$CLI_BUNDLE/Contents/MacOS"

# 3. Compile .app
echo "==> Compiling OutpostDriveSpike.app"
swiftc \
  -sdk "$SDK_PATH" \
  -target "$TARGET" \
  -swift-version 6 \
  -I "$BUILD_DIR/obj" \
  -framework AppKit \
  -framework FileProvider \
  -framework Security \
  "$SPIKE_DIR/Sources/SpikeApp/main.swift" \
  "$BUILD_DIR/obj/SpikeCore.o" \
  -o "$APP_BUNDLE/Contents/MacOS/OutpostDriveSpike"

# 4. Compile .appex
echo "==> Compiling OutpostDriveSpikeFileProvider.appex"
swiftc \
  -sdk "$SDK_PATH" \
  -target "$TARGET" \
  -swift-version 6 \
  -parse-as-library \
  -application-extension \
  -I "$BUILD_DIR/obj" \
  -framework AppKit \
  -framework FileProvider \
  -framework Security \
  -framework UniformTypeIdentifiers \
  -Xlinker -e -Xlinker _NSExtensionMain \
  "$SPIKE_DIR/Sources/SpikeFileProvider/SpikeFileProviderExtension.swift" \
  "$BUILD_DIR/obj/SpikeCoreAppEx.o" \
  -o "$EXT_BUNDLE/Contents/MacOS/OutpostDriveSpikeFileProvider"

# 5. Compile nested CLI (Contents/Helpers/outpost-drive.app) AND in-bundle CLI (Contents/MacOS/outpost-drive)
# Spike finding (#1346):
# - Contents/Helpers/outpost-drive.app embeds a provisioning profile (TN3125) so it can claim
#   keychain-access-groups (Data Protection Keychain) + App Group.
# - Contents/MacOS/outpost-drive lives inside the outer .app (unrestricted App Group + Hardened Runtime,
#   no keychain-access-groups) so FileProvider.framework resolves the outer .app's .appex for all
#   NSFileProviderManager instance methods and restricted NSFileProviderServicing XPC even via $PATH symlink.
echo "==> Compiling nested CLI Contents/Helpers/outpost-drive.app and in-bundle Contents/MacOS/outpost-drive"
swiftc \
  -sdk "$SDK_PATH" \
  -target "$TARGET" \
  -swift-version 6 \
  -I "$BUILD_DIR/obj" \
  -framework AppKit \
  -framework FileProvider \
  -framework Security \
  "$SPIKE_DIR/Sources/SpikeCLI/main.swift" \
  "$BUILD_DIR/obj/SpikeCore.o" \
  -o "$CLI_BUNDLE/Contents/MacOS/outpost-drive"

cp "$CLI_BUNDLE/Contents/MacOS/outpost-drive" "$APP_BUNDLE/Contents/MacOS/outpost-drive"

# 6. Install Info.plists and PkgInfo
expand_template "$SPIKE_DIR/Resources/App-Info.plist" "$APP_BUNDLE/Contents/Info.plist"
expand_template "$SPIKE_DIR/Resources/Extension-Info.plist" "$EXT_BUNDLE/Contents/Info.plist"
expand_template "$SPIKE_DIR/Resources/CLI-Info.plist" "$CLI_BUNDLE/Contents/Info.plist"
printf 'APPL????' > "$APP_BUNDLE/Contents/PkgInfo"
printf 'XPC!????' > "$EXT_BUNDLE/Contents/PkgInfo"
printf 'APPL????' > "$CLI_BUNDLE/Contents/PkgInfo"

# 7. Select entitlements and embed provisioning profiles if available
expand_template "$SPIKE_DIR/Resources/Entitlements/SpikeCLI.entitlements" "$BUILD_DIR/entitlements/CLI-InBundle.entitlements"
if [[ "$USE_PROFILES" == "1" ]]; then
  cp "$APP_PROFILE" "$APP_BUNDLE/Contents/embedded.provisionprofile"
  cp "$EXT_PROFILE" "$EXT_BUNDLE/Contents/embedded.provisionprofile"
  cp "$CLI_PROFILE" "$CLI_BUNDLE/Contents/embedded.provisionprofile"
  if [[ "$TESTING_MODE" == "1" ]]; then
    expand_template "$SPIKE_DIR/Resources/Entitlements/SpikeApp.testing.entitlements" "$BUILD_DIR/entitlements/App.entitlements"
  else
    expand_template "$SPIKE_DIR/Resources/Entitlements/SpikeApp.profile.entitlements" "$BUILD_DIR/entitlements/App.entitlements"
  fi
  expand_template "$SPIKE_DIR/Resources/Entitlements/SpikeExtension.profile.entitlements" "$BUILD_DIR/entitlements/Extension.entitlements"
  expand_template "$SPIKE_DIR/Resources/Entitlements/SpikeCLI.profile.entitlements" "$BUILD_DIR/entitlements/CLI.entitlements"
else
  expand_template "$SPIKE_DIR/Resources/Entitlements/SpikeApp.entitlements" "$BUILD_DIR/entitlements/App.entitlements"
  expand_template "$SPIKE_DIR/Resources/Entitlements/SpikeExtension.entitlements" "$BUILD_DIR/entitlements/Extension.entitlements"
  expand_template "$SPIKE_DIR/Resources/Entitlements/SpikeCLI.entitlements" "$BUILD_DIR/entitlements/CLI.entitlements"
fi

# 8. Sign strictly inside-out with Hardened Runtime
echo "==> Signing inside-out with Hardened Runtime ($SIGN_IDENTITY)"
codesign --force --options runtime --timestamp=none \
  --sign "$SIGN_IDENTITY" \
  --entitlements "$BUILD_DIR/entitlements/Extension.entitlements" \
  "$EXT_BUNDLE"

codesign --force --options runtime --timestamp=none \
  --sign "$SIGN_IDENTITY" \
  --entitlements "$BUILD_DIR/entitlements/CLI.entitlements" \
  "$CLI_BUNDLE"

codesign --force --options runtime --timestamp=none \
  --sign "$SIGN_IDENTITY" \
  --identifier "${APP_BUNDLE_ID}.cli" \
  --entitlements "$BUILD_DIR/entitlements/CLI-InBundle.entitlements" \
  "$APP_BUNDLE/Contents/MacOS/outpost-drive"

codesign --force --options runtime --timestamp=none \
  --sign "$SIGN_IDENTITY" \
  --entitlements "$BUILD_DIR/entitlements/App.entitlements" \
  "$APP_BUNDLE"

# 9. Verify strict signature integrity
echo "==> Verifying codesign integrity"
codesign --verify --deep --strict --verbose=2 "$APP_BUNDLE"
codesign --verify --strict --verbose=2 "$EXT_BUNDLE"
codesign --verify --strict --verbose=2 "$CLI_BUNDLE"

# 10. Create $PATH symlinks for CLI testing
ln -sfn "$CLI_BUNDLE/Contents/MacOS/outpost-drive" "$BUILD_DIR/bin/outpost-drive-helper"
ln -sfn "$APP_BUNDLE/Contents/MacOS/outpost-drive" "$BUILD_DIR/bin/outpost-drive"

echo "==> Built and signed successfully:"
echo "    App        : $APP_BUNDLE"
echo "    Ext        : $EXT_BUNDLE"
echo "    Nested CLI : $CLI_BUNDLE"
echo "    In-App CLI : $APP_BUNDLE/Contents/MacOS/outpost-drive"
echo "    PATH Links : $BUILD_DIR/bin/outpost-drive & $BUILD_DIR/bin/outpost-drive-helper"
echo "    Profile-backed Keychain mode: $USE_PROFILES (testing_mode=$TESTING_MODE)"
