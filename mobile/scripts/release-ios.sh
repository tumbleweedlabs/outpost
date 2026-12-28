#!/usr/bin/env bash
# Self-contained iOS & iPadOS internal release script for Outpost (zero Expo EAS).
#
# Runs identically on a local macOS workstation and on GitHub Actions macos-26:
#   1. Resolves identity from mobile/identity.manifest.json and monotonic build
#      number via mobile/scripts/compute-build-number.mjs.
#   2. Runs `expo prebuild --platform ios --clean --no-install` (unless skipped),
#      applies MARKETING_VERSION / CFBundleVersion, and validates the generated
#      Info.plist + entitlements with mobile/scripts/check-prebuilt-manifest.mjs.
#   3. Imports the Apple Distribution .p12 into an ephemeral per-run macOS
#      Keychain (deleted unconditionally via `trap` on exit).
#   4. Runs `pod install`, `xcodebuild archive`, archived native/fingerprint
#      verification, and `xcodebuild -exportArchive` with
#      `-allowProvisioningUpdates` and App Store Connect API `.p8` auth,
#      signing the main app and every enabled extension target in
#      mobile/identity.manifest.json. Dogfood builds export with
#      `testFlightInternalTestingOnly=true`; formal releases keep standard
#      `app-store-connect`.
#   5. Uploads to TestFlight Internal and idempotently assigns the build to
#      the target Internal Beta Group (`Dogfood` vs `Release Candidates`) via
#      mobile/scripts/assign-testflight-group.mjs (or exports a local signed
#      .ipa in `--dry-run` / `--skip-upload` mode). Never creates GitHub Releases.
#
# Usage:
#   mobile/scripts/release-ios.sh [--dry-run | --skip-upload] [--preflight-only] [--skip-prebuild] \
#     [--channel <dogfood|release>] [--min-build-number <int>] \
#     [--expected-runtime-version <sha1-hex>] [--testflight-group <name>]
#
# Environment variables:
#   APP_VARIANT                               production (default) | development
#   OUTPOST_MOBILE_RELEASE_CHANNEL            dogfood | release (default: dogfood when DOGFOOD_OTA=1, else release)
#   OUTPOST_MOBILE_DOGFOOD_OTA                0 (default) | 1 (required for dogfood channel; forbidden for release)
#   OUTPOST_MOBILE_BUILD_CHANNEL              Optional explicit provenance channel check (development | dogfood | release)
#   OUTPOST_MOBILE_GIT_SHA                    Full 40-char commit SHA (required when OUTPOST_MOBILE_DOGFOOD_OTA=1)
#   OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION   Expected 40-char hex EXUpdatesRuntimeVersion fingerprint (dogfood)
#   OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG      0 (default) | 1 (test fixtures only)
#   OUTPOST_MOBILE_UPDATES_URL                Optional dogfood updates URL override
#   OUTPOST_MOBILE_OTA_CERT_PATH              Optional dogfood signing certificate path override
#   OUTPOST_MOBILE_VERSION                    Marketing version (default: mobile/package.json version)
#   OUTPOST_MOBILE_BUILD_NUMBER               Monotonic build number override (default: computed)
#   OUTPOST_MOBILE_MIN_BUILD_NUMBER           Optional high-water floor passed to compute-build-number.mjs
#   OUTPOST_REQUIRE_TEAM_ID                   1 (default) | 0
#   OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING Optional override (1 | 0); unset reads mobile/identity.manifest.json
#   OUTPOST_ENABLE_IOS_MAIL_CLIENT            Optional override (1 | 0); unset reads mobile/identity.manifest.json
#   OUTPOST_IOS_TESTFLIGHT_GROUP              Target Internal Beta Group (default: "Dogfood" or "Release Candidates")
#   OUTPOST_IOS_ASC_POLL_INTERVAL_MS          Optional poll interval for App Store Connect build processing
#   OUTPOST_IOS_ASC_MAX_WAIT_MS               Optional max wait time for App Store Connect build processing
#   OUTPOST_IOS_ASC_API_BASE_URL              Optional App Store Connect API base URL override (tests)
#   APPLE_TEAM_ID                             10-char Apple Team ID (optional if set in identity.manifest.json)
#   APPLE_DIST_CERT_P12_PATH                  Path to Apple Distribution .p12 (or set *_BASE64)
#   APPLE_DIST_CERT_P12_BASE64                Base64-encoded Apple Distribution .p12
#   APPLE_DIST_CERT_P12_PASSWORD              Password for the .p12 archive
#   APP_STORE_CONNECT_API_KEY_PATH            Path to App Store Connect API .p8 key (or set *_BASE64)
#   APP_STORE_CONNECT_API_KEY_BASE64          Base64-encoded App Store Connect API .p8 key
#   APP_STORE_CONNECT_API_KEY_ID              App Store Connect API Key ID
#   APP_STORE_CONNECT_API_ISSUER_ID           App Store Connect API Issuer ID
#   OUTPOST_IOS_ARTIFACT_DIR                  Optional directory to save exported .ipa in --dry-run mode
set -euo pipefail

