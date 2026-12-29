#!/usr/bin/env bash
# Lints scripts/check-root-hygiene (and itself) and verifies root hygiene
# checks against throwaway fixture repositories as well as the real repository.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/check-root-hygiene"

failures=0
fail() {
    echo "FAIL: $*" >&2
    failures=$((failures + 1))
}

assert_contains() {
    local hay=$1 needle=$2 msg=${3:-expected substring}
    [[ $hay == *"$needle"* ]] || fail "$msg: expected '$needle' in:\n$hay"
}

scratch=$(mktemp -d "${TMPDIR:-/tmp}/check-root-hygiene-test.XXXXXX")
scratch=$(cd -- "$scratch" && pwd -P)
trap 'rm -rf -- "$scratch"' EXIT

lint() {
    if command -v shellcheck >/dev/null 2>&1; then
        shellcheck "$script" "${BASH_SOURCE[0]}"
    elif [[ -n ${CI:-} ]]; then
        echo "shellcheck is required in CI" >&2
        exit 1
    else
        echo "shellcheck not found; skipping lint (CI runs it)" >&2
    fi
}

# Build the Go checker once for fast throwaway fixture tests; the real-repo
# test invokes scripts/check-root-hygiene directly without OUTPOST_ROOT_HYGIENE_BIN.
checker_bin="$scratch/check-root-hygiene-bin"
go -C "$root" build -o "$checker_bin" "$root/scripts/check-root-hygiene.go"

run_check() {
    OUTPOST_ROOT_HYGIENE_BIN="$checker_bin" "$script" "$@"
}

make_fixture_repo() {
    local dir=$1
    mkdir -p "$dir"
    printf '# Agent Pointers\n' >"$dir/AGENTS.md"
    ln -s AGENTS.md "$dir/CLAUDE.md"
    cp -- "$root/.coderabbit.yaml" "$dir/.coderabbit.yaml"
}

init_git_repo_with_commit() {
    local dir=$1
    git -C "$dir" init -q
    git -C "$dir" config user.name "Test User"
    git -C "$dir" config user.email "test@example.com"
    git -C "$dir" add AGENTS.md CLAUDE.md .coderabbit.yaml
    git -C "$dir" commit -q -m "initial fixture commit"
    git -C "$dir" rev-parse HEAD
}

run() {
    local name=$1 before=$failures
    "$name"
    if ((failures == before)); then
        echo "PASS: $name"
    fi
}

test_passes_on_valid_fixture_without_blame_ignore() {
    local repo="$scratch/valid-basic"
    make_fixture_repo "$repo"

    local out
    out=$(run_check --root "$repo" 2>&1) || fail "expected pass on valid fixture: $out"
    assert_contains "$out" "all checks passed"
}

test_passes_when_blame_ignore_has_only_comments_and_blank_lines() {
    local repo="$scratch/blame-comments"
    make_fixture_repo "$repo"
    cat >"$repo/.git-blame-ignore-revs" <<'EOF'
# Bulk formatting commits will be recorded here in PR 3.

EOF

    local out
    out=$(run_check --root "$repo" 2>&1) || fail "expected pass for comments-only .git-blame-ignore-revs: $out"
    assert_contains "$out" "all checks passed"
}

test_passes_when_blame_ignore_lists_real_commit_sha() {
    local repo="$scratch/blame-valid-sha"
    make_fixture_repo "$repo"
    local sha
    sha=$(init_git_repo_with_commit "$repo")
    cat >"$repo/.git-blame-ignore-revs" <<EOF
# Valid commit in fixture git history
$sha
EOF

    local out
    out=$(run_check --root "$repo" 2>&1) || fail "expected pass for real commit SHA: $out"
    assert_contains "$out" "all checks passed"
}

test_rejects_syntactically_valid_40_char_sha_absent_from_git_history() {
    local repo="$scratch/blame-missing-sha"
    make_fixture_repo "$repo"
    init_git_repo_with_commit "$repo" >/dev/null
    cat >"$repo/.git-blame-ignore-revs" <<'EOF'
# Syntactically valid 40-char SHA that does not exist in git history
deadbeefdeadbeefdeadbeefdeadbeefdeadbeef
EOF

    local out status=0
    out=$(run_check --root "$repo" 2>&1) || status=$?
    [[ $status -eq 1 ]] || fail "expected exit 1 for absent 40-char SHA, got $status"
    assert_contains "$out" "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
    assert_contains "$out" "does not exist in git history"
}

test_rejects_malformed_or_short_sha_in_blame_ignore() {
    local repo="$scratch/blame-bad-sha"
    make_fixture_repo "$repo"
    init_git_repo_with_commit "$repo" >/dev/null
    cat >"$repo/.git-blame-ignore-revs" <<'EOF'
abc1234
EOF

    local out status=0
    out=$(run_check --root "$repo" 2>&1) || status=$?
    [[ $status -eq 1 ]] || fail "expected exit 1 for short SHA, got $status"
    assert_contains "$out" "invalid commit SHA"
}

