#!/usr/bin/env bash
# Lints scripts/plan-vps-edge and exercises its VPS :edge ancestry planner,
# cumulative changed-path filter, OCI annotation round-trip against a local
# mock OCI registry, race/retry/duplicate state transitions, and ci.yml
# workflow contracts.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/plan-vps-edge"
ghcr_script="$root/scripts/ghcr-manifest"
ci_plan_script="$root/scripts/ci-plan"

failures=0
fail() {
    echo "FAIL: $*" >&2
    failures=$((failures + 1))
}

assert_eq() {
    local got=$1 want=$2 msg=${3:-}
    if [[ $got != "$want" ]]; then
        fail "${msg:+$msg: }got '$got', want '$want'"
    fi
}

assert_contains() {
    local haystack=$1 needle=$2 msg=${3:-}
    if [[ $haystack != *"$needle"* ]]; then
        fail "${msg:+$msg: }expected output to contain '$needle', got:\n$haystack"
    fi
}

assert_not_contains() {
    local haystack=$1 needle=$2 msg=${3:-}
    if [[ $haystack == *"$needle"* ]]; then
        fail "${msg:+$msg: }did not expect output to contain '$needle', got:\n$haystack"
    fi
}

run() {
    local name=$1 before=$failures
    "$name"
    if ((failures == before)); then
        echo "PASS: $name"
    fi
}

scratch=$(mktemp -d "${TMPDIR:-/tmp}/plan-vps-edge-test.XXXXXX")
registry_pid=""
registry_port=""
stop_mock_registry() {
    if [[ -n $registry_pid ]]; then
        kill "$registry_pid" 2>/dev/null || true
        wait "$registry_pid" 2>/dev/null || true
        registry_pid=""
        registry_port=""
    fi
    exec 3<&- 2>/dev/null || true
}
cleanup() {
    stop_mock_registry
    rm -rf -- "$scratch"
}
trap cleanup EXIT

init_repo() {
    local dir=$1
    mkdir -p "$dir"
    git -C "$dir" init -q -b main
    git -C "$dir" config user.name "Test"
    git -C "$dir" config user.email "test@example.com"
    mkdir -p "$dir/web"
    cat >"$dir/web/package.json" <<'JSON'
{
  "name": "outpost-web",
  "dependencies": {
    "@outpost/api-client": "file:../packages/api-client",
    "@outpost/mail-composer-core": "file:../packages/mail-composer-core",
    "@outpost/notes-editor-core": "file:../packages/notes-editor-core",
    "@outpost/swipe-math": "file:../packages/swipe-math",
    "@outpost/tasks-quick-add": "file:../packages/tasks-quick-add"
  }
}
JSON
    git -C "$dir" add web/package.json
    git -C "$dir" commit -q -m "initial"
}

commit_file() {
    local dir=$1 path=$2 content=$3 msg=$4
    mkdir -p "$dir/$(dirname -- "$path")"
    printf '%s\n' "$content" >"$dir/$path"
    git -C "$dir" add "$path"
    git -C "$dir" commit -q -m "$msg"
    git -C "$dir" rev-parse HEAD
}

lint() {
    if command -v shellcheck >/dev/null 2>&1; then
        shellcheck "$script" "${BASH_SOURCE[0]}"
    elif [[ -n ${CI:-} ]]; then
        echo "shellcheck is required in CI" >&2
        exit 1
    fi
}

test_absent_tag_bootstrap_and_malformed_inspect() {
    local repo="$scratch/repo-bootstrap"
    init_repo "$repo"
    local sha short_sha count
    sha=$(commit_file "$repo" "cmd/outpost/main.go" "package main" "add server")
    short_sha=${sha:0:7}
    count=$(git -C "$repo" rev-list --count "$sha")

    local absent_json="$scratch/absent.json"
    cat >"$absent_json" <<'JSON'
{"exists":false,"repo":"tumbleweedlabs/outpost","ref":"edge","digest":null,"mediaType":null,"platforms":[],"annotations":{}}
JSON

    local out gh_out="$scratch/bootstrap.gh.out" summary="$scratch/bootstrap.summary.md"
    : >"$gh_out"
    : >"$summary"
    out=$("$script" \
        --repo "$repo" \
        --candidate-sha "$sha" \
        --edge-inspect-json "$absent_json" \
        --github-output "$gh_out" \
        --summary-file "$summary" \
        --json)

    assert_eq "$(jq -r '.action' <<<"$out")" "deliver" "bootstrap action"
    assert_eq "$(jq -r '.reason_code' <<<"$out")" "bootstrap" "bootstrap reason_code"
    assert_eq "$(jq -r '.should_build' <<<"$out")" "true" "bootstrap should_build"
    assert_eq "$(jq -r '.should_promote' <<<"$out")" "true" "bootstrap should_promote"
    assert_eq "$(jq -r '.should_dispatch' <<<"$out")" "true" "bootstrap should_dispatch"
    assert_eq "$(jq -r '.candidate_sha' <<<"$out")" "$sha" "bootstrap candidate_sha"
    assert_eq "$(jq -r '.short_sha' <<<"$out")" "$short_sha" "bootstrap short_sha"
    assert_eq "$(jq -r '.tag' <<<"$out")" "edge-$short_sha" "bootstrap tag"
    assert_eq "$(jq -r '.version' <<<"$out")" "0.0.0-dev.$short_sha" "bootstrap version"
    assert_eq "$(jq -r '.commit_count' <<<"$out")" "$count" "bootstrap commit_count"
    assert_eq "$(jq -r '.current_edge_exists' <<<"$out")" "false" "bootstrap current_edge_exists"

    assert_contains "$(cat "$gh_out")" "action=deliver" "gh output action"
    assert_contains "$(cat "$gh_out")" "tag=edge-$short_sha" "gh output tag"
    assert_contains "$(cat "$gh_out")" "version=0.0.0-dev.$short_sha" "gh output version"
    assert_contains "$(cat "$gh_out")" "commit_count=$count" "gh output commit_count"
    assert_contains "$(cat "$summary")" "edge-$short_sha" "summary mentions tag"

    # Malformed inspect JSON must fail closed (non-zero exit), never bootstrap.
    local bad_json="$scratch/bad.json"
    printf '{not-json\n' >"$bad_json"
    if "$script" --repo "$repo" --candidate-sha "$sha" --edge-inspect-json "$bad_json" --json >/dev/null 2>&1; then
        fail "malformed inspect JSON unexpectedly succeeded"
    fi

    # Missing boolean exists field must fail.
    printf '{"digest":null,"annotations":{}}\n' >"$bad_json"
    if "$script" --repo "$repo" --candidate-sha "$sha" --edge-inspect-json "$bad_json" --json >/dev/null 2>&1; then
        fail "inspect JSON missing exists field unexpectedly succeeded"
    fi
}

