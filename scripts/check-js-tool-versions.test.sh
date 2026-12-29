#!/usr/bin/env bash
# Exercises scripts/check-js-tool-versions against throwaway fixture repositories.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/check-js-tool-versions"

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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/check-js-tool-versions-test.XXXXXX")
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

write_manifest() {
    local path=$1
    local name=$2
    local ts_ver=$3
    local oxlint_ver=$4
    local tsgolint_ver=$5
    local oxfmt_ver=$6
    cat >"$path" <<EOF
{
  "name": "$name",
  "private": true,
  "devDependencies": {
    "typescript": "$ts_ver",
    "oxlint": "$oxlint_ver",
    "oxlint-tsgolint": "$tsgolint_ver",
    "oxfmt": "$oxfmt_ver"
  }
}
EOF
}

write_lockfile() {
    local path=$1
    local ts_ver=$2
    local oxlint_ver=$3
    local tsgolint_ver=$4
    local oxfmt_ver=$5
    cat >"$path" <<EOF
{
  "lockfileVersion": 3,
  "packages": {
    "": {},
    "node_modules/typescript": { "version": "$ts_ver", "dev": true },
    "node_modules/oxlint": { "version": "$oxlint_ver", "dev": true },
    "node_modules/oxlint-tsgolint": { "version": "$tsgolint_ver", "dev": true },
    "node_modules/oxfmt": { "version": "$oxfmt_ver", "dev": true }
  }
}
EOF
}

make_fixture_repo() {
    local dir=$1
    mkdir -p "$dir/scripts" "$dir/web" "$dir/mobile"
    cp -- "$script" "$dir/scripts/check-js-tool-versions"
    chmod +x "$dir/scripts/check-js-tool-versions"
    write_manifest "$dir/web/package.json" "outpost-web" "7.1.2" "1.100.0" "7.1.2000" "0.85.0"
    write_manifest "$dir/mobile/package.json" "outpost-mobile" "7.1.2" "1.100.0" "7.1.2000" "0.85.0"
    write_lockfile "$dir/web/package-lock.json" "7.1.2" "1.100.0" "7.1.2000" "0.85.0"
    write_lockfile "$dir/mobile/package-lock.json" "7.1.2" "1.100.0" "7.1.2000" "0.85.0"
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

test_passes_when_all_pins_match() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"

    local out
    out=$("$t/repo/scripts/check-js-tool-versions" 2>&1)
    assert_contains "$out" "JS dev-tool version parity check passed"
    assert_contains "$out" "typescript=7.1.2"
    assert_contains "$out" "oxlint=1.100.0"
    assert_contains "$out" "oxlint-tsgolint=7.1.2000"
    assert_contains "$out" "oxfmt=0.85.0"
}

test_passes_without_lockfiles_in_minimal_fixture() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    rm -f "$t/repo/web/package-lock.json" "$t/repo/mobile/package-lock.json"

    local out
    out=$("$t/repo/scripts/check-js-tool-versions" 2>&1)
    assert_contains "$out" "JS dev-tool version parity check passed"
}

test_fails_when_each_tool_drifts_between_web_and_mobile() {
    local tool
    for tool in typescript oxlint oxlint-tsgolint oxfmt; do
        local t="$scratch/$current-$tool"
        make_fixture_repo "$t/repo"
        python3 -I - "$t/repo/mobile/package.json" "$t/repo/mobile/package-lock.json" "$tool" <<'PY'
import json, sys
pkg_path, lock_path, tool = sys.argv[1], sys.argv[2], sys.argv[3]
with open(pkg_path, encoding="utf-8") as fh:
    pkg = json.load(fh)
pkg["devDependencies"][tool] = "9.9.9"
with open(pkg_path, "w", encoding="utf-8") as fh:
    json.dump(pkg, fh)
with open(lock_path, encoding="utf-8") as fh:
    lock = json.load(fh)
lock["packages"][f"node_modules/{tool}"]["version"] = "9.9.9"
with open(lock_path, "w", encoding="utf-8") as fh:
    json.dump(lock, fh)
PY
        local out status=0
        out=$("$t/repo/scripts/check-js-tool-versions" 2>&1) || status=$?
        ((status != 0)) || fail "expected failure when $tool drifts"
        assert_contains "$out" "version drift"
        assert_contains "$out" "$tool"
        assert_contains "$out" "9.9.9"
    done
}

