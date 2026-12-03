#!/usr/bin/env bash
# Exercises scripts/build-release with stand-in go and npm binaries so it runs
# fast with no network or full compilation. Run with `make test-build-release`.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/build-release"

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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/build-release-test.XXXXXX")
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

make_fixture_repo() {
    local dir=$1
    mkdir -p "$dir/scripts" "$dir/notices" "$dir/web/node_modules"
    cp -- "$script" "$dir/scripts/build-release"
    chmod +x "$dir/scripts/build-release"
    printf 'Apache 2.0\n' >"$dir/LICENSE"
    printf 'Outpost NOTICE\n' >"$dir/NOTICE"
    printf 'ecosystem,name,version,license\n' >"$dir/notices/dependencies.csv"
    printf 'Go licenses\n' >"$dir/notices/go-licenses.txt"
    printf 'Web licenses\n' >"$dir/notices/web-licenses.txt"
}

make_fake_bin() {
    local bin=$1 log=$2
    mkdir -p "$bin"
    cat >"$bin/npm" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "npm $*" >>"$FAKE_LOG"
mkdir -p web/build
printf 'built\n' >web/build/index.html
EOF
    cat >"$bin/go" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "go CGO_ENABLED=${CGO_ENABLED:-} GOOS=${GOOS:-} GOARCH=${GOARCH:-} $*" >>"$FAKE_LOG"
out=""
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
    if [[ ${args[i]} == -o ]]; then
        out=${args[i + 1]}
        break
    fi
done
[[ -n $out ]] || { echo "fake go: missing -o" >&2; exit 2; }
printf '#!/bin/sh\necho fake-outpost %s/%s\n' "${GOOS:-}" "${GOARCH:-}" >"$out"
chmod +x "$out"
EOF
    chmod +x "$bin/npm" "$bin/go"
    : >"$log"
}

verify_sha256sums() {
    local dir=$1
    if command -v sha256sum >/dev/null 2>&1; then
        (cd -- "$dir" && sha256sum --check --strict SHA256SUMS >/dev/null)
    else
        (cd -- "$dir" && shasum -a 256 --check SHA256SUMS >/dev/null)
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

test_builds_all_three_targets_notices_and_checksums() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_fake_bin "$t/bin" "$t/log"

    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$t/repo/scripts/build-release" --tag v1.0.0-rc.1 --out "$t/out")
    assert_contains "$out" "wrote 4 archive(s)"

    local expected=(
        "outpost-v1.0.0-rc.1-darwin-arm64.tar.gz"
        "outpost-v1.0.0-rc.1-linux-amd64.tar.gz"
        "outpost-v1.0.0-rc.1-linux-arm64.tar.gz"
        "outpost-v1.0.0-rc.1-notices.tar.gz"
    )
    local f
    for f in "${expected[@]}"; do
        [[ -s "$t/out/$f" ]] || fail "missing archive $f"
    done
    [[ -s "$t/out/SHA256SUMS" ]] || fail "missing SHA256SUMS"
    verify_sha256sums "$t/out"

    # SHA256SUMS must list the 4 archives sorted lexicographically with two spaces.
    local listed
    listed=$(awk '{print $2}' "$t/out/SHA256SUMS")
    local want_listed
    want_listed=$(printf '%s\n' "${expected[@]}")
    [[ $listed == "$want_listed" ]] || fail "unexpected SHA256SUMS order: $listed"
    grep -Eq '^[0-9a-f]{64}  outpost-v1\.0\.0-rc\.1-linux-amd64\.tar\.gz$' "$t/out/SHA256SUMS" ||
        fail "SHA256SUMS does not use two-space sha256sum format"

    # Check flags passed to go build for each platform.
    local log
    log=$(cat "$t/log")
    assert_contains "$log" "npm --prefix web run build"
    assert_contains "$log" "go CGO_ENABLED=0 GOOS=linux GOARCH=amd64 build -trimpath -tags webui -ldflags -X github.com/tumbleweedlabs/outpost/internal/version.ServerVersion=1.0.0-rc.1"
    assert_contains "$log" "go CGO_ENABLED=0 GOOS=linux GOARCH=arm64 build -trimpath -tags webui -ldflags -X github.com/tumbleweedlabs/outpost/internal/version.ServerVersion=1.0.0-rc.1"
    assert_contains "$log" "go CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 build -trimpath -tags webui -ldflags -X github.com/tumbleweedlabs/outpost/internal/version.ServerVersion=1.0.0-rc.1"

    # Unpack one binary archive and the notices archive and verify their layout.
    mkdir -p "$t/unpack"
    tar -xzf "$t/out/outpost-v1.0.0-rc.1-linux-amd64.tar.gz" -C "$t/unpack"
    [[ -x "$t/unpack/outpost-v1.0.0-rc.1-linux-amd64/outpost" ]] || fail "binary is not executable"
    [[ -s "$t/unpack/outpost-v1.0.0-rc.1-linux-amd64/LICENSE" ]] || fail "binary archive missing LICENSE"
    [[ -s "$t/unpack/outpost-v1.0.0-rc.1-linux-amd64/NOTICE" ]] || fail "binary archive missing NOTICE"
    [[ -s "$t/unpack/outpost-v1.0.0-rc.1-linux-amd64/notices/dependencies.csv" ]] || fail "binary archive missing notices/"

    tar -xzf "$t/out/outpost-v1.0.0-rc.1-notices.tar.gz" -C "$t/unpack"
    [[ -s "$t/unpack/outpost-v1.0.0-rc.1-notices/LICENSE" ]] || fail "notices archive missing LICENSE"
    [[ -s "$t/unpack/outpost-v1.0.0-rc.1-notices/NOTICE" ]] || fail "notices archive missing NOTICE"
    [[ -s "$t/unpack/outpost-v1.0.0-rc.1-notices/notices/go-licenses.txt" ]] || fail "notices archive missing go-licenses.txt"
    [[ -s "$t/unpack/outpost-v1.0.0-rc.1-notices/notices/web-licenses.txt" ]] || fail "notices archive missing web-licenses.txt"
    [[ ! -e "$t/unpack/outpost-v1.0.0-rc.1-notices/outpost" ]] || fail "notices archive must not contain binary"
}

