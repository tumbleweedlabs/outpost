#!/usr/bin/env bash
# Ensures the pinned XcodeGen binary is installed in the local cache and prints
# its executable path to stdout. Works identically locally on macOS and in
# GitHub Actions CI without relying on unpinned Homebrew formulas.
set -euo pipefail

readonly XCODEGEN_VERSION="2.49.1"
readonly XCODEGEN_ARCHIVE="xcodegen.zip"
readonly XCODEGEN_URL="https://github.com/yonaskolb/XcodeGen/releases/download/${XCODEGEN_VERSION}/${XCODEGEN_ARCHIVE}"
readonly XCODEGEN_SHA256="85a9fc411a8d0c1679093b9cd56f6cc4d6b360758eb8a0819cc730e10730f63b"

cache_root="${OUTPOST_XCODEGEN_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/outpost-xcodegen}"
install_dir="${cache_root}/${XCODEGEN_VERSION}"
bin_path="${install_dir}/xcodegen/bin/xcodegen"

verify_binary() {
  local candidate="$1"
  if [[ ! -x "$candidate" ]]; then
    return 1
  fi
  local reported
  reported="$("$candidate" --version 2>/dev/null || true)"
  [[ "$reported" == *"$XCODEGEN_VERSION"* ]]
}

if verify_binary "$bin_path"; then
  printf '%s\n' "$bin_path"
  exit 0
fi

mkdir -p "$cache_root"
tmp_dir="$(mktemp -d "${cache_root}/.tmp-${XCODEGEN_VERSION}.XXXXXX")"
cleanup() {
  rm -rf "$tmp_dir"
}
trap cleanup EXIT

archive_path="${tmp_dir}/${XCODEGEN_ARCHIVE}"
echo "Downloading pinned XcodeGen ${XCODEGEN_VERSION}..." >&2
curl -fsSL --retry 3 --retry-delay 2 "$XCODEGEN_URL" -o "$archive_path"

actual_sha256="$(shasum -a 256 "$archive_path" | awk '{print $1}')"
if [[ "$actual_sha256" != "$XCODEGEN_SHA256" ]]; then
  echo "ERROR: XcodeGen ${XCODEGEN_VERSION} SHA-256 mismatch!" >&2
  echo "  expected: ${XCODEGEN_SHA256}" >&2
  echo "  actual  : ${actual_sha256}" >&2
  exit 1
fi

extract_dir="${tmp_dir}/extract"
mkdir -p "$extract_dir"
unzip -q "$archive_path" -d "$extract_dir"

if ! verify_binary "${extract_dir}/xcodegen/bin/xcodegen"; then
  echo "ERROR: Extracted XcodeGen archive did not contain expected bin/xcodegen (${XCODEGEN_VERSION})." >&2
  exit 1
fi

# Atomic directory install: move into place safely even under concurrent runs.
if [[ -d "$install_dir" ]]; then
  if verify_binary "$bin_path"; then
    printf '%s\n' "$bin_path"
    exit 0
  fi
  rm -rf "$install_dir"
fi

mv "$extract_dir" "$install_dir"

if ! verify_binary "$bin_path"; then
  echo "ERROR: Installed XcodeGen binary failed version check at ${bin_path}." >&2
  exit 1
fi

printf '%s\n' "$bin_path"
