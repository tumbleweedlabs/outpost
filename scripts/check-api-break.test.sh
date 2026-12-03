#!/usr/bin/env bash
# Exercises scripts/check-api-break against throwaway git repositories with a
# stand-in go binary so it runs fast with no network access. Run with
# `make test-check-api-break`.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/check-api-break"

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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/check-api-break-test.XXXXXX")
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

# Stand-in `go` binary for `go run github.com/oasdiff/oasdiff@v1.41.0 breaking ...`.
# Parses --fail-on ERR and compares the base git blob against the working-tree
# spec file: any line in the base spec missing from the working-tree spec counts
# as a breaking removal.
make_fake_bin() {
    local bin=$1 log=$2
    mkdir -p "$bin"
    cat >"$bin/go" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "go PWD=$PWD $*" >>"$FAKE_LOG"

if [[ -n ${FAKE_GO_EXIT:-} ]]; then
    echo "simulated oasdiff failure" >&2
    exit "$FAKE_GO_EXIT"
fi

fail_on=""
positional=()
args=("$@")
i=0
while ((i < ${#args[@]})); do
    case "${args[i]}" in
        --fail-on)
            fail_on=${args[i + 1]}
            i=$((i + 2))
            ;;
        --fail-on=*)
            fail_on=${args[i]#--fail-on=}
            i=$((i + 1))
            ;;
        --allow-external-refs=*)
            i=$((i + 1))
            ;;
        *)
            positional+=("${args[i]}")
            i=$((i + 1))
            ;;
    esac
done

# positional: run github.com/oasdiff/oasdiff@<ver> breaking <base_ref>:<path> <rev_path>
base_spec=${positional[3]}
rev_spec=${positional[4]}

base_content=$(git show "$base_spec")
rev_content=$(cat "$rev_spec")

breaking=0
while IFS= read -r line; do
    [[ -n $line ]] || continue
    if [[ $rev_content != *"$line"* ]]; then
        echo "error [api-path-removed] missing: $line"
        breaking=1
    fi
done <<<"$base_content"

if ((breaking == 1)) && [[ $fail_on == ERR ]]; then
    exit 1
fi
exit 0
EOF
    chmod +x "$bin/go"
    : >"$log"
}

new_repo() {
    local dir=$1
    mkdir -p "$dir/api"
    cd "$dir"
    git init -q -b master
    git config user.email test@example.test
    git config user.name Test
    git config commit.gpgsign false
    git config tag.gpgSign false
}

