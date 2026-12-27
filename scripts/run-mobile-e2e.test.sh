#!/usr/bin/env bash
# Exercises scripts/run-mobile-e2e.sh against real OpenSSL ECDSA cert generation,
# a real local TLS stand-in server, and stand-in xcrun/adb/maestro binaries to
# verify CLI parsing, cert SANs/EKU, Showcase seeding, HTTPS readiness polling,
# CA trust wiring, JUnit/artifacts forwarding, and clean EXIT teardown.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/run-mobile-e2e.sh"

lint() {
    bash -n "$script" "${BASH_SOURCE[0]}"
    if ! shellcheck --version >/dev/null 2>&1; then
        if [[ -n ${CI:-} ]]; then
            echo "shellcheck is required in CI" >&2
            exit 1
        fi
        echo "shellcheck not found; skipping lint (CI runs it)" >&2
        return
    fi
    shellcheck "$script" "${BASH_SOURCE[0]}"
}

scratch=$(mktemp -d "${TMPDIR:-/tmp}/run-mobile-e2e-test.XXXXXX")
scratch=$(cd -- "$scratch" && pwd -P)
trap 'rm -rf -- "$scratch"' EXIT

failures=0
current=""

fail() {
    printf 'FAIL %s: %s\n' "$current" "$*" >&2
    return 1
}

assert_eq() {
    local got=$1 want=$2 msg=${3:-value mismatch}
    [[ $got == "$want" ]] || fail "$msg: expected '$want'; got '$got'"
}

assert_contains() {
    [[ $1 == *"$2"* ]] || fail "expected output to contain '$2'; got: $1"
}

assert_not_contains() {
    [[ $1 != *"$2"* ]] || fail "expected output not to contain '$2'; got: $1"
}

run_case() {
    current=$1
    shift
    local rc=0
    set +e
    (set -euo pipefail; "$@")
    rc=$?
    set -e
    if ((rc == 0)); then
        printf 'PASS %s\n' "$current"
    else
        failures=$((failures + 1))
    fi
}

make_fake_binaries() {
    local bin=$1 state_dir=$2
    mkdir -p "$bin" "$state_dir"

    cat >"$bin/outpost-seed" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'outpost-seed %s\n' "$*" >>"$FAKE_LOG"
data_dir=""
showcase=0
while (($# > 0)); do
    case "$1" in
        -showcase|--showcase) showcase=1; shift ;;
        -data-dir|--data-dir) data_dir=$2; shift 2 ;;
        *) shift ;;
    esac
done
((showcase == 1)) || { echo "expected -showcase" >&2; exit 1; }
[[ -n $data_dir ]] || { echo "expected -data-dir" >&2; exit 1; }
mkdir -p "$data_dir"
printf 'seeded\n' >"$data_dir/showcase.marker"
EOF
    chmod +x "$bin/outpost-seed"

    # Real local HTTPS server in Python so the runner's curl --cacert readiness
    # check actually validates the generated ECDSA CA + leaf cert + SANs.
    cat >"$bin/outpost" <<'EOF'
#!/usr/bin/env python3
import http.server
import os
import signal
import ssl
import sys
from pathlib import Path

with open(os.environ["FAKE_LOG"], "a", encoding="utf-8") as fh:
    fh.write(f"outpost {' '.join(sys.argv[1:])} addr={os.environ.get('OUTPOST_LISTEN_ADDR','')} url={os.environ.get('OUTPOST_PUBLIC_URL','')}\n")

state_dir = Path(os.environ["FAKE_STATE_DIR"])
(state_dir / "server.pid").write_text(str(os.getpid()), encoding="utf-8")

# Save copies of the TLS cert/chain so the test can inspect SANs and verify chain.
cert_file = os.environ["OUTPOST_TLS_CERT_FILE"]
key_file = os.environ["OUTPOST_TLS_KEY_FILE"]
(state_dir / "server-cert.pem").write_text(Path(cert_file).read_text(encoding="utf-8"), encoding="utf-8")

addr = os.environ["OUTPOST_LISTEN_ADDR"]
host, port_str = addr.rsplit(":", 1)

class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def do_GET(self):
        if self.path == "/readyz":
            body = b'{"status":"ok"}\n'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.send_header("Connection", "close")
            self.end_headers()
    def log_message(self, format, *args):
        pass

httpd = http.server.ThreadingHTTPServer((host, int(port_str)), Handler)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(certfile=cert_file, keyfile=key_file)
httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)

def handle_term(_signum, _frame):
    raise SystemExit(0)

signal.signal(signal.SIGTERM, handle_term)
signal.signal(signal.SIGINT, handle_term)

try:
    httpd.serve_forever()
except SystemExit:
    pass
finally:
    httpd.server_close()
EOF
    chmod +x "$bin/outpost"

    cat >"$bin/xcrun" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'xcrun %s\n' "$*" >>"$FAKE_LOG"
if [[ ${1:-} == --sdk && ${2:-} == iphonesimulator && ${3:-} == --show-sdk-path ]]; then
    printf '%s\n' "$FAKE_STATE_DIR"
    exit 0
