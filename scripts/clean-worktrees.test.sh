#!/usr/bin/env bash
# Exercises scripts/clean-worktrees against temporary repositories with a
# local `origin` and a stand-in for `gh`, so it needs no network and no
# GitHub login. Run with `make test-clean-worktrees`.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/clean-worktrees"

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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/clean-worktrees-test.XXXXXX")
scratch=$(cd -- "$scratch" && pwd -P)
trap 'rm -rf -- "$scratch"' EXIT
failures=0
current=""

# Answers `gh issue view <n> ...` from the file $GH_ISSUES, one issue a line:
# "<n> OPEN|CLOSED [labels]". An issue that is not listed fails, as it does
# when gh is logged out.
mkdir -p "$scratch/bin"
cat >"$scratch/bin/gh" <<'EOF'
#!/usr/bin/env bash
[[ ${1:-} == issue && ${2:-} == view ]] || exit 2
while read -r n state labels; do
    if [[ $n == "$3" ]]; then
        printf '%s %s\n' "$state" "$labels"
        exit 0
    fi
done <"$GH_ISSUES"
exit 1
EOF
chmod +x "$scratch/bin/gh"
export PATH="$scratch/bin:$PATH"
# Keeps the default live checkout path away from the real one.
export HOME="$scratch/home"
mkdir -p "$HOME"
unset OUTPOST_LIVE_CHECKOUT

fail() {
    printf 'FAIL %s: %s\n' "$current" "$*" >&2
    return 1
}

assert_contains() {
    [[ $1 == *"$2"* ]] || fail "expected output to contain '$2'; got: $1"
}

assert_kept() {
    [[ -d $1 ]] || fail "worktree $1 was removed"
    git -C "$t/repo" show-ref --verify --quiet "refs/heads/$2" || fail "branch $2 was deleted"
}

assert_removed() {
    [[ ! -e $1 ]] || fail "worktree $1 is still there"
    if git -C "$t/repo" show-ref --verify --quiet "refs/heads/$2"; then
        fail "branch $2 is still there"
    fi
}

# origin.git with master, and repo as the main checkout of a clone.
new_repo() {
    t="$scratch/$current"
    mkdir -p "$t"
    export GH_ISSUES="$t/issues"
    : >"$GH_ISSUES"
    git init -q --bare -b master "$t/origin.git"
    git clone -q "$t/origin.git" "$t/repo" 2>/dev/null
    cd "$t/repo"
    git config user.email test@example.test
    git config user.name Test
    git config commit.gpgsign false
    printf '/data/\nweb/node_modules/\n' >.gitignore
    echo base >file.txt
    mkdir web
    echo "{}" >web/package.json
    git add -A
    git commit -q -m base
    git push -q origin master
}

# worktree <name> <branch>: a worktree at $t/<name> on a new branch with one
# commit of its own.
worktree() {
    git -C "$t/repo" worktree add -q "$t/$1" -b "$2" origin/master
    echo "$2" >"$t/$1/$1.txt"
    git -C "$t/$1" add -A
    git -C "$t/$1" commit -q -m "$2"
}

# land <branch> <remote branch>: puts the branch's commits on origin.
land() {
    git -C "$t/repo" push -q origin "$1:refs/heads/$2"
}

issue() {
    printf '%s\n' "$*" >>"$GH_ISSUES"
}

run() {
    current=$1
    local status
    printf '... %s\n' "$current"
    # Outside a condition, so errexit stays active inside the test.
    set +e
    (
        set -e
        "$current"
    )
    status=$?
    set -e
    if ((status != 0)); then
        printf 'FAIL %s\n' "$current" >&2
        failures=$((failures + 1))
    fi
}

test_dry_run_lists_and_removes_nothing() {
    new_repo
    worktree finished feat/11-finished
    land feat/11-finished spec/1-big
    issue 11 OPEN ready-for-agent,on-spec-branch
    out=$("$script")
    assert_contains "$out" "remove  $t/finished  [feat/11-finished]  #11 on-spec-branch, on origin/spec/1-big"
    assert_contains "$out" "keep    $t/repo  [master]  the main checkout"
    assert_contains "$out" "Dry run: nothing was removed. --apply would remove 1 worktree(s)"
    assert_kept "$t/finished" feat/11-finished
}

test_apply_removes_finished_worktrees() {
    new_repo
    worktree labelled feat/11-labelled
    land feat/11-labelled spec/1-big
    issue 11 OPEN on-spec-branch
    worktree closed fix/12-closed
    land fix/12-closed master
    issue 12 CLOSED
    # Its own remote branch must survive.
    land feat/11-labelled feat/11-labelled
    out=$("$script" --apply)
    assert_contains "$out" "Removed 2 worktree(s) with their branches, and 0 other branch(es)."
    assert_removed "$t/labelled" feat/11-labelled
    assert_removed "$t/closed" fix/12-closed
    git ls-remote --exit-code origin refs/heads/feat/11-labelled >/dev/null ||
        fail "the remote branch was deleted"
}

