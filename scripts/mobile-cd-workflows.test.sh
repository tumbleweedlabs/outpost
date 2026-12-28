#!/usr/bin/env bash
# Lints .github/workflows/mobile-dogfood.yml, .github/workflows/mobile-release.yml,
# and this test script, and verifies mobile CD workflow contracts by checking job
# topology/gating and directly executing extracted workflow step scripts against
# real Node helpers (plan-mobile-dogfood.mjs, compute-build-number.mjs,
# upload-google-play.mjs) and a loopback GitHub API mock server.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
dogfood_wf="$root/.github/workflows/mobile-dogfood.yml"
release_wf="$root/.github/workflows/mobile-release.yml"

lint() {
    bash -n "${BASH_SOURCE[0]}"
    if shellcheck --version >/dev/null 2>&1; then
        shellcheck "${BASH_SOURCE[0]}"
    elif [[ -n ${CI:-} ]]; then
        echo "shellcheck is required in CI" >&2
        exit 1
    else
        echo "shellcheck not found; skipping lint (CI runs it)" >&2
    fi

    if command -v actionlint >/dev/null 2>&1; then
        (cd "$root" && actionlint .github/workflows/mobile-dogfood.yml .github/workflows/mobile-release.yml)
    elif [[ -n ${CI:-} ]]; then
        echo "actionlint is required in CI" >&2
        exit 1
    else
        echo "actionlint not found; skipping workflow lint (CI runs it)" >&2
    fi
}

scratch=$(mktemp -d "${TMPDIR:-/tmp}/mobile-cd-workflows-test.XXXXXX")
scratch=$(cd -- "$scratch" && pwd -P)
gh_api_pid=""

cleanup() {
    exec 3<&- 2>/dev/null || true
    if [[ -n $gh_api_pid ]]; then
        kill "$gh_api_pid" >/dev/null 2>&1 || true
    fi
    rm -rf -- "$scratch"
}
trap cleanup EXIT

failures=0
current=""

fail() {
    printf 'FAIL %s: %s\n' "$current" "$*" >&2
    exit 1
}

assert_eq() {
    local got=$1 want=$2 msg=${3:-value mismatch}
    [[ $got == "$want" ]] || fail "$msg: expected '$want'; got '$got'"
}

assert_contains() {
    [[ $1 == *"$2"* ]] || fail "expected output to contain '$2'; got: $1"
}

assert_not_contains() {
    [[ $1 != *"$2"* ]] || fail "expected output not to contain '$2'; got: $1"
}

extract_job_block() {
    local wf=$1 job=$2
    awk -v job="$job" '
        $0 ~ "^  " job ":[[:space:]]*$" { in_job=1; print; next }
        in_job && /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { exit }
        in_job { print }
    ' "$wf"
}

extract_step_script() {
    local wf=$1 job=$2 step_name=$3
    awk -v job="$job" -v step="$step_name" '
        $0 ~ "^  " job ":[[:space:]]*$" { in_job=1; next }
        in_job && /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { exit }
        in_job && $0 ~ "^[[:space:]]*-[[:space:]]*name:[[:space:]]*" step "[[:space:]]*$" { found=1; next }
        found && /^[[:space:]]*run:[[:space:]]*\|[[:space:]]*$/ { in_run=1; next }
        in_run {
            if ($0 ~ /^[[:space:]]*$/) { print ""; next }
            match($0, /^[[:space:]]*/)
            if (indent == 0) { indent = RLENGTH }
            if (RLENGTH < indent) { exit }
            print substr($0, indent + 1)
        }
    ' "$wf"
}

run() {
    current=$1
    if ( set -euo pipefail; "$@" ); then
        printf 'PASS %s\n' "$1"
    else
        failures=$((failures + 1))
    fi
}

# Loopback mock GitHub Actions API server so real mobile/scripts/plan-mobile-dogfood.mjs
# runs offline inside the extracted workflow step scripts.
cat >"$scratch/mock_gh_api.py" <<'PY'
import json
import os
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

state_path = sys.argv[1]

def load_state():
    with open(state_path, "r", encoding="utf-8") as fh:
        return json.load(fh)

def save_state(state):
    with open(state_path, "w", encoding="utf-8") as fh:
        json.dump(state, fh)

class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _send_json(self, code, payload):
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        state = load_state()
        state.setdefault("requests", []).append(self.path)
        save_state(state)

        # /repos/<owner>/<repo>/actions/runs/<run_id>/attempts/<attempt>/jobs
        parts = [p for p in parsed.path.strip("/").split("/") if p]
        if len(parts) == 8 and parts[0] == "repos" and parts[3] == "actions" and parts[4] == "runs" and parts[6] == "attempts" and parts[7] == "jobs":
            self._send_json(404, {"message": "bad path"})
            return
        if len(parts) == 9 and parts[0] == "repos" and parts[3] == "actions" and parts[4] == "runs" and parts[6] == "attempts" and parts[8] == "jobs":
            key = f"{parts[5]}:{parts[7]}"
            jobs = state.get("attempt_jobs", {}).get(key, [])
            self._send_json(200, {"total_count": len(jobs), "jobs": jobs})
            return
        if len(parts) == 6 and parts[0] == "repos" and parts[3] == "actions" and parts[4] == "runs":
            run = state.get("runs_by_id", {}).get(parts[5])
            if not run:
                self._send_json(404, {"message": "Not Found"})
                return
            self._send_json(200, run)
            return
        if len(parts) == 7 and parts[0] == "repos" and parts[3] == "actions" and parts[4] == "workflows" and parts[6] == "runs":
            qs = urllib.parse.parse_qs(parsed.query)
            sha = (qs.get("head_sha") or [""])[0].lower()
            runs = state.get("runs_by_sha", {}).get(sha, [])
            self._send_json(200, {"total_count": len(runs), "workflow_runs": runs})
            return

        self._send_json(404, {"message": f"unhandled path {parsed.path}"})

