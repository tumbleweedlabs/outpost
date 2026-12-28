#!/usr/bin/env bash
# Checks scripts/e2e-shard against a throwaway web/e2e tree and stand-in npm:
# dynamic spec discovery, duration-weighted bin-packing, round-robin fallback,
# zero drops/duplicates, bad-input rejection, and exact Playwright invocation.
# Run with `make test-e2e-shard`.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/e2e-shard"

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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/e2e-shard-test.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
failures=0

fail() {
    printf 'FAIL: %s\n' "$*" >&2
    failures=$((failures + 1))
}

lint

# Build a throwaway web/e2e directory with top-level specs, nested specs,
# and non-spec helper files that must never be selected.
mkdir -p "$scratch/web/e2e/nested"
for f in \
    alpha.e2e.ts \
    bravo.e2e.ts \
    charlie.e2e.ts \
    delta.e2e.ts \
    echo.e2e.ts \
    foxtrot.e2e.ts \
    nested/golf.e2e.ts \
    instance.ts \
    global-setup.ts; do
    printf '// fixture %s\n' "$f" >"$scratch/web/e2e/$f"
done

want=$(printf '%s\n' \
    e2e/alpha.e2e.ts \
    e2e/bravo.e2e.ts \
    e2e/charlie.e2e.ts \
    e2e/delta.e2e.ts \
    e2e/echo.e2e.ts \
    e2e/foxtrot.e2e.ts \
    e2e/nested/golf.e2e.ts)

# 1. Unweighted (--weights omitted): deterministic round-robin covers every spec
#    exactly once with zero drops or duplicates and ignores non-.e2e.ts files.
rr_all=""
for i in 1 2 3; do
    rr_all+=$("$script" --list --web-dir "$scratch/web" "$i/3")$'\n'
done
rr_sorted=$(printf '%s' "$rr_all" | sed '/^$/d' | LC_ALL=C sort)
rr_count=$(printf '%s' "$rr_all" | sed '/^$/d' | wc -l | tr -d ' ')
[[ $rr_sorted == "$want" ]] || fail "unweighted 3 slices listed: $(echo "$rr_sorted" | tr '\n' ' ')"
[[ $rr_count == "7" ]] || fail "unweighted 3 slices emitted $rr_count entries, expected 7"

# 2. Weighted (--weights): longest-first bin-packing balances hotspots and covers
#    every spec exactly once.
# Weights: alpha=100, bravo=10, charlie=90, delta=80, echo=70, foxtrot=20, nested/golf=60
# Across 3 shards:
#   alpha(100)->1, charlie(90)->2, delta(80)->3, echo(70)->3[150], nested/golf(60)->2[150],
#   foxtrot(20)->1[120], bravo(10)->1[130]
#   shard 1: alpha, bravo, foxtrot (130)
#   shard 2: charlie, nested/golf (150)
#   shard 3: delta, echo (150)
cat >"$scratch/weights.tsv" <<'TSV'
# Spec worker-seconds
e2e/alpha.e2e.ts	100
e2e/bravo.e2e.ts	10
e2e/charlie.e2e.ts	90
e2e/delta.e2e.ts	80
e2e/echo.e2e.ts	70
e2e/foxtrot.e2e.ts	20
e2e/nested/golf.e2e.ts	60
TSV

w_all=""
for i in 1 2 3; do
    w_all+=$("$script" --list --web-dir "$scratch/web" --weights "$scratch/weights.tsv" "$i/3")$'\n'
done
w_sorted=$(printf '%s' "$w_all" | sed '/^$/d' | LC_ALL=C sort)
w_count=$(printf '%s' "$w_all" | sed '/^$/d' | wc -l | tr -d ' ')
[[ $w_sorted == "$want" ]] || fail "weighted 3 slices missed or duplicated specs: $(echo "$w_sorted" | tr '\n' ' ')"
[[ $w_count == "7" ]] || fail "weighted 3 slices emitted $w_count entries, expected 7"

