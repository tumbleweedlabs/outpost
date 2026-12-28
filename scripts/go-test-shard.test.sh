#!/usr/bin/env bash
# Checks scripts/go-test-shard against a throwaway Go module: its slices
# cover every test exactly once, a slice runs only its own tests, and bad
# input is refused. Run with `make test-go-test-shard`.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/go-test-shard"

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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/go-test-shard-test.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
failures=0

fail() {
    printf 'FAIL: %s\n' "$*" >&2
    failures=$((failures + 1))
}

lint

mkdir -p "$scratch/mod/pkg"
cd "$scratch/mod"
cat >go.mod <<'MOD'
module example.test/shard

go 1.24
MOD
cat >pkg/pkg_test.go <<'GO'
package pkg

import (
	"fmt"
	"testing"
)

func TestAlpha(t *testing.T)   {}
func TestBravo(t *testing.T)   {}
func TestCharlie(t *testing.T) {}
func TestDelta(t *testing.T)   {}
func TestEcho(t *testing.T)    {}
func TestÉclair(t *testing.T)  {}
func TestAlphabet(t *testing.T) {
	t.Run("sub", func(t *testing.T) {})
}
func FuzzFoxtrot(f *testing.F) { f.Fuzz(func(t *testing.T, s string) {}) }
func Example_golf() {
	fmt.Println("golf")
	// Output: golf
}
GO

want=$(printf '%s\n' Example_golf FuzzFoxtrot TestAlpha TestAlphabet TestBravo TestCharlie TestDelta TestEcho TestÉclair)

# An uneven slice count (2 slices for 9 tests: 5 + 4) covers the modulo split,
# disjointness, and completeness without running go test -list 15 times.
got=""
for i in 1 2; do
    got+=$("$script" --list ./pkg/ "$i/2")$'\n'
done
got=$(printf '%s' "$got" | LC_ALL=C sort)
[[ $got == "$want" ]] || fail "2 slices listed: $(echo "$got" | tr '\n' ' ')"

# A slice runs its own tests and no others, and a name that starts another
# name (TestAlpha, TestAlphabet) does not pull the longer one in.
mine=$("$script" --list ./pkg/ 1/4 | LC_ALL=C sort)
ran=$("$script" ./pkg/ 1/4 -v 2>/dev/null | sed -n -E 's/^=== RUN +([^[:space:]/]+)$/\1/p' | LC_ALL=C sort -u)
[[ $ran == "$mine" ]] || fail "slice 1/4 ran '$(echo "$ran" | tr '\n' ' ')', listed '$(echo "$mine" | tr '\n' ' ')'"

# A failing test fails its slice.
cat >pkg/fail_test.go <<'GO'
package pkg

import "testing"

func TestZulu(t *testing.T) { t.Fatal("boom") }
GO
if "$script" ./pkg/ 1/1 >/dev/null 2>&1; then
    fail "a slice with a failing test passed"
fi
printf 'package pkg\n' >pkg/fail_test.go

# Bad input is refused: one regex failure (0/4) and one out-of-range index (5/4).
for bad in "0/4" "5/4"; do
    if "$script" --list ./pkg/ "$bad" >/dev/null 2>&1; then
        fail "accepted slice '$bad'"
    fi
done
if "$script" --list ./pkg/ 10/10 >/dev/null 2>&1; then
    fail "accepted an empty slice (10 of 10 with 9 tests)"
fi
if "$script" --list ./missing/ 1/2 >/dev/null 2>&1; then
    fail "accepted a package that does not exist"
fi

# Package-level slicing (--packages) covers every non-excluded package once,
# runs only the packages in its slice, and enforces exact-one exclusion.
mkdir -p "$scratch/mod/alpha" "$scratch/mod/bravo" "$scratch/mod/charlie" "$scratch/mod/skipme"
for name in alpha bravo charlie skipme; do
    cat >"$scratch/mod/$name/${name}_test.go" <<GO
package $name

import "testing"

func Test_${name}(t *testing.T) {}
GO
done

want_pkgs=$(printf '%s\n' example.test/shard/alpha example.test/shard/bravo example.test/shard/charlie example.test/shard/pkg)
got_pkgs=""
for i in 1 2 3; do
    got_pkgs+=$("$script" --packages --list --exclude /skipme "$i/3")$'\n'