test_keeps_dirty_worktrees() {
    new_repo
    worktree edited feat/11-edited
    land feat/11-edited master
    issue 11 CLOSED
    echo more >>"$t/edited/file.txt"
    worktree untracked feat/12-untracked
    land feat/12-untracked master
    issue 12 CLOSED
    echo new >"$t/untracked/new.txt"
    out=$("$script" --apply)
    assert_contains "$out" "keep    $t/edited  [feat/11-edited]  has uncommitted or untracked files"
    assert_contains "$out" "keep    $t/untracked  [feat/12-untracked]  has uncommitted or untracked files"
    assert_kept "$t/edited" feat/11-edited
    assert_kept "$t/untracked" feat/12-untracked
}

test_keeps_unmerged_worktree() {
    new_repo
    worktree unmerged feat/11-unmerged
    issue 11 CLOSED
    out=$("$script" --apply)
    assert_contains "$out" "keep    $t/unmerged  [feat/11-unmerged]  has commits that are not on origin/master or an origin/spec branch"
    assert_kept "$t/unmerged" feat/11-unmerged
}

test_keeps_unfinished_ticket() {
    new_repo
    # Just cut, no commits yet: clean and "merged", but the ticket is open.
    git worktree add -q "$t/fresh" -b feat/11-fresh origin/master
    issue 11 OPEN ready-for-agent
    out=$("$script" --apply)
    assert_contains "$out" "keep    $t/fresh  [feat/11-fresh]  #11 is open and not labelled on-spec-branch"
    assert_kept "$t/fresh" feat/11-fresh
}

test_keeps_ticket_gh_cannot_read() {
    new_repo
    worktree unknown feat/11-unknown
    land feat/11-unknown master
    out=$("$script" --apply)
    assert_contains "$out" "keep    $t/unknown  [feat/11-unknown]  could not read #11 with gh"
    assert_kept "$t/unknown" feat/11-unknown
}

test_keeps_locked_worktree() {
    new_repo
    worktree locked feat/11-locked
    land feat/11-locked master
    issue 11 CLOSED
    git worktree lock "$t/locked"
    out=$("$script" --apply)
    assert_contains "$out" "keep    $t/locked  [feat/11-locked]  locked"
    assert_kept "$t/locked" feat/11-locked
}

test_keeps_live_checkout() {
    new_repo
    worktree live feat/11-live
    land feat/11-live master
    issue 11 CLOSED
    out=$(OUTPOST_LIVE_CHECKOUT="$t/live" "$script" --apply)
    assert_contains "$out" "keep    $t/live  [feat/11-live]  the live checkout"
    assert_kept "$t/live" feat/11-live

    # Without the setting it is ~/outpost-live, here on a detached HEAD.
    git worktree add -q --detach "$HOME/outpost-live" origin/master
    out=$("$script" --apply)
    assert_contains "$out" "keep    $HOME/outpost-live  [no branch]  the live checkout"
    [[ -d $HOME/outpost-live ]] || fail "the default live checkout was removed"
    git worktree remove "$HOME/outpost-live"
}

test_keeps_the_worktree_it_runs_from() {
    new_repo
    worktree here feat/11-here
    land feat/11-here master
    issue 11 CLOSED
    out=$(cd "$t/here" && "$script" --apply)
    assert_contains "$out" "keep    $t/here  [feat/11-here]  this script is running from it"
    assert_kept "$t/here" feat/11-here
}

test_keeps_detached_worktree() {
    new_repo
    git worktree add -q --detach "$t/detached" origin/master
    out=$("$script" --apply)
    assert_contains "$out" "keep    $t/detached  [no branch]  no branch checked out"
    [[ -d $t/detached ]] || fail "the detached worktree was removed"
}

test_keeps_worktree_holding_data() {
    new_repo
    worktree data feat/11-data
    land feat/11-data master
    issue 11 CLOSED
    mkdir "$t/data/data"
    echo rows >"$t/data/data/outpost.db"
    worktree built feat/12-built
    land feat/12-built master
    issue 12 CLOSED
    mkdir -p "$t/built/web/node_modules/pkg"
    echo code >"$t/built/web/node_modules/pkg/index.js"
    out=$("$script" --apply)
    assert_contains "$out" "keep    $t/data  [feat/11-data]  holds ignored files that are not build output: data/"
    assert_kept "$t/data" feat/11-data
    assert_removed "$t/built" feat/12-built
}

