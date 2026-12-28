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

assert_not_contains() {
    [[ $1 != *"$2"* ]] || fail "expected output not to contain '$2'; got: $1"
}

# Start a minimal loopback OCI registry mock (plus a separate unauthenticated
# loopback blob CDN port for redirect tests) written in Python stdlib.
cat >"$scratch/mock_registry.py" <<'PY'
import base64
import hashlib
import json
import os
import sys
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

state_path = sys.argv[1]
cdn_port = 0

def load_state():
    with open(state_path, "r", encoding="utf-8") as f:
        return json.load(f)

def save_state(state):
    with open(state_path, "w", encoding="utf-8") as f:
        json.dump(state, f)

def digest_of(raw_bytes):
    return "sha256:" + hashlib.sha256(raw_bytes).hexdigest()

class CdnHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        # Real cloud blob CDNs reject forwarded registry Authorization headers.
        if self.headers.get("Authorization"):
            self.send_response(400)
            self.end_headers()
            self.wfile.write(b"unexpected Authorization header on CDN redirect")
            return
        parts = self.path.strip("/").split("/")
        if len(parts) != 2 or parts[0] != "cdn-blobs":
            self.send_response(404)
            self.end_headers()
            return
        dgst = parts[1]
        state = load_state()
        blob = state.get("blobs", {}).get(dgst)
        if blob is None:
            self.send_response(404)
            self.end_headers()
            return
        raw = blob["body"].encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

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
        if blob.get("redirect_cdn"):
            self._send(
                307,
                b"",
                {
                    "Location": f"http://127.0.0.1:{cdn_port}/cdn-blobs/{dgst}",
                    "Content-Type": "text/plain",
                },
            )
            return
        raw = blob["body"].encode("utf-8")
        hdrs = {
            "Content-Type": "application/vnd.oci.image.config.v1+json",
            "Docker-Content-Digest": blob.get("override_digest") or digest_of(raw),
        }
        self._send(200, raw, hdrs)

    def _handle_manifest(self, is_head):
        path = self.path
        redirected = False
        if path.startswith("/redirected/"):
            path = path[len("/redirected"):]
            redirected = True
        parts = path.strip("/").split("/")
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
        if not is_head:
            state.setdefault("last_accepts", []).append(self.headers.get("Accept", ""))
            save_state(state)
        status_override = state.get("status_for", {}).get(ref)
        if status_override:
            self._send(int(status_override), b'{"errors":[{"code":"FORCED_ERROR"}]}')
            return
        if is_head and state.get("drop_head_for") == ref:
            # Close the socket without sending HTTP headers to simulate a
            # transport failure on the second HEAD check.
            self.connection.close()
            return
        entry = state.get("manifests", {}).get(f"{repo}@{ref}")
        if not entry:
            custom_missing = state.get("missing_body_for", {}).get(ref)
            if custom_missing is not None:
                raw_err = custom_missing.encode("utf-8")
                ctype = "application/json" if custom_missing.startswith("{") else "text/html"
            else:
                raw_err = b'{"errors":[{"code":"MANIFEST_UNKNOWN","message":"manifest unknown"}]}'
                ctype = "application/json"
            self._send(404, b"" if is_head else raw_err, {"Content-Type": ctype})
            return
        if not redirected and entry.get("redirect"):
            self._send(
                307,
                b"",
                {
                    "Location": f"/redirected/v2/{repo}/manifests/{ref}",
                    "Content-Type": "text/html",
                    "Docker-Content-Digest": "sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
                },
            )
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
        state.setdefault("puts", []).append({"repo": repo, "ref": ref, "digest": digest_of(raw)})
        fail_counts = state.get("fail_put_counts", {})
        if fail_counts.get(ref, 0) > 0:
            fail_counts[ref] -= 1
            state["fail_put_counts"] = fail_counts
            save_state(state)
            self._send(503, b'{"errors":[{"code":"UNAVAILABLE","message":"transient registry failure"}]}')
            return
        if state.get("drop_put_for") == ref:
            save_state(state)
            self._send(201, b"", {"Docker-Content-Digest": digest_of(raw)})
            return
        dgst = digest_of(raw)
        entry = {"content_type": content_type, "body": raw.decode("utf-8")}
        state.setdefault("manifests", {})[f"{repo}@{ref}"] = entry
        state["manifests"][f"{repo}@{dgst}"] = entry
        save_state(state)
        self._send(201, b"", {"Docker-Content-Digest": dgst})

cdn_server = ThreadingHTTPServer(("127.0.0.1", 0), CdnHandler)
cdn_port = cdn_server.server_address[1]
threading.Thread(target=cdn_server.serve_forever, daemon=True).start()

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
    local repo=$1 ref=$2 content_type=$3 body=$4 override_digest=${5:-} redirect=${6:-}
    python3 - "$state_file" "$repo" "$ref" "$content_type" "$body" "$override_digest" "$redirect" <<'PY'
import hashlib, json, sys
path, repo, ref, ctype, body, override, redirect = sys.argv[1:8]
with open(path, "r", encoding="utf-8") as f:
    state = json.load(f)
entry = {"content_type": ctype, "body": body}
if override:
    entry["override_digest"] = override
if redirect == "1":
    entry["redirect"] = True
dgst = "sha256:" + hashlib.sha256(body.encode("utf-8")).hexdigest()
state.setdefault("manifests", {})[f"{repo}@{ref}"] = entry
if not override:
    state["manifests"][f"{repo}@{dgst}"] = entry
with open(path, "w", encoding="utf-8") as f:
    json.dump(state, f)
print(dgst)
PY
}

seed_blob() {
    local body=$1 key_digest=${2:-} redirect_cdn=${3:-}
    python3 - "$state_file" "$body" "$key_digest" "$redirect_cdn" <<'PY'
import hashlib, json, sys
path, body, key_digest, redirect_cdn = sys.argv[1:5]
with open(path, "r", encoding="utf-8") as f:
    state = json.load(f)
dgst = key_digest or ("sha256:" + hashlib.sha256(body.encode("utf-8")).hexdigest())
entry = {"body": body}
if redirect_cdn == "1":
    entry["redirect_cdn"] = True
state.setdefault("blobs", {})[dgst] = entry
with open(path, "w", encoding="utf-8") as f:
    json.dump(state, f)
print(dgst)
PY
}

reset_state() {
    printf '{"manifests":{},"blobs":{},"puts":[],"last_accepts":[],"status_for":{},"missing_body_for":{},"fail_put_counts":{}}\n' >"$state_file"
}

seed_multi_arch_with_children() {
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
        annotations: (if $ver != "" then {"org.opencontainers.image.version": $ver} else {} end),
        manifests: [
            {
                mediaType: "application/vnd.oci.image.manifest.v1+json",
                digest: $amd,
                size: 120,
                platform: { os: "linux", architecture: "amd64" }
            },
            {
                mediaType: "application/vnd.oci.image.manifest.v1+json",
                digest: $arm,
                size: 120,
                platform: { os: "linux", architecture: "arm64" }
            }
        ]
    }')
    seed_manifest "$repo" "$tag" "application/vnd.oci.image.index.v1+json" "$idx"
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