write_inspect_json() {
    local out_file=$1 sha=$2 digest=$3 commit_count=${4:-}
    jq -nc \
        --arg sha "$sha" \
        --arg digest "$digest" \
        --arg cc "$commit_count" \
        '{
            exists: true,
            repo: "tumbleweedlabs/outpost",
            ref: "edge",
            digest: $digest,
            mediaType: "application/vnd.oci.image.manifest.v1+json",
            platforms: ["linux/amd64"],
            annotations: (
                (if $sha != "" then {"org.opencontainers.image.revision": $sha} else {} end)
                + (if $cc != "" then {"org.outpost.commit_count": $cc} else {} end)
            )
        }' >"$out_file"
}

test_cumulative_path_classification_and_fail_closed_errors() {
    local repo="$scratch/repo-paths"
    init_repo "$repo"
    local base_sha
    base_sha=$(commit_file "$repo" "cmd/outpost/main.go" "package main" "base server")
    local base_digest="sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    local inspect_file="$scratch/paths-inspect.json"

    # Relevant paths must trigger deliver.
    local rel_paths=(
        "go.mod"
        "go.sum"
        "cmd/outpost/serve.go"
        "internal/mail/service.go"
        "web/src/App.tsx"
        "web/public/favicon.svg"
        "web/embed.go"
        "web/vite.config.ts"
        "web/package.json"
        "packages/api-client/src/index.ts"
        "packages/mail-composer-core/src/compose.ts"
        "packages/notes-editor-core/src/editor.ts"
        "packages/swipe-math/src/math.ts"
        "packages/tasks-quick-add/src/parse.ts"
        "Dockerfile"
        ".dockerignore"
        ".node-version"
        "LICENSE"
        "NOTICE"
        "notices/go.txt"
        "deploy/docker-compose.yml"
    )
    local p prev cur out
    prev=$base_sha
    for p in "${rel_paths[@]}"; do
        if [[ $p == "web/package.json" ]]; then
            # Keep web/package.json valid JSON and add a dynamic shared web package.
            cat >"$repo/web/package.json" <<'JSON'
{
  "name": "outpost-web",
  "dependencies": {
    "@outpost/api-client": "file:../packages/api-client",
    "@outpost/mail-composer-core": "file:../packages/mail-composer-core",
    "@outpost/notes-editor-core": "file:../packages/notes-editor-core",
    "@outpost/swipe-math": "file:../packages/swipe-math",
    "@outpost/tasks-quick-add": "file:../packages/tasks-quick-add",
    "@outpost/dynamic-web-pkg": "file:../packages/dynamic-web-pkg"
  },
  "devDependencies": {
    "@outpost/dynamic-web-dev-pkg": "file:../packages/dynamic-web-dev-pkg"
  }
}
JSON
            git -C "$repo" add web/package.json
            git -C "$repo" commit -q -m "touch $p"
            cur=$(git -C "$repo" rev-parse HEAD)
        else
            cur=$(commit_file "$repo" "$p" "change $p" "touch $p")
        fi
        write_inspect_json "$inspect_file" "$prev" "$base_digest" "$(git -C "$repo" rev-list --count "$prev")"
        out=$("$script" --repo "$repo" --candidate-sha "$cur" --edge-inspect-json "$inspect_file" --json)
        assert_eq "$(jq -r '.action' <<<"$out")" "deliver" "relevant path '$p' action"
        assert_eq "$(jq -r '.reason_code' <<<"$out")" "relevant_changes" "relevant path '$p' reason_code"
        assert_eq "$(jq -r '.should_promote' <<<"$out")" "true" "relevant path '$p' should_promote"
        assert_eq "$(jq -r '.should_dispatch' <<<"$out")" "true" "relevant path '$p' should_dispatch"
        assert_contains "$(jq -r '.matched_paths | join(",")' <<<"$out")" "$p" "relevant path '$p' listed"
        prev=$cur
    done

    # Dynamically declared shared web packages (dependencies and devDependencies) trigger deliver too.
    cur=$(commit_file "$repo" "packages/dynamic-web-pkg/src/foo.ts" "export const x = 1;" "dynamic web pkg")
    write_inspect_json "$inspect_file" "$prev" "$base_digest" "$(git -C "$repo" rev-list --count "$prev")"
    out=$("$script" --repo "$repo" --candidate-sha "$cur" --edge-inspect-json "$inspect_file" --json)
    assert_eq "$(jq -r '.action' <<<"$out")" "deliver" "dynamic shared web package action"
    assert_eq "$(jq -r '.reason_code' <<<"$out")" "relevant_changes" "dynamic shared web package reason"
    prev=$cur

    cur=$(commit_file "$repo" "packages/dynamic-web-dev-pkg/src/bar.ts" "export const y = 2;" "dynamic web dev pkg")
    write_inspect_json "$inspect_file" "$prev" "$base_digest" "$(git -C "$repo" rev-list --count "$prev")"
    out=$("$script" --repo "$repo" --candidate-sha "$cur" --edge-inspect-json "$inspect_file" --json)
    assert_eq "$(jq -r '.action' <<<"$out")" "deliver" "dynamic shared web devDependencies package action"
    assert_eq "$(jq -r '.reason_code' <<<"$out")" "relevant_changes" "dynamic shared web devDependencies package reason"
    prev=$cur

    # Non-VPS paths must skip cleanly.
    local skip_paths=(
        "docs/guide.md"
        "README.md"
        "CHANGELOG.md"
        "GLOSSARY.md"
        "mobile/src/App.tsx"
        "drive/src/main.rs"
        "web/e2e/mail.e2e.ts"
        "web/playwright.config.ts"
        "cmd/outpost-updates/main.go"
        "internal/updates/server.go"
        "Dockerfile.updates"
        "cmd/outpost-push-relay/main.go"
        "Dockerfile.push-relay"
        "packages/design-tokens/src/index.ts"
        "scripts/plan-vps-edge"
    )
    for p in "${skip_paths[@]}"; do
        cur=$(commit_file "$repo" "$p" "change $p" "touch $p")
        write_inspect_json "$inspect_file" "$prev" "$base_digest" "$(git -C "$repo" rev-list --count "$prev")"
        out=$("$script" --repo "$repo" --candidate-sha "$cur" --edge-inspect-json "$inspect_file" --json)
        assert_eq "$(jq -r '.action' <<<"$out")" "skip" "non-VPS path '$p' action"
        assert_eq "$(jq -r '.reason_code' <<<"$out")" "no_relevant_changes" "non-VPS path '$p' reason_code"
        assert_eq "$(jq -r '.should_build' <<<"$out")" "false" "non-VPS path '$p' should_build"
        assert_eq "$(jq -r '.should_promote' <<<"$out")" "false" "non-VPS path '$p' should_promote"
        assert_eq "$(jq -r '.should_dispatch' <<<"$out")" "false" "non-VPS path '$p' should_dispatch"
        prev=$cur
    done

    # Unannotated legacy :edge fails closed to deliver.
    write_inspect_json "$inspect_file" "" "$base_digest" ""
    out=$("$script" --repo "$repo" --candidate-sha "$prev" --edge-inspect-json "$inspect_file" --json)
    assert_eq "$(jq -r '.action' <<<"$out")" "deliver" "unannotated legacy :edge action"
    assert_eq "$(jq -r '.reason_code' <<<"$out")" "legacy_unannotated" "unannotated legacy :edge reason"

    # Malformed revision annotation fails hard (non-zero exit).
    write_inspect_json "$inspect_file" "not-a-valid-sha" "$base_digest" "1"
    if "$script" --repo "$repo" --candidate-sha "$prev" --edge-inspect-json "$inspect_file" --json >/dev/null 2>&1; then
        fail "corrupted revision annotation unexpectedly succeeded"
    fi

    # Unknown base SHA missing from local git (with lower commit height) fails closed to deliver.
    write_inspect_json "$inspect_file" "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" "$base_digest" "1"
    out=$("$script" --repo "$repo" --candidate-sha "$prev" --edge-inspect-json "$inspect_file" --json)
    assert_eq "$(jq -r '.action' <<<"$out")" "deliver" "missing base commit fails closed to deliver"
    assert_eq "$(jq -r '.reason_code' <<<"$out")" "fail_closed_missing_base" "missing base reason"

    # git diff failure fails closed to deliver.
    local fake_git_bin="$scratch/fake-git-diff-fail"
    local real_git
    real_git=$(command -v git)
    mkdir -p "$fake_git_bin"
    cat >"$fake_git_bin/git" <<EOF
#!/usr/bin/env bash
for arg in "\$@"; do
    if [[ \$arg == "diff" ]]; then
        echo "fatal: simulated diff error" >&2
        exit 128
    fi
done
exec "$real_git" "\$@"
EOF
    chmod +x "$fake_git_bin/git"
    write_inspect_json "$inspect_file" "$base_sha" "$base_digest" "$(git -C "$repo" rev-list --count "$base_sha")"
    out=$(PATH="$fake_git_bin:$PATH" "$script" --repo "$repo" --candidate-sha "$prev" --edge-inspect-json "$inspect_file" --json)
    assert_eq "$(jq -r '.action' <<<"$out")" "deliver" "diff error fails closed to deliver"
    assert_eq "$(jq -r '.reason_code' <<<"$out")" "fail_closed_diff_error" "diff error reason"
}

