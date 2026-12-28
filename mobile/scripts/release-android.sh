#!/usr/bin/env bash
# Self-contained Android release script for Outpost (zero Expo EAS).
#
# Runs identically on a local macOS workstation and on GitHub Actions Linux:
#   1. Rejects any PEPK master keystore env vars (master keystore stays offline)
#      and enforces the Google Play channel-to-track allowlist (`dogfood` ->
#      `internal`, `release` -> configured Closed Testing RC track such as
#      `alpha`; never `production`, `beta`, or formal releases on `internal`).
#   2. Resolves identity from mobile/identity.manifest.json and monotonic build
#      number via mobile/scripts/compute-build-number.mjs (`--channel` and
#      optional `--min-build-number`).
#   3. Runs `expo prebuild --platform android --clean` with google-services.json,
#      sets versionCode / versionName in android/app/build.gradle, and validates
#      AndroidManifest.xml + Firebase config via check-prebuilt-manifest.mjs.
#   4. Runs Gradle JVM unit tests (:outpost-push, :outpost-auth-store,
#      :outpost-tus, :outpost-share, :outpost-documents-provider,
#      :outpost-background-refresh, and :outpost-build-provenance).
#   5. Builds a release .aab signed strictly with the revocable Google Play
#      upload keystore via an ephemeral Gradle init script, re-checks the merged
#      AndroidManifest.xml, verifies the bundle is not debug-signed, and checks
#      the built `.aab` (including archived runtime fingerprint parity when
#      dogfood OTA is enabled) before uploading.
#   6. Uploads strictly to the allowlisted Google Play track via Google Play
#      Android Publisher v3 API (skipped in `--dry-run` mode). Never creates
#      GitHub Releases.
#
# Usage:
#   mobile/scripts/release-android.sh [--dry-run | --skip-upload] [--preflight-only] [--skip-prebuild] [--skip-unit-tests]
#
# Environment variables:
#   APP_VARIANT                               production (default) | development
#   OUTPOST_MOBILE_DOGFOOD_OTA                0 (default) | 1 (requires APP_VARIANT=production + 40-char OUTPOST_MOBILE_GIT_SHA)
#   OUTPOST_MOBILE_BUILD_CHANNEL              dogfood | release | development (default: derived from APP_VARIANT + OUTPOST_MOBILE_DOGFOOD_OTA)
#   OUTPOST_MOBILE_GIT_SHA                    Commit SHA provenance (required 40-char hex when OUTPOST_MOBILE_DOGFOOD_OTA=1)
#   OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION   40-char hex Android fingerprint expected in archived .aab (required for live dogfood uploads; computed locally on --dry-run if unset)
#   OUTPOST_MOBILE_UPDATES_URL                Optional override updates URL (requires OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG=1)
#   OUTPOST_MOBILE_OTA_CERT_PATH              Optional override code-signing cert PEM path (requires OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG=1)
#   OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG      0 (default) | 1 (test fixtures only)
#   OUTPOST_MOBILE_VERSION                    versionName (default: mobile/package.json version)
#   OUTPOST_MOBILE_BUILD_NUMBER               Monotonic versionCode override (default: computed)
#   OUTPOST_MOBILE_MIN_BUILD_NUMBER           Optional high-water floor passed as --min-build-number
#   OUTPOST_REQUIRE_GOOGLE_SERVICES           1 (default) | 0
#   OUTPOST_GOOGLE_SERVICES_FILE              Path to Firebase google-services.json (or set *_BASE64)
#   ANDROID_GOOGLE_SERVICES_JSON_BASE64       Base64-encoded Firebase google-services.json
#   ANDROID_UPLOAD_KEYSTORE_PATH              Path to Google Play upload keystore (or set *_BASE64)
#   ANDROID_UPLOAD_KEYSTORE_BASE64            Base64-encoded Google Play upload keystore (.p12 / .jks)
#   ANDROID_UPLOAD_KEY_ALIAS                  Upload key alias
#   ANDROID_UPLOAD_STORE_PASSWORD             Upload keystore password
#   ANDROID_UPLOAD_KEY_PASSWORD               Upload key password
#   GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH     Path to Play Developer API service account JSON (or *_BASE64)
#   GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64   Base64-encoded Play Developer API service account JSON
#   GOOGLE_PLAY_TRACK                         Target Google Play track (`internal` for dogfood; configured Closed Testing RC track e.g. `alpha` for release)
#   GOOGLE_PLAY_RELEASE_TRACK                 Configured Closed Testing RC track allowlist (required for live `release` uploads, e.g. `alpha`)
#   GOOGLE_PLAY_RELEASE_STATUS                completed (default) | draft
#   OUTPOST_ANDROID_ARTIFACT_DIR              Optional directory to copy the signed .aab into
set -euo pipefail

