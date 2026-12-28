#!/usr/bin/env bash
# Black-box contract tests for Outpost Drive Linux packaging pin parity,
# fail-fast Docker fallback guards, and Debian trixie glibc ceiling diagnostics.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/check-drive-packaging-pins"

lint() {
    if ! shellcheck --version >/dev/null 2>&1; then
        if [[ -n ${CI:-} ]]; then
            echo "shellcheck is required in CI" >&2
            exit 1
        fi
        echo "shellcheck not found; skipping lint (CI runs it)" >&2
        return
    fi
    shellcheck \
        "$script" \
        "${BASH_SOURCE[0]}" \
        "$root/drive/ci/09-dolphin.sh" \
        "$root/drive/ci/10-packaging.sh" \
        "$root/drive/ci/12-strata.sh" \
        "$root/drive/packaging/appimage/build-appimage.sh"
}

scratch=$(mktemp -d "${TMPDIR:-/tmp}/check-drive-packaging-pins-test.XXXXXX")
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
    [[ $1 != *"$2"* ]] || fail "expected output NOT to contain '$2'; got: $1"
}

assert_eq() {
    [[ $1 == "$2" ]] || fail "expected '$2', got '$1'"
}

make_fixture_repo() {
    local dir=$1
    mkdir -p "$dir/scripts" "$dir/drive/ci" "$dir/.github/workflows"
    cp -- "$script" "$dir/scripts/check-drive-packaging-pins"
    chmod +x "$dir/scripts/check-drive-packaging-pins"

    cat >"$dir/drive/ci/Dockerfile" <<'EOF'
FROM debian:trixie-slim
ARG NFPM_VERSION=2.49.2
ARG APPIMAGE_RUNTIME_TAG=20251108

RUN set -eux; \
    case "$arch" in \
        amd64) \
            nfpm_tarball="nfpm_${NFPM_VERSION}_Linux_x86_64.tar.gz"; \
            nfpm_sha="494554fc9105c0bcea5c5e8e6cb9b4ac155ff5b22f27501c9e9e8d8803ca1c15" \
            ;; \
        arm64) \
            nfpm_tarball="nfpm_${NFPM_VERSION}_Linux_arm64.tar.gz"; \
            nfpm_sha="c8fbda66464c76d0dff238ac6edbca5d818c14b333a10611f7dd9a492b7cefde" \
            ;; \
    esac

RUN set -eux; \
    case "$arch" in \
        amd64) \
            rt_name="runtime-x86_64"; \
            rt_sha="2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d" \
            ;; \
        arm64) \
            rt_name="runtime-aarch64"; \
            rt_sha="00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444" \
            ;; \
    esac
EOF

    cat >"$dir/.github/workflows/ci.yml" <<'EOF'
jobs:
  drive-checks:
    runs-on: ubuntu-latest
    steps:
      - name: Install pinned nfpm and AppImage Type 2 runtime
        env:
          NFPM_VERSION: "2.49.2"
          NFPM_SHA256_AMD64: "494554fc9105c0bcea5c5e8e6cb9b4ac155ff5b22f27501c9e9e8d8803ca1c15"
          NFPM_SHA256_ARM64: "c8fbda66464c76d0dff238ac6edbca5d818c14b333a10611f7dd9a492b7cefde"
          APPIMAGE_RUNTIME_TAG: "20251108"
          APPIMAGE_RUNTIME_SHA256_AMD64: "2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d"
          APPIMAGE_RUNTIME_SHA256_ARM64: "00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444"
        run: |
          echo "${nfpm_sha}  ${tmp_dir}/${nfpm_tarball}" | sha256sum -c -
          sudo tar -C /usr/local/bin -xzf "${tmp_dir}/${nfpm_tarball}" nfpm
          echo "${rt_sha}  ${tmp_dir}/${rt_name}" | sha256sum -c -
          sudo install -m 0755 "${tmp_dir}/${rt_name}" "/usr/local/share/outpost-drive-ci/${rt_name}"
EOF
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

test_passes_when_pins_match() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"

    local out
    out=$("$t/repo/scripts/check-drive-packaging-pins" 2>&1)
    assert_contains "$out" "Drive packaging pin parity check passed"
}

test_fails_when_nfpm_version_drifts() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    sed -i 's/NFPM_VERSION: "2.49.2"/NFPM_VERSION: "2.50.0"/' "$t/repo/.github/workflows/ci.yml"

    local out status=0
    out=$("$t/repo/scripts/check-drive-packaging-pins" 2>&1) || status=$?
    assert_eq "$status" "1"
    assert_contains "$out" "NFPM_VERSION"
}

