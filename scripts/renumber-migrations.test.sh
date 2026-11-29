#!/usr/bin/env bash
# Exercises scripts/renumber-migrations against temporary repositories where a
# branch and master each add a migration. Run with
# `make check-renumber-migrations`.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/renumber-migrations"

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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/renumber-migrations-test.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
failures=0
current=""

fail() {
    printf 'FAIL %s: %s\n' "$current" "$*" >&2
    return 1
}

assert_eq() {
    [[ $1 == "$2" ]] || fail "expected '$2', got '$1'"
}

assert_contains() {
    [[ $1 == *"$2"* ]] || fail "expected output to contain '$2'; got: $1"
}

migrations() {
    git ls-files internal/db/migrations | sed 's|.*/||' | tr '\n' ' '
}

add_migration() {
    printf -- '-- +goose Up\nSELECT %s;\n' "$1" >"internal/db/migrations/$1.sql"
    git add "internal/db/migrations/$1.sql"
}

commit() {
    git commit -q -m "$1"
}

# A repository whose master holds migrations 1 and 2, with `branch` started
# from there.
new_repo() {
    t="$scratch/$current"
    mkdir -p "$t/internal/db/migrations"
    cd "$t"
    git init -q -b master
    git config user.email test@example.test
    git config user.name Test
    git config commit.gpgsign false
    add_migration 00001_initial
    add_migration 00002_users
    commit base
    git branch branch
}

# master and branch both add migration 3; branch then merges master, which
# git merges cleanly because the filenames differ.
colliding_branch() {
    new_repo
    add_migration 00003_master_feature
    commit master
    git checkout -q branch
    add_migration "$@"
    commit branch
    git merge -q --no-edit master
}

run() {
    current=$1
    local status
    printf '... %s\n' "$current"
    # Outside a condition, so errexit stays active inside the test.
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

test_collision_takes_next_number() {
    colliding_branch 00003_branch_feature
    out=$("$script" master)
    assert_contains "$out" "renamed 00003_branch_feature.sql -> 00004_branch_feature.sql"
    assert_eq "$(migrations)" "00001_initial.sql 00002_users.sql 00003_master_feature.sql 00004_branch_feature.sql "
    assert_eq "$(git status --porcelain)" "R  internal/db/migrations/00003_branch_feature.sql -> internal/db/migrations/00004_branch_feature.sql"
}

test_keeps_order_of_several() {
    new_repo
    add_migration 00003_master_feature
    commit master
    git checkout -q branch
    add_migration 00003_first
    add_migration 00004_second
    commit branch
    git merge -q --no-edit master
    "$script" master >/dev/null
    assert_eq "$(migrations)" "00001_initial.sql 00002_users.sql 00003_master_feature.sql 00004_first.sql 00005_second.sql "
}

test_noop_without_collision() {
    new_repo
    git checkout -q branch
    add_migration 00003_branch_feature
    commit branch
    out=$("$script" master)
    assert_contains "$out" "no migration collides with master"
    assert_eq "$(git status --porcelain)" ""
    assert_eq "$(migrations)" "00001_initial.sql 00002_users.sql 00003_branch_feature.sql "
}

test_noop_before_master_moves() {
    new_repo
    git checkout -q branch
    "$script" master >/dev/null
    assert_eq "$(git status --porcelain)" ""
}

test_refuses_number_literal() {
    colliding_branch 00003_branch_feature
    mkdir -p internal/app
    # shellcheck disable=SC2016
    printf 'if entry.Name() >= "%s_" {\n' 00003 >internal/app/upgrade_test.go
    git add internal/app/upgrade_test.go
    commit literal
    if out=$("$script" master 2>&1); then
        fail "expected failure for a number literal; got: $out"
    fi
    assert_contains "$out" "internal/app/upgrade_test.go:1:"
    assert_eq "$(git status --porcelain)" ""
    assert_eq "$(migrations)" "00001_initial.sql 00002_users.sql 00003_branch_feature.sql 00003_master_feature.sql "
}

test_refuses_bare_number() {
    colliding_branch 00003_branch_feature
    mkdir -p internal/app
    printf 'if path >= "%s" {\n' 00003 >internal/app/upgrade_test.go
    if out=$("$script" master 2>&1); then
        fail "expected failure for a bare number in an untracked file; got: $out"
    fi
    assert_contains "$out" "internal/app/upgrade_test.go:1:"
    assert_eq "$(migrations)" "00001_initial.sql 00002_users.sql 00003_branch_feature.sql 00003_master_feature.sql "
}

test_refuses_old_filename() {
    colliding_branch 00003_branch_feature
    echo "Migration 00003_branch_feature.sql adds the feature." >NOTES.md
    git add NOTES.md
    commit notes
    if out=$("$script" master 2>&1); then
        fail "expected failure for an old filename; got: $out"
    fi
    assert_contains "$out" "NOTES.md:1:"
    assert_eq "$(git status --porcelain)" ""
}

test_ignores_masters_migration_name() {
    colliding_branch 00003_branch_feature
    echo "Migration 00003_master_feature.sql keeps its number." >NOTES.md
    git add NOTES.md
    commit notes
    "$script" master >/dev/null
    assert_eq "$(migrations)" "00001_initial.sql 00002_users.sql 00003_master_feature.sql 00004_branch_feature.sql "
}

test_unknown_ref() {
    new_repo
    if out=$("$script" no-such-ref 2>&1); then
        fail "expected failure for an unknown ref; got: $out"
    fi
    assert_contains "$out" "unknown ref: no-such-ref"
}

lint
run test_collision_takes_next_number
run test_keeps_order_of_several
run test_noop_without_collision
run test_noop_before_master_moves
run test_refuses_number_literal
run test_refuses_bare_number
run test_refuses_old_filename
run test_ignores_masters_migration_name
run test_unknown_ref

if ((failures)); then
    printf '%d renumber-migrations test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "renumber-migrations tests passed"
