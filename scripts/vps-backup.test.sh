#!/usr/bin/env bash
# Exercises scripts/vps-backup with a stand-in for `docker`, so it needs no
# Docker, no VPS and no network. Run with `make test-vps-backup`.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/vps-backup"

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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/vps-backup-test.XXXXXX")
scratch=$(cd -- "$scratch" && pwd -P)
trap 'rm -rf -- "$scratch"' EXIT
failures=0
current=""

# A stand-in for docker that keeps its state in $DOCKER_STATE:
#   volumes/<name>      a volume that exists
#   containers/<id>     one line: "<running|exited> <image> <volume>"
#   log                 one line for each stop, start and run
# `docker run` writes the file named after -czf into the folder mounted at
# /backup, and fails without writing it when $DOCKER_RUN_FAILS is set. It
# also fails when a container is still running on the volume it mounts, as
# a backup taken from a live Instance would be wrong. `docker ps` fails when
# $DOCKER_PS_FAILS is set.
mkdir -p "$scratch/bin"
cat >"$scratch/bin/docker" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
state=$DOCKER_STATE
field() { cut -d' ' -f"$2" "$state/containers/$1"; }
set_status() { printf '%s %s %s\n' "$2" "$(field "$1" 2)" "$(field "$1" 3)" >"$state/containers/$1"; }
case $1 in
volume)
    [[ $2 == inspect && -e $state/volumes/$3 ]]
    ;;