test_single_target_and_skip_flags() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_fake_bin "$t/bin" "$t/log"
    mkdir -p "$t/repo/web/build"

    mkdir -p "$t/caller"
    (
        cd "$t/caller"
        PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
            "$t/repo/scripts/build-release" \
            --tag v1.0.0 \
            --out rel-out \
            --targets linux/arm64 \
            --skip-web-build \
            --skip-notices >/dev/null
    )

    [[ -s "$t/caller/rel-out/outpost-v1.0.0-linux-arm64.tar.gz" ]] || fail "relative --out was not resolved from caller pwd"
    [[ ! -e "$t/caller/rel-out/outpost-v1.0.0-notices.tar.gz" ]] || fail "--skip-notices still wrote notices archive"
    [[ $(wc -l <"$t/caller/rel-out/SHA256SUMS") -eq 1 ]] || fail "expected 1 line in SHA256SUMS"
    verify_sha256sums "$t/caller/rel-out"
    if grep -q '^npm ' "$t/log"; then
        fail "--skip-web-build still ran npm"
    fi
}

test_runs_npm_ci_when_node_modules_missing() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    rmdir "$t/repo/web/node_modules"
    make_fake_bin "$t/bin" "$t/log"

    PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$t/repo/scripts/build-release" --tag v1.0.0 --out "$t/out" --targets linux/amd64 --skip-notices >/dev/null

    local log
    log=$(cat "$t/log")
    assert_contains "$log" "npm --prefix web ci"
    assert_contains "$log" "npm --prefix web run build"
}

test_rejects_bad_tags_targets_and_missing_notices() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_fake_bin "$t/bin" "$t/log"

    local bad
    for bad in "1.0.0" "v1.0" "v1.0.0 bad" "v1.0.0;id"; do
        if PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
            "$t/repo/scripts/build-release" --tag "$bad" --out "$t/out" >/dev/null 2>&1; then
            fail "invalid tag '$bad' was accepted"
        fi
    done

    for bad in "windows/amd64" "linux/amd64,linux/amd64" "darwin/amd64"; do
        if PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
            "$t/repo/scripts/build-release" --tag v1.0.0 --targets "$bad" --out "$t/out" >/dev/null 2>&1; then
            fail "invalid targets '$bad' was accepted"
        fi
    done

    rm "$t/repo/NOTICE"
    if out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$t/repo/scripts/build-release" --tag v1.0.0 --out "$t/out" 2>&1); then
        fail "missing NOTICE was accepted"
    fi
    assert_contains "$out" "missing or empty required file: NOTICE"
}

lint
run test_builds_all_three_targets_notices_and_checksums
run test_single_target_and_skip_flags
run test_runs_npm_ci_when_node_modules_missing
run test_rejects_bad_tags_targets_and_missing_notices

if ((failures > 0)); then
    printf '%d build-release test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "build-release tests passed"
