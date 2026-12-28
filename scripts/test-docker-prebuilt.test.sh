#!/usr/bin/env bash
# Lints scripts/test-docker-prebuilt.sh and exercises its argument parsing,
# host-arch guard, prebuilt binary/license staging, BuildKit stage-skipping
# check, and test-docker.sh invocation against stand-in binaries.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/test-docker-prebuilt.sh"

lint() {
    if ! shellcheck --version >/dev/null 2>&1; then
        if [[ -n ${CI:-} ]]; then
            echo "shellcheck is required in CI" >&2
            exit 1
        fi
        echo "shellcheck not found; skipping lint (CI runs it)" >&2
        return
    fi
    shellcheck "$script" "${BASH_SOURCE[0]}" "$root/scripts/test-docker.sh"
}

scratch=$(mktemp -d "${TMPDIR:-/tmp}/test-docker-prebuilt-test.XXXXXX")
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
    mkdir -p "$dir/bin" "$dir/repo/scripts" "$dir/repo/web/build" "$dir/repo/web/node_modules" "$dir/goroot"

    cp "$script" "$dir/repo/scripts/test-docker-prebuilt.sh"
    chmod +x "$dir/repo/scripts/test-docker-prebuilt.sh"

    printf 'Copyright 2009 The Go Authors.\n' >"$dir/goroot/LICENSE"
    printf 'Additional IP Rights Grant (Patents)\n' >"$dir/goroot/PATENTS"
    printf '<html></html>\n' >"$dir/repo/web/build/index.html"

    cat >"$dir/repo/scripts/test-docker.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'test-docker OUTPOST_IMAGE=%s OUTPOST_EXPECT_VERSION=%s ARGS=%s\n' \
    "${OUTPOST_IMAGE:-}" "${OUTPOST_EXPECT_VERSION:-}" "$*" >>"${FAKE_LOG:?}"
if [[ ${FAKE_SMOKE_FAIL:-0} == 1 ]]; then
    echo "simulated smoke failure" >&2
    exit 1
fi
EOF
    chmod +x "$dir/repo/scripts/test-docker.sh"

    cat >"$dir/bin/git" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ $1 == rev-parse && $2 == --short=7 && $3 == HEAD ]]; then
    echo "abc1234"
    exit 0
fi
exec /usr/bin/git "$@"
EOF
    chmod +x "$dir/bin/git"

    cat >"$dir/bin/npm" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'npm %s\n' "$*" >>"${FAKE_LOG:?}"
EOF
    chmod +x "$dir/bin/npm"

    cat >"$dir/bin/go" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ $1 == env && $2 == GOROOT ]]; then
    echo "${FAKE_GOROOT:?}"
    exit 0
fi
printf 'go CGO_ENABLED=%s GOOS=%s GOARCH=%s %s\n' \
    "${CGO_ENABLED:-}" "${GOOS:-}" "${GOARCH:-}" "$*" >>"${FAKE_LOG:?}"