ps)
    [[ -z ${DOCKER_PS_FAILS:-} ]] || exit 1
    all=0 volume=""
    shift
    while (($# > 0)); do
        case $1 in
        --all) all=1 ;;
        --quiet) ;;
        --filter) volume=${2#volume=}; shift ;;
        *) exit 2 ;;
        esac
        shift
    done
    for file in "$state"/containers/*; do
        [[ -e $file ]] || continue
        id=$(basename "$file")
        [[ $(field "$id" 3) == "$volume" ]] || continue
        if ((all)) || [[ $(field "$id" 1) == running ]]; then
            echo "$id"
        fi
    done
    ;;
inspect)
    [[ $2 == --format && -e $state/containers/$4 ]] || exit 1
    case $3 in
    '{{.Image}}') field "$4" 2 ;;
    '{{.Id}}') echo "$4" ;;
    *) exit 2 ;;
    esac
    ;;
stop)
    [[ $2 == --time ]] || exit 2
    shift 3
    for id in "$@"; do set_status "$id" exited; echo "stop $id" >>"$state/log"; done
    ;;
start)
    shift
    for id in "$@"; do set_status "$id" running; echo "start $id" >>"$state/log"; done
    ;;
run)
    echo "run $*" >>"$state/log"
    dir="" out="" volume=""
    args=("$@")
    for ((i = 0; i < ${#args[@]}; i++)); do
        case ${args[i]} in
        --volume)
            case ${args[i + 1]} in
            *:/backup) dir=${args[i + 1]%:/backup} ;;
            *:/data:ro) volume=${args[i + 1]%:/data:ro} ;;
            esac
            ;;
        -czf) out=${args[i + 1]#/backup/} ;;
        esac
    done
    [[ -n $dir && -n $out && -n $volume ]] || exit 2
    for file in "$state"/containers/*; do
        [[ -e $file ]] || continue
        id=$(basename "$file")
        if [[ $(field "$id" 3) == "$volume" && $(field "$id" 1) == running ]]; then
            echo "tar ran while $id was running" >&2
            exit 1
        fi
    done
    if [[ -n ${DOCKER_RUN_FAILS:-} ]]; then
        echo half >"$dir/$out"
        exit 1
    fi
    echo archive >"$dir/$out"
    ;;
*)
    exit 2
    ;;
esac
EOF
chmod +x "$scratch/bin/docker"
export PATH="$scratch/bin:$PATH"
unset DOCKER_RUN_FAILS DOCKER_PS_FAILS OUTPOST_BACKUP_KEEP

fail() {
    printf 'FAIL %s: %s\n' "$current" "$*" >&2
    return 1
}

assert_contains() {
    [[ $1 == *"$2"* ]] || fail "expected output to contain '$2'; got: $1"
}

assert_status() {
    local got
    got=$(cut -d' ' -f1 "$DOCKER_STATE/containers/$1")
    [[ $got == "$2" ]] || fail "container $1 is $got, expected $2"
}

# The archives of the volume `data` (or the one named), oldest first, one
# name a line.
archives() {
    [[ -d $OUTPOST_BACKUP_DIR/${1:-data} ]] || return 0
    find "$OUTPOST_BACKUP_DIR/${1:-data}" -maxdepth 1 -type f -name 'outpost-*.tar.gz' -exec basename {} \; | sort
}

new_vps() {
    t="$scratch/$current"
    export DOCKER_STATE="$t/docker"
    export OUTPOST_BACKUP_DIR="$t/backups"
    mkdir -p "$DOCKER_STATE/volumes" "$DOCKER_STATE/containers"
    : >"$DOCKER_STATE/log"
}

volume() {
    : >"$DOCKER_STATE/volumes/$1"
}

# container <id> running|exited <volume>
container() {
    printf '%s sha256:image-of-%s %s\n' "$2" "$1" "$3" >"$DOCKER_STATE/containers/$1"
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

test_backup_archives_the_stopped_volume() {
    new_vps
    volume data
    container old running data
    container other running elsewhere
    out=$("$script" backup data before-v0.4.0)
    assert_contains "$out" "saved $OUTPOST_BACKUP_DIR/data/outpost-"
    assert_status old exited
    assert_status other running
    [[ $(archives | wc -l) -eq 1 ]] || fail "expected one archive, got: $(archives)"
    [[ $(archives) =~ ^outpost-[0-9]{8}T[0-9]{6}Z-before-v0\.4\.0\.tar\.gz$ ]] ||
        fail "unexpected archive name: $(archives)"
    [[ -z $(find "$OUTPOST_BACKUP_DIR" -name '*.partial') ]] || fail "a partial archive was left behind"
    log=$(cat "$DOCKER_STATE/log")
    assert_contains "$log" "--volume data:/data:ro"
    assert_contains "$log" "--network none"
    assert_contains "$log" "sha256:image-of-old -c umask 077 && exec tar \"\$@\" tar -czf /backup/outpost-"
    assert_contains "$log" "--exclude=./cache/previews"
}

# A mistyped volume name must stop the release, not let it load unbacked.
test_refuses_a_volume_that_does_not_exist() {
    new_vps
    container old running data
    if out=$("$script" backup data before-v0.4.0 2>&1); then
        fail "a volume that does not exist was reported as backed up"
    fi
    assert_contains "$out" "cannot read the volume data"
    assert_status old running
    [[ ! -e $OUTPOST_BACKUP_DIR ]] || fail "a backup folder was made"
    [[ ! -s $DOCKER_STATE/log ]] || fail "docker was asked to do something: $(cat "$DOCKER_STATE/log")"
}

# A failed `docker ps` must not read as "nothing is running".
test_stops_when_docker_cannot_list_containers() {
    new_vps
    volume data
    container old running data
    if DOCKER_PS_FAILS=1 "$script" backup data before-v0.4.0 >/dev/null 2>&1; then
        fail "a backup was reported though docker ps failed"
    fi
    [[ -z $(archives) ]] || fail "an archive was made: $(archives)"
    [[ ! -s $DOCKER_STATE/log ]] || fail "docker was asked to do something: $(cat "$DOCKER_STATE/log")"
    if DOCKER_PS_FAILS=1 "$script" restart data >/dev/null 2>&1; then
        fail "restart succeeded though docker ps failed"
    fi
}

test_failed_backup_starts_the_instance_again() {
    new_vps
    volume data
    container old running data
    if out=$(DOCKER_RUN_FAILS=1 "$script" backup data before-v0.4.0 2>&1); then
        fail "a failed tar was reported as a backup"
    fi
    assert_contains "$out" "the backup failed, so the Instance is started again"
    assert_status old running
    [[ -z $(archives) ]] || fail "an archive was kept: $(archives)"
    [[ -z $(find "$OUTPOST_BACKUP_DIR" -name '*.partial') ]] || fail "a partial archive was left behind"
}

test_backs_up_a_volume_whose_container_is_already_stopped() {
    new_vps
    volume data
    container old exited data
    "$script" backup data before-v0.4.0 >/dev/null
    assert_status old exited
    [[ $(archives | wc -l) -eq 1 ]] || fail "expected one archive, got: $(archives)"
    if out=$("$script" restart data 2>&1); then
        fail "restart succeeded with nothing running"
    fi
    assert_contains "$out" "nothing is running on data"
    assert_status old exited
}

test_refuses_a_volume_no_container_uses() {
    new_vps
    volume data
    if out=$("$script" backup data before-v0.4.0 2>&1); then
        fail "a volume with no container was backed up"
    fi
    assert_contains "$out" "no container uses the volume data"
}

test_keeps_the_newest_archives() {
    new_vps
    volume data
    container old running data
    mkdir -p "$OUTPOST_BACKUP_DIR/data" "$OUTPOST_BACKUP_DIR/other"
    for day in 01 02 03 04 05 06; do
        : >"$OUTPOST_BACKUP_DIR/data/outpost-202601${day}T000000Z-before-v0.1.$day.tar.gz"
        : >"$OUTPOST_BACKUP_DIR/other/outpost-202601${day}T000000Z-before-v0.1.$day.tar.gz"
    done
    : >"$OUTPOST_BACKUP_DIR/data/notes.txt"
    : >"$OUTPOST_BACKUP_DIR/data/outpost-20260101T000000Z-stale.tar.gz.partial"
    "$script" backup data before-v0.4.0 >/dev/null
    [[ $(archives | wc -l) -eq 3 ]] || fail "expected three archives, got: $(archives)"
    [[ $(archives | head -1) == outpost-20260105T000000Z-before-v0.1.05.tar.gz ]] ||
        fail "the oldest archive left is $(archives | head -1)"
    assert_contains "$(archives | tail -1)" "before-v0.4.0"
    [[ -e $OUTPOST_BACKUP_DIR/data/notes.txt ]] || fail "another file in the folder was removed"
    [[ $(archives other | wc -l) -eq 6 ]] || fail "another volume's archives were removed: $(archives other)"
    [[ -z $(find "$OUTPOST_BACKUP_DIR" -name '*.partial') ]] || fail "the stale partial archive is still there"
}

test_keep_count_can_be_set() {
    new_vps
    volume data
    container old running data
    mkdir -p "$OUTPOST_BACKUP_DIR/data"
    : >"$OUTPOST_BACKUP_DIR/data/outpost-20260101T000000Z-a.tar.gz"
    : >"$OUTPOST_BACKUP_DIR/data/outpost-20260102T000000Z-b.tar.gz"
    OUTPOST_BACKUP_KEEP=1 "$script" backup data c >/dev/null
    [[ $(archives | wc -l) -eq 1 ]] || fail "expected one archive, got: $(archives)"
    if out=$(OUTPOST_BACKUP_KEEP=0 "$script" backup data c 2>&1); then
        fail "a keep count of 0 was accepted"
    fi
    assert_contains "$out" "OUTPOST_BACKUP_KEEP"
}

test_restart_starts_what_the_backup_stopped() {
    new_vps
    volume data
    container old running data
    "$script" backup data before-v0.4.0 >/dev/null
    assert_status old exited
    out=$("$script" restart data)
    assert_contains "$out" "started old again"
    assert_status old running
}

test_restart_leaves_a_running_release_alone() {
    new_vps
    volume data
    container old running data
    "$script" backup data before-v0.4.0 >/dev/null
    container new running data
    out=$("$script" restart data)
    assert_contains "$out" "a container is running on data, so nothing was started"
    assert_status old exited
}

test_restart_skips_a_container_that_is_gone() {
    new_vps
    volume data
    container old running data
    "$script" backup data before-v0.4.0 >/dev/null
    rm "$DOCKER_STATE/containers/old"
    if out=$("$script" restart data 2>&1); then
        fail "restart succeeded with nothing running"
    fi
    assert_contains "$out" "old is gone, so it was not started"
    assert_contains "$out" "nothing is running on data"
}

test_rejects_unusable_names_and_commands() {
    new_vps
    volume data
    container old running data
    for args in "backup data;id label" "backup data la bel" "backup data" "restart" "restart ../data" "prune data"; do
        # shellcheck disable=SC2086 # the words are the arguments
        if "$script" $args >/dev/null 2>&1; then
            fail "'$args' was accepted"
        fi
    done
    assert_status old running
    [[ ! -s $DOCKER_STATE/log ]] || fail "docker was asked to do something: $(cat "$DOCKER_STATE/log")"
}

lint
run test_backup_archives_the_stopped_volume
run test_refuses_a_volume_that_does_not_exist
run test_stops_when_docker_cannot_list_containers
run test_failed_backup_starts_the_instance_again
run test_backs_up_a_volume_whose_container_is_already_stopped
run test_refuses_a_volume_no_container_uses
run test_keeps_the_newest_archives
run test_keep_count_can_be_set
run test_restart_starts_what_the_backup_stopped
run test_restart_leaves_a_running_release_alone
run test_restart_skips_a_container_that_is_gone
run test_rejects_unusable_names_and_commands

if ((failures > 0)); then
    printf '%d vps-backup test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "vps-backup tests passed"