test_single_arch_oci_and_docker_verify_and_promote_with_redirects() {
    reset_state
    local cfg_digest oci_manifest docker_manifest oci_dgst docker_dgst
    cfg_digest=$(seed_blob '{"os":"linux","architecture":"amd64"}' "" "1")
    oci_manifest=$(jq -nc --arg d "$cfg_digest" '{schemaVersion:2,mediaType:"application/vnd.oci.image.manifest.v1+json",config:{mediaType:"application/vnd.oci.image.config.v1+json",digest:$d,size:36},layers:[]}')
    docker_manifest=$(jq -nc --arg d "$cfg_digest" '{schemaVersion:2,mediaType:"application/vnd.docker.distribution.manifest.v2+json",config:{mediaType:"application/vnd.docker.container.image.v1+json",digest:$d,size:36},layers:[]}')

    # Seed OCI manifest behind a 307 redirect and config blob behind a cross-port CDN 307 redirect.
    oci_dgst=$(seed_manifest "tumbleweedlabs/outpost" "candidate-edge" "application/vnd.oci.image.manifest.v1+json" "$oci_manifest" "" "1")
    out=$("$script" verify --repo "tumbleweedlabs/outpost" --ref "candidate-edge" --platforms linux/amd64)
    assert_contains "$out" "ghcr.io/tumbleweedlabs/outpost (candidate-edge) is $oci_dgst (linux/amd64)"

    # Verify Accept header negotiated all 4 required media types.
    local accept
    accept=$(jq -r '.last_accepts[-1]' "$state_file")
    assert_contains "$accept" "application/vnd.oci.image.index.v1+json"
    assert_contains "$accept" "application/vnd.docker.distribution.manifest.list.v2+json"
    assert_contains "$accept" "application/vnd.oci.image.manifest.v1+json"
    assert_contains "$accept" "application/vnd.docker.distribution.manifest.v2+json"

    # Promote OCI single-arch manifest to edge-abc1234.
    out=$("$script" promote --repo "tumbleweedlabs/outpost" --source "candidate-edge" --target "edge-abc1234" --platforms linux/amd64)
    assert_contains "$out" "ghcr.io/tumbleweedlabs/outpost (edge-abc1234) is $oci_dgst (linux/amd64)"

    # Verify Docker v2 single-arch image manifest also passes for single platform.
    docker_dgst=$(seed_manifest "tumbleweedlabs/outpost" "docker-single" "application/vnd.docker.distribution.manifest.v2+json" "$docker_manifest")
    out=$("$script" verify --repo "tumbleweedlabs/outpost" --ref "docker-single" --platforms linux/amd64)
    assert_contains "$out" "ghcr.io/tumbleweedlabs/outpost (docker-single) is $docker_dgst (linux/amd64)"

    # Single-arch OCI index also passes for single platform.
    local idx_dgst
    idx_dgst=$(seed_manifest "tumbleweedlabs/outpost" "idx-single" "application/vnd.oci.image.index.v1+json" "$SINGLE_ARCH_INDEX")
    out=$("$script" verify --repo "tumbleweedlabs/outpost" --ref "idx-single" --platforms linux/amd64)
    assert_contains "$out" "ghcr.io/tumbleweedlabs/outpost (idx-single) is $idx_dgst (linux/amd64)"

    # Multi-arch requests must still strictly reject single-arch Docker v2 manifests.
    if out=$("$script" verify --repo "tumbleweedlabs/outpost" --ref "docker-single" --platforms linux/amd64,linux/arm64 2>&1); then
        fail "multi-arch verify unexpectedly accepted Docker v2 single-arch manifest"
    fi
    assert_contains "$out" "not a multi-arch manifest index"
}

test_single_arch_config_blob_mismatch_and_corruption_rejected() {
    reset_state
    local arm_cfg bad_cfg_dgst arm_manifest corrupt_manifest
    arm_cfg=$(seed_blob '{"os":"linux","architecture":"arm64"}')
    arm_manifest=$(jq -nc --arg d "$arm_cfg" '{schemaVersion:2,mediaType:"application/vnd.oci.image.manifest.v1+json",config:{digest:$d},layers:[]}')
    seed_manifest "tumbleweedlabs/outpost" "arm-only" "application/vnd.oci.image.manifest.v1+json" "$arm_manifest" >/dev/null

    if out=$("$script" verify --repo "tumbleweedlabs/outpost" --ref "arm-only" --platforms linux/amd64 2>&1); then
        fail "single-arch verify accepted linux/arm64 config when linux/amd64 was requested"
    fi
    assert_contains "$out" "linux/arm64"
    assert_contains "$out" "linux/amd64"

    # Seed a blob stored under the wrong digest to simulate corruption/tampering.
    bad_cfg_dgst="sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    seed_blob '{"os":"linux","architecture":"amd64"}' "$bad_cfg_dgst" >/dev/null
    corrupt_manifest=$(jq -nc --arg d "$bad_cfg_dgst" '{schemaVersion:2,mediaType:"application/vnd.oci.image.manifest.v1+json",config:{digest:$d},layers:[]}')
    seed_manifest "tumbleweedlabs/outpost" "corrupt-cfg" "application/vnd.oci.image.manifest.v1+json" "$corrupt_manifest" >/dev/null

    if out=$("$script" verify --repo "tumbleweedlabs/outpost" --ref "corrupt-cfg" --platforms linux/amd64 2>&1); then
        fail "single-arch verify accepted corrupted config blob digest"
    fi
    assert_contains "$out" "config blob digest"

    # Config blob missing .os must fail clearly.
    local no_os_cfg no_os_manifest
    no_os_cfg=$(seed_blob '{"architecture":"amd64"}')
    no_os_manifest=$(jq -nc --arg d "$no_os_cfg" '{schemaVersion:2,mediaType:"application/vnd.oci.image.manifest.v1+json",config:{digest:$d},layers:[]}')
    seed_manifest "tumbleweedlabs/outpost" "no-os-cfg" "application/vnd.oci.image.manifest.v1+json" "$no_os_manifest" >/dev/null
    if out=$("$script" verify --repo "tumbleweedlabs/outpost" --ref "no-os-cfg" --platforms linux/amd64 2>&1); then
        fail "single-arch verify accepted config blob missing .os"
    fi
    assert_contains "$out" "missing a valid .os field"
}

test_inspect_json_absent_tag_vs_auth_and_registry_errors() {
    reset_state

    # inspect requires --json explicitly.
    if out=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref "edge" 2>&1); then
        fail "inspect succeeded without --json: $out"
    fi
    assert_contains "$out" "inspect requires --json"

    # Initially absent tag (HTTP 404 with MANIFEST_UNKNOWN) returns clean exit 0 JSON with exists: false.
    out=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref "edge" --platforms linux/amd64 --json)
    jq -e '
        .exists == false
        and .repo == "tumbleweedlabs/outpost"
        and .ref == "edge"
        and .digest == null
        and .mediaType == null
        and .platforms == []
        and .annotations == {}
    ' <<<"$out" >/dev/null || fail "unexpected absent-tag inspect JSON: $out"

    # HTTP 404 with NAME_UNKNOWN (missing/mistyped repo) must fail closed.
    python3 - "$state_file" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    s = json.load(f)
s.setdefault("missing_body_for", {})["edge"] = '{"errors":[{"code":"NAME_UNKNOWN","message":"repository name not known"}]}'
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(s, f)
PY
    if out=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref "edge" --json 2>&1); then
        fail "inspect succeeded on HTTP 404 NAME_UNKNOWN: $out"
    fi
    assert_contains "$out" "MANIFEST_UNKNOWN"

    # Non-OCI HTML 404 body must also fail closed.
    python3 - "$state_file" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    s = json.load(f)
s.setdefault("missing_body_for", {})["edge"] = '<html><body>Not Found</body></html>'
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(s, f)
PY
    if out=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref "edge" --json 2>&1); then
        fail "inspect succeeded on non-OCI HTML 404: $out"
    fi
    assert_contains "$out" "MANIFEST_UNKNOWN"

    # Registry 500 error must fail non-zero and never look like an absent tag.
    reset_state
    python3 - "$state_file" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    s = json.load(f)
s.setdefault("status_for", {})["edge"] = 500
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(s, f)
PY
    if out=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref "edge" --json 2>&1); then
        fail "inspect succeeded on HTTP 500 registry error: $out"
    fi
    assert_contains "$out" "500"

    # Registry 403 error must fail non-zero.
    python3 - "$state_file" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    s = json.load(f)
s.setdefault("status_for", {})["edge"] = 403
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(s, f)
PY
    if out=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref "edge" --json 2>&1); then
        fail "inspect succeeded on HTTP 403 auth error: $out"
    fi
    assert_contains "$out" "403"

    # Bad credentials on /token must also fail non-zero.
    reset_state
    if out=$(GITHUB_TOKEN="wrong-token" "$script" inspect --repo "tumbleweedlabs/outpost" --ref "edge" --json 2>&1); then
        fail "inspect succeeded with bad token: $out"
    fi
    assert_contains "$out" "failed to obtain GHCR pull token"
}