DRY_RUN="${DRY_RUN:-0}"
PREFLIGHT_ONLY=0
SKIP_PREBUILD=0
CHANNEL_ARG=""
MIN_BUILD_NUMBER="${OUTPOST_MOBILE_MIN_BUILD_NUMBER:-}"
EXPECTED_RUNTIME_VERSION="${OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION:-}"
TESTFLIGHT_GROUP_ARG=""

usage() {
  awk 'NR==1{next} /^#/{sub(/^# ?/,""); print; next} {exit}' "${BASH_SOURCE[0]}"
}

require_opt_value() {
  local flag="$1"
  local value="${2:-}"
  if [[ -z "$value" || "$value" == --* ]]; then
    printf 'release-ios.sh: missing value for %s\n' "$flag" >&2
    usage >&2
    exit 2
  fi
}

while (($# > 0)); do
  case "$1" in
    --dry-run | --skip-upload)
      DRY_RUN=1
      shift
      ;;
    --preflight-only)
      PREFLIGHT_ONLY=1
      DRY_RUN=1
      shift
      ;;
    --skip-prebuild)
      SKIP_PREBUILD=1
      shift
      ;;
    --channel)
      require_opt_value "$1" "${2:-}"
      CHANNEL_ARG="$2"
      shift 2
      ;;
    --channel=*)
      CHANNEL_ARG="${1#--channel=}"
      require_opt_value "--channel" "$CHANNEL_ARG"
      shift
      ;;
    --min-build-number)
      require_opt_value "$1" "${2:-}"
      MIN_BUILD_NUMBER="$2"
      shift 2
      ;;
    --min-build-number=*)
      MIN_BUILD_NUMBER="${1#--min-build-number=}"
      require_opt_value "--min-build-number" "$MIN_BUILD_NUMBER"
      shift
      ;;
    --expected-runtime-version)
      require_opt_value "$1" "${2:-}"
      EXPECTED_RUNTIME_VERSION="$2"
      shift 2
      ;;
    --expected-runtime-version=*)
      EXPECTED_RUNTIME_VERSION="${1#--expected-runtime-version=}"
      require_opt_value "--expected-runtime-version" "$EXPECTED_RUNTIME_VERSION"
      shift
      ;;
    --testflight-group)
      require_opt_value "$1" "${2:-}"
      TESTFLIGHT_GROUP_ARG="$2"
      shift 2
      ;;
    --testflight-group=*)
      TESTFLIGHT_GROUP_ARG="${1#--testflight-group=}"
      require_opt_value "--testflight-group" "$TESTFLIGHT_GROUP_ARG"
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      printf 'release-ios.sh: unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "$DRY_RUN" != "0" && "$DRY_RUN" != "1" ]]; then
  printf 'release-ios.sh: DRY_RUN must be 0 or 1, got "%s"\n' "$DRY_RUN" >&2
  exit 2
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
MOBILE_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "release-ios.sh requires macOS (Darwin)." >&2
  exit 1
fi

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || {
    printf 'release-ios.sh: required command not found: %s\n' "$1" >&2
    exit 1
  }
}

PLIST_BUDDY="${PLIST_BUDDY:-/usr/libexec/PlistBuddy}"

require_cmd node
require_cmd npx
require_cmd "$PLIST_BUDDY"

if ((PREFLIGHT_ONLY == 0)); then
  require_cmd security
  require_cmd xcodebuild
  require_cmd pod
  require_cmd openssl
fi

export APP_VARIANT="${APP_VARIANT:-production}"
OUTPOST_REQUIRE_TEAM_ID="${OUTPOST_REQUIRE_TEAM_ID:-1}"

OUTPOST_MOBILE_DOGFOOD_OTA="${OUTPOST_MOBILE_DOGFOOD_OTA:-0}"
if [[ "$OUTPOST_MOBILE_DOGFOOD_OTA" != "0" && "$OUTPOST_MOBILE_DOGFOOD_OTA" != "1" ]]; then
  printf 'release-ios.sh: OUTPOST_MOBILE_DOGFOOD_OTA must be 0 or 1, got "%s"\n' "$OUTPOST_MOBILE_DOGFOOD_OTA" >&2
  exit 2
fi

if [[ -n "$CHANNEL_ARG" ]]; then
  RELEASE_CHANNEL="$CHANNEL_ARG"
elif [[ -n "${OUTPOST_MOBILE_RELEASE_CHANNEL:-}" ]]; then
  RELEASE_CHANNEL="$OUTPOST_MOBILE_RELEASE_CHANNEL"
elif [[ "${OUTPOST_MOBILE_BUILD_CHANNEL:-}" == "dogfood" || "${OUTPOST_MOBILE_BUILD_CHANNEL:-}" == "release" ]]; then
  RELEASE_CHANNEL="$OUTPOST_MOBILE_BUILD_CHANNEL"
elif [[ "$OUTPOST_MOBILE_DOGFOOD_OTA" == "1" ]]; then
  RELEASE_CHANNEL="dogfood"
else
  RELEASE_CHANNEL="release"
