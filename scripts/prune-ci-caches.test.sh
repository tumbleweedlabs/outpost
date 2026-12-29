#!/usr/bin/env bash
# Black-box tests for scripts/prune-ci-caches: verifies single-family retention
# on refs/heads/main, retired prefix cleanup, active-access grace window,
# preservation of shared node-cache-* prefixes, closed-PR cache deletion, and
# graceful handling of concurrent 404 deletions.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/prune-ci-caches"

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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/prune-ci-caches-test.XXXXXX")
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

assert_not_contains() {
    [[ $1 != *"$2"* ]] || fail "expected output not to contain '$2'; got: $1"
}

make_fake_gh() {
    local bin=$1
    mkdir -p "$bin"
    cat >"$bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
# Record every gh invocation for test assertions.
printf '%s\n' "$*" >>"${FAKE_GH_LOG}"

method="GET"
endpoint=""
for arg in "$@"; do
    case "$arg" in
        -X) next_method=1 ;;
        DELETE|POST|PATCH|GET)
            if [[ ${next_method:-0} == 1 ]]; then
                method="$arg"
                next_method=0
            fi
            ;;
        repos/*)
            endpoint="$arg"
            ;;
    esac
done

if [[ $method == "GET" && $endpoint == repos/*/actions/caches* ]]; then
    cat "${FAKE_CACHES_JSON}"
    exit 0
fi

if [[ $method == "GET" && $endpoint =~ ^repos/.*/pulls/([0-9]+)$ ]]; then
    pr_num="${BASH_REMATCH[1]}"
    state=$(python3 -I - "$FAKE_PRS_JSON" "$pr_num" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
print(data.get(sys.argv[2], "MISSING"))
PY
)
    if [[ $state == "MISSING" ]]; then
        echo "gh: Not Found (HTTP 404)" >&2
        exit 1
    fi
    printf '{"number":%s,"state":"%s"}\n' "$pr_num" "$state"
    exit 0
fi

if [[ $method == "DELETE" && $endpoint =~ ^repos/.*/actions/caches/([0-9]+)$ ]]; then
    cid="${BASH_REMATCH[1]}"
    printf '%s\n' "$cid" >>"${FAKE_DELETED_IDS}"
    if [[ ,${FAKE_404_IDS:-}, == *",$cid,"* ]]; then
        echo "gh: Not Found (HTTP 404)" >&2
        exit 1
    fi
    exit 0
fi

echo "unexpected gh call: $*" >&2
exit 2
EOF
    chmod +x "$bin/gh"
}