fi
if [[ ${1:-} == --sdk && ${2:-} == iphonesimulator && ${3:-} == clang ]]; then
    cat >/dev/null
    out_bin=""
    shift 3
    while (($# > 0)); do
        if [[ $1 == -o && $# -ge 2 ]]; then
            out_bin=$2
            shift 2
        else
            shift
        fi
    done
    [[ -n $out_bin ]] || { echo "fake xcrun clang missing -o" >&2; exit 1; }
    cat >"$out_bin" <<'PROBE'
#!/usr/bin/env bash
set -euo pipefail
url=${1:?missing url}
[[ -f "$FAKE_STATE_DIR/ios-ca.pem" ]] || { echo "missing simulator CA cert" >&2; exit 1; }
curl --cacert "$FAKE_STATE_DIR/ios-ca.pem" --connect-timeout 2 --max-time 3 -fsS "$url" >/dev/null
PROBE
    chmod +x "$out_bin"
    exit 0
fi
if [[ ${1:-} == simctl && ${2:-} == list && ${3:-} == devices && ${4:-} == booted ]]; then
    cat <<'OUT'
== Devices ==
-- iOS 18.1 --
    iPhone 16 Pro (021BC9B0-4670-4400-8F15-18876077AEF4) (Booted)
OUT
    exit 0
fi
if [[ ${1:-} == simctl && ${2:-} == keychain && ${4:-} == add-root-cert ]]; then
    cp -- "$5" "$FAKE_STATE_DIR/ios-ca.pem"
    exit 0
fi
if [[ ${1:-} == simctl && ${2:-} == spawn && -x ${4:-} ]]; then
    shift 3
    exec "$@"
fi
exit 0
EOF
    chmod +x "$bin/xcrun"

    cat >"$bin/adb" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'adb %s\n' "$*" >>"$FAKE_LOG"
if [[ ${1:-} == devices ]]; then
    cat <<'OUT'
List of devices attached
10.0.0.106:42007	device
emulator-5554	device
OUT
    exit 0
fi
if [[ ${1:-} == -s && ${3:-} == push ]]; then
    cp -- "$4" "$FAKE_STATE_DIR/android-ca.pem"
    exit 0
fi
if [[ ${1:-} == -s && ${3:-} == shell && ${4:-} == "locksettings get-disabled" ]]; then
    printf 'true\n'
    exit 0
fi
exit 0
EOF
    chmod +x "$bin/adb"

    cat >"$bin/maestro" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'maestro %s\n' "$*" >>"$FAKE_LOG"
out_file=""
while (($# > 0)); do
    case "$1" in
        --output)
            out_file=$2
            shift 2
            ;;
        *)
            shift
            ;;
    esac
done
if [[ -n $out_file ]]; then
    mkdir -p "$(dirname -- "$out_file")"
    cat >"$out_file" <<'XML'
<?xml version='1.0' encoding='UTF-8'?>
<testsuites>
  <testsuite name="mobile-e2e" tests="1" failures="0">
    <testcase name="showcase-smoke" classname="showcase-smoke" time="1.0" />
  </testsuite>
</testsuites>
XML
fi
if [[ ${FAKE_MAESTRO_EXIT:-0} != 0 ]]; then
    exit "$FAKE_MAESTRO_EXIT"
fi
EOF
    chmod +x "$bin/maestro"
}

test_cli_validation() {
    local rc=0 out=""
    out=$("$script" --help 2>&1) || rc=$?
    assert_eq "$rc" 0 "--help exit code"
    assert_contains "$out" "--platform"
    assert_contains "$out" "--flows"
    assert_contains "$out" "--junit-out"
    assert_contains "$out" "--artifacts-dir"
    assert_contains "$out" "--outpost-bin"
    assert_contains "$out" "--seed-bin"
    assert_contains "$out" "--skip-build"

    rc=0
    out=$("$script" 2>&1) || rc=$?
    assert_eq "$rc" 2 "missing --platform exit code"

    rc=0
    out=$("$script" --platform web 2>&1) || rc=$?
    assert_eq "$rc" 2 "invalid --platform exit code"

    rc=0
    out=$("$script" --platform ios --unknown-flag 2>&1) || rc=$?
    assert_eq "$rc" 2 "unknown flag exit code"
}

test_ios_runner_e2e_certs_and_teardown() {
    local case_dir="$scratch/ios-case"
    local fake_bin="$case_dir/bin"
    local log_file="$case_dir/calls.log"
    local state_dir="$case_dir/state"
    local artifacts_dir="$case_dir/artifacts"
    local junit_out="$case_dir/junit/ios.xml"
    local flow_file="$case_dir/smoke.yaml"
    mkdir -p "$case_dir"
    printf 'appId: com.tumbleweedlabs.outpost.dev\n---\n- launchApp\n' >"$flow_file"
    make_fake_binaries "$fake_bin" "$state_dir"

    PATH="$fake_bin:$PATH" \
    FAKE_LOG="$log_file" \
    FAKE_STATE_DIR="$state_dir" \
    "$script" \
        --platform ios \
        --skip-build \
        --outpost-bin "$fake_bin/outpost" \
        --seed-bin "$fake_bin/outpost-seed" \
        --flows "$flow_file" \
        --artifacts-dir "$artifacts_dir" \
        --junit-out "$junit_out"

    [[ -f $junit_out ]] || fail "missing JUnit XML at $junit_out"
    [[ -f "$artifacts_dir/outpost-server.log" ]] || fail "missing server log in artifacts dir"
    [[ -f "$state_dir/ios-ca.pem" ]] || fail "iOS CA cert was not added to simulator keychain"
    [[ -f "$state_dir/server-cert.pem" ]] || fail "server cert was not passed to outpost"

    # Verify ECDSA CA + leaf cert chain (including OpenSSL 3 strict AKI/SKI checks)
    # and required SANs / EKU with real openssl.
    openssl verify -x509_strict -CAfile "$state_dir/ios-ca.pem" "$state_dir/server-cert.pem" >/dev/null ||
        fail "leaf cert did not pass strict verification against CA"
    local leaf_text
    leaf_text=$(openssl x509 -in "$state_dir/server-cert.pem" -noout -text)
    assert_contains "$leaf_text" "id-ecPublicKey"
    assert_contains "$leaf_text" "DNS:localhost"
    assert_contains "$leaf_text" "IP Address:127.0.0.1"
    assert_contains "$leaf_text" "IP Address:10.0.2.2"
    assert_contains "$leaf_text" "TLS Web Server Authentication"

    local log_text
    log_text=$(cat "$log_file")
    assert_contains "$log_text" "outpost-seed -showcase"
    assert_contains "$log_text" "xcrun simctl keychain 021BC9B0-4670-4400-8F15-18876077AEF4 add-root-cert"
    assert_contains "$log_text" "xcrun simctl spawn 021BC9B0-4670-4400-8F15-18876077AEF4 "
    assert_contains "$log_text" "/readyz"
    assert_contains "$log_text" "xcrun simctl spawn 021BC9B0-4670-4400-8F15-18876077AEF4 defaults write com.apple.launchservices.schemeapproval com.apple.CoreSimulator.CoreSimulatorBridge-->com.tumbleweedlabs.outpost.dev -string com.tumbleweedlabs.outpost.dev"
    assert_contains "$log_text" "maestro test"
    assert_contains "$log_text" "--udid 021BC9B0-4670-4400-8F15-18876077AEF4"
    assert_contains "$log_text" "--format JUNIT"
    assert_contains "$log_text" "--output $junit_out"
    assert_contains "$log_text" "OUTPOST_INSTANCE_URL=https://localhost:"
    assert_contains "$log_text" "OUTPOST_HTTP_URL=http://localhost:"
    assert_contains "$log_text" "OUTPOST_APP_ID=com.tumbleweedlabs.outpost.dev"
    assert_contains "$log_text" "OUTPOST_USER_EMAIL=maya@linhome.example"

    # Verify server process was cleanly terminated on EXIT.
    local srv_pid
    srv_pid=$(cat "$state_dir/server.pid")
    if kill -0 "$srv_pid" 2>/dev/null; then
        fail "outpost server pid $srv_pid still running after script exit"
    fi
}

test_android_runner_device_selection_tags_and_failure_teardown() {
    local case_dir="$scratch/android-case"
    local fake_bin="$case_dir/bin"
    local log_file="$case_dir/calls.log"
    local state_dir="$case_dir/state"
    local artifacts_dir="$case_dir/artifacts"
    local junit_out="$case_dir/android.junit.xml"
    local flow_file="$case_dir/smoke.yaml"
    mkdir -p "$case_dir"
    printf 'appId: com.tumbleweedlabs.outpost.dev\n---\n- launchApp\n' >"$flow_file"
    make_fake_binaries "$fake_bin" "$state_dir"

    local rc=0
    PATH="$fake_bin:$PATH" \
    FAKE_LOG="$log_file" \
    FAKE_STATE_DIR="$state_dir" \
    FAKE_MAESTRO_EXIT=1 \
    "$script" \
        --platform android \
        --skip-build \
        --outpost-bin "$fake_bin/outpost" \
        --seed-bin "$fake_bin/outpost-seed" \
        --flows "$flow_file" \
        --include-tags compat-smoke \
        --artifacts-dir "$artifacts_dir" \
        --junit-out "$junit_out" || rc=$?

    assert_eq "$rc" 1 "maestro failure exit code must propagate"

    local log_text
    log_text=$(cat "$log_file")
    assert_contains "$log_text" "adb -s emulator-5554 reverse tcp:"
    assert_not_contains "$log_text" "10.0.0.106:42007"
    assert_contains "$log_text" "adb -s emulator-5554 root"
    assert_contains "$log_text" "/data/misc/user/0/cacerts-added/"
    assert_contains "$log_text" "anr_show_background 0"
    assert_contains "$log_text" "hide_error_dialogs 1"
    assert_contains "$log_text" "--udid emulator-5554"
    assert_contains "$log_text" "--include-tags compat-smoke"
    # Teardown must run even on Maestro failure.
    assert_contains "$log_text" "adb -s emulator-5554 reverse --remove tcp:"
    assert_contains "$log_text" "rm -f /data/misc/user/0/cacerts-added/"

    local srv_pid
    srv_pid=$(cat "$state_dir/server.pid")
    if kill -0 "$srv_pid" 2>/dev/null; then
        fail "outpost server pid $srv_pid still running after failed maestro exit"
    fi
}

test_ios_autofill_profile_disabled_before_boot() {
    local case_dir="$scratch/ios-autofill-case"
    local fake_bin="$case_dir/bin"
    local fake_home="$case_dir/home"
    local log_file="$case_dir/calls.log"
    local state_dir="$case_dir/state"
    local artifacts_dir="$case_dir/artifacts"
    local junit_out="$case_dir/ios.junit.xml"
    local flow_file="$case_dir/smoke.yaml"
    local udid="11111111-2222-3333-4444-555555555555"
    mkdir -p "$case_dir" "$fake_home/Library/Developer/CoreSimulator/Devices/$udid/data/Library/UserConfigurationProfiles"
    printf 'appId: com.tumbleweedlabs.outpost.dev\n---\n- launchApp\n' >"$flow_file"
    make_fake_binaries "$fake_bin" "$state_dir"

    # Override fake xcrun so the simulator starts Shutdown and boots cleanly.
    cat >"$fake_bin/xcrun" <<EOF
#!/usr/bin/env bash
printf 'xcrun %s\n' "\$*" >>"\$FAKE_LOG"
if [[ \${1:-} == --sdk && \${2:-} == iphonesimulator && \${3:-} == --show-sdk-path ]]; then
    printf '%s\n' "\$FAKE_STATE_DIR"
    exit 0
elif [[ \${1:-} == --sdk && \${2:-} == iphonesimulator && \${3:-} == clang ]]; then
    cat >/dev/null
    exit 0
elif [[ "\$*" == *"list devices booted"* ]]; then
    printf '== Devices ==\n-- iOS 26.0 --\n'
elif [[ "\$*" == *"list devices available"* ]]; then
    printf '== Devices ==\n-- iOS 26.0 --\n    iPhone 17 Pro ($udid) (Shutdown)\n'
fi
exit 0
EOF
    chmod +x "$fake_bin/xcrun"

    local plist="$fake_home/Library/Developer/CoreSimulator/Devices/$udid/data/Library/UserConfigurationProfiles/EffectiveUserSettings.plist"
    python3 - "$plist" <<'PY'
import plistlib, sys
with open(sys.argv[1], "wb") as f:
    plistlib.dump({}, f, fmt=plistlib.FMT_BINARY)
PY

    HOME="$fake_home" \
    PATH="$fake_bin:$PATH" \
    FAKE_LOG="$log_file" \
    FAKE_STATE_DIR="$state_dir" \
    "$script" \
        --platform ios \
        --skip-build \
        --outpost-bin "$fake_bin/outpost" \
        --seed-bin "$fake_bin/outpost-seed" \
        --flows "$flow_file" \
        --artifacts-dir "$artifacts_dir" \
        --junit-out "$junit_out"

    local val
    val=$(python3 - "$plist" <<'PY'
import plistlib, sys
with open(sys.argv[1], "rb") as f:
    d = plistlib.load(f)
print(d.get("restrictedBool", {}).get("allowPasswordAutoFill", {}).get("value"))
PY
    )
    assert_eq "$val" "False" "allowPasswordAutoFill.value must be set to False even when key path was missing"

    local log_text
    log_text=$(cat "$log_file")
    assert_contains "$log_text" "xcrun simctl boot $udid"
    local boot_line approve_line
    boot_line=$(grep -n "xcrun simctl boot $udid" "$log_file" | tail -n 1 | cut -d: -f1)
    approve_line=$(grep -n "xcrun simctl spawn $udid defaults write com.apple.launchservices.schemeapproval" "$log_file" | head -n 1 | cut -d: -f1)
    [[ -n $boot_line && -n $approve_line && $approve_line -gt $boot_line ]] ||
        fail "URL scheme pre-approval (line ${approve_line:-none}) must run after simulator boot (line ${boot_line:-none})"
}

test_ios_scheme_approval_plist_fallback() {
    local case_dir="$scratch/ios-scheme-fallback-case"
    local fake_bin="$case_dir/bin"
    local fake_home="$case_dir/home"
    local log_file="$case_dir/calls.log"
    local state_dir="$case_dir/state"
    local artifacts_dir="$case_dir/artifacts"
    local junit_out="$case_dir/ios.junit.xml"
    local flow_file="$case_dir/smoke.yaml"
    local udid="021BC9B0-4670-4400-8F15-18876077AEF4"
    mkdir -p "$case_dir" "$fake_home/Library/Developer/CoreSimulator/Devices/$udid/data/Library/Preferences"
    printf 'appId: com.tumbleweedlabs.outpost.dev\n---\n- launchApp\n' >"$flow_file"
    make_fake_binaries "$fake_bin" "$state_dir"

    local plist="$fake_home/Library/Developer/CoreSimulator/Devices/$udid/data/Library/Preferences/com.apple.launchservices.schemeapproval.plist"
    python3 - "$plist" <<'PY'
import plistlib, sys
with open(sys.argv[1], "wb") as f:
    plistlib.dump({"com.example.caller-->other": "com.example.other"}, f, fmt=plistlib.FMT_BINARY)
PY

    cat >"$fake_bin/xcrun" <<EOF
#!/usr/bin/env bash
printf 'xcrun %s\n' "\$*" >>"\$FAKE_LOG"
if [[ \${1:-} == --sdk && \${2:-} == iphonesimulator && \${3:-} == --show-sdk-path ]]; then
    printf '%s\n' "\$FAKE_STATE_DIR"
    exit 0
fi
if [[ \${1:-} == --sdk && \${2:-} == iphonesimulator && \${3:-} == clang ]]; then
    cat >/dev/null
    exit 0
fi
if [[ \${1:-} == simctl && \${2:-} == list && \${3:-} == devices && \${4:-} == booted ]]; then
    printf '== Devices ==\n-- iOS 26.2 --\n    iPhone 17 Pro ($udid) (Booted)\n'
    exit 0
fi
if [[ \${1:-} == simctl && \${2:-} == spawn && \${4:-} == defaults ]]; then
    echo "simulated spawn failure" >&2
    exit 1
fi
exit 0
EOF
    chmod +x "$fake_bin/xcrun"

    local out=""
    out=$(HOME="$fake_home" \
    PATH="$fake_bin:$PATH" \
    FAKE_LOG="$log_file" \
    FAKE_STATE_DIR="$state_dir" \
    "$script" \
        --platform ios \
        --skip-build \
        --outpost-bin "$fake_bin/outpost" \
        --seed-bin "$fake_bin/outpost-seed" \
        --flows "$flow_file" \
        --artifacts-dir "$artifacts_dir" \
        --junit-out "$junit_out" 2>&1)

    assert_contains "$out" "simulated spawn failure"
    assert_contains "$out" "Pre-approved iOS Simulator URL scheme com.tumbleweedlabs.outpost.dev:// via plist"
    [[ -f $plist ]] || fail "expected fallback schemeapproval plist at $plist"
    local vals
    vals=$(python3 - "$plist" <<'PY'
import plistlib, sys
with open(sys.argv[1], "rb") as f:
    d = plistlib.load(f)
print(d.get("com.apple.CoreSimulator.CoreSimulatorBridge-->com.tumbleweedlabs.outpost.dev", ""))
print(d.get("com.example.caller-->other", ""))
PY
    )
    assert_contains "$vals" "com.tumbleweedlabs.outpost.dev"
    assert_contains "$vals" "com.example.other"

    # Also verify that if the plist write itself fails (e.g. target path is a
    # directory), the helper logs a warning instead of falsely reporting success.
    rm -f "$plist"
    mkdir -p "$plist"
    local warn_out=""
    warn_out=$(HOME="$fake_home" \
    PATH="$fake_bin:$PATH" \
    FAKE_LOG="$log_file" \
    FAKE_STATE_DIR="$state_dir" \
    "$script" \
        --platform ios \
        --skip-build \
        --outpost-bin "$fake_bin/outpost" \
        --seed-bin "$fake_bin/outpost-seed" \
        --flows "$flow_file" \
        --artifacts-dir "$artifacts_dir" \
        --junit-out "$junit_out" 2>&1)

    assert_contains "$warn_out" "Warning: failed to pre-approve iOS Simulator URL scheme"
    assert_not_contains "$warn_out" "Pre-approved iOS Simulator URL scheme com.tumbleweedlabs.outpost.dev:// via plist"
}

test_ios_keep_device_booted_and_driver_cleanup() {
    local t="$scratch/$current"
    local fake_bin="$t/bin"
    local state_dir="$t/state"
    local log_file="$t/calls.log"
    local artifacts_dir="$t/artifacts"
    local junit_out="$t/junit.xml"
    local flow_file="$t/01-smoke.yaml"
    mkdir -p "$artifacts_dir"
    printf 'appId: com.tumbleweedlabs.outpost.dev\n---\n- launchApp\n' >"$flow_file"

    make_fake_binaries "$fake_bin" "$state_dir"
    cat >"$fake_bin/xcrun" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'xcrun %s\n' "$*" >>"$FAKE_LOG"
if [[ ${1:-} == --sdk && ${2:-} == iphonesimulator && ${3:-} == --show-sdk-path ]]; then
    printf '%s\n' "$FAKE_STATE_DIR"
    exit 0
fi
if [[ ${1:-} == --sdk && ${2:-} == iphonesimulator && ${3:-} == clang ]]; then
    cat >/dev/null
    exit 0
fi
if [[ ${1:-} == simctl && ${2:-} == list ]]; then
    cat <<'LIST'
== Devices ==
-- iOS 18.2 --
    iPhone 17 (BBBBBBBB-2222-3333-4444-555555555555) (Shutdown)
LIST
    exit 0
fi
exit 0
EOF
    chmod +x "$fake_bin/xcrun"

    PATH="$fake_bin:$PATH" \
    FAKE_LOG="$log_file" \
    FAKE_STATE_DIR="$state_dir" \
    "$script" \
        --platform ios \
        --device "BBBBBBBB-2222-3333-4444-555555555555" \
        --skip-build \
        --keep-device-booted \
        --outpost-bin "$fake_bin/outpost" \
        --seed-bin "$fake_bin/outpost-seed" \
        --flows "$flow_file" \
        --artifacts-dir "$artifacts_dir" \
        --junit-out "$junit_out" >/dev/null 2>&1

    local calls
    calls=$(cat "$log_file")
    assert_contains "$calls" "xcrun simctl terminate BBBBBBBB-2222-3333-4444-555555555555 dev.mobile.maestro-driver-iosUITests.xctrunner"
    assert_not_contains "$calls" "xcrun simctl shutdown BBBBBBBB-2222-3333-4444-555555555555"

    # Verify process-level cleanup kills a stand-in xcodebuild driver matching the
    # target UDID while leaving an unrelated simulator's driver untouched.
    local target_pid="" other_pid=""
    python3 -c 'import os, time; time.sleep(60)' \
        "xcodebuild" "test-without-building" \
        "-xctestrun" "/tmp/maestro-driver-ios-config.xctestrun" \
        "-destination" "id=BBBBBBBB-2222-3333-4444-555555555555" &
    target_pid=$!
    python3 -c 'import os, time; time.sleep(60)' \
        "xcodebuild" "test-without-building" \
        "-xctestrun" "/tmp/maestro-driver-ios-config.xctestrun" \
        "-destination" "id=CCCCCCCC-9999-8888-7777-666666666666" &
    other_pid=$!

    local rc=0
    PATH="$fake_bin:$PATH" \
    FAKE_LOG="$log_file" \
    FAKE_STATE_DIR="$state_dir" \
    "$script" \
        --platform ios \
        --device "BBBBBBBB-2222-3333-4444-555555555555" \
        --skip-build \
        --keep-device-booted \
        --outpost-bin "$fake_bin/outpost" \
        --seed-bin "$fake_bin/outpost-seed" \
        --flows "$flow_file" \
        --artifacts-dir "$artifacts_dir" \
        --junit-out "$junit_out" >/dev/null 2>&1 || rc=$?

    local target_alive=0 other_alive=0
    if kill -0 "$target_pid" 2>/dev/null; then
        target_alive=1
        kill -KILL "$target_pid" 2>/dev/null || true
    fi
    if kill -0 "$other_pid" 2>/dev/null; then
        other_alive=1
        kill -KILL "$other_pid" 2>/dev/null || true
    fi
    wait "$target_pid" 2>/dev/null || true
    wait "$other_pid" 2>/dev/null || true

    assert_eq "$rc" "0" "run-mobile-e2e should succeed"
    assert_eq "$target_alive" "0" "target UDID xcodebuild driver should be terminated"
    assert_eq "$other_alive" "1" "other UDID xcodebuild driver should survive"
}

test_ios_driver_timeout_retries_once_but_flow_failure_does_not() {
    local t="$scratch/$current"
    local fake_bin="$t/bin"
    local state_dir="$t/state"
    local log_file="$t/calls.log"
    local artifacts_dir="$t/artifacts"
    local junit_out="$t/junit.xml"
    local flow_file="$t/01-smoke.yaml"
    mkdir -p "$artifacts_dir"
    printf 'appId: com.tumbleweedlabs.outpost.dev\n---\n- launchApp\n' >"$flow_file"

    make_fake_binaries "$fake_bin" "$state_dir"
    cat >"$fake_bin/xcrun" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'xcrun %s\n' "$*" >>"$FAKE_LOG"
if [[ ${1:-} == --sdk && ${2:-} == iphonesimulator && ${3:-} == --show-sdk-path ]]; then
    printf '%s\n' "$FAKE_STATE_DIR"
    exit 0
fi
if [[ ${1:-} == --sdk && ${2:-} == iphonesimulator && ${3:-} == clang ]]; then
    cat >/dev/null
    exit 0
fi
if [[ ${1:-} == simctl && ${2:-} == list ]]; then
    cat <<'LIST'
== Devices ==
-- iOS 18.2 --
    iPhone 17 (DDDDDDDD-1111-2222-3333-444444444444) (Booted)
LIST
    exit 0
fi
exit 0
EOF
    chmod +x "$fake_bin/xcrun"

    # Attempt 1 fails with IOSDriverTimeoutException; attempt 2 succeeds.
    cat >"$fake_bin/maestro" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
count_file="$FAKE_STATE_DIR/maestro-attempts"
n=0
if [[ -f $count_file ]]; then n=$(cat "$count_file"); fi
n=$((n + 1))
printf '%s\n' "$n" >"$count_file"
printf 'maestro attempt=%s %s\n' "$n" "$*" >>"$FAKE_LOG"
if [[ ${FAKE_MAESTRO_MODE:-} == timeout-once && $n -eq 1 ]]; then
    echo "xcuitest.installer.LocalXCTestInstaller\$IOSDriverTimeoutException: iOS driver not ready in time" >&2
    exit 1
fi
if [[ ${FAKE_MAESTRO_MODE:-} == flow-fail ]]; then
    echo "Assertion is false: id: email-screen is visible" >&2
    exit 1
fi
out_xml=""
while (($# > 0)); do
    if [[ $1 == --output ]]; then out_xml=$2; shift 2; else shift; fi
done
printf '<testsuites><testsuite name="ok" tests="1" failures="0"/></testsuites>\n' >"$out_xml"
EOF
    chmod +x "$fake_bin/maestro"

    local out=""
    out=$(FAKE_MAESTRO_MODE=timeout-once \
    PATH="$fake_bin:$PATH" \
    FAKE_LOG="$log_file" \
    FAKE_STATE_DIR="$state_dir" \
    "$script" \
        --platform ios \
        --device "DDDDDDDD-1111-2222-3333-444444444444" \
        --skip-build \
        --outpost-bin "$fake_bin/outpost" \
        --seed-bin "$fake_bin/outpost-seed" \
        --flows "$flow_file" \
        --artifacts-dir "$artifacts_dir" \
        --junit-out "$junit_out" 2>&1)

    assert_contains "$out" "cleaning up driver and retrying once"
    assert_eq "$(cat "$state_dir/maestro-attempts")" "2" "IOSDriverTimeoutException should retry once"

    # Real flow assertion failure must NOT retry.
    rm -f "$state_dir/maestro-attempts"
    local rc=0
    FAKE_MAESTRO_MODE=flow-fail \
    PATH="$fake_bin:$PATH" \
    FAKE_LOG="$log_file" \
    FAKE_STATE_DIR="$state_dir" \
    "$script" \
        --platform ios \
        --device "DDDDDDDD-1111-2222-3333-444444444444" \
        --skip-build \
        --outpost-bin "$fake_bin/outpost" \
        --seed-bin "$fake_bin/outpost-seed" \
        --flows "$flow_file" \
        --artifacts-dir "$artifacts_dir" \
        --junit-out "$junit_out" >/dev/null 2>&1 || rc=$?

    assert_eq "$rc" "1" "flow assertion failure should exit non-zero"
    assert_eq "$(cat "$state_dir/maestro-attempts")" "1" "flow assertion failure must not retry"
}

test_ios_https_readiness_retries_and_fails_cleanly() {
    local t="$scratch/$current"
    local fake_bin="$t/bin"
    local state_dir="$t/state"
    local log_file="$t/calls.log"
    local artifacts_dir="$t/artifacts"
    local junit_out="$t/junit.xml"
    local flow_file="$t/01-smoke.yaml"
    local udid="EEEEEEEE-1111-2222-3333-444444444444"
    mkdir -p "$artifacts_dir"
    printf 'appId: com.tumbleweedlabs.outpost.dev\n---\n- launchApp\n' >"$flow_file"

    make_fake_binaries "$fake_bin" "$state_dir"
    cat >"$fake_bin/xcrun" <<EOF
#!/usr/bin/env bash
set -euo pipefail
printf 'xcrun %s\n' "\$*" >>"\$FAKE_LOG"
if [[ \${1:-} == --sdk && \${2:-} == iphonesimulator && \${3:-} == --show-sdk-path ]]; then
    printf '%s\n' "\$FAKE_STATE_DIR"
    exit 0
fi
if [[ \${1:-} == --sdk && \${2:-} == iphonesimulator && \${3:-} == clang ]]; then
    cat >/dev/null
    out_bin=""
    shift 3
    while ((\$# > 0)); do
        if [[ \$1 == -o && \$# -ge 2 ]]; then
            out_bin=\$2
            shift 2
        else
            shift
        fi
    done
    cat >"\$out_bin" <<'PROBE'
#!/usr/bin/env bash
set -euo pipefail
count_file="\$FAKE_STATE_DIR/probe-attempts"
n=0
if [[ -f \$count_file ]]; then n=\$(cat "\$count_file"); fi
n=\$((n + 1))
printf '%s\n' "\$n" >"\$count_file"
if [[ \${FAKE_PROBE_MODE:-} == fail-once && \$n -eq 1 ]]; then
    echo "probe error (NSURLErrorDomain -1202): The certificate for this server is invalid." >&2
    exit 1
fi
if [[ \${FAKE_PROBE_MODE:-} == always-fail ]]; then
    echo "probe timed out" >&2
    exit 1
fi
curl --cacert "\$FAKE_STATE_DIR/ios-ca.pem" --connect-timeout 2 --max-time 3 -fsS "\$1" >/dev/null
PROBE
    chmod +x "\$out_bin"
    exit 0
fi
if [[ \${1:-} == simctl && \${2:-} == list && \${3:-} == devices && \${4:-} == booted ]]; then
    printf '== Devices ==\n-- iOS 26.2 --\n    iPhone 17 Pro ($udid) (Booted)\n'
    exit 0
fi
if [[ \${1:-} == simctl && \${2:-} == keychain && \${4:-} == add-root-cert ]]; then
    cp -- "\$5" "\$FAKE_STATE_DIR/ios-ca.pem"
    exit 0
fi
if [[ \${1:-} == simctl && \${2:-} == spawn && -x \${4:-} ]]; then
    shift 3
    exec "\$@"
fi
exit 0
EOF
    chmod +x "$fake_bin/xcrun"

    # Case 1: Attempt 1 fails with untrusted cert; runner re-applies CA trust and passes on attempt 2.
    local out=""
    out=$(FAKE_PROBE_MODE=fail-once \
    PATH="$fake_bin:$PATH" \
    FAKE_LOG="$log_file" \
    FAKE_STATE_DIR="$state_dir" \
    "$script" \
        --platform ios \
        --device "$udid" \
        --skip-build \
        --outpost-bin "$fake_bin/outpost" \
        --seed-bin "$fake_bin/outpost-seed" \
        --flows "$flow_file" \
        --artifacts-dir "$artifacts_dir" \
        --junit-out "$junit_out" 2>&1)

    assert_contains "$out" "re-applying CA trust and retrying"
    assert_contains "$out" "Verified iOS Simulator HTTPS and CA trust from inside $udid"
    assert_eq "$(cat "$state_dir/probe-attempts")" "2" "HTTPS probe should succeed on second attempt"

    local ca_adds
    ca_adds=$(grep -c "xcrun simctl keychain $udid add-root-cert" "$log_file")
    assert_eq "$ca_adds" "2" "CA trust should be re-applied before retrying probe"

    local probe_line maestro_line
    probe_line=$(grep -n "xcrun simctl spawn $udid .*ios-https-probe https://localhost:" "$log_file" | tail -n 1 | cut -d: -f1)
    maestro_line=$(grep -n "^maestro test " "$log_file" | head -n 1 | cut -d: -f1)
    [[ -n $probe_line && -n $maestro_line && $probe_line -lt $maestro_line ]] ||
        fail "iOS HTTPS probe (line ${probe_line:-none}) must complete before maestro test (line ${maestro_line:-none})"

    # Case 2: All attempts fail until deadline; runner aborts cleanly before launching Maestro and stops outpost.
    rm -f "$state_dir/probe-attempts" "$log_file"
    local rc=0 fail_out=""
    fail_out=$(FAKE_PROBE_MODE=always-fail \
    IOS_HTTPS_READINESS_TIMEOUT_SECONDS=2 \
    PATH="$fake_bin:$PATH" \
    FAKE_LOG="$log_file" \
    FAKE_STATE_DIR="$state_dir" \
    "$script" \
        --platform ios \
        --device "$udid" \
        --skip-build \
        --outpost-bin "$fake_bin/outpost" \
        --seed-bin "$fake_bin/outpost-seed" \
        --flows "$flow_file" \
        --artifacts-dir "$artifacts_dir" \
        --junit-out "$junit_out" 2>&1) || rc=$?

    assert_eq "$rc" "1" "persistent simulator HTTPS failure must exit non-zero"
    assert_contains "$fail_out" "probe timed out"
    assert_contains "$fail_out" "iOS Simulator failed HTTPS / CA trust readiness check"
    local attempts
    attempts=$(cat "$state_dir/probe-attempts")
    [[ $attempts -ge 2 ]] || fail "HTTPS probe should retry until deadline (got $attempts attempt(s))"
    assert_not_contains "$(cat "$log_file")" "maestro test"

    local srv_pid
    srv_pid=$(cat "$state_dir/server.pid")
    if kill -0 "$srv_pid" 2>/dev/null; then
        fail "outpost server pid $srv_pid still running after failed HTTPS readiness check"
    fi
}

run_case "cli_validation" test_cli_validation
run_case "ios_runner_e2e_certs_and_teardown" test_ios_runner_e2e_certs_and_teardown
run_case "ios_autofill_profile_disabled_before_boot" test_ios_autofill_profile_disabled_before_boot
run_case "ios_scheme_approval_plist_fallback" test_ios_scheme_approval_plist_fallback
run_case "ios_keep_device_booted_and_driver_cleanup" test_ios_keep_device_booted_and_driver_cleanup
run_case "ios_driver_timeout_retries_once_but_flow_failure_does_not" test_ios_driver_timeout_retries_once_but_flow_failure_does_not
run_case "ios_https_readiness_retries_and_fails_cleanly" test_ios_https_readiness_retries_and_fails_cleanly
run_case "android_runner_device_selection_tags_and_failure_teardown" test_android_runner_device_selection_tags_and_failure_teardown
run_case "shellcheck_and_syntax" lint

if ((failures > 0)); then
    printf '%d test(s) failed\n' "$failures" >&2
    exit 1
fi
printf 'All run-mobile-e2e tests passed.\n'