fi

if [[ "$RELEASE_CHANNEL" != "dogfood" && "$RELEASE_CHANNEL" != "release" ]]; then
  printf 'release-ios.sh: invalid channel "%s" (expected "dogfood" or "release")\n' "$RELEASE_CHANNEL" >&2
  exit 2
fi

if [[ "$RELEASE_CHANNEL" == "release" && "$OUTPOST_MOBILE_DOGFOOD_OTA" == "1" ]]; then
  echo 'release-ios.sh: channel "release" forbids OUTPOST_MOBILE_DOGFOOD_OTA=1.' >&2
  exit 1
fi

if ((DRY_RUN == 0)) && [[ "$APP_VARIANT" == "development" ]]; then
  echo 'release-ios.sh: refusing live TestFlight upload for APP_VARIANT="development" (use --dry-run or --preflight-only).' >&2
  exit 1
fi

if [[ "$RELEASE_CHANNEL" == "dogfood" ]]; then
  if [[ "$OUTPOST_MOBILE_DOGFOOD_OTA" != "1" ]]; then
    echo 'release-ios.sh: channel "dogfood" requires OUTPOST_MOBILE_DOGFOOD_OTA=1.' >&2
    exit 1
  fi
  if [[ "$APP_VARIANT" != "production" ]]; then
    printf 'release-ios.sh: channel "dogfood" requires APP_VARIANT=production (got "%s").\n' "$APP_VARIANT" >&2
    exit 1
  fi
  if [[ -z "${OUTPOST_MOBILE_GIT_SHA:-}" || ! "${OUTPOST_MOBILE_GIT_SHA}" =~ ^[0-9a-fA-F]{40}$ ]]; then
    printf 'release-ios.sh: channel "dogfood" requires a full 40-char hex OUTPOST_MOBILE_GIT_SHA (got "%s").\n' "${OUTPOST_MOBILE_GIT_SHA:-}" >&2
    exit 1
  fi
fi

if [[ "$APP_VARIANT" == "development" ]]; then
  EFFECTIVE_BUILD_CHANNEL="development"
elif [[ "$OUTPOST_MOBILE_DOGFOOD_OTA" == "1" ]]; then
  EFFECTIVE_BUILD_CHANNEL="dogfood"
else
  EFFECTIVE_BUILD_CHANNEL="release"
fi

if [[ -n "${OUTPOST_MOBILE_BUILD_CHANNEL:-}" && "${OUTPOST_MOBILE_BUILD_CHANNEL}" != "$EFFECTIVE_BUILD_CHANNEL" ]]; then
  printf 'release-ios.sh: OUTPOST_MOBILE_BUILD_CHANNEL="%s" conflicts with effective build channel "%s".\n' \
    "$OUTPOST_MOBILE_BUILD_CHANNEL" "$EFFECTIVE_BUILD_CHANNEL" >&2
  exit 1
fi

# Export OUTPOST_MOBILE_* env vars consistently so `expo prebuild`, `pod install`,
# `xcodebuild archive` (`expo-updates` createFingerprintForBuildAsync), and
# post-archive checks evaluate `app.config.ts` identically.
export OUTPOST_MOBILE_DOGFOOD_OTA
export OUTPOST_MOBILE_BUILD_CHANNEL="$EFFECTIVE_BUILD_CHANNEL"
if [[ -n "${OUTPOST_MOBILE_GIT_SHA:-}" ]]; then
  export OUTPOST_MOBILE_GIT_SHA
fi
if [[ -n "${OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG:-}" ]]; then
  export OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG
fi
if [[ -n "${OUTPOST_MOBILE_UPDATES_URL:-}" ]]; then
  export OUTPOST_MOBILE_UPDATES_URL
fi
if [[ -n "${OUTPOST_MOBILE_OTA_CERT_PATH:-}" ]]; then
  export OUTPOST_MOBILE_OTA_CERT_PATH
fi

if [[ "$RELEASE_CHANNEL" == "dogfood" ]]; then
  EXPECTED_TESTFLIGHT_GROUP="Dogfood"
else
  EXPECTED_TESTFLIGHT_GROUP="Release Candidates"
fi

if [[ -n "$TESTFLIGHT_GROUP_ARG" ]]; then
  TESTFLIGHT_GROUP="$TESTFLIGHT_GROUP_ARG"
elif [[ -n "${OUTPOST_IOS_TESTFLIGHT_GROUP:-}" ]]; then
  TESTFLIGHT_GROUP="$OUTPOST_IOS_TESTFLIGHT_GROUP"
else
  TESTFLIGHT_GROUP="$EXPECTED_TESTFLIGHT_GROUP"
fi

if [[ -z "${TESTFLIGHT_GROUP//[[:space:]]/}" ]]; then
  echo "release-ios.sh: TestFlight Internal group name must be non-empty." >&2
  exit 2
fi

if [[ "$TESTFLIGHT_GROUP" != "$EXPECTED_TESTFLIGHT_GROUP" ]]; then
  printf 'release-ios.sh: TestFlight group "%s" is forbidden for channel "%s" (expected "%s").\n' \
    "$TESTFLIGHT_GROUP" "$RELEASE_CHANNEL" "$EXPECTED_TESTFLIGHT_GROUP" >&2
  exit 1
