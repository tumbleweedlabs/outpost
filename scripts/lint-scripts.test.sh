#!/usr/bin/env bash
# Black-box contract tests for repo-wide shell script linting (`make lint-scripts`
# / `scripts/lint-scripts`) and GitHub Actions workflow linting (`make lint-workflows`),
# verifying tracked script discovery, workflow lint pass, external-binary fallback
# vs. CI fail-hard behavior, and non-zero failure when an installed binary flags errors.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/lint-scripts"
makefile="$root/Makefile"

lint() {
    if ! command -v shellcheck >/dev/null 2>&1; then
        if [[ -n ${CI:-} ]]; then
            echo "shellcheck is required in CI" >&2
            exit 1
        fi
        echo "shellcheck not found; skipping lint (CI runs it)" >&2
        return
    fi
    shellcheck -x "$script" "${BASH_SOURCE[0]}"
}

scratch=$(mktemp -d "${TMPDIR:-/tmp}/lint-scripts-test.XXXXXX")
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

assert_not_contains() {
    [[ $1 != *"$2"* ]] || fail "expected output not to contain '$2'; got: $1"
}

assert_line_present() {
    local text=$1 needle=$2 line
    while IFS= read -r line; do
        [[ $line == "$needle" ]] && return 0
    done <<<"$text"
    fail "expected exact line '$needle' in output; got: $text"
}

assert_line_absent() {
    local text=$1 needle=$2 line
    while IFS= read -r line; do
        if [[ $line == "$needle" ]]; then
            fail "did not expect line '$needle' in output; got: $text"
        fi
    done <<<"$text"
}

# Build a minimal isolated PATH directory without host shellcheck/actionlint so
# tests behave identically on macOS (Homebrew) and Linux CI (/usr/bin/shellcheck).
make_bin_env() {
    local bin=$1 mode=${2:-}
    mkdir -p "$bin"
    local cmd path
    for cmd in bash sh env git make dirname basename cat chmod cp mkdir mktemp mv printf rm sed sort tr uname; do
        if path=$(command -v "$cmd" 2>/dev/null); then
            ln -sf "$path" "$bin/$cmd"
        fi
    done

    if [[ $mode == *shellcheck* ]]; then
        cat >"$bin/shellcheck" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
log=${FAKE_LOG:-/dev/null}
printf 'PWD=%s\n' "$(pwd -P)" >>"$log"
for arg in "$@"; do
    printf 'ARG=%s\n' "$arg" >>"$log"
done
if [[ -n ${FAKE_SHELLCHECK_FAIL:-} ]]; then
    echo "SC2086: Double quote to prevent globbing and word splitting." >&2
    exit 1
fi
exit 0
EOF
        chmod +x "$bin/shellcheck"
    fi

    if [[ $mode == *actionlint* ]]; then
        cat >"$bin/actionlint" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
log=${FAKE_LOG:-/dev/null}
printf 'PWD=%s\n' "$(pwd -P)" >>"$log"
printf 'ACTIONLINT_ARGS=%s\n' "$*" >>"$log"
if [[ -n ${FAKE_ACTIONLINT_FAIL:-} ]]; then
    echo ".github/workflows/ci.yml:10:5: property \"bogus\" is not defined [syntax-check]" >&2
    exit 1
fi
exit 0
EOF
        chmod +x "$bin/actionlint"
    fi
}