s1=$("$script" --list --web-dir "$scratch/web" --weights "$scratch/weights.tsv" 1/3 | LC_ALL=C sort)
s2=$("$script" --list --web-dir "$scratch/web" --weights "$scratch/weights.tsv" 2/3 | LC_ALL=C sort)
s3=$("$script" --list --web-dir "$scratch/web" --weights "$scratch/weights.tsv" 3/3 | LC_ALL=C sort)
want_s1=$(printf '%s\n' e2e/alpha.e2e.ts e2e/bravo.e2e.ts e2e/foxtrot.e2e.ts)
want_s2=$(printf '%s\n' e2e/charlie.e2e.ts e2e/nested/golf.e2e.ts)
want_s3=$(printf '%s\n' e2e/delta.e2e.ts e2e/echo.e2e.ts)
[[ $s1 == "$want_s1" ]] || fail "weighted shard 1/3 got '$(echo "$s1" | tr '\n' ' ')', want '$(echo "$want_s1" | tr '\n' ' ')'"
[[ $s2 == "$want_s2" ]] || fail "weighted shard 2/3 got '$(echo "$s2" | tr '\n' ' ')', want '$(echo "$want_s2" | tr '\n' ' ')'"
[[ $s3 == "$want_s3" ]] || fail "weighted shard 3/3 got '$(echo "$s3" | tr '\n' ' ')', want '$(echo "$want_s3" | tr '\n' ' ')'"

# Weighted shard emits specs in deterministic descending-weight display order.
s1_ordered=$("$script" --list --web-dir "$scratch/web" --weights "$scratch/weights.tsv" 1/3)
want_s1_ordered=$(printf '%s\n' e2e/alpha.e2e.ts e2e/foxtrot.e2e.ts e2e/bravo.e2e.ts)
[[ $s1_ordered == "$want_s1_ordered" ]] || fail "weighted shard 1/3 order got '$(echo "$s1_ordered" | tr '\n' ' ')', want '$(echo "$want_s1_ordered" | tr '\n' ' ')'"

# Equal weights (median=10.0) assign measured and unmeasured specs the same
# weight and tie-break deterministically in alphabetical order.
cat >"$scratch/equal.tsv" <<'TSV'
e2e/alpha.e2e.ts	10
e2e/bravo.e2e.ts	10
e2e/charlie.e2e.ts	10
e2e/delta.e2e.ts	10
TSV
eq1=$("$script" --list --web-dir "$scratch/web" --weights "$scratch/equal.tsv" 1/2)
eq2=$("$script" --list --web-dir "$scratch/web" --weights "$scratch/equal.tsv" 2/2)
eq_all=$(printf '%s\n%s\n' "$eq1" "$eq2" | sed '/^$/d' | LC_ALL=C sort)
[[ $eq_all == "$want" ]] || fail "equal weights 2 slices missed or duplicated specs"
want_eq1=$(printf '%s\n' e2e/alpha.e2e.ts e2e/charlie.e2e.ts e2e/echo.e2e.ts e2e/nested/golf.e2e.ts)
want_eq2=$(printf '%s\n' e2e/bravo.e2e.ts e2e/delta.e2e.ts e2e/foxtrot.e2e.ts)
[[ $eq1 == "$want_eq1" ]] || fail "equal weights shard 1/2 got '$(echo "$eq1" | tr '\n' ' ')', want '$(echo "$want_eq1" | tr '\n' ' ')'"
[[ $eq2 == "$want_eq2" ]] || fail "equal weights shard 2/2 got '$(echo "$eq2" | tr '\n' ' ')', want '$(echo "$want_eq2" | tr '\n' ' ')'"

# 3. No-manifest (--weights omitted) and empty weights file both fall back
#    deterministically to exact alphabetical round-robin.
want_rr=(
    ""
    "$(printf '%s\n' e2e/alpha.e2e.ts e2e/delta.e2e.ts e2e/nested/golf.e2e.ts)"
    "$(printf '%s\n' e2e/bravo.e2e.ts e2e/echo.e2e.ts)"
    "$(printf '%s\n' e2e/charlie.e2e.ts e2e/foxtrot.e2e.ts)"
)
printf '# no measurements yet\n\n' >"$scratch/empty.tsv"
for i in 1 2 3; do
    rr_s=$("$script" --list --web-dir "$scratch/web" "$i/3")
    empty_s=$("$script" --list --web-dir "$scratch/web" --weights "$scratch/empty.tsv" "$i/3")
    [[ $empty_s == "$rr_s" ]] || fail "empty weights shard $i/3 diverged from round-robin"
    [[ $rr_s == "${want_rr[$i]}" ]] || fail "no-manifest round-robin shard $i/3 got '$(echo "$rr_s" | tr '\n' ' ')', want '$(echo "${want_rr[$i]}" | tr '\n' ' ')'"
done