server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
print(f"{os.getpid()} {server.server_address[1]}", flush=True)
server.serve_forever()
PY

gh_state="$scratch/gh_state.json"
printf '{"runs_by_id":{},"runs_by_sha":{},"attempt_jobs":{},"requests":[]}\n' >"$gh_state"

exec 3< <(python3 -I "$scratch/mock_gh_api.py" "$gh_state")
if ! IFS=' ' read -r gh_api_pid gh_api_port <&3 || [[ -z $gh_api_pid || -z $gh_api_port ]]; then
    echo "mock GitHub API server did not start" >&2
    exit 1
fi
GH_API_URL="http://127.0.0.1:$gh_api_port"

make_fake_main_repo() {
    local dir=$1
    mkdir -p "$dir/mobile/scripts" "$dir/docs"
    cp "$root/mobile/scripts/plan-mobile-dogfood.mjs" "$dir/mobile/scripts/plan-mobile-dogfood.mjs"
    git -C "$dir" init -q -b main
    git -C "$dir" config user.email test@example.test
    git -C "$dir" config user.name Test
    git -C "$dir" config commit.gpgsign false
    printf 'v1\n' >"$dir/mobile/app.txt"
    git -C "$dir" add -A
    git -C "$dir" commit -q -m "code commit"
    local sha1
    sha1=$(git -C "$dir" rev-parse HEAD)
    printf 'doc update\n' >"$dir/docs/readme.md"
    git -C "$dir" add -A
    git -C "$dir" commit -q -m "docs commit"
    local sha2
    sha2=$(git -C "$dir" rev-parse HEAD)
    git -C "$dir" update-ref refs/remotes/origin/main "$sha2"
    printf '%s %s\n' "$sha1" "$sha2"
}

seed_gh_ci_state() {
    local code_sha=$1 docs_sha=$2
    python3 -I - "$gh_state" "$code_sha" "$docs_sha" <<'PY'
import json, sys

state_path, code_sha, docs_sha = sys.argv[1:4]

def mk_run(run_id, attempt, sha, event="push", branch="main", repo="tumbleweedlabs/outpost", wf_path=".github/workflows/ci.yml", wf_name="CI", wf_id=4242):
    return {
        "id": run_id,
        "run_attempt": attempt,
        "head_sha": sha,
        "event": event,
        "head_branch": branch,
        "workflow_id": wf_id,
        "name": wf_name,
        "path": wf_path,
        "repository": {"full_name": repo},
        "head_repository": {"full_name": repo},
    }

substantive_green_jobs = [
    {"name": "plan", "status": "completed", "conclusion": "success", "run_attempt": 1},
    {"name": "all-go", "status": "completed", "conclusion": "success", "run_attempt": 1},
    {"name": "all-contract", "status": "completed", "conclusion": "success", "run_attempt": 1},
    {"name": "build-binaries", "status": "completed", "conclusion": "success", "run_attempt": 1},
    {"name": "go-vet", "status": "completed", "conclusion": "success", "run_attempt": 1},
    {"name": "mobile-checks", "status": "completed", "conclusion": "success", "run_attempt": 1},
    {"name": "mobile-unit (1/2)", "status": "completed", "conclusion": "success", "run_attempt": 1},
    {"name": "mobile-unit (2/2)", "status": "completed", "conclusion": "success", "run_attempt": 1},
    {"name": "mobile-integration", "status": "completed", "conclusion": "success", "run_attempt": 1},
    # Non-blocking telemetry / edge jobs failing must NOT block mobile dogfood!
    {"name": "report-main-flakes", "status": "completed", "conclusion": "failure", "run_attempt": 1},
    {"name": "vps-edge-build", "status": "completed", "conclusion": "failure", "run_attempt": 1},
    {"name": "vps-edge-promote", "status": "completed", "conclusion": "skipped", "run_attempt": 1},
]

docs_only_jobs = [
    {"name": "plan", "status": "completed", "conclusion": "success", "run_attempt": 1},
    {"name": "all-go", "status": "completed", "conclusion": "success", "run_attempt": 1},
    {"name": "all-contract", "status": "completed", "conclusion": "success", "run_attempt": 1},
    {"name": "build-binaries", "status": "completed", "conclusion": "skipped", "run_attempt": 1},
    {"name": "go-vet", "status": "completed", "conclusion": "skipped", "run_attempt": 1},
    {"name": "mobile-checks", "status": "completed", "conclusion": "skipped", "run_attempt": 1},
    {"name": "mobile-unit (1/1)", "status": "completed", "conclusion": "skipped", "run_attempt": 1},
    {"name": "mobile-integration", "status": "completed", "conclusion": "skipped", "run_attempt": 1},
]

code_run = mk_run(1001, 1, code_sha)
docs_run = mk_run(1002, 1, docs_sha)

state = {
    "runs_by_id": {
        "1001": code_run,
        "1002": docs_run,
    },
    "runs_by_sha": {
        code_sha: [code_run],
        docs_sha: [docs_run],
    },
    "attempt_jobs": {
        "1001:1": substantive_green_jobs,
        "1002:1": docs_only_jobs,
    },
    "requests": [],
}
with open(state_path, "w", encoding="utf-8") as fh:
    json.dump(state, fh)
PY
}

