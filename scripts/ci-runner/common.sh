# shellcheck shell=bash disable=SC2034 # Used by the scripts that source this.
# Shared settings for install.sh and uninstall.sh. Sourced, not executed.

repo=tumbleweedlabs/outpost
ci_user=outpost-ci
ci_home=/var/lib/outpost-ci
# Root-only download area. Root never writes by path inside directories the
# runner user owns, where a job could plant a symlink.
download_dir=/var/cache/outpost-ci-runner
runner_count=2
runner_label=outpost
# Pinned actions/runner release. The SHA-256 comes from the release notes'
# "linux-x64" line. Runners update themselves after registration.
runner_version=2.338.2
runner_sha256=baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40
unit_dir=/etc/systemd/system
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
root=$(cd -- "$here/../.." && pwd)

die() {
    printf 'error: %s\n' "$*" >&2
    exit 1
}

say() {
    printf '==> %s\n' "$*" >&2
}

require_root_and_token() {
    [[ $EUID -eq 0 ]] || die "run with sudo: GH_TOKEN=\"\$(gh auth token)\" sudo --preserve-env=GH_TOKEN $0"
    [[ -n ${GH_TOKEN:-} ]] || die "GH_TOKEN is not set; run: GH_TOKEN=\"\$(gh auth token)\" sudo --preserve-env=GH_TOKEN $0"
    command -v curl >/dev/null || die "curl is required"
    command -v jq >/dev/null || die "jq is required"
}

# github METHOD PATH: calls the REST API with GH_TOKEN, prints the JSON body.
# The token goes to curl through a file descriptor: argv is world-readable.
github() {
    local method=$1 path=$2
    curl --fail-with-body --silent --show-error --location \
        --request "$method" \
        --header "Accept: application/vnd.github+json" \
        --header "X-GitHub-Api-Version: 2022-11-28" \
        --header @<(printf 'Authorization: Bearer %s\n' "$GH_TOKEN") \
        "https://api.github.com/$path"
}

runner_name() {
    printf 'outpost-ci-%s' "$1"
}

runner_dir() {
    printf '%s/runner-%s' "$ci_home" "$1"
}

# runner_id NAME: prints the GitHub runner id for NAME, or nothing.
runner_id() {
    github GET "repos/$repo/actions/runners?per_page=100" |
        jq -r --arg name "$1" '.runners[] | select(.name == $name) | .id'
}

# as_ci CMD...: runs CMD as the runner user with the same environment the
# systemd unit gives jobs, so caches and temp files land in the runner's home.
as_ci() {
    # Start in the runner's home: the caller's directory may be unreadable to it.
    (cd "$ci_home" && runuser -u "$ci_user" -- env -i \
        HOME="$ci_home" \
        USER="$ci_user" \
        XDG_CACHE_HOME="$ci_home/cache" \
        XDG_CONFIG_HOME="$ci_home/config" \
        LANG=C.UTF-8 \
        PATH=/usr/local/sbin:/usr/local/bin:/usr/bin \
        TMPDIR="$ci_home/tmp/install" \
        GOCACHE="$ci_home/cache/go-build" \
        GOMODCACHE="$ci_home/go/pkg/mod" \
        npm_config_cache="$ci_home/cache/npm" \
        PLAYWRIGHT_BROWSERS_PATH="$ci_home/cache/ms-playwright" \
        "$@")
}
