#!/usr/bin/env bash
# Exercises scripts/check-binary against a stand-in outpost binary: a small
# Python HTTP server for `serve` and a canned report for `doctor --json`. Each
# case writes the stand-in's behaviour to a `mode` file beside it, because
# check-binary runs the binary with an empty environment.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/check-binary"

lint() {
    if ! shellcheck --version >/dev/null 2>&1; then
        if [[ -n ${CI:-} ]]; then
            echo "shellcheck is required in CI" >&2
            exit 1
        fi
        echo "shellcheck not found; skipping lint (CI runs it)" >&2
        return
    fi
    shellcheck "$script" "${BASH_SOURCE[0]}" "$root/scripts/test-docker.sh" "$root/scripts/test-docker-prebuilt.sh"
}

command -v python3 >/dev/null 2>&1 || { echo "python3 is required for the stand-in outpost" >&2; exit 1; }

scratch=$(mktemp -d "${TMPDIR:-/tmp}/check-binary-test.XXXXXX")
scratch=$(cd -- "$scratch" && pwd -P)
trap 'rm -rf -- "$scratch"' EXIT
failures=0
current=""

host_os=$(uname -s | tr '[:upper:]' '[:lower:]')
case $(uname -m) in
x86_64 | amd64) host_arch=amd64 ;;
aarch64 | arm64) host_arch=arm64 ;;
*) host_arch=$(uname -m) ;;
esac
host="$host_os/$host_arch"
other=linux/amd64
[[ $host != linux/amd64 ]] || other=linux/arm64

fail() {
    printf 'FAIL %s: %s\n' "$current" "$*" >&2
    return 1
}

assert_contains() {
    [[ $1 == *"$2"* ]] || fail "expected output to contain '$2'; got: $1"
}

# make_fake <dir> <mode>: writes <dir>/outpost. Modes: ok, doctor-fail,
# doctor-reports-fail, wrong-version, crash, bad-shutdown, ignore-term,
# initialized.
make_fake() {
    local dir=$1 mode=$2
    mkdir -p "$dir"
    printf '%s\n' "$mode" >"$dir/mode"
    cat >"$dir/outpost" <<'EOF'
#!/usr/bin/env python3
import json, os, signal, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

here = os.path.dirname(os.path.abspath(__file__))
mode = open(os.path.join(here, "mode")).read().strip()
with open(os.path.join(here, "calls"), "a") as calls:
    calls.write(" ".join(sys.argv[1:]) + " data=" + os.environ.get("OUTPOST_DATA_DIR", "") +
                " leaked=" + os.environ.get("OUTPOST_LEAK", "") + "\n")

if sys.argv[1:] == ["doctor", "--json"]:
    status = "fail" if mode == "doctor-reports-fail" else "warning"
    print(json.dumps({"ok": status != "fail", "status": status,
                      "counts": {"pass": 1, "warning": int(status == "warning"), "fail": int(status == "fail")},
                      "checks": [{"id": "database_integrity", "status": "pass", "message": "fine"},
                                 {"id": "media_tools", "status": status, "message": "tools"}]}))
    sys.exit(1 if mode == "doctor-fail" else 0)

if sys.argv[1:] != ["serve"]:
    sys.exit(2)
if mode == "crash":
    print(json.dumps({"msg": "open database", "error": "boom"}), file=sys.stderr)
    sys.exit(3)

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/readyz":
            self.reply(200, {"status": "ok"})
        elif self.path == "/api/v1/meta":
            self.reply(200, {"initialized": mode == "initialized",
                             "server_version": "9.9.9" if mode == "wrong-version" else "1.2.3"})
        else:
            self.reply(404, {})

    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        self.rfile.read(length)
        if self.path == "/api/v1/auth/setup" and self.headers.get("Origin") == "http://localhost:8080":
            self.reply(201, {"user": {"id": "usr_1", "is_admin": True}})
        else:
            self.reply(403, {})

server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
with open(os.path.join(here, "serve.pid"), "w") as f:
    f.write(str(os.getpid()))
def stop(*_):
    sys.exit(5 if mode == "bad-shutdown" else 0)
signal.signal(signal.SIGTERM, signal.SIG_IGN if mode == "ignore-term" else stop)
print(json.dumps({"msg": "listening", "addr": "127.0.0.1:%d" % server.server_address[1]}), file=sys.stderr, flush=True)
server.serve_forever()
EOF
    chmod +x "$dir/outpost"
}

run() {
    current=$1
    local status
    printf '... %s\n' "$current"
    set +e
    (
        set -e
        "$current"
    )
    status=$?
    set -e
    if ((status != 0)); then
        printf 'FAIL %s\n' "$current" >&2
        failures=$((failures + 1))
    fi
}

expect_failure() {
    local message=$1
    shift
    if out=$("$@" 2>&1); then
        fail "expected failure; got: $out"
    fi
    assert_contains "$out" "$message"
}