done
got_pkgs=$(printf '%s' "$got_pkgs" | LC_ALL=C sort)
[[ $got_pkgs == "$want_pkgs" ]] || fail "3 package slices listed: $(echo "$got_pkgs" | tr '\n' ' ')"

# Multiple --exclude flags each remove exactly one package.
want_multi=$(printf '%s\n' example.test/shard/bravo example.test/shard/charlie example.test/shard/pkg)
got_multi=$("$script" --packages --list --exclude /skipme --exclude=/alpha 1/1 | LC_ALL=C sort)
[[ $got_multi == "$want_multi" ]] || fail "multiple --exclude listed: $(echo "$got_multi" | tr '\n' ' ')"
if "$script" --packages --list --exclude /skipme --exclude /skipme 1/1 >/dev/null 2>&1; then
    fail "accepted duplicate --exclude matching 0 remaining packages"
fi

mine_pkgs=$("$script" --packages --list --exclude /skipme 1/2 | LC_ALL=C sort)
ran_pkgs=$("$script" --packages --exclude /skipme 1/2 -v 2>/dev/null | sed -n -E 's/^ok[[:space:]]+([^[:space:]]+).*/\1/p' | LC_ALL=C sort -u)
[[ $ran_pkgs == "$mine_pkgs" ]] || fail "package slice 1/2 ran '$(echo "$ran_pkgs" | tr '\n' ' ')', listed '$(echo "$mine_pkgs" | tr '\n' ' ')'"

if "$script" --packages --list --exclude /doesnotexist 1/2 >/dev/null 2>&1; then
    fail "accepted --exclude matching 0 packages"
fi
if "$script" --packages --list --exclude /skipme 5/5 >/dev/null 2>&1; then
    fail "accepted an empty package slice (5 of 5 with 4 packages)"
fi
if "$script" --list --exclude /skipme ./pkg/ 1/2 >/dev/null 2>&1; then
    fail "accepted --exclude without --packages"
fi

# Duration-weighted bin-packing (--weights) balances slow tests across shards
# longest-first while keeping every test in exactly one shard with zero drops
# or duplicates.
cat >"$scratch/pkg-weights.tsv" <<'TSV'
# Test durations in seconds
TestAlpha	100
TestBravo	90
TestCharlie	80
TestDelta	70
TestEcho	60
TestAlphabet	50
TestÉclair	40
FuzzFoxtrot	30
Example_golf	20
TSV

w_all=""
for i in 1 2 3; do
    slice_out=$("$script" --list --weights "$scratch/pkg-weights.tsv" ./pkg/ "$i/3" || true)
    w_all+="$slice_out"$'\n'
done
w_sorted=$(printf '%s' "$w_all" | sed '/^$/d' | LC_ALL=C sort)
[[ $w_sorted == "$want" ]] || fail "weighted 3 slices missed or duplicated tests: $(echo "$w_sorted" | tr '\n' ' ')"
w_count=$(printf '%s' "$w_all" | sed '/^$/d' | wc -l | tr -d ' ')
[[ $w_count == "9" ]] || fail "weighted 3 slices emitted $w_count entries, expected 9"

# Expected LPT assignment across 3 shards for [100,90,80,70,60,50,40,30,20]:
# shard 1: 100 + 50 + 40 = 190 (TestAlpha, TestAlphabet, TestÉclair)
# shard 2:  90 + 60 + 30 = 180 (TestBravo, TestEcho, FuzzFoxtrot)
# shard 3:  80 + 70 + 20 = 170 (TestCharlie, TestDelta, Example_golf)
s1=$("$script" --list --weights "$scratch/pkg-weights.tsv" ./pkg/ 1/3 | LC_ALL=C sort || true)
s2=$("$script" --list --weights "$scratch/pkg-weights.tsv" ./pkg/ 2/3 | LC_ALL=C sort || true)
s3=$("$script" --list --weights "$scratch/pkg-weights.tsv" ./pkg/ 3/3 | LC_ALL=C sort || true)
want_s1=$(printf '%s\n' TestAlpha TestAlphabet TestÉclair)
want_s2=$(printf '%s\n' FuzzFoxtrot TestBravo TestEcho)
want_s3=$(printf '%s\n' Example_golf TestCharlie TestDelta)
[[ $s1 == "$want_s1" ]] || fail "weighted shard 1/3 got '$(echo "$s1" | tr '\n' ' ')', want '$(echo "$want_s1" | tr '\n' ' ')'"
[[ $s2 == "$want_s2" ]] || fail "weighted shard 2/3 got '$(echo "$s2" | tr '\n' ' ')', want '$(echo "$want_s2" | tr '\n' ' ')'"
[[ $s3 == "$want_s3" ]] || fail "weighted shard 3/3 got '$(echo "$s3" | tr '\n' ' ')', want '$(echo "$want_s3" | tr '\n' ' ')'"