fi

if [[ -n "$EXPECTED_RUNTIME_VERSION" ]]; then
  if [[ "$OUTPOST_MOBILE_DOGFOOD_OTA" != "1" ]]; then
    echo "release-ios.sh: --expected-runtime-version is only valid when OUTPOST_MOBILE_DOGFOOD_OTA=1." >&2
    exit 2
  fi
  if [[ ! "$EXPECTED_RUNTIME_VERSION" =~ ^[0-9a-f]{40}$ ]]; then
    printf 'release-ios.sh: invalid expected runtimeVersion "%s" (expected 40-char lowercase hex fingerprint).\n' \
      "$EXPECTED_RUNTIME_VERSION" >&2
    exit 2
  fi
elif [[ "$OUTPOST_MOBILE_DOGFOOD_OTA" == "1" && "$DRY_RUN" == "0" && "$PREFLIGHT_ONLY" == "0" ]]; then
  echo 'release-ios.sh: live dogfood upload requires --expected-runtime-version or OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION (40-char lowercase hex CI decision fingerprint).' >&2
  exit 1
fi

if [[ -n "${OUTPOST_MOBILE_VERSION:-}" ]]; then
  APP_VERSION="$OUTPOST_MOBILE_VERSION"
else
  APP_VERSION="$(node -e 'const fs=require("node:fs"); console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).version);' "$MOBILE_DIR/package.json")"
fi

