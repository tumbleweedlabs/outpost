#!/usr/bin/env bash
# Lints Dockerfile.updates, .github/workflows/updates-release.yml, and this
# test script, and verifies the updates release workflow's tag preparation,
# GHCR multi-arch verification/promotion (against a loopback mock OCI registry),
# and gated private ops dispatch contracts.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
dockerfile="$root/Dockerfile.updates"
workflow="$root/.github/workflows/updates-release.yml"
ghcr_script="$root/scripts/ghcr-manifest"

lint() {
    if shellcheck --version >/dev/null 2>&1; then
        shellcheck "${BASH_SOURCE[0]}"
    elif [[ -n ${CI:-} ]]; then
        echo "shellcheck is required in CI" >&2
        exit 1
    else
        echo "shellcheck not found; skipping lint (CI runs it)" >&2
    fi

    if command -v actionlint >/dev/null 2>&1; then
        actionlint "$workflow"
    elif [[ -n ${CI:-} ]]; then
        echo "actionlint is required in CI" >&2
        exit 1
    else
        echo "actionlint not found; skipping workflow lint (CI runs it)" >&2
    fi
}

scratch=$(mktemp -d "${TMPDIR:-/tmp}/updates-release-test.XXXXXX")
scratch=$(cd -- "$scratch" && pwd -P)
server_pid=""

cleanup() {
    exec 3<&- 2>/dev/null || true
    if [[ -n $server_pid ]]; then
        kill "$server_pid" >/dev/null 2>&1 || true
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

assert_contains() {
    [[ $1 == *"$2"* ]] || fail "expected output to contain '$2'; got: $1"
}

assert_not_contains() {
    [[ $1 != *"$2"* ]] || fail "expected output not to contain '$2'; got: $1"
}

# Minimal loopback OCI registry mock written in Python stdlib so real
# scripts/ghcr-manifest (curl, jq, sha256sum/shasum) runs offline.
cat >"$scratch/mock_registry.py" <<'PY'
import base64
import hashlib
import json
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import urllib.parse

state_path = sys.argv[1]

def load_state():
    with open(state_path, "r", encoding="utf-8") as f:
        return json.load(f)

def save_state(state):
    with open(state_path, "w", encoding="utf-8") as f:
        json.dump(state, f)

def digest_of(raw_bytes):
    return "sha256:" + hashlib.sha256(raw_bytes).hexdigest()

class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _send(self, code, body=b"", headers=None):
        self.send_response(code)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body and self.command != "HEAD":
            self.wfile.write(body)

    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == "/token":
            auth = self.headers.get("Authorization", "")
            expected = "Basic " + base64.b64encode(b"actor:secret-token").decode()
            if auth != expected:
                self._send(401, b'{"errors":[{"code":"UNAUTHORIZED"}]}')
                return
            qs = urllib.parse.parse_qs(parsed.query)
            scope = qs.get("scope", [""])[0]
            body = json.dumps({"token": "tok:" + scope}).encode()
            self._send(200, body, {"Content-Type": "application/json"})
            return
        if "/blobs/" in parsed.path:
            self._handle_blob()
            return
        self._handle_manifest(is_head=False)

    def do_HEAD(self):
        self._handle_manifest(is_head=True)

    def _handle_blob(self):
        parts = self.path.strip("/").split("/")
        if len(parts) != 5 or parts[0] != "v2" or parts[3] != "blobs":
            self._send(404)
            return
        repo = f"{parts[1]}/{parts[2]}"
        dgst = parts[4]
        auth = self.headers.get("Authorization", "")
        if auth not in (f"Bearer tok:repository:{repo}:pull", f"Bearer tok:repository:{repo}:pull,push"):
            self._send(401)
            return
        state = load_state()
        blob = state.get("blobs", {}).get(dgst)
        if blob is None:
            self._send(404)
            return
        raw = blob["body"].encode("utf-8")
        self._send(
            200,
            raw,
            {
                "Content-Type": "application/vnd.oci.image.config.v1+json",
                "Docker-Content-Digest": digest_of(raw),
            },
        )

    def _handle_manifest(self, is_head):
        parts = self.path.strip("/").split("/")
        if len(parts) != 5 or parts[0] != "v2" or parts[3] != "manifests":
            self._send(404)
            return
        repo = f"{parts[1]}/{parts[2]}"
        ref = parts[4]
        auth = self.headers.get("Authorization", "")
        if auth not in (f"Bearer tok:repository:{repo}:pull", f"Bearer tok:repository:{repo}:pull,push"):
            self._send(401)
            return
        state = load_state()
        entry = state.get("manifests", {}).get(f"{repo}@{ref}")
        if not entry:
            raw_err = b'{"errors":[{"code":"MANIFEST_UNKNOWN","message":"manifest unknown"}]}'
            self._send(404, b"" if is_head else raw_err, {"Content-Type": "application/json"})
            return
        raw = entry["body"].encode("utf-8")
        self._send(
            200,
            b"" if is_head else raw,
            {
                "Content-Type": entry["content_type"],
                "Docker-Content-Digest": digest_of(raw),
            },
        )

    def do_PUT(self):
        parts = self.path.strip("/").split("/")
        if len(parts) != 5 or parts[0] != "v2" or parts[3] != "manifests":
            self._send(404)
            return
        repo = f"{parts[1]}/{parts[2]}"
        ref = parts[4]
        auth = self.headers.get("Authorization", "")
        if auth != f"Bearer tok:repository:{repo}:pull,push":
            self._send(401)
            return
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length)
        content_type = self.headers.get("Content-Type", "")
        dgst = digest_of(raw)
        state = load_state()
        state.setdefault("puts", []).append({"repo": repo, "ref": ref, "digest": dgst})
        entry = {"content_type": content_type, "body": raw.decode("utf-8")}
        state.setdefault("manifests", {})[f"{repo}@{ref}"] = entry
        state["manifests"][f"{repo}@{dgst}"] = entry
        save_state(state)
        self._send(201, b"", {"Docker-Content-Digest": dgst})

