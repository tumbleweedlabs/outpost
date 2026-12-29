#!/usr/bin/env bash
# Black-box contract tests for `make ci-go-vet`, verifying external-binary
# conventions for `golangci-lint` (warn-and-skip locally when absent, fail hard
# under CI when absent, propagate violations locally and under CI when installed)
# plus pinned `golangci-lint` v2 installation and bounded rolling `main`-only
# caching in `.github/workflows/ci.yml`'s `go-vet` job.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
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
    shellcheck -x "${BASH_SOURCE[0]}"
}

scratch=$(mktemp -d "${TMPDIR:-/tmp}/ci-go-vet-test.XXXXXX")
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

# Build a minimal isolated PATH directory without host go/golangci-lint so
# tests behave identically on macOS (Homebrew) and Linux CI runners.
make_bin_env() {
    local bin=$1 mode=${2:-}
    mkdir -p "$bin"
    local cmd path
    for cmd in bash sh env make dirname basename cat chmod cp git mkdir mktemp mv printf rm sed sort tr uname xargs; do
        if path=$(command -v "$cmd" 2>/dev/null); then
            ln -sf "$path" "$bin/$cmd"
        fi
    done

    cat >"$bin/go" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
log=${FAKE_LOG:-/dev/null}
printf 'GO=%s\n' "$*" >>"$log"
exit 0
EOF
    chmod +x "$bin/go"

    if [[ $mode != *no-gofmt* ]]; then
        cat >"$bin/gofmt" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
log=${FAKE_LOG:-/dev/null}
printf 'GOFMT=%s\n' "$*" >>"$log"
if [[ -n ${FAKE_GOFMT_DRIFT:-} ]]; then
    echo "internal/example/foo.go"
fi
exit 0
EOF
        chmod +x "$bin/gofmt"
    fi

    if [[ $mode == *golangci-lint* ]]; then
        cat >"$bin/golangci-lint" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
log=${FAKE_LOG:-/dev/null}
printf 'GOLANGCI=%s\n' "$*" >>"$log"
if [[ -n ${FAKE_GOLANGCI_FAIL:-} ]]; then
    echo "internal/example/foo.go:42:10: Error return value of \`f.Close\` is not checked (errcheck)" >&2
    exit 1
fi
exit 0
EOF
        chmod +x "$bin/golangci-lint"
    fi
}

make_fixture_repo() {
    local dir=$1
    mkdir -p "$dir/scripts" "$dir/internal/example/testdata" "$dir/internal/db/sqlcgen"
    cat >"$dir/scripts/check-repo-contracts" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
log=${FAKE_LOG:-/dev/null}
printf 'CONTRACTS=%s\n' "$*" >>"$log"
exit 0
EOF
    chmod +x "$dir/scripts/check-repo-contracts"
    printf 'package example\n' >"$dir/internal/example/foo.go"
    printf 'package sqlcgen\n' >"$dir/internal/db/sqlcgen/gen.go"
    printf 'package testdata\n' >"$dir/internal/example/testdata/fixture.go"
    git -C "$dir" init -q
    git -C "$dir" add internal/example/foo.go internal/db/sqlcgen/gen.go internal/example/testdata/fixture.go
}

run_make_clean() {
    local repo=$1 bin=$2 ci_mode=$3
    if [[ $ci_mode == "ci" ]]; then
        env -u MAKEFLAGS -u MFLAGS -u MAKEOVERRIDES CI=1 PATH="$bin" \
            make -C "$repo" -f "$makefile" ci-go-vet 2>&1
    else
        env -u CI -u MAKEFLAGS -u MFLAGS -u MAKEOVERRIDES PATH="$bin" \
            make -C "$repo" -f "$makefile" ci-go-vet 2>&1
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

test_golangci_lint_missing_warns_locally_and_fails_in_ci() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_bin_env "$t/bin" ""

    local out log status
    out=$(FAKE_LOG="$t/local.log" run_make_clean "$t/repo" "$t/bin" "local")
    assert_contains "$out" "golangci-lint not found; skipping Go lint"
    log=$(cat "$t/local.log")
    assert_line_present "$log" "GOFMT=-s -l internal/example/foo.go"
    assert_not_contains "$log" "sqlcgen"
    assert_not_contains "$log" "testdata"
    assert_line_present "$log" "GO=vet ./..."
    assert_line_present "$log" "GO=vet -tags=interop ./internal/providersync/ ./internal/mail/ ./internal/app/"
    assert_line_present "$log" "CONTRACTS=--only go-tests"

    status=0
    out=$(FAKE_LOG="$t/ci.log" run_make_clean "$t/repo" "$t/bin" "ci") || status=$?
    ((status != 0)) || fail "expected non-zero exit when CI is set and golangci-lint is missing"
    assert_contains "$out" "golangci-lint is required in CI"
}

