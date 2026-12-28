#!/usr/bin/env bash
# Exercises scripts/ghcr-manifest against a local loopback mock OCI registry
# so real curl, jq, sha256sum/shasum and HTTP header parsing run with no
# network calls. Run with `make test-ghcr-manifest`.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/ghcr-manifest"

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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/ghcr-manifest-test.XXXXXX")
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
    return 1
}

assert_contains() {
    [[ $1 == *"$2"* ]] || fail "expected output to contain '$2'; got: $1"
}

# Start a minimal loopback OCI registry mock written in Python stdlib.
cat >"$scratch/mock_registry.py" <<'PY'
import base64
import hashlib
import json
import os
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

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
            tok = "tok:" + scope
            body = json.dumps({"token": tok}).encode()
            self._send(200, body, {"Content-Type": "application/json"})
            return

        self._handle_manifest(is_head=False)

    def do_HEAD(self):
        self._handle_manifest(is_head=True)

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
        if is_head and state.get("drop_head_for") == ref:
            # Close the socket without sending HTTP headers to simulate a
            # transport failure on the second HEAD check.
            self.connection.close()
            return
        entry = state.get("manifests", {}).get(f"{repo}@{ref}")
        if not entry:
            self._send(404)
            return
        raw = entry["body"].encode("utf-8")
        hdrs = {
            "Content-Type": entry["content_type"],
            "Docker-Content-Digest": entry.get("override_digest") or digest_of(raw),
        }
        self._send(200, b"" if is_head else raw, hdrs)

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
        state = load_state()
        if state.get("drop_put_for") == ref:
            self._send(201, b"", {"Docker-Content-Digest": digest_of(raw)})
            return
        dgst = digest_of(raw)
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
printf '{"manifests":{}}\n' >"$state_file"

exec 3< <(python3 -I "$scratch/mock_registry.py" "$state_file")
if ! IFS=' ' read -r server_pid port <&3 || [[ -z $server_pid || -z $port ]]; then
    echo "mock registry did not start" >&2
    exit 1
fi

export GHCR_BASE_URL="http://127.0.0.1:$port"
export GITHUB_ACTOR="actor"
export GITHUB_TOKEN="secret-token"

seed_manifest() {
    local repo=$1 ref=$2 content_type=$3 body=$4 override_digest=${5:-}
    python3 - "$state_file" "$repo" "$ref" "$content_type" "$body" "$override_digest" <<'PY'
import hashlib, json, sys
path, repo, ref, ctype, body, override = sys.argv[1:7]
with open(path, "r", encoding="utf-8") as f:
    state = json.load(f)
entry = {"content_type": ctype, "body": body}
if override:
    entry["override_digest"] = override
dgst = "sha256:" + hashlib.sha256(body.encode("utf-8")).hexdigest()
state["manifests"][f"{repo}@{ref}"] = entry
if not override:
    state["manifests"][f"{repo}@{dgst}"] = entry
with open(path, "w", encoding="utf-8") as f:
    json.dump(state, f)
print(dgst)
PY
}