# Weighted slice executes only its assigned tests.
w_ran=$("$script" --weights="$scratch/pkg-weights.tsv" ./pkg/ 1/3 -v 2>/dev/null | sed -n -E 's/^=== RUN +([^[:space:]/]+)$/\1/p' | LC_ALL=C sort -u)
[[ $w_ran == "$want_s1" ]] || fail "weighted slice 1/3 ran '$(echo "$w_ran" | tr '\n' ' ')', want '$(echo "$want_s1" | tr '\n' ' ')'"

# No-manifest (--weights omitted) and empty weights file both fall back
# deterministically to exact alphabetical round-robin.
want_rr=(
    ""
    "$(printf '%s\n' Example_golf TestAlphabet TestDelta)"
    "$(printf '%s\n' FuzzFoxtrot TestBravo TestEcho)"
    "$(printf '%s\n' TestAlpha TestCharlie TestÉclair)"
)
printf '# comment only\n\n' >"$scratch/empty-weights.tsv"
for i in 1 2 3; do
    rr_out=$("$script" --list ./pkg/ "$i/3" | LC_ALL=C sort)
    empty_w_out=$("$script" --list --weights "$scratch/empty-weights.tsv" ./pkg/ "$i/3" | LC_ALL=C sort)
    [[ $empty_w_out == "$rr_out" ]] || fail "empty weights slice $i/3 diverged from round-robin"
    [[ $rr_out == "${want_rr[$i]}" ]] || fail "no-manifest round-robin slice $i/3 got '$(echo "$rr_out" | tr '\n' ' ')', want '$(echo "${want_rr[$i]}" | tr '\n' ' ')'"
done

# Partial weights file (mix of measured, unmeasured, and stale deleted test names):
# unmeasured tests inherit the manifest median (100.0 from [20, 100, 999.5]) and
# tie-break alphabetically alongside equal-weight measured tests.
cat >"$scratch/partial-weights.tsv" <<'TSV'
TestDeletedOld	999.5
TestAlpha	100
TestBravo	20
TSV
p_s1=$("$script" --list --weights "$scratch/partial-weights.tsv" ./pkg/ 1/3)
p_s2=$("$script" --list --weights "$scratch/partial-weights.tsv" ./pkg/ 2/3)
p_s3=$("$script" --list --weights "$scratch/partial-weights.tsv" ./pkg/ 3/3)
p_all="$p_s1"$'\n'"$p_s2"$'\n'"$p_s3"$'\n'
p_sorted=$(printf '%s' "$p_all" | sed '/^$/d' | LC_ALL=C sort)
[[ $p_sorted == "$want" ]] || fail "partial weights 3 slices missed or duplicated tests: $(echo "$p_sorted" | tr '\n' ' ')"
p_count=$(printf '%s' "$p_all" | sed '/^$/d' | wc -l | tr -d ' ')
[[ $p_count == "9" ]] || fail "partial weights 3 slices emitted $p_count entries, expected 9"
# Expected LPT with median=100.0 across 3 shards:
#   100s alphabetically: Example_golf->1, FuzzFoxtrot->2, TestAlpha->3,
#     TestAlphabet->1, TestCharlie->2, TestDelta->3, TestEcho->1, TestÉclair->2
#   20: TestBravo->3 (load 200 < 300)
want_p_s1=$(printf '%s\n' Example_golf TestAlphabet TestEcho)
want_p_s2=$(printf '%s\n' FuzzFoxtrot TestCharlie TestÉclair)
want_p_s3=$(printf '%s\n' TestAlpha TestBravo TestDelta)
[[ $p_s1 == "$want_p_s1" ]] || fail "partial weights shard 1/3 got '$(echo "$p_s1" | tr '\n' ' ')', want '$(echo "$want_p_s1" | tr '\n' ' ')'"
[[ $p_s2 == "$want_p_s2" ]] || fail "partial weights shard 2/3 got '$(echo "$p_s2" | tr '\n' ' ')', want '$(echo "$want_p_s2" | tr '\n' ' ')'"
[[ $p_s3 == "$want_p_s3" ]] || fail "partial weights shard 3/3 got '$(echo "$p_s3" | tr '\n' ' ')', want '$(echo "$want_p_s3" | tr '\n' ' ')'"

