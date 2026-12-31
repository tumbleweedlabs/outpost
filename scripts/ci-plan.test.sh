#!/usr/bin/env bash
# Exercises scripts/ci-plan against throwaway git repositories to verify
# fail-closed base resolution, docs-only fast paths, shadow vs enforce PR
# selection, full-suite main/dispatch execution, dynamic shard counts,
# non-empty matrix placeholders, and exact expected job sums.
# Run with `make test-ci-plan`.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/ci-plan"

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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/ci-plan-test.XXXXXX")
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
    local hay=$1 needle=$2 msg=${3:-missing substring}
    [[ $hay == *"$needle"* ]] || fail "$msg: expected to contain '$needle'; got: $hay"
}

assert_not_contains() {
    local hay=$1 needle=$2 msg=${3:-unexpected substring}
    [[ $hay != *"$needle"* ]] || fail "$msg: expected NOT to contain '$needle'; got: $hay"
}

# Read a single key=value entry from ci-plan stdout output.
kv() {
    local output=$1 key=$2
    awk -F= -v k="$key" '$1 == k { print substr($0, length(k) + 2); found=1; exit } END { if (!found) exit 1 }' <<<"$output"
}

# Verifies structural invariants that MUST hold on every ci-plan output:
#   1. Every matrix JSON is a valid non-empty JSON integer array (GitHub Actions
#      fails workflows if fromJSON(...) returns [] even when job if: is false!).
#   2. expected_go_jobs, expected_contract_jobs, and expected_e2e_shards equal
#      the exact sum of planned jobs/shards.
#   3. Any job consuming ci-binaries (contract-checks, mobile-integration, e2e)
#      implies run_build_binaries=true.
assert_plan_invariants() {
    local output=$1 label=${2:-plan}
    python3 -I - "$label" "$output" <<'PY' || fail "plan invariants failed ($label)"
import json
import sys

label = sys.argv[1]
data = {}
for raw in sys.argv[2].splitlines():
    if not raw or "=" not in raw:
        continue
    k, v = raw.split("=", 1)
    data[k] = v

required_bools = [
    "docs_only",
    "shadow_mode_active",
    "run_go_vet",
    "run_go_app",
    "run_go_drive",
    "run_go_rest",
    "run_build_binaries",
    "run_contract_scripts",
    "run_contract_web",
    "run_contract_checks",
    "run_mobile_checks",
    "run_mobile_unit",
    "run_mobile_integration",
    "run_mobile_native_ios",
    "run_mobile_native_android",
    "run_drive_checks",
    "run_drive_macos_checks",
    "run_e2e",
]
for k in required_bools:
    assert k in data, f"{label}: missing key {k}"
    assert data[k] in ("true", "false"), f"{label}: {k} must be true/false, got {data[k]!r}"

matrices = [
    ("run_go_app", "go_app_shards", "go_app_matrix"),
    ("run_go_drive", "go_drive_shards", "go_drive_matrix"),
    ("run_go_rest", "go_rest_shards", "go_rest_matrix"),
    ("run_mobile_unit", "mobile_unit_shards", "mobile_unit_matrix"),
    ("run_e2e", "e2e_shards", "e2e_matrix"),
]
for run_k, shards_k, mat_k in matrices:
    shards = int(data[shards_k])
    arr = json.loads(data[mat_k])
    assert isinstance(arr, list) and len(arr) >= 1, f"{label}: {mat_k} must be a non-empty JSON list, got {arr!r}"
    if data[run_k] == "true":
        assert shards == len(arr) and shards >= 1, f"{label}: {run_k}=true but shards={shards}, matrix={arr!r}"
        assert arr == list(range(1, shards + 1)), f"{label}: {mat_k} expected 1..{shards}, got {arr!r}"
    else:
        assert shards == 0, f"{label}: {run_k}=false must have {shards_k}=0, got {shards}"
        assert arr == [1], f"{label}: {run_k}=false must emit placeholder [1] for {mat_k}, got {arr!r}"

def b(k):
    return 1 if data[k] == "true" else 0

calc_go = b("run_go_vet") + int(data["go_app_shards"]) + int(data["go_drive_shards"]) + int(data["go_rest_shards"])
assert int(data["expected_go_jobs"]) == calc_go, f"{label}: expected_go_jobs={data['expected_go_jobs']} != {calc_go}"

calc_contract = (
    b("run_build_binaries")
    + b("run_contract_scripts")
    + b("run_contract_web")
    + b("run_contract_checks")
    + b("run_mobile_checks")
    + int(data["mobile_unit_shards"])
    + b("run_mobile_integration")
    + b("run_mobile_native_ios")
    + b("run_mobile_native_android")
    + b("run_drive_checks")
    + b("run_drive_macos_checks")
    + int(data["e2e_shards"])
)
assert int(data["expected_contract_jobs"]) == calc_contract, (
    f"{label}: expected_contract_jobs={data['expected_contract_jobs']} != {calc_contract}"
)
assert int(data["expected_e2e_shards"]) == int(data["e2e_shards"]), (
    f"{label}: expected_e2e_shards != e2e_shards"
)

if any(data[k] == "true" for k in ("run_contract_checks", "run_mobile_integration", "run_e2e")):
    assert data["run_build_binaries"] == "true", f"{label}: ci-binaries consumer requires run_build_binaries=true"
if data["run_mobile_native_ios"] == "true":
    assert data["run_mobile_checks"] == "true", f"{label}: mobile-native-ios requires run_mobile_checks=true"
PY
}

new_repo() {
    local dir=$1
    mkdir -p \
        "$dir/docs/adr" \
        "$dir/.github/workflows" \
        "$dir/api" \
        "$dir/cmd/outpost" \
        "$dir/internal/app" \
        "$dir/internal/auditaction" \
        "$dir/internal/auth" \
        "$dir/internal/calendar/testdata/imip" \
        "$dir/internal/config" \
        "$dir/internal/contacts" \
        "$dir/internal/db/migrations" \
        "$dir/internal/drive" \
        "$dir/internal/httpapi" \
        "$dir/internal/httpx" \
        "$dir/internal/mail" \
        "$dir/internal/sse" \
        "$dir/internal/sync" \
        "$dir/internal/tasks" \
        "$dir/internal/tasksconsumer" \
        "$dir/internal/taskstop" \
        "$dir/internal/unrelated" \
        "$dir/packages/api-client/src" \
        "$dir/web/src/account" \
        "$dir/web/src/notes" \
        "$dir/web/src/calendar" \
        "$dir/web/src/components" \
        "$dir/web/src/mail" \
        "$dir/web/src/settings" \
        "$dir/web/src/tasks" \
        "$dir/web/e2e" \
        "$dir/mobile/src/screens" \
        "$dir/mobile/plugins" \
        "$dir/mobile/scripts" \
        "$dir/mobile/modules/Packages/OutpostAuthStoreCore" \
        "$dir/mobile/modules/outpost-app-icon/ios" \
        "$dir/mobile/modules/outpost-auth-store/ios" \
        "$dir/mobile/modules/outpost-auth-store/android" \
        "$dir/mobile/modules/outpost-documents-provider/android" \
        "$dir/mobile/modules/outpost-documents-provider/src" \
        "$dir/mobile/modules/outpost-file-provider/ios" \
        "$dir/mobile/modules/outpost-file-provider/src" \
        "$dir/mobile/modules/outpost-push/ios" \
        "$dir/mobile/modules/outpost-push/android" \
        "$dir/mobile/modules/outpost-push/src" \
        "$dir/drive/crates/core/src" \
        "$dir/drive/linux/omarchy-plugin" \
        "$dir/drive/macos/App" \
        "$dir/notices" \
        "$dir/scripts/ci-weights"

    git -C "$dir" init -q -b main
    git -C "$dir" config user.email test@example.test
    git -C "$dir" config user.name Test
    git -C "$dir" config commit.gpgsign false

    printf 'module example.test/outpost\n\ngo 1.27.5\n' >"$dir/go.mod"
    printf 'sum\n' >"$dir/go.sum"
    printf '26\n' >"$dir/.node-version"
    printf 'all:\n' >"$dir/Makefile"
    printf 'name: CI\n' >"$dir/.github/workflows/ci.yml"
    printf '{}\n' >"$dir/api/openapi.json"
    printf '# Outpost\n' >"$dir/README.md"
    printf 'MIT\n' >"$dir/LICENSE"
    printf 'Notice\n' >"$dir/NOTICE"
    printf 'Third party\n' >"$dir/notices/THIRD_PARTY_NOTICES.txt"
    printf '# Glossary\n' >"$dir/GLOSSARY.md"
    printf '# Changelog\n' >"$dir/CHANGELOG.md"
    printf '# Guide\n' >"$dir/docs/guide.md"
    printf '# Config\n' >"$dir/docs/configuration.md"
    printf '# Drive Install\n' >"$dir/docs/outpost-drive-install.md"
    printf '# Development\n' >"$dir/docs/development.md"
    printf '# Omarchy Plugin\n' >"$dir/drive/linux/omarchy-plugin/README.md"
    printf '# ADR\n' >"$dir/docs/adr/0001-init.md"

    printf 'package main\nfunc main() {}\n' >"$dir/cmd/outpost/main.go"
    printf 'package app\nimport _ "example.test/outpost/internal/tasks"\n' >"$dir/internal/app/app.go"
    printf 'package auditaction\nfunc Label() string { return "ok" }\n' >"$dir/internal/auditaction/labels.go"
    printf 'package auth\nfunc Ok() bool { return true }\n' >"$dir/internal/auth/auth.go"
    printf 'package calendar\nfunc Now() int { return 1 }\n' >"$dir/internal/calendar/cal.go"
    printf 'BEGIN:VCALENDAR\nEND:VCALENDAR\n' >"$dir/internal/calendar/testdata/imip/invite.ics"
    printf 'package config\nfunc Load() {}\n' >"$dir/internal/config/config.go"
    printf 'package contacts\nfunc List() int { return 1 }\n' >"$dir/internal/contacts/contacts.go"
    printf 'package db\nfunc Open() {}\n' >"$dir/internal/db/db.go"
    printf 'CREATE TABLE t (id INT);\n' >"$dir/internal/db/migrations/00001_init.sql"
    printf 'package drive\nfunc Sync() {}\n' >"$dir/internal/drive/drive.go"
    printf 'package httpapi\nfunc Register() {}\n' >"$dir/internal/httpapi/api.go"
    printf 'package httpx\nfunc Middleware() {}\n' >"$dir/internal/httpx/mw.go"
    printf 'package mail\nfunc Send() {}\n' >"$dir/internal/mail/mail.go"
    printf 'package sse\nfunc Hub() {}\n' >"$dir/internal/sse/hub.go"
    printf 'package sync\nfunc Delta() {}\n' >"$dir/internal/sync/delta.go"
    printf 'package tasks\nfunc Value() int { return 1 }\n' >"$dir/internal/tasks/tasks.go"
    cat >"$dir/internal/tasksconsumer/consumer.go" <<'EOF'
package tasksconsumer

import "example.test/outpost/internal/tasks"

func Run() int { return tasks.Value() }
EOF
    cat >"$dir/internal/taskstop/top.go" <<'EOF'
package taskstop

import "example.test/outpost/internal/tasksconsumer"

func Top() int { return tasksconsumer.Run() }
EOF
    printf 'package unrelated\nfunc Value() int { return 42 }\n' >"$dir/internal/unrelated/unrelated.go"

    printf 'export const client = 1;\n' >"$dir/packages/api-client/src/index.ts"
    printf '{"name":"web"}\n' >"$dir/web/package.json"
    printf 'export const profile = 1;\n' >"$dir/web/src/account/profile.tsx"
    printf 'export const editor = 1;\n' >"$dir/web/src/notes/editor.tsx"
    printf 'export const cal = 1;\n' >"$dir/web/src/calendar/view.tsx"
    printf 'export const btn = 1;\n' >"$dir/web/src/components/button.tsx"
    printf 'export const inbox = 1;\n' >"$dir/web/src/mail/inbox.tsx"
    printf 'export const general = 1;\n' >"$dir/web/src/settings/general.tsx"
    printf 'export const list = 1;\n' >"$dir/web/src/tasks/list.tsx"

    local s
    for s in \
        drafts unified-search shell-rail workspace-header universal-create pillar-switcher ui-kit \
        app-activity-host virtual-lists zero-wait \
        notes note-links note-templates notes-styled \
        calendar birthdays caldav google-calendar tasks-calendar mail-calendar \
        contacts carddav mail-contacts \
        drive drive-markdown drive-uploads mail-drive storage \
        mail mail-compose mail-reply \
        tasks tasks-dialog tasks-waiting \
        account profile security password-fields master-key-download \
        workbench settings settings-phone-surfaces-admin settings-phone-surfaces-apps settings-phone-surfaces-settings \
        notifications shortcuts shares admin-users; do
        printf "test('%s', () => {});\n" "$s" >"$dir/web/e2e/${s}.e2e.ts"
    done

    cat >"$dir/scripts/ci-weights/e2e.tsv" <<'EOF'
e2e/notes.e2e.ts	230.0
e2e/note-links.e2e.ts	50.0
e2e/note-templates.e2e.ts	40.0
e2e/notes-styled.e2e.ts	100.0
e2e/drafts.e2e.ts	30.0
e2e/unified-search.e2e.ts	70.0
e2e/shell-rail.e2e.ts	25.0
e2e/workspace-header.e2e.ts	25.0
e2e/universal-create.e2e.ts	40.0
e2e/pillar-switcher.e2e.ts	20.0
e2e/ui-kit.e2e.ts	15.0
e2e/virtual-lists.e2e.ts	45.0
e2e/zero-wait.e2e.ts	50.0
e2e/drive-markdown.e2e.ts	30.0
e2e/mail-compose.e2e.ts	60.0
e2e/tasks.e2e.ts	35.0
e2e/tasks-dialog.e2e.ts	45.0
e2e/tasks-waiting.e2e.ts	25.0
e2e/workbench.e2e.ts	90.0
EOF

    cat >"$dir/scripts/ci-weights/go-rest.tsv" <<'EOF'
example.test/outpost/internal/tasks	30.0
example.test/outpost/internal/tasksconsumer	10.0
example.test/outpost/internal/taskstop	10.0
example.test/outpost/internal/auditaction	4.0
example.test/outpost/internal/contacts	100.0
example.test/outpost/internal/mail	270.0
example.test/outpost/internal/unrelated	50.0
EOF

    printf 'export const Inbox = () => null;\n' >"$dir/mobile/src/screens/Inbox.tsx"
    printf 'module.exports = {};\n' >"$dir/mobile/plugins/withWidget.js"
    printf 'export default {};\n' >"$dir/mobile/app.config.ts"
    printf '{"id":"outpost"}\n' >"$dir/mobile/identity.manifest.json"
    printf '{"name":"mobile"}\n' >"$dir/mobile/package.json"
    printf '{}\n' >"$dir/mobile/package-lock.json"
    printf 'console.log("ok");\n' >"$dir/mobile/scripts/check-prebuilt-manifest.mjs"
    printf '#!/usr/bin/env bash\n' >"$dir/mobile/scripts/release-mobile.sh"
    printf 'let core = 1\n' >"$dir/mobile/modules/Packages/OutpostAuthStoreCore/Core.swift"
    printf 'let icon = 1\n' >"$dir/mobile/modules/outpost-app-icon/ios/Icon.swift"
    printf 'let auth = 1\n' >"$dir/mobile/modules/outpost-auth-store/ios/Auth.swift"
    printf 'class Auth {}\n' >"$dir/mobile/modules/outpost-auth-store/android/Auth.kt"
    printf 'class Docs {}\n' >"$dir/mobile/modules/outpost-documents-provider/android/Docs.kt"
    printf 'export const docs = 1;\n' >"$dir/mobile/modules/outpost-documents-provider/src/index.ts"
    printf 'let fp = 1\n' >"$dir/mobile/modules/outpost-file-provider/ios/FP.swift"
    printf 'export const fp = 1;\n' >"$dir/mobile/modules/outpost-file-provider/src/index.ts"
    printf 'let push = 1\n' >"$dir/mobile/modules/outpost-push/ios/Push.swift"
    printf 'class Push {}\n' >"$dir/mobile/modules/outpost-push/android/Push.kt"
    printf '{"platforms":["apple","android"]}\n' >"$dir/mobile/modules/outpost-push/expo-module.config.json"
    printf 'export const push = 1;\n' >"$dir/mobile/modules/outpost-push/src/index.ts"
    printf 'pub fn ping() {}\n' >"$dir/drive/crates/core/src/lib.rs"
    printf 'let app = 1\n' >"$dir/drive/macos/App/Main.swift"
    printf '#!/usr/bin/env bash\necho ok\n' >"$dir/scripts/build-release"
    printf '#!/usr/bin/env bash\necho ok\n' >"$dir/scripts/ci-plan"

    git -C "$dir" add -A
    git -C "$dir" commit -q -m "initial"
}

make_pr_merge() {
    local repo=$1 branch=$2 msg=$3
    git -C "$repo" checkout -q main
    git -C "$repo" merge --no-ff -q "$branch" -m "$msg"
}