# 4. Partial weights + stale entries: dynamically discovered unmeasured specs
#    (including a brand-new spec added later) inherit the manifest median
#    (100.0 from [40, 100, 500]) and tie-break alphabetically with equal-weight
#    measured specs.
cat >"$scratch/partial.tsv" <<'TSV'
e2e/deleted-old.e2e.ts	500
e2e/alpha.e2e.ts	100
e2e/bravo.e2e.ts	40
TSV
printf '// brand new\n' >"$scratch/web/e2e/zulu-new.e2e.ts"
want_with_new=$(printf '%s\n%s\n' "$want" e2e/zulu-new.e2e.ts | LC_ALL=C sort)
p_s1=$("$script" --list --web-dir "$scratch/web" --weights "$scratch/partial.tsv" 1/3)
p_s2=$("$script" --list --web-dir "$scratch/web" --weights "$scratch/partial.tsv" 2/3)
p_s3=$("$script" --list --web-dir "$scratch/web" --weights "$scratch/partial.tsv" 3/3)
p_all="$p_s1"$'\n'"$p_s2"$'\n'"$p_s3"$'\n'
p_sorted=$(printf '%s' "$p_all" | sed '/^$/d' | LC_ALL=C sort)
p_count=$(printf '%s' "$p_all" | sed '/^$/d' | wc -l | tr -d ' ')
[[ $p_sorted == "$want_with_new" ]] || fail "partial weights missed or duplicated specs"
[[ $p_count == "8" ]] || fail "partial weights emitted $p_count entries, expected 8"
# Expected LPT with median=100.0 across 3 shards:
#   100s alphabetically: alpha->1, charlie->2, delta->3, echo->1, foxtrot->2, nested/golf->3, zulu-new->1
#   40: bravo->2 (tie at load 200 between 2 and 3, lower shard index wins)
want_p_s1=$(printf '%s\n' e2e/alpha.e2e.ts e2e/echo.e2e.ts e2e/zulu-new.e2e.ts)
want_p_s2=$(printf '%s\n' e2e/charlie.e2e.ts e2e/foxtrot.e2e.ts e2e/bravo.e2e.ts)
want_p_s3=$(printf '%s\n' e2e/delta.e2e.ts e2e/nested/golf.e2e.ts)
[[ $p_s1 == "$want_p_s1" ]] || fail "partial weights shard 1/3 got '$(echo "$p_s1" | tr '\n' ' ')', want '$(echo "$want_p_s1" | tr '\n' ' ')'"
[[ $p_s2 == "$want_p_s2" ]] || fail "partial weights shard 2/3 got '$(echo "$p_s2" | tr '\n' ' ')', want '$(echo "$want_p_s2" | tr '\n' ' ')'"
[[ $p_s3 == "$want_p_s3" ]] || fail "partial weights shard 3/3 got '$(echo "$p_s3" | tr '\n' ' ')', want '$(echo "$want_p_s3" | tr '\n' ' ')'"
rm -f "$scratch/web/e2e/zulu-new.e2e.ts"

# Even-count manifest median balances unmeasured specs against heavy measured
# specs instead of dealing them round-robin:
# manifest [10, 40, 60, 100] -> median 50.0.
# LPT for alpha(100), bravo(50), charlie(50), delta(10) across 2 shards:
#   alpha(100)->1, bravo(50)->2, charlie(50)->2, delta(10)->1
cat >"$scratch/median-even.tsv" <<'TSV'
e2e/alpha.e2e.ts	100
e2e/stale1.e2e.ts	60
e2e/stale2.e2e.ts	40
e2e/delta.e2e.ts	10
TSV
me1=$("$script" --list --web-dir "$scratch/web" --weights "$scratch/median-even.tsv" --only-specs "e2e/alpha.e2e.ts,e2e/bravo.e2e.ts,e2e/charlie.e2e.ts,e2e/delta.e2e.ts" 1/2)
me2=$("$script" --list --web-dir "$scratch/web" --weights "$scratch/median-even.tsv" --only-specs "e2e/alpha.e2e.ts,e2e/bravo.e2e.ts,e2e/charlie.e2e.ts,e2e/delta.e2e.ts" 2/2)
want_me1=$(printf '%s\n' e2e/alpha.e2e.ts e2e/delta.e2e.ts)
want_me2=$(printf '%s\n' e2e/bravo.e2e.ts e2e/charlie.e2e.ts)
[[ $me1 == "$want_me1" ]] || fail "even-median shard 1/2 got '$(echo "$me1" | tr '\n' ' ')', want '$(echo "$want_me1" | tr '\n' ' ')'"
[[ $me2 == "$want_me2" ]] || fail "even-median shard 2/2 got '$(echo "$me2" | tr '\n' ' ')', want '$(echo "$want_me2" | tr '\n' ' ')'"