# Equal weights (median=10.0) give all measured and unmeasured tests the same
# weight and tie-break deterministically in alphabetical order across shards.
cat >"$scratch/equal-weights.tsv" <<'TSV'
TestAlpha	10
TestBravo	10
TestCharlie	10
TestDelta	10
TSV
eq1=$("$script" --list --weights "$scratch/equal-weights.tsv" ./pkg/ 1/2)
eq2=$("$script" --list --weights "$scratch/equal-weights.tsv" ./pkg/ 2/2)
eq_all=$(printf '%s\n%s\n' "$eq1" "$eq2" | sed '/^$/d' | LC_ALL=C sort)
[[ $eq_all == "$want" ]] || fail "equal weights 2 slices missed or duplicated tests"
want_eq1=$(printf '%s\n' Example_golf TestAlpha TestBravo TestDelta TestÉclair)
want_eq2=$(printf '%s\n' FuzzFoxtrot TestAlphabet TestCharlie TestEcho)
[[ $eq1 == "$want_eq1" ]] || fail "equal weights shard 1/2 got '$(echo "$eq1" | tr '\n' ' ')', want '$(echo "$want_eq1" | tr '\n' ' ')'"
[[ $eq2 == "$want_eq2" ]] || fail "equal weights shard 2/2 got '$(echo "$eq2" | tr '\n' ' ')', want '$(echo "$want_eq2" | tr '\n' ' ')'"

# Even-count manifest median in --packages mode balances unmeasured packages
# against heavy measured packages instead of dealing them round-robin:
# manifest [10, 40, 60, 100] -> median 50.0.
# LPT for alpha(100), bravo(50), charlie(50), pkg(10) across 2 shards:
#   alpha(100)->1, bravo(50)->2, charlie(50)->2, pkg(10)->1 (tie at 100, fewer items)
cat >"$scratch/pkgs-median-weights.tsv" <<'TSV'
example.test/shard/alpha	100
example.test/shard/stale1	60
example.test/shard/stale2	40
example.test/shard/pkg	10
TSV
pm1=$("$script" --packages --list --exclude /skipme --weights "$scratch/pkgs-median-weights.tsv" 1/2)
pm2=$("$script" --packages --list --exclude /skipme --weights "$scratch/pkgs-median-weights.tsv" 2/2)
want_pm1=$(printf '%s\n' example.test/shard/alpha example.test/shard/pkg)
want_pm2=$(printf '%s\n' example.test/shard/bravo example.test/shard/charlie)
[[ $pm1 == "$want_pm1" ]] || fail "median package shard 1/2 got '$(echo "$pm1" | tr '\n' ' ')', want '$(echo "$want_pm1" | tr '\n' ' ')'"
[[ $pm2 == "$want_pm2" ]] || fail "median package shard 2/2 got '$(echo "$pm2" | tr '\n' ' ')', want '$(echo "$want_pm2" | tr '\n' ' ')'"

