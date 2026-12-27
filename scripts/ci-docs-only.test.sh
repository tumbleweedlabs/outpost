#!/usr/bin/env bash
# Exercises scripts/ci-docs-only against throwaway git repositories.
# Run with `make test-ci-docs-only`.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/ci-docs-only"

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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/ci-docs-only-test.XXXXXX")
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

new_repo() {
    local dir=$1
    mkdir -p "$dir/docs/adr" "$dir/.github/workflows"
    git -C "$dir" init -q -b main
    git -C "$dir" config user.email test@example.test
    git -C "$dir" config user.name Test
    git -C "$dir" config commit.gpgsign false
    printf '# Outpost\n' >"$dir/README.md"
    printf '# Glossary\n' >"$dir/GLOSSARY.md"
    printf '# Changelog\n' >"$dir/CHANGELOG.md"
    printf '# Guide\n' >"$dir/docs/guide.md"
    printf '# ADR\n' >"$dir/docs/adr/0001-init.md"
    printf 'package main\n' >"$dir/main.go"
    printf 'name: CI\n' >"$dir/.github/workflows/ci.yml"
    printf 'all:\n' >"$dir/Makefile"
    git -C "$dir" add -A
    git -C "$dir" commit -q -m "initial"
}

run_case() {
    current=$1
    local status
    printf '... %s\n' "$current"
    set +e
    (
        set -e
        unset GITHUB_EVENT_NAME BEFORE_SHA GITHUB_OUTPUT
        "$current"
    )
    status=$?
    set -e
    if ((status != 0)); then
        printf 'FAIL %s\n' "$current" >&2
        failures=$((failures + 1))
    fi
}

test_pr_docs_only_and_mixed() {
    local repo="$scratch/$current"
    new_repo "$repo"

    # Pure docs-only PR commit (merge commit simulating GitHub pull_request checkout).
    git -C "$repo" checkout -q -b pr-docs
    printf 'updated\n' >>"$repo/README.md"
    printf 'updated\n' >>"$repo/CHANGELOG.md"
    printf 'updated\n' >>"$repo/GLOSSARY.md"
    printf 'nested\n' >>"$repo/docs/adr/0001-init.md"
    printf 'spaces\n' >"$repo/docs/my guide with spaces.md"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "docs edits"
    git -C "$repo" checkout -q main
    git -C "$repo" merge --no-ff -q pr-docs -m "Merge PR docs"

    local out
    out=$("$script" --repo "$repo" --event pull_request 2>/dev/null)
    assert_eq "$out" "docs_only=true" "pure docs PR must return docs_only=true"

    # Mixed docs + code PR commit must fail closed to docs_only=false.
    git -C "$repo" checkout -q -b pr-mixed
    printf 'more docs\n' >>"$repo/docs/guide.md"
    printf '// code\n' >>"$repo/main.go"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "mixed edits"
    git -C "$repo" checkout -q main
    git -C "$repo" merge --no-ff -q pr-mixed -m "Merge PR mixed"

    out=$("$script" --repo "$repo" --event pull_request 2>/dev/null)
    assert_eq "$out" "docs_only=false" "mixed docs+code PR must return docs_only=false"
}

