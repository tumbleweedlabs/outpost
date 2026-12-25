#!/usr/bin/env bash
# Generates drive/macos/OutpostDrive.xcodeproj from drive/macos/project.yml
# using the pinned XcodeGen binary.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MACOS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

XCODEGEN="$("$SCRIPT_DIR/ensure-xcodegen.sh")"
"$XCODEGEN" generate --spec "$MACOS_DIR/project.yml" --project "$MACOS_DIR" "$@"