test_named_branch_skips_only_the_ticket_check() {
    new_repo
    # Issue 1 is the spec, still open.
    issue 1 OPEN
    worktree review fix/1-spec-review
    land fix/1-spec-review spec/1-big
    worktree notes notes
    land notes master
    worktree dirty fix/1-dirty
    land fix/1-dirty spec/2-other
    echo more >>"$t/dirty/file.txt"
    worktree unmerged fix/1-unmerged

    out=$("$script" --apply)
    assert_contains "$out" "keep    $t/review  [fix/1-spec-review]  #1 is open and not labelled on-spec-branch"
    assert_contains "$out" "keep    $t/notes  [notes]  its branch names no ticket"
    assert_kept "$t/review" fix/1-spec-review
    assert_kept "$t/notes" notes

    out=$("$script" --apply fix/1-spec-review notes fix/1-dirty fix/1-unmerged)
    assert_contains "$out" "remove  $t/review  [fix/1-spec-review]  named, on origin/spec/1-big"
    assert_removed "$t/review" fix/1-spec-review
    assert_removed "$t/notes" notes
    assert_contains "$out" "keep    $t/dirty  [fix/1-dirty]  has uncommitted or untracked files"
    assert_contains "$out" "keep    $t/unmerged  [fix/1-unmerged]  has commits that are not on"
    assert_kept "$t/dirty" fix/1-dirty
    assert_kept "$t/unmerged" fix/1-unmerged
}

test_spec_worktree_waits_for_master_and_its_issue() {
    new_repo
    worktree spec spec/1-big
    land spec/1-big spec/1-big
    issue 1 CLOSED
    out=$("$script" --apply)
    assert_contains "$out" "keep    $t/spec  [spec/1-big]  not merged into origin/master"
    assert_kept "$t/spec" spec/1-big

    # Merged, but the spec is open: the branch was cut again for more tickets.
    land spec/1-big master
    : >"$GH_ISSUES"
    issue 1 OPEN
    out=$("$script" --apply)
    assert_contains "$out" "keep    $t/spec  [spec/1-big]  #1 is open"
    assert_kept "$t/spec" spec/1-big

    : >"$GH_ISSUES"
    issue 1 CLOSED
    out=$("$script" --apply)
    assert_contains "$out" "remove  $t/spec  [spec/1-big]  #1 closed, on origin/master"
    assert_removed "$t/spec" spec/1-big
}

test_deletes_finished_branches_without_a_worktree() {
    new_repo
    worktree a feat/11-finished
    land feat/11-finished master
    issue 11 CLOSED
    worktree b feat/12-unfinished
    land feat/12-unfinished master
    issue 12 OPEN
    worktree c feat/13-unmerged
    issue 13 CLOSED
    worktree d notes
    land notes master
    for name in a b c d; do git worktree remove --force "$t/$name"; done

    out=$("$script")
    assert_contains "$out" "delete  branch feat/11-finished  #11 closed, on origin/master"
    assert_contains "$out" "--apply would remove 0 worktree(s) with their branches, and 1 other branch(es)."
    git show-ref --verify --quiet refs/heads/feat/11-finished || fail "the dry run deleted a branch"

    out=$("$script" --apply)
    assert_contains "$out" "Removed 0 worktree(s) with their branches, and 1 other branch(es)."
    if git show-ref --verify --quiet refs/heads/feat/11-finished; then
        fail "feat/11-finished is still there"
    fi
    for branch in feat/12-unfinished feat/13-unmerged notes master; do
        git show-ref --verify --quiet "refs/heads/$branch" || fail "branch $branch was deleted"
    done
}

test_forgets_a_worktree_whose_folder_is_gone() {
    new_repo
    worktree gone feat/11-gone
    land feat/11-gone master
    issue 11 CLOSED
    # The test's own scratch folder, removed the way a person would.
    mv "$t/gone" "$t/elsewhere"
    out=$("$script" --apply)
    assert_contains "$out" "prune   $t/gone  [feat/11-gone]  its folder is gone"
    assert_contains "$out" "delete  branch feat/11-gone  #11 closed, on origin/master"
    if git show-ref --verify --quiet refs/heads/feat/11-gone; then
        fail "feat/11-gone is still there"
    fi
    if git worktree list --porcelain | grep -q "^worktree $t/gone\$"; then
        fail "the gone worktree is still registered"
    fi
}

test_rejects_unknown_branch_and_master() {
    new_repo
    if out=$("$script" --apply no-such-branch 2>&1); then
        fail "expected failure for an unknown branch; got: $out"
    fi
    assert_contains "$out" "no local branch named no-such-branch"
    if out=$("$script" --apply master 2>&1); then
        fail "expected failure for master; got: $out"
    fi
    assert_contains "$out" "master is never removed"
}

lint
run test_dry_run_lists_and_removes_nothing
run test_apply_removes_finished_worktrees
run test_keeps_dirty_worktrees
run test_keeps_unmerged_worktree
run test_keeps_unfinished_ticket
run test_keeps_ticket_gh_cannot_read
run test_keeps_locked_worktree
run test_keeps_live_checkout
run test_keeps_the_worktree_it_runs_from
run test_keeps_detached_worktree
run test_keeps_worktree_holding_data
run test_named_branch_skips_only_the_ticket_check
run test_spec_worktree_waits_for_master_and_its_issue
run test_deletes_finished_branches_without_a_worktree
run test_forgets_a_worktree_whose_folder_is_gone
run test_rejects_unknown_branch_and_master

if ((failures > 0)); then
    printf '%d clean-worktrees test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "clean-worktrees tests passed"