test_fails_when_nfpm_sha256_drifts() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    sed -i 's/494554fc9105c0bcea5c5e8e6cb9b4ac155ff5b22f27501c9e9e8d8803ca1c15/0000000000000000000000000000000000000000000000000000000000000000/' "$t/repo/.github/workflows/ci.yml"

    local out status=0
    out=$("$t/repo/scripts/check-drive-packaging-pins" 2>&1) || status=$?
    assert_eq "$status" "1"
    assert_contains "$out" "NFPM_SHA256_AMD64"
}

test_fails_when_appimage_runtime_tag_drifts() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    sed -i 's/APPIMAGE_RUNTIME_TAG: "20251108"/APPIMAGE_RUNTIME_TAG: "20260101"/' "$t/repo/.github/workflows/ci.yml"

    local out status=0
    out=$("$t/repo/scripts/check-drive-packaging-pins" 2>&1) || status=$?
    assert_eq "$status" "1"
    assert_contains "$out" "APPIMAGE_RUNTIME_TAG"
}

test_fails_when_appimage_runtime_sha256_drifts() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    sed -i 's/2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d/ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff/' "$t/repo/.github/workflows/ci.yml"

    local out status=0
    out=$("$t/repo/scripts/check-drive-packaging-pins" 2>&1) || status=$?
    assert_eq "$status" "1"
    assert_contains "$out" "APPIMAGE_RUNTIME_SHA256_AMD64"
}

test_fails_when_secondary_workflow_drifts() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    cat >"$t/repo/.github/workflows/nightly-flake.yml" <<'EOF'
jobs:
  drive-checks:
    steps:
      - name: Install pinned nfpm and AppImage Type 2 runtime
        env:
          NFPM_VERSION: "2.48.0"
          NFPM_SHA256_AMD64: "494554fc9105c0bcea5c5e8e6cb9b4ac155ff5b22f27501c9e9e8d8803ca1c15"
          NFPM_SHA256_ARM64: "c8fbda66464c76d0dff238ac6edbca5d818c14b333a10611f7dd9a492b7cefde"
          APPIMAGE_RUNTIME_TAG: "20251108"
          APPIMAGE_RUNTIME_SHA256_AMD64: "2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d"
          APPIMAGE_RUNTIME_SHA256_ARM64: "00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444"
        run: |
          echo "${nfpm_sha}  ${tmp_dir}/${nfpm_tarball}" | sha256sum -c -
          sudo tar -C /usr/local/bin -xzf "${tmp_dir}/${nfpm_tarball}" nfpm
          echo "${rt_sha}  ${tmp_dir}/${rt_name}" | sha256sum -c -
          sudo install -m 0755 "${tmp_dir}/${rt_name}" "/usr/local/share/outpost-drive-ci/${rt_name}"
EOF

    local out status=0
    out=$("$t/repo/scripts/check-drive-packaging-pins" 2>&1) || status=$?
    assert_eq "$status" "1"
    assert_contains "$out" "nightly-flake.yml"
    assert_contains "$out" "NFPM_VERSION"
}

test_fails_when_secondary_workflow_drops_sha256sum_check() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    cat >"$t/repo/.github/workflows/nightly-flake.yml" <<'EOF'
jobs:
  drive-checks:
    steps:
      - name: Install pinned nfpm and AppImage Type 2 runtime
        env:
          NFPM_VERSION: "2.49.2"
          NFPM_SHA256_AMD64: "494554fc9105c0bcea5c5e8e6cb9b4ac155ff5b22f27501c9e9e8d8803ca1c15"
          NFPM_SHA256_ARM64: "c8fbda66464c76d0dff238ac6edbca5d818c14b333a10611f7dd9a492b7cefde"
          APPIMAGE_RUNTIME_TAG: "20251108"
          APPIMAGE_RUNTIME_SHA256_AMD64: "2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d"
          APPIMAGE_RUNTIME_SHA256_ARM64: "00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444"
        run: |
          sudo tar -C /usr/local/bin -xzf "${tmp_dir}/${nfpm_tarball}" nfpm
          sudo install -m 0755 "${tmp_dir}/${rt_name}" "/usr/local/share/outpost-drive-ci/${rt_name}"
EOF

    local out status=0
    out=$("$t/repo/scripts/check-drive-packaging-pins" 2>&1) || status=$?
    assert_eq "$status" "1"
    assert_contains "$out" "nightly-flake.yml"
    assert_contains "$out" "sha256sum -c -"
}

