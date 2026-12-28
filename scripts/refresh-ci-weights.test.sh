#!/usr/bin/env bash
# Black-box tests for scripts/refresh-ci-weights and the Makefile
# refresh-ci-weights target. Exercises local Go -json logs (with repeat-count
# normalization, subtest exclusion, cached/[no test files] handling),
# Playwright JSON reports (nested suites, path normalization, retries,
# --repeat-each normalization), combined --artifacts-dir scanning, byte-for-byte
# determinism, invalid-input rejection, mocked GitHub Actions artifact fetching,
# and downstream compatibility with scripts/go-test-shard and scripts/e2e-shard.
set -euo pipefail

unset GITHUB_REPOSITORY GITHUB_RUN_ID GITHUB_SHA GITHUB_SERVER_URL

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/refresh-ci-weights"

failures=0
fail() {
    printf 'FAIL: %s\n' "$*" >&2
    failures=$((failures + 1))
}

assert_eq() {
    local got=$1 want=$2 msg=$3
    if [[ $got != "$want" ]]; then
        fail "$msg: got '$got', want '$want'"
    fi
}

assert_contains() {
    local haystack=$1 needle=$2 msg=$3
    if [[ $haystack != *"$needle"* ]]; then
        fail "$msg: expected output to contain '$needle', got:\n$haystack"
    fi
}

lint() {
    if ! shellcheck --version >/dev/null 2>&1; then
        if [[ -n ${CI:-} ]]; then
            echo "shellcheck is required in CI" >&2
            exit 1
        fi
        echo "shellcheck not found; skipping lint (CI runs it)" >&2
    else
        shellcheck "${BASH_SOURCE[0]}"
    fi
    if [[ -f $script ]]; then
        python3 -I -m py_compile "$script" || fail "python syntax check failed for $script"
    fi
}

scratch=$(mktemp -d "${TMPDIR:-/tmp}/refresh-ci-weights-test.XXXXXX")
scratch=$(cd -- "$scratch" && pwd -P)
trap 'rm -rf -- "$scratch"' EXIT

strip_comments() {
    grep -v '^#' "$1" | sed '/^$/d'
}

