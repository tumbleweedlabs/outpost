#!/usr/bin/env bash
# Generates OutpostDrive.xcodeproj and builds a local Apple Development signed
# Outpost Drive.app bundle (embedding OutpostDriveFileProvider.appex,
# Contents/Helpers/outpost-drive.app, and Contents/MacOS/outpost-drive).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MACOS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

TEAM_ID="${OUTPOST_TEAM_ID:-89YC3TME7T}"
APP_BUNDLE_ID="${OUTPOST_APP_BUNDLE_ID:-com.tumbleweedlabs.outpost.drive}"
CONFIGURATION="${OUTPOST_MACOS_CONFIGURATION:-Debug}"
DERIVED_DATA="${OUTPOST_MACOS_SIGNED_DERIVED_DATA:-$MACOS_DIR/build/DerivedData-signed}"
TESTING_MODE="${OUTPOST_TESTING_MODE:-0}"
ALLOW_PROVISIONING_UPDATES="1"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --team-id) TEAM_ID="$2"; shift 2 ;;
    --bundle-id) APP_BUNDLE_ID="$2"; shift 2 ;;
    --configuration) CONFIGURATION="$2"; shift 2 ;;
    --derived-data) DERIVED_DATA="$2"; shift 2 ;;
    --testing-mode) TESTING_MODE="1"; shift ;;
    --no-provisioning-updates) ALLOW_PROVISIONING_UPDATES="0"; shift ;;
    *)
      echo "Unknown argument: $1" >&2
      echo "Usage: $0 [--team-id ID] [--bundle-id ID] [--configuration Debug|Release] [--derived-data DIR] [--testing-mode] [--no-provisioning-updates]" >&2
      exit 2
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "ERROR: Signed macOS builds must run on macOS." >&2
  exit 1
fi

identities="$(security find-identity -v -p codesigning 2>/dev/null || true)"
if ! grep -q '"Apple Development:' <<<"$identities"; then
  echo "ERROR: No valid 'Apple Development' signing identity found in Keychain." >&2
  exit 1
fi

APP_ENTITLEMENTS="Resources/Entitlements/App.entitlements"
if [[ "$TESTING_MODE" == "1" ]]; then
  APP_ENTITLEMENTS="Resources/Entitlements/App.testing.entitlements"
fi

echo "==> Generating OutpostDrive.xcodeproj with pinned XcodeGen"
"$MACOS_DIR/scripts/generate-project.sh"

echo "==> Building signed Outpost Drive.app"
echo "    Team ID       : $TEAM_ID"
echo "    Bundle ID     : $APP_BUNDLE_ID"
echo "    Configuration : $CONFIGURATION"
echo "    Testing Mode  : $TESTING_MODE"

xcode_args=(
  -project "$MACOS_DIR/OutpostDrive.xcodeproj"
  -scheme OutpostDrive
  -configuration "$CONFIGURATION"
  -destination "platform=macOS"
  -derivedDataPath "$DERIVED_DATA"
  CODE_SIGN_STYLE=Automatic
  CODE_SIGN_IDENTITY="Apple Development"
  DEVELOPMENT_TEAM="$TEAM_ID"
  OUTPOST_TEAM_ID="$TEAM_ID"
  OUTPOST_APP_BUNDLE_ID="$APP_BUNDLE_ID"
  OUTPOST_APP_ENTITLEMENTS="$APP_ENTITLEMENTS"
)

if [[ "$ALLOW_PROVISIONING_UPDATES" == "1" ]]; then
  xcode_args+=(-allowProvisioningUpdates -allowProvisioningDeviceRegistration)
fi

xcodebuild "${xcode_args[@]}" build

APP_BUNDLE="$DERIVED_DATA/Build/Products/$CONFIGURATION/Outpost Drive.app"
echo "==> Verifying strict signature integrity on $APP_BUNDLE"
codesign --verify --deep --strict --verbose=2 "$APP_BUNDLE"
echo "==> Signed bundle ready: $APP_BUNDLE"