make_fixture_repo() {
    local dir=$1
    mkdir -p \
        "$dir/scripts" \
        "$dir/drive/ci" \
        "$dir/drive/macos/scripts" \
        "$dir/drive/packaging/appimage" \
        "$dir/mobile/scripts" \
        "$dir/src" \
        "$dir/.github/workflows"

    cp -- "$script" "$dir/scripts/lint-scripts"
    chmod +x "$dir/scripts/lint-scripts"

    # Tracked .sh scripts across all repo surfaces.
    printf '#!/usr/bin/env bash\necho ok\n' >"$dir/drive/ci/10-rust-checks.sh"
    printf '#!/usr/bin/env bash\necho ok\n' >"$dir/drive/macos/scripts/build-signed.sh"
    printf '#!/usr/bin/env bash\necho ok\n' >"$dir/mobile/scripts/release-ios.sh"
    printf '#!/bin/sh\necho ok\n' >"$dir/scripts/helper.sh"

    # Tracked extensionless sh/bash scripts covering supported shebang forms.
    printf '#!/bin/sh\necho apprun\n' >"$dir/drive/packaging/appimage/AppRun"
    printf '#!/usr/bin/env bash\necho docs\n' >"$dir/scripts/docs-screenshots"
    printf '#!/usr/bin/env sh\necho env-sh\n' >"$dir/scripts/env-sh-tool"
    printf '#!/usr/bin/env -S bash -eu\necho env-s\n' >"$dir/scripts/env-s-bash-tool"
    printf '#!/bin/bash -euo pipefail\necho direct-bash\n' >"$dir/scripts/direct-bash-tool"
    printf '#! /bin/sh\necho spaced\n' >"$dir/scripts/spaced-shebang"

    # Tracked non-shell files that MUST NOT be linted.
    printf '#!/usr/bin/env python3\nprint("hi")\n' >"$dir/scripts/python-tool"
    printf '#!/usr/bin/env node\nconsole.log("hi")\n' >"$dir/scripts/node-tool"
    printf '#!/usr/bin/env zsh\necho zsh\n' >"$dir/scripts/zsh-tool"
    printf '#!/bin/shred\necho not-sh\n' >"$dir/scripts/shred-tool"
    printf '#!/bin/sh\necho template\n' >"$dir/scripts/template.txt"
    printf 'all:\n\t@true\n' >"$dir/Makefile"
    printf '# Notes\n' >"$dir/README.md"
    printf '#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]\nfn main() {}\n' >"$dir/src/main.rs"
    ln -s helper.sh "$dir/scripts/symlink.sh"

    # Valid GitHub Actions workflow fixture.
    cat >"$dir/.github/workflows/sample.yml" <<'YAML'
name: Sample
on:
  push:
    branches: [main]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - run: echo "ok"
YAML

    git -C "$dir" init -q
    git -C "$dir" config user.name "Test User"
    git -C "$dir" config user.email "test@example.com"
    git -C "$dir" add .
    git -C "$dir" commit -q -m "initial fixture"

    # Untracked shell scripts that MUST NOT be discovered.
    printf '#!/usr/bin/env bash\necho untracked\n' >"$dir/scripts/untracked.sh"
    printf '#!/usr/bin/env bash\necho untracked\n' >"$dir/scripts/untracked-tool"
}