# Slice 1: Go -json ingestion with repeat-count normalization (auto-detected
# -count=2 and explicit --go-count), subtest exclusion, cached & [no test files]
# handling, deterministic ordering, and go-test-shard compatibility.
test_go_json_repeat_normalization() {
    local case_dir="$scratch/case-go"
    local go_dir="$case_dir/go-logs"
    local out_dir="$case_dir/out"
    mkdir -p "$go_dir" "$out_dir"

    # Simulated nightly -count=2 logs across app, drive, and rest shards.
    cat >"$go_dir/go-app-1.go-test.json" <<'EOF'
go-test-shard: slice 1/4 runs 3 tests
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/app"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestSlow"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestSlow/sub1"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestSlow/sub1","Elapsed":3.0}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestSlow","Elapsed":10.0}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestTieB"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestTieB","Elapsed":4.0}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestTieA"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestTieA","Elapsed":4.0}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestSlow"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestSlow/sub1"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestSlow/sub1","Elapsed":4.0}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestSlow","Elapsed":14.0}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestTieB"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestTieB","Elapsed":4.0}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestTieA"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestTieA","Elapsed":4.0}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/app","Elapsed":40.0}
EOF

    cat >"$go_dir/go-drive-1.go-test.json" <<'EOF'
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/drive"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/drive","Test":"TestDriveSync"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/drive","Test":"TestDriveSync","Elapsed":9.5}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/drive","Test":"TestDriveSync"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/drive","Test":"TestDriveSync","Elapsed":10.5}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/drive","Test":"ExampleDrive"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/drive","Test":"ExampleDrive","Elapsed":0.25}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/drive","Test":"ExampleDrive"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/drive","Test":"ExampleDrive","Elapsed":0.25}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/drive","Elapsed":21.0}
EOF

    cat >"$go_dir/go-rest-1.go-test.json" <<'EOF'
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/mail"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/mail","Test":"TestMailA"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/mail","Test":"TestMailA","Elapsed":10.0}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/mail","Test":"TestMailA"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/mail","Test":"TestMailA","Elapsed":10.0}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/mail","Elapsed":50.0}
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/calendar"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestCal"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestCal","Elapsed":6.0}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestCal"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestCal","Elapsed":6.0}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Elapsed":16.0}
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/cmd/outpost-fakes3"}
{"Action":"output","Package":"github.com/tumbleweedlabs/outpost/cmd/outpost-fakes3","Output":"?   \tgithub.com/tumbleweedlabs/outpost/cmd/outpost-fakes3\t[no test files]\n"}
{"Action":"skip","Package":"github.com/tumbleweedlabs/outpost/cmd/outpost-fakes3","Elapsed":0}
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/clock"}
{"Action":"output","Package":"github.com/tumbleweedlabs/outpost/internal/clock","Output":"ok  \tgithub.com/tumbleweedlabs/outpost/internal/clock\t(cached)\n"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/clock","Elapsed":0}
EOF

    "$script" --go-dir "$go_dir" --out-dir "$out_dir" --go-module github.com/tumbleweedlabs/outpost

    local got_app want_app
    got_app=$(strip_comments "$out_dir/go-app.tsv")
    want_app=$(printf 'TestSlow\t12.00\nTestTieA\t4.00\nTestTieB\t4.00')
    assert_eq "$got_app" "$want_app" "go-app.tsv normalized durations and tie-break order"

    local got_drive want_drive
    got_drive=$(strip_comments "$out_dir/go-drive.tsv")
    want_drive=$(printf 'TestDriveSync\t10.00\nExampleDrive\t0.25')
    assert_eq "$got_drive" "$want_drive" "go-drive.tsv normalized durations"

    local got_rest want_rest
    got_rest=$(strip_comments "$out_dir/go-rest.tsv")
    want_rest=$(printf 'github.com/tumbleweedlabs/outpost/internal/mail\t25.00\ngithub.com/tumbleweedlabs/outpost/internal/calendar\t8.00')
    assert_eq "$got_rest" "$want_rest" "go-rest.tsv normalized durations excluding app, drive, no-test-files, and cached"

    if [[ -e "$out_dir/e2e.tsv" ]]; then
        fail "e2e.tsv should not be created when only --go-dir is given"
    fi

    # Explicit --go-count overrides auto-detection (useful for package-only JSON logs).
    local explicit_dir="$case_dir/explicit-logs"
    local explicit_out="$case_dir/explicit-out"
    mkdir -p "$explicit_dir" "$explicit_out"
    cat >"$explicit_dir/go-rest-only.go-test.json" <<'EOF'
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/mail"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/mail","Elapsed":90.0}
EOF
    "$script" --go-dir "$explicit_dir" --out-dir "$explicit_out" --go-module github.com/tumbleweedlabs/outpost --go-count 3
    assert_eq "$(strip_comments "$explicit_out/go-rest.tsv")" "$(printf 'github.com/tumbleweedlabs/outpost/internal/mail\t30.00')" "explicit --go-count normalizes package-only logs"
}