test_push_event_before_sha_and_non_fast_path_events() {
    local repo="$scratch/$current"
    new_repo "$repo"

    local before_sha
    before_sha=$(git -C "$repo" rev-parse HEAD)

    # Multi-commit docs-only push: commit 1 edits docs, commit 2 deletes a doc under docs/.
    printf 'line 1\n' >>"$repo/docs/guide.md"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "docs commit 1"
    git -C "$repo" rm -q docs/adr/0001-init.md
    printf 'line 2\n' >>"$repo/CHANGELOG.md"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "docs commit 2"

    local out
    out=$("$script" --repo "$repo" --event push --before "$before_sha" 2>/dev/null)
    assert_eq "$out" "docs_only=true" "multi-commit docs-only push with valid ancestor BEFORE_SHA must return docs_only=true"

    # Env var defaults (GITHUB_EVENT_NAME and BEFORE_SHA) work identically.
    out=$(GITHUB_EVENT_NAME=push BEFORE_SHA="$before_sha" "$script" --repo "$repo" 2>/dev/null)
    assert_eq "$out" "docs_only=true" "env var GITHUB_EVENT_NAME/BEFORE_SHA must work"

    # workflow_dispatch and unknown/empty events must NEVER fast-path even on a docs-only commit.
    local ev
    for ev in workflow_dispatch schedule merge_group ""; do
        out=$("$script" --repo "$repo" --event "$ev" --before "$before_sha" 2>/dev/null)
        assert_eq "$out" "docs_only=false" "event '$ev' must return docs_only=false"
    done

    # Missing, all-zeros (SHA-1 and SHA-256), malformed, or unresolvable BEFORE_SHA must fail closed
    # without silently falling back to HEAD^1.
    local bad_before
    for bad_before in \
        "" \
        "0000000000000000000000000000000000000000" \
        "0000000000000000000000000000000000000000000000000000000000000000" \
        "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" \
        "HEAD^1" \
        "--cached"; do
        out=$("$script" --repo "$repo" --event push --before "$bad_before" 2>/dev/null)
        assert_eq "$out" "docs_only=false" "push with bad BEFORE_SHA '$bad_before' must fail closed"
    done

    # Valid commit that is NOT an ancestor of HEAD (e.g., force-push) must fail closed.
    git -C "$repo" checkout -q -b side "$before_sha"
    printf 'side doc\n' >>"$repo/README.md"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "side commit"
    local non_ancestor_sha
    non_ancestor_sha=$(git -C "$repo" rev-parse HEAD)
    git -C "$repo" checkout -q main

    out=$("$script" --repo "$repo" --event push --before "$non_ancestor_sha" 2>/dev/null)
    assert_eq "$out" "docs_only=false" "push with non-ancestor BEFORE_SHA must fail closed"

    # Multi-commit push where commit 1 touched code and commit 2 only touched docs must return false!
    local before_mixed
    before_mixed=$(git -C "$repo" rev-parse HEAD)
    printf '// code change\n' >>"$repo/main.go"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "code commit"
    printf 'docs after code\n' >>"$repo/README.md"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "docs commit after code"

    out=$("$script" --repo "$repo" --event push --before "$before_mixed" 2>/dev/null)
    assert_eq "$out" "docs_only=false" "multi-commit push with earlier code commit must return docs_only=false"
}

test_deletions_renames_workflows_and_allowlist_boundaries() {
    local repo="$scratch/$current"
    new_repo "$repo"

    # Enable copy/rename detection in repo config to prove --no-renames overrides it.
    git -C "$repo" config diff.renames copies

    # 1. Code file deleted alongside docs edit -> false.
    local base_sha out
    base_sha=$(git -C "$repo" rev-parse HEAD)
    printf 'deleted code note\n' >>"$repo/README.md"
    git -C "$repo" rm -q main.go
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "delete code with doc edit"
    out=$("$script" --repo "$repo" --event pull_request 2>/dev/null)
    assert_eq "$out" "docs_only=false" "code deletion alongside doc edit must return docs_only=false"
    git -C "$repo" reset -q --hard "$base_sha"

    # 2. Rename foo.go -> docs/foo.md (identical content -> 100% rename) -> false.
    printf 'package foo\n// identical content for 100%% rename detection\n' >"$repo/foo.go"
    git -C "$repo" add foo.go
    git -C "$repo" commit -q -m "add foo.go"
    git -C "$repo" mv foo.go docs/foo.md
    git -C "$repo" commit -q -m "rename foo.go into docs"
    out=$("$script" --repo "$repo" --event pull_request 2>/dev/null)
    assert_eq "$out" "docs_only=false" "rename foo.go -> docs/foo.md must return docs_only=false"

    # 3. Rename docs/foo.md -> foo.md (moving doc outside docs/) -> false.
    git -C "$repo" mv docs/foo.md foo.md
    git -C "$repo" commit -q -m "rename docs/foo.md out of docs"
    out=$("$script" --repo "$repo" --event pull_request 2>/dev/null)
    assert_eq "$out" "docs_only=false" "rename docs/foo.md -> foo.md must return docs_only=false"

    # 4. Workflow file, Makefile, go.mod, CI-verified docs, root non-allowlisted .md,
    #    and near-miss paths -> false.
    local non_doc
    for non_doc in \
        ".github/workflows/ci.yml" \
        "Makefile" \
        "go.mod" \
        "docs/configuration.md" \
        "docs/outpost-drive-install.md" \
        "docs/development.md" \
        "CONTRIBUTING.md" \
        "docs.md" \
        "docs-extra/guide.md" \
        "sub/README.md" \
        "README.md.bak"; do
        base_sha=$(git -C "$repo" rev-parse HEAD)
        mkdir -p "$repo/$(dirname -- "$non_doc")"
        printf 'change %s\n' "$non_doc" >>"$repo/$non_doc"
        git -C "$repo" add -A
        git -C "$repo" commit -q -m "touch $non_doc"
        out=$("$script" --repo "$repo" --event pull_request 2>/dev/null)
        assert_eq "$out" "docs_only=false" "changing '$non_doc' must return docs_only=false"
        git -C "$repo" reset -q --hard "$base_sha"
    done

    # 5. Special characters (spaces, quotes, UTF-8) inside docs/ -> true; outside docs/ -> false.
    base_sha=$(git -C "$repo" rev-parse HEAD)
    printf 'unicode doc\n' >"$repo/docs/café \"notes\" (1).md"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "special doc filename"
    out=$("$script" --repo "$repo" --event pull_request 2>/dev/null)
    assert_eq "$out" "docs_only=true" "special filename inside docs/ must return docs_only=true"

    mkdir -p "$repo/src"
    printf 'unicode code\n' >"$repo/src/café \"notes\".go"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "special code filename"
    out=$("$script" --repo "$repo" --event pull_request 2>/dev/null)
    assert_eq "$out" "docs_only=false" "special filename outside docs/ must return docs_only=false"
    git -C "$repo" reset -q --hard "$base_sha"
}

