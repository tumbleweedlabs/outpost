#!/usr/bin/env bash
# Installs the two self-hosted GitHub Actions runners that run Outpost's
# required CI on this machine. Idempotent: rerunning it repairs what is
# missing and leaves working runners alone.
#
#   GH_TOKEN="$(gh auth token)" sudo --preserve-env=GH_TOKEN scripts/ci-runner/install.sh
#
# GH_TOKEN must be able to manage the repository's runners (admin on the repo).
# See docs/adr/0023-required-ci-runs-on-a-self-hosted-runner.md.
set -euo pipefail

# shellcheck source-path=SCRIPTDIR source=common.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

# Arch packages the Chromium headless shell links against. pacman -T prints
# the ones that are missing.
chromium_packages=(
    alsa-lib at-spi2-core cairo dbus expat glib2 libcups libdrm libx11 libxcb
    libxcomposite libxdamage libxext libxfixes libxkbcommon libxrandr mesa nspr
    nss pango
)

# sudo_grants USER: succeeds if sudoers lets USER run any command. Entries
# that only deny commands (like "(ALL) !/usr/bin/asdcontrol") grant nothing.
sudo_grants() {
    sudo -l -U "$1" | awk '
        /may run the following commands/ { listing = 1; next }
        listing && NF {
            sub(/^[[:space:]]*\([^)]*\)[[:space:]]*/, "")
            gsub(/[A-Z_]+:[[:space:]]*/, "")
            n = split($0, cmds, /,[[:space:]]*/)
            for (i = 1; i <= n; i++) if (cmds[i] !~ /^!/) found = 1
        }
        END { exit !found }
    '
}

create_user() {
    if id "$ci_user" >/dev/null 2>&1; then
        say "user $ci_user exists"
    else
        say "creating system user $ci_user"
        useradd --system --user-group --create-home --home-dir "$ci_home" \
            --shell /usr/bin/nologin "$ci_user"
    fi
    if id -nG "$ci_user" | tr ' ' '\n' | grep -qxE 'wheel|sudo|root'; then
        die "$ci_user is in a privileged group; remove it before continuing"
    fi
    if command -v sudo >/dev/null && sudo_grants "$ci_user"; then
        die "$ci_user has sudo rights; remove them before continuing"
    fi
    # The home is root-owned so jobs cannot swap its top-level directories,
    # which root creates below, for symlinks.
    chown "root:$ci_user" "$ci_home"
    chmod 0750 "$ci_home"
    rm -rf -- "$ci_home/downloads" # Used by earlier versions of this script.
    local dir
    for dir in tmp cache config go $(seq -f 'runner-%g' 1 "$runner_count"); do
        [[ -L $ci_home/$dir ]] && die "$ci_home/$dir is a symlink; remove it, then rerun"
        install -d -o "$ci_user" -g "$ci_user" -m 0700 "$ci_home/$dir"
    done
    as_ci mkdir -p -m 0700 "$ci_home/tmp/install"
}

install_tools() {
    # The contract job's check-land-group lint requires shellcheck when CI is
    # set. The runner's PATH is the system PATH, so it must be installed there.
    if ! PATH=/usr/local/sbin:/usr/local/bin:/usr/bin command -v shellcheck >/dev/null; then
        command -v pacman >/dev/null || die "install shellcheck system-wide (e.g. /usr/bin/shellcheck), then rerun"
        say "installing shellcheck"
        pacman -S --needed --noconfirm shellcheck
    fi
    local tool
    for tool in git make gcc tar node npm flock; do
        PATH=/usr/local/sbin:/usr/local/bin:/usr/bin command -v "$tool" >/dev/null ||
            die "$tool is missing from the system PATH; install it, then rerun"
    done
    # The DAV interop workflow builds its Radicale environment with venv.
    PATH=/usr/local/sbin:/usr/local/bin:/usr/bin python3 -c 'import venv' 2>/dev/null ||
        die "python3 with the venv module is missing from the system PATH; install it, then rerun"
}

download_runner() {
    install -d -o root -g root -m 0700 "$download_dir"
    local tarball="$download_dir/actions-runner-linux-x64-$runner_version.tar.gz"
    if [[ ! -f $tarball ]] || ! echo "$runner_sha256  $tarball" | sha256sum --check --status; then
        say "downloading actions/runner $runner_version"
        local part="$tarball.part"
        curl --fail --silent --show-error --location --output "$part" \
            "https://github.com/actions/runner/releases/download/v$runner_version/actions-runner-linux-x64-$runner_version.tar.gz"
        echo "$runner_sha256  $part" | sha256sum --check --status ||
            { rm -f -- "$part"; die "actions/runner checksum mismatch"; }
        mv -- "$part" "$tarball"
    fi
    printf '%s' "$tarball"
}