test_inspect_json_single_manifest_and_provenance_index() {
    reset_state
    local cfg_digest single_manifest single_dgst
    cfg_digest=$(seed_blob '{"os":"linux","architecture":"amd64"}')
    single_manifest=$(jq -nc --arg d "$cfg_digest" '{
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: $d, size: 36 },
        layers: [],
        annotations: {
            "org.opencontainers.image.revision": "abc1234000000000000000000000000000000000",
            "org.outpost.commit_count": "42"
        }
    }')
    single_dgst=$(seed_manifest "tumbleweedlabs/outpost" "edge-abc1234" "application/vnd.oci.image.manifest.v1+json" "$single_manifest")

    # Inspect single-platform manifest with and without --platforms.
    out=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref "edge-abc1234" --platforms linux/amd64 --json)
    jq -e --arg d "$single_dgst" '
        .exists == true
        and .digest == $d
        and .mediaType == "application/vnd.oci.image.manifest.v1+json"
        and .platforms == ["linux/amd64"]
        and .annotations["org.opencontainers.image.revision"] == "abc1234000000000000000000000000000000000"
        and .annotations["org.outpost.commit_count"] == "42"
    ' <<<"$out" >/dev/null || fail "unexpected single-manifest inspect JSON: $out"

    out=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref "edge-abc1234" --json)
    jq -e --arg d "$single_dgst" '.exists == true and .digest == $d and .platforms == ["linux/amd64"]' <<<"$out" >/dev/null ||
        fail "inspect without --platforms failed: $out"

    # Buildx provenance-wrapped index: index-level + descriptor-level + child manifest annotations;
    # attestation manifest annotations must be ignored.
    local child_manifest child_dgst prov_index idx_dgst
    child_manifest=$(jq -nc --arg d "$cfg_digest" '{
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: $d, size: 36 },
        layers: [],
        annotations: {
            "org.opencontainers.image.revision": "def5678000000000000000000000000000000000",
            "org.outpost.commit_count": "99",
            "org.outpost.shared": "from-manifest"
        }
    }')
    child_dgst=$(seed_manifest "tumbleweedlabs/outpost" "child-ref" "application/vnd.oci.image.manifest.v1+json" "$child_manifest")

    prov_index=$(jq -nc --arg child "$child_dgst" '{
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.index.v1+json",
        annotations: {
            "org.opencontainers.image.source": "https://github.com/tumbleweedlabs/outpost",
            "org.outpost.index_only": "yes",
            "org.outpost.shared": "from-index"
        },
        manifests: [
            {
                mediaType: "application/vnd.oci.image.manifest.v1+json",
                digest: $child,
                size: 123,
                platform: { os: "linux", architecture: "amd64" },
                annotations: {
                    "org.outpost.desc_only": "from-desc"
                }
            },
            {
                mediaType: "application/vnd.oci.image.manifest.v1+json",
                digest: "sha256:9999999999999999999999999999999999999999999999999999999999999999",
                size: 45,
                platform: { os: "unknown", architecture: "unknown" },
                annotations: {
                    "vnd.docker.reference.type": "attestation-manifest",
                    "org.opencontainers.image.revision": "WRONG-ATTESTATION"
                }
            }
        ]
    }')
    idx_dgst=$(seed_manifest "tumbleweedlabs/outpost" "edge" "application/vnd.oci.image.index.v1+json" "$prov_index")

    out=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref "edge" --platforms linux/amd64 --json)
    jq -e --arg d "$idx_dgst" '
        .exists == true
        and .digest == $d
        and .mediaType == "application/vnd.oci.image.index.v1+json"
        and .platforms == ["linux/amd64"]
        and .annotations["org.opencontainers.image.revision"] == "def5678000000000000000000000000000000000"
        and .annotations["org.outpost.commit_count"] == "99"
        and .annotations["org.opencontainers.image.source"] == "https://github.com/tumbleweedlabs/outpost"
        and .annotations["org.outpost.index_only"] == "yes"
        and .annotations["org.outpost.desc_only"] == "from-desc"
        and .annotations["org.outpost.shared"] == "from-index"
        and (.annotations | has("vnd.docker.reference.type") | not)
    ' <<<"$out" >/dev/null || fail "unexpected provenance-index inspect JSON: $out"

    # Corrupted child manifest digest must fail closed.
    local bad_index
    bad_index=$(jq -nc '{
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.index.v1+json",
        manifests: [{
            mediaType: "application/vnd.oci.image.manifest.v1+json",
            digest: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            platform: { os: "linux", architecture: "amd64" }
        }]
    }')
    seed_manifest "tumbleweedlabs/outpost" "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" \
        "application/vnd.oci.image.manifest.v1+json" '{"schemaVersion":2,"tampered":true}' \
        "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" >/dev/null
    seed_manifest "tumbleweedlabs/outpost" "edge-corrupt" "application/vnd.oci.image.index.v1+json" "$bad_index" >/dev/null
    if out=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref "edge-corrupt" --platforms linux/amd64 --json 2>&1); then
        fail "inspect accepted corrupted child manifest"
    fi
    assert_contains "$out" "does not match"

    # inspect with multi-arch --platforms rejects single-arch manifest.
    if out=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref "edge-abc1234" --platforms linux/amd64,linux/arm64 --json 2>&1); then
        fail "inspect --platforms multi-arch accepted single-arch manifest"
    fi
    assert_contains "$out" "not a multi-arch manifest index"
}