test_rejects_non_symlink_or_wrong_target_claude_md() {
    local repo="$scratch/claude-regular"
    make_fixture_repo "$repo"
    rm "$repo/CLAUDE.md"
    printf '# copied file\n' >"$repo/CLAUDE.md"

    local out status=0
    out=$(run_check --root "$repo" 2>&1) || status=$?
    [[ $status -eq 1 ]] || fail "expected exit 1 when CLAUDE.md is a regular file, got $status"
    assert_contains "$out" "CLAUDE.md must be a symlink targeting AGENTS.md"

    rm "$repo/CLAUDE.md"
    printf '# other\n' >"$repo/OTHER.md"
    ln -s OTHER.md "$repo/CLAUDE.md"
    status=0
    out=$(run_check --root "$repo" 2>&1) || status=$?
    [[ $status -eq 1 ]] || fail "expected exit 1 when CLAUDE.md points to OTHER.md, got $status"
    assert_contains "$out" "CLAUDE.md symlink target must be 'AGENTS.md'"

    rm "$repo/CLAUDE.md" "$repo/AGENTS.md"
    ln -s AGENTS.md "$repo/CLAUDE.md"
    status=0
    out=$(run_check --root "$repo" 2>&1) || status=$?
    [[ $status -eq 1 ]] || fail "expected exit 1 when AGENTS.md is missing, got $status"
    assert_contains "$out" "missing AGENTS.md"
}

test_rejects_invalid_coderabbit_yaml() {
    local repo="$scratch/coderabbit-invalid-yaml"
    make_fixture_repo "$repo"
    printf 'reviews:\n  profile: [unclosed\n' >"$repo/.coderabbit.yaml"

    local out status=0
    out=$(run_check --root "$repo" 2>&1) || status=$?
    [[ $status -eq 1 ]] || fail "expected exit 1 for invalid YAML, got $status"
    assert_contains "$out" "not valid YAML"
}

test_rejects_non_advisory_coderabbit_flags() {
    local repo="$scratch/coderabbit-non-advisory"
    make_fixture_repo "$repo"
    python3 -I - "$repo/.coderabbit.yaml" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
text = p.read_text(encoding="utf-8")
text = text.replace("request_changes_workflow: false", "request_changes_workflow: true", 1)
text = text.replace("commit_status: false", "commit_status: true", 1)
p.write_text(text, encoding="utf-8")
PY

    local out status=0
    out=$(run_check --root "$repo" 2>&1) || status=$?
    [[ $status -eq 1 ]] || fail "expected exit 1 when advisory flags are true, got $status"
    assert_contains "$out" "reviews.request_changes_workflow"
    assert_contains "$out" "reviews.commit_status"
}

test_rejects_disallowed_tool_enabled_or_default_tool_omitted() {
    local repo="$scratch/coderabbit-bad-tools"
    make_fixture_repo "$repo"
    python3 -I - "$repo/.coderabbit.yaml" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
text = p.read_text(encoding="utf-8")
text = text.replace("golangci-lint:\n      enabled: false", "golangci-lint:\n      enabled: true", 1)
text = text.replace("    squawk:\n      enabled: false\n", "", 1)
text = text.replace("zizmor:\n      enabled: true", "zizmor:\n      enabled: false", 1)
p.write_text(text, encoding="utf-8")
PY

    local out status=0
    out=$(run_check --root "$repo" 2>&1) || status=$?
    [[ $status -eq 1 ]] || fail "expected exit 1 for tool policy violations, got $status"
    assert_contains "$out" "reviews.tools.golangci-lint.enabled must be boolean false"
    assert_contains "$out" "reviews.tools.squawk must be explicitly set to enabled: false"
    assert_contains "$out" "reviews.tools.zizmor.enabled must be boolean true"
}

test_rejects_unknown_argument() {
    local status=0
    run_check --bogus >/dev/null 2>&1 || status=$?
    [[ $status -eq 2 ]] || fail "expected exit 2 for unknown arg, got $status"

    status=0
    run_check --root "$scratch/does-not-exist" >/dev/null 2>&1 || status=$?
    [[ $status -eq 2 ]] || fail "expected exit 2 for nonexistent --root, got $status"
}

test_resolves_relative_root_from_caller_cwd() {
    local repo="$scratch/relative-cwd-fixture"
    make_fixture_repo "$repo"

    local out
    out=$(cd -- "$scratch" && run_check --root ./relative-cwd-fixture 2>&1) || fail "expected relative --root to resolve from caller cwd: $out"
    assert_contains "$out" "all checks passed"
}

test_passes_on_real_repo() {
    local out
    out=$("$script" 2>&1) || fail "check-root-hygiene failed on real repo:\n$out"
    assert_contains "$out" "all checks passed"
}

lint
run test_passes_on_valid_fixture_without_blame_ignore
run test_passes_when_blame_ignore_has_only_comments_and_blank_lines
run test_passes_when_blame_ignore_lists_real_commit_sha
run test_rejects_syntactically_valid_40_char_sha_absent_from_git_history
run test_rejects_malformed_or_short_sha_in_blame_ignore
run test_rejects_non_symlink_or_wrong_target_claude_md
run test_rejects_invalid_coderabbit_yaml
run test_rejects_non_advisory_coderabbit_flags
run test_rejects_disallowed_tool_enabled_or_default_tool_omitted
run test_rejects_unknown_argument
run test_resolves_relative_root_from_caller_cwd
run test_passes_on_real_repo

if ((failures > 0)); then
    printf '%d check-root-hygiene test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "check-root-hygiene tests passed"
