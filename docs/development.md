# Development

How to build Outpost from source, run a live development Instance, test Docker images, run verification checks, and update the API contract.

## Building and live development

Run `make build` (or `make build-binary`) to compile the production SPA and embed it in the pure-Go `outpost` binary (along with `outpost-fakemail`, `outpost-push-relay`, and `outpost-fakepush`). Run `./outpost serve` to serve both the web UI and the API. Fonts, icons, and scripts are served by the Instance. A plain Go build, including `go test -race ./...`, uses the committed placeholder and can run without Node or generated assets.

### Live development

`make dev` runs a live Instance with no Docker: the Go backend and the Vite dev server behind one HTTPS address. It prints the address (`make dev-address` prints it again later), which by default uses this machine's network IP on port 5173 so a phone or another computer can open it too. UI edits reload on save, and Go edits rebuild and restart the backend in a few seconds; if a Go build fails, the previous backend keeps running and the error is printed. A backend that stops on its own is restarted automatically. It requires Go and Node; media previews use `ffmpeg`, `vips`, and `pdftoppm` when installed.

Dev data lives in `~/outpost-dev-data` and survives restarts, so you only run first-time setup once. Before the backend applies a migration this data has not seen, `make dev` saves a snapshot of the whole folder. `make dev-snapshot` saves one by hand, `make dev-snapshots` lists them, and `make dev-restore` puts the newest back (`SNAPSHOT=<name>` for another). The five newest are kept. Stop a `make dev` running in a terminal before taking or restoring a snapshot.

The address is always HTTPS, signed by a local certificate authority, so sessions, cookies, and origin checks behave as they do on a real Instance. The first run creates a certificate authority in `~/outpost-dev-data/.dev/tls` (`ca.crt` and `ca.key`) and keeps it across restarts, restores, and network IP changes — only the server certificate is reissued. Trust `ca.crt` once per device to remove browser warnings (on macOS, add it to Keychain Access and set it to "Always Trust"; on iOS, install it as a profile and enable it under Settings → General → About → Certificate Trust Settings). To reuse an authority your devices already trust, place its `ca.crt` and `ca.key` in that folder before the first run.

On macOS, `make dev-install` registers a login service that runs the live Instance from the checkout where it was installed. `make dev-logs` follows its log, `make dev-address` prints its URL, and `make dev-uninstall` removes it. The service captures the `PATH` and `OUTPOST_*` variables from the shell that installed it and runs the runner binary built at install time, so re-run `make dev-install` after changing those settings or updating `cmd/outpost-dev`. One data folder serves one live Instance at a time; with the service installed, a separate `make dev` run needs its own `OUTPOST_DEV_DATA_DIR` and ports.

| Setting                    | Default              | Meaning                                                               |
| -------------------------- | -------------------- | --------------------------------------------------------------------- |
| `OUTPOST_DEV_DATA_DIR`     | `~/outpost-dev-data` | Where the dev data, snapshots, and logs live                          |
| `OUTPOST_DEV_HOST`         | `auto`               | Host in the address: `auto` (network IP), `localhost`, or a host name |
| `OUTPOST_DEV_PORT`         | `5173`               | Port of the HTTPS address                                             |
| `OUTPOST_DEV_BACKEND_PORT` | `18080`              | Loopback port the Go backend listens on behind Vite                   |

Signing in with Google requires `OUTPOST_DEV_HOST=localhost` or a host name, because Google does not redirect to a bare IP address; register the redirect URI with the `https://` address. Other `OUTPOST_*` environment variables reach the backend unchanged.

To run the two halves separately, start `npm --prefix web run dev` alongside an Outpost API. Started this way, Vite serves plain HTTP on loopback and proxies API and DAV requests to `http://127.0.0.1:8080`, or to `OUTPOST_DEV_BACKEND`. Set the API's `OUTPOST_PUBLIC_URL` to the loopback Vite origin (for example `http://localhost:5173`) so cookie-authenticated writes pass the origin check and qualify for the permanent same-machine loopback exception. Run `npm --prefix web test` for the frontend unit tests.

## Docker