test_promote_immutability_idempotency_draft_rebuild_and_vps_mutability() {
    reset_state
    local multi_b dgst_a dgst_b puts_before puts_after
    multi_b='{"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json","manifests":[{"digest":"sha256:4444444444444444444444444444444444444444444444444444444444444444","platform":{"os":"linux","architecture":"amd64"}},{"digest":"sha256:5555555555555555555555555555555555555555555555555555555555555555","platform":{"os":"linux","architecture":"arm64"}}]}'
    dgst_a=$(seed_manifest "tumbleweedlabs/outpost" "cand-a" "application/vnd.oci.image.index.v1+json" "$MULTI_INDEX")
    dgst_b=$(seed_manifest "tumbleweedlabs/outpost" "cand-b" "application/vnd.oci.image.index.v1+json" "$multi_b")

    # Initial promote to exact semver succeeds.
    "$script" promote --repo "tumbleweedlabs/outpost" --source "$dgst_a" --target "v1.0.0" --platforms linux/amd64,linux/arm64 >/dev/null

    # Identical-digest retry on immutable semver tag is idempotent without --allow-draft-replace and issues no redundant PUT.
    puts_before=$(jq '.puts | length' "$state_file")
    out=$("$script" promote --repo "tumbleweedlabs/outpost" --source "$dgst_a" --target "v1.0.0" --platforms linux/amd64,linux/arm64)
    assert_contains "$out" "ghcr.io/tumbleweedlabs/outpost (v1.0.0) is $dgst_a"
    puts_after=$(jq '.puts | length' "$state_file")
    [[ $puts_after -eq $puts_before ]] || fail "identical-digest retry unexpectedly issued PUT ($puts_before -> $puts_after)"

    # Overwriting existing exact semver (published tag) with a different digest is refused by default.
    if out=$("$script" promote --repo "tumbleweedlabs/outpost" --source "$dgst_b" --target "v1.0.0" --platforms linux/amd64,linux/arm64 2>&1); then
        fail "promote unexpectedly overwrote immutable tag v1.0.0 with a different digest"
    fi
    assert_contains "$out" "refusing to overwrite immutable tag"

    # Prerelease exact semver tags are also immutable by default.
    "$script" promote --repo "tumbleweedlabs/outpost" --source "$dgst_a" --target "v1.0.0-rc.1" --platforms linux/amd64,linux/arm64 >/dev/null
    if out=$("$script" promote --repo "tumbleweedlabs/outpost" --source "$dgst_b" --target "v1.0.0-rc.1" --platforms linux/amd64,linux/arm64 2>&1); then
        fail "promote unexpectedly overwrote immutable tag v1.0.0-rc.1 with a different digest"
    fi
    assert_contains "$out" "refusing to overwrite immutable tag"

    # Explicit draft-rebuild opt-in replaces exact semver tag cleanly.
    out=$("$script" promote --repo "tumbleweedlabs/outpost" --source "$dgst_b" --target "v1.0.0" --platforms linux/amd64,linux/arm64 --allow-draft-replace)
    assert_contains "$out" "ghcr.io/tumbleweedlabs/outpost (v1.0.0) is $dgst_b"

    # Single-arch edge-<sha> tags are immutable and reject --allow-draft-replace.
    local cfg_digest edge_m1 edge_m2 edge_a edge_b
    cfg_digest=$(seed_blob '{"os":"linux","architecture":"amd64"}')
    edge_m1=$(jq -nc --arg d "$cfg_digest" '{schemaVersion:2,mediaType:"application/vnd.oci.image.manifest.v1+json",config:{digest:$d},layers:[],annotations:{"org.opencontainers.image.revision":"1111111"}}')
    edge_m2=$(jq -nc --arg d "$cfg_digest" '{schemaVersion:2,mediaType:"application/vnd.oci.image.manifest.v1+json",config:{digest:$d},layers:[],annotations:{"org.opencontainers.image.revision":"2222222"}}')
    edge_a=$(seed_manifest "tumbleweedlabs/outpost" "tmp-edge-a" "application/vnd.oci.image.manifest.v1+json" "$edge_m1")
    edge_b=$(seed_manifest "tumbleweedlabs/outpost" "tmp-edge-b" "application/vnd.oci.image.manifest.v1+json" "$edge_m2")

    "$script" promote --repo "tumbleweedlabs/outpost" --source "$edge_a" --target "edge-1111111" --platforms linux/amd64 >/dev/null
    # Identical-digest retry on edge-* is idempotent.
    "$script" promote --repo "tumbleweedlabs/outpost" --source "$edge_a" --target "edge-1111111" --platforms linux/amd64 >/dev/null
    # Different digest on edge-* is refused.
    if out=$("$script" promote --repo "tumbleweedlabs/outpost" --source "$edge_b" --target "edge-1111111" --platforms linux/amd64 2>&1); then
        fail "promote unexpectedly overwrote immutable edge-1111111 tag"
    fi
    assert_contains "$out" "refusing to overwrite immutable tag"
    # Even with --allow-draft-replace, edge-* must never be overwritten.
    if out=$("$script" promote --repo "tumbleweedlabs/outpost" --source "$edge_b" --target "edge-1111111" --platforms linux/amd64 --allow-draft-replace 2>&1); then
        fail "promote unexpectedly allowed --allow-draft-replace on edge-* tag"
    fi
    assert_contains "$out" "only valid for exact semver"

    # :vps and :edge remain mutable (never matched by semver immutability).
    "$script" promote --repo "tumbleweedlabs/outpost" --source "edge-1111111" --target "vps" --platforms linux/amd64 >/dev/null
    out=$("$script" promote --repo "tumbleweedlabs/outpost" --source "$edge_b" --target "vps" --platforms linux/amd64)
    assert_contains "$out" "ghcr.io/tumbleweedlabs/outpost (vps) is $edge_b"

    "$script" promote --repo "tumbleweedlabs/outpost" --source "$edge_a" --target "edge" --platforms linux/amd64 >/dev/null
    out=$("$script" promote --repo "tumbleweedlabs/outpost" --source "$edge_b" --target "edge" --platforms linux/amd64)
    assert_contains "$out" "ghcr.io/tumbleweedlabs/outpost (edge) is $edge_b"

    # A 500 error while probing target immutability must fail closed, never overwrite.
    python3 - "$state_file" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    s = json.load(f)
s.setdefault("status_for", {})["v1.0.0"] = 500
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(s, f)
PY
    if out=$("$script" promote --repo "tumbleweedlabs/outpost" --source "$dgst_a" --target "v1.0.0" --platforms linux/amd64,linux/arm64 2>&1); then
        fail "promote proceeded when target tag probe returned HTTP 500"
    fi
    assert_contains "$out" "500"
}

extract_workflow_job_block() {
    local wf=$1 job=$2
    awk -v job="$job" '
        $0 ~ "^  " job ":[[:space:]]*$" { in_job=1; print; next }
        in_job && /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { exit }
        in_job { print }
    ' "$wf"
}

extract_job_block() {
    extract_workflow_job_block "$@"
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

extract_release_step_script() {
    extract_workflow_step_script "$1" "release" "$2"
}

test_release_workflow_wires_draft_replace_strictly_after_draft_verification() {
    local wf="$root/.github/workflows/release.yml"
    [[ -f $wf ]] || fail "missing $wf"

    local check_script promote_script post_check_script
    check_script=$(extract_release_step_script "$wf" "Check that the release is still a draft")
    promote_script=$(extract_release_step_script "$wf" "Promote verified multi-arch manifest to release tag")
    post_check_script=$(extract_release_step_script "$wf" "Confirm release remained a draft after promote")
    [[ -n $check_script ]] || fail "could not extract draft verification step from $wf"
    [[ -n $promote_script ]] || fail "could not extract release promote step from $wf"
    [[ -n $post_check_script ]] || fail "could not extract post-promote draft confirmation step from $wf"

    # Verify exact step ordering inside the `release` job:
    # create/update draft -> authoritative draft check -> promote -> post-promote draft confirmation.
    local release_job draft_line check_line promote_line post_line
    release_job=$(awk '
        /^  release:[[:space:]]*$/ { in_job=1; print; next }
        in_job && /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { exit }
        in_job { print }
    ' "$wf")
    assert_contains "$release_job" "id: release_state"
    assert_contains "$release_job" "REPLACE_DRAFT: \${{ steps.release_state.outputs.replace_draft }}"

    draft_line=$(grep -n 'name: Create or update draft GitHub Release' <<<"$release_job" | cut -d: -f1)
    check_line=$(grep -n 'name: Check that the release is still a draft' <<<"$release_job" | cut -d: -f1)
    promote_line=$(grep -n 'name: Promote verified multi-arch manifest to release tag' <<<"$release_job" | cut -d: -f1)
    post_line=$(grep -n 'name: Confirm release remained a draft after promote' <<<"$release_job" | cut -d: -f1)
    ((draft_line > 0 && draft_line < check_line && check_line < promote_line && promote_line < post_line)) ||
        fail "unexpected release job step order (draft=$draft_line check=$check_line promote=$promote_line post=$post_line)"

    local fake_bin="$scratch/fake-gh-bin" gh_out="$scratch/gh-output"
    mkdir -p "$fake_bin"
    cat >"$fake_bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
case "${FAKE_GH_MODE:-}" in
published)
    echo "false"
    ;;
draft)
    echo "true"
    ;;
draft_with_warning)
    echo "warning: gh CLI update available" >&2
    echo "true"
    ;;
not_found)
    echo "release not found" >&2
    exit 1
    ;;
api_error)
    echo "HTTP 500: internal server error" >&2
    exit 1
    ;;
*)
    echo "unexpected FAKE_GH_MODE=${FAKE_GH_MODE:-}" >&2
    exit 2
    ;;
