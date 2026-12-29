# GitHub Actions Repository Cache Capacity Budget

GitHub Actions enforces a **10.00 GB** per-repository cache limit; exceeding it triggers silent LRU eviction of warm caches across workflows. Before Spec #1513, Outpost sat at **10.52 GB across 87 entries** due to overlapping `actions/setup-go` caches written by parallel Go shards, branch-scoped saves, and repeated Playwright browser downloads.

Post-merge verification (#1576, 2026-12-29) confirmed warm rolling Go cache hits, strict single-saver isolation, and zero `(cached)` test results, while exposing two real capacity drifts that pinned the repo at **9.98 GB (27 entries)**:
1. Rolling `GOCACHE` entries grew monotonically across commits (e.g., `go-vet-build-` grew 305 MB → 1,129 MB/entry in < 24h, totaling 2.58 GB across 3 generations) because Go's built-in `GOCACHE` trimmer only deletes entries older than 5 days and GitHub retains every historical `hashFiles('**/*.go')` key until 7-day TTL or 10 GB eviction.
2. Live Gradle (`1.41 GB` vs `0.45 GB` estimate) and mobile npm (`0.52 GB` + `0.66 GB` combined `mobile-e2e.yml` duplicates) exceeded their original pre-verification projections.

This table is the checked-in capacity plan verified by `scripts/test-mobile-compat.test.sh` (`make test-mobile-compat`) and referenced by [ADR-0024](../docs/adr/0024-specs-build-on-a-spec-branch-and-land-as-one-pr.md). Any new workflow cache must fit within the **9.00 GB** safety ceiling (≥ 1.00 GB headroom below GitHub's 10.00 GB eviction cliff).

## Capacity Invariants

1. **Isolated rolling Go build profiles (`vet`, `race`, `webui`, `vps-edge`) + single shared `go-mod-` cache:**
   - Every Linux Go job across all workflows sets `cache: false` on `actions/setup-go@v6` and restores `~/go/pkg/mod` via `go-mod-${{ runner.os }}-*` read-only (retiring duplicate `setup-go-Linux-*`); rolling-cache jobs also restore their profile-scoped `GOCACHE` via `actions/cache/restore@v6` (fork-PR safe on all triggers).
   - **Exactly one designated `main`-only saver per key family** across `.github/workflows/ci.yml` and `.github/workflows/nightly-flake.yml`, guarded by `github.ref == 'refs/heads/main'` and `cache-hit != 'true'` (plus `matrix.slice == 1` on matrix jobs):
     - `go-mod-`: `ci.yml:go-vet`
     - `go-vet-build-`: `ci.yml:go-vet`
     - `go-race-build-`: `ci.yml:go-app` (shard 1 only; `internal/app` compiles ~495 packages under `GO_RACE_FLAGS`, warming `go-app`, `go-drive`, and `go-rest` across both `ci.yml` and `nightly-flake.yml`)
     - `go-webui-build-`: `ci.yml:build-binaries`
     - `vps-edge-go-trimpath-webui-`: `ci.yml:vps-edge-build`
   - Go test shard invocations (`Makefile` + `scripts/go-test-shard`) pass `-count=1` before extra flags so warm `GOCACHE` entries reuse compiled packages without returning `(cached)` test results while nightly `-count=N` still overrides it cleanly.
   - **Working-set `GOCACHE` pruning (`scripts/gocache-trim`):** Before running Go on a `main` saver miss, each rolling saver backdates restored `*-a`/`*-d` entries by 2 hours (> Go's 1-hour `mtimeInterval` in `cmd/go/internal/cache/cache.go`) so Go's `DiskCache.markUsed()` refreshes every hit and newly written entry to `now`; after Go succeeds and before `actions/cache/save@v6`, `scripts/gocache-trim prune` deletes every unused stale entry so each saved archive holds strictly the single-commit working set (~0.36 GB for `go-vet-build-` instead of 1.1+ GB).
   - **Single-generation retention & closed-PR cleanup (`ci.yml:prune-ci-caches` / `scripts/prune-ci-caches`):** On non-docs pushes to `refs/heads/main`, `prune-ci-caches` keeps the newest 1 active generation per single-family prefix on `refs/heads/main`, deletes retired `setup-go-Linux-*` entries, and removes caches left behind on closed/merged `refs/pull/<n>/merge` refs.
2. **No PR-scoped rolling saves and no unbudgeted multi-GB caches:**
   - Rolling caches never save on PRs (zero per-PR cache proliferation).
   - `mobile-e2e.yml` shares `mobile/package-lock.json`'s Linux/macOS npm caches with `ci.yml` rather than creating duplicate combined `web` + `mobile` npm caches.
   - Xcode DerivedData (~2.5–3.5 GB) remains explicitly deferred until benchmarked within budget.

## Active Caches

| Cache Family / Key Prefix | Workflows & Scope | Saver Policy | Projected Budget | Notes / Spec Ref |
| --- | --- | --- | --- | --- |
| `go-mod-Linux-*` (`~/go/pkg/mod`) | All Linux Go jobs across `ci.yml`, `nightly-flake.yml`, `drive-compat.yml`, `interop.yml`, `mobile-e2e.yml`, `mobile-release.yml`, `nightly-perf.yml`, `push-relay-release.yml`, `release.yml`, `updates-release.yml` | Single `main`-only saver (`ci.yml:go-vet`); all other Linux Go jobs restore-only; `prune-ci-caches` retains newest 1 | 0.35 GB | Measured 0.30 GB (304 MB); replaces duplicate `setup-go-Linux-*` (#1523, #1569, #1576) |
| `go-vet-build-Linux-*` (`vet` `GOCACHE`) | `ci.yml` (`go-vet`) | Single `main`-only saver (`ci.yml:go-vet`) with `scripts/gocache-trim`; `prune-ci-caches` retains newest 1 | 0.45 GB | Measured 0.36 GB (365 MB) clean pruned single-commit `go vet` + `golangci-lint` working set (#1523, #1576) |
| `golangci-lint-Linux-*` (`GOLANGCI_LINT_CACHE`) | `ci.yml` (`go-vet`) | Single `main`-only saver (`ci.yml:go-vet`); `prune-ci-caches` retains newest 1 | 0.02 GB | Measured ~1–2 MB/entry × 1 active generation (#1535, #1576) |
| `go-race-build-Linux-*` (`race` `GOCACHE`) | `ci.yml` + `nightly-flake.yml` (`go-app`, `go-drive`, `go-rest`) | Single `main`-only saver (`ci.yml:go-app`, `matrix.slice == 1`) with `scripts/gocache-trim`; `prune-ci-caches` retains newest 1 | 0.35 GB | Measured ~0.22–0.28 GB pruned single-commit working set × 1 active generation (#1523, #1576) |
| `go-webui-build-Linux-*` (`webui` `GOCACHE`) | `ci.yml` + `nightly-flake.yml` (`build-binaries`) | Single `main`-only saver (`ci.yml:build-binaries`) with `scripts/gocache-trim`; `prune-ci-caches` retains newest 1 | 0.25 GB | Measured ~0.16–0.20 GB pruned single-commit working set × 1 active generation (#1523, #1576) |
| `vps-edge-go-trimpath-webui-Linux-*` (`vps-edge-build` `GOCACHE`) | `ci.yml` (`vps-edge-build`) | Single `main`-only saver (`ci.yml:vps-edge-build`) with `scripts/gocache-trim`; `prune-ci-caches` retains newest 1 | 0.15 GB | Measured ~0.11 GB pruned single-commit working set × 1 active generation (#1561, #1569, #1576) |
| `setup-go-macOS-*` (built-in `setup-go`) | macOS Go jobs (`ci.yml:drive-macos-checks`, `nightly-flake.yml:drive-macos-checks`, `mobile-e2e.yml:maestro-ios`) | Immutable `go.sum` key (`actions/setup-go@v6`); `prune-ci-caches` retains newest 1 | 0.45 GB | Measured 0.40 GB (409 MB); 1 shared immutable macOS entry per `go.sum` |
| Rust / Cargo (`Swatinem/rust-cache@v2`: `drive` + desktop tray `drive/tray/src-tauri`) | `ci.yml`, `nightly-flake.yml`, `drive-compat.yml` | Workspace-pruned Cargo cache (`Swatinem/rust-cache@v2`); `prune-ci-caches` retains newest 1 | 1.50 GB | Measured 1.47 GB (1,506 MB) for core Drive + desktop tray Tauri (#1526) |
| Docker BuildKit GHA (`scope=release-amd64`) | `release.yml` (`image-amd64`) | Release tags / manual dispatches (`mode=max`, 7-day TTL) | 0.75 GB | Native `linux/amd64` release image layers (#1519) |
| Docker BuildKit GHA (`scope=release-arm64`) | `release.yml` (`image-arm64`) | Release tags / manual dispatches (`mode=max`, 7-day TTL) | 0.75 GB | Native `linux/arm64` release image layers (#1519) |
| Docker BuildKit GHA (`push-relay-release.yml`) | `push-relay-release.yml` | Push-relay release tags (`mode=max`, 7-day TTL) | 0.15 GB | Small static Go push-relay image layers |
| Docker BuildKit GHA (`updates-release.yml`) | `updates-release.yml` | Updates server release tags (`mode=max`, 7-day TTL) | 0.08 GB | Tiny stdlib-only scratch `outpost-updates` image layers (#1556, #1569) |
| npm (`web/package-lock.json`, Linux) | `ci.yml`, `nightly-flake.yml`, `nightly-perf.yml`, `release.yml` | Lockfile-keyed (`actions/setup-node@v6` `cache: npm`) | 0.15 GB | Measured 0.13 GB (134 MB); single shared web npm cache on Linux |
| `npm-web-Linux-*` (`~/.npm`, containerized Playwright E2E) | `ci.yml`, `nightly-flake.yml` (`e2e`) | Single `main`-only saver (`ci.yml:e2e`, `matrix.slice == 1`); other shards & nightly restore-only; `prune-ci-caches` retains newest 1 | 0.15 GB | Measured 0.13 GB (135 MB); lockfile-keyed web npm cache for containerized Playwright shards (#1521, #1576) |
| npm (`mobile/package-lock.json`, Linux + macOS) | `ci.yml`, `nightly-flake.yml`, `mobile-e2e.yml`, `mobile-release.yml`, `release.yml` | Lockfile-keyed (`actions/setup-node@v6` `cache: npm`) | 0.55 GB | Measured 0.52 GB (~272 MB Linux + ~260 MB macOS), shared across `ci.yml` and `mobile-e2e.yml` (#1576) |
| Android Gradle (`setup-java` `cache: gradle`) | `ci.yml`, `nightly-flake.yml`, `mobile-dogfood.yml`, `mobile-e2e.yml`, `mobile-release.yml` | Gradle dependency key (`actions/setup-java@v5`); `prune-ci-caches` retains newest 1 | 1.45 GB | Measured 1.41 GB (1,449 MB) across Android Expo/RN modules and unit tests (#1576) |
| CocoaPods downloads (`cocoapods-macOS-*`) | `mobile-e2e.yml` (`maestro-ios`) | Native-input hash outside `mobile/ios/` (`actions/cache@v6`); `prune-ci-caches` retains newest 1 | 0.25 GB | Measured 0.17 GB (172 MB) for `~/Library/Caches/CocoaPods` + trunk specs (#1518, #1576) |
| Maestro CLI (`maestro-cli-*`) | `mobile-e2e.yml` (`maestro-android`, `maestro-ios`) | Pinned `MAESTRO_VERSION` (`actions/cache@v6`); `prune-ci-caches` retains newest 1 | 0.15 GB | Linux + macOS CLI archives |
| Playwright headless-shell (`playwright-Linux-*`) | `nightly-perf.yml` (`web-perf` only) | Lockfile-keyed (`actions/cache@v6`, `main` nightly); `prune-ci-caches` retains newest 1 | 0.18 GB | Retired from `ci.yml` + `nightly-flake.yml` by #1521 |
| XcodeGen (`xcodegen-macos-*`) | `ci.yml`, `nightly-flake.yml` (`drive-macos-checks`) | Script-hash keyed (`actions/cache@v6`); `prune-ci-caches` retains newest 1 | 0.05 GB | Measured 5 MB (`~/.cache/outpost-xcodegen`) |
| Perf history (`perf-history-v1-main-*`) | `nightly-perf.yml` | Rolling `main`-only JSON history (`actions/cache/save@v6`); `prune-ci-caches` retains newest 1 | 0.01 GB | Tiny JSON time-series file |
| **Total (peak with active release Docker caches)** | **All workflows repo-wide** | **Bounded below 9.00 GB safety ceiling / 10.00 GB limit** | **8.19 GB** | **1.81 GB headroom below 10.00 GB cliff at peak (0.81 GB under 9.00 GB ceiling); 6.46 GB daily steady-state (3.54 GB headroom) when 7-day release Docker caches expire** |

## Retired & Deferred Caches

| Cache | Previous / Potential Footprint | Disposition | Spec Ref |
| --- | --- | --- | --- |
| Chromium headless-shell (`~/.cache/ms-playwright`, `playwright-Linux-*` in `ci.yml` and `nightly-flake.yml`) | ~0.35 GB (multi-generation PR/main churn) | **Retired (0.00 GB in `ci.yml` & `nightly-flake.yml`)** — replaced by the version-pinned official Microsoft Playwright container image (only `nightly-perf.yml` retains a single `main` entry above). | #1521 |
| Overlapping built-in `actions/setup-go` caches on Linux (`setup-go-Linux-*`) | ~0.47 GB (duplicate of `go-mod-Linux-*` plus stale frozen `GOCACHE`) after ~1.50–2.50 GB parallel shard churn was retired in #1523 | **Retired (0.00 GB)** — `cache: false` on every Linux `actions/setup-go` job repo-wide, restoring `go-mod-Linux-*` read-only (`ci.yml:go-vet` is the single `main`-only saver; `prune-ci-caches` deletes legacy `setup-go-Linux-*` entries). | #1523, #1576 |
| Combined `web` + `mobile` npm lockfile cache (`mobile-e2e.yml`) | ~0.66 GB (358 MB Linux + 316 MB macOS, plus 674 MB PR churn whenever either lockfile changed) | **Retired (0.00 GB)** — `mobile-e2e.yml` now keys `actions/setup-node@v6` on `mobile/package-lock.json` alone so it reuses `ci.yml`'s existing Linux and macOS mobile npm caches with zero duplicate cache keys. | #1576 |
| Xcode DerivedData (`mobile-e2e.yml:maestro-ios`) | ~2.50–3.50 GB | **Deferred (0.00 GB)** — would push peak footprint past the 10.00 GB GitHub eviction cliff; deferred until benchmarked within budget. | #1518 |