test_ancestry_races_retry_and_duplicate_dispatch() {
    local repo="$scratch/repo-races"
    init_repo "$repo"
    local base_sha a_sha b_sha c_sha m_sha
    base_sha=$(commit_file "$repo" "cmd/outpost/main.go" "v0" "base")
    a_sha=$(commit_file "$repo" "internal/mail/service.go" "v1" "code A")
    b_sha=$(commit_file "$repo" "docs/guide.md" "doc1" "docs B")
    m_sha=$(commit_file "$repo" "mobile/src/App.tsx" "mob1" "mobile M")
    c_sha=$(commit_file "$repo" "web/src/App.tsx" "web2" "code C")

    local d_base="sha256:1111111111111111111111111111111111111111111111111111111111111111"
    local d_a="sha256:2222222222222222222222222222222222222222222222222222222222222222"
    local d_c="sha256:3333333333333333333333333333333333333333333333333333333333333333"
    local d_other="sha256:4444444444444444444444444444444444444444444444444444444444444444"
    local inspect_file="$scratch/races-inspect.json"
    local out

    # 1. Code A pending while docs B finishes:
    #    ci-plan classifies docs B (push from A -> B) as docs_only=true, run_build_binaries=false,
    #    so docs B never runs vps-edge-build or touches :edge (which stays at Base).
    local ci_b
    git -C "$repo" checkout -q "$b_sha"
    ci_b=$("$ci_plan_script" --repo "$repo" --event push --before "$a_sha" --json)
    assert_eq "$(jq -r '.docs_only' <<<"$ci_b")" "true" "docs B is docs_only"
    assert_eq "$(jq -r '.run_build_binaries' <<<"$ci_b")" "false" "docs B skips build-binaries"
    git -C "$repo" checkout -q main

    # 2. A succeeding after docs B finished:
    #    :edge is still at Base; A evaluates Base..A -> delivers A!
    write_inspect_json "$inspect_file" "$base_sha" "$d_base" "$(git -C "$repo" rev-list --count "$base_sha")"
    out=$("$script" --repo "$repo" --candidate-sha "$a_sha" --edge-inspect-json "$inspect_file" --json)
    assert_eq "$(jq -r '.action' <<<"$out")" "deliver" "A succeeding after docs B delivers"
    assert_eq "$(jq -r '.reason_code' <<<"$out")" "relevant_changes" "A reason_code"
    assert_contains "$(jq -r '.matched_paths | join(",")' <<<"$out")" "internal/mail/service.go" "A matched path"

    # 3. After A delivers, mobile M (descendant of docs B) sees cumulative A..M = {docs, mobile} -> skips cleanly!
    write_inspect_json "$inspect_file" "$a_sha" "$d_a" "$(git -C "$repo" rev-list --count "$a_sha")"
    out=$("$script" --repo "$repo" --candidate-sha "$m_sha" --edge-inspect-json "$inspect_file" --json)
    assert_eq "$(jq -r '.action' <<<"$out")" "skip" "M after A delivered skips"
    assert_eq "$(jq -r '.reason_code' <<<"$out")" "no_relevant_changes" "M after A reason_code"

    # 4. A failing: :edge stays at Base. Docs B skips (run_build_binaries=false).
    #    When later code C (or mobile M if M passed full CI!) runs against Base,
    #    cumulative diff Base..C includes BOTH A and C and delivers C!
    write_inspect_json "$inspect_file" "$base_sha" "$d_base" "$(git -C "$repo" rev-list --count "$base_sha")"
    out=$("$script" --repo "$repo" --candidate-sha "$c_sha" --edge-inspect-json "$inspect_file" --json)
    assert_eq "$(jq -r '.action' <<<"$out")" "deliver" "C after failed A delivers cumulatively"
    assert_contains "$(jq -r '.matched_paths | join(",")' <<<"$out")" "internal/mail/service.go" "Base..C includes A"
    assert_contains "$(jq -r '.matched_paths | join(",")' <<<"$out")" "web/src/App.tsx" "Base..C includes C"

    # 5. Out-of-order completion: C finished first (:edge is at C), then older A finishes.
    #    A is a strict ancestor of C -> MUST skip cleanly (never regress :edge or dispatch A),
    #    even on run_attempt=2!
    write_inspect_json "$inspect_file" "$c_sha" "$d_c" "$(git -C "$repo" rev-list --count "$c_sha")"
    out=$("$script" --repo "$repo" --candidate-sha "$a_sha" --candidate-digest "$d_a" --run-attempt 1 --edge-inspect-json "$inspect_file" --json)
    assert_eq "$(jq -r '.action' <<<"$out")" "skip" "out-of-order A skips"
    assert_eq "$(jq -r '.reason_code' <<<"$out")" "stale_ancestor" "out-of-order A reason_code"
    assert_eq "$(jq -r '.should_promote' <<<"$out")" "false" "out-of-order A should_promote=false"
    assert_eq "$(jq -r '.should_dispatch' <<<"$out")" "false" "out-of-order A should_dispatch=false"

    out=$("$script" --repo "$repo" --candidate-sha "$a_sha" --candidate-digest "$d_a" --run-attempt 2 --edge-inspect-json "$inspect_file" --json)
    assert_eq "$(jq -r '.action' <<<"$out")" "skip" "out-of-order retry A still skips"
    assert_eq "$(jq -r '.reason_code' <<<"$out")" "stale_ancestor" "out-of-order retry A reason_code"

    # 6. Missing base commit with HIGHER commit height on :edge -> stale_commit_count skip (never regress).
    write_inspect_json "$inspect_file" "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" "$d_c" "9999"
    out=$("$script" --repo "$repo" --candidate-sha "$a_sha" --edge-inspect-json "$inspect_file" --json)
    assert_eq "$(jq -r '.action' <<<"$out")" "skip" "higher commit_count missing base skips"
    assert_eq "$(jq -r '.reason_code' <<<"$out")" "stale_commit_count" "higher commit_count reason_code"

    # 7. Diverged history (current :edge SHA is on a sibling branch, neither ancestor nor descendant) -> FAIL hard.
    git -C "$repo" checkout -q -b side-branch "$base_sha"
    local diverged_sha
    diverged_sha=$(commit_file "$repo" "internal/mail/other.go" "diverged" "diverged commit")
    git -C "$repo" checkout -q main
    write_inspect_json "$inspect_file" "$diverged_sha" "$d_other" "$(git -C "$repo" rev-list --count "$diverged_sha")"
    if "$script" --repo "$repo" --candidate-sha "$c_sha" --edge-inspect-json "$inspect_file" --json >/dev/null 2>&1; then
        fail "diverged branch history unexpectedly succeeded"
    fi

    # 8. Failed dispatch retry: :edge already promoted to A (digest d_a), dispatch failed,
    #    now run_attempt=2 retries with candidate-digest d_a -> dispatch-only (should_promote=false, should_dispatch=true).
    write_inspect_json "$inspect_file" "$a_sha" "$d_a" "$(git -C "$repo" rev-list --count "$a_sha")"
    out=$("$script" --repo "$repo" --candidate-sha "$a_sha" --candidate-digest "$d_a" --run-attempt 2 --edge-inspect-json "$inspect_file" --json)
    assert_eq "$(jq -r '.action' <<<"$out")" "dispatch-only" "failed dispatch retry action"
    assert_eq "$(jq -r '.reason_code' <<<"$out")" "retry_dispatch_same_sha" "failed dispatch retry reason_code"
    assert_eq "$(jq -r '.should_build' <<<"$out")" "false" "failed dispatch retry should_build=false"
    assert_eq "$(jq -r '.should_promote' <<<"$out")" "false" "failed dispatch retry should_promote=false"
    assert_eq "$(jq -r '.should_dispatch' <<<"$out")" "true" "failed dispatch retry should_dispatch=true"

    # Failed dispatch retry with a DIFFERENT candidate digest for the same SHA -> FAIL hard!
    if "$script" --repo "$repo" --candidate-sha "$a_sha" --candidate-digest "$d_other" --run-attempt 2 --edge-inspect-json "$inspect_file" --json >/dev/null 2>&1; then
        fail "same-SHA retry with mismatched digest unexpectedly succeeded"
    fi

    # 9. Duplicate dispatch: fresh run_attempt=1 when :edge already points at A (digest d_a) -> skip!
    out=$("$script" --repo "$repo" --candidate-sha "$a_sha" --candidate-digest "$d_a" --run-attempt 1 --edge-inspect-json "$inspect_file" --json)
    assert_eq "$(jq -r '.action' <<<"$out")" "skip" "duplicate dispatch action"
    assert_eq "$(jq -r '.reason_code' <<<"$out")" "duplicate_same_sha" "duplicate dispatch reason_code"
    assert_eq "$(jq -r '.should_build' <<<"$out")" "false" "duplicate dispatch should_build=false"
    assert_eq "$(jq -r '.should_promote' <<<"$out")" "false" "duplicate dispatch should_promote=false"
    assert_eq "$(jq -r '.should_dispatch' <<<"$out")" "false" "duplicate dispatch should_dispatch=false"
}