esac
EOF
    chmod +x "$fake_bin/gh"

    # 1. Published release is rejected by the authoritative check.
    : >"$gh_out"
    if out=$(PATH="$fake_bin:$PATH" FAKE_GH_MODE=published GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.0.0" GITHUB_OUTPUT="$gh_out" \
        bash -euo pipefail -c "$check_script" 2>&1); then
        fail "release.yml accepted an already-published release"
    fi
    assert_contains "$out" "already published"

    # 2. Missing release and non-404 API errors fail closed before promotion.
    : >"$gh_out"
    if out=$(PATH="$fake_bin:$PATH" FAKE_GH_MODE=not_found GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.0.0" GITHUB_OUTPUT="$gh_out" \
        bash -euo pipefail -c "$check_script" 2>&1); then
        fail "release.yml draft check accepted a missing release"
    fi
    assert_contains "$out" "release not found"

    : >"$gh_out"
    if out=$(PATH="$fake_bin:$PATH" FAKE_GH_MODE=api_error GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.0.0" GITHUB_OUTPUT="$gh_out" \
        bash -euo pipefail -c "$check_script" 2>&1); then
        fail "release.yml failed open on gh API error"
    fi
    assert_contains "$out" "500"

    # 3. Promote refuses overwriting existing v1.0.0 when REPLACE_DRAFT is not true.
    reset_state
    local multi_b dgst_a dgst_b replace_flag
    multi_b='{"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json","manifests":[{"digest":"sha256:6666666666666666666666666666666666666666666666666666666666666666","platform":{"os":"linux","architecture":"amd64"}},{"digest":"sha256:7777777777777777777777777777777777777777777777777777777777777777","platform":{"os":"linux","architecture":"arm64"}}]}'
    dgst_a=$(seed_manifest "tumbleweedlabs/outpost" "v1.0.0" "application/vnd.oci.image.index.v1+json" "$MULTI_INDEX")
    dgst_b=$(seed_manifest "tumbleweedlabs/outpost" "cand-b" "application/vnd.oci.image.index.v1+json" "$multi_b")

    if out=$(cd "$root" && GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.0.0" IMAGE_DIGEST="$dgst_b" REPLACE_DRAFT="false" \
        bash -euo pipefail -c "$promote_script" 2>&1); then
        fail "release.yml promote overwrote existing v1.0.0 without REPLACE_DRAFT=true"
    fi
    assert_contains "$out" "refusing to overwrite immutable tag"

    # 4. Verified draft release (even with stderr warnings from gh) emits replace_draft=true
    # and permits draft rebuild replacement.
    : >"$gh_out"
    PATH="$fake_bin:$PATH" FAKE_GH_MODE=draft_with_warning GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.0.0" GITHUB_OUTPUT="$gh_out" \
        bash -euo pipefail -c "$check_script"
    replace_flag=$(awk -F= '$1 == "replace_draft" { print $2 }' "$gh_out")
    [[ $replace_flag == true ]] || fail "expected replace_draft=true for draft release with stderr warning, got '$replace_flag'"

    out=$(cd "$root" && GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.0.0" IMAGE_DIGEST="$dgst_b" REPLACE_DRAFT="$replace_flag" \
        bash -euo pipefail -c "$promote_script")
    assert_contains "$out" "ghcr.io/tumbleweedlabs/outpost (v1.0.0) is $dgst_b"
    [[ $dgst_a != "$dgst_b" ]] || fail "test digests unexpectedly equal"

    # 5. Post-promote confirmation passes when still draft and fails loudly if published mid-run.
    PATH="$fake_bin:$PATH" FAKE_GH_MODE=draft GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.0.0" IMAGE_DIGEST="$dgst_b" \
        bash -euo pipefail -c "$post_check_script"
    if out=$(PATH="$fake_bin:$PATH" FAKE_GH_MODE=published GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.0.0" IMAGE_DIGEST="$dgst_b" \
        bash -euo pipefail -c "$post_check_script" 2>&1); then
        fail "post-promote check did not fail when release became published mid-run"
    fi
    assert_contains "$out" "published concurrently"
}

test_publish_release_workflow_verifies_published_api_and_classifies() {
    local wf="$root/.github/workflows/publish-release.yml"
    [[ -f $wf ]] || fail "missing $wf"

    local classify_job check_script classify_script
    classify_job=$(extract_workflow_job_block "$wf" "classify")
    [[ -n $classify_job ]] || fail "missing classify job in $wf"
    assert_contains "$classify_job" "contents: read"

    check_script=$(extract_workflow_step_script "$wf" "classify" "Check the tag")
    classify_script=$(extract_workflow_step_script "$wf" "classify" "Verify published release and classify")
    [[ -n $check_script ]] || fail "could not extract 'Check the tag' step from classify job in $wf"
    [[ -n $classify_script ]] || fail "could not extract 'Verify published release and classify' step from classify job in $wf"

    # Confirm the API step runs unconditionally for both release and workflow_dispatch
    # (no event-name skip around the Releases API query).
    if [[ $classify_job == *"event_name"* ]]; then
        fail "classify job must query GitHub Releases API uniformly on both automatic and manual runs"
    fi

    local fake_bin="$scratch/fake-gh-publish-api" gh_out="$scratch/publish-api-output" gh_log="$scratch/publish-api-gh.log"
    mkdir -p "$fake_bin"
    cat >"$fake_bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"$FAKE_GH_LOG"
case "${FAKE_GH_MODE:-}" in
published_whole)
    printf '{"tag_name":"%s","draft":false,"prerelease":false}\n' "$FAKE_API_TAG"
    ;;
published_whole_with_warning)
    echo "warning: gh CLI update available" >&2
    printf '{"tag_name":"%s","draft":false,"prerelease":false}\n' "$FAKE_API_TAG"
    ;;
published_prerelease)
    printf '{"tag_name":"%s","draft":false,"prerelease":true}\n' "$FAKE_API_TAG"
    ;;
draft)
    printf '{"tag_name":"%s","draft":true,"prerelease":false}\n' "$FAKE_API_TAG"
    ;;
not_found)
    echo "gh: Not Found (HTTP 404)" >&2
    exit 1
    ;;
api_error)
    echo "gh: Internal Server Error (HTTP 500)" >&2
    exit 1
    ;;
bad_draft_type)
    printf '{"tag_name":"%s","draft":"false","prerelease":false}\n' "$FAKE_API_TAG"
    ;;
bad_prerelease_type)
    printf '{"tag_name":"%s","draft":false,"prerelease":null}\n' "$FAKE_API_TAG"
    ;;
*)
    echo "unexpected FAKE_GH_MODE=${FAKE_GH_MODE:-}" >&2
    exit 2
    ;;