# Package-level weighted sharding breaks up round-robin hotspots (alpha=200 + charlie=190
# would both land in RR slice 1/2, whereas LPT puts them in separate slices).
cat >"$scratch/pkgs-weights.tsv" <<'TSV'
example.test/shard/alpha	200
example.test/shard/bravo	10
example.test/shard/charlie	190
example.test/shard/pkg	10
TSV
wp1=$("$script" --packages --list --exclude /skipme --weights "$scratch/pkgs-weights.tsv" 1/2 | LC_ALL=C sort)
wp2=$("$script" --packages --list --exclude /skipme --weights "$scratch/pkgs-weights.tsv" 2/2 | LC_ALL=C sort)
want_wp1=$(printf '%s\n' example.test/shard/alpha example.test/shard/pkg)
want_wp2=$(printf '%s\n' example.test/shard/bravo example.test/shard/charlie)
[[ $wp1 == "$want_wp1" ]] || fail "weighted package slice 1/2 got '$(echo "$wp1" | tr '\n' ' ')', want '$(echo "$want_wp1" | tr '\n' ' ')'"
[[ $wp2 == "$want_wp2" ]] || fail "weighted package slice 2/2 got '$(echo "$wp2" | tr '\n' ' ')', want '$(echo "$want_wp2" | tr '\n' ' ')'"

ran_wp1=$("$script" --packages --exclude /skipme --weights "$scratch/pkgs-weights.tsv" 1/2 -v 2>/dev/null | sed -n -E 's/^ok[[:space:]]+([^[:space:]]+).*/\1/p' | LC_ALL=C sort -u)
[[ $ran_wp1 == "$want_wp1" ]] || fail "weighted package slice 1/2 ran '$(echo "$ran_wp1" | tr '\n' ' ')', want '$(echo "$want_wp1" | tr '\n' ' ')'"

# --only-packages restricts package slicing to the requested subset (supporting
# full import paths and relative ./pkg paths), preserves duration weighting and
# partition completeness, and rejects unknown or excluded packages.
only_all=""
for i in 1 2; do
    only_all+=$("$script" --packages --list --exclude /skipme --weights "$scratch/pkgs-weights.tsv" --only-packages "example.test/shard/alpha,./bravo,example.test/shard/charlie" "$i/2")$'\n'
done
only_sorted=$(printf '%s' "$only_all" | sed '/^$/d' | LC_ALL=C sort)
want_only=$(printf '%s\n' example.test/shard/alpha example.test/shard/bravo example.test/shard/charlie)
[[ $only_sorted == "$want_only" ]] || fail "--only-packages 2 slices listed '$(echo "$only_sorted" | tr '\n' ' ')', want '$(echo "$want_only" | tr '\n' ' ')'"
only_s1=$("$script" --packages --list --exclude /skipme --weights "$scratch/pkgs-weights.tsv" --only-packages="example.test/shard/alpha,./bravo,example.test/shard/charlie" 1/2 | LC_ALL=C sort)
only_s2=$("$script" --packages --list --exclude /skipme --weights "$scratch/pkgs-weights.tsv" --only-packages="example.test/shard/alpha,./bravo,example.test/shard/charlie" 2/2 | LC_ALL=C sort)
# LPT for alpha(200), charlie(190), bravo(10) across 2 shards: shard 1 = [alpha], shard 2 = [bravo, charlie].
[[ $only_s1 == "example.test/shard/alpha" ]] || fail "--only-packages weighted shard 1/2 got '$only_s1', want 'example.test/shard/alpha'"
[[ $only_s2 == "$(printf '%s\n' example.test/shard/bravo example.test/shard/charlie)" ]] || fail "--only-packages weighted shard 2/2 got '$(echo "$only_s2" | tr '\n' ' ')'"

ran_only=$("$script" --packages --exclude /skipme --weights "$scratch/pkgs-weights.tsv" --only-packages "example.test/shard/alpha,./pkg" 1/1 -v 2>/dev/null | sed -n -E 's/^ok[[:space:]]+([^[:space:]]+).*/\1/p' | LC_ALL=C sort -u)
want_ran_only=$(printf '%s\n' example.test/shard/alpha example.test/shard/pkg)
[[ $ran_only == "$want_ran_only" ]] || fail "--only-packages execution ran '$(echo "$ran_only" | tr '\n' ' ')', want '$(echo "$want_ran_only" | tr '\n' ' ')'"

if "$script" --packages --list --exclude /skipme --only-packages "example.test/shard/doesnotexist" 1/1 >/dev/null 2>&1; then
    fail "accepted unknown package in --only-packages"
