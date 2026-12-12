#!/usr/bin/env bash
# Exercises scripts/check-new-tests against temporary repositories where a
# branch adds or changes Go tests and Chromium scenarios. Run with
# `make test-check-new-tests`.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/check-new-tests"
under_load="$root/scripts/under-load"

lint() {
    if ! shellcheck --version >/dev/null 2>&1; then
        if [[ -n ${CI:-} ]]; then
            echo "shellcheck is required in CI" >&2
            exit 1
        fi
        echo "shellcheck not found; skipping lint (CI runs it)" >&2
        return
    fi
    shellcheck "$script" "$under_load" "${BASH_SOURCE[0]}"
}

scratch=$(mktemp -d "${TMPDIR:-/tmp}/check-new-tests-test.XXXXXX")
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

# Edits a file in place with a sed script. GNU and BSD sed disagree about
# `sed -i`, so write a copy and move it over the original instead.
edit() {
    sed "$1" "$2" >"$2.edit"
    mv -- "$2.edit" "$2"
}

commit() {
    git add -A
    git commit -q -m "$1"
}

# A Go module whose master holds pkg/a_test.go with a helper, TestMain and
# three tests, with `branch` checked out from there.
new_repo() {
    t="$scratch/$current"
    mkdir -p "$t/pkg" "$t/web/e2e"
    cd "$t"
    git init -q -b master
    git config user.email test@example.test
    git config user.name Test
    git config commit.gpgsign false
    printf 'module example.test/m\n\ngo 1.22\n' >go.mod
    printf 'package pkg\n\nfunc Double(n int) int { return 2 * n }\n' >pkg/pkg.go
    cat >pkg/a_test.go <<'EOF'
package pkg

import (
	"os"
	"testing"
)

func helper() int { return 1 }

func TestMain(m *testing.M) {
	os.Exit(m.Run())
}

func TestOne(t *testing.T) {
	if Double(1) != 2 {
		t.Fatal("one")
	}
}

func TestTwo(t *testing.T) {
	if Double(2) != 4 {
		t.Fatal("two")
	}
	if helper() != 1 {
		t.Fatal("helper")
	}
}

func TestThree(t *testing.T) {
	if Double(3) != 6 {
		t.Fatal("three")
	}
}
EOF
    echo "test('smoke', () => {});" >web/e2e/smoke.e2e.ts
    commit base
    git checkout -q -b branch
}

pids=()
names=()

run() {
    local name=$1
    names+=("$name")
    (
        set -e
        current=$name
        "$name"
    ) >"$scratch/$name.log" 2>&1 &
    pids+=($!)
}

wait_all() {
    local i status
    for i in "${!pids[@]}"; do
        status=0
        wait "${pids[$i]}" || status=$?
        if ((status != 0)); then
            printf 'FAIL %s\n' "${names[$i]}" >&2
            cat "$scratch/${names[$i]}.log" >&2
            failures=$((failures + 1))
        fi
    done
}

test_nothing_changed() {
    new_repo
    echo "# notes" >README.md
    commit docs
    out=$("$script" master)
    assert_contains "$out" "no Go tests or Chromium scenarios changed since master"
    assert_eq "$("$script" --list master)" "$out"
}

test_lists_only_changed_test() {
    new_repo
    edit 's/t.Fatal("two")/t.Fatalf("two: %d", Double(2))/' pkg/a_test.go
    commit change
    assert_eq "$("$script" --list master)" "go ./pkg TestTwo"
}

test_includes_uncommitted_and_untracked() {
    new_repo
    edit 's/t.Fatal("one")/t.Fatal("first")/' pkg/a_test.go
    mkdir -p other
    printf 'package other\n\nimport "testing"\n\nfunc TestNew(t *testing.T) {}\n\nfunc Test_under(t *testing.T) {}\n\nfunc Testlower(t *testing.T) {}\n' >other/new_test.go
    assert_eq "$("$script" --list master)" "go ./other TestNew Test_under
go ./pkg TestOne"
}

test_deletion_inside_and_whole_test() {
    new_repo
    # Drops the helper check from TestTwo and all of TestThree.
    # BSD sed has no \t escape, so the closing brace pattern gets a real tab.
    edit '/if helper() != 1 {/,/^'$'\t''}$/d; /^func TestThree/,/^}$/d' pkg/a_test.go
    commit delete
    assert_eq "$("$script" --list master)" "go ./pkg TestTwo"
}

