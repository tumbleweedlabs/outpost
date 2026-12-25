#!/usr/bin/env bash
# Zero-sleep signed Apple Development daily-driver verification runner for
# Outpost Drive for macOS (Ticket #1357 / Spec #1345).
#
# Builds the local `outpost` Go binary (unless OUTPOST_BIN is set) and a signed
# `Apple Development` `Outpost Drive.app` bundle with `--testing-mode` (unless
# `--skip-build` is set), then runs `verify_daily_driver.py` against live
# Finder, fileproviderd, Outpost Drive.app, OutpostDriveFileProvider.appex, and
# the $PATH-symlinked `outpost-drive` CLI.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MACOS_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
REPO_ROOT="$(cd "$MACOS_DIR/../.." && pwd)"

TEAM_ID="${OUTPOST_TEAM_ID:-89YC3TME7T}"
CONFIGURATION="${OUTPOST_MACOS_CONFIGURATION:-Debug}"
DERIVED_DATA="${OUTPOST_MACOS_SIGNED_DERIVED_DATA:-$MACOS_DIR/build/DerivedData-signed}"
INSTALL_DIR="${OUTPOST_DAILY_DRIVER_INSTALL_DIR:-$HOME/Applications}"
SKIP_BUILD="0"
KEEP_DOMAIN="0"
ALLOW_OVERWRITE="0"
REPORT_JSON=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-build) SKIP_BUILD="1"; shift ;;
    --keep-domain) KEEP_DOMAIN="1"; shift ;;
    --allow-overwrite-existing) ALLOW_OVERWRITE="1"; shift ;;
    --team-id) TEAM_ID="$2"; shift 2 ;;
    --install-dir) INSTALL_DIR="$2"; shift 2 ;;
    --report-json) REPORT_JSON="$2"; shift 2 ;;
    -h|--help)
      cat <<'EOF'
Usage: drive/macos/Tests/daily-driver/run-daily-driver.sh [options]

Options:
  --skip-build                Reuse existing signed Outpost Drive.app in DerivedData-signed
  --keep-domain               Keep server, signed app, and Finder mount active until Ctrl+C for manual UI/Finder checks
  --allow-overwrite-existing  Allow overwriting an existing Outpost Drive.app or App Group container
  --team-id ID                Apple Development Team ID (default: 89YC3TME7T)
  --install-dir DIR           Where to install test Outpost Drive.app (default: ~/Applications)
  --report-json PATH          Write structured JSON summary to PATH
EOF
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "ERROR: macOS is required to run the signed daily-driver harness." >&2
  exit 1
fi

TMP_BIN_DIR=""
cleanup() {
  if [[ -n "$TMP_BIN_DIR" && -d "$TMP_BIN_DIR" ]]; then
    rm -rf "$TMP_BIN_DIR"
  fi
}
trap cleanup EXIT

OUTPOST_BIN="${OUTPOST_BIN:-}"
if [[ -z "$OUTPOST_BIN" ]]; then
  TMP_BIN_DIR="$(mktemp -d "${TMPDIR:-/tmp}/outpost-daily-driver-bin.XXXXXX")"
  OUTPOST_BIN="$TMP_BIN_DIR/outpost"
  echo "==> Building local ./cmd/outpost binary"
  (cd "$REPO_ROOT" && CGO_ENABLED=0 go build -o "$OUTPOST_BIN" ./cmd/outpost)
elif [[ ! -x "$OUTPOST_BIN" ]]; then
  echo "ERROR: OUTPOST_BIN is not executable: $OUTPOST_BIN" >&2
  exit 1
fi

if [[ "$SKIP_BUILD" == "0" ]]; then
  echo "==> Building signed Apple Development Outpost Drive.app (--testing-mode)"
  "$MACOS_DIR/scripts/build-signed.sh" \
    --team-id "$TEAM_ID" \
    --configuration "$CONFIGURATION" \
    --derived-data "$DERIVED_DATA" \
    --testing-mode
fi

SIGNED_APP="$DERIVED_DATA/Build/Products/$CONFIGURATION/Outpost Drive.app"
if [[ ! -d "$SIGNED_APP" ]]; then
  echo "ERROR: Signed bundle not found at $SIGNED_APP" >&2
  exit 1
fi

py_args=(
  "$SCRIPT_DIR/verify_daily_driver.py"
  --signed-app "$SIGNED_APP"
  --outpost-bin "$OUTPOST_BIN"
  --install-dir "$INSTALL_DIR"
)
if [[ "$KEEP_DOMAIN" == "1" ]]; then
  py_args+=(--keep-domain)
fi
if [[ "$ALLOW_OVERWRITE" == "1" ]]; then
  py_args+=(--allow-overwrite-existing)
fi
if [[ -n "$REPORT_JSON" ]]; then
  py_args+=(--report-json "$REPORT_JSON")
fi

python3 "${py_args[@]}"
