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

lint
run test_verify_and_promote_by_digest_and_tag
run test_rejects_single_arch_manifest_and_missing_platform
run test_detects_missing_tag_after_put
run test_rejects_digest_mismatch_and_non_https_remote
run test_fails_when_second_head_drops_or_token_fails

if ((failures > 0)); then
    printf '%d ghcr-manifest test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "ghcr-manifest tests passed"
