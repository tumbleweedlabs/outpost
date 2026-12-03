#!/usr/bin/env bash
# Exercises scripts/check-deploy against stand-in docker and systemd-analyze
# binaries, plus the real deploy/ files when local validators are installed.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/check-deploy"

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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/check-deploy-test.XXXXXX")
scratch=$(cd -- "$scratch" && pwd -P)
trap 'rm -rf -- "$scratch"' EXIT
failures=0
current=""

fail() {
    printf 'FAIL %s: %s\n' "$current" "$*" >&2
    return 1
}

assert_contains() {
    [[ $1 == *"$2"* ]] || fail "expected output to contain '$2'; got: $1"
}

assert_not_contains() {
    [[ $1 != *"$2"* ]] || fail "expected output not to contain '$2'; got: $1"
}

make_fixture() {
    local dir=$1
    mkdir -p "$dir/systemd"
    cat >"$dir/docker-compose.yml" <<'YAML'
services:
  outpost:
    image: ghcr.io/tumbleweedlabs/outpost:release
YAML
    cat >"$dir/systemd/outpost.service" <<'UNIT'
[Unit]
Description=Outpost test service
After=network-online.target
Wants=network-online.target

[Service]
Type=exec
User=outpost
Group=outpost
ExecStart=/usr/local/bin/outpost serve

[Install]
WantedBy=multi-user.target
UNIT
}

# Build a minimal PATH directory containing basic POSIX utilities needed by
# scripts/check-deploy, plus optional fake docker and/or systemd-analyze.
make_bin_env() {
    local bin=$1 mode=$2
    mkdir -p "$bin"
    local cmd path
    for cmd in bash sh cat chmod cp dirname env find grep head mkdir mktemp mv printf rm sed sort tr uname; do
        if path=$(command -v "$cmd" 2>/dev/null); then
            ln -sf "$path" "$bin/$cmd"
        fi
    done

    if [[ $mode == *docker* ]]; then
        cat >"$bin/docker" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
log=${FAKE_LOG:-/dev/null}
printf 'docker %s\n' "$*" >>"$log"
if [[ ${1:-} == compose && ${2:-} == version ]]; then
    [[ -z ${FAKE_DOCKER_NO_COMPOSE:-} ]] || exit 1
    echo "Docker Compose version v2.29.0"
    exit 0
fi
if [[ ${1:-} == compose ]]; then
    if [[ -n ${FAKE_COMPOSE_FAIL:-} ]]; then
        echo "services.outpost: invalid config" >&2
        exit 1
    fi
    exit 0
fi
exit 2
EOF
        chmod +x "$bin/docker"
    fi

    if [[ $mode == *systemd* ]]; then
        cat >"$bin/systemd-analyze" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
log=${FAKE_LOG:-/dev/null}
printf 'systemd-analyze %s\n' "$*" >>"$log"
root_dir=""
for arg in "$@"; do
    case $arg in
    --root=*) root_dir=${arg#--root=} ;;
    esac
done
if [[ -n $root_dir ]]; then
    # Verify the staging root has the unit and stubbed executable.
    if [[ ! -f $root_dir/etc/systemd/system/outpost.service ]]; then
        echo "staged unit missing under $root_dir" >&2
        exit 1
    fi
    if [[ ! -x $root_dir/usr/local/bin/outpost ]]; then
        echo "staged ExecStart binary missing under $root_dir" >&2
        exit 1
    fi
    if [[ -n ${FAKE_EXPECT_BIN:-} && ! -x "$root_dir$FAKE_EXPECT_BIN" ]]; then
        echo "staged binary $FAKE_EXPECT_BIN missing under $root_dir" >&2
        exit 1
    fi
fi
if [[ -n ${FAKE_SYSTEMD_WARN:-} ]]; then
    echo "outpost.service:9: Unknown key name 'ProtectSystme' in section 'Service', ignoring." >&2
    exit 0
fi
if [[ -n ${FAKE_SYSTEMD_FAIL:-} ]]; then
    echo "outpost.service: failed to verify" >&2
    exit 1
fi
exit 0
EOF
        chmod +x "$bin/systemd-analyze"
    fi
}