out=""
while (($# > 0)); do
    if [[ $1 == -o ]]; then
        out=$2
        shift 2
    else
        shift
    fi
done
[[ -n $out ]] || { echo "missing -o in fake go build" >&2; exit 2; }
printf '#!/bin/sh\necho fake-outpost\n' >"$out"
chmod 0755 "$out"
EOF
    chmod +x "$dir/bin/go"

    cat >"$dir/bin/docker" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'docker %s\n' "$*" >>"${FAKE_LOG:?}"
if [[ $1 == version ]]; then
    echo "${FAKE_DOCKER_ARCH:-amd64}"
    exit 0
fi
if [[ $1 == buildx && $2 == build ]]; then
    ctx=""
    while (($# > 0)); do
        if [[ $1 == --build-context ]]; then
            ctx=${2#prebuilt-bin=}
            shift 2
        else
            shift
        fi
    done
    if [[ -n $ctx ]]; then
        test -x "$ctx/outpost"
        test -s "$ctx/go-toolchain/LICENSE"
        test -s "$ctx/go-toolchain/PATENTS"
        printf 'prebuilt-context-ok outpost=%s license=%s patents=%s\n' \
            "$(test -x "$ctx/outpost" && echo yes || echo no)" \
            "$(grep -c 'The Go Authors' "$ctx/go-toolchain/LICENSE")" \
            "$(grep -c 'Patents' "$ctx/go-toolchain/PATENTS")" >>"${FAKE_LOG:?}"
    fi
    if [[ ${FAKE_BUILDX_SHOW_GO_BUILD:-0} == 1 ]]; then
        echo '#4 [go-build 1/5] FROM docker.io/library/golang:1.27.5-trixie'
    else
        echo '#4 [llama-fetch 1/3] FROM docker.io/library/debian:trixie-slim'
        echo '#5 [runtime-base 1/4] FROM docker.io/library/debian:trixie-slim'
        echo '#6 [prebuilt 1/2] COPY --from=prebuilt-bin /outpost /usr/local/bin/outpost'
    fi
    exit 0
fi
if [[ $1 == image && $2 == inspect ]]; then
    echo "${FAKE_IMAGE_PLATFORM:-linux/amd64}"
    exit 0
fi
if [[ $1 == image && $2 == rm ]]; then
    exit 0
fi
echo "unexpected docker call: $*" >&2
exit 2
EOF
    chmod +x "$dir/bin/docker"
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

expect_failure() {
    local message=$1
    shift
    if out=$("$@" 2>&1); then
        fail "expected failure; got: $out"
    fi
    assert_contains "$out" "$message"
}

test_runs_amd64_prebuilt_smoke_across_both_compose_modes() {
    local t="$scratch/$current"
    make_fixture "$t"
    local log="$t/calls.log"
    PATH="$t/bin:$PATH" FAKE_LOG="$log" FAKE_GOROOT="$t/goroot" FAKE_DOCKER_ARCH=amd64 \
        bash "$t/repo/scripts/test-docker-prebuilt.sh" >/dev/null
    local calls
    calls=$(cat "$log")
    assert_contains "$calls" "npm --prefix web run build"
    assert_contains "$calls" "go CGO_ENABLED=0 GOOS=linux GOARCH=amd64 build -trimpath -buildvcs=false -tags webui -ldflags -X github.com/tumbleweedlabs/outpost/internal/version.ServerVersion=0.0.0-dev.abc1234"
    assert_contains "$calls" "docker buildx build --platform linux/amd64 --target prebuilt --build-context prebuilt-bin="
    assert_contains "$calls" " --load -t outpost-prebuilt-smoke:"
    assert_contains "$calls" "prebuilt-context-ok outpost=yes license=1 patents=1"
    assert_contains "$calls" "OUTPOST_EXPECT_VERSION=0.0.0-dev.abc1234 ARGS=--compose dev"
    assert_contains "$calls" "OUTPOST_EXPECT_VERSION=0.0.0-dev.abc1234 ARGS=--compose reference"
    assert_contains "$calls" "docker image rm -f outpost-prebuilt-smoke:"
}

test_rejects_mismatched_host_arch() {
    local t="$scratch/$current"
    make_fixture "$t"
    local log="$t/calls.log"
    expect_failure "Docker host is arm64, not amd64" \
        env PATH="$t/bin:$PATH" FAKE_LOG="$log" FAKE_GOROOT="$t/goroot" FAKE_DOCKER_ARCH=arm64 \
        bash "$t/repo/scripts/test-docker-prebuilt.sh"
    [[ ! -e $log ]] || assert_not_contains "$(cat "$log")" "go CGO_ENABLED=0"
}

test_supports_matching_arm64_platform_and_custom_version() {
    local t="$scratch/$current"
    make_fixture "$t"
    local log="$t/calls.log"
    PATH="$t/bin:$PATH" FAKE_LOG="$log" FAKE_GOROOT="$t/goroot" FAKE_DOCKER_ARCH=arm64 FAKE_IMAGE_PLATFORM=linux/arm64 \
        bash "$t/repo/scripts/test-docker-prebuilt.sh" --platform linux/arm64 --skip-web-build --compose dev --version 0.0.0-dev.deadbee >/dev/null
    local calls
    calls=$(cat "$log")
    assert_not_contains "$calls" "npm "
    assert_contains "$calls" "go CGO_ENABLED=0 GOOS=linux GOARCH=arm64 build -trimpath -buildvcs=false -tags webui -ldflags -X github.com/tumbleweedlabs/outpost/internal/version.ServerVersion=0.0.0-dev.deadbee"
    assert_contains "$calls" "docker buildx build --platform linux/arm64 --target prebuilt --build-context prebuilt-bin="
    assert_contains "$calls" "OUTPOST_EXPECT_VERSION=0.0.0-dev.deadbee ARGS=--compose dev"
    assert_not_contains "$calls" "--compose reference"
}

test_fails_if_docker_executes_go_build_stage() {
    local t="$scratch/$current"
    make_fixture "$t"
    local log="$t/calls.log"
    expect_failure "ran web-build or go-build inside Docker" \
        env PATH="$t/bin:$PATH" FAKE_LOG="$log" FAKE_GOROOT="$t/goroot" FAKE_DOCKER_ARCH=amd64 FAKE_BUILDX_SHOW_GO_BUILD=1 \
        bash "$t/repo/scripts/test-docker-prebuilt.sh" --skip-web-build
}

test_cleans_up_image_when_smoke_fails() {
    local t="$scratch/$current"
    make_fixture "$t"
    local log="$t/calls.log"
    expect_failure "simulated smoke failure" \
        env PATH="$t/bin:$PATH" FAKE_LOG="$log" FAKE_GOROOT="$t/goroot" FAKE_DOCKER_ARCH=amd64 FAKE_SMOKE_FAIL=1 \
        bash "$t/repo/scripts/test-docker-prebuilt.sh" --skip-web-build
    assert_contains "$(cat "$log")" "docker image rm -f outpost-prebuilt-smoke:"
}

test_fails_when_built_image_platform_mismatches() {
    local t="$scratch/$current"
    make_fixture "$t"
    local log="$t/calls.log"
    expect_failure "built image platform is 'linux/arm64', expected 'linux/amd64'" \
        env PATH="$t/bin:$PATH" FAKE_LOG="$log" FAKE_GOROOT="$t/goroot" FAKE_DOCKER_ARCH=amd64 FAKE_IMAGE_PLATFORM=linux/arm64 \
        bash "$t/repo/scripts/test-docker-prebuilt.sh" --skip-web-build
    assert_contains "$(cat "$log")" "docker image rm -f outpost-prebuilt-smoke:"
}

test_fails_when_go_toolchain_licenses_are_missing() {
    local t="$scratch/$current"
    make_fixture "$t"
    rm -f -- "$t/goroot/PATENTS"
    expect_failure "missing Go toolchain LICENSE/PATENTS" \
        env PATH="$t/bin:$PATH" FAKE_LOG="$t/calls.log" FAKE_GOROOT="$t/goroot" FAKE_DOCKER_ARCH=amd64 \
        bash "$t/repo/scripts/test-docker-prebuilt.sh" --skip-web-build
}

test_dockerfile_prebuilt_and_default_share_runtime_base_without_drift() {
    python3 - "$root/Dockerfile" <<'PY'
import re
import sys

with open(sys.argv[1], encoding="utf-8") as f:
    raw_lines = f.read().splitlines()

# Join backslash-continued instructions and strip comments/blank lines.
instructions = []
buf = ""
for line in raw_lines:
    stripped = line.strip()
    if not buf and (not stripped or stripped.startswith("#")):
        continue
    if stripped.endswith("\\"):
        buf += stripped[:-1].rstrip() + " "
    else:
        buf += stripped
        instructions.append(buf.strip())
        buf = ""
if buf:
    instructions.append(buf.strip())

stages = []
for instr in instructions:
    if re.match(r"^FROM\s+", instr, re.IGNORECASE):
        stages.append((instr, []))
    elif stages:
        stages[-1][1].append(instr)

headers = [h for h, _ in stages]
if not any(re.match(r"^FROM\s+debian:trixie-slim\s+AS\s+runtime-base$", h) for h in headers):
    raise SystemExit(f"missing 'FROM debian:trixie-slim AS runtime-base'; stages={headers}")

prebuilt_stages = [(h, body) for h, body in stages if re.match(r"^FROM\s+runtime-base\s+AS\s+prebuilt$", h)]
if len(prebuilt_stages) != 1:
    raise SystemExit(f"expected exactly one 'FROM runtime-base AS prebuilt' stage, got {len(prebuilt_stages)}")

last_header, last_body = stages[-1]
if not re.match(r"^FROM\s+runtime-base$", last_header):
    raise SystemExit(f"default final stage must be unnamed 'FROM runtime-base', got {last_header!r}")

_, prebuilt_body = prebuilt_stages[0]
if not prebuilt_body:
    raise SystemExit("prebuilt stage has no COPY instructions")
for instr in prebuilt_body:
    if not re.match(r"^COPY\s+--from=prebuilt-bin\b", instr):
        raise SystemExit(f"prebuilt stage must contain only COPY --from=prebuilt-bin instructions, got: {instr!r}")

if not last_body:
    raise SystemExit("default final stage has no COPY instructions")
for instr in last_body:
    if not re.match(r"^COPY\s+--from=go-build\b", instr):
        raise SystemExit(f"default final stage must contain only COPY --from=go-build instructions, got: {instr!r}")
PY
}

test_rejects_bad_arguments() {
    local t="$scratch/$current"
    make_fixture "$t"
    expect_failure "unknown argument: --bogus" \
        bash "$t/repo/scripts/test-docker-prebuilt.sh" --bogus
    expect_failure "unsupported platform" \
        bash "$t/repo/scripts/test-docker-prebuilt.sh" --platform darwin/arm64
    expect_failure "--compose must be both, dev, or reference" \
        bash "$t/repo/scripts/test-docker-prebuilt.sh" --compose invalid
    expect_failure "invalid --version" \
        env PATH="$t/bin:$PATH" FAKE_LOG="$t/calls.log" FAKE_GOROOT="$t/goroot" FAKE_DOCKER_ARCH=amd64 \
        bash "$t/repo/scripts/test-docker-prebuilt.sh" --version '1.0.0 -s'
    expect_failure "invalid --version" \
        env PATH="$t/bin:$PATH" FAKE_LOG="$t/calls.log" FAKE_GOROOT="$t/goroot" FAKE_DOCKER_ARCH=amd64 \
        bash "$t/repo/scripts/test-docker-prebuilt.sh" --version 'bad/version'
}

test_makefile_wires_prebuilt_smoke_and_spec_1530_contract_tests() {
    local mf="$root/Makefile"
    local dry_packaging dry_scripts
    dry_packaging=$(env -u MAKEFLAGS -u MFLAGS -u MAKEOVERRIDES make -f "$mf" -n check-packaging)
    assert_contains "$dry_packaging" "scripts/test-docker-prebuilt.sh"
    assert_contains "$dry_packaging" "--platform"
    assert_contains "$dry_packaging" "go env GOARCH"
    assert_contains "$dry_packaging" "--compose both"

    dry_scripts=$(env -u MAKEFLAGS -u MFLAGS -u MAKEOVERRIDES make -f "$mf" -n ci-contract-scripts)
    assert_contains "$dry_scripts" "test-plan-vps-edge"
    assert_contains "$dry_scripts" "test-updates-release"
    assert_contains "$dry_scripts" "test-mobile-cd-workflows"
    assert_contains "$dry_scripts" "test-check-binary"

    local dry_check_binary
    dry_check_binary=$(env -u MAKEFLAGS -u MFLAGS -u MAKEOVERRIDES make -f "$mf" -n test-check-binary)
    assert_contains "$dry_check_binary" "scripts/test-docker-prebuilt.test.sh"
}

lint
run test_runs_amd64_prebuilt_smoke_across_both_compose_modes
run test_rejects_mismatched_host_arch
run test_supports_matching_arm64_platform_and_custom_version
run test_fails_if_docker_executes_go_build_stage
run test_cleans_up_image_when_smoke_fails
run test_fails_when_built_image_platform_mismatches
run test_fails_when_go_toolchain_licenses_are_missing
run test_dockerfile_prebuilt_and_default_share_runtime_base_without_drift
run test_rejects_bad_arguments
run test_makefile_wires_prebuilt_smoke_and_spec_1530_contract_tests

if ((failures > 0)); then
    printf '%d test-docker-prebuilt test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "test-docker-prebuilt tests passed"