test_fails_when_each_tool_pin_is_missing() {
    local tool
    for tool in typescript oxlint oxlint-tsgolint oxfmt; do
        local t="$scratch/$current-$tool"
        make_fixture_repo "$t/repo"
        python3 -I - "$t/repo/web/package.json" "$tool" <<'PY'
import json, sys
pkg_path, tool = sys.argv[1], sys.argv[2]
with open(pkg_path, encoding="utf-8") as fh:
    pkg = json.load(fh)
del pkg["devDependencies"][tool]
with open(pkg_path, "w", encoding="utf-8") as fh:
    json.dump(pkg, fh)
PY
        local out status=0
        out=$("$t/repo/scripts/check-js-tool-versions" 2>&1) || status=$?
        ((status != 0)) || fail "expected failure when web/package.json omits $tool"
        assert_contains "$out" "web/package.json is missing devDependencies.$tool"
    done
}

test_fails_when_tool_is_in_dependencies_instead_of_dev_dependencies() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    python3 -I - "$t/repo/mobile/package.json" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    pkg = json.load(fh)
ver = pkg["devDependencies"].pop("oxfmt")
pkg["dependencies"] = {"oxfmt": ver}
with open(sys.argv[1], "w", encoding="utf-8") as fh:
    json.dump(pkg, fh)
PY
    local out status=0
    out=$("$t/repo/scripts/check-js-tool-versions" 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when oxfmt is placed in dependencies"
    assert_contains "$out" "dependencies instead of devDependencies"
}

test_fails_when_pin_uses_range_or_alias() {
    local bad_spec
    for bad_spec in "^7.1.2" "~7.1.2" ">=7.1.2" "latest" "npm:typescript@5.9.3"; do
        local safe_name
        safe_name=$(printf '%s' "$bad_spec" | tr -cs 'A-Za-z0-9' '_')
        local t="$scratch/$current-$safe_name"
        make_fixture_repo "$t/repo"
        python3 -I - "$t/repo/web/package.json" "$bad_spec" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    pkg = json.load(fh)
pkg["devDependencies"]["typescript"] = sys.argv[2]
with open(sys.argv[1], "w", encoding="utf-8") as fh:
    json.dump(pkg, fh)
PY
        local out status=0
        out=$("$t/repo/scripts/check-js-tool-versions" 2>&1) || status=$?
        ((status != 0)) || fail "expected failure for non-exact pin $bad_spec"
        assert_contains "$out" "exact X.Y.Z version pin"
        assert_contains "$out" "typescript"
    done
}

test_fails_when_lockfile_drifts_from_manifest() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    write_lockfile "$t/repo/web/package-lock.json" "5.9.3" "1.100.0" "7.1.2000" "0.85.0"

    local out status=0
    out=$("$t/repo/scripts/check-js-tool-versions" 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when web/package-lock.json downgrades typescript"
    assert_contains "$out" "web/package-lock.json"
    assert_contains "$out" "5.9.3"
    assert_contains "$out" "7.1.2"
}

test_fails_when_manifest_missing() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    rm -f "$t/repo/mobile/package.json"

    local out status=0
    out=$("$t/repo/scripts/check-js-tool-versions" 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when mobile/package.json is missing"
    assert_contains "$out" "missing mobile/package.json"
}

test_fails_when_drive_tray_adds_lockfile_or_node_modules() {
    local t="$scratch/$current-lock"
    make_fixture_repo "$t/repo"
    mkdir -p "$t/repo/drive/tray"
    printf '{}\n' >"$t/repo/drive/tray/package-lock.json"

    local out status=0
    out=$("$t/repo/scripts/check-js-tool-versions" 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when drive/tray/package-lock.json exists"
    assert_contains "$out" "drive/tray/package-lock.json"

    local t2="$scratch/$current-nm"
    make_fixture_repo "$t2/repo"
    mkdir -p "$t2/repo/drive/tray/node_modules"

    out=""
    status=0
    out=$("$t2/repo/scripts/check-js-tool-versions" 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when drive/tray/node_modules exists"
    assert_contains "$out" "drive/tray/node_modules"
}

test_help_and_unknown_args() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"

    local help_out
    help_out=$("$t/repo/scripts/check-js-tool-versions" --help 2>&1)
    assert_contains "$help_out" "Usage: scripts/check-js-tool-versions"

    local status=0
    "$t/repo/scripts/check-js-tool-versions" --bogus >/dev/null 2>&1 || status=$?
    ((status == 2)) || fail "expected exit 2 for unknown arg; got $status"
}

lint
run test_passes_when_all_pins_match
run test_passes_without_lockfiles_in_minimal_fixture
run test_fails_when_each_tool_drifts_between_web_and_mobile
run test_fails_when_each_tool_pin_is_missing
run test_fails_when_tool_is_in_dependencies_instead_of_dev_dependencies
run test_fails_when_pin_uses_range_or_alias
run test_fails_when_lockfile_drifts_from_manifest
run test_fails_when_manifest_missing
run test_fails_when_drive_tray_adds_lockfile_or_node_modules
run test_help_and_unknown_args

if ((failures > 0)); then
    printf '%d check-js-tool-versions test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "check-js-tool-versions tests passed"
