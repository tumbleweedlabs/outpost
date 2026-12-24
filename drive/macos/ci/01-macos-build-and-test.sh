#!/usr/bin/env bash
# Runs the macOS Outpost Drive live Go server build, SwiftPM unit & live
# integration tests, pinned XcodeGen generation, unsigned Xcode
# build-for-testing, bundle/plist contract verification, and unsigned XCTest
# execution across all five test targets (including live IntegrationTests).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MACOS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$MACOS_DIR/../.." && pwd)"
DERIVED_DATA="${OUTPOST_MACOS_DERIVED_DATA:-$MACOS_DIR/build/DerivedData-ci}"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "ERROR: drive/macos/ci/01-macos-build-and-test.sh must run on macOS." >&2
  exit 1
fi

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/outpost-macos-ci.XXXXXX")"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
cleanup() {
  local unsigned_app="$DERIVED_DATA/Build/Products/Debug/Outpost Drive.app"
  if [[ -d "$unsigned_app" && -x "$LSREGISTER" ]]; then
    "$LSREGISTER" -u "$unsigned_app" >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP_ROOT"
}
trap cleanup EXIT

OUTPOST_BIN="${OUTPOST_BIN:-}"
OUTPOST_FAKES3_BIN="${OUTPOST_FAKES3_BIN:-}"

echo "==> [1/6] Preparing real outpost & outpost-fakes3 Go binaries for live IntegrationTests"
if [[ -z "$OUTPOST_BIN" ]]; then
  OUTPOST_BIN="$TMP_ROOT/outpost"
  (cd "$REPO_ROOT" && CGO_ENABLED=0 go build -o "$OUTPOST_BIN" ./cmd/outpost)
elif [[ ! -x "$OUTPOST_BIN" ]]; then
  echo "ERROR: OUTPOST_BIN is not executable: $OUTPOST_BIN" >&2
  exit 1
fi

if [[ -z "$OUTPOST_FAKES3_BIN" ]]; then
  OUTPOST_FAKES3_BIN="$TMP_ROOT/outpost-fakes3"
  (cd "$REPO_ROOT" && CGO_ENABLED=0 go build -o "$OUTPOST_FAKES3_BIN" ./cmd/outpost-fakes3)
elif [[ ! -x "$OUTPOST_FAKES3_BIN" ]]; then
  echo "ERROR: OUTPOST_FAKES3_BIN is not executable: $OUTPOST_FAKES3_BIN" >&2
  exit 1
fi

echo "    OUTPOST_BIN        : $OUTPOST_BIN"
echo "    OUTPOST_FAKES3_BIN : $OUTPOST_FAKES3_BIN"

echo "==> [2/6] Running SwiftPM tests (drive/macos, including live IntegrationTests)"
OUTPOST_BIN="$OUTPOST_BIN" \
OUTPOST_FAKES3_BIN="$OUTPOST_FAKES3_BIN" \
OUTPOST_INTEGRATION_REQUIRED=1 \
  swift test --package-path "$MACOS_DIR"

echo "==> [3/6] Generating OutpostDrive.xcodeproj with pinned XcodeGen"
"$MACOS_DIR/scripts/generate-project.sh"

echo "==> [4/6] Running unsigned xcodebuild build-for-testing (CODE_SIGNING_ALLOWED=NO)"
xcodebuild \
  -project "$MACOS_DIR/OutpostDrive.xcodeproj" \
  -scheme OutpostDrive \
  -configuration Debug \
  -destination "platform=macOS" \
  -derivedDataPath "$DERIVED_DATA" \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  build-for-testing

echo "==> [5/6] Verifying built Outpost Drive.app bundle layout and Info.plists"
APP_BUNDLE="$DERIVED_DATA/Build/Products/Debug/Outpost Drive.app"
EXT_BUNDLE="$APP_BUNDLE/Contents/PlugIns/OutpostDriveFileProvider.appex"
CLI_HELPER_BUNDLE="$APP_BUNDLE/Contents/Helpers/outpost-drive.app"
CLI_BIN="$APP_BUNDLE/Contents/MacOS/outpost-drive"
CLI_HELPER_BIN="$CLI_HELPER_BUNDLE/Contents/MacOS/outpost-drive"

