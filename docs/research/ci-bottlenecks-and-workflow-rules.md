# Research: CI Bottlenecks, Redundant Builds, Shard Imbalance & Workflow Rules

- **Ticket**: [#1488](https://github.com/tumbleweedlabs/outpost/issues/1488) (parent map [#1487](https://github.com/tumbleweedlabs/outpost/issues/1487))
- **Repository snapshot**: `tumbleweedlabs/outpost` at `origin/main` (`d1596058`)
- **Primary sources inspected**:
  - Workflows: `.github/workflows/ci.yml`, `.github/workflows/mobile-e2e.yml`, `.github/workflows/release.yml`, `.github/workflows/nightly-flake.yml`, `.github/workflows/drive-compat.yml`
  - Build & test plumbing: `Makefile`, `scripts/go-test-shard`, `scripts/pre-pr`, `scripts/build-release`, `Dockerfile`, `web/playwright.config.ts`, `web/vite.config.ts`, `web/embed_production.go`, `web/scripts/check-licenses.mjs`, `web/scripts/export-licenses.mjs`, `cmd/outpost-notices/collect.go`, `drive/ci/10-packaging.sh`, `drive/ci/linux-test-env.sh`, `drive/ci/Dockerfile`, `drive/ci/07-tray-ui.sh`, `drive/macos/ci/01-macos-build-and-test.sh`, `packages/design-tokens/scripts/generator-core.mjs`
  - Branch protection: GitHub Repository Ruleset `28286606` (`Protect default branch`)
  - Live GitHub Actions runs & logs:
    - `ci.yml` 5-run baseline: `52058795692` (push `main`), `52058005677` (PR `fixes/v1.0.6`), `52018686606` (push `main`, docs-only), `52018342588` (push `main`), `52017175372` (PR `spec/489`, mobile native active)
    - `ci.yml` active Drive runs: `51959770843`, `51905191937`, `51865032796`
    - Playwright per-shard JSON reports: artifacts `ci-e2e-report-{1..10}` from run `52058795692`
    - `mobile-e2e.yml`: `51931777987` (nightly), `52058005675` (PR `fixes/v1.0.6`)
    - `release.yml`: `52031612651` (`v1.0.5`)
    - `nightly-flake.yml`: `51925652352`
    - `drive-compat.yml`: `51938227653`

---

## Executive Summary

A typical green `ci.yml` run takes **9.7 min wall-clock** (range **7.8–11.8 min**; **17.4–20.5 min** when Drive Linux runs) and consumes **114–127 runner-minutes** (**140–150 runner-minutes** with Drive active). Even a docs-only change (`52018686606`, touching only `docs/releases/v1.0.5.md` and `CHANGELOG.md`) burns **9.3 min wall / 113.8 runner-minutes** because 26 of 29 jobs run unconditionally on every PR and push.

Five structural bottlenecks account for almost all avoidable wall-clock time and runner-minute burn:

1. **12x Go binary builds + 13x Vite builds + 10x `apt-get` runs per `ci.yml` run**: Every one of the 10 `e2e` shards independently runs `npm ci`, `playwright install --with-deps` (`apt-get`), `vite build`, and compiles 5 Go binaries (including `outpost-fakes3`, which Playwright never calls). `contract-checks` builds `cmd/outpost` twice with incompatible `CGO_ENABLED` flags and runs Vite 3 times (`build-binary`, `check-licenses`, `check-notices`). `mobile-checks` compiles all 5 Go binaries yet again. Worse, `playwright install --with-deps` hits Ubuntu mirror throttling stochastically (`e2e (2/10)` in `52058795692` spent **6m05s** downloading 22.2 MB, single-handedly inflating wall-clock to **11m29s**).
2. **Severe alphabetical sharding skew in both `go-rest` (3.94x) and `e2e` (2.1x)**:
   - `scripts/go-test-shard` round-robins 70 sorted packages across 4 shards and accidentally lands **all 4 slowest packages** (`internal/mail` 244.9s, `internal/syncconn` 169.5s, `internal/backup` 163.6s, `internal/contacts` 162.3s) plus `#9` and `#12` into **`go-rest (3/4)`** (**934.5s** package-CPU vs **237.1s** on shard 2/4). LPT duration-packing flattens all 4 shards to **470–471s** (1.00x), cutting peak `go-rest` wall-clock by **~2.5–3.3 min**.
   - Playwright's `--shard=i/10` splits 771 tests alphabetically by count, placing `settings.e2e.ts` (**449.3s** CPU) adjacent to `notes.e2e.ts` (**232.6s** CPU) inside **`e2e (8/10)`** (**333.7s** Playwright wall vs **159.4s** on shard 1/10). LPT file-level packing flattens all 10 shards to **236.0–238.2s** (spread drops from 174.3s to **2.2s**, **-95.5s** wall).
3. **`drive-checks` rebuilds a Docker image and Rust workspace from scratch inside `10-packaging.sh` (10m18s)**: Because `ubuntu-latest` lacks `nfpm`/`rpm`/`mksquashfs`/`libkf6kio-dev`, `drive/ci/10-packaging.sh:26-34` triggers `drive/ci/linux-test-env.sh`, which runs a 279s `docker build` (including 101s compiling `cargo-deny` from source) and recompiles `outpost-drive` + `outpost-drive-ui` inside an uncached Docker volume (178s). Meanwhile, `drive/tray/src-tauri` is omitted from `Swatinem/rust-cache@v2` (`ci.yml:459`), adding another 185s in `07-tray-ui.sh`.
4. **No centralized PR path filtering (and macOS runners boot only to exit early)**: `go-*`, `contract-checks`, `e2e` (x10), and `mobile-checks` run on every PR regardless of changed files. Meanwhile, `mobile-native-tests` (`macos-26`) and `drive-macos-checks` (`macos-15`) allocate macOS runners and clone full git history (`fetch-depth: 0`) on **every PR** just to run a 2-second `git diff` and skip. When `mobile-native-tests` is active, it runs Android Gradle JVM unit tests **serially on `macos-26`** after 6 Swift packages instead of in parallel on `ubuntu-latest`.
5. **Uncached native builds in `mobile-e2e.yml` (42–52 min wall)**: Every run executes `expo prebuild --clean`, builds default multi-ABI Android Release APKs (~19m15s) for an `x86_64`-only emulator, and runs cold iOS `pod install` + `xcodebuild Release` (**31m52s–38m03s**) with zero CocoaPods/DerivedData/RN-tarball caching.

### Quantified Savings Summary (Free GitHub-Hosted Runners, Zero Tests Removed)

| Scenario | Current Wall | Current Runner-Min | Projected Wall | Projected Runner-Min | Savings (Wall / Min) |
|---|---:|---:|---:|---:|---|
| **Full-stack PR / `main` push** (`ci.yml`, no Drive) | 9.7m med (11.8m max) | ~115m | **~5.0–5.5m** | **~82–90m** | **-45–50% wall / -25% min** |
| **Docs-only PR** (`ci.yml`) | 9.3m | 113.8m | **~0.5–1.0m** | **~1–2m** | **-90% wall / -98% min** |
| **Go-only PR** (non-OpenAPI/non-Drive) | 9.7m | ~115m | **~4.5–5.0m** | **~40–48m** | **-50% wall / -60% min** |
| **Web-only PR** (non-appearance tokens) | 9.7m | ~115m | **~5.0–5.5m** | **~52–60m** | **-45% wall / -50% min** |
| **Mobile-only PR** (JS/TS only) | 9.7m | ~115m | **~3.5–4.5m** | **~6–8m** | **-58% wall / -93% min** |
| **Drive Linux + macOS PR** (`ci.yml` + Drive) | 19.6m | ~145m | **~7.5–9.0m** | **~45–65m** | **-55–60% wall / -60% min** |
| **`mobile-e2e.yml`** (Android + iOS Maestro) | 42–52m | 69–79m | **~16–22m** | **~28–38m** | **-55–60% wall / -52% min** |
| **`nightly-flake.yml`** | 20.9m | 230.9m | **~11–13m** | **~170–185m** | **-40% wall / -23% min** |

---

## 1. Where Wall-Clock Time and Runner Minutes Actually Go

### 1.1 `ci.yml` 5-Run Baseline + Active Drive Runs

Measured across 5 recent green `ci.yml` runs (`52058795692`, `52058005677`, `52018686606`, `52018342588`, `52017175372`) plus 3 recent runs with active `drive-checks` / `drive-macos-checks` (`51959770843`, `51905191937`, `51865032796`):

| Run ID | Trigger / Scope | Wall-Clock | Total Runner-Min | Linux Min | macOS Min | Critical-Path Job |
|---|---|---:|---:|---:|---:|---|
| `52058795692` | `push` `main` | **11m46s** (706s) | 118.6m | 118.3m | 0.3m | `e2e (2/10)` (11m29s — apt stall) |
| `52058005677` | `pull_request` (`fixes/v1.0.6`) | **7m46s** (466s) | 113.6m | 113.3m | 0.3m | `e2e (8/10)` (7m34s) |
| `52018686606` | `push` `main` (**docs-only**) | **9m20s** (560s) | 113.8m | 113.5m | 0.3m | `e2e (8/10)` (9m09s) |
| `52018342588` | `push` `main` | **9m40s** (580s) | 115.6m | 115.3m | 0.3m | `e2e (8/10)` (9m16s) |
| `52017175372` | `pull_request` (`spec/489`, native active) | **10m34s** (634s) | 127.2m | 116.8m | 10.4m | `mobile-native-tests` (10m06s) |
| `51865032796` | `ci.yml` (Drive Linux + macOS active) | **19m36s** (1,176s) | ~145m | ~139m | ~5.6m | `drive-checks` (19m36s) |

Per-job duration distribution across the 5-run baseline (seconds, wall-clock from job start to completion):

| Job (`ci.yml`) | Runner | Shards | Min | Median | Max | Median Total Runner-Min | Share of ~115m Baseline |
|---|---|---:|---:|---:|---:|---:|---:|
| `e2e` (all 10 shards) | `ubuntu-latest` | 10 | 238s (`1/10`) | 262s–454s | 689s (`2/10`) / 556s (`8/10`) | **~60.5m** | **~52.6%** |
| `go-app` | `ubuntu-latest` | 4 | 191s | 214s–309s | 342s | **~17.3m** | **15.0%** |
| `go-rest` | `ubuntu-latest` | 4 | 137s (`2/4`) | 165s–**371s** (`3/4`) | **459s** (`3/4`) | **~15.5m** | **13.5%** |
| `mobile-checks` | `ubuntu-latest` | 1 | 426s | **461s (7m41s)** | 535s | **7.7m** | **6.7%** |
| `go-drive` | `ubuntu-latest` | 2 | 161s | 172s / 209s | 243s | **6.4m** | **5.5%** |
| `contract-checks` | `ubuntu-latest` | 1 | 209s | **232s (3m52s)** | 316s | **3.9m** | **3.4%** |
| `go-vet` | `ubuntu-latest` | 1 | 146s | **176s (2m56s)** | 214s | **2.9m** | **2.5%** |
| `mobile-native-tests` | `macos-26` | 1 | 11s (skip) | 12s (skip) / **587s** (active) | 606s | 0.2m skip / **9.8m** active | — |
| `drive-checks` | `ubuntu-latest` | 1 | 9s (skip) | 12s (skip) / **1,159s** (active) | 1,229s | 0.2m skip / **19.3m** active | — |
| `drive-macos-checks` | `macos-15` | 1 | 10s (skip) | 14s (skip) / **315s** (active) | 323s | 0.2m skip / **5.3m** active | — |
| `all-go` / `all-contract` / `report-main-flakes` | `ubuntu-latest` | 3 | 6s | 10s each | 18s | ~0.5m | 0.4% |

### 1.2 Step-by-Step Breakdown of Every `ci.yml` Job

#### `go-vet` (`ci.yml:41-52`, `Makefile:216-218`) — Median 176s (2m56s)
Measured from `52058795692` (176s total):
- Setup (`checkout` + `setup-go@v6` cache hit): ~21s
- `go vet ./...`: **139.2s** (even on cache hit; see Section 2.2 on `setup-go` immutable `GOCACHE` keys)
- `go vet -tags=interop ./internal/mail/interop/...`: **12.0s**

#### `go-app` (4 shards, `ci.yml:54-69`, `Makefile:220-221`) — Median 214s–309s
Measured from `52058795692`:
- Setup (`checkout` + `setup-go`): ~18s
- `scripts/go-test-shard` discovery (`go test -race -gcflags='modernc.org/...=-d=checkptr=0' -list=. ./internal/app`): **44.9s–50.0s per shard** (~3.2 runner-min just compiling `./internal/app` 4 times with `-race` to list test names!)
- Test execution (`go test -race -count=1 -timeout 10m -run '<regex>' ./internal/app`): **142.5s–202.5s** wall per shard. Heavy single tests dominate tail latency: `TestRestoreOlderSchemaMigratesAndReconcilesOnNextStart` (**83.5s**, shard 1/4), `TestUpgradeFromV102HTTP` (**68.3s**, shard 1/4), `TestUpgradeFromV010AlphaHTTP` (**67.3s**, shard 4/4).

#### `go-drive` (2 shards, `ci.yml:71-86`, `Makefile:223-224`) — Median 172s / 209s
Measured from `52058795692`:
- Setup: ~18s
- `scripts/go-test-shard` `-list` compile with `-race`: **37.4s–50.7s per shard**
- Test execution: **140.1s** (shard 1/2) vs **152.1s** (shard 2/2). Shard 2/2 carries all 4 slowest upgrade tests (`TestDriveFTSTagsUpgradePreservesBodyAndBackfillsStandaloneMarkdown` = **122.4s**, `TestNotesUpgradeBackfillsMetadataSearchLinksAndPreviews` = **50.3s**, `TestDriveUpgradesPhaseZeroAndDiscoversPlainFiles` = **33.5s**, `TestDriveServiceHandlesPreMigrationSchemaWithoutDriveTagsTables` = **29.0s**).

#### `go-rest` (4 shards, `ci.yml:88-107`, `Makefile:226-227`) — Median 165s–371s (Max 459s)
Measured from `52058795692` (shard walls: `1/4` = 223s, `2/4` = **137s**, `3/4` = **426s**, `4/4` = 179s):
- Setup: ~18s
- Package listing (`go list ./...`): <2s (no test compile during listing)
- `go test -race -count=1 -timeout 10m <17–18 pkgs>`: Shard 3/4 runs **414s** wall (**934.5s** summed package-CPU) vs Shard 2/4's **126s** wall (**237.1s** summed package-CPU). Full root-cause analysis in Section 3.2.

#### `contract-checks` (`ci.yml:129-177`, `Makefile:377-390`) — Median 232s, Max 316s
Exact step breakdown from `52058795692` (316s total; `make ci-contract-checks` = 276s):

| Step inside `contract-checks` | Time (`52058795692`) | What It Actually Does |
|---|---:|---|
| Checkout + `setup-go` + `setup-node` + `npm --prefix web ci` | ~29s | Installs web dependencies (`web/package-lock.json` cached) |
| 15 shell/python script tests (`make -j4` at `Makefile:378`) | **47.5s** | Runs `scripts/*.test.sh`, `test-docker-compose-config`, etc. |
| `make check-openapi` (`Makefile:251-257`) | **102.8s** | `go run ./cmd/outpost openapi dump` (**56.5s**, cold `CGO_ENABLED=1` non-webui build!) + `check:api` (**1.6s**) + `tsc --noEmit` (**44.7s**) |
| `make check-config-docs` (`Makefile:260-262`) | **0.2s** | Verifies `docs/configuration.md` matches Go config schema |
| `npm --prefix web test` (Vitest) | **56.1s** | Web unit tests |
| `make build-binary` (`Makefile:126-135`) | **48.1s** | **Vite build #1** (**3.4s**) + `CGO_ENABLED=0 go build -tags webui ./cmd/outpost` (**40.7s** — invalidates earlier `CGO_ENABLED=1` build!) + 4 helper Go binaries (**4.0s**) |
| `make check-bundle` (`Makefile:316-317`) | **0.2s** | Checks gzip/raw bundle budgets against `web/build` |
| `make check-licenses` (`Makefile:264-273`) | **12.7s** | Downloads+builds `go-licenses@v2.0.1` via `go run` x2 (**9.2s**) + `web check:licenses` (**Vite build #2**, **3.3s**) + `mobile check:licenses` (**0.2s**) |
| `make check-notices` (`Makefile:275-277`) | **8.1s** | `go run ./cmd/outpost-notices check` -> runs `go install go-licenses@v2.0.1` **again** (`cmd/outpost-notices/collect.go:147`) + 6 `go-licenses report` runs + `export-licenses.mjs` (**Vite build #3**, ~3s) |
| `oasdiff breaking` (`ci.yml:162-177`) | **11.0s** | Installs/runs `oasdiff` against `api/openapi.json` (PRs only; skipped on `main` push) |

Notice that **`contract-checks` executes strictly serially** (`Makefile:379-389`), compiles `cmd/outpost` **twice** (`56.5s + 40.7s = 97.2s`), runs Vite **3 times**, and compiles/installs `go-licenses@v2.0.1` **twice**.

#### `e2e` (10 shards, `ci.yml:179-284`, `Makefile:442-446`) — Median 262s–454s, Max 689s
Exact per-step breakdown from `52058795692`:

| Step per `e2e` shard | Typical Shard | Worst Shard (`2/10`, apt stall) | Notes |
|---|---:|---:|---|
| Checkout + `setup-go` + `setup-node` | ~22s | ~23s | Repeated 10x |
| `npm --prefix web ci` | **4s** | 4s | Repeated 10x |
| Restore Playwright Chromium cache (`actions/cache@v5`) | ~5s | ~5s | Caches `~/.cache/ms-playwright`, NOT OS `apt` libs |
| `npx playwright install --with-deps chromium` (`apt-get`) | **15–28s** | **404s (6m44s)** | Runs `apt-get update && apt-get install` for 22.2 MB on **every shard**; mirror stall in `52058795692` added +6m05s to wall clock |
| `make ci-e2e` -> `build-binary` (`vite build` + 5 Go binaries) | **49.8s** (`vite` 2.5s + `outpost` **44.2s** + 4 helpers 3.1s) | 50s | Repeated 10x; includes `outpost-fakes3` which Playwright never executes |
| `npx playwright test --shard=i/10` | **159s (`1/10`) – 334s (`8/10`)** | 191s (`2/10`) | 2 workers (`PLAYWRIGHT_WORKERS: 2`), 77–78 tests/shard |
| Artifact upload (`e2e-i.playwright.json`) | ~3s | ~3s | Always runs |
| **Pre-test overhead per shard** | **~84s** | **~470s** | **14.0 runner-min normal / 20.5m on stall** |

#### `mobile-checks` (`ci.yml:286-313`) — Median 461s (7m41s), Max 535s
Runs **unconditionally on every PR and push**, strictly serially. Measured from `52058795692` (482s total):
- Checkout + `setup-go` + `setup-node`: ~24s
- `npm --prefix mobile ci` (1,397 packages): **23.2s**
- `test:node` + `tokens:check` + `check:licenses`: **1.9s**
- `npm --prefix mobile run typecheck` (`tsc --noEmit`): **32.0s**
- `npm --prefix mobile run lint` (`eslint --max-warnings 0 .`): **108.4s (1m48s)**
- `npm --prefix mobile test` (Jest, 234 suites / 2,484 tests): **160.6s (2m41s)**
- Build 5 Go binaries (`outpost`, `outpost-fakemail`, `outpost-push-relay`, `outpost-fakepush`, `outpost-fakes3` at `ci.yml:306-310`): **60.5s (1m01s)**
- `npm --prefix mobile run test:integration` (live TLS server integration suite): **58.9s**

Note: Running `typecheck`, `lint`, `jest`, and `test:integration` serially on a single 4-vCPU runner makes `mobile-checks` a **7m41s–8m55s** critical-path competitor even after `e2e` and `go-rest` are fixed! Splitting or parallelizing `lint` (108s) + `typecheck` (32s) alongside `jest` (161s) + `test:integration` (59s, consuming prebuilt Go binaries) drops `mobile-checks` wall-clock from **7m41s to ~3m00s–3m30s**.

#### `mobile-native-tests` (`ci.yml:315-391`, `macos-26`) — 12s skip / 568–606s (9.5–10.1m) active
Measured from `52017175372` (606s active):
- Checkout (`fetch-depth: 0`) + path check + `setup-node` + `setup-java` + `npm --prefix mobile ci`: **105s**
- 6 serial `swift test` package runs (`OutpostAuthStore`, `OutpostCrypto`, `OutpostTus`, `OutpostFileProvider`, `OutpostSharedStorage`, `OutpostNotificationContent`): **233s (3m53s)**
- `expo prebuild --platform android --clean` + Gradle `:testDebugUnitTest` across 6 Android modules: **213s (3m33s)**
- **Two major wastes**:
  1. On **every PR that does NOT touch mobile native code**, GitHub still allocates a `macos-26` runner, clones full git history, and exits after 11–14s (~0.2 macOS-min, billed at 10x Linux minute equivalent on paid plans and queueing on macOS pools).
  2. When active, **Android JVM unit tests (213s) run serially after Swift tests on `macos-26`** — they don't need macOS at all! Splitting Android unit tests onto a parallel `ubuntu-latest` job immediately cuts active native test wall-clock from **10m06s to ~5m40s** and saves **3.6 macOS runner-minutes per run**.

#### `drive-checks` (`ci.yml:393-498`, `ubuntu-latest`) — 12s skip / 1,046–1,229s (17.4–20.5m) active
Measured from `51959770843` (`job 160650137442`, **1,159s / 19m19s** total):

| Script / Step (`drive-checks`) | Time (`51959770843`) | Share | Root Cause of Cost |
|---|---:|---:|---|
| Checkout + Go/Rust/Node/apt + `rust-cache` | ~68s | 5.9% | Installs FUSE/GTK/Qt/KF6 packages via `apt-get` |
| **`drive/ci/10-packaging.sh`** | **618.3s (10m18s)** | **53.3%** | Host lacks `nfpm`/`rpm`/`mksquashfs`/`libkf6kio-dev` -> calls `linux-test-env.sh` -> **279s cold `docker build`** (incl. **100.8s** `cargo install cargo-deny` from source) + **178s uncached Rust rebuild** (`outpost-drive` 65s + `outpost-drive-ui` 113s) inside Docker! |
| **`drive/ci/07-tray-ui.sh`** | **185.3s (3m05s)** | **16.0%** | `drive/tray/src-tauri` is a separate Cargo workspace **omitted from `Swatinem/rust-cache@v2`** (`ci.yml:459`: `workspaces: drive -> target`) -> compiles Tauri from scratch (**81.1s**) + `cargo deny --locked check` (**102.4s**) |
| `drive/ci/01-core.sh` | 70.4s | 6.1% | Rust unit/live tests + first `go build ./cmd/outpost` (~30s) |
| `drive/ci/09-dolphin.sh` | 42.5s | 3.7% | CMake/Qt6/KF6 KIO plugin build + tests |
| `drive/ci/10-rust-checks.sh` | 42.3s | 3.6% | `rustfmt`, `clippy`, `cargo deny` |
| `drive/ci/02-fuse.sh` | 29.1s | 2.5% | FUSE3 integration tests (`go build` hits local GOCACHE) |
| `drive/ci/03-cli.sh` | 24.6s | 2.1% | CLI integration tests |
| `drive/ci/03-daemon.sh` | 14.9s | 1.3% | Daemon lifecycle tests |
| `drive/ci/12-strata.sh` | 14.2s | 1.2% | Strata overlay tests |
| All other 7 scripts (`13-desktop-qa`, `06-tray-host`, `11-compat`, `05-folio`, `04-omarchy`, `20-live-auth`, `08-nautilus`) | 30.7s | 2.6% | Fast checks (1.4s–9.2s each) |

#### `drive-macos-checks` (`ci.yml:500-585`, `macos-15`) — 14s skip / 306–323s (5.1–5.4m) active
Measured from `51865032796` (323s active; `drive/macos/ci/01-macos-build-and-test.sh` = 289s):
- Checkout (`fetch-depth: 0`) + path check + Go setup: ~34s
- Builds `outpost` + `outpost-fakes3` + `swift test` (~145s) + XcodeGen + `xcodebuild build-for-testing` + `test-without-building` (~144s).
- Like `mobile-native-tests`, boots a `macos-15` runner on **every PR** just to skip via `git diff`.

---

### 1.3 Other Workflows

#### `mobile-e2e.yml` (`51931777987` nightly & `52058005675` PR) — 42–52m Wall / 69–79 Runner-Min
| Job | Runner | Nightly (`51931777987`) | PR (`52058005675`) | Breakdown |
|---|---|---:|---:|---|
| `Maestro E2E (Android KVM)` | `ubuntu-latest` | **26m40s** (1,600s) | **26m59s** (1,619s) | Setup + web/go build (**82s**; `web/package-lock.json` NOT cached!) + **Android Release APK build (`expo prebuild --clean` + `assembleRelease`) = 19m15s (1,155s)** + Maestro run (**5m12s**) |
| `Maestro E2E (iOS Simulator)` | `macos-15` | **52m02s** (3,122s) | **41m56s** (2,516s) | Setup + web/go build (**49s**) + **iOS Simulator Release build = 31m52s–38m03s (1,912–2,283s)**: zero CocoaPods/DerivedData/RN-tarball cache -> 6 RN prebuilt tarball misses + 3m00s `pod install` + ~35m cold `xcodebuild Release` + Maestro run (**11m50s**) |
| **Total** | | **52m23s wall / 78.9m** | **42m09s wall / 69.1m** | **73% of Android time & 73–76% of iOS time is uncached native app compilation** |

Key observations in `mobile-e2e.yml`:
- `mobile-e2e.yml:196-206` runs `npx expo prebuild --platform android --clean` and `./gradlew assembleRelease` without restricting `-PreactNativeArchitectures=x86_64`, compiling native C++/JNI libraries (`hermes`, `react-native-reanimated`, `expo-sqlite`, etc.) for **all 4 default ABIs** (`armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64`) even though the KVM emulator at `mobile-e2e.yml:222` is strictly `arch: x86_64`!
- `mobile-e2e.yml:326-349` runs `npx expo prebuild --platform ios --clean` + `pod install` + `xcodebuild -configuration Release` with **no cache** for `~/Library/Caches/CocoaPods`, `mobile/ios/Pods`, Xcode DerivedData, or React Native prebuilt tarballs, and compiles `Release` optimization (`-O`) for an E2E simulator smoke binary.
- Both jobs run `npm --prefix web ci` + `vite build` + `go build -tags webui ./cmd/outpost` + helper binaries (`mobile-e2e.yml:154-174, 307-324`), yet `setup-node` only caches `mobile/package-lock.json` (`mobile-e2e.yml:125, 294`), leaving `web/` npm downloads uncached.

#### `release.yml` (`52031612651`, tag `v1.0.5`) — 9m23s Wall / 21.0 Runner-Min
| Job | Duration | Notes |
|---|---:|---|
| **`Build multi-arch Docker image`** | **7m14s** | **Critical path**. `Dockerfile` uses `--platform=$BUILDPLATFORM` for Go/web/llama stages, but the final `FROM debian:trixie-slim` runs `apt-get install ffmpeg libvips-tools poppler-utils ...` under **QEMU arm64 emulation** (`build-push-action` = 6m47s). |
| `binaries` | 3m36s | Runs `scripts/build-release` + `make check-licenses` + `make check-notices` (**3 Vite builds** + 2 `go-licenses` installs, `release.yml:136-160`). |
| `interop` | 2m55s | Docker-backed IMAP/SMTP/CalDAV/CardDAV interop tests |
| `load-gate` | 2m00s | Load-test performance gate |
| `upgrade-drill` | 1m19s | Live version upgrade drill |
| `packaging` (`.deb`, `.rpm`, Homebrew) | 55s / 55s / 21s | 3 parallel jobs gated by `packaging-passed` (`EXPECTED: 3`) |
| `mobile-compat` / `vuln-scan` | 37s / 33s | Fast security & API compat checks |

#### `nightly-flake.yml` (`51925652352`) — 20m52s Wall / 230.9 Runner-Min
- Consumes **225.8 Linux min + 5.1 macOS min**.
- Mirrors `ci.yml`'s exact bottlenecks at higher repeat counts (`-count=2` on Go, `--repeat-each=2` on Playwright):
  - Critical path: `drive-checks` (**20m29s** — same `10-packaging.sh` Docker rebuild), followed by `e2e (10/10)` (**16m52s**) and `go-rest (3/4)` (**10m38s** vs **4m27s** on `4/4`).
  - Repeats the same 10x `npm ci` + `playwright install --with-deps` + Go/Vite build overhead as `ci.yml`.

#### `drive-compat.yml` (`51938227653`) — 1m46s Wall / 2.3 Runner-Min
- Leanest workflow: `current-self-test` = **1m45s**; `drive-edge` (12s) and `server-edge` (9s) currently short-circuit because no Drive-capable server tag or `drive-v*` tag exists yet (`drive-compat.yml:91-96, 170-175`).

---

## 2. Redundant Work & Build-Once Opportunities

### 2.1 Quantified Redundancy Inventory per `ci.yml` Run

| Repeated Work | Current Count / Run | Measured Cost | Why It Happens |
|---|---:|---:|---|
| **`go build` of `cmd/outpost`** | **13x** (10x `e2e`, 2x `contract-checks`, 1x `mobile-checks`; +6x in `drive-checks`) | **~9.8 runner-min** (10x 44.2s + 56.5s + 40.7s + ~52s) | `Makefile:442` (`ci-e2e: build-binary`), `ci.yml:306-310`, `Makefile:253` (`go run`) vs `Makefile:130` (`CGO_ENABLED=0 -tags webui`) |
| **`go build` of 4 helper binaries** (`outpost-fakemail`, `outpost-push-relay`, `outpost-fakepush`, `outpost-fakes3`) | **12x** (10x `e2e`, 1x `contract-checks`, 1x `mobile-checks`) | **~0.8 runner-min** | Note: **`outpost-fakes3` is never used by Playwright E2E** — `web/e2e/s3-fixture.ts:1-45` uses an in-process Node HTTP mock! (`mobile/tests/integration/` DOES use all 5.) |
| **`vite build` (`web/build`)** | **13x** (10x `e2e`, 3x `contract-checks`) | **~0.6 runner-min** | `Makefile:127` + `web/scripts/check-licenses.mjs:49` + `web/scripts/export-licenses.mjs:19` |
| **`npm --prefix web ci`** | **11x** (10x `e2e`, 1x `contract-checks`) | **~0.8 runner-min** | Repeated in every `e2e` shard |
| **`playwright install --with-deps chromium` (`apt-get`)** | **10x** (every `e2e` shard) | **~3.5–4.0 runner-min** normal; **+6.5m wall spike** on mirror stall | `Makefile:195` (`preflight-setup`) / `ci.yml:222-224` reinstalls OS libraries via `apt-get` on every shard |
| **`go-licenses@v2.0.1` download + compile** | **2x** (inside `contract-checks`, also 2x in `release.yml`) | **~12s** | `Makefile:266-267` (`go run`) + `cmd/outpost-notices/collect.go:147` (`go install` into throwaway `tmpDir`) |
| **`go test -race -list=.` binary compilation** | **6x** (4x `go-app`, 2x `go-drive`) | **~4.6 runner-min** | `scripts/go-test-shard:73` runs `go test $GO_RACE_FLAGS -list=.` independently in every shard before running tests |
| **`drive/ci/10-packaging.sh` Docker image + Rust rebuild** | **1x** (when Drive runs) | **~8.5–9.0 runner-min** (279s Docker + 178s Rust + 101s `cargo-deny`) | `drive/ci/10-packaging.sh:26-34` triggers uncached `linux-test-env.sh` because host lacks `nfpm`/`rpm`/`mksquashfs`/`libkf6kio-dev` |
| **`drive/tray/src-tauri` uncached Cargo workspace** | **1x** (when Drive runs) | **~2.5 runner-min** | `ci.yml:459` caches `drive -> target` only, omitting `drive/tray/src-tauri -> target` |

**Total directly avoidable redundant work in a standard `ci.yml` run**: **~16–22 Linux runner-minutes** (plus **~11 runner-minutes** when `drive-checks` runs), and **up to +6.5 minutes of stochastic wall-clock tail latency** from `apt-get` mirror stalls.

### 2.2 Root Cause of Slow Go Compiles (`44s` `go build`, `139s` `go vet`) Despite `setup-go` Cache Hits

Every Go job logs `Cache hit` from `actions/setup-go@v6`, yet `go vet ./...` still takes **139s** and `go build -tags webui ./cmd/outpost` takes **44s**. Two mechanics combine to defeat `GOCACHE`:

1. **Immutable `go.sum`-only cache key**: `actions/setup-go@v6` hashes `go.sum` to build its cache key. Once `GOCACHE` + `GOMODCACHE` are saved the first time `go.sum` changes, **subsequent runs never update that cache entry** (GitHub Actions caches are immutable). Every edit to `internal/*` misses the frozen `GOCACHE` and recompiles from scratch on every job.
2. **Incompatible build-flag cache keys across jobs**:
   - `go-vet`: default `CGO_ENABLED=1`
   - `go-app` / `go-drive` / `go-rest`: `-race -gcflags='modernc.org/sqlite/lib=-d=checkptr=0' ...` (`Makefile:206`)
   - `contract-checks` step 1 (`go run ./cmd/outpost openapi dump`): default `CGO_ENABLED=1`, no `webui` tag
   - `contract-checks` step 2 & `e2e`: `CGO_ENABLED=0 -tags=webui`
   - `mobile-checks`: default `CGO_ENABLED=1`, no `webui` tag
   Because Go's build cache key includes `CGO_ENABLED`, build tags, `-race`, and `-gcflags`, none of these builds can reuse one another's object files.

**Fix**:
- In `contract-checks` and `mobile-checks`, reuse the single `CGO_ENABLED=0 -tags=webui` `outpost` binary from a `build-test-bins` job (`./bin/outpost openapi dump` works identically and eliminates the **56.5s** `go run` + **40.7s** rebuild in `contract-checks` and the **60.5s** rebuild in `mobile-checks`, since mobile integration tests only hit `/api/v1/*` and `/dav/*`!).
- Use rolling-key `actions/cache@v5` for `GOCACHE` keyed by `go-build-<os>-<job-profile>-${{ hashFiles('go.sum') }}-${{ github.sha }}` with `restore-keys: go-build-<os>-<job-profile>-${{ hashFiles('go.sum') }}-` (seeded on `main` pushes), separating `vet`, `race`, and `webui` build profiles.

### 2.3 Comparing Build-Once, Container, and Caching Options

All options stay **100% free for OSS on GitHub-hosted runners**:

| Option | Target Bottleneck | Setup / Runtime Cost | Savings (`ci.yml`) | Pros | Cons / Trade-offs |
|---|---|---|---|---|---|
| **A. `build-test-bins` job + `upload-artifact@v7`** | 12x Go builds + 11x Vite builds | ~55s build + 3s upload (~35–45 MB tar.zst); ~3s download x 12 jobs | **-8.5 to -9.5 runner-min**; removes Go toolchain from `e2e` & `mobile-checks` | Simple, zero external registry, exact SHA match, works on forks, also feeds `contract-checks` & `mobile-checks` | Adds ~55s upfront dependency edge before `e2e`/`mobile-checks` start — **net wall-clock win** only when `e2e` + `mobile-checks` each drop >55s (true: `e2e` drops ~84s setup + ~95s sharding = **-179s**; `mobile-checks` drops 60.5s Go build + lint/jest split!). |
| **B. Official Playwright container (`mcr.microsoft.com/playwright:v1.65.1-noble`)** | 10x `playwright install --with-deps` (`apt-get` + Chromium) | ~12–18s container pull (cached on GH runners for popular MCR tags, or ~25s cold) | **-3.5 to -4.0 runner-min** normal; **eliminates +6.5m apt-mirror tail cliff** | Maintained by Microsoft, version-pinned to match `web/package.json` (`@playwright/test`), bundles Chromium + OS deps + Node; with Option A, `e2e` shards need **neither `setup-go` nor `apt-get`** | Must bump image tag in sync with `@playwright/test` version (trivial script/renovate check). |
| **C. Prebuilt GHCR CI image (`ghcr.io/tumbleweedlabs/outpost-drive-ci`)** | `drive/ci/10-packaging.sh` 279s `docker build` + `drive-checks` apt installs | Built only when `drive/ci/Dockerfile` changes; ~15s `docker pull` | **-6 to -9 runner-min** and **-8 to -10m wall** on Drive PRs/nightly | Reuses existing `drive/ci/Dockerfile`; eliminates 101s `cargo-deny` compile every run; pairs cleanly with mounting host `CARGO_TARGET_DIR` | Requires a small image-publish workflow triggered on `drive/ci/Dockerfile` changes to `main` (fallback to local build on forks). |
| **D. Host-install `nfpm` + `rpm` + `squashfs-tools` + AppImage runtime in `drive-checks`** | `drive/ci/10-packaging.sh` Docker fallback | ~8–12s (`apt-get` + 2 curl tarballs with SHA-256) | **-8.5 runner-min** and **-9m wall** on Drive PRs/nightly | Zero GHCR maintenance, works identically on forks, automatically reuses `Swatinem/rust-cache@v2` (`drive/target` + `drive/tray/src-tauri/target`)! | Slightly diverges from local `linux-test-env.sh` Docker harness (still keeps `linux-test-env.sh` working for macOS contributors). |
| **E. Single Vite license manifest + pre-installed `go-licenses`** | 3x Vite builds + 2x `go-licenses` downloads in `contract-checks` & `release.yml` | 0s extra | **-20s** in `contract-checks` & `release.yml` | Emit `third-party-licenses.json` during the single `npm run build` (or share between `check-licenses.mjs` & `export-licenses.mjs`); install `go-licenses` once in `GOBIN` | Tiny refactor of `web/scripts/{check,export}-licenses.mjs` and `cmd/outpost-notices/collect.go`. |
| **F. `mobile-e2e.yml` ABI scoping + native caches** | 19m15s Android + 38m03s iOS cold builds | ~15s cache restore | **-10 to -12m Android wall**, **-18 to -24m iOS wall** | `-PreactNativeArchitectures=x86_64` alone cuts Android C++/JNI compile ~60–70%; caching CocoaPods + `ios/Pods` + Xcode DerivedData (keyed on native files/lockfile) + `web/package-lock.json` cuts iOS build dramatically | Must key DerivedData/Pods caches strictly on `mobile/package-lock.json`, `mobile/app.config.ts`, `mobile/plugins/**`, `mobile/modules/**` so native edits never use stale pods. |

**Recommendation**: Combine **A + B + D (or C) + E + F**. Specifically, **Option A + Option B** transforms each `e2e` shard into: pull Playwright container -> checkout -> download 35 MB prebuilt binaries+`web/build` -> `npm --prefix web ci` (or cache `web/node_modules`) -> run Playwright (~25s total overhead instead of 84–470s!). And **Option D** (plus adding `drive/tray/src-tauri -> target` to `Swatinem/rust-cache@v2`) cuts `drive-checks` by **~10–11 minutes** immediately without needing GHCR registry plumbing.

---

## 3. Shard Imbalances & Duration-Based Sharding Strategies

### 3.1 `e2e` (10 Shards): Two Distinct Root Causes

Downloaded and parsed all 10 Playwright JSON reports (`ci-e2e-report-{1..10}/e2e-{1..10}.playwright.json`) from green `main` run `52058795692` (**771 tests across 122 spec files**, total summed test CPU = **4,734.6s**):

| Shard | Spec Files | Tests | Summed Test-CPU | Playwright Wall (2 workers) | Full Job Wall (`52058795692`) | Avg s/Test | Notable Heavy Specs in Shard |
|---|---:|---:|---:|---:|---:|---:|---|
| `1/10` | 19 | 78 | **301.3s** | **159.4s (2m39s)** | 238s (3m58s) | 3.86s | `account.e2e.ts`..`calendar-drag.e2e.ts` |
| `2/10` | 12 | 77 | 364.8s | 191.2s (3m11s) | **689s (11m29s)** | 4.74s | **+404s `apt-get` mirror stall** |
| `3/10` | 15 | 77 | 462.7s | 240.3s (4m00s) | 328s (5m28s) | 6.01s | `drive-*.e2e.ts` |
| `4/10` | 14 | 77 | 501.4s | 258.7s (4m19s) | 341s (5m41s) | 6.51s | `drive-*.e2e.ts` |
| `5/10` | 14 | 77 | 510.2s | 263.1s (4m23s) | 346s (5m46s) | 6.63s | `mail-*.e2e.ts` |
| `6/10` | 12 | 77 | 455.9s | 235.9s (3m56s) | 320s (5m20s) | 5.92s | `mail-*.e2e.ts` |
| `7/10` | 10 | 77 | 491.8s | 254.0s (4m14s) | 339s (5m39s) | 6.39s | `mail-*.e2e.ts`..`notes.e2e.ts` |
| **`8/10`** | **8** | **77** | **650.6s** | **333.7s (5m34s)** | **424s (7m04s)** | **8.45s** | **`notes.e2e.ts` (232.6s) + `settings.e2e.ts` (449.3s) overlap!** |
| `9/10` | 9 | 77 | 531.3s | 274.2s (4m34s) | 360s (6m00s) | 6.90s | remainder of `settings.e2e.ts`..`tasks-*.e2e.ts` |
| `10/10` | 9 | 77 | 464.6s | 240.1s (4m00s) | 327s (5m27s) | 6.03s | `tasks-*.e2e.ts`..`z*` |

**Why `e2e` spans ~4m to ~11.5m**:
1. **Systematic imbalance (2.1x test-duration skew)**: `web/playwright.config.ts:24` sets `fullyParallel: true`. Playwright's built-in `--shard=i/10` sorts tests alphabetically by file/title and assigns contiguous equal-count slices (77–78 tests each), ignoring test duration. `settings.e2e.ts` alone accounts for **449.3s** of test CPU (32 tests, avg **14.0s/test**, max **51.2s** for surface-style Light+Dark/phone-look matrices), and `notes.e2e.ts` is **232.6s** (33 tests). Because `notes` and `settings` sit adjacent alphabetically, Shard 8/10 absorbs **650.6s** of test CPU (**333.7s** wall; up to 556s job wall in `52018342588`) while Shard 1/10 gets only **301.3s** (**159.4s** wall).
2. **Stochastic imbalance (up to +6.5m spike)**: `playwright install --with-deps` runs `apt-get` across 10 independent shards; any single shard hitting a throttled Ubuntu archive mirror (`e2e (2/10)` in `52058795692`: 6m05s for 22.2 MB) stalls the entire `all-contract` gate.

**LPT (Longest Processing Time) file-level bin-packing simulation** on run `52058795692`'s 122 spec files (assuming 2 workers/shard):

| Shard Count | Current Playwright Wall (min–max) | LPT File-Packed Wall (min–max) | Spread Reduction | Critical-Path Wall Saved |
|---:|---|---|---|---:|
| **10 shards** | 159.4s – **333.7s** (174.3s spread) | **236.0s – 238.2s** (2.2s spread) | **-98.7% spread** | **-95.5s (-28.6%)** |
| **8 shards** | — | **295.0s – 298.0s** (3.0s spread) | — | **-35.7s** vs current 10 shards **with 2 fewer runners!** |
| **6 shards** | — | **394.0s – 397.0s** (3.0s spread) | — | Trades +60s wall for **-40% E2E runners** |

*Note*: Because `settings.e2e.ts` is 449.3s CPU (~225s across 2 workers on its own), it nearly fills an entire 10-shard bin by itself (`238.2s`). Splitting `settings.e2e.ts` into 2–3 focused spec files (`settings-appearance.e2e.ts`, `settings-account.e2e.ts`, `settings-admin.e2e.ts`) unlocks clean LPT packing even if shard count or worker count increases later.

### 3.2 `go-rest` (4 Shards): Exact Alphabetical Collision (3.94x Skew)

Parsed every `--- PASS` / `ok` line across all 4 `go-rest` shards in `52058795692` (70 packages, total summed package-CPU = **1,882.8s**):

| `go-rest` Shard | Packages | Summed Pkg-CPU | Test Step Wall | Full Job Wall (`52058795692`) | 5-Run Median Job Wall | Slowest Packages Landed Here |
|---|---:|---:|---:|---:|---:|---|
| `1/4` | 18 | 436.7s | 198s | 223s | 217s | — |
| `2/4` | 18 | **237.1s** | **126s** | **137s (2m17s)** | **165s** | — |
| **`3/4`** | **17** | **934.5s** | **414s** | **426s (7m06s)** | **371s** (max **459s**) | **#1 `internal/mail` (244.9s), #2 `internal/syncconn` (169.5s), #3 `internal/backup` (163.6s), #4 `internal/contacts` (162.3s), #9 `internal/settings` (68.5s), #12 `cmd/outpost-fakemail` (54.7s)** |
| `4/4` | 17 | 274.5s | 158s | 179s | 174s | — |

**Why**: `scripts/go-test-shard:73-84` sorts all 70 packages alphabetically and assigns `(NR - 1) % 4 == shard - 1`. Pure alphabetical index coincidence puts **all 4 slowest packages** (totaling **740.3s** on their own) onto index `2 mod 4` (Shard 3/4), giving Shard 3/4 **49.6% of all `go-rest` package CPU** (**3.94x** Shard 2/4)!

**LPT bin-packing simulation** on those exact 70 packages:

| Shard Count | Current Pkg-CPU Range | LPT Pkg-CPU Range | Max/Min Ratio | Top Package per Bin | Projected Peak Wall |
|---:|---|---|---:|---|---:|
| **4 shards** | 237.1s – **934.5s** (3.94x) | **470.4s – 471.4s** | **1.00x** | `mail` (245s), `syncconn` (170s), `backup` (164s), `contacts` (162s) | **~235–260s** (**-2.5 to -3.3m wall!**) |
| **3 shards** | — | **626.9s – 627.9s** | **1.00x** | `mail` (245s), `syncconn` (170s), `backup` (164s) | **~290–310s** (still faster than today, **-1 runner**) |
| **2 shards** | — | **940.9s – 941.9s** | **1.00x** | `mail` (245s), `syncconn` (170s) | ~425s (same wall as today, **-2 runners**) |

### 3.3 `go-app` (4 Shards) & `go-drive` (2 Shards)

Measured from `52058795692`:
- **`go-app` (578 tests, total 2,130.0s test-CPU)**:
  - Current round-robin: `[553.1s, 499.9s, 483.9s, 593.1s]`. Shard 1/4 carries **two** of the three slowest upgrade/restore tests (`TestRestoreOlderSchemaMigratesAndReconcilesOnNextStart` **83.5s** + `TestUpgradeFromV102HTTP` **68.3s**), while Shard 4/4 carries `TestUpgradeFromV010AlphaHTTP` (**67.3s**).
  - LPT across 4 shards: `[532.5s, 532.4s, 532.4s, 532.7s]` (**1.00x**), placing each of the 3 heavy upgrade tests on a distinct shard.
- **`go-drive` (270 tests, total 1,012.1s test-CPU)**:
  - Current round-robin: Shard 1/2 = `479.2s` (max single test **16.3s**), Shard 2/2 = `532.9s` (**all 4 slowest tests** land on Shard 2/2: `TestDriveFTSTagsUpgradePreservesBodyAndBackfillsStandaloneMarkdown` **122.4s**, `TestNotesUpgradeBackfillsMetadataSearchLinksAndPreviews` **50.3s**, `TestDriveUpgradesPhaseZeroAndDiscoversPlainFiles` **33.5s**, `TestDriveServiceHandlesPreMigrationSchemaWithoutDriveTagsTables` **29.0s**).
  - LPT puts the 122.4s test on Shard 1/2 and the 50.3s + 33.5s + 29.0s tests on Shard 2/2, eliminating the single-shard upgrade bottleneck.

### 3.4 Recommended Duration-Based Sharding Designs

1. **Playwright (`web/scripts/e2e-shard.mjs` + checked-in or cached timing manifest)**:
   - Store a lightweight, deterministic timing map (e.g., `web/e2e/.shard-timings.json` updated periodically or via a scheduled PR/cache from `main`'s `ci-e2e-report-*.playwright.json` artifacts) mapping each spec file -> median duration in seconds.
   - Replace `--shard=i/N` with a deterministic LPT selector script: sort discovered `*.e2e.ts` files by descending known duration (unknown/new files default to median ~40s, sorted alphabetically for tie-breaking), greedily assign each file to the shard with the smallest running sum, and pass shard `i`'s file list directly to `npx playwright test <files...>`.
   - Zero external services, 100% reproducible locally (`make ci-e2e SHARD=3/10`), and automatically covers new spec files without editing the manifest.
   - Pair with splitting `web/e2e/settings.e2e.ts` (449.3s) into 2–3 focused files.
2. **Go (`scripts/go-test-shard` LPT mode)**:
   - Add an optional `--weights <file>` flag (e.g., `.github/ci-timings/go-packages.tsv` and `go-tests.tsv`, or auto-discovered default path) to `scripts/go-test-shard`.
   - When `--weights` is present, sort items by descending weight (unknown items get median weight, tie-broken alphabetically) and assign via LPT greedy bin-packing instead of `(NR - 1) % total`.
   - Preserve exact completeness: every item from `go list` / `go test -list` is assigned to **exactly one** shard (verifiable with an updated unit test in `scripts/go-test-shard.test.sh`).
   - *Bonus for `go-app` / `go-drive`*: Instead of running `go test -race -list=.` inside every shard (**45–50s x 6 = 4.6 runner-min**), either parse top-level `func Test...` names statically with a 20-line `go/parser` helper (0.1s!) or list once in a tiny prep step. (`go/parser` respects build tags via `go list -f '{{.TestGoFiles}} {{.XTestGoFiles}}'` in <0.5s and avoids compiling the `-race` test binary twice!)

---

## 4. Conservative Fail-Closed PR Path Filtering

### 4.1 Verified Cross-Surface Dependency Graph

Traced directly from imports, `package.json`, `//go:embed`, code generators, and CI test scripts:

```
shared JS packages: packages/{api-client,mail-composer-core,notes-editor-core,swipe-math,tasks-quick-add}
  ├─► web/ (via file:../packages/* in web/package.json)
  │     ├─► Go webui binary (via //go:embed build in web/embed_production.go:9)
  │     ├─► web/e2e (Playwright E2E tests)
  │     └─► packages/design-tokens (generator reads web/src/appearance/palettes.css & theme.ts!)
  │           └─► mobile/ (tokens:check + UI components)
  └─► mobile/ (via file:../packages/* in mobile/package.json)

Go backend: cmd/, internal/, go.mod, go.sum
  ├─► go-vet, go-app, go-drive, go-rest
  ├─► contract-checks (OpenAPI dump, config docs, build-binary, licenses, notices)
  ├─► e2e (Playwright drives live Go outpost + fakemail + push-relay + fakepush)
  ├─► mobile-checks (step 8 test:integration drives live Go outpost + all 4 helpers)
  └─► drive-checks & drive-macos-checks (ONLY Drive-facing Go packages: cmd/outpost, cmd/outpost-fakes3,
      internal/app, internal/auth, internal/config, internal/dav, internal/db, internal/drive,
      internal/notes, internal/s3, internal/server, internal/storage, internal/sync, internal/tus,
      internal/version, internal/webdav — already listed in ci.yml:419-443 & 536-564)

drive/macos/ (Swift + Xcode File Provider)
  └─► ALSO depends on mobile/modules/{outpost-auth-store,outpost-tus,outpost-file-provider,Packages}
      (already listed in ci.yml:541-544)

Docs & repo metadata exceptions (NOT pure docs!):
  ├─► docs/configuration.md            ──► contract-checks (make check-config-docs)
  ├─► docs/outpost-drive-install.md    ──► drive-checks (asserted by drive/ci/10-packaging.sh:74!)
  ├─► drive/linux/omarchy-plugin/README.md ──► drive-checks (asserted by drive/ci/10-packaging.sh:75!)
  └─► LICENSE, NOTICE, notices/**      ──► contract-checks (make check-notices)
```

### 4.2 Conservative Surface-to-Path Trigger Matrix (PRs Only)

**Invariant**: On `push` to `main`, `workflow_dispatch`, tags, and releases, **every surface evaluates to `true`** (100% full suite, zero skipping). Path filtering applies **only to `pull_request` events** and defaults **fail-closed** (any unrecognized root file, `.github/workflows/**`, `Makefile`, `scripts/**`, `go.mod`, `go.sum` sets all affected surfaces to `true`).

| Surface / Job Group | Triggering Paths on `pull_request` | Safely Skipped When PR Touches Only… |
|---|---|---|
| **`go_suite`** (`go-vet`, `go-app`, `go-drive`, `go-rest`) | `cmd/**`, `internal/**`, `go.mod`, `go.sum`, `api/openapi.json`, `web/embed_*.go`, `Makefile`, `scripts/go-test-shard`, `.github/workflows/ci.yml` | `docs/**`, `*.md`, `mobile/**`, `drive/**`, `packages/**`, `web/src/**`, `web/e2e/**` |
| **`web_unit_and_build`** (Vitest, `tsc`, bundle, web licenses) | `web/**`, `packages/**`, `api/openapi.json`, `Makefile`, `.github/workflows/ci.yml` | `docs/**`, `mobile/**`, `drive/**`, Go-only non-API changes |
| **`contract_checks`** (split or sub-gated: scripts, OpenAPI, config-docs, web unit, notices) | Always fast-path or sub-gated: `cmd/**`, `internal/**`, `web/**`, `packages/**`, `api/**`, `scripts/**`, `Makefile`, `Dockerfile`, `docker-compose*.yml`, `docs/configuration.md`, `LICENSE`, `NOTICE`, `notices/**`, `go.mod`, `go.sum`, `.github/workflows/ci.yml` | Pure docs (other than `docs/configuration.md`), `mobile/**`-only (except `mobile/package*.json` for mobile licenses), `drive/**`-only |
| **`e2e`** (Playwright 10 shards) | `cmd/**`, `internal/**`, `web/**`, `packages/**`, `api/openapi.json`, `go.mod`, `go.sum`, `Makefile`, `.github/workflows/ci.yml` | `docs/**`, `mobile/**`-only, `drive/**`-only (Rust/Swift/packaging), `scripts/**` unrelated to server/web |
| **`mobile_js`** (`mobile-checks`: lint, typecheck, jest, tokens, licenses) | `mobile/**`, `packages/**`, `web/src/appearance/palettes.css`, `web/src/appearance/theme.ts`, `api/openapi.json`, `.github/workflows/ci.yml` | `docs/**`, `drive/**`-only, `web/**` (outside appearance palette/theme), Go-only (unless running `mobile-integration`) |
| **`mobile_integration`** (live Go server TLS tests — currently bundled inside `mobile-checks`) | `mobile_js` paths **PLUS** `cmd/**`, `internal/**`, `go.mod`, `go.sum` | `docs/**`, `drive/**`-only, pure `web/**` UI edits |
| **`mobile_native_ios`** (`macos-26` Swift tests) | `mobile/modules/**`, `mobile/ios/**`, `mobile/plugins/**`, `mobile/app.config.ts`, `mobile/package*.json`, `.github/workflows/ci.yml` | Everything else (saves booting `macos-26`!) |
| **`mobile_native_android`** (split onto **`ubuntu-latest`** Gradle JVM tests) | `mobile/modules/**`, `mobile/android/**`, `mobile/plugins/**`, `mobile/app.config.ts`, `mobile/package*.json`, `.github/workflows/ci.yml` | Everything else |
| **`drive_linux`** (`drive-checks`) | Existing `ci.yml:419-443` list **PLUS** `docs/outpost-drive-install.md`, `Makefile`, `.github/workflows/ci.yml` | Everything else (no checkout needed when false!) |
| **`drive_macos`** (`drive-macos-checks`, `macos-15`) | Existing `ci.yml:536-564` list (`drive/macos/**`, `mobile/modules/{outpost-auth-store,outpost-tus,outpost-file-provider,Packages}/**`, Drive-facing Go), `.github/workflows/ci.yml` | Everything else (**saves booting `macos-15` on ~90% of PRs!**) |

### 4.3 Fail-Closed Integration with GitHub Ruleset `28286606`

Verified via `gh api repos/tumbleweedlabs/outpost/rulesets/28286606`:
- Branch protection on `main` enforces **exactly two required status checks**: `all-go` and `all-contract` (integration `15368`, GitHub Actions; `strict_required_status_checks_policy: false`).
- Today, `all-go` (`ci.yml:109-127`) and `all-contract` (`ci.yml:590-611`) query the GitHub API for all jobs in the workflow run, count jobs matching `^go-` (`EXPECTED: 11`) and the contract regex (`EXPECTED: 15`), and **fail if any matching job has `conclusion != 'success'` (including `skipped`)**.

**How to make path filtering 100% fail-closed without weakening branch protection**:
1. Add a lightweight **`detect-changes`** job (`ubuntu-latest`, ~5–8s, using `git diff --name-only` with `fetch-depth: 0` or `gh api` PR files list, no third-party action required) as the single root gate.
   - If `github.event_name != 'pull_request'`, output `'true'` for every surface.
   - If changed-file detection fails or returns empty unexpectedly on a PR, **fail-closed** (set all surfaces to `'true'`).
   - Output boolean flags: `go`, `web`, `contract`, `e2e`, `mobile_js`, `mobile_integration`, `mobile_native_ios`, `mobile_native_android`, `drive_linux`, `drive_macos`, plus `expected_go_jobs` and `expected_contract_jobs`.
2. Gate downstream jobs with `if: needs.detect-changes.outputs.<surface> == 'true'` so skipped jobs **never allocate a runner** (crucially eliminating `macos-26` and `macos-15` runner boots on non-native/non-Drive PRs).
3. Update `all-go` and `all-contract` (`if: always()`) to:
   - Require `needs.detect-changes.result == 'success'` (if `detect-changes` failed or was cancelled, aggregators fail immediately).
   - Compute expected job counts dynamically from `needs.detect-changes.outputs.*` (on `push`/`workflow_dispatch`, all flags are `'true'`, so expected counts remain the full suite!).
   - Require **every active job** to have `conclusion == 'success'`, and verify that any `skipped` job corresponds strictly to a `false` flag on a `pull_request` event.
   - **Never allow `skipped` on `main` pushes** or when the corresponding surface flag is `'true'`.

---

## 5. Inventory of Negotiable Hard Workflow Rules

Every hard-coded rule across `.github/workflows/*.yml`, `Makefile`, CI scripts, Playwright config, and repository rulesets:

| Location | Hard Rule | Original Intent | Measured Cost / Friction | Verdict & Safe Renegotiation |
|---|---|---|---|---|
| **GitHub Ruleset `28286606`** | Required checks on `main`: `all-go`, `all-contract` | Single stable merge-gate names despite sharded/dynamic jobs | None — actually enables safe internal refactoring | **Keep.** Do not add per-shard check names to ruleset; keep `all-go` and `all-contract` as the stable gates. |
| **`ci.yml:109-127`** (`all-go`) & **`ci.yml:590-611`** (`all-contract`) | Hard-coded `EXPECTED: 11` / `EXPECTED: 15`, regex job-name matching, zero tolerance for `skipped` | Catch silently dropped matrix shards or YAML syntax bugs | Blocks PR path filtering, changing shard counts, or splitting jobs without editing 3 places | **Redesign.** Drive expected counts from `detect-changes` outputs (full count on `main` push, surface-aware on PRs); keep strict `conclusion == 'success'` for every expected job. |
| **`ci.yml:41-107, 129-313`** | `go-vet`, `go-app`, `go-drive`, `go-rest`, `contract-checks`, `e2e` (x10), `mobile-checks` run unconditionally on all PRs | Simplicity; avoid missed cross-surface regressions | Docs-only PR burns **113.8 runner-min / 9.3m**; mobile-only PR runs 10 E2E shards + 11 Go jobs | **Relax on PRs only.** Gate via fail-closed `detect-changes` (Section 4); keep 100% unconditional on `push` to `main` and `workflow_dispatch`. |
| **`ci.yml:315-391`** (`mobile-native-tests`) | Runs Swift tests + Android Gradle JVM tests **serially on `macos-26`**; path filter executes *inside* the macOS job | One job for both mobile native test suites | Wastes `macos-26` boot on every PR; adds **+3m33s** to active wall-clock running Linux-capable Gradle on macOS | **Redesign.** Move path filter to `detect-changes`; split Android Gradle JVM tests onto a parallel `ubuntu-latest` job. |
| **`ci.yml:393-585`** (`drive-checks`, `drive-macos-checks`) | Path filtering via `git diff` *inside* the jobs (`fetch-depth: 0`); `drive-macos-checks` boots `macos-15` on every PR | Avoid `skipped` jobs triggering `all-contract` failure | Boots `macos-15` + clones full git history on every non-Drive PR | **Redesign.** Move path filter into centralized `detect-changes` (no macOS allocation on irrelevant PRs). |
| **`ci.yml:222-224`** & **`Makefile:195`** (`preflight-setup`) | Every `e2e` shard runs `npm ci` + `npx playwright install --with-deps chromium` (`apt-get`) | Guarantee matching browser & OS libs | **~3.5–4.0 runner-min** normal + **+6.5m stochastic wall cliff** (`52058795692` shard `2/10`) | **Redesign.** Run `e2e` inside official `mcr.microsoft.com/playwright:v1.65.1-noble` container; keep `preflight-setup` for local dev. |
| **`Makefile:442`** (`ci-e2e: build-binary`) & **`ci.yml:306-310`** | `ci-e2e` unconditionally depends on `build-binary`; `mobile-checks` compiles 5 Go binaries inline | Self-contained local `make ci-e2e` command | Rebuilds `cmd/outpost` **12x** and Vite **11x** per CI run (~9.5 runner-min) | **Relax in CI.** Add `ci-e2e-prebuilt` (or `SKIP_BUILD=1`) consuming `build-test-bins` artifact in CI; keep `make ci-e2e` building locally by default. |
| **`Makefile:126-135`** (`build-binary`) | Always builds `outpost-fakes3` alongside the other 4 binaries | Single helper-binary bundle | Small (~1s), but `outpost-fakes3` is unused in Playwright E2E (`web/e2e/s3-fixture.ts` is pure Node) | **Keep** in `build-test-bins` (building it once costs <1s and lets `mobile-checks` + `drive-checks` reuse the exact same artifact!). |
| **`Makefile:377-390`** (`ci-contract-checks`) | Serial execution; runs `go run ./cmd/outpost openapi dump` (`CGO_ENABLED=1`), then `build-binary` (`CGO_ENABLED=0 -tags webui`), then `check-licenses` (Vite #2 + `go-licenses` #1), then `check-notices` (Vite #3 + `go-licenses` #2) | Single local/CI command | **~115s of duplicate work** inside `contract-checks` (and repeated in `release.yml`) | **Redesign.** Reuse prebuilt `./bin/outpost` for `openapi dump`, emit `third-party-licenses.json` once during Vite build, install `go-licenses` once into `GOBIN`, and parallelize independent checks (`vitest`, `tsc`, script tests). |
| **`Makefile:206`** (`GO_RACE_FLAGS`) | `-race -gcflags='modernc.org/...=-d=checkptr=0'` on all Go test suites | Catch data races (required safety net); checkptr workaround for `modernc.org/sqlite` | Essential safety signal; keep `-race`, but fix `-list` double-compile & `GOCACHE` key | **Keep `-race`.** Optimize around it (static test listing + rolling per-profile `GOCACHE`). |
| **`Makefile:216-218`** (`ci-go-vet`) | Runs `go vet ./...` then `go vet -tags=interop ./internal/mail/interop/...` | Catch vet errors in both default and `interop` build tags | 151s (mainly cold `GOCACHE`) | **Keep both checks.** Speed up via rolling `GOCACHE` keyed by `vet` profile. |
| **`scripts/go-test-shard:73-84`** | Alphabetical round-robin `(NR - 1) % total`; runs `go test -race -list=.` per shard; hard-errors if `--exclude` doesn't match exactly 1 package | Deterministic zero-state sharding; catch typos in `--exclude` | **3.94x skew** in `go-rest` (+2.5–3.3m wall) + **4.6 runner-min** wasted on `-race -list=.` | **Redesign sharding, keep `--exclude` guard.** Add LPT `--weights` packing + static `go list`/`go/parser` test discovery; keep strict `--exclude` match check so typos still fail fast. |
| **`web/playwright.config.ts:10,24-26,30`** | `PLAYWRIGHT_WORKERS: 2`, `fullyParallel: true`, `retries: CI ? 1 : 0`, `timeout: 120_000`, `forbidOnly: true` | Bound RAM/CPU per runner; absorb transient browser flakes without hiding hard failures | `forbidOnly`, `fullyParallel`, `retries: 1` are sound. `PLAYWRIGHT_WORKERS: 2` on 4-vCPU `ubuntu-latest` is conservative — benchmark `3` workers once Go/Vite build overhead is gone (each test spawns a Go server + Chromium, so watch memory/flake rate). | **Keep `forbidOnly`, `fullyParallel`, `retries: 1`.** Benchmark `PLAYWRIGHT_WORKERS=3` in an experiment before changing; replace `--shard=i/10` with LPT file sharding. |
| **`ci.yml:616-646`** (`report-main-flakes`) & **`nightly-flake.yml:792-798`** | Hard-coded `--expect-shards "e2e=10"` / `"go-app=4,go-drive=2,go-rest=4,e2e=10"` | Ensure flake aggregator never silently drops shard reports | Must stay in sync if shard counts change (e.g., 10 -> 8 E2E shards or 4 -> 3 `go-rest` shards) | **Keep check, parameterize count.** Derive `--expect-shards` from a single workflow `env:` constant shared with matrix definitions. |
| **`drive/ci/10-packaging.sh:26-34`** | Delegates to `drive/ci/linux-test-env.sh` whenever host lacks `nfpm`/`rpm`/`mksquashfs`/`libkf6kio-dev` | Reproducible packaging tests for macOS/Linux contributors | **618s (10m18s)** in CI due to cold Docker build + uncached Rust rebuild | **Keep fallback, satisfy tools on CI host (or pull GHCR image).** Installing `nfpm`, `rpm`, `squashfs-tools`, `libkf6kio-dev`, and AppImage runtime on `ubuntu-latest` keeps the script's fallback intact while eliminating the 9-minute CI penalty. |
| **`ci.yml:459`** (`drive-checks` `rust-cache`) | `workspaces: drive -> target` only | Cache Rust builds for Drive | Omits `drive/tray/src-tauri -> target` (+185s cold Tauri compile + `cargo deny`) | **Expand.** Set `workspaces:` to include both `drive -> target` and `drive/tray/src-tauri -> target`. |
| **`mobile-e2e.yml:70-78`** | Concurrency group `noop` hack for PRs lacking `mobile-e2e` label | Prevent non-labeled PR commits from cancelling an active labeled run | Clean workaround for GitHub Actions expression limits; minor 2s noop job | **Keep** (or move label check to workflow dispatch / `pull_request` `labeled` only if auto-retrigger isn't needed). |
| **`mobile-e2e.yml:196-206, 326-349`** | `expo prebuild --clean`; multi-ABI Android `assembleRelease`; uncached iOS `pod install` + `xcodebuild Release` | Clean reproducible release-mode E2E builds | **19m15s** Android build + **31m52s–38m03s** iOS build (**~75% of workflow time**) | **Relax build scope + add caches.** Restrict Android E2E to `-PreactNativeArchitectures=x86_64` (matches KVM emulator); cache CocoaPods + DerivedData + `web/package-lock.json`; evaluate `Debug` vs `Release` for iOS simulator E2E (keep `Release` if testing Hermes prod bundle is a hard requirement, since caching DerivedData + Pods already removes ~20m). |
| **`release.yml:301-326`** (multi-arch Docker) | Single `ubuntu-latest` job builds `linux/amd64,linux/arm64` via QEMU | Simple single-job manifest push | **7m14s** (critical path of `release.yml`), dominated by QEMU arm64 `apt-get install` | **Redesign (optional).** Split onto native `ubuntu-latest` (`amd64`) + GitHub's free OSS **`ubuntu-24.04-arm`** (`arm64`) runners and merge manifests with `docker buildx imagetools create` -> drops Docker build from **7m14s to ~2m00s**. |
| **`release.yml:471-493`** (`packaging-passed`) | `EXPECTED: 3` (`.deb`, `.rpm`, Homebrew) | Prevent partial release packaging | Zero runtime cost (6s) | **Keep.** |

---

## 6. Recommended Implementation Order (For Parent Map #1487)

Grouped into independent, low-risk waves that preserve every safety net:

1. **Wave 1 — Zero-risk immediate wall-clock wins (largest ROI per LOC)**:
   - Add LPT duration-weighted sharding to `scripts/go-test-shard` (cuts `go-rest` wall by **~2.5–3.3m** immediately) and Playwright (`e2e` wall by **-95.5s**; split `settings.e2e.ts`).
   - Fix `drive-checks`: install `nfpm` + `rpm` + `squashfs-tools` + `libkf6kio-dev` + AppImage runtime on `ubuntu-latest` (avoiding `10-packaging.sh`'s Docker fallback) and add `drive/tray/src-tauri -> target` to `Swatinem/rust-cache@v2` (cuts `drive-checks` from **19.5m -> ~8–9m**).
2. **Wave 2 — Build-once & containerize `e2e`**:
   - Introduce `build-test-bins` job uploading `web/build` + the 5 static Go binaries once; consume in `e2e` (x10), `contract-checks` (eliminates `go run` + rebuild), and `mobile-checks` (eliminates 60.5s rebuild).
   - Run `e2e` inside official `mcr.microsoft.com/playwright:v1.65.1-noble` (eliminates 10x `apt-get` + the **6.5m mirror-stall cliff**).
   - Deduplicate `check-licenses` / `check-notices` Vite builds & `go-licenses` installs (`Makefile`, `web/scripts/`, `cmd/outpost-notices`); add rolling per-profile `GOCACHE` caching; parallelize `mobile-checks` (`lint`+`typecheck` alongside `jest`+`test:integration`).
3. **Wave 3 — Conservative fail-closed PR path filtering + native runner split**:
   - Add centralized `detect-changes` job (Section 4.2–4.3) and update `all-go` / `all-contract` to remain strictly fail-closed under GitHub Ruleset `28286606` while skipping unaffected surfaces on PRs (and keeping `main` push / `workflow_dispatch` / releases 100% full-suite).
   - Split Android Gradle JVM unit tests out of `mobile-native-tests` (`macos-26`) onto a parallel `ubuntu-latest` job.
4. **Wave 4 — `mobile-e2e.yml` & `release.yml` acceleration**:
   - Scope `mobile-e2e.yml` Android build to `-PreactNativeArchitectures=x86_64`, cache CocoaPods/DerivedData/`web/package-lock.json`, and (optionally) use `ubuntu-24.04-arm` for native arm64 Docker builds in `release.yml`.