test_passes_a_healthy_binary_with_a_clean_environment() {
    local t="$scratch/$current"
    make_fake "$t" ok
    out=$(OUTPOST_LEAK=yes OUTPOST_DATA_DIR=/nowhere "$script" --target "$host" --version 1.2.3 "$t/outpost" 2>&1)
    assert_contains "$out" "check-binary: PASS ($host)"
    assert_contains "$out" "[warning] media_tools: tools"
    calls=$(cat "$t/calls")
    [[ $calls != *"leaked=yes"* && $calls != *"data=/nowhere"* ]] || fail "caller environment reached outpost: $calls"
    local serve_data doctor_data
    serve_data=$(sed -n 's/^serve data=\([^ ]*\) .*/\1/p' "$t/calls")
    doctor_data=$(sed -n 's/^doctor --json data=\([^ ]*\) .*/\1/p' "$t/calls")
    [[ -n $serve_data && $serve_data == "$doctor_data" ]] || fail "serve and doctor did not share one data folder: $calls"
    [[ ! -e $serve_data ]] || fail "the throwaway data folder $serve_data was left behind"
}

test_unpacks_a_release_archive() {
    local t="$scratch/$current"
    make_fake "$t/outpost-v1.2.3-$host_os-$host_arch" ok
    printf 'license\n' >"$t/outpost-v1.2.3-$host_os-$host_arch/LICENSE"
    printf 'notice\n' >"$t/outpost-v1.2.3-$host_os-$host_arch/NOTICE"
    mkdir -p "$t/outpost-v1.2.3-$host_os-$host_arch/notices"
    printf 'go,x,MIT\n' >"$t/outpost-v1.2.3-$host_os-$host_arch/notices/dependencies.csv"
    tar -czf "$t/release.tar.gz" -C "$t" "outpost-v1.2.3-$host_os-$host_arch"
    out=$("$script" --version 1.2.3 "$t/release.tar.gz" 2>&1)
    assert_contains "$out" "check-binary: PASS"
}

test_rejects_an_archive_without_notices() {
    local t="$scratch/$current"
    make_fake "$t/outpost-v1.2.3" ok
    tar -czf "$t/release.tar.gz" -C "$t" outpost-v1.2.3
    expect_failure "is missing LICENSE" "$script" "$t/release.tar.gz"
}

test_refuses_a_different_target() {
    local t="$scratch/$current"
    make_fake "$t" ok
    expect_failure "not $other: run the check on a matching machine" "$script" --target "$other" "$t/outpost"
    [[ ! -e $t/calls ]] || fail "the binary ran on the wrong target"
}

test_fails_when_doctor_exits_non_zero() {
    local t="$scratch/$current"
    make_fake "$t" doctor-fail
    expect_failure "outpost doctor exited with status 1" "$script" "$t/outpost"
}

test_fails_when_doctor_reports_a_failing_check() {
    local t="$scratch/$current"
    make_fake "$t" doctor-reports-fail
    expect_failure "outpost doctor reported a failing check" "$script" "$t/outpost"
}

test_fails_on_the_wrong_version() {
    local t="$scratch/$current"
    make_fake "$t" wrong-version
    expect_failure 'expected server version 1.2.3, got: "9.9.9"' "$script" --version 1.2.3 "$t/outpost"
}

test_fails_when_a_fresh_install_says_it_is_initialized() {
    local t="$scratch/$current"
    make_fake "$t" initialized
    expect_failure "a fresh install reported itself initialized" "$script" "$t/outpost"
}

test_fails_and_shows_the_log_when_serve_exits_early() {
    local t="$scratch/$current"
    make_fake "$t" crash
    expect_failure "outpost serve exited with status 3 before it was listening" "$script" "$t/outpost"
    assert_contains "$out" '"error": "boom"'
}

test_fails_when_shutdown_is_not_clean() {
    local t="$scratch/$current"
    make_fake "$t" bad-shutdown
    expect_failure "outpost serve exited with status 5 after SIGTERM" "$script" "$t/outpost"
}

test_kills_a_server_that_ignores_sigterm() {
    local t="$scratch/$current" pid
    make_fake "$t" ignore-term
    expect_failure "outpost serve did not exit within 1s of SIGTERM" env CHECK_BINARY_STOP_TIMEOUT=1 "$script" "$t/outpost"
    pid=$(cat "$t/serve.pid")
    if kill -0 "$pid" 2>/dev/null; then
        kill -KILL "$pid" 2>/dev/null || true
        fail "outpost serve ($pid) was left running"
    fi
}

test_rejects_bad_arguments() {
    expect_failure "missing binary or archive" "$script"
    expect_failure "unknown argument: --bogus" "$script" --bogus
    expect_failure "no such file" "$script" "$scratch/missing"
}

lint
run test_passes_a_healthy_binary_with_a_clean_environment
run test_unpacks_a_release_archive
run test_rejects_an_archive_without_notices
run test_refuses_a_different_target
run test_fails_when_doctor_exits_non_zero
run test_fails_when_doctor_reports_a_failing_check
run test_fails_on_the_wrong_version
run test_fails_when_a_fresh_install_says_it_is_initialized
run test_fails_and_shows_the_log_when_serve_exits_early
run test_fails_when_shutdown_is_not_clean
run test_kills_a_server_that_ignores_sigterm
run test_rejects_bad_arguments

if ((failures > 0)); then
    printf '%d check-binary test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "check-binary tests passed"