test_prunes_superseded_main_retired_and_closed_pr_caches() {
    local t="$scratch/$current"
    local bin="$t/bin"
    mkdir -p "$t"
    make_fake_gh "$bin"

    cat >"$t/caches.json" <<'EOF'
{
  "total_count": 13,
  "actions_caches": [
    {
      "id": 101,
      "ref": "refs/heads/main",
      "key": "go-vet-build-Linux-hash1-oldest",
      "created_at": "2026-12-29T07:00:00Z",
      "last_accessed_at": "2026-12-29T08:00:00Z",
      "size_in_bytes": 600000000
    },
    {
      "id": 102,
      "ref": "refs/heads/main",
      "key": "go-vet-build-Linux-hash1-middle",
      "created_at": "2026-12-29T11:00:00Z",
      "last_accessed_at": "2026-12-29T18:59:50Z",
      "size_in_bytes": 800000000
    },
    {
      "id": 103,
      "ref": "refs/heads/main",
      "key": "go-vet-build-Linux-hash1-newest",
      "created_at": "2026-12-29T18:30:00Z",
      "last_accessed_at": "2026-12-29T18:55:00Z",
      "size_in_bytes": 380000000
    },
    {
      "id": 201,
      "ref": "refs/heads/main",
      "key": "go-race-build-Linux-hash1-prev",
      "created_at": "2026-12-29T11:00:00Z",
      "last_accessed_at": "2026-12-29T18:59:45Z",
      "size_in_bytes": 280000000
    },
    {
      "id": 202,
      "ref": "refs/heads/main",
      "key": "go-race-build-Linux-hash1-newest",
      "created_at": "2026-12-29T18:35:00Z",
      "last_accessed_at": "2026-12-29T18:50:00Z",
      "size_in_bytes": 250000000
    },
    {
      "id": 301,
      "ref": "refs/heads/main",
      "key": "setup-go-Linux-x64-ubuntu26-go-1.27.5-abc",
      "created_at": "2026-12-21T20:00:00Z",
      "last_accessed_at": "2026-12-29T18:00:00Z",
      "size_in_bytes": 480000000
    },
    {
      "id": 401,
      "ref": "refs/heads/main",
      "key": "node-cache-Linux-x64-npm-webhash",
      "created_at": "2026-12-28T10:00:00Z",
      "last_accessed_at": "2026-12-29T18:00:00Z",
      "size_in_bytes": 140000000
    },
    {
      "id": 402,
      "ref": "refs/heads/main",
      "key": "node-cache-Linux-x64-npm-mobilehash",
      "created_at": "2026-12-29T10:00:00Z",
      "last_accessed_at": "2026-12-29T18:00:00Z",
      "size_in_bytes": 270000000
    },
    {
      "id": 501,
      "ref": "refs/pull/1590/merge",
      "key": "node-cache-Linux-x64-npm-pr1590",
      "created_at": "2026-12-29T11:30:00Z",
      "last_accessed_at": "2026-12-29T11:30:00Z",
      "size_in_bytes": 358000000
    },
    {
      "id": 502,
      "ref": "refs/pull/1590/merge",
      "key": "cocoapods-macOS-pr1590",
      "created_at": "2026-12-29T11:31:00Z",
      "last_accessed_at": "2026-12-29T11:31:00Z",
      "size_in_bytes": 172000000
    },
    {
      "id": 503,
      "ref": "refs/pull/1599/merge",
      "key": "node-cache-Linux-x64-npm-openpr",
      "created_at": "2026-12-29T18:00:00Z",
      "last_accessed_at": "2026-12-29T18:00:00Z",
      "size_in_bytes": 200000000
    },
    {
      "id": 601,
      "ref": "refs/heads/main",
      "key": "npm-web-Linux-oldlock",
      "created_at": "2026-12-28T19:00:00Z",
      "last_accessed_at": "2026-12-29T11:00:00Z",
      "size_in_bytes": 102000000
    },
    {
      "id": 602,
      "ref": "refs/heads/main",
      "key": "npm-web-Linux-newlock",
      "created_at": "2026-12-29T11:20:00Z",
      "last_accessed_at": "2026-12-29T18:55:00Z",
      "size_in_bytes": 135000000
    }
  ]
}
EOF
    cat >"$t/prs.json" <<'EOF'
{
  "1590": "closed",
  "1599": "open"
}
EOF
    : >"$t/gh.log"
    : >"$t/deleted.ids"

    local out
    out=$(PATH="$bin:$PATH" \
        FAKE_GH_LOG="$t/gh.log" \
        FAKE_CACHES_JSON="$t/caches.json" \
        FAKE_PRS_JSON="$t/prs.json" \
        FAKE_DELETED_IDS="$t/deleted.ids" \
        FAKE_404_IDS="601" \
        PRUNE_CI_CACHES_NOW="2026-12-29T19:00:00Z" \
        PRUNE_CI_CACHES_RETRY_DELAY="0" \
        "$script" --repo tumbleweedlabs/outpost --prune-closed-prs --summary-file "$t/summary.md")

    local deleted
    deleted=$(sort -n "$t/deleted.ids" | tr '\n' ',')

    # Expected deletions:
    # - 101: oldest go-vet-build-Linux- (idle 11h) is deleted; 102 is deferred
    #   because it was accessed 10s ago (< 60s min-idle grace window).
    # - 201 is NOT deleted because it was accessed 15s ago (< 60s min-idle grace window).
    # - 301: retired setup-go-Linux- prefix deleted even with count=1.
    # - 401 & 402: shared node-cache-Linux- prefix NEVER touched on main.
    # - 501 & 502: closed PR #1590 caches deleted (and PR #1590 queried only once).
    # - 503: open PR #1599 cache kept.
    # - 601: superseded npm-web-Linux- deleted (404 treated gracefully as already gone).
    [[ $deleted == "101,301,501,502,601," ]] || fail "unexpected deleted IDs: $deleted"
    assert_contains "$out" "skipped active id=102"
    assert_contains "$out" "skipped active id=201"

    local pr1590_queries
    pr1590_queries=$(grep -c 'repos/tumbleweedlabs/outpost/pulls/1590' "$t/gh.log" || true)
    ((pr1590_queries == 1)) || fail "expected PR #1590 state to be queried once, got $pr1590_queries"

    assert_contains "$out" "prune-ci-caches:"
    assert_contains "$(cat "$t/summary.md")" "CI Cache Prune Summary"
}

test_dry_run_makes_no_deletions() {
    local t="$scratch/$current"
    local bin="$t/bin"
    mkdir -p "$t"
    make_fake_gh "$bin"

    cat >"$t/caches.json" <<'EOF'
{
  "total_count": 2,
  "actions_caches": [
    {
      "id": 10,
      "ref": "refs/heads/main",
      "key": "go-webui-build-Linux-old",
      "created_at": "2026-12-28T10:00:00Z",
      "last_accessed_at": "2026-12-28T11:00:00Z",
      "size_in_bytes": 160000000
    },
    {
      "id": 11,
      "ref": "refs/heads/main",
      "key": "go-webui-build-Linux-new",
      "created_at": "2026-12-29T10:00:00Z",
      "last_accessed_at": "2026-12-29T11:00:00Z",
      "size_in_bytes": 170000000
    }
  ]
}
EOF
    echo '{}' >"$t/prs.json"
    : >"$t/gh.log"
    : >"$t/deleted.ids"

    local out
    out=$(PATH="$bin:$PATH" \
        FAKE_GH_LOG="$t/gh.log" \
        FAKE_CACHES_JSON="$t/caches.json" \
        FAKE_PRS_JSON="$t/prs.json" \
        FAKE_DELETED_IDS="$t/deleted.ids" \
        PRUNE_CI_CACHES_NOW="2026-12-29T19:00:00Z" \
        "$script" --repo tumbleweedlabs/outpost --dry-run)

    [[ ! -s "$t/deleted.ids" ]] || fail "dry-run must not delete any caches"
    assert_contains "$out" "[dry-run]"
    assert_contains "$out" "go-webui-build-Linux-old"
}

