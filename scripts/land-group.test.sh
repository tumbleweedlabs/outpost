#!/usr/bin/env bash
# Exercises scripts/land-group against a temporary repository with a local
# bare remote, a stubbed gh and a stubbed sqlc on PATH. Run with
# `make check-land-group`.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/land-group"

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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/land-group-test.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
real_go=$(command -v go)
export REAL_GO=$real_go
failures=0
current=""

fail() {
    printf 'FAIL %s: %s\n' "$current" "$*" >&2
    failures=$((failures + 1))
    return 1
}

assert_eq() {
    [[ $1 == "$2" ]] || fail "expected '$2', got '$1'${3:+ ($3)}"
}

assert_contains() {
    [[ $1 == *"$2"* ]] || fail "expected output to contain '$2'; got: $1"
}

# Writes a Makefile with tab-indented recipes from lines that start with '>'.
write_makefile() {
    sed 's/^>/\t/' >Makefile
}

write_stubs() {
    mkdir -p "$t/bin" "$t/gh/issues" "$t/gh/prs" "$t/gh/checks" "$t/gh/runs"
    cat >"$t/bin/gh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
s=$GH_STUB
printf '%s\n' "$*" >>"$s/calls"
flag() {
    local name=$1
    shift
    while (($#)); do
        if [[ $1 == "$name" ]]; then
            printf '%s' "$2"
            return
        fi
        shift
    done
}
case "$1 $2" in
"api "*)
    cat "$s/issues/${2##*/}.json"
    ;;
"repo view")
    echo '{"nameWithOwner":"test/outpost"}'
    ;;
"pr create")
    n=$(cat "$s/next-pr" 2>/dev/null || echo 300)
    echo $((n + 1)) >"$s/next-pr"
    jq -n --arg head "$(flag --head "$@")" --arg title "$(flag --title "$@")" \
        --rawfile body "$(flag --body-file "$@")" \
        '{state:"OPEN", head:$head, title:$title, body:$body}' >"$s/prs/$n.json"
    echo "https://github.com/test/outpost/pull/$n"
    ;;
"pr edit")
    jq --arg title "$(flag --title "$@")" --rawfile body "$(flag --body-file "$@")" \
        '.title = $title | .body = $body' "$s/prs/$3.json" >"$s/prs/$3.tmp"
    mv "$s/prs/$3.tmp" "$s/prs/$3.json"
    ;;
"pr view")
    pr="$s/prs/$3.json"
    head=$(jq -r .head "$pr")
    oid=$(git ls-remote "$GH_REMOTE" "refs/heads/$head" | cut -f1)
    jq --arg oid "$oid" --arg n "$3" \
        '{number:($n|tonumber), state, headRefOid:(if .state == "MERGED" then .headRefOid else $oid end),
          mergeCommit, mergedAt, url:("https://github.com/test/outpost/pull/" + $n)}' "$pr"
    ;;
"pr checks")
    if [[ -f $s/checks/$3.json ]]; then
        cat "$s/checks/$3.json"
    else
        echo '[{"name":"go","bucket":"pass","link":"https://github.com/test/outpost/actions/runs/70/job/1"},
               {"name":"contract","bucket":"pass","link":"https://github.com/test/outpost/actions/runs/70/job/2"}]'
    fi
    ;;
"pr merge")
    pr="$s/prs/$3.json"
    head=$(jq -r .head "$pr")
    work=$(mktemp -d)
    git clone --quiet "$GH_REMOTE" "$work"
    oid=$(git -C "$work" rev-parse "origin/$head")
    git -C "$work" merge --quiet --no-ff -m "Merge pull request #$3 from $head" "origin/$head"
    git -C "$work" push --quiet origin master ":$head"
    sha=$(git -C "$work" rev-parse HEAD)
    rm -rf "$work"
    jq --arg sha "$sha" --arg oid "$oid" \
        '.state = "MERGED" | .headRefOid = $oid | .mergeCommit = {oid:$sha} | .mergedAt = "2026-11-29T00:00:00Z"' \
        "$pr" >"$pr.tmp"
    mv "$pr.tmp" "$pr"
    for n in $(jq -r .body "$pr" | sed -n 's/^Closes #\([0-9]*\)$/\1/p'); do
        jq '.state = "closed"' "$s/issues/$n.json" >"$s/issues/$n.tmp"
        mv "$s/issues/$n.tmp" "$s/issues/$n.json"
    done
    ;;
