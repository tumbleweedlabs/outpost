#!/usr/bin/env bash
# Checks scripts/go-test-shard against a throwaway Go module: its slices
# cover every test exactly once, a slice runs only its own tests, and bad
# input is refused. Run with `make test-go-test-shard`.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/go-test-shard"

lint() {
    go vet "$root/scripts/go-test-shard-list.go"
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
	"os"
	"testing"
)

type methodRecv struct{}

func (methodRecv) TestMethod(t *testing.T) {}

func TestMain(m *testing.M)       { os.Exit(m.Run()) }
func BenchmarkAlpha(b *testing.B) {}
func Example_noOutput()           { fmt.Println("not listed without Output comment") }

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
cat >pkg/interop_test.go <<'GO'
//go:build interop

package pkg

import "testing"

func TestInteropOnly(t *testing.T) {}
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

# Static AST discovery honors active build tags (excluding interop-only tests
# by default, and including them when -tags=interop or GOFLAGS=-tags=interop is
# active) without compiling test binaries.
want_with_interop=$(printf '%s\n' Example_golf FuzzFoxtrot TestAlpha TestAlphabet TestBravo TestCharlie TestDelta TestEcho TestInteropOnly TestÉclair)
got_tags_flag=$("$script" --list ./pkg/ 1/1 -tags=interop | LC_ALL=C sort || true)
[[ $got_tags_flag == "$want_with_interop" ]] || fail "-tags=interop listed '$(echo "$got_tags_flag" | tr '\n' ' ')', want '$(echo "$want_with_interop" | tr '\n' ' ')'"
got_tags_split=$("$script" --list ./pkg/ 1/1 -tags interop | LC_ALL=C sort || true)
[[ $got_tags_split == "$want_with_interop" ]] || fail "-tags interop listed '$(echo "$got_tags_split" | tr '\n' ' ')', want '$(echo "$want_with_interop" | tr '\n' ' ')'"
got_goflags=$(GOFLAGS='-tags=interop' "$script" --list ./pkg/ 1/1 | LC_ALL=C sort || true)
[[ $got_goflags == "$want_with_interop" ]] || fail "GOFLAGS=-tags=interop listed '$(echo "$got_goflags" | tr '\n' ' ')', want '$(echo "$want_with_interop" | tr '\n' ' ')'"

# External _test packages (XTestGoFiles), aliased/dot-imported testing, and
# empty/unordered Example outputs match Go's test discovery rules.
mkdir -p "$scratch/mod/pkg_ext" "$scratch/mod/pkg_alias" "$scratch/mod/pkg_dot" "$scratch/mod/pkg_sig" "$scratch/mod/pkg_race"
cat >"$scratch/mod/pkg_ext/base.go" <<'GO'
package pkg_ext
GO
cat >"$scratch/mod/pkg_ext/internal_test.go" <<'GO'
package pkg_ext

import "testing"

func TestInternal(t *testing.T) {}
GO
cat >"$scratch/mod/pkg_ext/external_test.go" <<'GO'
package pkg_ext_test

import (
	"fmt"
	"testing"
)

func TestExternal(t *testing.T) {}
func Example_unordered() {
	fmt.Println("a")
	// Unordered output: a
}
func Example_empty() {
	// Output:
}
GO
want_ext=$(printf '%s\n' Example_empty Example_unordered TestExternal TestInternal)
got_ext=$("$script" --list ./pkg_ext/ 1/1 | LC_ALL=C sort || true)
[[ $got_ext == "$want_ext" ]] || fail "pkg_ext listed '$(echo "$got_ext" | tr '\n' ' ')', want '$(echo "$want_ext" | tr '\n' ' ')'"

cat >"$scratch/mod/pkg_alias/alias_test.go" <<'GO'
package pkg_alias

import tpkg "testing"

func TestAliased(t *tpkg.T) {}
func FuzzAliased(f *tpkg.F) { f.Fuzz(func(t *tpkg.T, s string) {}) }
GO
want_alias=$(printf '%s\n' FuzzAliased TestAliased)
got_alias=$("$script" --list ./pkg_alias/ 1/1 | LC_ALL=C sort || true)
[[ $got_alias == "$want_alias" ]] || fail "pkg_alias listed '$(echo "$got_alias" | tr '\n' ' ')', want '$(echo "$want_alias" | tr '\n' ' ')'"