start_mock_registry() {
    local state_file=$1
    stop_mock_registry
    cat >"$state_file" <<'JSON'
{"manifests":{},"blobs":{},"fail_get_status":0}
JSON
    local server_py="$scratch/mock_oci_registry.py"
    cat >"$server_py" <<'PY'
import hashlib, http.server, json, os, sys

state_path = sys.argv[1]

def load_state():
    with open(state_path, "r", encoding="utf-8") as fh:
        return json.load(fh)

def save_state(s):
    tmp = state_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(s, fh)
    os.replace(tmp, state_path)

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _send(self, code, headers, body=b""):
        self.send_response(code)
        for k, v in headers.items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body and self.command != "HEAD":
            self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/token?"):
            self._send(200, {"Content-Type": "application/json"}, b'{"token":"test-token"}')
            return
        if self.headers.get("Authorization") != "Bearer test-token":
            self._send(401, {"Content-Type": "application/json"}, b'{"errors":[{"code":"UNAUTHORIZED"}]}')
            return
        s = load_state()
        if s.get("fail_get_status"):
            self._send(int(s["fail_get_status"]), {"Content-Type": "application/json"}, b'{"errors":[{"code":"UNAVAILABLE"}]}')
            return
        parts = self.path.split("/")
        if len(parts) >= 6 and parts[1] == "v2" and parts[4] == "blobs":
            dgst = parts[5]
            raw = s["blobs"].get(dgst)
            if raw is None:
                self._send(404, {"Content-Type": "application/json"}, b'{"errors":[{"code":"BLOB_UNKNOWN"}]}')
                return
            b = raw.encode("utf-8")
            self._send(200, {"Content-Type": "application/octet-stream", "Docker-Content-Digest": dgst}, b)
            return
        if len(parts) >= 6 and parts[1] == "v2" and parts[4] == "manifests":
            ref = parts[5]
            entry = s["manifests"].get(ref)
            if entry is None:
                self._send(404, {"Content-Type": "application/json"}, b'{"errors":[{"code":"MANIFEST_UNKNOWN"}]}')
                return
            b = entry["body"].encode("utf-8")
            dgst = "sha256:" + hashlib.sha256(b).hexdigest()
            self._send(200, {"Content-Type": entry["mediaType"], "Docker-Content-Digest": dgst}, b)
            return
        self._send(404, {"Content-Type": "application/json"}, b"{}")

    def do_HEAD(self):
        self.do_GET()

    def do_PUT(self):
        if self.headers.get("Authorization") != "Bearer test-token":
            self._send(401, {"Content-Type": "application/json"}, b'{"errors":[{"code":"UNAUTHORIZED"}]}')
            return
        parts = self.path.split("/")
        if len(parts) >= 6 and parts[1] == "v2" and parts[4] == "manifests":
            ref = parts[5]
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length)
            dgst = "sha256:" + hashlib.sha256(raw).hexdigest()
            mt = self.headers.get("Content-Type", "application/vnd.oci.image.manifest.v1+json")
            s = load_state()
            entry = {"mediaType": mt, "body": raw.decode("utf-8")}
            s["manifests"][ref] = entry
            s["manifests"][dgst] = entry
            save_state(s)
            self._send(201, {"Docker-Content-Digest": dgst})
            return
        self._send(404, {"Content-Type": "application/json"}, b"{}")

