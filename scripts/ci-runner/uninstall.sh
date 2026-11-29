#!/usr/bin/env bash
# Removes both self-hosted runners from GitHub and from this machine: the
# systemd units, the outpost-ci user and its home. Delete the CI_RUNS_ON
# repository variable first so queued jobs go to hosted runners. It leaves
# the shellcheck package installed.
#
#   GH_TOKEN="$(gh auth token)" sudo --preserve-env=GH_TOKEN scripts/ci-runner/uninstall.sh
set -euo pipefail

# shellcheck source-path=SCRIPTDIR source=common.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

main() {
    require_root_and_token
    local n name dir id
    for n in $(seq 1 "$runner_count"); do
        name=$(runner_name "$n")
        dir=$(runner_dir "$n")
        systemctl disable --now --quiet "outpost-ci-runner@$n.service" 2>/dev/null || true
        id=$(runner_id "$name")
        if [[ -n $id ]]; then
            say "removing $name from GitHub"
            github DELETE "repos/$repo/actions/runners/$id" >/dev/null
        fi
        rm -f -- "$dir/.runner" "$dir/.credentials" "$dir/.credentials_rsaparams"
    done
    rm -f -- "$unit_dir/outpost-ci-runner@.service" "$unit_dir/outpostci.slice" \
        "$unit_dir/outpost-ci.slice"
    systemctl daemon-reload
    if id "$ci_user" >/dev/null 2>&1; then
        say "removing user $ci_user and $ci_home"
        # Job processes (Chromium, test servers) can outlive the runner service.
        pkill -KILL -u "$ci_user" || true
        local tries=0
        while pgrep -u "$ci_user" >/dev/null && ((tries++ < 20)); do sleep 0.5; done
        userdel "$ci_user"
    fi
    rm -rf -- "$ci_home" "$download_dir"
    say "done"
}

main "$@"
