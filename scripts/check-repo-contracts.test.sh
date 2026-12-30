#!/usr/bin/env bash
# Lints scripts/check-repo-contracts (and itself) and verifies every contract
# check against throwaway fixture repositories as well as the real repository.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/check-repo-contracts"

failures=0
fail() {
    echo "FAIL: $*" >&2
    failures=$((failures + 1))
}

assert_contains() {
    local hay=$1 needle=$2 msg=${3:-expected substring}
    [[ $hay == *"$needle"* ]] || fail "$msg: expected '$needle' in:\n$hay"
}

scratch=$(mktemp -d "${TMPDIR:-/tmp}/check-repo-contracts-test.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT

run() {
    local name=$1 before=$failures
    "$name"
    if ((failures == before)); then
        echo "PASS: $name"
    fi
}

lint() {
    if command -v shellcheck >/dev/null 2>&1; then
        shellcheck "$script" "${BASH_SOURCE[0]}"
    elif [[ -n ${CI:-} ]]; then
        echo "shellcheck is required in CI" >&2
        exit 1
    fi
}

test_unwired_script_test_rejected_and_wired_accepted() {
    local repo="$scratch/scripts-fixture"
    mkdir -p "$repo/scripts"
    printf '#!/usr/bin/env bash\nset -euo pipefail\necho ok\n' >"$repo/scripts/alpha.test.sh"
    printf '#!/usr/bin/env bash\nset -euo pipefail\necho ok\n' >"$repo/scripts/orphan.test.sh"
    cat >"$repo/Makefile" <<'MK'
test-alpha:
	scripts/alpha.test.sh

ci-contract-scripts:
	$(MAKE) -j2 test-alpha
MK

    local out status=0
    out=$("$script" --root "$repo" --only scripts 2>&1) || status=$?
    [[ $status -eq 1 ]] || fail "expected exit 1 for unwired orphan.test.sh, got $status"
    assert_contains "$out" "scripts/orphan.test.sh" "reports unwired script test"

    cat >"$repo/Makefile" <<'MK'
test-alpha:
	scripts/alpha.test.sh
	# comment inside recipe should not terminate recipe parsing
	scripts/orphan.test.sh

ci-contract-scripts:
	$(MAKE) -j2 test-alpha
MK
    out=$("$script" --root "$repo" --only scripts 2>&1) || fail "expected pass once orphan.test.sh is wired: $out"
    assert_contains "$out" "all checks passed" "passes when all script tests wired"
}

test_unmapped_script_routing_and_drift_rejected() {
    local repo="$scratch/routing-fixture"
    mkdir -p "$repo/scripts"
    cat >"$repo/Makefile" <<'MK'
ci-contract-scripts:
	@true
MK
    cat >"$repo/scripts/ci-plan" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
exec python3 -I - <<'PY'
STANDALONE_SCRIPT_PATTERNS = (
    "scripts/alpha*",
    "scripts/drift-only*",
)
PY
SH
    cat >"$repo/scripts/pre-pr" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
file=""
case "$file" in
    scripts/ci-plan | scripts/pre-pr)
        expand_full_coverage
        ;;
    mobile/*)
        case "$file" in
            mobile/scripts/foo*)
                has_go_candidates=1
                ;;
        esac
        ;;
    scripts/alpha* | scripts/pre-pr-only*)
        contract_scripts_selected=1
        ;;
    *)
        expand_full_coverage
        unknown_paths+=("$file")
        ;;
esac
SH
    printf '#!/usr/bin/env bash\necho ok\n' >"$repo/scripts/alpha"
    printf '#!/usr/bin/env bash\necho orphan\n' >"$repo/scripts/orphan-tool"

    local out status=0
    out=$("$script" --root "$repo" --only scripts 2>&1) || status=$?
    [[ $status -eq 1 ]] || fail "expected exit 1 for unmapped script and ci-plan/pre-pr drift, got $status"
    assert_contains "$out" "scripts/orphan-tool" "flags unmapped script under scripts/"
    assert_contains "$out" "scripts/drift-only*" "flags ci-plan standalone pattern missing from pre-pr"
    assert_contains "$out" "scripts/pre-pr-only*" "flags pre-pr standalone pattern missing from ci-plan"

    # Sync both routers to include scripts/orphan-tool and drop drift patterns.
    cat >"$repo/scripts/ci-plan" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
exec python3 -I - <<'PY'
STANDALONE_SCRIPT_PATTERNS = (
    "scripts/alpha*",
    "scripts/orphan-tool*",
)
PY
SH
    cat >"$repo/scripts/pre-pr" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
file=""
case "$file" in
    scripts/ci-plan | scripts/pre-pr)
        expand_full_coverage
        ;;
    scripts/alpha* | scripts/orphan-tool*)
        contract_scripts_selected=1
        ;;
    *)
        expand_full_coverage
        unknown_paths+=("$file")
        ;;
esac
SH
    out=$("$script" --root "$repo" --only scripts 2>&1) || fail "expected pass once script routing synced: $out"
    assert_contains "$out" "all checks passed" "passes when script routing is complete and synced"
}

test_unwired_mobile_native_module_rejected_and_wired_accepted() {
    local repo="$scratch/mobile-fixture"
    mkdir -p "$repo/mobile/modules/outpost-demo/ios" \
        "$repo/mobile/modules/outpost-demo/android/src/test" \
        "$repo/.github/workflows"
    printf '// swift-tools-version: 5.9\n' >"$repo/mobile/modules/outpost-demo/ios/Package.swift"
    printf 'class DemoTest {}\n' >"$repo/mobile/modules/outpost-demo/android/src/test/DemoTest.kt"
    # Commented-out workflow lines must NOT satisfy the check.
    cat >"$repo/.github/workflows/ci.yml" <<'YAML'
name: CI
# swift test --package-path mobile/modules/outpost-demo/ios
# :outpost-demo:testDebugUnitTest
YAML
    cp "$repo/.github/workflows/ci.yml" "$repo/.github/workflows/mobile-release.yml"

    local out status=0
    out=$("$script" --root "$repo" --only mobile-modules 2>&1) || status=$?
    [[ $status -eq 1 ]] || fail "expected exit 1 for unwired/commented mobile module, got $status"
    assert_contains "$out" "swift test --package-path mobile/modules/outpost-demo/ios" "reports missing iOS swift test"
    assert_contains "$out" ":outpost-demo:testDebugUnitTest" "reports missing Android gradle test"

    cat >"$repo/.github/workflows/ci.yml" <<'YAML'
name: CI
jobs:
  native:
    steps:
      - run: |
          swift test --package-path mobile/modules/outpost-demo/ios
          :outpost-demo:testDebugUnitTest
YAML
    cp "$repo/.github/workflows/ci.yml" "$repo/.github/workflows/mobile-release.yml"
    out=$("$script" --root "$repo" --only mobile-modules 2>&1) || fail "expected pass once mobile module wired: $out"
    assert_contains "$out" "all checks passed" "passes when mobile module wired in both workflows"
}

test_go_test_hygiene_rejects_sleep_and_timeout_before_open() {
    local repo="$scratch/go-fixture"
    mkdir -p "$repo/internal/sample" "$repo/internal/drive" "$repo/drive"
    cat >"$repo/internal/sample/bad_test.go" <<'GO'
package sample_test

import (
	"context"
	"testing"
	tpkg "time"
)

func TestBadAliasedSleep(t *testing.T) {
	tpkg.Sleep(10 * tpkg.Millisecond)
}

func TestBadTimeoutBeforeOpen(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*tpkg.Second)
	defer cancel()
	store := dbtest.Open(t)
	_ = store.Ping(ctx)
}

func TestBadLoopTimeoutBeforeOpen(t *testing.T) {
	for _, name := range []string{"a"} {
		_ = name
		ctx, cancel := context.WithTimeout(t.Context(), 5*tpkg.Second)
		defer cancel()
		ti := testutil.NewTestInstance(t)
		_ = ti.Do(ctx)
	}
}

func TestGoodReassignedTimeoutAfterOpen(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*tpkg.Second)
	defer cancel()
	_ = ctx
	store := dbtest.Open(t)
	ctx, cancel = context.WithTimeout(t.Context(), 5*tpkg.Second)
	defer cancel()
	_ = store.Ping(ctx)
}

func TestGoodRestartAfterEarlierTimeout(t *testing.T) {
	streamCtx, cancel := context.WithTimeout(t.Context(), 5*tpkg.Second)
	defer cancel()
	_ = streamCtx
	_ = testutil.NewTestInstance(t)
}

func TestAllowedSleepWithDirective(t *testing.T) {
	// outpost:allow-sleep: intentional real wall-clock verification
	tpkg.Sleep(tpkg.Millisecond)
}
GO

    # Verify internal/drive IS scanned (only root drive/ is skipped).
    cat >"$repo/internal/drive/drive_bad_test.go" <<'GO'
package drive_test

import (
	"testing"
	"time"
)

func TestInternalDriveSleepCaught(t *testing.T) {
	time.Sleep(time.Millisecond)
}
GO
    cat >"$repo/drive/ignored_test.go" <<'GO'
package rootdrive_test

import (
	"testing"
	"time"
)

func TestRootDriveIgnored(t *testing.T) {
	time.Sleep(time.Millisecond)
}
GO

    local out status=0
    out=$("$script" --root "$repo" --only go-tests 2>&1) || status=$?
    [[ $status -eq 1 ]] || fail "expected exit 1 for Go test hygiene violations, got $status"
    assert_contains "$out" "TestBadAliasedSleep" "flags aliased time.Sleep"
    assert_contains "$out" "TestBadTimeoutBeforeOpen" "flags timeout before dbtest.Open"
    assert_contains "$out" "TestBadLoopTimeoutBeforeOpen" "flags timeout before open inside for-range loop"
    assert_contains "$out" "internal/drive/drive_bad_test.go" "scans internal/drive/*_test.go"
    [[ $out != *"TestGoodReassignedTimeoutAfterOpen"* ]] || fail "false positive on reassigned ctx after open: $out"
    [[ $out != *"TestGoodRestartAfterEarlierTimeout"* ]] || fail "false positive on unused earlier timeout context: $out"
    [[ $out != *"TestAllowedSleepWithDirective"* ]] || fail "false positive on justified allow-sleep directive: $out"
    [[ $out != *"TestRootDriveIgnored"* ]] || fail "root drive/ directory should be skipped: $out"
}

test_pipefail_early_exit_guard() {
    local repo="$scratch/pipefail-fixture"
    mkdir -p "$repo/scripts"
    cat >"$repo/scripts/bad.sh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
# Quoted here-string must NOT trigger heredoc skipping!
val=$(cat <<<"hello")
produce | awk '
  /foo/ { print; exit }
'
produce | head -n 1
produce | grep -qi ok
produce | grep --quiet ok
SH
    cat >"$repo/scripts/good.sh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
out=$(produce)
awk '/foo/ { print; exit }' <<<"$out"
git diff --exit-code | awk '{ print $1 }'
produce | head -n 1 || true
produce | head -n 1 || :
# outpost:allow-pipefail-early-exit: producer emits a single status line
produce | grep -q ok
SH

    local out status=0
    out=$("$script" --root "$repo" --only pipefail 2>&1) || status=$?
    [[ $status -eq 1 ]] || fail "expected exit 1 for pipefail early-exit violations, got $status"
    assert_contains "$out" "scripts/bad.sh:5:" "flags multi-line pipe into awk calling exit after quoted here-string"
    assert_contains "$out" "scripts/bad.sh:8:" "flags unguarded pipe into head"
    assert_contains "$out" "scripts/bad.sh:9:" "flags pipe into grep -qi"
    assert_contains "$out" "scripts/bad.sh:10:" "flags pipe into grep --quiet"
    [[ $out != *"scripts/good.sh"* ]] || fail "false positive on buffered/guarded good.sh: $out"
}

test_passes_on_real_repo() {
    local out
    out=$("$script" --root "$root" 2>&1) || fail "check-repo-contracts failed on real repo:\n$out"
    assert_contains "$out" "all checks passed" "real repo passes check-repo-contracts"
}

lint
run test_unwired_script_test_rejected_and_wired_accepted
run test_unmapped_script_routing_and_drift_rejected
run test_unwired_mobile_native_module_rejected_and_wired_accepted
run test_go_test_hygiene_rejects_sleep_and_timeout_before_open
run test_pipefail_early_exit_guard
run test_passes_on_real_repo

if ((failures > 0)); then
    printf '%d check-repo-contracts test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "check-repo-contracts tests passed"
