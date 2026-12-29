#!/usr/bin/env bash
# Exercises scripts/test-mobile-compat.sh (ADR-0037 two-edge compatibility CI)
# against throwaway git repositories and stand-in go/npm binaries, plus verifies
# workflow tag guards in .github/workflows/publish-release.yml,
# .github/workflows/mobile-release.yml, and .github/workflows/release.yml.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/test-mobile-compat.sh"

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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/test-mobile-compat-test.XXXXXX")
scratch=$(cd -- "$scratch" && pwd -P)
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

assert_contains() {
    [[ $1 == *"$2"* ]] || fail "expected output to contain '$2'; got: $1"
}

assert_not_contains() {
    [[ $1 != *"$2"* ]] || fail "expected output not to contain '$2'; got: $1"
}

# Stand-in `go` and `npm` binaries that log invocations and write tiny markers
# into built binaries so tests prove WHICH git tag/worktree each binary or test
# suite came from without invoking the real toolchain.
make_fake_toolchain() {
    local bin=$1 log=$2
    mkdir -p "$bin"
    cat >"$bin/go" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "go PWD=$PWD $*" >>"$FAKE_LOG"
if [[ ${1:-} == build ]]; then
    out=""
    pkg=""
    tags=""
    shift
    while (($# > 0)); do
        case "$1" in
            -o)
                out=$2
                shift 2
                ;;
            -tags)
                tags=$2
                shift 2
                ;;
            *)
                pkg=$1
                shift
                ;;
        esac
    done
    if [[ -n ${FAKE_GO_FAIL_PKG:-} && $pkg == "$FAKE_GO_FAIL_PKG" ]]; then
        echo "simulated go build failure for $pkg" >&2
        exit 1
    fi
    version="unknown"
    if [[ -f "$PWD/TAG_MARKER" ]]; then
        version=$(cat "$PWD/TAG_MARKER")
    fi
    mkdir -p "$(dirname -- "$out")"
    cat >"$out" <<BIN
#!/usr/bin/env bash
echo "built_from=$version pkg=$pkg${tags:+ tags=$tags}"
BIN
    chmod +x "$out"
    exit 0
fi
exit 0
EOF
    chmod +x "$bin/go"

    cat >"$bin/npm" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