fi
if "$script" --packages --list --exclude /skipme --only-packages "example.test/shard/skipme" 1/1 >/dev/null 2>&1; then
    fail "accepted excluded package in --only-packages"
fi
if "$script" --list --only-packages "example.test/shard/pkg" ./pkg/ 1/1 >/dev/null 2>&1; then
    fail "accepted --only-packages without --packages"
fi
if "$script" --packages --list --only-packages "example.test/shard/alpha;rm" 1/1 >/dev/null 2>&1; then
    fail "accepted unsafe characters in --only-packages"
fi

# Invalid weights files are rejected loudly.
if "$script" --list --weights "$scratch/does-not-exist.tsv" ./pkg/ 1/2 >/dev/null 2>&1; then
    fail "accepted missing --weights file"
fi
for bad_case in \
    $'TestAlpha\tnope' \
    $'TestAlpha\t-1.5' \
    $'TestAlpha\tNaN' \
    $'TestAlpha\tinf' \
    $'TestAlpha' \
    $'TestAlpha\t10\textra' \
    $'TestAlpha\t10\nTestAlpha\t20'; do
    printf '%s\n' "$bad_case" >"$scratch/bad-weights.tsv"
    if "$script" --list --weights "$scratch/bad-weights.tsv" ./pkg/ 1/2 >/dev/null 2>&1; then
        fail "accepted invalid weights content: $(printf '%s' "$bad_case" | tr '\n' ';')"
    fi
done

# Warm GOCACHE must never return (cached) test results, while trailing -count=N
# flags (such as nightly -count=2) must override the leading -count=1 cleanly.
warm_cache="$scratch/warm-gocache"
mkdir -p "$warm_cache"
GOCACHE="$warm_cache" "$script" ./pkg/ 1/4 >/dev/null 2>&1
second_pkg_out=$(GOCACHE="$warm_cache" "$script" ./pkg/ 1/4 2>/dev/null)
if [[ $second_pkg_out == *"(cached)"* ]]; then
    fail "second single-package run against warm GOCACHE returned cached result: $second_pkg_out"
fi

GOCACHE="$warm_cache" "$script" --packages --exclude /skipme 1/2 >/dev/null 2>&1
second_pkgs_out=$(GOCACHE="$warm_cache" "$script" --packages --exclude /skipme 1/2 2>/dev/null)
if [[ $second_pkgs_out == *"(cached)"* ]]; then
    fail "second --packages run against warm GOCACHE returned cached result: $second_pkgs_out"
fi

slice_test_funcs=$(printf '%s\n' "$mine" | grep -cE '^Test' || true)
repeat_pkg_runs=$(GOCACHE="$warm_cache" "$script" ./pkg/ 1/4 -v -count=2 2>/dev/null | grep -cE '^=== RUN +Test[^[:space:]/]+$' || true)
want_repeat_pkg_runs=$((slice_test_funcs * 2))
[[ $repeat_pkg_runs == "$want_repeat_pkg_runs" ]] || \
    fail "single-package -count=2 ran $repeat_pkg_runs top-level Test* functions, expected $want_repeat_pkg_runs"

repeat_pkgs_runs=$(GOCACHE="$warm_cache" "$script" --packages --exclude /skipme --only-packages example.test/shard/alpha 1/1 -v -count=2 2>/dev/null | grep -cE '^=== RUN +Test_alpha$' || true)
[[ $repeat_pkgs_runs == "2" ]] || \
    fail "--packages -count=2 ran Test_alpha $repeat_pkgs_runs time(s), expected 2"

# Checked-in CI weights files parse cleanly with zero malformed or duplicate rows.
for wfile in "$root/scripts/ci-weights/go-rest.tsv" "$root/scripts/ci-weights/go-app.tsv" "$root/scripts/ci-weights/go-drive.tsv"; do
    [[ -f $wfile ]] || { fail "missing checked-in weights file: $wfile"; continue; }
    if ! "$script" --list --weights "$wfile" ./pkg/ 1/2 >/dev/null 2>&1; then
        fail "checked-in weights file failed validation: $wfile"
    fi
done

if ((failures)); then
    printf '%d check(s) failed\n' "$failures" >&2
    exit 1
fi
echo "go-test-shard: all checks passed"
