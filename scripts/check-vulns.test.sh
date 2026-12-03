#!/usr/bin/env bash
# Exercises scripts/check-vulns with stand-in go and npm binaries so it runs
# fast with no network access. Run with `make test-check-vulns`.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/check-vulns"

lint() {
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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/check-vulns-test.XXXXXX")
scratch=$(cd -- "$scratch" && pwd -P)
trap 'rm -rf -- "$scratch"' EXIT

failures=0
current=""

fail() {
    printf 'FAIL %s: %s\n' "$current" "$*" >&2
    return 1
}

assert_contains() {
    [[ $1 == *"$2"* ]] || fail "expected output to contain '$2'; got: $1"
}

make_fixture_repo() {
    local dir=$1
    mkdir -p "$dir/scripts" "$dir/web"
    cp -- "$script" "$dir/scripts/check-vulns"
    chmod +x "$dir/scripts/check-vulns"
    printf 'module example.test/outpost\n\ngo 1.27.3\n' >"$dir/go.mod"
    printf '{"name":"outpost-web","lockfileVersion":3}\n' >"$dir/web/package-lock.json"
}

make_fake_bin() {
    local bin=$1 log=$2
    mkdir -p "$bin"
    cat >"$bin/go" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "go PWD=$PWD CGO_ENABLED=${CGO_ENABLED:-} $*" >>"$FAKE_LOG"
if [[ -n ${FAKE_GO_MSG:-} ]]; then
    echo "$FAKE_GO_MSG"
fi
exit "${FAKE_GO_EXIT:-0}"
EOF
    cat >"$bin/npm" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "npm PWD=$PWD $*" >>"$FAKE_LOG"
if [[ -n ${FAKE_NPM_MSG:-} ]]; then
    echo "$FAKE_NPM_MSG"
fi
exit "${FAKE_NPM_EXIT:-0}"
EOF
    chmod +x "$bin/go" "$bin/npm"
    : >"$log"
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

test_passes_when_both_scans_clean() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_fake_bin "$t/bin" "$t/log"

    mkdir -p "$t/caller"
    out=$(
        cd "$t/caller"
        PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
            FAKE_GO_MSG="No vulnerabilities found." \
            FAKE_NPM_MSG="found 0 vulnerabilities" \
            "$t/repo/scripts/check-vulns" 2>&1
    )
    assert_contains "$out" "No vulnerabilities found."
    assert_contains "$out" "found 0 vulnerabilities"

    local log
    log=$(cat "$t/log")
    assert_contains "$log" "go PWD=$t/repo CGO_ENABLED=0 run golang.org/x/vuln/cmd/govulncheck@v1.10.0 -mode=source -scan=symbol ./cmd/outpost"
    assert_contains "$log" "npm PWD=$t/repo --prefix web audit --omit=dev --package-lock-only"
}

test_fails_when_go_scan_finds_reachable_vuln_and_still_runs_web_audit() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_fake_bin "$t/bin" "$t/log"

    local out status=0
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        FAKE_GO_EXIT=3 FAKE_GO_MSG="Vulnerability #1: GO-2026-0001" \
        FAKE_NPM_EXIT=0 FAKE_NPM_MSG="found 0 vulnerabilities" \
        "$t/repo/scripts/check-vulns" 2>&1) || status=$?

    ((status != 0)) || fail "expected non-zero exit when govulncheck exits 3"
    assert_contains "$out" "Vulnerability #1: GO-2026-0001"
    assert_contains "$out" "found 0 vulnerabilities"
    assert_contains "$(cat "$t/log")" "npm PWD=$t/repo --prefix web audit --omit=dev --package-lock-only"
}

test_fails_when_web_audit_finds_vuln() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_fake_bin "$t/bin" "$t/log"

    local out status=0
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        FAKE_GO_EXIT=0 FAKE_GO_MSG="No vulnerabilities found." \
        FAKE_NPM_EXIT=1 FAKE_NPM_MSG="1 high severity vulnerability" \
        "$t/repo/scripts/check-vulns" 2>&1) || status=$?

    ((status != 0)) || fail "expected non-zero exit when npm audit fails"
    assert_contains "$out" "1 high severity vulnerability"
}

test_fails_when_both_scans_fail() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_fake_bin "$t/bin" "$t/log"

    local out status=0
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        FAKE_GO_EXIT=3 FAKE_GO_MSG="GO-VULN" \
        FAKE_NPM_EXIT=1 FAKE_NPM_MSG="NPM-VULN" \
        "$t/repo/scripts/check-vulns" 2>&1) || status=$?

    ((status != 0)) || fail "expected non-zero exit when both scans fail"
    assert_contains "$out" "GO-VULN"
    assert_contains "$out" "NPM-VULN"
}

test_rejects_unknown_args_and_missing_files() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_fake_bin "$t/bin" "$t/log"

    local status=0
    PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$t/repo/scripts/check-vulns" --bogus >/dev/null 2>&1 || status=$?
    ((status == 2)) || fail "expected exit 2 for unknown flag; got $status"

    rm "$t/repo/web/package-lock.json"
    local out
    status=0
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$t/repo/scripts/check-vulns" 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when web/package-lock.json is missing"
    assert_contains "$out" "web/package-lock.json"
}

lint
run test_passes_when_both_scans_clean
run test_fails_when_go_scan_finds_reachable_vuln_and_still_runs_web_audit
run test_fails_when_web_audit_finds_vuln
run test_fails_when_both_scans_fail
run test_rejects_unknown_args_and_missing_files

if ((failures > 0)); then
    printf '%d check-vulns test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "check-vulns tests passed"