DRY_RUN="${DRY_RUN:-0}"
PREFLIGHT_ONLY=0
SKIP_PREBUILD=0
SKIP_UNIT_TESTS=0

usage() {
  awk 'NR==1{next} /^#/{sub(/^# ?/,""); print; next} {exit}' "${BASH_SOURCE[0]}"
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
    --skip-unit-tests)
      SKIP_UNIT_TESTS=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      printf 'release-android.sh: unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "$DRY_RUN" != "0" && "$DRY_RUN" != "1" ]]; then
  printf 'release-android.sh: DRY_RUN must be 0 or 1, got "%s"\n' "$DRY_RUN" >&2
  exit 2
fi

# Guardrail: the offline Android PEPK master keystore must never be supplied to CI or release scripts.
for forbidden_var in \
  ANDROID_PEPK_KEYSTORE \
  ANDROID_PEPK_KEYSTORE_PATH \
  ANDROID_PEPK_KEYSTORE_BASE64 \
  ANDROID_MASTER_KEYSTORE \
  ANDROID_MASTER_KEYSTORE_PATH \
  ANDROID_MASTER_KEYSTORE_BASE64; do
  if [[ -n "${!forbidden_var:-}" ]]; then
    printf 'release-android.sh: refusing to run while %s is set; PEPK master keystore must remain strictly offline.\n' "$forbidden_var" >&2
    exit 1
  fi
done

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
MOBILE_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || {
    printf 'release-android.sh: required command not found: %s\n' "$1" >&2
    exit 1
  }
}

require_cmd node
require_cmd npx

if ((PREFLIGHT_ONLY == 0)); then
  require_cmd unzip
fi

export APP_VARIANT="${APP_VARIANT:-production}"
if [[ "$APP_VARIANT" != "production" && "$APP_VARIANT" != "development" ]]; then
  printf 'release-android.sh: APP_VARIANT must be "production" or "development", got "%s"\n' "$APP_VARIANT" >&2
  exit 1
fi

RAW_DOGFOOD_OTA="${OUTPOST_MOBILE_DOGFOOD_OTA:-0}"
if [[ "$RAW_DOGFOOD_OTA" != "0" && "$RAW_DOGFOOD_OTA" != "1" ]]; then
  printf 'release-android.sh: OUTPOST_MOBILE_DOGFOOD_OTA must be "0" or "1", got "%s"\n' "$RAW_DOGFOOD_OTA" >&2
  exit 1
fi
export OUTPOST_MOBILE_DOGFOOD_OTA="$RAW_DOGFOOD_OTA"

if [[ "$OUTPOST_MOBILE_DOGFOOD_OTA" == "1" && "$APP_VARIANT" != "production" ]]; then
  printf 'release-android.sh: OUTPOST_MOBILE_DOGFOOD_OTA=1 is only allowed with APP_VARIANT=production (got "%s")\n' "$APP_VARIANT" >&2
  exit 1
fi

if [[ "$APP_VARIANT" == "development" ]]; then
  EXPECTED_BUILD_CHANNEL="development"
elif [[ "$OUTPOST_MOBILE_DOGFOOD_OTA" == "1" ]]; then
  EXPECTED_BUILD_CHANNEL="dogfood"
else
  EXPECTED_BUILD_CHANNEL="release"
fi