test_paginated_json_and_non_404_delete_error_propagate() {
    local t="$scratch/$current"
    local bin="$t/bin"
    mkdir -p "$t"
    make_fake_gh "$bin"

    # Two concatenated JSON pages (as returned by `gh api --paginate`) where
    # page 1 has the older entry, page 2 has the newer entry, AND a single-entry
    # family (id=900) appears duplicated across both pages due to pagination drift.
    # The duplicate id=900 must be deduplicated BEFORE retention sorting so it is
    # never mistaken for a superseded second copy and deleted.
    cat >"$t/caches.json" <<'EOF'
{"total_count":3,"actions_caches":[{"id":801,"ref":"refs/heads/main","key":"go-webui-build-Linux-page1-old","created_at":"2026-12-28T10:00:00Z","last_accessed_at":"2026-12-28T11:00:00Z","size_in_bytes":160000000},{"id":900,"ref":"refs/heads/main","key":"go-mod-Linux-only-copy","created_at":"2026-12-28T12:00:00Z","last_accessed_at":"2026-12-28T12:00:00Z","size_in_bytes":300000000}]}
{"total_count":3,"actions_caches":[{"id":802,"ref":"refs/heads/main","key":"go-webui-build-Linux-page2-new","created_at":"2026-12-29T10:00:00Z","last_accessed_at":"2026-12-29T11:00:00Z","size_in_bytes":170000000},{"id":900,"ref":"refs/heads/main","key":"go-mod-Linux-only-copy","created_at":"2026-12-28T12:00:00Z","last_accessed_at":"2026-12-29T12:00:00Z","size_in_bytes":300000000}]}
EOF
    echo '{}' >"$t/prs.json"
    : >"$t/gh.log"
    : >"$t/deleted.ids"

    PATH="$bin:$PATH" \
        FAKE_GH_LOG="$t/gh.log" \
        FAKE_CACHES_JSON="$t/caches.json" \
        FAKE_PRS_JSON="$t/prs.json" \
        FAKE_DELETED_IDS="$t/deleted.ids" \
        PRUNE_CI_CACHES_NOW="2026-12-29T19:00:00Z" \
        PRUNE_CI_CACHES_RETRY_DELAY="0" \
        "$script" --repo tumbleweedlabs/outpost >/dev/null

    local deleted
    deleted=$(tr '\n' ',' <"$t/deleted.ids")
    [[ $deleted == "801," ]] || fail "expected paginated prune to delete older page-1 entry 801 only (keeping deduplicated 900), got: $deleted"

    # Transient 500 followed by 200 succeeds on retry; persistent 403 exits non-zero.
    local attempts="$t/retry.count"
    echo 0 >"$attempts"
    cat >"$bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ $* == *"-X DELETE"* ]]; then
    n=$(cat "${FAKE_ATTEMPTS_FILE}")
    n=$((n + 1))
    echo "$n" >"${FAKE_ATTEMPTS_FILE}"
    if ((n == 1)); then
        echo "gh: Internal Server Error (HTTP 500)" >&2
        exit 1
    fi
    exit 0
fi
cat "${FAKE_CACHES_JSON}"
EOF
    chmod +x "$bin/gh"
    PATH="$bin:$PATH" FAKE_CACHES_JSON="$t/caches.json" FAKE_ATTEMPTS_FILE="$attempts" \
        PRUNE_CI_CACHES_NOW="2026-12-29T19:00:00Z" PRUNE_CI_CACHES_RETRY_DELAY="0" \
        "$script" --repo tumbleweedlabs/outpost >/dev/null
    [[ $(cat "$attempts") == "2" ]] || fail "expected transient HTTP 500 to succeed on attempt 2, got $(cat "$attempts")"

    # Non-404 API failure (e.g. HTTP 403) must exit non-zero after exhausting retries.
    cat >"$bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ $* == *"-X DELETE"* ]]; then
    echo "gh: Forbidden (HTTP 403)" >&2
    exit 1
fi
cat "${FAKE_CACHES_JSON}"
EOF
    chmod +x "$bin/gh"
    if PATH="$bin:$PATH" FAKE_CACHES_JSON="$t/caches.json" \
        PRUNE_CI_CACHES_NOW="2026-12-29T19:00:00Z" PRUNE_CI_CACHES_RETRY_DELAY="0" \
        "$script" --repo tumbleweedlabs/outpost >/dev/null 2>&1; then
        fail "expected HTTP 403 delete failure to exit non-zero"
    fi
}

run test_prunes_superseded_main_retired_and_closed_pr_caches
run test_dry_run_makes_no_deletions
run test_paginated_json_and_non_404_delete_error_propagate
lint

if ((failures > 0)); then
    printf '%d test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "prune-ci-caches tests passed"