cat >"$scratch/mod/pkg_dot/dot_test.go" <<'GO'
package pkg_dot

import . "testing"

func TestDotImport(t *T) {}
GO
got_dot=$("$script" --list ./pkg_dot/ 1/1 | LC_ALL=C sort || true)
[[ $got_dot == "TestDotImport" ]] || fail "pkg_dot listed '$got_dot', want 'TestDotImport'"

# Static AST discovery does not compile test binaries during --list and filters
# strictly by Go's testing signatures (excluding TestMain, receiver methods,
# wrong parameter/return types, wrong package types, generics, and examples
# without output comments).
cat >"$scratch/mod/pkg_sig/sig_test.go" <<'GO'
package pkg_sig

import (
	"fmt"
	"testing"
)

type otherPkg struct{}
type otherT struct{}
type recv struct{}

func (r *recv) TestMethod(t *testing.T) {}
func TestMain(m *testing.M) {}
func Testhelper(t *testing.T) {}
func TestNoParams() {}
func TestTwoParams(t *testing.T, x int) {}
func TestTwoSameType(a, b *testing.T) {}
func TestWithReturn(t *testing.T) error { return nil }
func TestNonPointer(t testing.T) {}
func TestWrongTestingType(t *testing.F) {}
func TestWrongPkgType(t *otherPkg.T) {}
func TestLocalT(t *otherT) {}
func TestGeneric[X any](t *testing.T) {}
func FuzzWrongType(f *testing.T) {}
func FuzzGeneric[X any](f *testing.F) {}
func ExampleWithParam(x int) {
	fmt.Println(x)
	// Output: 1
}
func ExampleWithReturn() int { return 1 }
func ExampleNoOutput()       { fmt.Println("ignored") }

func TestStaticNoCompile(t *testing.T) {
	undefinedSymbolOnlyAllowedWithoutCompiling()
}
func TestUnnamedParam(*testing.T) {}
func Test(t *testing.T)           {}
func Fuzz(f *testing.F)           {}
GO
want_sig=$(printf '%s\n' Fuzz Test TestStaticNoCompile TestUnnamedParam)
got_sig=$("$script" --list ./pkg_sig/ 1/1 | LC_ALL=C sort || true)
[[ $got_sig == "$want_sig" ]] || fail "pkg_sig static AST discovery listed '$(echo "$got_sig" | tr '\n' ' ')', want '$(echo "$want_sig" | tr '\n' ' ')'"

# GOOS build constraints are honored by static discovery while the AST helper
# runs on the host OS.
cat >"$scratch/mod/pkg/os_tag_test.go" <<'GO'
//go:build plan9

package pkg

import "testing"

func TestPlan9Only(t *testing.T) {}
GO
got_plan9=$(GOOS=plan9 GOARCH=amd64 "$script" --list ./pkg/ 1/1 | LC_ALL=C sort || true)
want_plan9=$(printf '%s\n' Example_golf FuzzFoxtrot TestAlpha TestAlphabet TestBravo TestCharlie TestDelta TestEcho TestPlan9Only TestÉclair)
[[ $got_plan9 == "$want_plan9" ]] || fail "GOOS=plan9 listed '$(echo "$got_plan9" | tr '\n' ' ')', want '$(echo "$want_plan9" | tr '\n' ' ')'"
rm -f "$scratch/mod/pkg/os_tag_test.go"

# Syntax errors in test files and multi-package patterns in single-package mode
# are rejected loudly rather than silently dropping tests.
mkdir -p "$scratch/mod/pkg_broken"
cat >"$scratch/mod/pkg_broken/broken_test.go" <<'GO'
package pkg_broken

