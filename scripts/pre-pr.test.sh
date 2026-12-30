#!/usr/bin/env bash
# Exercises scripts/pre-pr against throwaway git repositories and stand-in
# binaries so blast-radius selection, pre-flight guards, and run-all-steps
# reporting are verified cleanly with no network access. Run with
# `make test-pre-pr`.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/pre-pr"

lint() {
    if ! shellcheck --version >/dev/null 2>&1; then
        if [[ -n ${CI:-} ]]; then
            echo "shellcheck is required in CI" >&2
            exit 1
        fi
        echo "shellcheck not found; skipping lint (CI runs it)" >&2
        return
    fi
    shellcheck "$script" "$root/scripts/pre-mobile-release" "${BASH_SOURCE[0]}"
}

scratch=$(mktemp -d "${TMPDIR:-/tmp}/pre-pr-test.XXXXXX")
scratch=$(cd -- "$scratch" && pwd -P)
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

assert_not_contains() {
    [[ $1 != *"$2"* ]] || fail "expected output not to contain '$2'; got: $1"
}

commit() {
    git add -A
    git commit -q -m "$1"
}

# Creates a throwaway git repo with a Go module, representative packages,
# migrations, and representative web/e2e/*.e2e.ts files, tagged v1.0.0 on main
# with `branch` checked out from main.
new_repo() {
    t="$scratch/$current"
    mkdir -p \
        "$t/internal/tasks" \
        "$t/internal/calendar/testdata/imip" \
        "$t/internal/mail" \
        "$t/internal/app" \
        "$t/internal/backup" \
        "$t/internal/notemeta" \
        "$t/internal/contacts" \
        "$t/internal/shares" \
        "$t/internal/auditaction" \
        "$t/internal/db/migrations" \
        "$t/internal/db/dbtest" \
        "$t/internal/db/other" \
        "$t/web/src/contacts" \
        "$t/web/src/calendar" \
        "$t/web/src/drive" \
        "$t/web/src/mail" \
        "$t/web/src/notes" \
        "$t/web/src/tasks" \
        "$t/web/src/admin" \
        "$t/web/src/account" \
        "$t/web/src/settings" \
        "$t/web/src/shares" \
        "$t/web/src/preview" \
        "$t/web/src/workbench" \
        "$t/web/src/notifications" \
        "$t/web/src/components" \
        "$t/web/src/shortcuts" \
        "$t/web/src/appearance" \
        "$t/web/src/lib" \
        "$t/web/src/shell" \
        "$t/web/public" \
        "$t/web/e2e" \
        "$t/docs"
    cd "$t"
    git init -q -b main
    git config user.email test@example.test
    git config user.name Test
    git config commit.gpgsign false
    git config tag.gpgSign false

    printf 'module example.test/outpost\n\ngo 1.22\n' >go.mod

    printf 'package tasks\n\nfunc Value() int { return 1 }\n' >internal/tasks/tasks.go
    cat >internal/tasks/tasks_test.go <<'EOF'
package tasks

import "testing"

func TestTasks(t *testing.T) {
	if Value() != 1 {
		t.Fatal("bad")
	}
}
EOF
    mkdir -p internal/tasks/testdata
    printf 'fixture\n' >internal/tasks/testdata/sample.txt

    cat >internal/calendar/calendar.go <<'EOF'
package calendar

import "example.test/outpost/internal/tasks"

func Value() int { return tasks.Value() + 1 }
EOF
    printf 'BEGIN:VCALENDAR\nEND:VCALENDAR\n' >internal/calendar/testdata/imip/invite.ics

    cat >internal/mail/mail.go <<'EOF'
package mail

import "example.test/outpost/internal/calendar"

func Value() int { return calendar.Value() + 1 }
EOF

    cat >internal/app/app.go <<'EOF'
package app

import "example.test/outpost/internal/calendar"

func Value() int { return calendar.Value() }
EOF

    printf 'package backup\n\nfunc Value() int { return 42 }\n' >internal/backup/backup.go
    printf 'package auditaction\n\nfunc Label() string { return "ok" }\n' >internal/auditaction/labels.go

    printf 'package notemeta\n\nfunc Helper() int { return 7 }\n' >internal/notemeta/helper.go

    printf 'package contacts\n\nfunc Value() int { return 1 }\n' >internal/contacts/contacts.go
    cat >internal/contacts/contacts_test.go <<'EOF'
package contacts

import (
	"testing"

	"example.test/outpost/internal/notemeta"
)

func TestInternalImport(t *testing.T) {
	if notemeta.Helper() != 7 {
		t.Fatal("bad helper")
	}
}
EOF

    printf 'package shares\n\nfunc Value() int { return 1 }\n' >internal/shares/shares.go
    cat >internal/shares/shares_test.go <<'EOF'
package shares_test

import (
	"testing"

	"example.test/outpost/internal/notemeta"
	"example.test/outpost/internal/shares"
)

func TestExternalImport(t *testing.T) {
	if shares.Value()+notemeta.Helper() != 8 {
		t.Fatal("bad")
	}
}
EOF

    printf 'package db\n\nfunc Open() int { return 1 }\n' >internal/db/db.go
    printf 'CREATE TABLE t1 (id INT);\n' >internal/db/migrations/00001_init.sql
    cat >internal/db/dbtest/dbtest.go <<'EOF'
package dbtest

import "example.test/outpost/internal/db"

func Seed() int { return db.Open() }
EOF
    cat >internal/db/other/other.go <<'EOF'
package other

import "example.test/outpost/internal/db"

func Use() int { return db.Open() }
EOF

    local specs=(
        drafts unified-search shell-rail workspace-header universal-create pillar-switcher
        app-activity-host virtual-lists zero-wait
        contacts contacts-trash carddav mail-contacts
        calendar calendar-drag birthdays caldav caldav-connections google-calendar tasks-calendar mail-calendar
        drive drive-markdown drive-uploads mail-drive mail-drive-attach storage preview-swipe
        mail mail-attachments mail-compose mail-rules mail-oauth
        notes note-links note-templates
        tasks tasks-dialog tasks-waiting
        admin-users admin-settings
        account settings settings-phone-surfaces-apps settings-phone-surfaces-settings settings-phone-surfaces-admin profile security password-fields master-key-download
        shares workbench notifications ui-kit shortcuts
    )
    local s
    for s in "${specs[@]}"; do
        printf "test('%s', () => {});\n" "$s" >"web/e2e/${s}.e2e.ts"
    done
    printf 'export const harness = true;\n' >web/e2e/instance.ts
    printf 'export default async function globalSetup() {}\n' >web/e2e/global-setup.ts
    printf 'export const oidc = true;\n' >web/e2e/fake-oidc.ts
    printf 'export const s3 = true;\n' >web/e2e/s3-fixture.ts
    printf 'export default {};\n' >web/playwright.config.ts
    printf '{"name":"web"}\n' >web/package.json
    printf '{"name":"web","lockfileVersion":3}\n' >web/package-lock.json
    printf 'export default {};\n' >web/vite.config.ts
    printf '<!doctype html>\n' >web/index.html
    printf '{}\n' >web/tsconfig.json
    printf 'icon\n' >web/public/favicon.svg
    printf 'export const guard = true;\n' >web/src/contacts/use-contact-draft-guard.ts
    printf 'body {}\n' >web/src/styles.css
    printf '# Repo\n' >README.md
    printf '# Guide\n' >docs/guide.md

    commit "initial base"
    git tag v1.0.0
    git checkout -q -b branch
}

# Installs stand-in make, go, npm, and scripts/check-new-tests into $t/bin and
# $t/scripts. Real `go list` calls are forwarded to the real `go` binary so
# package graph resolution runs for real while `go test` is logged/controlled.
# FAIL_MAKE_TARGETS accepts a space-separated list of targets to fail.
stub_tools() {
    local real_go
    real_go=$(command -v go)
    mkdir -p "$t/bin" "$t/scripts"
    : >"$t/calls.log"
    # Mirror real repo .gitignore so test harness stand-ins never appear as
    # untracked unmapped files to scripts/pre-pr's fail-closed classifier.
    cat >>"$t/.git/info/exclude" <<'EOF'
/bin/
/calls.log
/outpost
/scripts/check-new-tests
EOF

    cat >"$t/bin/make" <<EOF
#!/usr/bin/env bash
echo "make \$*" >>"$t/calls.log"
for target in \${FAIL_MAKE_TARGETS:-}; do
    if [[ "\$1" == "\$target" ]]; then
        exit 1
    fi
done
exit 0
EOF

    cat >"$t/bin/go" <<EOF
#!/usr/bin/env bash
if [[ "\${1:-}" == "list" ]]; then
    exec "$real_go" "\$@"
fi
echo "go \$*" >>"$t/calls.log"
if [[ "\${1:-}" == "build" && -n \${FAIL_GO_BUILD:-} ]]; then
    exit 1
fi
if [[ "\${1:-}" == "test" && -n \${FAIL_GO_TEST:-} ]]; then
    exit 1
fi
exit 0
EOF

    cat >"$t/bin/swift" <<EOF
#!/usr/bin/env bash
echo "swift \$*" >>"$t/calls.log"
if [[ -n \${FAIL_SWIFT_PKG:-} && "\$*" == *"\${FAIL_SWIFT_PKG}"* ]]; then
    exit 1
fi
exit 0
EOF

    cat >"$t/bin/uname" <<EOF
#!/usr/bin/env bash
if [[ -n \${STUB_UNAME_S:-} ]]; then
    printf '%s\n' "\$STUB_UNAME_S"
    exit 0
fi
exec /usr/bin/uname "\$@"
EOF

    cat >"$t/bin/npm" <<EOF
#!/usr/bin/env bash
if [[ -n \${OUTPOST_BIN:-} ]]; then
    echo "OUTPOST_BIN=\${OUTPOST_BIN} npm \$*" >>"$t/calls.log"
else
    echo "npm \$*" >>"$t/calls.log"
fi
if [[ -n \${FAIL_NPM:-} ]]; then
    exit 1
fi
if [[ "\$*" == *"--prefix mobile run test:integration"* && -n \${FAIL_MOBILE_INT:-} ]]; then
    exit 1
fi
exit 0
EOF

    cat >"$t/scripts/check-new-tests" <<EOF
#!/usr/bin/env bash
echo "check-new-tests \$*" >>"$t/calls.log"
if [[ -n \${FAIL_CHECK_NEW_TESTS:-} ]]; then
    exit 1
fi
exit 0
EOF

    chmod +x "$t/bin/make" "$t/bin/go" "$t/bin/npm" "$t/bin/swift" "$t/bin/uname" "$t/scripts/check-new-tests"
}