test_mobile_dogfood_workflow_structure_and_guards() {
    [[ -f $dogfood_wf ]] || fail "missing $dogfood_wf"

    local body select_job plan_job ota_job ios_job android_job
    body=$(cat "$dogfood_wf")
    select_job=$(extract_job_block "$dogfood_wf" "select")
    plan_job=$(extract_job_block "$dogfood_wf" "plan")
    ota_job=$(extract_job_block "$dogfood_wf" "publish-ota")
    ios_job=$(extract_job_block "$dogfood_wf" "build-ios")
    android_job=$(extract_job_block "$dogfood_wf" "build-android")

    # Triggers: workflow_run (CI on main), weekly schedule, workflow_dispatch inputs.
    assert_contains "$body" "workflow_run:"
    assert_contains "$body" 'workflows: ["CI"]'
    assert_contains "$body" "types: [completed]"
    assert_contains "$body" "branches: [main]"
    assert_contains "$body" "schedule:"
    assert_contains "$body" "cron:"
    assert_contains "$body" "workflow_dispatch:"
    assert_contains "$body" "force_native:"
    assert_contains "$body" "force_ota:"
    assert_contains "$body" "candidate_sha:"
    assert_contains "$body" "dry_run:"

    # Serialized FIFO concurrency under mobile-dogfood-main with queue: max.
    assert_contains "$body" "group: mobile-dogfood-main"
    assert_contains "$body" "cancel-in-progress: false"
    assert_contains "$body" "queue: max"

    # select job: canonical non-fork + default-off gate + actions: read, no environment secrets.
    [[ -n $select_job ]] || fail "missing select job"
    assert_contains "$select_job" "github.repository == 'tumbleweedlabs/outpost'"
    assert_contains "$select_job" "!github.event.repository.fork"
    assert_contains "$select_job" "vars.ENABLE_MOBILE_DOGFOOD == 'true'"
    assert_contains "$select_job" "actions: read"
    assert_not_contains "$select_job" "environment: mobile-dogfood"
    assert_contains "$select_job" "mobile/scripts/plan-mobile-dogfood.mjs select-candidate"

    # Every delivery job runs inside branch-locked mobile-dogfood environment,
    # checks out the exact verified substantive SHA, and enforces default-off gate.
    local job_block
    for job_block in "$plan_job" "$ota_job" "$ios_job" "$android_job"; do
        [[ -n $job_block ]] || fail "missing expected mobile-dogfood job"
        assert_contains "$job_block" "environment: mobile-dogfood"
        assert_contains "$job_block" "vars.ENABLE_MOBILE_DOGFOOD == 'true'"
        assert_contains "$job_block" "github.repository == 'tumbleweedlabs/outpost'"
        assert_contains "$job_block" "!github.event.repository.fork"
        assert_contains "$job_block" "ref: \${{ needs.select.outputs.sha }}"
    done

    # plan job computes dogfood fingerprints, runs planner against live updates server,
    # and allocates shared dogfood build number with --channel dogfood and --min-build-number.
    assert_contains "$plan_job" "mobile/scripts/compute-fingerprint.mjs"
    assert_contains "$plan_job" "--profile dogfood"
    assert_contains "$plan_job" "--json"
    assert_contains "$plan_job" "mobile/scripts/plan-mobile-dogfood.mjs plan"
    assert_contains "$plan_job" "mobile/scripts/compute-build-number.mjs"
    assert_contains "$plan_job" "--channel dogfood"
    assert_contains "$plan_job" "--min-build-number"

    # publish-ota exports on ubuntu-latest, signs offline with certificate verification,
    # and publishes via updates-client.mjs publish with Idempotency-Key + publishSequence.
    assert_contains "$ota_job" "runs-on: ubuntu-latest"
    assert_contains "$ota_job" "OUTPOST_MOBILE_DOGFOOD_OTA: \"1\""
    assert_contains "$ota_job" "OUTPOST_MOBILE_BUILD_CHANNEL: dogfood"
    assert_contains "$ota_job" "npx expo export --platform"
    assert_contains "$ota_job" "mobile/scripts/ota-signer.mjs sign"
    assert_contains "$ota_job" "mobile/scripts/updates-client.mjs publish"
    assert_contains "$ota_job" "--certificate-file mobile/certs/certificate.pem"
    assert_contains "$ota_job" "--publish-sequence"
    assert_contains "$ota_job" "--idempotency-key"

    # build-ios builds signed native dogfood binary on macos-26, targets Dogfood group,
    # skips Maestro E2E, and registers fingerprint ONLY in a separate step after upload.
    assert_contains "$ios_job" "runs-on: macos-26"
    assert_contains "$ios_job" "OUTPOST_MOBILE_DOGFOOD_OTA: \"1\""
    assert_contains "$ios_job" "OUTPOST_MOBILE_BUILD_CHANNEL: dogfood"
    assert_contains "$ios_job" "OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION:"
    assert_contains "$ios_job" "OUTPOST_MOBILE_MIN_BUILD_NUMBER:"
    assert_contains "$ios_job" "OUTPOST_IOS_TESTFLIGHT_GROUP: Dogfood"
    assert_contains "$ios_job" "OUTPOST_IOS_ASC_MAX_WAIT_MS:"
    assert_contains "$ios_job" "mobile/scripts/release-ios.sh"
    assert_contains "$ios_job" "--channel dogfood"
    assert_not_contains "$ios_job" "mobile-e2e.yml"
    assert_not_contains "$ios_job" "run-mobile-e2e"
    assert_contains "$ios_job" "mobile/scripts/updates-client.mjs put-fingerprint"
    assert_contains "$ios_job" "--platform ios"
    # Fingerprint registration must appear AFTER release-ios.sh in build-ios.
    python3 -I - "$ios_job" <<'PY' || fail "build-ios must register fingerprint strictly after release-ios.sh"
import sys
text = sys.argv[1]
idx_upload = text.find("mobile/scripts/release-ios.sh")
idx_put = text.find("mobile/scripts/updates-client.mjs put-fingerprint")
assert idx_upload > 0 and idx_put > idx_upload, f"upload={idx_upload}, put={idx_put}"
PY

    # build-android builds signed native dogfood .aab on ubuntu-latest, targets Play internal,
    # skips Maestro E2E, and registers fingerprint ONLY in a separate step after upload.
    assert_contains "$android_job" "runs-on: ubuntu-latest"
    assert_contains "$android_job" "OUTPOST_MOBILE_DOGFOOD_OTA: \"1\""
    assert_contains "$android_job" "OUTPOST_MOBILE_BUILD_CHANNEL: dogfood"
    assert_contains "$android_job" "OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION:"
    assert_contains "$android_job" "OUTPOST_MOBILE_MIN_BUILD_NUMBER:"
    assert_contains "$android_job" "GOOGLE_PLAY_TRACK: internal"
    assert_contains "$android_job" "mobile/scripts/release-android.sh"
    assert_not_contains "$android_job" "--channel dogfood"
    assert_not_contains "$android_job" "mobile-e2e.yml"
    assert_not_contains "$android_job" "run-mobile-e2e"
    assert_contains "$android_job" "mobile/scripts/updates-client.mjs put-fingerprint"
    assert_contains "$android_job" "--platform android"
    python3 -I - "$android_job" <<'PY' || fail "build-android must register fingerprint strictly after release-android.sh"
import sys
text = sys.argv[1]
idx_upload = text.find("mobile/scripts/release-android.sh")
idx_put = text.find("mobile/scripts/updates-client.mjs put-fingerprint")
assert idx_upload > 0 and idx_put > idx_upload, f"upload={idx_upload}, put={idx_put}"
PY
}