# Slice 2: Playwright JSON ingestion across shards, nested suites, path
# normalization, retry handling, --repeat-each normalization, and e2e-shard
# compatibility.
test_playwright_json_ingestion() {
    local case_dir="$scratch/case-e2e"
    local e2e_dir="$case_dir/e2e-reports"
    local out_dir="$case_dir/out"
    mkdir -p "$e2e_dir/shard-1" "$e2e_dir/shard-2" "$out_dir"

    # Shard 1: nested describes, absolute path with line:col, and flaky retry.
    cat >"$e2e_dir/shard-1/e2e-1.playwright.json" <<'EOF'
{
  "suites": [
    {
      "title": "calendar.e2e.ts",
      "file": "calendar.e2e.ts",
      "suites": [
        {
          "title": "events",
          "file": "calendar.e2e.ts",
          "specs": [
            {
              "title": "creates event",
              "ok": true,
              "tests": [
                {
                  "projectName": "chromium",
                  "status": "expected",
                  "results": [{"status": "passed", "duration": 12500}]
                }
              ]
            },
            {
              "title": "edits recurring event",
              "ok": true,
              "tests": [
                {
                  "projectName": "chromium",
                  "status": "flaky",
                  "results": [
                    {"status": "failed", "duration": 30000},
                    {"status": "passed", "duration": 7500}
                  ]
                }
              ]
            }
          ]
        }
      ]
    },
    {
      "title": "nested/drive.e2e.ts",
      "file": "/home/runner/work/outpost/outpost/web/e2e/nested/drive.e2e.ts:12:3",
      "specs": [
        {
          "title": "uploads file",
          "ok": true,
          "tests": [
            {
              "projectName": "chromium",
              "status": "expected",
              "results": [{"status": "passed", "duration": 8000}]
            }
          ]
        }
      ]
    }
  ],
  "errors": []
}
EOF
    # Status files in the same directory must be ignored cleanly.
    cat >"$e2e_dir/shard-1/status.json" <<'EOF'
{"suite":"e2e","shard":"1/2","status":"success","exit_code":0,"report":"e2e-1.playwright.json","kind":"playwright"}
EOF

    # Shard 2: nightly --repeat-each=3 report (3 test entries per spec) + tie-break.
    cat >"$e2e_dir/shard-2/e2e-2.playwright.json" <<'EOF'
{
  "suites": [
    {
      "title": "web/e2e/notes.e2e.ts",
      "file": "web/e2e/notes.e2e.ts",
      "specs": [
        {
          "title": "creates note",
          "ok": true,
          "tests": [
            {"projectName": "chromium", "status": "expected", "results": [{"status": "passed", "duration": 6000}]},
            {"projectName": "chromium", "status": "expected", "results": [{"status": "passed", "duration": 9000}]},
            {"projectName": "chromium", "status": "expected", "results": [{"status": "passed", "duration": 15000}]}
          ]
        },
        {
          "title": "skips disabled feature",
          "ok": true,
          "tests": [
            {"projectName": "chromium", "status": "skipped", "results": [{"status": "skipped", "duration": 0}]}
          ]
        }
      ]
    },
    {
      "title": "e2e/alpha.e2e.ts",
      "file": "e2e/alpha.e2e.ts",
      "specs": [
        {
          "title": "loads",
          "ok": true,
          "tests": [
            {"projectName": "chromium", "status": "expected", "results": [{"status": "passed", "duration": 8000}]}
          ]
        }
      ]
    }
  ],
  "errors": []
}
EOF

    "$script" --e2e-dir "$e2e_dir" --out-dir "$out_dir"

    local got_e2e want_e2e
    got_e2e=$(strip_comments "$out_dir/e2e.tsv")
    # calendar: 12.5 + 7.5 = 20.00; notes: mean(6, 9, 15) = 10.00;
    # alpha and nested/drive tie at 8.00 -> alphabetical tie-break.
    want_e2e=$(printf 'e2e/calendar.e2e.ts\t20.00\ne2e/notes.e2e.ts\t10.00\ne2e/alpha.e2e.ts\t8.00\ne2e/nested/drive.e2e.ts\t8.00')
    assert_eq "$got_e2e" "$want_e2e" "e2e.tsv worker-seconds, repeat-each normalization, retry handling, and tie-break order"

    # Verify generated e2e.tsv parses cleanly with scripts/e2e-shard.
    local fake_web="$case_dir/web"
    mkdir -p "$fake_web/e2e/nested"
    touch "$fake_web/e2e/calendar.e2e.ts" "$fake_web/e2e/notes.e2e.ts" "$fake_web/e2e/alpha.e2e.ts" "$fake_web/e2e/nested/drive.e2e.ts"
    local shard1 shard2 combined
    shard1=$("$root/scripts/e2e-shard" --list --web-dir "$fake_web" --weights "$out_dir/e2e.tsv" 1/2)
    shard2=$("$root/scripts/e2e-shard" --list --web-dir "$fake_web" --weights "$out_dir/e2e.tsv" 2/2)
    combined=$(printf '%s\n%s\n' "$shard1" "$shard2" | sed '/^$/d' | LC_ALL=C sort)
    assert_eq "$combined" "$(printf 'e2e/alpha.e2e.ts\ne2e/calendar.e2e.ts\ne2e/nested/drive.e2e.ts\ne2e/notes.e2e.ts')" "generated e2e.tsv integrates cleanly with scripts/e2e-shard"
}