test_golangci_lint_installed_passes_locally_and_in_ci() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_bin_env "$t/bin" "golangci-lint"

    local out log
    out=$(FAKE_LOG="$t/local.log" run_make_clean "$t/repo" "$t/bin" "local")
    assert_not_contains "$out" "skipping Go lint"
    log=$(cat "$t/local.log")
    assert_line_present "$log" "GOFMT=-s -l internal/example/foo.go"
    assert_not_contains "$log" "sqlcgen"
    assert_not_contains "$log" "testdata"
    assert_line_present "$log" "GO=vet ./..."
    assert_line_present "$log" "GO=vet -tags=interop ./internal/providersync/ ./internal/mail/ ./internal/app/"
    assert_line_present "$log" "CONTRACTS=--only go-tests"
    assert_line_present "$log" "GOLANGCI=run ./..."
    assert_line_present "$log" "GOLANGCI=run --build-tags=interop ./internal/providersync/ ./internal/mail/ ./internal/app/"

    out=$(FAKE_LOG="$t/ci.log" run_make_clean "$t/repo" "$t/bin" "ci")
    assert_not_contains "$out" "skipping Go lint"
    log=$(cat "$t/ci.log")
    assert_line_present "$log" "GOLANGCI=run ./..."
    assert_line_present "$log" "GOLANGCI=run --build-tags=interop ./internal/providersync/ ./internal/mail/ ./internal/app/"
}

test_golangci_lint_violations_fail_locally_and_in_ci() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_bin_env "$t/bin" "golangci-lint"

    local out status
    status=0
    out=$(FAKE_GOLANGCI_FAIL=1 FAKE_LOG="$t/local.log" run_make_clean "$t/repo" "$t/bin" "local") || status=$?
    ((status != 0)) || fail "expected non-zero exit locally when installed golangci-lint reports violations"
    assert_contains "$out" "Error return value"

    status=0
    out=$(FAKE_GOLANGCI_FAIL=1 FAKE_LOG="$t/ci.log" run_make_clean "$t/repo" "$t/bin" "ci") || status=$?
    ((status != 0)) || fail "expected non-zero exit in CI when installed golangci-lint reports violations"
    assert_contains "$out" "Error return value"
}

test_makefile_and_ci_wiring() {
    local dry_scripts
    dry_scripts=$(env -u MAKEFLAGS -u MFLAGS -u MAKEOVERRIDES make -f "$makefile" -n ci-contract-scripts)
    assert_contains "$dry_scripts" "test-ci-go-vet"

    local go_vet_job
    go_vet_job=$(awk '
        /^  go-vet:/ { in_job=1 }
        in_job && /^  [a-zA-Z0-9_-]+:/ && !/^  go-vet:/ { in_job=0 }
        in_job { print }
    ' "$root/.github/workflows/ci.yml")
    assert_contains "$go_vet_job" "GOLANGCI_LINT_VERSION:"
    assert_contains "$go_vet_job" "sha256sum -c -"
    assert_contains "$go_vet_job" "GOLANGCI_LINT_CACHE:"
    assert_contains "$go_vet_job" "golangci-lint-\${{ runner.os }}-"
    assert_contains "$go_vet_job" "steps.cache-golangci-lint.outputs.cache-hit != 'true'"
    assert_contains "$go_vet_job" "steps.cache-golangci-lint.outputs.cache-primary-key"
    assert_contains "$go_vet_job" "make ci-go-vet"
    assert_not_contains "$go_vet_job" "uses: actions/cache@"
    assert_not_contains "$go_vet_job" "--new-from-rev"
}

test_gofmt_drift_and_missing_fail_strictly_locally_and_in_ci() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_bin_env "$t/bin" "golangci-lint"

    local out status
    status=0
    out=$(FAKE_GOFMT_DRIFT=1 FAKE_LOG="$t/drift-local.log" run_make_clean "$t/repo" "$t/bin" "local") || status=$?
    ((status != 0)) || fail "expected non-zero exit locally when gofmt -s -l reports unformatted Go files"
    assert_contains "$out" "Unformatted Go files"
    assert_contains "$out" "internal/example/foo.go"

    status=0
    out=$(FAKE_GOFMT_DRIFT=1 FAKE_LOG="$t/drift-ci.log" run_make_clean "$t/repo" "$t/bin" "ci") || status=$?
    ((status != 0)) || fail "expected non-zero exit in CI when gofmt -s -l reports unformatted Go files"
    assert_contains "$out" "Unformatted Go files"
    assert_contains "$out" "internal/example/foo.go"

    make_bin_env "$t/bin-no-gofmt" "no-gofmt golangci-lint"
    status=0
    out=$(FAKE_LOG="$t/missing-local.log" run_make_clean "$t/repo" "$t/bin-no-gofmt" "local") || status=$?
    ((status != 0)) || fail "expected non-zero exit locally when gofmt is missing (never warn-and-skip)"
}

lint
run test_golangci_lint_missing_warns_locally_and_fails_in_ci
run test_golangci_lint_installed_passes_locally_and_in_ci
run test_golangci_lint_violations_fail_locally_and_in_ci
run test_gofmt_drift_and_missing_fail_strictly_locally_and_in_ci
run test_makefile_and_ci_wiring

if ((failures > 0)); then
    printf '%d test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "ci-go-vet tests passed"