For a production Instance, use the release image and the reference stack in `deploy/`, as described in [Install](https://github.com/tumbleweedlabs/outpost/wiki/Install#docker-compose).

The `compose.yaml` at the root of the repository is for quickstart and local development. It builds Outpost from your checkout and puts Caddy (`deploy/Caddyfile.local`, using Caddy's internal CA) in front of it over local HTTPS:

```sh
docker compose up --build -d
```

Open `https://localhost` to create the first Admin account (accept Caddy's internal CA warning once, or trust the root certificate from the `caddy-data` volume). Outpost stays off host ports on the private `outpost` bridge network with `OUTPOST_TRUSTED_PROXIES` set for Docker bridge subnets; Caddy binds `127.0.0.1:80` and `127.0.0.1:443` by default. Set `OUTPOST_HTTP_PORT`, `OUTPOST_HTTPS_PORT`, `OUTPOST_DOMAIN`, and `OUTPOST_PUBLIC_URL` to use different ports or a custom local hostname (for example `OUTPOST_HTTP_PORT=127.0.0.1:8080 OUTPOST_HTTPS_PORT=127.0.0.1:8443 OUTPOST_PUBLIC_URL=https://localhost:8443`). Data lives in the `outpost-data` volume mounted at `/var/lib/outpost` (with Caddy certificates in `caddy-data` and `caddy-config`), which `docker compose down` keeps and `--volumes` deletes. If you bind-mount a host directory instead, give UID/GID `10001:10001` ownership of it before starting Outpost.

The container image bundles FFmpeg, libvips with the libheif/libde265 HEIC decoder, and Poppler (`pdftoppm` and `pdftotext`). Outpost runs media helpers as isolated subprocesses. Inside the image, `/usr/share/doc/outpost/` contains Outpost's license, notices, Go dependency attributions, and exact Debian source links for bundled packages; Debian package licenses live under `/usr/share/doc/<package>/copyright`.

`bash scripts/test-docker.sh` (requires Docker Compose, `curl`, and `jq`) builds the image and runs it in a disposable Compose project behind Caddy over local HTTPS using the root `compose.yaml`, or the production reference stack when passed `--compose reference`. It runs `outpost doctor`, verifies HEIC, TIFF, PDF, and video previews, checks setup and sign-in across container restarts and replacements, tests Calendar/Contacts search and CalDAV/CardDAV reads with an App Password, and checks Mail startup with no accounts connected. Set `OUTPOST_IMAGE` to test a prebuilt image tag instead of building locally. The release workflow runs this check on each architecture before publishing ([release checklist](release-checklist.md#cut-a-release)).

## Verification and testing

Use the Go version in `go.mod` (`1.27.5`) and Node 26 (web, mobile, and shared packages typecheck with Go-native TypeScript 7.1, `typescript@7.1.2`, pinned identically across `web/package.json` and `mobile/package.json`). From a checkout or worktree, run:

```sh
make preflight-setup   # first use and after web/package-lock.json changes
make preflight         # both required checks on this machine
```

On Linux hosts that need Chromium system libraries, run `make preflight-setup PLAYWRIGHT_INSTALL_FLAGS=--with-deps`. Run one browser/build invocation per worktree at a time so binaries and diagnostic outputs stay isolated.

Common targets:

- `go test -race ./path/to/package` — targeted Go tests during iteration
- `make ci-go` / `make ci-contract` — full race-enabled Go suite or contract + web + Playwright suite
- `make check-config-docs` / `make generate-config-docs` — verify or regenerate [`docs/configuration.md`](configuration.md) from `internal/config`
- `make check-bundle` — verify frontend bundle size budgets and import boundaries against `web/build` (run after `make build` / `make build-binary`)
- `make check-vulns` — scan Go and production web dependencies for vulnerabilities
- `make check-deploy` / `make check-packaging` — validate `deploy/` manifests, systemd units, release binary, and Docker smoke tests
- `make pre-pr BASE=origin/main` — surface-aware blast-radius local gate run once before opening a PR: prints its plan up front, skips untouched `[vet]`, `[scripts]`, `[web]`, `[artifacts]`, and `[oasdiff]` (requiring a local `v1.0.0` tag) checks while expanding fail-closed on shared or unmapped paths, runs changed Go packages plus direct reverse-dependents, affected + cross-App Playwright specs, affected Swift tests (on macOS) and optional local Android JVM unit tests (when JDK, Android SDK, and `mobile/android/gradlew` are present), and `scripts/check-new-tests --fast --no-build`, then reports all failures together (`scripts/pre-pr --list` previews the plan without running it)
- `make refresh-ci-weights` — recompute `scripts/ci-weights/*.tsv` timing manifests from recent green `main` GitHub Actions runs (`scripts/refresh-ci-weights`)
- `make check-new-tests-fast BASE=origin/main` — lighter repeat check (`scripts/check-new-tests --fast`) running changed Go tests (`-race -count=3 -shuffle=on`) and Playwright specs (`--repeat-each=2`) without CPU saturation; add `--no-build` to reuse an existing binary
- `make check-new-tests BASE=origin/main` — full stress check for newly added or changed Go tests (`-race -count=5 -shuffle=on`) and Playwright specs (`--repeat-each=3`), then rerun under CPU load (`scripts/under-load`), useful when reproducing a suspected flake
- `make test-loaded` — run the full Go suite and all Playwright scenarios once under CPU load
- `make test-smoke` — build the embedded binary and run Chromium end-to-end tests against fresh temporary Instances (fails if Chromium requests any external HTTP origin; traces and logs saved to `web/test-results/` on failure)
- `make fmt` / `make lint` — format Go (`gofmt -s`) and JS/TS/CSS (`oxfmt`) surfaces, or run Go, JS/TS, shell, and workflow linters repo-wide
- `make lint-workflows` — lint `.github/workflows/` with `actionlint`
- Script self-tests: `make lint-scripts`, `make test-lint-scripts`, `make test-ci-go-vet`, `make check-interop-scripts`, `make test-go-test-shard`, `make test-e2e-shard`, `make test-refresh-ci-weights`, `make test-ci-plan`, `make check-node-version`, `make test-check-node-version`, `make check-js-tool-versions`, `make test-check-js-tool-versions`, `make check-root-hygiene`, `make test-check-root-hygiene`, `make check-drive-offline-contract`, `make check-drive-packaging-pins`, `make test-drive-packaging-pins`, `make test-build-release`, `make test-ghcr-manifest`, `make test-updates-release`, `make test-plan-vps-edge`, `make test-check-vulns`, `make test-check-api-break`, `make test-release-upgrade`, `make test-check-deploy`, `make test-check-binary`, `make test-check-new-tests`, `make test-pre-pr`, `make test-report-flakes`, `make test-report-perf-drift`, `make test-mobile-compat`, `make test-mobile-cd-workflows`, `make test-run-mobile-e2e`

### Linting, formatting, and advisory CodeRabbit reviews

- **TypeScript 7.1 & Oxc toolchain:** `web/` and `mobile/` pin `typescript@7.1.2`, `oxlint`, `oxlint-tsgolint`, and `oxfmt` to identical versions (enforced in CI) with `noUnusedLocals` and `noUnusedParameters` enabled.
- **Go linting & formatting (`.golangci.yml`):** A single always-on v2 `.golangci.yml` runs inside `make ci-go-vet` alongside `go vet` (default + `interop`) and strict `gofmt -s -l` (format locally with `make fmt`).
- **JS/TS/CSS linting & formatting (`.oxlintrc.json`, `.oxfmtrc.json`, `.editorconfig`):** Root `.oxlintrc.json` (`oxlint --deny-warnings`, including type-aware `oxlint-tsgolint` promise checks on production code) covers `web/`, `mobile/`, `packages/*`, and zero-dependency `drive/tray/` (via web's installed binaries), running alongside mobile's ESLint 9 configuration and custom AST rules. Root `.oxfmtrc.json` configures JS/TS/CSS formatting (single quotes in JS/TS, double quotes in CSS, 100-column width, AST-preserving without import/class sorting) while excluding generated files, lockfiles, notices, and byte-exact `testdata/` fixtures (paired with `.editorconfig`); strict `oxfmt --check` runs in `make ci-contract-web`, `make ci-mobile-static`, and `make lint`.
- **Top-level commands & external binaries:** Run `make fmt` to format and `make lint` to lint across surfaces (`make pre-pr` stays non-mutating and inherits static lint and contract gates automatically). External binaries outside `node_modules` (`golangci-lint`, `actionlint`, `shellcheck`) fail hard when `CI` is set and warn-and-skip locally if absent; `gofmt`, `tsc`, `oxlint`, and `oxfmt` always run strictly whenever invoked. *(Note: Homebrew Go on macOS omits `GOROOT/LICENSE`, so `make check-notices` fails locally on macOS while passing on `ubuntu-latest` CI runners.)*
- **Git blame ignore setup (`.git-blame-ignore-revs`):** Root [`.git-blame-ignore-revs`](../.git-blame-ignore-revs) records the bulk formatting commits so GitHub's web Blame view applies it automatically, and local `git blame` skips them after running once per checkout:

  ```sh
  git config blame.ignoreRevsFile .git-blame-ignore-revs
  ```

- **Advisory CodeRabbit PR reviews & optional local CLI:** Root [`.coderabbit.yaml`](../.coderabbit.yaml) configures CodeRabbit strictly as an advisory reviewer (`request_changes_workflow: false`, `commit_status: false`, never a required merge check) with complementary `gitleaks`, `semgrep`, `zizmor`, and `hadolint` analyzers and `path_filters` keeping normal spec PRs under CodeRabbit's 500-file review limit. *(Note: CodeRabbit's free OSS plan skips automatic PR reviews while the repository has fewer than 10 GitHub stars; comment `@coderabbitai review` on a PR to trigger one manually until then.)* For oversized >500-file mega-spec PRs, contributors and agents may optionally run scoped local reviews per surface before opening the PR (never gated in CI):

  ```sh
  coderabbit review --committed --dir <surface> --agent
  # Example surfaces: internal/, web/, mobile/
  ```

### Local HTTPS in Go and Playwright tests

- **Go `TestInstance` (`internal/testutil`):** `testutil.NewTestInstance` starts its `httptest.Server` over local TLS (`https://127.0.0.1:<port>`) by default and sets `OUTPOST_PUBLIC_URL` to that `https://` address, so `__Host-outpost_session` cookies, `Secure` attributes, and HTTPS behavior are exercised by default. Pass `testutil.WithPlainHTTP()` only when a test specifically needs a plain-HTTP listener (for example, to test plain-HTTP refusal, same-machine loopback HTTP, or `X-Forwarded-Proto` reverse-proxy handling against an `https://` `OUTPOST_PUBLIC_URL`).
- **Playwright E2E (`web/e2e/`):** `web/e2e/global-setup.ts` generates one shared self-signed loopback TLS certificate (`localhost`, `127.0.0.1`, `::1`) for the test run, exports it to Node workers via `NODE_EXTRA_CA_CERTS` (plus `OUTPOST_E2E_TLS_CERT`, `OUTPOST_E2E_TLS_KEY`, and `OUTPOST_E2E_TLS_SPKI_HASH`), and passes `--ignore-certificate-errors-spki-list` to Chromium. The `origin` fixture in `web/e2e/instance.ts` fronts each test Instance with a local HTTPS reverse proxy by default (`httpsProxy: true`, setting `OUTPOST_PUBLIC_URL` to the proxy's `https://127.0.0.1:<port>` origin and `OUTPOST_TRUSTED_PROXIES=127.0.0.1/32`). Set `test.use({ httpsProxy: false })` only for plain-HTTP-specific scenarios, and use `newTestContext(browser, options)` (which sets `ignoreHTTPSErrors: true`) when opening extra browser contexts.

### Mobile emulator & simulator QA (required way of working)

Unit tests (`make ci-mobile-checks`) and Node live-server integration tests (`npm --prefix mobile run test:integration`) do not execute Hermes, native Fabric layout, `WKWebView` / Android `WebView`, `@expo/dom-webview`, or iOS `NSURLSession` SSE streaming. Every mobile feature or Wave PR follows this required workflow before being marked ready for review:

1. **Define an itemized emulator/simulator testing list** in `mobile/docs/` (for example, [`mobile/docs/wave1-emulator-checklist.md`](../mobile/docs/wave1-emulator-checklist.md)) covering every user-facing screen, gesture/drawer, offline/online seam, dark-mode check, and native module surface introduced or modified by the change.
2. **Run a live local HTTPS Showcase Instance** (`outpost -tags webui` + `outpost-seed -showcase` + `outpost-fakemail`) with its ephemeral root CA trusted in the simulator keychain (`simctl keychain <udid> add-root-cert <ca.crt>`) or emulator user-CA store.
3. **Interactively verify every item on the testing list** on a booted iOS Simulator and/or Android Emulator (using `device_open` / `agent-device` / `device_screenshot` in T3 Code so visual and accessibility regressions are inspected directly), fixing any real-runtime or layout bugs discovered on-device and adding regression tests before finishing.
4. **Keep physical-device-only checks separate** (for example, release-build Android `dumpsys gfxinfo` benchmarks, real camera HEIC capture, and overnight background-task wakeups) in the matching `mobile/docs/wave*-real-device-checklist.md` human sign-off ticket.

### Required checks

Pull requests merge into `main` only when GitHub Actions checks (`all-go` and `all-contract` in `.github/workflows/ci.yml`) pass. The `plan` job (`scripts/ci-plan`) is the single source of truth for job gating across triggers:

- **Docs-only fast path:** PRs and `main` pushes touching only unverified documentation (`docs/` excluding CI-checked `docs/configuration.md`, `docs/outpost-drive-install.md`, and `docs/development.md`, plus `CHANGELOG.md`, `GLOSSARY.md`, and `README.md`, and excluding `drive/linux/omarchy-plugin/README.md`) skip heavy suites.
- **Full balanced runs & planner gating:** On `workflow_dispatch`, every job runs unconditionally (11 Go jobs across `go-vet`, 4 `go-app`, 2 `go-drive`, and 4 `go-rest` slices; 22 contract jobs across `build-binaries`, `contract-scripts`, `contract-web`, `contract-checks`, `mobile-checks`, 2 `mobile-unit` shards, `mobile-integration`, split `mobile-native-ios` on macOS and `mobile-native-android` on Linux, `drive-checks`, `drive-macos-checks`, and 10 containerized `e2e` slices on `mcr.microsoft.com/playwright:v1.65.1-noble` with `PLAYWRIGHT_WORKERS: 2`, `retries: 1`, and zero `apt` calls). On non-docs pushes to `main`, core Go, web, contract, mobile JS, and E2E suites run in full while `plan` gates `drive-checks`, `drive-macos-checks`, `mobile-native-ios`, and `mobile-native-android` to pushes touching their surfaces. On non-docs PRs, `CI_PR_SELECTION_MODE` (`off`, `shadow` default, or `enforce`) controls whether focused selection runs in shadow audit mode or skips untouched surfaces.
- **Fast Go discovery, native Drive packaging, and bounded caches:** `scripts/go-test-shard` uses static Go AST discovery (`scripts/go-test-shard-list.go`) with median-weight fallback (`scripts/ci-weights/*.tsv`). Linux Go jobs disable built-in `setup-go` caching (`cache: false`) and share `go-mod-Linux-*` read-only; rolling Go jobs use isolated per-profile `GOCACHE`s (`vet`, `race`, `webui`, `vps-edge`) pruned to the active commit working set by `scripts/gocache-trim` with a single `main`-only saver per family, `-count=1` on test slices, and `ci.yml:prune-ci-caches` retaining 1 active generation per single-family prefix on `main` (budgeted at 8.19 GB peak / 6.46 GB daily steady-state under the 9.00 GB ceiling in [`.github/ci-cache-budget.md`](../.github/ci-cache-budget.md)). `drive-checks` builds Outpost Drive Linux packages natively on the runner (`OUTPOST_DRIVE_NO_DOCKER_FALLBACK=1`) with pinned `nfpm` + AppImage runtime (`make check-drive-packaging-pins`) and enforces the Debian trixie glibc `2.41` ceiling. `all-go` and `all-contract` validate every gated job and exact green job count against the plan.

### Nightly flake hunting

`.github/workflows/nightly-flake.yml` runs once nightly on `main` (`09:00 UTC`) and on manual `workflow_dispatch` (with optional `go_count` and `e2e_repeat` inputs). A lightweight `setup` job republishes top-level single-source shard counts, and `build-binaries` compiles `web/build` and the five Go binaries once into the `nightly-binaries` artifact consumed by all 10 containerized `e2e` shards (`PLAYWRIGHT_WORKERS: 2`, `--repeat-each=3`, `--retries=0`, `PW_TRACE=1`). Alongside 4 `go-app`, 2 `go-drive`, and 4 `go-rest` shards (`-race -shuffle=on -count=2`), nightly runs `mobile-checks`, native `drive-checks`, `drive-macos-checks`, unconditional `drive-trixie-packaging` (Debian trixie container parity), and unconditional `mobile-native-ios` + `mobile-native-android`, feeding all JSON reports and shard statuses into `scripts/report-flakes`. On `refs/heads/main`, `report-flakes` opens or comments on deduplicated `Flaky test: <key>` issues (flagging `N/N` failures as likely regressions and collapsing >10 failures into a single summary issue); on any other ref it runs with `--dry-run`.

### Notices, seeding, and the load gate

- **Dependency notices:** `NOTICE` and `notices/` record licenses for every Go and web dependency shipped in the binary. Run `make generate-notices` after adding or upgrading dependencies and commit the result. `make check-notices` and `make check-licenses` run in `all-contract`; release builds refuse to start without valid notices.
- **Reference & Showcase Workspace seeder:** `cmd/outpost-seed` populates a data directory with either a realistic Reference Workspace ([ADR-0017](adr/0017-phased-mvp-build-sequence-and-testing-strategy.md) — ~10,000 emails, 5,000 Drive files, 1,000 Notes, 2,000 events, and 2,000 Contacts, using an ephemeral fake mail server unless `-imap-addr` is given) or the deterministic Showcase Workspace (`-showcase`, Maya Lin's demo Workspace used for README and wiki screenshots, anchored to a fixed date with `-anchor`, defaulting to `2026-12-08T09:00:00` local):

  ```sh
  go run ./cmd/outpost-seed -data-dir /tmp/outpost-seed
  go run ./cmd/outpost-seed -showcase -data-dir /tmp/outpost-showcase
  ```

  Flags like `-emails`, `-files`, `-notes`, `-events`, `-contacts`, and `-seed` adjust Reference Workspace counts and determinism; `-showcase` prints the Maya Lin login credentials and anchor timestamp on stdout (and in `-json` output). Run with `-h` to list all flags.
- **Docs screenshots:** `make docs-screenshots WIKI_DIR=<wiki checkout>` builds throwaway `outpost` and `outpost-seed` binaries, seeds a fresh Showcase Workspace in a temporary directory, captures the README (`docs/images/`) and wiki (`<WIKI_DIR>/images/`) shots at `2880×1800` via `web/playwright.docs.config.ts`, and replaces files in place only when visibly changed. Omit `WIKI_DIR` to update README screenshots only; pass `README_DIR=<dir>` to redirect README output.
- **Load gate:** `make load-gate` builds a release binary, seeds a Reference Workspace, and checks idle memory, startup time, and list/search latency against `internal/loadgate/baseline.json` (`make load-gate LOADGATE_ARGS=-record` records a new baseline; see [the load-gate baseline](release-checklist.md#the-load-gate-baseline)).

### Protocol interop (DAV and mail)

`make test-interop` runs `interop`-tagged tests against real servers and clients on loopback ports:

- Outpost's sync client against [Radicale](https://radicale.org) (CalDAV/CardDAV discovery, conditional writes, incremental sync, and conflict handling)
- Outpost's DAV server against [vdirsyncer](https://vdirsyncer.pimutils.org) (discovery, two-way sync, and idempotent repeats)
- Outpost's mail client against digest-pinned [Dovecot](https://www.dovecot.org) (IMAP/POP3) and [Mailpit](https://mailpit.axllent.org) (SMTP) Docker containers (TLS/STARTTLS/STLS, certificate pinning, `QRESYNC`/`CONDSTORE`, `IDLE`, flags/moves, folder operations, drafts, SMTP send + Sent append, POP3 retention, and remote `SEARCH`)

Requires `python3` with `venv` and a running Docker daemon. Pinned Python packages (`scripts/interop/requirements.txt`) install into `~/.cache/outpost/interop` (or `$OUTPOST_INTEROP_CACHE`). To update pinned DAV dependencies, edit `scripts/interop/requirements.in` and run `scripts/interop/lock`.

`.github/workflows/interop.yml` runs automatically on release builds, on PRs carrying the `interop` label, or manually via `gh workflow run interop.yml -R tumbleweedlabs/outpost --ref <branch>`.

## Continuous delivery and dogfooding

Merged, verified changes on `main` flow continuously to the maintainer's DreamHost VPS Instance and daily-driver phones without Expo EAS or unmerged-PR hot-loading. All live deployment dispatches sit behind three independent default-off repository variables (`ENABLE_VPS_EDGE_DEPLOY`, `ENABLE_UPDATES_RELEASE_DEPLOY`, `ENABLE_MOBILE_DOGFOOD`), and public `tumbleweedlabs/outpost` holds no VPS SSH keys or Coolify tokens.

### GHCR tag contract, durable delivery state, and rollback barriers

- **Public `ghcr.io/tumbleweedlabs/outpost` tags:**
  - **`:edge-<short-sha>` and `:edge` (`linux/amd64` only):** After both required `main` checks (`all-go` and `all-contract`) pass on a non-docs run, `vps-edge-build` in `.github/workflows/ci.yml` reuses `web/build` from `ci-binaries.tar` and a warm Go cache to re-link `./cmd/outpost` with `version.ServerVersion=0.0.0-dev.<short-sha>`, packages it via `Dockerfile --target prebuilt` (sharing the `runtime-base` stage with formal builds; tested locally with `bash scripts/test-docker-prebuilt.sh`), and promotes immutable `:edge-<short-sha>` with OCI annotations `org.opencontainers.image.revision` and `org.outpost.commit_count`. A separate serialized job (`vps-edge-promote`, `queue: max`) re-inspects `:edge` via `scripts/ghcr-manifest inspect --json`, runs `scripts/plan-vps-edge` over `main` git ancestry so out-of-order CI runs never regress `:edge` and docs-only pushes never strand earlier server/web merges, advances `:edge` monotonically, and dispatches `outpost-edge` to private `tumbleweedlabs/outpost-ops` when `ENABLE_VPS_EDGE_DEPLOY == 'true'`.
  - **`:stable` and `:release` (`linux/amd64,linux/arm64`):** `.github/workflows/publish-release.yml` verifies via the GitHub Releases API that `<tag>` exists and is published (rejecting unpublished drafts). Published whole-number non-prereleases (`vX.Y.Z`) run under one shared FIFO queue (`publish-release-aliases`, `queue: max`), promote `:stable` then `:release` to `<tag>`'s verified multi-arch digest, verify all three tags resolve to the same digest (converging cleanly on re-run if the second write fails), and refuse downgrades unless `-f allow_downgrade=true` is passed. Published pre-releases (`vX.Y.Z-rc.*` or `prerelease: true`) keep only their own version tag and never move `:stable` or `:release`.
- **Durable delivery state and rollback barriers:**
  - *VPS edge:* GHCR `:edge`'s `org.opencontainers.image.revision` annotation plus `main` git ancestry serves as the public delivery cursor; private `tumbleweedlabs/outpost-ops` enforces an on-host deploy lock, digest verification against immutable `:edge-<short-sha>`, and a monotonic barrier so edge dispatches never regress `:vps` or displace a queued formal release or manual `rollback-vps` rollback.
  - *Mobile dogfood:* `outpost-updates` durably stores per-platform `/api/fingerprints/{platform}` (`fingerprint`, `buildNumber`, `nativeGitSha`, `uploadedAt`, `nativeSequence`) and `/api/delivery-state/{platform}` (`lastDeliveredGitSha`, `lastDeliveredKind`, `deliverySequence`, `runtimeVersion`, `updateId`, `buildNumber`, `updatedAt`) in atomic `state.json` commits with three independent monotonic sequences (`publishSequence`, `nativeSequence`, `deliverySequence`) plus `Idempotency-Key` deduplication (7-day TTL, 512 entries). `mobile/scripts/plan-mobile-dogfood.mjs` evaluates cumulative mobile/shared-package diffs per platform against `lastDeliveredGitSha` so delayed native completions or intervening docs commits never drop changes.

### Online SQLite snapshots vs. full-volume cold recovery

Because schema migrations are forward-only ([ADR-0007](adr/0007-instance-administration-tls-observability-and-backup.md), [ADR-0017](adr/0017-phased-mvp-build-sequence-and-testing-strategy.md), [ADR-0025](adr/0025-migration-numbers-are-assigned-when-a-branch-is-updated.md)), VPS deploys keep three backup formats separate:

1. **Online SQLite pre-deploy snapshot (`outpost backup` `.tar.gz`):** `outpost-ops` runs `outpost backup` (`VACUUM INTO`) inside the running container (~2–10s, no extra container stop), verifies it with `outpost backup verify`, copies it into `~/outpost-backups-edge/<volume>/` (`0700`/`0600`, keep `10`), and removes temporary files from `/var/lib/outpost`. Used by `rollback-vps` when rolling back across a forward-only migration (with explicit disclosure of post-snapshot database write loss and phase-aware failure handling that never auto-restarts a newer container if DB replacement fails mid-restore).
2. **Automatic pre-migration raw `.db` safety copy:** created automatically by Outpost immediately before applying schema migrations.
3. **Full-volume cold backup (`.tar.gz`):** taken during formal `v*` releases with the container stopped in `~/outpost-backups/<volume>/` (keep `3`, alongside a CLI-compatible SQLite snapshot). Never evicted by frequent `main` edge deploys; reserved for full Drive and mail-cache disaster recovery.

### Self-hosted `outpost-updates` (`updates.outpost.tumbleweedlabs.com`)

`cmd/outpost-updates` and `internal/updates` implement a standalone, stdlib-only Expo Updates Protocol v1 HTTP server (no third-party Go modules) packaged into a non-root `scratch` image (`Dockerfile.updates`, `USER 10001:10001`, `EXPOSE 8080`, no published host ports) and released via `updates-v*` tags and `.github/workflows/updates-release.yml` to `ghcr.io/tumbleweedlabs/outpost-updates`.

- **Coolify hosting and upgrades:** Runs as its own Coolify service in the `Outpost` project behind Traefik TLS at `https://updates.outpost.tumbleweedlabs.com`, with one persistent volume at `/var/lib/outpost-updates`, mounted read-only public `certificate.pem` (`OUTPOST_UPDATES_CERT_FILE`), and a Bearer publish token (`OUTPOST_UPDATES_PUBLISH_TOKEN` or `OUTPOST_UPDATES_PUBLISH_TOKEN_FILE`). The RSA private signing key never touches the VPS. Because the `scratch` container contains no shell, `curl`, or `wget`, configure external HTTP `GET /healthz` probes via Coolify/Traefik rather than in-container `HEALTHCHECK` commands. See [Cut an Outpost Updates release](release-checklist.md#cut-an-outpost-updates-release-updates-v) for upgrade steps.
- **Retention and GC:** Keeps the latest 5 updates per active native runtime across the last 3 native runtimes per platform (always keeping the currently registered native fingerprint runtime), with a 30-day minimum unreferenced-asset grace window and lock-synchronized staging (`<dataDir>/staging`) so concurrent GC never removes in-flight publish blobs.

### Single-app phone dogfooding and the `mobile/native-compat.json` rule

Daily-driver iPhone/iPad and Android phones run one production-identity `Outpost` app (`com.tumbleweedlabs.outpost`) installed from TestFlight Internal (`Dogfood` group) and Google Play Internal Testing (`internal` track), keeping Keychain credentials, SQLite databases, `Push Relay`, Share Sheet, and Files app integration intact across updates. `Outpost Dev` (`com.tumbleweedlabs.outpost.dev`) remains an ephemeral local-Metro shell for unmerged branch hacking.

- **Shared `@expo/fingerprint` config (`mobile/fingerprint.config.js`):** Consumed identically by `mobile/scripts/compute-fingerprint.mjs` and Expo native builds (`runtimeVersion: { policy: "fingerprint" }`). Strips volatile `extra.outpostBuild` provenance so pure JS/TS merges and commit-SHA changes keep the same fingerprint, while hashing `mobile/native-compat.json`, `mobile/identity.manifest.json`, `mobile/fingerprint.config.js`, native modules/plugins, `modules/outpost-share/ios`, `assets/app-icons`, and the active public signing certificate (`mobile/certs/certificate.pem` when `OUTPOST_MOBILE_DOGFOOD_OTA=1`).
- **OTA-vs-native SQLite compatibility marker rule:** Pure JS/TS UI, state, styling, and bug fixes compatible with the current native bridge and local SQLite schema ship via signed OTA within ~2–3 minutes of `main` CI completion (`.github/workflows/mobile-dogfood.yml`). Any PR adding a forward-only on-device SQLite schema migration or changing a native bridge contract must increment `nativeCompatVersion` in `mobile/native-compat.json` so the shared fingerprint changes and CI cuts signed native builds instead of publishing an incompatible OTA. Manual `workflow_dispatch` with `force_native` remains available as an escape hatch; `force_ota` never bypasses fingerprint compatibility. See [`mobile/docs/release-signing-runbook.md`](../mobile/docs/release-signing-runbook.md) for signing, rotation, activation order, and live rollout drills.

### Measured GitHub Actions cache budget

GitHub Actions imposes a 10 GiB repository cache cap (tracked since Wave 1 Spec 1). Measurements taken on 2026-12-28 via `gh api repos/tumbleweedlabs/outpost/actions/cache/usage` and local build outputs during `#1569`:

- **Total repository cache footprint:** Budgeted at **8.19 GB peak** (with 7-day release Docker caches active) / **6.46 GB daily steady-state** in [`.github/ci-cache-budget.md`](../.github/ci-cache-budget.md), enforced by `scripts/gocache-trim` (working-set pruning before rolling `main` saves), `ci.yml:prune-ci-caches` (`scripts/prune-ci-caches`, single-generation retention on `main` + closed-PR cleanup), and retirement of duplicate `setup-go-Linux-*` and combined `mobile-e2e.yml` npm caches (#1576).
- **`vps-edge-build` (`ci.yml`):** Restores `go-vet`'s `go-mod-Linux-*` module cache read-only (avoiding duplicating ~304 MiB of `~/go/pkg/mod`), maintains one dedicated rolling `vps-edge-go-trimpath-webui-*` Go build cache (pruned per commit via `scripts/gocache-trim`), and stores Docker layer cache inline in GHCR (`cache-from: type=registry,ref=...:edge`, `cache-to: type=inline`) rather than adding a GHA BuildKit cache entry.
- **`updates-release` (`updates-release.yml`):** Uses ~22.8 MiB of scoped GHA BuildKit/Go cache (`scope=updates-release`) and builds a ~5.2 MiB `scratch` image.

## API contract

After changing HTTP API endpoints or schemas, run `make generate-openapi` and commit both [`api/openapi.json`](../api/openapi.json) and [`packages/api-client/src/schema.d.ts`](../packages/api-client/src/schema.d.ts).

- `make check-openapi` diffs the live CLI OpenAPI dump against `api/openapi.json`, verifies generated TypeScript types, and runs `tsc --noEmit`.
- `make oasdiff BASE=origin/main` runs `scripts/check-api-break` (also part of `all-contract`). Before the `v1.0.0` tag exists it reports changes against `BASE`; once `v1.0.0` is tagged it fails on any breaking change to `/api/v1` ([ADR-0013](adr/0013-api-contract-delta-sync-streaming-and-versioning.md)).
- `go test ./internal/app -run TestOpenAPIWorkspaceIDIsolation` verifies that every authenticated `{id}` operation has a workspace-isolation test covering authorized access and cross-Workspace denial.
- Share Link policy is exposed as `limits.share_max_lifetime_hours` on `GET /api/v1/me/capabilities`, updated via `shares_max_lifetime_hours` on `PATCH /api/v1/admin/settings`, and bulk-revoked per User via `POST /api/v1/admin/users/{id}/share-links/revoke`.