func TestBroken(t *testing.T {
GO
if "$script" --list ./pkg_broken/ 1/1 >/dev/null 2>&1; then
    fail "accepted a test file with a Go syntax error"
fi
rm -rf "$scratch/mod/pkg_broken"

# Remove synthetic non-compiling/extra packages before --packages tests below
# so the package-level slicing assertions stay exact.
rm -rf "$scratch/mod/pkg_ext" "$scratch/mod/pkg_alias" "$scratch/mod/pkg_dot" "$scratch/mod/pkg_sig"

# -race flag is preserved when executing sliced tests.
cat >"$scratch/mod/pkg_race/race_on_test.go" <<'GO'
//go:build race

package pkg_race

import "testing"

func TestRaceFlagPreserved(t *testing.T) {}
GO
cat >"$scratch/mod/pkg_race/race_off_test.go" <<'GO'
//go:build !race

package pkg_race

import "testing"

func TestRaceFlagPreserved(t *testing.T) {
	t.Fatal("expected -race to be enabled during execution")
}
GO
if ! "$script" ./pkg_race/ 1/1 -race >/dev/null 2>&1; then
    fail "sliced execution with -race did not run with race detector enabled"
fi
if "$script" ./pkg_race/ 1/1 >/dev/null 2>&1; then
    fail "sliced execution without -race unexpectedly passed race-only check"
fi
rm -rf "$scratch/mod/pkg_race"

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
if "$script" --list ./... 1/2 >/dev/null 2>&1; then
    fail "accepted a multi-package pattern without --packages"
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

# Real-repo parity guard: compare static discovery (and full weighted shard
# partitions) against Go's own `go test -list` across sliced packages, verifying
# zero dropped and zero duplicate tests and exclusion of interop-only tests.
cd "$root"
go_list_json="$scratch/real-go-test-list.jsonl"
go test -json -list '.*' ./internal/app/ ./internal/drive/ >"$go_list_json"

parity_check() {
    local rel_pkg=$1 import_pkg=$2 total_shards=$3 weights_file=$4
    local expected actual_raw actual_sorted raw_count unique_count
    expected=$(python3 -I - "$go_list_json" "$import_pkg" <<'PY'
import json, re, sys

path, target_pkg = sys.argv[1], sys.argv[2]
pat = re.compile(r"^(Test|Example|Fuzz)\S*$")
names = set()
with open(path, "r", encoding="utf-8") as fh:
    for raw in fh:
        ev = json.loads(raw)
        if ev.get("Package") != target_pkg or ev.get("Action") != "output":
            continue
        line = ev.get("Output", "").strip()
        if pat.match(line):
            names.add(line)
for name in sorted(names, key=lambda s: s.encode("utf-8")):
    sys.stdout.write(name + "\n")
PY
    )
    [[ -n $expected ]] || { fail "parity check found zero tests via go test -list for $rel_pkg"; return; }

    actual_raw=""
    for ((i = 1; i <= total_shards; i++)); do
        actual_raw+=$("$script" --list --weights "$weights_file" "$rel_pkg" "$i/$total_shards")$'\n'
    done
    actual_raw=$(printf '%s' "$actual_raw" | sed '/^$/d')
    actual_sorted=$(printf '%s\n' "$actual_raw" | LC_ALL=C sort -u)
    raw_count=$(printf '%s\n' "$actual_raw" | wc -l | tr -d ' ')
    unique_count=$(printf '%s\n' "$actual_sorted" | wc -l | tr -d ' ')
    if [[ $raw_count != "$unique_count" ]]; then
        fail "parity check for $rel_pkg emitted duplicate tests across $total_shards shards ($raw_count total vs $unique_count unique)"
        return
    fi
    if printf '%s\n' "$actual_sorted" | grep -q '^TestInterop'; then
        fail "parity check for $rel_pkg unexpectedly included interop-tagged tests"
    fi
    if [[ $actual_sorted != "$expected" ]]; then
        local diff_out
        diff_out=$(diff -u <(printf '%s\n' "$expected") <(printf '%s\n' "$actual_sorted") || true)
        fail "parity mismatch between go test -list and static discovery for $rel_pkg:\n$diff_out"
    fi
}

parity_check "./internal/app/" "github.com/tumbleweedlabs/outpost/internal/app" 4 "$root/scripts/ci-weights/go-app.tsv"
parity_check "./internal/drive/" "github.com/tumbleweedlabs/outpost/internal/drive" 2 "$root/scripts/ci-weights/go-drive.tsv"

if ((failures)); then
    printf '%d check(s) failed\n' "$failures" >&2
    exit 1
fi
echo "go-test-shard: all checks passed"