server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
print(f"{os.getpid()} {server.server_address[1]}", flush=True)
server.serve_forever()
PY
    exec 3< <(python3 -I "$server_py" "$state_file")
    if ! IFS=' ' read -r registry_pid registry_port <&3 || [[ -z $registry_pid || -z $registry_port ]]; then
        fail "mock OCI registry did not start"
        exit 1
    fi
}

seed_mock_blob() {
    local state_file=$1 body=$2
    python3 - "$state_file" "$body" <<'PY'
import hashlib, json, os, sys
p, body = sys.argv[1], sys.argv[2]
dgst = "sha256:" + hashlib.sha256(body.encode("utf-8")).hexdigest()
with open(p, "r", encoding="utf-8") as fh:
    s = json.load(fh)
s["blobs"][dgst] = body
tmp = p + ".tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump(s, fh)
os.replace(tmp, p)
print(dgst)
PY
}

seed_mock_manifest() {
    local state_file=$1 ref=$2 media_type=$3 body=$4
    python3 - "$state_file" "$ref" "$media_type" "$body" <<'PY'
import hashlib, json, os, sys
p, ref, mt, body = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
dgst = "sha256:" + hashlib.sha256(body.encode("utf-8")).hexdigest()
with open(p, "r", encoding="utf-8") as fh:
    s = json.load(fh)
entry = {"mediaType": mt, "body": body}
s["manifests"][ref] = entry
s["manifests"][dgst] = entry
tmp = p + ".tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump(s, fh)
os.replace(tmp, p)
print(dgst)
PY
}

test_oci_annotation_roundtrip_and_registry_errors() {
    local repo="$scratch/repo-oci"
    init_repo "$repo"
    local sha1 sha2 sha3
    sha1=$(commit_file "$repo" "cmd/outpost/main.go" "v1" "c1")
    sha2=$(commit_file "$repo" "internal/mail/service.go" "v2" "c2")
    sha3=$(commit_file "$repo" "mobile/src/App.tsx" "m1" "c3")

    local state_file="$scratch/oci-state.json"
    start_mock_registry "$state_file"
    local base_url="http://127.0.0.1:$registry_port"

    # 1. Absent :edge tag in live mock registry -> bootstrap deliver.
    local out
    out=$(GHCR_BASE_URL="$base_url" GITHUB_ACTOR="bot" GITHUB_TOKEN="tok" \
        "$script" --repo "$repo" --candidate-sha "$sha1" --ghcr-repo "tumbleweedlabs/outpost" --json)
    assert_eq "$(jq -r '.action' <<<"$out")" "deliver" "live absent :edge bootstrap action"
    assert_eq "$(jq -r '.reason_code' <<<"$out")" "bootstrap" "live absent :edge bootstrap reason"

    # 2. HTTP 500 registry error -> MUST fail hard (non-zero exit), NEVER mistake for absent tag!
    python3 - "$state_file" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    s = json.load(fh)
s["fail_get_status"] = 500
with open(sys.argv[1], "w", encoding="utf-8") as fh:
    json.dump(s, fh)
PY
    if GHCR_BASE_URL="$base_url" GITHUB_ACTOR="bot" GITHUB_TOKEN="tok" \
        "$script" --repo "$repo" --candidate-sha "$sha1" --ghcr-repo "tumbleweedlabs/outpost" --json >/dev/null 2>&1; then
        fail "registry HTTP 500 unexpectedly succeeded"
    fi
    python3 - "$state_file" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    s = json.load(fh)
s["fail_get_status"] = 0
with open(sys.argv[1], "w", encoding="utf-8") as fh:
    json.dump(s, fh)
PY

    # 3. Single-arch OCI image manifest round-trip: promote sha1 to :edge, inspect & plan for sha2.
    local cfg_dgst cc1 m1 m1_dgst
    cfg_dgst=$(seed_mock_blob "$state_file" '{"os":"linux","architecture":"amd64"}')
    cc1=$(git -C "$repo" rev-list --count "$sha1")
    m1=$(jq -nc --arg cfg "$cfg_dgst" --arg rev "$sha1" --arg ver "0.0.0-dev.${sha1:0:7}" --arg cc "$cc1" '{
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: {mediaType: "application/vnd.oci.image.config.v1+json", digest: $cfg, size: 34},
        layers: [],
        annotations: {
            "org.opencontainers.image.revision": $rev,
            "org.opencontainers.image.version": $ver,
            "org.outpost.commit_count": $cc
        }
    }')
    m1_dgst=$(seed_mock_manifest "$state_file" "tmp-edge-1" "application/vnd.oci.image.manifest.v1+json" "$m1")
    GHCR_BASE_URL="$base_url" GITHUB_ACTOR="bot" GITHUB_TOKEN="tok" \
        "$ghcr_script" promote --repo "tumbleweedlabs/outpost" --source "$m1_dgst" --target "edge-${sha1:0:7}" --platforms linux/amd64 >/dev/null
    GHCR_BASE_URL="$base_url" GITHUB_ACTOR="bot" GITHUB_TOKEN="tok" \
        "$ghcr_script" promote --repo "tumbleweedlabs/outpost" --source "$m1_dgst" --target edge --platforms linux/amd64 >/dev/null

    out=$(GHCR_BASE_URL="$base_url" GITHUB_ACTOR="bot" GITHUB_TOKEN="tok" \
        "$script" --repo "$repo" --candidate-sha "$sha2" --ghcr-repo "tumbleweedlabs/outpost" --json)
    assert_eq "$(jq -r '.action' <<<"$out")" "deliver" "round-trip single-arch sha1->sha2 delivers"
    assert_eq "$(jq -r '.current_edge_sha' <<<"$out")" "$sha1" "round-trip read revision annotation"
    assert_eq "$(jq -r '.current_edge_commit_count' <<<"$out")" "$cc1" "round-trip read commit_count annotation"
    assert_eq "$(jq -r '.current_edge_digest' <<<"$out")" "$m1_dgst" "round-trip read digest"

    # 4. Buildx provenance-wrapped OCI index round-trip: promote sha2 index to :edge, plan for mobile-only sha3 -> skip!
    local cc2 child2 child2_dgst idx2 idx2_dgst
    cc2=$(git -C "$repo" rev-list --count "$sha2")
    child2=$(jq -nc --arg cfg "$cfg_dgst" --arg rev "$sha2" --arg cc "$cc2" '{
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: {mediaType: "application/vnd.oci.image.config.v1+json", digest: $cfg, size: 34},
        layers: [],
        annotations: {
            "org.opencontainers.image.revision": $rev,
            "org.outpost.commit_count": $cc
        }
    }')
    child2_dgst=$(seed_mock_manifest "$state_file" "child-sha2" "application/vnd.oci.image.manifest.v1+json" "$child2")
    idx2=$(jq -nc --arg cd "$child2_dgst" '{
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.index.v1+json",
        manifests: [
            {mediaType: "application/vnd.oci.image.manifest.v1+json", digest: $cd, size: 128, platform: {os: "linux", architecture: "amd64"}},
            {mediaType: "application/vnd.oci.image.manifest.v1+json", digest: "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", size: 64, platform: {os: "unknown", architecture: "unknown"}, annotations: {"vnd.docker.reference.type": "attestation-manifest", "org.opencontainers.image.revision": "WRONG"}}
        ]
    }')
    idx2_dgst=$(seed_mock_manifest "$state_file" "edge" "application/vnd.oci.image.index.v1+json" "$idx2")

    out=$(GHCR_BASE_URL="$base_url" GITHUB_ACTOR="bot" GITHUB_TOKEN="tok" \
        "$script" --repo "$repo" --candidate-sha "$sha3" --ghcr-repo "tumbleweedlabs/outpost" --json)
    assert_eq "$(jq -r '.action' <<<"$out")" "skip" "provenance index round-trip sha2->mobile sha3 skips"
    assert_eq "$(jq -r '.reason_code' <<<"$out")" "no_relevant_changes" "provenance index reason"
    assert_eq "$(jq -r '.current_edge_sha' <<<"$out")" "$sha2" "provenance index resolved child revision"
    assert_eq "$(jq -r '.current_edge_commit_count' <<<"$out")" "$cc2" "provenance index resolved child commit_count"
    assert_eq "$(jq -r '.current_edge_digest' <<<"$out")" "$idx2_dgst" "provenance index digest"
}