if [[ -n "${OUTPOST_MOBILE_BUILD_CHANNEL:-}" ]]; then
  NORMALIZED_BUILD_CHANNEL="$(printf '%s' "$OUTPOST_MOBILE_BUILD_CHANNEL" | tr '[:upper:]' '[:lower:]' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  if [[ "$NORMALIZED_BUILD_CHANNEL" != "$EXPECTED_BUILD_CHANNEL" ]]; then
    printf 'release-android.sh: OUTPOST_MOBILE_BUILD_CHANNEL="%s" conflicts with APP_VARIANT="%s" and OUTPOST_MOBILE_DOGFOOD_OTA="%s" (expected "%s")\n' \
      "$OUTPOST_MOBILE_BUILD_CHANNEL" "$APP_VARIANT" "$OUTPOST_MOBILE_DOGFOOD_OTA" "$EXPECTED_BUILD_CHANNEL" >&2
    exit 1
  fi
fi
export OUTPOST_MOBILE_BUILD_CHANNEL="$EXPECTED_BUILD_CHANNEL"

if [[ "$OUTPOST_MOBILE_DOGFOOD_OTA" == "1" ]]; then
  if [[ -z "${OUTPOST_MOBILE_GIT_SHA:-}" || ! "$OUTPOST_MOBILE_GIT_SHA" =~ ^[0-9a-fA-F]{40}$ ]]; then
    printf 'release-android.sh: OUTPOST_MOBILE_GIT_SHA must be a full 40-character hexadecimal commit SHA when OUTPOST_MOBILE_DOGFOOD_OTA=1 (got "%s")\n' \
      "${OUTPOST_MOBILE_GIT_SHA:-}" >&2
    exit 1
  fi
  export OUTPOST_MOBILE_GIT_SHA
elif [[ -n "${OUTPOST_MOBILE_GIT_SHA:-}" ]]; then
  if [[ ! "$OUTPOST_MOBILE_GIT_SHA" =~ ^[0-9a-fA-F]{7,40}$ ]]; then
    printf 'release-android.sh: invalid OUTPOST_MOBILE_GIT_SHA "%s" (expected 7-40 hexadecimal characters)\n' \
      "$OUTPOST_MOBILE_GIT_SHA" >&2
    exit 1
  fi
  export OUTPOST_MOBILE_GIT_SHA
fi

if [[ -n "${OUTPOST_MOBILE_UPDATES_URL:-}" ]]; then
  export OUTPOST_MOBILE_UPDATES_URL
fi
if [[ -n "${OUTPOST_MOBILE_OTA_CERT_PATH:-}" ]]; then
  export OUTPOST_MOBILE_OTA_CERT_PATH
fi
if [[ -n "${OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG:-}" ]]; then
  export OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG
fi

EXPECTED_RUNTIME_VERSION=""
if [[ -n "${OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION:-}" ]]; then
  if [[ "$OUTPOST_MOBILE_DOGFOOD_OTA" != "1" ]]; then
    echo "release-android.sh: OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION is only valid when OUTPOST_MOBILE_DOGFOOD_OTA=1." >&2
    exit 1
  fi
  if [[ ! "$OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION" =~ ^[0-9a-f]{40}$ ]]; then
    printf 'release-android.sh: OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION must be a 40-character lowercase hexadecimal fingerprint hash (got "%s")\n' \
      "$OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION" >&2
    exit 1
  fi
  EXPECTED_RUNTIME_VERSION="$OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION"
elif [[ "$OUTPOST_MOBILE_DOGFOOD_OTA" == "1" && "$DRY_RUN" == "0" ]]; then
  echo "release-android.sh: OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION is required for live dogfood OTA uploads (pass CI's computed Android fingerprint, or use --dry-run for local builds)." >&2
  exit 1
fi

OUTPOST_REQUIRE_GOOGLE_SERVICES="${OUTPOST_REQUIRE_GOOGLE_SERVICES:-1}"
GOOGLE_PLAY_RELEASE_STATUS="${GOOGLE_PLAY_RELEASE_STATUS:-completed}"

if [[ "$GOOGLE_PLAY_RELEASE_STATUS" != "completed" && "$GOOGLE_PLAY_RELEASE_STATUS" != "draft" ]]; then
  printf 'release-android.sh: GOOGLE_PLAY_RELEASE_STATUS must be "completed" or "draft", got "%s"\n' "$GOOGLE_PLAY_RELEASE_STATUS" >&2
  exit 1