test_ignores_helpers_testmain_and_testdata() {
    new_repo
    edit 's/return 1 }/return 1 + 0 }/; s/os.Exit(m.Run())/os.Exit(m.Run() + 0)/' pkg/a_test.go
    mkdir -p pkg/testdata
    printf 'package x\n\nimport "testing"\n\nfunc TestFixture(t *testing.T) {}\n' >pkg/testdata/x_test.go
    commit helpers
    out=$("$script" --list master)
    assert_contains "$out" "no Go tests or Chromium scenarios changed"
}

test_lists_changed_e2e() {
    new_repo
    echo "test('more', () => {});" >>web/e2e/smoke.e2e.ts
    echo "export const x = 1;" >web/e2e/helper.ts
    commit e2e
    assert_eq "$("$script" --list master)" "e2e web/e2e/smoke.e2e.ts"
}

test_uses_merge_base() {
    new_repo
    git checkout -q master
    edit 's/t.Fatal("three")/t.Fatal("3")/' pkg/a_test.go
    commit master-moves
    git checkout -q branch
    edit 's/t.Fatal("one")/t.Fatal("1")/' pkg/a_test.go
    commit branch-change
    assert_eq "$("$script" --list master)" "go ./pkg TestOne"
}

test_catches_state_leaking_test() {
    new_repo
    # Passes once in a fresh process, fails as soon as it runs a second time.
    cat >pkg/state_test.go <<'EOF2'
package pkg

import "testing"

var calls int

func TestAssumesFreshState(t *testing.T) {
	calls++
	if calls != 1 {
		t.Fatalf("calls = %d, want 1", calls)
	}
}
EOF2
    commit state
    if out=$("$script" master 2>&1); then
        fail "expected a state-leaking test to fail; got: $out"
    fi
    assert_contains "$out" "FAIL  ./pkg  TestAssumesFreshState"
    assert_contains "$out" "failed: TestAssumesFreshState"
    assert_contains "$out" "reproduce: go test -race -count=5 -shuffle="
    assert_contains "$out" "Result: FAIL (1 of 1 runs failed)"
    if [[ $out =~ -shuffle=([0-9]+) ]]; then :; else fail "expected a numeric shuffle seed; got: $out"; fi
}

test_passes_stable_test() {
    new_repo
    edit 's/t.Fatal("two")/t.Fatal("2")/' pkg/a_test.go
    commit stable
    out=$("$script" master 2>&1)
    assert_contains "$out" "PASS  ./pkg  TestTwo  (and under load: 4 copies, GOMAXPROCS=2, every core busy)"
    assert_contains "$out" "Result: PASS (1 of 1 runs passed)"
}

test_catches_test_that_fails_under_load() {
    new_repo
    # Passes in the first run and fails in the loaded one, which is the only
    # run that holds each copy to two cores.
    cat >pkg/load_test.go <<'EOF2'
package pkg

import (
	"runtime"
	"testing"
)

func TestNeedsIdleMachine(t *testing.T) {
	if runtime.GOMAXPROCS(0) == 2 {
		t.Fatal("too slow on a busy machine")
	}
}

func TestFineAnywhere(t *testing.T) {}
EOF2
    commit load
    if out=$(GOMAXPROCS=3 "$script" master 2>&1); then
        fail "expected a test that fails under load to fail the check; got: $out"
    fi
    assert_contains "$out" "FAIL  ./pkg  TestFineAnywhere TestNeedsIdleMachine  (under load; passed on an idle machine)"
    assert_contains "$out" "      failed: TestNeedsIdleMachine"
    assert_contains "$out" "reproduce: run this check again; the failure came from 4 copies side by side"
    if [[ $out =~ one\ copy:\ GOMAXPROCS=2\ scripts/under-load\ go\ test\ -race\ -count=1\ -shuffle=[0-9]+\ -run ]]; then :; else
        fail "expected a one-copy command with a numeric shuffle seed; got: $out"
    fi
    assert_contains "$out" "--- FAIL: TestNeedsIdleMachine"
    assert_contains "$out" "Result: FAIL (1 of 1 runs failed)"
}

test_names_changed_test_that_did_not_run() {
    new_repo
    printf '//go:build nosuchtag\n\npackage pkg\n\nimport "testing"\n\nfunc TestElsewhere(t *testing.T) {}\n' >pkg/elsewhere_test.go
    printf 'package pkg\n\nimport "testing"\n\nfunc TestHere(t *testing.T) {}\n' >pkg/here_test.go
    commit mixed
    out=$("$script" master 2>&1)
    assert_contains "$out" "PASS  ./pkg  TestElsewhere TestHere"
    assert_contains "$out" "      did not run on $(go env GOOS): TestElsewhere  (check build constraints)"
}