run_case() {
    current=$1
    local status
    printf '... %s\n' "$current"
    set +e
    (
        set -e
        unset GITHUB_EVENT_NAME BEFORE_SHA GITHUB_OUTPUT GITHUB_STEP_SUMMARY CI_PR_SELECTION_MODE
        "$current"
    )
    status=$?
    set -e
    if ((status != 0)); then
        printf 'FAIL %s\n' "$current" >&2
        failures=$((failures + 1))
    fi
}

test_docs_only_pr_push_and_ci_verified_docs() {
    local repo="$scratch/$current"
    new_repo "$repo"

    # 1. Pure docs-only PR commit -> docs_only=true, 0 heavy jobs, placeholder [1] matrices.
    git -C "$repo" checkout -q -b pr-docs
    printf 'updated\n' >>"$repo/README.md"
    printf 'updated\n' >>"$repo/CHANGELOG.md"
    printf 'updated\n' >>"$repo/GLOSSARY.md"
    printf 'updated\n' >>"$repo/docs/adr/0001-init.md"
    printf 'spaces\n' >"$repo/docs/my guide with spaces.md"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "docs edits"
    make_pr_merge "$repo" pr-docs "Merge docs PR"

    local out
    out=$("$script" --repo "$repo" --event pull_request --selection-mode shadow 2>/dev/null)
    assert_plan_invariants "$out" "docs-only PR shadow"
    assert_eq "$(kv "$out" docs_only)" "true" "docs PR docs_only"
    assert_eq "$(kv "$out" plan_scope)" "docs-only" "docs PR plan_scope"
    assert_eq "$(kv "$out" expected_go_jobs)" "0" "docs PR expected_go_jobs"
    assert_eq "$(kv "$out" expected_contract_jobs)" "0" "docs PR expected_contract_jobs"
    assert_eq "$(kv "$out" expected_e2e_shards)" "0" "docs PR expected_e2e_shards"
    assert_eq "$(kv "$out" shadow_mode_active)" "false" "docs PR shadow_mode_active"
    assert_eq "$(kv "$out" go_app_matrix)" "[1]" "docs PR go_app_matrix placeholder"
    assert_eq "$(kv "$out" e2e_matrix)" "[1]" "docs PR e2e_matrix placeholder"

    # 1b. Mixed docs + code PR commit must fail closed to docs_only=false.
    git -C "$repo" checkout -q -b pr-mixed
    printf 'more docs\n' >>"$repo/docs/guide.md"
    printf '// code\n' >>"$repo/internal/tasks/tasks.go"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "mixed edits"
    make_pr_merge "$repo" pr-mixed "Merge mixed PR"

    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "mixed docs+code PR"
    assert_eq "$(kv "$out" docs_only)" "false" "mixed docs+code PR must not be docs_only"

    # 2. Multi-commit docs-only push (including doc deletion) with valid ancestor BEFORE_SHA -> docs_only=true.
    local before_sha
    before_sha=$(git -C "$repo" rev-parse HEAD)
    printf 'push doc 1\n' >>"$repo/docs/guide.md"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "docs push 1"
    git -C "$repo" rm -q docs/adr/0001-init.md
    printf 'push doc 2\n' >>"$repo/README.md"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "docs push 2"

    out=$("$script" --repo "$repo" --event push --before "$before_sha" 2>/dev/null)
    assert_plan_invariants "$out" "docs-only push"
    assert_eq "$(kv "$out" docs_only)" "true" "docs push docs_only"
    assert_eq "$(kv "$out" expected_go_jobs)" "0" "docs push expected_go_jobs"
    assert_eq "$(kv "$out" expected_contract_jobs)" "0" "docs push expected_contract_jobs"

    # Env var defaults (GITHUB_EVENT_NAME and BEFORE_SHA) work identically.
    out=$(GITHUB_EVENT_NAME=push BEFORE_SHA="$before_sha" "$script" --repo "$repo" 2>/dev/null)
    assert_plan_invariants "$out" "docs-only push via env"
    assert_eq "$(kv "$out" docs_only)" "true" "env var GITHUB_EVENT_NAME/BEFORE_SHA must work"

    # 2b. Multi-commit push where commit 1 touched code and commit 2 only touched docs -> NOT docs_only (full).
    local before_mixed
    before_mixed=$(git -C "$repo" rev-parse HEAD)
    printf '// code change\n' >>"$repo/internal/tasks/tasks.go"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "code commit"
    printf 'docs after code\n' >>"$repo/README.md"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "docs commit after code"

    out=$("$script" --repo "$repo" --event push --before "$before_mixed" --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "multi-commit push code then docs"
    assert_eq "$(kv "$out" docs_only)" "false" "multi-commit push with earlier code commit must not be docs_only"
    assert_eq "$(kv "$out" plan_scope)" "full" "multi-commit push with earlier code commit must run full"

    # 3. CI-verified docs, Omarchy plugin README, LICENSE, NOTICE, and notices/
    # MUST NOT fast-path as docs_only.
    local base_sha doc_file
    for doc_file in \
        docs/configuration.md \
        docs/outpost-drive-install.md \
        docs/development.md \
        drive/linux/omarchy-plugin/README.md \
        LICENSE \
        NOTICE \
        notices/THIRD_PARTY_NOTICES.txt; do
        base_sha=$(git -C "$repo" rev-parse HEAD)
        printf 'verified change\n' >>"$repo/$doc_file"
        git -C "$repo" add -A
        git -C "$repo" commit -q -m "touch $doc_file"
        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "ci-verified doc $doc_file"
        assert_eq "$(kv "$out" docs_only)" "false" "$doc_file must NOT be docs_only"
        git -C "$repo" reset -q --hard "$base_sha"
    done

    # Verify specific verified doc routing under enforce:
    base_sha=$(git -C "$repo" rev-parse HEAD)
    printf 'drive doc\n' >>"$repo/docs/outpost-drive-install.md"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "touch drive install doc"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_eq "$(kv "$out" run_drive_checks)" "true" "docs/outpost-drive-install.md must run drive-checks"
    assert_eq "$(kv "$out" run_drive_macos_checks)" "false" "docs/outpost-drive-install.md skips drive-macos-checks"
    assert_eq "$(kv "$out" expected_go_jobs)" "0" "docs/outpost-drive-install.md skips Go"
    git -C "$repo" reset -q --hard "$base_sha"

    printf 'omarchy doc\n' >>"$repo/drive/linux/omarchy-plugin/README.md"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "touch omarchy plugin README"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_eq "$(kv "$out" docs_only)" "false" "omarchy plugin README must NOT be docs_only"
    assert_eq "$(kv "$out" run_drive_checks)" "true" "omarchy plugin README must run drive-checks"
    assert_eq "$(kv "$out" run_drive_macos_checks)" "false" "omarchy plugin README skips drive-macos-checks"
    assert_eq "$(kv "$out" expected_go_jobs)" "0" "omarchy plugin README skips Go"
    git -C "$repo" reset -q --hard "$base_sha"

    printf 'license update\n' >>"$repo/LICENSE"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "touch LICENSE"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_eq "$(kv "$out" docs_only)" "false" "LICENSE must NOT be docs_only"
    assert_eq "$(kv "$out" run_contract_checks)" "true" "LICENSE must run contract-checks"
    assert_eq "$(kv "$out" run_drive_checks)" "true" "LICENSE must run drive-checks"
    git -C "$repo" reset -q --hard "$base_sha"

    printf 'dev doc\n' >>"$repo/docs/development.md"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "touch development doc"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_eq "$(kv "$out" run_contract_scripts)" "true" "docs/development.md must run contract-scripts"
    assert_eq "$(kv "$out" expected_go_jobs)" "0" "docs/development.md skips Go"
    git -C "$repo" reset -q --hard "$base_sha"

    # 4. Deletions, renames (with diff.renames=copies), boundary paths, and special filenames.
    git -C "$repo" config diff.renames copies

    # 4a. Code file deleted alongside docs edit -> NOT docs_only.
    base_sha=$(git -C "$repo" rev-parse HEAD)
    printf 'deleted code note\n' >>"$repo/README.md"
    git -C "$repo" rm -q internal/unrelated/unrelated.go
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "delete code with doc edit"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "code deletion with doc edit"
    assert_eq "$(kv "$out" docs_only)" "false" "code deletion alongside doc edit must not be docs_only"
    git -C "$repo" reset -q --hard "$base_sha"

    # 4b. Rename code -> docs/ -> NOT docs_only (proves --no-renames).
    git -C "$repo" mv internal/unrelated/unrelated.go docs/unrelated.md
    git -C "$repo" commit -q -m "rename go into docs"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "rename code into docs"
    assert_eq "$(kv "$out" docs_only)" "false" "rename code -> docs must not be docs_only"

    # 4c. Rename docs/ -> outside docs/ -> NOT docs_only (and fails closed to full).
    git -C "$repo" mv docs/unrelated.md unrelated.md
    git -C "$repo" commit -q -m "rename docs out of docs"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "rename docs outside docs"
    assert_eq "$(kv "$out" docs_only)" "false" "rename docs/ -> root must not be docs_only"
    assert_eq "$(kv "$out" plan_scope)" "full" "unmapped root file must fail closed to full"
    git -C "$repo" reset -q --hard "$base_sha"

    # 4d. Near-miss non-allowlisted doc paths -> NOT docs_only, fail closed to full.
    local non_doc
    for non_doc in "CONTRIBUTING.md" "docs.md" "docs-extra/guide.md" "sub/README.md" "README.md.bak"; do
        mkdir -p "$repo/$(dirname -- "$non_doc")"
        printf 'change %s\n' "$non_doc" >>"$repo/$non_doc"
        git -C "$repo" add -A
        git -C "$repo" commit -q -m "touch $non_doc"
        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "near-miss $non_doc"
        assert_eq "$(kv "$out" docs_only)" "false" "'$non_doc' must not be docs_only"
        assert_eq "$(kv "$out" plan_scope)" "full" "'$non_doc' must fail closed to full"
        git -C "$repo" reset -q --hard "$base_sha"
    done

    # 4e. Special characters (spaces, quotes, UTF-8) inside docs/ -> docs_only=true; outside -> false/full.
    printf 'unicode doc\n' >"$repo/docs/café \"notes\" (1).md"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "special doc filename"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "special doc filename"
    assert_eq "$(kv "$out" docs_only)" "true" "special filename inside docs/ must be docs_only"
    git -C "$repo" reset -q --hard "$base_sha"

    mkdir -p "$repo/src"
    printf 'unicode code\n' >"$repo/src/café \"notes\".go"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "special code filename"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "special code filename"
    assert_eq "$(kv "$out" docs_only)" "false" "special filename outside docs/ must not be docs_only"
    assert_eq "$(kv "$out" plan_scope)" "full" "unmapped special code filename must fail closed to full"
}

test_push_to_main_workflow_dispatch_and_unresolvable_base_always_full() {
    local repo="$scratch/$current/repo"
    new_repo "$repo"

    local before_sha out
    before_sha=$(git -C "$repo" rev-parse HEAD)

    # Single-pillar Web edit pushed to main -> 100% Go/Web/E2E/Mobile JS (11 Go, 18 core Contract),
    # while planner-gating mobile native and Outpost Drive off (0/4).
    printf '// web tweak\n' >>"$repo/web/src/notes/editor.tsx"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "notes tweak on main"

    out=$("$script" --repo "$repo" --event push --before "$before_sha" --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "main push web tweak"
    assert_eq "$(kv "$out" docs_only)" "false" "non-docs push docs_only"
    assert_eq "$(kv "$out" plan_scope)" "full" "non-docs push runs full core suite"
    assert_eq "$(kv "$out" expected_go_jobs)" "11" "non-docs push expected_go_jobs"
    assert_eq "$(kv "$out" expected_contract_jobs)" "18" "web-only main push skips mobile native & drive (18/22)"
    assert_eq "$(kv "$out" run_mobile_native_ios)" "false" "web-only main push skips mobile-native-ios"
    assert_eq "$(kv "$out" run_mobile_native_android)" "false" "web-only main push skips mobile-native-android"
    assert_eq "$(kv "$out" run_drive_checks)" "false" "web-only main push skips drive-checks"
    assert_eq "$(kv "$out" run_drive_macos_checks)" "false" "web-only main push skips drive-macos-checks"
    assert_eq "$(kv "$out" expected_e2e_shards)" "10" "non-docs push expected_e2e_shards"
    assert_eq "$(kv "$out" shadow_mode_active)" "false" "push never activates shadow mode"
    assert_eq "$(kv "$out" go_rest_packages)" "" "full push runs all go-rest packages"
    assert_eq "$(kv "$out" e2e_specs)" "" "full push runs all e2e specs"

    # Non-docs push touching Drive Linux enables drive-checks (19/22) while still skipping macOS/mobile native.
    before_sha=$(git -C "$repo" rev-parse HEAD)
    printf '// drive push\n' >>"$repo/drive/crates/core/src/lib.rs"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "drive linux push on main"
    out=$("$script" --repo "$repo" --event push --before "$before_sha" --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "main push drive linux"
    assert_eq "$(kv "$out" expected_go_jobs)" "11"
    assert_eq "$(kv "$out" expected_contract_jobs)" "19"
    assert_eq "$(kv "$out" run_drive_checks)" "true"
    assert_eq "$(kv "$out" run_drive_macos_checks)" "false"
    assert_eq "$(kv "$out" run_mobile_native_ios)" "false"
    assert_eq "$(kv "$out" run_mobile_native_android)" "false"

    # Non-docs push touching ci.yml enables all 4 gated jobs (22/22).
    before_sha=$(git -C "$repo" rev-parse HEAD)
    printf '# ci tweak\n' >>"$repo/.github/workflows/ci.yml"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "ci workflow push on main"
    out=$("$script" --repo "$repo" --event push --before "$before_sha" --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "main push ci.yml"
    assert_eq "$(kv "$out" expected_go_jobs)" "11"
    assert_eq "$(kv "$out" expected_contract_jobs)" "22"
    assert_eq "$(kv "$out" run_drive_checks)" "true"
    assert_eq "$(kv "$out" run_drive_macos_checks)" "true"
    assert_eq "$(kv "$out" run_mobile_native_ios)" "true"
    assert_eq "$(kv "$out" run_mobile_native_android)" "true"

    # Docs-only commit on non-fast-path events -> STILL FULL (all 22 contract jobs unconditionally)!
    before_sha=$(git -C "$repo" rev-parse HEAD)
    printf 'doc tweak\n' >>"$repo/README.md"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "doc commit"

    local ev
    for ev in workflow_dispatch schedule merge_group ""; do
        out=$("$script" --repo "$repo" --event "$ev" --before "$before_sha" --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "event '$ev'"
        assert_eq "$(kv "$out" docs_only)" "false" "event '$ev' never fast-paths docs"
        assert_eq "$(kv "$out" plan_scope)" "full" "event '$ev' is always full"
        assert_eq "$(kv "$out" expected_go_jobs)" "11" "event '$ev' go jobs"
        assert_eq "$(kv "$out" expected_contract_jobs)" "22" "event '$ev' contract jobs"
        assert_eq "$(kv "$out" expected_e2e_shards)" "10" "event '$ev' e2e shards"
        assert_eq "$(kv "$out" run_mobile_native_ios)" "true"
        assert_eq "$(kv "$out" run_mobile_native_android)" "true"
        assert_eq "$(kv "$out" run_drive_checks)" "true"
        assert_eq "$(kv "$out" run_drive_macos_checks)" "true"
    done

    # Bad BEFORE_SHA (missing, SHA-1/SHA-256 zeros, unknown, symbolic, option-like) -> fail-closed FULL (22).
    local bad_before
    for bad_before in \
        "" \
        "0000000000000000000000000000000000000000" \
        "0000000000000000000000000000000000000000000000000000000000000000" \
        "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" \
        "HEAD^1" \
        "--cached"; do
        out=$("$script" --repo "$repo" --event push --before "$bad_before" --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "bad before $bad_before"
        assert_eq "$(kv "$out" docs_only)" "false" "bad BEFORE_SHA must not be docs_only"
        assert_eq "$(kv "$out" plan_scope)" "full" "bad BEFORE_SHA must fail closed to full"
        assert_eq "$(kv "$out" expected_go_jobs)" "11"
        assert_eq "$(kv "$out" expected_contract_jobs)" "22"
    done

    # Valid commit that is NOT an ancestor of HEAD (e.g., force-push) -> fail-closed FULL (22).
    git -C "$repo" checkout -q -b side "$before_sha"
    printf 'side doc\n' >>"$repo/README.md"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "side commit"
    local non_ancestor_sha
    non_ancestor_sha=$(git -C "$repo" rev-parse HEAD)
    git -C "$repo" checkout -q main

    out=$("$script" --repo "$repo" --event push --before "$non_ancestor_sha" --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "non-ancestor BEFORE_SHA"
    assert_eq "$(kv "$out" docs_only)" "false" "non-ancestor BEFORE_SHA must not be docs_only"
    assert_eq "$(kv "$out" plan_scope)" "full" "non-ancestor BEFORE_SHA must fail closed to full"
    assert_eq "$(kv "$out" expected_go_jobs)" "11"
    assert_eq "$(kv "$out" expected_contract_jobs)" "22"

    local head_sha
    head_sha=$(git -C "$repo" rev-parse HEAD)
    out=$("$script" --repo "$repo" --event push --before "$head_sha" --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "empty push diff"
    assert_eq "$(kv "$out" plan_scope)" "full" "empty diff must fail closed to full"
    assert_eq "$(kv "$out" expected_go_jobs)" "11"
    assert_eq "$(kv "$out" expected_contract_jobs)" "22"

    # Root commit on pull_request (missing HEAD^1) -> fail-closed FULL (22).
    local root_repo="$scratch/$current/root-only"
    new_repo "$root_repo"
    out=$("$script" --repo "$root_repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "root commit PR"
    assert_eq "$(kv "$out" docs_only)" "false" "root commit PR must not be docs_only"
    assert_eq "$(kv "$out" plan_scope)" "full" "root commit PR without HEAD^1 must fail closed to full"
    assert_eq "$(kv "$out" expected_go_jobs)" "11"
    assert_eq "$(kv "$out" expected_contract_jobs)" "22"

    # Empty commit on pull_request -> fail-closed FULL (22).
    git -C "$root_repo" commit -q --allow-empty -m "empty PR commit"
    out=$("$script" --repo "$root_repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "empty PR commit"
    assert_eq "$(kv "$out" docs_only)" "false" "empty PR commit must not be docs_only"
    assert_eq "$(kv "$out" plan_scope)" "full" "empty PR commit must fail closed to full"
    assert_eq "$(kv "$out" expected_go_jobs)" "11"
    assert_eq "$(kv "$out" expected_contract_jobs)" "22"

    # Non-git directory and missing directory -> fail-closed FULL (22).
    local non_git="$scratch/$current/not-a-repo"
    mkdir -p "$non_git"
    out=$("$script" --repo "$non_git" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "non-git directory"
    assert_eq "$(kv "$out" docs_only)" "false" "non-git directory must not be docs_only"
    assert_eq "$(kv "$out" plan_scope)" "full" "non-git directory must fail closed to full"
    assert_eq "$(kv "$out" expected_go_jobs)" "11"
    assert_eq "$(kv "$out" expected_contract_jobs)" "22"

    out=$("$script" --repo "$scratch/$current/missing-dir" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "missing repo"
    assert_eq "$(kv "$out" plan_scope)" "full" "missing repo must fail closed to full"
    assert_eq "$(kv "$out" expected_go_jobs)" "11"
    assert_eq "$(kv "$out" expected_contract_jobs)" "22"
}

test_single_pillar_web_pr_shadow_and_enforce() {
    local repo="$scratch/$current"
    new_repo "$repo"

    git -C "$repo" checkout -q -b pr-web-notes
    printf '// notes editor tweak\n' >>"$repo/web/src/notes/editor.tsx"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "notes editor tweak"
    make_pr_merge "$repo" pr-web-notes "Merge web notes PR"

    # Enforce mode: skip Go, Mobile, Drive, contract-scripts; run build-binaries,
    # contract-web, contract-checks, and narrowed duration-balanced E2E.
    local enforce_out
    enforce_out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$enforce_out" "web notes enforce"
    assert_eq "$(kv "$enforce_out" docs_only)" "false"
    assert_eq "$(kv "$enforce_out" plan_scope)" "focused"
    assert_eq "$(kv "$enforce_out" shadow_mode_active)" "false"
    assert_eq "$(kv "$enforce_out" expected_go_jobs)" "0" "web PR must skip Go shards"
    assert_eq "$(kv "$enforce_out" run_go_vet)" "false"
    assert_eq "$(kv "$enforce_out" run_go_app)" "false"
    assert_eq "$(kv "$enforce_out" run_go_drive)" "false"
    assert_eq "$(kv "$enforce_out" run_go_rest)" "false"
    assert_eq "$(kv "$enforce_out" run_build_binaries)" "true"
    assert_eq "$(kv "$enforce_out" run_contract_web)" "true"
    assert_eq "$(kv "$enforce_out" run_contract_checks)" "true"
    assert_eq "$(kv "$enforce_out" run_e2e)" "true"
    assert_eq "$(kv "$enforce_out" run_contract_scripts)" "false"
    assert_eq "$(kv "$enforce_out" run_mobile_checks)" "false"
    assert_eq "$(kv "$enforce_out" run_mobile_unit)" "false"
    assert_eq "$(kv "$enforce_out" run_mobile_integration)" "false"
    assert_eq "$(kv "$enforce_out" run_mobile_native_ios)" "false"
    assert_eq "$(kv "$enforce_out" run_mobile_native_android)" "false"
    assert_eq "$(kv "$enforce_out" run_drive_checks)" "false"
    assert_eq "$(kv "$enforce_out" run_drive_macos_checks)" "false"

    local specs shards
    specs=$(kv "$enforce_out" e2e_specs)
    shards=$(kv "$enforce_out" e2e_shards)
    assert_contains "$specs" "e2e/notes.e2e.ts" "notes spec selected"
    assert_contains "$specs" "e2e/note-links.e2e.ts" "note-links spec selected"
    assert_contains "$specs" "e2e/tasks-dialog.e2e.ts" "notes aligns with notes-editor-core (tasks-dialog)"
    assert_contains "$specs" "e2e/workbench.e2e.ts" "notes aligns with notes-editor-core (workbench)"
    assert_contains "$specs" "e2e/drive-markdown.e2e.ts" "notes aligns with notes-editor-core (drive-markdown)"
    assert_contains "$specs" "e2e/mail-compose.e2e.ts" "notes aligns with notes-editor-core (mail-compose)"
    assert_contains "$specs" "e2e/virtual-lists.e2e.ts" "notes selects virtual-lists"
    assert_contains "$specs" "e2e/zero-wait.e2e.ts" "notes selects zero-wait"
    assert_contains "$specs" "e2e/drafts.e2e.ts" "cross-pillar drafts spec selected"
    assert_contains "$specs" "e2e/unified-search.e2e.ts" "cross-pillar search spec selected"
    assert_not_contains "$specs" "e2e/calendar.e2e.ts" "unrelated calendar spec omitted"
    assert_not_contains "$specs" "e2e/contacts.e2e.ts" "unrelated contacts spec omitted"
    # Weight total for notes + parity specs + 7 cross-pillar = 945s -> ceil(945/400) = 3 shards.
    assert_eq "$shards" "3" "notes web PR dynamic e2e_shards"
    assert_eq "$(kv "$enforce_out" e2e_matrix)" "[1,2,3]" "notes web PR e2e_matrix"
    assert_eq "$(kv "$enforce_out" expected_contract_jobs)" "6" "build-binaries + contract-web + contract-checks + 3 e2e = 6"

    # Shadow mode (default): executes full core suite (11 Go / 18 core Contract / 10 E2E)
    # while genuinely skipping unrelated mobile native and Drive jobs AND excluding them
    # from shadow_would_skip_jobs!
    local shadow_out summary_file shadow_json
    summary_file="$scratch/$current-summary.md"
    shadow_json="$scratch/$current-shadow/shadow-plan.json"
    shadow_out=$("$script" --repo "$repo" --event pull_request --summary-file "$summary_file" --shadow-plan-out "$shadow_json" 2>/dev/null)
    assert_plan_invariants "$shadow_out" "web notes shadow"
    assert_eq "$(kv "$shadow_out" selection_mode)" "shadow" "default mode is shadow"
    assert_eq "$(kv "$shadow_out" plan_scope)" "full" "shadow executes full core suite"
    assert_eq "$(kv "$shadow_out" expected_go_jobs)" "11" "shadow executes 11 go jobs"
    assert_eq "$(kv "$shadow_out" expected_contract_jobs)" "18" "shadow skips unrelated native/drive (18/22 contract jobs)"
    assert_eq "$(kv "$shadow_out" run_mobile_native_ios)" "false" "shadow genuinely skips unrelated mobile-native-ios"
    assert_eq "$(kv "$shadow_out" run_mobile_native_android)" "false" "shadow genuinely skips unrelated mobile-native-android"
    assert_eq "$(kv "$shadow_out" run_drive_checks)" "false" "shadow genuinely skips unrelated drive-checks"
    assert_eq "$(kv "$shadow_out" run_drive_macos_checks)" "false" "shadow genuinely skips unrelated drive-macos-checks"
    assert_eq "$(kv "$shadow_out" expected_e2e_shards)" "10" "shadow executes 10 e2e shards"
    assert_eq "$(kv "$shadow_out" e2e_specs)" "" "shadow executes all e2e specs"
    assert_eq "$(kv "$shadow_out" shadow_mode_active)" "true"
    assert_eq "$(kv "$shadow_out" shadow_scope)" "focused"
    assert_eq "$(kv "$shadow_out" shadow_expected_go_jobs)" "0"
    assert_eq "$(kv "$shadow_out" shadow_expected_contract_jobs)" "6"
    assert_eq "$(kv "$shadow_out" shadow_expected_e2e_shards)" "3"
    assert_contains "$(kv "$shadow_out" shadow_would_skip_jobs)" "go-vet"
    assert_contains "$(kv "$shadow_out" shadow_would_skip_jobs)" "go-app"
    assert_contains "$(kv "$shadow_out" shadow_would_skip_jobs)" "mobile-checks"
    assert_not_contains "$(kv "$shadow_out" shadow_would_skip_jobs)" "drive-checks" "genuinely skipped drive-checks excluded from shadow_would_skip_jobs"
    assert_not_contains "$(kv "$shadow_out" shadow_would_skip_jobs)" "drive-macos-checks" "genuinely skipped drive-macos-checks excluded from shadow_would_skip_jobs"
    assert_not_contains "$(kv "$shadow_out" shadow_would_skip_jobs)" "mobile-native-ios" "genuinely skipped mobile-native-ios excluded from shadow_would_skip_jobs"
    assert_not_contains "$(kv "$shadow_out" shadow_would_skip_jobs)" "mobile-native-android" "genuinely skipped mobile-native-android excluded from shadow_would_skip_jobs"
    assert_contains "$(cat "$summary_file")" "Shadow"
    assert_contains "$(cat "$summary_file")" "go-app"
    python3 -I - "$shadow_json" <<'PY' || fail "shadow-plan.json verification failed"
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    doc = json.load(fh)
assert doc["shadow_mode_active"] is True
assert doc["shadow_scope"] == "focused"
assert "go-app" in doc["would_skip_jobs"]
for skipped in ("drive-checks", "drive-macos-checks", "mobile-native-ios", "mobile-native-android"):
    assert skipped not in doc["would_skip_jobs"], f"{skipped} should not be in would_skip_jobs"
assert doc["go_rest_planned"] is False
assert doc["e2e_planned"] is True
assert doc["e2e_all"] is False
assert "e2e/notes.e2e.ts" in doc["e2e_specs"]
assert "e2e/calendar.e2e.ts" not in doc["e2e_specs"]
PY

    # web/src/settings/** and web/src/account/** match ALL split settings*.e2e.ts specs via wildcard!
    local settings_base settings_out account_out
    settings_base=$(git -C "$repo" rev-parse HEAD)
    printf '// settings tweak\n' >>"$repo/web/src/settings/general.tsx"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "settings tweak"
    settings_out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$settings_out" "web settings enforce"
    assert_contains "$(kv "$settings_out" e2e_specs)" "e2e/settings.e2e.ts"
    assert_contains "$(kv "$settings_out" e2e_specs)" "e2e/settings-phone-surfaces-admin.e2e.ts"
    assert_contains "$(kv "$settings_out" e2e_specs)" "e2e/settings-phone-surfaces-apps.e2e.ts"
    assert_contains "$(kv "$settings_out" e2e_specs)" "e2e/settings-phone-surfaces-settings.e2e.ts"
    git -C "$repo" reset -q --hard "$settings_base"

    printf '// account tweak\n' >>"$repo/web/src/account/profile.tsx"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "account tweak"
    account_out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$account_out" "web account enforce"
    assert_contains "$(kv "$account_out" e2e_specs)" "e2e/settings.e2e.ts"
    assert_contains "$(kv "$account_out" e2e_specs)" "e2e/settings-phone-surfaces-admin.e2e.ts"
    assert_contains "$(kv "$account_out" e2e_specs)" "e2e/settings-phone-surfaces-apps.e2e.ts"
    assert_contains "$(kv "$account_out" e2e_specs)" "e2e/settings-phone-surfaces-settings.e2e.ts"
    git -C "$repo" reset -q --hard "$settings_base"

    # web/src/components/** expands to full E2E (10 shards, e2e_specs="") while skipping Go.
    git -C "$repo" checkout -q -b pr-web-components
    printf '// shared UI primitive\n' >>"$repo/web/src/components/button.tsx"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "components tweak"
    make_pr_merge "$repo" pr-web-components "Merge web components PR"

    local comp_out
    comp_out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$comp_out" "web components enforce"
    assert_eq "$(kv "$comp_out" expected_go_jobs)" "0"
    assert_eq "$(kv "$comp_out" e2e_shards)" "10" "web/src/components/** must run full E2E"
    assert_eq "$(kv "$comp_out" e2e_specs)" "" "web/src/components/** must not narrow E2E specs"

    # Shared frontend plumbing dirs (cache, session, shell, lib, realtime, routing, api) expand to full E2E while skipping Go, Mobile, and Drive.
    local shared_base shared_dir shared_out
    shared_base=$(git -C "$repo" rev-parse HEAD)
    for shared_dir in cache session shell lib realtime routing api; do
        git -C "$repo" checkout -q -b "pr-web-${shared_dir}"
        mkdir -p "$repo/web/src/${shared_dir}"
        printf 'export const shared = 1;\n' >"$repo/web/src/${shared_dir}/mod.ts"
        git -C "$repo" add -A
        git -C "$repo" commit -q -m "${shared_dir} tweak"
        make_pr_merge "$repo" "pr-web-${shared_dir}" "Merge web ${shared_dir} PR"

        shared_out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$shared_out" "web ${shared_dir} enforce"
        assert_eq "$(kv "$shared_out" plan_scope)" "focused" "web/src/${shared_dir}/** must stay focused (not fail closed)"
        assert_eq "$(kv "$shared_out" expected_go_jobs)" "0" "web/src/${shared_dir}/** must skip Go"
        assert_eq "$(kv "$shared_out" run_contract_web)" "true" "web/src/${shared_dir}/** must run contract-web"
        assert_eq "$(kv "$shared_out" run_contract_checks)" "true" "web/src/${shared_dir}/** must run contract-checks"
        assert_eq "$(kv "$shared_out" run_mobile_checks)" "false" "web/src/${shared_dir}/** must skip mobile-checks"
        assert_eq "$(kv "$shared_out" run_drive_checks)" "false" "web/src/${shared_dir}/** must skip drive-checks"
        assert_eq "$(kv "$shared_out" run_drive_macos_checks)" "false" "web/src/${shared_dir}/** must skip drive-macos-checks"
        assert_eq "$(kv "$shared_out" e2e_shards)" "10" "web/src/${shared_dir}/** must run full E2E"
        assert_eq "$(kv "$shared_out" e2e_specs)" "" "web/src/${shared_dir}/** must not narrow E2E specs"
        git -C "$repo" reset -q --hard "$shared_base"
    done

    # web/src/tasks/** selects workbench.e2e.ts + virtual-lists.e2e.ts + zero-wait.e2e.ts.
    git -C "$repo" checkout -q -b pr-web-tasks
    printf '// tasks tweak\n' >>"$repo/web/src/tasks/list.tsx"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "tasks tweak"
    make_pr_merge "$repo" pr-web-tasks "Merge web tasks PR"

    local tasks_out
    tasks_out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$tasks_out" "web tasks enforce"
    assert_contains "$(kv "$tasks_out" e2e_specs)" "e2e/tasks.e2e.ts"
    assert_contains "$(kv "$tasks_out" e2e_specs)" "e2e/workbench.e2e.ts"
    assert_contains "$(kv "$tasks_out" e2e_specs)" "e2e/virtual-lists.e2e.ts"
    assert_contains "$(kv "$tasks_out" e2e_specs)" "e2e/zero-wait.e2e.ts"

    # Per-pattern stale E2E check: deleting one mapped spec (tasks-dialog.e2e.ts)
    # when editing web/src/notes/** must warn and fail closed to full E2E (10 shards).
    git -C "$repo" checkout -q -b pr-stale-pattern
    git -C "$repo" rm -q web/e2e/tasks-dialog.e2e.ts
    printf '// notes tweak after delete\n' >>"$repo/web/src/notes/editor.tsx"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "notes tweak with missing mapped spec"
    make_pr_merge "$repo" pr-stale-pattern "Merge stale pattern PR"

    local stale_out stale_err
    stale_out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>"$scratch/$current-stale.err")
    stale_err=$(cat "$scratch/$current-stale.err")
    assert_plan_invariants "$stale_out" "stale pattern fail-closed"
    assert_eq "$(kv "$stale_out" run_contract_scripts)" "true" "deleting web/e2e/*.e2e.ts must run contract-scripts"
    assert_eq "$(kv "$stale_out" e2e_shards)" "10" "stale individual pattern must expand to full E2E"
    assert_eq "$(kv "$stale_out" e2e_specs)" "" "stale individual pattern must clear narrowed e2e_specs"
    assert_contains "$stale_err" "stale E2E pattern 'tasks-dialog.e2e.ts'"

    # Editing or adding a web/e2e/*.e2e.ts spec in enforce mode MUST enable
    # contract-scripts (so --check-e2e-coverage and e2e-shard tests run) and
    # count it in expected_contract_jobs.
    local e2e_base e2e_out
    e2e_base=$(git -C "$repo" rev-parse HEAD)
    printf "// edited spec\n" >>"$repo/web/e2e/contacts.e2e.ts"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "edit contacts e2e spec"
    e2e_out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$e2e_out" "edit e2e spec enforce"
    assert_eq "$(kv "$e2e_out" plan_scope)" "focused"
    assert_eq "$(kv "$e2e_out" expected_go_jobs)" "0"
    assert_eq "$(kv "$e2e_out" run_contract_scripts)" "true" "editing web/e2e/*.e2e.ts must enable contract-scripts"
    assert_eq "$(kv "$e2e_out" run_contract_web)" "true"
    assert_eq "$(kv "$e2e_out" run_contract_checks)" "true"
    assert_eq "$(kv "$e2e_out" run_build_binaries)" "true"
    assert_eq "$(kv "$e2e_out" run_e2e)" "true"
    assert_contains "$(kv "$e2e_out" e2e_specs)" "e2e/contacts.e2e.ts"
    # build-binaries + contract-scripts + contract-web + contract-checks + 1 e2e shard = 5
    assert_eq "$(kv "$e2e_out" e2e_shards)" "1"
    assert_eq "$(kv "$e2e_out" expected_contract_jobs)" "5" "expected_contract_jobs must include contract-scripts"
    git -C "$repo" reset -q --hard "$e2e_base"

    printf "test('new spec', () => {});\n" >"$repo/web/e2e/brand-new.e2e.ts"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "add new e2e spec"
    e2e_out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$e2e_out" "add e2e spec enforce"
    assert_eq "$(kv "$e2e_out" run_contract_scripts)" "true" "adding web/e2e/*.e2e.ts must enable contract-scripts"
    assert_contains "$(kv "$e2e_out" e2e_specs)" "e2e/brand-new.e2e.ts"
    assert_eq "$(kv "$e2e_out" expected_contract_jobs)" "$((4 + $(kv "$e2e_out" e2e_shards)))"
    git -C "$repo" reset -q --hard "$e2e_base"

    # Off mode: executes full core suite without shadow recording, still gating unrelated native/drive off (18/22).
    local off_out
    off_out=$("$script" --repo "$repo" --event pull_request --selection-mode off 2>/dev/null)
    assert_plan_invariants "$off_out" "web notes off"
    assert_eq "$(kv "$off_out" plan_scope)" "full"
    assert_eq "$(kv "$off_out" expected_go_jobs)" "11"
    assert_eq "$(kv "$off_out" expected_contract_jobs)" "18"
    assert_eq "$(kv "$off_out" run_mobile_native_ios)" "false"
    assert_eq "$(kv "$off_out" run_mobile_native_android)" "false"
    assert_eq "$(kv "$off_out" run_drive_checks)" "false"
    assert_eq "$(kv "$off_out" run_drive_macos_checks)" "false"
    assert_eq "$(kv "$off_out" shadow_mode_active)" "false"
}

test_single_pillar_go_pr_keeps_full_go_app_and_narrows_go_rest() {
    local repo="$scratch/$current"
    new_repo "$repo"

    # 1. Edit internal/tasks/tasks.go (direct reverse dep: internal/tasksconsumer + internal/app).
    git -C "$repo" checkout -q -b pr-go-tasks
    printf 'package tasks\nfunc Value() int { return 2 }\n' >"$repo/internal/tasks/tasks.go"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "update tasks package"
    make_pr_merge "$repo" pr-go-tasks "Merge Go tasks PR"

    local out
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "go tasks enforce"
    assert_eq "$(kv "$out" plan_scope)" "focused"
    assert_eq "$(kv "$out" run_go_vet)" "true"
    assert_eq "$(kv "$out" run_go_app)" "true" "Go PR MUST always keep full go-app"
    assert_eq "$(kv "$out" go_app_shards)" "4" "Go PR MUST always run all 4 go-app shards"
    assert_eq "$(kv "$out" run_go_drive)" "false" "tasks PR must skip go-drive"
    assert_eq "$(kv "$out" go_drive_matrix)" "[1]" "skipped go-drive still emits placeholder [1]"
    assert_eq "$(kv "$out" run_go_rest)" "true"
    assert_eq "$(kv "$out" go_rest_shards)" "1" "tasks+tasksconsumer weight 40s fits in 1 shard"
    assert_eq "$(kv "$out" expected_go_jobs)" "6" "1 vet + 4 go-app + 0 go-drive + 1 go-rest = 6"

    local rest_pkgs
    rest_pkgs=$(kv "$out" go_rest_packages)
    assert_contains "$rest_pkgs" "example.test/outpost/internal/tasks"
    assert_contains "$rest_pkgs" "example.test/outpost/internal/tasksconsumer"
    assert_contains "$rest_pkgs" "example.test/outpost/internal/taskstop" "transitive reverse importer must be selected"
    assert_contains "$rest_pkgs" "example.test/outpost/internal/auditaction" "Go change under internal/ must always include internal/auditaction"
    assert_not_contains "$rest_pkgs" "example.test/outpost/internal/unrelated"
    assert_not_contains "$rest_pkgs" "example.test/outpost/internal/app"
    assert_not_contains "$rest_pkgs" "example.test/outpost/internal/drive"

    assert_eq "$(kv "$out" run_build_binaries)" "true"
    assert_eq "$(kv "$out" run_contract_checks)" "true"
    assert_eq "$(kv "$out" run_mobile_integration)" "true"
    assert_eq "$(kv "$out" run_e2e)" "true"
    assert_contains "$(kv "$out" e2e_specs)" "e2e/tasks.e2e.ts"
    assert_contains "$(kv "$out" e2e_specs)" "e2e/drafts.e2e.ts"
    assert_eq "$(kv "$out" run_contract_web)" "false"
    assert_eq "$(kv "$out" run_mobile_checks)" "false"
    assert_eq "$(kv "$out" run_mobile_unit)" "false"
    assert_eq "$(kv "$out" run_drive_checks)" "false"
    assert_eq "$(kv "$out" run_drive_macos_checks)" "false"

    # 1b. Edit internal/contacts/contacts.go -> always includes internal/auditaction.
    git -C "$repo" checkout -q -b pr-go-contacts
    printf 'package contacts\nfunc List() int { return 2 }\n' >"$repo/internal/contacts/contacts.go"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "update contacts"
    make_pr_merge "$repo" pr-go-contacts "Merge Go contacts PR"

    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "go contacts enforce"
    rest_pkgs=$(kv "$out" go_rest_packages)
    assert_contains "$rest_pkgs" "example.test/outpost/internal/contacts"
    assert_contains "$rest_pkgs" "example.test/outpost/internal/auditaction"
    assert_not_contains "$rest_pkgs" "example.test/outpost/internal/unrelated"

    # 1c. Edit internal/calendar/testdata/imip/invite.ics -> includes internal/mail + mail*.e2e.ts.
    git -C "$repo" checkout -q -b pr-cal-testdata
    printf 'SUMMARY:Updated\n' >>"$repo/internal/calendar/testdata/imip/invite.ics"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "update calendar imip testdata"
    make_pr_merge "$repo" pr-cal-testdata "Merge calendar testdata PR"

    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "calendar testdata enforce"
    rest_pkgs=$(kv "$out" go_rest_packages)
    assert_contains "$rest_pkgs" "example.test/outpost/internal/calendar"
    assert_contains "$rest_pkgs" "example.test/outpost/internal/mail" "internal/calendar/testdata must select internal/mail"
    assert_contains "$(kv "$out" e2e_specs)" "e2e/mail.e2e.ts"

    # 2. Edit internal/drive/drive.go -> enables go-drive (2 shards) + drive-checks + drive-macos-checks + full go-app (4).
    git -C "$repo" checkout -q -b pr-go-drive
    printf 'package drive\nfunc Sync() { _ = 1 }\n' >"$repo/internal/drive/drive.go"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "update internal/drive"
    make_pr_merge "$repo" pr-go-drive "Merge Go drive PR"

    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "go drive enforce"
    assert_eq "$(kv "$out" run_go_vet)" "true"
    assert_eq "$(kv "$out" run_go_app)" "true"
    assert_eq "$(kv "$out" go_app_shards)" "4"
    assert_eq "$(kv "$out" run_go_drive)" "true"
    assert_eq "$(kv "$out" go_drive_shards)" "2"
    assert_eq "$(kv "$out" run_drive_checks)" "true"
    assert_eq "$(kv "$out" run_drive_macos_checks)" "true"
    assert_contains "$(kv "$out" e2e_specs)" "e2e/drive.e2e.ts"
}

test_single_pillar_mobile_pr_variants() {
    local repo="$scratch/$current"
    new_repo "$repo"
    local base_sha out
    base_sha=$(git -C "$repo" rev-parse HEAD)

    # 1. Mobile JS-only PR (mobile/src/**) -> skips Go, Web/E2E, Drive, and both mobile native jobs.
    printf '// inbox tweak\n' >>"$repo/mobile/src/screens/Inbox.tsx"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "mobile screen tweak"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "mobile src enforce"
    assert_eq "$(kv "$out" plan_scope)" "focused"
    assert_eq "$(kv "$out" expected_go_jobs)" "0"
    assert_eq "$(kv "$out" run_mobile_checks)" "true"
    assert_eq "$(kv "$out" run_mobile_unit)" "true"
    assert_eq "$(kv "$out" mobile_unit_shards)" "2"
    assert_eq "$(kv "$out" run_build_binaries)" "true"
    assert_eq "$(kv "$out" run_mobile_integration)" "true"
    assert_eq "$(kv "$out" run_mobile_native_ios)" "false"
    assert_eq "$(kv "$out" run_mobile_native_android)" "false"
    assert_eq "$(kv "$out" run_drive_macos_checks)" "false"
    assert_eq "$(kv "$out" run_e2e)" "false"
    assert_eq "$(kv "$out" expected_contract_jobs)" "5"
    git -C "$repo" reset -q --hard "$base_sha"

    # 2. Shared native trigger (plugin, app.config, identity manifest, scripts, shared module config/src)
    #    -> runs BOTH mobile-native-ios and mobile-native-android without drive-macos-checks.
    local shared_native
    for shared_native in \
        "mobile/plugins/withWidget.js" \
        "mobile/app.config.ts" \
        "mobile/identity.manifest.json" \
        "mobile/scripts/check-prebuilt-manifest.mjs" \
        "mobile/scripts/release-mobile.sh" \
        "mobile/modules/outpost-push/expo-module.config.json" \
        "mobile/modules/outpost-push/src/index.ts"; do
        printf '// shared native tweak %s\n' "$shared_native" >>"$repo/$shared_native"
        git -C "$repo" add -A
        git -C "$repo" commit -q -m "touch $shared_native"
        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "shared native $shared_native"
        assert_eq "$(kv "$out" run_mobile_native_ios)" "true" "$shared_native must enable mobile-native-ios"
        assert_eq "$(kv "$out" run_mobile_native_android)" "true" "$shared_native must enable mobile-native-android"
        assert_eq "$(kv "$out" run_drive_macos_checks)" "false" "$shared_native must not enable drive-macos-checks"
        if [[ $shared_native == mobile/scripts/release-*.sh ]]; then
            assert_eq "$(kv "$out" run_contract_scripts)" "true" "$shared_native must also enable contract-scripts"
            assert_eq "$(kv "$out" expected_contract_jobs)" "8" "$shared_native contract count"
        else
            assert_eq "$(kv "$out" expected_contract_jobs)" "7" "$shared_native contract count"
        fi
        git -C "$repo" reset -q --hard "$base_sha"
    done

    # 3. iOS-only module paths (non-shared) -> mobile-native-ios ONLY (skips Android & Drive macOS).
    local ios_only
    for ios_only in \
        "mobile/modules/outpost-push/ios/Push.swift" \
        "mobile/modules/outpost-app-icon/ios/Icon.swift"; do
        printf '// ios tweak\n' >>"$repo/$ios_only"
        git -C "$repo" add -A
        git -C "$repo" commit -q -m "touch $ios_only"
        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "ios-only $ios_only"
        assert_eq "$(kv "$out" run_mobile_native_ios)" "true" "$ios_only must enable mobile-native-ios"
        assert_eq "$(kv "$out" run_mobile_native_android)" "false" "$ios_only must skip mobile-native-android"
        assert_eq "$(kv "$out" run_drive_macos_checks)" "false" "$ios_only must skip drive-macos-checks"
        assert_eq "$(kv "$out" expected_contract_jobs)" "6"
        git -C "$repo" reset -q --hard "$base_sha"
    done

    # 4. Android-only module paths -> mobile-native-android ONLY (skips macOS iOS & Drive macOS).
    local android_only
    for android_only in \
        "mobile/modules/outpost-push/android/Push.kt" \
        "mobile/modules/outpost-documents-provider/android/Docs.kt" \
        "mobile/modules/outpost-documents-provider/src/index.ts"; do
        printf '// android tweak\n' >>"$repo/$android_only"
        git -C "$repo" add -A
        git -C "$repo" commit -q -m "touch $android_only"
        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "android-only $android_only"
        assert_eq "$(kv "$out" run_mobile_native_ios)" "false" "$android_only must skip mobile-native-ios"
        assert_eq "$(kv "$out" run_mobile_native_android)" "true" "$android_only must enable mobile-native-android"
        assert_eq "$(kv "$out" run_drive_macos_checks)" "false" "$android_only must skip drive-macos-checks"
        assert_eq "$(kv "$out" expected_contract_jobs)" "6"
        git -C "$repo" reset -q --hard "$base_sha"
    done

    # 5. Shared Swift module paths (outpost-auth-store/ios, outpost-file-provider, Packages)
    #    -> mobile-native-ios AND drive-macos-checks, while skipping Android!
    local shared_swift
    for shared_swift in \
        "mobile/modules/outpost-auth-store/ios/Auth.swift" \
        "mobile/modules/outpost-file-provider/ios/FP.swift" \
        "mobile/modules/outpost-file-provider/src/index.ts" \
        "mobile/modules/Packages/OutpostAuthStoreCore/Core.swift"; do
        printf '// swift shared tweak\n' >>"$repo/$shared_swift"
        git -C "$repo" add -A
        git -C "$repo" commit -q -m "touch $shared_swift"
        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "shared swift $shared_swift"
        assert_eq "$(kv "$out" run_mobile_native_ios)" "true" "$shared_swift must enable mobile-native-ios"
        assert_eq "$(kv "$out" run_mobile_native_android)" "false" "$shared_swift must skip mobile-native-android"
        assert_eq "$(kv "$out" run_drive_macos_checks)" "true" "$shared_swift must enable drive-macos-checks"
        assert_eq "$(kv "$out" expected_contract_jobs)" "7"
        git -C "$repo" reset -q --hard "$base_sha"
    done
}

test_single_pillar_drive_and_scripts_prs() {
    local repo="$scratch/$current"
    new_repo "$repo"
    local base_sha out
    base_sha=$(git -C "$repo" rev-parse HEAD)

    # 1. Linux Drive PR (drive/** excluding drive/macos/) -> ONLY drive-checks.
    printf '// drive core\n' >>"$repo/drive/crates/core/src/lib.rs"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "drive core tweak"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "drive linux enforce"
    assert_eq "$(kv "$out" expected_go_jobs)" "0"
    assert_eq "$(kv "$out" run_drive_checks)" "true"
    assert_eq "$(kv "$out" run_drive_macos_checks)" "false"
    assert_eq "$(kv "$out" run_contract_scripts)" "false"
    assert_eq "$(kv "$out" run_build_binaries)" "false"
    assert_eq "$(kv "$out" expected_contract_jobs)" "1"
    git -C "$repo" reset -q --hard "$base_sha"

    # 1b. drive/ci/Dockerfile-only PR -> drive-checks AND contract-scripts (check-drive-packaging-pins).
    mkdir -p "$repo/drive/ci"
    printf 'FROM debian:trixie-slim\n' >"$repo/drive/ci/Dockerfile"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "drive ci Dockerfile tweak"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "drive ci Dockerfile enforce"
    assert_eq "$(kv "$out" plan_scope)" "focused"
    assert_eq "$(kv "$out" expected_go_jobs)" "0"
    assert_eq "$(kv "$out" run_drive_checks)" "true" "drive/ci/Dockerfile must run drive-checks"
    assert_eq "$(kv "$out" run_drive_macos_checks)" "false" "drive/ci/Dockerfile skips drive-macos-checks"
    assert_eq "$(kv "$out" run_contract_scripts)" "true" "drive/ci/Dockerfile must run contract-scripts"
    assert_eq "$(kv "$out" run_build_binaries)" "false"
    assert_eq "$(kv "$out" run_e2e)" "false"
    assert_eq "$(kv "$out" expected_contract_jobs)" "2"
    git -C "$repo" reset -q --hard "$base_sha"

    # 2. macOS Drive PR (drive/macos/**) -> ONLY drive-macos-checks.
    printf '// macos drive\n' >>"$repo/drive/macos/App/Main.swift"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "drive macos tweak"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "drive macos enforce"
    assert_eq "$(kv "$out" expected_go_jobs)" "0"
    assert_eq "$(kv "$out" run_drive_checks)" "false"
    assert_eq "$(kv "$out" run_drive_macos_checks)" "true"
    assert_eq "$(kv "$out" expected_contract_jobs)" "1"
    git -C "$repo" reset -q --hard "$base_sha"

    # 3. Standalone script PRs -> ONLY contract-scripts without expanding to full Go/E2E.
    local standalone_script
    for standalone_script in \
        "scripts/build-release" \
        "scripts/check-drive-packaging-pins" \
        "scripts/check-drive-packaging-pins.test.sh" \
        "scripts/check-go-test-hygiene.go" \
        "scripts/check-repo-contracts" \
        "scripts/check-repo-contracts.test.sh" \
        "scripts/refresh-ci-weights" \
        "scripts/refresh-ci-weights.test.sh"; do
        printf '# tweak %s\n' "$standalone_script" >>"$repo/$standalone_script"
        git -C "$repo" add -A
        git -C "$repo" commit -q -m "touch $standalone_script"
        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "standalone script $standalone_script enforce"
        assert_eq "$(kv "$out" plan_scope)" "focused" "$standalone_script must stay focused"
        assert_eq "$(kv "$out" expected_go_jobs)" "0" "$standalone_script must skip Go"
        assert_eq "$(kv "$out" run_contract_scripts)" "true" "$standalone_script must run contract-scripts"
        assert_eq "$(kv "$out" run_build_binaries)" "false" "$standalone_script must skip build-binaries"
        assert_eq "$(kv "$out" run_e2e)" "false" "$standalone_script must skip E2E"
        assert_eq "$(kv "$out" expected_contract_jobs)" "1" "$standalone_script expected_contract_jobs"
        git -C "$repo" reset -q --hard "$base_sha"
    done

    # 3b. CODING_STANDARDS.md is docs-only (skips Go, contract, and E2E).
    printf '\n<!-- tweak -->\n' >>"$repo/CODING_STANDARDS.md"
    git -C "$repo" add CODING_STANDARDS.md
    git -C "$repo" commit -q -m "touch CODING_STANDARDS.md"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "CODING_STANDARDS.md docs-only"
    assert_eq "$(kv "$out" plan_scope)" "docs-only" "CODING_STANDARDS.md must be docs-only"
    assert_eq "$(kv "$out" docs_only)" "true" "CODING_STANDARDS.md docs_only"
    assert_eq "$(kv "$out" expected_go_jobs)" "0" "CODING_STANDARDS.md skips Go"
    assert_eq "$(kv "$out" expected_contract_jobs)" "0" "CODING_STANDARDS.md skips contract"
    git -C "$repo" reset -q --hard "$base_sha"

    # 4. Shared CI planner script (scripts/ci-plan) -> fail-closed FULL (all 22 contract jobs).
    printf '# planner tweak\n' >>"$repo/scripts/ci-plan"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "ci-plan tweak"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "ci-plan script fail-closed"
    assert_eq "$(kv "$out" plan_scope)" "full"
    assert_eq "$(kv "$out" expected_go_jobs)" "11"
    assert_eq "$(kv "$out" expected_contract_jobs)" "22"
    assert_eq "$(kv "$out" expected_e2e_shards)" "10"
}

test_shared_plumbing_and_unmapped_paths_fail_closed() {
    local repo="$scratch/$current"
    new_repo "$repo"
    local base_sha p out
    base_sha=$(git -C "$repo" rev-parse HEAD)

    # Shared plumbing / unmapped paths always fail closed on the core Go/Web/E2E/Mobile JS
    # suite (11 Go jobs + 18 core Contract jobs), while gating mobile-native-{ios,android}
    # and drive-{checks,macos-checks} by exact path lists across off/shadow/enforce/push.
    # Format: path|ios|android|drive_linux|drive_macos
    local spec want_ios want_android want_drive want_drive_macos want_contract
    for spec in \
        "internal/auth/auth.go|false|false|true|true" \
        "internal/db/migrations/00002_next.sql|false|false|true|true" \
        "internal/db/queries/drive.sql|false|false|true|true" \
        "internal/httpapi/api.go|false|false|false|false" \
        "internal/httpapi/drive_files.go|false|false|true|true" \
        "internal/httpapi/devices_list.go|false|false|true|true" \
        "internal/httpapi/oauth_token.go|false|false|true|true" \
        "internal/httpapi/client_protocol.go|false|false|true|true" \
        "internal/httpapi/shares_public.go|false|false|true|true" \
        "internal/httpapi/meta.go|false|false|true|true" \
        "internal/httpapi/preferences.go|false|false|true|true" \
        "internal/httpx/mw.go|false|false|false|false" \
        "internal/httpx/idempotency.go|false|false|true|true" \
        "internal/config/config.go|false|false|false|false" \
        "internal/sse/hub.go|false|false|true|true" \
        "internal/sync/delta.go|false|false|true|true" \
        "cmd/outpost/main.go|false|false|true|true" \
        "api/openapi.json|false|false|true|true" \
        "packages/api-client/src/index.ts|false|false|false|false" \
        "go.mod|false|false|true|true" \
        "go.sum|false|false|true|true" \
        "web/package.json|false|false|false|false" \
        "mobile/package.json|true|true|false|false" \
        "mobile/package-lock.json|true|true|false|false" \
        "drive/Cargo.toml|false|false|true|false" \
        "drive/Cargo.lock|false|false|true|false" \
        "drive/crates/core/Cargo.toml|false|false|true|false" \
        "LICENSE|false|false|true|true" \
        "NOTICE|false|false|true|true" \
        "notices/THIRD_PARTY_NOTICES.txt|false|false|true|true" \
        "Makefile|false|false|true|true" \
        ".github/workflows/ci.yml|true|true|true|true" \
        ".node-version|false|true|false|false" \
        "foo/bar.txt|false|false|false|false" \
        "web/src/mystery/page.tsx|false|false|false|false" \
        "internal/brandnewpkg/new.go|false|false|false|false"; do
        IFS='|' read -r p want_ios want_android want_drive want_drive_macos <<<"$spec"
        want_contract=18
        [[ $want_ios == true ]] && want_contract=$((want_contract + 1))
        [[ $want_android == true ]] && want_contract=$((want_contract + 1))
        [[ $want_drive == true ]] && want_contract=$((want_contract + 1))
        [[ $want_drive_macos == true ]] && want_contract=$((want_contract + 1))

        mkdir -p "$repo/$(dirname -- "$p")"
        printf '// change %s\n' "$p" >>"$repo/$p"
        git -C "$repo" add -A
        git -C "$repo" commit -q -m "touch $p"

        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "fail-closed $p (enforce)"
        assert_eq "$(kv "$out" plan_scope)" "full" "'$p' must force full core scope in enforce mode"
        assert_eq "$(kv "$out" expected_go_jobs)" "11" "'$p' expected_go_jobs"
        assert_eq "$(kv "$out" expected_contract_jobs)" "$want_contract" "'$p' expected_contract_jobs"
        assert_eq "$(kv "$out" run_mobile_native_ios)" "$want_ios" "'$p' run_mobile_native_ios"
        assert_eq "$(kv "$out" run_mobile_native_android)" "$want_android" "'$p' run_mobile_native_android"
        assert_eq "$(kv "$out" run_drive_checks)" "$want_drive" "'$p' run_drive_checks"
        assert_eq "$(kv "$out" run_drive_macos_checks)" "$want_drive_macos" "'$p' run_drive_macos_checks"
        assert_eq "$(kv "$out" expected_e2e_shards)" "10" "'$p' expected_e2e_shards"
        assert_eq "$(kv "$out" go_rest_packages)" "" "'$p' must run all go-rest packages"
        assert_eq "$(kv "$out" e2e_specs)" "" "'$p' must run all e2e specs"

        out=$("$script" --repo "$repo" --event pull_request --selection-mode shadow 2>/dev/null)
        assert_plan_invariants "$out" "fail-closed $p (shadow)"
        assert_eq "$(kv "$out" shadow_scope)" "full" "'$p' shadow_scope must also be full"
        assert_eq "$(kv "$out" expected_contract_jobs)" "$want_contract" "'$p' shadow expected_contract_jobs"
        assert_eq "$(kv "$out" shadow_would_skip_jobs)" "" "'$p' shadow_would_skip_jobs must be empty"

        git -C "$repo" reset -q --hard "$base_sha"
    done
}

test_outputs_json_and_cli_validation() {
    local repo="$scratch/$current/repo"
    new_repo "$repo"
    printf 'updated\n' >>"$repo/README.md"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "doc change"

    # --github-output writes exact key=value pairs.
    local gh_out="$scratch/$current/gh_out"
    : >"$gh_out"
    "$script" --repo "$repo" --event pull_request --github-output "$gh_out" >/dev/null 2>&1
    assert_contains "$(cat "$gh_out")" "docs_only=true"
    assert_contains "$(cat "$gh_out")" "expected_go_jobs=0"
    assert_contains "$(cat "$gh_out")" "expected_contract_jobs=0"

    # --json emits valid JSON with the same keys.
    local json_out
    json_out=$("$script" --repo "$repo" --event pull_request --json 2>/dev/null)
    python3 -I - "$json_out" <<'PY' || fail "--json output invalid"
import json, sys
d = json.loads(sys.argv[1])
assert d["docs_only"] is True
assert d["expected_go_jobs"] == 0
assert d["go_app_matrix"] == [1]
PY

    # Invalid flags and selection modes exit 2.
    local status=0
    "$script" --bogus >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "unknown flag must exit 2"

    status=0
    "$script" --repo >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "missing option value must exit 2"

    status=0
    "$script" --repo "$repo" --event pull_request --selection-mode invalid >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "invalid --selection-mode must exit 2"

    status=0
    "$script" --help >/dev/null 2>&1 || status=$?
    assert_eq "$status" "0" "--help must exit 0"

    # Simulated git diff failure -> fail closed to FULL (11/22/10), never docs-only or empty.
    local fake_bin="$scratch/$current/fake-bin"
    mkdir -p "$fake_bin"
    local real_git
    real_git=$(command -v git)
    cat >"$fake_bin/git" <<EOF
#!/usr/bin/env bash
for arg in "\$@"; do
    if [[ \$arg == diff ]]; then
        printf 'README.md\0'
        echo "simulated git diff failure" >&2
        exit 128
    fi
done
exec "$real_git" "\$@"
EOF
    chmod +x "$fake_bin/git"
    local fail_out
    fail_out=$(PATH="$fake_bin:$PATH" "$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$fail_out" "git diff failure"
    assert_eq "$(kv "$fail_out" docs_only)" "false"
    assert_eq "$(kv "$fail_out" plan_scope)" "full"
    assert_eq "$(kv "$fail_out" expected_go_jobs)" "11"
    assert_eq "$(kv "$fail_out" expected_contract_jobs)" "22"
    assert_eq "$(kv "$fail_out" expected_e2e_shards)" "10"

    # Empty CI_PR_SELECTION_MODE env var (as on fork PRs without repo vars) defaults to shadow.
    local fork_out
    fork_out=$(CI_PR_SELECTION_MODE="" "$script" --repo "$repo" --event pull_request 2>/dev/null)
    assert_plan_invariants "$fork_out" "empty selection mode default"
    assert_eq "$(kv "$fork_out" selection_mode)" "shadow"

    # Non-UTF-8 path in git diff must fail closed to FULL (11/22/10) without crashing on encoding.
    local fake_nonutf8="$scratch/$current/fake-nonutf8"
    mkdir -p "$fake_nonutf8"
    cat >"$fake_nonutf8/git" <<EOF
#!/usr/bin/env bash
for arg in "\$@"; do
    if [[ \$arg == diff ]]; then
        printf 'foo/\377bar.txt\0'
        exit 0
    fi
done
exec "$real_git" "\$@"
EOF
    chmod +x "$fake_nonutf8/git"
    local nonutf8_out
    nonutf8_out=$(PATH="$fake_nonutf8:$PATH" "$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$nonutf8_out" "non-utf8 git diff path"
    assert_eq "$(kv "$nonutf8_out" docs_only)" "false"
    assert_eq "$(kv "$nonutf8_out" plan_scope)" "full"
    assert_eq "$(kv "$nonutf8_out" expected_go_jobs)" "11"
    assert_eq "$(kv "$nonutf8_out" expected_contract_jobs)" "22"
    assert_eq "$(kv "$nonutf8_out" expected_e2e_shards)" "10"

    # Real repo smoke test on workflow_dispatch AND full E2E spec coverage check
    # (every web/e2e/**/*.e2e.ts on disk matches >=1 pattern and zero stale patterns).
    local real_out
    real_out=$("$script" --repo "$root" --event workflow_dispatch --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$real_out" "real repo workflow_dispatch"
    assert_eq "$(kv "$real_out" plan_scope)" "full"
    assert_eq "$(kv "$real_out" expected_go_jobs)" "11"
    assert_eq "$(kv "$real_out" expected_contract_jobs)" "22"
    assert_eq "$(kv "$real_out" expected_e2e_shards)" "10"

    "$script" --check-e2e-coverage --repo "$root" >/dev/null || fail "real repo E2E coverage check failed"
}

test_spec_1530_cd_and_updates_paths() {
    local repo="$scratch/$current"
    new_repo "$repo"

    # Seed Spec #1530 packages/files onto main so PR diffs test focused routing cleanly.
    mkdir -p \
        "$repo/cmd/outpost-updates" \
        "$repo/internal/updates/testdata" \
        "$repo/mobile/certs" \
        "$repo/mobile/modules/outpost-build-provenance/ios/Core" \
        "$repo/mobile/modules/outpost-build-provenance/android/src" \
        "$repo/mobile/scripts"
    cat >"$repo/cmd/outpost-updates/main.go" <<'EOF'
package main

import _ "example.test/outpost/internal/updates"

func main() {}
EOF
    printf 'package updates\nfunc Serve() {}\n' >"$repo/internal/updates/server.go"
    printf '{"schemaVersion":1}\n' >"$repo/internal/updates/testdata/expo_sdk58_golden.json"
    printf 'FROM scratch\n' >"$repo/Dockerfile.updates"
    printf 'paths:\n' >"$repo/.github/actionlint.yaml"
    printf 'name: Updates Release\n' >"$repo/.github/workflows/updates-release.yml"
    printf 'name: Mobile Dogfood\n' >"$repo/.github/workflows/mobile-dogfood.yml"
    printf 'module.exports = {};\n' >"$repo/mobile/fingerprint.config.js"
    printf '{"schemaVersion":1,"nativeCompatVersion":1}\n' >"$repo/mobile/native-compat.json"
    printf -- '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n' >"$repo/mobile/certs/test-certificate.pem"
    printf 'let p = 1\n' >"$repo/mobile/modules/outpost-build-provenance/ios/Core/Provenance.swift"
    printf 'class P\n' >"$repo/mobile/modules/outpost-build-provenance/android/src/Provenance.kt"
    printf 'export const ok = 1;\n' >"$repo/mobile/scripts/compute-fingerprint.mjs"
    printf 'export const ok = 1;\n' >"$repo/mobile/scripts/ota-signer.mjs"
    printf 'export const ok = 1;\n' >"$repo/mobile/scripts/updates-client.mjs"
    printf 'export const ok = 1;\n' >"$repo/mobile/scripts/assign-testflight-group.mjs"
    printf 'export const ok = 1;\n' >"$repo/mobile/scripts/plan-mobile-dogfood.mjs"
    printf 'export const ok = 1;\n' >"$repo/mobile/scripts/compute-build-number.mjs"
    printf 'export const ok = 1;\n' >"$repo/mobile/scripts/upload-google-play.mjs"
    printf '#!/usr/bin/env bash\necho ok\n' >"$repo/mobile/scripts/release-ios.sh"
    printf '#!/usr/bin/env bash\necho ok\n' >"$repo/mobile/scripts/release-android.sh"
    printf '#!/usr/bin/env bash\necho ok\n' >"$repo/scripts/plan-vps-edge"
    printf '#!/usr/bin/env bash\necho ok\n' >"$repo/scripts/plan-vps-edge.test.sh"
    printf '#!/usr/bin/env bash\necho ok\n' >"$repo/scripts/updates-release.test.sh"
    printf '#!/usr/bin/env bash\necho ok\n' >"$repo/scripts/mobile-cd-workflows.test.sh"
    printf '#!/usr/bin/env bash\necho ok\n' >"$repo/scripts/test-docker-prebuilt.sh"
    printf '#!/usr/bin/env bash\necho ok\n' >"$repo/scripts/test-docker-prebuilt.test.sh"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "seed spec 1530 paths"

    local base_sha p out rest_pkgs
    base_sha=$(git -C "$repo" rev-parse HEAD)

    # 1. Updates server Go packages stay scoped (not unmapped fail-closed) and never docs-only.
    printf '// change\n' >>"$repo/internal/updates/server.go"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "edit internal/updates"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "internal/updates enforce"
    assert_eq "$(kv "$out" docs_only)" "false"
    assert_eq "$(kv "$out" plan_scope)" "focused" "internal/updates must be mapped, not fail-closed"
    assert_eq "$(kv "$out" run_go_vet)" "true"
    assert_eq "$(kv "$out" run_go_app)" "true"
    assert_eq "$(kv "$out" run_go_rest)" "true"
    rest_pkgs=$(kv "$out" go_rest_packages)
    assert_contains "$rest_pkgs" "example.test/outpost/internal/updates"
    assert_contains "$rest_pkgs" "example.test/outpost/cmd/outpost-updates"
    assert_contains "$rest_pkgs" "example.test/outpost/internal/auditaction"
    assert_not_contains "$rest_pkgs" "example.test/outpost/internal/unrelated"
    git -C "$repo" reset -q --hard "$base_sha"

    printf '// cmd change\n' >>"$repo/cmd/outpost-updates/main.go"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "edit cmd/outpost-updates"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "cmd/outpost-updates enforce"
    assert_eq "$(kv "$out" docs_only)" "false"
    assert_eq "$(kv "$out" plan_scope)" "focused"
    assert_contains "$(kv "$out" go_rest_packages)" "example.test/outpost/cmd/outpost-updates"
    git -C "$repo" reset -q --hard "$base_sha"

    # 2. Dockerfile.updates and new .github/* files fail closed to full core suite (never docs-only).
    for p in \
        "Dockerfile.updates" \
        ".github/actionlint.yaml" \
        ".github/workflows/updates-release.yml" \
        ".github/workflows/mobile-dogfood.yml"; do
        printf '# edit %s\n' "$p" >>"$repo/$p"
        git -C "$repo" add -A
        git -C "$repo" commit -q -m "touch $p"
        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "fail-closed $p"
        assert_eq "$(kv "$out" docs_only)" "false" "'$p' must never be docs_only"
        assert_eq "$(kv "$out" plan_scope)" "full" "'$p' must fail closed to full"
        assert_eq "$(kv "$out" expected_go_jobs)" "11"
        assert_eq "$(kv "$out" expected_contract_jobs)" "18"
        git -C "$repo" reset -q --hard "$base_sha"
    done

    # 3. Standalone CD scripts run contract-scripts (never docs-only, never unmapped fail-closed).
    for p in \
        "scripts/plan-vps-edge" \
        "scripts/plan-vps-edge.test.sh" \
        "scripts/updates-release.test.sh" \
        "scripts/mobile-cd-workflows.test.sh" \
        "scripts/test-docker-prebuilt.sh" \
        "scripts/test-docker-prebuilt.test.sh"; do
        printf '# edit %s\n' "$p" >>"$repo/$p"
        git -C "$repo" add -A
        git -C "$repo" commit -q -m "touch $p"
        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "standalone CD script $p"
        assert_eq "$(kv "$out" docs_only)" "false" "'$p' must never be docs_only"
        assert_eq "$(kv "$out" plan_scope)" "focused" "'$p' must be mapped as standalone script"
        assert_eq "$(kv "$out" expected_go_jobs)" "0"
        assert_eq "$(kv "$out" run_contract_scripts)" "true"
        assert_eq "$(kv "$out" expected_contract_jobs)" "1"
        git -C "$repo" reset -q --hard "$base_sha"
    done

    # 4a. Shared cert / marker / fingerprint / release-script PRs MUST trigger BOTH mobile-native-ios and mobile-native-android!
    for p in \
        "mobile/fingerprint.config.js" \
        "mobile/native-compat.json" \
        "mobile/certs/test-certificate.pem" \
        "mobile/scripts/compute-fingerprint.mjs" \
        "mobile/scripts/release-ios.sh" \
        "mobile/scripts/release-android.sh"; do
        printf '\n' >>"$repo/$p"
        git -C "$repo" add -A
        git -C "$repo" commit -q -m "touch $p"
        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "mobile native shared trigger $p"
        assert_eq "$(kv "$out" docs_only)" "false" "'$p' must never be docs_only"
        assert_eq "$(kv "$out" run_mobile_checks)" "true"
        assert_eq "$(kv "$out" run_mobile_unit)" "true"
        assert_eq "$(kv "$out" run_mobile_native_ios)" "true" "'$p' MUST trigger mobile-native-ios"
        assert_eq "$(kv "$out" run_mobile_native_android)" "true" "'$p' MUST trigger mobile-native-android"
        git -C "$repo" reset -q --hard "$base_sha"
    done

    # 4b. Platform-scoped provenance native module edits route to their respective native job!
    printf '\n' >>"$repo/mobile/modules/outpost-build-provenance/ios/Core/Provenance.swift"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "touch provenance ios"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "provenance ios trigger"
    assert_eq "$(kv "$out" run_mobile_checks)" "true"
    assert_eq "$(kv "$out" run_mobile_native_ios)" "true" "outpost-build-provenance/ios MUST trigger mobile-native-ios"
    assert_eq "$(kv "$out" run_mobile_native_android)" "false" "outpost-build-provenance/ios should not trigger mobile-native-android"
    git -C "$repo" reset -q --hard "$base_sha"

    printf '\n' >>"$repo/mobile/modules/outpost-build-provenance/android/src/Provenance.kt"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "touch provenance android"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "provenance android trigger"
    assert_eq "$(kv "$out" run_mobile_checks)" "true"
    assert_eq "$(kv "$out" run_mobile_native_ios)" "false" "outpost-build-provenance/android should not trigger mobile-native-ios"
    assert_eq "$(kv "$out" run_mobile_native_android)" "true" "outpost-build-provenance/android MUST trigger mobile-native-android"
    git -C "$repo" reset -q --hard "$base_sha"

    # 5. Node OTA signer & updates client trigger BOTH mobile checks + contract-scripts + Go internal/updates interop!
    for p in \
        "mobile/scripts/ota-signer.mjs" \
        "mobile/scripts/updates-client.mjs"; do
        printf '// edit\n' >>"$repo/$p"
        git -C "$repo" add -A
        git -C "$repo" commit -q -m "touch $p"
        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "updates interop mobile script $p"
        assert_eq "$(kv "$out" docs_only)" "false"
        assert_eq "$(kv "$out" run_mobile_checks)" "true"
        assert_eq "$(kv "$out" run_mobile_unit)" "true"
        assert_eq "$(kv "$out" run_contract_scripts)" "true" "'$p' must run contract-scripts"
        assert_eq "$(kv "$out" run_go_rest)" "true" "'$p' must run Go internal/updates interop test"
        assert_contains "$(kv "$out" go_rest_packages)" "example.test/outpost/internal/updates"
        git -C "$repo" reset -q --hard "$base_sha"
    done

    # 6. Mobile CD workflow helper scripts trigger mobile checks + contract-scripts (mobile-cd-workflows.test.sh).
    for p in \
        "mobile/scripts/plan-mobile-dogfood.mjs" \
        "mobile/scripts/compute-build-number.mjs" \
        "mobile/scripts/upload-google-play.mjs" \
        "mobile/scripts/assign-testflight-group.mjs"; do
        printf '// edit\n' >>"$repo/$p"
        git -C "$repo" add -A
        git -C "$repo" commit -q -m "touch $p"
        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "mobile CD script $p"
        assert_eq "$(kv "$out" docs_only)" "false"
        assert_eq "$(kv "$out" run_mobile_checks)" "true"
        assert_eq "$(kv "$out" run_mobile_unit)" "true"
        assert_eq "$(kv "$out" run_contract_scripts)" "true" "'$p' must run contract-scripts"
        git -C "$repo" reset -q --hard "$base_sha"
    done
}

test_dynamic_shard_sizing_uses_manifest_median_and_no_manifest_fallback() {
    local repo="$scratch/$current"
    new_repo "$repo"
    local base_sha out
    base_sha=$(git -C "$repo" rev-parse HEAD)

    # 1. E2E high even-count median (250.0 from [100, 200, 300, 400]):
    #    2 newly added specs + 7 cross-pillar specs = 9 unmeasured specs
    #    -> 9 * 250 = 2250 -> ceil(2250/400) = 6 shards
    #    (old fixed default 35.0 would have produced ceil(315/400) = 1 shard).
    cat >"$repo/scripts/ci-weights/e2e.tsv" <<'EOF'
e2e/notes.e2e.ts	100.0
e2e/calendar.e2e.ts	200.0
e2e/mail.e2e.ts	300.0
e2e/drive.e2e.ts	400.0
EOF
    git -C "$repo" add scripts/ci-weights/e2e.tsv
    git -C "$repo" commit -q -m "set high-median e2e weights"
    base_sha=$(git -C "$repo" rev-parse HEAD)

    printf "test('new b', () => {});\n" >"$repo/web/e2e/brand-new-b.e2e.ts"
    printf "test('new a', () => {});\n" >"$repo/web/e2e/brand-new-a.e2e.ts"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "add two unmeasured e2e specs"

    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "e2e high median"
    assert_eq "$(kv "$out" e2e_specs)" \
        "e2e/brand-new-a.e2e.ts,e2e/brand-new-b.e2e.ts,e2e/drafts.e2e.ts,e2e/pillar-switcher.e2e.ts,e2e/shell-rail.e2e.ts,e2e/ui-kit.e2e.ts,e2e/unified-search.e2e.ts,e2e/universal-create.e2e.ts,e2e/workspace-header.e2e.ts" \
        "e2e_specs sorted alphabetically"
    assert_eq "$(kv "$out" e2e_shards)" "6" "9 unmeasured specs at median 250s -> ceil(2250/400)=6 shards"
    assert_eq "$(kv "$out" e2e_matrix)" "[1,2,3,4,5,6]"

    # 2. E2E low odd-count median (10.0 from [5, 10, 20]):
    #    6 newly added specs + 7 cross-pillar specs = 13 unmeasured specs
    #    -> 13 * 10 = 130 <= 400 -> 1 shard
    #    (old fixed default 35.0 would have produced ceil(455/400) = 2 shards).
    git -C "$repo" reset -q --hard "$base_sha"
    cat >"$repo/scripts/ci-weights/e2e.tsv" <<'EOF'
e2e/notes.e2e.ts	5.0
e2e/calendar.e2e.ts	10.0
e2e/mail.e2e.ts	20.0
EOF
    git -C "$repo" add scripts/ci-weights/e2e.tsv
    git -C "$repo" commit -q -m "set low-median e2e weights"
    base_sha=$(git -C "$repo" rev-parse HEAD)

    local idx
    for idx in 01 02 03 04 05 06; do
        printf "test('new %s', () => {});\n" "$idx" >"$repo/web/e2e/unmeasured-${idx}.e2e.ts"
    done
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "add 6 unmeasured e2e specs"

    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "e2e low median"
    assert_eq "$(kv "$out" e2e_shards)" "1" "13 unmeasured specs at median 10s -> ceil(130/400)=1 shard"
    assert_eq "$(kv "$out" e2e_matrix)" "[1]"

    # 3. Go-rest even-count median (250.0 from [100, 200, 300, 400]):
    #    4 unmeasured affected packages (auditaction, tasks, tasksconsumer, taskstop)
    #    -> 4 * 250 = 1000 -> ceil(1000/450) = 3 shards
    #    (old fixed default 20.0 would have produced ceil(80/450) = 1 shard).
    git -C "$repo" reset -q --hard "$base_sha"
    cat >"$repo/scripts/ci-weights/go-rest.tsv" <<'EOF'
example.test/outpost/internal/unrelated	100.0
example.test/outpost/internal/contacts	200.0
example.test/outpost/internal/mail	300.0
example.test/outpost/internal/stale	400.0
EOF
    git -C "$repo" add scripts/ci-weights/go-rest.tsv
    git -C "$repo" commit -q -m "set high-median go-rest weights"
    base_sha=$(git -C "$repo" rev-parse HEAD)

    printf 'package tasks\nfunc Value() int { return 9 }\n' >"$repo/internal/tasks/tasks.go"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "touch tasks with unmeasured go-rest pkgs"

    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "go-rest high median"
    assert_eq "$(kv "$out" go_rest_packages)" \
        "example.test/outpost/internal/auditaction,example.test/outpost/internal/tasks,example.test/outpost/internal/tasksconsumer,example.test/outpost/internal/taskstop" \
        "go_rest_packages sorted alphabetically"
    assert_eq "$(kv "$out" go_rest_shards)" "3" "4 unmeasured packages at median 250s -> ceil(1000/450)=3 shards"
    assert_eq "$(kv "$out" go_rest_matrix)" "[1,2,3]"

    # 4. No-manifest fallback: missing e2e.tsv and empty go-rest.tsv size shards
    #    fail-closed to min(FULL_*_SHARDS, len(selected)) for round-robin.
    git -C "$repo" reset -q --hard "$base_sha"
    rm -f "$repo/scripts/ci-weights/e2e.tsv"
    printf '# empty manifest\n\n' >"$repo/scripts/ci-weights/go-rest.tsv"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "remove e2e manifest and empty go-rest manifest"
    base_sha=$(git -C "$repo" rev-parse HEAD)

    printf "test('nm a', () => {});\n" >"$repo/web/e2e/no-manifest-a.e2e.ts"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "add spec without e2e manifest"

    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "e2e missing manifest fallback"
    # 1 new spec + 7 cross-pillar specs = 8 specs -> min(10, 8) = 8 shards.
    assert_eq "$(kv "$out" e2e_shards)" "8" "missing e2e manifest falls back to min(FULL_E2E_SHARDS, 8)=8 shards"
    assert_eq "$(kv "$out" e2e_matrix)" "[1,2,3,4,5,6,7,8]"

    git -C "$repo" reset -q --hard "$base_sha"
    printf 'package tasks\nfunc Value() int { return 10 }\n' >"$repo/internal/tasks/tasks.go"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "touch tasks with empty go-rest manifest"

    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "go-rest empty manifest fallback"
    assert_eq "$(kv "$out" go_rest_shards)" "4" "empty go-rest manifest falls back to min(FULL_GO_REST_SHARDS, 4)=4 shards"
    assert_eq "$(kv "$out" go_rest_matrix)" "[1,2,3,4]"
}

test_spec_1528_hygiene_tray_script_and_linter_routing() {
    local repo="$scratch/$current/repo"
    new_repo "$repo"

    # Seed Spec #1528 configs, tray UI/tests/Rust, tracked shell scripts, and
    # root repo-hygiene files onto main so PR/push diffs exercise focused routing.
    mkdir -p \
        "$repo/drive/ci" \
        "$repo/drive/linux/folio-plugin" \
        "$repo/drive/macos/ci" \
        "$repo/drive/packaging/appimage" \
        "$repo/drive/tray/src-tauri/src" \
        "$repo/drive/tray/tests" \
        "$repo/drive/tray/ui"
    printf 'version: "2"\n' >"$repo/.golangci.yml"
    printf '{"rules":{}}\n' >"$repo/.oxlintrc.json"
    printf '{"singleQuote":true}\n' >"$repo/.oxfmtrc.json"
    printf 'root = true\n' >"$repo/.editorconfig"
    printf '# Agents\n' >"$repo/AGENTS.md"
    ln -s AGENTS.md "$repo/CLAUDE.md"
    printf 'reviews:\n  request_changes_workflow: false\n' >"$repo/.coderabbit.yaml"
    printf '# blame ignore\n' >"$repo/.git-blame-ignore-revs"
    printf '{"name":"outpost-drive-ui"}\n' >"$repo/drive/tray/package.json"
    printf 'export const app = 1;\n' >"$repo/drive/tray/ui/app.js"
    printf 'body { color: inherit; }\n' >"$repo/drive/tray/ui/styles.css"
    printf 'import assert from "node:assert";\n' >"$repo/drive/tray/tests/components.test.mjs"
    printf 'pub fn tray_main() {}\n' >"$repo/drive/tray/src-tauri/src/lib.rs"
    printf '#!/usr/bin/env bash\necho tray\n' >"$repo/drive/ci/07-tray-ui.sh"
    printf '#!/usr/bin/env bash\necho macos\n' >"$repo/drive/macos/ci/01-macos-build-and-test.sh"
    printf '#!/bin/sh\nexec ./usr/bin/outpost-drive "$@"\n' >"$repo/drive/packaging/appimage/AppRun"
    printf '#!/usr/bin/env python3\nprint("ok")\n' >"$repo/drive/linux/folio-plugin/action"
    printf 'name: Release\n' >"$repo/.github/workflows/release.yml"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "seed spec 1528 paths"

    local base_sha out shadow_out off_out push_out dispatch_out p
    base_sha=$(git -C "$repo" rev-parse HEAD)

    # 1. .golangci.yml -> Go vet ONLY in enforce, full core in shadow/off/push, unconditional full on dispatch.
    printf '# tweak\n' >>"$repo/.golangci.yml"
    git -C "$repo" add .golangci.yml
    git -C "$repo" commit -q -m "edit .golangci.yml"

    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" ".golangci.yml enforce"
    assert_eq "$(kv "$out" docs_only)" "false"
    assert_eq "$(kv "$out" plan_scope)" "focused"
    assert_eq "$(kv "$out" run_go_vet)" "true" ".golangci.yml must run go-vet"
    assert_eq "$(kv "$out" run_go_app)" "false" ".golangci.yml skips go-app"
    assert_eq "$(kv "$out" run_go_drive)" "false" ".golangci.yml skips go-drive"
    assert_eq "$(kv "$out" run_go_rest)" "false" ".golangci.yml skips go-rest"
    assert_eq "$(kv "$out" expected_go_jobs)" "1" ".golangci.yml expected_go_jobs=1"
    assert_eq "$(kv "$out" expected_contract_jobs)" "0" ".golangci.yml expected_contract_jobs=0"
    assert_eq "$(kv "$out" expected_e2e_shards)" "0"

    shadow_out=$("$script" --repo "$repo" --event pull_request --selection-mode shadow 2>/dev/null)
    assert_plan_invariants "$shadow_out" ".golangci.yml shadow"
    assert_eq "$(kv "$shadow_out" plan_scope)" "full"
    assert_eq "$(kv "$shadow_out" expected_go_jobs)" "11"
    assert_eq "$(kv "$shadow_out" expected_contract_jobs)" "18"
    assert_eq "$(kv "$shadow_out" shadow_mode_active)" "true"
    assert_eq "$(kv "$shadow_out" shadow_scope)" "focused"
    assert_eq "$(kv "$shadow_out" shadow_expected_go_jobs)" "1"
    assert_eq "$(kv "$shadow_out" shadow_expected_contract_jobs)" "0"
    assert_not_contains "$(kv "$shadow_out" shadow_would_skip_jobs)" "go-vet"
    assert_contains "$(kv "$shadow_out" shadow_would_skip_jobs)" "go-app"
    assert_contains "$(kv "$shadow_out" shadow_would_skip_jobs)" "contract-scripts"

    off_out=$("$script" --repo "$repo" --event pull_request --selection-mode off 2>/dev/null)
    assert_plan_invariants "$off_out" ".golangci.yml off"
    assert_eq "$(kv "$off_out" plan_scope)" "full"
    assert_eq "$(kv "$off_out" expected_go_jobs)" "11"
    assert_eq "$(kv "$off_out" expected_contract_jobs)" "18"
    assert_eq "$(kv "$off_out" shadow_mode_active)" "false"

    push_out=$("$script" --repo "$repo" --event push --before "$base_sha" --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$push_out" ".golangci.yml main push"
    assert_eq "$(kv "$push_out" docs_only)" "false"
    assert_eq "$(kv "$push_out" plan_scope)" "full"
    assert_eq "$(kv "$push_out" expected_go_jobs)" "11"
    assert_eq "$(kv "$push_out" expected_contract_jobs)" "18"

    dispatch_out=$("$script" --repo "$repo" --event workflow_dispatch --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$dispatch_out" ".golangci.yml dispatch"
    assert_eq "$(kv "$dispatch_out" expected_go_jobs)" "11"
    assert_eq "$(kv "$dispatch_out" expected_contract_jobs)" "22"
    git -C "$repo" reset -q --hard "$base_sha"

    # 2. .oxlintrc.json, .oxfmtrc.json, .editorconfig -> web static (contract-web) + mobile static (mobile-checks).
    for p in ".oxlintrc.json" ".oxfmtrc.json" ".editorconfig"; do
        printf '\n' >>"$repo/$p"
        git -C "$repo" add "$p"
        git -C "$repo" commit -q -m "edit $p"

        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "$p enforce"
        assert_eq "$(kv "$out" docs_only)" "false"
        assert_eq "$(kv "$out" plan_scope)" "focused"
        assert_eq "$(kv "$out" expected_go_jobs)" "0" "$p skips Go"
        assert_eq "$(kv "$out" run_contract_web)" "true" "$p must run contract-web"
        assert_eq "$(kv "$out" run_mobile_checks)" "true" "$p must run mobile-checks"
        assert_eq "$(kv "$out" run_mobile_unit)" "false" "$p skips mobile-unit"
        assert_eq "$(kv "$out" run_mobile_integration)" "false" "$p skips mobile-integration"
        assert_eq "$(kv "$out" run_contract_scripts)" "false" "$p skips contract-scripts"
        assert_eq "$(kv "$out" run_build_binaries)" "false" "$p skips build-binaries"
        assert_eq "$(kv "$out" run_e2e)" "false" "$p skips e2e"
        assert_eq "$(kv "$out" expected_contract_jobs)" "2" "$p expected_contract_jobs=2"

        if [[ $p == ".oxlintrc.json" ]]; then
            shadow_out=$("$script" --repo "$repo" --event pull_request --selection-mode shadow 2>/dev/null)
            assert_plan_invariants "$shadow_out" "$p shadow"
            assert_eq "$(kv "$shadow_out" shadow_scope)" "focused"
            assert_eq "$(kv "$shadow_out" shadow_expected_go_jobs)" "0"
            assert_eq "$(kv "$shadow_out" shadow_expected_contract_jobs)" "2"
            assert_not_contains "$(kv "$shadow_out" shadow_would_skip_jobs)" "contract-web"
            assert_not_contains "$(kv "$shadow_out" shadow_would_skip_jobs)" "mobile-checks"
            assert_contains "$(kv "$shadow_out" shadow_would_skip_jobs)" "mobile-unit"
            assert_contains "$(kv "$shadow_out" shadow_would_skip_jobs)" "contract-scripts"
        fi
        git -C "$repo" reset -q --hard "$base_sha"
    done

    # 3. Outpost Drive tray UI and tests -> contract-web + drive-checks.
    for p in \
        "drive/tray/ui/app.js" \
        "drive/tray/ui/styles.css" \
        "drive/tray/tests/components.test.mjs" \
        "drive/tray/package.json" \
        "drive/tray/helper.mjs"; do
        printf '// tray edit %s\n' "$p" >>"$repo/$p"
        git -C "$repo" add -A
        git -C "$repo" commit -q -m "edit $p"

        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "tray $p enforce"
        assert_eq "$(kv "$out" docs_only)" "false"
        assert_eq "$(kv "$out" plan_scope)" "focused"
        assert_eq "$(kv "$out" expected_go_jobs)" "0"
        assert_eq "$(kv "$out" run_contract_web)" "true" "$p must run contract-web"
        assert_eq "$(kv "$out" run_drive_checks)" "true" "$p must run drive-checks"
        assert_eq "$(kv "$out" run_drive_macos_checks)" "false"
        assert_eq "$(kv "$out" run_contract_scripts)" "false" "$p skips contract-scripts"
        assert_eq "$(kv "$out" run_build_binaries)" "false"
        assert_eq "$(kv "$out" run_e2e)" "false"
        assert_eq "$(kv "$out" expected_contract_jobs)" "2" "$p expected_contract_jobs=2"

        if [[ $p == "drive/tray/ui/app.js" ]]; then
            shadow_out=$("$script" --repo "$repo" --event pull_request --selection-mode shadow 2>/dev/null)
            assert_plan_invariants "$shadow_out" "tray $p shadow"
            assert_eq "$(kv "$shadow_out" expected_contract_jobs)" "19"
            assert_eq "$(kv "$shadow_out" run_drive_checks)" "true"
            assert_eq "$(kv "$shadow_out" shadow_expected_contract_jobs)" "2"
            assert_not_contains "$(kv "$shadow_out" shadow_would_skip_jobs)" "contract-web"
            assert_not_contains "$(kv "$shadow_out" shadow_would_skip_jobs)" "drive-checks"
            assert_contains "$(kv "$shadow_out" shadow_would_skip_jobs)" "contract-scripts"
        fi
        git -C "$repo" reset -q --hard "$base_sha"
    done

    # 4. Pure Rust Outpost Drive changes (including tray src-tauri Rust and
    #    non-shell extensionless Python scripts) continue skipping contract-web and contract-scripts.
    for p in \
        "drive/crates/core/src/lib.rs" \
        "drive/tray/src-tauri/src/lib.rs" \
        "drive/linux/folio-plugin/action"; do
        printf '\n' >>"$repo/$p"
        git -C "$repo" add "$p"
        git -C "$repo" commit -q -m "edit pure drive $p"

        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "pure drive $p enforce"
        assert_eq "$(kv "$out" plan_scope)" "focused"
        assert_eq "$(kv "$out" expected_go_jobs)" "0"
        assert_eq "$(kv "$out" run_drive_checks)" "true"
        assert_eq "$(kv "$out" run_contract_web)" "false" "$p must skip contract-web"
        assert_eq "$(kv "$out" run_contract_scripts)" "false" "$p must skip contract-scripts"
        assert_eq "$(kv "$out" expected_contract_jobs)" "1"
        git -C "$repo" reset -q --hard "$base_sha"
    done

    # 5. Tracked shell scripts (*.sh and extensionless shebang scripts) route
    #    additively to contract-scripts alongside their surface job.
    for p in \
        "drive/ci/07-tray-ui.sh" \
        "drive/packaging/appimage/AppRun"; do
        printf '# shell tweak\n' >>"$repo/$p"
        git -C "$repo" add "$p"
        git -C "$repo" commit -q -m "edit drive shell $p"

        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "drive shell $p enforce"
        assert_eq "$(kv "$out" plan_scope)" "focused"
        assert_eq "$(kv "$out" expected_go_jobs)" "0"
        assert_eq "$(kv "$out" run_drive_checks)" "true" "$p must run drive-checks"
        assert_eq "$(kv "$out" run_contract_scripts)" "true" "$p must add contract-scripts"
        assert_eq "$(kv "$out" run_contract_web)" "false"
        assert_eq "$(kv "$out" expected_contract_jobs)" "2"
        git -C "$repo" reset -q --hard "$base_sha"
    done

    # macOS Drive shell script -> drive-macos-checks + contract-scripts (skipping Linux drive-checks).
    printf '# macos shell tweak\n' >>"$repo/drive/macos/ci/01-macos-build-and-test.sh"
    git -C "$repo" add drive/macos/ci/01-macos-build-and-test.sh
    git -C "$repo" commit -q -m "edit macos drive shell script"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "macos drive shell enforce"
    assert_eq "$(kv "$out" run_drive_macos_checks)" "true"
    assert_eq "$(kv "$out" run_drive_checks)" "false"
    assert_eq "$(kv "$out" run_contract_scripts)" "true"
    assert_eq "$(kv "$out" expected_contract_jobs)" "2"
    git -C "$repo" reset -q --hard "$base_sha"

    # Non-release mobile *.sh script -> mobile surface + additive contract-scripts.
    printf '#!/usr/bin/env bash\necho helper\n' >"$repo/mobile/scripts/custom-helper.sh"
    git -C "$repo" add mobile/scripts/custom-helper.sh
    git -C "$repo" commit -q -m "add mobile custom shell script"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "mobile custom shell enforce"
    assert_eq "$(kv "$out" plan_scope)" "focused"
    assert_eq "$(kv "$out" expected_go_jobs)" "0"
    assert_eq "$(kv "$out" run_mobile_checks)" "true"
    assert_eq "$(kv "$out" run_mobile_unit)" "true"
    assert_eq "$(kv "$out" run_mobile_integration)" "true"
    assert_eq "$(kv "$out" run_contract_scripts)" "true" "mobile shell script must add contract-scripts"
    assert_eq "$(kv "$out" expected_contract_jobs)" "6"
    git -C "$repo" reset -q --hard "$base_sha"

    # Shell script inside docs/ (both .sh and extensionless) must NOT be docs_only!
    for p in "docs/example.sh" "docs/run-example"; do
        printf '#!/usr/bin/env bash\necho doc-script\n' >"$repo/$p"
        git -C "$repo" add "$p"
        git -C "$repo" commit -q -m "add $p"
        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "docs shell script $p"
        assert_eq "$(kv "$out" docs_only)" "false" "$p must not be docs_only"
        assert_eq "$(kv "$out" run_contract_scripts)" "true" "$p must run contract-scripts"
        assert_eq "$(kv "$out" expected_go_jobs)" "0"
        assert_eq "$(kv "$out" expected_contract_jobs)" "1"
        git -C "$repo" reset -q --hard "$base_sha"
    done

    # 6. Web & mobile manifest edits trigger contract-scripts (JS tool version-parity check) alongside surface jobs.
    for p in "web/package.json" "mobile/package.json"; do
        printf '\n' >>"$repo/$p"
        git -C "$repo" add "$p"
        git -C "$repo" commit -q -m "edit $p"
        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "manifest $p enforce"
        assert_eq "$(kv "$out" plan_scope)" "full"
        assert_eq "$(kv "$out" run_contract_scripts)" "true" "$p must run contract-scripts"
        assert_eq "$(kv "$out" run_contract_web)" "true" "$p must run contract-web"
        assert_eq "$(kv "$out" run_mobile_checks)" "true" "$p must run mobile-checks"
        git -C "$repo" reset -q --hard "$base_sha"
    done

    # 7. Root repo-hygiene files (AGENTS.md, CLAUDE.md symlink, .coderabbit.yaml, .git-blame-ignore-revs)
    #    route to fast contract-scripts ONLY (never docs_only, never fail-closed full under enforce).
    for p in "AGENTS.md" ".coderabbit.yaml" ".git-blame-ignore-revs"; do
        printf '# update\n' >>"$repo/$p"
        git -C "$repo" add "$p"
        git -C "$repo" commit -q -m "edit $p"

        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "hygiene $p enforce"
        assert_eq "$(kv "$out" docs_only)" "false" "$p must NOT be docs_only"
        assert_eq "$(kv "$out" plan_scope)" "focused" "$p must NOT fail closed to full"
        assert_eq "$(kv "$out" expected_go_jobs)" "0" "$p skips Go"
        assert_eq "$(kv "$out" run_contract_scripts)" "true" "$p must run contract-scripts"
        assert_eq "$(kv "$out" expected_contract_jobs)" "1" "$p runs ONLY contract-scripts"
        assert_eq "$(kv "$out" expected_e2e_shards)" "0"

        shadow_out=$("$script" --repo "$repo" --event pull_request --selection-mode shadow 2>/dev/null)
        assert_plan_invariants "$shadow_out" "hygiene $p shadow"
        assert_eq "$(kv "$shadow_out" plan_scope)" "full"
        assert_eq "$(kv "$shadow_out" expected_go_jobs)" "11"
        assert_eq "$(kv "$shadow_out" expected_contract_jobs)" "18"
        assert_eq "$(kv "$shadow_out" shadow_mode_active)" "true"
        assert_eq "$(kv "$shadow_out" shadow_scope)" "focused"
        assert_eq "$(kv "$shadow_out" shadow_expected_go_jobs)" "0"
        assert_eq "$(kv "$shadow_out" shadow_expected_contract_jobs)" "1"
        assert_not_contains "$(kv "$shadow_out" shadow_would_skip_jobs)" "contract-scripts"
        assert_contains "$(kv "$shadow_out" shadow_would_skip_jobs)" "go-vet"
        assert_contains "$(kv "$shadow_out" shadow_would_skip_jobs)" "contract-web"

        off_out=$("$script" --repo "$repo" --event pull_request --selection-mode off 2>/dev/null)
        assert_plan_invariants "$off_out" "hygiene $p off"
        assert_eq "$(kv "$off_out" plan_scope)" "full"
        assert_eq "$(kv "$off_out" expected_contract_jobs)" "18"
        assert_eq "$(kv "$off_out" shadow_mode_active)" "false"

        push_out=$("$script" --repo "$repo" --event push --before "$base_sha" --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$push_out" "hygiene $p main push"
        assert_eq "$(kv "$push_out" docs_only)" "false"
        assert_eq "$(kv "$push_out" plan_scope)" "full"
        assert_eq "$(kv "$push_out" expected_go_jobs)" "11"
        assert_eq "$(kv "$push_out" expected_contract_jobs)" "18"

        git -C "$repo" reset -q --hard "$base_sha"
    done

    # CLAUDE.md symlink change (replacing symlink target) routes to fast contract-scripts ONLY.
    rm -f "$repo/CLAUDE.md"
    ln -s ./AGENTS.md "$repo/CLAUDE.md"
    git -C "$repo" add CLAUDE.md
    git -C "$repo" commit -q -m "update CLAUDE.md symlink"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "CLAUDE.md symlink enforce"
    assert_eq "$(kv "$out" docs_only)" "false" "CLAUDE.md must NOT be docs_only"
    assert_eq "$(kv "$out" plan_scope)" "focused"
    assert_eq "$(kv "$out" expected_go_jobs)" "0"
    assert_eq "$(kv "$out" run_contract_scripts)" "true"
    assert_eq "$(kv "$out" expected_contract_jobs)" "1"
    git -C "$repo" reset -q --hard "$base_sha"

    # 8. Mixed changes, deletions, renames, ambiguous/near-miss paths, and git ls-tree error fail-closed.
    git -C "$repo" config diff.renames copies

    # 8a. Mixed .golangci.yml + AGENTS.md -> go-vet + contract-scripts only.
    printf '# edit\n' >>"$repo/.golangci.yml"
    printf '# edit\n' >>"$repo/AGENTS.md"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "mixed golangci and agents"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "mixed golangci+agents"
    assert_eq "$(kv "$out" plan_scope)" "focused"
    assert_eq "$(kv "$out" run_go_vet)" "true"
    assert_eq "$(kv "$out" run_contract_scripts)" "true"
    assert_eq "$(kv "$out" expected_go_jobs)" "1"
    assert_eq "$(kv "$out" expected_contract_jobs)" "1"
    git -C "$repo" reset -q --hard "$base_sha"

    # 8b. Mixed drive/tray/ui/app.js + drive/packaging/appimage/AppRun -> drive-checks + contract-web + contract-scripts.
    printf '// edit\n' >>"$repo/drive/tray/ui/app.js"
    printf '# edit\n' >>"$repo/drive/packaging/appimage/AppRun"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "mixed tray ui and AppRun"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "mixed tray+AppRun"
    assert_eq "$(kv "$out" plan_scope)" "focused"
    assert_eq "$(kv "$out" run_drive_checks)" "true"
    assert_eq "$(kv "$out" run_contract_web)" "true"
    assert_eq "$(kv "$out" run_contract_scripts)" "true"
    assert_eq "$(kv "$out" expected_go_jobs)" "0"
    assert_eq "$(kv "$out" expected_contract_jobs)" "3"
    git -C "$repo" reset -q --hard "$base_sha"

    # 8c. Mixed AGENTS.md + README.md -> NOT docs_only, runs contract-scripts.
    printf '# edit\n' >>"$repo/AGENTS.md"
    printf '# edit\n' >>"$repo/README.md"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "mixed agents and readme"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "mixed agents+readme"
    assert_eq "$(kv "$out" docs_only)" "false"
    assert_eq "$(kv "$out" run_contract_scripts)" "true"
    assert_eq "$(kv "$out" expected_contract_jobs)" "1"
    git -C "$repo" reset -q --hard "$base_sha"

    # 8d. Deleting extensionless shell script drive/packaging/appimage/AppRun still triggers contract-scripts + drive-checks!
    git -C "$repo" rm -q drive/packaging/appimage/AppRun
    git -C "$repo" commit -q -m "delete AppRun"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "delete extensionless AppRun"
    assert_eq "$(kv "$out" run_drive_checks)" "true"
    assert_eq "$(kv "$out" run_contract_scripts)" "true" "deleting extensionless shell script must still run contract-scripts"
    assert_eq "$(kv "$out" expected_contract_jobs)" "2"
    git -C "$repo" reset -q --hard "$base_sha"

    # 8e. Renaming AppRun -> docs/AppRun.md (with diff.renames=copies) -> NOT docs_only, runs drive-checks + contract-scripts!
    git -C "$repo" mv drive/packaging/appimage/AppRun docs/AppRun.md
    git -C "$repo" commit -q -m "rename AppRun into docs"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "rename AppRun into docs"
    assert_eq "$(kv "$out" docs_only)" "false"
    assert_eq "$(kv "$out" run_drive_checks)" "true"
    assert_eq "$(kv "$out" run_contract_scripts)" "true"
    assert_eq "$(kv "$out" expected_contract_jobs)" "2"
    git -C "$repo" reset -q --hard "$base_sha"

    # 8f. Changing AppRun shebang from #!/bin/sh to #!/usr/bin/env python3 still triggers contract-scripts (base had #!/bin/sh).
    printf '#!/usr/bin/env python3\nprint("changed")\n' >"$repo/drive/packaging/appimage/AppRun"
    git -C "$repo" add drive/packaging/appimage/AppRun
    git -C "$repo" commit -q -m "change AppRun shebang to python"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "shebang changed from sh to python"
    assert_eq "$(kv "$out" run_drive_checks)" "true"
    assert_eq "$(kv "$out" run_contract_scripts)" "true"
    assert_eq "$(kv "$out" expected_contract_jobs)" "2"
    git -C "$repo" reset -q --hard "$base_sha"

    # 8g. Deleting a workflow file preserves fail-closed behavior (including contract-scripts).
    git -C "$repo" rm -q .github/workflows/release.yml
    git -C "$repo" commit -q -m "delete release workflow"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "delete workflow fail-closed"
    assert_eq "$(kv "$out" plan_scope)" "full"
    assert_eq "$(kv "$out" run_contract_scripts)" "true"
    assert_eq "$(kv "$out" expected_go_jobs)" "11"
    assert_eq "$(kv "$out" expected_contract_jobs)" "18"
    git -C "$repo" reset -q --hard "$base_sha"

    # 8h. Ambiguous / near-miss paths and mixed unmapped paths fail closed to full core.
    for p in \
        "sub/AGENTS.md" \
        "sub/.golangci.yml" \
        ".coderabbit.yml" \
        ".golangci.yaml" \
        "web/.oxlintrc.json"; do
        mkdir -p "$repo/$(dirname -- "$p")"
        printf 'ambiguous\n' >"$repo/$p"
        git -C "$repo" add -A
        git -C "$repo" commit -q -m "add near-miss $p"
        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "near-miss $p fail-closed"
        assert_eq "$(kv "$out" docs_only)" "false"
        assert_eq "$(kv "$out" plan_scope)" "full" "'$p' must fail closed to full"
        assert_eq "$(kv "$out" expected_go_jobs)" "11"
        assert_eq "$(kv "$out" expected_contract_jobs)" "18"
        git -C "$repo" reset -q --hard "$base_sha"
    done

    # 8i. Simulated git ls-tree failure during extensionless shebang inspection fails closed to full!
    printf '#!/bin/sh\necho ok\n' >"$repo/docs/run-check"
    git -C "$repo" add docs/run-check
    git -C "$repo" commit -q -m "add extensionless file under docs"
    local fake_git_dir="$scratch/$current/fake-git"
    mkdir -p "$fake_git_dir"
    local real_git
    real_git=$(command -v git)
    cat >"$fake_git_dir/git" <<EOF
#!/usr/bin/env bash
for arg in "\$@"; do
    if [[ \$arg == ls-tree ]]; then
        echo "simulated ls-tree failure" >&2
        exit 128
    fi
done
exec "$real_git" "\$@"
EOF
    chmod +x "$fake_git_dir/git"
    out=$(PATH="$fake_git_dir:$PATH" "$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "ls-tree failure fail-closed"
    assert_eq "$(kv "$out" docs_only)" "false" "ls-tree failure must never fast-path docs_only"
    assert_eq "$(kv "$out" plan_scope)" "full" "ls-tree failure must fail closed to full"
    assert_eq "$(kv "$out" expected_go_jobs)" "11"
    assert_eq "$(kv "$out" expected_contract_jobs)" "18"
    git -C "$repo" reset -q --hard "$base_sha"
}

test_drive_offline_contract_vector_routing() {
    local repo="$scratch/$current/repo"
    new_repo "$repo"

    mkdir -p "$repo/testdata/drive-offline-contract/vectors"
    printf '%s\n' "{\"\$schema\":\"https://json-schema.org/draft/2020-12/schema\"}" >"$repo/testdata/drive-offline-contract/schema.json"
    printf '# Offline Drive Contract Vectors\n' >"$repo/testdata/drive-offline-contract/README.md"
    printf '{"id":"01-temp-id-folder-file-rename-chain","tier":"core_replay"}\n' >"$repo/testdata/drive-offline-contract/vectors/01-temp-id-folder-file-rename-chain.json"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "seed drive-offline-contract vectors"

    local base_sha out shadow_out push_out shadow_json p
    base_sha=$(git -C "$repo" rev-parse HEAD)

    # 1. Vector-only, schema-only, and README-only edits under testdata/drive-offline-contract/**
    #    compute the exact focused job set in enforce mode and in shadow mode's recorded enforce plan.
    for p in \
        "testdata/drive-offline-contract/vectors/01-temp-id-folder-file-rename-chain.json" \
        "testdata/drive-offline-contract/schema.json" \
        "testdata/drive-offline-contract/README.md"; do
        printf '\n' >>"$repo/$p"
        git -C "$repo" add "$p"
        git -C "$repo" commit -q -m "edit $p"

        out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$out" "drive-offline-contract $p enforce"
        assert_eq "$(kv "$out" docs_only)" "false" "$p must NOT be docs_only"
        assert_eq "$(kv "$out" plan_scope)" "focused" "$p must compute focused plan"
        assert_eq "$(kv "$out" shadow_mode_active)" "false"

        # Selected Go jobs: go-vet + scoped go-rest (internal/httpapi ONLY); exclude go-app and go-drive.
        assert_eq "$(kv "$out" run_go_vet)" "true" "$p must run go-vet"
        assert_eq "$(kv "$out" run_go_app)" "false" "$p must exclude go-app"
        assert_eq "$(kv "$out" run_go_drive)" "false" "$p must exclude go-drive"
        assert_eq "$(kv "$out" run_go_rest)" "true" "$p must run go-rest"
        assert_eq "$(kv "$out" go_rest_shards)" "1" "$p go-rest fits in 1 shard"
        assert_eq "$(kv "$out" go_rest_matrix)" "[1]" "$p go_rest_matrix"
        assert_eq "$(kv "$out" go_rest_packages)" "example.test/outpost/internal/httpapi" "$p must scope go-rest strictly to internal/httpapi"
        assert_eq "$(kv "$out" expected_go_jobs)" "2" "$p expected_go_jobs = go-vet + 1 go-rest"

        # Selected Contract jobs: contract-scripts, drive-checks, mobile-checks, mobile-unit (2),
        # mobile-native-ios, mobile-native-android; exclude build-binaries, contract-web,
        # contract-checks, mobile-integration, drive-macos-checks, and e2e.
        assert_eq "$(kv "$out" run_contract_scripts)" "true" "$p must run contract-scripts"
        assert_eq "$(kv "$out" run_drive_checks)" "true" "$p must run drive-checks"
        assert_eq "$(kv "$out" run_mobile_checks)" "true" "$p must run mobile-checks"
        assert_eq "$(kv "$out" run_mobile_unit)" "true" "$p must run mobile-unit"
        assert_eq "$(kv "$out" mobile_unit_shards)" "2" "$p mobile_unit_shards"
        assert_eq "$(kv "$out" run_mobile_native_ios)" "true" "$p must run mobile-native-ios"
        assert_eq "$(kv "$out" run_mobile_native_android)" "true" "$p must run mobile-native-android"
        assert_eq "$(kv "$out" run_build_binaries)" "false" "$p must exclude build-binaries"
        assert_eq "$(kv "$out" run_contract_web)" "false" "$p must exclude contract-web"
        assert_eq "$(kv "$out" run_contract_checks)" "false" "$p must exclude contract-checks"
        assert_eq "$(kv "$out" run_mobile_integration)" "false" "$p must exclude mobile-integration"
        assert_eq "$(kv "$out" run_drive_macos_checks)" "false" "$p must keep drive-macos-checks false"
        assert_eq "$(kv "$out" run_e2e)" "false" "$p must exclude e2e"
        assert_eq "$(kv "$out" e2e_shards)" "0" "$p e2e_shards"
        assert_eq "$(kv "$out" expected_e2e_shards)" "0" "$p expected_e2e_shards"
        assert_eq "$(kv "$out" expected_contract_jobs)" "7" "$p expected_contract_jobs = 7"

        # Shadow mode: executes full core + drive-checks + mobile-native-{ios,android} (excluding drive-macos-checks)
        # while recording the exact focused enforce plan in outputs and shadow-plan.json.
        shadow_json="$scratch/$current/shadow-$(basename -- "$p").json"
        shadow_out=$("$script" --repo "$repo" --event pull_request --selection-mode shadow --shadow-plan-out "$shadow_json" 2>/dev/null)
        assert_plan_invariants "$shadow_out" "drive-offline-contract $p shadow"
        assert_eq "$(kv "$shadow_out" plan_scope)" "full" "$p shadow executed scope"
        assert_eq "$(kv "$shadow_out" expected_go_jobs)" "11" "$p shadow executed go jobs"
        assert_eq "$(kv "$shadow_out" expected_contract_jobs)" "21" "$p shadow executed contract jobs (skips drive-macos-checks)"
        assert_eq "$(kv "$shadow_out" run_drive_checks)" "true" "$p shadow executes drive-checks"
        assert_eq "$(kv "$shadow_out" run_mobile_native_ios)" "true" "$p shadow executes mobile-native-ios"
        assert_eq "$(kv "$shadow_out" run_mobile_native_android)" "true" "$p shadow executes mobile-native-android"
        assert_eq "$(kv "$shadow_out" run_drive_macos_checks)" "false" "$p shadow keeps drive-macos-checks false"
        assert_eq "$(kv "$shadow_out" shadow_mode_active)" "true"
        assert_eq "$(kv "$shadow_out" shadow_scope)" "focused"
        assert_eq "$(kv "$shadow_out" shadow_expected_go_jobs)" "2" "$p shadow_expected_go_jobs"
        assert_eq "$(kv "$shadow_out" shadow_expected_contract_jobs)" "7" "$p shadow_expected_contract_jobs"
        assert_eq "$(kv "$shadow_out" shadow_expected_e2e_shards)" "0" "$p shadow_expected_e2e_shards"
        assert_eq "$(kv "$shadow_out" shadow_would_skip_jobs)" \
            "go-app,go-drive,build-binaries,contract-web,contract-checks,mobile-integration,e2e" \
            "$p shadow_would_skip_jobs must match exact excluded job set"
        python3 -I - "$shadow_json" <<'PY' || fail "drive-offline-contract shadow-plan.json failed for $p"
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    doc = json.load(fh)
assert doc["shadow_mode_active"] is True
assert doc["shadow_scope"] == "focused"
assert doc["would_skip_jobs"] == [
    "go-app",
    "go-drive",
    "build-binaries",
    "contract-web",
    "contract-checks",
    "mobile-integration",
    "e2e",
], f"unexpected would_skip_jobs: {doc['would_skip_jobs']}"
assert doc["go_rest_planned"] is True
assert doc["go_rest_all"] is False
assert doc["go_rest_packages"] == ["example.test/outpost/internal/httpapi"]
assert doc["e2e_planned"] is False
assert doc["e2e_all"] is False
assert doc["e2e_specs"] == []
PY

        # Main push: runs full core + drive-checks + mobile-native-{ios,android}, still skipping drive-macos-checks.
        push_out=$("$script" --repo "$repo" --event push --before "$base_sha" --selection-mode enforce 2>/dev/null)
        assert_plan_invariants "$push_out" "drive-offline-contract $p push"
        assert_eq "$(kv "$push_out" docs_only)" "false"
        assert_eq "$(kv "$push_out" plan_scope)" "full"
        assert_eq "$(kv "$push_out" expected_go_jobs)" "11"
        assert_eq "$(kv "$push_out" expected_contract_jobs)" "21"
        assert_eq "$(kv "$push_out" run_drive_checks)" "true"
        assert_eq "$(kv "$push_out" run_mobile_native_ios)" "true"
        assert_eq "$(kv "$push_out" run_mobile_native_android)" "true"
        assert_eq "$(kv "$push_out" run_drive_macos_checks)" "false"

        git -C "$repo" reset -q --hard "$base_sha"
    done

    # 2. Mixed vector + feature Go package (internal/tasks) keeps internal/httpapi scoped alongside tasks
    #    and preserves drive-checks + mobile-native-{ios,android} while keeping drive-macos-checks false.
    printf '\n' >>"$repo/testdata/drive-offline-contract/vectors/01-temp-id-folder-file-rename-chain.json"
    printf 'package tasks\nfunc Value() int { return 3 }\n' >"$repo/internal/tasks/tasks.go"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "mixed vector and tasks edit"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "mixed vector and tasks enforce"
    assert_eq "$(kv "$out" plan_scope)" "focused"
    assert_eq "$(kv "$out" run_go_app)" "true"
    assert_eq "$(kv "$out" run_drive_checks)" "true"
    assert_eq "$(kv "$out" run_mobile_native_ios)" "true"
    assert_eq "$(kv "$out" run_mobile_native_android)" "true"
    assert_eq "$(kv "$out" run_drive_macos_checks)" "false"
    assert_contains "$(kv "$out" go_rest_packages)" "example.test/outpost/internal/httpapi"
    assert_contains "$(kv "$out" go_rest_packages)" "example.test/outpost/internal/tasks"
    assert_not_contains "$(kv "$out" go_rest_packages)" "example.test/outpost/internal/unrelated"
    git -C "$repo" reset -q --hard "$base_sha"

    # 3. Unmapped sibling under testdata/ still fails closed to full core without enabling contract gates.
    mkdir -p "$repo/testdata/other"
    printf '{}\n' >"$repo/testdata/other/sample.json"
    git -C "$repo" add -A
    git -C "$repo" commit -q -m "add unmapped root testdata file"
    out=$("$script" --repo "$repo" --event pull_request --selection-mode enforce 2>/dev/null)
    assert_plan_invariants "$out" "unmapped root testdata fail-closed"
    assert_eq "$(kv "$out" plan_scope)" "full"
    assert_eq "$(kv "$out" expected_go_jobs)" "11"
    assert_eq "$(kv "$out" expected_contract_jobs)" "18"
    assert_eq "$(kv "$out" run_drive_checks)" "false"
    assert_eq "$(kv "$out" run_mobile_native_ios)" "false"
    assert_eq "$(kv "$out" run_mobile_native_android)" "false"
    assert_eq "$(kv "$out" run_drive_macos_checks)" "false"
}

lint
run_case test_docs_only_pr_push_and_ci_verified_docs
run_case test_push_to_main_workflow_dispatch_and_unresolvable_base_always_full
run_case test_single_pillar_web_pr_shadow_and_enforce
run_case test_single_pillar_go_pr_keeps_full_go_app_and_narrows_go_rest
run_case test_single_pillar_mobile_pr_variants
run_case test_single_pillar_drive_and_scripts_prs
run_case test_shared_plumbing_and_unmapped_paths_fail_closed
run_case test_dynamic_shard_sizing_uses_manifest_median_and_no_manifest_fallback
run_case test_outputs_json_and_cli_validation
run_case test_spec_1530_cd_and_updates_paths
run_case test_spec_1528_hygiene_tray_script_and_linter_routing
run_case test_drive_offline_contract_vector_routing

if ((failures > 0)); then
    printf '%d ci-plan test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "ci-plan tests passed"