test_mobile_dogfood_select_script_execution() {
    local select_script
    select_script=$(extract_step_script "$dogfood_wf" "select" "Select and verify substantive green main commit")
    [[ -n $select_script ]] || fail "could not extract select step script from $dogfood_wf"

    local repo_dir="$scratch/repo"
    local shas code_sha docs_sha
    shas=$(make_fake_main_repo "$repo_dir")
    code_sha=${shas%% *}
    docs_sha=${shas##* }
    seed_gh_ci_state "$code_sha" "$docs_sha"

    local gh_out="$scratch/select.out"
    local gh_sum="$scratch/select.summary.md"

    run_select() {
        : >"$gh_out"
        : >"$gh_sum"
        (
            cd "$repo_dir"
            env "$@" \
                GITHUB_API_URL="$GH_API_URL" \
                GH_TOKEN="fake-token" \
                GITHUB_OUTPUT="$gh_out" \
                GITHUB_STEP_SUMMARY="$gh_sum" \
                RUNNER_TEMP="$scratch" \
                bash -euo pipefail -c "$select_script"
        )
    }

    get_out() {
        awk -F= -v k="$1" '$1 == k { val = substr($0, length(k) + 2) } END { print val }' "$gh_out"
    }

    # 1. Default-off gate: ENABLE_MOBILE_DOGFOOD unset/false -> eligible=false, exit 0.
    local flag
    for flag in "" "false" "1"; do
        run_select \
            EVENT_NAME=workflow_run \
            GITHUB_REF=refs/heads/main \
            GITHUB_REPOSITORY=tumbleweedlabs/outpost \
            IS_FORK=false \
            ENABLE_MOBILE_DOGFOOD="$flag" \
            WR_ID=1001 WR_RUN_ATTEMPT=1 WR_HEAD_SHA="$code_sha" WR_HEAD_BRANCH=main \
            WR_EVENT=push WR_WORKFLOW_ID=4242 WR_WORKFLOW_NAME=CI \
            WR_WORKFLOW_PATH=.github/workflows/ci.yml \
            WR_REPO=tumbleweedlabs/outpost WR_HEAD_REPO=tumbleweedlabs/outpost >/dev/null
        assert_eq "$(get_out eligible)" "false" "disabled flag '$flag' must not be eligible"
    done

    # 2. Substantive green workflow_run (even with report-main-flakes & vps-edge-build failing) -> eligible=true.
    run_select \
        EVENT_NAME=workflow_run \
        GITHUB_REF=refs/heads/main \
        GITHUB_REPOSITORY=tumbleweedlabs/outpost \
        IS_FORK=false \
        ENABLE_MOBILE_DOGFOOD=true \
        WR_ID=1001 WR_RUN_ATTEMPT=1 WR_HEAD_SHA="$code_sha" WR_HEAD_BRANCH=main \
        WR_EVENT=push WR_WORKFLOW_ID=4242 WR_WORKFLOW_NAME=CI \
        WR_WORKFLOW_PATH=.github/workflows/ci.yml \
        WR_REPO=tumbleweedlabs/outpost WR_HEAD_REPO=tumbleweedlabs/outpost >/dev/null
    assert_eq "$(get_out eligible)" "true" "substantive green workflow_run must be eligible"
    assert_eq "$(get_out sha)" "$code_sha" "verified SHA mismatch"
    assert_eq "$(get_out ci_run_id)" "1001" "verified run ID mismatch"
    assert_eq "$(get_out ci_run_attempt)" "1" "verified run attempt mismatch"

    # 3. Docs-only workflow_run -> skips cleanly (exit 0, eligible=false).
    run_select \
        EVENT_NAME=workflow_run \
        GITHUB_REF=refs/heads/main \
        GITHUB_REPOSITORY=tumbleweedlabs/outpost \
        IS_FORK=false \
        ENABLE_MOBILE_DOGFOOD=true \
        WR_ID=1002 WR_RUN_ATTEMPT=1 WR_HEAD_SHA="$docs_sha" WR_HEAD_BRANCH=main \
        WR_EVENT=push WR_WORKFLOW_ID=4242 WR_WORKFLOW_NAME=CI \
        WR_WORKFLOW_PATH=.github/workflows/ci.yml \
        WR_REPO=tumbleweedlabs/outpost WR_HEAD_REPO=tumbleweedlabs/outpost >/dev/null
    assert_eq "$(get_out eligible)" "false" "docs-only workflow_run must skip cleanly"

    # 4. Non-push workflow_run (e.g. pull_request or workflow_dispatch) -> eligible=false.
    run_select \
        EVENT_NAME=workflow_run \
        GITHUB_REF=refs/heads/main \
        GITHUB_REPOSITORY=tumbleweedlabs/outpost \
        IS_FORK=false \
        ENABLE_MOBILE_DOGFOOD=true \
        WR_ID=1001 WR_RUN_ATTEMPT=1 WR_HEAD_SHA="$code_sha" WR_HEAD_BRANCH=main \
        WR_EVENT=pull_request WR_WORKFLOW_ID=4242 WR_WORKFLOW_NAME=CI \
        WR_WORKFLOW_PATH=.github/workflows/ci.yml \
        WR_REPO=tumbleweedlabs/outpost WR_HEAD_REPO=tumbleweedlabs/outpost >/dev/null
    assert_eq "$(get_out eligible)" "false" "non-push workflow_run must be ineligible"

    # 5. Weekly schedule (60-day renewal) walks past docs commit to select verified code_sha.
    run_select \
        EVENT_NAME=schedule \
        GITHUB_REF=refs/heads/main \
        GITHUB_REPOSITORY=tumbleweedlabs/outpost \
        IS_FORK=false \
        ENABLE_MOBILE_DOGFOOD=true >/dev/null
    assert_eq "$(get_out eligible)" "true" "schedule must find latest verified substantive main commit"
    assert_eq "$(get_out sha)" "$code_sha" "schedule must skip docs commit and pick code_sha"

    # 6. workflow_dispatch with explicit verified candidate_sha and force_native=ios, dry_run=true.
    run_select \
        EVENT_NAME=workflow_dispatch \
        GITHUB_REF=refs/heads/main \
        GITHUB_REPOSITORY=tumbleweedlabs/outpost \
        IS_FORK=false \
        ENABLE_MOBILE_DOGFOOD=true \
        INPUT_FORCE_NATIVE=ios \
        INPUT_FORCE_OTA=false \
        INPUT_CANDIDATE_SHA="$code_sha" \
        INPUT_DRY_RUN=true >/dev/null
    assert_eq "$(get_out eligible)" "true" "workflow_dispatch with verified candidate_sha must succeed"
    assert_eq "$(get_out sha)" "$code_sha" "workflow_dispatch sha mismatch"
    assert_eq "$(get_out force_native)" "ios" "force_native mismatch"
    assert_eq "$(get_out dry_run)" "true" "dry_run mismatch"

    # 7. workflow_dispatch with docs-only candidate_sha fails loudly (--fail-on-ineligible).
    local status=0
    run_select \
        EVENT_NAME=workflow_dispatch \
        GITHUB_REF=refs/heads/main \
        GITHUB_REPOSITORY=tumbleweedlabs/outpost \
        IS_FORK=false \
        ENABLE_MOBILE_DOGFOOD=true \
        INPUT_FORCE_NATIVE=none \
        INPUT_FORCE_OTA=false \
        INPUT_CANDIDATE_SHA="$docs_sha" \
        INPUT_DRY_RUN=false >/dev/null 2>&1 || status=$?
    ((status != 0)) || fail "workflow_dispatch with docs-only candidate_sha must fail non-zero"

    # 8. workflow_dispatch combining force_native=ios and force_ota=true fails loudly.
    status=0
    run_select \
        EVENT_NAME=workflow_dispatch \
        GITHUB_REF=refs/heads/main \
        GITHUB_REPOSITORY=tumbleweedlabs/outpost \
        IS_FORK=false \
        ENABLE_MOBILE_DOGFOOD=true \
        INPUT_FORCE_NATIVE=ios \
        INPUT_FORCE_OTA=true \
        INPUT_CANDIDATE_SHA="$code_sha" \
        INPUT_DRY_RUN=false >/dev/null 2>&1 || status=$?
    ((status != 0)) || fail "workflow_dispatch combining force_native and force_ota must fail"

    # 9. workflow_dispatch on non-main ref fails loudly.
    status=0
    run_select \
        EVENT_NAME=workflow_dispatch \
        GITHUB_REF=refs/heads/feat/test \
        GITHUB_REPOSITORY=tumbleweedlabs/outpost \
        IS_FORK=false \
        ENABLE_MOBILE_DOGFOOD=true \
        INPUT_FORCE_NATIVE=none \
        INPUT_FORCE_OTA=false \
        INPUT_CANDIDATE_SHA="$code_sha" \
        INPUT_DRY_RUN=false >/dev/null 2>&1 || status=$?
    ((status != 0)) || fail "workflow_dispatch off main ref must fail"
}

test_mobile_dogfood_publish_and_register_scripts() {
    local ota_script ios_reg_script android_reg_script
    ota_script=$(extract_step_script "$dogfood_wf" "publish-ota" "Export, sign offline, and publish OTA bundles")
    ios_reg_script=$(extract_step_script "$dogfood_wf" "build-ios" "Register iOS native fingerprint after TestFlight upload")
    android_reg_script=$(extract_step_script "$dogfood_wf" "build-android" "Register Android native fingerprint after Google Play upload")
    [[ -n $ota_script ]] || fail "could not extract publish-ota step script"
    [[ -n $ios_reg_script ]] || fail "could not extract build-ios fingerprint registration script"
    [[ -n $android_reg_script ]] || fail "could not extract build-android fingerprint registration script"

    local work="$scratch/dogfood-scripts"
    local fake_bin="$work/bin"
    local log="$work/calls.log"
    mkdir -p "$work/mobile/certs" "$fake_bin"
    printf 'fake-cert\n' >"$work/mobile/certs/certificate.pem"
    : >"$log"

    cat >"$fake_bin/npx" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'npx PWD=%s OTA=%s CH=%s SHA=%s %s\n' \
    "$PWD" "${OUTPOST_MOBILE_DOGFOOD_OTA:-}" "${OUTPOST_MOBILE_BUILD_CHANNEL:-}" "${OUTPOST_MOBILE_GIT_SHA:-}" "$*" >>"$FAKE_LOG"
EOF
    chmod +x "$fake_bin/npx"

    cat >"$fake_bin/node" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'node %s\n' "$*" >>"$FAKE_LOG"
EOF
    chmod +x "$fake_bin/node"

    local sha="1111111111111111111111111111111111111111"
    local ios_fp="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    local and_fp="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

    # 1. publish-ota dry_run=true calls expo export + ota-signer.mjs sign, never updates-client.mjs publish.
    : >"$log"
    (
        cd "$work"
        PATH="$fake_bin:$PATH" FAKE_LOG="$log" \
            RUNNER_TEMP="$work/tmp" GITHUB_RUN_ID="777" \
            ENABLE_MOBILE_DOGFOOD=true DRY_RUN_MODE=true \
            CANDIDATE_SHA="$sha" OTA_PLATFORMS="ios,android" \
            IOS_FINGERPRINT="$ios_fp" IOS_NEXT_PUBLISH_SEQUENCE="3" \
            ANDROID_FINGERPRINT="$and_fp" ANDROID_NEXT_PUBLISH_SEQUENCE="5" \
            APP_VARIANT=production OUTPOST_MOBILE_DOGFOOD_OTA=1 \
            OUTPOST_MOBILE_BUILD_CHANNEL=dogfood OUTPOST_MOBILE_GIT_SHA="$sha" \
            OUTPOST_UPDATES_BASE_URL="https://updates.outpost.tumbleweedlabs.com" \
            OUTPOST_OTA_SIGNING_PRIVATE_KEY_PEM="fake-key" \
            OUTPOST_UPDATES_PUBLISH_TOKEN="" \
            bash -euo pipefail -c "$ota_script" >/dev/null
    )
    local out
    out=$(cat "$log")
    assert_contains "$out" "expo export --platform ios"
    assert_contains "$out" "expo export --platform android"
    assert_contains "$out" "mobile/scripts/ota-signer.mjs sign"
    assert_not_contains "$out" "updates-client.mjs publish"

    # 2. publish-ota live calls updates-client.mjs publish with deterministic Idempotency-Key & sequence.
    : >"$log"
    (
        cd "$work"
        PATH="$fake_bin:$PATH" FAKE_LOG="$log" \
            RUNNER_TEMP="$work/tmp" GITHUB_RUN_ID="888" \
            ENABLE_MOBILE_DOGFOOD=true DRY_RUN_MODE=false \
            CANDIDATE_SHA="$sha" OTA_PLATFORMS="ios" \
            IOS_FINGERPRINT="$ios_fp" IOS_NEXT_PUBLISH_SEQUENCE="7" \
            ANDROID_FINGERPRINT="$and_fp" ANDROID_NEXT_PUBLISH_SEQUENCE="1" \
            APP_VARIANT=production OUTPOST_MOBILE_DOGFOOD_OTA=1 \
            OUTPOST_MOBILE_BUILD_CHANNEL=dogfood OUTPOST_MOBILE_GIT_SHA="$sha" \
            OUTPOST_UPDATES_BASE_URL="https://updates.outpost.tumbleweedlabs.com" \
            OUTPOST_OTA_SIGNING_PRIVATE_KEY_PEM="fake-key" \
            OUTPOST_UPDATES_PUBLISH_TOKEN="fake-pub-tok" \
            bash -euo pipefail -c "$ota_script" >/dev/null
    )
    out=$(cat "$log")
    assert_contains "$out" "mobile/scripts/updates-client.mjs publish"
    assert_contains "$out" "--publish-sequence 7"
    assert_contains "$out" "--idempotency-key dogfood-ota-888-ios-7-111111111111"
    assert_contains "$out" "--certificate-file mobile/certs/certificate.pem"

    # 3. iOS & Android fingerprint registration steps call updates-client.mjs put-fingerprint cleanly.
    : >"$log"
    (
        cd "$work"
        PATH="$fake_bin:$PATH" FAKE_LOG="$log" GITHUB_RUN_ID="999" \
            ENABLE_MOBILE_DOGFOOD=true \
            OUTPOST_UPDATES_BASE_URL="https://updates.outpost.tumbleweedlabs.com" \
            OUTPOST_UPDATES_PUBLISH_TOKEN="fake-pub-tok" \
            FINGERPRINT="$ios_fp" BUILD_NUMBER="40000100" \
            NATIVE_GIT_SHA="$sha" NATIVE_SEQUENCE="2" \
            bash -euo pipefail -c "$ios_reg_script" >/dev/null
        PATH="$fake_bin:$PATH" FAKE_LOG="$log" GITHUB_RUN_ID="999" \
            ENABLE_MOBILE_DOGFOOD=true \
            OUTPOST_UPDATES_BASE_URL="https://updates.outpost.tumbleweedlabs.com" \
            OUTPOST_UPDATES_PUBLISH_TOKEN="fake-pub-tok" \
            FINGERPRINT="$and_fp" BUILD_NUMBER="40000100" \
            NATIVE_GIT_SHA="$sha" NATIVE_SEQUENCE="4" \
            bash -euo pipefail -c "$android_reg_script" >/dev/null
    )
    out=$(cat "$log")
    assert_contains "$out" "mobile/scripts/updates-client.mjs put-fingerprint --base-url https://updates.outpost.tumbleweedlabs.com --platform ios --fingerprint $ios_fp --build-number 40000100 --native-git-sha $sha"
    assert_contains "$out" "--native-sequence 2 --idempotency-key dogfood-native-999-ios-2-40000100"
    assert_contains "$out" "mobile/scripts/updates-client.mjs put-fingerprint --base-url https://updates.outpost.tumbleweedlabs.com --platform android --fingerprint $and_fp --build-number 40000100 --native-git-sha $sha"
    assert_contains "$out" "--native-sequence 4 --idempotency-key dogfood-native-999-android-4-40000100"
}

test_mobile_release_workflow_alignment_and_guards() {
    [[ -f $release_wf ]] || fail "missing $release_wf"

    local body prepare_job ios_checks_job android_checks_job upload_prep_job ios_job android_job
    body=$(cat "$release_wf")
    prepare_job=$(extract_job_block "$release_wf" "prepare")
    ios_checks_job=$(extract_job_block "$release_wf" "ios-native-checks")
    android_checks_job=$(extract_job_block "$release_wf" "android-native-checks")
    upload_prep_job=$(extract_job_block "$release_wf" "prepare-upload")
    ios_job=$(extract_job_block "$release_wf" "release-ios")
    android_job=$(extract_job_block "$release_wf" "release-android")

    # Obsolete Play Internal and 2147483647 ceiling descriptions must be updated.
    assert_not_contains "$body" "2147483647"
    assert_not_contains "$body" "Google Play Internal"
    assert_contains "$body" "2100000000"
    assert_contains "$body" "Release Candidates"
    assert_contains "$body" "Closed Testing"

    # Explicit OUTPOST_MOBILE_DOGFOOD_OTA=0 across prebuild, archive, and upload jobs.
    local job_block
    for job_block in "$ios_checks_job" "$android_checks_job" "$ios_job" "$android_job"; do
        assert_contains "$job_block" 'OUTPOST_MOBILE_DOGFOOD_OTA: "0"'
        assert_contains "$job_block" "OUTPOST_MOBILE_BUILD_CHANNEL: release"
    done

    # Pre-approval prepare validates explicit build_number override with --channel release,
    # never allocating an auto build number before manual approval.
    assert_contains "$prepare_job" "compute-build-number.mjs --channel release"
    assert_contains "$prepare_job" "build_number_override:"

    # Post-approval prepare-upload runs behind mobile-release environment under a shared
    # tag-independent concurrency group and gates on all 6 pre-signing checks.
    [[ -n $upload_prep_job ]] || fail "missing prepare-upload job in $release_wf"
    assert_contains "$upload_prep_job" "environment: mobile-release"
    assert_contains "$upload_prep_job" "group: mobile-release-upload"
    assert_contains "$upload_prep_job" "cancel-in-progress: false"
    assert_contains "$upload_prep_job" "queue: max"
    assert_contains "$upload_prep_job" "compute-build-number.mjs --channel release"
    assert_contains "$upload_prep_job" "upload-google-play.mjs"
    assert_contains "$upload_prep_job" "needs.mobile-checks.result == 'success'"
    assert_contains "$upload_prep_job" "needs.ios-native-checks.result == 'success'"
    assert_contains "$upload_prep_job" "needs.android-native-checks.result == 'success'"
    assert_contains "$upload_prep_job" "needs.mobile-integration.result == 'success'"
    assert_contains "$upload_prep_job" "needs.mobile-compat.result == 'success'"
    assert_contains "$upload_prep_job" "needs.mobile-e2e.result == 'success'"

    # release-ios and release-android share the exact post-approval build_number,
    # use tag-independent upload concurrency groups, and target Release Candidates + Closed Testing.
    for job_block in "$ios_job" "$android_job"; do
        assert_contains "$job_block" "environment: mobile-release"
        assert_contains "$job_block" "prepare-upload"
        assert_contains "$job_block" "needs.prepare-upload.result == 'success'"
        assert_contains "$job_block" "OUTPOST_MOBILE_BUILD_NUMBER: \${{ needs.prepare-upload.outputs.build_number }}"
        assert_not_contains "$job_block" "mobile-release-ios-\${{ needs.prepare.outputs.tag }}"
        assert_not_contains "$job_block" "mobile-release-android-\${{ needs.prepare.outputs.tag }}"
        assert_contains "$job_block" "queue: max"
    done

    assert_contains "$ios_job" "group: mobile-release-upload-ios"
    assert_contains "$ios_job" "OUTPOST_IOS_TESTFLIGHT_GROUP: Release Candidates"
    assert_contains "$ios_job" "OUTPOST_IOS_ASC_MAX_WAIT_MS:"
    assert_contains "$ios_job" "--channel release"
    assert_contains "$ios_job" "--testflight-group"
    # Verify OUTPOST_IOS_ASC_MAX_WAIT_MS fits strictly inside release-ios timeout-minutes.
    python3 -I - "$ios_job" <<'PY' || fail "release-ios OUTPOST_IOS_ASC_MAX_WAIT_MS must fit within job timeout-minutes"
import re, sys
text = sys.argv[1]
tm = re.search(r"^\s*timeout-minutes:\s*(\d+)\s*$", text, re.MULTILINE)
wm = re.search(r'^\s*OUTPOST_IOS_ASC_MAX_WAIT_MS:\s*"?(\d+)"?\s*$', text, re.MULTILINE)
assert tm and wm, f"missing timeout-minutes ({tm}) or OUTPOST_IOS_ASC_MAX_WAIT_MS ({wm})"
timeout_ms = int(tm.group(1)) * 60 * 1000
wait_ms = int(wm.group(1))
assert 0 < wait_ms < timeout_ms, f"wait_ms={wait_ms} must be strictly less than timeout_ms={timeout_ms}"
PY

    assert_contains "$android_job" "group: mobile-release-upload-android"
    assert_contains "$android_job" "GOOGLE_PLAY_RELEASE_TRACK: \${{ vars.GOOGLE_PLAY_RELEASE_TRACK }}"
    assert_contains "$android_job" "GOOGLE_PLAY_TRACK: \${{ vars.GOOGLE_PLAY_RELEASE_TRACK }}"
    assert_contains "$android_job" "GOOGLE_PLAY_RELEASE_STATUS: \${{ needs.prepare.outputs.android_release_status }}"
    assert_not_contains "$android_job" "GOOGLE_PLAY_TRACK: internal"
    assert_not_contains "$android_job" "GOOGLE_PLAY_TRACK: production"
}

test_mobile_release_prepare_and_upload_scripts_execution() {
    local prepare_script upload_script
    prepare_script=$(extract_step_script "$release_wf" "prepare" "Resolve tag, version, and validate overrides")
    upload_script=$(extract_step_script "$release_wf" "prepare-upload" "Allocate post-approval release build number and validate Play track")
    [[ -n $prepare_script ]] || fail "could not extract prepare step script from $release_wf"
    [[ -n $upload_script ]] || fail "could not extract prepare-upload step script from $release_wf"

    local gh_out="$scratch/release-prepare.out"
    local pkg_ver
    pkg_ver=$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).version)' "$root/mobile/package.json")

    run_prepare() {
        : >"$gh_out"
        (
            cd "$root"
            env "$@" \
                GITHUB_SHA="abcdef1234567890abcdef1234567890abcdef12" \
                GITHUB_OUTPUT="$gh_out" \
                bash -euo pipefail -c "$prepare_script"
        )
    }

    get_out() {
        awk -F= -v k="$1" '$1 == k { val = substr($0, length(k) + 2) } END { print val }' "$gh_out"
    }

    # 1. Tag push mobile-v<pkg_ver> leaves build_number_override empty (post-approval allocation).
    run_prepare \
        EVENT_NAME=push REF_TYPE=tag REF_NAME="mobile-v${pkg_ver}" \
        INPUT_TAG="" INPUT_PUBLISH="" INPUT_SIGN_ONLY="" INPUT_SKIP_E2E="" \
        INPUT_BUILD_NUMBER="" INPUT_ENABLE_FILTERING="" INPUT_ENABLE_MAIL_CLIENT="" \
        INPUT_ANDROID_RELEASE_STATUS="" >/dev/null
    assert_eq "$(get_out publish)" "true" "tag push must set publish=true"
    assert_eq "$(get_out build_number_override)" "" "tag push must defer auto build number allocation to post-approval"

    # 2. Explicit odd release build_number override <= 2100000000 is validated early.
    run_prepare \
        EVENT_NAME=workflow_dispatch REF_TYPE=branch REF_NAME=main \
        INPUT_TAG="" INPUT_PUBLISH=false INPUT_SIGN_ONLY=true INPUT_SKIP_E2E=true \
        INPUT_BUILD_NUMBER="40000101" INPUT_ENABLE_FILTERING=true INPUT_ENABLE_MAIL_CLIENT=false \
        INPUT_ANDROID_RELEASE_STATUS=draft >/dev/null
    assert_eq "$(get_out build_number_override)" "40000101" "valid odd release override must pass"
    assert_eq "$(get_out enable_ios_notification_filtering)" "1" "notification filtering override must pass"
    assert_eq "$(get_out enable_ios_mail_client)" "0" "mail client override must pass"
    assert_eq "$(get_out android_release_status)" "draft" "draft android_release_status must pass"

    # 3. Even build_number override (dogfood parity) and > 2100000000 ceiling fail early.
    local bad_bn status
    for bad_bn in "40000100" "2100000001" "2147483647" "0"; do
        status=0
        run_prepare \
            EVENT_NAME=workflow_dispatch REF_TYPE=branch REF_NAME=main \
            INPUT_TAG="" INPUT_PUBLISH=false INPUT_SIGN_ONLY=true INPUT_SKIP_E2E=false \
            INPUT_BUILD_NUMBER="$bad_bn" INPUT_ENABLE_FILTERING=manifest INPUT_ENABLE_MAIL_CLIENT=manifest \
            INPUT_ANDROID_RELEASE_STATUS=completed >/dev/null 2>&1 || status=$?
        ((status != 0)) || fail "prepare accepted invalid release build_number '$bad_bn'"
    done

    # 4. Post-approval prepare-upload allocates a live odd build number and validates Closed Testing RC track.
    local up_out="$scratch/release-upload.out"
    run_upload_prep() {
        : >"$up_out"
        (
            cd "$root"
            env "$@" GITHUB_OUTPUT="$up_out" bash -euo pipefail -c "$upload_script"
        )
    }

    run_upload_prep \
        PUBLISH=true SIGN_ONLY=false \
        BUILD_NUMBER_OVERRIDE="" \
        GOOGLE_PLAY_RELEASE_TRACK="alpha" \
        ANDROID_RELEASE_STATUS="completed" >/dev/null
    local allocated
    allocated=$(awk -F= '$1 == "build_number" { print $2 }' "$up_out")
    [[ $allocated =~ ^[1-9][0-9]*$ ]] || fail "prepare-upload emitted invalid build_number '$allocated'"
    ((allocated > 40000000 && allocated <= 2100000000 && allocated % 2 == 1)) ||
        fail "allocated release build_number '$allocated' must be odd in (40000000, 2100000000]"

    # 5. Live publish rejects missing, internal, production, or beta Play release tracks.
    local bad_track
    for bad_track in "" "internal" "production" "beta"; do
        status=0
        run_upload_prep \
            PUBLISH=true SIGN_ONLY=false \
            BUILD_NUMBER_OVERRIDE="" \
            GOOGLE_PLAY_RELEASE_TRACK="$bad_track" \
            ANDROID_RELEASE_STATUS="completed" >/dev/null 2>&1 || status=$?
        ((status != 0)) || fail "prepare-upload accepted forbidden/missing Play release track '$bad_track' for live publish"
    done

    # 6. sign_only=true allows unset GOOGLE_PLAY_RELEASE_TRACK while still allocating an odd build number.
    run_upload_prep \
        PUBLISH=false SIGN_ONLY=true \
        BUILD_NUMBER_OVERRIDE="40000501" \
        GOOGLE_PLAY_RELEASE_TRACK="" \
        ANDROID_RELEASE_STATUS="draft" >/dev/null
    assert_eq "$(awk -F= '$1 == "build_number" { print $2 }' "$up_out")" "40000501" "sign_only must honor validated override"
}

run test_mobile_dogfood_workflow_structure_and_guards
run test_mobile_dogfood_select_script_execution
run test_mobile_dogfood_publish_and_register_scripts
run test_mobile_release_workflow_alignment_and_guards
run test_mobile_release_prepare_and_upload_scripts_execution
lint

if ((failures > 0)); then
    printf '%d mobile-cd-workflows test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "mobile-cd-workflows tests passed"