# Puts stand-ins for make and npm first on PATH. The npm one appends CI's
# value and its arguments to $t/npm.calls, and fails a run made with CI set
# when $t/fail-loaded exists.
stub_browser_tools() {
    mkdir -p "$t/bin"
    printf '#!/bin/sh\nexit 0\n' >"$t/bin/make"
    cat >"$t/bin/npm" <<EOF2
#!/bin/sh
echo "CI=\${CI:-} \$*" >>"$t/npm.calls"
if [ -n "\${CI:-}" ] && [ -e "$t/fail-loaded" ]; then exit 1; fi
exit 0
EOF2
    chmod +x "$t/bin/make" "$t/bin/npm"
}

test_reruns_changed_e2e_under_load() {
    new_repo
    echo "test('more', () => {});" >>web/e2e/smoke.e2e.ts
    commit e2e
    stub_browser_tools
    out=$(CI='' PATH="$t/bin:$PATH" "$script" master 2>&1)
    assert_eq "$(cat "$t/npm.calls")" "CI= --prefix web run test:e2e -- --repeat-each=3 e2e/smoke.e2e.ts
CI=1 --prefix web run test:e2e -- --repeat-each=3 e2e/smoke.e2e.ts"
    assert_contains "$out" "PASS  web/e2e/smoke.e2e.ts  (--repeat-each=3, and under load with CI's timeouts)"
    assert_contains "$out" "Result: PASS (1 of 1 runs passed)"

    : >"$t/fail-loaded"
    if out=$(CI='' PATH="$t/bin:$PATH" "$script" master 2>&1); then
        fail "expected a scenario that fails under load to fail the check; got: $out"
    fi
    assert_contains "$out" "FAIL  web/e2e/smoke.e2e.ts  (under load; passed on an idle machine)"
    assert_contains "$out" "reproduce: CI=1 scripts/under-load npm --prefix web run test:e2e -- --repeat-each=3 e2e/smoke.e2e.ts"
    assert_contains "$out" "Result: FAIL (1 of 1 runs failed)"
}

test_under_load_runs_command_and_stops() {
    new_repo
    # The busy loops are children of under-load, so its own exit ends them:
    # a loop left running would keep this command substitution open.
    out=$(UNDER_LOAD_CORES=2 "$under_load" echo ran)
    assert_eq "$out" "ran"
    status=0
    UNDER_LOAD_CORES=2 "$under_load" sh -c 'exit 7' || status=$?
    assert_eq "$status" "7"
    if out=$("$under_load" 2>&1); then
        fail "expected usage failure with no command; got: $out"
    fi
    assert_contains "$out" "Usage: scripts/under-load"
}

test_reports_test_that_cannot_run_here() {
    new_repo
    # A build constraint keeps the file out of this platform's build.
    printf '//go:build nosuchtag\n\npackage pkg\n\nimport "testing"\n\nfunc TestElsewhere(t *testing.T) {}\n' >pkg/elsewhere_test.go
    commit tagged
    out=$("$script" master 2>&1)
    assert_contains "$out" "NONE  ./pkg  TestElsewhere  (no test ran on"
    assert_contains "$out" "Result: PASS (0 of 1 runs passed, 1 ran no test)"
}

test_unknown_ref() {
    new_repo
    if out=$("$script" no-such-ref 2>&1); then
        fail "expected failure for an unknown ref; got: $out"
    fi
    assert_contains "$out" "unknown ref: no-such-ref"
}

lint
run test_nothing_changed
run test_lists_only_changed_test
run test_includes_uncommitted_and_untracked
run test_deletion_inside_and_whole_test
run test_ignores_helpers_testmain_and_testdata
run test_lists_changed_e2e
run test_uses_merge_base
run test_catches_state_leaking_test
run test_passes_stable_test
run test_catches_test_that_fails_under_load
run test_names_changed_test_that_did_not_run
run test_reruns_changed_e2e_under_load
run test_under_load_runs_command_and_stops
run test_reports_test_that_cannot_run_here
run test_unknown_ref
wait_all

if ((failures > 0)); then
    printf '%d check-new-tests test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "check-new-tests tests passed"