test_fails_when_ci_workflow_missing_required_pins() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    cat >"$t/repo/.github/workflows/ci.yml" <<'EOF'
jobs:
  drive-checks:
    runs-on: ubuntu-latest
    steps:
      - run: make ci-drive-checks
EOF

    local out status=0
    out=$("$t/repo/scripts/check-drive-packaging-pins" 2>&1) || status=$?
    assert_eq "$status" "1"
    assert_contains "$out" "missing"
}

test_passes_on_real_repo() {
    local out
    out=$("$script" 2>&1)
    assert_contains "$out" "Drive packaging pin parity check passed"
    assert_contains "$out" ".github/workflows/ci.yml"
    assert_contains "$out" ".github/workflows/nightly-flake.yml"
}

make_drive_fallback_fixture() {
    local dir=$1
    local script_name=$2
    mkdir -p "$dir/repo/drive/ci" "$dir/bin" "$dir/empty-sysroot"
    cp -- "$root/drive/ci/$script_name" "$dir/repo/drive/ci/$script_name"
    chmod +x "$dir/repo/drive/ci/$script_name"

    cat >"$dir/repo/drive/ci/linux-test-env.sh" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >"$dir/linux-test-env.args"
exit 0
EOF
    chmod +x "$dir/repo/drive/ci/linux-test-env.sh"

    cat >"$dir/bin/docker" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >"$dir/docker.args"
exit 0
EOF
    chmod +x "$dir/bin/docker"

    local cmd bin_path
    for cmd in bash dirname pwd uname env; do
        bin_path=$(command -v "$cmd")
        ln -sf "$bin_path" "$dir/bin/$cmd"
    done
}

test_packaging_fail_fast_blocks_docker_fallback() {
    local t="$scratch/$current"
    make_drive_fallback_fixture "$t" "10-packaging.sh"

    local out status=0
    out=$(
        env -i PATH="$t/bin" HOME="$t" TMPDIR="${TMPDIR:-/tmp}" \
            OUTPOST_DRIVE_NO_DOCKER_FALLBACK=1 \
            OUTPOST_DRIVE_SYSROOT="$t/empty-sysroot" \
            "$t/bin/bash" "$t/repo/drive/ci/10-packaging.sh" 2>&1
    ) || status=$?
    assert_eq "$status" "1"
    assert_contains "$out" "OUTPOST_DRIVE_NO_DOCKER_FALLBACK"
    [[ ! -e "$t/linux-test-env.args" ]] || fail "linux-test-env.sh must not be invoked when OUTPOST_DRIVE_NO_DOCKER_FALLBACK=1"
    [[ ! -e "$t/docker.args" ]] || fail "docker must not be invoked when OUTPOST_DRIVE_NO_DOCKER_FALLBACK=1"
}

test_packaging_local_preserves_docker_fallback() {
    local t="$scratch/$current"
    make_drive_fallback_fixture "$t" "10-packaging.sh"

    local out status=0
    out=$(
        env -i PATH="$t/bin" HOME="$t" TMPDIR="${TMPDIR:-/tmp}" \
            OUTPOST_DRIVE_SYSROOT="$t/empty-sysroot" \
            "$t/bin/bash" "$t/repo/drive/ci/10-packaging.sh" 2>&1
    ) || status=$?
    assert_eq "$status" "0"
    [[ -f "$t/linux-test-env.args" ]] || fail "expected local fallback to invoke linux-test-env.sh"
    assert_eq "$(cat "$t/linux-test-env.args")" "--no-fuse -- drive/ci/10-packaging.sh"
}

test_packaging_missing_appimage_runtime_triggers_fail_fast() {
    local t="$scratch/$current"
    make_drive_fallback_fixture "$t" "10-packaging.sh"
    mkdir -p "$t/sysroot/usr/lib/cmake/KF6KIO"
    touch "$t/sysroot/usr/lib/cmake/KF6KIO/KF6KIOConfig.cmake"
    local tool
    for tool in nfpm dpkg-deb rpm mksquashfs desktop-file-validate shellcheck; do
        printf '#!/usr/bin/env bash\nexit 0\n' >"$t/bin/$tool"
        chmod +x "$t/bin/$tool"
    done

    local out status=0
    out=$(
        env -i PATH="$t/bin" HOME="$t" TMPDIR="${TMPDIR:-/tmp}" \
            OUTPOST_DRIVE_NO_DOCKER_FALLBACK=1 \
            OUTPOST_DRIVE_SYSROOT="$t/sysroot" \
            "$t/bin/bash" "$t/repo/drive/ci/10-packaging.sh" 2>&1
    ) || status=$?
    assert_eq "$status" "1"
    assert_contains "$out" "appimage-runtime"
    assert_contains "$out" "OUTPOST_DRIVE_NO_DOCKER_FALLBACK"
    [[ ! -e "$t/linux-test-env.args" ]] || fail "linux-test-env.sh must not be invoked when AppImage runtime is missing under fail-fast"
}