"run view")
    cat "$s/runs/$3.log"
    ;;
"run rerun") ;;
*)
    echo "gh stub: unsupported: $*" >&2
    exit 1
    ;;
esac
STUB
    # Stands in for sqlc: regenerates internal/db/sqlcgen from the query files.
    cat >"$t/bin/go" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
if [[ ${1:-} == run && ${2:-} == github.com/sqlc-dev/sqlc/cmd/sqlc@* ]]; then
    mkdir -p internal/db/sqlcgen
    cat internal/db/queries/*.sql >internal/db/sqlcgen/queries.txt
    exit 0
fi
exec "$REAL_GO" "$@"
STUB
    chmod +x "$t/bin/gh" "$t/bin/go"
}

issue() {
    local n=$1 title=$2 state=${3:-open} subs=${4:-0}
    jq -n --argjson n "$n" --arg title "$title" --arg state "$state" --argjson subs "$subs" \
        '{number:$n, title:$title, state:$state, sub_issues_summary:{total:$subs}}' >"$t/gh/issues/$n.json"
}

# Creates a fresh temporary repository, remote and landing claim in $t.
setup() {
    current=$1
    t="$scratch/$1"
    mkdir -p "$t/wt"
    write_stubs
    export GH_STUB="$t/gh" GH_REMOTE="$t/remote.git" LAND_GROUP_WORKTREE_ROOT="$t/wt"
    export PATH="$t/bin:$base_path" PREFLIGHT_RUNS="$t/preflight-runs"
    export GIT_CONFIG_GLOBAL="$t/gitconfig" GIT_CONFIG_NOSYSTEM=1
    git config --global user.name "Land Test"
    git config --global user.email "land@example.invalid"
    git config --global init.defaultBranch master
    git init --quiet --bare "$t/remote.git"
    git init --quiet "$t/main"
    cd "$t/main"
    mkdir -p api/endpoints internal/db/queries internal/db/sqlcgen calc
    write_makefile <<'MAKE'
.PHONY: generate-openapi preflight ci-go
generate-openapi:
>{ echo base; cat api/endpoints/*.txt 2>/dev/null; } >api/openapi.json
preflight:
>echo run >>"$(PREFLIGHT_RUNS)"
>go test -json ./...
ci-go:
>go test -json ./...
MAKE
    touch api/endpoints/.keep
    echo base >api/openapi.json
    echo "-- base" >internal/db/queries/base.sql
    cp internal/db/queries/base.sql internal/db/sqlcgen/queries.txt
    echo "module example.com/landtest" >go.mod
    echo "go 1.21" >>go.mod
    printf 'package calc\n\nfunc Add(a, b int) int { return a + b }\n' >calc/calc.go
    printf 'package calc\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) {\n\tif Add(1, 1) != 2 {\n\t\tt.Fatal("add")\n\t}\n}\n' >calc/calc_test.go
    echo "line one" >README.txt
    git add -A
    git commit --quiet -m "Initial"
    git remote add origin "$t/remote.git"
    git push --quiet -u origin master
    landing="$(git rev-parse --path-format=absolute --git-common-dir)/outpost-landing"
    mkdir -p "$landing/active-owner"
    echo test-owner >"$landing/active-owner/identity"
}

# ticket <issue> <title> <command>: commits a ticket in its own worktree.
ticket() {
    local n=$1 title=$2 change=$3
    issue "$n" "$title"
    git -C "$t/main" worktree add --quiet -b "feat/$n" "$t/ticket-$n" origin/master
    (cd "$t/ticket-$n" && eval "$change" && git add -A && git commit --quiet -m "$title")
}

ack() {
    local n=$1
    shift
    "$script" ack "$n" --worktree "$t/ticket-$n" --test "make -j2 preflight" passed \
        --review "1 finding, fixed" "$@" >/dev/null
}

ticket_field() {
    jq -r "$2" "$landing/tickets/$1.json"
}

group_field() {
    jq -r "$2" "$landing/groups/$1.json"
}

# Oldest first.
first_parent_subjects() {
    git -C "$t/wt/main-land-$1" log --first-parent --reverse --format=%s "origin/master..land/$1"
}

pids=()
names=()

run() {
    local name=$1
    names+=("$name")
    (
        set -e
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

test_dependency_order() {
    setup dependency_order
    ticket 11 "Show contact photos" 'echo photos >photos.txt'
    ticket 12 "Contact groups" 'echo groups >groups.txt'
    ticket 13 "Contact search" 'echo search >search.txt'
    ack 11 --depends 12
    ack 12
    ack 13 --depends 99
    issue 99 "Unfinished dependency"

    local listing
    listing=$("$script" list)
    assert_contains "$listing" "#11"
    assert_eq "$(grep -c 'eligible' <<<"$listing")" 2 "#11 and #12 eligible, #13 blocked"
    assert_contains "$(grep '#13' <<<"$listing")" "blocked"

    if "$script" assemble 1 12 13 2>"$t/err"; then
        fail "assemble accepted #13 with open dependency #99"
    fi
    assert_contains "$(cat "$t/err")" "#99"

    "$script" assemble 1 11 12 >/dev/null
    assert_eq "$(first_parent_subjects 1 | tr '\n' '|')" "Land #12: Contact groups|Land #11: Show contact photos|"
    local body
    body=$(git -C "$t/wt/main-land-1" log -1 --format=%B "land/1")
    assert_contains "$body" "Closes #11"
    assert_eq "$(ticket_field 11 .state)" grouped
    assert_eq "$(group_field 1 '.tickets | join(",")')" "12,11"
}

# Each ticket adds an endpoint and a query, then regenerates both contracts
# as a worker would, so the generated files conflict between tickets.
generated_change() {
    printf 'echo %s >api/endpoints/%s.txt && make -s generate-openapi && echo "-- %s" >internal/db/queries/%s.sql && go run github.com/sqlc-dev/sqlc/cmd/sqlc@v1.31.1 generate' \
        "$1" "$1" "$1" "$1"
}

test_generated_conflicts() {
    setup generated_conflicts
    ticket 21 "Calendar subscriptions" "$(generated_change subscriptions)"
    ticket 22 "Contact search" "$(generated_change search)"
    ack 21 --review "1 finding; fixes #5 in passing"
    ack 22

    "$script" assemble 2 21 22 >/dev/null
    local wt="$t/wt/main-land-2"
    assert_eq "$(tr '\n' ' ' <"$wt/api/openapi.json")" "base search subscriptions "
    assert_eq "$(tr '\n' ' ' <"$wt/internal/db/sqlcgen/queries.txt")" "-- base -- search -- subscriptions "
    assert_eq "$(git -C "$wt" status --porcelain)" ""
    local body
    body=$(git -C "$wt" log -1 --format=%B)
    assert_contains "$body" "Land #22: Contact search"
    assert_contains "$body" "Regenerated api/openapi.json internal/db/sqlcgen/queries.txt."
    assert_eq "$(sed '/^$/d' <<<"$body" | tail -n 1)" "Closes #22"
    assert_eq "$(git -C "$wt" rev-parse HEAD^2)" "$(ticket_field 22 .reviewed_sha)"
    assert_eq "$(group_field 2 .state)" assembled

    "$script" verify 2 >/dev/null
    "$script" publish 2 >/dev/null
    local pr_body
    pr_body=$(jq -r .body "$GH_STUB/prs/$(group_field 2 .pr).json")
    assert_eq "$(grep '^Closes #' <<<"$pr_body" | tr '\n' '|')" "Closes #21|Closes #22|"
    assert_contains "$pr_body" "fixes issue #5"
    assert_eq "$(jq -r .title "$GH_STUB/prs/$(group_field 2 .pr).json")" "Land #21, #22"
}

test_other_conflict_stops() {
    setup other_conflict
    ticket 31 "Rename the README line" 'echo "line from 31" >README.txt'
    ticket 32 "Reword the README line" 'echo "line from 32" >README.txt'
    ticket 33 "Unrelated change" 'echo unrelated >unrelated.txt'
    ack 31
    ack 32
    ack 33

    local status=0
    "$script" assemble 3 31 32 33 >/dev/null 2>"$t/err" || status=$?
    assert_eq "$status" 2 "conflict stops with status 2"
    assert_contains "$(cat "$t/err")" "README.txt"
    local wt="$t/wt/main-land-3"
    git -C "$wt" rev-parse --quiet --verify MERGE_HEAD >/dev/null || fail "merge left for the owner"
    assert_eq "$(group_field 3 '.conflict.files | join(",")')" README.txt
    assert_eq "$(group_field 3 '.merges | keys | join(",")')" 31

    # The owner resolves by hand and continues with the remaining tickets.
    echo "line from both" >"$wt/README.txt"
    git -C "$wt" add README.txt
    git -C "$wt" commit --quiet -m "Land #32: Reword the README line" -m "Closes #32"
    "$script" assemble 3 --continue >/dev/null
    assert_eq "$(group_field 3 '.merges | keys | join(",")')" "31,32,33"
    assert_eq "$(group_field 3 .state)" assembled

    # Ejecting instead returns the ticket and rebuilds the group without it.
    "$script" eject 3 32 --reason "README conflict with #31" >/dev/null
    assert_eq "$(ticket_field 32 .state)" returned
    assert_eq "$(ticket_field 32 .returned.reason)" "README conflict with #31"
    assert_eq "$(first_parent_subjects 3 | tr '\n' '|')" "Land #31: Rename the README line|Land #33: Unrelated change|"
    assert_eq "$(cat "$wt/README.txt")" "line from 31"
}

broken_test='printf "package calc\n\nimport \"testing\"\n\nfunc TestBroken(t *testing.T) {\n\tt.Fatal(\"broken: want 2, got 3\")\n}\n" >calc/broken_test.go'

test_bisect_ejects() {
    setup bisect_ejects
    ticket 41 "Harmless docs" 'echo docs >docs.txt'
    ticket 42 "Break calc" "$broken_test"
    ticket 43 "Depends on the break" 'echo after >after.txt'
    ticket 44 "Independent" 'echo independent >independent.txt'
    ack 41
    ack 42
    ack 43 --depends 42
    ack 44
    "$script" assemble 4 41 42 43 44 >/dev/null

    local status=0
    "$script" verify 4 >/dev/null 2>&1 || status=$?
    assert_eq "$status" 2 "failed preflight stops for bisect"
    assert_eq "$(group_field 4 .verify.result)" failed

    "$script" bisect 4 >"$t/out" 2>&1 || fail "bisect: $(cat "$t/out")"
    assert_eq "$(ticket_field 42 .state)" returned
    assert_contains "$(ticket_field 42 .returned.assertion)" "broken: want 2, got 3"
    [[ -f $(ticket_field 42 .returned.log) ]] || fail "returned log exists"
    assert_eq "$(ticket_field 43 .state)" waiting "dependent goes back to the queue"
    assert_eq "$(group_field 4 '.tickets | join(",")')" "41,44"
    assert_eq "$(first_parent_subjects 4 | tr '\n' '|')" "Land #41: Harmless docs|Land #44: Independent|"
    assert_eq "$(group_field 4 .state)" assembled
    "$script" verify 4 >/dev/null || fail "reassembled group passes preflight"
}

test_bisect_flaky() {
    setup bisect_flaky
    ticket 45 "Harmless" 'echo harmless >harmless.txt'
    ack 45
    "$script" assemble 4 45 >/dev/null
    printf '%s\n' '{"Time":"2026-11-28T00:00:00Z","Action":"fail","Package":"example.com/landtest/calc","Test":"TestAdd","Elapsed":0.1}' >"$t/flaky.log"

    local status=0
    "$script" bisect 4 --log "$t/flaky.log" >"$t/out" 2>&1 || status=$?
    assert_eq "$status" 2
    assert_contains "$(cat "$t/out")" "flaky"
    assert_eq "$(group_field 4 .classification.kind)" flaky
    assert_eq "$(ticket_field 45 .state)" grouped
}

preflight_runs() {
    wc -l <"$PREFLIGHT_RUNS" | tr -d ' '
}

test_pipelined_refresh() {
    setup pipelined_refresh
    ticket 51 "First group" 'echo first >first.txt'
    ticket 52 "Second group" 'echo second >second.txt'
    ack 51 --parent 227
    ack 52 --depends 51 --pr 220
    "$script" assemble 5 51 >/dev/null
    "$script" verify 5 >/dev/null
    "$script" publish 5 >/dev/null
    local pr5
    pr5=$(group_field 5 .pr)
    assert_contains "$(jq -r .body "$GH_STUB/prs/$pr5.json")" "Part of #227"

    # The next group builds on land/5 while it waits for CI.
    "$script" assemble 6 --base land/5 52 >/dev/null
    "$script" verify 6 >/dev/null
    local status=0
    "$script" publish 6 >/dev/null 2>&1 || status=$?
    assert_eq "$status" 2 "cannot publish before the base group merges"

    "$script" merge 5 >/dev/null
    assert_eq "$(ticket_field 51 .state)" merged
    assert_eq "$(ticket_field 51 .merged_sha)" "$(git -C "$t/main" ls-remote origin refs/heads/master | cut -f1)"
    [[ ! -d $t/wt/main-land-5 ]] || fail "group worktree removed after merge"

    # Merging master changes no file, so the earlier preflight still applies.
    local before
    before=$(preflight_runs)
    "$script" refresh 6 >"$t/out"
    assert_contains "$(cat "$t/out")" "reusing"
    assert_eq "$(preflight_runs)" "$before" "preflight not rerun for an unchanged tree"
    local pr6 body
    pr6=$(group_field 6 .pr)
    body=$(jq -r .body "$GH_STUB/prs/$pr6.json")
    assert_eq "$(jq -r .title "$GH_STUB/prs/$pr6.json")" "Land #52"
    assert_contains "$body" "Reused after refresh"
    assert_contains "$body" "Ticket PR: #220"
    assert_eq "$(grep -c '^Closes #' <<<"$body")" 1
    assert_eq "$(group_field 6 '.extra_runs | length')" 0

    # Another change on master alters the tree, so preflight runs again.
    (cd "$t/main" && git pull --quiet origin master && echo other >other.txt && git add other.txt &&
        git commit --quiet -m "Other work" && git push --quiet origin master)
    "$script" refresh 6 >"$t/out"
    assert_eq "$(preflight_runs)" "$((before + 1))" "preflight reruns for a changed tree"
    assert_eq "$(group_field 6 '.extra_runs | length')" 1
    assert_contains "$(group_field 6 '.extra_runs[0].reason')" "refreshed onto master"

    "$script" merge 6 >/dev/null
    assert_eq "$(jq -r .state "$GH_STUB/issues/52.json")" closed
}

test_hosted_infrastructure() {
    setup hosted_infrastructure
    ticket 61 "Harmless" 'echo harmless >harmless.txt'
    ack 61
    "$script" assemble 7 61 >/dev/null
    "$script" verify 7 >/dev/null
    "$script" publish 7 >/dev/null
    local pr
    pr=$(group_field 7 .pr)
    echo '[{"name":"go","bucket":"fail","link":"https://github.com/test/outpost/actions/runs/81/job/1"},
           {"name":"contract","bucket":"pass","link":"https://github.com/test/outpost/actions/runs/81/job/2"}]' \
        >"$GH_STUB/checks/$pr.json"
    echo "go  Run make ci-go  The runner has received a shutdown signal." >"$GH_STUB/runs/81.log"

    local status=0
    "$script" merge 7 >/dev/null 2>&1 || status=$?
    assert_eq "$status" 2 "merge stops on a failed check"

    "$script" bisect 7 >"$t/out" 2>&1 || fail "bisect: $(cat "$t/out")"
    assert_contains "$(cat "$t/out")" "infrastructure"
    assert_contains "$(cat "$GH_STUB/calls")" "run rerun 81 --failed"
    assert_eq "$(group_field 7 '.extra_runs | length')" 1
    status=0
    "$script" bisect 7 >/dev/null 2>&1 || status=$?
    assert_eq "$status" 2 "only one infrastructure rerun per candidate"
}

test_default_selection() {
    setup default_selection
    ticket 81 "Needs 82" 'echo 81 >81.txt'
    ticket 82 "Base for 81" 'echo 82 >82.txt'
    ticket 83 "Third" 'echo 83 >83.txt'
    ticket 84 "Fourth" 'echo 84 >84.txt'
    ticket 85 "Fifth" 'echo 85 >85.txt'
    ack 81 --depends 82
    ack 82
    ack 83
    ack 84
    ack 85
    "$script" assemble 8 >/dev/null
    assert_eq "$(group_field 8 '.tickets | join(",")')" "82,81,83,84"
    assert_eq "$(ticket_field 85 .state)" waiting

    # A ticket waiting on an open group joins only a group built on it.
    ticket 86 "After 81" 'echo 86 >86.txt'
    ack 86 --depends 81
    "$script" assemble 9 >/dev/null
    assert_eq "$(group_field 9 '.tickets | join(",")')" "85"
    "$script" eject 9 85 >/dev/null
    "$script" assemble 10 --base land/8 >/dev/null
    assert_eq "$(group_field 10 '.tickets | join(",")')" "86"
}

test_bisect_new_package() {
    setup bisect_new_package
    ticket 46 "Harmless" 'echo harmless >harmless.txt'
    ticket 47 "New failing package" \
        'mkdir -p newpkg && printf "package newpkg\n\nimport \"testing\"\n\nfunc TestNew(t *testing.T) {\n\tt.Fatal(\"new: boom\")\n}\n" >newpkg/new_test.go'
    ack 46
    ack 47
    "$script" assemble 4 46 47 >/dev/null
    "$script" verify 4 >/dev/null 2>&1 || true
    "$script" bisect 4 >"$t/out" 2>&1 || fail "bisect: $(cat "$t/out")"
    assert_eq "$(ticket_field 47 .state)" returned "the ticket that adds the failing package"
    assert_eq "$(ticket_field 46 .state)" grouped
    assert_contains "$(ticket_field 47 .returned.assertion)" "new: boom"
}

test_bisect_plan_parses_reporters() {
    setup bisect_plan
    ticket 48 "Harmless" 'echo harmless >harmless.txt'
    ack 48
    "$script" assemble 4 48 >/dev/null
    cat >"$t/hosted.log" <<'LOG'
contract	Run make ci-contract	2026-11-28T22:00:00Z  FAIL  src/contacts/search.test.ts > Contact search > ranks names
contract	Run make ci-contract	2026-11-28T22:00:01Z [1/64] e2e/smoke.e2e.ts:10:1 › signs in
contract	Run make ci-contract	2026-11-28T22:00:02Z [2/64] e2e/notes-styled.e2e.ts:20:1 › styles notes
contract	Run make ci-contract	2026-11-28T22:00:03Z   1) e2e/smoke.e2e.ts:3613:1 › authors a recurring series ───────
go	Run make ci-go	2026-11-28T22:00:04Z {"Time":"2026-11-28T22:00:04Z","Action":"fail","Package":"example.com/landtest/calc","Test":"TestAdd/sub","Elapsed":0.1}
go	Run make ci-go	2026-11-28T22:00:05Z {"Time":"2026-11-28T22:00:05Z","Action":"fail","Package":"example.com/landtest/calc","Elapsed":0.2}
LOG
    "$script" bisect 4 --log "$t/hosted.log" --plan >"$t/out"
    assert_eq "$(sed -n 's/^  //p' "$t/out" | tr '\t' ' ' | sort | tr '\n' '|')" \
        "e2e smoke.e2e.ts:3613|go-test example.com/landtest/calc TestAdd|vitest src/contacts/search.test.ts|"
}

# Acknowledgement order survives a clock that steps back, and ready_at stays
# fixed-width text.
test_ack_order_survives_clock_steps() {
    setup ack_order
    ticket 51 "First handoff" 'echo first >first.txt'
    ticket 52 "Second handoff" 'echo second >second.txt'
    ticket 53 "Third handoff" 'echo third >third.txt'
    LAND_GROUP_CLOCK_MS=1795920790099 ack 51
    LAND_GROUP_CLOCK_MS=1795920789500 ack 52
    ack 53
    assert_eq "$("$script" list | awk '$2 ~ /^#5[123]$/ {printf "%s,", $2}')" "#51,#52,#53,"
    assert_eq "$(ticket_field 51 .ready_at)" "2026-11-29T02:53:10.099Z"
    assert_eq "$(ticket_field 52 .ready_at)" "2026-11-29T02:53:10.100Z"
    [[ $(ticket_field 53 .ready_at) =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$ ]] ||
        fail "ready_at is not a fixed-width UTC timestamp: $(ticket_field 53 .ready_at)"
}

base_path=$PATH
lint
run test_dependency_order
run test_generated_conflicts
run test_other_conflict_stops
run test_bisect_ejects
run test_bisect_flaky
run test_pipelined_refresh
run test_hosted_infrastructure
run test_default_selection
run test_bisect_new_package
run test_bisect_plan_parses_reporters
run test_ack_order_survives_clock_steps
wait_all

if ((failures)); then
    printf '%d land-group test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "land-group tests passed"