prefix=""
args=("$@")
i=0
while ((i < ${#args[@]})); do
    if [[ ${args[i]} == --prefix ]]; then
        prefix=${args[i + 1]}
        i=$((i + 2))
    else
        i=$((i + 1))
    fi
done
marker="none"
if [[ -n $prefix && -f "$prefix/../TAG_MARKER" ]]; then
    marker=$(cat "$prefix/../TAG_MARKER")
fi
outpost_info="unset"
if [[ -n ${OUTPOST_BIN:-} && -x ${OUTPOST_BIN:-} ]]; then
    outpost_info=$("$OUTPOST_BIN")
fi
fakemail_info="unset"
if [[ -n ${OUTPOST_FAKEMAIL_BIN:-} && -x ${OUTPOST_FAKEMAIL_BIN:-} ]]; then
    fakemail_info=$("$OUTPOST_FAKEMAIL_BIN")
fi
relay_info="unset"
if [[ -n ${OUTPOST_PUSH_RELAY_BIN:-} && -x ${OUTPOST_PUSH_RELAY_BIN:-} ]]; then
    relay_info=$("$OUTPOST_PUSH_RELAY_BIN")
fi
fakepush_info="unset"
if [[ -n ${OUTPOST_FAKEPUSH_BIN:-} && -x ${OUTPOST_FAKEPUSH_BIN:-} ]]; then
    fakepush_info=$("$OUTPOST_FAKEPUSH_BIN")
fi
fakes3_info="unset"
if [[ -n ${OUTPOST_FAKES3_BIN:-} && -x ${OUTPOST_FAKES3_BIN:-} ]]; then
    fakes3_info=$("$OUTPOST_FAKES3_BIN")
fi
printf 'npm args=[%s] suite_marker=%s OUTPOST_BIN=(%s) FAKEMAIL=(%s) RELAY=(%s) FAKEPUSH=(%s) FAKES3=(%s)\n' \
    "$*" "$marker" "$outpost_info" "$fakemail_info" "$relay_info" "$fakepush_info" "$fakes3_info" >>"$FAKE_LOG"

if [[ $* == *" ci"* || $* == *" install"* ]]; then
    mkdir -p "$prefix/node_modules"
    exit 0
fi
if [[ $* == *"run build"* ]]; then
    mkdir -p "$prefix/build"
    exit 0
fi
if [[ -n ${FAKE_NPM_EXIT:-} && $* == *"test:integration"* ]]; then
    echo "simulated integration test failure" >&2
    exit "$FAKE_NPM_EXIT"
fi
exit 0
EOF
    chmod +x "$bin/npm"
    : >"$log"
}

new_repo() {
    local dir=$1
    mkdir -p "$dir/mobile/src/auth" "$dir/cmd/outpost" "$dir/cmd/outpost-fakemail"
    cd "$dir"
    git init -q -b main
    git config user.email test@example.test
    git config user.name Test
    git config commit.gpgsign false
    git config tag.gpgSign false
    cat >"$dir/mobile/src/auth/compatibility.ts" <<'EOF'
export const DEFAULT_MIN_REQUIRED_SERVER_VERSION = '1.0.4';
EOF
    printf '{"name":"outpost-mobile","scripts":{"test:integration":"echo ok"}}\n' >"$dir/mobile/package.json"
    printf '{"name":"outpost-mobile","lockfileVersion":3}\n' >"$dir/mobile/package-lock.json"
    printf 'package main\nfunc main() {}\n' >"$dir/cmd/outpost/main.go"
    printf 'package main\nfunc main() {}\n' >"$dir/cmd/outpost-fakemail/main.go"
}

commit_and_tag() {
    local repo=$1 marker=$2 tag=$3 epoch=$4 annotated=${5:-0}
    printf '%s\n' "$marker" >"$repo/TAG_MARKER"
    git -C "$repo" add -A
    GIT_AUTHOR_DATE="@${epoch} +0000" GIT_COMMITTER_DATE="@${epoch} +0000" \
        git -C "$repo" commit -q -m "release $marker"
    if [[ -n $tag ]]; then
        if ((annotated == 1)); then
            GIT_COMMITTER_DATE="@${epoch} +0000" \
                git -C "$repo" tag -a "$tag" -m "Release $tag"
        else
            git -C "$repo" tag "$tag"
        fi
    fi
}

run() {
    current=$1
    local status
    printf '... %s\n' "$current"
    set +e
    (
        set -e
        unset OUTPOST_BIN OUTPOST_FAKEMAIL_BIN OUTPOST_PUSH_RELAY_BIN OUTPOST_FAKEPUSH_BIN OUTPOST_FAKES3_BIN
        "$current"
    )
    status=$?
    set -e
    if ((status != 0)); then
        printf 'FAIL %s\n' "$current" >&2
        failures=$((failures + 1))
    fi
}

test_app_edge_noop_before_v104_and_ignores_prereleases() {
    local t="$scratch/$current"
    mkdir -p "$t"
    local now=1800000000
    cat >"$t/tags.txt" <<EOF
v0.1.0-alpha $((now - 86400 * 100))
v1.0.0 $((now - 86400 * 60))
v1.0.2 $((now - 86400 * 30))
v1.0.3-beta.4 $((now - 86400 * 10))
v1.0.4-rc.1 $((now - 86400 * 5))
v1.0.4-beta.1 $((now - 86400 * 2))
mobile-v1.0.4 $((now - 86400 * 1))
push-relay-v1.0.4 $((now - 86400 * 1))
EOF
    local out err
    out=$("$script" --edge app --resolve-only --min-server-version v1.0.4 --now "$now" --tags-file "$t/tags.txt" 2>"$t/stderr")
    err=$(cat "$t/stderr")
    assert_eq "$out" "" "app edge stdout should be empty on no-op"
    assert_contains "$err" "no-op"
    assert_contains "$err" "v1.0.4"
}

test_app_edge_selects_oldest_supported_semver_within_12m_window() {
    local t="$scratch/$current"
    mkdir -p "$t"
    local now=1800000000
    # Mix multi-digit patch semver (v1.0.10 vs v1.0.4) and prereleases.
    cat >"$t/tags.txt" <<EOF
v1.0.3 $((now - 86400 * 220))
v1.0.4-rc.1 $((now - 86400 * 190))
v1.0.4 $((now - 86400 * 180))
v1.0.10 $((now - 86400 * 100))
v1.1.0 $((now - 86400 * 10))
v1.2.0-rc.1 $((now - 86400 * 5))
EOF
    local out
    # All eligible tags are <365d old: pick oldest eligible (v1.0.4, proving numeric semver vs v1.0.10).
    out=$("$script" --edge app --resolve-only --min-server-version 1.0.4 --now "$now" --tags-file "$t/tags.txt" 2>/dev/null)
    assert_eq "$out" "v1.0.4" "app edge should pick lowest stable semver >= v1.0.4 when all tags are within 12 months"

    # At now + 200d: v1.0.4 is 380d old (<= cutoff) while v1.0.10 is 300d old (> cutoff).
    # An Admin who last updated 350d ago is still running v1.0.4, so the edge is STILL v1.0.4!
    local later=$((now + 86400 * 200))
    out=$("$script" --edge app --resolve-only --min-server-version v1.0.4 --now "$later" --tags-file "$t/tags.txt" 2>/dev/null)
    assert_eq "$out" "v1.0.4" "app edge must keep v1.0.4 while it was the newest release at the 12-month cutoff"

    # At now + 300d: both v1.0.4 (480d) and v1.0.10 (400d) are <= cutoff, while v1.1.0 is 310d old.
    # The release current at the 365-day cutoff is v1.0.10!
    local later2=$((now + 86400 * 300))
    out=$("$script" --edge app --resolve-only --min-server-version v1.0.4 --now "$later2" --tags-file "$t/tags.txt" 2>/dev/null)
    assert_eq "$out" "v1.0.10" "app edge should advance to v1.0.10 once v1.0.10 was current at the 365-day cutoff"

    # If ALL eligible tags are older than 365 days, pick the newest release at/before cutoff (v1.1.0).
    local much_later=$((now + 86400 * 600))
    out=$("$script" --edge app --resolve-only --min-server-version v1.0.4 --now "$much_later" --tags-file "$t/tags.txt" 2>/dev/null)
    assert_eq "$out" "v1.1.0" "app edge should pick newest eligible tag when all tags predate the 365-day cutoff"
}

test_server_edge_noop_before_mobile_tag_and_ignores_prereleases() {
    local t="$scratch/$current"
    mkdir -p "$t"
    local now=1800000000
    cat >"$t/tags.txt" <<EOF
v1.0.4 $((now - 86400 * 20))
push-relay-v1.0.0 $((now - 86400 * 10))
mobile-v0.0.0-dev.abc1234 $((now - 86400 * 5))
mobile-v1.0.0-rc.1 $((now - 86400 * 3))
mobile-v1.0.0-beta.2 $((now - 86400 * 1))
EOF
    local out err
    out=$("$script" --edge server --resolve-only --now "$now" --tags-file "$t/tags.txt" 2>"$t/stderr")
    err=$(cat "$t/stderr")
    assert_eq "$out" "" "server edge stdout should be empty on no-op"
    assert_contains "$err" "no-op"
    assert_contains "$err" "mobile-v"
}

test_server_edge_selects_oldest_supported_mobile_tag_within_6m_window() {
    local t="$scratch/$current"
    mkdir -p "$t"
    local now=1800000000
    cat >"$t/tags.txt" <<EOF
v1.0.4 $((now - 86400 * 150))
mobile-v1.0.0 $((now - 86400 * 220))
mobile-v1.2.0 $((now - 86400 * 190))
mobile-v1.10.0 $((now - 86400 * 20))
mobile-v1.1.0-rc.1 $((now - 86400 * 185))
EOF
    local out
    # At now (cutoff = now - 180d): mobile-v1.0.0 (220d) and mobile-v1.2.0 (190d) are <= cutoff,
    # while mobile-v1.10.0 is 20d old. Newest stable release at the 180-day cutoff is mobile-v1.2.0!
    out=$("$script" --edge server --resolve-only --now "$now" --tags-file "$t/tags.txt" 2>/dev/null)
    assert_eq "$out" "mobile-v1.2.0" "server edge should pick newest stable release current at the 180-day cutoff (mobile-v1.2.0)"

    # When all mobile-v* tags are older than 180 days, pick the highest semver (mobile-v1.10.0).
    local much_later=$((now + 86400 * 300))
    out=$("$script" --edge server --resolve-only --now "$much_later" --tags-file "$t/tags.txt" 2>/dev/null)
    assert_eq "$out" "mobile-v1.10.0" "server edge should pick newest mobile-v* tag when all predate 6-month cutoff"
}

test_app_edge_executes_against_synthetic_repo_worktree_and_cleans_up() {
    local t="$scratch/$current"
    make_fake_toolchain "$t/bin" "$t/log"
    new_repo "$t/repo"
    local now=1800000000

    # Tag v1.0.4 (annotated) without push-relay/fakepush, then advance main with push-relay/fakepush.
    commit_and_tag "$t/repo" "server-v1.0.4" "v1.0.4" $((now - 86400 * 10)) 1
    mkdir -p "$t/repo/cmd/outpost-push-relay" "$t/repo/cmd/outpost-fakepush" "$t/repo/cmd/outpost-fakes3"
    printf 'package main\nfunc main() {}\n' >"$t/repo/cmd/outpost-push-relay/main.go"
    printf 'package main\nfunc main() {}\n' >"$t/repo/cmd/outpost-fakepush/main.go"
    printf 'package main\nfunc main() {}\n' >"$t/repo/cmd/outpost-fakes3/main.go"
    commit_and_tag "$t/repo" "current-mobile-head" "v1.1.0" $((now - 86400 * 1)) 0

    # Pre-seed an unrelated OUTPOST_BIN to verify --edge app ignores it and builds v1.0.4.
    local out
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" OUTPOST_BIN="/nonexistent/stale" \
        "$script" --edge app --repo-dir "$t/repo" --now "$now" 2>&1)
    assert_contains "$out" "v1.0.4"

    local log
    log=$(cat "$t/log")
    # Current mobile suite runs against server binary built from v1.0.4 worktree,
    # while companion test fixtures are built from current repo HEAD to match the suite.
    assert_contains "$log" "suite_marker=current-mobile-head"
    assert_contains "$log" "OUTPOST_BIN=(built_from=server-v1.0.4 pkg=./cmd/outpost)"
    assert_contains "$log" "FAKEMAIL=(built_from=current-mobile-head pkg=./cmd/outpost-fakemail)"
    assert_contains "$log" "RELAY=(built_from=current-mobile-head pkg=./cmd/outpost-push-relay)"
    assert_contains "$log" "FAKEPUSH=(built_from=current-mobile-head pkg=./cmd/outpost-fakepush)"
    assert_contains "$log" "FAKES3=(built_from=current-mobile-head pkg=./cmd/outpost-fakes3)"

    # Verify temporary git worktree was cleaned up completely.
    local wt_count
    wt_count=$(git -C "$t/repo" worktree list --porcelain | grep -c '^worktree ')
    assert_eq "$wt_count" "1" "temp git worktree must be removed after app-edge run"
}

test_server_edge_executes_against_synthetic_repo_worktree_and_cleans_up() {
    local t="$scratch/$current"
    make_fake_toolchain "$t/bin" "$t/log"
    new_repo "$t/repo"
    local now=1800000000

    # Tag mobile-v1.0.0, then advance server HEAD with new companion binaries.
    commit_and_tag "$t/repo" "mobile-v1.0.0-suite" "mobile-v1.0.0" $((now - 86400 * 20)) 1
    mkdir -p "$t/repo/cmd/outpost-push-relay" "$t/repo/cmd/outpost-fakepush"
    printf 'package main\nfunc main() {}\n' >"$t/repo/cmd/outpost-push-relay/main.go"
    printf 'package main\nfunc main() {}\n' >"$t/repo/cmd/outpost-fakepush/main.go"
    commit_and_tag "$t/repo" "candidate-server-head" "mobile-v1.1.0" $((now - 86400 * 2)) 0

    # Provide an explicit candidate server binary (as release.yml does).
    cat >"$t/candidate-outpost" <<'EOF'
#!/usr/bin/env bash
echo "candidate-release-binary"
EOF
    chmod +x "$t/candidate-outpost"

    local out
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$script" --edge server --repo-dir "$t/repo" --outpost-bin "$t/candidate-outpost" --now "$now" 2>&1)
    assert_contains "$out" "mobile-v1.0.0"

    local log
    log=$(cat "$t/log")
    # Oldest supported mobile tag's suite runs against the candidate server binary;
    # fixtures present at mobile-v1.0.0 come from that tag, missing ones fall back to candidate HEAD.
    assert_contains "$log" "suite_marker=mobile-v1.0.0-suite"
    assert_contains "$log" "OUTPOST_BIN=(candidate-release-binary)"
    assert_contains "$log" "FAKEMAIL=(built_from=mobile-v1.0.0-suite pkg=./cmd/outpost-fakemail)"
    assert_contains "$log" "RELAY=(built_from=candidate-server-head pkg=./cmd/outpost-push-relay)"
    assert_contains "$log" "FAKEPUSH=(built_from=candidate-server-head pkg=./cmd/outpost-fakepush)"

    local wt_count
    wt_count=$(git -C "$t/repo" worktree list --porcelain | grep -c '^worktree ')
    assert_eq "$wt_count" "1" "temp git worktree must be removed after server-edge run"
}

test_server_edge_executes_when_all_mobile_tags_predate_window() {
    local t="$scratch/$current"
    make_fake_toolchain "$t/bin" "$t/log"
    new_repo "$t/repo"
    local now=1800000000

    # Single mobile-v1.0.0 tag 300 days old (>180d window) must still check out
    # and run cleanly without stdout log contamination in target_tag.
    commit_and_tag "$t/repo" "old-mobile-v1.0.0" "mobile-v1.0.0" $((now - 86400 * 300)) 1
    commit_and_tag "$t/repo" "candidate-server" "" $((now - 86400 * 1)) 0

    local out
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$script" --edge server --repo-dir "$t/repo" --now "$now" 2>&1)
    assert_contains "$out" "mobile-v1.0.0"

    local log
    log=$(cat "$t/log")
    assert_contains "$log" "suite_marker=old-mobile-v1.0.0"
    assert_contains "$log" "OUTPOST_BIN=(built_from=candidate-server pkg=./cmd/outpost)"

    local wt_count
    wt_count=$(git -C "$t/repo" worktree list --porcelain | grep -c '^worktree ')
    assert_eq "$wt_count" "1" "temp git worktree must be removed after pre-window fallback run"
}

test_cleans_up_worktree_even_when_integration_tests_fail() {
    local t="$scratch/$current"
    make_fake_toolchain "$t/bin" "$t/log"
    new_repo "$t/repo"
    local now=1800000000

    commit_and_tag "$t/repo" "server-v1.0.4" "v1.0.4" $((now - 86400 * 5)) 0
    local out status=0
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" FAKE_NPM_EXIT=1 \
        "$script" --edge app --repo-dir "$t/repo" --now "$now" 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when integration tests fail; got: $out"
    assert_contains "$out" "simulated integration test failure"

    local wt_count
    wt_count=$(git -C "$t/repo" worktree list --porcelain | grep -c '^worktree ')
    assert_eq "$wt_count" "1" "temp git worktree must be removed even on test failure"
}

test_reads_floor_from_compatibility_ts_and_validates_cli_args() {
    local t="$scratch/$current"
    new_repo "$t/repo"
    local now=1800000000

    # Bump floor in compatibility.ts to 1.2.0 and ensure v1.0.4 / v1.1.0 are skipped!
    cat >"$t/repo/mobile/src/auth/compatibility.ts" <<'EOF'
export const DEFAULT_MIN_REQUIRED_SERVER_VERSION = '1.2.0';
EOF
    commit_and_tag "$t/repo" "v1.0.4" "v1.0.4" $((now - 86400 * 20)) 0
    commit_and_tag "$t/repo" "v1.1.0" "v1.1.0" $((now - 86400 * 10)) 0
    local out
    out=$("$script" --edge app --repo-dir "$t/repo" --resolve-only --now "$now" 2>"$t/stderr")
    assert_eq "$out" "" "should no-op when tags are below compatibility.ts floor 1.2.0"
    assert_contains "$(cat "$t/stderr")" "v1.2.0"

    commit_and_tag "$t/repo" "v1.2.0" "v1.2.0" $((now - 86400 * 1)) 0
    out=$("$script" --edge app --repo-dir "$t/repo" --resolve-only --now "$now" 2>/dev/null)
    assert_eq "$out" "v1.2.0" "should select v1.2.0 once floor tag from compatibility.ts exists"

    local status=0
    "$script" --edge invalid >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "invalid --edge should exit 2"

    status=0
    "$script" --edge app --min-server-version v1.0.4-rc.1 >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "prerelease --min-server-version should exit 2"

    # If compatibility.ts exists but drops/renames DEFAULT_MIN_REQUIRED_SERVER_VERSION, fail loudly.
    printf 'export const RENAMED_FLOOR = "1.2.0";\n' >"$t/repo/mobile/src/auth/compatibility.ts"
    status=0
    out=$("$script" --edge app --repo-dir "$t/repo" --resolve-only --now "$now" 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when compatibility.ts lacks DEFAULT_MIN_REQUIRED_SERVER_VERSION"
    assert_contains "$out" "could not parse DEFAULT_MIN_REQUIRED_SERVER_VERSION"
}

test_server_edge_builds_candidate_from_repo_when_no_bin_given() {
    local t="$scratch/$current"
    make_fake_toolchain "$t/bin" "$t/log"
    new_repo "$t/repo"
    local now=1800000000

    commit_and_tag "$t/repo" "mobile-v1.0.0-suite" "mobile-v1.0.0" $((now - 86400 * 10)) 0
    commit_and_tag "$t/repo" "candidate-server-built" "" $((now - 86400 * 1)) 0

    (
        cd "$t/repo/mobile"
        PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
            "$script" --edge server --now "$now" >/dev/null
    )

    local log
    log=$(cat "$t/log")
    assert_contains "$log" "suite_marker=mobile-v1.0.0-suite"
    assert_contains "$log" "OUTPOST_BIN=(built_from=candidate-server-built pkg=./cmd/outpost)"
    local wt_count
    wt_count=$(git -C "$t/repo" worktree list --porcelain | grep -c '^worktree ')
    assert_eq "$wt_count" "1" "temp git worktree must be removed after subdirectory run"
}

add_fake_maestro_runner() {
    local repo=$1
    mkdir -p "$repo/scripts" "$repo/cmd/outpost-seed" "$repo/web"
    printf 'package main\nfunc main() {}\n' >"$repo/cmd/outpost-seed/main.go"
    printf '{"name":"outpost-web","scripts":{"build":"echo ok"}}\n' >"$repo/web/package.json"
    printf '{"name":"outpost-web","lockfileVersion":3}\n' >"$repo/web/package-lock.json"
    cat >"$repo/scripts/run-mobile-e2e.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
outpost_info="unset"
seed_info="unset"
args=("$@")
i=0
while ((i < ${#args[@]})); do
    case "${args[i]}" in
        --outpost-bin)
            outpost_info=$("${args[i + 1]}")
            i=$((i + 2))
            ;;
        --seed-bin)
            seed_info=$("${args[i + 1]}")
            i=$((i + 2))
            ;;
        *)
            i=$((i + 1))
            ;;
    esac
done
printf 'maestro-runner args=[%s] OUTPOST=(%s) SEED=(%s)\n' "$*" "$outpost_info" "$seed_info" >>"$FAKE_LOG"
if [[ -n ${FAKE_MAESTRO_EXIT:-} ]]; then
    echo "simulated maestro compat-smoke failure" >&2
    exit "$FAKE_MAESTRO_EXIT"
fi
EOF
    chmod +x "$repo/scripts/run-mobile-e2e.sh"
}

test_app_edge_runs_maestro_compat_smoke_alongside_node_suite() {
    local t="$scratch/$current"
    make_fake_toolchain "$t/bin" "$t/log"
    new_repo "$t/repo"
    add_fake_maestro_runner "$t/repo"
    local now=1800000000

    # No tag >= floor yet -> clean no-op even with --maestro-platform ios.
    commit_and_tag "$t/repo" "server-v1.0.3" "v1.0.3" $((now - 86400 * 20)) 0
    local out
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$script" --edge app --maestro-platform ios --repo-dir "$t/repo" --now "$now" 2>&1)
    assert_contains "$out" "no-op"
    assert_eq "$(cat "$t/log")" "" "no-op must not invoke go, npm, or maestro runner"

    # Once v1.0.4 exists, run BOTH Node live-TLS integration AND Maestro compat-smoke.
    commit_and_tag "$t/repo" "server-v1.0.4" "v1.0.4" $((now - 86400 * 10)) 1
    commit_and_tag "$t/repo" "current-mobile-head" "v1.1.0" $((now - 86400 * 1)) 0

    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$script" --edge app --maestro-platform ios --repo-dir "$t/repo" --now "$now" 2>&1)
    assert_contains "$out" "v1.0.4"
    assert_contains "$out" "compat-smoke"

    local log
    log=$(cat "$t/log")
    # Node integration suite ran against floor v1.0.4 server built with -tags webui.
    assert_contains "$log" "test:integration"
    assert_contains "$log" "suite_marker=current-mobile-head"
    assert_contains "$log" "OUTPOST_BIN=(built_from=server-v1.0.4 pkg=./cmd/outpost tags=webui)"
    # Maestro compat-smoke ran against the SAME floor v1.0.4 server + floor seed binary.
    assert_contains "$log" "maestro-runner args=["
    assert_contains "$log" "--platform ios"
    assert_contains "$log" "--include-tags compat-smoke"
    assert_contains "$log" "--test-suite-name mobile-compat-app-ios"
    assert_contains "$log" "OUTPOST=(built_from=server-v1.0.4 pkg=./cmd/outpost tags=webui)"
    assert_contains "$log" "SEED=(built_from=server-v1.0.4 pkg=./cmd/outpost-seed)"

    local wt_count
    wt_count=$(git -C "$t/repo" worktree list --porcelain | grep -c '^worktree ')
    assert_eq "$wt_count" "1" "temp git worktree must be removed after app-edge maestro run"
}

test_app_edge_maestro_only_forwards_flags_validates_args_and_cleans_up() {
    local t="$scratch/$current"
    make_fake_toolchain "$t/bin" "$t/log"
    new_repo "$t/repo"
    add_fake_maestro_runner "$t/repo"
    local now=1800000000

    commit_and_tag "$t/repo" "server-v1.0.4" "v1.0.4" $((now - 86400 * 10)) 1
    commit_and_tag "$t/repo" "current-mobile-head" "" $((now - 86400 * 1)) 0

    touch "$t/app-release.apk"

    PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$script" --edge app \
        --repo-dir "$t/repo" \
        --now "$now" \
        --maestro-platform android \
        --maestro-only \
        --maestro-app-path "$t/app-release.apk" \
        --maestro-skip-build \
        --maestro-device emulator-5554 \
        --maestro-artifacts-dir "$t/art" \
        --maestro-junit-out "$t/junit.xml" >/dev/null

    local log
    log=$(cat "$t/log")
    assert_not_contains "$log" "test:integration"
    assert_contains "$log" "maestro-runner args=["
    assert_contains "$log" "--platform android"
    assert_contains "$log" "--include-tags compat-smoke"
    assert_contains "$log" "--app-path $t/app-release.apk"
    assert_contains "$log" "--skip-build"
    assert_contains "$log" "--device emulator-5554"
    assert_contains "$log" "--artifacts-dir $t/art"
    assert_contains "$log" "--junit-out $t/junit.xml"

    # Failure in Maestro compat-smoke must propagate non-zero and still clean up worktree.
    local status=0 out=""
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" FAKE_MAESTRO_EXIT=1 \
        "$script" --edge app --repo-dir "$t/repo" --now "$now" \
        --maestro-platform android --maestro-only 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when maestro compat-smoke fails"
    assert_contains "$out" "simulated maestro compat-smoke failure"

    local wt_count
    wt_count=$(git -C "$t/repo" worktree list --porcelain | grep -c '^worktree ')
    assert_eq "$wt_count" "1" "temp git worktree must be removed even on maestro failure"

    # CLI validation for invalid maestro option combinations.
    status=0
    "$script" --edge server --maestro-platform ios >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "--maestro-platform with --edge server must exit 2"

    status=0
    "$script" --edge app --maestro-platform web >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "invalid --maestro-platform must exit 2"

    status=0
    "$script" --edge app --maestro-only >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "--maestro-only without --maestro-platform must exit 2"
}

test_publish_release_workflow_rejects_non_server_tags() {
    local wf="$root/.github/workflows/publish-release.yml"
    [[ -f $wf ]] || fail "missing $wf"

    # Confirm publish-release.yml only triggers on published releases and manual
    # dispatch, never on tag pushes.
    local on_block
    on_block=$(awk '
        /^on:/ { in_on=1; next }
        in_on && /^[^[:space:]#]/ { exit }
        in_on { print }
    ' "$wf")
    assert_contains "$on_block" "release:"
    assert_contains "$on_block" "workflow_dispatch:"
    assert_not_contains "$on_block" "push:"

    # Extract the real `Check the tag` bash script from publish-release.yml and
    # execute it directly so any drift in the workflow's tag guard fails here.
    local guard_script
    guard_script=$(awk '
        /^[[:space:]]*-[[:space:]]*name:[[:space:]]*Check the tag[[:space:]]*$/ { found=1; next }
        found && /^[[:space:]]*run:[[:space:]]*\|[[:space:]]*$/ { in_run=1; next }
        in_run {
            if ($0 ~ /^[[:space:]]*$/) { print ""; next }
            match($0, /^[[:space:]]*/)
            if (indent == 0) { indent = RLENGTH }
            if (RLENGTH < indent) { exit }
            print substr($0, indent + 1)
        }
    ' "$wf")
    [[ -n $guard_script ]] || fail "could not extract 'Check the tag' script from $wf"

    local bad_tag out status
    for bad_tag in \
        "mobile-v1.0.0" \
        "mobile-v1.0.0-rc.1" \
        "mobile-v0.1.0" \
        "push-relay-v1.0.0" \
        "push-relay-v1.0.0-rc.1" \
        "v0.0.0-dev.abc1234" \
        "v1.0" \
        ""; do
        status=0
        out=$(TAG="$bad_tag" bash -euo pipefail -c "$guard_script" 2>&1) || status=$?
        ((status != 0)) || fail "publish-release.yml tag guard unexpectedly accepted '$bad_tag'"
        assert_contains "$out" "is not a release tag"
    done

    local good_tag
    for good_tag in "v1.0.0" "v1.0.4" "v1.0.4-rc.1" "v2.10.3"; do
        status=0
        out=$(TAG="$good_tag" bash -euo pipefail -c "$guard_script" 2>&1) || status=$?
        ((status == 0)) || fail "publish-release.yml tag guard rejected valid server tag '$good_tag': $out"
    done

    # Confirm publish-release.yml classifies via the GitHub Releases API,
    # serializes :stable/:release promotion in one shared concurrency group, and
    # keeps pre-release verification read-only.
    local classify_job promote_job verify_job
    classify_job=$(extract_job_block "$wf" "classify")
    promote_job=$(extract_job_block "$wf" "promote-aliases")
    verify_job=$(extract_job_block "$wf" "verify-prerelease")
    assert_contains "$classify_job" "releases/tags/\$TAG"
    assert_contains "$promote_job" "group: publish-release-aliases"
    assert_contains "$promote_job" "cancel-in-progress: false"
    assert_contains "$promote_job" "queue: max"
    assert_contains "$verify_job" "packages: read"
    assert_not_contains "$verify_job" "packages: write"
}

extract_job_block() {
    local wf=$1 job=$2
    awk -v job="$job" '
        $0 ~ "^  " job ":[[:space:]]*$" { in_job=1; print; next }
        in_job && /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { exit }
        in_job { print }
    ' "$wf"
}

test_release_workflows_wire_two_edge_compatibility_gates() {
    local mobile_wf="$root/.github/workflows/mobile-release.yml"
    local server_wf="$root/.github/workflows/release.yml"
    [[ -f $mobile_wf ]] || fail "missing $mobile_wf"
    [[ -f $server_wf ]] || fail "missing $server_wf"

    local mobile_body server_body mobile_compat_job server_compat_job
    mobile_body=$(cat "$mobile_wf")
    server_body=$(cat "$server_wf")
    mobile_compat_job=$(extract_job_block "$mobile_wf" "mobile-compat")
    server_compat_job=$(extract_job_block "$server_wf" "mobile-compat")

    assert_contains "$mobile_body" 'tags: ["mobile-v*"]'
    assert_not_contains "$mobile_body" "gh release create"

    # Verify the mobile-compat job itself in mobile-release.yml fetches tags and invokes --edge app.
    assert_contains "$mobile_compat_job" "scripts/test-mobile-compat.sh --edge app"
    assert_contains "$mobile_compat_job" "fetch-depth: 0"
    assert_contains "$mobile_compat_job" "fetch-tags: true"
    assert_not_contains "$mobile_compat_job" "if: false"

    # Both signing jobs in mobile-release.yml must gate on mobile-compat and mobile-e2e.
    local release_ios_job release_android_job ios_native_job mobile_e2e_job
    release_ios_job=$(extract_job_block "$mobile_wf" "release-ios")
    release_android_job=$(extract_job_block "$mobile_wf" "release-android")
    ios_native_job=$(extract_job_block "$mobile_wf" "ios-native-checks")
    mobile_e2e_job=$(extract_job_block "$mobile_wf" "mobile-e2e")
    assert_contains "$mobile_e2e_job" "uses: ./.github/workflows/mobile-e2e.yml"
    assert_contains "$mobile_e2e_job" "contents: read"
    assert_contains "$mobile_e2e_job" "issues: write"
    assert_contains "$mobile_e2e_job" "actions: read"
    assert_contains "$mobile_e2e_job" "enable_flake_reporting: false"
    assert_contains "$ios_native_job" "runs-on: macos-26"
    assert_contains "$release_ios_job" "runs-on: macos-26"
    assert_contains "$mobile_body" "skip_e2e=false"
    for release_job in "$release_ios_job" "$release_android_job"; do
        assert_contains "$release_job" "mobile-compat"
        assert_contains "$release_job" "mobile-e2e"
        assert_contains "$release_job" "!cancelled()"
        assert_not_contains "$release_job" "always()"
        assert_contains "$release_job" "needs.mobile-checks.result == 'success'"
        assert_contains "$release_job" "needs.ios-native-checks.result == 'success'"
        assert_contains "$release_job" "needs.android-native-checks.result == 'success'"
        assert_contains "$release_job" "needs.mobile-integration.result == 'success'"
        assert_contains "$release_job" "needs.mobile-compat.result == 'success'"
        assert_contains "$release_job" "needs.mobile-e2e.result == 'success'"
    done

    assert_contains "$server_body" 'tags: ["v*"]'

    # Verify the mobile-compat job itself in release.yml fetches tags and invokes --edge server.
    assert_contains "$server_compat_job" "scripts/test-mobile-compat.sh --edge server --outpost-bin"
    assert_contains "$server_compat_job" "fetch-depth: 0"
    assert_contains "$server_compat_job" "fetch-tags: true"
    assert_not_contains "$server_compat_job" "if: false"

    local server_release_job
    server_release_job=$(extract_job_block "$server_wf" "release")
    assert_contains "$server_release_job" "mobile-compat"
}

test_maestro_and_ci_workflows_wire_e2e_flakes_and_fakes3() {
    local e2e_wf="$root/.github/workflows/mobile-e2e.yml"
    local ci_wf="$root/.github/workflows/ci.yml"
    [[ -f $e2e_wf ]] || fail "missing $e2e_wf"
    [[ -f $ci_wf ]] || fail "missing $ci_wf"

    local e2e_body android_job ios_job flakes_job ci_mobile_job ci_mobile_unit_job ci_mobile_int_job ci_native_ios_job ci_native_android_job ci_native_legacy_job ci_drive_job ci_drive_macos_job
    e2e_body=$(cat "$e2e_wf")
    android_job=$(extract_job_block "$e2e_wf" "maestro-android")
    ios_job=$(extract_job_block "$e2e_wf" "maestro-ios")
    flakes_job=$(extract_job_block "$e2e_wf" "report-flakes")
    ci_mobile_job=$(extract_job_block "$ci_wf" "mobile-checks")
    ci_mobile_unit_job=$(extract_job_block "$ci_wf" "mobile-unit")
    ci_mobile_int_job=$(extract_job_block "$ci_wf" "mobile-integration")
    ci_native_ios_job=$(extract_job_block "$ci_wf" "mobile-native-ios")
    ci_native_android_job=$(extract_job_block "$ci_wf" "mobile-native-android")
    ci_native_legacy_job=$(extract_job_block "$ci_wf" "mobile-native-tests")
    ci_drive_job=$(extract_job_block "$ci_wf" "drive-checks")
    ci_drive_macos_job=$(extract_job_block "$ci_wf" "drive-macos-checks")

    # mobile-e2e.yml triggers: nightly schedule, PR label mobile-e2e, manual dispatch, and workflow_call.
    assert_contains "$e2e_body" "schedule:"
    assert_contains "$e2e_body" "pull_request:"
    assert_contains "$e2e_body" "workflow_dispatch:"
    assert_contains "$e2e_body" "workflow_call:"
    assert_contains "$e2e_body" "mobile-e2e"
    assert_contains "$e2e_body" "enable_flake_reporting:"
    # GitHub Actions preserves the caller's triggering event_name inside reusable workflows,
    # so mobile-e2e.yml must NEVER branch on github.event_name == 'workflow_call'.
    assert_not_contains "$e2e_body" "github.event_name == 'workflow_call'"
    assert_not_contains "$e2e_body" "github.event_name != 'workflow_call'"

    # PR `noop` concurrency guard stays intact so unrelated PR labels never cancel an
    # in-flight mobile-e2e run on the same branch.
    assert_contains "$e2e_body" "github.event.action == 'labeled'"
    assert_contains "$e2e_body" "github.event.label.name != 'mobile-e2e'"
    assert_contains "$e2e_body" "format('-noop-{0}', github.run_id)"
    assert_contains "$e2e_body" "cancel-in-progress: \${{ github.event_name == 'pull_request' }}"

    # Android KVM (ubuntu-latest) + iOS (macos-26, Xcode 26 / Swift 6.2+) jobs invoke scripts/run-mobile-e2e.sh,
    # check out inputs.ref directly, use shared scripts/write-maestro-flake-status.py,
    # and upload screenshots/logs on failure with 7-day retention.
    assert_contains "$android_job" "runs-on: ubuntu-latest"
    assert_contains "$android_job" "ref: \${{ inputs.ref }}"
    assert_contains "$android_job" "arch: x86_64"
    # Scope Android Maestro E2E release APK native builds to the KVM emulator's x86_64 ABI.
    assert_contains "$android_job" "./gradlew --no-daemon -PreactNativeArchitectures=x86_64 :app:assembleRelease"
    assert_contains "$android_job" "scripts/run-mobile-e2e.sh"
    assert_contains "$android_job" "scripts/write-maestro-flake-status.py"
    assert_contains "$android_job" "retention-days: 7"
    assert_contains "$android_job" "failure()"
    # reactivecircus/android-emulator-runner@v2 splits multiline `script` inputs
    # line-by-line and executes each line with `/usr/bin/sh -c`, so the workflow
    # must pass a single-line command rather than a YAML block scalar.
    assert_not_contains "$android_job" "script: |"
    assert_contains "$android_job" "script: bash -euo pipefail \"\${RUNNER_TEMP}/run-android-e2e.sh\""

    assert_contains "$ios_job" "runs-on: macos-26"
    assert_contains "$ios_job" "timeout-minutes: 90"
    assert_contains "$ios_job" "ref: \${{ inputs.ref }}"
    # Keep iOS Simulator Maestro E2E in Release mode.
    assert_contains "$ios_job" "-configuration Release"
    assert_contains "$ios_job" "Release-iphonesimulator/OutpostDev.app"
    assert_contains "$ios_job" "scripts/run-mobile-e2e.sh"
    assert_contains "$ios_job" "--device \"\$SIM_UDID\""
    assert_contains "$ios_job" "--maestro-device \"\$SIM_UDID\""
    assert_contains "$ios_job" "--maestro-skip-build"
    assert_contains "$ios_job" "scripts/write-maestro-flake-status.py"
    assert_contains "$ios_job" "retention-days: 7"
    assert_contains "$ios_job" "failure()"

    # Verify both Android and iOS Maestro jobs reuse ci.yml's mobile npm lockfile
    # cache (avoiding duplicate ~674 MB combined web+mobile npm caches), and iOS
    # caches CocoaPods downloads safely around clean Expo prebuild keyed
    # strictly on native inputs without caching Xcode DerivedData.
    python3 -I - "$android_job" "$ios_job" <<'PY' || fail "mobile-e2e.yml caching contract verification failed"
import re
import sys

android_job, ios_job = sys.argv[1], sys.argv[2]


def split_steps(job_text: str) -> list[str]:
    m = re.search(r"^    steps:\s*$", job_text, re.MULTILINE)
    if not m:
        raise AssertionError("missing steps: section")
    body = job_text[m.end():]
    starts = [sm.start() for sm in re.finditer(r"^      - ", body, re.MULTILINE)]
    steps = []
    for idx, pos in enumerate(starts):
        end = starts[idx + 1] if idx + 1 < len(starts) else len(body)
        steps.append(body[pos:end])
    return steps


for label, job_text in (("maestro-android", android_job), ("maestro-ios", ios_job)):
    steps = split_steps(job_text)
    node_steps = [s for s in steps if re.search(r"uses:\s*actions/setup-node@", s)]
    if len(node_steps) != 1:
        raise AssertionError(f"{label}: expected 1 actions/setup-node step, got {len(node_steps)}")
    node_step = node_steps[0]
    if not re.search(r"^\s*cache:\s*npm\s*$", node_step, re.MULTILINE):
        raise AssertionError(f"{label}: setup-node must enable cache: npm")
    dep_match = re.search(
        r"^(\s*)cache-dependency-path:\s*(.*)$", node_step, re.MULTILINE
    )
    if not dep_match:
        raise AssertionError(f"{label}: setup-node missing cache-dependency-path")
    indent = len(dep_match.group(1))
    first_val = dep_match.group(2).strip()
    if first_val in ("|", "|-", ">", ">-"):
        rest = node_step[dep_match.end():].splitlines()
        block_lines = []
        for line in rest[1:]:
            if not line.strip():
                continue
            lead = len(line) - len(line.lstrip(" "))
            if lead <= indent:
                break
            block_lines.append(line.strip())
        dep_paths = set(block_lines)
    else:
        dep_paths = {first_val.strip("'\"")}
    expected_deps = {"mobile/package-lock.json"}
    if dep_paths != expected_deps:
        raise AssertionError(
            f"{label}: expected setup-node cache-dependency-path {sorted(expected_deps)}, got {sorted(dep_paths)}"
        )

def strip_yaml_comments(text: str) -> str:
    return "\n".join(
        line for line in text.splitlines() if not line.lstrip().startswith("#")
    )


ios_steps = split_steps(ios_job)
prebuild_idx = next(
    (
        i
        for i, s in enumerate(ios_steps)
        if "expo prebuild --platform ios --clean" in strip_yaml_comments(s)
    ),
    None,
)
if prebuild_idx is None:
    raise AssertionError("maestro-ios: missing clean iOS expo prebuild step")

cache_steps = [
    (i, strip_yaml_comments(s))
    for i, s in enumerate(ios_steps)
    if re.search(r"uses:\s*actions/cache(?:/restore|/save)?@", strip_yaml_comments(s))
]
for idx, step in cache_steps:
    if re.search(r"derived[-_]?data", step, re.IGNORECASE):
        raise AssertionError("maestro-ios: must not cache Xcode DerivedData")
    if "mobile/ios/Pods" in step and idx <= prebuild_idx:
        raise AssertionError(
            "maestro-ios: caching mobile/ios/Pods before clean expo prebuild would be wiped by --clean"
        )

cocoapods_caches = [
    (i, s)
    for i, s in cache_steps
    if "Library/Caches/CocoaPods" in s or "mobile/ios/Pods" in s
]
if not cocoapods_caches:
    raise AssertionError("maestro-ios: missing CocoaPods cache step")

pod_idx, pod_cache = cocoapods_caches[0]
if "Library/Caches/CocoaPods" in pod_cache and pod_idx > prebuild_idx:
    raise AssertionError(
        "maestro-ios: CocoaPods download cache must restore before clean prebuild/pod install"
    )
expected_native_inputs = {
    "mobile/package-lock.json",
    "mobile/app.config.*",
    "mobile/identity.manifest.json",
    "mobile/plugins/**",
    "mobile/modules/**",
}
hash_calls = re.findall(r"hashFiles\(([^)]*)\)", pod_cache, re.DOTALL)
if not hash_calls:
    raise AssertionError("maestro-ios: CocoaPods cache key must use hashFiles(...) on native inputs")
hashed_patterns = set(re.findall(r"'([^']+)'", " ".join(hash_calls)))
if hashed_patterns != expected_native_inputs:
    raise AssertionError(
        f"maestro-ios: CocoaPods cache key inputs mismatch: expected {sorted(expected_native_inputs)}, got {sorted(hashed_patterns)}"
    )
PY

    # Nightly report-flakes job runs scripts/report-flakes, enforces --dry-run off main,
    # and is gated by enable_flake_reporting so mobile-release.yml dispatch never runs it.
    assert_contains "$flakes_job" "enable_flake_reporting == true"
    assert_contains "$flakes_job" "scripts/report-flakes"
    assert_contains "$flakes_job" 'refs/heads/main'
    assert_contains "$flakes_job" "--dry-run"

    # Verify scripts/write-maestro-flake-status.py generates valid status.json + copies junit XML.
    local helper="$root/scripts/write-maestro-flake-status.py"
    [[ -f $helper ]] || fail "missing $helper"
    local tmp_art tmp_flake
    tmp_art=$(mktemp -d)
    tmp_flake=$(mktemp -d)
    printf '<testsuite name="mobile-e2e-android" tests="1" failures="0"/>\n' >"$tmp_art/maestro-junit.xml"
    printf 'gradle error line\n' >"$tmp_art/android-gradle.log"
    python3 -I "$helper" \
        --artifacts-dir "$tmp_art" \
        --flake-dir "$tmp_flake" \
        --suite mobile-e2e-android \
        --platform android \
        --job-status failure \
        --build-outcome failure \
        --test-outcome skipped \
        --build-log android-gradle.log
    [[ -f $tmp_flake/maestro-junit.xml ]] || fail "expected copied maestro-junit.xml"
    [[ -f $tmp_flake/status.json ]] || fail "expected generated status.json"
    local status_body
    status_body=$(cat "$tmp_flake/status.json")
    assert_contains "$status_body" '"suite": "mobile-e2e-android"'
    assert_contains "$status_body" '"platform": "android"'
    assert_contains "$status_body" '"status": "failure"'
    assert_contains "$status_body" 'Android APK build failed before Maestro ran'
    assert_contains "$status_body" 'gradle error line'
    rm -rf "$tmp_art" "$tmp_flake"

    # When the build succeeded and the test step failed, write-maestro-flake-status.py
    # must prefer e2e-runner.log and never attach the successful build log as failure output.
    tmp_art=$(mktemp -d)
    tmp_flake=$(mktemp -d)
    printf 'successful gradle build output\n' >"$tmp_art/android-gradle.log"
    python3 -I "$helper" \
        --artifacts-dir "$tmp_art" \
        --flake-dir "$tmp_flake" \
        --suite mobile-e2e-android \
        --platform android \
        --job-status failure \
        --build-outcome success \
        --test-outcome failure \
        --build-log android-gradle.log
    status_body=$(cat "$tmp_flake/status.json")
    assert_not_contains "$status_body" 'successful gradle build output'

    printf 'maestro runner failure line\n' >"$tmp_art/e2e-runner.log"
    python3 -I "$helper" \
        --artifacts-dir "$tmp_art" \
        --flake-dir "$tmp_flake" \
        --suite mobile-e2e-android \
        --platform android \
        --job-status failure \
        --build-outcome success \
        --test-outcome failure \
        --build-log android-gradle.log
    status_body=$(cat "$tmp_flake/status.json")
    assert_contains "$status_body" 'maestro runner failure line'
    assert_not_contains "$status_body" 'successful gradle build output'
    rm -rf "$tmp_art" "$tmp_flake"

    # When a build log has an `error:` more than 120 lines before EOF (e.g., xcodebuild
    # emitting hundreds of trailing `note:` lines), preserve the error lines in output.
    tmp_art=$(mktemp -d)
    tmp_flake=$(mktemp -d)
    {
        printf 'xcodebuild: error: Could not resolve package dependencies:\n'
        printf '  package apple is using Swift tools version 6.2.0\n'
        local idx
        for ((idx = 1; idx <= 150; idx++)); do
            printf 'note: Disabling previews %d\n' "$idx"
        done
        printf '** BUILD FAILED **\n'
    } >"$tmp_art/ios-xcodebuild.log"
    python3 -I "$helper" \
        --artifacts-dir "$tmp_art" \
        --flake-dir "$tmp_flake" \
        --suite mobile-e2e-ios \
        --platform ios \
        --job-status failure \
        --build-outcome failure \
        --test-outcome skipped \
        --build-log ios-xcodebuild.log
    status_body=$(cat "$tmp_flake/status.json")
    assert_contains "$status_body" 'Could not resolve package dependencies'
    assert_contains "$status_body" 'Swift tools version 6.2.0'
    assert_contains "$status_body" '** BUILD FAILED **'
    rm -rf "$tmp_art" "$tmp_flake"

    # ci.yml build-binaries compiles outpost-fakes3 (via make build-binary) and
    # shares it in the ci-binaries artifact; mobile-checks (static) and
    # mobile-unit (sharded Jest) start at T=0 without waiting for build-binaries
    # or installing Go, while mobile-integration consumes ci-binaries and
    # exports all 5 OUTPOST_*_BIN vars without installing Go or compiling locally.
    # mobile-native-tests stays aligned on macos-26 with mobile-release.yml.
    local ci_build_job makefile_body mobile_pkg_body
    ci_build_job=$(extract_job_block "$ci_wf" "build-binaries")
    makefile_body=$(cat "$root/Makefile")
    mobile_pkg_body=$(cat "$root/mobile/package.json")
    assert_contains "$ci_build_job" "make build-binary"
    assert_contains "$ci_build_job" "outpost-fakes3"
    assert_contains "$ci_build_job" "name: ci-binaries"
    assert_contains "$makefile_body" "./cmd/outpost-fakes3"
    assert_contains "$mobile_pkg_body" "eslint --max-warnings 0 --concurrency auto ."

    assert_contains "$ci_mobile_job" "needs: [plan]"
    assert_not_contains "$ci_mobile_job" "needs: [plan, build-binaries]"
    assert_not_contains "$ci_mobile_job" "actions/setup-go"
    assert_contains "$ci_mobile_job" "make ci-mobile-static"

    assert_contains "$ci_mobile_unit_job" "needs: [plan]"
    assert_not_contains "$ci_mobile_unit_job" "needs: [plan, build-binaries]"
    assert_not_contains "$ci_mobile_unit_job" "actions/setup-go"
    assert_contains "$ci_mobile_unit_job" "name: mobile-unit (\${{ matrix.slice }}/\${{ needs.plan.outputs.mobile_unit_shards }})"
    assert_contains "$ci_mobile_unit_job" "slice: \${{ fromJSON(needs.plan.outputs.mobile_unit_matrix) }}"
    assert_contains "$ci_mobile_unit_job" "make ci-mobile-unit SHARD=\${{ matrix.slice }}/\${{ needs.plan.outputs.mobile_unit_shards }}"

    assert_contains "$ci_mobile_int_job" "needs: [plan, build-binaries]"
    assert_contains "$ci_mobile_int_job" "name: ci-binaries"
    assert_contains "$ci_mobile_int_job" "OUTPOST_BIN:"
    assert_contains "$ci_mobile_int_job" "OUTPOST_FAKEMAIL_BIN:"
    assert_contains "$ci_mobile_int_job" "OUTPOST_PUSH_RELAY_BIN:"
    assert_contains "$ci_mobile_int_job" "OUTPOST_FAKEPUSH_BIN:"
    assert_contains "$ci_mobile_int_job" "OUTPOST_FAKES3_BIN:"
    assert_contains "$ci_mobile_int_job" "npm --prefix mobile run test:integration"
    assert_not_contains "$ci_mobile_int_job" "actions/setup-go"
    assert_not_contains "$ci_mobile_int_job" "go build"
    # Split mobile native unit tests run in parallel: Swift packages on macos-26
    # and Android Expo prebuild + manifest check + Gradle JVM unit tests on ubuntu-latest.
    # Planner gating replaces duplicated inner git-diff steps and fetch-depth: 0
    # on mobile-native-ios, mobile-native-android, drive-checks, and drive-macos-checks.
    assert_eq "$ci_native_legacy_job" "" "legacy serial mobile-native-tests job must be removed"

    assert_contains "$ci_native_ios_job" "needs: [plan, mobile-checks]"
    assert_contains "$ci_native_ios_job" "needs.plan.outputs.run_mobile_native_ios == 'true'"
    assert_contains "$ci_native_ios_job" "runs-on: macos-26"
    assert_contains "$ci_native_ios_job" "swift test --package-path mobile/modules/outpost-auth-store/ios"
    assert_contains "$ci_native_ios_job" "swift test --package-path mobile/modules/outpost-push/ios"
    assert_contains "$ci_native_ios_job" "swift test --package-path mobile/modules/outpost-tus/ios"
    assert_contains "$ci_native_ios_job" "swift test --package-path mobile/modules/outpost-share/ios"
    assert_contains "$ci_native_ios_job" "swift test --package-path mobile/modules/outpost-file-provider/ios"
    assert_contains "$ci_native_ios_job" "swift test --package-path mobile/modules/outpost-background-refresh/ios"
    assert_contains "$ci_native_ios_job" "swift test --package-path mobile/modules/outpost-build-provenance/ios"
    assert_not_contains "$ci_native_ios_job" "fetch-depth: 0"
    assert_not_contains "$ci_native_ios_job" "git diff"
    assert_not_contains "$ci_native_ios_job" "actions/setup-java"
    assert_not_contains "$ci_native_ios_job" "gradlew"

    assert_contains "$ci_native_android_job" "needs: [plan]"
    assert_contains "$ci_native_android_job" "if: \${{ needs.plan.outputs.run_mobile_native_android == 'true' }}"
    assert_contains "$ci_native_android_job" "runs-on: ubuntu-latest"
    assert_contains "$ci_native_android_job" "actions/setup-node@v6"
    assert_contains "$ci_native_android_job" "actions/setup-java@v5"
    assert_contains "$ci_native_android_job" "npx expo prebuild --platform android --clean"
    assert_contains "$ci_native_android_job" "node mobile/scripts/check-prebuilt-manifest.mjs --platform android --variant production"
    assert_contains "$ci_native_android_job" "./gradlew --no-daemon :outpost-auth-store:testDebugUnitTest :outpost-push:testDebugUnitTest :outpost-tus:testDebugUnitTest :outpost-share:testDebugUnitTest :outpost-documents-provider:testDebugUnitTest :outpost-background-refresh:testDebugUnitTest"
    assert_not_contains "$ci_native_android_job" "fetch-depth: 0"
    assert_not_contains "$ci_native_android_job" "git diff"
    assert_not_contains "$ci_native_android_job" "swift test"

    assert_contains "$ci_drive_job" "needs: [plan]"
    assert_not_contains "$ci_drive_job" "build-binaries"
    assert_contains "$ci_drive_job" "drive -> target"
    assert_contains "$ci_drive_job" "drive/tray/src-tauri -> target"
    assert_contains "$ci_drive_job" "rpm"
    assert_contains "$ci_drive_job" "squashfs-tools"
    assert_contains "$ci_drive_job" "desktop-file-utils"
    assert_contains "$ci_drive_job" "shellcheck"
    assert_contains "$ci_drive_job" "libkf6coreaddons-dev"
    assert_contains "$ci_drive_job" "libkf6kio-dev"
    assert_contains "$ci_drive_job" "libkf6widgetsaddons-dev"
    assert_not_contains "$ci_drive_job" "missing_kf6"
    assert_contains "$ci_drive_job" "sha256sum -c -"
    assert_contains "$ci_drive_job" "/usr/local/share/outpost-drive-ci/"
    assert_contains "$ci_drive_job" "CGO_ENABLED=0 go build -o \"\${bin_dir}/outpost\" ./cmd/outpost"
    assert_contains "$ci_drive_job" "CGO_ENABLED=0 go build -o \"\${bin_dir}/outpost-fakes3\" ./cmd/outpost-fakes3"
    assert_contains "$ci_drive_job" "OUTPOST_BIN=\${bin_dir}/outpost"
    assert_contains "$ci_drive_job" "OUTPOST_FAKES3_BIN=\${bin_dir}/outpost-fakes3"
    assert_contains "$ci_drive_job" 'OUTPOST_DRIVE_NO_DOCKER_FALLBACK: "1"'
    assert_contains "$ci_drive_job" 'OUTPOST_DRIVE_MAX_GLIBC: "2.41"'
    assert_not_contains "$ci_drive_job" "fetch-depth: 0"
    assert_not_contains "$ci_drive_job" "git diff"
    assert_not_contains "$ci_drive_job" "steps.changes.outputs"
    assert_not_contains "$ci_drive_macos_job" "fetch-depth: 0"
    assert_not_contains "$ci_drive_macos_job" "git diff"
    assert_not_contains "$ci_drive_macos_job" "steps.changes.outputs"
}

test_ci_build_binaries_artifact_and_prebuilt_targets() {
    local ci_wf="$root/.github/workflows/ci.yml"
    local mf="$root/Makefile"
    [[ -f $ci_wf ]] || fail "missing $ci_wf"
    [[ -f $mf ]] || fail "missing $mf"

    local build_job contract_scripts_job contract_web_job contract_job e2e_job all_contract_job report_flakes_job
    build_job=$(extract_job_block "$ci_wf" "build-binaries")
    contract_scripts_job=$(extract_job_block "$ci_wf" "contract-scripts")
    contract_web_job=$(extract_job_block "$ci_wf" "contract-web")
    contract_job=$(extract_job_block "$ci_wf" "contract-checks")
    e2e_job=$(extract_job_block "$ci_wf" "e2e")
    all_contract_job=$(extract_job_block "$ci_wf" "all-contract")
    report_flakes_job=$(extract_job_block "$ci_wf" "report-main-flakes")

    # build-binaries compiles web/build + all 5 Go binaries once and uploads ci-binaries.tar.
    assert_contains "$build_job" "make build-binary"
    assert_contains "$build_job" "verify-prebuilt-binaries"
    assert_contains "$build_job" "verify-prebuilt-web"
    assert_contains "$build_job" "ci-binaries.tar"
    assert_contains "$build_job" "web/build"
    assert_contains "$build_job" "actions/upload-artifact@v7"
    assert_contains "$build_job" "name: ci-binaries"

    # e2e runs inside the pinned Playwright container, consumes ci-binaries
    # without make/apt/jq/setup-go/setup-node, and calls scripts/e2e-shard directly.
    assert_contains "$e2e_job" "needs: [plan, build-binaries]"
    assert_contains "$e2e_job" "image: mcr.microsoft.com/playwright:v"
    assert_contains "$e2e_job" "actions/download-artifact@v8"
    assert_contains "$e2e_job" "name: ci-binaries"
    assert_contains "$e2e_job" "scripts/e2e-shard"
    assert_contains "$e2e_job" "E2E_SPECS: \${{ needs.plan.outputs.e2e_specs }}"
    assert_contains "$e2e_job" "TOTAL_SHARDS: \${{ needs.plan.outputs.e2e_shards }}"
    assert_not_contains "$e2e_job" "actions/setup-go"
    assert_not_contains "$e2e_job" "actions/setup-node"
    assert_not_contains "$e2e_job" "ms-playwright"

    # contract-scripts starts right after plan with full history/tags for oasdiff and skips Node/npm.
    # It disables setup-go caching so finishing first never populates the shared Go cache with 3 modules.
    assert_contains "$contract_scripts_job" "needs: [plan]"
    assert_not_contains "$contract_scripts_job" "needs: [plan, build-binaries]"
    assert_contains "$contract_scripts_job" "fetch-depth: 0"
    assert_contains "$contract_scripts_job" "fetch-tags: true"
    assert_contains "$contract_scripts_job" "actions/setup-go@v6"
    assert_contains "$contract_scripts_job" "cache: false"
    assert_contains "$contract_scripts_job" "make ci-contract-scripts"
    assert_contains "$contract_scripts_job" "make oasdiff BASE=\"\$base\""
    assert_not_contains "$contract_scripts_job" "actions/setup-node"

    # contract-web starts right after plan for OpenAPI client check, web typecheck, and Vitest without Go.
    assert_contains "$contract_web_job" "needs: [plan]"
    assert_not_contains "$contract_web_job" "needs: [plan, build-binaries]"
    assert_not_contains "$contract_web_job" "actions/setup-go"
    assert_contains "$contract_web_job" "actions/setup-node@v6"
    assert_contains "$contract_web_job" "npm --prefix web ci"
    assert_contains "$contract_web_job" "make ci-contract-web"

    # contract-checks consumes ci-binaries, installs go-licenses once, and runs only prebuilt-artifact checks.
    assert_contains "$contract_job" "needs: [plan, build-binaries]"
    assert_contains "$contract_job" "actions/download-artifact@v8"
    assert_contains "$contract_job" "name: ci-binaries"
    assert_contains "$contract_job" "github.com/google/go-licenses/v2@v2.0.1"
    assert_contains "$contract_job" "OUTPOST_GO_LICENSES_BIN="
    assert_contains "$contract_job" "make ci-contract-artifacts OUTPOST_PREBUILT=1"
    assert_not_contains "$contract_job" "make ci-contract-checks"
    assert_not_contains "$contract_job" "make oasdiff"

    # release.yml binaries job also installs go-licenses once and reuses it across check-licenses and check-notices.
    local release_wf="$root/.github/workflows/release.yml"
    local release_binaries_job
    release_binaries_job=$(extract_job_block "$release_wf" "binaries")
    assert_contains "$release_binaries_job" "github.com/google/go-licenses/v2@v2.0.1"
    assert_contains "$release_binaries_job" "OUTPOST_GO_LICENSES_BIN="
    assert_contains "$release_binaries_job" "make check-licenses"
    assert_contains "$release_binaries_job" "make check-notices"

    # all-contract validates every split job strictly against plan outputs and stays fork-PR safe.
    assert_contains "$all_contract_job" "if: \${{ always() }}"
    assert_contains "$all_contract_job" "actions: read"
    assert_not_contains "$all_contract_job" ": write"
    assert_contains "$all_contract_job" "needs: [plan, build-binaries, contract-scripts, contract-web, contract-checks, mobile-checks, mobile-unit, mobile-integration, mobile-native-ios, mobile-native-android, drive-checks, drive-macos-checks, e2e]"
    assert_contains "$all_contract_job" "EXPECTED: \${{ needs.plan.outputs.expected_contract_jobs }}"

    # Extract PATTERN from all-contract and verify the regex matches
    # the exact 22 full-suite job display names and rejects non-contract jobs.
    local contract_pattern
    contract_pattern=$(printf '%s\n' "$all_contract_job" | sed -nE "s/^[[:space:]]*PATTERN:[[:space:]]*'(.*)'[[:space:]]*$/\1/p")
    [[ -n $contract_pattern ]] || fail "could not extract PATTERN from all-contract"
    python3 -I - "$contract_pattern" <<'PY' || fail "all-contract PATTERN regex verification failed"
import re, sys

pattern = re.compile(sys.argv[1])

must_match = [
    "build-binaries",
    "contract-scripts",
    "contract-web",
    "contract-checks",
    "mobile-checks",
    "mobile-unit (1/2)",
    "mobile-unit (2/2)",
    "mobile-integration",
    "mobile-native-ios",
    "mobile-native-android",
    "drive-checks",
    "drive-macos-checks",
    *[f"e2e ({i}/10)" for i in range(1, 11)],
    "e2e (1/3)",
]
must_not_match = [
    "plan",
    "all-contract",
    "all-go",
    "go-vet",
    "go-app (1/4)",
    "go-drive (1/2)",
    "go-rest (1/4)",
    "report-main-flakes",
    "vps-edge-build",
    "vps-edge-promote",
    "prune-ci-caches",
    "mobile-unit",
    "mobile-native-tests",
    "contract-checks-extra",
]

for name in must_match:
    assert pattern.search(name), f"PATTERN {sys.argv[1]!r} failed to match required job {name!r}"
for name in must_not_match:
    assert not pattern.search(name), f"PATTERN {sys.argv[1]!r} unexpectedly matched {name!r}"
PY

    # report-main-flakes tracks plan and build-binaries and passes dynamic
    # --expect-shards e2e=${EXPECTED_E2E_SHARDS} only when e2e was not skipped.
    assert_contains "$report_flakes_job" "needs: [plan, build-binaries, e2e]"
    assert_contains "$report_flakes_job" "PLAN_RESULT: \${{ needs.plan.result }}"
    assert_contains "$report_flakes_job" "BUILD_BINARIES_RESULT: \${{ needs.build-binaries.result }}"
    assert_contains "$report_flakes_job" "EXPECTED_E2E_SHARDS: \${{ needs.plan.outputs.expected_e2e_shards }}"
    assert_contains "$report_flakes_job" "--job-result \"plan=\${PLAN_RESULT}\""
    assert_contains "$report_flakes_job" "--job-result \"build-binaries=\${BUILD_BINARIES_RESULT}\""
    assert_contains "$report_flakes_job" "--expect-shards \"e2e=\${EXPECTED_E2E_SHARDS}\""

    local flake_art flake_bin flake_out
    flake_art="$scratch/report-flakes-empty"
    flake_bin="$scratch/report-flakes-gh-bin"
    mkdir -p "$flake_art" "$flake_bin"
    cat >"$flake_bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ ${1:-} == issue && ${2:-} == list ]]; then
    printf '[]\n'
    exit 0
fi
printf 'unexpected gh call in report-flakes dry-run: %s\n' "$*" >&2
exit 1
EOF
    chmod +x "$flake_bin/gh"

    flake_out=$(
        PATH="$flake_bin:$PATH" \
        env -u GITHUB_REPOSITORY -u GITHUB_RUN_ID -u GITHUB_SHA -u GITHUB_SERVER_URL -u GH_TOKEN -u GITHUB_TOKEN \
            "$root/scripts/report-flakes" \
            --dry-run \
            --artifacts-dir "$flake_art" \
            --repo "tumbleweedlabs/outpost" \
            --run-id "999999" \
            --sha "0123456789abcdef" \
            --job-result "build-binaries=failure" \
            --job-result "e2e=skipped" 2>&1
    )
    assert_contains "$flake_out" "Flaky test: infra/build-binaries"
    assert_not_contains "$flake_out" "infra/e2e/"

    flake_out=$(
        PATH="$flake_bin:$PATH" \
        env -u GITHUB_REPOSITORY -u GITHUB_RUN_ID -u GITHUB_SHA -u GITHUB_SERVER_URL -u GH_TOKEN -u GITHUB_TOKEN \
            "$root/scripts/report-flakes" \
            --dry-run \
            --artifacts-dir "$flake_art" \
            --repo "tumbleweedlabs/outpost" \
            --run-id "999999" \
            --sha "0123456789abcdef" \
            --job-result "build-binaries=success" \
            --job-result "e2e=success" \
            --expect-shards "e2e=10" 2>&1
    )
    assert_contains "$flake_out" "Flaky test: infra/e2e/1/10"
    assert_not_contains "$flake_out" "infra/build-binaries"

    # Scrub MAKEFLAGS/MFLAGS/MAKEOVERRIDES/OUTPOST_PREBUILT/OUTPOST_GO_LICENSES_BIN so running this test
    # under `make ci-contract-checks OUTPOST_PREBUILT=1` cannot leak parent flags
    # into sub-make assertions.
    clean_make() {
        env -u MAKEFLAGS -u MFLAGS -u MAKEOVERRIDES -u OUTPOST_PREBUILT -u OUTPOST_GO_LICENSES_BIN make "$@"
    }

    # Makefile default mode (no OUTPOST_PREBUILT) always builds from source.
    local dry_e2e dry_smoke dry_contract dry_openapi dry_config
    dry_e2e=$(clean_make -f "$mf" -n ci-e2e SHARD=1/10)
    assert_contains "$dry_e2e" "npm --prefix web run build"
    assert_contains "$dry_e2e" "go build -tags webui -o outpost ./cmd/outpost"

    dry_smoke=$(clean_make -f "$mf" -n test-smoke)
    assert_contains "$dry_smoke" "npm --prefix web run build"
    assert_contains "$dry_smoke" "go build -tags webui -o outpost ./cmd/outpost"

    dry_contract=$(clean_make -f "$mf" -n ci-contract-checks)
    assert_contains "$dry_contract" "go run ./cmd/outpost openapi dump"
    assert_contains "$dry_contract" "go run ./cmd/outpost config docs"
    assert_contains "$dry_contract" "npm --prefix web run build"
    assert_contains "$dry_contract" "go build -tags webui -o outpost ./cmd/outpost"

    # Makefile prebuilt mode (OUTPOST_PREBUILT=1) skips Vite and Go builds and uses ./outpost.
    dry_e2e=$(env -u MAKEFLAGS -u MFLAGS -u MAKEOVERRIDES OUTPOST_PREBUILT=1 make -f "$mf" -n ci-e2e SHARD=1/10)
    assert_not_contains "$dry_e2e" "npm --prefix web run build"
    assert_not_contains "$dry_e2e" "go build"
    assert_contains "$dry_e2e" "scripts/e2e-shard --weights scripts/ci-weights/e2e.tsv 1/10"

    local dry_e2e_all
    dry_e2e_all=$(clean_make -f "$mf" -n ci-e2e OUTPOST_PREBUILT=1)
    assert_not_contains "$dry_e2e_all" "scripts/e2e-shard"
    assert_contains "$dry_e2e_all" "npm --prefix web run test:e2e"

    dry_smoke=$(clean_make -f "$mf" -n test-smoke OUTPOST_PREBUILT=1)
    assert_not_contains "$dry_smoke" "npm --prefix web run build"
    assert_not_contains "$dry_smoke" "go build"

    dry_contract=$(clean_make -f "$mf" -n ci-contract-checks OUTPOST_PREBUILT=1)
    assert_not_contains "$dry_contract" "npm --prefix web run build"
    assert_not_contains "$dry_contract" "go build"
    assert_not_contains "$dry_contract" "go run ./cmd/outpost openapi dump"
    assert_not_contains "$dry_contract" "go run ./cmd/outpost config docs"
    assert_contains "$dry_contract" "./outpost openapi dump"
    assert_contains "$dry_contract" "./outpost config docs"

    dry_openapi=$(clean_make -f "$mf" -n check-openapi OUTPOST_PREBUILT=1)
    assert_contains "$dry_openapi" "./outpost openapi dump"
    assert_not_contains "$dry_openapi" "go run ./cmd/outpost "

    dry_config=$(clean_make -f "$mf" -n check-config-docs OUTPOST_PREBUILT=1)
    assert_contains "$dry_config" "./outpost config docs"
    assert_not_contains "$dry_config" "go run ./cmd/outpost "

    # Split contract and mobile Makefile targets keep local aggregate targets intact.
    local dry_scripts dry_web dry_artifacts dry_artifacts_prebuilt dry_mob_static dry_mob_unit dry_mob_unit_shard dry_mob_all dry_preflight_setup
    dry_scripts=$(clean_make -f "$mf" -n ci-contract-scripts)
    assert_contains "$dry_scripts" "scripts/go-test-shard.test.sh"
    assert_contains "$dry_scripts" "scripts/e2e-shard.test.sh"
    assert_not_contains "$dry_scripts" "scripts/ci-docs-only.test.sh"
    assert_contains "$dry_scripts" "scripts/ci-plan.test.sh"
    assert_contains "$dry_scripts" "scripts/check-node-version"
    assert_contains "$dry_scripts" "scripts/check-node-version.test.sh"
    assert_contains "$dry_scripts" "scripts/test-mobile-compat.test.sh"
    assert_contains "$dry_scripts" "scripts/pre-pr.test.sh"
    assert_not_contains "$dry_scripts" "npm --prefix web test"

    dry_preflight_setup=$(clean_make -f "$mf" -n preflight-setup)
    assert_contains "$dry_preflight_setup" "npm --prefix web ci"
    assert_contains "$dry_preflight_setup" "playwright install"

    # Go duration-weighted sharding, tighter 15m default timeout (overridable
    # for nightly), warm go-vet cache, and all-go EXPECTED/PATTERN sync.
    local dry_go_rest dry_go_app dry_go_drive dry_go_app_nightly
    dry_go_rest=$(clean_make -f "$mf" -n ci-go-rest SHARD=1/4)
    assert_contains "$dry_go_rest" "--weights scripts/ci-weights/go-rest.tsv"
    assert_contains "$dry_go_rest" "-timeout=15m"

    dry_go_app=$(clean_make -f "$mf" -n ci-go-app SHARD=1/4)
    assert_contains "$dry_go_app" "--weights scripts/ci-weights/go-app.tsv"
    assert_contains "$dry_go_app" "-timeout=15m"

    dry_go_drive=$(clean_make -f "$mf" -n ci-go-drive SHARD=1/2)
    assert_contains "$dry_go_drive" "--weights scripts/ci-weights/go-drive.tsv"
    assert_contains "$dry_go_drive" "-timeout=15m"

    dry_go_app_nightly=$(clean_make -f "$mf" -n ci-go-app SHARD=1/4 GO_TEST_TIMEOUT=30m)
    assert_contains "$dry_go_app_nightly" "-timeout=30m"

    local go_vet_job go_app_job go_drive_job go_rest_job all_go_job nightly_wf nightly_body
    go_vet_job=$(extract_job_block "$ci_wf" "go-vet")
    go_app_job=$(extract_job_block "$ci_wf" "go-app")
    go_drive_job=$(extract_job_block "$ci_wf" "go-drive")
    go_rest_job=$(extract_job_block "$ci_wf" "go-rest")
    all_go_job=$(extract_job_block "$ci_wf" "all-go")
    nightly_wf="$root/.github/workflows/nightly-flake.yml"
    nightly_body=$(cat "$nightly_wf")

    assert_contains "$go_vet_job" "cache: false"
    assert_contains "$go_vet_job" "actions/cache/restore@v6"
    assert_contains "$go_vet_job" "actions/cache/save@v6"
    assert_contains "$go_vet_job" "github.ref == 'refs/heads/main'"
    assert_contains "$go_vet_job" "cache-hit != 'true'"
    assert_contains "$go_vet_job" "go-vet-build-"
    assert_contains "$go_vet_job" "GOCACHE:"
    assert_contains "$go_vet_job" "make ci-go-vet"

    assert_contains "$go_app_job" "timeout-minutes: 25"
    assert_contains "$go_drive_job" "timeout-minutes: 25"
    assert_contains "$go_rest_job" "timeout-minutes: 25"

    assert_contains "$all_go_job" "needs: [plan, go-vet, go-app, go-drive, go-rest]"
    assert_contains "$all_go_job" "EXPECTED: \${{ needs.plan.outputs.expected_go_jobs }}"

    local go_pattern
    go_pattern=$(printf '%s\n' "$all_go_job" | sed -nE "s/^[[:space:]]*PATTERN:[[:space:]]*'(.*)'[[:space:]]*$/\1/p")
    [[ -n $go_pattern ]] || fail "could not extract PATTERN from all-go"
    python3 -I - "$go_pattern" <<'PY' || fail "all-go PATTERN regex verification failed"
import re, sys

pattern = re.compile(sys.argv[1])

must_match = [
    "go-vet",
    *[f"go-app ({i}/4)" for i in range(1, 5)],
    *[f"go-drive ({i}/2)" for i in range(1, 3)],
    *[f"go-rest ({i}/4)" for i in range(1, 5)],
    "go-rest (1/1)",
]
must_not_match = [
    "plan",
    "all-go",
    "all-contract",
    "build-binaries",
    "e2e (1/10)",
    "report-main-flakes",
    "prune-ci-caches",
]

for name in must_match:
    assert pattern.search(name), f"PATTERN {sys.argv[1]!r} failed to match required job {name!r}"
for name in must_not_match:
    assert not pattern.search(name), f"PATTERN {sys.argv[1]!r} unexpectedly matched {name!r}"
PY

    assert_contains "$nightly_body" "GO_TEST_TIMEOUT=30m"
    assert_contains "$nightly_body" "scripts/e2e-shard --weights scripts/ci-weights/e2e.tsv"

    dry_web=$(clean_make -f "$mf" -n ci-contract-web)
    assert_contains "$dry_web" "npm --prefix web run check:api"
    assert_contains "$dry_web" "npm --prefix web run typecheck"
    assert_contains "$dry_web" "npm --prefix web exec -- oxlint --type-aware --deny-warnings web packages drive/tray"
    assert_contains "$dry_web" "npm --prefix web test"
    assert_not_contains "$dry_web" "go build"

    dry_artifacts=$(clean_make -f "$mf" -n ci-contract-artifacts)
    assert_contains "$dry_artifacts" "npm --prefix web run build"
    assert_contains "$dry_artifacts" "go build -tags webui -o outpost ./cmd/outpost"
    assert_contains "$dry_artifacts" "go run ./cmd/outpost openapi dump"
    assert_contains "$dry_artifacts" "go run ./cmd/outpost config docs"
    assert_contains "$dry_artifacts" "npm --prefix web run check:bundle"
    assert_contains "$dry_artifacts" "go run ./cmd/outpost-notices check"

    dry_artifacts_prebuilt=$(clean_make -f "$mf" -n ci-contract-artifacts OUTPOST_PREBUILT=1)
    assert_not_contains "$dry_artifacts_prebuilt" "npm --prefix web run build"
    assert_not_contains "$dry_artifacts_prebuilt" "go build"
    assert_not_contains "$dry_artifacts_prebuilt" "go run ./cmd/outpost openapi dump"
    assert_not_contains "$dry_artifacts_prebuilt" "go run ./cmd/outpost config docs"
    assert_contains "$dry_artifacts_prebuilt" "./outpost openapi dump"
    assert_contains "$dry_artifacts_prebuilt" "./outpost config docs"
    assert_contains "$dry_artifacts_prebuilt" "npm --prefix web run check:bundle"
    assert_contains "$dry_artifacts_prebuilt" "go run ./cmd/outpost-notices check"
    assert_not_contains "$dry_artifacts_prebuilt" "npm --prefix web test"

    dry_mob_static=$(clean_make -f "$mf" -n ci-mobile-static)
    assert_contains "$dry_mob_static" "scripts/check-node-version"
    assert_contains "$dry_mob_static" "npm --prefix mobile run tokens:check"
    assert_contains "$dry_mob_static" "npm --prefix mobile run check:manifest"
    assert_contains "$dry_mob_static" "npm --prefix mobile run typecheck"
    assert_contains "$dry_mob_static" "oxlint --type-aware --deny-warnings"
    assert_contains "$dry_mob_static" "npm --prefix mobile run lint"
    assert_not_contains "$dry_mob_static" "npm --prefix mobile test"

    dry_mob_unit=$(clean_make -f "$mf" -n ci-mobile-unit)
    assert_contains "$dry_mob_unit" "npm --prefix mobile test"
    assert_not_contains "$dry_mob_unit" "--shard="

    dry_mob_unit_shard=$(clean_make -f "$mf" -n ci-mobile-unit SHARD=1/2)
    assert_contains "$dry_mob_unit_shard" "npm --prefix mobile test -- --shard=1/2"

    dry_mob_all=$(clean_make -f "$mf" -n ci-mobile-checks)
    assert_contains "$dry_mob_all" "npm --prefix mobile run typecheck"
    assert_contains "$dry_mob_all" "npm --prefix mobile run lint"
    assert_contains "$dry_mob_all" "npm --prefix mobile test"

    local dry_fmt dry_lint pre_pr_body
    dry_fmt=$(clean_make -f "$mf" -n fmt)
    assert_contains "$dry_fmt" "gofmt -s -w"
    assert_contains "$dry_fmt" "npm --prefix web exec -- oxfmt --write web packages drive/tray"
    assert_contains "$dry_fmt" "npm --prefix mobile exec -- oxfmt --write mobile"

    dry_lint=$(clean_make -f "$mf" -n lint)
    assert_contains "$dry_lint" "go vet ./..."
    assert_contains "$dry_lint" "golangci-lint run ./..."
    assert_contains "$dry_lint" "npm --prefix web exec -- oxlint --type-aware --deny-warnings web packages drive/tray"
    assert_contains "$dry_lint" "npm --prefix mobile exec -- oxlint --type-aware --deny-warnings mobile"
    assert_contains "$dry_lint" "npm --prefix mobile run lint"
    assert_contains "$dry_lint" "scripts/lint-scripts"
    assert_contains "$dry_lint" "actionlint"

    pre_pr_body=$(cat "$root/scripts/pre-pr")
    assert_not_contains "$pre_pr_body" "make fmt"
    assert_not_contains "$pre_pr_body" "gofmt -s -w"
    assert_not_contains "$pre_pr_body" "oxfmt --write"

    # Fail-closed verification targets reject missing/non-executable binaries and missing .vite manifests,
    # and accept a tar-extracted artifact with preserved +x bits and web/build/.vite metadata.
    local tmp_dir extracted_dir status
    tmp_dir="$scratch/prebuilt-check"
    extracted_dir="$scratch/prebuilt-extracted"
    mkdir -p "$tmp_dir" "$extracted_dir"
    status=0
    clean_make -f "$mf" -C "$tmp_dir" verify-prebuilt-binaries >/dev/null 2>&1 || status=$?
    ((status != 0)) || fail "verify-prebuilt-binaries should fail when binaries are missing"

    local bin
    for bin in outpost outpost-fakemail outpost-push-relay outpost-fakepush outpost-fakes3; do
        printf '#!/usr/bin/env bash\nexit 0\n' >"$tmp_dir/$bin"
    done
    status=0
    clean_make -f "$mf" -C "$tmp_dir" verify-prebuilt-binaries >/dev/null 2>&1 || status=$?
    ((status != 0)) || fail "verify-prebuilt-binaries should fail when binaries lack +x"

    for bin in outpost outpost-fakemail outpost-push-relay outpost-fakepush outpost-fakes3; do
        chmod +x "$tmp_dir/$bin"
    done
    clean_make -f "$mf" -C "$tmp_dir" verify-prebuilt-binaries >/dev/null

    status=0
    clean_make -f "$mf" -C "$tmp_dir" verify-prebuilt-web >/dev/null 2>&1 || status=$?
    ((status != 0)) || fail "verify-prebuilt-web should fail when web/build/.vite is missing"

    mkdir -p "$tmp_dir/web/build/.vite"
    printf '{}\n' >"$tmp_dir/web/build/.vite/manifest.json"
    status=0
    clean_make -f "$mf" -C "$tmp_dir" verify-prebuilt-web >/dev/null 2>&1 || status=$?
    ((status != 0)) || fail "verify-prebuilt-web should fail when bundle-modules.json is missing"

    printf '{"chunks":{},"modules":{}}\n' >"$tmp_dir/web/build/.vite/bundle-modules.json"
    status=0
    clean_make -f "$mf" -C "$tmp_dir" verify-prebuilt-web >/dev/null 2>&1 || status=$?
    ((status != 0)) || fail "verify-prebuilt-web should fail when third-party-licenses.json is missing"

    printf '[{"name":"react","version":"19.3.1","identifier":"MIT"}]\n' >"$tmp_dir/web/build/.vite/third-party-licenses.json"
    clean_make -f "$mf" -C "$tmp_dir" verify-prebuilt-web >/dev/null

    # Makefile go-licenses targets reuse OUTPOST_GO_LICENSES_BIN when set and fall back to go run when unset.
    local dry_lic_default dry_lic_prebuilt
    dry_lic_default=$(clean_make -f "$mf" -n check-licenses)
    assert_contains "$dry_lic_default" "go run github.com/google/go-licenses/v2@v2.0.1 check"

    dry_lic_prebuilt=$(clean_make -f "$mf" -n check-licenses OUTPOST_GO_LICENSES_BIN=/tmp/fake-go-licenses)
    assert_contains "$dry_lic_prebuilt" 'CGO_ENABLED=0 "/tmp/fake-go-licenses" check'
    assert_contains "$dry_lic_prebuilt" 'CGO_ENABLED=0 GOFLAGS=-tags=webui "/tmp/fake-go-licenses" check'
    assert_not_contains "$dry_lic_prebuilt" "go run github.com/google/go-licenses/v2@v2.0.1"

    status=0
    clean_make -f "$mf" -C "$tmp_dir" check-licenses-push-relay OUTPOST_GO_LICENSES_BIN="$tmp_dir/missing-go-licenses" >/dev/null 2>&1 || status=$?
    ((status != 0)) || fail "check-licenses-push-relay should fail closed when OUTPOST_GO_LICENSES_BIN is missing"

    # Tar round-trip preserves executable bits and hidden web/build/.vite files.
    tar -C "$tmp_dir" -cf "$scratch/ci-binaries.tar" \
        outpost outpost-fakemail outpost-push-relay outpost-fakepush outpost-fakes3 web/build
    tar -C "$extracted_dir" -xf "$scratch/ci-binaries.tar"
    clean_make -f "$mf" -C "$extracted_dir" verify-prebuilt-binaries verify-prebuilt-web >/dev/null

    rm -f "$tmp_dir/outpost"
    status=0
    clean_make -f "$mf" -C "$tmp_dir" check-openapi OUTPOST_PREBUILT=1 >/dev/null 2>&1 || status=$?
    ((status != 0)) || fail "check-openapi OUTPOST_PREBUILT=1 should fail when ./outpost is missing"
    status=0
    clean_make -f "$mf" -C "$tmp_dir" check-config-docs OUTPOST_PREBUILT=1 >/dev/null 2>&1 || status=$?
    ((status != 0)) || fail "check-config-docs OUTPOST_PREBUILT=1 should fail when ./outpost is missing"
}

extract_step_run_script() {
    local wf=$1 step_name=$2
    awk -v step="$step_name" '
        $0 ~ "^[[:space:]]*-[[:space:]]*name:[[:space:]]*" step "[[:space:]]*$" { found=1; next }
        found && /^[[:space:]]*run:[[:space:]]*\|[[:space:]]*$/ { in_run=1; next }
        in_run {
            if ($0 ~ /^[[:space:]]*$/) { print ""; next }
            match($0, /^[[:space:]]*/)
            if (indent == 0) { indent = RLENGTH }
            if (RLENGTH < indent) { exit }
            print substr($0, indent + 1)
        }
    ' "$wf"
}

test_ci_plan_shadow_selection_and_gates() {
    local ci_wf="$root/.github/workflows/ci.yml"
    local dev_doc="$root/docs/development.md"
    [[ -f $ci_wf ]] || fail "missing $ci_wf"
    [[ -f $dev_doc ]] || fail "missing $dev_doc"

    # docs/development.md self-test list includes make test-ci-plan and make test-e2e-shard.
    local dev_body
    dev_body=$(cat "$dev_doc")
    assert_contains "$dev_body" "make test-ci-plan"
    assert_contains "$dev_body" "make test-e2e-shard"
    assert_not_contains "$dev_body" "make test-ci-docs-only"

    # Each main push gets its own concurrency group keyed by github.sha so a
    # later docs-only push cannot cancel a queued code push behind an active run.
    local ci_body
    ci_body=$(cat "$ci_wf")
    assert_contains "$ci_body" "group: ci-\${{ github.ref == 'refs/heads/main' && github.sha || github.ref }}"
    assert_contains "$ci_body" "cancel-in-progress: \${{ github.ref != 'refs/heads/main' }}"

    # Verify the plan job wiring, shadow default, and read-only fork-PR safety.
    local plan_job
    plan_job=$(extract_job_block "$ci_wf" "plan")
    assert_contains "$plan_job" "runs-on: ubuntu-latest"
    assert_contains "$plan_job" "timeout-minutes: 5"
    assert_contains "$plan_job" "fetch-depth: 0"
    assert_contains "$plan_job" "docs_only: \${{ steps.plan.outputs.docs_only }}"
    assert_contains "$plan_job" "run_mobile_native_ios: \${{ steps.plan.outputs.run_mobile_native_ios }}"
    assert_contains "$plan_job" "run_mobile_native_android: \${{ steps.plan.outputs.run_mobile_native_android }}"
    assert_not_contains "$plan_job" "run_mobile_native_tests"
    assert_contains "$plan_job" "expected_go_jobs: \${{ steps.plan.outputs.expected_go_jobs }}"
    assert_contains "$plan_job" "expected_contract_jobs: \${{ steps.plan.outputs.expected_contract_jobs }}"
    assert_contains "$plan_job" "expected_e2e_shards: \${{ steps.plan.outputs.expected_e2e_shards }}"
    assert_contains "$plan_job" "shadow_mode_active: \${{ steps.plan.outputs.shadow_mode_active }}"
    assert_contains "$plan_job" "shadow_would_skip_jobs: \${{ steps.plan.outputs.shadow_would_skip_jobs }}"
    assert_contains "$plan_job" "BEFORE_SHA: \${{ github.event.before }}"
    assert_contains "$plan_job" "CI_PR_SELECTION_MODE: \${{ vars.CI_PR_SELECTION_MODE || 'shadow' }}"
    assert_contains "$plan_job" "scripts/ci-plan"
    assert_contains "$plan_job" "--shadow-plan-out"
    assert_contains "$plan_job" "name: ci-shadow-plan"
    assert_not_contains "$plan_job" ": write"

    # Verify all-go and all-contract `needs:` lists (excluding `plan`) stay
    # strictly in sync with their `JOB_CHECKS:` entries in both directions.
    local agg_job agg_block
    for agg_job in all-go all-contract; do
        agg_block=$(extract_job_block "$ci_wf" "$agg_job")
        python3 -I - "$agg_job" "$agg_block" <<'PY' || fail "$agg_job needs/JOB_CHECKS sync check failed"
import re, sys

job_name, block = sys.argv[1], sys.argv[2]
needs_m = re.search(r"^\s*needs:\s*\[([^\]]+)\]\s*$", block, re.MULTILINE)
assert needs_m, f"{job_name}: missing needs list"
needs_jobs = [item.strip() for item in needs_m.group(1).split(",") if item.strip()]
assert "plan" in needs_jobs, f"{job_name}: needs must include plan"
expected_suite_jobs = [j for j in needs_jobs if j != "plan"]

# Extract the YAML folded block for JOB_CHECKS: >-
lines = block.splitlines()
jc_lines = []
in_jc = False
jc_indent = 0
for line in lines:
    if not in_jc:
        m = re.match(r"^(\s*)JOB_CHECKS:\s*>-?\s*$", line)
        if m:
            in_jc = True
            jc_indent = len(m.group(1))
        continue
    if line.strip() == "":
        continue
    cur_indent = len(line) - len(line.lstrip(" "))
    if cur_indent <= jc_indent:
        break
    jc_lines.append(line.strip())

assert jc_lines, f"{job_name}: missing JOB_CHECKS entries"
found_jobs = []
for entry in jc_lines:
    m = re.fullmatch(
        r"([A-Za-z0-9_-]+):\$\{\{\s*needs\.plan\.outputs\.run_([a-z0-9_]+)\s*\}\}:\$\{\{\s*needs\.([A-Za-z0-9_-]+)\.result\s*\}\}",
        entry,
    )
    assert m, f"{job_name}: unexpected JOB_CHECKS entry {entry!r}"
    j_id, run_key, res_job = m.groups()
    assert j_id == res_job, f"{job_name}: mismatched job id {j_id!r} vs {res_job!r}"
    assert run_key == j_id.replace("-", "_"), f"{job_name}: run_{run_key} does not match {j_id}"
    found_jobs.append(j_id)

assert len(found_jobs) == len(set(found_jobs)), f"{job_name}: duplicate jobs in JOB_CHECKS"
assert found_jobs == expected_suite_jobs, (
    f"{job_name}: JOB_CHECKS jobs {found_jobs} != needs minus plan {expected_suite_jobs}"
)
PY
    done

    # all-contract shadow-plan download must guard planner-gated jobs so legitimately
    # skipped mobile native / Drive jobs in shadow mode do not trigger shadow audit.
    local all_contract_block
    all_contract_block=$(extract_job_block "$ci_wf" "all-contract")
    assert_contains "$all_contract_block" "needs.plan.outputs.run_mobile_native_ios == 'true' && needs.mobile-native-ios.result != 'success'"
    assert_contains "$all_contract_block" "needs.plan.outputs.run_mobile_native_android == 'true' && needs.mobile-native-android.result != 'success'"
    assert_contains "$all_contract_block" "needs.plan.outputs.run_drive_checks == 'true' && needs.drive-checks.result != 'success'"
    assert_contains "$all_contract_block" "needs.plan.outputs.run_drive_macos_checks == 'true' && needs.drive-macos-checks.result != 'success'"

    # Every heavy job must depend on plan and gate on its own run_<job> == 'true'.
    local job job_key job_block
    for job in \
        go-vet go-app go-drive go-rest \
        build-binaries contract-scripts contract-web contract-checks \
        e2e \
        mobile-checks mobile-unit mobile-integration mobile-native-ios mobile-native-android \
        drive-checks drive-macos-checks; do
        job_key=${job//-/_}
        job_block=$(extract_job_block "$ci_wf" "$job")
        [[ -n $job_block ]] || fail "missing job '$job' in $ci_wf"
        assert_contains "$job_block" "plan"
        assert_contains "$job_block" "needs.plan.outputs.run_${job_key} == 'true'"
    done

    # report-main-flakes skips on docs-only pushes to main, but still reports if plan fails on main.
    local report_flakes_job
    report_flakes_job=$(extract_job_block "$ci_wf" "report-main-flakes")
    assert_contains "$report_flakes_job" "!(needs.plan.result == 'success' && needs.plan.outputs.docs_only == 'true')"

    local flake_art flake_bin flake_out
    flake_art="$scratch/report-flakes-plan-fail"
    flake_bin="$scratch/report-flakes-plan-gh-bin"
    mkdir -p "$flake_art" "$flake_bin"
    cat >"$flake_bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ ${1:-} == issue && ${2:-} == list ]]; then
    printf '[]\n'
    exit 0
fi
printf 'unexpected gh call in report-flakes dry-run: %s\n' "$*" >&2
exit 1
EOF
    chmod +x "$flake_bin/gh"

    flake_out=$(
        PATH="$flake_bin:$PATH" \
        env -u GITHUB_REPOSITORY -u GITHUB_RUN_ID -u GITHUB_SHA -u GITHUB_SERVER_URL -u GH_TOKEN -u GITHUB_TOKEN \
            "$root/scripts/report-flakes" \
            --dry-run \
            --artifacts-dir "$flake_art" \
            --repo "tumbleweedlabs/outpost" \
            --run-id "999998" \
            --sha "0123456789abcdef" \
            --job-result "plan=failure" \
            --job-result "build-binaries=skipped" \
            --job-result "e2e=skipped" 2>&1
    )
    assert_contains "$flake_out" "Flaky test: infra/plan"
    assert_not_contains "$flake_out" "infra/e2e/"

    # Extract and directly execute the real all-go and all-contract shell gates
    # against a stand-in `gh` CLI across docs-only, full, selective enforce,
    # shadow-miss warnings, planned-job-skipped failures, and plan failure.
    local go_gate contract_gate
    go_gate=$(extract_step_run_script "$ci_wf" "Every Go job passed")
    contract_gate=$(extract_step_run_script "$ci_wf" "Every contract job passed")
    [[ -n $go_gate ]] || fail "could not extract 'Every Go job passed' script from $ci_wf"
    [[ -n $contract_gate ]] || fail "could not extract 'Every contract job passed' script from $ci_wf"

    local fake_bin="$scratch/fake-gh-bin"
    mkdir -p "$fake_bin"
    cat >"$fake_bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${FAKE_GH_EXIT:-} && ${FAKE_GH_EXIT} != 0 ]]; then
    exit "$FAKE_GH_EXIT"
fi
printf '%s' "${FAKE_GH_OUTPUT:-}"
EOF
    chmod +x "$fake_bin/gh"

    run_gate_out() {
        local gate_script=$1 expected=$2 plan_res=$3 docs_only=$4 job_checks=$5 gh_out=$6 gh_exit=${7:-0} shadow_active=${8:-false} shadow_skip=${9:-} summary_path=${10:-} audit_dir=${11:-}
        PATH="$fake_bin:$PATH" \
            GITHUB_REPOSITORY="tumbleweedlabs/outpost" \
            GITHUB_RUN_ID="12345" \
            GITHUB_STEP_SUMMARY="$summary_path" \
            SHADOW_AUDIT_DIR="$audit_dir" \
            PATTERN="dummy" \
            PLAN_RESULT="$plan_res" \
            PLAN_SCOPE="test" \
            DOCS_ONLY="$docs_only" \
            EXPECTED="$expected" \
            SHADOW_MODE_ACTIVE="$shadow_active" \
            SHADOW_WOULD_SKIP_JOBS="$shadow_skip" \
            SHADOW_SUMMARY="focused (preview)" \
            JOB_CHECKS="$job_checks" \
            FAKE_GH_OUTPUT="$gh_out" \
            FAKE_GH_EXIT="$gh_exit" \
            bash -euo pipefail -c "$gate_script" 2>&1
    }

    run_gate() {
        local status=0
        run_gate_out "$@" >/dev/null 2>&1 || status=$?
        printf '%d' "$status"
    }

    local go_all_green go_all_skipped contract_all_green contract_core_green contract_all_skipped
    go_all_green=$(printf 'success go-vet\nsuccess go-app (1/4)\nsuccess go-app (2/4)\nsuccess go-app (3/4)\nsuccess go-app (4/4)\nsuccess go-drive (1/2)\nsuccess go-drive (2/2)\nsuccess go-rest (1/4)\nsuccess go-rest (2/4)\nsuccess go-rest (3/4)\nsuccess go-rest (4/4)\n')
    go_all_skipped=$(printf 'skipped go-vet\nskipped go-app (1/0)\nskipped go-drive (1/0)\nskipped go-rest (1/0)\n')
    contract_all_green=$(printf 'success build-binaries\nsuccess contract-scripts\nsuccess contract-web\nsuccess contract-checks\nsuccess mobile-checks\nsuccess mobile-unit (1/2)\nsuccess mobile-unit (2/2)\nsuccess mobile-integration\nsuccess mobile-native-ios\nsuccess mobile-native-android\nsuccess drive-checks\nsuccess drive-macos-checks\nsuccess e2e (1/10)\nsuccess e2e (2/10)\nsuccess e2e (3/10)\nsuccess e2e (4/10)\nsuccess e2e (5/10)\nsuccess e2e (6/10)\nsuccess e2e (7/10)\nsuccess e2e (8/10)\nsuccess e2e (9/10)\nsuccess e2e (10/10)\n')
    contract_core_green=$(printf 'success build-binaries\nsuccess contract-scripts\nsuccess contract-web\nsuccess contract-checks\nsuccess mobile-checks\nsuccess mobile-unit (1/2)\nsuccess mobile-unit (2/2)\nsuccess mobile-integration\nskipped mobile-native-ios\nskipped mobile-native-android\nskipped drive-checks\nskipped drive-macos-checks\nsuccess e2e (1/10)\nsuccess e2e (2/10)\nsuccess e2e (3/10)\nsuccess e2e (4/10)\nsuccess e2e (5/10)\nsuccess e2e (6/10)\nsuccess e2e (7/10)\nsuccess e2e (8/10)\nsuccess e2e (9/10)\nsuccess e2e (10/10)\n')
    contract_all_skipped=$(printf 'skipped build-binaries\nskipped contract-scripts\nskipped contract-web\nskipped contract-checks\nskipped e2e (1/0)\n')

    local go_checks_full go_checks_docs go_checks_focused go_checks_fail
    go_checks_full="go-vet:true:success go-app:true:success go-drive:true:success go-rest:true:success"
    go_checks_docs="go-vet:false:skipped go-app:false:skipped go-drive:false:skipped go-rest:false:skipped"
    go_checks_focused="go-vet:true:success go-app:true:success go-drive:false:skipped go-rest:true:success"
    go_checks_fail="go-vet:true:success go-app:true:failure go-drive:true:success go-rest:true:success"

    local contract_checks_full contract_checks_core contract_checks_docs contract_checks_focused contract_checks_fail
    contract_checks_full="build-binaries:true:success contract-scripts:true:success contract-web:true:success contract-checks:true:success mobile-checks:true:success mobile-unit:true:success mobile-integration:true:success mobile-native-ios:true:success mobile-native-android:true:success drive-checks:true:success drive-macos-checks:true:success e2e:true:success"
    contract_checks_core="build-binaries:true:success contract-scripts:true:success contract-web:true:success contract-checks:true:success mobile-checks:true:success mobile-unit:true:success mobile-integration:true:success mobile-native-ios:false:skipped mobile-native-android:false:skipped drive-checks:false:skipped drive-macos-checks:false:skipped e2e:true:success"
    contract_checks_docs="build-binaries:false:skipped contract-scripts:false:skipped contract-web:false:skipped contract-checks:false:skipped mobile-checks:false:skipped mobile-unit:false:skipped mobile-integration:false:skipped mobile-native-ios:false:skipped mobile-native-android:false:skipped drive-checks:false:skipped drive-macos-checks:false:skipped e2e:false:skipped"
    contract_checks_focused="build-binaries:true:success contract-scripts:false:skipped contract-web:true:success contract-checks:true:success mobile-checks:false:skipped mobile-unit:false:skipped mobile-integration:false:skipped mobile-native-ios:false:skipped mobile-native-android:false:skipped drive-checks:false:skipped drive-macos-checks:false:skipped e2e:true:success"
    contract_checks_fail="build-binaries:true:success contract-scripts:true:success contract-web:true:success contract-checks:true:success mobile-checks:true:failure mobile-unit:true:success mobile-integration:true:success mobile-native-ios:false:skipped mobile-native-android:false:skipped drive-checks:false:skipped drive-macos-checks:false:skipped e2e:true:success"

    # 1. Docs-only path (EXPECTED=0) -> PASS when all skipped, FAIL on any run/fail/cancel/api error.
    assert_eq "$(run_gate "$go_gate" 0 success true "$go_checks_docs" "$go_all_skipped")" "0" "all-go docs-only must pass"
    assert_eq "$(run_gate "$go_gate" 0 success true "$go_checks_docs" "")" "0" "all-go docs-only empty gh api must pass"
    assert_eq "$(run_gate "$go_gate" 0 success true "$go_checks_docs" "$(printf 'skipped a\nfailure b\n')")" "1" "all-go docs-only with failed gh job must fail"
    assert_eq "$(run_gate "$go_gate" 0 success true "$go_checks_docs" "$go_all_skipped" 1)" "1" "all-go docs-only when gh api fails must fail"
    assert_eq "$(run_gate "$contract_gate" 0 success true "$contract_checks_docs" "$contract_all_skipped")" "0" "all-contract docs-only must pass"
    assert_eq "$(run_gate "$contract_gate" 0 success true "$contract_checks_docs" "$(printf 'success build-binaries\n')")" "1" "all-contract docs-only with unexpected green job must fail"

    # 2. Plan failure/cancellation -> ALWAYS FAIL even if everything else skipped.
    assert_eq "$(run_gate "$go_gate" 0 failure true "$go_checks_docs" "$go_all_skipped")" "1" "all-go must fail when plan failed"
    assert_eq "$(run_gate "$contract_gate" 0 cancelled true "$contract_checks_docs" "$contract_all_skipped")" "1" "all-contract must fail when plan cancelled"
    assert_eq "$(run_gate "$go_gate" "" success false "$go_checks_full" "$go_all_green")" "1" "all-go must fail on empty EXPECTED"

    # 3. Full balanced suite (11 / 22) and planner-gated core suite (18) -> PASS only when exact count matches and zero bad jobs.
    assert_eq "$(run_gate "$go_gate" 11 success false "$go_checks_full" "$go_all_green")" "0" "all-go full must pass"
    assert_eq "$(run_gate "$go_gate" 11 success false "$go_checks_full" "$(printf '%s\n' "$go_all_green" | sed '$d')")" "1" "all-go full with 10/11 green must fail"
    assert_eq "$(run_gate "$contract_gate" 22 success false "$contract_checks_full" "$contract_all_green")" "0" "all-contract full (22) must pass"
    assert_eq "$(run_gate "$contract_gate" 22 success false "$contract_checks_full" "$(printf '%s\n' "$contract_all_green" | sed '$d')")" "1" "all-contract full with 21/22 green must fail"
    assert_eq "$(run_gate "$contract_gate" 18 success false "$contract_checks_core" "$contract_core_green")" "0" "all-contract planner-gated core suite (18) must pass"
    assert_eq "$(run_gate "$contract_gate" 18 success false "${contract_checks_core/drive-checks:false:skipped/drive-checks:true:skipped}" "$contract_core_green")" "1" "all-contract must fail when planned drive-checks unexpectedly skipped"

    # 4. Selective enforce mode -> PASS when exact planned jobs pass & unplanned skip;
    #    FAIL if a planned job skipped or an unplanned job ran/cancelled.
    local go_focused_gh contract_focused_gh
    go_focused_gh=$(printf 'success go-vet\nsuccess go-app (1/4)\nsuccess go-app (2/4)\nsuccess go-app (3/4)\nsuccess go-app (4/4)\nskipped go-drive (1/0)\nsuccess go-rest (1/1)\n')
    assert_eq "$(run_gate "$go_gate" 6 success false "$go_checks_focused" "$go_focused_gh")" "0" "all-go selective enforce (6 jobs) must pass"
    assert_eq "$(run_gate "$go_gate" 6 success false "go-vet:true:success go-app:true:skipped go-drive:false:skipped go-rest:true:success" "$go_focused_gh")" "1" "all-go must fail if planned go-app was skipped"
    assert_eq "$(run_gate "$go_gate" 6 success false "go-vet:true:success go-app:true:success go-drive:false:success go-rest:true:success" "$go_focused_gh")" "1" "all-go must fail if unplanned go-drive ran"

    contract_focused_gh=$(printf 'success build-binaries\nskipped contract-scripts\nsuccess contract-web\nsuccess contract-checks\nskipped mobile-checks\nskipped mobile-unit (1/0)\nskipped mobile-integration\nskipped mobile-native-ios\nskipped mobile-native-android\nskipped drive-checks\nskipped drive-macos-checks\nsuccess e2e (1/2)\nsuccess e2e (2/2)\n')
    assert_eq "$(run_gate "$contract_gate" 5 success false "$contract_checks_focused" "$contract_focused_gh")" "0" "all-contract selective enforce (5 jobs) must pass"
    assert_eq "$(run_gate "$contract_gate" 5 success false "$contract_checks_focused" "$(printf '%s\ncancelled e2e (2/2)\n' "$(printf '%s\n' "$contract_focused_gh" | sed '$d')")")" "1" "all-contract must fail if planned e2e slice was cancelled"

    # 5. Shadow-mode miss audit: failure in a shadow-skipped job STILL fails the
    #    gate AND emits `::warning::SHADOW MISS:` + step summary entry!
    local shadow_sum="$scratch/shadow-miss-summary.md"
    : >"$shadow_sum"
    local shadow_out shadow_status=0
    shadow_out=$(run_gate_out "$go_gate" 11 success false "$go_checks_fail" "$(printf 'success go-vet\nfailure go-app (2/4)\n')" 0 true "go-vet,go-app,go-drive,go-rest" "$shadow_sum") || shadow_status=$?
    assert_eq "$shadow_status" "1" "all-go shadow miss must still fail gate"
    assert_contains "$shadow_out" "::warning::SHADOW MISS: 'go-app' failed in shadow run"
    assert_contains "$(cat "$shadow_sum")" "### Shadow Mode Miss Detected (all-go)"
    assert_contains "$(cat "$shadow_sum")" "- \`go-app\`"

    : >"$shadow_sum"
    shadow_status=0
    shadow_out=$(run_gate_out "$contract_gate" 18 success false "$contract_checks_fail" "$(printf 'success build-binaries\nfailure mobile-checks\n')" 0 true "mobile-checks,mobile-unit" "$shadow_sum") || shadow_status=$?
    assert_eq "$shadow_status" "1" "all-contract shadow miss must still fail gate"
    assert_contains "$shadow_out" "::warning::SHADOW MISS: 'mobile-checks' failed in shadow run"
    assert_contains "$(cat "$shadow_sum")" "### Shadow Mode Miss Detected (all-contract)"
    assert_contains "$(cat "$shadow_sum")" "- \`mobile-checks\`"

    # 6. Sub-job SHADOW MISS detection: when go-rest or e2e WOULD still run a
    #    subset in enforce mode, a failure in an UNSELECTED Go package or E2E
    #    spec MUST emit a SHADOW MISS warning + step summary entry!
    local audit_dir="$scratch/shadow-subjob-audit"
    mkdir -p "$audit_dir/plan" "$audit_dir/go-rest-failures" "$audit_dir/e2e-reports/ci-e2e-report-1"
    cat >"$audit_dir/plan/shadow-plan.json" <<'JSON'
{
  "shadow_mode_active": true,
  "shadow_scope": "focused",
  "shadow_selected_summary": "focused (go=6/11, contract=5/22, e2e=2/10)",
  "would_skip_jobs": ["go-drive", "mobile-checks"],
  "go_rest_planned": true,
  "go_rest_all": false,
  "go_rest_packages": ["github.com/tumbleweedlabs/outpost/internal/tasks"],
  "e2e_planned": true,
  "e2e_all": false,
  "e2e_specs": ["e2e/notes.e2e.ts", "e2e/drafts.e2e.ts"]
}
JSON
    printf 'github.com/tumbleweedlabs/outpost/internal/mail\n' >"$audit_dir/go-rest-failures/failed-packages-2.txt"
    cat >"$audit_dir/e2e-reports/ci-e2e-report-1/e2e-1.playwright.json" <<'JSON'
{
  "suites": [
    {
      "title": "calendar.e2e.ts",
      "file": "e2e/calendar.e2e.ts",
      "specs": [
        {
          "title": "loads calendar",
          "ok": false,
          "file": "e2e/calendar.e2e.ts",
          "tests": [{"status": "unexpected"}]
        }
      ]
    }
  ]
}
JSON

    : >"$shadow_sum"
    shadow_status=0
    shadow_out=$(run_gate_out "$go_gate" 11 success false "go-vet:true:success go-app:true:success go-drive:true:success go-rest:true:failure" "$(printf 'success go-vet\nfailure go-rest (2/4)\n')" 0 true "go-drive" "$shadow_sum" "$audit_dir") || shadow_status=$?
    assert_eq "$shadow_status" "1" "all-go package-level shadow miss must still fail gate"
    assert_contains "$shadow_out" "::warning::SHADOW MISS: go-rest package 'github.com/tumbleweedlabs/outpost/internal/mail' failed in shadow run"
    assert_contains "$(cat "$shadow_sum")" "### Shadow Mode Miss Detected (all-go)"
    assert_contains "$(cat "$shadow_sum")" "github.com/tumbleweedlabs/outpost/internal/mail"

    : >"$shadow_sum"
    shadow_status=0
    shadow_out=$(run_gate_out "$contract_gate" 18 success false "build-binaries:true:success contract-scripts:true:success contract-web:true:success contract-checks:true:success mobile-checks:true:success mobile-unit:true:success mobile-integration:true:success mobile-native-ios:false:skipped mobile-native-android:false:skipped drive-checks:false:skipped drive-macos-checks:false:skipped e2e:true:failure" "$(printf 'success build-binaries\nfailure e2e (1/10)\n')" 0 true "mobile-checks" "$shadow_sum" "$audit_dir") || shadow_status=$?
    assert_eq "$shadow_status" "1" "all-contract spec-level shadow miss must still fail gate"
    assert_contains "$shadow_out" "::warning::SHADOW MISS: e2e spec 'e2e/calendar.e2e.ts' failed in shadow run"
    assert_contains "$(cat "$shadow_sum")" "### Shadow Mode Miss Detected (all-contract)"
    assert_contains "$(cat "$shadow_sum")" "e2e/calendar.e2e.ts"
}

test_spec_1530_native_filters_and_prebuild_matrix() {
    local ci_wf="$root/.github/workflows/ci.yml"
    local e2e_wf="$root/.github/workflows/mobile-e2e.yml"
    local ci_ios_job ci_android_job e2e_detect_job
    ci_ios_job=$(extract_job_block "$ci_wf" "mobile-native-ios")
    ci_android_job=$(extract_job_block "$ci_wf" "mobile-native-android")
    e2e_detect_job=$(extract_job_block "$e2e_wf" "detect")

    # 1. Execute the real secondary native path filter script from mobile-e2e.yml
    #    against a throwaway git repo with cert-only, marker-only, fingerprint-only,
    #    and provenance-module PR commits (ci.yml gating is verified in scripts/ci-plan.test.sh).
    local e2e_filter_script
    e2e_filter_script=$(extract_step_run_script "$e2e_wf" "Detect mobile native, config, Maestro, or E2E harness PR changes")
    [[ -n $e2e_filter_script ]] || fail "could not extract detect change filter from $e2e_wf"

    local repo="$scratch/$current/repo"
    mkdir -p "$repo/mobile/certs" "$repo/mobile/scripts" "$repo/mobile/modules/outpost-build-provenance/ios" "$repo/mobile/src"
    git -C "$repo" init -q -b main
    git -C "$repo" config user.email test@example.test
    git -C "$repo" config user.name Test
    git -C "$repo" config commit.gpgsign false
    printf 'module.exports = {};\n' >"$repo/mobile/fingerprint.config.js"
    printf '{"schemaVersion":1,"nativeCompatVersion":1}\n' >"$repo/mobile/native-compat.json"
    printf -- '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n' >"$repo/mobile/certs/test-certificate.pem"
    printf 'export const ok = 1;\n' >"$repo/mobile/scripts/compute-fingerprint.mjs"
    printf 'let p = 1\n' >"$repo/mobile/modules/outpost-build-provenance/ios/Core.swift"
    printf 'export const app = 1;\n' >"$repo/mobile/src/App.tsx"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "initial"

    local base_sha gh_out p
    base_sha=$(git -C "$repo" rev-parse HEAD)
    gh_out="$scratch/$current/gh.out"

    # Cert, marker, fingerprint config, and provenance module PRs MUST trigger mobile-e2e.yml!
    for p in \
        "mobile/certs/test-certificate.pem" \
        "mobile/native-compat.json" \
        "mobile/fingerprint.config.js" \
        "mobile/modules/outpost-build-provenance/ios/Core.swift"; do
        printf '\n' >>"$repo/$p"
        git -C "$repo" add -A
        git -C "$repo" commit -q -m "touch $p"

        : >"$gh_out"
        (cd "$repo" && FAST_RUN="" GITHUB_OUTPUT="$gh_out" bash -euo pipefail -c "$e2e_filter_script" >/dev/null)
        assert_contains "$(cat "$gh_out")" "run=true" "mobile-e2e.yml detect filter must trigger on '$p'"

        git -C "$repo" reset -q --hard "$base_sha"
    done

    # Ordinary mobile/src/ edits still skip mobile-e2e.yml detect!
    printf '// js edit\n' >>"$repo/mobile/src/App.tsx"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "touch mobile/src/App.tsx"
    : >"$gh_out"
    (cd "$repo" && FAST_RUN="" GITHUB_OUTPUT="$gh_out" bash -euo pipefail -c "$e2e_filter_script" >/dev/null)
    assert_contains "$(cat "$gh_out")" "run=false" "mobile-e2e.yml detect filter should skip ordinary JS edit"
    git -C "$repo" reset -q --hard "$base_sha"

    # 2. ci.yml mobile-checks (ubuntu-latest) computes and uploads Linux dogfood
    #    fingerprints, mobile-native-ios (macos-26) exercises the iOS prebuild
    #    matrix + Linux-vs-macOS cross-OS parity + Swift tests, mobile-native-android
    #    (ubuntu-latest) exercises the Android prebuild matrix + Gradle tests,
    #    and vps-edge-build stays strictly restore-only on go-mod-*.
    local ci_mobile_checks_job ci_vps_edge_build_job
    ci_mobile_checks_job=$(extract_job_block "$ci_wf" "mobile-checks")
    ci_vps_edge_build_job=$(extract_job_block "$ci_wf" "vps-edge-build")

    assert_contains "$ci_mobile_checks_job" "mobile/scripts/compute-fingerprint.mjs --platform all --profile dogfood --json"
    assert_contains "$ci_mobile_checks_job" "OUTPOST_MOBILE_BUILD_CHANNEL=dogfood"
    assert_contains "$ci_mobile_checks_job" "OUTPOST_MOBILE_OTA_CERT_PATH=certs/test-certificate.pem"
    assert_contains "$ci_mobile_checks_job" "OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG=1"
    assert_contains "$ci_mobile_checks_job" "name: mobile-dogfood-fingerprints-linux"
    assert_contains "$ci_mobile_checks_job" "retention-days: 1"

    assert_contains "$ci_ios_job" "needs: [plan, mobile-checks]"
    assert_contains "$ci_ios_job" "!cancelled()"
    assert_contains "$ci_ios_job" "needs.plan.result == 'success'"
    assert_contains "$ci_ios_job" "needs.plan.outputs.run_mobile_native_ios == 'true'"
    assert_contains "$ci_ios_job" "needs.mobile-checks.result == 'success' || needs.mobile-checks.result == 'skipped'"
    assert_contains "$ci_ios_job" "name: mobile-dogfood-fingerprints-linux"
    assert_contains "$ci_ios_job" "linux-dogfood-fingerprints.json"
    assert_contains "$ci_ios_job" "cross-OS iOS fingerprint mismatch"
    assert_contains "$ci_ios_job" "cross-OS Android fingerprint mismatch"
    assert_contains "$ci_ios_job" "OUTPOST_MOBILE_BUILD_CHANNEL=dogfood"
    assert_contains "$ci_ios_job" "OUTPOST_MOBILE_OTA_CERT_PATH=certs/test-certificate.pem"
    assert_contains "$ci_ios_job" "mobile/certs/test-certificate.pem"
    assert_contains "$ci_ios_job" "OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG"
    assert_contains "$ci_ios_job" "OUTPOST_MOBILE_DOGFOOD_OTA"
    assert_contains "$ci_ios_job" "mobile/scripts/compute-fingerprint.mjs"
    assert_contains "$ci_ios_job" "createUpdatesResources.js"
    assert_contains "$ci_ios_job" "only-fingerprint"
    assert_contains "$ci_ios_job" "--dogfood-ota"
    assert_contains "$ci_ios_job" "--allow-test-ota-config"
    assert_contains "$ci_ios_job" "--expected-runtime-version"
    assert_contains "$ci_ios_job" "--fingerprint-file"
    assert_contains "$ci_ios_job" "--variant development"
    assert_contains "$ci_ios_job" "--variant production"
    assert_contains "$ci_ios_job" "mobile/modules/outpost-build-provenance/ios"

    assert_contains "$ci_android_job" "needs.plan.outputs.run_mobile_native_android == 'true'"
    assert_contains "$ci_android_job" "mobile/scripts/compute-fingerprint.mjs --platform android --profile dogfood --json"
    assert_contains "$ci_android_job" "createUpdatesResources.js"
    assert_contains "$ci_android_job" "--platform android"
    assert_contains "$ci_android_job" "--dogfood-ota"
    assert_contains "$ci_android_job" "--variant development"
    assert_contains "$ci_android_job" "--variant production"
    assert_contains "$ci_android_job" ":outpost-build-provenance:testDebugUnitTest"

    assert_contains "$ci_vps_edge_build_job" "go-mod-"
    assert_not_contains "$ci_vps_edge_build_job" "Save Go module cache"

    assert_contains "$e2e_detect_job" "mobile/fingerprint.config.js"
    assert_contains "$e2e_detect_job" "mobile/native-compat.json"
    assert_contains "$e2e_detect_job" "mobile/certs/"
}

test_nightly_flake_build_once_and_single_source_shards() {
    local nightly_wf="$root/.github/workflows/nightly-flake.yml"
    [[ -f $nightly_wf ]] || fail "missing $nightly_wf"

    local setup_job build_job go_app_job go_drive_job go_rest_job e2e_job mobile_job report_job
    setup_job=$(extract_job_block "$nightly_wf" "setup")
    build_job=$(extract_job_block "$nightly_wf" "build-binaries")
    go_app_job=$(extract_job_block "$nightly_wf" "go-app")
    go_drive_job=$(extract_job_block "$nightly_wf" "go-drive")
    go_rest_job=$(extract_job_block "$nightly_wf" "go-rest")
    e2e_job=$(extract_job_block "$nightly_wf" "e2e")
    mobile_job=$(extract_job_block "$nightly_wf" "mobile-checks")
    report_job=$(extract_job_block "$nightly_wf" "report-flakes")

    [[ -n $setup_job ]] || fail "nightly-flake.yml must define a setup job"
    [[ -n $build_job ]] || fail "nightly-flake.yml must define a build-binaries job"

    # Top-level env: defines the single source of truth for nightly shard counts
    # and stays synchronized with setup outputs, matrix jobs, and report-flakes.
    python3 -I - "$nightly_wf" <<'PY' || fail "nightly-flake.yml shard-count sync verification failed"
import re, sys

wf_text = open(sys.argv[1], encoding="utf-8").read()

# Extract top-level env: block.
m_env = re.search(r"^env:\n((?:  [^\n]*\n)+)", wf_text, re.MULTILINE)
assert m_env, "nightly-flake.yml must define a top-level env: block"
env_map = {}
for line in m_env.group(1).splitlines():
    stripped = line.strip()
    if not stripped or stripped.startswith("#"):
        continue
    k, v = stripped.split(":", 1)
    env_map[k.strip()] = v.strip().strip("'\"")

expected_counts = {
    "NIGHTLY_GO_APP_SHARDS": ("go-app", "go_app", "4"),
    "NIGHTLY_GO_DRIVE_SHARDS": ("go-drive", "go_drive", "2"),
    "NIGHTLY_GO_REST_SHARDS": ("go-rest", "go_rest", "4"),
    "NIGHTLY_E2E_SHARDS": ("e2e", "e2e", "10"),
}

for env_key, (job_id, out_prefix, want_count) in expected_counts.items():
    assert env_key in env_map, f"top-level env: missing {env_key}"
    assert env_map[env_key] == want_count, f"{env_key}: expected {want_count!r}, got {env_map[env_key]!r}"

    # Extract job block.
    m_job = re.search(
        rf"^  {re.escape(job_id)}:\n((?:    [^\n]*\n|\n)*)",
        wf_text,
        re.MULTILINE,
    )
    assert m_job, f"missing job block for {job_id}"
    job_block = m_job.group(0)

    # Job depends on setup and derives name, matrix, and SHARD from setup outputs.
    assert re.search(r"^\s*needs:\s*\[[^\]]*\bsetup\b[^\]]*\]", job_block, re.MULTILINE), (
        f"{job_id}: needs must include setup"
    )
    assert f"name: {job_id} (${{{{ matrix.slice }}}}/${{{{ needs.setup.outputs.{out_prefix}_shards }}}})" in job_block, (
        f"{job_id}: name must derive shard count from needs.setup.outputs.{out_prefix}_shards"
    )
    assert f"slice: ${{{{ fromJSON(needs.setup.outputs.{out_prefix}_matrix) }}}}" in job_block, (
        f"{job_id}: matrix.slice must derive from needs.setup.outputs.{out_prefix}_matrix"
    )
    assert f"SHARD: ${{{{ matrix.slice }}}}/${{{{ needs.setup.outputs.{out_prefix}_shards }}}}" in job_block, (
        f"{job_id}: Write shard status SHARD must derive from needs.setup.outputs.{out_prefix}_shards"
    )
    assert f"/{want_count}" not in job_block, (
        f"{job_id}: must not hardcode /{want_count} shard count"
    )

# Verify report-flakes derives every sharded suite's --expect-shards from setup
# outputs with top-level env fallback (never hardcoded numeric shard counts).
m_report = re.search(r"^  report-flakes:\n((?:    [^\n]*\n|\n)*)", wf_text, re.MULTILINE)
assert m_report, "missing report-flakes job"
report_block = m_report.group(0)

m_needs = re.search(r"^\s*needs:\s*\[([^\]]+)\]\s*$", report_block, re.MULTILINE)
assert m_needs, "report-flakes: missing needs list"
report_needs = [x.strip() for x in m_needs.group(1).split(",") if x.strip()]
for req in (
    "setup",
    "build-binaries",
    "go-app",
    "go-drive",
    "go-rest",
    "e2e",
    "mobile-checks",
    "mobile-native-ios",
    "mobile-native-android",
    "drive-checks",
    "drive-trixie-packaging",
    "drive-macos-checks",
):
    assert req in report_needs, f"report-flakes needs missing {req}"

for env_key, (job_id, out_prefix, want_count) in expected_counts.items():
    env_alias = out_prefix.upper() + "_SHARDS"
    assert (
        f"{env_alias}: ${{{{ needs.setup.outputs.{out_prefix}_shards || env.{env_key} }}}}"
        in report_block
    ), f"report-flakes must wire {env_alias} from needs.setup.outputs.{out_prefix}_shards with env.{env_key} fallback"
    assert f'--expect-shards "{job_id}={want_count}"' not in report_block, (
        f"report-flakes must not hardcode --expect-shards \"{job_id}={want_count}\""
    )
    assert f'--expect-shards "{job_id}=${{{out_prefix}_shards}}"' in report_block, (
        f"report-flakes must pass --expect-shards \"{job_id}=${{{out_prefix}_shards}}\""
    )

# Every NIGHTLY_*_SHARDS key defined in top-level env: must be tracked and synced,
# and every --expect-shards flag for a sharded suite must use its dynamic variable.
defined_shard_envs = {k for k in env_map if k.startswith("NIGHTLY_") and k.endswith("_SHARDS")}
assert defined_shard_envs == set(expected_counts.keys()), (
    f"unexpected NIGHTLY_*_SHARDS keys in top-level env: {sorted(defined_shard_envs)}"
)
seen_expect_suites = set()
for m_flag in re.finditer(r'--expect-shards\s+"([^"]+)"', report_block):
    spec = m_flag.group(1)
    suite, count_expr = spec.split("=", 1)
    seen_expect_suites.add(suite)
    if suite in {"go-app", "go-drive", "go-rest", "e2e"}:
        assert not count_expr.isdigit(), f"report-flakes hardcoded numeric --expect-shards {spec!r}"
for _, (job_id, _, _) in expected_counts.items():
    assert job_id in seen_expect_suites, f"report-flakes missing --expect-shards for {job_id}"
PY

    # setup job is lightweight (no checkout) and declares all 8 outputs.
    assert_not_contains "$setup_job" "actions/checkout"
    assert_contains "$setup_job" "go_app_shards:"
    assert_contains "$setup_job" "go_app_matrix:"
    assert_contains "$setup_job" "go_drive_shards:"
    assert_contains "$setup_job" "go_drive_matrix:"
    assert_contains "$setup_job" "go_rest_shards:"
    assert_contains "$setup_job" "go_rest_matrix:"
    assert_contains "$setup_job" "e2e_shards:"
    assert_contains "$setup_job" "e2e_matrix:"

    # build-binaries compiles web/build + all 5 Go binaries once and uploads nightly-binaries.
    assert_contains "$build_job" "make build-binary"
    assert_contains "$build_job" "verify-prebuilt-binaries"
    assert_contains "$build_job" "verify-prebuilt-web"
    assert_contains "$build_job" "nightly-binaries.tar"
    assert_contains "$build_job" "web/build"
    assert_contains "$build_job" "actions/upload-artifact@v7"
    assert_contains "$build_job" "name: nightly-binaries"

    # e2e runs inside the pinned Playwright container, consumes nightly-binaries,
    # and skips actions/setup-go, actions/setup-node, ms-playwright cache, and make.
    assert_contains "$e2e_job" "needs: [setup, build-binaries]"
    assert_contains "$e2e_job" "image: mcr.microsoft.com/playwright:v"
    assert_contains "$e2e_job" "actions/download-artifact@v8"
    assert_contains "$e2e_job" "name: nightly-binaries"
    assert_contains "$e2e_job" "test -x \"./\${bin}\""
    assert_not_contains "$e2e_job" "actions/setup-go"
    assert_not_contains "$e2e_job" "actions/setup-node"
    assert_not_contains "$e2e_job" "make build-binary"
    assert_not_contains "$e2e_job" "ms-playwright"

    # mobile-checks consumes nightly-binaries and skips actions/setup-go and go build.
    assert_contains "$mobile_job" "needs: [build-binaries]"
    assert_contains "$mobile_job" "actions/download-artifact@v8"
    assert_contains "$mobile_job" "name: nightly-binaries"
    assert_contains "$mobile_job" "OUTPOST_BIN:"
    assert_contains "$mobile_job" "OUTPOST_FAKEMAIL_BIN:"
    assert_contains "$mobile_job" "OUTPOST_PUSH_RELAY_BIN:"
    assert_contains "$mobile_job" "OUTPOST_FAKEPUSH_BIN:"
    assert_contains "$mobile_job" "OUTPOST_FAKES3_BIN:"
    assert_not_contains "$mobile_job" "actions/setup-go"
    assert_not_contains "$mobile_job" "go build"

    # report-flakes registers setup and build-binaries in --job-result.
    assert_contains "$report_job" "SETUP_RESULT: \${{ needs.setup.result }}"
    assert_contains "$report_job" "BUILD_BINARIES_RESULT: \${{ needs.build-binaries.result }}"
    assert_contains "$report_job" "--job-result \"setup=\${SETUP_RESULT}\""
    assert_contains "$report_job" "--job-result \"build-binaries=\${BUILD_BINARIES_RESULT}\""

    # Execute the real extracted setup script to verify output generation and validation.
    local setup_script report_script setup_out
    setup_script="$scratch/nightly-setup.sh"
    report_script="$scratch/nightly-report-flakes.sh"
    extract_step_run_script "$nightly_wf" "Publish nightly shard counts and matrices" >"$setup_script"
    extract_step_run_script "$nightly_wf" "Report nightly flakes" >"$report_script"
    [[ -s $setup_script ]] || fail "failed to extract Publish nightly shard counts and matrices script"
    [[ -s $report_script ]] || fail "failed to extract Report nightly flakes script"

    setup_out="$scratch/nightly-setup.out"
    : >"$setup_out"
    NIGHTLY_GO_APP_SHARDS=4 NIGHTLY_GO_DRIVE_SHARDS=2 NIGHTLY_GO_REST_SHARDS=4 NIGHTLY_E2E_SHARDS=10 \
        GITHUB_OUTPUT="$setup_out" bash -euo pipefail "$setup_script"
    local setup_body
    setup_body=$(cat "$setup_out")
    assert_contains "$setup_body" "go_app_shards=4"
    assert_contains "$setup_body" "go_app_matrix=[1,2,3,4]"
    assert_contains "$setup_body" "go_drive_shards=2"
    assert_contains "$setup_body" "go_drive_matrix=[1,2]"
    assert_contains "$setup_body" "go_rest_shards=4"
    assert_contains "$setup_body" "go_rest_matrix=[1,2,3,4]"
    assert_contains "$setup_body" "e2e_shards=10"
    assert_contains "$setup_body" "e2e_matrix=[1,2,3,4,5,6,7,8,9,10]"

    local bad_status=0
    NIGHTLY_GO_APP_SHARDS=0 NIGHTLY_GO_DRIVE_SHARDS=2 NIGHTLY_GO_REST_SHARDS=4 NIGHTLY_E2E_SHARDS=10 \
        GITHUB_OUTPUT="$scratch/nightly-setup-bad.out" bash -euo pipefail "$setup_script" >/dev/null 2>&1 || bad_status=$?
    ((bad_status != 0)) || fail "setup script must reject non-positive shard counts"

    # Execute the real extracted Report nightly flakes script end-to-end against
    # scripts/report-flakes (--dry-run via non-main REF) with a mocked gh CLI.
    local mock_bin="$scratch/nightly-gh-bin"
    mkdir -p "$mock_bin"
    cat >"$mock_bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ ${1:-} == issue && ${2:-} == list ]]; then
    printf '[]\n'
    exit 0
fi
printf 'unexpected gh call in nightly report-flakes dry-run: %s\n' "$*" >&2
exit 1
EOF
    chmod +x "$mock_bin/gh"

    write_ok_status() {
        local dir=$1 suite=$2 shard=$3 kind=${4:-infra}
        mkdir -p "$dir"
        printf '{"suite":"%s","shard":"%s","status":"success","exit_code":0,"kind":"%s"}\n' \
            "$suite" "$shard" "$kind" >"$dir/status.json"
    }

    # Case 1: Normal run using setup outputs — omit only the last shard of each
    # sharded suite so report-flakes verifies exact synchronized denominators.
    local art1="$scratch/nightly-art-sync"
    mkdir -p "$art1"
    local i
    for i in 1 2 3; do write_ok_status "$art1/flake-go-app-$i" "go-app" "$i/4" "go"; done
    write_ok_status "$art1/flake-go-drive-1" "go-drive" "1/2" "go"
    for i in 1 2 3; do write_ok_status "$art1/flake-go-rest-$i" "go-rest" "$i/4" "go"; done
    for i in 1 2 3 4 5 6 7 8 9; do write_ok_status "$art1/flake-e2e-$i" "e2e" "$i/10" "playwright"; done
    write_ok_status "$art1/flake-mobile-checks" "mobile-checks" "1/1" "infra"
    write_ok_status "$art1/flake-mobile-native-ios" "mobile-native-ios" "1/1" "infra"
    write_ok_status "$art1/flake-mobile-native-android" "mobile-native-android" "1/1" "infra"
    write_ok_status "$art1/flake-drive-checks" "drive-checks" "1/1" "infra"
    write_ok_status "$art1/flake-drive-trixie-packaging" "drive-trixie-packaging" "1/1" "infra"
    write_ok_status "$art1/flake-drive-macos-checks" "drive-macos-checks" "1/1" "infra"

    local out1 status1=0
    out1=$(
        cd "$root" &&
        PATH="$mock_bin:$PATH" \
        env -u GITHUB_REPOSITORY -u GITHUB_RUN_ID -u GITHUB_SHA -u GITHUB_SERVER_URL -u GH_TOKEN -u GITHUB_TOKEN \
            ARTIFACTS_DIR="$art1" \
            REPO="tumbleweedlabs/outpost" \
            RUN_ID="999991" \
            RUN_URL="https://github.com/tumbleweedlabs/outpost/actions/runs/999991" \
            SHA="0123456789abcdef" \
            REF="refs/heads/test-branch" \
            NIGHTLY_GO_APP_SHARDS=4 \
            NIGHTLY_GO_DRIVE_SHARDS=2 \
            NIGHTLY_GO_REST_SHARDS=4 \
            NIGHTLY_E2E_SHARDS=10 \
            SETUP_RESULT="success" \
            BUILD_BINARIES_RESULT="success" \
            GO_APP_RESULT="success" \
            GO_DRIVE_RESULT="success" \
            GO_REST_RESULT="success" \
            E2E_RESULT="success" \
            MOBILE_CHECKS_RESULT="success" \
            MOBILE_NATIVE_IOS_RESULT="success" \
            MOBILE_NATIVE_ANDROID_RESULT="success" \
            DRIVE_CHECKS_RESULT="success" \
            DRIVE_TRIXIE_PACKAGING_RESULT="success" \
            DRIVE_MACOS_CHECKS_RESULT="success" \
            GO_APP_SHARDS="4" \
            GO_DRIVE_SHARDS="2" \
            GO_REST_SHARDS="4" \
            E2E_SHARDS="10" \
            bash -euo pipefail "$report_script" 2>&1
    ) || status1=$?
    assert_eq "$status1" "0" "normal nightly report-flakes run should exit 0: $out1"
    assert_contains "$out1" "Flaky test: infra/go-app/4/4"
    assert_contains "$out1" "Flaky test: infra/go-drive/2/2"
    assert_contains "$out1" "Flaky test: infra/go-rest/4/4"
    assert_contains "$out1" "Flaky test: infra/e2e/10/10"

    # Case 2: Changing NIGHTLY_E2E_SHARDS flows from setup to report-flakes without hardcoded 10.
    local setup_custom="$scratch/nightly-setup-custom.out"
    : >"$setup_custom"
    NIGHTLY_GO_APP_SHARDS=4 NIGHTLY_GO_DRIVE_SHARDS=2 NIGHTLY_GO_REST_SHARDS=4 NIGHTLY_E2E_SHARDS=6 \
        GITHUB_OUTPUT="$setup_custom" bash -euo pipefail "$setup_script"
    local custom_e2e_shards
    custom_e2e_shards=$(sed -n 's/^e2e_shards=//p' "$setup_custom")
    assert_eq "$custom_e2e_shards" "6" "custom e2e shard count should propagate through setup"

    local art2="$scratch/nightly-art-custom"
    mkdir -p "$art2"
    for i in 1 2 3 4; do write_ok_status "$art2/flake-go-app-$i" "go-app" "$i/4" "go"; done
    for i in 1 2; do write_ok_status "$art2/flake-go-drive-$i" "go-drive" "$i/2" "go"; done
    for i in 1 2 3 4; do write_ok_status "$art2/flake-go-rest-$i" "go-rest" "$i/4" "go"; done
    for i in 1 2 3 4 5; do write_ok_status "$art2/flake-e2e-$i" "e2e" "$i/6" "playwright"; done
    write_ok_status "$art2/flake-mobile-checks" "mobile-checks" "1/1" "infra"
    write_ok_status "$art2/flake-mobile-native-ios" "mobile-native-ios" "1/1" "infra"
    write_ok_status "$art2/flake-mobile-native-android" "mobile-native-android" "1/1" "infra"
    write_ok_status "$art2/flake-drive-checks" "drive-checks" "1/1" "infra"
    write_ok_status "$art2/flake-drive-trixie-packaging" "drive-trixie-packaging" "1/1" "infra"
    write_ok_status "$art2/flake-drive-macos-checks" "drive-macos-checks" "1/1" "infra"

    local out2 status2=0
    out2=$(
        cd "$root" &&
        PATH="$mock_bin:$PATH" \
        env -u GITHUB_REPOSITORY -u GITHUB_RUN_ID -u GITHUB_SHA -u GITHUB_SERVER_URL -u GH_TOKEN -u GITHUB_TOKEN \
            ARTIFACTS_DIR="$art2" \
            REPO="tumbleweedlabs/outpost" \
            RUN_ID="999992" \
            RUN_URL="https://github.com/tumbleweedlabs/outpost/actions/runs/999992" \
            SHA="0123456789abcdef" \
            REF="refs/heads/test-branch" \
            NIGHTLY_GO_APP_SHARDS=4 \
            NIGHTLY_GO_DRIVE_SHARDS=2 \
            NIGHTLY_GO_REST_SHARDS=4 \
            NIGHTLY_E2E_SHARDS=6 \
            SETUP_RESULT="success" \
            BUILD_BINARIES_RESULT="success" \
            GO_APP_RESULT="success" \
            GO_DRIVE_RESULT="success" \
            GO_REST_RESULT="success" \
            E2E_RESULT="success" \
            MOBILE_CHECKS_RESULT="success" \
            MOBILE_NATIVE_IOS_RESULT="success" \
            MOBILE_NATIVE_ANDROID_RESULT="success" \
            DRIVE_CHECKS_RESULT="success" \
            DRIVE_TRIXIE_PACKAGING_RESULT="success" \
            DRIVE_MACOS_CHECKS_RESULT="success" \
            GO_APP_SHARDS="4" \
            GO_DRIVE_SHARDS="2" \
            GO_REST_SHARDS="4" \
            E2E_SHARDS="$custom_e2e_shards" \
            bash -euo pipefail "$report_script" 2>&1
    ) || status2=$?
    assert_eq "$status2" "0" "custom shard count run should exit 0: $out2"
    assert_contains "$out2" "Flaky test: infra/e2e/6/6"
    assert_not_contains "$out2" "infra/e2e/10/10"

    # Case 3: setup fails (empty outputs, sharded suites skipped) -> exits 0,
    # reports infra/setup cleanly without CLI argument errors or missing-shard noise.
    local art3="$scratch/nightly-art-setup-fail"
    mkdir -p "$art3"
    write_ok_status "$art3/flake-mobile-checks" "mobile-checks" "1/1" "infra"
    write_ok_status "$art3/flake-mobile-native-ios" "mobile-native-ios" "1/1" "infra"
    write_ok_status "$art3/flake-mobile-native-android" "mobile-native-android" "1/1" "infra"
    write_ok_status "$art3/flake-drive-checks" "drive-checks" "1/1" "infra"
    write_ok_status "$art3/flake-drive-trixie-packaging" "drive-trixie-packaging" "1/1" "infra"
    write_ok_status "$art3/flake-drive-macos-checks" "drive-macos-checks" "1/1" "infra"

    local out3 status3=0
    out3=$(
        cd "$root" &&
        PATH="$mock_bin:$PATH" \
        env -u GITHUB_REPOSITORY -u GITHUB_RUN_ID -u GITHUB_SHA -u GITHUB_SERVER_URL -u GH_TOKEN -u GITHUB_TOKEN \
            ARTIFACTS_DIR="$art3" \
            REPO="tumbleweedlabs/outpost" \
            RUN_ID="999993" \
            RUN_URL="https://github.com/tumbleweedlabs/outpost/actions/runs/999993" \
            SHA="0123456789abcdef" \
            REF="refs/heads/test-branch" \
            NIGHTLY_GO_APP_SHARDS=4 \
            NIGHTLY_GO_DRIVE_SHARDS=2 \
            NIGHTLY_GO_REST_SHARDS=4 \
            NIGHTLY_E2E_SHARDS=10 \
            SETUP_RESULT="failure" \
            BUILD_BINARIES_RESULT="success" \
            GO_APP_RESULT="skipped" \
            GO_DRIVE_RESULT="skipped" \
            GO_REST_RESULT="skipped" \
            E2E_RESULT="skipped" \
            MOBILE_CHECKS_RESULT="success" \
            MOBILE_NATIVE_IOS_RESULT="success" \
            MOBILE_NATIVE_ANDROID_RESULT="success" \
            DRIVE_CHECKS_RESULT="success" \
            DRIVE_TRIXIE_PACKAGING_RESULT="success" \
            DRIVE_MACOS_CHECKS_RESULT="success" \
            GO_APP_SHARDS="" \
            GO_DRIVE_SHARDS="" \
            GO_REST_SHARDS="" \
            E2E_SHARDS="" \
            bash -euo pipefail "$report_script" 2>&1
    ) || status3=$?
    assert_eq "$status3" "0" "setup failure must not trigger report-flakes CLI error: $out3"
    assert_contains "$out3" "Flaky test: infra/setup"
    assert_not_contains "$out3" "infra/go-app/"
    assert_not_contains "$out3" "infra/e2e/"

    # Case 4: setup fails with invalid/empty fallback env AND a non-skipped suite ->
    # safe numeric fallback prevents report-flakes from exiting 2.
    local art4="$scratch/nightly-art-fallback"
    mkdir -p "$art4"
    write_ok_status "$art4/flake-mobile-checks" "mobile-checks" "1/1" "infra"
    write_ok_status "$art4/flake-mobile-native-ios" "mobile-native-ios" "1/1" "infra"
    write_ok_status "$art4/flake-mobile-native-android" "mobile-native-android" "1/1" "infra"
    write_ok_status "$art4/flake-drive-checks" "drive-checks" "1/1" "infra"
    write_ok_status "$art4/flake-drive-trixie-packaging" "drive-trixie-packaging" "1/1" "infra"
    write_ok_status "$art4/flake-drive-macos-checks" "drive-macos-checks" "1/1" "infra"

    local out4 status4=0
    out4=$(
        cd "$root" &&
        PATH="$mock_bin:$PATH" \
        env -u GITHUB_REPOSITORY -u GITHUB_RUN_ID -u GITHUB_SHA -u GITHUB_SERVER_URL -u GH_TOKEN -u GITHUB_TOKEN \
            ARTIFACTS_DIR="$art4" \
            REPO="tumbleweedlabs/outpost" \
            RUN_ID="999994" \
            RUN_URL="https://github.com/tumbleweedlabs/outpost/actions/runs/999994" \
            SHA="0123456789abcdef" \
            REF="refs/heads/test-branch" \
            NIGHTLY_GO_APP_SHARDS="" \
            NIGHTLY_GO_DRIVE_SHARDS="bad" \
            NIGHTLY_GO_REST_SHARDS="0" \
            NIGHTLY_E2E_SHARDS="" \
            SETUP_RESULT="failure" \
            BUILD_BINARIES_RESULT="success" \
            GO_APP_RESULT="failure" \
            GO_DRIVE_RESULT="skipped" \
            GO_REST_RESULT="skipped" \
            E2E_RESULT="skipped" \
            MOBILE_CHECKS_RESULT="success" \
            MOBILE_NATIVE_IOS_RESULT="success" \
            MOBILE_NATIVE_ANDROID_RESULT="success" \
            DRIVE_CHECKS_RESULT="success" \
            DRIVE_TRIXIE_PACKAGING_RESULT="success" \
            DRIVE_MACOS_CHECKS_RESULT="success" \
            GO_APP_SHARDS="" \
            GO_DRIVE_SHARDS="" \
            GO_REST_SHARDS="" \
            E2E_SHARDS="" \
            bash -euo pipefail "$report_script" 2>&1
    ) || status4=$?
    assert_eq "$status4" "0" "empty/non-numeric shard counts must fall back safely without CLI exit 2: $out4"
    assert_contains "$out4" "Flaky test: infra/setup"
    assert_contains "$out4" "Flaky test: infra/go-app/1/1"

    # Case 5: build-binaries fails (setup succeeded, e2e and mobile-checks skipped) ->
    # exits 0, reports infra/build-binaries cleanly without e2e/mobile-checks shard noise.
    local art5="$scratch/nightly-art-build-fail"
    mkdir -p "$art5"
    for i in 1 2 3 4; do write_ok_status "$art5/flake-go-app-$i" "go-app" "$i/4" "go"; done
    for i in 1 2; do write_ok_status "$art5/flake-go-drive-$i" "go-drive" "$i/2" "go"; done
    for i in 1 2 3 4; do write_ok_status "$art5/flake-go-rest-$i" "go-rest" "$i/4" "go"; done
    write_ok_status "$art5/flake-mobile-native-ios" "mobile-native-ios" "1/1" "infra"
    write_ok_status "$art5/flake-mobile-native-android" "mobile-native-android" "1/1" "infra"
    write_ok_status "$art5/flake-drive-checks" "drive-checks" "1/1" "infra"
    write_ok_status "$art5/flake-drive-trixie-packaging" "drive-trixie-packaging" "1/1" "infra"
    write_ok_status "$art5/flake-drive-macos-checks" "drive-macos-checks" "1/1" "infra"

    local out5 status5=0
    out5=$(
        cd "$root" &&
        PATH="$mock_bin:$PATH" \
        env -u GITHUB_REPOSITORY -u GITHUB_RUN_ID -u GITHUB_SHA -u GITHUB_SERVER_URL -u GH_TOKEN -u GITHUB_TOKEN \
            ARTIFACTS_DIR="$art5" \
            REPO="tumbleweedlabs/outpost" \
            RUN_ID="999995" \
            RUN_URL="https://github.com/tumbleweedlabs/outpost/actions/runs/999995" \
            SHA="0123456789abcdef" \
            REF="refs/heads/test-branch" \
            NIGHTLY_GO_APP_SHARDS=4 \
            NIGHTLY_GO_DRIVE_SHARDS=2 \
            NIGHTLY_GO_REST_SHARDS=4 \
            NIGHTLY_E2E_SHARDS=10 \
            SETUP_RESULT="success" \
            BUILD_BINARIES_RESULT="failure" \
            GO_APP_RESULT="success" \
            GO_DRIVE_RESULT="success" \
            GO_REST_RESULT="success" \
            E2E_RESULT="skipped" \
            MOBILE_CHECKS_RESULT="skipped" \
            MOBILE_NATIVE_IOS_RESULT="success" \
            MOBILE_NATIVE_ANDROID_RESULT="success" \
            DRIVE_CHECKS_RESULT="success" \
            DRIVE_TRIXIE_PACKAGING_RESULT="success" \
            DRIVE_MACOS_CHECKS_RESULT="success" \
            GO_APP_SHARDS="4" \
            GO_DRIVE_SHARDS="2" \
            GO_REST_SHARDS="4" \
            E2E_SHARDS="10" \
            bash -euo pipefail "$report_script" 2>&1
    ) || status5=$?
    assert_eq "$status5" "0" "build-binaries failure should exit 0: $out5"
    assert_contains "$out5" "Flaky test: infra/build-binaries"
    assert_not_contains "$out5" "infra/e2e/"
    assert_not_contains "$out5" "infra/mobile-checks/"
}

test_rolling_go_caches_count1_and_cache_budget() {
    local ci_wf="$root/.github/workflows/ci.yml"
    local nightly_wf="$root/.github/workflows/nightly-flake.yml"
    local budget_doc="$root/.github/ci-cache-budget.md"
    local mf="$root/Makefile"
    [[ -f $ci_wf ]] || fail "missing $ci_wf"
    [[ -f $nightly_wf ]] || fail "missing $nightly_wf"
    [[ -f $budget_doc ]] || { fail "missing $budget_doc"; return; }
    [[ -f $mf ]] || fail "missing $mf"

    # Scrub MAKEFLAGS/MFLAGS/MAKEOVERRIDES so sub-make dry runs are clean.
    clean_make() {
        env -u MAKEFLAGS -u MFLAGS -u MAKEOVERRIDES -u OUTPOST_PREBUILT make "$@"
    }

    # Verify Makefile ci-go-{rest,app,drive} place -count=1 strictly before
    # $(GO_TEST_EXTRA) so nightly repeat counts (-count=N) override -count=1,
    # and ci-go-vet preserves both default and interop vet checks.
    local target dry_cmd
    for target in ci-go-rest ci-go-app ci-go-drive; do
        dry_cmd=$(clean_make -f "$mf" -n "$target" SHARD=1/2 GO_TEST_EXTRA="-shuffle=on -count=2")
        python3 -I - "$target" "$dry_cmd" <<'PY' || fail "$target -count=1 ordering check failed"
import sys

target, cmd = sys.argv[1], sys.argv[2]
idx_c1 = cmd.find("-count=1")
idx_extra = cmd.find("-shuffle=on -count=2")
assert idx_c1 != -1, f"{target}: missing -count=1 in dry-run command: {cmd!r}"
assert idx_extra != -1, f"{target}: missing GO_TEST_EXTRA in dry-run command: {cmd!r}"
assert idx_c1 < idx_extra, (
    f"{target}: -count=1 (pos {idx_c1}) must appear before GO_TEST_EXTRA (pos {idx_extra}): {cmd!r}"
)
PY
    done

    local dry_vet
    dry_vet=$(clean_make -f "$mf" -n ci-go-vet)
    assert_contains "$dry_vet" "go vet ./..."
    assert_contains "$dry_vet" "go vet -tags=interop ./internal/providersync/ ./internal/mail/ ./internal/app/"

    # Verify rolling per-profile Go build caches (vet, race, webui), disabled
    # overlapping setup-go caching, separate Go module restore, fork-PR-safe
    # restore-only PR behavior, and exact main-only saver uniqueness across
    # ci.yml and nightly-flake.yml.
    python3 -I - "$ci_wf" "$nightly_wf" <<'PY' || fail "rolling Go build cache contract check failed"
import re
import sys


def parse_jobs(wf_path):
    text = open(wf_path, encoding="utf-8").read()
    m_jobs = re.search(r"^jobs:\n", text, re.MULTILINE)
    assert m_jobs, f"{wf_path}: missing jobs:"
    body = text[m_jobs.end():]
    jobs = {}
    cur_name = None
    cur_lines = []
    for line in body.splitlines():
        if re.match(r"^[A-Za-z0-9_-]+:", line):
            break
        m = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if m:
            if cur_name is not None:
                jobs[cur_name] = "\n".join(cur_lines)
            cur_name = m.group(1)
            cur_lines = []
        elif cur_name is not None:
            cur_lines.append(line)
    if cur_name is not None:
        jobs[cur_name] = "\n".join(cur_lines)
    return jobs


def parse_steps(job_block):
    m_steps = re.search(r"^    steps:\s*$", job_block, re.MULTILINE)
    if not m_steps:
        return []
    tail = job_block[m_steps.end():]
    steps = []
    cur = None
    for line in tail.splitlines():
        if re.match(r"^    [A-Za-z0-9_-]+:", line):
            break
        if re.match(r"^      - ", line):
            if cur is not None:
                steps.append("\n".join(cur))
            cur = [line]
        elif cur is not None:
            cur.append(line)
    if cur is not None:
        steps.append("\n".join(cur))
    return steps


def step_field(step_text, key):
    m = re.search(rf"^\s+(?:-\s+)?{re.escape(key)}:\s*(.+?)\s*$", step_text, re.MULTILINE)
    return m.group(1).strip() if m else ""


ci_path, nightly_path = sys.argv[1], sys.argv[2]
workflows = {
    "ci.yml": parse_jobs(ci_path),
    "nightly-flake.yml": parse_jobs(nightly_path),
}

expected_rolling_jobs = {
    ("ci.yml", "go-vet"): ("go-vet-build-", "${{ runner.temp }}/go-vet-cache"),
    ("ci.yml", "go-app"): ("go-race-build-", "${{ runner.temp }}/go-race-cache"),
    ("ci.yml", "go-drive"): ("go-race-build-", "${{ runner.temp }}/go-race-cache"),
    ("ci.yml", "go-rest"): ("go-race-build-", "${{ runner.temp }}/go-race-cache"),
    ("ci.yml", "build-binaries"): ("go-webui-build-", "${{ runner.temp }}/go-webui-cache"),
    ("nightly-flake.yml", "build-binaries"): ("go-webui-build-", "${{ runner.temp }}/go-webui-cache"),
    ("nightly-flake.yml", "go-app"): ("go-race-build-", "${{ runner.temp }}/go-race-cache"),
    ("nightly-flake.yml", "go-drive"): ("go-race-build-", "${{ runner.temp }}/go-race-cache"),
    ("nightly-flake.yml", "go-rest"): ("go-race-build-", "${{ runner.temp }}/go-race-cache"),
}

for (wf_name, job_name), (build_prefix, gocache_path) in expected_rolling_jobs.items():
    assert job_name in workflows[wf_name], f"{wf_name}: missing job {job_name}"
    job_block = workflows[wf_name][job_name]
    steps = parse_steps(job_block)

    setup_go_steps = [s for s in steps if "uses: actions/setup-go@" in s]
    assert len(setup_go_steps) == 1, f"{wf_name}:{job_name}: expected 1 setup-go step, got {len(setup_go_steps)}"
    assert re.search(r"^\s+cache:\s*false\s*$", setup_go_steps[0], re.MULTILINE), (
        f"{wf_name}:{job_name}: actions/setup-go must set cache: false when using rolling caches"
    )

    # Fork-PR safety: never use combined actions/cache@v6 in rolling-cache jobs.
    combined_cache = [s for s in steps if re.search(r"uses:\s*actions/cache@", s)]
    assert not combined_cache, (
        f"{wf_name}:{job_name}: must use actions/cache/restore + main-only save, not actions/cache@"
    )

    restore_steps = [s for s in steps if "uses: actions/cache/restore@" in s]
    mod_restores = [
        s for s in restore_steps
        if step_field(s, "path") == "~/go/pkg/mod" and step_field(s, "key").startswith("go-mod-")
    ]
    assert len(mod_restores) == 1, (
        f"{wf_name}:{job_name}: expected 1 Go module restore step (~/go/pkg/mod, key go-mod-*), got {len(mod_restores)}"
    )

    build_restores = [
        s for s in restore_steps
        if step_field(s, "path") == gocache_path and step_field(s, "key").startswith(build_prefix)
    ]
    assert len(build_restores) == 1, (
        f"{wf_name}:{job_name}: expected 1 rolling build restore step ({gocache_path}, key {build_prefix}*), got {len(build_restores)}"
    )

    assert f"GOCACHE: {gocache_path}" in job_block, (
        f"{wf_name}:{job_name}: must export GOCACHE: {gocache_path}"
    )
    assert 'mkdir -p "$GOCACHE"' in job_block, (
        f"{wf_name}:{job_name}: must ensure GOCACHE directory exists before running Go commands"
    )

# Audit EVERY Go cache save step across ALL jobs in ci.yml and nightly-flake.yml
# to guarantee fork-PR safety, matrix shard pinning, and single-saver uniqueness.
savers_by_family = {}
for wf_name, jobs in workflows.items():
    for job_name, job_block in jobs.items():
        steps = parse_steps(job_block)
        is_matrix = bool(re.search(r"^\s+matrix:\s*$", job_block, re.MULTILINE))

        restore_key_by_id = {}
        for s in steps:
            if "uses: actions/cache/restore@" in s:
                sid = step_field(s, "id")
                if sid:
                    restore_key_by_id[sid] = step_field(s, "key")

        for s in steps:
            if "uses: actions/cache/save@" not in s:
                continue
            path = step_field(s, "path")
            if path != "~/go/pkg/mod" and "/go-" not in path:
                continue
            cond = step_field(s, "if")
            assert "github.ref == 'refs/heads/main'" in cond, (
                f"{wf_name}:{job_name}: Go cache save step must be main-only, got if={cond!r}"
            )
            assert "cache-hit != 'true'" in cond, (
                f"{wf_name}:{job_name}: Go cache save step must guard cache-hit != 'true', got if={cond!r}"
            )
            if is_matrix:
                assert "matrix.slice == 1" in cond, (
                    f"{wf_name}:{job_name}: matrix job Go cache save step must pin matrix.slice == 1, got if={cond!r}"
                )

            save_key = step_field(s, "key")
            m_ref = re.search(r"steps\.([A-Za-z0-9_-]+)\.outputs\.cache-primary-key", save_key)
            assert m_ref and m_ref.group(1) in restore_key_by_id, (
                f"{wf_name}:{job_name}: save key must reference matching restore step cache-primary-key, got {save_key!r}"
            )
            primary_key = restore_key_by_id[m_ref.group(1)]
            m_fam = re.match(r"^(go-(?:mod|vet-build|race-build|webui-build)-)", primary_key)
            assert m_fam, f"{wf_name}:{job_name}: unexpected Go cache key family {primary_key!r}"
            family = m_fam.group(1)
            savers_by_family.setdefault(family, []).append((wf_name, job_name))

expected_savers = {
    "go-mod-": [("ci.yml", "go-vet")],
    "go-vet-build-": [("ci.yml", "go-vet")],
    "go-race-build-": [("ci.yml", "go-app")],
    "go-webui-build-": [("ci.yml", "build-binaries")],
}
assert savers_by_family == expected_savers, (
    f"Go cache saver uniqueness mismatch:\n  got:      {savers_by_family}\n  expected: {expected_savers}"
)

# Verify every main rolling GOCACHE saver invokes scripts/gocache-trim prepare
# BEFORE its Go command, invokes scripts/gocache-trim prune AFTER its Go command,
# and guards WILL_SAVE_GOCACHE with the matching main-only/cache-hit condition.
rolling_saver_contracts = {
    "go-vet": (
        "make ci-go-vet",
        ("github.ref == 'refs/heads/main'", "steps.cache-build.outputs.cache-hit != 'true'"),
    ),
    "go-app": (
        "make ci-go-app",
        ("github.ref == 'refs/heads/main'", "matrix.slice == 1", "steps.cache-build.outputs.cache-hit != 'true'"),
    ),
    "build-binaries": (
        "make build-binary",
        ("github.ref == 'refs/heads/main'", "steps.cache-build.outputs.cache-hit != 'true'"),
    ),
    "vps-edge-build": (
        "go build -trimpath -buildvcs=false -tags webui",
        ("steps.cache-build.outputs.cache-hit != 'true'",),
    ),
}
for saver_job, (go_cmd, cond_tokens) in rolling_saver_contracts.items():
    jb = workflows["ci.yml"][saver_job]
    idx_prep = jb.find("scripts/gocache-trim prepare")
    idx_cmd = jb.find(go_cmd)
    idx_prune = jb.find("scripts/gocache-trim prune")
    assert idx_prep != -1 and idx_cmd != -1 and idx_prune != -1, (
        f"ci.yml:{saver_job}: missing prepare/cmd/prune sequence ({idx_prep}, {idx_cmd}, {idx_prune})"
    )
    assert idx_prep < idx_cmd < idx_prune, (
        f"ci.yml:{saver_job}: expected prepare ({idx_prep}) < {go_cmd!r} ({idx_cmd}) < prune ({idx_prune})"
    )
    m_will = re.search(r"^\s+WILL_SAVE_GOCACHE:\s*(.+)$", jb, re.MULTILINE)
    assert m_will, f"ci.yml:{saver_job}: missing WILL_SAVE_GOCACHE env guard"
    for tok in cond_tokens:
        assert tok in m_will.group(1), (
            f"ci.yml:{saver_job}: WILL_SAVE_GOCACHE ({m_will.group(1)!r}) missing {tok!r}"
        )

# Verify go-vet cleans stale modules on main go.sum misses so go-mod-Linux-* stays bounded.
go_vet_block = workflows["ci.yml"]["go-vet"]
m_will_mod = re.search(r"^\s+WILL_SAVE_MOD:\s*(.+)$", go_vet_block, re.MULTILINE)
assert m_will_mod, "ci.yml:go-vet: missing WILL_SAVE_MOD env guard"
assert "github.ref == 'refs/heads/main'" in m_will_mod.group(1) and "steps.cache-mod.outputs.cache-hit != 'true'" in m_will_mod.group(1), (
    f"ci.yml:go-vet: WILL_SAVE_MOD guard mismatch: {m_will_mod.group(1)!r}"
)
assert go_vet_block.find("go clean -modcache") < go_vet_block.find("make ci-go-vet"), (
    "ci.yml:go-vet: go clean -modcache must run before make ci-go-vet"
)

# Verify main-only prune-ci-caches job exists, stays main-only and non-fork,
# grants actions: write at job level, runs with continue-on-error, and invokes scripts/prune-ci-caches.
assert "prune-ci-caches" in workflows["ci.yml"], "ci.yml: missing prune-ci-caches job"
prune_job = workflows["ci.yml"]["prune-ci-caches"]
for needle in (
    "github.event_name == 'push'",
    "github.ref == 'refs/heads/main'",
    "github.repository == 'tumbleweedlabs/outpost'",
    "actions: write",
    "continue-on-error: true",
    "scripts/prune-ci-caches",
    "--prune-closed-prs",
):
    assert needle in prune_job, f"ci.yml:prune-ci-caches missing {needle!r}"

# Verify ZERO Linux (ubuntu-*) jobs across all workflows leave built-in
# actions/setup-go caching enabled (retiring duplicate setup-go-Linux-* caches),
# and drive-compat.yml reuses drive-checks' Rust cache read-only.
import glob
import os
wf_dir = os.path.dirname(ci_path)
for wf_file in sorted(glob.glob(os.path.join(wf_dir, "*.yml"))):
    wf_base = os.path.basename(wf_file)
    wf_jobs = parse_jobs(wf_file)
    for jname, jblock in wf_jobs.items():
        m_run = re.search(r"^\s+runs-on:\s*(.+)$", jblock, re.MULTILINE)
        runner = m_run.group(1).strip() if m_run else ""
        for step in parse_steps(jblock):
            if "ubuntu" in runner.lower() and "uses: actions/setup-go@" in step:
                assert re.search(r"^\s+cache:\s*false\s*$", step, re.MULTILINE), (
                    f"{wf_base}:{jname}: Linux setup-go step must set cache: false "
                    "(restore go-mod-Linux-* read-only instead of duplicating setup-go-Linux-*)"
                )
            if wf_base == "drive-compat.yml" and "uses: Swatinem/rust-cache@" in step:
                assert re.search(r"^\s+shared-key:\s*drive-checks\s*$", step, re.MULTILINE), (
                    f"drive-compat.yml:{jname}: rust-cache must set shared-key: drive-checks"
                )
                assert re.search(r'^\s+save-if:\s*"?false"?\s*$', step, re.MULTILINE), (
                    f"drive-compat.yml:{jname}: rust-cache must set save-if: \"false\" (restore-only)"
                )

# Cross-check every cache family in .github/ci-cache-budget.md that claims
# `prune-ci-caches` retention against SINGLE_FAMILY_PREFIXES in scripts/prune-ci-caches.
repo_root = os.path.dirname(os.path.dirname(wf_dir))
prune_script_text = open(os.path.join(repo_root, "scripts", "prune-ci-caches"), encoding="utf-8").read()
m_prefixes = re.search(r"SINGLE_FAMILY_PREFIXES\s*=\s*\((.*?)\)", prune_script_text, re.DOTALL)
assert m_prefixes, "scripts/prune-ci-caches: missing SINGLE_FAMILY_PREFIXES"
configured_prefixes = re.findall(r'"([^"]+)"', m_prefixes.group(1))
budget_text = open(os.path.join(repo_root, ".github", "ci-cache-budget.md"), encoding="utf-8").read()
for line in budget_text.splitlines():
    if "prune-ci-caches" not in line or not line.strip().startswith("|"):
        continue
    cells = [c.strip() for c in line.strip().strip("|").split("|")]
    if len(cells) < 5:
        continue
    col0 = cells[0]
    m_key = re.search(r"`([A-Za-z0-9._-]+)-\*`", col0)
    if m_key:
        expected_prefix = m_key.group(1) + "-"
        assert any(p.startswith(expected_prefix) for p in configured_prefixes), (
            f"ci-cache-budget.md row {col0!r} claims prune-ci-caches retention, "
            f"but no prefix starting with {expected_prefix!r} is in scripts/prune-ci-caches"
        )
    elif "Swatinem/rust-cache" in col0:
        assert "v0-rust-drive-checks-Linux-x64-" in configured_prefixes, (
            "scripts/prune-ci-caches missing v0-rust-drive-checks-Linux-x64-"
        )
    elif "setup-java" in col0:
        assert "setup-java-Linux-x64-gradle-" in configured_prefixes, (
            "scripts/prune-ci-caches missing setup-java-Linux-x64-gradle-"
        )
PY

    # Verify the repo-wide 10 GB cache capacity budget table accounts for every
    # active cache (including Spec #1513 additions minus retired Chromium cache)
    # and stays safely below GitHub Actions' 10.0 GB eviction cliff.
    python3 -I - "$budget_doc" <<'PY' || fail "repo-wide cache capacity budget check failed"
import math
import re
import sys

doc_path = sys.argv[1]
text = open(doc_path, encoding="utf-8").read()

# Extract Active Caches table rows between "## Active Caches" and the next "## ".
m_active = re.search(r"^## Active Caches\b.*?(?=^## |\Z)", text, re.MULTILINE | re.DOTALL)
assert m_active, f"{doc_path}: missing '## Active Caches' section"
active_section = m_active.group(0)

rows = []
reported_total = None
for line in active_section.splitlines():
    stripped = line.strip()
    if not stripped.startswith("|") or not stripped.endswith("|"):
        continue
    cells = [c.strip() for c in stripped.strip("|").split("|")]
    if len(cells) < 5:
        continue
    if cells[0].lower().startswith("cache") or all(set(c) <= {"-", ":"} for c in cells):
        continue
    budget_cell = cells[3].replace("**", "").strip()
    m_gb = re.fullmatch(r"([0-9]+(?:\.[0-9]+)?)\s*GB", budget_cell)
    assert m_gb, f"{doc_path}: invalid GB cell {cells[3]!r} in row {cells[0]!r}"
    gb = float(m_gb.group(1))
    assert math.isfinite(gb) and gb >= 0.0, f"{doc_path}: invalid numeric GB {gb}"
    label = cells[0].replace("**", "").strip()
    if label.lower().startswith("total"):
        reported_total = gb
    else:
        assert gb > 0.0, f"{doc_path}: active cache row {label!r} must have > 0 GB budget"
        rows.append((label, " | ".join(cells), gb))

assert rows, f"{doc_path}: Active Caches table has no data rows"
assert reported_total is not None, f"{doc_path}: Active Caches table missing Total row"

computed_total = round(sum(gb for _, _, gb in rows), 2)
assert abs(computed_total - reported_total) <= 0.01, (
    f"{doc_path}: Active Caches Total row ({reported_total:.2f} GB) != sum of rows ({computed_total:.2f} GB)"
)
assert computed_total <= 9.0, (
    f"{doc_path}: projected total cache footprint {computed_total:.2f} GB exceeds 9.00 GB safety ceiling under GitHub's 10 GB limit"
)

active_blob = "\n".join(row_text for _, row_text, _ in rows)
required_active_tokens = [
    "go-mod-",
    "go-vet-build-",
    "go-race-build-",
    "go-webui-build-",
    "setup-go-",
    "drive/tray/src-tauri",
    "npm-web-Linux-*",
    "cocoapods-",
    "release-amd64",
    "release-arm64",
    "push-relay-release.yml",
    "npm",
    "gradle",
    "maestro-cli-",
    "xcodegen-macos-",
    "perf-history-v1-main-",
]
for token in required_active_tokens:
    assert token in active_blob, f"{doc_path}: Active Caches table missing required cache token {token!r}"

# Verify Retired & Deferred section accounts for retired Chromium and overlapping setup-go caches.
m_retired = re.search(r"^## Retired & Deferred Caches\b.*?(?=^## |\Z)", text, re.MULTILINE | re.DOTALL)
assert m_retired, f"{doc_path}: missing '## Retired & Deferred Caches' section"
retired_section = m_retired.group(0)
for token in ("Chromium", "ms-playwright", "setup-go", "DerivedData"):
    assert token in retired_section, f"{doc_path}: Retired & Deferred Caches missing {token!r}"
PY
}

test_playwright_container_e2e_contracts_and_scripts() {
    local ci_wf="$root/.github/workflows/ci.yml"
    local nightly_wf="$root/.github/workflows/nightly-flake.yml"
    local pw_cfg="$root/web/playwright.config.ts"
    [[ -f $ci_wf ]] || fail "missing $ci_wf"
    [[ -f $nightly_wf ]] || fail "missing $nightly_wf"
    [[ -f $pw_cfg ]] || fail "missing $pw_cfg"

    local ci_e2e nightly_e2e
    ci_e2e=$(extract_job_block "$ci_wf" "e2e")
    nightly_e2e=$(extract_job_block "$nightly_wf" "e2e")
    [[ -n $ci_e2e ]] || fail "missing e2e job in $ci_wf"
    [[ -n $nightly_e2e ]] || fail "missing e2e job in $nightly_wf"

    # Verify playwright.config.ts retains full parallelism, 1 CI retry, and forbidOnly.
    local pw_cfg_body
    pw_cfg_body=$(cat "$pw_cfg")
    assert_contains "$pw_cfg_body" "fullyParallel: true"
    assert_contains "$pw_cfg_body" "forbidOnly: Boolean(process.env.CI)"
    assert_contains "$pw_cfg_body" "retries: process.env.CI ? 1 : 0"

    # Verify container config, zero apt/make/jq/runner.temp leaks, retired
    # Chromium cache, and Node/Playwright pin sync across both workflows.
    python3 -I - "$root" "$ci_e2e" "$nightly_e2e" <<'PY' || fail "Playwright container E2E contract check failed"
import json
import os
import re
import sys

root, ci_e2e, nightly_e2e = sys.argv[1], sys.argv[2], sys.argv[3]

with open(os.path.join(root, "web/package.json"), encoding="utf-8") as fh:
    web_pkg = json.load(fh)
pw_version = web_pkg["devDependencies"]["@playwright/test"]

with open(os.path.join(root, ".node-version"), encoding="utf-8") as fh:
    node_major = fh.read().strip().lstrip("v").split(".")[0]

expected_image = f"mcr.microsoft.com/playwright:v{pw_version}-noble"


def strip_comments(text: str) -> str:
    return "\n".join(
        line for line in text.splitlines() if not line.lstrip().startswith("#")
    )


for label, block in (("ci.yml", ci_e2e), ("nightly-flake.yml", nightly_e2e)):
    code = strip_comments(block)
    assert f"image: {expected_image}" in code, f"{label}: missing container image {expected_image}"
    assert re.search(r"options:.*--shm-size=", code), f"{label}: missing --shm-size in container.options"
    assert re.search(r"^\s*defaults:\s*$", code, re.MULTILINE), f"{label}: missing defaults.run.shell: bash"
    assert re.search(r"^\s*shell:\s*bash\s*$", code, re.MULTILINE), f"{label}: missing shell: bash"
    assert f"PLAYWRIGHT_CONTAINER_NODE_MAJOR: '{node_major}'" in code or f'PLAYWRIGHT_CONTAINER_NODE_MAJOR: "{node_major}"' in code or f"PLAYWRIGHT_CONTAINER_NODE_MAJOR: {node_major}" in code, (
        f"{label}: missing PLAYWRIGHT_CONTAINER_NODE_MAJOR={node_major}"
    )
    assert 'git config --global --add safe.directory "$GITHUB_WORKSPACE"' in code, (
        f"{label}: missing git safe.directory configuration"
    )
    assert "PLAYWRIGHT_WORKERS: 2" in code, f"{label}: must keep PLAYWRIGHT_WORKERS: 2"
    assert "npm --prefix web ci" in code, f"{label}: must run npm --prefix web ci directly"
    assert "scripts/e2e-shard" in code, f"{label}: must invoke scripts/e2e-shard directly"
    assert "${{ runner.temp }}" not in code, f"{label}: must not use host expression runner.temp inside container job"

    for forbidden_name, pat in (
        ("apt/apt-get", r"\bapt(-get)?\b"),
        ("make", r"\bmake\b"),
        ("jq", r"\bjq\b"),
        ("actions/setup-node", r"actions/setup-node@"),
        ("actions/setup-go", r"actions/setup-go@"),
        ("ms-playwright cache", r"ms-playwright"),
        ("playwright- cache key", r"key:\s*playwright-"),
        ("playwright install", r"playwright\s+install"),
        ("preflight-setup", r"preflight-setup"),
    ):
        assert not re.search(pat, code), f"{label}: forbidden {forbidden_name!r} found inside containerized e2e job"
PY

    # Execute the real extracted container environment + Node-major verification
    # step and Run Playwright E2E shard step for both ci.yml and nightly-flake.yml.
    local wf_label wf_block block_file env_script test_script
    for wf_label in ci nightly; do
        if [[ $wf_label == ci ]]; then
            wf_block=$ci_e2e
        else
            wf_block=$nightly_e2e
        fi
        block_file="$scratch/pw-${wf_label}-e2e-job.yml"
        env_script="$scratch/pw-${wf_label}-env.sh"
        test_script="$scratch/pw-${wf_label}-run.sh"
        printf '%s\n' "$wf_block" >"$block_file"

        extract_step_run_script "$block_file" "Configure container environment and verify Node version" >"$env_script"
        extract_step_run_script "$block_file" "Run Playwright E2E shard" >"$test_script"
        [[ -s $env_script ]] || fail "$wf_label: failed to extract container env step"
        [[ -s $test_script ]] || fail "$wf_label: failed to extract Run Playwright E2E shard step"

        # 1. Runtime Node-major assertion passes on Node 26 and fails on Node 24,
        #    while recording runner_temp and git safe.directory.
        local ws="$scratch/pw-${wf_label}-ws"
        local fake_bin="$scratch/pw-${wf_label}-bin"
        local fake_home="$scratch/pw-${wf_label}-home"
        local gh_out="$scratch/pw-${wf_label}-env.out"
        mkdir -p "$ws/scripts" "$fake_bin" "$fake_home"
        printf '26\n' >"$ws/.node-version"
        cat >"$fake_bin/node" <<'EOF'
#!/usr/bin/env bash
if [[ ${1:-} == "-v" ]]; then
    printf 'v%s.1.0\n' "${FAKE_NODE_MAJOR}"
elif [[ ${1:-} == "-p" ]]; then
    printf '%s\n' "${FAKE_NODE_MAJOR}"
else
    exit 1
fi
EOF
        chmod +x "$fake_bin/node"

        : >"$gh_out"
        (
            cd "$ws"
            HOME="$fake_home" \
                PATH="$fake_bin:$PATH" \
                FAKE_NODE_MAJOR=26 \
                PLAYWRIGHT_CONTAINER_NODE_MAJOR=26 \
                GITHUB_WORKSPACE="$ws" \
                RUNNER_TEMP="$scratch/pw-${wf_label}-temp" \
                GITHUB_OUTPUT="$gh_out" \
                bash -euo pipefail "$env_script" >/dev/null
        )
        assert_contains "$(cat "$gh_out")" "runner_temp=$scratch/pw-${wf_label}-temp"
        assert_contains "$(HOME="$fake_home" git config --global --get-all safe.directory)" "$ws"

        local node_mismatch_status=0
        (
            cd "$ws"
            HOME="$fake_home" \
                PATH="$fake_bin:$PATH" \
                FAKE_NODE_MAJOR=24 \
                PLAYWRIGHT_CONTAINER_NODE_MAJOR=26 \
                GITHUB_WORKSPACE="$ws" \
                RUNNER_TEMP="$scratch/pw-${wf_label}-temp" \
                GITHUB_OUTPUT="$gh_out" \
                bash -euo pipefail "$env_script" >/dev/null 2>&1
        ) || node_mismatch_status=$?
        ((node_mismatch_status != 0)) || fail "$wf_label: runtime Node check must fail when container Node major mismatches"

        # 2. Run Playwright E2E shard step fails fast if any prebuilt binary is missing,
        #    and forwards weights + planned specs cleanly when binaries are present.
        local shard_log="$scratch/pw-${wf_label}-shard.log"
        cat >"$ws/scripts/e2e-shard" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'ARGS:%s\n' "$*" >>"$SHARD_LOG"
printf 'JSON:%s\n' "${PLAYWRIGHT_JSON_OUTPUT_FILE:-}" >>"$SHARD_LOG"
EOF
        chmod +x "$ws/scripts/e2e-shard"

        # Missing binaries -> must fail fast without calling scripts/e2e-shard.
        : >"$shard_log"
        local missing_status=0
        (
            cd "$ws"
            SHARD_LOG="$shard_log" \
                RUNNER_TEMP="$scratch/pw-${wf_label}-temp" \
                GITHUB_OUTPUT="$scratch/pw-${wf_label}-run.out" \
                SLICE=2 \
                TOTAL_SHARDS=10 \
                E2E_SPECS="" \
                E2E_REPEAT=3 \
                bash -euo pipefail "$test_script" >/dev/null 2>&1
        ) || missing_status=$?
        ((missing_status != 0)) || fail "$wf_label: Run Playwright E2E shard must fail fast when prebuilt binaries are missing"
        [[ ! -s $shard_log ]] || fail "$wf_label: e2e-shard must not run when prebuilt binaries are missing"

        # Create all 5 prebuilt executable binaries and verify arguments + JSON path.
        local bin
        for bin in outpost outpost-fakemail outpost-push-relay outpost-fakepush outpost-fakes3; do
            printf '#!/usr/bin/env bash\nexit 0\n' >"$ws/$bin"
            chmod +x "$ws/$bin"
        done

        : >"$shard_log"
        : >"$scratch/pw-${wf_label}-run.out"
        (
            cd "$ws"
            SHARD_LOG="$shard_log" \
                RUNNER_TEMP="$scratch/pw-${wf_label}-temp" \
                GITHUB_OUTPUT="$scratch/pw-${wf_label}-run.out" \
                SLICE=2 \
                TOTAL_SHARDS=10 \
                E2E_SPECS="" \
                E2E_REPEAT=3 \
                bash -euo pipefail "$test_script" >/dev/null
        )
        local shard_out
        shard_out=$(cat "$shard_log")
        assert_contains "$shard_out" "--weights scripts/ci-weights/e2e.tsv"
        assert_contains "$shard_out" "2/10"
        assert_contains "$shard_out" "JSON:$scratch/pw-${wf_label}-temp/"
        assert_contains "$(cat "$scratch/pw-${wf_label}-run.out")" "exit_code=0"

        if [[ $wf_label == ci ]]; then
            assert_not_contains "$shard_out" "--only-specs"
            # With E2E_SPECS set (enforce mode), must forward --only-specs.
            : >"$shard_log"
            (
                cd "$ws"
                SHARD_LOG="$shard_log" \
                    RUNNER_TEMP="$scratch/pw-${wf_label}-temp" \
                    GITHUB_OUTPUT="$scratch/pw-${wf_label}-run.out" \
                    SLICE=1 \
                    TOTAL_SHARDS=2 \
                    E2E_SPECS="e2e/notes.e2e.ts,e2e/settings.e2e.ts" \
                    bash -euo pipefail "$test_script" >/dev/null
            )
            shard_out=$(cat "$shard_log")
            assert_contains "$shard_out" "--weights scripts/ci-weights/e2e.tsv --only-specs e2e/notes.e2e.ts,e2e/settings.e2e.ts 1/2"
        else
            assert_contains "$shard_out" "--repeat-each=3 --retries=0 --reporter=line,json"
        fi
    done
}

test_nightly_platform_parity_drive_trixie_and_mobile_native() {
    local nightly_wf="$root/.github/workflows/nightly-flake.yml"
    [[ -f $nightly_wf ]] || fail "missing $nightly_wf"

    local drive_job trixie_job ios_job android_job report_job
    drive_job=$(extract_job_block "$nightly_wf" "drive-checks")
    trixie_job=$(extract_job_block "$nightly_wf" "drive-trixie-packaging")
    ios_job=$(extract_job_block "$nightly_wf" "mobile-native-ios")
    android_job=$(extract_job_block "$nightly_wf" "mobile-native-android")
    report_job=$(extract_job_block "$nightly_wf" "report-flakes")

    [[ -n $drive_job ]] || fail "nightly-flake.yml must define drive-checks"
    [[ -n $trixie_job ]] || { fail "nightly-flake.yml must define drive-trixie-packaging"; return; }
    [[ -n $ios_job ]] || { fail "nightly-flake.yml must define mobile-native-ios"; return; }
    [[ -n $android_job ]] || { fail "nightly-flake.yml must define mobile-native-android"; return; }
    [[ -n $report_job ]] || fail "nightly-flake.yml must define report-flakes"

    # 1. Nightly drive-checks inherits expanded dual-Cargo-workspace Rust cache,
    #    native packaging host-install pins, fail-fast Docker fallback + glibc
    #    ceiling, and self-contained single Go binary setup (zero dependency on build-binaries).
    assert_not_contains "$drive_job" "build-binaries"
    assert_contains "$drive_job" "drive -> target"
    assert_contains "$drive_job" "drive/tray/src-tauri -> target"
    assert_contains "$drive_job" "CGO_ENABLED=0 go build -o \"\${bin_dir}/outpost\" ./cmd/outpost"
    assert_contains "$drive_job" "CGO_ENABLED=0 go build -o \"\${bin_dir}/outpost-fakes3\" ./cmd/outpost-fakes3"
    assert_contains "$drive_job" "OUTPOST_BIN=\${bin_dir}/outpost"
    assert_contains "$drive_job" "OUTPOST_FAKES3_BIN=\${bin_dir}/outpost-fakes3"
    assert_contains "$drive_job" "rpm"
    assert_contains "$drive_job" "squashfs-tools"
    assert_contains "$drive_job" "desktop-file-utils"
    assert_contains "$drive_job" "shellcheck"
    assert_contains "$drive_job" "libkf6coreaddons-dev"
    assert_contains "$drive_job" "libkf6kio-dev"
    assert_contains "$drive_job" "libkf6widgetsaddons-dev"
    assert_not_contains "$drive_job" "apt-cache show"
    assert_contains "$drive_job" "sha256sum -c -"
    assert_contains "$drive_job" "/usr/local/share/outpost-drive-ci/"
    assert_contains "$drive_job" 'OUTPOST_DRIVE_NO_DOCKER_FALLBACK: "1"'
    assert_contains "$drive_job" 'OUTPOST_DRIVE_MAX_GLIBC: "2.41"'
    assert_contains "$drive_job" "name: flake-drive-checks"

    # 2. Scheduled Debian trixie container packaging parity job runs off the PR
    #    critical path without OUTPOST_DRIVE_NO_DOCKER_FALLBACK or build-binaries.
    assert_contains "$trixie_job" "runs-on: ubuntu-latest"
    assert_not_contains "$trixie_job" "build-binaries"
    assert_not_contains "$trixie_job" "OUTPOST_DRIVE_NO_DOCKER_FALLBACK"
    assert_contains "$trixie_job" "drive/ci/linux-test-env.sh --no-fuse -- drive/ci/10-packaging.sh"
    assert_contains "$trixie_job" "name: flake-drive-trixie-packaging"

    # 3. Unconditional mobile-native-ios (macOS SwiftPM) and mobile-native-android
    #    (Linux Expo prebuild + manifest check + Gradle JVM unit tests).
    assert_contains "$ios_job" "runs-on: macos-26"
    assert_contains "$ios_job" "swift test --package-path mobile/modules/outpost-auth-store/ios"
    assert_contains "$ios_job" "swift test --package-path mobile/modules/outpost-push/ios"
    assert_contains "$ios_job" "swift test --package-path mobile/modules/outpost-tus/ios"
    assert_contains "$ios_job" "swift test --package-path mobile/modules/outpost-share/ios"
    assert_contains "$ios_job" "swift test --package-path mobile/modules/outpost-file-provider/ios"
    assert_contains "$ios_job" "swift test --package-path mobile/modules/outpost-background-refresh/ios"
    assert_contains "$ios_job" "swift test --package-path mobile/modules/outpost-build-provenance/ios"
    assert_not_contains "$ios_job" "gradlew"
    assert_contains "$ios_job" "name: flake-mobile-native-ios"

    assert_contains "$android_job" "runs-on: ubuntu-latest"
    assert_contains "$android_job" "actions/setup-node@v6"
    assert_contains "$android_job" "node-version-file: .node-version"
    assert_contains "$android_job" "actions/setup-java@v5"
    assert_contains "$android_job" "npm --prefix mobile ci"
    assert_contains "$android_job" "APP_VARIANT: production"
    assert_contains "$android_job" "npx expo prebuild --platform android --clean"
    assert_contains "$android_job" "node mobile/scripts/check-prebuilt-manifest.mjs --platform android --variant production"
    assert_contains "$android_job" "./gradlew --no-daemon :outpost-auth-store:testDebugUnitTest :outpost-push:testDebugUnitTest :outpost-tus:testDebugUnitTest :outpost-share:testDebugUnitTest :outpost-documents-provider:testDebugUnitTest :outpost-background-refresh:testDebugUnitTest :outpost-build-provenance:testDebugUnitTest"
    assert_not_contains "$android_job" "swift test"
    assert_contains "$android_job" "name: flake-mobile-native-android"

    # 4. Verify unconditional job headers (no job-level if: gating) and complete
    #    bidirectional registration of every nightly job in report-flakes.
    python3 -I - "$nightly_wf" <<'PY' || fail "nightly-flake.yml report-flakes registration completeness check failed"
import re
import sys

wf_text = open(sys.argv[1], encoding="utf-8").read()
m_jobs = re.search(r"^jobs:\n", wf_text, re.MULTILINE)
assert m_jobs, "missing jobs: section"
body = wf_text[m_jobs.end():]

jobs = {}
cur = None
buf = []
for line in body.splitlines():
    if re.match(r"^[A-Za-z0-9_-]+:", line):
        break
    m = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
    if m:
        if cur is not None:
            jobs[cur] = "\n".join(buf)
        cur = m.group(1)
        buf = []
    elif cur is not None:
        buf.append(line)
if cur is not None:
    jobs[cur] = "\n".join(buf)

for job_id in ("drive-checks", "drive-trixie-packaging", "mobile-native-ios", "mobile-native-android"):
    assert job_id in jobs, f"missing job {job_id}"
    header = jobs[job_id].split("\n    steps:", 1)[0]
    assert not re.search(r"^\s+if:", header, re.MULTILINE), (
        f"{job_id} must run unconditionally in nightly-flake.yml (unexpected job-level if:)"
    )
    assert not re.search(r"^\s+needs:", header, re.MULTILINE), (
        f"{job_id} must have zero dependency on setup/build-binaries (unexpected needs:)"
    )

report_block = jobs["report-flakes"]
m_needs = re.search(r"^\s*needs:\s*\[([^\]]+)\]\s*$", report_block, re.MULTILINE)
assert m_needs, "report-flakes missing needs:"
report_needs = [x.strip() for x in m_needs.group(1).split(",") if x.strip()]

all_non_reporter_jobs = [j for j in jobs if j != "report-flakes"]
assert set(report_needs) == set(all_non_reporter_jobs), (
    f"report-flakes needs mismatch:\n  needs: {sorted(report_needs)}\n  jobs:  {sorted(all_non_reporter_jobs)}"
)

for job_id in all_non_reporter_jobs:
    env_var = job_id.upper().replace("-", "_") + "_RESULT"
    assert f"{env_var}: ${{{{ needs.{job_id}.result }}}}" in report_block, (
        f"report-flakes missing {env_var}: ${{{{ needs.{job_id}.result }}}}"
    )
    assert f'--job-result "{job_id}=${{{env_var}}}"' in report_block, (
        f'report-flakes missing --job-result "{job_id}=${{{env_var}}}"'
    )

for suite in (
    "drive-checks",
    "drive-trixie-packaging",
    "drive-macos-checks",
    "mobile-native-ios",
    "mobile-native-android",
):
    assert f'--expect-shards "{suite}=1"' in report_block, (
        f'report-flakes missing --expect-shards "{suite}=1"'
    )
PY

    # 5. Execute the extracted Write shard status scripts for every new/updated
    #    nightly platform parity job to verify both success and setup-failure JSON.
    local job_id block_text block_file status_script status_dir
    for job_id in drive-checks drive-trixie-packaging mobile-native-ios mobile-native-android; do
        block_text=$(extract_job_block "$nightly_wf" "$job_id")
        block_file="$scratch/nightly-parity-${job_id}.yml"
        status_script="$scratch/nightly-parity-${job_id}-status.sh"
        printf '%s\n' "$block_text" >"$block_file"
        extract_step_run_script "$block_file" "Write shard status" >"$status_script"
        [[ -s $status_script ]] || fail "$job_id: failed to extract Write shard status script"

        status_dir="$scratch/nightly-parity-${job_id}-ok"
        ARTIFACT_DIR="$status_dir" JOB_STATUS="success" TEST_OUTCOME="success" TEST_EXIT_CODE="0" \
            bash -euo pipefail "$status_script"
        python3 -I - "$status_dir/status.json" "$job_id" <<'PY' || fail "$job_id success status.json invalid"
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
suite = sys.argv[2]
assert data["suite"] == suite, data
assert data["shard"] == "1/1", data
assert data["status"] == "success", data
assert data["exit_code"] == 0, data
assert data["log"] == f"{suite}.log", data
assert data["kind"] == "infra", data
PY

        status_dir="$scratch/nightly-parity-${job_id}-setup-fail"
        ARTIFACT_DIR="$status_dir" JOB_STATUS="failure" TEST_OUTCOME="skipped" TEST_EXIT_CODE="" \
            bash -euo pipefail "$status_script"
        python3 -I - "$status_dir/status.json" "$job_id" <<'PY' || fail "$job_id setup-failure status.json invalid"
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
suite = sys.argv[2]
assert data["suite"] == suite, data
assert data["shard"] == "1/1", data
assert data["status"] == "failure", data
assert data["exit_code"] is None, data
assert data["kind"] == "infra", data
PY
    done

    # 6. Execute the real extracted Report nightly flakes script to confirm
    #    missing/failing artifacts for drive-trixie-packaging, mobile-native-ios,
    #    and mobile-native-android are reported cleanly and never dropped.
    local report_script="$scratch/nightly-parity-report.sh"
    extract_step_run_script "$nightly_wf" "Report nightly flakes" >"$report_script"
    [[ -s $report_script ]] || fail "failed to extract Report nightly flakes script"

    local mock_bin="$scratch/nightly-parity-gh-bin"
    mkdir -p "$mock_bin"
    cat >"$mock_bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ ${1:-} == issue && ${2:-} == list ]]; then
    printf '[]\n'
    exit 0
fi
printf 'unexpected gh call in nightly parity report-flakes dry-run: %s\n' "$*" >&2
exit 1
EOF
    chmod +x "$mock_bin/gh"

    local art="$scratch/nightly-parity-art"
    mkdir -p "$art"
    local i
    for i in 1 2 3 4; do
        mkdir -p "$art/flake-go-app-$i"
        printf '{"suite":"go-app","shard":"%s/4","status":"success","exit_code":0,"kind":"go"}\n' "$i" >"$art/flake-go-app-$i/status.json"
    done
    for i in 1 2; do
        mkdir -p "$art/flake-go-drive-$i"
        printf '{"suite":"go-drive","shard":"%s/2","status":"success","exit_code":0,"kind":"go"}\n' "$i" >"$art/flake-go-drive-$i/status.json"
    done
    for i in 1 2 3 4; do
        mkdir -p "$art/flake-go-rest-$i"
        printf '{"suite":"go-rest","shard":"%s/4","status":"success","exit_code":0,"kind":"go"}\n' "$i" >"$art/flake-go-rest-$i/status.json"
    done
    for i in 1 2 3 4 5 6 7 8 9 10; do
        mkdir -p "$art/flake-e2e-$i"
        printf '{"suite":"e2e","shard":"%s/10","status":"success","exit_code":0,"kind":"playwright"}\n' "$i" >"$art/flake-e2e-$i/status.json"
    done
    for suite in mobile-checks drive-checks drive-macos-checks; do
        mkdir -p "$art/flake-${suite}"
        printf '{"suite":"%s","shard":"1/1","status":"success","exit_code":0,"kind":"infra"}\n' "$suite" >"$art/flake-${suite}/status.json"
    done
    # Simulate: drive-trixie-packaging failed with status.json, mobile-native-ios
    # crashed before uploading artifact, mobile-native-android failed with status.json.
    mkdir -p "$art/flake-drive-trixie-packaging" "$art/flake-mobile-native-android"
    printf '{"suite":"drive-trixie-packaging","shard":"1/1","status":"failure","exit_code":1,"log":"drive-trixie-packaging.log","kind":"infra"}\n' \
        >"$art/flake-drive-trixie-packaging/status.json"
    printf 'packaging error in trixie container\n' >"$art/flake-drive-trixie-packaging/drive-trixie-packaging.log"
    printf '{"suite":"mobile-native-android","shard":"1/1","status":"failure","exit_code":1,"log":"mobile-native-android.log","kind":"infra"}\n' \
        >"$art/flake-mobile-native-android/status.json"
    printf 'gradle unit test failed\n' >"$art/flake-mobile-native-android/mobile-native-android.log"

    local out status=0
    out=$(
        cd "$root" &&
        PATH="$mock_bin:$PATH" \
        env -u GITHUB_REPOSITORY -u GITHUB_RUN_ID -u GITHUB_SHA -u GITHUB_SERVER_URL -u GH_TOKEN -u GITHUB_TOKEN \
            ARTIFACTS_DIR="$art" \
            REPO="tumbleweedlabs/outpost" \
            RUN_ID="999996" \
            RUN_URL="https://github.com/tumbleweedlabs/outpost/actions/runs/999996" \
            SHA="0123456789abcdef" \
            REF="refs/heads/test-branch" \
            NIGHTLY_GO_APP_SHARDS=4 \
            NIGHTLY_GO_DRIVE_SHARDS=2 \
            NIGHTLY_GO_REST_SHARDS=4 \
            NIGHTLY_E2E_SHARDS=10 \
            SETUP_RESULT="success" \
            BUILD_BINARIES_RESULT="success" \
            GO_APP_RESULT="success" \
            GO_DRIVE_RESULT="success" \
            GO_REST_RESULT="success" \
            E2E_RESULT="success" \
            MOBILE_CHECKS_RESULT="success" \
            MOBILE_NATIVE_IOS_RESULT="failure" \
            MOBILE_NATIVE_ANDROID_RESULT="failure" \
            DRIVE_CHECKS_RESULT="success" \
            DRIVE_TRIXIE_PACKAGING_RESULT="failure" \
            DRIVE_MACOS_CHECKS_RESULT="success" \
            GO_APP_SHARDS="4" \
            GO_DRIVE_SHARDS="2" \
            GO_REST_SHARDS="4" \
            E2E_SHARDS="10" \
            bash -euo pipefail "$report_script" 2>&1
    ) || status=$?
    assert_eq "$status" "0" "nightly parity report-flakes dry-run should exit 0: $out"
    assert_contains "$out" "Flaky test: infra/drive-trixie-packaging/1/1"
    assert_contains "$out" "Flaky test: infra/mobile-native-ios/1/1"
    assert_contains "$out" "Flaky test: infra/mobile-native-android/1/1"
}

lint
run test_app_edge_noop_before_v104_and_ignores_prereleases
run test_app_edge_selects_oldest_supported_semver_within_12m_window
run test_server_edge_noop_before_mobile_tag_and_ignores_prereleases
run test_server_edge_selects_oldest_supported_mobile_tag_within_6m_window
run test_app_edge_executes_against_synthetic_repo_worktree_and_cleans_up
run test_server_edge_executes_against_synthetic_repo_worktree_and_cleans_up
run test_server_edge_executes_when_all_mobile_tags_predate_window
run test_cleans_up_worktree_even_when_integration_tests_fail
run test_reads_floor_from_compatibility_ts_and_validates_cli_args
run test_server_edge_builds_candidate_from_repo_when_no_bin_given
run test_app_edge_runs_maestro_compat_smoke_alongside_node_suite
run test_app_edge_maestro_only_forwards_flags_validates_args_and_cleans_up
run test_publish_release_workflow_rejects_non_server_tags
run test_release_workflows_wire_two_edge_compatibility_gates
run test_maestro_and_ci_workflows_wire_e2e_flakes_and_fakes3
run test_ci_build_binaries_artifact_and_prebuilt_targets
run test_ci_plan_shadow_selection_and_gates
run test_spec_1530_native_filters_and_prebuild_matrix
run test_nightly_flake_build_once_and_single_source_shards
run test_nightly_platform_parity_drive_trixie_and_mobile_native
run test_playwright_container_e2e_contracts_and_scripts
run test_rolling_go_caches_count1_and_cache_budget

if ((failures > 0)); then
    printf '%d test-mobile-compat test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "test-mobile-compat tests passed"