# 5. Execution invokes `npm --prefix <web-dir> run test:e2e -- <flags...> <specs...>`
#    and propagates Playwright's exit status.
mkdir -p "$scratch/bin"
cat >"$scratch/bin/npm" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$@" >"$FAKE_NPM_LOG"
exit "${FAKE_NPM_EXIT:-0}"
EOF
chmod +x "$scratch/bin/npm"

PATH="$scratch/bin:$PATH" FAKE_NPM_LOG="$scratch/npm.log" \
    "$script" --web-dir "$scratch/web" --weights="$scratch/weights.tsv" 2/3 -- --retries=0 --repeat-each=2 2>/dev/null
got_npm=$(cat "$scratch/npm.log")
want_npm=$(printf '%s\n' \
    --prefix "$scratch/web" run test:e2e -- --retries=0 --repeat-each=2 \
    '(?:^|/)e2e/charlie\.e2e\.ts$' '(?:^|/)e2e/nested/golf\.e2e\.ts$')
[[ $got_npm == "$want_npm" ]] || fail "npm args mismatch: got [$(echo "$got_npm" | tr '\n' ' ')], want [$(echo "$want_npm" | tr '\n' ' ')]"

# Anchored/escaped filters prevent nested directory suffix collisions (e.g.
# e2e/x.e2e.ts vs e2e/foo-e2e/x.e2e.ts) and metacharacter spec names are rejected.
mkdir -p "$scratch/collide/e2e/foo-e2e"
printf '// top\n' >"$scratch/collide/e2e/x.e2e.ts"
printf '// nested\n' >"$scratch/collide/e2e/foo-e2e/x.e2e.ts"
PATH="$scratch/bin:$PATH" FAKE_NPM_LOG="$scratch/collide-1.log" \
    "$script" --web-dir "$scratch/collide" 1/2 2>/dev/null
PATH="$scratch/bin:$PATH" FAKE_NPM_LOG="$scratch/collide-2.log" \
    "$script" --web-dir "$scratch/collide" 2/2 2>/dev/null
f1=$(tail -n 1 "$scratch/collide-1.log")
f2=$(tail -n 1 "$scratch/collide-2.log")
python3 -I - "$f1" "$f2" <<'PY' || fail "anchored regex collision check failed: f1=$f1 f2=$f2"
import re, sys

r1 = re.compile(sys.argv[1], re.IGNORECASE)
r2 = re.compile(sys.argv[2], re.IGNORECASE)
p_nested = "/repo/web/e2e/foo-e2e/x.e2e.ts"
p_top = "/repo/web/e2e/x.e2e.ts"
p_fake_dot = "/repo/web/e2e/xXe2eXts"

assert r1.search(p_nested) and not r1.search(p_top), f"{sys.argv[1]} mis-matched"
assert r2.search(p_top) and not r2.search(p_nested) and not r2.search(p_fake_dot), f"{sys.argv[2]} mis-matched"
PY

mkdir -p "$scratch/badname/e2e"
printf '// bad\n' >"$scratch/badname/e2e/spec[1].e2e.ts"
if "$script" --list --web-dir "$scratch/badname" 1/1 >/dev/null 2>&1; then
    fail "accepted spec filename containing regex metacharacters"
fi

status=0
PATH="$scratch/bin:$PATH" FAKE_NPM_LOG="$scratch/npm.log" FAKE_NPM_EXIT=7 \
    "$script" --web-dir "$scratch/web" --weights "$scratch/weights.tsv" 1/3 >/dev/null 2>&1 || status=$?
[[ $status == "7" ]] || fail "expected exit status 7 from failing npm, got $status"

# 6. --only-specs restricts sharding to the requested subset while preserving
#    LPT weighting, partition completeness, and strict validation.
only_all=""
for i in 1 2; do
    only_all+=$("$script" --list --web-dir "$scratch/web" --weights "$scratch/weights.tsv" --only-specs "e2e/alpha.e2e.ts,e2e/charlie.e2e.ts,e2e/bravo.e2e.ts" "$i/2")$'\n'