extract_workflow_job_block() {
    local wf=$1 job=$2
    awk -v job="$job" '
        $0 ~ "^  " job ":[[:space:]]*$" { in_job=1 }
        in_job {
            if ($0 ~ "^  [A-Za-z0-9_-]+:[[:space:]]*$" && $0 !~ "^  " job ":[[:space:]]*$") {
                exit
            }
            print
        }
    ' "$wf"
}

extract_workflow_step_script() {
    local wf=$1 job=$2 step_name=$3 block
    block=$(extract_workflow_job_block "$wf" "$job") || return
    awk -v step="$step_name" '
        $0 ~ "^[[:space:]]*-[[:space:]]*name:[[:space:]]*" step "[[:space:]]*$" { found=1; next }
        found && /^[[:space:]]*run:[[:space:]]*\|[[:space:]]*$/ { in_run=1; next }
        found && /^[[:space:]]*-[[:space:]]*(name|uses|run):/ && !in_run { exit }
        in_run {
            if ($0 ~ /^[[:space:]]*$/) { print ""; next }
            match($0, /^[[:space:]]*/)
            if (indent == 0) { indent = RLENGTH }
            if (RLENGTH < indent) { exit }
            print substr($0, indent + 1)
        }
    ' <<<"$block"
}

test_ci_workflow_vps_edge_contracts_and_dispatch_gate() {
    local ci_wf="$root/.github/workflows/ci.yml"
    local actionlint_cfg="$root/.github/actionlint.yaml"
    [[ -f $ci_wf ]] || fail "missing $ci_wf"
    [[ -f $actionlint_cfg ]] || fail "missing $actionlint_cfg"

    local ci_body build_job promote_job
    ci_body=$(cat "$ci_wf")
    build_job=$(extract_workflow_job_block "$ci_wf" "vps-edge-build")
    promote_job=$(extract_workflow_job_block "$ci_wf" "vps-edge-promote")
    [[ -n $build_job ]] || { fail "missing vps-edge-build job in $ci_wf"; return; }
    [[ -n $promote_job ]] || { fail "missing vps-edge-promote job in $ci_wf"; return; }

    # Top-level permissions and per-SHA main concurrency preserved.
    assert_contains "$ci_body" $'permissions:\n  contents: read' "top-level read-only permissions preserved"
    assert_contains "$ci_body" "group: ci-\${{ github.ref == 'refs/heads/main' && github.sha || github.ref }}" "per-SHA main concurrency preserved"
    assert_contains "$ci_body" "cancel-in-progress: \${{ github.ref != 'refs/heads/main' }}" "main non-cancel concurrency preserved"

    # actionlint.yaml scopes queue ignore to ci.yml.
    assert_contains "$(cat "$actionlint_cfg")" ".github/workflows/ci.yml:" "actionlint ignores queue in ci.yml"

    # vps-edge-build gates & build contract.
    assert_contains "$build_job" "!cancelled()" "build prefixes if with !cancelled()"
    assert_contains "$build_job" "needs: [plan, all-go, all-contract]" "build needs plan, all-go, all-contract"
    assert_not_contains "$build_job" "report-main-flakes" "build never blocked by report-main-flakes"
    assert_contains "$build_job" "github.event_name == 'push'" "build requires push"
    assert_contains "$build_job" "github.ref == 'refs/heads/main'" "build requires main"
    assert_contains "$build_job" "github.repository == 'tumbleweedlabs/outpost'" "build rejects forks"
    assert_contains "$build_job" "needs.plan.outputs.run_build_binaries == 'true'" "build skips docs-only"
    assert_contains "$build_job" "needs.all-go.result == 'success'" "build requires all-go success"
    assert_contains "$build_job" "needs.all-contract.result == 'success'" "build requires all-contract success"
    assert_contains "$build_job" "packages: write" "build grants job-level packages: write"
    assert_contains "$build_job" "fetch-depth: 0" "build fetches full git history"
    assert_contains "$build_job" "scripts/plan-vps-edge" "build runs planner before downloading artifacts"
    assert_contains "$build_job" "vps-edge-go-trimpath-webui-" "build uses dedicated trimpath/webui rolling Go cache"
    assert_contains "$build_job" "name: ci-binaries" "build downloads ci-binaries"
    assert_contains "$build_job" "tar -xf \"\${RUNNER_TEMP}/ci-binaries/ci-binaries.tar\" web/build" "build extracts web/build including hidden .vite"
    assert_contains "$build_job" "make verify-prebuilt-web" "build verifies web/build/.vite files"
    assert_contains "$build_job" "go build -trimpath -buildvcs=false -tags webui" "build links with webui flags"
    assert_contains "$build_job" "github.com/tumbleweedlabs/outpost/internal/version.ServerVersion=" "build stamps ServerVersion"
    assert_contains "$build_job" "go-toolchain/LICENSE" "build stages Go LICENSE"
    assert_contains "$build_job" "go-toolchain/PATENTS" "build stages Go PATENTS"
    assert_contains "$build_job" "target: prebuilt" "build uses prebuilt Dockerfile target"
    assert_contains "$build_job" "prebuilt-bin=\${{ runner.temp }}/prebuilt-bin" "build passes prebuilt-bin context"
    assert_contains "$build_job" "platforms: linux/amd64" "build is single-arch linux/amd64"
    assert_not_contains "$build_job" "setup-qemu-action" "build skips QEMU"
    assert_not_contains "$build_job" "linux/arm64" "build skips arm64"
    assert_contains "$build_job" "provenance: false" "build disables provenance wrapper"
    assert_contains "$build_job" "org.opencontainers.image.revision=" "build attaches OCI revision annotation"
    assert_contains "$build_job" "org.opencontainers.image.version=" "build attaches OCI version annotation"
    assert_contains "$build_job" "org.outpost.commit_count=" "build attaches OCI commit_count annotation"
    assert_contains "$build_job" "push-by-digest=true,name-canonical=true,oci-mediatypes=true,push=true" "build pushes strictly by digest without leaving temporary tags"
    assert_not_contains "$build_job" "tmp-edge-" "build does not push lingering temporary tags"
    assert_contains "$build_job" "cache-from: type=registry,ref=\${{ steps.edge_plan.outputs.image }}:edge" "build uses registry cache from :edge"
    assert_contains "$build_job" "cache-to: type=inline" "build exports inline cache (zero GHA cache footprint)"
    assert_contains "$build_job" "scripts/ghcr-manifest promote" "build promotes immutably via ghcr-manifest"

    # vps-edge-promote serialized lock & contract.
    assert_contains "$promote_job" "!cancelled()" "promote prefixes if with !cancelled()"
    assert_contains "$promote_job" "needs: [plan, all-go, all-contract, vps-edge-build]" "promote needs build and required gates"
    assert_not_contains "$promote_job" "report-main-flakes" "promote never blocked by report-main-flakes"
    assert_contains "$promote_job" "needs.vps-edge-build.outputs.proceed == 'true'" "promote runs only when build proceeded"
    assert_contains "$promote_job" "group: vps-edge-promote" "promote uses shared vps-edge-promote group"
    assert_contains "$promote_job" "cancel-in-progress: false" "promote never cancels in-progress"
    assert_contains "$promote_job" "queue: max" "promote uses FIFO queue: max"
    assert_contains "$promote_job" "packages: write" "promote grants job-level packages: write"
    assert_contains "$promote_job" "fetch-depth: 0" "promote fetches full git history"
    assert_contains "$promote_job" "scripts/plan-vps-edge" "promote re-inspects :edge inside lock"
    assert_contains "$promote_job" "--candidate-digest" "promote passes candidate digest to planner"
    assert_contains "$promote_job" "--run-attempt" "promote passes run attempt to planner"
    assert_contains "$promote_job" "ENABLE_VPS_EDGE_DEPLOY: \${{ vars.ENABLE_VPS_EDGE_DEPLOY }}" "dispatch reads ENABLE_VPS_EDGE_DEPLOY var"

    # Execute the real extracted dispatch step script against a stand-in gh CLI.
    local dispatch_script
    dispatch_script=$(extract_workflow_step_script "$ci_wf" "vps-edge-promote" "Dispatch outpost-edge to tumbleweedlabs/outpost-ops")
    [[ -n $dispatch_script ]] || { fail "could not extract dispatch step script from vps-edge-promote"; return; }

    local fake_bin="$scratch/fake-gh-vps-edge" dispatch_log="$scratch/vps-edge-dispatch.log"
    mkdir -p "$fake_bin"
    cat >"$fake_bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
body=$(cat)
printf 'TOKEN=%s ARGS=%s BODY=%s\n' "${GH_TOKEN:-}" "$*" "$body" >>"$DISPATCH_LOG"
EOF
    chmod +x "$fake_bin/gh"

    local test_sha="abcdef1234567890abcdef1234567890abcdef12"
    local test_short="abcdef1"
    local test_dgst="sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    local out

    # 1. Default-off (unset or false) skips cleanly with zero gh calls.
    local flag
    for flag in "" "false" "0"; do
        : >"$dispatch_log"
        out=$(PATH="$fake_bin:$PATH" DISPATCH_LOG="$dispatch_log" \
            GITHUB_EVENT_NAME="push" GITHUB_REF="refs/heads/main" GITHUB_REPOSITORY="tumbleweedlabs/outpost" \
            ENABLE_VPS_EDGE_DEPLOY="$flag" OPS_DISPATCH_TOKEN="ops-tok" \
            SHA="$test_sha" SHORT_SHA="$test_short" TAG="edge-$test_short" VERSION="0.0.0-dev.$test_short" \
            DIGEST="$test_dgst" COMMIT_COUNT="42" \
            bash -euo pipefail -c "$dispatch_script")
        assert_contains "$out" "skipping outpost-edge dispatch" "default-off ($flag) skips"
        [[ ! -s $dispatch_log ]] || fail "dispatch unexpectedly called gh when ENABLE_VPS_EDGE_DEPLOY='$flag'"
    done

    # 2. Enabled but OPS_DISPATCH_TOKEN unset skips cleanly with a GitHub warning annotation.
    : >"$dispatch_log"
    out=$(PATH="$fake_bin:$PATH" DISPATCH_LOG="$dispatch_log" \
        GITHUB_EVENT_NAME="push" GITHUB_REF="refs/heads/main" GITHUB_REPOSITORY="tumbleweedlabs/outpost" \
        ENABLE_VPS_EDGE_DEPLOY="true" OPS_DISPATCH_TOKEN="" \
        SHA="$test_sha" SHORT_SHA="$test_short" TAG="edge-$test_short" VERSION="0.0.0-dev.$test_short" \
        DIGEST="$test_dgst" COMMIT_COUNT="42" \
        bash -euo pipefail -c "$dispatch_script")
    assert_contains "$out" "::warning::" "unset token emits warning annotation"
    assert_contains "$out" "OPS_DISPATCH_TOKEN is not configured" "unset token skips"
    [[ ! -s $dispatch_log ]] || fail "dispatch unexpectedly called gh when OPS_DISPATCH_TOKEN was empty"

    # 3. PR or fork refuses dispatch even if ENABLE_VPS_EDGE_DEPLOY=true.
    : >"$dispatch_log"
    if PATH="$fake_bin:$PATH" DISPATCH_LOG="$dispatch_log" \
        GITHUB_EVENT_NAME="pull_request" GITHUB_REF="refs/pull/1/merge" GITHUB_REPOSITORY="tumbleweedlabs/outpost" \
        ENABLE_VPS_EDGE_DEPLOY="true" OPS_DISPATCH_TOKEN="ops-tok" \
        SHA="$test_sha" SHORT_SHA="$test_short" TAG="edge-$test_short" VERSION="0.0.0-dev.$test_short" \
        DIGEST="$test_dgst" COMMIT_COUNT="42" \
        bash -euo pipefail -c "$dispatch_script" >/dev/null 2>&1; then
        fail "dispatch unexpectedly succeeded on pull_request"
    fi
    if PATH="$fake_bin:$PATH" DISPATCH_LOG="$dispatch_log" \
        GITHUB_EVENT_NAME="push" GITHUB_REF="refs/heads/main" GITHUB_REPOSITORY="someone/outpost" \
        ENABLE_VPS_EDGE_DEPLOY="true" OPS_DISPATCH_TOKEN="ops-tok" \
        SHA="$test_sha" SHORT_SHA="$test_short" TAG="edge-$test_short" VERSION="0.0.0-dev.$test_short" \
        DIGEST="$test_dgst" COMMIT_COUNT="42" \
        bash -euo pipefail -c "$dispatch_script" >/dev/null 2>&1; then
        fail "dispatch unexpectedly succeeded on fork repo"
    fi
    [[ ! -s $dispatch_log ]] || fail "dispatch unexpectedly called gh on PR/fork"

    # 4. Enabled on main push in tumbleweedlabs/outpost emits exact 7-field outpost-edge payload.
    : >"$dispatch_log"
    out=$(PATH="$fake_bin:$PATH" DISPATCH_LOG="$dispatch_log" \
        GITHUB_EVENT_NAME="push" GITHUB_REF="refs/heads/main" GITHUB_REPOSITORY="tumbleweedlabs/outpost" \
        ENABLE_VPS_EDGE_DEPLOY="true" OPS_DISPATCH_TOKEN="ops-tok" \
        SHA="$test_sha" SHORT_SHA="$test_short" TAG="edge-$test_short" VERSION="0.0.0-dev.$test_short" \
        DIGEST="$test_dgst" COMMIT_COUNT="42" \
        bash -euo pipefail -c "$dispatch_script")
    assert_contains "$out" "Dispatched outpost-edge for edge-$test_short" "dispatch log line"
    local log_line payload_json
    log_line=$(cat "$dispatch_log")
    assert_contains "$log_line" "TOKEN=ops-tok" "dispatch uses OPS_DISPATCH_TOKEN"
    assert_contains "$log_line" "repos/tumbleweedlabs/outpost-ops/dispatches" "dispatch targets outpost-ops"
    payload_json=${log_line#*BODY=}
    if ! jq -e \
        --arg sha "$test_sha" \
        --arg short_sha "$test_short" \
        --arg tag "edge-$test_short" \
        --arg version "0.0.0-dev.$test_short" \
        --arg digest "$test_dgst" \
        '
        .event_type == "outpost-edge"
        and (.client_payload | keys | sort) == ["commit_count","digest","dispatched_at","sha","short_sha","tag","version"]
        and .client_payload.sha == $sha
        and .client_payload.short_sha == $short_sha
        and .client_payload.tag == $tag
        and .client_payload.version == $version
        and .client_payload.digest == $digest
        and .client_payload.commit_count == 42
        and (.client_payload.dispatched_at | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$"))
        ' <<<"$payload_json" >/dev/null; then
        fail "dispatch payload did not match 7-field contract: $payload_json"
    fi

    # 5. Execute the real extracted verify-and-promote step from vps-edge-build against mock registry.
    local verify_promote_script existing_script
    verify_promote_script=$(extract_workflow_step_script "$ci_wf" "vps-edge-build" "Verify annotations and promote immutable edge tag")
    existing_script=$(extract_workflow_step_script "$ci_wf" "vps-edge-build" "Check existing immutable edge tag")
    [[ -n $verify_promote_script ]] || { fail "could not extract verify-and-promote step from vps-edge-build"; return; }
    [[ -n $existing_script ]] || { fail "could not extract existing-tag step from vps-edge-build"; return; }

    local state_file="$scratch/wf-oci-state.json"
    start_mock_registry "$state_file"
    local base_url="http://127.0.0.1:$registry_port"
    local cfg_dgst good_m good_dgst bad_m bad_dgst gh_out="$scratch/wf-existing.out"
    cfg_dgst=$(seed_mock_blob "$state_file" '{"os":"linux","architecture":"amd64"}')

    # Missing revision annotation on pushed digest must fail before promoting edge-<short-sha>.
    bad_m=$(jq -nc --arg cfg "$cfg_dgst" '{
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: {mediaType: "application/vnd.oci.image.config.v1+json", digest: $cfg, size: 34},
        layers: [],
        annotations: {}
    }')
    bad_dgst=$(seed_mock_manifest "$state_file" "tmp-bad" "application/vnd.oci.image.manifest.v1+json" "$bad_m")
    if (cd "$root" && GHCR_BASE_URL="$base_url" GITHUB_ACTOR="bot" GITHUB_TOKEN="tok" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" GITHUB_SHA="$test_sha" \
        IMAGE_DIGEST="$bad_dgst" TAG="edge-$test_short" VERSION="0.0.0-dev.$test_short" COMMIT_COUNT="42" \
        bash -euo pipefail -c "$verify_promote_script" >/dev/null 2>&1); then
        fail "verify-and-promote step accepted manifest missing OCI annotations"
    fi

    # Valid annotations pass and promote immutably to edge-<short-sha>.
    good_m=$(jq -nc --arg cfg "$cfg_dgst" --arg rev "$test_sha" --arg ver "0.0.0-dev.$test_short" '{
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: {mediaType: "application/vnd.oci.image.config.v1+json", digest: $cfg, size: 34},
        layers: [],
        annotations: {
            "org.opencontainers.image.revision": $rev,
            "org.opencontainers.image.version": $ver,
            "org.outpost.commit_count": "42"
        }
    }')
    good_dgst=$(seed_mock_manifest "$state_file" "tmp-good" "application/vnd.oci.image.manifest.v1+json" "$good_m")
    (cd "$root" && GHCR_BASE_URL="$base_url" GITHUB_ACTOR="bot" GITHUB_TOKEN="tok" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" GITHUB_SHA="$test_sha" \
        IMAGE_DIGEST="$good_dgst" TAG="edge-$test_short" VERSION="0.0.0-dev.$test_short" COMMIT_COUNT="42" \
        bash -euo pipefail -c "$verify_promote_script" >/dev/null)

    # Check existing immutable edge tag step reuses matching revision digest and rejects mismatched revision.
    : >"$gh_out"
    (cd "$root" && GHCR_BASE_URL="$base_url" GITHUB_ACTOR="bot" GITHUB_TOKEN="tok" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" GITHUB_SHA="$test_sha" \
        TAG="edge-$test_short" PLAN_ACTION="deliver" GITHUB_OUTPUT="$gh_out" \
        bash -euo pipefail -c "$existing_script" >/dev/null)
    assert_contains "$(cat "$gh_out")" "reused=true" "existing tag step reuses matching revision"
    assert_contains "$(cat "$gh_out")" "digest=$good_dgst" "existing tag step outputs reused digest"

    : >"$gh_out"
    if (cd "$root" && GHCR_BASE_URL="$base_url" GITHUB_ACTOR="bot" GITHUB_TOKEN="tok" \
        GITHUB_REPOSITORY="tumbleweedlabs/outpost" GITHUB_SHA="9999999999999999999999999999999999999999" \
        TAG="edge-$test_short" PLAN_ACTION="deliver" GITHUB_OUTPUT="$gh_out" \
        bash -euo pipefail -c "$existing_script" >/dev/null 2>&1); then
        fail "existing tag step unexpectedly reused tag belonging to a different commit SHA"
    fi
}

lint
run test_absent_tag_bootstrap_and_malformed_inspect
run test_cumulative_path_classification_and_fail_closed_errors
run test_ancestry_races_retry_and_duplicate_dispatch
run test_oci_annotation_roundtrip_and_registry_errors
run test_ci_workflow_vps_edge_contracts_and_dispatch_gate

if ((failures > 0)); then
    printf '%d plan-vps-edge test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "plan-vps-edge tests passed"