run_make_clean() {
    local repo=$1 bin=$2 ci_mode=$3 target=$4
    if [[ $ci_mode == "ci" ]]; then
        env -u MAKEFLAGS -u MFLAGS -u MAKEOVERRIDES CI=1 PATH="$bin" \
            make -C "$repo" -f "$makefile" "$target" 2>&1
    else
        env -u CI -u MAKEFLAGS -u MFLAGS -u MAKEOVERRIDES PATH="$bin" \
            make -C "$repo" -f "$makefile" "$target" 2>&1
    fi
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

test_discovers_tracked_sh_and_extensionless_shell_scripts() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_bin_env "$t/bin" "shellcheck"

    local out log
    out=$(FAKE_LOG="$t/shellcheck.log" run_make_clean "$t/repo" "$t/bin" "local" "lint-scripts")
    assert_contains "$out" "lint-scripts: passed (11 shell scripts)"
    log=$(cat "$t/shellcheck.log")

    assert_line_present "$log" "PWD=$t/repo"
    assert_line_present "$log" "ARG=-x"
    assert_line_present "$log" "ARG=--"
    # Tracked .sh scripts.
    assert_line_present "$log" "ARG=drive/ci/10-rust-checks.sh"
    assert_line_present "$log" "ARG=drive/macos/scripts/build-signed.sh"
    assert_line_present "$log" "ARG=mobile/scripts/release-ios.sh"
    assert_line_present "$log" "ARG=scripts/helper.sh"
    # Tracked extensionless sh/bash scripts.
    assert_line_present "$log" "ARG=drive/packaging/appimage/AppRun"
    assert_line_present "$log" "ARG=scripts/docs-screenshots"
    assert_line_present "$log" "ARG=scripts/env-sh-tool"
    assert_line_present "$log" "ARG=scripts/env-s-bash-tool"
    assert_line_present "$log" "ARG=scripts/direct-bash-tool"
    assert_line_present "$log" "ARG=scripts/spaced-shebang"
    assert_line_present "$log" "ARG=scripts/lint-scripts"
    # Excluded non-shell, dotted, symlinked, and untracked files.
    assert_line_absent "$log" "ARG=scripts/python-tool"
    assert_line_absent "$log" "ARG=scripts/node-tool"
    assert_line_absent "$log" "ARG=scripts/zsh-tool"
    assert_line_absent "$log" "ARG=scripts/shred-tool"
    assert_line_absent "$log" "ARG=scripts/template.txt"
    assert_line_absent "$log" "ARG=Makefile"
    assert_line_absent "$log" "ARG=README.md"
    assert_line_absent "$log" "ARG=src/main.rs"
    assert_line_absent "$log" "ARG=scripts/symlink.sh"
    assert_line_absent "$log" "ARG=scripts/untracked.sh"
    assert_line_absent "$log" "ARG=scripts/untracked-tool"
}

test_real_repo_discovery_covers_all_surfaces() {
    local t="$scratch/$current"
    make_bin_env "$t/bin" "shellcheck"

    local out log
    out=$(env -u CI PATH="$t/bin" FAKE_LOG="$t/shellcheck.log" "$script" --root "$root" 2>&1)
    assert_contains "$out" "lint-scripts: passed ("
    log=$(cat "$t/shellcheck.log")

    assert_line_present "$log" "ARG=-x"
    assert_line_present "$log" "ARG=drive/ci/10-rust-checks.sh"
    assert_line_present "$log" "ARG=drive/macos/scripts/build-signed.sh"
    assert_line_present "$log" "ARG=drive/packaging/appimage/AppRun"
    assert_line_present "$log" "ARG=mobile/scripts/release-android.sh"
    assert_line_present "$log" "ARG=mobile/scripts/release-ios.sh"
    assert_line_present "$log" "ARG=scripts/docs-screenshots"
    assert_line_present "$log" "ARG=scripts/interop/setup"
    assert_line_present "$log" "ARG=scripts/lint-scripts"
    assert_line_present "$log" "ARG=scripts/lint-scripts.test.sh"
    assert_line_absent "$log" "ARG=scripts/refresh-ci-weights"
    assert_line_absent "$log" "ARG=Makefile"
    assert_line_absent "$log" "ARG=LICENSE"
}

test_shellcheck_missing_warns_locally_and_fails_in_ci() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_bin_env "$t/bin" ""

    local out status
    out=$(run_make_clean "$t/repo" "$t/bin" "local" "lint-scripts")
    assert_contains "$out" "shellcheck not found; skipping shell script lint"

    status=0
    out=$(run_make_clean "$t/repo" "$t/bin" "ci" "lint-scripts") || status=$?
    ((status != 0)) || fail "expected non-zero exit when CI is set and shellcheck is missing"
    assert_contains "$out" "shellcheck is required in CI"
}

test_shellcheck_error_fails_locally_and_in_ci() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_bin_env "$t/bin" "shellcheck"

    local out status
    status=0
    out=$(FAKE_SHELLCHECK_FAIL=1 run_make_clean "$t/repo" "$t/bin" "local" "lint-scripts") || status=$?
    ((status != 0)) || fail "expected non-zero exit locally when installed shellcheck flags an error"
    assert_contains "$out" "SC2086"

    status=0
    out=$(FAKE_SHELLCHECK_FAIL=1 run_make_clean "$t/repo" "$t/bin" "ci" "lint-scripts") || status=$?
    ((status != 0)) || fail "expected non-zero exit in CI when installed shellcheck flags an error"
    assert_contains "$out" "SC2086"
}

