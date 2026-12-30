#!/usr/bin/env bash
# Rust workspace quality, test, license, and security advisory gate for
# Outpost Drive (executed automatically by CI drive-checks and linux-test-env.sh).
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd -- "$repo_root/drive"

echo "==> cargo fmt --all -- --check"
cargo fmt --all -- --check

echo "==> production-only cargo check (default features, warnings denied)"
RUSTFLAGS="-D warnings" cargo check --locked --workspace --lib --bins

echo "==> cargo tree OS/IPC/FUSE/tray denylist check for outpost-drive-runtime"
rustc_host=$(rustc -vV | sed -n 's/^host: //p')
if [[ "$rustc_host" == *-linux-* ]]; then
    linux_host_target="$rustc_host"
else
    linux_host_target="x86_64-unknown-linux-gnu"
fi
runtime_tree=$(cargo tree --locked --manifest-path "$repo_root/drive/Cargo.toml" --package outpost-drive-runtime --all-features --edges normal --target "$linux_host_target" --prefix none)
denied_crates='^(fuser|zbus|ksni|clap|outpost-drive-ipc|outpost-drive-fuse|outpost-drive-tray|windows|windows-sys)[[:space:]]v'
if printf '%s\n' "$runtime_tree" | grep -E "$denied_crates" >/dev/null; then
    echo "ERROR: outpost-drive-runtime pulled in a forbidden OS/IPC/FUSE/tray dependency:" >&2
    printf '%s\n' "$runtime_tree" | grep -E "$denied_crates" >&2
    exit 1
fi
runtime_direct_deps=$(cargo tree --locked --manifest-path "$repo_root/drive/Cargo.toml" --package outpost-drive-runtime --all-features --edges normal,build --depth 1 --target all --prefix none)
direct_denied='^(rustix|fuser|zbus|ksni|clap|outpost-drive-ipc|outpost-drive-fuse|outpost-drive-tray|windows|windows-sys)[[:space:]]v'
if printf '%s\n' "$runtime_direct_deps" | grep -E "$direct_denied" >/dev/null; then
    echo "ERROR: outpost-drive-runtime must not declare a direct forbidden dependency:" >&2
    printf '%s\n' "$runtime_direct_deps" | grep -E "$direct_denied" >&2
    exit 1
fi

echo "==> cargo tree feature check (test-support must not appear in default production graph)"
prod_features_tree=$(cargo tree --locked --manifest-path "$repo_root/drive/Cargo.toml" --workspace --edges normal,build --target "$linux_host_target" --prefix none -f '{p} [{f}]')
if printf '%s\n' "$prod_features_tree" | grep -E '^outpost-drive-core[[:space:]].*\[(.*,)?test-support(,.*)?\]' >/dev/null; then
    echo 'ERROR: default production dependency graph enabled outpost-drive-core feature "test-support":' >&2
    printf '%s\n' "$prod_features_tree" | grep -E '^outpost-drive-core[[:space:]].*\[(.*,)?test-support(,.*)?\]' >&2
    exit 1
fi

echo "==> cargo clippy --locked --workspace --all-targets -- -D warnings"
cargo clippy --locked --workspace --all-targets -- -D warnings

echo "==> cargo test --locked --workspace"
cargo test --locked --workspace

echo "==> cargo deny --locked check (licenses, advisories, bans, sources)"
cargo deny --locked check