run() {
    current=$1
    local status
    printf '... %s\n' "$current"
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

test_passes_when_both_validators_succeed() {
    local t="$scratch/$current"
    make_fixture "$t/deploy"
    make_bin_env "$t/bin" "docker+systemd"
    local log="$t/calls.log"
    out=$(PATH="$t/bin" FAKE_LOG="$log" "$script" \
        --strict \
        --compose-file "$t/deploy/docker-compose.yml" \
        --systemd-dir "$t/deploy/systemd" 2>&1)
    assert_contains "$out" "compose: ok"
    assert_contains "$out" "systemd: ok"
    calls=$(cat "$log")
    assert_contains "$calls" "docker compose --env-file /dev/null -f $t/deploy/docker-compose.yml config --quiet"
    assert_contains "$calls" "systemd-analyze --root="
    assert_contains "$calls" "verify --recursive-errors=no --man=no outpost.service"
}

test_skips_missing_systemd_without_strict() {
    local t="$scratch/$current"
    make_fixture "$t/deploy"
    make_bin_env "$t/bin" "docker"
    out=$(PATH="$t/bin" "$script" \
        --compose-file "$t/deploy/docker-compose.yml" \
        --systemd-dir "$t/deploy/systemd" 2>&1)
    assert_contains "$out" "compose: ok"
    assert_contains "$out" "systemd: skipped (systemd-analyze not installed)"
}

test_strict_fails_when_systemd_is_missing() {
    local t="$scratch/$current"
    make_fixture "$t/deploy"
    make_bin_env "$t/bin" "docker"
    if out=$(PATH="$t/bin" "$script" \
        --strict \
        --compose-file "$t/deploy/docker-compose.yml" \
        --systemd-dir "$t/deploy/systemd" 2>&1); then
        fail "strict mode passed without systemd-analyze; got: $out"
    fi
    assert_contains "$out" "systemd-analyze not installed"
}

test_skips_missing_docker_without_strict() {
    local t="$scratch/$current"
    make_fixture "$t/deploy"
    make_bin_env "$t/bin" "systemd"
    out=$(PATH="$t/bin" "$script" \
        --compose-file "$t/deploy/docker-compose.yml" \
        --systemd-dir "$t/deploy/systemd" 2>&1)
    assert_contains "$out" "compose: skipped (docker compose not installed)"
    assert_contains "$out" "systemd: ok"
}

test_strict_fails_when_docker_compose_plugin_is_missing() {
    local t="$scratch/$current"
    make_fixture "$t/deploy"
    make_bin_env "$t/bin" "docker+systemd"
    if out=$(PATH="$t/bin" FAKE_DOCKER_NO_COMPOSE=1 "$script" \
        --strict \
        --compose-file "$t/deploy/docker-compose.yml" \
        --systemd-dir "$t/deploy/systemd" 2>&1); then
        fail "strict mode passed without docker compose plugin; got: $out"
    fi
    assert_contains "$out" "docker compose not installed"
}

test_fails_when_compose_config_fails() {
    local t="$scratch/$current"
    make_fixture "$t/deploy"
    make_bin_env "$t/bin" "docker+systemd"
    if out=$(PATH="$t/bin" FAKE_COMPOSE_FAIL=1 "$script" \
        --compose-file "$t/deploy/docker-compose.yml" \
        --systemd-dir "$t/deploy/systemd" 2>&1); then
        fail "expected failure when docker compose config fails; got: $out"
    fi
    assert_contains "$out" "services.outpost: invalid config"
}

test_fails_when_systemd_verify_fails() {
    local t="$scratch/$current"
    make_fixture "$t/deploy"
    make_bin_env "$t/bin" "docker+systemd"
    if out=$(PATH="$t/bin" FAKE_SYSTEMD_FAIL=1 "$script" \
        --compose-file "$t/deploy/docker-compose.yml" \
        --systemd-dir "$t/deploy/systemd" 2>&1); then
        fail "expected failure when systemd-analyze verify fails; got: $out"
    fi
    assert_contains "$out" "outpost.service: failed to verify"
}

test_fails_on_systemd_warning_with_zero_exit() {
    local t="$scratch/$current"
    make_fixture "$t/deploy"
    make_bin_env "$t/bin" "docker+systemd"
    if out=$(PATH="$t/bin" FAKE_SYSTEMD_WARN=1 "$script" \
        --compose-file "$t/deploy/docker-compose.yml" \
        --systemd-dir "$t/deploy/systemd" 2>&1); then
        fail "expected failure when systemd-analyze prints a warning; got: $out"
    fi
    assert_contains "$out" "Unknown key name 'ProtectSystme'"
}

test_fails_when_compose_file_or_systemd_units_missing() {
    local t="$scratch/$current"
    mkdir -p "$t/empty-systemd"
    make_bin_env "$t/bin" ""
    if out=$(PATH="$t/bin" "$script" \
        --compose-file "$t/missing.yml" \
        --systemd-dir "$t/empty-systemd" 2>&1); then
        fail "expected failure when compose file and units are missing; got: $out"
    fi
    assert_contains "$out" "missing compose file"
    assert_contains "$out" "no systemd unit files found"
}

test_rejects_unknown_argument() {
    if out=$("$script" --bogus 2>&1); then
        fail "expected unknown flag to fail; got: $out"
    fi
    assert_contains "$out" "usage:"
}

test_stages_prefixed_exec_directives_and_runs_both_checks_on_failure() {
    local t="$scratch/$current"
    make_fixture "$t/deploy"
    # shellcheck disable=SC2016 # $MAINPID is literal systemd syntax
    printf 'ExecReload=-/usr/bin/kill -HUP $MAINPID\n' >>"$t/deploy/systemd/outpost.service"
    make_bin_env "$t/bin" "docker+systemd"
    if out=$(PATH="$t/bin" FAKE_COMPOSE_FAIL=1 FAKE_EXPECT_BIN=/usr/bin/kill "$script" \
        --strict \
        --compose-file "$t/deploy/docker-compose.yml" \
        --systemd-dir "$t/deploy/systemd" 2>&1); then
        fail "expected failure when compose fails; got: $out"
    fi
    assert_contains "$out" "compose: failed"
    assert_contains "$out" "systemd: ok"
}

test_validates_repo_deploy_files() {
    # Caller env overrides must not pollute deterministic Compose config validation.
    out=$(OUTPOST_HTTP_PORT=notaport "$script" 2>&1)
    if docker compose version >/dev/null 2>&1; then
        assert_contains "$out" "compose: ok"
        assert_not_contains "$out" "compose: skipped"
        # Reference Compose must refuse to start when OUTPOST_DOMAIN is unset.
        if missing_out=$(env -u OUTPOST_DOMAIN docker compose --env-file /dev/null -f "$root/deploy/docker-compose.yml" config --quiet 2>&1); then
            fail "deploy/docker-compose.yml accepted an unset OUTPOST_DOMAIN"
        fi
        assert_contains "$missing_out" "OUTPOST_DOMAIN"
    fi
    if command -v systemd-analyze >/dev/null 2>&1; then
        assert_contains "$out" "systemd: ok"
        assert_not_contains "$out" "systemd: skipped"
    else
        assert_contains "$out" "systemd: skipped (systemd-analyze not installed)"
    fi

    # Verify deploy artifacts and real Outpost setting names in deploy/.
    [[ -f $root/deploy/Caddyfile ]] || fail "deploy/Caddyfile is missing"
    [[ -f $root/deploy/.env.example ]] || fail "deploy/.env.example is missing"
    [[ -f $root/deploy/docker-compose.yml ]] || fail "deploy/docker-compose.yml is missing"
    [[ -f $root/deploy/systemd/outpost.service ]] || fail "deploy/systemd/outpost.service is missing"
    [[ -f $root/deploy/systemd/outpost-sysusers.conf ]] || fail "deploy/systemd/outpost-sysusers.conf is missing"
    [[ -f $root/deploy/systemd/outpost.env.example ]] || fail "deploy/systemd/outpost.env.example is missing"
    grep -q 'OUTPOST_PUBLIC_URL' "$root/deploy/docker-compose.yml" || fail "OUTPOST_PUBLIC_URL missing from deploy/docker-compose.yml"
    grep -q 'OUTPOST_TRUSTED_PROXIES' "$root/deploy/docker-compose.yml" || fail "OUTPOST_TRUSTED_PROXIES missing from deploy/docker-compose.yml"
    grep -q 'OUTPOST_DATA_DIR' "$root/deploy/systemd/outpost.service" || fail "OUTPOST_DATA_DIR missing from deploy/systemd/outpost.service"
    grep -q 'OUTPOST_LISTEN_ADDR' "$root/deploy/systemd/outpost.service" || fail "OUTPOST_LISTEN_ADDR missing from deploy/systemd/outpost.service"
    grep -q 'User=outpost' "$root/deploy/systemd/outpost.service" || fail "User=outpost missing from deploy/systemd/outpost.service"
    grep -q 'SystemCallErrorNumber=EPERM' "$root/deploy/systemd/outpost.service" || fail "SystemCallErrorNumber=EPERM missing from deploy/systemd/outpost.service"
}

lint
run test_passes_when_both_validators_succeed
run test_skips_missing_systemd_without_strict
run test_strict_fails_when_systemd_is_missing
run test_skips_missing_docker_without_strict
run test_strict_fails_when_docker_compose_plugin_is_missing
run test_fails_when_compose_config_fails
run test_fails_when_systemd_verify_fails
run test_fails_on_systemd_warning_with_zero_exit
run test_fails_when_compose_file_or_systemd_units_missing
run test_rejects_unknown_argument
run test_stages_prefixed_exec_directives_and_runs_both_checks_on_failure
run test_validates_repo_deploy_files

if ((failures > 0)); then
    printf '%d check-deploy test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "check-deploy tests passed"
