# Continuous Delivery & Live Dogfooding Across VPS, Mobile & Outpost Drive

**Wayfinder ticket:** [Research: Continuous Delivery & Live Dogfooding Across VPS, Mobile & Outpost Drive](https://github.com/tumbleweedlabs/outpost/issues/1511)  
**Parent map:** [Codebase Deepening, Automated Hygiene & CI Optimization Architecture & Specifications](https://github.com/tumbleweedlabs/outpost/issues/1487)  
**Decision ticket (unblocked by this research):** [Decide Continuous Delivery & Live Dogfooding Architecture Across VPS, Mobile & Outpost Drive](https://github.com/tumbleweedlabs/outpost/issues/1512)  
**Scope:** Merged-to-`main` continuous delivery and live dogfooding across all three Outpost surfaces (no unmerged PR hot-loading on production) without cutting formal release tags (`v*`, `mobile-v*`, `drive-v*`). This document records primary-source evidence, constraints, and concrete options with trade-offs; final architecture decisions belong to `#1512`.

---

## Executive Summary of Key Findings

1. **DreamHost VPS (`Go` server + Web UI):**
   - Private repo `tumbleweedlabs/outpost-ops` **already has** both `deploy-release.yml` (triggered via `repository_dispatch` from `publish-release.yml`) and a manual `deploy-vps.yml` that builds `main` → pushes `:dev-<short-sha>` + `:vps` → backs up → calls Coolify → polls `/api/v1/meta` for `0.0.0-dev.<short-sha>`.
   - **Two measured bottlenecks prevent ~2–3 minute deploys today:**
     1. `deploy-vps.yml` runs a **multi-arch QEMU build (`linux/amd64,linux/arm64`) inside `tumbleweedlabs/outpost-ops`** (separate `type=gha` cache namespace from `tumbleweedlabs/outpost`). Even in `release.yml` with a warm cache, multi-arch `docker/build-push-action` took **6m 47s** (run `52031612651`, `v1.0.5`), whereas the DreamHost VPS (`vm3130`) is `x86_64` (`linux/amd64`) only.
     2. **`outpost-ops/scripts/vps-backup` stops the running container and runs `tar -czf` over the entire `/var/lib/outpost` Docker volume** (Drive files + mail cache + SQLite + Master Key, excluding only `./cache/previews`). On `v1.0.5` (`outpost-ops` run `52033348440`, 2026-12-27), **`Back up the Instance` took 6m 30s of the 7m 52s deploy job (82% of deploy time and 6.5 minutes of full Instance downtime)**, while Coolify pull + restart + `/api/v1/meta` ready took only **1m 15s**.
   - Outpost already performs an automatic online `VACUUM INTO` pre-migration snapshot (`internal/db/db.go:195-263`) before applying any pending SQLite migration and ships `outpost backup` (online `VACUUM INTO` `.tar.gz`). Separating fast DB-only pre-deploy snapshots on `main` from full-volume cold backups on releases (or trimming rebuildable caches) is the single biggest lever alongside `linux/amd64`-only image builds reusing `#1492`'s `build-test-bins` / registry cache.
   - **Retention hazard:** `vps-backup` keeps only the newest **3** archives (`OUTPOST_BACKUP_KEEP=3`) per volume; frequent `main` deploys sharing that directory will evict pre-release full-volume backups unless separated.

2. **Mobile Apps (iOS & Android) — Root Cause of `Outpost` vs `Outpost Dev` Split:**
   - Two unsynchronized apps exist on the maintainer's phone because `mobile/identity.manifest.json` defines two completely isolated identities: `production` (`Outpost`, `com.tumbleweedlabs.outpost`, built only on manual `mobile-v*` tags behind manual `mobile-release` approval + 45–60 min workflow runs) and `development` (`Outpost Dev`, `com.tumbleweedlabs.outpost.dev`, `expo-dev-client` requiring a live Metro server or manual USB Xcode/Gradle installs, separate App Group, Keychain group, SQLite DBs, OAuth device family, and blocked by default from the production Push Relay allowlist).
   - `expo-updates` and `@expo/fingerprint` are **not installed** in `mobile/package.json`.
   - **Important server/store constraint:** `internal/db/migrations/00128_mobile_oauth_families.sql` hardcodes exactly two `outpost-mobile` OAuth redirect URIs (`com.tumbleweedlabs.outpost:/oauth/callback` and `com.tumbleweedlabs.outpost.dev:/oauth/callback`), and Push Relay allowlists bundle/package IDs (`cmd/outpost-push-relay/main.go`). Creating a third `APP_VARIANT=dogfood` would break older servers and require a second App Store Connect app + 4 new iOS bundle IDs + second Play Console app.
   - **Unifying onto ONE daily-driver phone app** means running **`Outpost` (`APP_VARIANT=production`, `com.tumbleweedlabs.outpost`)** installed from **TestFlight Internal** (iOS) / **Google Play Internal Testing** (Android) — keeping `Outpost Dev` purely as an optional local Metro dev shell uninstalled from the daily-driver phone when not actively debugging a native PR branch. Two zero-EAS delivery architectures exist:
     - **Option M1 (Hybrid Self-Hosted `expo-updates` + Fingerprint-Gated Native Builds):** ~2–3 min OTA updates for ~80–90% of mobile PRs (JS/TS/assets) via open Expo Updates Protocol v1 + RSA code signing + `@expo/fingerprint`, plus automated native builds to TestFlight Internal / Play Internal only when native fingerprint changes. **Caveat:** Requires a narrow amendment to ADR-0035 (*"no in-app updater"*) — best bounded so OTA is compile-time enabled **only** on dogfood/TestFlight Internal builds and disabled (`updates.enabled: false`) on public App Store/Play Store `mobile-v*` releases.
     - **Option M2 (Pure Store-Native CD — Zero `expo-updates`):** Automated `main` native builds (skipping `mobile-v*` tags) pushed directly to TestFlight Internal (~15–20 min build + ~5–15 min Apple processing, auto-installed by TestFlight Automatic Updates, zero Beta App Review) and Google Play Internal Testing (~10–15 min build, available in seconds–minutes, zero review). 100% faithful to ADR-0035 with zero self-hosted OTA infrastructure and zero Apple 2.5.2 / DPLA §3.3.1(b) surface, at the cost of ~20–35 min latency vs ~2–3 min.

3. **Outpost Drive (Linux/Omarchy & macOS):**
   - **Observed live on this Omarchy desktop:** `/usr/bin/outpost-drive` (`0.1.0`) is currently **unowned by pacman** (`pacman -Qo` reports unowned), running under `/usr/lib/systemd/user/outpost-drive.service`, with copied (non-symlink) Omarchy QML plugin files in `~/.config/omarchy/plugins/com.tumbleweedlabs.outpost-drive/`.
   - **Daemon restart safety is already built in:** `drive/crates/outpost-drive-cli/src/daemon.rs` handles `SIGTERM` with bounded FUSE3 unmount + lazy detach fallback (`TimeoutStopSec=15s`, `KillMode=process`), `ExecStartPre=-/usr/bin/outpost-drive unmount --stale-only`, and `sd_notify("READY=1")` post-mount while preserving durable `Pending Changes`, `Available Offline` files (`$XDG_DATA_HOME/outpost-drive/offline/`), and conflicts.
   - **ADR-0039 constraint:** Package-managed binaries must **never** self-overwrite; the built-in passive update checker (`drive/crates/outpost-drive-core/src/updates.rs`) is strictly zero-telemetry and filters `drive-v*` tags only. Thus any dogfood updater must be an external dev command/script (installing to `~/.local/bin/outpost-drive` with a `systemd --user` drop-in override so `pacman` is never clobbered and no `sudo` is needed), comparing **local incremental rebuild + atomic swap (~15–30s)** vs **CI rolling `drive-canary` artifact pull (~4–8 min CI, zero local Rust compile)**.
   - **macOS signed `main` dev/canary builds:** **macOS TestFlight is incompatible** because `OutpostDriveCLI` (`Contents/MacOS/outpost-drive`) and `OutpostDriveCLIHelper` (`Contents/Helpers/outpost-drive.app`) are explicitly non-sandboxed (`drive/macos/README.md`, `drive/macos/project.yml`). Automated CI canary builds on `macos-15`/`macos-26` (path-filtered to `drive/macos/**` and shared Swift packages) require **Developer ID Application `.p12` + Developer ID Provisioning Profiles** (mandatory on macOS for Data Protection Keychain `keychain-access-groups` and App Groups) + **`xcrun notarytool`** + **`xcrun stapler`**, omitting `--testing-mode` (`App.entitlements`). Until Wave 4 sets up Developer ID CI secrets, a local one-command `make drive-macos-install-local` using existing `Apple Development` signing (`drive/macos/scripts/build-signed.sh`) works immediately in ~1–2 min.

---

## 1. DreamHost VPS (Go Server + Web UI)

### 1.1 Current Architecture Audit (Primary Sources)

The VPS deployment pipeline is split across the public `tumbleweedlabs/outpost` repo and the private `tumbleweedlabs/outpost-ops` repo:

| Component | Primary Source | Current Behavior |
| --- | --- | --- |
| **VPS Host & Coolify App** | `~/.agents/skills/dreamhost-vps/references/current-state.md` | DreamHost VPS `vm3130` (`208.113.216.200`, **Ubuntu 26.04 `x86_64`**, Coolify v4.7.10 at `deploy.tumbleweedlabs.com`). Coolify project `Outpost` (`ioqyl8dcjjhxweemnuyhqfoy`), app `outpost` (`zvulm3pfnf5bts8lffhtwfcr`) tracks Docker image **`ghcr.io/tumbleweedlabs/outpost:vps`** on internal port `8080`, serving canonical `https://cloud.tumbleweedlabs.com` (and alias `https://outpost.tumbleweedlabs.com`). Persistent Docker volume `zvulm3pfnf5bts8lffhtwfcr-outpost-data` mounted at `/var/lib/outpost`. `"Consistent container name"` is enabled so Coolify stops the old container before starting the new one (SQLite single-Instance lock). Coolify health check is off (image has no `curl`/`wget`). |
| **Public Release Build** | `.github/workflows/release.yml` | Runs only on `v*` tags (or manual dispatch). Builds multi-arch (`linux/amd64,linux/arm64`) image via `docker/setup-qemu-action@v4` + `docker/build-push-action@v7` with `cache-from: type=gha` / `cache-to: type=gha,mode=max`, pushes `candidate-<tag>`, runs release gates (`vuln-scan`, `upgrade-drill`, `load-gate`, `mobile-compat`, `packaging`, `interop`), then promotes via `scripts/ghcr-manifest promote` to `<tag>`. |
| **Public Release Publish** | `.github/workflows/publish-release.yml` | Runs on `release: [published]`. Promotes `<tag>` → `:release` in GHCR (zero rebuild), then POSTs `repository_dispatch` (`event_type: "outpost-release"`, `client_payload: {tag}`) to `tumbleweedlabs/outpost-ops` using fine-grained PAT `OPS_DISPATCH_TOKEN` (`Contents: write` on `outpost-ops` only). |
| **Private Ops Release Deploy** | `tumbleweedlabs/outpost-ops` `.github/workflows/deploy-release.yml` | Receives `outpost-release` dispatch. Uses `scripts/ghcr-manifest promote` to point `:vps` → `<tag>`, SSHes as `outpost-deploy` (restricted key, `docker` group) to run `scripts/vps-backup backup`, calls Coolify deploy webhook (`POST $COOLIFY_DEPLOY_URL` with `Authorization: Bearer $COOLIFY_TOKEN`), polls `$VPS_OUTPOST_URL/api/v1/meta` for `server_version == <version>` (15m timeout), and runs `scripts/vps-backup restart` on failure/cancellation. |
| **Private Ops Manual `main` Deploy** | `tumbleweedlabs/outpost-ops` `.github/workflows/deploy-vps.yml` | **Already exists (`workflow_dispatch` only; never run automatically, 0 runs recorded to date).** Checks out `tumbleweedlabs/outpost` at `inputs.ref` (default `main`), sets `OUTPOST_VERSION=0.0.0-dev.<short-sha>`, builds **multi-arch (`linux/amd64,linux/arm64`) via QEMU** inside `outpost-ops`, pushes `:dev-<short-sha>` and `:vps`, verifies multi-arch manifest via `scripts/ghcr-manifest verify`, then runs the exact same `vps-backup` + Coolify webhook + `/api/v1/meta` poll. Shares `concurrency: { group: vps-deploy, cancel-in-progress: false }` with `deploy-release.yml`. |
| **Docker Image (`Dockerfile`)** | `Dockerfile` | 4-stage multi-stage build: (1) `web-build` (`node:26-trixie-slim`, builds `web/` + 4 workspace packages), (2) `go-build` (`golang:1.27.5-trixie`, `CGO_ENABLED=0 GOFLAGS=-tags=webui`, injects `-X .../internal/version.ServerVersion=${OUTPOST_VERSION}`), (3) `llama-fetch` (downloads SHA-256-verified `llama.cpp` `b13171` for `$TARGETARCH`), (4) `debian:trixie-slim` runtime (`ffmpeg`, `libvips-tools`, `libheif-plugin-libde265`, `poppler-utils`, `llama-server`, `/usr/local/bin/outpost`, non-root UID `10001`). |

### 1.2 Measured Timings & Where Time Actually Goes

Observed wall-clock timings from real production runs on `2026-12-27` (`v1.0.5`):

- **`release.yml` run `52031612651` (`Build multi-arch Docker image`, warm GHA cache):**
  - Total job: **7m 14s** (`00:29:43 → 00:36:57`).
  - `Build and push multi-arch candidate manifest`: **6m 47s** (`00:30:04 → 00:36:51`) — dominated by QEMU `linux/arm64` emulation in the final Debian stage (`apt-get`, `ldconfig`, `dpkg-query`) plus building both `amd64` and `arm64` Go binaries.
  - By contrast, building `web/` + all 3 native Go static binaries (`linux/amd64`, `linux/arm64`, `darwin/arm64`) natively in `Build binaries` took only **2m 33s** (`00:29:53 → 00:32:26`).
- **`outpost-ops/deploy-release.yml` run `52033348440` (`v1.0.5` deploy to VPS):**
  - `Point vps at the released manifest`: **8s** (`00:44:47 → 00:44:55`).
  - `Load it on the VPS`: **7m 52s** (`00:45:02 → 00:52:54`):
    - **`Back up the Instance` (`scripts/vps-backup backup`): 6m 30s** (`00:45:07 → 00:51:37`) — **82% of deploy wall-clock time, with the Outpost container stopped the entire time!**
    - `Ask Coolify to load the release` (`POST $COOLIFY_DEPLOY_URL`): **1s** (`00:51:37 → 00:51:38`).
    - `Wait for the Instance to report the release` (Coolify pull + container recreate + Outpost start/migrate): **1m 14s** (`00:51:38 → 00:52:52`).
  - Earlier `deploy-release.yml` runs show steady growth in backup time as Drive/mail volume grows (3m 54s → 5m 36s → 7m 35s → 8m 14s total run time over ~1 week).

**Key insight:** Even if the Docker image build took 0 seconds, `deploy-vps.yml` would still take **~8 minutes (with 6.5 minutes of downtime)** unless the pre-deploy backup strategy for `main` deploys is addressed.

### 1.3 Fast `linux/amd64` Image Build & `#1492` CI Cache Reuse

In [Decide Target CI Optimization Architecture, Path Filtering & Negotiable Workflow Rules](https://github.com/tumbleweedlabs/outpost/issues/1492), `ci.yml` introduces:
- **`build-test-bins`**: Compiles `web/build` and static `linux/amd64` binaries (`outpost`, `outpost-fakemail`, `outpost-push-relay`, `outpost-fakepush`, `outpost-fakes3`) once per run and uploads them via `actions/upload-artifact@v7`.
- **Rolling per-profile `GOCACHE`** (`actions/cache@v5` keyed by `go.sum` + `github.sha`, seeded on `main`, with a dedicated `webui` profile).

**Important cross-repo cache constraint:** GitHub Actions `type=gha` BuildKit cache is strictly scoped per repository. Building inside `tumbleweedlabs/outpost-ops` cannot read `tumbleweedlabs/outpost`'s `type=gha` cache or `build-test-bins` artifacts.

#### Image Build & Trigger Options for `main` Deploys

| Option | Where Image Builds | Platforms & Cache | Est. Build+Push Time | Security / Repo Boundary | Notes & Caveats |
| --- | --- | --- | --- | --- | --- |
| **V-B1: Build in `outpost` on `main` green → dispatch to `outpost-ops`** | Post-gate job in `tumbleweedlabs/outpost` (runs only after `all-go` & `all-contract` succeed on `push: main`) | `linux/amd64` only. Reuses `build-test-bins` (`web/build`) + warm `webui` `GOCACHE` (or `type=gha` BuildKit cache shared with `release.yml`), injecting prebuilt `outpost` (`-ldflags` with `ServerVersion`) into runtime layer | **~45s–90s** (runtime base + `llama-fetch` layers 100% cached; only final `COPY /outpost` layer changes!) | Public repo builds & pushes `:main` + `:dev-<short-sha>` to GHCR (`packages: write`), then sends `repository_dispatch` (`outpost-main`) with `{sha, tag, version}` to `outpost-ops`. **Zero VPS secrets in public repo.** | `outpost-ops` promotes `:dev-<short-sha>` → `:vps` (single-arch) and deploys. Note `scripts/ghcr-manifest` currently enforces multi-arch `INDEX_ACCEPT`; either add `--single-arch` support or emit a 1-platform OCI index. |
| **V-B2: Dispatch from `outpost` → Build `linux/amd64` in `outpost-ops` with GHCR Registry Cache** | `tumbleweedlabs/outpost-ops` (`deploy-vps.yml` triggered by `outpost-main` dispatch) | `linux/amd64` only (remove QEMU + `linux/arm64`). Uses `cache-from`/`cache-to: type=registry,ref=ghcr.io/tumbleweedlabs/outpost:buildcache-amd64,mode=max` (or `outpost-ops`'s own `type=gha` cache) | **~1.5–2.5 min** (warm BuildKit layers; rebuilds `web/` + Go inside BuildKit) | Keeps all VPS-specific build & `:vps` tagging inside private `outpost-ops`. Public repo only emits `outpost-main` dispatch on green `main`. | Slightly slower than V-B1 because it does not reuse `#1492`'s `build-test-bins` / `webui` `GOCACHE`, though warm BuildKit layer caching makes Go-only PRs skip `web-build` completely. |
| **V-B3: Multi-arch in `outpost-ops` (status quo `deploy-vps.yml` + auto-dispatch)** | `tumbleweedlabs/outpost-ops` | `linux/amd64,linux/arm64` via QEMU | **~7–12 min** | Same as V-B2 | Wastes 5–9 min building unused `arm64` under QEMU on every `main` merge. |

**Coolify pull behavior note (Coolify API docs):** `POST $COOLIFY_DEPLOY_URL` (`https://deploy.tumbleweedlabs.com/api/v1/deploy?uuid=zvulm3pfnf5bts8lffhtwfcr`) triggers Coolify to pull the configured mutable tag (`ghcr.io/tumbleweedlabs/outpost:vps`) and recreate the container (consistent container name stops old before starting new). Passing `force=true` is documented for cache-bypassing source builds; for prebuilt Docker Image apps, Coolify pulls the latest manifest for `:vps` on standard deploy (already verified working across 10+ consecutive `deploy-release.yml` runs). Note `outpost-ops`'s `concurrency: { group: vps-deploy, cancel-in-progress: false }` queues at most 1 pending deploy behind an active one; if 3 PRs merge rapidly to `main`, GitHub Actions automatically coalesces queued runs to the latest `main` commit (no mid-deploy interruption).

### 1.4 Pre-Deploy Backup, SQLite Migration Safety (`ADR-0025`) & Rollback Ergonomics

#### SQLite Forward-Only Migration Mechanics (Primary Sources)
- **Sequential numbering (`ADR-0025`):** Migrations live in `internal/db/migrations/000NN_<name>.sql` and are enforced unique and contiguous by `TestMigrationNumbersUniqueAndContiguous`. Numbers are final once merged to `main`, so merged-to-`main` deploys never suffer provisional branch-number collisions.
- **Forward-only in production:** Although early `.sql` files include `-- +goose Down`, Outpost never runs down migrations on live deployments (`outpost-ops/README.md`: *"Outpost does not undo database migrations, so running the older image on newer data is not enough"*).
- **Automatic in-binary pre-migration backup (`internal/db/db.go:195-263`):** On startup, `Store.Migrate()` checks `provider.HasPending(ctx)`. **Whenever any pending migration exists**, Outpost automatically executes `VACUUM INTO '<dataDir>/backups/pre-migration/outpost-pre-migration-v<N>-<timestamp>.db'` **before** applying `provider.Up(ctx)` (retaining newest 5 via `backup.DefaultKeepPreMigration` in `internal/backup/backup.go:70`). If any migration fails, the process aborts with the exact backup path logged.
- **Online CLI backup (`cmd/outpost/backup.go`, `internal/backup/backup.go`):** `outpost backup` takes an atomic, verified online SQLite `VACUUM INTO` snapshot packed with `manifest.json` (schema version, SHA-256, Outpost version) into a `.tar.gz` — **without stopping the running container** and **without copying Drive blobs, mail `.eml` blobs, or preview cache**.

#### Pre-Deploy Backup Options for `main` Deploys

| Option | Mechanism | Backup Time & Downtime | Data Covered | Rollback Ergonomics & Caveats |
| --- | --- | --- | --- | --- |
| **V-K1: Online DB-only snapshot on `main` + Full-volume cold backup on `v*` releases** | `main` deploys run `docker exec <container> outpost backup --output /var/lib/outpost/backups/pre-deploy/` (or rely on Outpost's built-in `pre-migration` `VACUUM INTO` when migrations exist + external DB snapshot copy to host). `deploy-release.yml` keeps full-volume `scripts/vps-backup`. | **~2–10s backup, ~0s extra downtime** (only Coolify's ~5–15s container swap!) → **total deploy ~2–3 min** | SQLite `outpost.db` (schema + all metadata/FTS/indexes). Drive/mail files untouched on persistent volume. | **Zero-migration `main` rollback:** simply repoint `:vps` to previous `:dev-<prev>` or `v<prev>` and call Coolify (no DB restore needed!). **Post-migration rollback:** stop container, restore `pre-migration` `.db` or `outpost restore`, redeploy older tag. **Crucial safeguard:** keep `main` DB backups in a separate directory from `vps-backup`'s `keep=3` volume archives so `main` deploys never evict pre-release full-volume archives. |
| **V-K2: Pruned full-volume backup (`vps-backup` excluding rebuildable caches or using host `rsync`/hardlinks)** | Exclude `./cache/previews` AND `./cache/mail` (re-hydratable from IMAP per `GLOSSARY.md`) or snapshot via `rsync --link-dest` / `restic` instead of full gzip tar | **~10–45s** (incremental) vs 6m 30s | Full `/var/lib/outpost` including Master Key & local Drive files | Still requires container stop during filesystem snapshot (shorter window), plus new host tooling (`rsync`/`restic`) if moving off container-bundled `tar`. |
| **V-K3: Keep full `scripts/vps-backup` on every `main` deploy** | Unchanged `tar -czf` over stopped volume | **~6m 30s+ downtime** per merge (growing with Drive size) | Everything except `./cache/previews` | Simplest code, but breaks the ~2–3 min goal, causes 6.5 min outages on every merged PR, and evicts release backups under `keep=3`. |

### 1.5 Version & Commit Visibility on `/api/v1/meta`

- **Current state (`internal/version/version.go`, `internal/httpapi/meta.go:20-43`):**
  - `GET /api/v1/meta` exposes `server_version` (from `version.ServerVersion`, set at build time via `-ldflags`).
  - `deploy-vps.yml` already passes `OUTPOST_VERSION=0.0.0-dev.<short-sha>` → `/api/v1/meta` returns `"server_version": "0.0.0-dev.68baa9e"`.
  - Downstream consumers of `version.ServerVersion`: `internal/httpapi/conditional_get.go` (weak ETag invalidation — automatically invalidates ETags on every new `main` SHA!), `outpost_build_info` Prometheus metric (`internal/app/metrics_test.go`), Admin System Overview (`overview.Version`), and `outpost backup` manifests.
  - **Compatibility safety (`ADR-0037`, `ADR-0039`):** Neither mobile nor Outpost Drive compares `server_version` strings for compatibility gating — both use integer `mobile_protocol_revision` / `drive_protocol_revision` and named `capabilities`.
- **Two version-string options for `main` builds:**
  1. **Keep `0.0.0-dev.<short-sha>`** (already implemented in `deploy-vps.yml` and `release.yml` dry runs): zero code/OpenAPI changes, unmistakably non-release, works immediately with `deploy-vps.yml`'s `/api/v1/meta` version poll.
  2. **Use `<latest-v-tag>-dev.<short-sha>` (e.g., `1.0.5-dev.68baa9e`) and/or add optional additive `git_commit` / `build_channel` fields to `MetaResponseBody` (`ADR-0013` additive-only):** preserves visibility into which release line `main` sits on in Admin System Overview and `/api/v1/meta`, while keeping `server_version` unambiguous for deploy polling.

---

## 2. Mobile Apps (iOS & Android) — Resolving the `Outpost` vs `Outpost Dev` Split

### 2.1 Root-Cause Audit: Why Two Unsynchronized Apps Exist Today

Auditing `mobile/identity.manifest.json`, `mobile/app.config.ts`, `mobile/package.json`, `mobile/plugins/identity-manifest.js`, `mobile/src/core/runtime-identity.ts`, `.github/workflows/mobile-release.yml`, `internal/db/migrations/00128_mobile_oauth_families.sql`, and `cmd/outpost-push-relay/main.go` pins down the exact structural causes:

| Dimension | `Outpost` (`APP_VARIANT=production`) | `Outpost Dev` (`APP_VARIANT=development`) |
| --- | --- | --- |
| **Bundle / Application ID** | `com.tumbleweedlabs.outpost` (+ 3 iOS extensions: `.notification-service`, `.share`, `.file-provider`) | `com.tumbleweedlabs.outpost.dev` (+ 4 iOS extensions incl. test-only `OutpostAuthRefreshHelper`) |
| **App Group & Keychain Group** | `group.com.tumbleweedlabs.outpost` / `$(AppIdentifierPrefix)com.tumbleweedlabs.outpost` | `group.com.tumbleweedlabs.outpost.dev` / `$(AppIdentifierPrefix)com.tumbleweedlabs.outpost.dev` |
| **OAuth Redirect URI** | `com.tumbleweedlabs.outpost:/oauth/callback` | `com.tumbleweedlabs.outpost.dev:/oauth/callback` |
| **On-Device Storage & Sign-in** | Isolated sandbox, SQLite (`durable.db`/`cache.db`), Keychain, and `oaf_*` device family | Completely separate sandbox, SQLite DBs, Keychain, and separate `oaf_*` device family |
| **Push Relay Delivery** | Allowed (`OUTPOST_PUSH_RELAY_APNS_BUNDLE_IDS=com.tumbleweedlabs.outpost`, `FCM` package ID) | Rejected unless `.dev` is explicitly added to Push Relay allowlist & Firebase config |
| **Dev Diagnostics UI** | Strictly disabled in release (`isDevDiagnosticsEnabled` returns `false`, `runtime-identity.ts:62-95`) | Enabled (`isKnownDevelopmentBuild: true`) |
| **How Updates Reach Phone** | **Only via manual `mobile-v*` tag** → `mobile-release.yml` (45–60 min with Maestro E2E) → manual `mobile-release` GitHub Environment approval → TestFlight Internal / Play Internal | **Manual local Xcode/USB or `expo run:ios`/`android`** + live Metro dev server (`expo-dev-client ~58.0.23`) over LAN/Tailscale |
| **OTA JS Updates (`expo-updates`)** | **Not installed** (`mobile/package.json` has zero `expo-updates` or `@expo/fingerprint`) | None (Metro live reload only when tethered to dev machine) |

**Why the split feels broken for daily dogfooding:**
1. TestFlight `Outpost` has high manual ceremony (bump version/CHANGELOG, tag `mobile-v*`, wait ~50 min for full release gates + Maestro E2E, manually click Approve in GitHub Environment), so it lags `main` by days/weeks.
2. `Outpost Dev` is installed beside it to test recent `main` or branch changes, creating **two separate Outpost icons**, duplicate `Signed-in devices` entries, duplicate Share Sheet / Files app targets, no push notifications on `.dev`, and a Metro dependency when away from the workstation.
3. **Why a third `APP_VARIANT=dogfood` is a dead end:** `internal/db/migrations/00128_mobile_oauth_families.sql:9` hardcodes `redirect_uris_json = '["com.tumbleweedlabs.outpost:/oauth/callback","com.tumbleweedlabs.outpost.dev:/oauth/callback"]'` on `outpost-mobile`. A third bundle ID (`com.tumbleweedlabs.outpost.dogfood`) would fail OAuth on all existing servers (`v1.0.4`–`v1.0.5`, breaking ADR-0037), require a brand-new App Store Connect app + 4 new Apple bundle IDs + a second Google Play app + Firebase app + Push Relay allowlist update, and *still* leave two icons on the phone.

**Key platform property that enables single-app unification:** On both iOS and Android, **TestFlight Internal / Google Play Internal Testing builds of `com.tumbleweedlabs.outpost` share the exact same Bundle ID, Team ID, App Group, Keychain Access Group, and Play App Signing key as the public store build.** Installing TestFlight Internal over App Store (or vice versa) updates in place while preserving Keychain credentials, SQLite `durable.db`/`cache.db`, Push registration, and Files app integration. Therefore, **the user's daily-driver phone only ever needs ONE app installed: `Outpost` (`com.tumbleweedlabs.outpost`) on TestFlight Internal / Play Internal**, while `Outpost Dev` (`com.tumbleweedlabs.outpost.dev`) is kept purely as an ephemeral local dev/Metro shell when actively hacking on an unmerged branch.

### 2.2 Platform & Store Rules (Primary Sources)

- **TestFlight Internal Testing (Apple Developer Help — TestFlight):**
  - Supports up to 100 App Store Connect team users (Admin/Developer/App Manager).
  - **Zero Beta App Review:** builds become available automatically as soon as App Store Connect finishes automated processing (~5–15 minutes after `xcodebuild -exportArchive` upload).
  - `ITSAppUsesNonExemptEncryption: false` is **already set** in `mobile/app.config.ts:44`, eliminating manual export-compliance prompts on every upload.
  - App Store Connect internal groups support **Automatic Distribution**, and the iOS TestFlight app supports **Automatic Updates** per app — meaning new builds auto-download and install on the maintainer's iPhone/iPad overnight or within minutes with a single tap.
  - Builds expire after **90 days** from upload (irrelevant under continuous delivery, or refreshable on a 60-day schedule).
  - `mobile/scripts/compute-build-number.mjs` already computes monotonic `floor(UTC Unix seconds / 60)` (`CFBundleVersion` and Android `versionCode`), so repeated builds on the same marketing version (`0.1.0` or `1.0.0`) never collide as long as two builds don't start in the same minute.
- **Google Play Internal Testing (Google Play Console Help & Android Publisher API v3):**
  - Supports up to 100 testers; **zero Google Play app review**; updates uploaded via `mobile/scripts/upload-google-play.mjs` (`tracks/internal`, `status: completed`) become available to opted-in testers in **seconds to a few minutes** (note: Internal Testing does not count toward the 12-tester / 14-day Closed Testing gate required once for personal-account Production access, documented in `mobile/docs/store-release-guide.md`).
- **Expo Updates Protocol v1, Code Signing & `@expo/fingerprint` (Official Expo Docs: `docs.expo.dev/technical-specs/expo-updates-1/`, `docs.expo.dev/distribution/custom-updates-server/`, `docs.expo.dev/versions/latest/sdk/fingerprint/`):**
  - `expo-updates` is open-source and speaks the documented **Expo Updates Protocol v1** (`expo-protocol-version: 1`, `expo-platform`, `expo-runtime-version`, `expo-sfv-version: 0`, `Accept: multipart/mixed, application/expo+json, application/json`, optional `expo-expect-signature`) against any custom `updates.url` — **zero Expo EAS account or paid tier required**.
  - **Offline code signing without EAS:** `npx expo-updates codesigning:generate` creates a local RSA keypair + X.509 `certificate.pem`. Embedding `certificate.pem` at build time (`updates.codeSigningCertificate`) forces the native `expo-updates` client to cryptographically verify `expo-signature` (SFV dictionary: `sig`, `keyid`, `alg="rsa-v1_5-sha256"`) against the embedded cert and **hard-reject any unsigned or tampered manifest**. Private key stays in CI secrets (e.g. `mobile-ota` environment or `outpost-ops`), never in the repo.
  - **`@expo/fingerprint` (`runtimeVersion: { policy: "fingerprint" }`):** Deterministically hashes native project inputs (Expo SDK, native dependencies, `mobile/modules/`, `mobile/plugins/`, `app.config.ts`, `identity.manifest.json`, Hermes version). Pure JS/TS PRs produce the **identical fingerprint** → eligible for OTA update. Any native/Swift/Kotlin/plugin/dependency change alters the fingerprint → old binaries safely ignore incompatible updates (`noUpdateAvailable`), preventing **Hermes bytecode (`.hbc`) ABI crashes**, and CI uses fingerprint diff vs last native build to trigger native rebuilds automatically!
  - **Expo `"use dom"` constraint (Official Expo Docs):** Outpost uses `"use dom"` for Mail Compose (`packages/mail-composer-core`) and Markdown Editor (`packages/notes-editor-core`) via `mobile/src/editor-dom/`. `expo-updates` supports `"use dom"` updates cleanly **as long as local assets are imported via `require()`/ES imports** rather than served from a root `public/` directory (static `public/` files are baked into the native binary and cannot be updated via OTA).
  - **Self-hosting transport constraint:** Because `expo-updates` sends `expo-platform` and `expo-runtime-version` in **HTTP request headers** (not URL path segments), purely static file hosts like GitHub Pages cannot route by runtime version alone without either a tiny header-reading proxy/handler (e.g., ~100 LOC Go/Node server deployed on the DreamHost VPS via Coolify under its own subdomain `updates.outpost.tumbleweedlabs.com`, or a free-tier Cloudflare Worker + R2 bucket) or path-encoded per-fingerprint URLs. Expo maintains an official Apache/MIT reference server (`github.com/expo/custom-expo-updates-server`).
- **Apple App Store Review Guideline 2.5.2 & DPLA §3.3.1(b) (historically §3.3.2):**
  - Guideline 2.5.2 prohibits downloading executable code that introduces or changes features/functionality, **except** as permitted by DPLA §3.3.1(b) (interpreted JS/HTML/CSS that does not change the app's primary purpose or create a secondary store).
  - For **TestFlight Internal**, Apple performs only automated binary validation (no human Beta App Review). For **public App Store** binaries, shipping `expo-updates` is widely accepted by Apple for bug fixes and incremental JS updates within the approved app purpose, **but** carries two Outpost-specific considerations:
    1. **ADR-0035 tension:** ADR-0035 explicitly states *"There is no direct APK download, F-Droid build or in-app updater."*
    2. **Privacy / zero-phone-home posture:** Enabling `expo-updates` in the public App Store / Google Play binary means every self-hoster's phone makes periodic HTTPS requests to a Tumbleweed Labs update endpoint on launch unless OTA is **compile-time disabled (`updates.enabled: false`) on formal public `mobile-v*` releases** and enabled **only** on internal `main`/dogfood TestFlight & Play Internal builds.

### 2.3 Concrete Options to Unify onto One Daily-Driver Phone App

| Option | How JS-Only `main` Merges Ship | How Native-Changing `main` Merges Ship | End-to-End Latency (JS / Native) | Infrastructure & Maintenance | ADR-0035 & Privacy Alignment |
| --- | --- | --- | --- | --- | --- |
| **M1: Hybrid — Dogfood-Only Self-Hosted `expo-updates` + Fingerprint-Gated Native Builds** | CI computes `@expo/fingerprint`; if unchanged from last native build, runs `npx expo export`, signs Protocol v1 manifest with RSA private key, publishes to self-hosted endpoint (`updates.outpost.tumbleweedlabs.com` on VPS or Cloudflare Worker+R2). Phone picks up update on next launch! | Fingerprint changed → CI triggers native iOS (`macos-26`) + Android (`ubuntu-latest`) build & upload to TestFlight Internal + Play Internal (`com.tumbleweedlabs.outpost`, `updates.enabled: true`). | **JS: ~2–3 min**<br>**Native: ~25–35 min** | Medium: ~150 LOC Protocol v1 server (or CF Worker+R2), RSA keypair + embedded `certificate.pem`, `@expo/fingerprint` tracking, `expo-updates` dependency + license check. | **Cleanest if compile-time gated:** `updates.enabled: false` on `mobile-v*` public store builds (zero phone-home for public users, zero App Review 2.5.2 risk!), `updates.enabled: true` only on `main` dogfood TestFlight/Play Internal builds. Requires a small clarifying note/amendment in ADR-0035. |
| **M2: Pure Store-Native CD (Zero `expo-updates`)** | Every `main` merge touching `mobile/` or `packages/*` (after `ci.yml` passes, skipping redundant Maestro E2E already gated by nightly/release) runs `release-ios.sh` + `release-android.sh` and uploads `com.tumbleweedlabs.outpost` directly to TestFlight Internal & Play Internal. | Identical pipeline (every mobile `main` merge builds native binary; `concurrency: cancel-in-progress: true` on `main` build queue coalesces back-to-back PRs). | **JS: ~25–35 min**<br>**Native: ~25–35 min** | **Lowest:** Zero new runtime dependencies, zero update server, zero code-signing cert to rotate beyond existing Apple/Play CI keys. Reuses existing `release-ios.sh` & `release-android.sh` verbatim! | **100% aligned with ADR-0035 as written** (zero in-app updater, zero phone-home, zero Apple 2.5.2 surface, identical binary pipeline for dogfood and public release). |
| **M3: M1 with Public-Build `expo-updates` Always Enabled** | Same as M1, but `updates.enabled: true` also ships to public App Store / Play Store users (e.g. `production` channel for hotfixes, `main` channel for internal testers via `Updates.setUpdateRequestHeadersOverride`). | Same as M1 | **JS: ~2–3 min**<br>**Native: ~25–35 min** | Same as M1 + higher uptime/SLA burden on self-hosted update server (serves every public user's cold launches). | **Conflicts with ADR-0035** (*"no in-app updater"*) and introduces Tumbleweed Labs server phone-home on every public user's device; requires App Privacy review and careful 2.5.2 discipline. |

#### Signing Approval Gate & Security Boundary for Automated `main` Mobile Builds
- Today, `mobile-release.yml` requires **manual maintainer approval** on the `mobile-release` GitHub Environment before exposing Apple `.p12`, ASC `.p8`, and Play upload keystore secrets.
- For automated `main` builds (both M1's fingerprint-change native builds and M2), requiring a manual GitHub click on every merge defeats zero-friction dogfooding. Two security postures to compare in `#1512`:
  1. **Dedicated `mobile-dogfood` GitHub Environment (branch-restricted strictly to `main`, zero PR/fork access, no manual click):** relies on GitHub branch protection + required CI (`all-go`, `all-contract`) + required review before code can land on `main`; holds only revocable internal-upload credentials (never Android PEPK master key, never public promotion rights — TestFlight Internal & Play Internal only). Keeps `mobile-release` manually approved for formal `mobile-v*` tags.
  2. **Dispatch to `tumbleweedlabs/outpost-ops`:** public repo emits `repository_dispatch` (`outpost-mobile-main`) after `ci.yml` passes; private `outpost-ops` holds the revocable CI signing keys (note: private repo macOS runners consume GitHub Actions billing minutes at 10× multiplier, whereas public repo `tumbleweedlabs/outpost` gets **free** GitHub-hosted `macos-26` runners!).

#### `APP_VARIANT` Policy Under Unified Single-App Dogfooding
- **Daily-driver phone (iOS & Android):** Strictly **`APP_VARIANT=production` (`com.tumbleweedlabs.outpost`)** installed from TestFlight Internal / Google Play Internal Testing. Single icon, real Push Relay notifications, real Share Sheet & Files app provider, uninterrupted Keychain & SQLite state across updates.
- **Local active branch hacking:** **`APP_VARIANT=development` (`com.tumbleweedlabs.outpost.dev`)** stays in `mobile/identity.manifest.json` exclusively for local Metro development, `Dev Diagnostics`, and `OutpostAuthRefreshHelper` real-device checks — installed only temporarily during active native/UI debugging, never relied upon as a second daily-driver app.
- **Optional visibility improvement:** Expose a subtle build-commit identifier (e.g., short SHA or `main` badge in **User Settings → About / App version**, alongside `CFBundleVersion` / `versionCode` and OTA update ID if M1 is chosen) so it is always obvious at a glance which `main` commit the phone is running.

---

## 3. Outpost Drive (Desktop Connector — Linux/Omarchy & macOS)

### 3.1 Current Linux/Omarchy State & Restart Safety Audit

Observed directly from this Omarchy host and repo primary sources (`drive/packaging/`, `drive/crates/outpost-drive-cli/src/daemon.rs`, `drive/crates/outpost-drive-core/src/storage.rs`, `drive/crates/outpost-drive-core/src/updates.rs`, `docs/outpost-drive-install.md`):

- **Live host state on this Omarchy machine:**
  - `/usr/bin/outpost-drive` (`outpost-drive 0.1.0`) is currently installed directly (unowned by `pacman`: `pacman -Qo /usr/bin/outpost-drive` → *"No package owns /usr/bin/outpost-drive"*).
  - Running as `systemd --user` service `/usr/lib/systemd/user/outpost-drive.service`:
    - `Type=notify`, `NotifyAccess=main`
    - `ExecStartPre=-/usr/bin/outpost-drive unmount --stale-only`
    - `ExecStart=/usr/bin/outpost-drive daemon`
    - `KillMode=process`, `KillSignal=SIGTERM`, `TimeoutStopSec=15s`, `Restart=on-failure`
  - Active FUSE3 mount at `~/Outpost Drive` (`fusermount3 -o subtype=outpost,fsname=outpost-drive,noatime,auto_unmount`).
  - Native Omarchy bar plugin installed at `~/.config/omarchy/plugins/com.tumbleweedlabs.outpost-drive/` (copied files — Omarchy's plugin validator rejects symlinks; changes require `omarchy restart shell`).
  - Folio plugin lives at `/usr/share/folio/plugins/outpost-drive/` (if installed); Strata plugin/actions live in `~/.config/strata/plugins/com.tumbleweedlabs.outpost-drive/` and `~/.config/strata/actions/` (copied files with `0700`/`0600` perms — Strata also rejects symlinks).
- **Restart & state-preservation guarantees (`daemon.rs:2885-3240`, `storage.rs:131,594,2961,3429`):**
  - On `SIGTERM` (`systemctl --user restart outpost-drive.service`), the daemon emits `sd_notify("STOPPING=1")`, cleanly unmounts FUSE3 with a bounded join + lazy-detach fallback (never hanging past `TimeoutStopSec=15s` even if a terminal or editor holds an open handle), flushes cleanly, and exits `0`.
  - Durable state in `$XDG_DATA_HOME/outpost-drive/` (`durable.sqlite` holding `Available Offline` marks, `Pending Changes` queue, staged uploads, conflicts; plus `offline/` bytes) and cache in `$XDG_CACHE_HOME/outpost-drive/` survive daemon restarts untouched.
  - On start, `ExecStartPre` clears any stale `ENOTCONN` mount, the daemon mounts `~/Outpost Drive` offline-first, and sends `sd_notify("READY=1")` post-mount.
  - **Forward-only durable DB schema (`storage.rs:3429`):** `durable.sqlite` uses `PRAGMA user_version` and refuses to boot if an older binary opens a newer schema (protecting against silent corruption on downgrade; rolling back across a local schema bump requires restoring a snapshot of `durable.sqlite`).
- **Missing commit visibility today:** `outpost-drive --version` prints only Cargo's static `0.1.0` (`drive/Cargo.toml`). Embedding an optional compile-time `OUTPOST_DRIVE_BUILD_SHA` (or `0.1.0-dev.<short-sha>`) via `build.rs` / `option_env!` makes verifying live `main` updates trivial.
- **ADR-0039 update-checker & packaging constraints:**
  - `ADR-0039` mandates that **package-managed binaries never self-overwrite** and the built-in passive update checker (`drive/crates/outpost-drive-core/src/updates.rs`) is zero-telemetry, opt-out, and strictly scans `drive-v*` GitHub Release tags only (ignoring any non-`drive-v*` prerelease such as `drive-canary`).
  - Overwriting `/usr/bin/outpost-drive` directly conflicts with `pacman` once `outpost-drive` is installed via AUR; installing dev/`main` dogfood binaries into **`~/.local/bin/outpost-drive`** paired with a `systemd --user` drop-in override (`~/.config/systemd/user/outpost-drive.service.d/dev-override.conf` overriding `ExecStartPre=` and `ExecStart=%h/.local/bin/outpost-drive daemon`) avoids `sudo` completely, never fights `pacman`, and falls back cleanly by deleting the drop-in! (Only `/usr/share/folio/plugins/outpost-drive/` is system-owned if Folio is used; user-level Folio/Omarchy/Strata plugin copies live in `$HOME/.config/`.)

### 3.2 Linux / Omarchy `main` Update Options

| Option | Mechanism | Update Time | Pros | Cons / Trade-offs |
| --- | --- | --- | --- | --- |
| **D-L1: Local One-Command Rebuild & Atomic Swap (`make drive-update-local` / script)** | Fetches/uses `main`, runs `cargo build --release --manifest-path drive/Cargo.toml --bin outpost-drive` (embedding git SHA), atomically installs via `install -Dm0755 ... ~/.local/bin/outpost-drive.new && mv -f`, syncs Omarchy (`~/.config/omarchy/plugins/...`) & Strata (`~/.config/strata/...`) copies only if changed, runs `systemctl --user restart outpost-drive.service`, and runs `omarchy restart shell` only when QML/plugin files changed. | **~15–45s** incremental (`target/` warm); ~2–3m cold | Fastest possible turnaround; works offline; zero CI wait; zero `sudo` when targeting `~/.local/bin` + systemd user drop-in; zero `pacman` conflict; tests exact local `main` checkout. | Uses local CPU/RAM for Rust compilation; manual invocation (unless triggered via shell alias/shortcut); needs Rust toolchain on the machine. |
| **D-L2: CI-Built Rolling `main` Linux Artifact + Lightweight Pull Script** | On `push: main` touching `drive/` (reusing `#1492`'s `Swatinem/rust-cache@v2`), GitHub Actions (`ubuntu-latest`) builds release `outpost-drive` (+ optional `outpost-drive-ui` & plugin tarball + `SHA256SUMS` + commit SHA) and updates a rolling **`drive-canary`** pre-release (non-`drive-v*` tag so `updates.rs` ignores it for regular users!) or CI artifact. On Omarchy, a standalone maintainer script (`scripts/drive-pull-canary` or optional `systemd --user` timer) downloads, verifies SHA-256, atomically swaps `~/.local/bin/outpost-drive`, syncs plugin copies, and restarts `outpost-drive.service`. | **~4–8 min** CI build + **~5s** local pull/swap | Zero local Rust compilation; consistent across multiple Linux machines; trivial rollback to previous SHA; optional background timer keeps machine automatically synced to `main`. | Depends on GitHub Actions; `ubuntu-latest` (`glibc 2.39`) runs fine on Arch/Omarchy (`glibc 2.40+`) but would need an older LTS container for Debian 12/Ubuntu 22.04; adds a rolling GitHub pre-release (or artifact lookup via `gh`) to maintain. |
| **D-L3: Hybrid (D-L1 local + D-L2 CI artifact)** | CI publishes `drive-canary` automatically on `drive/` merges to `main` (useful for any second Linux host or quick pull), while local `make drive-update-local` gives instant ~20s rebuilds on the primary Omarchy workstation using the exact same atomic-swap + plugin-sync + systemd-restart installer helper. | **~20s** local or **~5s** pull after CI | Best of both worlds with one shared install/restart helper script. | Slightly more workflow YAML to maintain than D-L1 alone. |
| **D-L4: Local `makepkg -si` Split AUR Package** | Builds `outpost-drive-git` from `drive/packaging/aur/PKGBUILD` and installs via `sudo pacman -U`. | **~3–6 min** | `pacman` owns `/usr/bin/outpost-drive` and `/usr/share/folio/plugins/`. | Slow (rebuilds tray/Dolphin unless pruned), requires `sudo` every time, heavier than needed for daily `main` dogfooding. |

### 3.3 macOS Signed `main` Dev/Canary Builds Audit & Options

Auditing `drive/macos/project.yml`, `drive/macos/scripts/build-signed.sh`, `drive/macos/ci/01-macos-build-and-test.sh`, `drive/macos/README.md`, and Apple Developer documentation reveals critical macOS-specific constraints:

1. **Multi-target bundle & entitlements (`drive/macos/project.yml`, `drive/macos/README.md`):**
   - `Outpost Drive.app` (`com.tumbleweedlabs.outpost.drive`) embeds:
     - `Contents/PlugIns/OutpostDriveFileProvider.appex` (`com.tumbleweedlabs.outpost.drive.file-provider`, sandboxed `NSFileProviderReplicatedExtension`)
     - `Contents/Helpers/outpost-drive.app` (`com.tumbleweedlabs.outpost.drive.cli`, **non-sandboxed** nested `.app` per Apple TN3125, requiring an embedded Mac provisioning profile for **Data Protection Keychain** `keychain-access-groups` + Team-ID App Group `89YC3TME7T.com.tumbleweedlabs.outpost.drive`)
     - `Contents/MacOS/outpost-drive` (**non-sandboxed** bare CLI binary with Hardened Runtime + shared App Group)
   - `fileproviderd` requires `Outpost Drive.app` to reside in `/Applications` or `~/Applications` (running from a repo `build/` directory fails with `NSFileProviderErrorDomain -2001`).
2. **Why macOS TestFlight is NOT viable:** Mac App Store / macOS TestFlight enforces strict App Sandbox (`com.apple.security.app-sandbox = true`) on every embedded executable. Outpost Drive's CLI architecture (`OutpostDriveCLI` and `OutpostDriveCLIHelper`) is explicitly non-sandboxed (`drive/macos/README.md`), and ADR-0039 targets direct DMG/Homebrew distribution rather than Mac App Store.
3. **Developer ID + Provisioning Profiles + Notarization requirement for CI distribution:**
   - Local `drive/macos/scripts/build-signed.sh` currently signs with `Apple Development` (requires registered Mac UDIDs + personal dev profile, no notarization).
   - For CI-built signed macOS `main` canary builds usable on any Mac without Gatekeeper quarantine blocks:
     - Sign with **`Developer ID Application`** certificate (`.p12` in ephemeral CI keychain, mirroring `mobile/scripts/release-ios.sh`).
     - Embed **Developer ID Mac Provisioning Profiles** for the three profile-requiring targets (`OutpostDriveApp`, `OutpostDriveFileProvider`, `OutpostDriveCLIHelper`) — Apple requires embedded Developer ID profiles on macOS whenever restricted entitlements (`keychain-access-groups` / Data Protection Keychain, App Groups) are claimed.
     - Use **`App.entitlements`** (strictly **omit** `com.apple.developer.fileprovider.testing-mode`, which is Development-only and rejected by Developer ID / notarization).
     - Submit the `.zip`/`.dmg` via **`xcrun notarytool submit --wait`** (using the existing App Store Connect API `.p8` key + Key ID + Issuer ID!) and run **`xcrun stapler staple`** before uploading.
4. **In-place upgrade preservation:** Replacing `/Applications/Outpost Drive.app` with a newly signed build sharing the same Bundle ID (`com.tumbleweedlabs.outpost.drive`), Team ID (`89YC3TME7T`), and App Group (`89YC3TME7T.com.tumbleweedlabs.outpost.drive`) preserves Data Protection Keychain tokens, App Group durable state, and the registered `NSFileProviderDomain` (note: switching between `Apple Development` and `Developer ID` signatures on the same Mac may require re-approving the extension once in **System Settings → Login Items & Extensions → File Providers** if designated-requirement code identity changes).

#### macOS `main` Dev/Canary Options

| Option | Mechanism | Path Filter Trigger | Requirements | Update UX on Mac |
| --- | --- | --- | --- | --- |
| **D-M1: CI Developer ID Signed & Notarized Canary on `main`** | On `push: main` (post-CI green) when `drive/macos/**` or shared Swift packages (`mobile/modules/outpost-{auth-store,tus,file-provider}/**`) change: `macos-15`/`macos-26` job builds `Release` via `xcodebuild`, signs with Developer ID + embedded Developer ID profiles, notarizes with `notarytool`, staples, and publishes `Outpost-Drive-macOS-canary.zip`/`.dmg` + `SHA256SUMS` (under rolling `drive-canary` prerelease or CI artifact). | Yes (same path set as `drive-macos-checks` in `ci.yml` / `#1492`) | One-time Developer ID Application `.p12` + 3 Developer ID provisioning profiles in CI environment (reuses ASC `.p8` for `notarytool`); note ADR-0039 originally deferred public signing keys to Wave 4, so standing this up early also de-risks Wave 4! | Download & copy over `/Applications/Outpost Drive.app` (or run a 10-line `drive-macos-pull-canary` script that downloads, verifies SHA-256, replaces `.app`, and refreshes the CLI symlink). |
| **D-M2: Local One-Command `make drive-macos-install-local` (Apple Development)** | On the Mac, pulls `main`, runs `make drive-macos-build-signed CONFIGURATION=Release` (no `--testing-mode`), swaps `~/Applications/Outpost Drive.app`, and refreshes `~/.local/bin/outpost-drive` symlink. | N/A (local) | Zero new CI secrets; works today with existing `Apple Development` cert & `build-signed.sh`. | ~1–2 min local build on Mac; zero CI runner usage; keeps Developer ID key setup deferred to Wave 4 if desired. |

---

## 4. Cross-Surface Constraints & Alignment Summary

| Constraint | Source | Impact on Continuous Delivery Design |
| --- | --- | --- |
| **Single-binary static Go + SQLite (`CGO_ENABLED=0`)** | `ADR-0003` | VPS `linux/amd64` image can reuse `#1492`'s static `outpost` + `web/build` directly without rebuilding C libraries. |
| **Sequential forward-only SQLite migrations** | `ADR-0025`, `internal/db/db.go` | Merged-to-`main` deploys have finalized migration numbers; Outpost auto-snapshots `VACUUM INTO` before every pending migration. Rollback across a migration requires DB restore; zero-migration rollbacks are instant tag repoints. |
| **Zero paid Expo EAS; no in-app updater (currently)** | `ADR-0035` | Any mobile pipeline must use `xcodebuild` / Gradle on GitHub Actions (zero EAS). Choosing M1 (`expo-updates` for dogfood/TestFlight Internal only) requires a small clarifying amendment to ADR-0035; M2 requires zero ADR changes. |
| **12m server / 6m client compatibility via protocol revisions & capabilities** | `ADR-0037`, `ADR-0039` | `main` server deploys using `0.0.0-dev.<sha>` (or `<tag>-dev.<sha>`) never break mobile or Outpost Drive compatibility checks because version strings are never compared. Avoid introducing a 3rd mobile bundle ID that breaks older servers' OAuth allowlists. |
| **Package-manager respectful Drive; zero-telemetry `drive-v*` update check** | `ADR-0039`, `updates.rs` | Never embed self-overwriting update logic into shipped `outpost-drive` binaries; use external dogfood scripts targeting `~/.local/bin` + `systemd --user` drop-in, and never use `drive-v*` tags for canary builds. |
| **Public `outpost` vs Private `outpost-ops` separation** | `publish-release.yml`, `outpost-ops/README.md` | All VPS SSH keys, Coolify tokens, and backup scripts remain strictly in `tumbleweedlabs/outpost-ops`, triggered via `repository_dispatch` from `tumbleweedlabs/outpost`. Remember private repos consume paid Actions minutes (especially 10× on macOS), whereas public `tumbleweedlabs/outpost` gets free Linux and macOS runners. |
| **CI optimization reuse** | Closed `#1492` (`ci.yml` target architecture) | Reuse `build-test-bins` (`web/build` + `linux/amd64` `outpost`), `Swatinem/rust-cache@v2` (`drive -> target`), `detect-changes` path sets, and rolling `GOCACHE` — never add duplicate compilation jobs on `main`. |

---

## 5. Open Decision Axes for `#1512`

This research intentionally locks zero decisions. `#1512` needs to settle:

1. **VPS (`main` auto-deploy):**
   - Trigger automatically on every green `main` CI run (`push` to `main` touching server/web paths) vs manual/debounced trigger?
   - Image build location & caching: **V-B1** (fast `linux/amd64` build in `outpost` reusing `build-test-bins` → `outpost-ops` dispatch) vs **V-B2** (`linux/amd64` build in `outpost-ops` with GHCR registry cache)?
   - Pre-deploy backup policy for `main` deploys: **V-K1** (fast online `outpost backup` / `VACUUM INTO`, ~2–10s, zero extra downtime, separate retention dir from release `vps-backup`) vs **V-K2** (trimmed/incremental volume backup) vs **V-K3** (keep 6.5m full cold volume tar)?
   - `/api/v1/meta` version format on `main`: keep `0.0.0-dev.<short-sha>` vs `<last-tag>-dev.<short-sha>` + optional additive `git_commit` field?
2. **Mobile (unifying onto ONE `Outpost` daily-driver app):**
   - Delivery architecture: **M1** (dogfood-only self-hosted `expo-updates` Protocol v1 + RSA code signing + `@expo/fingerprint` + fingerprint-gated native builds, with narrow ADR-0035 clarification) vs **M2** (pure store-native automated TestFlight Internal + Play Internal builds on mobile `main` merges, zero `expo-updates`, 100% ADR-0035 as written)?
   - If M1: where to host the tiny Protocol v1 update server (Coolify service on DreamHost VPS at `updates.outpost.tumbleweedlabs.com` vs Cloudflare Worker + R2)?
   - Signing approval gate for `main` internal builds: dedicated `main`-only `mobile-dogfood` GitHub Environment (auto-run, revocable CI upload keys only) vs manual approval?
3. **Outpost Drive (`main` dogfooding on Linux/Omarchy & macOS):**
   - Linux/Omarchy: **D-L1** (local one-command rebuild + atomic swap to `~/.local/bin` + systemd drop-in + plugin copy sync), **D-L2** (CI `drive-canary` artifact + pull script), or **D-L3** (both sharing one installer)?
   - macOS: stand up **D-M1** (CI Developer ID + provisioning profiles + `notarytool` canary on `drive/macos/**` merges) now vs **D-M2** (local `make drive-macos-install-local` until Wave 4)?
   - Embed `git` commit SHA in `outpost-drive --version` (and macOS About/CLI `--version`) for immediate live verification?

---

## Primary Sources Cited

- **Repository files (`tumbleweedlabs/outpost`):**
  - `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `.github/workflows/publish-release.yml`, `.github/workflows/mobile-release.yml`, `.github/workflows/drive-compat.yml`
  - `Dockerfile`, `Makefile`, `scripts/ghcr-manifest`, `scripts/build-release`
  - `internal/version/version.go`, `internal/httpapi/meta.go`, `internal/httpapi/conditional_get.go`, `internal/db/db.go`, `internal/backup/backup.go`, `cmd/outpost/backup.go`, `internal/auth/oauth.go`, `internal/db/migrations/00128_mobile_oauth_families.sql`, `cmd/outpost-push-relay/main.go`
  - `mobile/identity.manifest.json`, `mobile/app.config.ts`, `mobile/package.json`, `mobile/plugins/identity-manifest.js`, `mobile/src/core/runtime-identity.ts`, `mobile/scripts/release-ios.sh`, `mobile/scripts/release-android.sh`, `mobile/scripts/compute-build-number.mjs`, `mobile/scripts/upload-google-play.mjs`, `mobile/docs/release-signing-runbook.md`, `mobile/docs/store-release-guide.md`, `mobile/docs/real-device-checklist.md`
  - `drive/Cargo.toml`, `drive/crates/outpost-drive-cli/src/daemon.rs`, `drive/crates/outpost-drive-core/src/storage.rs`, `drive/crates/outpost-drive-core/src/updates.rs`, `drive/packaging/systemd/outpost-drive.service`, `drive/packaging/scripts/stage-split-trees.sh`, `drive/packaging/scripts/build-packages.sh`, `drive/packaging/aur/PKGBUILD`, `docs/outpost-drive-install.md`
  - `drive/macos/project.yml`, `drive/macos/README.md`, `drive/macos/scripts/build-signed.sh`, `drive/macos/ci/01-macos-build-and-test.sh`
  - `docs/adr/0003-core-tech-stack-and-packaging.md`, `0025-migration-numbers-are-assigned-when-a-branch-is-updated.md`, `0035-mobile-apps-use-react-native-with-expo.md`, `0037-mobile-app-and-server-compatibility.md`, `0039-outpost-drive-native-virtual-drive-architecture.md`, `GLOSSARY.md`
  - GitHub Actions runs: `tumbleweedlabs/outpost` run `52031612651` (`v1.0.5` release); closed decision ticket `#1492`
- **Private Ops Repo & Live Host State:**
  - `tumbleweedlabs/outpost-ops`: `README.md`, `.github/workflows/deploy-release.yml`, `.github/workflows/deploy-vps.yml`, `scripts/vps-backup`, run `52033348440` (`v1.0.5` VPS deploy)
  - `~/.agents/skills/dreamhost-vps/references/current-state.md`
  - Live Omarchy workstation inspection (`systemctl --user status outpost-drive.service`, `pacman -Qo /usr/bin/outpost-drive`, `~/.config/omarchy/plugins/com.tumbleweedlabs.outpost-drive/`)
- **External Official Documentation:**
  - Expo Updates Protocol v1 (`docs.expo.dev/technical-specs/expo-updates-1/`), Custom Updates Server (`docs.expo.dev/distribution/custom-updates-server/`, `github.com/expo/custom-expo-updates-server`), Code Signing (`docs.expo.dev/eas-update/code-signing/`), `@expo/fingerprint` (`docs.expo.dev/versions/latest/sdk/fingerprint/`), `"use dom"` asset limitations (`docs.expo.dev/guides/dom-components/`)
  - Apple App Store Review Guidelines 2.5.2 & Developer Program License Agreement §3.3.1(b) (historically §3.3.2); Apple TestFlight Internal Testing Help (automatic distribution, zero Beta App Review, 90-day expiry); Apple macOS Developer ID, Provisioning Profiles for restricted entitlements, and `notarytool` notarization docs
  - Google Play Console Internal Testing Help & Google Play Android Publisher API v3 (`tracks/internal`)
  - Coolify Deploy Webhook API (`POST /api/v1/deploy`)
