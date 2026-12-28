#!/usr/bin/env bash
# Links a static Outpost binary with version 0.0.0-dev.<short-sha>, packages it
# through Dockerfile's `--target prebuilt` using a named BuildKit build context
# (with zero Go or Node compilation inside Docker), and verifies the resulting
# image end to end through scripts/test-docker.sh across both Compose modes.
#
# Usage:
#   scripts/test-docker-prebuilt.sh [--platform linux/amd64|linux/arm64]
#                                   [--version <version>]
#                                   [--compose both|dev|reference]
#                                   [--skip-web-build]
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)

platform="linux/amd64"
version=""
compose_mode="both"
skip_web_build=0

die() {
    echo "test-docker-prebuilt: $*" >&2
    exit 1
}

usage() {
    cat <<'EOF'
usage: scripts/test-docker-prebuilt.sh [options]

Options:
  --platform <os/arch>        Target platform (linux/amd64 or linux/arm64;
                              default: linux/amd64).
  --version <version>         ServerVersion to stamp via -ldflags
                              (default: 0.0.0-dev.<7-char HEAD sha>).
  --compose <mode>            Compose smoke mode: both, dev, or reference
                              (default: both).
  --skip-web-build            Reuse existing web/build instead of running npm.
  -h, --help                  Show this help message.
EOF
}

while (($# > 0)); do
    case $1 in
    --platform)
        (($# >= 2)) && [[ -n $2 ]] || die "--platform requires a value"
        platform=$2
        shift 2
        ;;
    --version)
        (($# >= 2)) && [[ -n $2 ]] || die "--version requires a value"
        version=$2
        shift 2
        ;;
    --compose)
        (($# >= 2)) && [[ -n $2 ]] || die "--compose requires both, dev, or reference"
        compose_mode=$2
        shift 2
        ;;
    --skip-web-build)
        skip_web_build=1
        shift
        ;;
    -h | --help)
        usage
        exit 0
        ;;
    *)
        echo "test-docker-prebuilt: unknown argument: $1" >&2
        usage >&2
        exit 2
        ;;
    esac
done

case $platform in
linux/amd64 | linux/arm64) ;;
*)
    die "unsupported platform '$platform' (expected linux/amd64 or linux/arm64)"
    ;;
esac

case $compose_mode in
both) compose_modes=(dev reference) ;;
dev | reference) compose_modes=("$compose_mode") ;;
*)
    die "--compose must be both, dev, or reference, not '$compose_mode'"
    ;;
esac

if [[ -n $version && ! $version =~ ^[0-9A-Za-z.+-]+$ ]]; then
    die "invalid --version '$version' (expected characters from [0-9A-Za-z.+-])"
fi

cd -- "$root"

target_os=${platform%/*}
target_arch=${platform#*/}

server_arch=$(docker version --format '{{.Server.Arch}}')
if [[ $target_arch != "$server_arch" ]]; then
    die "Docker host is $server_arch, not $target_arch: run on a matching host or pass --platform linux/$server_arch"
fi

if [[ -z $version ]]; then
    short_sha=$(git rev-parse --short=7 HEAD)
    version="0.0.0-dev.$short_sha"
fi
if [[ ! $version =~ ^[0-9A-Za-z.+-]+$ ]]; then
    die "invalid --version '$version' (expected characters from [0-9A-Za-z.+-])"
fi

goroot=$(go env GOROOT)
[[ -s "$goroot/LICENSE" && -s "$goroot/PATENTS" ]] ||
    die "missing Go toolchain LICENSE/PATENTS under GOROOT ($goroot)"

if ((skip_web_build)); then
    [[ -f web/build/index.html ]] ||
        die "web/build/index.html is missing; omit --skip-web-build or build the web app first"
else
    if [[ ! -d web/node_modules ]]; then
        npm --prefix web ci
    fi
    npm --prefix web run build
fi

scratch=$(mktemp -d "${TMPDIR:-/tmp}/outpost-prebuilt-smoke.XXXXXX")
image="outpost-prebuilt-smoke:$(date +%s)-$$"
image_built=0

cleanup() {
    if ((image_built)); then
        docker image rm -f "$image" >/dev/null 2>&1 || true
    fi
    rm -rf -- "$scratch"
}
trap cleanup EXIT

prebuilt_ctx="$scratch/prebuilt-bin"
mkdir -p "$prebuilt_ctx/go-toolchain"
cp -- "$goroot/LICENSE" "$prebuilt_ctx/go-toolchain/LICENSE"
cp -- "$goroot/PATENTS" "$prebuilt_ctx/go-toolchain/PATENTS"

echo "Linking prebuilt $platform Outpost binary (version $version)"
CGO_ENABLED=0 GOOS="$target_os" GOARCH="$target_arch" \
    go build -trimpath -buildvcs=false -tags webui \
    -ldflags "-X github.com/tumbleweedlabs/outpost/internal/version.ServerVersion=$version" \
    -o "$prebuilt_ctx/outpost" ./cmd/outpost
chmod 0755 "$prebuilt_ctx/outpost"

echo "Building Dockerfile --target prebuilt ($platform) from named BuildKit context"
build_log="$scratch/buildx.log"
docker buildx build \
    --platform "$platform" \
    --target prebuilt \
    --build-context "prebuilt-bin=$prebuilt_ctx" \
    --progress=plain \
    --load \
    -t "$image" \
    . 2>&1 | tee "$build_log"
image_built=1

if grep -Eq '\[([^]]*[[:space:]])?(web-build|go-build)[[:space:]]' "$build_log"; then
    die "Dockerfile --target prebuilt ran web-build or go-build inside Docker"
fi

actual_platform=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' -- "$image")
if [[ $actual_platform != "$platform" ]]; then
    die "built image platform is '$actual_platform', expected '$platform'"
fi

for mode in "${compose_modes[@]}"; do
    OUTPOST_IMAGE="$image" OUTPOST_EXPECT_VERSION="$version" \
        bash "$root/scripts/test-docker.sh" --compose "$mode"
done

echo "test-docker-prebuilt: PASS ($platform, version $version, compose: ${compose_modes[*]})"