# Slice 3: Combined --artifacts-dir discovery, byte-for-byte determinism across
# different input directory layouts, --dry-run, error rejection, and
# go-test-shard compatibility.
test_artifacts_dir_determinism_and_errors() {
    local case_dir="$scratch/case-artifacts"
    local dir_a="$case_dir/dir-a"
    local dir_b="$case_dir/dir-b"
    local out_a="$case_dir/out-a"
    local out_b="$case_dir/out-b"
    mkdir -p "$dir_a/flake-go-app-1" "$dir_a/flake-go-drive-1" "$dir_a/flake-go-rest-1" "$dir_a/ci-e2e-report-1"
    mkdir -p "$dir_b/z-e2e" "$dir_b/a-go" "$out_a" "$out_b"

    cat >"$dir_a/flake-go-app-1/go-app-1.go-test.json" <<'EOF'
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/app"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestB","Elapsed":1.5}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestA","Elapsed":1.5}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/app","Elapsed":3.0}
EOF
    cat >"$dir_a/flake-go-app-1/status.json" <<'EOF'
{"suite":"go-app","shard":"1/4","status":"success"}
EOF
    printf 'stderr noise\n' >"$dir_a/flake-go-app-1/go-app-1.stderr.log"

    cat >"$dir_a/flake-go-drive-1/go-drive-1.go-test.json" <<'EOF'
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/drive"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/drive","Test":"TestDriveOne","Elapsed":5.25}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/drive","Elapsed":5.25}
EOF

    cat >"$dir_a/flake-go-rest-1/go-rest-1.go-test.json" <<'EOF'
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/mail"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/mail","Test":"TestM","Elapsed":2.0}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/mail","Elapsed":4.0}
EOF

    cat >"$dir_a/ci-e2e-report-1/e2e-1.playwright.json" <<'EOF'
{
  "suites": [
    {
      "title": "mail.e2e.ts",
      "file": "mail.e2e.ts",
      "specs": [
        {
          "title": "sends mail",
          "ok": true,
          "tests": [{"status": "expected", "results": [{"status": "passed", "duration": 11250}]}]
        }
      ]
    }
  ],
  "errors": []
}
EOF
    cat >"$dir_a/ci-e2e-report-1/status.json" <<'EOF'
{"suite":"e2e","shard":"1/10","status":"success"}
EOF

    # Populate dir_b with the same content under different filenames and reversed order.
    cp "$dir_a/flake-go-app-1/go-app-1.go-test.json" "$dir_b/a-go/go-99.go.json"
    cp "$dir_a/flake-go-drive-1/go-drive-1.go-test.json" "$dir_b/a-go/go-50.jsonl"
    cp "$dir_a/flake-go-rest-1/go-rest-1.go-test.json" "$dir_b/a-go/go-test.json"
    cp "$dir_a/ci-e2e-report-1/e2e-1.playwright.json" "$dir_b/z-e2e/playwright-shard.json"

    # --dry-run must not write files.
    local dry_out
    dry_out=$("$script" --artifacts-dir "$dir_a" --out-dir "$out_a" --go-module github.com/tumbleweedlabs/outpost --dry-run)
    assert_contains "$dry_out" "go-app.tsv" "--dry-run prints planned manifest summary"
    for f in go-app.tsv go-drive.tsv go-rest.tsv e2e.tsv; do
        if [[ -e "$out_a/$f" ]]; then
            fail "--dry-run should not write $f"
        fi
    done

    "$script" --artifacts-dir "$dir_a" --out-dir "$out_a" --go-module github.com/tumbleweedlabs/outpost
    "$script" --artifacts-dir "$dir_b" --out-dir "$out_b" --go-module github.com/tumbleweedlabs/outpost

    for f in go-app.tsv go-drive.tsv go-rest.tsv e2e.tsv; do
        [[ -f "$out_a/$f" ]] || { fail "missing $out_a/$f"; continue; }
        [[ -f "$out_b/$f" ]] || { fail "missing $out_b/$f"; continue; }
        if ! cmp -s "$out_a/$f" "$out_b/$f"; then
            fail "non-deterministic output for $f across different input directory layouts"
        fi
    done

    # Verify generated Go manifests parse cleanly with scripts/go-test-shard.
    local mod_dir="$case_dir/fake-go-mod"
    mkdir -p "$mod_dir/pkg"
    cat >"$mod_dir/go.mod" <<'EOF'
module example.com/testmod

go 1.24
EOF
    cat >"$mod_dir/pkg/a_test.go" <<'EOF'