# Extracts the single plan line for a bracketed step tag like [go-test].
plan_line() {
    local output=$1 tag=$2
    printf '%s\n' "$output" | grep -F "  [${tag}]" || true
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

test_go_changes_and_direct_reverse_deps() {
    new_repo
    # Editing internal/tasks production code selects tasks + direct importer calendar
    # + repo-wide internal/auditaction, not transitive mail, app, or unrelated backup.
    printf 'package tasks\n\nfunc Value() int { return 2 }\n' >internal/tasks/tasks.go
    commit "change tasks"

    local out go_line app_line e2e_line
    out=$("$script" --list main 2>&1)
    go_line=$(plan_line "$out" "go-test")
    app_line=$(plan_line "$out" "go-app")
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$go_line" "./internal/tasks"
    assert_contains "$go_line" "./internal/calendar"
    assert_contains "$go_line" "./internal/auditaction"
    assert_not_contains "$go_line" "./internal/mail"
    assert_not_contains "$go_line" "./internal/app"
    assert_not_contains "$go_line" "./internal/backup"
    assert_contains "$app_line" "(skip: ./internal/app not affected)"
    assert_contains "$e2e_line" "(skip: no affected E2E specs)"

    # Editing internal/calendar selects calendar + mail + auditaction in [go-test]
    # and triggers [go-app] contract tests.
    git reset -q --hard main
    printf 'package calendar\n\nimport "example.test/outpost/internal/tasks"\n\nfunc Value() int { return tasks.Value() + 2 }\n' >internal/calendar/calendar.go
    commit "change calendar"

    out=$("$script" --list main 2>&1)
    go_line=$(plan_line "$out" "go-test")
    app_line=$(plan_line "$out" "go-app")
    assert_contains "$go_line" "./internal/calendar"
    assert_contains "$go_line" "./internal/mail"
    assert_contains "$go_line" "./internal/auditaction"
    assert_not_contains "$go_line" "./internal/app"
    assert_contains "$app_line" "TestOpenAPIWorkspaceIDIsolation|TestAdminContentPrivacy|TestOpenAPIAdminAccess"
    assert_contains "$app_line" "./internal/app"

    # Editing internal/contacts selects contacts + internal/auditaction (repo-wide scan).
    git reset -q --hard main
    printf 'package contacts\n\nfunc Value() int { return 2 }\n' >internal/contacts/contacts.go
    out=$("$script" --list main 2>&1)
    go_line=$(plan_line "$out" "go-test")
    assert_contains "$go_line" "./internal/contacts"
    assert_contains "$go_line" "./internal/auditaction"
    assert_not_contains "$go_line" "./internal/backup"

    # Editing internal/calendar/testdata/imip/invite.ics selects calendar + internal/mail!
    git reset -q --hard main
    printf 'SUMMARY:Updated\n' >>internal/calendar/testdata/imip/invite.ics
    out=$("$script" --list main 2>&1)
    go_line=$(plan_line "$out" "go-test")
    assert_contains "$go_line" "./internal/calendar"
    assert_contains "$go_line" "./internal/mail"
    assert_not_contains "$go_line" "./internal/backup"

    # Editing only *_test.go or testdata/ selects the owning package ONLY and
    # does NOT fan out to importing packages (such as calendar).
    git reset -q --hard main
    printf '\n// test comment\n' >>internal/tasks/tasks_test.go
    out=$("$script" --list main 2>&1)
    go_line=$(plan_line "$out" "go-test")
    assert_contains "$go_line" "./internal/tasks"
    assert_not_contains "$go_line" "./internal/calendar"

    git reset -q --hard main
    printf 'updated fixture\n' >internal/tasks/testdata/sample.txt
    out=$("$script" --list main 2>&1)
    go_line=$(plan_line "$out" "go-test")
    assert_contains "$go_line" "./internal/tasks"
    assert_not_contains "$go_line" "./internal/calendar"

    # Deleting an entire Go package (internal/notemeta) fails closed to full Go + go-app.
    git reset -q --hard main
    git rm -qr internal/notemeta
    out=$("$script" --list main 2>&1)
    assert_contains "$(plan_line "$out" "go-test")" "./internal/backup"
    assert_contains "$(plan_line "$out" "go-app")" "./internal/app"

    # Changing go.mod fails closed to full coverage and warns clearly.
    git reset -q --hard main
    printf '\n// bump\n' >>go.mod
    out=$("$script" --list main 2>&1)
    assert_contains "$out" "WARNING: go.mod/go.sum changed"
    assert_contains "$(plan_line "$out" "go-test")" "./internal/backup"
    assert_contains "$(plan_line "$out" "go-app")" "./internal/app"
    assert_contains "$(plan_line "$out" "e2e")" "npm --prefix web run test:e2e (all specs)"
    assert_contains "$(plan_line "$out" "mobile")" "make ci-mobile-checks"
    assert_contains "$(plan_line "$out" "drive")" "make ci-drive-checks"
}

test_test_only_reverse_deps() {
    new_repo
    printf 'package notemeta\n\nfunc Helper() int { return 8 }\n' >internal/notemeta/helper.go
    commit "change test-only helper"

    local out go_line
    out=$("$script" --list main 2>&1)
    go_line=$(plan_line "$out" "go-test")
    assert_contains "$go_line" "./internal/notemeta"
    assert_contains "$go_line" "./internal/contacts"
    assert_contains "$go_line" "./internal/shares"
    assert_contains "$go_line" "./internal/auditaction"
    assert_not_contains "$go_line" "./internal/backup"
    assert_not_contains "$go_line" "./internal/tasks"
}

test_migrations_include_internal_db_tree() {
    new_repo
    # Untracked migration file fails closed to full Go + full E2E coverage while
    # keeping ./internal/db/... deduplicated for the internal/db tree.
    printf 'CREATE TABLE t2 (id INT);\n' >internal/db/migrations/00002_second.sql

    local out go_line app_line e2e_line
    out=$("$script" --list main 2>&1)
    go_line=$(plan_line "$out" "go-test")
    app_line=$(plan_line "$out" "go-app")
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$go_line" "./internal/db/..."
    assert_not_contains "$go_line" "./internal/db/dbtest"
    assert_contains "$go_line" "./internal/backup"
    assert_contains "$app_line" "./internal/app"
    assert_contains "$e2e_line" "npm --prefix web run test:e2e (all specs)"

    # Committed migration + internal/db/db.go deduplicates ./internal/db/* into ./internal/db/...
    # while keeping full Go + E2E coverage.
    mkdir -p internal/settings
    cat >internal/settings/settings.go <<'EOF'
package settings

import "example.test/outpost/internal/db"

func Run() int { return db.Open() }
EOF
    git checkout -q main
    git add internal/settings/settings.go
    git commit -q -m "add settings"
    git checkout -q branch
    git merge -q --no-edit main
    printf 'package db\n\nfunc Open() int { return 2 }\n' >internal/db/db.go
    commit "migration and db change"

    out=$("$script" --list main 2>&1)
    go_line=$(plan_line "$out" "go-test")
    assert_contains "$go_line" "./internal/db/..."
    assert_contains "$go_line" "./internal/settings"
    assert_contains "$go_line" "./internal/backup"
    assert_not_contains "$go_line" "./internal/db/dbtest"
    assert_not_contains "$go_line" "./internal/db/other"
    assert_contains "$(plan_line "$out" "e2e")" "npm --prefix web run test:e2e (all specs)"
}

test_8ac37dd5_replay_contacts_selects_drafts() {
    new_repo
    # Replay of commit 8ac37dd5: changing web/src/contacts/use-contact-draft-guard.ts
    # must select drafts.e2e.ts alongside the cross-pillar and contacts specs.
    printf 'export const guard = false;\n' >web/src/contacts/use-contact-draft-guard.ts
    commit "replay 8ac37dd5"

    local out e2e_line go_line
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    go_line=$(plan_line "$out" "go-test")

    assert_contains "$go_line" "(skip: no affected Go packages)"
    # Cross-pillar set
    assert_contains "$e2e_line" "e2e/drafts.e2e.ts"
    assert_contains "$e2e_line" "e2e/unified-search.e2e.ts"
    assert_contains "$e2e_line" "e2e/shell-rail.e2e.ts"
    assert_contains "$e2e_line" "e2e/workspace-header.e2e.ts"
    assert_contains "$e2e_line" "e2e/universal-create.e2e.ts"
    assert_contains "$e2e_line" "e2e/pillar-switcher.e2e.ts"
    # Contacts + related specs
    assert_contains "$e2e_line" "e2e/contacts.e2e.ts"
    assert_contains "$e2e_line" "e2e/contacts-trash.e2e.ts"
    assert_contains "$e2e_line" "e2e/carddav.e2e.ts"
    assert_contains "$e2e_line" "e2e/mail-contacts.e2e.ts"
    # Unrelated pillars stay out
    assert_not_contains "$e2e_line" "e2e/notes.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/calendar.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/drive.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/admin-users.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/tasks.e2e.ts"
    assert_not_contains "$out" "WARNING:"
}

test_pillar_mappings_and_unknown_dir_warning() {
    new_repo
    local out e2e_line

    # calendar/ -> calendar*, birthdays, caldav*, google-calendar, tasks-calendar, mail-calendar + cross-pillar
    printf 'export const cal = 1;\n' >web/src/calendar/view.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/calendar.e2e.ts"
    assert_contains "$e2e_line" "e2e/calendar-drag.e2e.ts"
    assert_contains "$e2e_line" "e2e/birthdays.e2e.ts"
    assert_contains "$e2e_line" "e2e/caldav.e2e.ts"
    assert_contains "$e2e_line" "e2e/caldav-connections.e2e.ts"
    assert_contains "$e2e_line" "e2e/google-calendar.e2e.ts"
    assert_contains "$e2e_line" "e2e/tasks-calendar.e2e.ts"
    assert_contains "$e2e_line" "e2e/mail-calendar.e2e.ts"
    assert_contains "$e2e_line" "e2e/drafts.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/drive.e2e.ts"
    rm -f web/src/calendar/view.tsx

    # drive/ -> drive*, mail-drive*, storage, app-activity-host, virtual-lists, zero-wait
    printf 'export const drv = 1;\n' >web/src/drive/tree.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/drive.e2e.ts"
    assert_contains "$e2e_line" "e2e/drive-uploads.e2e.ts"
    assert_contains "$e2e_line" "e2e/mail-drive.e2e.ts"
    assert_contains "$e2e_line" "e2e/mail-drive-attach.e2e.ts"
    assert_contains "$e2e_line" "e2e/storage.e2e.ts"
    assert_contains "$e2e_line" "e2e/app-activity-host.e2e.ts"
    assert_contains "$e2e_line" "e2e/virtual-lists.e2e.ts"
    assert_contains "$e2e_line" "e2e/zero-wait.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/contacts.e2e.ts"
    rm -f web/src/drive/tree.tsx

    # mail/, notes/, tasks/, shares/, workbench/, admin/ (including storage.e2e.ts)
    printf 'export const m = 1;\n' >web/src/mail/inbox.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/mail.e2e.ts"
    assert_contains "$e2e_line" "e2e/mail-compose.e2e.ts"
    assert_contains "$e2e_line" "e2e/app-activity-host.e2e.ts"
    assert_contains "$e2e_line" "e2e/virtual-lists.e2e.ts"
    assert_contains "$e2e_line" "e2e/zero-wait.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/notes.e2e.ts"
    rm -f web/src/mail/inbox.tsx

    printf 'export const n = 1;\n' >web/src/notes/editor.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/notes.e2e.ts"
    assert_contains "$e2e_line" "e2e/note-links.e2e.ts"
    assert_contains "$e2e_line" "e2e/note-templates.e2e.ts"
    assert_contains "$e2e_line" "e2e/tasks-dialog.e2e.ts"
    assert_contains "$e2e_line" "e2e/workbench.e2e.ts"
    assert_contains "$e2e_line" "e2e/drive-markdown.e2e.ts"
    assert_contains "$e2e_line" "e2e/mail-compose.e2e.ts"
    assert_contains "$e2e_line" "e2e/virtual-lists.e2e.ts"
    assert_contains "$e2e_line" "e2e/zero-wait.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/contacts.e2e.ts"
    rm -f web/src/notes/editor.tsx

    printf 'export const tk = 1;\n' >web/src/tasks/list.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/tasks.e2e.ts"
    assert_contains "$e2e_line" "e2e/tasks-waiting.e2e.ts"
    assert_contains "$e2e_line" "e2e/workbench.e2e.ts"
    assert_contains "$e2e_line" "e2e/virtual-lists.e2e.ts"
    assert_contains "$e2e_line" "e2e/zero-wait.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/shares.e2e.ts"
    rm -f web/src/tasks/list.tsx

    printf 'export const sh = 1;\n' >web/src/shares/link.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/shares.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/workbench.e2e.ts"
    rm -f web/src/shares/link.tsx

    printf 'export const wb = 1;\n' >web/src/workbench/panel.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/workbench.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/shares.e2e.ts"
    rm -f web/src/workbench/panel.tsx

    printf 'export const ad = 1;\n' >web/src/admin/storage.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/admin-users.e2e.ts"
    assert_contains "$e2e_line" "e2e/admin-settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/storage.e2e.ts"
    rm -f web/src/admin/storage.tsx

    # account/ -> account, all split settings* specs, profile, security, password-fields, master-key-download
    printf "test('billing', () => {});\n" >web/e2e/settings-billing.e2e.ts
    git add web/e2e/settings-billing.e2e.ts
    git commit -q -m "add extra split settings spec"
    git checkout -q main
    git merge -q --no-edit branch
    git checkout -q branch

    printf 'export const acc = 1;\n' >web/src/account/profile.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/account.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings-billing.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings-phone-surfaces-apps.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings-phone-surfaces-settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings-phone-surfaces-admin.e2e.ts"
    assert_contains "$e2e_line" "e2e/profile.e2e.ts"
    assert_contains "$e2e_line" "e2e/security.e2e.ts"
    assert_contains "$e2e_line" "e2e/password-fields.e2e.ts"
    assert_contains "$e2e_line" "e2e/master-key-download.e2e.ts"
    rm -f web/src/account/profile.tsx

    # preview/ -> drive, mail-attachments, shares, all split settings* specs, and preview-swipe
    printf 'export const pv = 1;\n' >web/src/preview/viewer.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/drive.e2e.ts"
    assert_contains "$e2e_line" "e2e/mail-attachments.e2e.ts"
    assert_contains "$e2e_line" "e2e/shares.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings-billing.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings-phone-surfaces-apps.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings-phone-surfaces-settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings-phone-surfaces-admin.e2e.ts"
    assert_contains "$e2e_line" "e2e/preview-swipe.e2e.ts"
    rm -f web/src/preview/viewer.tsx

    # settings/ cross-pillar pages pull in their pillar specs in addition to all split settings* specs.
    printf 'export const mr = 1;\n' >web/src/settings/mail-rules.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings-billing.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings-phone-surfaces-apps.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings-phone-surfaces-settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings-phone-surfaces-admin.e2e.ts"
    assert_contains "$e2e_line" "e2e/mail-rules.e2e.ts"
    assert_contains "$e2e_line" "e2e/mail-oauth.e2e.ts"
    rm -f web/src/settings/mail-rules.tsx

    printf 'export const st = 1;\n' >web/src/settings/storage.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/storage.e2e.ts"
    rm -f web/src/settings/storage.tsx

    printf 'export const nt = 1;\n' >web/src/settings/notifications.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/notifications.e2e.ts"
    rm -f web/src/settings/notifications.tsx

    printf 'export const sc = 1;\n' >web/src/settings/calendar.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/calendar.e2e.ts"
    rm -f web/src/settings/calendar.tsx

    printf 'export const sn = 1;\n' >web/src/settings/notes.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/notes.e2e.ts"
    rm -f web/src/settings/notes.tsx

    printf 'export const sd = 1;\n' >web/src/settings/sync-dav.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/caldav.e2e.ts"
    assert_contains "$e2e_line" "e2e/carddav.e2e.ts"
    assert_contains "$e2e_line" "e2e/google-calendar.e2e.ts"
    rm -f web/src/settings/sync-dav.tsx

    # notifications/, components/ (full E2E), lib/ (full E2E), shortcuts/
    printf 'export const n = 1;\n' >web/src/notifications/bell.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/notifications.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/ui-kit.e2e.ts"
    rm -f web/src/notifications/bell.tsx

    printf 'export const c = 1;\n' >web/src/components/button.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "npm --prefix web run test:e2e (all specs)"
    assert_not_contains "$out" "WARNING:"
    rm -f web/src/components/button.tsx

    printf 'export const l = 1;\n' >web/src/lib/util.ts
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "npm --prefix web run test:e2e (all specs)"
    assert_not_contains "$out" "WARNING:"
    rm -f web/src/lib/util.ts

    printf 'export const k = 1;\n' >web/src/shortcuts/keys.ts
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/shortcuts.e2e.ts"
    assert_contains "$e2e_line" "e2e/app-activity-host.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/ui-kit.e2e.ts"
    rm -f web/src/shortcuts/keys.ts

    # appearance/ expands to full E2E (and mobile checks for theme.ts / palettes.css).
    printf 'export const th = 1;\n' >web/src/appearance/theme.ts
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "npm --prefix web run test:e2e (all specs)"
    assert_contains "$(plan_line "$out" "mobile")" "make ci-mobile-checks"
    assert_not_contains "$out" "WARNING:"
    rm -f web/src/appearance/theme.ts

    # Top-level web/src/styles.css and web/src/main.tsx expand to full E2E (no warning);
    # web/src/*.test.ts stays scoped; any other unmapped top-level web/src/<file> fails closed to full coverage.
    printf 'body { color: red; }\n' >web/src/styles.css
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "npm --prefix web run test:e2e (all specs)"
    assert_contains "$(plan_line "$out" "go-test")" "(skip: no affected Go packages)"
    assert_not_contains "$out" "WARNING:"
    git checkout -q -- web/src/styles.css

    printf 'export const app = 1;\n' >web/src/main.tsx
    out=$("$script" --list main 2>&1)
    assert_contains "$(plan_line "$out" "e2e")" "npm --prefix web run test:e2e (all specs)"
    assert_contains "$(plan_line "$out" "go-test")" "(skip: no affected Go packages)"
    assert_not_contains "$out" "WARNING:"
    rm -f web/src/main.tsx

    printf 'export const ok = true;\n' >web/src/import-boundaries.test.ts
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/drafts.e2e.ts"
    assert_not_contains "$e2e_line" "(all specs)"
    assert_not_contains "$out" "WARNING:"
    rm -f web/src/import-boundaries.test.ts

    printf 'export const unknown = 1;\n' >web/src/mystery-entry.ts
    out=$("$script" --list main 2>&1)
    assert_contains "$out" "WARNING: unmapped path 'web/src/mystery-entry.ts'"
    assert_contains "$(plan_line "$out" "e2e")" "npm --prefix web run test:e2e (all specs)"
    assert_contains "$(plan_line "$out" "go-test")" "./internal/backup"
    assert_contains "$(plan_line "$out" "go-app")" "./internal/app"
    assert_contains "$(plan_line "$out" "mobile")" "make ci-mobile-checks"
    assert_contains "$(plan_line "$out" "drive")" "make ci-drive-checks"
    rm -f web/src/mystery-entry.ts

    # Shared frontend plumbing dirs (cache, session, shell, realtime, routing, api) expand to full E2E without warning.
    local shared_dir
    for shared_dir in cache session shell realtime routing api; do
        mkdir -p "web/src/$shared_dir"
        printf 'export const s = 1;\n' >"web/src/$shared_dir/mod.ts"
        out=$("$script" --list main 2>&1)
        assert_contains "$(plan_line "$out" "e2e")" "npm --prefix web run test:e2e (all specs)"
        assert_contains "$(plan_line "$out" "go-test")" "(skip: no affected Go packages)"
        assert_contains "$(plan_line "$out" "mobile")" "(skip:"
        assert_contains "$(plan_line "$out" "drive")" "(skip:"
        assert_not_contains "$out" "WARNING:"
        rm -f "web/src/$shared_dir/mod.ts"
    done

    # Top-level web build inputs (vite.config.ts, index.html, tsconfig.json, public/) expand to full E2E.
    local web_plumbing
    for web_plumbing in web/vite.config.ts web/index.html web/tsconfig.json web/public/favicon.svg; do
        printf '// tweak\n' >>"$web_plumbing"
        out=$("$script" --list main 2>&1)
        e2e_line=$(plan_line "$out" "e2e")
        assert_contains "$e2e_line" "npm --prefix web run test:e2e (all specs)"
        assert_not_contains "$out" "WARNING:"
        git checkout -q -- "$web_plumbing"
    done

    # Unknown web/src/<dir>/ -> fail closed to full coverage + clear WARNING.
    mkdir -p web/src/mystery
    printf 'export const m = 1;\n' >web/src/mystery/page.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$out" "WARNING: unmapped web/src/mystery/ directory"
    assert_contains "$e2e_line" "npm --prefix web run test:e2e (all specs)"
    assert_contains "$(plan_line "$out" "go-test")" "./internal/backup"
    assert_contains "$(plan_line "$out" "go-app")" "./internal/app"
    assert_contains "$(plan_line "$out" "mobile")" "make ci-mobile-checks"
    assert_contains "$(plan_line "$out" "drive")" "make ci-drive-checks"
}

test_e2e_harness_and_package_json_select_all() {
    new_repo
    local f out e2e_line
    for f in \
        web/e2e/instance.ts \
        web/e2e/global-setup.ts \
        web/e2e/fake-oidc.ts \
        web/playwright.config.ts \
        web/package.json \
        web/package-lock.json; do
        git reset -q --hard main
        printf '// changed\n' >>"$f"
        out=$("$script" --list main 2>&1)
        e2e_line=$(plan_line "$out" "e2e")
        assert_contains "$e2e_line" "npm --prefix web run test:e2e (all specs)"
    done

    # s3-fixture.ts selects admin-users + storage without forcing full suite.
    git reset -q --hard main
    printf '// changed\n' >>web/e2e/s3-fixture.ts
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/admin-users.e2e.ts"
    assert_contains "$e2e_line" "e2e/storage.e2e.ts"
    assert_not_contains "$e2e_line" "(all specs)"

    # A Surface manifest file selects the Surface scenarios in settings.e2e.ts and split phone Surface specs.
    git reset -q --hard main
    mkdir -p web/e2e/surface-manifest
    printf '// changed\n' >>web/e2e/surface-manifest/tasks.ts
    git add web/e2e/surface-manifest/tasks.ts
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings-phone-surfaces-apps.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings-phone-surfaces-settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings-phone-surfaces-admin.e2e.ts"
    assert_not_contains "$e2e_line" "(all specs)"

    # Shared surface-helpers.ts selects the Surface specs and its importers without forcing full suite.
    git reset -q --hard main
    printf '// changed\n' >web/e2e/surface-helpers.ts
    git add web/e2e/surface-helpers.ts
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings-phone-surfaces-apps.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings-phone-surfaces-settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings-phone-surfaces-admin.e2e.ts"
    assert_contains "$e2e_line" "e2e/calendar.e2e.ts"
    assert_contains "$e2e_line" "e2e/preview-swipe.e2e.ts"
    assert_not_contains "$e2e_line" "(all specs)"
}

test_missing_v1_tag_fails_oasdiff_and_continues() {
    new_repo
    # Remove v1.0.0; keep a prerelease tag and a branch named v1.0.0 to prove
    # only refs/tags/v1.0.0 satisfies the guard.
    git tag -d v1.0.0 >/dev/null
    git tag v1.0.0-rc.1
    git branch v1.0.0

    # Docs-only branch skips oasdiff cleanly without warning or failing on the
    # missing v1.0.0 tag.
    printf 'docs tweak\n' >>README.md
    commit "docs tweak"

    local out status=0 calls
    out=$("$script" --list main 2>&1)
    assert_not_contains "$out" "WARNING: refs/tags/v1.0.0 is missing locally"
    assert_contains "$(plan_line "$out" "oasdiff")" "(skip: no API/OpenAPI changes)"

    stub_tools
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    assert_contains "$out" "Result: PASS (1 of 1 steps passed)"
    assert_not_contains "$(cat "$t/calls.log")" "make oasdiff"

    # Touching api/openapi.json activates oasdiff and fails closed when
    # refs/tags/v1.0.0 is missing locally, while continuing all other steps.
    mkdir -p api
    printf '{"openapi":"3.1.0"}\n' >api/openapi.json
    commit "openapi change"

    out=$("$script" --list main 2>&1)
    assert_contains "$out" "WARNING: refs/tags/v1.0.0 is missing locally"
    assert_contains "$(plan_line "$out" "oasdiff")" "WILL FAIL: missing refs/tags/v1.0.0"

    : >"$t/calls.log"
    status=0
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when refs/tags/v1.0.0 is missing; got: $out"
    assert_contains "$out" "WARNING: refs/tags/v1.0.0 is missing locally"
    assert_contains "$(plan_line "$out" "oasdiff")" "WILL FAIL: missing refs/tags/v1.0.0"
    assert_contains "$out" "refs/tags/v1.0.0 does not exist locally"
    assert_contains "$out" "FAIL  oasdiff"
    assert_contains "$out" "PASS  ci-go-vet"
    assert_contains "$out" "PASS  ci-contract-scripts"
    assert_contains "$out" "PASS  ci-contract-web"
    assert_contains "$out" "PASS  ci-contract-artifacts"
    assert_contains "$out" "PASS  check-new-tests (--fast --no-build)"

    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "make ci-go-vet"
    assert_contains "$calls" "make ci-contract-scripts"
    assert_contains "$calls" "make ci-contract-web"
    assert_contains "$calls" "make ci-contract-artifacts"
    assert_not_contains "$calls" "make oasdiff"
    assert_contains "$calls" "check-new-tests --fast --no-build main"
}

test_docs_only_diff() {
    new_repo
    printf 'updated docs\n' >>README.md
    printf 'more docs\n' >>docs/guide.md
    commit "docs only"

    local out
    out=$("$script" --list main 2>&1)
    assert_contains "$(plan_line "$out" "vet")" "(skip: no Go changes)"
    assert_contains "$(plan_line "$out" "scripts")" "(skip: no script/CI/verified-doc changes)"
    assert_contains "$(plan_line "$out" "web")" "(skip: no web changes)"
    assert_contains "$(plan_line "$out" "artifacts")" "(skip: no build/artifact contract changes)"
    assert_contains "$(plan_line "$out" "oasdiff")" "(skip: no API/OpenAPI changes)"
    assert_contains "$(plan_line "$out" "go-test")" "(skip: no affected Go packages)"
    assert_contains "$(plan_line "$out" "go-app")" "(skip: ./internal/app not affected)"
    assert_contains "$(plan_line "$out" "mobile")" "(skip: mobile not affected)"
    assert_contains "$(plan_line "$out" "drive")" "(skip: drive not affected)"
    assert_contains "$(plan_line "$out" "e2e")" "(skip: no affected E2E specs)"

    stub_tools
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    assert_contains "$out" "Result: PASS (1 of 1 steps passed)"
    local calls
    calls=$(cat "$t/calls.log")
    assert_eq "$calls" "check-new-tests --fast --no-build main"
}

test_single_surface_fast_skips() {
    new_repo
    stub_tools
    local out calls

    # 1. Web-only branch runs web + artifacts + targeted E2E, skipping vet/scripts/oasdiff/go/mobile/drive.
    printf 'export const guard = false;\n' >web/src/contacts/use-contact-draft-guard.ts
    out=$("$script" --list main 2>&1)
    assert_contains "$(plan_line "$out" "vet")" "(skip: no Go changes)"
    assert_contains "$(plan_line "$out" "scripts")" "(skip: no script/CI/verified-doc changes)"
    assert_contains "$(plan_line "$out" "web")" "make ci-contract-web"
    assert_contains "$(plan_line "$out" "artifacts")" "make ci-contract-artifacts"
    assert_contains "$(plan_line "$out" "oasdiff")" "(skip: no API/OpenAPI changes)"
    assert_contains "$(plan_line "$out" "go-test")" "(skip: no affected Go packages)"
    assert_contains "$(plan_line "$out" "mobile")" "(skip: mobile not affected)"
    assert_contains "$(plan_line "$out" "drive")" "(skip: drive not affected)"
    assert_contains "$(plan_line "$out" "e2e")" "e2e/contacts.e2e.ts"

    : >"$t/calls.log"
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    calls=$(cat "$t/calls.log")
    assert_not_contains "$calls" "make ci-go-vet"
    assert_not_contains "$calls" "make ci-contract-scripts"
    assert_contains "$calls" "make ci-contract-web"
    assert_contains "$calls" "make ci-contract-artifacts"
    assert_not_contains "$calls" "make oasdiff"
    assert_not_contains "$calls" "make build-binary"
    assert_contains "$calls" "npm --prefix web run test:e2e -- "
    assert_contains "$out" "Result: PASS (4 of 4 steps passed)"
    git checkout -q -- web/src/contacts/use-contact-draft-guard.ts

    # 2. Mobile-only branch runs mobile checks (+ mobile-int when node_modules exists),
    #    skipping vet/scripts/web/artifacts/oasdiff/go/drive/e2e and never running make build-binary.
    mkdir -p mobile/src mobile/node_modules
    printf 'export const screen = 1;\n' >mobile/src/app.tsx
    out=$("$script" --list main 2>&1)
    assert_contains "$(plan_line "$out" "vet")" "(skip: no Go changes)"
    assert_contains "$(plan_line "$out" "scripts")" "(skip: no script/CI/verified-doc changes)"
    assert_contains "$(plan_line "$out" "web")" "(skip: no web changes)"
    assert_contains "$(plan_line "$out" "artifacts")" "(skip: no build/artifact contract changes)"
    assert_contains "$(plan_line "$out" "oasdiff")" "(skip: no API/OpenAPI changes)"
    assert_contains "$(plan_line "$out" "mobile")" "make ci-mobile-checks"
    assert_contains "$(plan_line "$out" "mobile-int")" "npm --prefix mobile run test:integration"
    assert_contains "$(plan_line "$out" "drive")" "(skip: drive not affected)"
    assert_contains "$(plan_line "$out" "e2e")" "(skip: no affected E2E specs)"

    : >"$t/calls.log"
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    calls=$(cat "$t/calls.log")
    assert_not_contains "$calls" "make ci-go-vet"
    assert_not_contains "$calls" "make ci-contract-scripts"
    assert_not_contains "$calls" "make ci-contract-web"
    assert_not_contains "$calls" "make ci-contract-artifacts"
    assert_not_contains "$calls" "make build-binary"
    assert_not_contains "$calls" "make oasdiff"
    assert_contains "$calls" "make ci-mobile-checks"
    assert_contains "$calls" "go build -o "
    assert_contains "$calls" "npm --prefix mobile run test:integration"
    assert_not_contains "$out" "ci-contract-artifacts failed"
    assert_not_contains "$out" "ci-contract-checks failed"
    assert_contains "$out" "Result: PASS (3 of 3 steps passed)"
    rm -rf mobile

    # 3. Outpost Drive-only branch runs drive checks only, skipping vet/scripts/web/artifacts/oasdiff/go/mobile/e2e.
    mkdir -p drive/crates/outpost-drive-core/src
    printf 'pub fn ping() {}\n' >drive/crates/outpost-drive-core/src/lib.rs
    out=$("$script" --list main 2>&1)
    assert_contains "$(plan_line "$out" "vet")" "(skip: no Go changes)"
    assert_contains "$(plan_line "$out" "scripts")" "(skip: no script/CI/verified-doc changes)"
    assert_contains "$(plan_line "$out" "web")" "(skip: no web changes)"
    assert_contains "$(plan_line "$out" "artifacts")" "(skip: no build/artifact contract changes)"
    assert_contains "$(plan_line "$out" "oasdiff")" "(skip: no API/OpenAPI changes)"
    assert_contains "$(plan_line "$out" "drive")" "make ci-drive-checks"

    : >"$t/calls.log"
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    calls=$(cat "$t/calls.log")
    assert_eq "$calls" "make ci-drive-checks
check-new-tests --fast --no-build main"
    assert_contains "$out" "Result: PASS (2 of 2 steps passed)"
    rm -rf drive

    # 4. Go-only (non-plumbing) branch runs vet + affected go-test, skipping scripts/web/artifacts/oasdiff/mobile/drive/e2e.
    printf 'package tasks\n\nfunc Value() int { return 2 }\n' >internal/tasks/tasks.go
    out=$("$script" --list main 2>&1)
    assert_contains "$(plan_line "$out" "vet")" "make ci-go-vet"
    assert_contains "$(plan_line "$out" "scripts")" "(skip: no script/CI/verified-doc changes)"
    assert_contains "$(plan_line "$out" "web")" "(skip: no web changes)"
    assert_contains "$(plan_line "$out" "artifacts")" "(skip: no build/artifact contract changes)"
    assert_contains "$(plan_line "$out" "oasdiff")" "(skip: no API/OpenAPI changes)"
    assert_contains "$(plan_line "$out" "go-test")" "./internal/tasks"
    assert_contains "$(plan_line "$out" "e2e")" "(skip: no affected E2E specs)"

    : >"$t/calls.log"
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "make ci-go-vet"
    assert_contains "$calls" "go test -race -gcflags=modernc.org/...=-d=checkptr=0 ./internal/auditaction ./internal/calendar ./internal/tasks"
    assert_not_contains "$calls" "make ci-contract-scripts"
    assert_not_contains "$calls" "make ci-contract-web"
    assert_not_contains "$calls" "make ci-contract-artifacts"
    assert_not_contains "$calls" "make build-binary"
    assert_not_contains "$calls" "make oasdiff"
    assert_contains "$out" "Result: PASS (3 of 3 steps passed)"
    git checkout -q -- internal/tasks/tasks.go
}

test_ancestor_warning() {
    new_repo
    git checkout -q main
    printf 'main moved\n' >>README.md
    commit "main moves ahead"
    git checkout -q branch

    local out
    out=$("$script" --list main 2>&1)
    assert_contains "$out" "WARNING: main is not an ancestor of HEAD"

    # Also verify default origin/main ref warning when origin/main exists.
    git update-ref refs/remotes/origin/main main
    out=$("$script" --list 2>&1)
    assert_contains "$out" "WARNING: origin/main is not an ancestor of HEAD"

    # Merging main clears both warnings.
    git merge -q --no-edit main
    out=$("$script" --list main 2>&1)
    assert_not_contains "$out" "is not an ancestor of HEAD"
    out=$("$script" --list 2>&1)
    assert_not_contains "$out" "is not an ancestor of HEAD"
}

test_execution_reuses_binary_and_runs_all_steps_on_failure() {
    new_repo
    printf 'package calendar\n\nimport "example.test/outpost/internal/tasks"\n\nfunc Value() int { return tasks.Value() + 3 }\n' >internal/calendar/calendar.go
    printf 'export const guard = false;\n' >web/src/contacts/use-contact-draft-guard.ts
    commit "go and frontend change"

    stub_tools
    local out calls
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    assert_contains "$out" "Result: PASS (7 of 7 steps passed)"
    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "make ci-go-vet"
    assert_not_contains "$calls" "make ci-contract-scripts"
    assert_contains "$calls" "make ci-contract-web"
    assert_contains "$calls" "make ci-contract-artifacts"
    assert_not_contains "$calls" "make oasdiff"
    assert_not_contains "$calls" "make build-binary"
    assert_contains "$calls" "go test -race -gcflags=modernc.org/...=-d=checkptr=0 ./internal/auditaction ./internal/calendar ./internal/mail"
    assert_contains "$calls" "go test -race -gcflags=modernc.org/...=-d=checkptr=0 -run ^(TestOpenAPIWorkspaceIDIsolation|TestAdminContentPrivacy|TestOpenAPIAdminAccess)$ ./internal/app"
    assert_contains "$calls" "npm --prefix web run test:e2e -- "
    assert_contains "$calls" "e2e/drafts.e2e.ts"
    assert_contains "$calls" "e2e/contacts.e2e.ts"
    # check-new-tests runs last with --fast --no-build.
    assert_eq "$(tail -n 1 "$t/calls.log")" "check-new-tests --fast --no-build main"

    # Failure path: ci-go-vet and E2E both fail, yet EVERY step runs and is summarized.
    : >"$t/calls.log"
    local status=0
    out=$(FAIL_MAKE_TARGETS=ci-go-vet FAIL_NPM=1 PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when steps fail; got: $out"
    assert_contains "$out" "FAIL  ci-go-vet"
    assert_contains "$out" "PASS  ci-contract-web"
    assert_contains "$out" "PASS  ci-contract-artifacts"
    assert_contains "$out" "PASS  go-test  (3 package(s))"
    assert_contains "$out" "PASS  go-app  (OpenAPI/admin contract tests)"
    assert_contains "$out" "FAIL  e2e  (10 spec(s))"
    assert_contains "$out" "PASS  check-new-tests (--fast --no-build)"
    assert_contains "$out" "Result: FAIL (2 of 7 steps failed)"
    assert_eq "$(tail -n 1 "$t/calls.log")" "check-new-tests --fast --no-build main"

    # When ci-contract-artifacts fails, fallback make build-binary runs once before E2E
    # and explicitly reports that ci-contract-artifacts failed.
    : >"$t/calls.log"
    status=0
    out=$(FAIL_MAKE_TARGETS=ci-contract-artifacts PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when ci-contract-artifacts fails; got: $out"
    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "make build-binary"
    assert_contains "$calls" "npm --prefix web run test:e2e -- "
    assert_contains "$out" "ci-contract-artifacts failed; building binary for E2E"
    assert_contains "$out" "FAIL  ci-contract-artifacts"
    assert_contains "$out" "PASS  e2e  (10 spec(s))"
    assert_contains "$out" "Result: FAIL (1 of 7 steps failed)"

    # If both ci-contract-artifacts and fallback build-binary fail while an E2E file
    # changed, neither E2E nor check-new-tests runs against a missing/stale binary.
    printf "test('more', () => {});\n" >>web/e2e/contacts.e2e.ts
    : >"$t/calls.log"
    status=0
    out=$(FAIL_MAKE_TARGETS="ci-contract-artifacts build-binary" PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when fallback build-binary fails; got: $out"
    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "make ci-contract-scripts"
    assert_contains "$calls" "make build-binary"
    assert_not_contains "$calls" "npm --prefix web run test:e2e"
    assert_not_contains "$calls" "check-new-tests"
    assert_contains "$out" "FAIL  e2e  (10 spec(s); make build-binary failed)"
    assert_contains "$out" "FAIL  check-new-tests (--fast --no-build; make build-binary failed)"
    assert_contains "$out" "Result: FAIL (3 of 8 steps failed)"
}

test_usage_unknown_ref_and_subdirectory() {
    new_repo
    local out status

    status=0
    out=$("$script" --help 2>&1) || status=$?
    assert_eq "$status" "0"
    assert_contains "$out" "Usage: scripts/pre-pr [--list] [<base-ref>]"

    for bad in "--bogus" "--list main extra" "main extra"; do
        status=0
        # shellcheck disable=SC2086 # intentional word splitting of test argv cases
        out=$("$script" $bad 2>&1) || status=$?
        assert_eq "$status" "2"
        assert_contains "$out" "Usage: scripts/pre-pr [--list] [<base-ref>]"
    done

    status=0
    out=$("$script" --list no-such-ref 2>&1) || status=$?
    assert_eq "$status" "1"
    assert_contains "$out" "unknown ref: no-such-ref"

    # Running from a subdirectory still resolves repo root cleanly.
    printf 'package tasks\n\nfunc Value() int { return 9 }\n' >internal/tasks/tasks.go
    out=$(
        cd internal/tasks
        "$script" --list main 2>&1
    )
    assert_contains "$(plan_line "$out" "go-test")" "./internal/tasks"
    assert_contains "$(plan_line "$out" "go-test")" "./internal/calendar"
}

test_packages_and_mobile_mappings() {
    new_repo
    local out e2e_line mobile_line calls

    # Shared packages/* fail closed to full coverage (matching scripts/ci-plan).
    mkdir -p packages/api-client/src packages/design-tokens/src mobile/src
    printf 'export const x = 1;\n' >packages/api-client/src/client.ts
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    mobile_line=$(plan_line "$out" "mobile")
    assert_contains "$e2e_line" "npm --prefix web run test:e2e (all specs)"
    assert_contains "$mobile_line" "make ci-mobile-checks"
    assert_contains "$(plan_line "$out" "go-test")" "./internal/backup"
    assert_contains "$(plan_line "$out" "go-app")" "./internal/app"
    assert_contains "$(plan_line "$out" "drive")" "make ci-drive-checks"
    assert_not_contains "$out" "WARNING:"

    stub_tools
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "make ci-mobile-checks"
    assert_contains "$out" "PASS  ci-mobile-checks"

    # When mobile/package.json exists without mobile/node_modules, fail with an actionable hint.
    printf '{"name":"outpost-mobile"}\n' >mobile/package.json
    : >"$t/calls.log"
    local status=0
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when mobile/node_modules is missing; got: $out"
    assert_contains "$out" "npm --prefix mobile ci"
    assert_contains "$out" "FAIL  ci-mobile-checks"
    assert_not_contains "$(cat "$t/calls.log")" "make ci-mobile-checks"
    rm -f mobile/package.json
    rm -f packages/api-client/src/client.ts

    # Every packages/* path (including design-tokens, api-client, notes-editor-core,
    # swipe-math, tasks-quick-add, and future packages) fails closed to full coverage.
    local pkg_file
    for pkg_file in \
        "packages/api-client/package.json" \
        "packages/design-tokens/src/index.ts" \
        "packages/notes-editor-core/src/index.ts" \
        "packages/swipe-math/src/index.ts" \
        "packages/tasks-quick-add/src/index.ts" \
        "packages/future-pkg/src/index.ts"; do
        mkdir -p "$(dirname -- "$pkg_file")"
        printf 'export const p = 1;\n' >"$pkg_file"
        out=$("$script" --list main 2>&1)
        assert_contains "$(plan_line "$out" "go-test")" "./internal/backup"
        assert_contains "$(plan_line "$out" "go-app")" "./internal/app"
        assert_contains "$(plan_line "$out" "e2e")" "npm --prefix web run test:e2e (all specs)"
        assert_contains "$(plan_line "$out" "mobile")" "make ci-mobile-checks"
        assert_contains "$(plan_line "$out" "drive")" "make ci-drive-checks"
        rm -rf packages
    done

    # mobile/* source edits select mobile checks without web E2E specs.
    mkdir -p mobile/src
    printf 'export const screen = 1;\n' >mobile/src/app.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    mobile_line=$(plan_line "$out" "mobile")
    assert_contains "$e2e_line" "(skip: no affected E2E specs)"
    assert_contains "$mobile_line" "make ci-mobile-checks"
    assert_not_contains "$out" "WARNING:"
    rm -f mobile/src/app.tsx
}

test_unmapped_and_shared_plumbing_fail_closed() {
    new_repo
    local out go_line app_line e2e_line mobile_line drive_line

    # 1. Brand-new unmapped top-level file -> fail closed to full coverage + warning.
    mkdir -p foo
    printf 'hello\n' >foo/bar.txt
    out=$("$script" --list main 2>&1)
    go_line=$(plan_line "$out" "go-test")
    app_line=$(plan_line "$out" "go-app")
    e2e_line=$(plan_line "$out" "e2e")
    mobile_line=$(plan_line "$out" "mobile")
    drive_line=$(plan_line "$out" "drive")
    assert_contains "$out" "WARNING: unmapped path 'foo/bar.txt'"
    assert_contains "$go_line" "./internal/tasks"
    assert_contains "$go_line" "./internal/backup"
    assert_contains "$app_line" "./internal/app"
    assert_contains "$e2e_line" "npm --prefix web run test:e2e (all specs)"
    assert_contains "$mobile_line" "make ci-mobile-checks"
    assert_contains "$drive_line" "make ci-drive-checks"
    rm -rf foo

    # 2. Workflow, Makefile, .node-version, api/openapi.json, dependency manifests
    #    (go.sum, web/package*.json, mobile/package*.json, drive/**/Cargo.{toml,lock}),
    #    and unmapped dirs -> fail closed to full coverage (including mobile Swift packages).
    mkdir -p mobile/modules/outpost-push/ios
    printf '// swift-tools-version: 5.9\nplatforms: [.macOS(.v13), .iOS(.v16)]\n' >mobile/modules/outpost-push/ios/Package.swift
    git checkout -q main
    git add mobile/modules/outpost-push/ios/Package.swift
    git commit -q -m "add macos-testable swift package"
    git checkout -q branch
    git merge -q --no-edit main
    stub_tools

    local full_path
    for full_path in \
        ".github/workflows/ci.yml" \
        "Makefile" \
        ".node-version" \
        "api/openapi.json" \
        "go.sum" \
        "web/package.json" \
        "web/package-lock.json" \
        "mobile/package.json" \
        "mobile/package-lock.json" \
        "drive/Cargo.toml" \
        "drive/Cargo.lock" \
        "drive/crates/core/Cargo.toml" \
        "drive/crates/core/Cargo.lock" \
        "web/src/newfeature/x.ts"; do
        mkdir -p "$(dirname -- "$full_path")"
        printf 'change %s\n' "$full_path" >>"$full_path"
        out=$(STUB_UNAME_S=Darwin PATH="$t/bin:$PATH" "$script" --list main 2>&1)
        assert_contains "$(plan_line "$out" "vet")" "make ci-go-vet"
        assert_contains "$(plan_line "$out" "scripts")" "make ci-contract-scripts"
        assert_contains "$(plan_line "$out" "web")" "make ci-contract-web"
        assert_contains "$(plan_line "$out" "artifacts")" "make ci-contract-artifacts"
        assert_contains "$(plan_line "$out" "oasdiff")" "make oasdiff BASE=main"
        assert_contains "$(plan_line "$out" "go-test")" "./internal/backup"
        assert_contains "$(plan_line "$out" "go-app")" "./internal/app"
        assert_contains "$(plan_line "$out" "e2e")" "npm --prefix web run test:e2e (all specs)"
        assert_contains "$(plan_line "$out" "mobile")" "make ci-mobile-checks"
        assert_contains "$(plan_line "$out" "mob-swift")" "mobile/modules/outpost-push/ios"
        assert_contains "$(plan_line "$out" "drive")" "make ci-drive-checks"
        git reset -q --hard main
        git clean -fdq
    done

    # 3. Non-.go files inside known internal/* or cmd/* packages (e.g. embedded assets,
    #    licenses, templates) expand fail-closed to full coverage instead of staying skipped.
    local non_go_file
    for non_go_file in \
        "internal/mail/embed.html" \
        "internal/drive/LICENSE.txt" \
        "internal/tasks/template.tmpl" \
        "cmd/outpost-dev/config.json"; do
        mkdir -p "$(dirname -- "$non_go_file")"
        printf 'asset %s\n' "$non_go_file" >"$non_go_file"
        out=$(STUB_UNAME_S=Darwin PATH="$t/bin:$PATH" "$script" --list main 2>&1)
        assert_contains "$out" "WARNING: unmapped path '$non_go_file'"
        assert_contains "$(plan_line "$out" "go-test")" "./internal/backup"
        assert_contains "$(plan_line "$out" "go-app")" "./internal/app"
        assert_contains "$(plan_line "$out" "e2e")" "npm --prefix web run test:e2e (all specs)"
        assert_contains "$(plan_line "$out" "mobile")" "make ci-mobile-checks"
        assert_contains "$(plan_line "$out" "mob-swift")" "mobile/modules/outpost-push/ios"
        assert_contains "$(plan_line "$out" "drive")" "make ci-drive-checks"
        git clean -fdq
    done

    # 4. Shared Go plumbing (auth, httpapi, sync, syncconn, crypto, config) and
    #    unmapped Go packages (internal/brandnew) fail closed to full Go + full E2E.
    local plumbing_file
    for plumbing_file in \
        "internal/auth/auth.go" \
        "internal/httpapi/api.go" \
        "internal/sync/sync.go" \
        "internal/syncconn/conn.go" \
        "internal/crypto/keys.go" \
        "internal/config/config.go" \
        "internal/brandnew/x.go"; do
        mkdir -p "$(dirname -- "$plumbing_file")"
        printf 'package x\n' >"$plumbing_file"
        out=$("$script" --list main 2>&1)
        assert_contains "$(plan_line "$out" "go-test")" "./internal/backup"
        assert_contains "$(plan_line "$out" "go-app")" "./internal/app"
        assert_contains "$(plan_line "$out" "e2e")" "npm --prefix web run test:e2e (all specs)"
        assert_contains "$(plan_line "$out" "drive")" "make ci-drive-checks"
        git clean -fdq
    done

    # 5. Direct edit to a known web/e2e/*.e2e.ts spec selects that spec without warning or full expansion.
    printf '// tweak\n' >>web/e2e/contacts.e2e.ts
    out=$("$script" --list main 2>&1)
    assert_not_contains "$out" "WARNING:"
    assert_contains "$(plan_line "$out" "e2e")" "e2e/contacts.e2e.ts"
    assert_not_contains "$(plan_line "$out" "e2e")" "(all specs)"
    assert_contains "$(plan_line "$out" "go-test")" "(skip: no affected Go packages)"
    git checkout -q -- web/e2e/contacts.e2e.ts
}

test_mobile_integration_selection_and_binary_reuse() {
    new_repo
    mkdir -p mobile/src mobile/node_modules packages/api-client/src internal/auth internal/sync internal/httpapi
    printf 'package auth\n\nfunc Ok() bool { return true }\n' >internal/auth/auth.go
    printf 'package sync\n\nfunc Ok() bool { return true }\n' >internal/sync/sync.go
    printf 'package httpapi\n\nfunc Ok() bool { return true }\n' >internal/httpapi/api.go
    commit "add auth sync httpapi packages"
    git checkout -q main
    git merge -q --no-edit branch
    git checkout -q branch

    local out mobile_line int_line calls status

    # 1. Unrelated Go package does NOT select mobile integration.
    printf 'package tasks\n\nfunc Value() int { return 99 }\n' >internal/tasks/tasks.go
    out=$("$script" --list main 2>&1)
    int_line=$(plan_line "$out" "mobile-int")
    assert_contains "$int_line" "(skip: mobile integration not affected)"
    git checkout -q -- internal/tasks/tasks.go

    # 2. Server auth/sync/httpapi changes select [mobile-int] when mobile/node_modules exists,
    #    without triggering [mobile] (ci-mobile-checks).
    local pkg_file
    for pkg_file in internal/auth/auth.go internal/sync/sync.go internal/httpapi/api.go; do
        printf '\n// mobile integration trigger\n' >>"$pkg_file"
        out=$("$script" --list main 2>&1)
        mobile_line=$(plan_line "$out" "mobile")
        int_line=$(plan_line "$out" "mobile-int")
        assert_contains "$mobile_line" "(skip: mobile not affected)"
        assert_contains "$int_line" "npm --prefix mobile run test:integration"
        git checkout -q -- "$pkg_file"
    done

    # 3. Missing mobile/node_modules skips [mobile-int] cleanly when only server auth changed.
    rmdir mobile/node_modules
    printf '\n// mobile integration trigger\n' >>internal/auth/auth.go
    out=$("$script" --list main 2>&1)
    int_line=$(plan_line "$out" "mobile-int")
    assert_contains "$int_line" "(skip: mobile/node_modules not installed)"
    stub_tools
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    assert_not_contains "$(cat "$t/calls.log")" "test:integration"
    assert_contains "$out" "Result: PASS"
    git checkout -q -- internal/auth/auth.go
    mkdir -p mobile/node_modules

    # 4a. Shared-plumbing change where ci-contract-artifacts passes + executable ./outpost
    #     reuses ./outpost via OUTPOST_BIN without running go build.
    printf '\n// mobile integration reuse\n' >>internal/auth/auth.go
    printf '#!/usr/bin/env bash\nexit 0\n' >outpost
    chmod +x outpost
    stub_tools
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "make ci-contract-artifacts"
    assert_contains "$calls" "OUTPOST_BIN=$t/outpost npm --prefix mobile run test:integration"
    assert_not_contains "$calls" "go build -o "
    assert_contains "$out" "PASS  mobile-integration"

    # 4b. When ci-contract-artifacts fails (and fallback build-binary also fails),
    #     pre-pr explicitly reports ci-contract-artifacts failed and builds ./cmd/outpost
    #     instead of trusting a stale ./outpost.
    : >"$t/calls.log"
    status=0
    out=$(FAIL_MAKE_TARGETS="ci-contract-artifacts build-binary" PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when ci-contract-artifacts fails; got: $out"
    calls=$(cat "$t/calls.log")
    assert_contains "$out" "ci-contract-artifacts failed; building Outpost binary once for mobile integration tests"
    assert_contains "$calls" "go build -o "
    assert_contains "$calls" " ./cmd/outpost"
    assert_not_contains "$calls" "OUTPOST_BIN=$t/outpost"
    assert_contains "$out" "PASS  mobile-integration"
    git checkout -q -- internal/auth/auth.go

    # 5. Mobile-only change skips ci-contract-artifacts cleanly (never reporting failure,
    #    never invoking make build-binary, and never trusting a stale ./outpost), building
    #    only ./cmd/outpost once via go build for mobile integration tests.
    printf 'export const screen = 1;\n' >mobile/src/app.tsx
    : >"$t/calls.log"
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "make ci-mobile-checks"
    assert_not_contains "$calls" "make ci-contract-artifacts"
    assert_not_contains "$calls" "make build-binary"
    assert_contains "$calls" "go build -o "
    assert_contains "$calls" " ./cmd/outpost"
    assert_not_contains "$calls" "OUTPOST_BIN=$t/outpost"
    assert_contains "$calls" "npm --prefix mobile run test:integration"
    assert_not_contains "$out" "ci-contract-artifacts failed"
    assert_contains "$out" "PASS  mobile-integration"
    rm -f outpost

    # 6. Failure in mobile integration is reported without aborting remaining steps.
    : >"$t/calls.log"
    status=0
    out=$(FAIL_MOBILE_INT=1 PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when mobile integration fails; got: $out"
    assert_contains "$out" "FAIL  mobile-integration"
    assert_contains "$(cat "$t/calls.log")" "check-new-tests --fast --no-build main"

    # 7. packages/api-client/* also triggers [mobile-int] when mobile/node_modules exists.
    rm -f mobile/src/app.tsx
    printf 'export const client = 1;\n' >packages/api-client/src/client.ts
    out=$("$script" --list main 2>&1)
    int_line=$(plan_line "$out" "mobile-int")
    assert_contains "$int_line" "npm --prefix mobile run test:integration"
}

test_drive_selection_and_execution() {
    new_repo
    local out drive_line calls status

    # Unrelated change skips [drive].
    printf 'docs tweak\n' >>README.md
    out=$("$script" --list main 2>&1)
    drive_line=$(plan_line "$out" "drive")
    assert_contains "$drive_line" "(skip: drive not affected)"
    git checkout -q -- README.md

    # Changing a file under drive/ selects [drive] -> make ci-drive-checks without web E2E or Go.
    mkdir -p drive/crates/outpost-drive-core/src
    printf 'pub fn ping() {}\n' >drive/crates/outpost-drive-core/src/lib.rs
    out=$("$script" --list main 2>&1)
    drive_line=$(plan_line "$out" "drive")
    assert_contains "$drive_line" "make ci-drive-checks"
    assert_contains "$(plan_line "$out" "go-test")" "(skip: no affected Go packages)"
    assert_contains "$(plan_line "$out" "e2e")" "(skip: no affected E2E specs)"

    stub_tools
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "make ci-drive-checks"
    assert_contains "$out" "PASS  ci-drive-checks"
    assert_contains "$out" "Result: PASS (2 of 2 steps passed)"

    # Failure in ci-drive-checks is reported without aborting remaining steps.
    : >"$t/calls.log"
    status=0
    out=$(FAIL_MAKE_TARGETS=ci-drive-checks PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when ci-drive-checks fails; got: $out"
    assert_contains "$out" "FAIL  ci-drive-checks"
    assert_contains "$(cat "$t/calls.log")" "check-new-tests --fast --no-build main"
}

test_mobile_swift_selection_and_execution() {
    new_repo
    git checkout -q main
    mkdir -p \
        mobile/modules/outpost-auth-store/ios/Core \
        mobile/modules/outpost-file-provider/ios/Core \
        mobile/modules/outpost-push/ios/Core \
        mobile/modules/mail-html-webview/ios/Core
    printf '// swift-tools-version: 5.9\nplatforms: [.macOS(.v13), .iOS(.v16)]\n' >mobile/modules/outpost-auth-store/ios/Package.swift
    printf '// swift-tools-version: 5.9\nplatforms: [.macOS(.v13), .iOS(.v16)]\n' >mobile/modules/outpost-file-provider/ios/Package.swift
    printf '// swift-tools-version: 5.9\nplatforms: [.macOS(.v13), .iOS(.v16)]\n' >mobile/modules/outpost-push/ios/Package.swift
    printf '// swift-tools-version: 5.9\nplatforms: [.iOS(.v16)]\n' >mobile/modules/mail-html-webview/ios/Package.swift
    printf '{"name":"mobile"}\n' >mobile/package.json
    commit "add mobile swift packages"
    git checkout -q -B branch main

    local out swift_line calls status

    # Unrelated change skips [mob-swift].
    printf 'docs tweak\n' >>README.md
    out=$("$script" --list main 2>&1)
    swift_line=$(plan_line "$out" "mob-swift")
    assert_contains "$swift_line" "(skip: no affected iOS Swift packages)"
    git checkout -q -- README.md

    stub_tools

    # iOS-only Swift package (no .macOS platform) is skipped cleanly.
    printf 'import UIKit\n' >mobile/modules/mail-html-webview/ios/Core/Web.swift
    out=$(STUB_UNAME_S=Darwin PATH="$t/bin:$PATH" "$script" --list main 2>&1)
    swift_line=$(plan_line "$out" "mob-swift")
    assert_contains "$swift_line" "(skip: no affected iOS Swift packages)"
    rm -f mobile/modules/mail-html-webview/ios/Core/Web.swift

    # Leaf module edit selects only that Swift package on Darwin.
    printf 'let x = 1\n' >mobile/modules/outpost-file-provider/ios/Core/Foo.swift
    out=$(STUB_UNAME_S=Darwin PATH="$t/bin:$PATH" "$script" --list main 2>&1)
    swift_line=$(plan_line "$out" "mob-swift")
    assert_contains "$swift_line" "mobile/modules/outpost-file-provider/ios"
    assert_not_contains "$swift_line" "mobile/modules/outpost-push/ios"

    # Non-Darwin skips cleanly in plan.
    out=$(STUB_UNAME_S=Linux PATH="$t/bin:$PATH" "$script" --list main 2>&1)
    swift_line=$(plan_line "$out" "mob-swift")
    assert_contains "$swift_line" "(skip: Swift native tests require macOS with swift)"

    # Shared Swift core change fans out to all macOS-testable packages (excluding iOS-only).
    printf 'let y = 2\n' >mobile/modules/outpost-auth-store/ios/Core/Bar.swift
    out=$(STUB_UNAME_S=Darwin PATH="$t/bin:$PATH" "$script" --list main 2>&1)
    swift_line=$(plan_line "$out" "mob-swift")
    assert_contains "$swift_line" "mobile/modules/outpost-auth-store/ios"
    assert_contains "$swift_line" "mobile/modules/outpost-file-provider/ios"
    assert_contains "$swift_line" "mobile/modules/outpost-push/ios"
    assert_not_contains "$swift_line" "mobile/modules/mail-html-webview/ios"

    # Execution runs swift test for every selected package and records PASS.
    mkdir -p mobile/node_modules
    out=$(STUB_UNAME_S=Darwin PATH="$t/bin:$PATH" "$script" main 2>&1)
    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "swift test --package-path mobile/modules/outpost-auth-store/ios"
    assert_contains "$calls" "swift test --package-path mobile/modules/outpost-file-provider/ios"
    assert_contains "$calls" "swift test --package-path mobile/modules/outpost-push/ios"
    assert_contains "$out" "PASS  mobile-swift  (3 package(s))"

    # Failure in one Swift package fails mobile-swift without skipping remaining packages.
    : >"$t/calls.log"
    status=0
    out=$(STUB_UNAME_S=Darwin FAIL_SWIFT_PKG=outpost-file-provider PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when swift test fails; got: $out"
    assert_contains "$out" "FAIL  mobile-swift  (1 of 3 package(s) failed)"
    assert_contains "$(cat "$t/calls.log")" "swift test --package-path mobile/modules/outpost-push/ios"
}

test_targeted_e2e_repeat_and_override() {
    new_repo
    local out e2e_line calls

    # Small targeted E2E selection (<=12 specs) defaults to --repeat-each=2 --retries=0.
    printf '// change\n' >>web/src/shares/shares.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "--repeat-each=2 --retries=0"

    # Explicit PRE_PR_E2E_REPEAT=1 disables repeat for fast local loops.
    out=$(PRE_PR_E2E_REPEAT=1 "$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_not_contains "$e2e_line" "--repeat-each="

    stub_tools
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "npm --prefix web run test:e2e -- --repeat-each=2 --retries=0"
    assert_contains "$out" "PASS  e2e"
}

test_spec_1530_cd_and_updates_mappings() {
    new_repo
    git checkout -q main
    mkdir -p \
        internal/updates/testdata \
        cmd/outpost-updates \
        mobile/certs \
        mobile/modules/outpost-build-provenance/ios/Core \
        mobile/scripts \
        scripts \
        .github/workflows
    printf 'package updates\n\nfunc Serve() int { return 1 }\n' >internal/updates/server.go
    printf '{"schemaVersion":1}\n' >internal/updates/testdata/expo_sdk58_golden.json
    cat >cmd/outpost-updates/main.go <<'EOF'
package main

import _ "example.test/outpost/internal/updates"

func main() {}
EOF
    printf 'FROM scratch\n' >Dockerfile.updates
    printf 'paths:\n' >.github/actionlint.yaml
    printf 'name: Updates Release\n' >.github/workflows/updates-release.yml
    printf 'name: Mobile Dogfood\n' >.github/workflows/mobile-dogfood.yml
    printf 'module.exports = {};\n' >mobile/fingerprint.config.js
    printf '{"schemaVersion":1,"nativeCompatVersion":1}\n' >mobile/native-compat.json
    printf -- '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n' >mobile/certs/test-certificate.pem
    printf '// swift-tools-version: 5.9\nplatforms: [.macOS(.v13), .iOS(.v16)]\n' >mobile/modules/outpost-build-provenance/ios/Package.swift
    printf 'let prov = 1\n' >mobile/modules/outpost-build-provenance/ios/Core/Provenance.swift
    printf 'export const ok = 1;\n' >mobile/scripts/ota-signer.mjs
    printf 'export const ok = 1;\n' >mobile/scripts/updates-client.mjs
    printf 'export const ok = 1;\n' >mobile/scripts/compute-fingerprint.mjs
    printf '#!/usr/bin/env bash\necho ok\n' >scripts/plan-vps-edge
    printf '#!/usr/bin/env bash\necho ok\n' >scripts/plan-vps-edge.test.sh
    printf '#!/usr/bin/env bash\necho ok\n' >scripts/updates-release.test.sh
    printf '#!/usr/bin/env bash\necho ok\n' >scripts/mobile-cd-workflows.test.sh
    printf '#!/usr/bin/env bash\necho ok\n' >scripts/test-docker-prebuilt.sh
    commit "seed spec 1530 paths"
    git checkout -q -B branch main
    stub_tools

    local out go_line e2e_line mobile_line swift_line p

    # 1. Updates server Go packages stay scoped without unmapped-path warnings.
    printf '\n// update\n' >>internal/updates/server.go
    out=$("$script" --list main 2>&1)
    assert_not_contains "$out" "WARNING: unmapped path"
    go_line=$(plan_line "$out" "go-test")
    assert_contains "$go_line" "./internal/updates"
    assert_contains "$go_line" "./cmd/outpost-updates"
    assert_contains "$go_line" "./internal/auditaction"
    assert_not_contains "$go_line" "./internal/backup"
    assert_contains "$(plan_line "$out" "e2e")" "(skip: no affected E2E specs)"
    git checkout -q -- internal/updates/server.go

    printf '\n// main update\n' >>cmd/outpost-updates/main.go
    out=$("$script" --list main 2>&1)
    assert_not_contains "$out" "WARNING: unmapped path"
    go_line=$(plan_line "$out" "go-test")
    assert_contains "$go_line" "./cmd/outpost-updates"
    assert_contains "$go_line" "./internal/auditaction"
    assert_not_contains "$go_line" "./internal/backup"
    git checkout -q -- cmd/outpost-updates/main.go

    # 2. Dockerfile.updates and new .github/* files fail closed to full coverage.
    for p in \
        "Dockerfile.updates" \
        ".github/actionlint.yaml" \
        ".github/workflows/updates-release.yml" \
        ".github/workflows/mobile-dogfood.yml"; do
        printf '# edit\n' >>"$p"
        out=$(STUB_UNAME_S=Darwin PATH="$t/bin:$PATH" "$script" --list main 2>&1)
        assert_not_contains "$out" "WARNING: unmapped path"
        assert_contains "$(plan_line "$out" "go-test")" "./internal/backup"
        assert_contains "$(plan_line "$out" "e2e")" "npm --prefix web run test:e2e (all specs)"
        assert_contains "$(plan_line "$out" "mobile")" "make ci-mobile-checks"
        assert_contains "$(plan_line "$out" "mob-swift")" "mobile/modules/outpost-build-provenance/ios"
        git checkout -q -- "$p"
    done

    # 3. Standalone CD scripts stay mapped without unmapped-path warnings or full expansion.
    for p in \
        "scripts/plan-vps-edge" \
        "scripts/plan-vps-edge.test.sh" \
        "scripts/updates-release.test.sh" \
        "scripts/mobile-cd-workflows.test.sh" \
        "scripts/test-docker-prebuilt.sh"; do
        printf '# edit\n' >>"$p"
        out=$("$script" --list main 2>&1)
        assert_not_contains "$out" "WARNING: unmapped path"
        assert_contains "$(plan_line "$out" "go-test")" "(skip: no affected Go packages)"
        assert_contains "$(plan_line "$out" "e2e")" "(skip: no affected E2E specs)"
        git checkout -q -- "$p"
    done

    # 4. outpost-build-provenance Swift edit selects mobile checks + Swift package test.
    printf '// swift edit\n' >>mobile/modules/outpost-build-provenance/ios/Core/Provenance.swift
    out=$(STUB_UNAME_S=Darwin PATH="$t/bin:$PATH" "$script" --list main 2>&1)
    mobile_line=$(plan_line "$out" "mobile")
    swift_line=$(plan_line "$out" "mob-swift")
    assert_not_contains "$out" "WARNING: unmapped path"
    assert_contains "$mobile_line" "make ci-mobile-checks"
    assert_contains "$swift_line" "mobile/modules/outpost-build-provenance/ios"
    git checkout -q -- mobile/modules/outpost-build-provenance/ios/Core/Provenance.swift

    # 5. Cert / marker / fingerprint config edits select mobile checks without warnings.
    for p in \
        "mobile/fingerprint.config.js" \
        "mobile/native-compat.json" \
        "mobile/certs/test-certificate.pem" \
        "mobile/scripts/compute-fingerprint.mjs"; do
        printf '\n' >>"$p"
        out=$("$script" --list main 2>&1)
        assert_not_contains "$out" "WARNING: unmapped path"
        assert_contains "$(plan_line "$out" "mobile")" "make ci-mobile-checks"
        git checkout -q -- "$p"
    done

    # 6. Node OTA signer & updates client trigger Go ./internal/updates interop test too!
    for p in \
        "mobile/scripts/ota-signer.mjs" \
        "mobile/scripts/updates-client.mjs"; do
        printf '// edit\n' >>"$p"
        out=$("$script" --list main 2>&1)
        assert_not_contains "$out" "WARNING: unmapped path"
        assert_contains "$(plan_line "$out" "mobile")" "make ci-mobile-checks"
        assert_contains "$(plan_line "$out" "go-test")" "./internal/updates"
        assert_not_contains "$(plan_line "$out" "go-test")" "./internal/backup"
        git checkout -q -- "$p"
    done

    # 7. CODING_STANDARDS.md is docs-only; check-repo-contracts* and check-go-test-hygiene.go map strictly to scripts.
    printf '# Coding Standards\n' >CODING_STANDARDS.md
    git add CODING_STANDARDS.md
    git commit -q -m "seed CODING_STANDARDS.md"
    git branch -f main HEAD
    printf '\n<!-- edit -->\n' >>CODING_STANDARDS.md
    out=$("$script" --list main 2>&1)
    assert_not_contains "$out" "WARNING: unmapped path"
    assert_contains "$(plan_line "$out" "vet")" "(skip:"
    assert_contains "$(plan_line "$out" "scripts")" "(skip:"
    assert_contains "$(plan_line "$out" "e2e")" "(skip:"
    git checkout -q -- CODING_STANDARDS.md

    for p in \
        "scripts/check-repo-contracts" \
        "scripts/check-repo-contracts.test.sh" \
        "scripts/check-go-test-hygiene.go"; do
        printf '# edit\n' >"$p"
        out=$("$script" --list main 2>&1)
        assert_not_contains "$out" "WARNING: unmapped path"
        assert_contains "$(plan_line "$out" "scripts")" "make ci-contract-scripts"
        assert_contains "$(plan_line "$out" "go-test")" "(skip:"
        rm -f "$p"
    done
}

test_verified_docs_and_dynamic_scripts_coverage() {
    new_repo
    mkdir -p internal/config
    printf 'package config\n\nfunc Docs() string { return "" }\n' >internal/config/config.go
    commit "add config package"
    git checkout -q main
    git merge -q --no-edit branch
    git checkout -q branch

    local out

    # 1. docs/configuration.md -> vet + artifacts (check-config-docs) + ./internal/config go-test; skips unrelated checks.
    printf '# Config\n' >docs/configuration.md
    out=$("$script" --list main 2>&1)
    assert_contains "$(plan_line "$out" "vet")" "make ci-go-vet"
    assert_contains "$(plan_line "$out" "scripts")" "(skip: no script/CI/verified-doc changes)"
    assert_contains "$(plan_line "$out" "web")" "(skip: no web changes)"
    assert_contains "$(plan_line "$out" "artifacts")" "make ci-contract-artifacts"
    assert_contains "$(plan_line "$out" "oasdiff")" "(skip: no API/OpenAPI changes)"
    assert_contains "$(plan_line "$out" "go-test")" "./internal/config"
    assert_contains "$(plan_line "$out" "drive")" "(skip: drive not affected)"
    assert_contains "$(plan_line "$out" "e2e")" "(skip: no affected E2E specs)"
    assert_not_contains "$out" "WARNING:"
    rm -f docs/configuration.md

    # 2. docs/outpost-drive-install.md and drive/linux/omarchy-plugin/README.md -> drive checks only.
    local drive_doc
    for drive_doc in docs/outpost-drive-install.md drive/linux/omarchy-plugin/README.md; do
        mkdir -p "$(dirname -- "$drive_doc")"
        printf '# Drive doc\n' >"$drive_doc"
        out=$("$script" --list main 2>&1)
        assert_contains "$(plan_line "$out" "vet")" "(skip: no Go changes)"
        assert_contains "$(plan_line "$out" "scripts")" "(skip: no script/CI/verified-doc changes)"
        assert_contains "$(plan_line "$out" "web")" "(skip: no web changes)"
        assert_contains "$(plan_line "$out" "artifacts")" "(skip: no build/artifact contract changes)"
        assert_contains "$(plan_line "$out" "oasdiff")" "(skip: no API/OpenAPI changes)"
        assert_contains "$(plan_line "$out" "drive")" "make ci-drive-checks"
        assert_contains "$(plan_line "$out" "e2e")" "(skip: no affected E2E specs)"
        assert_not_contains "$out" "WARNING:"
        git clean -fdq
    done

    # 2b. drive/ci/Dockerfile -> drive checks + ci-contract-scripts (check-drive-packaging-pins).
    mkdir -p drive/ci
    printf 'FROM debian:trixie\n' >drive/ci/Dockerfile
    out=$("$script" --list main 2>&1)
    assert_contains "$(plan_line "$out" "vet")" "(skip: no Go changes)"
    assert_contains "$(plan_line "$out" "scripts")" "make ci-contract-scripts"
    assert_contains "$(plan_line "$out" "web")" "(skip: no web changes)"
    assert_contains "$(plan_line "$out" "artifacts")" "(skip: no build/artifact contract changes)"
    assert_contains "$(plan_line "$out" "oasdiff")" "(skip: no API/OpenAPI changes)"
    assert_contains "$(plan_line "$out" "drive")" "make ci-drive-checks"
    assert_not_contains "$out" "WARNING:"
    git clean -fdq

    # 3. docs/development.md -> ci-contract-scripts only.
    printf '# Development\n' >docs/development.md
    out=$("$script" --list main 2>&1)
    assert_contains "$(plan_line "$out" "vet")" "(skip: no Go changes)"
    assert_contains "$(plan_line "$out" "scripts")" "make ci-contract-scripts"
    assert_contains "$(plan_line "$out" "web")" "(skip: no web changes)"
    assert_contains "$(plan_line "$out" "artifacts")" "(skip: no build/artifact contract changes)"
    assert_contains "$(plan_line "$out" "oasdiff")" "(skip: no API/OpenAPI changes)"
    assert_contains "$(plan_line "$out" "drive")" "(skip: drive not affected)"
    assert_contains "$(plan_line "$out" "e2e")" "(skip: no affected E2E specs)"
    assert_not_contains "$out" "WARNING:"
    rm -f docs/development.md

    # 4. LICENSE, NOTICE, notices/* -> fail closed to full coverage.
    local legal_path
    for legal_path in LICENSE NOTICE notices/THIRD_PARTY.md; do
        mkdir -p "$(dirname -- "$legal_path")"
        printf 'legal\n' >"$legal_path"
        out=$("$script" --list main 2>&1)
        assert_contains "$(plan_line "$out" "vet")" "make ci-go-vet"
        assert_contains "$(plan_line "$out" "scripts")" "make ci-contract-scripts"
        assert_contains "$(plan_line "$out" "web")" "make ci-contract-web"
        assert_contains "$(plan_line "$out" "artifacts")" "make ci-contract-artifacts"
        assert_contains "$(plan_line "$out" "oasdiff")" "make oasdiff BASE=main"
        assert_contains "$(plan_line "$out" "go-test")" "./internal/backup"
        assert_contains "$(plan_line "$out" "mobile")" "make ci-mobile-checks"
        assert_contains "$(plan_line "$out" "drive")" "make ci-drive-checks"
        assert_contains "$(plan_line "$out" "e2e")" "npm --prefix web run test:e2e (all specs)"
        git clean -fdq
    done

    # 5. cmd/outpost-notices/*.go -> vet + artifacts (check-notices), skipping unrelated web/scripts/oasdiff/e2e.
    mkdir -p cmd/outpost-notices
    printf 'package main\n\nfunc main() {}\n' >cmd/outpost-notices/main.go
    out=$("$script" --list main 2>&1)
    assert_contains "$(plan_line "$out" "vet")" "make ci-go-vet"
    assert_contains "$(plan_line "$out" "scripts")" "(skip: no script/CI/verified-doc changes)"
    assert_contains "$(plan_line "$out" "web")" "(skip: no web changes)"
    assert_contains "$(plan_line "$out" "artifacts")" "make ci-contract-artifacts"
    assert_contains "$(plan_line "$out" "oasdiff")" "(skip: no API/OpenAPI changes)"
    assert_contains "$(plan_line "$out" "e2e")" "(skip: no affected E2E specs)"
    assert_not_contains "$out" "WARNING:"
    git clean -fdq

    # 6. scripts/check-api-break* -> ci-contract-scripts + oasdiff, skipping vet/web/artifacts/e2e.
    mkdir -p scripts
    printf '#!/usr/bin/env bash\n' >scripts/check-api-break
    out=$("$script" --list main 2>&1)
    assert_contains "$(plan_line "$out" "vet")" "(skip: no Go changes)"
    assert_contains "$(plan_line "$out" "scripts")" "make ci-contract-scripts"
    assert_contains "$(plan_line "$out" "web")" "(skip: no web changes)"
    assert_contains "$(plan_line "$out" "artifacts")" "(skip: no build/artifact contract changes)"
    assert_contains "$(plan_line "$out" "oasdiff")" "make oasdiff BASE=main"
    assert_contains "$(plan_line "$out" "e2e")" "(skip: no affected E2E specs)"
    assert_not_contains "$out" "WARNING:"
    git clean -fdq

    # 7. Dynamic discovery: EVERY file currently under the real repo's scripts/ directory
    #    (including scripts/refresh-ci-weights and any script added by parallel tickets)
    #    MUST select make ci-contract-scripts (never silently skipped).
    local discovered=0 rel_script
    while IFS= read -r rel_script; do
        [[ -n $rel_script ]] || continue
        discovered=$((discovered + 1))
        mkdir -p "$(dirname -- "$rel_script")"
        if [[ $rel_script == *.go ]]; then
            printf 'package main\n' >"$rel_script"
        else
            printf '# touched %s\n' "$rel_script" >"$rel_script"
        fi
        out=$("$script" --list main 2>&1)
        assert_contains "$(plan_line "$out" "scripts")" "make ci-contract-scripts"
        git clean -fdq
    done < <(git -C "$root" ls-files -- scripts/ | LC_ALL=C sort)
    ((discovered >= 20)) || fail "expected to discover >= 20 tracked files under scripts/, got $discovered"

    # 8. Representative standalone scripts (including newly added scripts/refresh-ci-weights
    #    and scripts/check-drive-packaging-pins) run ci-contract-scripts without warning
    #    and skip unrelated heavy checks.
    local standalone_script
    for standalone_script in \
        scripts/build-release \
        scripts/check-drive-packaging-pins \
        scripts/refresh-ci-weights \
        scripts/refresh-ci-weights.test.sh \
        scripts/interop/setup \
        scripts/pre-mobile-release \
        scripts/write-maestro-flake-status.py \
        scripts/test-docker.sh; do
        mkdir -p "$(dirname -- "$standalone_script")"
        printf '# touched\n' >"$standalone_script"
        out=$("$script" --list main 2>&1)
        assert_contains "$(plan_line "$out" "vet")" "(skip: no Go changes)"
        assert_contains "$(plan_line "$out" "scripts")" "make ci-contract-scripts"
        assert_contains "$(plan_line "$out" "web")" "(skip: no web changes)"
        assert_contains "$(plan_line "$out" "artifacts")" "(skip: no build/artifact contract changes)"
        assert_contains "$(plan_line "$out" "oasdiff")" "(skip: no API/OpenAPI changes)"
        assert_contains "$(plan_line "$out" "e2e")" "(skip: no affected E2E specs)"
        assert_not_contains "$out" "WARNING:"
        git clean -fdq
    done

    # 9. A brand-new unmapped script added under scripts/ fails closed to full coverage
    #    (including ci-contract-scripts) with a clear warning.
    mkdir -p scripts
    printf '#!/usr/bin/env bash\n' >scripts/new-parallel-ticket-script
    out=$("$script" --list main 2>&1)
    assert_contains "$out" "WARNING: unmapped path 'scripts/new-parallel-ticket-script'"
    assert_contains "$(plan_line "$out" "vet")" "make ci-go-vet"
    assert_contains "$(plan_line "$out" "scripts")" "make ci-contract-scripts"
    assert_contains "$(plan_line "$out" "web")" "make ci-contract-web"
    assert_contains "$(plan_line "$out" "artifacts")" "make ci-contract-artifacts"
    assert_contains "$(plan_line "$out" "oasdiff")" "make oasdiff BASE=main"
    assert_contains "$(plan_line "$out" "go-test")" "./internal/backup"
    assert_contains "$(plan_line "$out" "e2e")" "npm --prefix web run test:e2e (all specs)"
    git clean -fdq
}

test_spec_1528_hygiene_tray_script_and_linter_routing() {
    new_repo
    git checkout -q main
    mkdir -p \
        drive/ci \
        drive/crates/outpost-drive-core/src \
        drive/linux/folio-plugin \
        drive/packaging/appimage \
        drive/tray/src-tauri/src \
        drive/tray/tests \
        drive/tray/ui \
        mobile/scripts \
        mobile/src \
        .github/workflows
    printf 'version: "2"\n' >.golangci.yml
    printf '{"rules":{}}\n' >.oxlintrc.json
    printf '{"singleQuote":true}\n' >.oxfmtrc.json
    printf 'root = true\n' >.editorconfig
    printf '# Agents\n' >AGENTS.md
    ln -s AGENTS.md CLAUDE.md
    printf 'reviews:\n  request_changes_workflow: false\n' >.coderabbit.yaml
    printf '# ignore revs\n' >.git-blame-ignore-revs
    printf 'pub fn core() {}\n' >drive/crates/outpost-drive-core/src/lib.rs
    printf '{"name":"outpost-drive-ui"}\n' >drive/tray/package.json
    printf 'export const app = 1;\n' >drive/tray/ui/app.js
    printf 'body {}\n' >drive/tray/ui/styles.css
    printf 'import assert from "node:assert";\n' >drive/tray/tests/components.test.mjs
    printf 'pub fn tray_main() {}\n' >drive/tray/src-tauri/src/lib.rs
    printf '#!/usr/bin/env bash\necho tray\n' >drive/ci/07-tray-ui.sh
    printf '#!/bin/sh\nexec ./usr/bin/outpost-drive "$@"\n' >drive/packaging/appimage/AppRun
    printf '#!/usr/bin/env python3\nprint("ok")\n' >drive/linux/folio-plugin/action
    printf '{"name":"mobile"}\n' >mobile/package.json
    printf 'export const screen = 1;\n' >mobile/src/app.tsx
    printf 'name: CI\n' >.github/workflows/ci.yml
    commit "seed spec 1528 paths"
    git checkout -q -B branch main
    stub_tools

    local out calls status p

    # 1. .golangci.yml -> make ci-go-vet ONLY (skipping scripts, web, artifacts, oasdiff, go-test, mobile, drive, e2e).
    printf '# edit\n' >>.golangci.yml
    out=$("$script" --list main 2>&1)
    assert_not_contains "$out" "WARNING:"
    assert_contains "$(plan_line "$out" "vet")" "make ci-go-vet"
    assert_contains "$(plan_line "$out" "scripts")" "(skip: no script/CI/verified-doc changes)"
    assert_contains "$(plan_line "$out" "web")" "(skip: no web changes)"
    assert_contains "$(plan_line "$out" "artifacts")" "(skip: no build/artifact contract changes)"
    assert_contains "$(plan_line "$out" "oasdiff")" "(skip: no API/OpenAPI changes)"
    assert_contains "$(plan_line "$out" "go-test")" "(skip: no affected Go packages)"
    assert_contains "$(plan_line "$out" "mobile")" "(skip: mobile not affected)"
    assert_contains "$(plan_line "$out" "drive")" "(skip: drive not affected)"
    assert_contains "$(plan_line "$out" "e2e")" "(skip: no affected E2E specs)"

    : >"$t/calls.log"
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    calls=$(cat "$t/calls.log")
    assert_eq "$calls" "make ci-go-vet
check-new-tests --fast --no-build main"
    assert_contains "$out" "Result: PASS (2 of 2 steps passed)"

    # Failing ci-go-vet reports FAIL while still executing check-new-tests.
    : >"$t/calls.log"
    status=0
    out=$(FAIL_MAKE_TARGETS=ci-go-vet PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when ci-go-vet fails"
    assert_contains "$out" "FAIL  ci-go-vet"
    assert_contains "$out" "PASS  check-new-tests (--fast --no-build)"
    assert_contains "$out" "Result: FAIL (1 of 2 steps failed)"
    git checkout -q -- .golangci.yml

    # 2. .oxlintrc.json, .oxfmtrc.json, .editorconfig -> make ci-contract-web + make ci-mobile-static ONLY.
    mkdir -p mobile/node_modules
    for p in ".oxlintrc.json" ".oxfmtrc.json" ".editorconfig"; do
        printf '\n' >>"$p"
        out=$("$script" --list main 2>&1)
        assert_not_contains "$out" "WARNING:"
        assert_contains "$(plan_line "$out" "vet")" "(skip: no Go changes)"
        assert_contains "$(plan_line "$out" "scripts")" "(skip: no script/CI/verified-doc changes)"
        assert_contains "$(plan_line "$out" "web")" "make ci-contract-web"
        assert_contains "$(plan_line "$out" "artifacts")" "(skip: no build/artifact contract changes)"
        assert_contains "$(plan_line "$out" "mobile")" "make ci-mobile-static"
        assert_contains "$(plan_line "$out" "mobile-int")" "(skip: mobile integration not affected)"
        assert_contains "$(plan_line "$out" "drive")" "(skip: drive not affected)"
        assert_contains "$(plan_line "$out" "e2e")" "(skip: no affected E2E specs)"
        git checkout -q -- "$p"
    done

    # Execution for .oxlintrc.json: runs ci-contract-web + ci-mobile-static (NOT ci-mobile-checks),
    # and skipped ci-contract-scripts/ci-go-vet never fail even if FAIL_MAKE_TARGETS names them.
    printf '\n' >>.oxlintrc.json
    : >"$t/calls.log"
    out=$(FAIL_MAKE_TARGETS="ci-go-vet ci-contract-scripts ci-contract-artifacts" PATH="$t/bin:$PATH" "$script" main 2>&1)
    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "make ci-contract-web"
    assert_contains "$calls" "make ci-mobile-static"
    assert_not_contains "$calls" "make ci-mobile-checks"
    assert_not_contains "$calls" "make ci-contract-scripts"
    assert_contains "$out" "Result: PASS (3 of 3 steps passed)"

    # Failing ci-contract-web still runs ci-mobile-static and check-new-tests.
    : >"$t/calls.log"
    status=0
    out=$(FAIL_MAKE_TARGETS=ci-contract-web PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when ci-contract-web fails"
    assert_contains "$out" "FAIL  ci-contract-web"
    assert_contains "$out" "PASS  ci-mobile-static"
    assert_contains "$out" "Result: FAIL (1 of 3 steps failed)"

    # Missing mobile/node_modules fails ci-mobile-static with actionable hint while running ci-contract-web.
    rmdir mobile/node_modules
    : >"$t/calls.log"
    status=0
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when mobile/node_modules is missing for ci-mobile-static"
    assert_contains "$out" "PASS  ci-contract-web"
    assert_contains "$out" "FAIL  ci-mobile-static"
    assert_contains "$out" "npm --prefix mobile ci"
    assert_not_contains "$(cat "$t/calls.log")" "make ci-mobile-static"
    mkdir -p mobile/node_modules

    # Mixed .oxlintrc.json + mobile/src/app.tsx upgrades [mobile] to make ci-mobile-checks (no duplicate run).
    printf '// edit\n' >>mobile/src/app.tsx
    out=$("$script" --list main 2>&1)
    assert_contains "$(plan_line "$out" "web")" "make ci-contract-web"
    assert_contains "$(plan_line "$out" "mobile")" "make ci-mobile-checks"
    git checkout -q -- .oxlintrc.json mobile/src/app.tsx
    rmdir mobile/node_modules

    # 3. Outpost Drive tray UI and tests -> make ci-contract-web + make ci-drive-checks ONLY.
    for p in \
        "drive/tray/ui/app.js" \
        "drive/tray/ui/styles.css" \
        "drive/tray/tests/components.test.mjs" \
        "drive/tray/package.json" \
        "drive/tray/helper.mjs"; do
        printf '// tray edit\n' >>"$p"
        out=$("$script" --list main 2>&1)
        assert_not_contains "$out" "WARNING:"
        assert_contains "$(plan_line "$out" "vet")" "(skip: no Go changes)"
        assert_contains "$(plan_line "$out" "scripts")" "(skip: no script/CI/verified-doc changes)"
        assert_contains "$(plan_line "$out" "web")" "make ci-contract-web"
        assert_contains "$(plan_line "$out" "artifacts")" "(skip: no build/artifact contract changes)"
        assert_contains "$(plan_line "$out" "drive")" "make ci-drive-checks"
        assert_contains "$(plan_line "$out" "e2e")" "(skip: no affected E2E specs)"
        git reset -q --hard main
        git clean -fdq
    done

    printf '// tray edit\n' >>drive/tray/ui/app.js
    : >"$t/calls.log"
    status=0
    out=$(FAIL_MAKE_TARGETS=ci-contract-web PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when tray ci-contract-web fails"
    assert_contains "$out" "FAIL  ci-contract-web"
    assert_contains "$out" "PASS  ci-drive-checks"
    assert_contains "$out" "Result: FAIL (1 of 3 steps failed)"
    git checkout -q -- drive/tray/ui/app.js

    # 4. Pure Rust Outpost Drive (including tray src-tauri Rust and extensionless Python)
    #    continues skipping ci-contract-web and ci-contract-scripts cleanly!
    for p in \
        "drive/crates/outpost-drive-core/src/lib.rs" \
        "drive/tray/src-tauri/src/lib.rs" \
        "drive/linux/folio-plugin/action"; do
        printf '\n' >>"$p"
        out=$("$script" --list main 2>&1)
        assert_not_contains "$out" "WARNING:"
        assert_contains "$(plan_line "$out" "scripts")" "(skip: no script/CI/verified-doc changes)"
        assert_contains "$(plan_line "$out" "web")" "(skip: no web changes)"
        assert_contains "$(plan_line "$out" "drive")" "make ci-drive-checks"
        : >"$t/calls.log"
        # Even when ci-contract-web and ci-contract-scripts would fail, skipped steps pass cleanly!
        out=$(FAIL_MAKE_TARGETS="ci-contract-web ci-contract-scripts" PATH="$t/bin:$PATH" "$script" main 2>&1)
        assert_contains "$out" "Result: PASS (2 of 2 steps passed)"
        assert_not_contains "$(cat "$t/calls.log")" "ci-contract-web"
        assert_not_contains "$(cat "$t/calls.log")" "ci-contract-scripts"
        git checkout -q -- "$p"
    done

    # 5. Tracked/untracked shell scripts (*.sh and extensionless shebang scripts) add make ci-contract-scripts.
    for p in \
        "drive/ci/07-tray-ui.sh" \
        "drive/packaging/appimage/AppRun"; do
        printf '# edit\n' >>"$p"
        out=$("$script" --list main 2>&1)
        assert_not_contains "$out" "WARNING:"
        assert_contains "$(plan_line "$out" "scripts")" "make ci-contract-scripts"
        assert_contains "$(plan_line "$out" "web")" "(skip: no web changes)"
        assert_contains "$(plan_line "$out" "drive")" "make ci-drive-checks"
        : >"$t/calls.log"
        status=0
        out=$(FAIL_MAKE_TARGETS=ci-contract-scripts PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
        ((status != 0)) || fail "expected non-zero exit when ci-contract-scripts fails on $p"
        assert_contains "$out" "FAIL  ci-contract-scripts"
        assert_contains "$out" "PASS  ci-drive-checks"
        assert_contains "$out" "Result: FAIL (1 of 3 steps failed)"
        git checkout -q -- "$p"
    done

    # Deleting extensionless AppRun still routes to ci-contract-scripts + ci-drive-checks (merge-base blob check).
    git rm -q drive/packaging/appimage/AppRun
    out=$("$script" --list main 2>&1)
    assert_contains "$(plan_line "$out" "scripts")" "make ci-contract-scripts"
    assert_contains "$(plan_line "$out" "drive")" "make ci-drive-checks"
    git reset -q --hard main

    # Renaming AppRun -> docs/AppRun.md (with diff.renames=copies) still routes to ci-contract-scripts + ci-drive-checks.
    git config diff.renames copies
    git mv drive/packaging/appimage/AppRun docs/AppRun.md
    out=$("$script" --list main 2>&1)
    assert_contains "$(plan_line "$out" "scripts")" "make ci-contract-scripts"
    assert_contains "$(plan_line "$out" "drive")" "make ci-drive-checks"
    git reset -q --hard main

    # Mobile shell script adds ci-contract-scripts alongside ci-mobile-checks.
    mkdir -p mobile/scripts
    printf '#!/usr/bin/env bash\necho ok\n' >mobile/scripts/custom.sh
    out=$("$script" --list main 2>&1)
    assert_not_contains "$out" "WARNING:"
    assert_contains "$(plan_line "$out" "scripts")" "make ci-contract-scripts"
    assert_contains "$(plan_line "$out" "mobile")" "make ci-mobile-checks"
    rm -rf mobile/scripts

    # Shell script under docs/ is NOT skipped as docs-only; routes to ci-contract-scripts.
    printf '#!/usr/bin/env bash\necho doc-sh\n' >docs/helper.sh
    out=$("$script" --list main 2>&1)
    assert_not_contains "$out" "WARNING:"
    assert_contains "$(plan_line "$out" "scripts")" "make ci-contract-scripts"
    assert_contains "$(plan_line "$out" "vet")" "(skip: no Go changes)"
    rm -f docs/helper.sh

    # 6. Web & mobile manifest edits trigger make ci-contract-scripts (version-parity check) alongside surface checks.
    mkdir -p mobile/node_modules
    for p in "web/package.json" "mobile/package.json"; do
        printf '\n' >>"$p"
        : >"$t/calls.log"
        status=0
        out=$(FAIL_MAKE_TARGETS=ci-contract-scripts PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
        ((status != 0)) || fail "expected non-zero exit when ci-contract-scripts fails on $p"
        calls=$(cat "$t/calls.log")
        assert_contains "$calls" "make ci-contract-scripts"
        assert_contains "$calls" "make ci-contract-web"
        assert_contains "$calls" "make ci-mobile-checks"
        assert_contains "$out" "FAIL  ci-contract-scripts"
        git checkout -q -- "$p"
    done
    rmdir mobile/node_modules

    # 7. Root repo-hygiene files (AGENTS.md, CLAUDE.md symlink, .coderabbit.yaml, .git-blame-ignore-revs)
    #    route to fast make ci-contract-scripts ONLY (never skipped as docs-only, never fail-closed full).
    for p in "AGENTS.md" ".coderabbit.yaml" ".git-blame-ignore-revs"; do
        printf '# edit\n' >>"$p"
        out=$("$script" --list main 2>&1)
        assert_not_contains "$out" "WARNING:"
        assert_contains "$(plan_line "$out" "vet")" "(skip: no Go changes)"
        assert_contains "$(plan_line "$out" "scripts")" "make ci-contract-scripts"
        assert_contains "$(plan_line "$out" "web")" "(skip: no web changes)"
        assert_contains "$(plan_line "$out" "artifacts")" "(skip: no build/artifact contract changes)"
        assert_contains "$(plan_line "$out" "oasdiff")" "(skip: no API/OpenAPI changes)"
        assert_contains "$(plan_line "$out" "go-test")" "(skip: no affected Go packages)"
        assert_contains "$(plan_line "$out" "mobile")" "(skip: mobile not affected)"
        assert_contains "$(plan_line "$out" "drive")" "(skip: drive not affected)"
        assert_contains "$(plan_line "$out" "e2e")" "(skip: no affected E2E specs)"
        git checkout -q -- "$p"
    done

    # CLAUDE.md symlink update runs ONLY ci-contract-scripts + check-new-tests and reports FAIL cleanly if it fails.
    rm -f CLAUDE.md
    ln -s ./AGENTS.md CLAUDE.md
    : >"$t/calls.log"
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    calls=$(cat "$t/calls.log")
    assert_eq "$calls" "make ci-contract-scripts
check-new-tests --fast --no-build main"
    assert_contains "$out" "Result: PASS (2 of 2 steps passed)"

    : >"$t/calls.log"
    status=0
    out=$(FAIL_MAKE_TARGETS=ci-contract-scripts PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when ci-contract-scripts fails on CLAUDE.md"
    assert_contains "$out" "FAIL  ci-contract-scripts"
    assert_contains "$out" "Result: FAIL (1 of 2 steps failed)"
    git checkout -q -- CLAUDE.md

    # 8. Ambiguous / near-miss paths and workflow deletion fail closed to full coverage.
    for p in "sub/AGENTS.md" "sub/.golangci.yml" ".coderabbit.yml"; do
        mkdir -p "$(dirname -- "$p")"
        printf 'ambiguous\n' >"$p"
        out=$("$script" --list main 2>&1)
        assert_contains "$out" "WARNING: unmapped path '$p'"
        assert_contains "$(plan_line "$out" "vet")" "make ci-go-vet"
        assert_contains "$(plan_line "$out" "scripts")" "make ci-contract-scripts"
        assert_contains "$(plan_line "$out" "web")" "make ci-contract-web"
        assert_contains "$(plan_line "$out" "go-test")" "./internal/backup"
        assert_contains "$(plan_line "$out" "e2e")" "npm --prefix web run test:e2e (all specs)"
        git clean -fdq
    done

    git rm -q .github/workflows/ci.yml
    out=$("$script" --list main 2>&1)
    assert_contains "$(plan_line "$out" "scripts")" "make ci-contract-scripts"
    assert_contains "$(plan_line "$out" "go-test")" "./internal/backup"
    assert_contains "$(plan_line "$out" "e2e")" "npm --prefix web run test:e2e (all specs)"
    git reset -q --hard main
}

test_drive_offline_contract_and_android_jvm_step() {
    new_repo
    git checkout -q main
    mkdir -p \
        internal/httpapi \
        testdata/drive-offline-contract/vectors \
        mobile/modules/outpost-file-provider/ios/Core \
        mobile/modules/outpost-push/ios/Core \
        mobile/modules/outpost-documents-provider/android/src/test \
        mobile/modules/outpost-auth-store/android/src/test \
        mobile/modules/outpost-push/android/src/test \
        mobile/modules/outpost-keyboard-shortcuts/android/src/main
    printf 'package httpapi\n\nfunc Register() {}\n' >internal/httpapi/api.go
    printf '%s\n' "{\"\$schema\":\"https://json-schema.org/draft/2020-12/schema\"}" >testdata/drive-offline-contract/schema.json
    printf '# Offline Drive Contract\n' >testdata/drive-offline-contract/README.md
    printf '{"id":"01-temp-id","tier":"core_replay"}\n' >testdata/drive-offline-contract/vectors/01-temp-id.json
    printf '{"name":"mobile"}\n' >mobile/package.json
    printf '// swift-tools-version: 5.9\nplatforms: [.macOS(.v13), .iOS(.v16)]\n' >mobile/modules/outpost-file-provider/ios/Package.swift
    printf '// swift-tools-version: 5.9\nplatforms: [.macOS(.v13), .iOS(.v16)]\n' >mobile/modules/outpost-push/ios/Package.swift
    printf 'class DocsTest\n' >mobile/modules/outpost-documents-provider/android/src/test/DocsTest.kt
    printf 'class AuthTest\n' >mobile/modules/outpost-auth-store/android/src/test/AuthTest.kt
    printf 'class PushTest\n' >mobile/modules/outpost-push/android/src/test/PushTest.kt
    printf 'class Keys\n' >mobile/modules/outpost-keyboard-shortcuts/android/src/main/Keys.kt
    commit "seed drive offline contract and android modules"
    git checkout -q -B branch main
    stub_tools

    # Verify real repo .gitignore ignores Gradle module build output so running
    # local Android JVM tests cannot pollute subsequent pre-pr runs or git status.
    git -C "$root" check-ignore -q mobile/modules/outpost-auth-store/android/build/outputs/marker || \
        fail "real repo .gitignore must ignore mobile/modules/*/android/build/"

    # Mirror repo .gitignore for generated mobile/android, module Gradle build
    # directories, and mobile/node_modules so prebuilt fixtures stay ignored.
    cat >>"$t/.git/info/exclude" <<'EOF'
/mobile/android/
/mobile/modules/*/android/build/
/mobile/node_modules/
/fake-jdk/
/fake-android-sdk/
EOF

    mkdir -p "$t/fake-jdk/bin" "$t/fake-android-sdk" "$t/mobile/node_modules"
    cat >"$t/fake-jdk/bin/java" <<'EOF'
#!/usr/bin/env bash
echo 'openjdk version "17.0.10"' >&2
exit 0
EOF
    chmod +x "$t/fake-jdk/bin/java"

    install_stub_gradlew() {
        mkdir -p "$t/mobile/android"
        cat >"$t/mobile/android/gradlew" <<EOF
#!/usr/bin/env bash
echo "gradlew APP_VARIANT=\${APP_VARIANT:-} OUTPOST_MOBILE_DOGFOOD_OTA=\${OUTPOST_MOBILE_DOGFOOD_OTA:-} \$*" >>"$t/calls.log"
mkdir -p "$t/mobile/modules/outpost-auth-store/android/build/intermediates"
printf 'compiled\n' >"$t/mobile/modules/outpost-auth-store/android/build/intermediates/marker"
if [[ -n \${FAIL_GRADLEW:-} ]]; then
    exit 1
fi
exit 0
EOF
        chmod +x "$t/mobile/android/gradlew"
    }

    local out calls status

    # 1. Vector-only diff with JDK + Android SDK + prebuilt mobile/android/gradlew present:
    #    selects ./internal/httpapi (NOT full Go), ci-go-vet, ci-contract-scripts, ci-drive-checks,
    #    ci-mobile-checks, swift test for outpost-file-provider/ios, and :outpost-documents-provider:testDebugUnitTest.
    install_stub_gradlew
    printf '\n' >>testdata/drive-offline-contract/vectors/01-temp-id.json

    out=$(
        JAVA_HOME="$t/fake-jdk" \
        ANDROID_HOME="$t/fake-android-sdk" \
        ANDROID_SDK_ROOT="" \
        STUB_UNAME_S=Darwin \
        PATH="$t/bin:$PATH" \
        "$script" --list main 2>&1
    )
    assert_not_contains "$out" "WARNING:"
    assert_contains "$(plan_line "$out" "vet")" "make ci-go-vet"
    assert_contains "$(plan_line "$out" "scripts")" "make ci-contract-scripts"
    assert_contains "$(plan_line "$out" "web")" "(skip: no web changes)"
    assert_contains "$(plan_line "$out" "artifacts")" "(skip: no build/artifact contract changes)"
    assert_contains "$(plan_line "$out" "oasdiff")" "(skip: no API/OpenAPI changes)"
    assert_contains "$(plan_line "$out" "go-test")" "./internal/httpapi"
    assert_not_contains "$(plan_line "$out" "go-test")" "./internal/backup"
    assert_not_contains "$(plan_line "$out" "go-test")" "./internal/tasks"
    assert_contains "$(plan_line "$out" "go-app")" "(skip: ./internal/app not affected)"
    assert_contains "$(plan_line "$out" "mobile")" "make ci-mobile-checks"
    assert_contains "$(plan_line "$out" "mob-swift")" "mobile/modules/outpost-file-provider/ios"
    assert_not_contains "$(plan_line "$out" "mob-swift")" "mobile/modules/outpost-push/ios"
    assert_contains "$(plan_line "$out" "mob-android")" ":outpost-documents-provider:testDebugUnitTest"
    assert_not_contains "$(plan_line "$out" "mob-android")" ":outpost-push:testDebugUnitTest"
    assert_contains "$(plan_line "$out" "mobile-int")" "(skip: mobile integration not affected)"
    assert_contains "$(plan_line "$out" "drive")" "make ci-drive-checks"
    assert_contains "$(plan_line "$out" "e2e")" "(skip: no affected E2E specs)"

    : >"$t/calls.log"
    out=$(
        JAVA_HOME="$t/fake-jdk" \
        ANDROID_HOME="$t/fake-android-sdk" \
        ANDROID_SDK_ROOT="" \
        STUB_UNAME_S=Darwin \
        PATH="$t/bin:$PATH" \
        "$script" main 2>&1
    )
    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "make ci-go-vet"
    assert_contains "$calls" "make ci-contract-scripts"
    assert_contains "$calls" "go test -race -gcflags=modernc.org/...=-d=checkptr=0 ./internal/httpapi"
    assert_contains "$calls" "make ci-mobile-checks"
    assert_contains "$calls" "swift test --package-path mobile/modules/outpost-file-provider/ios"
    assert_contains "$calls" "gradlew APP_VARIANT=production OUTPOST_MOBILE_DOGFOOD_OTA=0 --no-daemon :outpost-documents-provider:testDebugUnitTest"
    assert_contains "$calls" "make ci-drive-checks"
    assert_contains "$calls" "check-new-tests --fast --no-build main"
    assert_not_contains "$calls" "make ci-contract-web"
    assert_not_contains "$calls" "make ci-contract-artifacts"
    assert_not_contains "$calls" "make build-binary"
    assert_not_contains "$calls" "make oasdiff"
    assert_not_contains "$calls" "test:integration"
    assert_not_contains "$calls" "test:e2e"
    assert_contains "$out" "PASS  mobile-android  (1 module(s))"
    assert_contains "$out" "Result: PASS (8 of 8 steps passed)"

    # Subsequent --list after Gradle writes mobile/modules/*/android/build/ outputs must
    # keep the exact vector-only selection (not fan out to all modules or mobile-int).
    [[ -f "$t/mobile/modules/outpost-auth-store/android/build/intermediates/marker" ]] || \
        fail "expected stub gradlew to write module build output"
    out=$(
        JAVA_HOME="$t/fake-jdk" \
        ANDROID_HOME="$t/fake-android-sdk" \
        ANDROID_SDK_ROOT="" \
        STUB_UNAME_S=Darwin \
        PATH="$t/bin:$PATH" \
        "$script" --list main 2>&1
    )
    assert_not_contains "$out" "WARNING:"
    assert_contains "$(plan_line "$out" "mob-android")" ":outpost-documents-provider:testDebugUnitTest"
    assert_not_contains "$(plan_line "$out" "mob-android")" ":outpost-auth-store:testDebugUnitTest"
    assert_not_contains "$(plan_line "$out" "mob-android")" ":outpost-push:testDebugUnitTest"
    assert_contains "$(plan_line "$out" "mobile-int")" "(skip: mobile integration not affected)"

    # Failing Android Gradle step records FAIL without aborting remaining steps.
    : >"$t/calls.log"
    status=0
    out=$(
        FAIL_GRADLEW=1 \
        JAVA_HOME="$t/fake-jdk" \
        ANDROID_HOME="$t/fake-android-sdk" \
        ANDROID_SDK_ROOT="" \
        STUB_UNAME_S=Darwin \
        PATH="$t/bin:$PATH" \
        "$script" main 2>&1
    ) || status=$?
    ((status != 0)) || fail "expected non-zero exit when Android gradlew fails"
    assert_contains "$out" "FAIL  mobile-android  (1 module(s))"
    assert_contains "$out" "PASS  ci-drive-checks"
    assert_contains "$out" "Result: FAIL (1 of 8 steps failed)"

    # 2. mobile/android/local.properties sdk.dir satisfies Android SDK detection even when
    #    ANDROID_HOME and ANDROID_SDK_ROOT are both unset.
    printf 'sdk.dir=%s\n' "$t/fake-android-sdk" >"$t/mobile/android/local.properties"
    out=$(
        JAVA_HOME="$t/fake-jdk" \
        ANDROID_HOME="" \
        ANDROID_SDK_ROOT="" \
        STUB_UNAME_S=Darwin \
        PATH="$t/bin:$PATH" \
        "$script" --list main 2>&1
    )
    assert_not_contains "$out" "WARNING:"
    assert_contains "$(plan_line "$out" "mob-android")" ":outpost-documents-provider:testDebugUnitTest"
    rm -f "$t/mobile/android/local.properties"

    # 3a. Missing Android SDK warns with prebuild hint and skips gracefully without failing.
    : >"$t/calls.log"
    out=$(
        JAVA_HOME="$t/fake-jdk" \
        ANDROID_HOME="" \
        ANDROID_SDK_ROOT="" \
        STUB_UNAME_S=Darwin \
        PATH="$t/bin:$PATH" \
        "$script" main 2>&1
    )
    assert_contains "$out" "WARNING:"
    assert_contains "$out" "Android SDK"
    assert_contains "$out" "cd mobile && npx expo prebuild --platform android --no-install"
    assert_contains "$(plan_line "$out" "mob-android")" "(skip:"
    assert_not_contains "$(cat "$t/calls.log")" "gradlew"
    assert_contains "$out" "Result: PASS (7 of 7 steps passed)"

    # 3b. Missing JDK warns with prebuild hint and skips gracefully without failing.
    : >"$t/calls.log"
    out=$(
        JAVA_HOME="$t/missing-jdk" \
        ANDROID_HOME="$t/fake-android-sdk" \
        ANDROID_SDK_ROOT="" \
        STUB_UNAME_S=Darwin \
        PATH="$t/bin:$PATH" \
        "$script" main 2>&1
    )
    assert_contains "$out" "WARNING:"
    assert_contains "$out" "JDK"
    assert_contains "$out" "cd mobile && npx expo prebuild --platform android --no-install"
    assert_contains "$(plan_line "$out" "mob-android")" "(skip:"
    assert_not_contains "$(cat "$t/calls.log")" "gradlew"
    assert_contains "$out" "Result: PASS (7 of 7 steps passed)"

    # 3c. Unprebuilt (missing mobile/android/gradlew) warns with prebuild hint, skips gracefully,
    #     and stays strictly non-mutating (never creates mobile/android).
    rm -rf "$t/mobile/android"
    : >"$t/calls.log"
    out=$(
        JAVA_HOME="$t/fake-jdk" \
        ANDROID_HOME="$t/fake-android-sdk" \
        ANDROID_SDK_ROOT="" \
        STUB_UNAME_S=Darwin \
        PATH="$t/bin:$PATH" \
        "$script" main 2>&1
    )
    assert_contains "$out" "WARNING:"
    assert_contains "$out" "mobile/android/gradlew"
    assert_contains "$out" "cd mobile && npx expo prebuild --platform android --no-install"
    assert_contains "$(plan_line "$out" "mob-android")" "(skip:"
    assert_not_contains "$(cat "$t/calls.log")" "gradlew"
    assert_contains "$out" "Result: PASS (7 of 7 steps passed)"
    [[ ! -e "$t/mobile/android" ]] || fail "pre-pr must remain non-mutating and not create mobile/android"

    git checkout -q -- testdata/drive-offline-contract/vectors/01-temp-id.json

    # 4. Direct Android module edits: leaf module selects only itself; shared module fans out
    #    to all modules with android/src/test; module without src/test skips cleanly with no warning.
    install_stub_gradlew
    printf '// push edit\n' >>mobile/modules/outpost-push/android/src/test/PushTest.kt
    out=$(
        JAVA_HOME="$t/fake-jdk" \
        ANDROID_HOME="$t/fake-android-sdk" \
        ANDROID_SDK_ROOT="" \
        PATH="$t/bin:$PATH" \
        "$script" --list main 2>&1
    )
    assert_not_contains "$out" "WARNING:"
    assert_contains "$(plan_line "$out" "mob-android")" ":outpost-push:testDebugUnitTest"
    assert_not_contains "$(plan_line "$out" "mob-android")" ":outpost-documents-provider:testDebugUnitTest"
    git checkout -q -- mobile/modules/outpost-push/android/src/test/PushTest.kt

    printf '// shared auth edit\n' >>mobile/modules/outpost-auth-store/android/src/test/AuthTest.kt
    out=$(
        JAVA_HOME="$t/fake-jdk" \
        ANDROID_HOME="$t/fake-android-sdk" \
        ANDROID_SDK_ROOT="" \
        PATH="$t/bin:$PATH" \
        "$script" --list main 2>&1
    )
    assert_not_contains "$out" "WARNING:"
    assert_contains "$(plan_line "$out" "mob-android")" ":outpost-auth-store:testDebugUnitTest"
    assert_contains "$(plan_line "$out" "mob-android")" ":outpost-documents-provider:testDebugUnitTest"
    assert_contains "$(plan_line "$out" "mob-android")" ":outpost-push:testDebugUnitTest"
    assert_not_contains "$(plan_line "$out" "mob-android")" ":outpost-keyboard-shortcuts:testDebugUnitTest"
    git checkout -q -- mobile/modules/outpost-auth-store/android/src/test/AuthTest.kt

    printf '// no-test module edit\n' >>mobile/modules/outpost-keyboard-shortcuts/android/src/main/Keys.kt
    out=$(
        JAVA_HOME="$t/missing-jdk" \
        ANDROID_HOME="" \
        ANDROID_SDK_ROOT="" \
        PATH="$t/bin:$PATH" \
        "$script" --list main 2>&1
    )
    assert_not_contains "$out" "WARNING:"
    assert_contains "$(plan_line "$out" "mob-android")" "(skip: no affected Android JVM modules)"
    git checkout -q -- mobile/modules/outpost-keyboard-shortcuts/android/src/main/Keys.kt

    # 5. Other root testdata/* files outside testdata/drive-offline-contract/ still fail closed to full Go.
    mkdir -p testdata/other
    printf 'fixture\n' >testdata/other/sample.txt
    out=$("$script" --list main 2>&1)
    assert_contains "$(plan_line "$out" "go-test")" "./internal/backup"
    assert_contains "$(plan_line "$out" "go-app")" "./internal/app"
    rm -rf testdata/other
}

lint
run test_go_changes_and_direct_reverse_deps
run test_test_only_reverse_deps
run test_migrations_include_internal_db_tree
run test_8ac37dd5_replay_contacts_selects_drafts
run test_pillar_mappings_and_unknown_dir_warning
run test_e2e_harness_and_package_json_select_all
run test_missing_v1_tag_fails_oasdiff_and_continues
run test_docs_only_diff
run test_single_surface_fast_skips
run test_ancestor_warning
run test_execution_reuses_binary_and_runs_all_steps_on_failure
run test_usage_unknown_ref_and_subdirectory
run test_packages_and_mobile_mappings
run test_unmapped_and_shared_plumbing_fail_closed
run test_mobile_integration_selection_and_binary_reuse
run test_drive_selection_and_execution
run test_mobile_swift_selection_and_execution
run test_targeted_e2e_repeat_and_override
run test_spec_1530_cd_and_updates_mappings
run test_verified_docs_and_dynamic_scripts_coverage
run test_spec_1528_hygiene_tray_script_and_linter_routing
run test_drive_offline_contract_and_android_jvm_step
wait_all

if ((failures > 0)); then
    printf '%d pre-pr test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "pre-pr tests passed"