fi

RAW_GOOGLE_PLAY_TRACK="${GOOGLE_PLAY_TRACK:-}"
RAW_GOOGLE_PLAY_RELEASE_TRACK="${GOOGLE_PLAY_RELEASE_TRACK:-}"
GOOGLE_PLAY_TRACK=""

if [[ "$OUTPOST_MOBILE_BUILD_CHANNEL" == "development" ]]; then
  if ((DRY_RUN == 0)); then
    echo 'release-android.sh: refusing to upload APP_VARIANT=development build to Google Play (pass --dry-run or --preflight-only).' >&2
    exit 1
  fi
  if [[ -n "$RAW_GOOGLE_PLAY_TRACK" ]]; then
    printf 'release-android.sh: refusing Google Play track "%s" for channel "development" (development builds cannot target Google Play tracks).\n' \
      "$RAW_GOOGLE_PLAY_TRACK" >&2
    exit 1
  fi
elif [[ "$OUTPOST_MOBILE_BUILD_CHANNEL" == "dogfood" ]]; then
  # Dogfood builds NEVER fall back to GOOGLE_PLAY_RELEASE_TRACK.
  GOOGLE_PLAY_TRACK="$RAW_GOOGLE_PLAY_TRACK"
  if ((DRY_RUN == 0)) && [[ -z "$GOOGLE_PLAY_TRACK" ]]; then
    echo 'release-android.sh: GOOGLE_PLAY_TRACK="internal" is required for live dogfood uploads.' >&2
    exit 1
  fi
  if ((DRY_RUN == 0)) || [[ -n "$GOOGLE_PLAY_TRACK" ]]; then
    node "$MOBILE_DIR/scripts/upload-google-play.mjs" \
      --validate-only \
      --channel dogfood \
      --track "$GOOGLE_PLAY_TRACK" \
      --release-status "$GOOGLE_PLAY_RELEASE_STATUS"
  fi
else
  if [[ -n "$RAW_GOOGLE_PLAY_TRACK" ]]; then
    GOOGLE_PLAY_TRACK="$RAW_GOOGLE_PLAY_TRACK"
  elif [[ -n "$RAW_GOOGLE_PLAY_RELEASE_TRACK" ]]; then
    GOOGLE_PLAY_TRACK="$RAW_GOOGLE_PLAY_RELEASE_TRACK"
  fi
  if ((DRY_RUN == 0)) && [[ -z "$RAW_GOOGLE_PLAY_RELEASE_TRACK" ]]; then
    echo 'release-android.sh: GOOGLE_PLAY_RELEASE_TRACK is required for live "release" uploads; configure the allowlisted Google Play Closed Testing RC track such as "alpha" (formal releases never default to "internal").' >&2
    exit 1
  fi
  if ((DRY_RUN == 0)) || [[ -n "$GOOGLE_PLAY_TRACK" ]] || [[ -n "$RAW_GOOGLE_PLAY_RELEASE_TRACK" ]]; then
    VALIDATE_PLAY_ARGS=(
      --validate-only
      --channel release
      --track "$GOOGLE_PLAY_TRACK"
      --release-status "$GOOGLE_PLAY_RELEASE_STATUS"
    )
    if [[ -n "$RAW_GOOGLE_PLAY_RELEASE_TRACK" ]]; then
      VALIDATE_PLAY_ARGS+=(--allowed-release-track "$RAW_GOOGLE_PLAY_RELEASE_TRACK")
    fi
    node "$MOBILE_DIR/scripts/upload-google-play.mjs" "${VALIDATE_PLAY_ARGS[@]}"
  fi
fi

if [[ -n "${OUTPOST_MOBILE_VERSION:-}" ]]; then
  APP_VERSION="$OUTPOST_MOBILE_VERSION"
else
  APP_VERSION="$(node -e 'const fs=require("node:fs"); console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).version);' "$MOBILE_DIR/package.json")"
fi

