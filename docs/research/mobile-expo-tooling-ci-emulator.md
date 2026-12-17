# Research: Expo Monorepo API Sharing, React Native Runtime Primitives, Mobile CI, and T3 Code Emulator Workflow

- **Ticket:** `#978` (Parent Wayfinder map: `#975`)
- **Feeds:** `#987` (repo tooling, shared API client, CI checks, emulator branch-review workflow) and `#986` (OS integration: share sheet, Share Links, deep links, notification routing)
- **Date:** 2026-12-17

---

## 1. Monorepo & Shared API Client Between `web/` and `mobile/`

### 1.1 Expo SDK, React Native, React, and Node 26 Compatibility

| Component | Current Version / Requirement | Primary Source |
| :--- | :--- | :--- |
| **Expo SDK** | **SDK 58** (latest stable); SDK 57 prior | [Expo SDK reference](https://docs.expo.dev/versions/latest/) |
| **React Native** | **0.88** (SDK 58) / 0.86 (SDK 57) | [Expo SDK reference](https://docs.expo.dev/versions/latest/) |
| **React** | **19.3.0** (SDK 58) / 19.2.3 (SDK 57) | [Expo SDK reference](https://docs.expo.dev/versions/latest/) |
| **Minimum Node.js** | **22.13.x** (even-numbered LTS/current lines supported; odd releases like 23/25 unsupported) | [Expo SDK reference](https://docs.expo.dev/versions/latest/) |
| **Outpost Node.js** | **Node 26** (`node-version: 26` in CI; `v26.13.1` / `npm 11.20.0` locally) | `.github/workflows/ci.yml:146,196` |
| **Outpost `web/` React** | `react@19.3.1`, `react-dom@19.3.1`, `vite@8.4.0`, `typescript@5.9.3` | `web/package.json:45-46,62-63` |

- **Node 26 compatibility:** Expo SDK 57 and SDK 58 require Node `>=22.13.x` on even release lines. Node 26 is an even-numbered release above the 22.13.x floor and works for Expo CLI, Metro bundling, TypeScript typechecking, and Jest in local development and GitHub Actions `ubuntu-latest` CI. (If EAS cloud build images are ever used optionally, Expo's default cloud containers pin Node `22.23.x` unless overridden in `eas.json`.)
- **React version alignment & isolation risk:** Expo SDK 58 pairs with `react@19.3.0`, whereas `web/` pins `react@19.3.1` (`web/package.json:45-46`). Even a patch drift (`19.3.0` vs `19.3.1`) can trigger React Native renderer mismatch errors (`Incompatible React versions: The "react" and "react-native-renderer" packages must have the exact same version`) if a shared root workspace hoists `web/`'s React into `mobile/`. Keeping `mobile/node_modules` isolated from `web/node_modules` eliminates this failure mode completely.

### 1.2 Metro Monorepo Resolution & Expo DOM Components (`"use dom"`)

- **Expo SDK 52+ automatic monorepo support:** `@expo/metro-config` (`expo/metro-config`) automatically detects workspace-based monorepos (`npm`, `pnpm`, `Yarn`, `Bun`), configures file watching/module resolution across workspace packages, and enables `experiments.onDemandFilesystem` lazily ([Expo Monorepos guide](https://docs.expo.dev/guides/monorepos/)). When a root workspace *is* used, manual `watchFolders`, `resolver.nodeModulesPaths`, `resolver.extraNodeModules`, and `resolver.disableHierarchicalLookup` should be omitted.
- **Non-workspace sibling sharing with Metro:** When `mobile/` keeps its own lockfile (no root workspace), `mobile/metro.config.js` can explicitly add `watchFolders = [path.resolve(__dirname, '../packages')]` and `resolver.nodeModulesPaths = [path.resolve(__dirname, 'node_modules')]` (plus `resolver.disableHierarchicalLookup = true`) so Metro watches and Fast-Refreshes shared TypeScript packages under `packages/` while resolving every runtime dependency strictly from `mobile/node_modules`.
- **Expo DOM Component (`"use dom"`) constraints for CodeMirror 6 (`ADR-0035`):**
  - `"use dom"` compiles a component into an isolated native WebView proxy (`@expo/dom-webview` / `react-native-webview`) bundled through Expo's web Metro pipeline ([Expo DOM components guide](https://docs.expo.dev/guides/dom-components/)).
  - **Hard architectural boundaries:** DOM components **cannot accept React `children`**, **cannot render native views inside**, **cannot be Expo Router `_layout` routes**, **do not share React context** (`QueryClient`, router, Zustand stores) with the outer native tree, **require all props to be JSON-serializable**, and **require callback props (native actions) to be top-level `async` functions** ([Expo DOM components guide](https://docs.expo.dev/guides/dom-components/)).
  - **Direct impact on Outpost's Notes editor:** `web/src/notes/markdown-editor.tsx:1-40` currently imports `@tanstack/react-query`, `@tanstack/react-router`, `createPortal`, `web/src/components/ui/popover`, `web/src/drive/uploads`, and `web/src/api/client` directly alongside `@codemirror/*`. Extracting pure CodeMirror 6 state/extensions/widgets into a shared package (`packages/notes-editor-core`) with zero router/query/shell dependencies is therefore required for `"use dom"` regardless of workspace layout.

### 1.3 Audit of Existing Outpost Repo Assumptions Around `web/`

Moving `web/` into root npm workspaces would hoist `web/package-lock.json` and `web/node_modules/` to the repository root. The following existing repository files explicitly assume `web/package-lock.json` and `web/node_modules/` exist inside `web/`:

| File / System | Exact Assumption | Citation |
| :--- | :--- | :--- |
| **`Makefile`** | 16 targets invoke `npm --prefix web ...` (`generate:api`, `check:api`, `typecheck`, `ci`, `build`, `test`, `test:e2e`, `check:bundle`, `check:licenses`) | `Makefile:14,19-20,43,47,71,75,80,85,89,132-133,236,305,318,327` |
| **`web/scripts/export-licenses.mjs`** | Reads `package-lock.json` from `web/` CWD and locates package directories under `web/node_modules/` to collect `NOTICE` files | `web/scripts/export-licenses.mjs:25-42` |
| **`cmd/outpost-notices/collect.go`** | Requires `web/build` and runs `node scripts/export-licenses.mjs` with `cmd.Dir = filepath.Join(root, "web")` | `cmd/outpost-notices/collect.go:34-37,269-275` |
| **`web/scripts/check-licenses.mjs`** | Runs Vite in-memory with `build.license` and resolves `tailwindcss/package.json` from `web/` | `web/scripts/check-licenses.mjs:9-28` |
| **`web/vite.config.ts` & `web/scripts/check-bundle.mjs`** | `normalizeModuleId` computes paths relative to `webRoot`; `bundleModules()` only indexes `src/` modules; `checkImportBoundary` rejects static imports from guarded router/shell modules unless target starts with `src/` or `node_modules/` | `web/vite.config.ts:74-79,116`; `web/scripts/check-bundle.mjs:189-201,345-373` |
| **`scripts/check-vulns` (+ `.test.sh`)** | Hard-checks `[[ -f web/package-lock.json ]]` and runs `npm --prefix web audit --omit=dev --package-lock-only` | `scripts/check-vulns:40-54`; `scripts/check-vulns.test.sh:43,107,168` |
| **`scripts/build-release` (+ `.test.sh`)** | Checks `[[ ! -d web/node_modules ]]` before `npm --prefix web ci` and `npm --prefix web run build` | `scripts/build-release:142-145`; `scripts/build-release.test.sh:39,187-199` |
| **`cmd/outpost-dev/` (+ `dev_test.go`)** | Launches `web/node_modules/vite/bin/vite.js`, stats `web/package-lock.json` vs `web/node_modules/.package-lock.json`, and watches `web/package-lock.json` | `cmd/outpost-dev/supervisor.go:325,392-398`; `cmd/outpost-dev/watch.go:37`; `cmd/outpost-dev/dev_test.go:170,216` |
| **`scripts/docs-screenshots`** | Checks `[[ -d web/node_modules ]]` and runs `$repo_root/web/node_modules/.bin/playwright` | `scripts/docs-screenshots:105,116,131` |
| **GitHub Actions workflows** | `ci.yml`, `release.yml`, and `nightly-flake.yml` set `cache-dependency-path: web/package-lock.json` and run `npm --prefix web ci` | `.github/workflows/ci.yml:148-149,198-202`; `.github/workflows/release.yml:145-147`; `.github/workflows/nightly-flake.yml:414-418` |
| **Go `//go:embed`** | Embeds `web/build` (production `-tags webui`) or `web/dist` (placeholder). **Unaffected** by `packages/` or `mobile/` as long as `npm --prefix web run build` writes `web/build` | `web/embed.go:6-12`; `web/embed_production.go:9`; `web/embed_placeholder.go:9` |

### 1.4 Cleanest Workspace Strategy Comparison (for `#987`)

| Strategy | How Sharing Works | Impact on Existing `web/` & Go Tooling | Recommendation |
| :--- | :--- | :--- | :--- |
| **Option A: Root npm workspaces (`["packages/*", "web", "mobile"]`)** | Single root `package-lock.json` + hoisted `node_modules/`. Zero-config Metro monorepo resolution. | **High blast radius:** breaks all 10 systems above (`export-licenses.mjs`, `check-vulns`, `build-release`, `outpost-dev`, 3 workflows, 4 test suites) and risks React `19.3.1` vs `19.3.0` hoisting conflicts. | **Avoid** unless migrating the entire repo's JS tooling deliberately. |
| **Option B: Standalone `web/` + shared TS source `packages/*` + standalone `mobile/`** | `web/` keeps `web/package-lock.json` & `web/node_modules/`. `mobile/` keeps `mobile/package-lock.json` & `mobile/node_modules/`. Shared code lives in `packages/api-client/` (including the single generated 1.9 MB `schema.d.ts`) and `packages/notes-editor-core/`. `web/` resolves `@outpost/*` via `tsconfig.json` `paths` + `vite.config.ts` `resolve.alias`; `mobile/` resolves `@outpost/*` via `tsconfig.json` `paths` + `metro.config.js` `watchFolders` + `resolver.nodeModulesPaths`. | **Minimal blast radius:** zero changes to `web/package-lock.json`, `export-licenses.mjs`, `check-licenses.mjs`, `check-notices`, `check-vulns`, `build-release`, `outpost-dev`, or `go:embed`. Requires only a small allowlist tweak in `web/vite.config.ts:74-79,116` and `web/scripts/check-bundle.mjs:345-373` so `../packages/api-client/` is classified as first-party source (and `../packages/notes-editor-core/` stays lazy-loaded in the Notes chunk). Third-party deps (`openapi-fetch`, `eventsource-parser`, `@codemirror/*`) stay declared in `web/package.json` and `mobile/package.json` respectively, so Vite's license & NOTICE collector accounts for 100% of bundled web deps unchanged. | **Recommended** cleanest fit for Outpost. |

**What belongs in `packages/api-client` (all runtime-agnostic TypeScript):**
- Generated `src/schema.d.ts` from `api/openapi.json` via `openapi-typescript` (avoiding duplicating a 1.9 MB generated file across `web/` and `mobile/`; `make generate-openapi` writes it once and `make check-openapi` verifies drift + runs both `web` and `mobile` `typecheck`).
- Parameterized `createOutpostClient({ baseUrl, fetch, authMiddleware })` wrapper around `openapi-fetch` (replacing the browser-relative singleton in `web/src/api/client.ts:1-4`).
- `APIError`, `checkResponse`, `requireData` (`web/src/api/result.ts`), `newIdempotencyKey` (`web/src/api/idempotency.ts` — already uses `crypto.getRandomValues`, which is available on Hermes via `expo-crypto`/WebCrypto polyfill or global `crypto`), `LATEST_SEQ_HEADER` / `parseLatestSeq` / `query-seq` (`web/src/api/query-seq.ts`), shared TanStack Query key factories (`web/src/api/queries.ts` patterns, parameterized by Instance URL on mobile per `#975`), and pure SSE reconnect/event-parsing state machine (`eventsource-parser` `createParser`).

**License compliance boundary (`ADR-0001`):**
- `cmd/outpost-notices` collects notices shipped inside the Go server binary (`web/build` + Go modules). Mobile app dependencies are shipped in the iOS/Android app binaries, not the Go server binary, so `mobile/` should run its own `mobile/scripts/check-licenses.mjs` enforcing `ADR-0001`'s permissive allowlist (`Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `MIT`, `OFL-1.1`) without polluting the server binary's `notices/` bundle.

---

## 2. React Native Runtime Behavior for Outpost's `/api/v1` Primitives

### 2.1 Server-Sent Events (`GET /api/v1/events`)

**Outpost server contract (`ADR-0013`, `internal/sse/hub.go`, `internal/httpapi/sse_openapi.go`):**
- Accepts OAuth 2.0 `Authorization: Bearer <token>` and `Last-Event-ID: <seq>` request headers (`internal/sse/hub.go:339`, `internal/httpapi/sse_openapi.go:97`).
- Emits `Cache-Control: no-cache`, `X-Accel-Buffering: no`, `X-Outpost-Latest-Seq`, and `: ping\n\n` keepalive comments every **25 seconds** (`internal/sse/hub.go:401`, `internal/httpapi/sse_openapi.go:86,108`).
- Emits `event: auth.expired` (`{"reason":"token_expired"}`) right before closing when the 15-minute Bearer access token expires (`internal/sse/hub.go:25`, `internal/app/phase04_oauth_test.go:235`).
- Emits `event: resync.required` when `Last-Event-ID` exceeds the replay window or is invalid (`internal/sse/hub.go:107`, `internal/sse/hub_test.go:220-268`).

**React Native / Expo runtime facts:**
- **`expo/fetch` provides native streaming `ReadableStream` on iOS and Android:** Unlike React Native's legacy `whatwg-fetch` (which buffers entire response bodies in memory before resolving, breaking SSE), `expo/fetch` implements a WinterCG-compliant `fetch` backed by native streaming HTTP (`URLSession` on iOS, `OkHttp` on Android) with `response.body.getReader()`, full custom request headers (`Authorization`, `Last-Event-ID`, `Accept: text/event-stream`), and `AbortController` / `AbortSignal` cancellation ([Expo `expo/fetch` reference](https://docs.expo.dev/versions/latest/sdk/expo/#fetchurl-init)). In modern Expo SDKs, `expo/fetch` is installed as the global `fetch` on iOS and Android by default (explicit `import { fetch } from 'expo/fetch'` guarantees it even if `EXPO_PUBLIC_USE_RN_FETCH=1` is set).
- **Avoid browser `EventSource` and avoid `TextDecoderStream` coupling:** Browser `EventSource` does not support custom `Authorization` headers. Outpost's web connector (`web/src/realtime/events.ts:93-96`) pipes `response.body` through `TextDecoderStream` and `EventSourceParserStream`. To keep the shared SSE connector portable across both browsers and Hermes without relying on `TransformStream` polyfills, use `response.body.getReader()` + `new TextDecoder()` (`decoder.decode(chunk, { stream: true })`) feeding **`eventsource-parser` v4's `createParser({ onEvent, onComment })`** (MIT, already pinned at `4.1.3` in `web/package.json:41`, [rexxars/eventsource-parser](https://github.com/rexxars/eventsource-parser)).
- **25-second `: ping` keepalives & dead-socket detection:** `eventsource-parser` ignores `: ping` comments by default and optionally notifies `onComment`. Mobile should run a client-side liveness watchdog (e.g., 60–75s timeout reset on any event or `: ping` comment) because mobile cellular/Wi-Fi handoffs frequently leave half-open TCP sockets without triggering a clean EOF.
- **Token-expiry handling differs from web:** Web treats `event: auth.expired` as terminal session logout (`web/src/realtime/events.ts:161-164`). On mobile, 15-minute access tokens expire normally during foreground sessions; `auth.expired` must trigger an OAuth refresh-token rotation and immediate SSE reconnect with the last observed `Last-Event-ID`. Only a failed refresh (`invalid_grant` / `401` after refresh) ends the session.
- **App backgrounding teardown (`AppState`):** iOS suspends JS execution and reclaims open sockets shortly after the app enters `'background'` (and Android Doze throttles idle sockets). The mobile SSE manager must call `AbortController.abort()` cleanly on `AppState` transition to `'background'`, persist the last seen `seq`, and on return to `'active'` reconnect with `Last-Event-ID` (falling back to `GET /api/v1/sync/changes?since=<seq>` on `resync.required` or full resync on `410 sync_cursor_expired`).

### 2.2 Resumable `tus` v1.0 Uploads (`/api/v1/uploads`)

**Outpost server contract (`internal/httpapi/drive_tus.go`, `internal/drive/upload.go`):**
- Two-tier limits advertised via `/api/v1/me/capabilities`: simple single-request upload `POST /api/v1/drive/items/upload` up to **25 MiB** (`MaxSimpleUploadBytes = 25 << 20`, `internal/drive/upload.go:21`), and `tus` v1.0 resumable chunked upload `/api/v1/uploads` with default **16 MiB** chunks (`DefaultTUSChunkBytes = 16 << 20`, `internal/drive/upload.go:22`).
- `tus` protocol specifics on Outpost (`internal/httpapi/drive_tus.go:24-180`):
  - `Tus-Resumable: 1.0.0`, `Tus-Extension: creation,termination,expiration`.
  - `POST /api/v1/uploads` requires `Upload-Length`, `Upload-Metadata` (`filename`, optional `parent_id`, optional `collision` = `keep_both` | `replace`), `If-Match` (strong ETag required when `collision=replace`), and optional UUID `Idempotency-Key`.
  - `PATCH /api/v1/uploads/{id}` streams `application/offset+octet-stream` at `Upload-Offset`; returns `204` with `Upload-Offset` and, on final byte commit, `X-Outpost-Item-Id` + `ETag`. `409 upload_offset_mismatch` recovers via `HEAD`.
  - Note that Outpost's own web client (`web/src/drive/tus-upload.ts`) implements this protocol directly in 399 lines rather than pulling `tus-js-client` so it can handle `If-Match`, `Idempotency-Key`, `X-Outpost-Item-Id`, and Outpost's RFC 9457 conflict payloads (`already_exists`, `version_conflict`) cleanly.

**Mobile library & background-upload matrix:**

| Option | License | 16 MiB Chunks | `If-Match` / `Idempotency-Key` / Dynamic Auth | Survives App Backgrounding (iOS & Android) | Key Caveats |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`tus-js-client`** ([github.com/tus/tus-js-client](https://github.com/tus/tus-js-client)) | MIT | Yes (must set explicit `chunkSize`; default `Infinity` causes RN OOM) | Yes (`headers` / request hooks) | **No.** Pure JS runtime suspends shortly after iOS backgrounding and Android Doze, stalling uploads. | Known React Native Android `content://` URI `Blob` issues (`cannot fetch file.uri as Blob`); must keep app awake in foreground. |
| **`expo-file-system` (modern `File`/`FileHandle` + `expo/fetch`)** ([Expo FileSystem docs](https://docs.expo.dev/versions/latest/sdk/filesystem/)) | MIT | Foreground: yes (`FileHandle.readBytesSync` at offset without loading whole file into RAM) | Yes (full control over `POST`/`PATCH`/`HEAD` headers) | **Partial / awkward for chunked `tus`:** modern API delegates to `expo/fetch` (foreground); `expo-file-system/legacy` has `uploadAsync` with `FileSystemSessionType.BACKGROUND`, but uploads one whole file URI per task — requires staging temp 16 MiB chunk files and native wake-up to schedule the next chunk. | Ideal for Outpost's **simple upload tier (`≤25 MiB`)**, where one `POST` uploads the entire file natively. |
| **Native `TUSKit` (iOS Swift) + `tus-android-client` (Android Kotlin + `WorkManager`) in a local Expo Module (`mobile/modules/outpost-tus/`)** | MIT (`TUSKit`) + MIT (`tus-android-client`) | Yes (`TUSKit` `chunkSize`; `TusUploader.setChunkSize`; recommend 4–16 MiB matching `/api/v1/me/capabilities` capped by mobile RAM budget) | **Yes:** `TUSKit` supports per-upload `customHeaders` (`If-Match`, `Idempotency-Key`) AND a `generateHeaders` closure invoked before every `POST`/`PATCH`/`HEAD` for refreshing 15m Bearer tokens ([tus/TUSKit](https://github.com/tus/TUSKit)). `tus-android-client` supports `TusClient.setHeaders(...)` before each request ([tus/tus-android-client](https://github.com/tus/tus-android-client)). | **Yes (true OS-managed backgrounding):** iOS uses `URLSessionConfiguration.background(withIdentifier:)` + `getStoredUploads()` on relaunch; Android runs inside an AndroidX `WorkManager` foreground `dataSync` worker with persistent progress notification. | Requires ~300–500 LOC Swift/Kotlin bridge in a local Expo Module autolinked via `expo-module.config.json` ([Expo local modules docs](https://docs.expo.dev/modules/get-started/)). `TUSKit`'s `storageDirectory` can point to the iOS App Group container so Share Extension uploads hand off cleanly (`#986`). |

**Concrete architectural takeaway (for `#987` & `#986`):**
- Use `expo-file-system` (`File`) + `expo/fetch` (or `uploadAsync` `BACKGROUND` for single-shot) for **simple uploads ≤25 MiB** (Mail attachments, Note images, small Drive files).
- Wrap **`TUSKit` (iOS) + `tus-android-client` + `WorkManager` (Android)** in a thin local Expo Module (`mobile/modules/outpost-tus/`) for **`tus` v1.0 background-surviving uploads** (large Drive videos/files and iOS Share Extension handoffs). Remember to refresh Outpost's 15-minute access token dynamically via `TUSKit`'s `generateHeaders` hook and `WorkManager`'s auth provider before each `PATCH`.

### 2.3 Secure Storage & Local Persistence (`expo-secure-store`, `expo-sqlite`, MMKV)

- **`expo-secure-store` (MIT)** ([Expo SecureStore docs](https://docs.expo.dev/versions/latest/sdk/securestore/)):
  - Uses iOS Keychain Services and Android Keystore (backed by encrypted `SharedPreferences`).
  - **Size limit:** iOS Keychain practically limits values to **~2048 bytes (2 KB)**; store only compact secrets (OAuth access/refresh tokens, PKCE verifier, active Instance URL), never cached API responses.
  - **iOS Extensions (`#986`):** Supports `accessGroup` (Keychain Sharing entitlement) and `keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK` (or `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` to prevent iCloud/device-migration leakage). **`AFTER_FIRST_UNLOCK`** is mandatory so the iOS Notification Service Extension (hydrating zero-content push via `GET /api/v1/push/notifications/{id}`) and background `TUSKit` uploads can read the OAuth token while the phone is locked after boot.
  - **Android backup hygiene:** Config plugin option `configureAndroidBackup: true` (default) excludes encrypted Keystore-backed prefs from Android Auto Backup so restored installs do not crash trying to decrypt with a missing hardware key.

- **`expo-sqlite` (MIT) vs `react-native-mmkv` (MIT wrapper + Tencent `MMKV` BSD-3-Clause C++ core)**:

| Dimension | `expo-sqlite` (incl. `expo-sqlite/kv-store`) | `react-native-mmkv` (v3/v4 Nitro) |
| :--- | :--- | :--- |
| **License (`ADR-0001`)** | MIT (allowed) | MIT wrapper + BSD-3-Clause C++ core (both allowed) ([Tencent/MMKV](https://github.com/Tencent/MMKV), [mrousavy/react-native-mmkv](https://github.com/mrousavy/react-native-mmkv)) |
| **TanStack Query persistence** | First-class via `@tanstack/react-query-persist-client` + `expo-sqlite/kv-store` (supports both async `getItem`/`setItem` and synchronous `getItemSync`/`setItemSync` APIs) ([Expo SQLite docs](https://docs.expo.dev/versions/latest/sdk/sqlite/)) | First-class via `@tanstack/react-query-persist-client` + `createAsyncStoragePersister` / sync adapter; fastest raw KV throughput ([TanStack Query PersistClient](https://tanstack.com/query/latest/docs/framework/react/plugins/persistQueryClient)) |
| **Structured offline storage** | Full SQLite (relational tables, transactions, WAL, FTS5) — handles offline upload queues, Share Extension staging metadata, `workspace_changes` cursor `last_seq`, and Note/Mail offline drafts in one engine | Key-value only (cannot query/filter relational tables or FTS without loading JSON blobs into JS memory) |
| **iOS App Group sharing (`#986`)** | Native `directory` param on `SQLiteProvider` / `openDatabaseSync` paired with `Paths.appleSharedContainers['group.com.tumbleweedlabs.outpost']?.uri` from `expo-file-system` ([Expo SQLite App Groups](https://docs.expo.dev/versions/latest/sdk/sqlite/)) | Supported via custom storage root directory pointing at App Group container |
| **Native dependency footprint** | First-party Expo SDK module (zero extra C++/Nitro setup) | Requires `react-native-nitro-modules` + C++ build (compatible with dev builds, adds native toolchain surface) |

- **Takeaway (for `#987` & `#986`):** Standardize on **`expo-sqlite`** (using `expo-sqlite/kv-store` for TanStack Query cache persistence keyed by Instance URL, and relational SQLite tables for sync cursor, offline queues, and Share Extension staging inside `Paths.appleSharedContainers` on iOS). Adding `react-native-mmkv` later remains purely additive if profiling ever shows Query cache hydration latency warrants a separate KV engine.

---

## 3. Testing Pyramid & CI Integration

### 3.1 Unit / Component / Contract Gate on `ubuntu-latest`

- **Stack:** `tsc --noEmit` + ESLint + Jest (`jest-expo` preset) + `@testing-library/react-native` (RNTL) ([Expo Unit Testing with Jest](https://docs.expo.dev/develop/unit-testing/)). `jest-expo` automatically mocks native Expo SDK modules and runs purely in Node (no simulator/emulator required), matching Outpost's Node 26 `ubuntu-latest` CI environment.
- **Test scope:** Pure TypeScript logic in `packages/api-client` (API error mapping, SSE reconnect & `auth.expired` token-refresh loop, `query-seq` monotonicity, Instance-keyed storage), React Native screens/components via RNTL, and OpenAPI schema drift (`make check-openapi`).
- **Runtime & cost:** ~1–2.5 minutes on `ubuntu-latest` (4 vCPU, 16 GB RAM; free on public repos, `$0.006/min` on private repos — [GitHub Actions billing](https://docs.github.com/en/billing/managing-billing-for-your-products/about-billing-for-github-actions)).
- **Fitting next to `all-go` and `all-contract` (`.github/workflows/ci.yml`):**
  - Outpost's CI runs two required aggregator checks: `all-go` (11 jobs: `go-vet`, 4× `go-app`, 2× `go-drive`, 4× `go-rest`, `.github/workflows/ci.yml:101-131`) and `all-contract` (11 jobs: `contract-checks` + 10× `e2e`, `.github/workflows/ci.yml:223-250`).
  - Both aggregators intentionally run **always-on (no `paths:` filter)** and verify exact `EXPECTED` green job counts via `gh api` so skipped jobs never silently satisfy branch protection (`.github/workflows/ci.yml:99-131,221-250`).
  - Adding a `mobile-checks` job (`ubuntu-latest`, `node-version: 26`, `cache-dependency-path: mobile/package-lock.json`) running `tsc --noEmit`, lint, `jest --ci`, and `mobile` license check in parallel with `contract-checks` and `e2e` adds **zero wall-clock time** to `all-contract` (since `e2e` shards take ~8–15 min) and requires incrementing `EXPECTED` in `all-contract` (or introducing a third required aggregator `all-mobile` once mobile has multiple CI jobs).

### 3.2 Mobile E2E Options: Maestro vs Detox

| Dimension | Maestro (Open-Source CLI) | Detox |
| :--- | :--- | :--- |
| **License** | Apache-2.0 ([mobile-dev-inc/maestro](https://github.com/mobile-dev-inc/maestro)) | MIT ([wix/Detox](https://github.com/wix/Detox)) |
| **Architecture** | Black-box external driver over OS accessibility layers (`testID` → iOS `accessibilityIdentifier` / Android `resource-id`); **zero npm/native test SDK inside app** ([Maestro React Native docs](https://docs.maestro.dev/platform-support/react-native)) | Gray-box test client compiled into app binary, synchronizing with RN JS thread, timers, and network |
| **System / cross-app flows (`#986`)** | Handles OAuth system browser (`ASWebAuthenticationSession` / Chrome Custom Tabs), OS permission dialogs, notifications, and Share Sheet flows natively | Poor fit for out-of-app system UI (OAuth browsers, share sheets, OS notification trays) |
| **Flake profile & maintenance** | Built-in implicit waits & view-hierarchy settling; survives Expo SDK / React Native New Architecture upgrades cleanly | Strong synchronization inside RN views, but frequent native build / RN upgrade friction |
| **Testing against a real local `outpost` server** | Start the compiled `outpost` binary (`make build-binary` + seeded Showcase DB) directly in the CI job; Android Emulator connects via `adb reverse tcp:<port> tcp:<port>` (or `10.0.2.2`), iOS Simulator connects via `localhost:<port>` — **zero mocked APIs** | Same server setup, plus requires managing Metro / pre-bundled Detox build flavors |

### 3.3 GitHub Actions Runner Cost & Virtualization Facts

| Runner | Specs | Private Repo Rate (Public = Free) | Hardware-Accelerated Emulator / Simulator | Typical Cold Build + E2E Runtime |
| :--- | :--- | :--- | :--- | :--- |
| **`ubuntu-latest`** | 4 vCPU x64, 16 GB RAM, 14 GB SSD | **`$0.006/min`** (1×) | **Android Emulator with KVM supported** on standard `ubuntu-latest` runners via `reactivecircus/android-emulator-runner` after enabling `/dev/kvm` udev permissions ([android-emulator-runner](https://github.com/reactivecircus/android-emulator-runner)) | ~10–15 min (~$0.06–$0.09/run private) |
| **`macos-latest`** | 3 vCPU Apple Silicon (M1), 7 GB RAM, 14 GB SSD | **`$0.062/min`** (~10× Linux) | **iOS Simulator** (required for any iOS native build or simulator E2E) | ~12–20 min (~$0.75–$1.25/run private) |

- **Practical CI split (for `#987`):**
  1. **Every PR (`ubuntu-latest`, always-on):** `mobile` typecheck + lint + Jest/RNTL + OpenAPI drift + mobile license check (~1–2.5 min, zero macOS cost).
  2. **Nightly / `workflow_dispatch` / release (or opt-in label):** Maestro E2E flows against a real local `outpost` Showcase server — Android KVM on `ubuntu-latest` (cheap) and iOS Simulator on `macos-latest` (budgeted). This matches Outpost's existing split between PR gates (`ci.yml`) and scheduled flake/interop runs (`nightly-flake.yml`).

---

## 4. Local Dev Builds, `branch-instance`, and T3 Code Emulator Workflow

### 4.1 Local Native Builds Without EAS (`ADR-0035`)

- Install `expo-dev-client` once in `mobile/` ([Expo Local App Development](https://docs.expo.dev/guides/local-app-development/)).
- Generate native projects and compile locally with **zero Expo account or EAS cloud dependency**:
  - **iOS Simulator (macOS + Xcode):** `npx expo run:ios` (runs `expo prebuild` if needed, `pod install`, `xcodebuild`, installs `.app` on simulator, and starts Metro).
  - **Android Emulator (Android SDK + Gradle):** `npx expo run:android` (runs `expo prebuild` if needed, `./gradlew assembleDebug`, installs APK via `adb`, and starts Metro).
- **Daily iteration vs native rebuild triggers:** Once the dev-client binary is installed on a simulator/emulator/phone, daily TypeScript/JS edits use `npx expo start` with Fast Refresh (no native compile). Re-running `npx expo prebuild` + `npx expo run:{ios,android}` is required **only** when:
  1. Adding, removing, or upgrading a package containing native Swift/Obj-C/Kotlin/Java code or config plugins.
  2. Changing native manifest/entitlement config in `app.json` / `app.config.ts` (bundle ID, URL schemes, App Groups, Keychain Sharing, Associated Domains, push capabilities, Android intent filters).
  3. Editing local native code under `mobile/modules/*` (e.g., `outpost-tus`).

### 4.2 Connecting Simulators, Emulators, and Physical Devices to `branch-instance`

`~/.agents/outpost/scripts/branch-instance start` (`~/.agents/outpost/scripts/branch-instance:444-468,554-569`) seeds a Showcase Workspace, runs `outpost-dev` on allocated ports (`5200+` UI/HTTPS, `18200+` Go backend), and — whenever Tailscale is running — exposes:
```text
https://<host>.tail<id>.ts.net:<port>   →   tailscale serve --bg --https=<port> https+insecure://127.0.0.1:<port>
```
Tailscale Serve automatically provisions a **publicly trusted Let's Encrypt TLS certificate** for `*.ts.net` ([Tailscale Serve docs](https://tailscale.com/kb/1312/serve), [Tailscale HTTPS certs](https://tailscale.com/kb/1153/enabling-https)), which satisfies both iOS App Transport Security (ATS) and Android's default Network Security Config without installing any self-signed CA.

| Target | Recommended: `branch-instance` Tailscale Serve URL (`https://<host>.ts.net:<port>`) | Localhost Fallback (Tailscale Off) | Metro Dev Server Connection |
| :--- | :--- | :--- | :--- |
| **iOS Simulator (macOS)** | **Works out of the box.** Simulator shares macOS's network stack, Tailscale MagicDNS (`*.ts.net`), and system trust store (Let's Encrypt). | `https://localhost:<port>` reaches host directly, **but** `cmd/outpost-dev/tls.go:29-37` signs `localhost` with its own local CA (`<state_dir>/data/.dev/tls/ca.crt`). Trust it once per simulator via `xcrun simctl keychain booted add-root-cert <ca.crt>` (or point directly at the plain-HTTP Go backend port `http://localhost:<backend_port>` with an ATS `NSAllowsLocalNetworking` debug exception). | Automatic on `localhost:8081`. |
| **Android Emulator (macOS)** | **Requires MagicDNS flag:** Android Emulator's virtual router ignores macOS split-DNS (`scutil --dns`), so `*.ts.net` fails DNS lookup unless launched with **`emulator -avd <name> -dns-server 100.100.100.100`** (Tailscale's host Quad100 resolver, [Android Emulator networking](https://developer.android.com/studio/run/emulator-networking), [Tailscale MagicDNS](https://tailscale.com/kb/1081/magicdns)) — or with the Tailscale app logged in inside the emulator. Once DNS resolves, Let's Encrypt TLS works natively. | `localhost` inside Android Emulator is the emulator itself. Use `adb reverse tcp:<port> tcp:<port>` (so `localhost:<port>` forwards to host) or `10.0.2.2:<port>`. Debug `network_security_config.xml` must permit cleartext for `10.0.2.2`/`localhost` (if using plain HTTP backend/`--docker`) or `<certificates src="user"/>` (if trusting `outpost-dev`'s `ca.crt`). | `adb reverse tcp:8081 tcp:8081` (run automatically by `expo run:android`). |
| **Physical iPhone / Android** | **Works out of the box** from anywhere when the phone is logged into the same Tailnet — identical `https://<host>.ts.net:<port>` URL with Let's Encrypt TLS. | Not reachable via `localhost`; use LAN IP + trusted `ca.crt` or Tailscale. | Set `REACT_NATIVE_PACKAGER_HOSTNAME=<mac-tailscale-ip-or-lan-ip>` when running `npx expo start` (or USB `adb reverse tcp:8081 tcp:8081` on Android). |

### 4.3 T3 Code Device Panel + `agent-device` CLI Workflow

- **T3 Code Device integration:** When **Settings > Integrations > Devices** (Device hub + Agent device access) is enabled in T3 Code, agents have four MCP tools:
  - `device_list`: enumerates iOS Simulators and Android Emulators on available device hosts.
  - `device_open`: boots the requested simulator/emulator, attaches it to the thread's live **Device panel** (so the user watches/reviews visually), and returns a pinned **`agent-device`** CLI invocation.
  - `device_screenshot`: captures a PNG of the open device screen.
  - `device_close`: detaches (and optionally shuts down) the device.
- **`agent-device` CLI ([callstack/agent-device](https://github.com/callstack/agent-device), [agent-device.dev](https://agent-device.dev)):**
  - Open-source accessibility-first device driver for AI coding agents across iOS Simulators/devices (XCTest/accessibility bridge) and Android Emulators/devices (ADB).
  - Queries native accessibility trees to return structured element snapshots with refs (`@e1`, `@e2`, ...), allowing deterministic commands (`agent-device snapshot`, `agent-device press @e2 --settle`, `agent-device fill 'id="server-url"' "https://..." --settle`, `agent-device screenshot`) instead of brittle pixel coordinates.
  - **Shared testability payoff:** Putting consistent `testID` and `accessibilityLabel` props on interactive React Native components simultaneously powers **RNTL unit tests**, **`agent-device` branch reviews in T3 Code**, and **Maestro E2E flows**.

---

## 5. Summary of Key Facts for Downstream Tickets

- **For `#987` (Repo tooling, shared API client, CI, emulator workflow):**
  1. Keep `web/` standalone (`web/package-lock.json` & `web/node_modules/` untouched) and share `packages/api-client` (single generated `schema.d.ts`, `openapi-fetch` factory, `APIError`, `query-seq`, `eventsource-parser` SSE core) + `packages/notes-editor-core` (decoupled CodeMirror 6 extensions required by Expo `"use dom"`). Avoid root npm workspaces across `web/` and `mobile/` to preserve 10 existing Go/Web scripts & isolate React `19.3.1` vs Expo SDK 58's `19.3.0`.
  2. Expo SDK 58 (RN 0.88, React 19.3.0, min Node 22.13.x) is compatible with Outpost's Node 26 toolchain.
  3. Use `expo/fetch` (`ReadableStream`) + `eventsource-parser` `createParser` for SSE with `Authorization` + `Last-Event-ID`, `AppState` abort/resume, and 15m `auth.expired` refresh-reconnect; use `expo-sqlite` (`expo-sqlite/kv-store` + SQLite tables) for Instance-keyed TanStack Query persistence and offline queues.
  4. Gate every PR on `ubuntu-latest` (~1–2.5 min, `$0.006/min` private / free public) with `tsc`, lint, `jest-expo` + RNTL, OpenAPI drift, and mobile license check; run Maestro E2E against a real local `outpost` Showcase server off the PR critical path (nightly / dispatch / release) on `ubuntu-latest` KVM (Android) and budgeted `macos-latest` (iOS, ~10× Linux rate).
  5. Use `branch-instance start` Tailscale Serve HTTPS (`*.ts.net`, Let's Encrypt) as the canonical dev backend across iOS Simulator, Android Emulator (launched with `-dns-server 100.100.100.100`), and physical devices; drive visual reviews via T3 Code `device_open` + `agent-device`.
- **For `#986` (OS integration: share sheet, Share Links, deep links, notifications):**
  1. `expo-secure-store` supports iOS `accessGroup` (Keychain Sharing) and `keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK` (required for locked-device Notification Service Extension push hydration and background uploads), with a ~2 KB practical value ceiling.
  2. `expo-sqlite` (`directory` param) and `expo-file-system` (`Paths.appleSharedContainers['group.<bundle-id>']?.uri`) share databases and staged files directly between the main iOS app and the Share Extension / NSE.
  3. True background-surviving `tus` v1.0 uploads (needed for large Drive files and iOS Share Extension handoff under iOS's strict extension memory limit) require native `TUSKit` (`URLSessionConfiguration.background` + `generateHeaders` token refresh + App Group `storageDirectory`, MIT) on iOS and `tus-android-client` + `WorkManager` (`dataSync` foreground worker, MIT) on Android inside a local Expo Module (`mobile/modules/outpost-tus/`), because pure-JS `tus-js-client` suspends when backgrounded.