write_spec() {
    printf '%s\n' "$@" >api/openapi.json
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

test_before_v1_tag_reports_without_failing() {
    local t="$scratch/$current"
    make_fake_bin "$t/bin" "$t/log"
    new_repo "$t/repo"
    write_spec "/api/v1/items" "/api/v1/notes"
    git add api/openapi.json && git commit -q -m "base"

    git checkout -q -b feature
    write_spec "/api/v1/items"
    git add api/openapi.json && git commit -q -m "remove notes endpoint"

    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" "$script" --base master 2>&1)
    assert_contains "$out" "advisory"
    assert_contains "$out" "missing: /api/v1/notes"

    local log
    log=$(cat "$t/log")
    assert_contains "$log" "github.com/oasdiff/oasdiff@v1.41.0 breaking --allow-external-refs=false master:api/openapi.json api/openapi.json"
    assert_not_contains "$log" "--fail-on"
}

test_before_v1_tag_ignores_branch_and_prerelease_tags() {
    local t="$scratch/$current"
    make_fake_bin "$t/bin" "$t/log"
    new_repo "$t/repo"
    write_spec "/api/v1/items" "/api/v1/notes"
    git add api/openapi.json && git commit -q -m "base"
    git tag v0.3.0-beta
    git tag -a v1.0.0-rc.1 -m "rc 1"
    git branch v1.0.0

    git checkout -q -b feature
    write_spec "/api/v1/items"
    git add api/openapi.json && git commit -q -m "remove notes endpoint"

    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" "$script" --base master 2>&1)
    assert_contains "$out" "advisory"
    assert_contains "$out" "missing: /api/v1/notes"
    assert_not_contains "$(cat "$t/log")" "--fail-on"
}

test_after_v1_lightweight_tag_fails_on_breaking_change() {
    local t="$scratch/$current"
    make_fake_bin "$t/bin" "$t/log"
    new_repo "$t/repo"
    write_spec "/api/v1/items" "/api/v1/notes"
    git add api/openapi.json && git commit -q -m "v1.0.0"
    git tag v1.0.0

    # Even if master already moved on (or matches HEAD), the gate must compare
    # against refs/tags/v1.0.0 and fail.
    write_spec "/api/v1/items"
    git add api/openapi.json && git commit -q -m "remove notes endpoint on master"

    local out status=0
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" "$script" --base master 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when v1.0.0 exists and API breaks; got: $out"
    assert_contains "$out" "tag v1.0.0 exists"
    assert_contains "$out" "ignoring --base master"
    assert_contains "$out" "missing: /api/v1/notes"

    local log
    log=$(cat "$t/log")
    assert_contains "$log" "github.com/oasdiff/oasdiff@v1.41.0 breaking --allow-external-refs=false --fail-on ERR refs/tags/v1.0.0:api/openapi.json api/openapi.json"
}

test_after_v1_annotated_tag_passes_on_additive_change() {
    local t="$scratch/$current"
    make_fake_bin "$t/bin" "$t/log"
    new_repo "$t/repo"
    write_spec "/api/v1/items"
    git add api/openapi.json && git commit -q -m "v1.0.0"
    git tag -a v1.0.0 -m "Release v1.0.0"

    write_spec "/api/v1/items" "/api/v1/widgets"
    git add api/openapi.json && git commit -q -m "add widgets endpoint"

    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" "$script" --base master 2>&1)
    assert_contains "$out" "tag v1.0.0 exists"
    assert_contains "$(cat "$t/log")" "--fail-on ERR refs/tags/v1.0.0:api/openapi.json api/openapi.json"
}

test_after_v1_fails_when_tag_lacks_spec() {
    local t="$scratch/$current"
    make_fake_bin "$t/bin" "$t/log"
    new_repo "$t/repo"
    echo "hello" >README.md
    git add README.md && git commit -q -m "initial without openapi"
    git tag v1.0.0

    write_spec "/api/v1/items"
    git add api/openapi.json && git commit -q -m "add openapi later"

    local out status=0
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" "$script" --base master 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when v1.0.0 tag does not contain api/openapi.json"
    assert_contains "$out" "does not contain api/openapi.json"
}

test_before_v1_skips_when_base_lacks_spec() {
    local t="$scratch/$current"
    make_fake_bin "$t/bin" "$t/log"
    new_repo "$t/repo"
    echo "hello" >README.md
    git add README.md && git commit -q -m "initial without openapi"

    git checkout -q -b feature
    write_spec "/api/v1/items"
    git add api/openapi.json && git commit -q -m "add openapi"

    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" "$script" --base master 2>&1)
    assert_contains "$out" "No OpenAPI contract at master to compare"
    [[ ! -s "$t/log" ]] || fail "oasdiff should not run when base lacks spec"
}

test_fails_on_unknown_base_and_missing_current_spec() {
    local t="$scratch/$current"
    make_fake_bin "$t/bin" "$t/log"
    new_repo "$t/repo"
    write_spec "/api/v1/items"
    git add api/openapi.json && git commit -q -m "base"

    local out status=0
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" "$script" --base no-such-ref 2>&1) || status=$?
    ((status != 0)) || fail "expected failure for unknown base ref"
    assert_contains "$out" "unknown base ref: no-such-ref"

    rm api/openapi.json
    status=0
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" "$script" --base master 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when working-tree spec is missing"
    assert_contains "$out" "missing OpenAPI contract: api/openapi.json"
}

test_before_v1_ignores_oasdiff_tool_error_but_after_v1_fails() {
    local t="$scratch/$current"
    make_fake_bin "$t/bin" "$t/log"
    new_repo "$t/repo"
    write_spec "/api/v1/items"
    git add api/openapi.json && git commit -q -m "base"

    local out
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" FAKE_GO_EXIT=102 \
        "$script" --base master 2>&1)
    assert_contains "$out" "oasdiff exited 102; ignoring before tag v1.0.0"

    git tag v1.0.0
    local status=0
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" FAKE_GO_EXIT=102 \
        "$script" --base master 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when oasdiff errors after v1.0.0"
    assert_contains "$out" "simulated oasdiff failure"
}

test_works_from_subdirectory() {
    local t="$scratch/$current"
    make_fake_bin "$t/bin" "$t/log"
    new_repo "$t/repo"
    write_spec "/api/v1/items"
    git add api/openapi.json && git commit -q -m "v1.0.0"
    git tag v1.0.0
    mkdir -p "$t/repo/sub/dir"

    (
        cd "$t/repo/sub/dir"
        PATH="$t/bin:$PATH" FAKE_LOG="$t/log" "$script" --base master >/dev/null
    )
    assert_contains "$(cat "$t/log")" "go PWD=$t/repo"
}

lint
run test_before_v1_tag_reports_without_failing
run test_before_v1_tag_ignores_branch_and_prerelease_tags
run test_after_v1_lightweight_tag_fails_on_breaking_change
run test_after_v1_annotated_tag_passes_on_additive_change
run test_after_v1_fails_when_tag_lacks_spec
run test_before_v1_skips_when_base_lacks_spec
run test_fails_on_unknown_base_and_missing_current_spec
run test_before_v1_ignores_oasdiff_tool_error_but_after_v1_fails
run test_works_from_subdirectory

if ((failures > 0)); then
    printf '%d check-api-break test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "check-api-break tests passed"