server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
print(f"{os.getpid()} {server.server_address[1]}", flush=True)
server.serve_forever()
PY

state_file="$scratch/state.json"
printf '{"manifests":{},"blobs":{},"puts":[]}\n' >"$state_file"

exec 3< <(python3 -I "$scratch/mock_registry.py" "$state_file")
if ! IFS=' ' read -r server_pid port <&3 || [[ -z $server_pid || -z $port ]]; then
    echo "mock registry did not start" >&2
    exit 1
fi

export GHCR_BASE_URL="http://127.0.0.1:$port"
export GITHUB_ACTOR="actor"
export GITHUB_TOKEN="secret-token"

reset_state() {
    printf '{"manifests":{},"blobs":{},"puts":[]}\n' >"$state_file"
}

seed_blob() {
    local body=$1
    python3 - "$state_file" "$body" <<'PY'
import hashlib, json, sys
path, body = sys.argv[1:3]
with open(path, "r", encoding="utf-8") as f:
    state = json.load(f)
dgst = "sha256:" + hashlib.sha256(body.encode("utf-8")).hexdigest()
state.setdefault("blobs", {})[dgst] = {"body": body}
with open(path, "w", encoding="utf-8") as f:
    json.dump(state, f)
print(dgst)
PY
}

seed_manifest() {
    local repo=$1 ref=$2 content_type=$3 body=$4
    python3 - "$state_file" "$repo" "$ref" "$content_type" "$body" <<'PY'
import hashlib, json, sys
path, repo, ref, ctype, body = sys.argv[1:6]
with open(path, "r", encoding="utf-8") as f:
    state = json.load(f)
entry = {"content_type": ctype, "body": body}
dgst = "sha256:" + hashlib.sha256(body.encode("utf-8")).hexdigest()
state.setdefault("manifests", {})[f"{repo}@{ref}"] = entry
state["manifests"][f"{repo}@{dgst}"] = entry
with open(path, "w", encoding="utf-8") as f:
    json.dump(state, f)
print(dgst)
PY
}

seed_multi_arch() {
    local repo=$1 tag=$2 label=$3 version_ann=${4:-}
    local cfg_amd64 cfg_arm64 m_amd64 m_arm64 d_amd64 d_arm64 idx
    cfg_amd64=$(seed_blob "{\"architecture\":\"amd64\",\"os\":\"linux\",\"label\":\"$label-amd64\"}")
    cfg_arm64=$(seed_blob "{\"architecture\":\"arm64\",\"os\":\"linux\",\"label\":\"$label-arm64\"}")
    m_amd64=$(jq -nc --arg d "$cfg_amd64" '{
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: $d, size: 42 },
        layers: []
    }')
    m_arm64=$(jq -nc --arg d "$cfg_arm64" '{
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: $d, size: 42 },
        layers: []
    }')
    d_amd64=$(seed_manifest "$repo" "child-$label-amd64" "application/vnd.oci.image.manifest.v1+json" "$m_amd64")
    d_arm64=$(seed_manifest "$repo" "child-$label-arm64" "application/vnd.oci.image.manifest.v1+json" "$m_arm64")
    idx=$(jq -nc --arg amd "$d_amd64" --arg arm "$d_arm64" --arg ver "$version_ann" '{
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.index.v1+json",
        manifests: [
            { mediaType: "application/vnd.oci.image.manifest.v1+json", digest: $amd, size: 100, platform: { os: "linux", architecture: "amd64" } },
            { mediaType: "application/vnd.oci.image.manifest.v1+json", digest: $arm, size: 100, platform: { os: "linux", architecture: "arm64" } }
        ]
    } + (if $ver != "" then { annotations: { "org.opencontainers.image.version": $ver } } else {} end)')
    seed_manifest "$repo" "$tag" "application/vnd.oci.image.index.v1+json" "$idx"
}