test_actionlint_passes_on_workflow_fixture() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_bin_env "$t/bin" "actionlint"

    local out log
    out=$(FAKE_LOG="$t/actionlint.log" run_make_clean "$t/repo" "$t/bin" "local" "lint-workflows")
    log=$(cat "$t/actionlint.log")
    assert_line_present "$log" "PWD=$t/repo"

    # When the real actionlint binary is installed, also verify it passes cleanly on the fixture.
    if command -v actionlint >/dev/null 2>&1; then
        out=$(env -u MAKEFLAGS -u MFLAGS -u MAKEOVERRIDES make -C "$t/repo" -f "$makefile" lint-workflows 2>&1)
        assert_not_contains "$out" "skipping workflow lint"
    fi
}

test_actionlint_missing_warns_locally_and_fails_in_ci() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_bin_env "$t/bin" ""

    local out status
    out=$(run_make_clean "$t/repo" "$t/bin" "local" "lint-workflows")
    assert_contains "$out" "actionlint not found; skipping workflow lint"

    status=0
    out=$(run_make_clean "$t/repo" "$t/bin" "ci" "lint-workflows") || status=$?
    ((status != 0)) || fail "expected non-zero exit when CI is set and actionlint is missing"
    assert_contains "$out" "actionlint is required in CI"
}

test_actionlint_error_fails_locally_and_in_ci() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_bin_env "$t/bin" "actionlint"

    local out status
    status=0
    out=$(FAKE_ACTIONLINT_FAIL=1 run_make_clean "$t/repo" "$t/bin" "local" "lint-workflows") || status=$?
    ((status != 0)) || fail "expected non-zero exit locally when installed actionlint flags an error"
    assert_contains "$out" 'property "bogus" is not defined'

    status=0
    out=$(FAKE_ACTIONLINT_FAIL=1 run_make_clean "$t/repo" "$t/bin" "ci" "lint-workflows") || status=$?
    ((status != 0)) || fail "expected non-zero exit in CI when installed actionlint flags an error"
    assert_contains "$out" 'property "bogus" is not defined'
}

test_makefile_and_ci_wiring() {
    local dry_scripts
    dry_scripts=$(env -u MAKEFLAGS -u MFLAGS -u MAKEOVERRIDES make -f "$makefile" -n ci-contract-scripts)
    assert_contains "$dry_scripts" "lint-scripts"
    assert_contains "$dry_scripts" "lint-workflows"
    assert_contains "$dry_scripts" "test-lint-scripts"

    local ci_job
    ci_job=$(awk '
        /^  contract-scripts:/ { in_job=1 }
        in_job && /^  [a-zA-Z0-9_-]+:/ && !/^  contract-scripts:/ { in_job=0 }
        in_job { print }
    ' "$root/.github/workflows/ci.yml")
    assert_contains "$ci_job" "ACTIONLINT_VERSION:"
    assert_contains "$ci_job" "sha256sum -c -"
    assert_contains "$ci_job" "make ci-contract-scripts"
    assert_not_contains "$ci_job" "actions/setup-node"
    assert_not_contains "$ci_job" "npm "
}

lint
run test_discovers_tracked_sh_and_extensionless_shell_scripts
run test_real_repo_discovery_covers_all_surfaces
run test_shellcheck_missing_warns_locally_and_fails_in_ci
run test_shellcheck_error_fails_locally_and_in_ci
run test_actionlint_passes_on_workflow_fixture
run test_actionlint_missing_warns_locally_and_fails_in_ci
run test_actionlint_error_fails_locally_and_in_ci
run test_makefile_and_ci_wiring

if ((failures > 0)); then
    printf '%d test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "lint-scripts tests passed"
