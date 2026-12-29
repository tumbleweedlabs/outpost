#!/usr/bin/env bash
# Black-box tests for scripts/gocache-trim: verifies Go GOCACHE working-set
# pruning (backdate > 1h before a Go run, keep hit/written entries, prune stale
# -a/-d files and executable -d directories, preserve README/trim.txt/fuzz).
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/gocache-trim"

lint() {
    if ! command -v shellcheck >/dev/null 2>&1; then
        if [[ -n ${CI:-} ]]; then
            echo "shellcheck is required in CI" >&2
            exit 1
        fi
        echo "shellcheck not found; skipping lint (CI runs it)" >&2
        return
    fi
    shellcheck -x "${BASH_SOURCE[0]}" "$script"
}

scratch=$(mktemp -d "${TMPDIR:-/tmp}/gocache-trim-test.XXXXXX")
scratch=$(cd -- "$scratch" && pwd -P)
trap 'rm -rf -- "$scratch"' EXIT

failures=0
current=""

fail() {
    printf 'FAIL %s: %s\n' "$current" "$*" >&2
    exit 1
}

run() {
    current=$1
    if ("$1"); then
        printf 'ok   %s\n' "$1"
    else
        failures=$((failures + 1))
    fi
}

assert_contains() {
    [[ $1 == *"$2"* ]] || fail "expected output to contain '$2'; got: $1"
}

assert_exists() {
    [[ -e $1 ]] || fail "expected path to exist: $1"
}

assert_missing() {
    [[ ! -e $1 ]] || fail "expected path to be pruned: $1"
}

test_prepare_and_prune_with_real_go_vet() {
    local t="$scratch/$current"
    local mod="$t/mod"
    local gocache="$t/gocache"
    local marker="$t/trim.marker"
    mkdir -p "$mod" "$gocache"

    cat >"$mod/go.mod" <<'EOF'
module example.com/trimprobe

go 1.24
EOF
    cat >"$mod/main.go" <<'EOF'
package main

import "fmt"

func main() {
	fmt.Println("hello")
}
EOF

    # 1. Cold run populates real Go GOCACHE entries.
    (cd "$mod" && GOCACHE="$gocache" go vet ./...)

    local initial_count
    initial_count=$(find "$gocache" -mindepth 2 -maxdepth 2 \( -name '*-a' -o -name '*-d' \) | wc -l | tr -d ' ')
    ((initial_count > 0)) || fail "expected go vet to populate GOCACHE"

    # 2. Seed synthetic stale artifacts matching Go's cache layout:
    #    - stale action file (*-a)
    #    - stale data file (*-d)
    #    - stale executable cache directory (*-d/prog)
    #    - non-entry metadata (README, trim.txt, fuzz/keep.txt) that must survive
    mkdir -p "$gocache/00" "$gocache/ff" "$gocache/fuzz"
    local stale_a="$gocache/00/000000000000000000000000000000000000000000000000000000000000dead-a"
    local stale_d="$gocache/00/000000000000000000000000000000000000000000000000000000000000dead-d"
    local stale_dir="$gocache/ff/ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffdead-d"
    mkdir -p "$stale_dir"
    printf 'v1 stale\n' >"$stale_a"
    printf 'stale data payload\n' >"$stale_d"
    printf '#!/bin/sh\n' >"$stale_dir/fakebin"
    printf 'keep fuzz\n' >"$gocache/fuzz/keep.txt"
    [[ -f "$gocache/README" ]] || printf 'go cache readme\n' >"$gocache/README"
    printf '12345\n' >"$gocache/trim.txt"

    # 3. Prepare backdates entries by 2h (> Go's 1h mtimeInterval) and writes cutoff.
    "$script" prepare "$gocache" "$marker"
    assert_exists "$marker"

    # 4. Warm run hits all real entries so Go's DiskCache.markUsed refreshes their mtimes.
    (cd "$mod" && GOCACHE="$gocache" go vet ./...)

    # 5. Prune removes stale entries (including executable dir) while preserving warm entries and metadata.
    local out
    out=$("$script" prune "$gocache" "$marker")
    assert_contains "$out" "gocache-trim:"
    assert_contains "$out" "pruned 3 stale"

    assert_missing "$stale_a"
    assert_missing "$stale_d"
    assert_missing "$stale_dir"
    assert_exists "$gocache/README"
    assert_exists "$gocache/trim.txt"
    assert_exists "$gocache/fuzz/keep.txt"

    local remaining_count
    remaining_count=$(find "$gocache" -mindepth 2 -maxdepth 2 \( -name '*-a' -o -name '*-d' \) | wc -l | tr -d ' ')
    ((remaining_count >= initial_count)) || fail "expected at least $initial_count warm entries kept, got $remaining_count"

    # 6. Pruned cache remains 100% usable on a subsequent go vet run.
    (cd "$mod" && GOCACHE="$gocache" go vet ./...)
}

test_cold_empty_cache_and_executable_dir_hit() {
    local t="$scratch/$current"
    local gocache="$t/cold-cache"
    local marker="$t/cold.marker"

    # Prepare creates missing dir cleanly and writes marker.
    "$script" prepare "$gocache" "$marker"
    assert_exists "$gocache"
    assert_exists "$marker"

    # Simulate a freshly-used executable -d directory created after prepare.
    local active_dir="$gocache/ab/abababababababababababababababababababababababababababababababab-d"
    mkdir -p "$active_dir"
    printf 'binary' >"$active_dir/tool"

    local out
    out=$("$script" prune "$gocache" "$marker")
    assert_contains "$out" "kept 1 entries"
    assert_contains "$out" "pruned 0 stale"
    assert_exists "$active_dir/tool"
}

test_invalid_usage_and_missing_marker_fail() {
    local t="$scratch/$current"
    local gocache="$t/cache"
    mkdir -p "$gocache"

    if "$script" >/dev/null 2>&1; then
        fail "expected missing args to fail"
    fi
    if "$script" bogus "$gocache" "$t/m" >/dev/null 2>&1; then
        fail "expected unknown command to fail"
    fi
    if "$script" prune "$gocache" "$t/nonexistent.marker" >/dev/null 2>&1; then
        fail "expected prune with missing marker to fail"
    fi
}

run test_prepare_and_prune_with_real_go_vet
run test_cold_empty_cache_and_executable_dir_hit
run test_invalid_usage_and_missing_marker_fail
lint

if ((failures > 0)); then
    printf '%d test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "gocache-trim tests passed"