configure_runner() {
    local n=$1 tarball=$2
    local name dir
    name=$(runner_name "$n")
    dir=$(runner_dir "$n")
    if [[ ! -x $dir/config.sh ]]; then
        say "unpacking $name"
        # Root opens the tarball; the runner user only sees it on stdin.
        as_ci tar -xzf - -C "$dir" <"$tarball"
    fi
    if [[ -f $dir/.runner && -n $(runner_id "$name") ]]; then
        say "$name is registered"
        return
    fi
    # Local config without a GitHub registration (or the reverse) is stale.
    rm -f -- "$dir/.runner" "$dir/.credentials" "$dir/.credentials_rsaparams"
    say "registering $name"
    local token
    token=$(github POST "repos/$repo/actions/runners/registration-token" | jq -r .token)
    # The token reaches config.sh on stdin and then its environment, never
    # argv or a file.
    # shellcheck disable=SC2016 # Expanded by the inner bash.
    as_ci bash -c 'cd "$1" && ACTIONS_RUNNER_INPUT_TOKEN=$(cat) exec ./config.sh \
        --unattended --replace --url "https://github.com/$2" --name "$3" \
        --labels "$4" --work _work' \
        _ "$dir" "$repo" "$name" "$runner_label" <<<"$token" ||
        die "registering $name failed"
}

install_units() {
    local changed=0 file
    if [[ -e $unit_dir/outpost-ci.slice ]]; then
        # Earlier versions used this name, which systemd nests in outpost.slice.
        rm -f -- "$unit_dir/outpost-ci.slice"
        changed=1
    fi
    for file in outpostci.slice outpost-ci-runner@.service; do
        if ! cmp -s "$here/$file" "$unit_dir/$file"; then
            install -m 0644 "$here/$file" "$unit_dir/$file"
            changed=1
        fi
    done
    local n units=()
    for n in $(seq 1 "$runner_count"); do
        units+=("outpost-ci-runner@$n.service")
    done
    if [[ $changed -eq 1 ]]; then
        # Restarting cancels running jobs, so only do it when units changed.
        # KillMode=process leaves job processes behind on stop, so clear
        # everything the runner user runs. Reload only once they are stopped:
        # systemd keeps a running unit in its old slice.
        systemctl stop "${units[@]}" 2>/dev/null || true
        pkill -KILL -u "$ci_user" || true
        systemctl daemon-reload
    fi
    systemctl enable --quiet "${units[@]}"
    systemctl start "${units[@]}"
}

wait_online() {
    say "waiting for runners to come online"
    local deadline=$((SECONDS + 90)) online
    while ((SECONDS < deadline)); do
        online=$(github GET "repos/$repo/actions/runners?per_page=100" |
            jq --arg label "$runner_label" \
                '[.runners[] | select(.status == "online") | select(any(.labels[]; .name == $label))] | length')
        if ((online == runner_count)); then
            github GET "repos/$repo/actions/runners?per_page=100" |
                jq -r '.runners[] | "\(.name)\t\(.status)\t\([.labels[].name] | join(","))"'
            return
        fi
        sleep 3
    done
    die "expected $runner_count online runners labeled $runner_label, saw ${online:-0}; check: journalctl -u 'outpost-ci-runner@*'"
}

# check_chromium: installs the locked Playwright version as the runner user and
# launches the Chromium headless shell the way the e2e suite does. This also
# warms the runner's browser cache.
check_chromium() {
    say "checking that Chromium launches as $ci_user"
    local version probe
    version=$(jq -r '.packages["node_modules/playwright"].version' "$root/web/package-lock.json")
    probe="$ci_home/tmp/install/chromium-probe"
    as_ci rm -rf -- "$probe"
    as_ci mkdir -p "$probe"
    as_ci npm install --prefix "$probe" --no-save --no-audit --no-fund --silent "playwright@$version" >/dev/null
    as_ci "$probe/node_modules/.bin/playwright" install --only-shell chromium >/dev/null
    local launched=0
    # shellcheck disable=SC2016 # JavaScript, not shell.
    if as_ci node -e '
        const { chromium } = require(process.argv[1]);
        (async () => {
            const browser = await chromium.launch();
            const page = await browser.newPage();
            await page.setContent("<p>ok</p>");
            await browser.close();
        })().catch((err) => { console.error(err.message); process.exit(1); });
    ' "$probe/node_modules/playwright"; then
        launched=1
    fi
    local missing
    missing=$(pacman -T "${chromium_packages[@]}" 2>/dev/null || true)
    as_ci rm -rf -- "$probe"
    if [[ $launched -eq 1 ]]; then
        say "Chromium $version headless shell launches"
        return
    fi
    if [[ -n $missing ]]; then
        printf 'Chromium did not launch. Missing Arch packages:\n  sudo pacman -S --needed %s\n' \
            "$(tr '\n' ' ' <<<"$missing")" >&2
    else
        echo "Chromium did not launch, and no known dependency package is missing; check the error above." >&2
    fi
    exit 1
}

main() {
    require_root_and_token
    create_user
    install_tools
    local tarball n
    tarball=$(download_runner)
    for n in $(seq 1 "$runner_count"); do
        configure_runner "$n" "$tarball"
    done
    install_units
    wait_online
    check_chromium
    say "done. Route required CI here with: gh variable set CI_RUNS_ON -R $repo --body '[\"self-hosted\",\"$runner_label\"]'"
}

main "$@"