extract_workflow_job_block() {
    local wf=$1 job=$2
    awk -v job="$job" '
        $0 ~ "^  " job ":[[:space:]]*$" { in_job=1; print; next }
        in_job && /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { exit }
        in_job { print }
    ' "$wf"
}

extract_workflow_step_script() {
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

test_dockerfile_updates_contract() {
    [[ -f $dockerfile ]] || fail "missing $dockerfile"
    local content
    content=$(cat "$dockerfile")

    # Key security and packaging invariants for the minimal scratch image.
    assert_contains "$content" "GOPROXY=off"
    assert_contains "$content" "CGO_ENABLED=0"
    assert_contains "$content" "-trimpath"
    assert_contains "$content" "-buildvcs=false"
    assert_contains "$content" "./cmd/outpost-updates"
    assert_not_contains "$content" "go mod download"

    assert_contains "$content" "FROM scratch"
    assert_contains "$content" "USER 10001:10001"
    assert_contains "$content" "OUTPOST_UPDATES_LISTEN=0.0.0.0:8080"
    assert_contains "$content" "OUTPOST_UPDATES_DATA_DIR=/var/lib/outpost-updates"
    assert_contains "$content" "--chown=10001:10001 /rootfs/var/lib/outpost-updates /var/lib/outpost-updates"
    assert_not_contains "$content" "0.0.0.0:8080:8080"
}

test_workflow_prepare_and_image_contracts() {
    [[ -f $workflow ]] || fail "missing $workflow"

    local wf_content
    wf_content=$(cat "$workflow")
    assert_contains "$wf_content" 'tags: ["updates-v*"]'
    assert_contains "$wf_content" "workflow_dispatch:"

    local prepare_script gh_out="$scratch/prepare-output" out
    prepare_script=$(extract_workflow_step_script "$workflow" "prepare" "Resolve and validate tag")
    [[ -n $prepare_script ]] || fail "missing prepare step script in $workflow"

    # 1. Tag push updates-v1.0.0 -> publish=true, prerelease=false, ghcr_repo=tumbleweedlabs/outpost-updates
    : >"$gh_out"
    EVENT_NAME=push REF_TYPE=tag REF_NAME=updates-v1.0.0 INPUT_TAG="" INPUT_PUBLISH="" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" GITHUB_SHA="abcdef1234567890" GITHUB_OUTPUT="$gh_out" \
        bash -euo pipefail -c "$prepare_script" >/dev/null
    [[ $(awk -F= '$1 == "tag" { print $2 }' "$gh_out") == "updates-v1.0.0" ]] || fail "unexpected tag: $(cat "$gh_out")"
    [[ $(awk -F= '$1 == "version" { print $2 }' "$gh_out") == "1.0.0" ]] || fail "unexpected version: $(cat "$gh_out")"
    [[ $(awk -F= '$1 == "prerelease" { print $2 }' "$gh_out") == "false" ]] || fail "unexpected prerelease: $(cat "$gh_out")"
    [[ $(awk -F= '$1 == "publish" { print $2 }' "$gh_out") == "true" ]] || fail "unexpected publish: $(cat "$gh_out")"
    [[ $(awk -F= '$1 == "ghcr_repo" { print $2 }' "$gh_out") == "tumbleweedlabs/outpost-updates" ]] || fail "unexpected ghcr_repo: $(cat "$gh_out")"
    [[ $(awk -F= '$1 == "image" { print $2 }' "$gh_out") == "ghcr.io/tumbleweedlabs/outpost-updates" ]] || fail "unexpected image: $(cat "$gh_out")"
    [[ $(awk -F= '$1 == "candidate_tag" { print $2 }' "$gh_out") == "candidate-updates-v1.0.0" ]] || fail "unexpected publish candidate_tag: $(cat "$gh_out")"

    # 2. Pre-release tag push updates-v1.0.0-rc.1 -> prerelease=true
    : >"$gh_out"
    EVENT_NAME=push REF_TYPE=tag REF_NAME=updates-v1.0.0-rc.1 INPUT_TAG="" INPUT_PUBLISH="" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" GITHUB_SHA="abcdef1234567890" GITHUB_OUTPUT="$gh_out" \
        bash -euo pipefail -c "$prepare_script" >/dev/null
    [[ $(awk -F= '$1 == "prerelease" { print $2 }' "$gh_out") == "true" ]] || fail "expected prerelease=true: $(cat "$gh_out")"

    # 3. Manual dry-run on branch defaults to updates-v0.0.0-dev.<short-sha> and isolates candidate_tag with dryrun-<sha>- prefix.
    : >"$gh_out"
    EVENT_NAME=workflow_dispatch REF_TYPE=branch REF_NAME=main INPUT_TAG="" INPUT_PUBLISH="false" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" GITHUB_SHA="1234567890abcdef" GITHUB_OUTPUT="$gh_out" \
        bash -euo pipefail -c "$prepare_script" >/dev/null
    [[ $(awk -F= '$1 == "tag" { print $2 }' "$gh_out") == "updates-v0.0.0-dev.1234567" ]] || fail "unexpected dry-run tag: $(cat "$gh_out")"
    [[ $(awk -F= '$1 == "publish" { print $2 }' "$gh_out") == "false" ]] || fail "expected publish=false: $(cat "$gh_out")"
    [[ $(awk -F= '$1 == "candidate_tag" { print $2 }' "$gh_out") == "dryrun-1234567-updates-v0.0.0-dev.1234567" ]] || fail "unexpected dry-run candidate_tag: $(cat "$gh_out")"

    # Manual dry-run supplying an existing release tag name never clobbers candidate-<tag>.
    : >"$gh_out"
    EVENT_NAME=workflow_dispatch REF_TYPE=branch REF_NAME=feature INPUT_TAG="updates-v1.0.0" INPUT_PUBLISH="false" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" GITHUB_SHA="1234567890abcdef" GITHUB_OUTPUT="$gh_out" \
        bash -euo pipefail -c "$prepare_script" >/dev/null
    [[ $(awk -F= '$1 == "candidate_tag" { print $2 }' "$gh_out") == "dryrun-1234567-updates-v1.0.0" ]] || fail "dry-run did not isolate candidate_tag: $(cat "$gh_out")"

    # 4. Manual publish=true rejects branch ref, mismatched tag, and dev tags.
    if out=$(EVENT_NAME=workflow_dispatch REF_TYPE=branch REF_NAME=main INPUT_TAG="updates-v1.0.0" INPUT_PUBLISH="true" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" GITHUB_SHA="1234567890abcdef" GITHUB_OUTPUT="$gh_out" \
        bash -euo pipefail -c "$prepare_script" 2>&1); then
        fail "prepare accepted publish=true on branch ref"
    fi
    assert_contains "$out" "tag ref"

    if out=$(EVENT_NAME=workflow_dispatch REF_TYPE=tag REF_NAME=updates-v1.0.0 INPUT_TAG="updates-v1.0.1" INPUT_PUBLISH="true" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" GITHUB_SHA="1234567890abcdef" GITHUB_OUTPUT="$gh_out" \
        bash -euo pipefail -c "$prepare_script" 2>&1); then
        fail "prepare accepted mismatched INPUT_TAG"
    fi
    assert_contains "$out" "does not match"

    if out=$(EVENT_NAME=push REF_TYPE=tag REF_NAME=updates-v0.0.0-dev.1234567 INPUT_TAG="" INPUT_PUBLISH="" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" GITHUB_SHA="1234567890abcdef" GITHUB_OUTPUT="$gh_out" \
        bash -euo pipefail -c "$prepare_script" 2>&1); then
        fail "prepare accepted publishing dev tag"
    fi
    assert_contains "$out" "development tag"

    local bad
    for bad in "v1.0.0" "push-relay-v1.0.0" "updates-v1.0" "updates-1.0.0"; do
        if out=$(EVENT_NAME=push REF_TYPE=tag REF_NAME="$bad" INPUT_TAG="" INPUT_PUBLISH="" \
            GITHUB_REPOSITORY="tumbleweedlabs/outpost" GITHUB_SHA="1234567890abcdef" GITHUB_OUTPUT="$gh_out" \
            bash -euo pipefail -c "$prepare_script" 2>&1); then
            fail "prepare accepted invalid tag '$bad'"
        fi
        assert_contains "$out" "not an Outpost Updates release tag"
    done

    # 5. Verify smoke test uses wait_healthy with 60s deadline, and image job builds Dockerfile.updates multi-arch with mode=max cache.
    local verify_job image_job
    verify_job=$(extract_workflow_job_block "$workflow" "verify")
    [[ -n $verify_job ]] || fail "missing verify job in $workflow"
    assert_contains "$verify_job" "wait_healthy()"
    assert_contains "$verify_job" "SECONDS + 60"

    image_job=$(extract_workflow_job_block "$workflow" "image")
    [[ -n $image_job ]] || fail "missing image job in $workflow"
    assert_contains "$image_job" "file: Dockerfile.updates"
    assert_contains "$image_job" "platforms: linux/amd64,linux/arm64"
    assert_contains "$image_job" "packages: write"
    assert_contains "$image_job" "cache-to: type=gha,scope=updates-release,mode=max"
    assert_contains "$image_job" "scripts/ghcr-manifest verify"
    assert_contains "$image_job" "--platforms linux/amd64,linux/arm64"
}

test_workflow_promote_multi_arch_and_immutability() {
    local promote_job promote_script promote_out="$scratch/promote-output" out
    promote_job=$(extract_workflow_job_block "$workflow" "promote")
    [[ -n $promote_job ]] || fail "missing promote job in $workflow"
    assert_contains "$promote_job" "if: needs.prepare.outputs.publish == 'true'"
    assert_contains "$promote_job" "group: updates-release-promote"
    assert_contains "$promote_job" "cancel-in-progress: false"
    assert_contains "$promote_job" "queue: max"
    assert_contains "$promote_job" "packages: write"
    assert_contains "$promote_job" "move_latest: \${{ steps.promote.outputs.move_latest }}"

    promote_script=$(extract_workflow_step_script "$workflow" "promote" "Promote verified multi-arch manifest to release tag")
    [[ -n $promote_script ]] || fail "missing promote step script in $workflow"

    # 1. Whole-number multi-arch release promotes both updates-v1.0.0 and latest to the exact digest and emits move_latest=true.
    reset_state
    local dgst_100 tag_d latest_d
    dgst_100=$(seed_multi_arch "tumbleweedlabs/outpost-updates" "candidate-updates-v1.0.0" "u100" "1.0.0")
    : >"$promote_out"
    out=$(cd "$root" && GHCR_REPO="tumbleweedlabs/outpost-updates" TAG="updates-v1.0.0" \
        PRERELEASE="false" IMAGE_DIGEST="$dgst_100" GITHUB_OUTPUT="$promote_out" \
        bash -euo pipefail -c "$promote_script")
    assert_contains "$out" "$dgst_100"
    [[ $(awk -F= '$1 == "digest" { print $2 }' "$promote_out") == "$dgst_100" ]] ||
        fail "promote did not emit digest=$dgst_100: $(cat "$promote_out")"
    [[ $(awk -F= '$1 == "move_latest" { print $2 }' "$promote_out") == "true" ]] ||
        fail "promote did not emit move_latest=true for updates-v1.0.0: $(cat "$promote_out")"
    tag_d=$("$ghcr_script" inspect --repo "tumbleweedlabs/outpost-updates" --ref "updates-v1.0.0" --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    latest_d=$("$ghcr_script" inspect --repo "tumbleweedlabs/outpost-updates" --ref "latest" --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    [[ $tag_d == "$dgst_100" && $latest_d == "$dgst_100" ]] ||
        fail "expected updates-v1.0.0 ($tag_d) and latest ($latest_d) to equal $dgst_100"

    # 2. Idempotent retry with the same digest succeeds without error.
    : >"$promote_out"
    cd "$root" && GHCR_REPO="tumbleweedlabs/outpost-updates" TAG="updates-v1.0.0" \
        PRERELEASE="false" IMAGE_DIGEST="$dgst_100" GITHUB_OUTPUT="$promote_out" \
        bash -euo pipefail -c "$promote_script" >/dev/null
    [[ $(awk -F= '$1 == "move_latest" { print $2 }' "$promote_out") == "true" ]] ||
        fail "expected move_latest=true on idempotent retry: $(cat "$promote_out")"

    # 3. Overwriting existing updates-v1.0.0 with a different digest is refused.
    local dgst_100_new
    dgst_100_new=$(seed_multi_arch "tumbleweedlabs/outpost-updates" "candidate-updates-v1.0.0-retry" "u100-new" "1.0.0")
    if out=$(cd "$root" && GHCR_REPO="tumbleweedlabs/outpost-updates" TAG="updates-v1.0.0" \
        PRERELEASE="false" IMAGE_DIGEST="$dgst_100_new" GITHUB_OUTPUT="$promote_out" \
        bash -euo pipefail -c "$promote_script" 2>&1); then
        fail "promote overwrote existing updates-v1.0.0 with a different digest"
    fi
    assert_contains "$out" "Refusing to overwrite existing release tag"

    # 4. Pre-release updates-v1.1.0-rc.1 promotes updates-v1.1.0-rc.1 ONLY, leaves :latest untouched, and emits move_latest=false.
    local dgst_rc rc_d
    dgst_rc=$(seed_multi_arch "tumbleweedlabs/outpost-updates" "candidate-updates-v1.1.0-rc.1" "u110rc1" "1.1.0-rc.1")
    : >"$promote_out"
    cd "$root" && GHCR_REPO="tumbleweedlabs/outpost-updates" TAG="updates-v1.1.0-rc.1" \
        PRERELEASE="true" IMAGE_DIGEST="$dgst_rc" GITHUB_OUTPUT="$promote_out" \
        bash -euo pipefail -c "$promote_script" >/dev/null
    [[ $(awk -F= '$1 == "move_latest" { print $2 }' "$promote_out") == "false" ]] ||
        fail "expected move_latest=false for prerelease: $(cat "$promote_out")"
    rc_d=$("$ghcr_script" inspect --repo "tumbleweedlabs/outpost-updates" --ref "updates-v1.1.0-rc.1" --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    latest_d=$("$ghcr_script" inspect --repo "tumbleweedlabs/outpost-updates" --ref "latest" --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    [[ $rc_d == "$dgst_rc" ]] || fail "expected updates-v1.1.0-rc.1 ($rc_d) to equal $dgst_rc"
    [[ $latest_d == "$dgst_100" ]] || fail "pre-release unexpectedly moved latest from $dgst_100 to $latest_d"

    # 5. Monotonic :latest guard: promoting an older whole-number tag (updates-v0.9.0)
    # promotes updates-v0.9.0 without downgrading :latest from updates-v1.0.0 and emits move_latest=false,
    # while numeric upgrades (updates-v1.10.0 > updates-v1.9.0) advance :latest and emit move_latest=true.
    local dgst_090 dgst_190 dgst_1100
    dgst_090=$(seed_multi_arch "tumbleweedlabs/outpost-updates" "candidate-updates-v0.9.0" "u090" "0.9.0")
    : >"$promote_out"
    out=$(cd "$root" && GHCR_REPO="tumbleweedlabs/outpost-updates" TAG="updates-v0.9.0" \
        PRERELEASE="false" IMAGE_DIGEST="$dgst_090" GITHUB_OUTPUT="$promote_out" \
        bash -euo pipefail -c "$promote_script" 2>&1)
    assert_contains "$out" "Keeping :latest on newer version updates-v1.0.0"
    [[ $(awk -F= '$1 == "move_latest" { print $2 }' "$promote_out") == "false" ]] ||
        fail "expected move_latest=false for older backport tag: $(cat "$promote_out")"
    tag_d=$("$ghcr_script" inspect --repo "tumbleweedlabs/outpost-updates" --ref "updates-v0.9.0" --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    latest_d=$("$ghcr_script" inspect --repo "tumbleweedlabs/outpost-updates" --ref "latest" --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    [[ $tag_d == "$dgst_090" ]] || fail "expected updates-v0.9.0 ($tag_d) to equal $dgst_090"
    [[ $latest_d == "$dgst_100" ]] || fail "older whole-number tag downgraded latest from $dgst_100 to $latest_d"

    dgst_190=$(seed_multi_arch "tumbleweedlabs/outpost-updates" "candidate-updates-v1.9.0" "u190" "1.9.0")
    dgst_1100=$(seed_multi_arch "tumbleweedlabs/outpost-updates" "candidate-updates-v1.10.0" "u1100" "1.10.0")
    : >"$promote_out"
    cd "$root" && GHCR_REPO="tumbleweedlabs/outpost-updates" TAG="updates-v1.9.0" \
        PRERELEASE="false" IMAGE_DIGEST="$dgst_190" GITHUB_OUTPUT="$promote_out" \
        bash -euo pipefail -c "$promote_script" >/dev/null
    : >"$promote_out"
    cd "$root" && GHCR_REPO="tumbleweedlabs/outpost-updates" TAG="updates-v1.10.0" \
        PRERELEASE="false" IMAGE_DIGEST="$dgst_1100" GITHUB_OUTPUT="$promote_out" \
        bash -euo pipefail -c "$promote_script" >/dev/null
    [[ $(awk -F= '$1 == "move_latest" { print $2 }' "$promote_out") == "true" ]] ||
        fail "expected move_latest=true for updates-v1.10.0: $(cat "$promote_out")"
    latest_d=$("$ghcr_script" inspect --repo "tumbleweedlabs/outpost-updates" --ref "latest" --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    [[ $latest_d == "$dgst_1100" ]] || fail "expected latest ($latest_d) to advance to updates-v1.10.0 ($dgst_1100)"

    # 6. Single-arch manifest is strictly rejected.
    local cfg_single single_m dgst_single
    cfg_single=$(seed_blob '{"architecture":"amd64","os":"linux","label":"single"}')
    single_m=$(jq -nc --arg d "$cfg_single" '{
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: $d, size: 32 },
        layers: []
    }')
    dgst_single=$(seed_manifest "tumbleweedlabs/outpost-updates" "candidate-updates-v1.2.0" "application/vnd.oci.image.manifest.v1+json" "$single_m")
    if out=$(cd "$root" && GHCR_REPO="tumbleweedlabs/outpost-updates" TAG="updates-v1.2.0" \
        PRERELEASE="false" IMAGE_DIGEST="$dgst_single" GITHUB_OUTPUT="$promote_out" \
        bash -euo pipefail -c "$promote_script" 2>&1); then
        fail "promote accepted single-arch manifest"
    fi
    assert_contains "$out" "not a multi-arch manifest index"
}

test_workflow_gated_dispatch_contract() {
    local dispatch_job dispatch_script out
    dispatch_job=$(extract_workflow_job_block "$workflow" "dispatch")
    [[ -n $dispatch_job ]] || fail "missing dispatch job in $workflow"

    # Verify job-level gating: default-off ENABLE_UPDATES_RELEASE_DEPLOY, move_latest, canonical repo, non-fork, FIFO concurrency, minimal permissions.
    assert_contains "$dispatch_job" "needs: [prepare, verify, image, promote]"
    assert_contains "$dispatch_job" "needs.prepare.outputs.publish == 'true'"
    assert_contains "$dispatch_job" "needs.promote.result == 'success'"
    assert_contains "$dispatch_job" "needs.promote.outputs.move_latest == 'true'"
    assert_contains "$dispatch_job" "github.repository == 'tumbleweedlabs/outpost'"
    assert_contains "$dispatch_job" "!github.event.repository.fork"
    assert_contains "$dispatch_job" "vars.ENABLE_UPDATES_RELEASE_DEPLOY == 'true'"
    assert_contains "$dispatch_job" "group: updates-release-dispatch"
    assert_contains "$dispatch_job" "cancel-in-progress: false"
    assert_contains "$dispatch_job" "queue: max"
    assert_contains "$dispatch_job" "permissions: {}"

    dispatch_script=$(extract_workflow_step_script "$workflow" "dispatch" "Dispatch updates-release to tumbleweedlabs/outpost-ops")
    [[ -n $dispatch_script ]] || fail "missing dispatch step script in $workflow"

    local fake_bin="$scratch/fake-gh" dispatch_log="$scratch/dispatch.log"
    mkdir -p "$fake_bin"
    cat >"$fake_bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
body=$(cat)
printf 'TOKEN=%s ARGS=%s BODY=%s\n' "${GH_TOKEN:-}" "$*" "$body" >>"$DISPATCH_LOG"
EOF
    chmod +x "$fake_bin/gh"

    local valid_digest="sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

    # 1. Skips cleanly when ENABLE_UPDATES_RELEASE_DEPLOY is unset, false, or non-'true'.
    local flag
    for flag in "" "false" "1" "TRUE"; do
        : >"$dispatch_log"
        out=$(PATH="$fake_bin:$PATH" DISPATCH_LOG="$dispatch_log" \
            GITHUB_REPOSITORY="tumbleweedlabs/outpost" IS_FORK="false" MOVE_LATEST="true" \
            ENABLE_UPDATES_RELEASE_DEPLOY="$flag" OPS_DISPATCH_TOKEN="ops-secret" \
            TAG="updates-v1.0.0" IMAGE="ghcr.io/tumbleweedlabs/outpost-updates" IMAGE_DIGEST="$valid_digest" \
            bash -euo pipefail -c "$dispatch_script")
        assert_contains "$out" "ENABLE_UPDATES_RELEASE_DEPLOY is not 'true'"
        [[ ! -s $dispatch_log ]] || fail "dispatch ran gh when ENABLE_UPDATES_RELEASE_DEPLOY='$flag'"
    done

    # 2. Skips cleanly when release did not advance :latest (prerelease or older backport tag).
    : >"$dispatch_log"
    out=$(PATH="$fake_bin:$PATH" DISPATCH_LOG="$dispatch_log" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" IS_FORK="false" MOVE_LATEST="false" \
        ENABLE_UPDATES_RELEASE_DEPLOY="true" OPS_DISPATCH_TOKEN="ops-secret" \
        TAG="updates-v1.1.0-rc.1" IMAGE="ghcr.io/tumbleweedlabs/outpost-updates" IMAGE_DIGEST="$valid_digest" \
        bash -euo pipefail -c "$dispatch_script")
    assert_contains "$out" "did not advance :latest"
    [[ ! -s $dispatch_log ]] || fail "dispatch ran gh when MOVE_LATEST=false"

    # 3. Skips cleanly on forks or non-canonical repositories even when variable and token are set (or token is empty).
    : >"$dispatch_log"
    out=$(PATH="$fake_bin:$PATH" DISPATCH_LOG="$dispatch_log" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" IS_FORK="true" MOVE_LATEST="true" \
        ENABLE_UPDATES_RELEASE_DEPLOY="true" OPS_DISPATCH_TOKEN="ops-secret" \
        TAG="updates-v1.0.0" IMAGE="ghcr.io/tumbleweedlabs/outpost-updates" IMAGE_DIGEST="$valid_digest" \
        bash -euo pipefail -c "$dispatch_script")
    assert_contains "$out" "Skipping private ops dispatch on fork"
    [[ ! -s $dispatch_log ]] || fail "dispatch ran gh on fork (IS_FORK=true)"

    : >"$dispatch_log"
    out=$(PATH="$fake_bin:$PATH" DISPATCH_LOG="$dispatch_log" \
        GITHUB_REPOSITORY="someone/outpost" IS_FORK="false" MOVE_LATEST="true" \
        ENABLE_UPDATES_RELEASE_DEPLOY="true" OPS_DISPATCH_TOKEN="" \
        TAG="updates-v1.0.0" IMAGE="ghcr.io/someone/outpost-updates" IMAGE_DIGEST="$valid_digest" \
        bash -euo pipefail -c "$dispatch_script")
    assert_contains "$out" "Skipping private ops dispatch on fork or non-canonical repository"
    [[ ! -s $dispatch_log ]] || fail "dispatch ran gh on non-canonical repository"

    # 4. Fails loudly when ENABLE_UPDATES_RELEASE_DEPLOY='true' on canonical repo but OPS_DISPATCH_TOKEN is missing.
    : >"$dispatch_log"
    if out=$(PATH="$fake_bin:$PATH" DISPATCH_LOG="$dispatch_log" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" IS_FORK="false" MOVE_LATEST="true" \
        ENABLE_UPDATES_RELEASE_DEPLOY="true" OPS_DISPATCH_TOKEN="" \
        TAG="updates-v1.0.0" IMAGE="ghcr.io/tumbleweedlabs/outpost-updates" IMAGE_DIGEST="$valid_digest" \
        bash -euo pipefail -c "$dispatch_script" 2>&1); then
        fail "dispatch exited 0 when ENABLE_UPDATES_RELEASE_DEPLOY=true and OPS_DISPATCH_TOKEN was empty"
    fi
    assert_contains "$out" "::error::"
    assert_contains "$out" "OPS_DISPATCH_TOKEN is not configured"
    [[ ! -s $dispatch_log ]] || fail "dispatch ran gh when OPS_DISPATCH_TOKEN was empty"

    # 5. Fails closed on invalid digest, tag, or image.
    if out=$(PATH="$fake_bin:$PATH" DISPATCH_LOG="$dispatch_log" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" IS_FORK="false" MOVE_LATEST="true" \
        ENABLE_UPDATES_RELEASE_DEPLOY="true" OPS_DISPATCH_TOKEN="ops-secret" \
        TAG="updates-v1.0.0" IMAGE="ghcr.io/tumbleweedlabs/outpost-updates" IMAGE_DIGEST="not-a-digest" \
        bash -euo pipefail -c "$dispatch_script" 2>&1); then
        fail "dispatch accepted invalid IMAGE_DIGEST"
    fi
    assert_contains "$out" "without a verified digest"

    if out=$(PATH="$fake_bin:$PATH" DISPATCH_LOG="$dispatch_log" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" IS_FORK="false" MOVE_LATEST="true" \
        ENABLE_UPDATES_RELEASE_DEPLOY="true" OPS_DISPATCH_TOKEN="ops-secret" \
        TAG="updates-v0.0.0-dev.abc1234" IMAGE="ghcr.io/tumbleweedlabs/outpost-updates" IMAGE_DIGEST="$valid_digest" \
        bash -euo pipefail -c "$dispatch_script" 2>&1); then
        fail "dispatch accepted dev TAG"
    fi
    assert_contains "$out" "invalid tag"

    if out=$(PATH="$fake_bin:$PATH" DISPATCH_LOG="$dispatch_log" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" IS_FORK="false" MOVE_LATEST="true" \
        ENABLE_UPDATES_RELEASE_DEPLOY="true" OPS_DISPATCH_TOKEN="ops-secret" \
        TAG="updates-v1.0.0" IMAGE="ghcr.io/evil/outpost-updates" IMAGE_DIGEST="$valid_digest" \
        bash -euo pipefail -c "$dispatch_script" 2>&1); then
        fail "dispatch accepted non-canonical IMAGE"
    fi
    assert_contains "$out" "unexpected image"

    # 6. Emits exact updates-release {tag, image, digest} payload when enabled on canonical repo.
    : >"$dispatch_log"
    out=$(PATH="$fake_bin:$PATH" DISPATCH_LOG="$dispatch_log" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" IS_FORK="false" MOVE_LATEST="true" \
        ENABLE_UPDATES_RELEASE_DEPLOY="true" OPS_DISPATCH_TOKEN="ops-secret" \
        TAG="updates-v1.0.0" IMAGE="ghcr.io/tumbleweedlabs/outpost-updates" IMAGE_DIGEST="$valid_digest" \
        bash -euo pipefail -c "$dispatch_script")
    assert_contains "$out" "Dispatched updates-release for updates-v1.0.0"
    local logged
    logged=$(cat "$dispatch_log")
    assert_contains "$logged" "TOKEN=ops-secret"
    assert_contains "$logged" "repos/tumbleweedlabs/outpost-ops/dispatches"
    assert_contains "$logged" '"event_type":"updates-release"'
    assert_contains "$logged" '"tag":"updates-v1.0.0"'
    assert_contains "$logged" '"image":"ghcr.io/tumbleweedlabs/outpost-updates"'
    assert_contains "$logged" "\"digest\":\"$valid_digest\""
}

run test_dockerfile_updates_contract
run test_workflow_prepare_and_image_contracts
run test_workflow_promote_multi_arch_and_immutability
run test_workflow_gated_dispatch_contract
lint

if ((failures > 0)); then
    printf '%d updates-release test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "updates-release tests passed"