test_strata_fail_fast_blocks_docker_fallback() {
    local t="$scratch/$current"
    make_drive_fallback_fixture "$t" "12-strata.sh"

    local out status=0
    out=$(
        env -i PATH="$t/bin" HOME="$t" TMPDIR="${TMPDIR:-/tmp}" \
            OUTPOST_DRIVE_NO_DOCKER_FALLBACK=1 \
            "$t/bin/bash" "$t/repo/drive/ci/12-strata.sh" 2>&1
    ) || status=$?
    assert_eq "$status" "1"
    assert_contains "$out" "OUTPOST_DRIVE_NO_DOCKER_FALLBACK"
    [[ ! -e "$t/linux-test-env.args" ]] || fail "linux-test-env.sh must not be invoked by 12-strata.sh when OUTPOST_DRIVE_NO_DOCKER_FALLBACK=1"
}

test_strata_local_preserves_docker_fallback() {
    local t="$scratch/$current"
    make_drive_fallback_fixture "$t" "12-strata.sh"

    local out status=0
    out=$(
        env -i PATH="$t/bin" HOME="$t" TMPDIR="${TMPDIR:-/tmp}" \
            "$t/bin/bash" "$t/repo/drive/ci/12-strata.sh" 2>&1
    ) || status=$?
    assert_eq "$status" "0"
    [[ -f "$t/linux-test-env.args" ]] || fail "expected local fallback in 12-strata.sh to invoke linux-test-env.sh"
    assert_eq "$(cat "$t/linux-test-env.args")" "-- drive/ci/12-strata.sh"
}

test_dolphin_fail_fast_blocks_docker_fallback() {
    local t="$scratch/$current"
    make_drive_fallback_fixture "$t" "09-dolphin.sh"

    local out status=0
    out=$(
        env -i PATH="$t/bin" HOME="$t" TMPDIR="${TMPDIR:-/tmp}" \
            OUTPOST_DRIVE_NO_DOCKER_FALLBACK=1 \
            OUTPOST_DRIVE_SYSROOT="$t/empty-sysroot" \
            "$t/bin/bash" "$t/repo/drive/ci/09-dolphin.sh" 2>&1
    ) || status=$?
    assert_eq "$status" "1"
    assert_contains "$out" "OUTPOST_DRIVE_NO_DOCKER_FALLBACK"
    [[ ! -e "$t/linux-test-env.args" ]] || fail "linux-test-env.sh must not be invoked by 09-dolphin.sh when OUTPOST_DRIVE_NO_DOCKER_FALLBACK=1"
}

test_dolphin_local_preserves_docker_fallback() {
    local t="$scratch/$current"
    make_drive_fallback_fixture "$t" "09-dolphin.sh"

    local out status=0
    out=$(
        env -i PATH="$t/bin" HOME="$t" TMPDIR="${TMPDIR:-/tmp}" \
            OUTPOST_DRIVE_SYSROOT="$t/empty-sysroot" \
            "$t/bin/bash" "$t/repo/drive/ci/09-dolphin.sh" 2>&1
    ) || status=$?
    assert_eq "$status" "0"
    [[ -f "$t/linux-test-env.args" ]] || fail "expected local fallback in 09-dolphin.sh to invoke linux-test-env.sh"
    assert_eq "$(cat "$t/linux-test-env.args")" "--no-fuse -- drive/ci/09-dolphin.sh"
}

make_appimage_glibc_fixture() {
    local dir=$1
    local glibc_ver=$2
    mkdir -p "$dir/bin" "$dir/out"
    printf '#!/usr/bin/env bash\nexit 0\n' >"$dir/outpost-drive"
    printf '#!/usr/bin/env bash\nexit 0\n' >"$dir/outpost-drive-ui"
    chmod +x "$dir/outpost-drive" "$dir/outpost-drive-ui"

    if [[ -n $glibc_ver ]]; then
        cat >"$dir/bin/readelf" <<EOF
#!/usr/bin/env bash
cat <<'OUT'
Version needs section '.gnu.version_r' contains 1 entry:
  0x0000: Version: 1  File: libc.so.6  Cnt: 2
  0x0010:   Name: GLIBC_2.34  Flags: none  Version: 2
  0x0020:   Name: GLIBC_${glibc_ver}  Flags: none  Version: 3
OUT
EOF
        chmod +x "$dir/bin/readelf"
    fi
}