package pkg
import "testing"
func TestA(t *testing.T) {}
func TestB(t *testing.T) {}
EOF
    for f in go-app.tsv go-drive.tsv go-rest.tsv; do
        if ! (cd "$mod_dir" && "$root/scripts/go-test-shard" --list --weights "$out_a/$f" ./pkg/ 1/2 >/dev/null 2>&1); then
            fail "generated $f rejected by scripts/go-test-shard"
        fi
    done

    # Error rejection: empty dir, bad --go-count, malformed Playwright JSON, missing path.
    local empty_dir="$case_dir/empty"
    mkdir -p "$empty_dir"
    if "$script" --artifacts-dir "$empty_dir" --out-dir "$case_dir/err-out" >/dev/null 2>&1; then
        fail "accepted empty --artifacts-dir with no reports"
    fi
    if "$script" --go-dir "$dir_a/flake-go-rest-1" --go-count 0 --out-dir "$case_dir/err-out" >/dev/null 2>&1; then
        fail "accepted --go-count 0"
    fi
    if "$script" --go-dir "$case_dir/does-not-exist" --out-dir "$case_dir/err-out" >/dev/null 2>&1; then
        fail "accepted missing --go-dir"
    fi
    printf '{not json\n' >"$case_dir/bad.playwright.json"
    if "$script" --playwright-json "$case_dir/bad.playwright.json" --out-dir "$case_dir/err-out" >/dev/null 2>&1; then
        fail "accepted malformed Playwright JSON"
    fi
}