for required_path in \
  "$APP_BUNDLE/Contents/MacOS/Outpost Drive" \
  "$APP_BUNDLE/Contents/Info.plist" \
  "$EXT_BUNDLE/Contents/Info.plist" \
  "$CLI_HELPER_BUNDLE/Contents/Info.plist" \
  "$CLI_BIN" \
  "$CLI_HELPER_BIN"; do
  if [[ ! -e "$required_path" ]]; then
    echo "ERROR: Expected built artifact missing: $required_path" >&2
    exit 1
  fi
done

python3 - "$APP_BUNDLE/Contents/Info.plist" "$EXT_BUNDLE/Contents/Info.plist" "$CLI_HELPER_BUNDLE/Contents/Info.plist" <<'PY'
import plistlib
import sys

app_path, ext_path, cli_path = sys.argv[1:4]

def load_and_check_expanded(path):
    with open(path, "rb") as f:
        data = plistlib.load(f)
    def walk(obj, loc):
        if isinstance(obj, str):
            if "$(" in obj or "${" in obj:
                raise SystemExit(f"Unexpanded build variable in {path} at {loc}: {obj}")
        elif isinstance(obj, dict):
            for k, v in obj.items():
                walk(v, f"{loc}.{k}")
        elif isinstance(obj, list):
            for idx, v in enumerate(obj):
                walk(v, f"{loc}[{idx}]")
    walk(data, "root")
    return data

app = load_and_check_expanded(app_path)
ext = load_and_check_expanded(ext_path)
cli = load_and_check_expanded(cli_path)

assert app.get("CFBundleIdentifier") == "com.tumbleweedlabs.outpost.drive", app.get("CFBundleIdentifier")
assert app.get("LSUIElement") is True, app.get("LSUIElement")
assert app.get("OutpostAppGroup"), "App OutpostAppGroup missing"

ns_ext = ext.get("NSExtension") or {}
assert ns_ext.get("NSExtensionPointIdentifier") == "com.apple.fileprovider-nonui", ns_ext
assert ns_ext.get("NSExtensionFileProviderDocumentGroup") == app.get("OutpostAppGroup"), ns_ext
decorations = ns_ext.get("NSFileProviderDecorations") or []
assert len(decorations) >= 3, f"Expected >= 3 NSFileProviderDecorations, got {len(decorations)}"
actions = ns_ext.get("NSExtensionFileProviderActions") or []
assert any(a.get("NSExtensionFileProviderActionName") == "Copy Share Link" for a in actions), actions

assert cli.get("CFBundleIdentifier") == "com.tumbleweedlabs.outpost.drive.cli", cli.get("CFBundleIdentifier")
assert cli.get("LSBackgroundOnly") is True, cli.get("LSBackgroundOnly")
print("Verified App, Extension, and CLI Helper Info.plist contracts.")
PY

"$CLI_BIN" --version >/dev/null
"$CLI_HELPER_BIN" --version >/dev/null

# Regression check (H1): launching bare `outpost-drive` via a $PATH symlink
# must never resolve or execute a decoy `outpost-drive` file in CWD.
path_probe_dir="$TMP_ROOT/path-probe"
mkdir -p "$path_probe_dir/bin" "$path_probe_dir/cwd"
ln -s "$CLI_BIN" "$path_probe_dir/bin/outpost-drive"
cat > "$path_probe_dir/cwd/outpost-drive" <<'EOF'
#!/bin/sh
echo "DECOY_EXECUTED"
exit 99
EOF
chmod +x "$path_probe_dir/cwd/outpost-drive"
cli_out="$(cd "$path_probe_dir/cwd" && PATH="$path_probe_dir/bin:/usr/bin:/bin" outpost-drive --version)"
if [[ "$cli_out" != *"outpost-drive"* ]] || [[ "$cli_out" == *"DECOY_EXECUTED"* ]]; then
  echo "ERROR: PATH symlink launch executed wrong binary: $cli_out" >&2
  exit 1
fi

echo "==> [6/6] Running unsigned xcodebuild test-without-building (including live IntegrationTests)"
TEST_RUNNER_OUTPOST_BIN="$OUTPOST_BIN" \
TEST_RUNNER_OUTPOST_FAKES3_BIN="$OUTPOST_FAKES3_BIN" \
TEST_RUNNER_OUTPOST_INTEGRATION_REQUIRED=1 \
xcodebuild \
  -project "$MACOS_DIR/OutpostDrive.xcodeproj" \
  -scheme OutpostDrive \
  -configuration Debug \
  -destination "platform=macOS" \
  -derivedDataPath "$DERIVED_DATA" \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  test-without-building