test_empty_diff_missing_base_git_failure_and_outputs() {
    local repo="$scratch/$current/repo"
    new_repo "$repo"

    local out head_sha
    head_sha=$(git -C "$repo" rev-parse HEAD)

    # 1. Empty diff on push (BEFORE_SHA == HEAD) -> false.
    out=$("$script" --repo "$repo" --event push --before "$head_sha" 2>/dev/null)
    assert_eq "$out" "docs_only=false" "empty push diff (base == HEAD) must return docs_only=false"

    # 2. Root commit on pull_request (missing HEAD^1) -> false.
    out=$("$script" --repo "$repo" --event pull_request 2>/dev/null)
    assert_eq "$out" "docs_only=false" "pull_request on root commit without HEAD^1 must return docs_only=false"

    # 3. Empty commit on pull_request -> false.
    git -C "$repo" commit -q --allow-empty -m "empty PR commit"
    out=$("$script" --repo "$repo" --event pull_request 2>/dev/null)
    assert_eq "$out" "docs_only=false" "empty pull_request diff must return docs_only=false"

    # 4. Non-git directory and missing directory -> false (exit 0, fail-closed).
    local non_git="$scratch/$current/not-a-repo"
    mkdir -p "$non_git"
    out=$("$script" --repo "$non_git" --event pull_request 2>/dev/null)
    assert_eq "$out" "docs_only=false" "non-git directory must fail closed to docs_only=false"

    out=$("$script" --repo "$scratch/$current/does-not-exist" --event pull_request 2>/dev/null)
    assert_eq "$out" "docs_only=false" "missing directory must fail closed to docs_only=false"

    # 5. git diff non-zero exit status -> fail closed to docs_only=false even if partial output written.
    printf 'doc change\n' >>"$repo/README.md"
    git -C "$repo" add README.md
    git -C "$repo" commit -q -m "docs edit before fake git failure"
    local fake_bin="$scratch/$current/fake-bin"
    mkdir -p "$fake_bin"
    local real_git
    real_git=$(command -v git)
    cat >"$fake_bin/git" <<EOF
#!/usr/bin/env bash
for arg in "\$@"; do
    if [[ \$arg == diff ]]; then
        printf 'README.md\0'
        echo "simulated git diff failure" >&2
        exit 128
    fi
done
exec "$real_git" "\$@"
EOF
    chmod +x "$fake_bin/git"
    out=$(PATH="$fake_bin:$PATH" "$script" --repo "$repo" --event pull_request 2>/dev/null)
    assert_eq "$out" "docs_only=false" "git diff failure must fail closed to docs_only=false"

    # 6. --github-output writes exact key=value line.
    local gh_out="$scratch/$current/github_output"
    : >"$gh_out"
    out=$("$script" --repo "$repo" --event pull_request --github-output "$gh_out" 2>/dev/null)
    assert_eq "$out" "docs_only=true" "stdout should emit docs_only=true"
    assert_eq "$(cat "$gh_out")" "docs_only=true" "--github-output file should contain docs_only=true"

    # 7. Invalid CLI arguments exit 2.
    local status=0
    "$script" --bogus-flag >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "unknown flag must exit 2"

    status=0
    "$script" --repo >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "missing option value must exit 2"
}

lint
run_case test_pr_docs_only_and_mixed
run_case test_push_event_before_sha_and_non_fast_path_events
run_case test_deletions_renames_workflows_and_allowlist_boundaries
run_case test_empty_diff_missing_base_git_failure_and_outputs

if ((failures > 0)); then
    printf '%d ci-docs-only test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "ci-docs-only tests passed"