esac
EOF
    chmod +x "$fake_bin/gh"

    # 1. Invalid tags (including v0.0.0-dev.*) fail in Check the tag before any API call.
    : >"$gh_log"
    local bad
    for bad in "mobile-v1.0.0" "push-relay-v1.0.0" "v1.0" "v0.0.0-dev.abc1234" ""; do
        if out=$(PATH="$fake_bin:$PATH" FAKE_GH_LOG="$gh_log" FAKE_GH_MODE=published_whole FAKE_API_TAG="$bad" \
            GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="$bad" GITHUB_OUTPUT="$gh_out" \
            bash -euo pipefail -c "$check_script"$'\n'"$classify_script" 2>&1); then
            fail "classify job accepted invalid tag '$bad'"
        fi
        assert_contains "$out" "is not a release tag"
    done
    [[ ! -s $gh_log ]] || fail "gh API was called for invalid tag: $(cat "$gh_log")"

    # 2. Missing release (404), unpublished draft (draft:true), API 500, tag mismatch, and bad field types all fail closed.
    local mode
    for mode in not_found draft api_error bad_draft_type bad_prerelease_type; do
        : >"$gh_out"
        if out=$(PATH="$fake_bin:$PATH" FAKE_GH_LOG="$gh_log" FAKE_GH_MODE="$mode" FAKE_API_TAG="v1.2.3" \
            GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.2.3" GITHUB_OUTPUT="$gh_out" \
            bash -euo pipefail -c "$classify_script" 2>&1); then
            fail "classify step accepted mode=$mode"
        fi
    done

    : >"$gh_out"
    if out=$(PATH="$fake_bin:$PATH" FAKE_GH_LOG="$gh_log" FAKE_GH_MODE=published_whole FAKE_API_TAG="v1.2.4" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.2.3" GITHUB_OUTPUT="$gh_out" \
        bash -euo pipefail -c "$classify_script" 2>&1); then
        fail "classify step accepted mismatched tag_name"
    fi
    assert_contains "$out" "expected 'v1.2.3'"

    # 3. Published whole-number non-prerelease (even with gh stderr warnings) -> promote_aliases=true, is_prerelease=false.
    : >"$gh_out"
    : >"$gh_log"
    PATH="$fake_bin:$PATH" FAKE_GH_LOG="$gh_log" FAKE_GH_MODE=published_whole_with_warning FAKE_API_TAG="v1.2.3" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.2.3" GITHUB_OUTPUT="$gh_out" \
        bash -euo pipefail -c "$classify_script" >/dev/null
    assert_contains "$(cat "$gh_log")" "repos/tumbleweedlabs/outpost/releases/tags/v1.2.3"
    [[ $(awk -F= '$1 == "tag" { print $2 }' "$gh_out") == "v1.2.3" ]] || fail "unexpected tag output: $(cat "$gh_out")"
    [[ $(awk -F= '$1 == "promote_aliases" { print $2 }' "$gh_out") == "true" ]] || fail "expected promote_aliases=true for v1.2.3: $(cat "$gh_out")"
    [[ $(awk -F= '$1 == "is_prerelease" { print $2 }' "$gh_out") == "false" ]] || fail "expected is_prerelease=false for v1.2.3: $(cat "$gh_out")"

    # 4. Whole-number tag marked prerelease=true in GitHub API -> promote_aliases=false, is_prerelease=true.
    : >"$gh_out"
    PATH="$fake_bin:$PATH" FAKE_GH_LOG="$gh_log" FAKE_GH_MODE=published_prerelease FAKE_API_TAG="v1.2.3" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.2.3" GITHUB_OUTPUT="$gh_out" \
        bash -euo pipefail -c "$classify_script" >/dev/null
    [[ $(awk -F= '$1 == "promote_aliases" { print $2 }' "$gh_out") == "false" ]] || fail "expected promote_aliases=false when API prerelease=true: $(cat "$gh_out")"
    [[ $(awk -F= '$1 == "is_prerelease" { print $2 }' "$gh_out") == "true" ]] || fail "expected is_prerelease=true when API prerelease=true: $(cat "$gh_out")"

    # 5. Hyphenated pre-release tag -> promote_aliases=false regardless of API prerelease boolean.
    for mode in published_prerelease published_whole; do
        : >"$gh_out"
        PATH="$fake_bin:$PATH" FAKE_GH_LOG="$gh_log" FAKE_GH_MODE="$mode" FAKE_API_TAG="v1.2.3-rc.1" \
            GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.2.3-rc.1" GITHUB_OUTPUT="$gh_out" \
            bash -euo pipefail -c "$classify_script" >/dev/null
        [[ $(awk -F= '$1 == "promote_aliases" { print $2 }' "$gh_out") == "false" ]] || fail "expected promote_aliases=false for v1.2.3-rc.1 (mode=$mode): $(cat "$gh_out")"
        [[ $(awk -F= '$1 == "is_prerelease" { print $2 }' "$gh_out") == "true" ]] || fail "expected is_prerelease=true for v1.2.3-rc.1 (mode=$mode): $(cat "$gh_out")"
    done
}

test_publish_release_workflow_promotes_stable_and_release_serialized_with_retry() {
    local wf="$root/.github/workflows/publish-release.yml"
    local release_wf="$root/.github/workflows/release.yml"
    [[ -f $wf ]] || fail "missing $wf"
    [[ -f $release_wf ]] || fail "missing $release_wf"

    # Confirm release.yml attaches org.opencontainers.image.version on the OCI index
    # so publish-release.yml can enforce monotonic :stable/:release upgrades.
    assert_contains "$(cat "$release_wf")" "index:org.opencontainers.image.version="

    local promote_job promote_script group_line promote_out="$scratch/promote-output"
    promote_job=$(extract_workflow_job_block "$wf" "promote-aliases")
    [[ -n $promote_job ]] || fail "missing promote-aliases job in $wf"
    assert_contains "$promote_job" "needs: classify"
    assert_contains "$promote_job" "if: needs.classify.outputs.promote_aliases == 'true'"
    assert_contains "$promote_job" "packages: write"
    assert_contains "$promote_job" "cancel-in-progress: false"
    assert_contains "$promote_job" "queue: max"
    assert_contains "$promote_job" "digest: \${{ steps.promote.outputs.digest }}"

    group_line=$(grep -E '^[[:space:]]+group:' <<<"$promote_job" || true)
    [[ -n $group_line ]] || fail "promote-aliases job is missing a concurrency group"
    assert_contains "$group_line" "publish-release-aliases"
    if [[ $group_line == *"\${{"* ]]; then
        fail "promote-aliases concurrency group must be one shared queue, never per-tag: $group_line"
    fi

    promote_script=$(extract_workflow_step_script "$wf" "promote-aliases" "Promote verified multi-arch manifest to :stable and :release")
    [[ -n $promote_script ]] || fail "could not extract promote step from promote-aliases job in $wf"

    # 1. Whole-number guard rejects pre-release tags defensively even if invoked directly.
    : >"$promote_out"
    if out=$(cd "$root" && GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.2.3-rc.1" \
        GITHUB_OUTPUT="$promote_out" ALLOW_DOWNGRADE=false PROMOTE_RETRY_DELAY_SECONDS=0 \
        bash -euo pipefail -c "$promote_script" 2>&1); then
        fail "promote-aliases step accepted pre-release tag v1.2.3-rc.1"
    fi
    assert_contains "$out" "non-whole-number"

    # 2. Whole-number multi-arch release promotes both :stable and :release to the exact same digest
    # and emits the verified digest output.
    reset_state
    local dgst_123 stable_d release_d
    dgst_123=$(seed_multi_arch_with_children "tumbleweedlabs/outpost" "v1.2.3" "v123" "1.2.3")
    : >"$promote_out"
    out=$(cd "$root" && GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.2.3" \
        GITHUB_OUTPUT="$promote_out" ALLOW_DOWNGRADE=false PROMOTE_RETRY_DELAY_SECONDS=0 \
        bash -euo pipefail -c "$promote_script")
    assert_contains "$out" "$dgst_123"
    [[ $(awk -F= '$1 == "digest" { print $2 }' "$promote_out") == "$dgst_123" ]] ||
        fail "promote-aliases did not emit digest=$dgst_123: $(cat "$promote_out")"
    stable_d=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref stable --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    release_d=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref release --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    [[ $stable_d == "$dgst_123" && $release_d == "$dgst_123" ]] ||
        fail "expected stable ($stable_d) and release ($release_d) to match $dgst_123"

    # 3. Single-arch and missing tags fail without moving :stable or :release.
    local cfg_single single_m
    cfg_single=$(seed_blob '{"architecture":"amd64","os":"linux","label":"single"}')
    single_m=$(jq -nc --arg d "$cfg_single" '{
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: $d, size: 32 },
        layers: []
    }')
    seed_manifest "tumbleweedlabs/outpost" "v1.2.4" "application/vnd.oci.image.manifest.v1+json" "$single_m" >/dev/null
    if out=$(cd "$root" && GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.2.4" \
        GITHUB_OUTPUT="$promote_out" ALLOW_DOWNGRADE=false PROMOTE_RETRY_DELAY_SECONDS=0 \
        bash -euo pipefail -c "$promote_script" 2>&1); then
        fail "promote-aliases accepted single-arch tag v1.2.4"
    fi
    assert_contains "$out" "not a multi-arch manifest index"

    if out=$(cd "$root" && GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.2.5" \
        GITHUB_OUTPUT="$promote_out" ALLOW_DOWNGRADE=false PROMOTE_RETRY_DELAY_SECONDS=0 \
        bash -euo pipefail -c "$promote_script" 2>&1); then
        fail "promote-aliases accepted missing tag v1.2.5"
    fi

    stable_d=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref stable --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    release_d=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref release --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    [[ $stable_d == "$dgst_123" && $release_d == "$dgst_123" ]] ||
        fail "failed promotions unexpectedly modified stable ($stable_d) or release ($release_d)"

    # 4. Transient partial second-write failure on :release retries safely and converges both aliases.
    local dgst_130
    dgst_130=$(seed_multi_arch_with_children "tumbleweedlabs/outpost" "v1.3.0" "v130" "1.3.0")
    python3 - "$state_file" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    s = json.load(f)
s["fail_put_counts"] = {"release": 1}
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(s, f)
PY
    : >"$promote_out"
    out=$(cd "$root" && GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.3.0" \
        GITHUB_OUTPUT="$promote_out" ALLOW_DOWNGRADE=false \
        PROMOTE_MAX_ATTEMPTS=3 PROMOTE_RETRY_DELAY_SECONDS=0 \
        bash -euo pipefail -c "$promote_script" 2>&1)
    assert_contains "$out" "Retrying GHCR promotion of :release"
    stable_d=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref stable --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    release_d=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref release --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    [[ $stable_d == "$dgst_130" && $release_d == "$dgst_130" ]] ||
        fail "transient retry did not converge stable ($stable_d) and release ($release_d) to $dgst_130"

    # 5. Monotonic semver guard: when v1.3.0 is live on :stable, v1.2.9 is refused
    # unless ALLOW_DOWNGRADE=true; identical-version re-runs (v1.3.0 == v1.3.0)
    # and numeric upgrades (v1.10.0 > v1.9.9) are allowed.
    local dgst_129 dgst_199 dgst_1100
    dgst_129=$(seed_multi_arch_with_children "tumbleweedlabs/outpost" "v1.2.9" "v129" "1.2.9")
    if out=$(cd "$root" && GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.2.9" \
        GITHUB_OUTPUT="$promote_out" ALLOW_DOWNGRADE=false PROMOTE_RETRY_DELAY_SECONDS=0 \
        bash -euo pipefail -c "$promote_script" 2>&1); then
        fail "promote-aliases allowed downgrading :stable from v1.3.0 to v1.2.9 without allow_downgrade=true"
    fi
    assert_contains "$out" "Refusing to downgrade :stable/:release from v1.3.0 to v1.2.9"
    stable_d=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref stable --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    release_d=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref release --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    [[ $stable_d == "$dgst_130" && $release_d == "$dgst_130" ]] ||
        fail "rejected downgrade unexpectedly moved stable ($stable_d) or release ($release_d)"

    # Identical-version re-run is always allowed.
    : >"$promote_out"
    cd "$root" && GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.3.0" \
        GITHUB_OUTPUT="$promote_out" ALLOW_DOWNGRADE=false PROMOTE_RETRY_DELAY_SECONDS=0 \
        bash -euo pipefail -c "$promote_script" >/dev/null

    # Explicit ALLOW_DOWNGRADE=true allows moving backwards to v1.2.9.
    : >"$promote_out"
    out=$(cd "$root" && GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.2.9" \
        GITHUB_OUTPUT="$promote_out" ALLOW_DOWNGRADE=true PROMOTE_RETRY_DELAY_SECONDS=0 \
        bash -euo pipefail -c "$promote_script" 2>&1)
    assert_contains "$out" "Allowing explicit downgrade"
    stable_d=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref stable --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    release_d=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref release --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    [[ $stable_d == "$dgst_129" && $release_d == "$dgst_129" ]] ||
        fail "explicit downgrade did not move stable ($stable_d) and release ($release_d) to $dgst_129"

    # Numeric semver comparison: v1.9.9 -> v1.10.0 is an upgrade, not a downgrade.
    dgst_199=$(seed_multi_arch_with_children "tumbleweedlabs/outpost" "v1.9.9" "v199" "1.9.9")
    dgst_1100=$(seed_multi_arch_with_children "tumbleweedlabs/outpost" "v1.10.0" "v1100" "1.10.0")
    cd "$root" && GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.9.9" \
        GITHUB_OUTPUT="$promote_out" ALLOW_DOWNGRADE=false PROMOTE_RETRY_DELAY_SECONDS=0 \
        bash -euo pipefail -c "$promote_script" >/dev/null
    cd "$root" && GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.10.0" \
        GITHUB_OUTPUT="$promote_out" ALLOW_DOWNGRADE=false PROMOTE_RETRY_DELAY_SECONDS=0 \
        bash -euo pipefail -c "$promote_script" >/dev/null
    stable_d=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref stable --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    [[ $stable_d == "$dgst_1100" && $dgst_199 != "$dgst_1100" ]] ||
        fail "v1.10.0 upgrade over v1.9.9 failed (stable=$stable_d)"

    # 6. Persistent partial second-write failure on :release fails closed, and a subsequent re-run
    # (same version v1.11.0 == v1.11.0 on :stable) idempotently skips re-PUTting :stable and converges :release cleanly.
    local dgst_1110 stable_puts_before stable_puts_after
    dgst_1110=$(seed_multi_arch_with_children "tumbleweedlabs/outpost" "v1.11.0" "v1110" "1.11.0")
    python3 - "$state_file" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    s = json.load(f)
s["fail_put_counts"] = {"release": 10}
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(s, f)
PY
    if out=$(cd "$root" && GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.11.0" \
        GITHUB_OUTPUT="$promote_out" ALLOW_DOWNGRADE=false \
        PROMOTE_MAX_ATTEMPTS=2 PROMOTE_RETRY_DELAY_SECONDS=0 \
        bash -euo pipefail -c "$promote_script" 2>&1); then
        fail "promote-aliases succeeded despite persistent :release PUT failure"
    fi
    assert_contains "$out" "Failed to promote :release"
    assert_contains "$out" ":stable already points at $dgst_1110"

    stable_puts_before=$(jq '[.puts[] | select(.ref == "stable")] | length' "$state_file")
    python3 - "$state_file" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    s = json.load(f)
s["fail_put_counts"] = {}
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(s, f)
PY
    : >"$promote_out"
    cd "$root" && GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.11.0" \
        GITHUB_OUTPUT="$promote_out" ALLOW_DOWNGRADE=false \
        PROMOTE_MAX_ATTEMPTS=2 PROMOTE_RETRY_DELAY_SECONDS=0 \
        bash -euo pipefail -c "$promote_script" >/dev/null
    stable_puts_after=$(jq '[.puts[] | select(.ref == "stable")] | length' "$state_file")
    [[ $stable_puts_after == "$stable_puts_before" ]] ||
        fail "re-run after partial failure redundantly PUT :stable ($stable_puts_before -> $stable_puts_after)"
    stable_d=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref stable --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    release_d=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref release --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    [[ $stable_d == "$dgst_1110" && $release_d == "$dgst_1110" ]] ||
        fail "re-run did not converge stable ($stable_d) and release ($release_d) to $dgst_1110"
}

test_publish_release_workflow_verifies_prerelease_without_moving_aliases_and_dispatches() {
    local wf="$root/.github/workflows/publish-release.yml"
    [[ -f $wf ]] || fail "missing $wf"

    local verify_job dispatch_job verify_script dispatch_script verify_out="$scratch/verify-output"
    verify_job=$(extract_workflow_job_block "$wf" "verify-prerelease")
    [[ -n $verify_job ]] || fail "missing verify-prerelease job in $wf"
    assert_contains "$verify_job" "needs: classify"
    assert_contains "$verify_job" "if: needs.classify.outputs.promote_aliases == 'false'"
    assert_contains "$verify_job" "packages: read"
    assert_contains "$verify_job" "digest: \${{ steps.verify.outputs.digest }}"
    if [[ $verify_job == *"packages: write"* ]]; then
        fail "verify-prerelease job must not request packages: write"
    fi
    if [[ $verify_job == *"publish-release-aliases"* ]]; then
        fail "verify-prerelease job must not contend on the shared publish-release-aliases queue"
    fi

    dispatch_job=$(extract_workflow_job_block "$wf" "dispatch")
    [[ -n $dispatch_job ]] || fail "missing dispatch job in $wf"
    assert_contains "$dispatch_job" "needs: [classify, promote-aliases, verify-prerelease]"
    assert_contains "$dispatch_job" "!cancelled()"
    assert_contains "$dispatch_job" "needs.classify.result == 'success'"
    assert_contains "$dispatch_job" "needs.promote-aliases.result == 'success'"
    assert_contains "$dispatch_job" "needs.verify-prerelease.result == 'success'"
    assert_contains "$dispatch_job" "TAG: \${{ needs.classify.outputs.tag }}"
    assert_contains "$dispatch_job" "DIGEST: \${{ needs.promote-aliases.outputs.digest || needs.verify-prerelease.outputs.digest }}"
    assert_contains "$dispatch_job" "IS_PRERELEASE: \${{ needs.classify.outputs.is_prerelease }}"
    assert_contains "$dispatch_job" "permissions: {}"

    verify_script=$(extract_workflow_step_script "$wf" "verify-prerelease" "Verify pre-release multi-arch manifest in GHCR")
    dispatch_script=$(extract_workflow_step_script "$wf" "dispatch" "Dispatch outpost-release to tumbleweedlabs/outpost-ops")
    [[ -n $verify_script ]] || fail "could not extract verify step from verify-prerelease job in $wf"
    [[ -n $dispatch_script ]] || fail "could not extract dispatch step from dispatch job in $wf"

    # 1. Seed existing :stable and :release at v1.2.3, then verify v1.3.0-rc.1.
    # :stable and :release must remain untouched and zero PUTs must occur.
    reset_state
    local dgst_123 dgst_rc puts_before puts_after stable_d release_d
    dgst_123=$(seed_multi_arch_with_children "tumbleweedlabs/outpost" "v1.2.3" "v123" "1.2.3")
    "$script" promote --repo "tumbleweedlabs/outpost" --source "$dgst_123" --target stable --platforms linux/amd64,linux/arm64 >/dev/null
    "$script" promote --repo "tumbleweedlabs/outpost" --source "$dgst_123" --target release --platforms linux/amd64,linux/arm64 >/dev/null
    dgst_rc=$(seed_multi_arch_with_children "tumbleweedlabs/outpost" "v1.3.0-rc.1" "v130rc1" "1.3.0-rc.1")

    puts_before=$(jq '.puts | length' "$state_file")
    : >"$verify_out"
    out=$(cd "$root" && GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.3.0-rc.1" \
        GITHUB_OUTPUT="$verify_out" bash -euo pipefail -c "$verify_script")
    assert_contains "$out" "v1.3.0-rc.1"
    assert_contains "$out" "$dgst_rc"
    [[ $(awk -F= '$1 == "digest" { print $2 }' "$verify_out") == "$dgst_rc" ]] ||
        fail "verify-prerelease did not emit digest=$dgst_rc: $(cat "$verify_out")"
    puts_after=$(jq '.puts | length' "$state_file")
    [[ $puts_after == "$puts_before" ]] || fail "verify-prerelease unexpectedly wrote manifests ($puts_before -> $puts_after)"

    stable_d=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref stable --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    release_d=$("$script" inspect --repo "tumbleweedlabs/outpost" --ref release --platforms linux/amd64,linux/arm64 --json | jq -r '.digest')
    [[ $stable_d == "$dgst_123" && $release_d == "$dgst_123" ]] ||
        fail "pre-release verification unexpectedly moved stable ($stable_d) or release ($release_d)"

    # 2. Missing or single-arch pre-release fails verification.
    if out=$(cd "$root" && GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.3.0-rc.9" \
        GITHUB_OUTPUT="$verify_out" bash -euo pipefail -c "$verify_script" 2>&1); then
        fail "verify-prerelease accepted missing tag v1.3.0-rc.9"
    fi
    seed_manifest "tumbleweedlabs/outpost" "v1.3.0-rc.2" "application/vnd.oci.image.manifest.v1+json" "$SINGLE_MANIFEST" >/dev/null
    if out=$(cd "$root" && GITHUB_REPOSITORY="tumbleweedlabs/outpost" TAG="v1.3.0-rc.2" \
        GITHUB_OUTPUT="$verify_out" bash -euo pipefail -c "$verify_script" 2>&1); then
        fail "verify-prerelease accepted single-arch tag v1.3.0-rc.2"
    fi
    assert_contains "$out" "not a multi-arch manifest index"

    # 3. Dispatch skips cleanly when OPS_DISPATCH_TOKEN is unset, fails closed on
    # missing/invalid digest, and emits outpost-release with tag, digest, and
    # boolean is_prerelease for both whole-number and pre-release tags.
    local fake_bin="$scratch/fake-gh-dispatch" dispatch_log="$scratch/dispatch.log"
    mkdir -p "$fake_bin"
    cat >"$fake_bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
body=$(cat)
printf 'TOKEN=%s ARGS=%s BODY=%s\n' "${GH_TOKEN:-}" "$*" "$body" >>"$DISPATCH_LOG"
EOF
    chmod +x "$fake_bin/gh"

    : >"$dispatch_log"
    out=$(PATH="$fake_bin:$PATH" DISPATCH_LOG="$dispatch_log" OPS_DISPATCH_TOKEN="" \
        TAG="v1.3.0-rc.1" DIGEST="$dgst_rc" IS_PRERELEASE="true" \
        bash -euo pipefail -c "$dispatch_script")
    assert_contains "$out" "skipping private ops dispatch"
    [[ ! -s $dispatch_log ]] || fail "dispatch called gh when OPS_DISPATCH_TOKEN was empty"

    if out=$(PATH="$fake_bin:$PATH" DISPATCH_LOG="$dispatch_log" OPS_DISPATCH_TOKEN="ops-secret" \
        TAG="v1.2.3" DIGEST="" IS_PRERELEASE="false" \
        bash -euo pipefail -c "$dispatch_script" 2>&1); then
        fail "dispatch succeeded with empty DIGEST"
    fi
    assert_contains "$out" "without a verified digest"

    : >"$dispatch_log"
    out=$(PATH="$fake_bin:$PATH" DISPATCH_LOG="$dispatch_log" OPS_DISPATCH_TOKEN="ops-secret" \
        TAG="v1.2.3" DIGEST="$dgst_123" IS_PRERELEASE="false" \
        bash -euo pipefail -c "$dispatch_script")
    assert_contains "$out" "Dispatched outpost-release for v1.2.3"
    assert_contains "$(cat "$dispatch_log")" "TOKEN=ops-secret"
    assert_contains "$(cat "$dispatch_log")" "repos/tumbleweedlabs/outpost-ops/dispatches"
    assert_contains "$(cat "$dispatch_log")" "\"event_type\":\"outpost-release\""
    assert_contains "$(cat "$dispatch_log")" "\"tag\":\"v1.2.3\""
    assert_contains "$(cat "$dispatch_log")" "\"digest\":\"$dgst_123\""
    assert_contains "$(cat "$dispatch_log")" "\"is_prerelease\":false"

    : >"$dispatch_log"
    out=$(PATH="$fake_bin:$PATH" DISPATCH_LOG="$dispatch_log" OPS_DISPATCH_TOKEN="ops-secret" \
        TAG="v1.3.0-rc.1" DIGEST="$dgst_rc" IS_PRERELEASE="true" \
        bash -euo pipefail -c "$dispatch_script")
    assert_contains "$out" "Dispatched outpost-release for v1.3.0-rc.1"
    assert_contains "$(cat "$dispatch_log")" "\"tag\":\"v1.3.0-rc.1\""
    assert_contains "$(cat "$dispatch_log")" "\"digest\":\"$dgst_rc\""
    assert_contains "$(cat "$dispatch_log")" "\"is_prerelease\":true"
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
        VERSION="1.0.0" \
        REVISION="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" \
        bash -euo pipefail "$merge_script" >/dev/null
    assert_contains "$(cat "$gh_out")" "digest=$index_digest"
    assert_contains "$(cat "$docker_log")" "buildx imagetools create"
    assert_contains "$(cat "$docker_log")" "--tag ghcr.io/tumbleweedlabs/outpost:candidate-v1.0.0"
    assert_contains "$(cat "$docker_log")" "--annotation index:org.opencontainers.image.version=1.0.0"
    assert_contains "$(cat "$docker_log")" "--annotation index:org.opencontainers.image.revision=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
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
        VERSION="1.0.0" \
        REVISION="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" \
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
        VERSION="1.0.0" \
        REVISION="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" \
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
        VERSION="1.0.0" \
        REVISION="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" \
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
        VERSION="1.0.0" \
        REVISION="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" \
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
run test_single_arch_oci_and_docker_verify_and_promote_with_redirects
run test_single_arch_config_blob_mismatch_and_corruption_rejected
run test_inspect_json_absent_tag_vs_auth_and_registry_errors
run test_inspect_json_single_manifest_and_provenance_index
run test_promote_immutability_idempotency_draft_rebuild_and_vps_mutability
run test_release_workflow_wires_draft_replace_strictly_after_draft_verification
run test_publish_release_workflow_verifies_published_api_and_classifies
run test_publish_release_workflow_promotes_stable_and_release_serialized_with_retry
run test_publish_release_workflow_verifies_prerelease_without_moving_aliases_and_dispatches
run test_release_workflow_splits_native_multi_arch_docker_builds_and_merges_into_image
run test_release_image_merge_script_extracts_digest_and_rejects_bad_inputs

if ((failures > 0)); then
    printf '%d ghcr-manifest test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "ghcr-manifest tests passed"