reset_state() {
    printf '{"manifests":{}}\n' >"$state_file"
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

MULTI_INDEX='{"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json","manifests":[{"digest":"sha256:1111111111111111111111111111111111111111111111111111111111111111","platform":{"os":"linux","architecture":"amd64"}},{"digest":"sha256:2222222222222222222222222222222222222222222222222222222222222222","platform":{"os":"linux","architecture":"arm64"}},{"digest":"sha256:3333333333333333333333333333333333333333333333333333333333333333","platform":{"os":"unknown","architecture":"unknown"},"annotations":{"vnd.docker.reference.type":"attestation-manifest"}}]}'
SINGLE_ARCH_INDEX='{"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json","manifests":[{"digest":"sha256:1111111111111111111111111111111111111111111111111111111111111111","platform":{"os":"linux","architecture":"amd64"}}]}'
SINGLE_MANIFEST='{"schemaVersion":2,"mediaType":"application/vnd.oci.image.manifest.v1+json","config":{}}'

test_verify_and_promote_by_digest_and_tag() {
    reset_state
    local dgst
    dgst=$(seed_manifest "tumbleweedlabs/outpost" "candidate" "application/vnd.oci.image.index.v1+json" "$MULTI_INDEX")

    out=$("$script" verify --repo "TumbleweedLabs/Outpost" --ref "$dgst" --platforms linux/amd64,linux/arm64)
    assert_contains "$out" "ghcr.io/tumbleweedlabs/outpost ($dgst) is $dgst (linux/amd64,linux/arm64)"

    # Promote digest -> version tag (as release.yml does).
    out=$("$script" promote --repo "tumbleweedlabs/outpost" --source "$dgst" --target "v1.0.0-rc.1" --platforms linux/amd64,linux/arm64)
    assert_contains "$out" "ghcr.io/tumbleweedlabs/outpost (v1.0.0-rc.1) is $dgst"

    # Promote version tag -> release tag (as publish-release.yml does).
    out=$("$script" promote --repo "tumbleweedlabs/outpost" --source "v1.0.0-rc.1" --target "release" --platforms linux/amd64,linux/arm64)
    assert_contains "$out" "ghcr.io/tumbleweedlabs/outpost (v1.0.0-rc.1) is $dgst"
    assert_contains "$out" "ghcr.io/tumbleweedlabs/outpost (release) is $dgst"
}

test_rejects_single_arch_manifest_and_missing_platform() {
    reset_state
    seed_manifest "tumbleweedlabs/outpost" "v1.0.0" "application/vnd.oci.image.manifest.v1+json" "$SINGLE_MANIFEST" >/dev/null
    if out=$("$script" verify --repo "tumbleweedlabs/outpost" --ref "v1.0.0" --platforms linux/amd64,linux/arm64 2>&1); then
        fail "single-arch image manifest was accepted"
    fi
    assert_contains "$out" "not a multi-arch manifest index"

    seed_manifest "tumbleweedlabs/outpost" "v1.0.1" "application/vnd.oci.image.index.v1+json" "$SINGLE_ARCH_INDEX" >/dev/null
    if out=$("$script" verify --repo "tumbleweedlabs/outpost" --ref "v1.0.1" --platforms linux/amd64,linux/arm64 2>&1); then
        fail "index missing linux/arm64 was accepted"
    fi
    assert_contains "$out" "missing required platform(s): linux/arm64"
}

test_detects_missing_tag_after_put() {
    reset_state
    seed_manifest "tumbleweedlabs/outpost" "v1.0.0" "application/vnd.oci.image.index.v1+json" "$MULTI_INDEX" >/dev/null
    python3 - "$state_file" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    s = json.load(f)
s["drop_put_for"] = "release"
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(s, f)
PY
    if out=$("$script" promote --repo "tumbleweedlabs/outpost" --source "v1.0.0" --target "release" --platforms linux/amd64,linux/arm64 2>&1); then
        fail "promote passed even though target tag was missing after PUT"
    fi
    assert_contains "$out" "404"
}

test_rejects_digest_mismatch_and_non_https_remote() {
    reset_state
    seed_manifest "tumbleweedlabs/outpost" "v1.0.0" "application/vnd.oci.image.index.v1+json" "$MULTI_INDEX" "sha256:0000000000000000000000000000000000000000000000000000000000000000" >/dev/null
    if out=$("$script" verify --repo "tumbleweedlabs/outpost" --ref "v1.0.0" --platforms linux/amd64,linux/arm64 2>&1); then
        fail "mismatched registry digest was accepted"
    fi
    assert_contains "$out" "does not match downloaded manifest digest"

    if out=$(GHCR_BASE_URL="http://ghcr.io" "$script" verify --repo "tumbleweedlabs/outpost" --ref "v1.0.0" --platforms linux/amd64,linux/arm64 2>&1); then
        fail "non-loopback http:// GHCR_BASE_URL was accepted"
    fi
    assert_contains "$out" "must use https://"
}

test_fails_when_second_head_drops_or_token_fails() {
    reset_state
    seed_manifest "tumbleweedlabs/outpost" "v1.0.0" "application/vnd.oci.image.index.v1+json" "$MULTI_INDEX" >/dev/null
    python3 - "$state_file" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    s = json.load(f)
s["drop_head_for"] = "release"
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(s, f)
PY
    if out=$("$script" promote --repo "tumbleweedlabs/outpost" --source "v1.0.0" --target "release" --platforms linux/amd64,linux/arm64 2>&1); then
        fail "promote passed when the second HEAD check dropped the connection"
    fi
    assert_contains "$out" "failed to query ghcr.io/tumbleweedlabs/outpost (release)"

    if out=$(GITHUB_TOKEN="wrong-token" "$script" verify --repo "tumbleweedlabs/outpost" --ref "v1.0.0" --platforms linux/amd64,linux/arm64 2>&1); then
        fail "verify passed with bad token"
    fi
    assert_contains "$out" "failed to obtain GHCR pull token"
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

test_release_workflow_splits_native_multi_arch_docker_builds_and_merges_into_image() {
    local wf="$root/.github/workflows/release.yml"
    [[ -f $wf ]] || fail "missing $wf"

    local body amd64_job arm64_job image_job packaging_job packaging_passed_job release_job
    body=$(cat "$wf")
    amd64_job=$(extract_job_block "$wf" "image-amd64")
    arm64_job=$(extract_job_block "$wf" "image-arm64")
    image_job=$(extract_job_block "$wf" "image")
    packaging_job=$(extract_job_block "$wf" "packaging")
    packaging_passed_job=$(extract_job_block "$wf" "packaging-passed")
    release_job=$(extract_job_block "$wf" "release")

    # QEMU emulation must not be used for release Docker builds.
    assert_not_contains "$body" "docker/setup-qemu-action"

    # Parallel native linux/amd64 build job (Linux x64).
    [[ -n $amd64_job ]] || fail "release.yml must define an image-amd64 job"
    assert_contains "$amd64_job" "needs: prepare"
    assert_not_contains "$amd64_job" "image-arm64"
    assert_contains "$amd64_job" "runs-on: ubuntu-24.04"
    assert_not_contains "$amd64_job" "runs-on: ubuntu-24.04-arm"
    assert_contains "$amd64_job" "platforms: linux/amd64"
    assert_not_contains "$amd64_job" "linux/arm64"
    assert_contains "$amd64_job" "provenance: false"
    assert_contains "$amd64_job" "push-by-digest=true"
    assert_contains "$amd64_job" "name-canonical=true"
    assert_contains "$amd64_job" "push=true"
    assert_not_contains "$amd64_job" "tags:"
    assert_not_contains "$amd64_job" "push: true"
    assert_contains "$amd64_job" "digest: \${{ steps.build.outputs.digest }}"
    assert_not_contains "$amd64_job" "scripts/ghcr-manifest"

    # Parallel native linux/arm64 build job (free OSS Linux arm64).
    [[ -n $arm64_job ]] || fail "release.yml must define an image-arm64 job"
    assert_contains "$arm64_job" "needs: prepare"
    assert_not_contains "$arm64_job" "image-amd64"
    assert_contains "$arm64_job" "runs-on: ubuntu-24.04-arm"
    assert_contains "$arm64_job" "platforms: linux/arm64"
    assert_not_contains "$arm64_job" "linux/amd64"
    assert_contains "$arm64_job" "provenance: false"
    assert_contains "$arm64_job" "push-by-digest=true"
    assert_contains "$arm64_job" "name-canonical=true"
    assert_contains "$arm64_job" "push=true"
    assert_not_contains "$arm64_job" "tags:"
    assert_not_contains "$arm64_job" "push: true"
    assert_contains "$arm64_job" "digest: \${{ steps.build.outputs.digest }}"
    assert_not_contains "$arm64_job" "scripts/ghcr-manifest"

    # Distinct per-architecture BuildKit GHA cache scopes.
    python3 -I - "$amd64_job" "$arm64_job" <<'PY'
import re, sys

amd64_job, arm64_job = sys.argv[1], sys.argv[2]

def extract_scopes(job_name, text):
    cf = re.search(r"^\s*cache-from:\s*(.+)$", text, re.M)
    ct = re.search(r"^\s*cache-to:\s*(.+)$", text, re.M)
    assert cf and ct, f"{job_name}: missing cache-from or cache-to"
    sf = re.search(r"(?:^|,)scope=([A-Za-z0-9._-]+)(?:,|$)", cf.group(1).strip())
    st = re.search(r"(?:^|,)scope=([A-Za-z0-9._-]+)(?:,|$)", ct.group(1).strip())
    assert sf and st, f"{job_name}: cache-from/cache-to must specify scope=..."
    assert sf.group(1) == st.group(1), f"{job_name}: cache-from scope {sf.group(1)!r} != cache-to scope {st.group(1)!r}"
    return sf.group(1)

s_amd64 = extract_scopes("image-amd64", amd64_job)
s_arm64 = extract_scopes("image-arm64", arm64_job)
assert s_amd64 != s_arm64, f"amd64 and arm64 cache scopes must be distinct (both {s_amd64!r})"
PY

    # Canonical `image` merge job combines both digests and runs ghcr-manifest verify strictly after merge.
    [[ -n $image_job ]] || fail "release.yml must retain canonical image job"
    assert_contains "$image_job" "needs: [prepare, image-amd64, image-arm64]"
    assert_contains "$image_job" "packages: write"
    assert_contains "$image_job" "digest: \${{ steps.merge.outputs.digest }}"
    assert_contains "$image_job" "ref: \${{ needs.prepare.outputs.image }}@\${{ steps.merge.outputs.digest }}"
    assert_contains "$image_job" "AMD64_DIGEST: \${{ needs.image-amd64.outputs.digest }}"
    assert_contains "$image_job" "ARM64_DIGEST: \${{ needs.image-arm64.outputs.digest }}"
    assert_contains "$image_job" "docker buildx imagetools create"
    assert_contains "$image_job" "IMAGE_DIGEST: \${{ steps.merge.outputs.digest }}"
    assert_contains "$image_job" "scripts/ghcr-manifest verify"
    assert_contains "$image_job" "--platforms linux/amd64,linux/arm64"

    python3 -I - "$image_job" <<'PY'
import sys

job = sys.argv[1]
merge_pos = job.find("docker buildx imagetools create")
verify_pos = job.find("scripts/ghcr-manifest verify")
assert merge_pos != -1, "image job missing docker buildx imagetools create"
assert verify_pos != -1, "image job missing scripts/ghcr-manifest verify"
assert merge_pos < verify_pos, "scripts/ghcr-manifest verify must run strictly after imagetools create merge"
PY

    # Downstream packaging, packaging-passed (expected count 3), and release jobs stay unchanged.
    assert_contains "$packaging_job" "needs: [prepare, binaries, image]"
    assert_contains "$packaging_job" "target: linux/amd64"
    assert_contains "$packaging_job" "target: linux/arm64"
    assert_contains "$packaging_job" "target: darwin/arm64"
    assert_contains "$packaging_job" "IMAGE_REF: \${{ needs.image.outputs.ref }}"

    assert_contains "$packaging_passed_job" "needs: [packaging]"
    assert_contains "$packaging_passed_job" "EXPECTED: 3"

    assert_contains "$release_job" "image,"
    assert_contains "$release_job" "packaging-passed"
    assert_contains "$release_job" "IMAGE_DIGEST: \${{ needs.image.outputs.digest }}"
    assert_contains "$release_job" "scripts/ghcr-manifest promote"
}

test_release_image_merge_script_extracts_digest_and_rejects_bad_inputs() {
    local wf="$root/.github/workflows/release.yml"
    local merge_script="$scratch/merge-step.sh"

    python3 -I - "$wf" "$merge_script" <<'PY'
import re, sys

wf_path, out_path = sys.argv[1], sys.argv[2]
lines = open(wf_path, encoding="utf-8").read().splitlines()

in_image = False
in_merge_step = False
in_run = False
run_indent = None
script_lines = []

for line in lines:
    if re.match(r"^  image:\s*$", line):
        in_image = True
        continue
    if in_image and re.match(r"^  [A-Za-z0-9_-]+:\s*$", line):
        break
    if not in_image:
        continue
    if re.match(r"^\s+id:\s*merge\s*$", line):
        in_merge_step = True
        continue
    if in_merge_step and not in_run:
        if re.match(r"^\s+-\s", line):
            break
        if re.match(r"^\s+run:\s*\|\s*$", line):
            in_run = True
            continue
    elif in_run:
        if not line.strip():
            script_lines.append("")
            continue
        indent = len(line) - len(line.lstrip(" "))
        if run_indent is None:
            run_indent = indent
        if indent < run_indent:
            break
        script_lines.append(line[run_indent:])

assert script_lines, "could not extract run script from image job merge step"
with open(out_path, "w", encoding="utf-8") as f:
    f.write("\n".join(script_lines) + "\n")
PY

    local fake_bin="$scratch/fake-bin"
    local docker_log="$scratch/docker.log"
    local runner_temp="$scratch/runner-temp"
    local gh_out="$scratch/github-output"
    mkdir -p "$fake_bin" "$runner_temp"

    cat >"$fake_bin/docker" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"$FAKE_DOCKER_LOG"
meta=""
prev=""
for arg in "$@"; do
    if [[ $prev == "--metadata-file" ]]; then
        meta=$arg
        break
    fi
    prev=$arg
done
if [[ -n $meta ]]; then
    printf '%s\n' "$FAKE_METADATA_JSON" >"$meta"
fi
SH
    chmod +x "$fake_bin/docker"

    local amd64_digest="sha256:1111111111111111111111111111111111111111111111111111111111111111"
    local arm64_digest="sha256:2222222222222222222222222222222222222222222222222222222222222222"
    local index_digest="sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

    # Case 1: containerimage.digest metadata shape.
    : >"$docker_log"
    : >"$gh_out"
    PATH="$fake_bin:$PATH" \
        FAKE_DOCKER_LOG="$docker_log" \
        FAKE_METADATA_JSON="{\"containerimage.digest\":\"$index_digest\"}" \
        RUNNER_TEMP="$runner_temp" \
        GITHUB_OUTPUT="$gh_out" \
        IMAGE="ghcr.io/tumbleweedlabs/outpost" \
        CANDIDATE_TAG="candidate-v1.0.0" \
        AMD64_DIGEST="$amd64_digest" \
        ARM64_DIGEST="$arm64_digest" \
        bash -euo pipefail "$merge_script" >/dev/null
    assert_contains "$(cat "$gh_out")" "digest=$index_digest"
    assert_contains "$(cat "$docker_log")" "buildx imagetools create"
    assert_contains "$(cat "$docker_log")" "--tag ghcr.io/tumbleweedlabs/outpost:candidate-v1.0.0"
    assert_contains "$(cat "$docker_log")" "ghcr.io/tumbleweedlabs/outpost@$amd64_digest"
    assert_contains "$(cat "$docker_log")" "ghcr.io/tumbleweedlabs/outpost@$arm64_digest"

    # Case 2: containerimage.descriptor.digest metadata shape.
    : >"$docker_log"
    : >"$gh_out"
    PATH="$fake_bin:$PATH" \
        FAKE_DOCKER_LOG="$docker_log" \
        FAKE_METADATA_JSON="{\"containerimage.descriptor\":{\"mediaType\":\"application/vnd.oci.image.index.v1+json\",\"digest\":\"$index_digest\"}}" \
        RUNNER_TEMP="$runner_temp" \
        GITHUB_OUTPUT="$gh_out" \
        IMAGE="ghcr.io/tumbleweedlabs/outpost" \
        CANDIDATE_TAG="candidate-v1.0.0" \
        AMD64_DIGEST="$amd64_digest" \
        ARM64_DIGEST="$arm64_digest" \
        bash -euo pipefail "$merge_script" >/dev/null
    assert_contains "$(cat "$gh_out")" "digest=$index_digest"

    # Case 3: rejects missing or malformed architecture digest before invoking docker.
    : >"$docker_log"
    : >"$gh_out"
    if PATH="$fake_bin:$PATH" \
        FAKE_DOCKER_LOG="$docker_log" \
        FAKE_METADATA_JSON="{\"containerimage.digest\":\"$index_digest\"}" \
        RUNNER_TEMP="$runner_temp" \
        GITHUB_OUTPUT="$gh_out" \
        IMAGE="ghcr.io/tumbleweedlabs/outpost" \
        CANDIDATE_TAG="candidate-v1.0.0" \
        AMD64_DIGEST="not-a-digest" \
        ARM64_DIGEST="$arm64_digest" \
        bash -euo pipefail "$merge_script" >/dev/null 2>&1; then
        fail "merge script accepted malformed architecture digest"
    fi
    [[ ! -s $docker_log ]] || fail "merge script called docker despite malformed digest"

    # Case 4: rejects identical amd64 and arm64 digests before invoking docker.
    : >"$docker_log"
    : >"$gh_out"
    if PATH="$fake_bin:$PATH" \
        FAKE_DOCKER_LOG="$docker_log" \
        FAKE_METADATA_JSON="{\"containerimage.digest\":\"$index_digest\"}" \
        RUNNER_TEMP="$runner_temp" \
        GITHUB_OUTPUT="$gh_out" \
        IMAGE="ghcr.io/tumbleweedlabs/outpost" \
        CANDIDATE_TAG="candidate-v1.0.0" \
        AMD64_DIGEST="$amd64_digest" \
        ARM64_DIGEST="$amd64_digest" \
        bash -euo pipefail "$merge_script" >/dev/null 2>&1; then
        fail "merge script accepted identical amd64 and arm64 digests"
    fi
    [[ ! -s $docker_log ]] || fail "merge script called docker despite identical digests"

    # Case 5: rejects malformed merged index digest from metadata file.
    : >"$docker_log"
    : >"$gh_out"
    if PATH="$fake_bin:$PATH" \
        FAKE_DOCKER_LOG="$docker_log" \
        FAKE_METADATA_JSON='{"containerimage.digest":"bad-digest"}' \
        RUNNER_TEMP="$runner_temp" \
        GITHUB_OUTPUT="$gh_out" \
        IMAGE="ghcr.io/tumbleweedlabs/outpost" \
        CANDIDATE_TAG="candidate-v1.0.0" \
        AMD64_DIGEST="$amd64_digest" \
        ARM64_DIGEST="$arm64_digest" \
        bash -euo pipefail "$merge_script" >/dev/null 2>&1; then
        fail "merge script accepted malformed merged digest"
    fi
    [[ ! -s $gh_out ]] || fail "merge script wrote malformed digest to GITHUB_OUTPUT"
}

lint
run test_verify_and_promote_by_digest_and_tag
run test_rejects_single_arch_manifest_and_missing_platform
run test_detects_missing_tag_after_put
run test_rejects_digest_mismatch_and_non_https_remote
run test_fails_when_second_head_drops_or_token_fails
run test_release_workflow_splits_native_multi_arch_docker_builds_and_merges_into_image
run test_release_image_merge_script_extracts_digest_and_rejects_bad_inputs

if ((failures > 0)); then
    printf '%d ghcr-manifest test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "ghcr-manifest tests passed"