if [[ ! "$APP_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]]; then
  printf 'release-ios.sh: invalid OUTPOST_MOBILE_VERSION "%s"\n' "$APP_VERSION" >&2
  exit 1
fi

# Apple CFBundleShortVersionString / MARKETING_VERSION must be 1..3 dot-separated
# integers (prerelease suffixes such as -rc.1 are rejected with ITMS-90060).
IOS_MARKETING_VERSION="${APP_VERSION%%-*}"
if [[ ! "$IOS_MARKETING_VERSION" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]]; then
  printf 'release-ios.sh: invalid iOS marketing version "%s" derived from "%s"\n' "$IOS_MARKETING_VERSION" "$APP_VERSION" >&2
  exit 1
fi

BUILD_NUMBER_ARGS=(--channel "$RELEASE_CHANNEL")
if [[ -n "$MIN_BUILD_NUMBER" ]]; then
  BUILD_NUMBER_ARGS+=(--min-build-number "$MIN_BUILD_NUMBER")
fi
BUILD_NUMBER="$(node "$MOBILE_DIR/scripts/compute-build-number.mjs" "${BUILD_NUMBER_ARGS[@]}")"
if [[ ! "$BUILD_NUMBER" =~ ^[1-9][0-9]*$ ]]; then
  printf 'release-ios.sh: compute-build-number.mjs returned invalid build number "%s"\n' "$BUILD_NUMBER" >&2
  exit 1
fi

IDENTITY_JSON="$(
  APP_VARIANT="$APP_VARIANT" \
  APPLE_TEAM_ID="${APPLE_TEAM_ID:-}" \
  node -e '
    const { IOS_EXTENSION_KEYS, loadIdentityManifest, resolveIdentity, resolveVariantName } = require(process.argv[1]);
    const manifest = loadIdentityManifest();
    const variant = resolveVariantName(process.env.APP_VARIANT);
    const identity = resolveIdentity(manifest, variant, process.env);
    const enabledExtensions = IOS_EXTENSION_KEYS
      .map((key) => identity.ios.targets[key])
      .filter((target) => target && target.enabled && !target.testOnly)
      .map((target) => target.name);
    process.stdout.write(JSON.stringify({
      projectName: identity.displayName.replace(/\s+/g, ""),
      bundleIdentifier: identity.ios.bundleIdentifier,
      enabledExtensions,
      teamId: identity.iosTeamId || "",
      iosNotificationFiltering: identity.entitlements.iosNotificationFiltering,
      iosMailClient: identity.entitlements.iosMailClient,
    }));
  ' "$MOBILE_DIR/plugins/index.js"
)"

PROJECT_NAME="$(node -e 'console.log(JSON.parse(process.argv[1]).projectName)' "$IDENTITY_JSON")"
APP_BUNDLE_ID="$(node -e 'console.log(JSON.parse(process.argv[1]).bundleIdentifier)' "$IDENTITY_JSON")"
TEAM_ID="$(node -e 'console.log(JSON.parse(process.argv[1]).teamId)' "$IDENTITY_JSON")"
EFFECTIVE_NOTIFICATION_FILTERING="$(node -e 'console.log(JSON.parse(process.argv[1]).iosNotificationFiltering)' "$IDENTITY_JSON")"
EFFECTIVE_MAIL_CLIENT="$(node -e 'console.log(JSON.parse(process.argv[1]).iosMailClient)' "$IDENTITY_JSON")"
ENABLED_EXTENSIONS=()
while IFS= read -r ext_name; do
  [[ -n "$ext_name" ]] && ENABLED_EXTENSIONS+=("$ext_name")
done < <(node -e 'for (const name of JSON.parse(process.argv[1]).enabledExtensions) console.log(name);' "$IDENTITY_JSON")

if [[ "$OUTPOST_REQUIRE_TEAM_ID" == "1" && -z "$TEAM_ID" ]]; then
  echo "release-ios.sh: Apple Team ID is required (set publisher.iosTeamId in mobile/identity.manifest.json or APPLE_TEAM_ID)." >&2
  exit 1
fi

if [[ -n "$TEAM_ID" ]]; then
  export APPLE_TEAM_ID="$TEAM_ID"
fi

if [[ "$OUTPOST_MOBILE_DOGFOOD_OTA" == "1" && -z "$EXPECTED_RUNTIME_VERSION" && "$DRY_RUN" == "1" && "$PREFLIGHT_ONLY" == "0" ]]; then
  EXPECTED_RUNTIME_VERSION="$(node "$MOBILE_DIR/scripts/compute-fingerprint.mjs" --platform ios --profile dogfood)"
  if [[ ! "$EXPECTED_RUNTIME_VERSION" =~ ^[0-9a-f]{40}$ ]]; then
    printf 'release-ios.sh: compute-fingerprint.mjs returned invalid iOS runtimeVersion "%s".\n' \
      "$EXPECTED_RUNTIME_VERSION" >&2
    exit 1
  fi
fi

WORK_DIR="$(mktemp -d)"
chmod 700 "$WORK_DIR"
KEYCHAIN_PATH="$WORK_DIR/outpost-release.keychain-db"
KEYCHAIN_CREATED=0
PREV_KEYCHAINS=()

cleanup() {
  local exit_code=$?
  if ((KEYCHAIN_CREATED == 1)); then
    if ((${#PREV_KEYCHAINS[@]} > 0)); then
      security list-keychains -d user -s "${PREV_KEYCHAINS[@]}" 2>/dev/null || true
    fi
    security delete-keychain "$KEYCHAIN_PATH" 2>/dev/null || true
  fi
  rm -rf -- "$WORK_DIR"
  exit "$exit_code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

decode_base64_to_file() {
  local env_name="$1"
  local dest="$2"
  (
    umask 077
    B64_VALUE="${!env_name}" node -e '
      const fs = require("node:fs");
      const raw = (process.env.B64_VALUE || "").replace(/\s+/g, "");
      if (!raw) {
        console.error("Expected non-empty base64 value");
        process.exit(1);
      }
      const buf = Buffer.from(raw, "base64");
      if (buf.length === 0) {
        console.error("Decoded base64 buffer is empty");
        process.exit(1);
      }
      fs.writeFileSync(process.argv[1], buf, { mode: 0o600 });
    ' "$dest"
  )
}

printf 'Outpost iOS release: channel=%s dogfood_ota=%s variant=%s bundle=%s version=%s marketing_version=%s build=%s team=%s testflight_group="%s" notification_filtering=%s mail_client=%s extensions=%s dry_run=%s preflight_only=%s\n' \
  "$RELEASE_CHANNEL" "$OUTPOST_MOBILE_DOGFOOD_OTA" "$APP_VARIANT" "$APP_BUNDLE_ID" "$APP_VERSION" "$IOS_MARKETING_VERSION" "$BUILD_NUMBER" "${TEAM_ID:-<unset>}" "$TESTFLIGHT_GROUP" "$EFFECTIVE_NOTIFICATION_FILTERING" "$EFFECTIVE_MAIL_CLIENT" "${ENABLED_EXTENSIONS[*]:-<none>}" "$DRY_RUN" "$PREFLIGHT_ONLY"

if ((SKIP_PREBUILD == 0)); then
  (
    cd "$MOBILE_DIR"
    APP_VARIANT="$APP_VARIANT" \
    APPLE_TEAM_ID="$TEAM_ID" \
    npx expo prebuild --platform ios --clean --no-install
  )
fi

MAIN_INFO_PLIST="$MOBILE_DIR/ios/$PROJECT_NAME/Info.plist"
if [[ ! -f "$MAIN_INFO_PLIST" ]]; then
  printf 'release-ios.sh: expected prebuilt Info.plist not found at %s\n' "$MAIN_INFO_PLIST" >&2
  exit 1
fi

"$PLIST_BUDDY" -c "Set :CFBundleShortVersionString $IOS_MARKETING_VERSION" "$MAIN_INFO_PLIST" 2>/dev/null \
  || "$PLIST_BUDDY" -c "Add :CFBundleShortVersionString string $IOS_MARKETING_VERSION" "$MAIN_INFO_PLIST"
"$PLIST_BUDDY" -c "Set :CFBundleVersion $BUILD_NUMBER" "$MAIN_INFO_PLIST" 2>/dev/null \
  || "$PLIST_BUDDY" -c "Add :CFBundleVersion string $BUILD_NUMBER" "$MAIN_INFO_PLIST"

APPLE_TEAM_ID="$TEAM_ID" \
OUTPOST_REQUIRE_TEAM_ID="$OUTPOST_REQUIRE_TEAM_ID" \
node "$MOBILE_DIR/scripts/check-prebuilt-manifest.mjs" --platform ios --variant "$APP_VARIANT"

if ((PREFLIGHT_ONLY == 1)); then
  echo "release-ios.sh: preflight checks passed (--preflight-only)."
  exit 0
fi

# Validate signing credentials before creating the ephemeral Keychain.
if [[ -n "${APPLE_DIST_CERT_P12_PATH:-}" ]]; then
  [[ -f "$APPLE_DIST_CERT_P12_PATH" ]] || {
    printf 'release-ios.sh: APPLE_DIST_CERT_P12_PATH not found: %s\n' "$APPLE_DIST_CERT_P12_PATH" >&2
    exit 1
  }
  P12_PATH="$APPLE_DIST_CERT_P12_PATH"
elif [[ -n "${APPLE_DIST_CERT_P12_BASE64:-}" ]]; then
  P12_PATH="$WORK_DIR/apple-distribution.p12"
  decode_base64_to_file APPLE_DIST_CERT_P12_BASE64 "$P12_PATH"
else
  echo "release-ios.sh: set APPLE_DIST_CERT_P12_PATH or APPLE_DIST_CERT_P12_BASE64." >&2
  exit 1
fi

if [[ -z "${APPLE_DIST_CERT_P12_PASSWORD:-}" ]]; then
  echo "release-ios.sh: APPLE_DIST_CERT_P12_PASSWORD is required." >&2
  exit 1
fi

if [[ -n "${APP_STORE_CONNECT_API_KEY_PATH:-}" ]]; then
  [[ -f "$APP_STORE_CONNECT_API_KEY_PATH" ]] || {
    printf 'release-ios.sh: APP_STORE_CONNECT_API_KEY_PATH not found: %s\n' "$APP_STORE_CONNECT_API_KEY_PATH" >&2
    exit 1
  }
  ASC_KEY_PATH="$APP_STORE_CONNECT_API_KEY_PATH"
elif [[ -n "${APP_STORE_CONNECT_API_KEY_BASE64:-}" ]]; then
  ASC_KEY_PATH="$WORK_DIR/AuthKey.p8"
  decode_base64_to_file APP_STORE_CONNECT_API_KEY_BASE64 "$ASC_KEY_PATH"
else
  echo "release-ios.sh: set APP_STORE_CONNECT_API_KEY_PATH or APP_STORE_CONNECT_API_KEY_BASE64." >&2
  exit 1
fi

if [[ -z "${APP_STORE_CONNECT_API_KEY_ID:-}" || -z "${APP_STORE_CONNECT_API_ISSUER_ID:-}" ]]; then
  echo "release-ios.sh: APP_STORE_CONNECT_API_KEY_ID and APP_STORE_CONNECT_API_ISSUER_ID are required." >&2
  exit 1
fi

# Capture existing user Keychain search list so cleanup restores it verbatim.
while IFS= read -r kc; do
  kc="${kc#"${kc%%[![:space:]]*}"}"
  kc="${kc%\"}"
  kc="${kc#\"}"
  if [[ -n "$kc" ]]; then
    PREV_KEYCHAINS+=("$kc")
  fi
done < <(security list-keychains -d user)

KEYCHAIN_PASSWORD="$(openssl rand -base64 32)"
security create-keychain -p "$KEYCHAIN_PASSWORD" "$KEYCHAIN_PATH"
KEYCHAIN_CREATED=1
security set-keychain-settings -lut 21600 "$KEYCHAIN_PATH"
security unlock-keychain -p "$KEYCHAIN_PASSWORD" "$KEYCHAIN_PATH"
security import "$P12_PATH" \
  -k "$KEYCHAIN_PATH" \
  -P "$APPLE_DIST_CERT_P12_PASSWORD" \
  -T /usr/bin/codesign \
  -T /usr/bin/security \
  -T /usr/bin/productbuild
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KEYCHAIN_PASSWORD" "$KEYCHAIN_PATH" >/dev/null
security list-keychains -d user -s "$KEYCHAIN_PATH" "${PREV_KEYCHAINS[@]}"

VALID_IDENTITIES="$(security find-identity -v -p codesigning "$KEYCHAIN_PATH" 2>&1 || true)"
if ! grep -Eq '[1-9][0-9]* valid identities found' <<<"$VALID_IDENTITIES"; then
  printf 'release-ios.sh: imported .p12 produced no valid codesigning identity in ephemeral Keychain:\n%s\n' "$VALID_IDENTITIES" >&2
  exit 1
fi

(
  cd "$MOBILE_DIR/ios"
  pod install
)

ARCHIVE_PATH="$WORK_DIR/${PROJECT_NAME}.xcarchive"
EXPORT_PATH="$WORK_DIR/export"
EXPORT_OPTIONS_PLIST="$WORK_DIR/ExportOptions.plist"
mkdir -p "$EXPORT_PATH"

EXPORT_DESTINATION="upload"
if ((DRY_RUN == 1)); then
  EXPORT_DESTINATION="export"
fi

{
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>
  <string>app-store-connect</string>
  <key>destination</key>
  <string>${EXPORT_DESTINATION}</string>
  <key>signingStyle</key>
  <string>automatic</string>
  <key>teamID</key>
  <string>${TEAM_ID}</string>
  <key>uploadSymbols</key>
  <true/>
  <key>manageAppVersionAndBuildNumber</key>
  <false/>
EOF
  if [[ "$RELEASE_CHANNEL" == "dogfood" ]]; then
    printf '  <key>testFlightInternalTestingOnly</key>\n  <true/>\n'
  fi
  cat <<'EOF'
</dict>
</plist>
EOF
} >"$EXPORT_OPTIONS_PLIST"

# Do not pass `OTHER_CODE_SIGN_FLAGS=--keychain $KEYCHAIN_PATH` to `xcodebuild archive`:
# `--keychain` restricts `codesign` strictly to that single keychain file, which blocks
# automatic archiving whenever Xcode selects an `Apple Development` cert from another
# keychain (such as a local Mac's `login.keychain-db`). `security list-keychains` above
# already puts `$KEYCHAIN_PATH` first in the user search list so `-exportArchive` finds
# `Apple Distribution` cleanly without blocking `archive`.
xcodebuild archive \
  -workspace "$MOBILE_DIR/ios/${PROJECT_NAME}.xcworkspace" \
  -scheme "$PROJECT_NAME" \
  -configuration Release \
  -destination 'generic/platform=iOS' \
  -archivePath "$ARCHIVE_PATH" \
  -allowProvisioningUpdates \
  -authenticationKeyPath "$ASC_KEY_PATH" \
  -authenticationKeyID "$APP_STORE_CONNECT_API_KEY_ID" \
  -authenticationKeyIssuerID "$APP_STORE_CONNECT_API_ISSUER_ID" \
  CODE_SIGN_STYLE=Automatic \
  DEVELOPMENT_TEAM="$TEAM_ID" \
  MARKETING_VERSION="$IOS_MARKETING_VERSION" \
  CURRENT_PROJECT_VERSION="$BUILD_NUMBER"

# Verify the archived app bundle's native Info.plist identity and embedded
# EXConstants.bundle/app.config before -exportArchive (including --dry-run).
# Note: automatic dev signing on the pre-export .xcarchive is allowed until
# -exportArchive re-signs for distribution, so aps-environment is NOT checked here.
ARCHIVED_APPS=()
while IFS= read -r app_dir; do
  [[ -n "$app_dir" ]] && ARCHIVED_APPS+=("$app_dir")
done < <(find "$ARCHIVE_PATH/Products/Applications" -maxdepth 1 -type d -name '*.app' | sort)
if ((${#ARCHIVED_APPS[@]} != 1)); then
  printf 'release-ios.sh: expected exactly 1 archived .app under %s/Products/Applications, found %d\n' \
    "$ARCHIVE_PATH" "${#ARCHIVED_APPS[@]}" >&2
  exit 1
fi
ARCHIVED_APP="${ARCHIVED_APPS[0]}"
ARCHIVED_INFO_PLIST="$ARCHIVED_APP/Info.plist"
if [[ ! -f "$ARCHIVED_INFO_PLIST" ]]; then
  printf 'release-ios.sh: archived app is missing Info.plist at %s\n' "$ARCHIVED_INFO_PLIST" >&2
  exit 1
fi
ARCHIVED_BUNDLE_ID="$("$PLIST_BUDDY" -c 'Print :CFBundleIdentifier' "$ARCHIVED_INFO_PLIST" 2>/dev/null || true)"
ARCHIVED_IDENTITY_VARIANT="$("$PLIST_BUDDY" -c 'Print :OutpostIdentityVariant' "$ARCHIVED_INFO_PLIST" 2>/dev/null || true)"
if [[ "$ARCHIVED_BUNDLE_ID" != "$APP_BUNDLE_ID" ]]; then
  printf 'release-ios.sh: archived Info.plist CFBundleIdentifier mismatch (got "%s", expected "%s")\n' \
    "$ARCHIVED_BUNDLE_ID" "$APP_BUNDLE_ID" >&2
  exit 1
fi
if [[ "$ARCHIVED_IDENTITY_VARIANT" != "$APP_VARIANT" ]]; then
  printf 'release-ios.sh: archived Info.plist OutpostIdentityVariant mismatch (got "%s", expected "%s")\n' \
    "$ARCHIVED_IDENTITY_VARIANT" "$APP_VARIANT" >&2
  exit 1
fi

ARCHIVE_CHECK_ARGS=(
  --platform ios
  --variant "$APP_VARIANT"
  --ios-app-bundle "$ARCHIVED_APP"
  --host-app-id "$ARCHIVED_BUNDLE_ID"
  --host-variant "$ARCHIVED_IDENTITY_VARIANT"
)
if [[ "$OUTPOST_MOBILE_DOGFOOD_OTA" == "1" ]]; then
  ARCHIVE_CHECK_ARGS+=(
    --dogfood-ota
    --expected-runtime-version "$EXPECTED_RUNTIME_VERSION"
  )
fi
node "$MOBILE_DIR/scripts/check-prebuilt-manifest.mjs" "${ARCHIVE_CHECK_ARGS[@]}"

if ((${#ENABLED_EXTENSIONS[@]} > 0)); then
  for ext_name in "${ENABLED_EXTENSIONS[@]}"; do
    EMBEDDED_EXT="$ARCHIVE_PATH/Products/Applications/${PROJECT_NAME}.app/PlugIns/${ext_name}.appex"
    if [[ ! -d "$EMBEDDED_EXT" ]]; then
      printf 'release-ios.sh: archive is missing embedded extension %s at %s\n' "$ext_name" "$EMBEDDED_EXT" >&2
      exit 1
    fi
    EXT_INFO_PLIST="$EMBEDDED_EXT/Info.plist"
    if [[ ! -f "$EXT_INFO_PLIST" ]]; then
      printf 'release-ios.sh: embedded extension %s is missing Info.plist at %s\n' "$ext_name" "$EXT_INFO_PLIST" >&2
      exit 1
    fi
    EXT_SHORT_VERSION="$("$PLIST_BUDDY" -c 'Print :CFBundleShortVersionString' "$EXT_INFO_PLIST" 2>/dev/null || true)"
    EXT_BUNDLE_VERSION="$("$PLIST_BUDDY" -c 'Print :CFBundleVersion' "$EXT_INFO_PLIST" 2>/dev/null || true)"
    if [[ "$EXT_SHORT_VERSION" != "$IOS_MARKETING_VERSION" || "$EXT_BUNDLE_VERSION" != "$BUILD_NUMBER" ]]; then
      printf 'release-ios.sh: embedded extension %s version mismatch (got %s (%s), expected %s (%s))\n' \
        "$ext_name" "$EXT_SHORT_VERSION" "$EXT_BUNDLE_VERSION" "$IOS_MARKETING_VERSION" "$BUILD_NUMBER" >&2
      exit 1
    fi
  done
fi

xcodebuild -exportArchive \
  -archivePath "$ARCHIVE_PATH" \
  -exportOptionsPlist "$EXPORT_OPTIONS_PLIST" \
  -exportPath "$EXPORT_PATH" \
  -allowProvisioningUpdates \
  -authenticationKeyPath "$ASC_KEY_PATH" \
  -authenticationKeyID "$APP_STORE_CONNECT_API_KEY_ID" \
  -authenticationKeyIssuerID "$APP_STORE_CONNECT_API_ISSUER_ID"

if [[ -n "${OUTPOST_IOS_ARTIFACT_DIR:-}" ]]; then
  mkdir -p "$OUTPOST_IOS_ARTIFACT_DIR"
  if ((DRY_RUN == 1)); then
    cp -R "$EXPORT_PATH"/. "$OUTPOST_IOS_ARTIFACT_DIR/"
  fi
fi

if ((DRY_RUN == 1)); then
  printf 'release-ios.sh: dry-run succeeded (channel=%s; signed archive + local .ipa export complete; TestFlight upload and "%s" group assignment skipped).\n' \
    "$RELEASE_CHANNEL" "$TESTFLIGHT_GROUP"
else
  ASC_ASSIGN_ARGS=(
    --key-path "$ASC_KEY_PATH"
    --key-id "$APP_STORE_CONNECT_API_KEY_ID"
    --issuer-id "$APP_STORE_CONNECT_API_ISSUER_ID"
    --bundle-id "$APP_BUNDLE_ID"
    --platform IOS
    --marketing-version "$IOS_MARKETING_VERSION"
    --build-number "$BUILD_NUMBER"
    --group-name "$TESTFLIGHT_GROUP"
  )
  if [[ -n "${OUTPOST_IOS_ASC_POLL_INTERVAL_MS:-}" ]]; then
    ASC_ASSIGN_ARGS+=(--poll-interval-ms "$OUTPOST_IOS_ASC_POLL_INTERVAL_MS")
  fi
  if [[ -n "${OUTPOST_IOS_ASC_MAX_WAIT_MS:-}" ]]; then
    ASC_ASSIGN_ARGS+=(--max-wait-ms "$OUTPOST_IOS_ASC_MAX_WAIT_MS")
  fi
  if [[ -n "${OUTPOST_IOS_ASC_API_BASE_URL:-}" ]]; then
    ASC_ASSIGN_ARGS+=(--api-base-url "$OUTPOST_IOS_ASC_API_BASE_URL")
  fi
  node "$MOBILE_DIR/scripts/assign-testflight-group.mjs" "${ASC_ASSIGN_ARGS[@]}"
  printf 'release-ios.sh: uploaded %s %s (%s) [channel=%s] and verified TestFlight Internal group "%s".\n' \
    "$APP_BUNDLE_ID" "$IOS_MARKETING_VERSION" "$BUILD_NUMBER" "$RELEASE_CHANNEL" "$TESTFLIGHT_GROUP"
fi