if [[ ! "$APP_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.]+)?$ ]]; then
  printf 'release-android.sh: invalid OUTPOST_MOBILE_VERSION "%s"\n' "$APP_VERSION" >&2
  exit 1
fi

BUILD_NUMBER_ARGS=()
if [[ "$OUTPOST_MOBILE_BUILD_CHANNEL" == "dogfood" || "$OUTPOST_MOBILE_BUILD_CHANNEL" == "release" ]]; then
  BUILD_NUMBER_ARGS+=(--channel "$OUTPOST_MOBILE_BUILD_CHANNEL")
fi
if [[ -n "${OUTPOST_MOBILE_MIN_BUILD_NUMBER:-}" ]]; then
  BUILD_NUMBER_ARGS+=(--min-build-number "$OUTPOST_MOBILE_MIN_BUILD_NUMBER")
fi
BUILD_NUMBER="$(node "$MOBILE_DIR/scripts/compute-build-number.mjs" ${BUILD_NUMBER_ARGS[@]+"${BUILD_NUMBER_ARGS[@]}"})"
if [[ ! "$BUILD_NUMBER" =~ ^[1-9][0-9]*$ ]]; then
  printf 'release-android.sh: compute-build-number.mjs returned invalid build number "%s"\n' "$BUILD_NUMBER" >&2
  exit 1
fi

if [[ "$OUTPOST_MOBILE_DOGFOOD_OTA" == "1" && "$DRY_RUN" == "1" && "$PREFLIGHT_ONLY" == "0" && -z "$EXPECTED_RUNTIME_VERSION" ]]; then
  EXPECTED_RUNTIME_VERSION="$(node "$MOBILE_DIR/scripts/compute-fingerprint.mjs" --platform android --profile dogfood)"
  if [[ ! "$EXPECTED_RUNTIME_VERSION" =~ ^[0-9a-f]{40}$ ]]; then
    printf 'release-android.sh: compute-fingerprint.mjs returned invalid Android fingerprint "%s"\n' "$EXPECTED_RUNTIME_VERSION" >&2
    exit 1
  fi
fi

APP_PACKAGE_ID="$(
  APP_VARIANT="$APP_VARIANT" \
  node -e '
    const { loadIdentityManifest, resolveIdentity, resolveVariantName } = require(process.argv[1]);
    const manifest = loadIdentityManifest();
    const variant = resolveVariantName(process.env.APP_VARIANT);
    const identity = resolveIdentity(manifest, variant, process.env);
    process.stdout.write(identity.android.applicationId);
  ' "$MOBILE_DIR/plugins/identity-manifest.js"
)"

WORK_DIR="$(mktemp -d)"
chmod 700 "$WORK_DIR"
trap 'rm -rf -- "$WORK_DIR"' EXIT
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

GOOGLE_SERVICES_PATH=""
if [[ -n "${OUTPOST_GOOGLE_SERVICES_FILE:-}" ]]; then
  [[ -f "$OUTPOST_GOOGLE_SERVICES_FILE" ]] || {
    printf 'release-android.sh: OUTPOST_GOOGLE_SERVICES_FILE not found: %s\n' "$OUTPOST_GOOGLE_SERVICES_FILE" >&2
    exit 1
  }
  GOOGLE_SERVICES_PATH="$OUTPOST_GOOGLE_SERVICES_FILE"
elif [[ -n "${ANDROID_GOOGLE_SERVICES_JSON_BASE64:-}" ]]; then
  GOOGLE_SERVICES_PATH="$WORK_DIR/google-services.json"
  decode_base64_to_file ANDROID_GOOGLE_SERVICES_JSON_BASE64 "$GOOGLE_SERVICES_PATH"
elif [[ "$OUTPOST_REQUIRE_GOOGLE_SERVICES" == "1" ]]; then
  echo "release-android.sh: set OUTPOST_GOOGLE_SERVICES_FILE or ANDROID_GOOGLE_SERVICES_JSON_BASE64 when OUTPOST_REQUIRE_GOOGLE_SERVICES=1." >&2
  exit 1
fi

printf 'Outpost Android release: variant=%s channel=%s dogfood_ota=%s package=%s version=%s versionCode=%s track=%s status=%s dry_run=%s preflight_only=%s\n' \
  "$APP_VARIANT" "$OUTPOST_MOBILE_BUILD_CHANNEL" "$OUTPOST_MOBILE_DOGFOOD_OTA" "$APP_PACKAGE_ID" "$APP_VERSION" "$BUILD_NUMBER" "${GOOGLE_PLAY_TRACK:-<unset>}" "$GOOGLE_PLAY_RELEASE_STATUS" "$DRY_RUN" "$PREFLIGHT_ONLY"

if ((SKIP_PREBUILD == 0)); then
  (
    cd "$MOBILE_DIR"
    APP_VARIANT="$APP_VARIANT" \
    OUTPOST_GOOGLE_SERVICES_FILE="$GOOGLE_SERVICES_PATH" \
    OUTPOST_REQUIRE_GOOGLE_SERVICES="$OUTPOST_REQUIRE_GOOGLE_SERVICES" \
    npx expo prebuild --platform android --clean
  )
fi

APP_GRADLE="$MOBILE_DIR/android/app/build.gradle"
if [[ ! -f "$APP_GRADLE" ]]; then
  printf 'release-android.sh: expected Android app build.gradle not found at %s\n' "$APP_GRADLE" >&2
  exit 1
fi

# Inject monotonic versionCode and versionName into prebuilt android/app/build.gradle.
node - "$APP_GRADLE" "$BUILD_NUMBER" "$APP_VERSION" <<'EOF'
const fs = require('node:fs');
const [gradlePath, versionCode, versionName] = process.argv.slice(2);
let text = fs.readFileSync(gradlePath, 'utf8');
const codeRe = /(^\s*versionCode\s+)\d+/m;
const nameRe = /(^\s*versionName\s+)(["'])[^"']*\2/m;
if (!codeRe.test(text)) {
  throw new Error(`Could not find versionCode in ${gradlePath}`);
}
if (!nameRe.test(text)) {
  throw new Error(`Could not find versionName in ${gradlePath}`);
}
text = text.replace(codeRe, `$1${versionCode}`);
text = text.replace(nameRe, `$1"${versionName}"`);
fs.writeFileSync(gradlePath, text, 'utf8');
EOF

PREBUILD_CHECK_ARGS=(--platform android --variant "$APP_VARIANT")
if [[ "$OUTPOST_MOBILE_DOGFOOD_OTA" == "1" ]]; then
  PREBUILD_CHECK_ARGS+=(--dogfood-ota)
fi
OUTPOST_REQUIRE_GOOGLE_SERVICES="$OUTPOST_REQUIRE_GOOGLE_SERVICES" \
node "$MOBILE_DIR/scripts/check-prebuilt-manifest.mjs" "${PREBUILD_CHECK_ARGS[@]}"

if ((PREFLIGHT_ONLY == 1)); then
  echo "release-android.sh: preflight checks passed (--preflight-only)."
  exit 0
fi

# Validate upload keystore credentials.
if [[ -n "${ANDROID_UPLOAD_KEYSTORE_PATH:-}" ]]; then
  [[ -f "$ANDROID_UPLOAD_KEYSTORE_PATH" ]] || {
    printf 'release-android.sh: ANDROID_UPLOAD_KEYSTORE_PATH not found: %s\n' "$ANDROID_UPLOAD_KEYSTORE_PATH" >&2
    exit 1
  }
  UPLOAD_KEYSTORE_PATH="$ANDROID_UPLOAD_KEYSTORE_PATH"
elif [[ -n "${ANDROID_UPLOAD_KEYSTORE_BASE64:-}" ]]; then
  UPLOAD_KEYSTORE_PATH="$WORK_DIR/upload-keystore.p12"
  decode_base64_to_file ANDROID_UPLOAD_KEYSTORE_BASE64 "$UPLOAD_KEYSTORE_PATH"
else
  echo "release-android.sh: set ANDROID_UPLOAD_KEYSTORE_PATH or ANDROID_UPLOAD_KEYSTORE_BASE64." >&2
  exit 1
fi

if [[ -z "${ANDROID_UPLOAD_KEY_ALIAS:-}" || -z "${ANDROID_UPLOAD_STORE_PASSWORD:-}" || -z "${ANDROID_UPLOAD_KEY_PASSWORD:-}" ]]; then
  echo "release-android.sh: ANDROID_UPLOAD_KEY_ALIAS, ANDROID_UPLOAD_STORE_PASSWORD, and ANDROID_UPLOAD_KEY_PASSWORD are required." >&2
  exit 1
fi

SERVICE_ACCOUNT_PATH=""
if ((DRY_RUN == 0)); then
  if [[ -n "${GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH:-}" ]]; then
    [[ -f "$GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH" ]] || {
      printf 'release-android.sh: GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH not found: %s\n' "$GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH" >&2
      exit 1
    }
    SERVICE_ACCOUNT_PATH="$GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH"
  elif [[ -n "${GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64:-}" ]]; then
    SERVICE_ACCOUNT_PATH="$WORK_DIR/play-service-account.json"
    decode_base64_to_file GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64 "$SERVICE_ACCOUNT_PATH"
  else
    echo "release-android.sh: set GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH or GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64 for Google Play upload (or pass --dry-run)." >&2
    exit 1
  fi
fi

if ((SKIP_UNIT_TESTS == 0)); then
  (
    cd "$MOBILE_DIR/android"
    ./gradlew --no-daemon \
      :outpost-push:testDebugUnitTest \
      :outpost-auth-store:testDebugUnitTest \
      :outpost-tus:testDebugUnitTest \
      :outpost-share:testDebugUnitTest \
      :outpost-documents-provider:testDebugUnitTest \
      :outpost-background-refresh:testDebugUnitTest \
      :outpost-build-provenance:testDebugUnitTest
  )
fi

SIGNING_INIT_GRADLE="$WORK_DIR/upload-signing.init.gradle"
(
  umask 077
  cat >"$SIGNING_INIT_GRADLE" <<'EOF'
allprojects { proj ->
  proj.plugins.withId('com.android.application') {
    proj.androidComponents.finalizeDsl { androidExt ->
      def uploadSigning = androidExt.signingConfigs.maybeCreate('outpostUpload')
      uploadSigning.storeFile = proj.file(System.getenv('OUTPOST_UPLOAD_KEYSTORE_FILE'))
      uploadSigning.storePassword = System.getenv('OUTPOST_UPLOAD_STORE_PASSWORD')
      uploadSigning.keyAlias = System.getenv('OUTPOST_UPLOAD_KEY_ALIAS')
      uploadSigning.keyPassword = System.getenv('OUTPOST_UPLOAD_KEY_PASSWORD')
      androidExt.buildTypes.getByName('release').signingConfig = uploadSigning
    }
  }
}
EOF
)

(
  cd "$MOBILE_DIR/android"
  OUTPOST_UPLOAD_KEYSTORE_FILE="$UPLOAD_KEYSTORE_PATH" \
  OUTPOST_UPLOAD_STORE_PASSWORD="$ANDROID_UPLOAD_STORE_PASSWORD" \
  OUTPOST_UPLOAD_KEY_ALIAS="$ANDROID_UPLOAD_KEY_ALIAS" \
  OUTPOST_UPLOAD_KEY_PASSWORD="$ANDROID_UPLOAD_KEY_PASSWORD" \
  ./gradlew --no-daemon --init-script "$SIGNING_INIT_GRADLE" :app:bundleRelease
)

AAB_PATH="$MOBILE_DIR/android/app/build/outputs/bundle/release/app-release.aab"
if [[ ! -s "$AAB_PATH" ]]; then
  printf 'release-android.sh: expected signed .aab not found at %s\n' "$AAB_PATH" >&2
  exit 1
fi

if command -v keytool >/dev/null 2>&1; then
  CERT_OUT="$(keytool -printcert -jarfile "$AAB_PATH" 2>&1)" || {
    printf 'release-android.sh: failed to inspect signing certificate on %s\n%s\n' "$AAB_PATH" "$CERT_OUT" >&2
    exit 1
  }
  if grep -q "CN=Android Debug" <<<"$CERT_OUT"; then
    echo "release-android.sh: refusing release .aab signed with the Android Debug certificate." >&2
    exit 1
  fi
fi

MERGED_MANIFESTS=()
if [[ -d "$MOBILE_DIR/android/app/build/intermediates/merged_manifests" ]]; then
  while IFS= read -r manifest_path; do
    [[ -n "$manifest_path" ]] && MERGED_MANIFESTS+=("$manifest_path")
  done < <(
    find "$MOBILE_DIR/android/app/build/intermediates/merged_manifests" \
      -type f -name 'AndroidManifest.xml' -path '*/release/*' | sort
  )
fi
if ((${#MERGED_MANIFESTS[@]} != 1)); then
  printf 'release-android.sh: expected exactly 1 merged release AndroidManifest.xml under %s/android/app/build/intermediates/merged_manifests, found %d\n' \
    "$MOBILE_DIR" "${#MERGED_MANIFESTS[@]}" >&2
  exit 1
fi
MERGED_CHECK_ARGS=(
  --platform android
  --variant "$APP_VARIANT"
  --merged-manifest "${MERGED_MANIFESTS[0]}"
)
if [[ "$OUTPOST_MOBILE_DOGFOOD_OTA" == "1" ]]; then
  MERGED_CHECK_ARGS+=(--dogfood-ota)
fi
OUTPOST_REQUIRE_GOOGLE_SERVICES="$OUTPOST_REQUIRE_GOOGLE_SERVICES" \
node "$MOBILE_DIR/scripts/check-prebuilt-manifest.mjs" "${MERGED_CHECK_ARGS[@]}"

# Verify the packaged .aab archive (base/assets/app.config, host applicationId
# parity, absence of OTA leakage on non-dogfood builds, and exact archived
# base/assets/fingerprint parity when dogfood OTA is enabled) before uploading.
MERGED_PACKAGE_ID="$(
  node -e '
    const fs = require("node:fs");
    const xml = fs.readFileSync(process.argv[1], "utf8");
    const m = xml.match(/<manifest\b[^>]*\bpackage="([^"]+)"/);
    process.stdout.write(m ? m[1] : "");
  ' "${MERGED_MANIFESTS[0]}"
)"
AAB_CHECK_ARGS=(
  --platform android
  --variant "$APP_VARIANT"
  --aab "$AAB_PATH"
  --host-app-id "$MERGED_PACKAGE_ID"
)
if [[ "$OUTPOST_MOBILE_DOGFOOD_OTA" == "1" ]]; then
  AAB_CHECK_ARGS+=(
    --dogfood-ota
    --expected-runtime-version "$EXPECTED_RUNTIME_VERSION"
  )
fi
node "$MOBILE_DIR/scripts/check-prebuilt-manifest.mjs" "${AAB_CHECK_ARGS[@]}"

if [[ -n "${OUTPOST_ANDROID_ARTIFACT_DIR:-}" ]]; then
  mkdir -p "$OUTPOST_ANDROID_ARTIFACT_DIR"
  cp "$AAB_PATH" "$OUTPOST_ANDROID_ARTIFACT_DIR/outpost-${APP_VERSION}-${BUILD_NUMBER}.aab"
fi

if ((DRY_RUN == 1)); then
  printf 'release-android.sh: dry-run succeeded (signed release .aab built at %s; Google Play upload skipped).\n' "$AAB_PATH"
  exit 0
fi

# Upload strictly to the allowlisted Google Play track via Android Publisher v3 API.
UPLOAD_ARGS=(
  --service-account "$SERVICE_ACCOUNT_PATH"
  --package-name "$APP_PACKAGE_ID"
  --aab "$AAB_PATH"
  --channel "$OUTPOST_MOBILE_BUILD_CHANNEL"
  --track "$GOOGLE_PLAY_TRACK"
  --release-status "$GOOGLE_PLAY_RELEASE_STATUS"
  --app-version "$APP_VERSION"
  --expected-version-code "$BUILD_NUMBER"
)
if [[ "$OUTPOST_MOBILE_BUILD_CHANNEL" == "release" && -n "$RAW_GOOGLE_PLAY_RELEASE_TRACK" ]]; then
  UPLOAD_ARGS+=(--allowed-release-track "$RAW_GOOGLE_PLAY_RELEASE_TRACK")
fi
node "$MOBILE_DIR/scripts/upload-google-play.mjs" "${UPLOAD_ARGS[@]}"