# Slice 4: GitHub Actions artifact fetching via mocked `gh` CLI (skipping
# docs-only main CI runs, normalizing nightly Go -count=2 artifacts, falling
# back to nightly E2E with --e2e-source nightly) plus Makefile wiring.
test_github_actions_fetch_and_makefile() {
    local case_dir="$scratch/case-gh"
    local mock_bin="$case_dir/mock-bin"
    local fixtures="$case_dir/fixtures"
    local out_ci="$case_dir/out-ci"
    local out_nightly="$case_dir/out-nightly"
    local out_make="$case_dir/out-make"
    mkdir -p "$mock_bin" "$fixtures" "$out_ci" "$out_nightly" "$out_make"

    # Build real zip files for mock GitHub Actions artifacts.
    python3 -I - "$fixtures" <<'PY'
import json
import os
import sys
import zipfile

root = sys.argv[1]

def make_zip(name: str, files: dict[str, str]) -> None:
    with zipfile.ZipFile(os.path.join(root, name), "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for fname, content in files.items():
            zf.writestr(fname, content)

make_zip("art-101.zip", {
    "go-app-1.go-test.json": "\n".join([
        json.dumps({"Action": "start", "Package": "github.com/tumbleweedlabs/outpost/internal/app"}),
        json.dumps({"Action": "pass", "Package": "github.com/tumbleweedlabs/outpost/internal/app", "Test": "TestAppOne", "Elapsed": 14.0}),
        json.dumps({"Action": "pass", "Package": "github.com/tumbleweedlabs/outpost/internal/app", "Test": "TestAppOne", "Elapsed": 18.0}),
        json.dumps({"Action": "pass", "Package": "github.com/tumbleweedlabs/outpost/internal/app", "Elapsed": 32.0}),
    ]) + "\n",
    "status.json": json.dumps({"suite": "go-app", "shard": "1/4", "status": "success"}),
})
make_zip("art-102.zip", {
    "go-drive-1.go-test.json": "\n".join([
        json.dumps({"Action": "start", "Package": "github.com/tumbleweedlabs/outpost/internal/drive"}),
        json.dumps({"Action": "pass", "Package": "github.com/tumbleweedlabs/outpost/internal/drive", "Test": "TestDriveOne", "Elapsed": 5.0}),
        json.dumps({"Action": "pass", "Package": "github.com/tumbleweedlabs/outpost/internal/drive", "Test": "TestDriveOne", "Elapsed": 7.0}),
        json.dumps({"Action": "pass", "Package": "github.com/tumbleweedlabs/outpost/internal/drive", "Elapsed": 12.0}),
    ]) + "\n",
    "status.json": json.dumps({"suite": "go-drive", "shard": "1/2", "status": "success"}),
})
make_zip("art-103.zip", {
    "go-rest-1.go-test.json": "\n".join([
        json.dumps({"Action": "start", "Package": "github.com/tumbleweedlabs/outpost/internal/mail"}),
        json.dumps({"Action": "pass", "Package": "github.com/tumbleweedlabs/outpost/internal/mail", "Test": "TestMail", "Elapsed": 4.0}),
        json.dumps({"Action": "pass", "Package": "github.com/tumbleweedlabs/outpost/internal/mail", "Test": "TestMail", "Elapsed": 4.0}),
        json.dumps({"Action": "pass", "Package": "github.com/tumbleweedlabs/outpost/internal/mail", "Elapsed": 44.0}),
    ]) + "\n",
    "status.json": json.dumps({"suite": "go-rest", "shard": "1/4", "status": "success"}),
})
make_zip("art-104.zip", {
    "e2e-1.playwright.json": json.dumps({
        "suites": [{
            "title": "nightly-only.e2e.ts",
            "file": "nightly-only.e2e.ts",
            "specs": [{
                "title": "works",
                "ok": True,
                "tests": [
                    {"projectName": "chromium", "status": "expected", "results": [{"status": "passed", "duration": 6000}]},
                    {"projectName": "chromium", "status": "expected", "results": [{"status": "passed", "duration": 9000}]},
                    {"projectName": "chromium", "status": "expected", "results": [{"status": "passed", "duration": 12000}]},
                ],
            }],
        }],
        "errors": [],
    }),
})
make_zip("art-201.zip", {
    "e2e-1.playwright.json": json.dumps({
        "suites": [{
            "title": "calendar.e2e.ts",
            "file": "calendar.e2e.ts",
            "specs": [{
                "title": "renders",
                "ok": True,
                "tests": [
                    {"projectName": "chromium", "status": "expected", "results": [{"status": "passed", "duration": 15250}]},
                ],
            }],
        }],
        "errors": [],
    }),
})
PY

    cat >"$mock_bin/gh" <<'EOF'
#!/usr/bin/env python3
import json
import os
import sys

fixtures = os.environ["MOCK_FIXTURES"]
argv = sys.argv[1:]
if len(argv) < 2 or argv[0] != "api":
    sys.stderr.write(f"mock gh: unsupported args {argv}\n")
    sys.exit(2)

endpoint = argv[1]
base = endpoint.split("?", 1)[0]

if base == "repos/tumbleweedlabs/outpost/actions/workflows/nightly-flake.yml/runs":
    print(json.dumps({
        "workflow_runs": [
            {"id": 9001, "status": "completed", "conclusion": "success"},
        ]
    }))
elif base == "repos/tumbleweedlabs/outpost/actions/workflows/ci.yml/runs":
    # Run 8002 is a docs-only push (no ci-e2e-report-* artifacts); run 8001 has E2E reports.
    print(json.dumps({
        "workflow_runs": [
            {"id": 8002, "status": "completed", "conclusion": "success"},
            {"id": 8001, "status": "completed", "conclusion": "success"},
        ]
    }))
elif base == "repos/tumbleweedlabs/outpost/actions/runs/9001/artifacts":
    print(json.dumps({
        "artifacts": [
            {"id": 101, "name": "flake-go-app-1", "expired": False},
            {"id": 102, "name": "flake-go-drive-1", "expired": False},
            {"id": 103, "name": "flake-go-rest-1", "expired": False},
            {"id": 104, "name": "flake-e2e-1", "expired": False},
        ]
    }))
elif base == "repos/tumbleweedlabs/outpost/actions/runs/8002/artifacts":
    print(json.dumps({"artifacts": []}))
elif base == "repos/tumbleweedlabs/outpost/actions/runs/8001/artifacts":
    if os.environ.get("MOCK_EXPIRE_CI_E2E") == "1":
        print(json.dumps({
            "artifacts": [
                {"id": 201, "name": "ci-e2e-report-1", "expired": True},
            ]
        }))
    else:
        print(json.dumps({
            "artifacts": [
                {"id": 201, "name": "ci-e2e-report-1", "expired": False},
            ]
        }))
elif base.startswith("repos/tumbleweedlabs/outpost/actions/artifacts/") and base.endswith("/zip"):
    art_id = base.split("/")[-2]
    zip_path = os.path.join(fixtures, f"art-{art_id}.zip")
    with open(zip_path, "rb") as fh:
        sys.stdout.buffer.write(fh.read())
else:
    sys.stderr.write(f"mock gh: unexpected endpoint {endpoint}\n")
    sys.exit(1)
EOF
    chmod +x "$mock_bin/gh"

    # Default auto mode: Go from nightly run 9001, E2E from non-docs CI run 8001 (skipping docs-only 8002).
    PATH="$mock_bin:$PATH" MOCK_FIXTURES="$fixtures" \
        "$script" --repo tumbleweedlabs/outpost --out-dir "$out_ci"

    assert_eq "$(strip_comments "$out_ci/go-app.tsv")" "$(printf 'TestAppOne\t16.00')" "GH mode go-app.tsv"
    assert_eq "$(strip_comments "$out_ci/go-drive.tsv")" "$(printf 'TestDriveOne\t6.00')" "GH mode go-drive.tsv"
    assert_eq "$(strip_comments "$out_ci/go-rest.tsv")" "$(printf 'github.com/tumbleweedlabs/outpost/internal/mail\t22.00')" "GH mode go-rest.tsv repeat-normalized"
    assert_eq "$(strip_comments "$out_ci/e2e.tsv")" "$(printf 'e2e/calendar.e2e.ts\t15.25')" "GH mode e2e.tsv skips docs-only run 8002 and uses run 8001"
    assert_contains "$(cat "$out_ci/go-rest.tsv")" "nightly-flake.yml run 9001" "go-rest.tsv header records nightly run id"
    assert_contains "$(cat "$out_ci/e2e.tsv")" "ci.yml run 8001" "e2e.tsv header records ci run id"

    # --e2e-source nightly uses flake-e2e-* from nightly run 9001 with repeat normalization.
    PATH="$mock_bin:$PATH" MOCK_FIXTURES="$fixtures" \
        "$script" --repo tumbleweedlabs/outpost --e2e-source nightly --out-dir "$out_nightly"
    assert_eq "$(strip_comments "$out_nightly/e2e.tsv")" "$(printf 'e2e/nightly-only.e2e.ts\t9.00')" "GH --e2e-source nightly normalizes --repeat-each=3"
    assert_contains "$(cat "$out_nightly/e2e.tsv")" "nightly-flake.yml run 9001" "nightly e2e.tsv header records nightly run id"

    # --e2e-source auto falls back cleanly to nightly flake-e2e-* when CI E2E artifacts are expired.
    local out_fallback="$case_dir/out-fallback"
    mkdir -p "$out_fallback"
    PATH="$mock_bin:$PATH" MOCK_FIXTURES="$fixtures" MOCK_EXPIRE_CI_E2E=1 \
        "$script" --repo tumbleweedlabs/outpost --out-dir "$out_fallback" 2>/dev/null
    assert_eq "$(strip_comments "$out_fallback/e2e.tsv")" "$(printf 'e2e/nightly-only.e2e.ts\t9.00')" "GH auto mode falls back to nightly E2E when CI E2E artifacts are expired"

    # --e2e-source ci fails closed when CI E2E artifacts are expired.
    if PATH="$mock_bin:$PATH" MOCK_FIXTURES="$fixtures" MOCK_EXPIRE_CI_E2E=1 \
        "$script" --repo tumbleweedlabs/outpost --e2e-source ci --out-dir "$case_dir/out-fail" >/dev/null 2>&1; then
        fail "--e2e-source ci should fail when ci-e2e-report-* artifacts are expired"
    fi

    # Makefile wiring: make refresh-ci-weights runs the helper and ci-contract-scripts includes test-refresh-ci-weights.
    local dry_scripts
    dry_scripts=$(env -u MAKEFLAGS -u MFLAGS make -f "$root/Makefile" -n ci-contract-scripts)
    assert_contains "$dry_scripts" "test-refresh-ci-weights" "Makefile ci-contract-scripts includes test-refresh-ci-weights"

    (cd "$root" && env -u MAKEFLAGS -u MFLAGS make refresh-ci-weights \
        ARTIFACTS_DIR="$scratch/case-artifacts/dir-a" \
        OUT_DIR="$out_make" >/dev/null)
    for f in go-app.tsv go-drive.tsv go-rest.tsv e2e.tsv; do
        [[ -f "$out_make/$f" ]] || fail "make refresh-ci-weights did not generate $f"
    done
}

lint
test_go_json_repeat_normalization
test_playwright_json_ingestion
test_artifacts_dir_determinism_and_errors
test_github_actions_fetch_and_makefile

if ((failures)); then
    printf '%d check(s) failed\n' "$failures" >&2
    exit 1
fi
echo "refresh-ci-weights: all checks passed"