done
only_sorted=$(printf '%s' "$only_all" | sed '/^$/d' | LC_ALL=C sort)
want_only=$(printf '%s\n' e2e/alpha.e2e.ts e2e/bravo.e2e.ts e2e/charlie.e2e.ts)
[[ $only_sorted == "$want_only" ]] || fail "--only-specs 2 slices got '$(echo "$only_sorted" | tr '\n' ' ')', want '$(echo "$want_only" | tr '\n' ' ')'"
only_s1=$("$script" --list --web-dir "$scratch/web" --weights "$scratch/weights.tsv" --only-specs="e2e/alpha.e2e.ts,e2e/charlie.e2e.ts,e2e/bravo.e2e.ts" 1/2 | LC_ALL=C sort)
only_s2=$("$script" --list --web-dir "$scratch/web" --weights "$scratch/weights.tsv" --only-specs="e2e/alpha.e2e.ts,e2e/charlie.e2e.ts,e2e/bravo.e2e.ts" 2/2 | LC_ALL=C sort)
# LPT for alpha(100), charlie(90), bravo(10) across 2 shards: shard 1 = [alpha], shard 2 = [bravo, charlie].
[[ $only_s1 == "e2e/alpha.e2e.ts" ]] || fail "--only-specs shard 1/2 got '$only_s1', want 'e2e/alpha.e2e.ts'"
[[ $only_s2 == "$(printf '%s\n' e2e/bravo.e2e.ts e2e/charlie.e2e.ts)" ]] || fail "--only-specs shard 2/2 got '$(echo "$only_s2" | tr '\n' ' ')'"

if "$script" --list --web-dir "$scratch/web" --only-specs "e2e/does-not-exist.e2e.ts" 1/1 >/dev/null 2>&1; then
    fail "accepted nonexistent spec in --only-specs"
fi
if "$script" --list --web-dir "$scratch/web" --only-specs "e2e/alpha[1].e2e.ts" 1/1 >/dev/null 2>&1; then
    fail "accepted unsafe characters in --only-specs"
fi

# 7. Bad inputs are rejected loudly.
for bad in "0/3" "4/3" "abc" "8/8"; do
    if "$script" --list --web-dir "$scratch/web" "$bad" >/dev/null 2>&1; then
        fail "accepted invalid shard '$bad'"
    fi
done
if "$script" --list --web-dir "$scratch/missing-web" 1/2 >/dev/null 2>&1; then
    fail "accepted missing --web-dir"
fi
if "$script" --list --web-dir "$scratch/web" --weights "$scratch/missing.tsv" 1/2 >/dev/null 2>&1; then
    fail "accepted missing --weights file"
fi
for bad_case in \
    $'e2e/alpha.e2e.ts\tnope' \
    $'e2e/alpha.e2e.ts\t-2' \
    $'e2e/alpha.e2e.ts\tNaN' \
    $'e2e/alpha.e2e.ts\tinf' \
    $'e2e/alpha.e2e.ts' \
    $'e2e/alpha.e2e.ts\t10\textra' \
    $'e2e/alpha.e2e.ts\t10\ne2e/alpha.e2e.ts\t20'; do
    printf '%s\n' "$bad_case" >"$scratch/bad.tsv"
    if "$script" --list --web-dir "$scratch/web" --weights "$scratch/bad.tsv" 1/2 >/dev/null 2>&1; then
        fail "accepted invalid weights content: $(printf '%s' "$bad_case" | tr '\n' ';')"
    fi
done

if ((failures)); then
    printf '%d check(s) failed\n' "$failures" >&2
    exit 1
fi

# 7. Real repository weights file parses cleanly and covers every repo spec
#    across 10 shards with zero drops or duplicates.
repo_weights="$root/scripts/ci-weights/e2e.tsv"
if [[ -f $repo_weights && -d $root/web/e2e ]]; then
    repo_want=$(find "$root/web/e2e" -name '*.e2e.ts' -type f | sed "s|^$root/web/||" | LC_ALL=C sort)
    repo_want_count=$(printf '%s\n' "$repo_want" | grep -c . || true)
    repo_all=""
    for i in 1 2 3 4 5 6 7 8 9 10; do
        repo_all+=$("$script" --list --web-dir "$root/web" --weights "$repo_weights" "$i/10")$'\n'
    done
    repo_sorted=$(printf '%s' "$repo_all" | sed '/^$/d' | LC_ALL=C sort)
    repo_count=$(printf '%s' "$repo_all" | sed '/^$/d' | wc -l | tr -d ' ')
    [[ $repo_sorted == "$repo_want" ]] || fail "real repo 10-shard split missed or duplicated specs"
    [[ $repo_count == "$repo_want_count" ]] || fail "real repo 10-shard split emitted $repo_count entries, expected $repo_want_count"
fi

if ((failures)); then
    printf '%d check(s) failed\n' "$failures" >&2
    exit 1
fi
echo "e2e-shard: all checks passed"