test_appimage_glibc_ceiling_fails_with_remediation_when_exceeded() {
    local t="$scratch/$current"
    make_appimage_glibc_fixture "$t" "2.42"

    local out status=0
    out=$(
        PATH="$t/bin:$PATH" \
            "$root/drive/packaging/appimage/build-appimage.sh" \
            --core-bin "$t/outpost-drive" \
            --tray-bin "$t/outpost-drive-ui" \
            --output-dir "$t/out" \
            --version "0.1.0" \
            --max-glibc "2.41" \
            --appdir-only 2>&1
    ) || status=$?
    assert_eq "$status" "1"
    assert_contains "$out" "GLIBC_2.42"
    assert_contains "$out" "2.41"
    assert_contains "$out" "Debian trixie"
    assert_contains "$out" "drive/ci/linux-test-env.sh"
}

test_appimage_glibc_ceiling_passes_at_exact_trixie_floor() {
    local t="$scratch/$current"
    make_appimage_glibc_fixture "$t" "2.41"

    local out status=0
    out=$(
        PATH="$t/bin:$PATH" \
            "$root/drive/packaging/appimage/build-appimage.sh" \
            --core-bin "$t/outpost-drive" \
            --tray-bin "$t/outpost-drive-ui" \
            --output-dir "$t/out" \
            --version "0.1.0" \
            --max-glibc "2.41" \
            --appdir-only 2>&1
    ) || status=$?
    assert_eq "$status" "0"
    assert_contains "$out" "max GLIBC symbol version: 2.41"
    assert_contains "$out" "Staged AppDir"
}

test_appimage_glibc_ceiling_fails_closed_without_readelf() {
    local t="$scratch/$current"
    make_appimage_glibc_fixture "$t" ""
    local cmd bin_path
    for cmd in bash dirname pwd uname awk env; do
        bin_path=$(command -v "$cmd")
        ln -sf "$bin_path" "$t/bin/$cmd"
    done

    local out status=0
    out=$(
        env -i PATH="$t/bin" HOME="$t" TMPDIR="${TMPDIR:-/tmp}" \
            "$t/bin/bash" "$root/drive/packaging/appimage/build-appimage.sh" \
            --core-bin "$t/outpost-drive" \
            --tray-bin "$t/outpost-drive-ui" \
            --output-dir "$t/out" \
            --version "0.1.0" \
            --max-glibc "2.41" \
            --appdir-only 2>&1
    ) || status=$?
    assert_eq "$status" "1"
    assert_contains "$out" "readelf"
}

test_packaging_script_enforces_trixie_glibc_ceiling() {
    local pkg_script
    pkg_script=$(cat "$root/drive/ci/10-packaging.sh")
    assert_not_contains "$pkg_script" "--max-glibc 2.99"
    assert_contains "$pkg_script" 'OUTPOST_DRIVE_MAX_GLIBC:-2.41'
    # shellcheck disable=SC2016
    assert_contains "$pkg_script" '--max-glibc "$max_glibc"'
    assert_contains "$pkg_script" "Debian trixie"
    assert_contains "$pkg_script" "drive/ci/linux-test-env.sh"
    assert_contains "$pkg_script" 'resolved.startswith("/usr/lib/")'
}

run lint
run test_passes_when_pins_match
run test_fails_when_nfpm_version_drifts
run test_fails_when_nfpm_sha256_drifts
run test_fails_when_appimage_runtime_tag_drifts
run test_fails_when_appimage_runtime_sha256_drifts
run test_fails_when_secondary_workflow_drifts
run test_fails_when_secondary_workflow_drops_sha256sum_check
run test_fails_when_ci_workflow_missing_required_pins
run test_passes_on_real_repo
run test_packaging_fail_fast_blocks_docker_fallback
run test_packaging_local_preserves_docker_fallback
run test_packaging_missing_appimage_runtime_triggers_fail_fast
run test_strata_fail_fast_blocks_docker_fallback
run test_strata_local_preserves_docker_fallback
run test_dolphin_fail_fast_blocks_docker_fallback
run test_dolphin_local_preserves_docker_fallback
run test_appimage_glibc_ceiling_fails_with_remediation_when_exceeded
run test_appimage_glibc_ceiling_passes_at_exact_trixie_floor
run test_appimage_glibc_ceiling_fails_closed_without_readelf
run test_packaging_script_enforces_trixie_glibc_ceiling

if ((failures > 0)); then
    printf '%d failure(s)\n' "$failures" >&2
    exit 1
fi
echo "All check-drive-packaging-pins tests passed."
