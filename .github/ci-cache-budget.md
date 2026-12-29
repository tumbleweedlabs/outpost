# GitHub Actions Repository Cache Capacity Budget

GitHub Actions enforces a **10.00 GB** per-repository cache limit; exceeding it triggers silent LRU eviction of warm caches across workflows. Before Spec #1513, Outpost sat at **10.52 GB across 87 entries** due to overlapping `actions/setup-go` caches written by parallel Go shards, branch-scoped saves, and repeated Playwright browser downloads.

This table is the checked-in capacity plan verified by `scripts/test-mobile-compat.test.sh` (`make test-mobile-compat`) and referenced by [ADR-0024](../docs/adr/0024-specs-build-on-a-spec-branch-and-land-as-one-pr.md). Any new workflow cache must fit within the **9.00 GB** safety ceiling (≥ 1.00 GB headroom below GitHub's 10.00 GB eviction cliff).

## Capacity Invariants

1. **Isolated rolling Go build profiles (`vet`, `race`, `webui`) + single shared `go-mod-` cache:**
   - Every rolling-cache job sets `cache: false` on `actions/setup-go@v6`, restores `~/go/pkg/mod` via `go-mod-${{ runner.os }}-*`, and restores its profile-scoped `GOCACHE` via `actions/cache/restore@v6` (fork-PR safe on all triggers).
   - **Exactly one designated `main`-only saver per key family** across `.github/workflows/ci.yml` and `.github/workflows/nightly-flake.yml`, guarded by `github.ref == 'refs/heads/main'` and `cache-hit != 'true'` (plus `matrix.slice == 1` on matrix jobs):
     - `go-mod-`: `ci.yml:go-vet`
     - `go-vet-build-`: `ci.yml:go-vet`
     - `go-race-build-`: `ci.yml:go-app` (shard 1 only; `internal/app` compiles ~495 packages under `GO_RACE_FLAGS`, warming `go-app`, `go-drive`, and `go-rest` across both `ci.yml` and `nightly-flake.yml`)
     - `go-webui-build-`: `ci.yml:build-binaries`
   - Go test shard invocations (`Makefile` + `scripts/go-test-shard`) pass `-count=1` before extra test flags so warm `GOCACHE` entries reuse compiled packages without returning `(cached)` test results while nightly `-count=N` still overrides it cleanly.
   - Go's built-in `GOCACHE` trimmer prunes entries older than 5 days automatically, keeping rolling entries bounded.
2. **No PR-scoped rolling saves and no unbudgeted multi-GB caches:**
   - Rolling caches never save on PRs (zero per-PR cache proliferation).
   - Xcode DerivedData (~2.5–3.5 GB) remains explicitly deferred until benchmarked within budget.

## Active Caches

| Cache Family / Key Prefix | Workflows & Scope | Saver Policy | Projected Budget | Notes / Spec Ref |
| --- | --- | --- | --- | --- |
| `go-mod-Linux-*` (`~/go/pkg/mod`) | `ci.yml` (`go-vet`, `go-app`, `go-drive`, `go-rest`, `build-binaries`, `vps-edge-build`), `nightly-flake.yml` (`build-binaries`, `go-app`, `go-drive`, `go-rest`) | Single `main`-only saver (`ci.yml:go-vet`); all other rolling jobs restore-only | 0.35 GB | Shared across all rolling Go profiles (#1523, #1569) |
| `go-vet-build-Linux-*` (`vet` `GOCACHE`) | `ci.yml` (`go-vet`) | Single `main`-only saver (`ci.yml:go-vet`) | 0.50 GB | ~0.25 GB/entry × ~2 active rolling generations (#1523) |
| `golangci-lint-Linux-*` (`GOLANGCI_LINT_CACHE`) | `ci.yml` (`go-vet`) | Single `main`-only saver (`ci.yml:go-vet`) | 0.05 GB | ~0.01–0.02 GB/entry × ~2 active rolling generations (#1535) |
| `go-race-build-Linux-*` (`race` `GOCACHE`) | `ci.yml` + `nightly-flake.yml` (`go-app`, `go-drive`, `go-rest`) | Single `main`-only saver (`ci.yml:go-app`, `matrix.slice == 1`); all other shards & nightly restore-only | 0.80 GB | ~0.40 GB/entry × ~2 active rolling generations (#1523) |
| `go-webui-build-Linux-*` (`webui` `GOCACHE`) | `ci.yml` + `nightly-flake.yml` (`build-binaries`) | Single `main`-only saver (`ci.yml:build-binaries`); nightly restore-only | 0.60 GB | ~0.30 GB/entry × ~2 active rolling generations (#1523) |
| `vps-edge-go-trimpath-webui-Linux-*` (`vps-edge-build` `GOCACHE`) | `ci.yml` (`vps-edge-build`) | Single `main`-only saver (`ci.yml:vps-edge-build`) | 0.25 GB | Dedicated `-trimpath -tags webui` rolling `GOCACHE` for `main` `:edge` binary linking (#1561, #1569) |
| `setup-go-Linux-*` (built-in `setup-go`) | Remaining non-rolling Linux Go jobs (`contract-checks`, `drive-checks`, `drive-compat.yml`, `interop.yml`, `mobile-e2e.yml`, `mobile-release.yml`, `nightly-perf.yml`, `release.yml`, `push-relay-release.yml`) | Immutable `go.sum` key (`actions/setup-go@v6`) | 0.45 GB | 1 shared immutable Linux entry per `go.sum` |
| `setup-go-macOS-*` (built-in `setup-go`) | macOS Go jobs (`drive-macos-checks`, `mobile-e2e.yml:maestro-ios`, `mobile-release.yml`) | Immutable `go.sum` key (`actions/setup-go@v6`) | 0.45 GB | 1 shared immutable macOS entry per `go.sum` |
| Rust / Cargo (`Swatinem/rust-cache@v2`: `drive` + desktop tray `drive/tray/src-tauri`) | `ci.yml`, `nightly-flake.yml`, `drive-compat.yml` | Workspace-pruned Cargo cache (`Swatinem/rust-cache@v2`) | 1.50 GB | ~0.95 GB core Drive + ~0.55 GB desktop tray Tauri (#1526) |
| Docker BuildKit GHA (`scope=release-amd64`) | `release.yml` (`image-amd64`) | Release tags / manual dispatches (`mode=max`, 7-day TTL) | 0.75 GB | Native `linux/amd64` release image layers (#1519) |
| Docker BuildKit GHA (`scope=release-arm64`) | `release.yml` (`image-arm64`) | Release tags / manual dispatches (`mode=max`, 7-day TTL) | 0.75 GB | Native `linux/arm64` release image layers (#1519) |
| Docker BuildKit GHA (`push-relay-release.yml`) | `push-relay-release.yml` | Push-relay release tags (`mode=max`, 7-day TTL) | 0.15 GB | Small static Go push-relay image layers |
| Docker BuildKit GHA (`updates-release.yml`) | `updates-release.yml` | Updates server release tags (`mode=max`, 7-day TTL) | 0.08 GB | Tiny stdlib-only scratch `outpost-updates` image layers (#1556, #1569) |
| npm (`web/package-lock.json`, Linux) | `ci.yml`, `nightly-flake.yml`, `nightly-perf.yml`, `release.yml` | Lockfile-keyed (`actions/setup-node@v6` `cache: npm`) | 0.15 GB | Single shared web npm cache on Linux |
| `npm-web-Linux-*` (`~/.npm`, containerized Playwright E2E) | `ci.yml`, `nightly-flake.yml` (`e2e`) | Single `main`-only saver (`ci.yml:e2e`, `matrix.slice == 1`); other shards & nightly restore-only (`actions/cache/restore@v6` + `save@v6`) | 0.15 GB | Lockfile-keyed web npm cache for containerized Playwright shards (#1521) |
| npm (`mobile/package-lock.json`, Linux + macOS) | `ci.yml`, `nightly-flake.yml`, `mobile-release.yml`, `release.yml` | Lockfile-keyed (`actions/setup-node@v6` `cache: npm`) | 0.35 GB | ~0.18 GB Linux + ~0.17 GB macOS |
| npm combined (`web` + `mobile` lockfiles) | `mobile-e2e.yml` (`maestro-android`, `maestro-ios`) | Lockfile-keyed (`actions/setup-node@v6` `cache: npm`) | 0.40 GB | ~0.20 GB Linux + ~0.20 GB macOS (#1518) |
| Android Gradle (`setup-java` `cache: gradle`) | `ci.yml`, `nightly-flake.yml`, `mobile-e2e.yml`, `mobile-release.yml` | Gradle dependency key (`actions/setup-java@v5`) | 0.45 GB | Shared across Android native & Maestro jobs |
| CocoaPods downloads (`cocoapods-macOS-*`) | `mobile-e2e.yml` (`maestro-ios`) | Native-input hash outside `mobile/ios/` (`actions/cache@v6`) | 0.35 GB | `~/Library/Caches/CocoaPods` + trunk specs (#1518) |
| Maestro CLI (`maestro-cli-*`) | `mobile-e2e.yml` (`maestro-android`, `maestro-ios`) | Pinned `MAESTRO_VERSION` (`actions/cache@v6`) | 0.15 GB | Linux + macOS CLI archives |
| Playwright headless-shell (`playwright-Linux-*`) | `nightly-perf.yml` (`web-perf` only) | Lockfile-keyed (`actions/cache@v6`, `main` nightly) | 0.18 GB | Retired from `ci.yml` + `nightly-flake.yml` by #1521 |
| XcodeGen (`xcodegen-macos-*`) | `ci.yml`, `nightly-flake.yml` (`drive-macos-checks`) | Script-hash keyed (`actions/cache@v6`) | 0.05 GB | `~/.cache/outpost-xcodegen` |
| Perf history (`perf-history-v1-main-*`) | `nightly-perf.yml` | Rolling `main`-only JSON history (`actions/cache/save@v6`) | 0.01 GB | Tiny JSON time-series file |
| **Total (peak with active release Docker caches)** | **All workflows repo-wide** | **Bounded below 9.00 GB safety ceiling / 10.00 GB limit** | **8.92 GB** | **1.08 GB headroom at peak; 7.19 GB daily steady-state (2.81 GB headroom) when 7-day release Docker caches expire** |

## Retired & Deferred Caches

| Cache | Previous / Potential Footprint | Disposition | Spec Ref |
| --- | --- | --- | --- |
| Chromium headless-shell (`~/.cache/ms-playwright`, `playwright-Linux-*` in `ci.yml` and `nightly-flake.yml`) | ~0.35 GB (multi-generation PR/main churn) | **Retired (0.00 GB in `ci.yml` & `nightly-flake.yml`)** — replaced by the version-pinned official Microsoft Playwright container image (only `nightly-perf.yml` retains a single `main` entry above). | #1521 |
| Overlapping built-in `actions/setup-go` caches on `go-app`, `go-drive`, `go-rest`, and `build-binaries` (`ci.yml` + `nightly-flake.yml`) | ~1.50–2.50 GB (parallel shard races & stale PR/branch entries driving the pre-Spec #1513 10.52 GB / 87-entry overflow) | **Retired (0.00 GB)** — `cache: false` on all 9 rolling-cache jobs, replaced by bounded single-saver `go-mod-` + per-profile rolling `GOCACHE`s. | #1523 |
| Xcode DerivedData (`mobile-e2e.yml:maestro-ios`) | ~2.50–3.50 GB | **Deferred (0.00 GB)** — would push peak footprint past the 10.00 GB GitHub eviction cliff; deferred until benchmarked within budget. | #1518 |
