#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
project="outpost-smoke-$(date +%s)-$$"
scratch=$(mktemp -d)
export OUTPOST_HOST_PORT=0
export OUTPOST_PUBLIC_URL=http://localhost:8080
export OUTPOST_TRUSTED_PROXIES=
compose=(docker compose --env-file /dev/null -f compose.yaml -p "$project")

cleanup() {
    local status=$?
    if ((status != 0)); then
        "${compose[@]}" logs --no-color outpost || true
    fi
    "${compose[@]}" down --volumes --rmi local || true
    rm -rf -- "$scratch"
}
trap cleanup EXIT

request() {
    curl --fail --silent --show-error --max-time 10 --noproxy '*' \
        --connect-to "localhost:8080:127.0.0.1:$port" \
        -H "Origin: $OUTPOST_PUBLIC_URL" "$@"
}

wait_for_outpost() {
    local published deadline=$((SECONDS + 45))
    published=$("${compose[@]}" port outpost 8080)
    port=${published##*:}
    until request "$OUTPOST_PUBLIC_URL/readyz" >/dev/null 2>&1; do
        if ((SECONDS >= deadline)); then
            echo "Outpost did not become ready" >&2
            return 1
        fi
        sleep 1
    done
}

"${compose[@]}" up --build -d
wait_for_outpost

echo "Checking the embedded SPA and fresh Instance"
request "$OUTPOST_PUBLIC_URL/setup" -o "$scratch/setup.html"
asset=$(sed -n 's/.*src="\(\/assets\/[^"]*\.js\)".*/\1/p' "$scratch/setup.html")
test -n "$asset"
request "$OUTPOST_PUBLIC_URL$asset" -o "$scratch/app.js"
test -s "$scratch/app.js"
request "$OUTPOST_PUBLIC_URL/api/v1/meta" | jq -e '.initialized == false'
user_id=$(request -H 'Content-Type: application/json' \
    -d '{"email":"docker-smoke@example.test","password":"test-only docker smoke password"}' \
    "$OUTPOST_PUBLIC_URL/api/v1/auth/setup" |
    jq -er '.user | select(.is_admin) | .id | select(startswith("usr_"))')

echo "Checking the non-root runtime, media tools, and source attributions"
"${compose[@]}" exec -T outpost sh -eu -c '
    test "$(id -u)" = 10001
    test -w "$HOME"
    ffmpeg -version > /tmp/ffmpeg-version
    ! grep -q -- --enable-nonfree /tmp/ffmpeg-version || exit 1
    ffprobe -version >/dev/null
    vipsthumbnail --version
    vips -l foreign | grep -q heifload
    test "$(dpkg-query -W -f="\${db:Status-Status}" libheif-plugin-libde265)" = installed
    pdftoppm -v
    pdftotext -v
    test -s /usr/share/doc/outpost/LICENSE
    test -s /usr/share/doc/outpost/NOTICE
    grep -q "/package/ffmpeg/[^/]*%3A" /usr/share/doc/outpost/debian-sources.txt
    test -s /usr/share/doc/outpost/go-notices/dependencies.csv
    test -s /usr/share/doc/outpost/go-notices/github.com/go-chi/chi/v5/LICENSE
    test -s /usr/share/doc/outpost/go-toolchain/LICENSE
'
master_key_checksum=$("${compose[@]}" exec -T outpost sha256sum /var/lib/outpost/master.key)

verify_persistence() {
    wait_for_outpost
    request "$OUTPOST_PUBLIC_URL/api/v1/meta" | jq -e '.initialized == true'
    request -H 'Content-Type: application/json' -c "$scratch/cookies" \
        -d '{"identifier":"docker-smoke@example.test","password":"test-only docker smoke password"}' \
        "$OUTPOST_PUBLIC_URL/api/v1/auth/login" >/dev/null
    request -b "$scratch/cookies" "$OUTPOST_PUBLIC_URL/api/v1/me" |
        jq -e --arg id "$user_id" '.id == $id and .is_admin == true'
    test "$master_key_checksum" = "$("${compose[@]}" exec -T outpost sha256sum /var/lib/outpost/master.key)"
}

echo "Checking persistence after restart"
"${compose[@]}" restart outpost
verify_persistence

echo "Checking embedded PDF text search in the packaged image"
drive_items="$OUTPOST_PUBLIC_URL/api/v1/drive/items"
files_id=$(request -b "$scratch/cookies" "$drive_items" |
    jq -er '.items[] | select(.name == "Files" and .kind == "folder") | .id')
pdf_id=$(request -b "$scratch/cookies" -H 'Content-Type: application/octet-stream' \
    --data-binary @testdata/search/embedded-text.pdf \
    "$drive_items/upload?parent_id=$files_id&name=itinerary.pdf" | jq -er '.id')
deadline=$((SECONDS + 30))
until request -b "$scratch/cookies" "$OUTPOST_PUBLIC_URL/api/v1/drive/search?q=marigoldcompass" |
    jq -e --arg id "$pdf_id" '.items[] | select(.id == $id) | .body_snippet.text | contains("marigoldcompass")' >/dev/null; do
    if ((SECONDS >= deadline)); then
        echo "Packaged Drive search did not extract the uploaded PDF" >&2
        exit 1
    fi
    sleep 1
done

echo "Checking persistence after container replacement"
"${compose[@]}" up -d --force-recreate outpost
verify_persistence
