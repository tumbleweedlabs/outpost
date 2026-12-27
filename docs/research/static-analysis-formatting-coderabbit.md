# Research: Repo-Wide Static Analysis, Formatting & CodeRabbit PR Review Setup

- **Ticket**: [#1490](https://github.com/tumbleweedlabs/outpost/issues/1490) (parent map [#1487](https://github.com/tumbleweedlabs/outpost/issues/1487))
- **Audited commit**: `c462f4a5dc71e1f0a81185410400dce93082e4fd` (`main`)
- **Primary sources inspected**:
  - Repository build, CI, and scripts: `Makefile`, `.github/workflows/*.yml`, `go.mod`, `sqlc.yaml`, `web/package.json`, `web/tsconfig.json`, `mobile/package.json`, `mobile/tsconfig.json`, `mobile/eslint.config.js`, `mobile/eslint-rules/*`, `packages/*/package.json`, `packages/design-tokens/scripts/*`, `drive/Cargo.toml`, `drive/deny.toml`, `drive/rust-toolchain.toml`, `drive/ci/*`, `drive/tray/package.json`, `drive/tray/src-tauri/Cargo.toml`, `drive/tray/src-tauri/deny.toml`, `drive/macos/ci/01-macos-build-and-test.sh`, `scripts/*`, `cmd/outpost-notices/*`, `testdata/*`.
  - Architecture Decision Records: `docs/adr/0001`, `0002`, `0003`, `0006`, `0008`, `0013`, `0024`, `0025`, `0027`, `0035`, `0038`, `0039`, `0040`, and `GLOSSARY.md`.
  - Empirical tool runs against `c462f4a5`: `go 1.27.5` (`gofmt`, `go vet`), `golangci-lint v2.16.0`, `typescript 5.9.3` (`tsc`), `oxlint 1.99.0`, `bun 1.4.5` (`bun fmt`), `@biomejs/biome 2.6.12`, `rustfmt 1.11.0`, `shellcheck 0.11.0`, `actionlint 1.7.12`.
  - Official CodeRabbit schemas & docs: `https://coderabbit.ai/integrations/schema.v2.json` (94,779 bytes), `https://coderabbit.ai/integrations/schema.v3.json` (61,677 bytes), and `docs.coderabbit.ai` (configuration, usage limits, open-source plan, CLI).

---

## Executive Summary

| Surface | Formatting Today | Static Analysis / Lint Today | Highest-Value Gaps & Verified Real Bugs |
|---|---|---|---|
| **Go** (1,531 `.go` files) | No CI check; **44 files** fail `gofmt -l` (45 fail `gofmt -s -l`) | `go vet ./...` + `go vet -tags=interop` in `ci.yml` (`go-vet`) | `golangci-lint v2.16.0` catches a **confirmed silent error-swallowing bug** in `internal/mail/pop3_folders.go:235-252` (`ineffassign`), dead `append` (`SA4010` in `internal/mail/follow_ups.go:1282`), 12 dead prod symbols (`unused`), 31 non-deferred `rows.Close()` calls (`sqlclosecheck`), and Go 1.26 crypto deprecations (`SA1019`). Cold run: **26.9s** local (**1.7s** warm). |
| **Web / Packages / Tray UI** (1,009 TS/TSX + 140 CSS + 12 JS/MJS) | No formatter; **100% single-quote** style across `web/` & `packages/` (`drive/tray/ui/` uses 4 double-quote imports) | `tsc --noEmit` (no unused checks); **zero JS/TS/CSS linter** | `oxlint 1.99.0` (687 ms across 945 files) catches a **confirmed conditional React Hook bug** in `web/src/settings/mail-search-all.tsx:196,243` (`usePhoneNativeDialog` after early `return null`), 93 `exhaustive-deps` warnings, and 38–40 unused symbols (`tsc --noUnusedLocals --noUnusedParameters` finds exactly 40). |
| **Mobile** (722 TS/TSX + 22 JS/MJS/MTS) | No formatter; **100% single-quote** style | `tsc --noEmit` + `eslint --max-warnings 0 .` (`eslint-config-expo` + 2 custom AST rules) | Strong custom guardrails (`no-raw-primitives`, `no-remove-clipped-subviews`), but `oxlint` catches 6 `try { return useQueryClient(); }` `rules-of-hooks` violations in Settings screens and 5 unused vars. ESLint custom rules are AST-specific and must stay enforced on `mobile/`. |
| **Rust (`drive/`)** | `cargo fmt --all -- --check` (**0 drift**) in both `drive/` and `drive/tray/src-tauri/` | `clippy -D warnings` (`unsafe_code = "forbid"`, `unwrap_used = "deny"`, `expect_used = "deny"`) + `cargo deny` | Already gold-standard in `drive/ci/10-rust-checks.sh` and `drive/ci/07-tray-ui.sh`. Only gap: `drive-checks` path-filters on PRs, and `drive/macos` Swift code has no formatter/linter (`swift-format`/`swiftlint`). |
| **Shell & Workflows** (72 shell scripts, 10 workflows) | None | Per-test `shellcheck` in CI (**0 warnings** across all 72 scripts); `actionlint` is **local-only** (`make lint-workflows`, **0 warnings** today) | **13+ shell scripts** (including `drive/ci/01-core.sh`, `03-cli.sh`, `03-daemon.sh`, `06-tray-host.sh`, `07-tray-ui.sh`, `10-rust-checks.sh`, `mobile/scripts/release-*.sh`, `drive/macos/scripts/*.sh`) are not wired into CI `shellcheck`, and `actionlint` never runs in CI. |
| **CodeRabbit PR Review** | None (no `.coderabbit.yaml`) | Not configured | Public OSS is free, but **all 55+ built-in tools default to `enabled: true`** (including Postgres `squawk`, `languagetool`, `markdownlint`, `oasdiff`, `stylelint`) and **PRs >500 post-filter files are skipped** (PR #1414 hit 578 files!). Requires a tuned V2 `.coderabbit.yaml` with `profile: chill`, generated/lock `path_filters`, redundant tool disabling, and ADR-grounded `path_instructions`. |

---

## 1. Go Audit (`cmd/`, `internal/`, `web/*.go`)

### 1.1 Current Tooling & Formatting Drift
- **Go version**: `go 1.27.5` (`go.mod`), 1,531 `.go` files total (largest packages: `internal/app` 224, `internal/mail` 201, `internal/drive` 143, `internal/httpapi` 129, `internal/calendar` 79, `internal/contacts` 51).
- **Current CI checks** (`.github/workflows/ci.yml:30-38`, `Makefile:179-181`):
  - `make ci-go-vet` runs `go vet ./...` and `go vet -tags=interop ./internal/providersync/ ./internal/mail/ ./internal/app/`. Both pass cleanly today.
  - Note: `go vet -tags=webui ./cmd/outpost ./web` is not run separately because `web/embed_production.go` embeds `web/build` (only present after Vite builds in `contract-checks`).
  - No `gofmt` check and no `golangci-lint` run exist anywhere in `Makefile` or `.github/workflows/`.
- **Current `gofmt` drift**:
  - `gofmt -l .`: **44 unformatted files** (22 prod `.go` files, 22 `*_test.go` files) — e.g. `internal/backup/verify.go`, `internal/calendar/calendars.go`, `internal/drive/{s3storage,search_extract,service}.go`, `internal/embeddings/store.go`, `internal/httpapi/conditional_get.go`, `internal/mail/{compose,conversations,draft_sync,messages,purchases_schema,routes_triage,sync}.go`, `internal/mcp/tools_tasks.go`, `internal/settings/notification_dismissals.go`, `internal/tasks/service.go`, `internal/webpush/allowlist.go`, plus 22 test files.
  - `gofmt -s -l .`: **45 files** (1 additional file with a simplifiable composite literal/slice range).
  - All 31 generated `internal/db/sqlcgen/*.go` files are already `gofmt`-clean.

### 1.2 Empirical `golangci-lint v2.16.0` Audit (Runtime & Signal vs. Noise)
Tested with `golangci-lint v2.16.0` (built with `go1.27.4`) against `./...` using `version: "2"` config enabling `govet`, `errcheck`, `staticcheck`, `unused`, `ineffassign`, `bodyclose`, `sqlclosecheck`, `nilerr`, `gocritic`, `errorlint`, and `gosec` (`exclusions.generated: lax`):

- **Measured runtime** (20-thread local workstation):
  - **Cold run**: `26.93s` wall (`4m36s` user CPU across cores) -> expect **~60–90s** cold on a 4-vCPU `ubuntu-latest` GitHub runner, and **~15–25s** warm with `golangci/golangci-lint-action` cache.
  - **Warm run**: `1.72s` wall (`7.48s` user CPU).
  - Running `golangci-lint` inside the existing `go-vet` job (which currently finishes in ~30s while `go-app` / `go-rest` take minutes) adds **zero critical-path wall time** to `all-go`.

- **Measured findings breakdown (7,631 total across all 11 linters)**:

| Linter | Total | Prod | Test | Signal vs. Noise Assessment |
|---|---:|---:|---:|---|
| `ineffassign` | 7 | 4 | 3 | **Very high signal.** Caught a **real silent error-swallowing bug** in `internal/mail/pop3_folders.go:235-252` (inner `folders, err := ...` shadows outer `err = sql.ErrNoRows`, so `err = q.SetMailFolderRole(...)` updates the shadowed inner variable and outer `if err != nil { return err }` always returns `sql.ErrNoRows` even when `SetMailFolderRole` succeeds!). Also caught dead assignment `hasBodyRules = true` before `return true, true` (`internal/mail/rules_exec.go:489`) and 2 dead `returnDate` assignments (`internal/tasks/follow_birthday.go:133`, `follow_event.go:526`). |
| `unused` | 81 | 12 | 69 | **High signal.** All 12 prod hits are genuine dead code: `internal/httpapi/calendar.go:177,192,209` (`calendarMatch`, `calendarFieldsError`, `requireCalendarService`), `internal/httpapi/drive.go:61,281` (`driveItemOutput`, `driveWriteOutput`), `internal/drive/mcp_walls.go:69` (`checkShareLinkWriteWall`), `internal/mail/draft_sync.go:180`, `search_archive_backfill.go:2167`, `views_classify.go:364`, `internal/tasks/search.go:327` (`hit` field), and 2 `originInvalid` constants (`calendar/origin.go:26`, `contacts/origin.go:29`). |
| `sqlclosecheck` | 53 | 31 | 22 | **High value for SQLite single-writer discipline (`ADR-0003`/`ADR-0006`).** All 31 prod hits are `Close should use defer` (e.g., 11 in `internal/embeddings/store.go`, 5 in `internal/db/search_reindex.go`, 4 in `internal/mail/search_*.go`, 2 in `internal/pushrelay/store.go`). While current code manually closes on each return branch (verified at `embeddings/store.go:744-755`), converting to `defer rows.Close()` prevents accidental `*sql.Rows` leaks on future early returns or panics. |
| `bodyclose` | 5,439 | 14 | **5,425** | **Extreme test noise; clean in server prod.** All **14** prod hits are in `internal/loadgate/` (8) and `internal/testutil/apiclient/` (6) — **0 hits in `cmd/outpost` server code**. The 5,425 test hits come from `httptest` / test helpers. **Must exclude `*_test.go` (and `internal/testutil/**`)** when enabling `bodyclose`. |
| `staticcheck` | 386 | 331 | 55 | **High signal when filtering `SA*`/`S*` and disabling `ST1005`/`QF*`.** Out of 331 prod hits: **255** are `ST1005` ("error strings should not be capitalized" — Outpost intentionally returns capitalized user-facing Problem Details messages!) and **56** are `QF1001`/`QF1008`/`QF1003`/`QF1002` style quick-fixes. The remaining **20** are high-value: `SA4010` dead `threadIDs = append(...)` in `internal/mail/follow_ups.go:1282`, 9 `SA1019` Go 1.26 deprecations (`crypto/ecdsa` `.X/.Y/.D` in `internal/webpush/crypto.go` and `internal/pushrelay/wire/signing.go`, `tar.TypeRegA` in `internal/backup/verify.go:294`), and 1 `SA2001` intentional mutex barrier in `internal/drive/watch.go:185-186` (merits a single `//nolint:staticcheck`). |
| `gocritic` | 61 | 50 | 11 | **Mixed; curate specific checks.** 40/50 prod hits are stylistic `ifElseChain`. High-value catches: 4 `exitAfterDefer` (`os.Exit(1)` bypassing `defer stop()` in `cmd/outpost-{fakes3,loadgate,push-relay,seed}/main.go`) and 2 `appendAssign` (`internal/calendar/invitation.go:612`). False positive: `argOrder` on `strings.Contains("|SECONDLY|MINUTELY|HOURLY|", "|"+rule["FREQ"]+"|")` (`internal/calendar/series_shift.go:59`). |
| `errcheck` | 706 | 383 | 323 | **Useful only with `exclude-functions` + test exclusions.** Top unchecked prod calls are benign cleanup/logging: `fmt.Fprintln` (70), `rows.Close` (41), `resp.Body.Close` (36), `fmt.Fprintf` (30), `*.Close` (~100+), `os.RemoveAll` (5). Excluding `fmt.Fprint*`, `(*database/sql.Rows).Close`, `(io.Closer).Close` (or using `exclude-functions`) cuts noise by >80% while still catching dropped write/DB errors. |
| `nilerr` | 65 | 64 | 1 | **High false-positive rate on existing code.** Verified in `internal/calendar/partial_trash.go:317-324` — Outpost intentionally uses `if err != nil { return Payload{}, false, nil }` in best-effort ICS/recovery parsers. Better enabled via `new-from-rev` (or suppressed per intentional fallback) rather than mass-churning 64 working guards. |
| `errorlint` | 137 | 115 | 22 | **Moderate signal.** 94/115 prod hits are `fmt.Errorf` using `%v` instead of `%w` (often intentional to avoid leaking internal errors across API boundaries); 17 are type assertions instead of `errors.As`; 4 are `==`/`!=` error comparisons instead of `errors.Is` (those 4 are worth fixing). |
| `gosec` | 696 | 251 | 445 | **Very noisy if enabled wholesale; surgical rules only.** Top prod hits are mostly false positives on a file-storage/dev-tool codebase: `G115` int->uint32 (81), `G304` file inclusion via variable (49), `G101` fake/test credentials or key field names (33), `G204` subprocesses in `cmd/outpost-dev` (21). Verified false positive: `G602` in `internal/httpapi/shares_public.go:463` (guarded by `if n < 1000` at line 452). Useful targeted rules (or `new-from-rev`): `G110` (decompression bomb — `internal/backup/verify.go:219` intentionally drains tar trailer, worth verifying bounded reader), `G124` (cookie flags), `G201`/`G202` (SQL string construction — verify 7 hits in `notes_search.go` / `embeddings/store.go`), `G401`/`G505` (weak crypto, with `//nolint` on RFC 6238 TOTP SHA-1). |

### 1.3 Recommended Go Configuration Strategy
- **Enforce `gofmt -l` in `make ci-go-vet`** right after landing a dedicated 44-file `gofmt -w .` PR (recorded in `.git-blame-ignore-revs`).
- **Curated `.golangci.yml` (v2 schema)** enabled in `go-vet`:
  - **Always-on across repo (after fixing ~50 real issues)**: `govet`, `ineffassign`, `unused`, `staticcheck` (checks `["all", "-ST1005", "-QF*"]`), `sqlclosecheck`, `bodyclose` (prod files only, excluding `*_test.go` and `internal/testutil/**`), `gocritic` (diagnostic checks only: `exitAfterDefer`, `appendAssign`, `nilValReturn`, `badCond`, `dupArg`, `dupBranchBody`, `dupSubExpr`, disabling `ifElseChain`/`argOrder`), `errcheck` (prod files only, excluding `fmt.Fprint*` and `Close` on read-only handles).
  - **Incremental / PR-diff only (`--new-from-rev` or targeted cleanup)**: `nilerr`, `errorlint` (`comparison` + `asserts`), and selective `gosec` (`G110`, `G124`, `G201`, `G202`, `G401`, `G505`).

---

## 2. TypeScript / React / CSS Audit (`web/`, `mobile/`, `packages/*`, `drive/tray/`)

### 2.1 Inventory & Current Coverage

| Surface | Files (non-`node_modules`) | Typecheck | Linter | Formatter |
|---|---:|---|---|---|
| `web/src` + `web/e2e` + `web/scripts` | 637 `.ts`, 372 `.tsx`, 135 `.css`, 5 `.mjs` | `tsc --noEmit` (`strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`; **no** `noUnusedLocals` / `noUnusedParameters`) | **None** | **None** |
| `mobile/` (`app/`, `src/`, `tests/`, `scripts/`, `eslint-rules/`) | 417 `.ts`, 305 `.tsx`, 13 `.js`, 6 `.mjs`, 3 `.mts` | `tsc --noEmit` (`strict`, `noUncheckedIndexedAccess`; **no** `noUnusedLocals` / `noUnusedParameters`) | `eslint --max-warnings 0 .` (`eslint-config-expo/flat` + 2 custom rules) | **None** |
| `packages/*` (5 shared packages) | 63 `.ts`, 5 `.css`, 5 `.json`, 3 `.mjs` | Checked transitively via `web/tsconfig.json` & `mobile/tsconfig.json` | **None** (not covered by `mobile/eslint.config.js`!) | **None** |
| `drive/tray/ui/` + `drive/tray/tests/` | 7 `.js`, 2 `.css`, 1 `.html`, 5 `.mjs` | None (plain ESM JS) | Custom Python XSS/CSP/vocab regex check in `drive/ci/07-tray-ui.sh` | **None** |

### 2.2 Mobile ESLint Audit (`mobile/eslint.config.js` & `mobile/eslint-rules/`)
`mobile/eslint.config.js` uses ESLint 9 flat config (`eslint ^9.39.0`, `eslint-config-expo ~58.0.4`) with `--max-warnings 0` in `make ci-mobile-checks`. It enforces two high-value custom AST rules (with full unit test suites):
1. **`outpost/no-raw-primitives`** (`mobile/eslint-rules/no-raw-primitives.js`, 629 lines + `no-raw-primitives.test.ts`):
   - Enforces **ADR-0038** (Single Shared Primitive Rule) and **ADR-0035** (native tablet Flat Architectural lock) on `app/**` and `src/**` (excluding `*.test.*`/`*.spec.*`).
   - Bans direct `Modal`, `ActionSheetIOS`, and `Alert.alert` imports/destructuring/deep-imports (`react-native/Libraries/*`) outside documented allowlists (`SwipeDismissSheet`, `ContactPhotoCropModal`, `PreviewFrame`, `preview-host`, `MailHtmlReader`, `TagPicker`, `trash-impact`).
   - Bans raw desktop `surface`/`desktopSurface`/`useDesktopSurfaceSync` reads outside the Settings sync boundary.
2. **`outpost/no-remove-clipped-subviews`** (`mobile/eslint-rules/no-remove-clipped-subviews.js`, 143 lines + test):
   - Prevents Android Fabric `ReactClippingViewManager` `IndexOutOfBoundsException` crashes (#1103) by requiring explicit `removeClippedSubviews={false}` after any JSX spread on every `FlatList`, `SectionList`, and `VirtualizedList`.

**Key takeaway**: Even if Outpost adopts `oxlint` for fast repo-wide JS/TS/React linting, these two custom AST rules (`mobile/eslint-rules/`) encode critical ADR-0035/0038/Android-Fabric invariants and **must either remain enforced via ESLint on `mobile/` or be ported to `oxlint` JS plugins** before retiring ESLint. Also note `mobile/eslint.config.js` does **not** lint `../packages/*`.

### 2.3 Unused Symbols & React Hooks / A11y / Promise Lint Gaps

1. **TypeScript unused symbols (`noUnusedLocals` + `noUnusedParameters`)**:
   - Running `tsc --noEmit --noUnusedLocals --noUnusedParameters` across `web/` + `packages/*` reports **only 40 diagnostics total** (`36 TS6133`, `3 TS6192`, `1 TS6196`) across 1,000+ files:
     - 1 in `packages/notes-editor-core/src/table-model.ts:114` (`pos`)
     - 6 in `web/e2e/` (`contacts-trash`, `drive`, `mail-identities`, `notifications`, `shares`)
     - 33 in `web/src/` (18 in `*.test.ts*` — notably unused `readFileSync`/`fileURLToPath` imports in 5 test files — and 15 in prod files like `useCallback` in `tasks/link-picker.tsx:14`, `calendarsSectionError` in `settings/calendar.tsx:232`, `checkResponse` in `contacts/contact-groups.tsx:5` & `drive/browser.tsx:6`, `displayName`/`groupID` in `contacts/use-contacts-mutations.ts`).
   - Enabling `noUnusedLocals: true` and `noUnusedParameters: true` in both `web/tsconfig.json` and `mobile/tsconfig.json` is an **immediate low-effort win** (~40 trivial fixes in `web/` + `packages/*`, and `oxlint` finds only **5** `no-unused-vars` hits in `mobile/`).

2. **Empirical `oxlint 1.99.0` run (React, Hooks, A11y, Promises, TS)**:
   - Command: `bunx oxlint --react-plugin --jsx-a11y-plugin --promise-plugin -D react/rules-of-hooks -W react/exhaustive-deps`
   - **Speed**: **`687 ms`** on 945 files (`web/src` + `packages` + `drive/tray/ui`) and **`466 ms`** on 679 files (`mobile/src` + `mobile/app`) with 166 rules!
   - **Verified real bug caught in `web/` (0 lint coverage today)**:
     - **`react-hooks(rules-of-hooks)` ERROR** in `web/src/settings/mail-search-all.tsx:196,243`: `if (account.protocol === 'pop3') return null;` at line 196 returns early **before** `const sheet = usePhoneNativeDialog(...)` at line 243 — a genuine React Rules-of-Hooks violation!
   - **Other `web/src` + `packages` + `drive/tray/ui` findings (1,401 warnings, 1 error)**:
     - `react-hooks(exhaustive-deps)`: **93** warnings (stale closure / missing dep risk)
     - `react(set-state-in-effect)`: **112**, `react(refs)`: **269**, `react(immutability)`: **29**, `react(purity)`: **6** (React Compiler-derived strictness — useful incrementally, noisy if turned on as errors on day 1)
     - `eslint(no-unused-vars)`: **38** (matches `tsc` almost 1:1!), `no-unused-private-class-members`: **3**
     - `promise(no-callback-in-promise)`: **3**; `typescript(no-non-null-asserted-optional-chain)`: **3**
     - `jsx-a11y`: **16** `role-has-required-aria-props` (e.g. `role="switch"` missing `aria-checked` in `web/src/admin/smtp.tsx`), **17** `role-supports-aria-props` (e.g. `aria-invalid` on `button` in `date-picker.tsx`), **11** `click-events-have-key-events`, **10** `interactive-supports-focus`, **9** `control-has-associated-label`, **5** `label-has-associated-control` — genuine a11y bugs! Meanwhile **405** are noisy `jsx-a11y(prefer-tag-over-role)` (`<p role="status">` -> `<output>`) which should be disabled.
   - **Mobile findings (252 warnings, 6 errors)**:
     - **6 `react-hooks(rules-of-hooks)` errors**: `try { return useQueryClient(); } catch { ... }` in 6 Settings screens (`TasksSettingsScreen`, `StorageScreen`, `MailSettingsScreen`, `NotificationsSettingsScreen`, `CalendarSettingsScreen`, `AppearanceScreen`). Calling a hook inside `try/catch` works in provider-less unit tests only by catching a thrown error from `useQueryClient()`, violating React's hook call-order invariants if any later hooks exist or under React Compiler.
     - Note: `oxlint` also supports `--type-aware` (with `tsgolint` / TypeScript type info) to catch floating promises (`no-floating-promises`, `no-misused-promises`), which neither `web/` nor `mobile/` checks today!

### 2.4 Existing Code Style Survey & Formatter Comparison (`bun fmt` vs. Biome vs. Prettier)

**Measured current style across the repository** (surveyed across 1,758 non-`.d.ts` JS/TS files):
- **Quotes**: **100% single quotes** across `web/src` (5,231 single / 0 double), `web/e2e` (412 / 0), `mobile/src` (3,748 / 0), `mobile/app` (61 / 0), and `packages/*` (207 / 0). Only `drive/tray/ui/` (7 tiny vanilla JS files) uses double quotes (4 imports).
- **Indentation**: **2 spaces**, 0 tabs across every JS/TS surface.
- **Semicolons**: Always present (`semi: true`).
- **Line width**: 96–99.9% of lines in `web/src`, `mobile/src`, `mobile/app`, `packages`, and `drive/tray/ui` are `<= 100` chars (`>100` is 4.0% in `web/src`, 1.4% in `mobile/src`, 1.6% in `packages`, 7.7% in `web/e2e`). `printWidth: 100` minimizes line-wrap churn dramatically compared to `80` (10.1% >80 in `web/src`, 19.3% in `web/e2e`).

**Formatter Comparison**:

| Criterion | **`bun fmt`** (built into Bun 1.4.5) | **Biome (`@biomejs/biome` 2.6.12)** | **Prettier 3.x** |
|---|---|---|---|
| **Extra dependencies** | **Zero** if repo adopts Bun (built into `bun` binary; config in `bunfig.toml` `[fmt]`) | Single native binary (`@biomejs/biome`) | Node package + plugins |
| **Supported languages** | JS, TS, JSX/TSX, **CSS**, HTML, JSON, YAML, Markdown (Prettier-compatible engine) | JS, TS, JSX/TSX, CSS, HTML, JSON, GraphQL (**no YAML/MD** full parity) | JS, TS, CSS, HTML, JSON, YAML, Markdown |
| **Tailwind v4 CSS (`@theme`, `@apply`, `@reference`, `light-dark()`)** | **Works out of the box** (verified on `styles.css`, `palettes.css`, `calendar.css`, `pillar-bar.css`) | **Fails by default** without explicit `css.parser.tailwindDirectives: true` (empirically verified: parse error on `@theme` at `web/src/styles.css:21` and `@apply` at line 223!) | Works out of the box |
| **Measured speed (`web/src` + `mobile/src` + `packages`, ~1,700 files)** | **`0.113s` (113 ms!)** | ~0.2–0.4s | ~8–15s |
| **Git-native incremental flags** | `--staged`, `--changed=<ref>`, `--check`, `--list-different` | `--staged`, `--changed` | None built-in |
| **Style match & drift** | `--single-quote --print-width=100` matches existing TS style; 884 `web/src`, 134 `web/e2e`, 529 `mobile/src`, 2 `mobile/app`, 59 `packages`, 10 `drive/tray/ui` files differ on first pass | Similar (~90%+ files differ on first pass); also includes linter | Prettier-identical output, much slower |
| **CSS single-quote caveat** | **CRITICAL**: `--single-quote` also turns CSS `[data-theme="..."]` into `[data-theme='...']`, which **breaks** `packages/design-tokens` and `web/src/appearance/theme.test.ts` (see §4)! Must either configure per-extension override (double quotes for CSS) or fix the 2 CSS regexes first. | Biome has separate `javascript.formatter.quoteStyle` vs `css.formatter.quoteStyle` (defaults to double in CSS!). | Prettier supports `overrides: [{ files: "*.css", options: { singleQuote: false } }]`. |

**Recommendation**:
- If the sibling Bun toolchain track adopts Bun across JS/TS, **`bun fmt`** (configured in `bunfig.toml` with `singleQuote = true`, `printWidth = 100`, and CSS double-quotes or regex fixes per §4) paired with **`oxlint`** (plus keeping `mobile/eslint-rules/`) gives sub-second CI formatting + linting with minimal dependency footprint.
- If Node/npm remains the JS runtime (or if per-language CSS/JS quote overrides are needed without `bunfig.toml` overrides), **Biome** (with `css.parser.tailwindDirectives: true` and `css.formatter.quoteStyle: "double"`) or **`oxfmt`/`bun fmt` + `oxlint`** are both dramatically faster than Prettier + ESLint.

---

## 3. Rust (`drive/`), macOS Swift (`drive/macos/`), Shell (`scripts/`), and Workflows (`.github/workflows/`)

### 3.1 Rust (`drive/`) — Already Strong, Two Scoped Observations
- **Workspace crates (`drive/Cargo.toml`, Rust `1.100.1`)**: All 5 member crates (`outpost-drive-cli`, `outpost-drive-core`, `outpost-drive-fuse`, `outpost-drive-ipc`, `outpost-drive-tray`) inherit `[lints] workspace = true`, enforcing:
  - `unsafe_code = "forbid"`
  - `clippy::all = "warn"`, `clippy::unwrap_used = "deny"`, `clippy::expect_used = "deny"`
- **Standalone Tauri UI crate (`drive/tray/src-tauri/Cargo.toml`)**: Separate `[workspace]` duplicating identical `[lints.rust]` and `[lints.clippy]` rules, with its own `drive/tray/src-tauri/deny.toml` (scoping MPL-2.0 exceptions strictly to 5 Tauri/wry transitive crates: `cssparser`, `cssparser-macros`, `dtoa-short`, `option-ext`, `selectors`).
- **CI gates**:
  - `drive/ci/10-rust-checks.sh` runs `cargo fmt --all -- --check`, `cargo clippy --locked --workspace --all-targets -- -D warnings`, `cargo test --locked --workspace`, and `cargo deny --locked check` (advisories, licenses, bans, sources).
  - `drive/ci/07-tray-ui.sh` runs `cargo fmt --all -- --check`, `cargo clippy --locked --all-targets -- -D warnings`, `cargo deny --locked --config deny.toml check`, plus a Python static check enforcing CSP (`default-src 'self'`, no `unsafe-inline`/`unsafe-eval`), capability window scoping, zero `innerHTML`/`outerHTML`/`insertAdjacentHTML`, and ADR-0039 vocabulary.
- **Empirical status**: Both `drive/` and `drive/tray/src-tauri/` are **100% clean** under `cargo fmt --all -- --check`.
- **Gaps**:
  1. `drive-checks` only runs when `drive/` or Drive-facing server files change (appropriate per path filtering, though `drive/ci/10-rust-checks.sh` also waits behind heavy `apt-get` FUSE/Qt6/KF6 installs in the single `drive-checks` job).
  2. `drive/macos/` (Swift 6 / SwiftPM / XcodeGen) runs `swift test` and unsigned `xcodebuild` + Info.plist contract verification in `drive/macos/ci/01-macos-build-and-test.sh`, with **no Swift formatter or linter** (`swift-format` / `SwiftLint`). Worth noting as a future low-priority add, not a blocker.

### 3.2 Shell Scripts (`scripts/`, `drive/`, `mobile/scripts/`)
- **Inventory**: **72 shell scripts** repo-wide (33 under `scripts/`, 37 under `drive/`, 2 under `mobile/scripts/`).
- **Empirical `shellcheck -x` result**: **72/72 pass with 0 warnings/errors** (`shellcheck 0.11.0`)!
- **CI coverage gap**: Currently `shellcheck` is scattered across 14 individual `scripts/*.test.sh` files, 2 `Makefile` targets (`check-interop-scripts`, `test-report-perf-drift`), and 8 `drive/ci/*.sh` scripts. At least **15+ shell scripts are NOT linted by CI**:
  - `scripts/docs-screenshots` (no `.test.sh`)
  - `drive/ci/01-core.sh`, `02-fuse.sh`, `03-cli.sh`, `03-daemon.sh`, `06-tray-host.sh`, `07-tray-ui.sh`, `10-rust-checks.sh`, `20-live-auth.sh`, `linux-test-env.sh`
  - `drive/macos/ci/01-macos-build-and-test.sh`, `drive/macos/scripts/{build-signed,ensure-xcodegen,generate-project}.sh`, `drive/macos/Tests/daily-driver/run-daily-driver.sh`, `drive/macos/spike/scripts/*.sh`
  - `mobile/scripts/release-android.sh`, `mobile/scripts/release-ios.sh`
- **Quick win**: Add a single fast `make lint-scripts` target (running `shellcheck -x` over every tracked shell script in ~1.5s) inside `ci-contract-checks` (replacing or backstopping scattered per-script checks).

### 3.3 GitHub Actions Workflows (`.github/workflows/`)
- **Inventory**: 10 workflows (`ci.yml`, `drive-compat.yml`, `interop.yml`, `mobile-e2e.yml`, `mobile-release.yml`, `nightly-flake.yml`, `nightly-perf.yml`, `publish-release.yml`, `push-relay-release.yml`, `release.yml`).
- **CI gap**: `Makefile:329-331` defines `make lint-workflows` (`actionlint`), **but `lint-workflows` is never invoked in any workflow** (local-only!).
- **Empirical `actionlint 1.7.12` result**: **0 errors/warnings** across all 10 workflows today — ready to turn on in `ci.yml` immediately (install via pinned release / `rhysd/actionlint` takes <2s and runs in <100ms).

---

## 4. Safe Clean-Slate Formatting Rollout: Hazards, Safeguards & `.git-blame-ignore-revs`

### 4.1 Complete Inventory of Whitespace-, Quote-, and Formatting-Sensitive Checks & Fixtures

Every item below was verified directly in source code (and empirically tested with `bun fmt --stdin-filepath` where applicable):

| # | Target / Check | Source Location | Exact Sensitivity / Failure Mode | Required Safeguard |
|---|---|---|---|---|
| 1 | **`packages/design-tokens` parser (`tokens:check`)** | `packages/design-tokens/scripts/generator-core.mjs:452` & `generate.mjs:59` | **EMPIRICALLY BROKEN BY `--single-quote`**: `selector.match(/^:root\[data-theme="([^"]+)"\]/)` requires double quotes in `web/src/appearance/palettes.css`; `--single-quote` causes `parsePalettesCss` to throw a palette mismatch across all 13 non-default themes! Also `tokens:check` does byte-exact equality (`existing !== generated`) on `packages/design-tokens/src/generated.ts`. | (a) Exclude `packages/design-tokens/src/generated.ts` from formatting (generated file). (b) Keep CSS double quotes OR update `generator-core.mjs:452` regex to `["']`. |
| 2 | **Web theme contrast & palette test** | `web/src/appearance/theme.test.ts:46-47, 84` | **EMPIRICALLY BROKEN BY ANY CSS FORMATTER**: Exact string equality `b[1]?.trim() === ':root[data-theme="${id}"], [data-palette-preview="${id}"]'`. Formatting `palettes.css` wraps comma-separated selectors onto two lines (`...,\n[data-palette-preview=...]`) **and** (with `--single-quote`) switches quotes, breaking all 13 theme assertions! | Normalize whitespace (`replace(/\s+/g, ' ')`) and allow `["']` in `theme.test.ts:46,84` **before** formatting `web/src/appearance/palettes.css` (or exclude `palettes.css` until fixed). |
| 3 | **Phone-look CSS guard test** | `web/src/phone-look-guard.test.ts:100-137` | Scans `web/src/**/*.css` **line-by-line** (`stripped.split('\n')`) checking if `data-surface=["']phone["']` and `data-surface=["']flat["']` appear on the same line inside `:is(...)`. Verified `web/src/shell/pillar-bar.css:120` (146 chars) stays on one line for `:root:is([data-surface='flat'], [data-surface='phone'])` at width 80/100, **but** if a future selector wraps inside `:is(...)` across two lines, the guard silently misses or mis-flags it. | Keep `printWidth >= 100` (and consider upgrading `phone-look-guard.test.ts` to inspect selector preambles up to `{` rather than single lines). |
| 4 | **Calendar palette CSS test** | `web/src/calendar/palette.test.ts:43-44, 72` | Regex-matches `--calendar-tint: oklch(from var(--calendar-color) clamp(...))`, `color-mix(in oklab, ...)`, and `--${name}: light-dark((#[0-9a-f]{6}), (#[0-9a-f]{6}))` with single-space literals in `calendar.css` and `palettes.css`. Survived `bun fmt --print-width=100` today, but would break if narrow `printWidth` (e.g. 80) wraps those declarations across lines. | Keep `printWidth: 100` and run `npm --prefix web test` before/after CSS formatting. |
| 5 | **OpenAPI spec & generated TS schema (`check-openapi`)** | `Makefile:14-18`, `api/openapi.json`, `packages/api-client/src/schema.d.ts` | **EMPIRICALLY DIFFERS under `bun fmt`**: `make check-openapi` runs `diff -u api/openapi.json` against `outpost openapi dump` and `openapi-typescript ... --check` on `packages/api-client/src/schema.d.ts`. Formatting either file breaks CI immediately. | **Hard-exclude** `api/openapi.json` and `packages/api-client/src/schema.d.ts` from all formatters. |
| 6 | **Generated config docs (`check-config-docs`)** | `Makefile:24-27`, `docs/configuration.md`, `internal/config/ai_test.go:72` | **EMPIRICALLY DIFFERS under `bun fmt`**: Checked via exact `diff -u` against `go run ./cmd/outpost config docs`. | **Hard-exclude** `docs/configuration.md` from Markdown formatters. |
| 7 | **Generated `sqlc` Go files** | `sqlc.yaml`, `internal/db/sqlcgen/*.go` | Generated by `sqlc` (`// Code generated by sqlc. DO NOT EDIT.`). Currently `gofmt`-clean, but should never be hand-edited or reformatted by non-`gofmt` tools. | Exclude `internal/db/sqlcgen/**` from custom linters (`generated: lax` in `golangci-lint`). |
| 8 | **Generated `NOTICE` & `notices/*` (`check-notices`)** | `Makefile:105-107`, `cmd/outpost-notices/`, `NOTICE`, `notices/*` | `outpost-notices check` verifies byte-exact output against generated license attribution texts (including verbatim MIT-0/MIT/Apache texts). | **Hard-exclude** `NOTICE`, `LICENSE`, `notices/**`, and `internal/dav/LICENSE.go-webdav` from formatters and `.editorconfig` line-ending/whitespace rules. |
| 9 | **Obsidian Markdown & protocol byte-exact fixtures (`testdata/`)** | `testdata/obsidian/*`, `internal/{calendar,contacts,dav,mail,providersync}/testdata/*` | `testdata/obsidian/` explicitly tests **CRLF** (`02-crlf-windows-obsidian.md`), **no trailing newline** (`03-no-frontmatter-no-trailing-newline.md`), **UTF-8 BOM** (`05-utf8-bom-and-unicode.md`), and **mixed line endings** (`06-mixed-line-endings.md`) — asserted byte-for-byte in `web/src/notes/editor-buffer.test.ts:47,147`. Mail/CalDAV/CardDAV `testdata/` contain CRLF `.eml`/`.ics`/`.vcf` wire fixtures. | **Hard-exclude** `testdata/**` and `**/testdata/**` from all formatters AND `.editorconfig` (`unset` `end_of_line`, `insert_final_newline`, `trim_trailing_whitespace`). |
| 10 | **Mobile modal orientation guard** | `mobile/src/surfaces/modal-orientations.test.ts:58-66` | Scans 12 lines after `<Modal` (`lines.slice(i, i + 12)`) for `supportedOrientations`. A formatter putting 12+ props one-per-line before `supportedOrientations` will break this test! | Keep `printWidth: 100`, do **not** enable `singleAttributePerLine`, and verify `npm --prefix mobile test` on the mobile formatting PR. |
| 11 | **Mobile lazy overlay layout guard** | `mobile/src/navigation/OverlayDetailHost.test.tsx:2508-2513` | Uses literal `.toContain("import('../../src/screens/calendar/CalendarEventDetailPane')")` (single quotes, single line) on `mobile/app/(tabs)/_layout.tsx`. Double quotes or line-wrapped `import(\n...)` break this test. | Keep `singleQuote: true` and `printWidth: 100` (empirically verified `_layout.tsx` keeps all 4 dynamic `import('...')` calls intact). |
| 12 | **Import-boundary AST tests** | `web/src/import-boundaries.test.ts`, `internal/pushrelay/import_boundary_test.go`, `web/src/activity-css-guard.test.ts`, `web/src/realtime/sync-leader.test.ts` | Verified **formatting-safe**: `import-boundaries.test.ts` parses TS via TypeScript's AST (`ts.createSourceFile`), `activity-css-guard.test.ts` uses balanced paren/brace scanning, `sync-leader.test.ts` strips comments and checks `unload`, and `pushrelay/import_boundary_test.go` uses `go list -deps`. Safe under formatting as long as import sorting doesn't turn type-only imports into value imports (`verbatimModuleSyntax` protects this). | Do **not** auto-sort or rewrite import specifiers in the initial whitespace-only formatting PR. |
| 13 | **Embedded assets & lockfiles** | `web/embed_placeholder.go` (`web/dist`), `internal/mail/bimi/roots.pem`, `internal/db/migrations/*.sql`, `**/package-lock.json`, `**/Cargo.lock` | `web/dist` and `roots.pem` are embedded via `//go:embed`; `migrations/*.sql` are embedded and checksum/schema-sensitive; lockfiles are package-manager owned. | **Hard-exclude** `**/package-lock.json`, `**/bun.lock*`, `**/Cargo.lock`, `web/dist/**`, `web/build/**`, `internal/db/migrations/**`, `*.pem`. |

### 4.2 Safe Clean-Slate Rollout Sequence & `.git-blame-ignore-revs` Setup
Following the parent map preference for **dedicated, behavior-zero formatting PRs per language**:

1. **Pre-requisite micro-PR (behavior-zero test hardening)**:
   - Update `web/src/appearance/theme.test.ts:46,84` to normalize selector whitespace (`replace(/\s+/g, ' ')`) and accept `["']`, and update `packages/design-tokens/scripts/generator-core.mjs:452` to accept `["']` (or pin CSS double quotes in formatter config).
   - Add a root ignore file (`.prettierignore` / formatter ignores) listing every generated/fixture path from §4.1 (`api/openapi.json`, `packages/api-client/src/schema.d.ts`, `packages/design-tokens/src/generated.ts`, `docs/configuration.md`, `NOTICE`, `notices/**`, `testdata/**`, `**/testdata/**`, `internal/db/sqlcgen/**`, `internal/db/migrations/**`, `**/package-lock.json`, `**/Cargo.lock`, `web/dist/**`, `web/build/**`).
2. **PR 1 — Go clean-slate `gofmt` + CI gate**:
   - Run `gofmt -w .` (44 files), add `gofmt` check to `make ci-go-vet`, merge via **merge commit or single squash commit** (so there is exactly one commit SHA to ignore).
3. **PR 2 — JS/TS/CSS clean-slate format + CI gate** (split `web/`+`packages/` and `mobile/` if desired to keep diffs reviewable, or one PR per surface):
   - Run formatter with `--single-quote --print-width=100` (and CSS double quotes if supported), **without** `--sort-imports` or `--sort-package-json` (keep the pass 100% AST-preserving / whitespace-only).
   - Verify `make ci-contract-checks` and `make ci-mobile-checks` locally before opening PR.
   - Add `bun fmt --check` (or chosen formatter `--check`) to `ci-contract-checks` and `ci-mobile-checks`.
4. **PR 3 — Record SHAs in `.git-blame-ignore-revs`**:
   - Create root `.git-blame-ignore-revs` (GitHub's web Blame UI automatically detects a root `.git-blame-ignore-revs` file with **zero extra GitHub settings**; local developers run `git config blame.ignoreRevsFile .git-blame-ignore-revs`, which can also be wired into `Makefile` or dev onboarding docs):
     ```text
     # Clean-slate gofmt rollout (#XXXX)
     <full-40-char-sha-on-main>

     # Clean-slate JS/TS/CSS formatting rollout (#YYYY)
     <full-40-char-sha-on-main>
     ```
   - **Important**: Always record the **merged commit SHA on `main`** (if squash-merged, that single commit; if merge-committed, the individual formatting commit SHA inside the branch), never pre-merge branch SHAs that get rewritten.

---

## 5. CodeRabbit for Public OSS & Large Spec PRs (`ADR-0024`)

### 5.1 Verified Primary-Source Facts (Schemas & Docs)

1. **Open-Source Plan & Free Limits** (`docs.coderabbit.ai` — Open Source & Usage Limits):
   - Public open-source GitHub repositories receive **free full automated PR reviews** (no credit card required, equivalent to Team-tier PR review capabilities on unlimited public repos).
   - Rate limits on the free OSS plan are enforced per developer and per repository over rolling hourly windows (scaling dynamically with repo activity).
   - When a rate limit is hit, CodeRabbit posts a **"Review rate limited"** check run that **passes by design** (never blocks branch protection merge gates) plus an explanatory PR comment.
   - **Action**: Keep CodeRabbit **advisory only** (`request_changes_workflow: false`), never adding it to `Protect default branch` required checks (`ADR-0024` keeps `all-go` and `all-contract` as the sole merge gates).

2. **Large Spec PR Behavior (`ADR-0024` — 40–578 files!)**:
   - Measured actual file counts of recent merged spec PRs on `main`:
     - PR #1411 (`spec/1345-outpost-drive-wave-2-macos`): **216 files**
     - PR #1452 (`spec/1426-calendar-rsvp-and-smart-location`): **239 files**
     - PR #1414 (`spec/1377-zero-wait-ux`): **578 files** (392 prod, 161 tests, 22 generated/lock/notices, 4 docs)
     - Typical bug-fix PRs (#1413–#1468): **2–19 files**
   - **Hard 500-file skip threshold** (`docs.coderabbit.ai`): CodeRabbit **skips reviews entirely if >500 files remain after `path_filters` are applied**. (On paid usage plans, base reviews bundle 25/50/100 files per credit up to 500 max; on OSS, filtering out generated/lock/fixture files is essential both to stay under the 500-file ceiling and to concentrate LLM attention on real code!)
   - **Auto-pause after 5 commits** (`schema.v2.json` default: `reviews.auto_review.auto_pause_after_reviewed_commits: 5`): Because Outpost spec branches (`ADR-0024`) are developed before opening the PR and receive only a handful of review-fix pushes after opening, raising this slightly (e.g. `8`) or disabling `auto_incremental_review` on draft PRs (`drafts: false`, default) prevents wasted quota during WIP pushes while ensuring final review fixes are covered.

3. **CodeRabbit CLI (`coderabbit review`)**:
   - Official CLI supports local Git reviews before opening a PR (`coderabbit review --committed`, `--uncommitted`, `--include-untracked`), directory scoping (`--dir internal/`, `--dir web/`, `--dir mobile/`), extra context (`--context`), severity gating (`--gate critical|major`), and **`--agent`** mode emitting structured output specifically for AI coding agents!
   - **High-leverage fit for >500-file mega-spec PRs** (like PR #1414): Before opening a mega-spec PR, run `coderabbit review --committed --dir internal/ --agent` and `--dir web/ --agent` locally so each slice is well under the file cap, then let GitHub CodeRabbit review the PR as a whole.

4. **Schema V2 vs. V3 (`schema.v2.json` vs `schema.v3.json`)**:
   - Verified both live JSON schemas directly:
     - **V2** (`# yaml-language-server: $schema=https://coderabbit.ai/integrations/schema.v2.json`): Self-contained single `.coderabbit.yaml` at repo root, works across GitHub Cloud, CLI (`-c .coderabbit.yaml`), and self-hosted; supports `reviews.profile`, `reviews.path_filters`, `reviews.path_instructions`, `reviews.tools.*`, `reviews.auto_review`, `knowledge_base`.
     - **V3** (`version: 3`, `schema.v3.json`): GitHub Cloud only, splits instructions into `.coderabbit/` Markdown files, rejects unknown keys strictly, and is not supported by all non-Cloud contexts.
   - **Recommendation**: Start with **Schema V2** in a single root `.coderabbit.yaml` (broadest compatibility including CLI and IDE YAML validation, single file to maintain).

5. **Critical Schema V2 Gotcha — All 55+ Built-In Tools Default to `enabled: true`**:
   - Verified directly in `schema.v2.json`: `reviews.tools.*` defaults to `enabled: true` for **every** analyzer! On Outpost this causes severe noise/conflicts unless tuned:
     - **Disable outright**:
       - `squawk` (Postgres migration linter — Outpost uses **SQLite**!), `sqlfluff` (defaults to ANSI/Postgres dialect)
       - `languagetool`, `markdownlint`, `vale` (prose/style spam on ADRs, `CHANGELOG.md`, `GLOSSARY.md`)
       - `oasdiff` (duplicates Outpost's `scripts/check-api-break` v1.0.0 base logic)
       - `stylelint`, `biome`, `reactDoctor`, `htmlhint` (noisy/unconfigured CSS/React nitpicks; disable `eslint` or `oxc` depending on which linter CI owns so CodeRabbit doesn't duplicate or contradict CI!)
       - `yamllint`, `checkmake` (noisy on `Makefile`/workflow formatting)
     - **Keep enabled (high-signal security/CI-complementary)**:
       - `gitleaks` (secret detection), `semgrep` / `opengrep` (security patterns), `actionlint` + `zizmor` (GitHub Actions security — `zizmor` catches workflow injection/permission issues not covered by `actionlint`!), `hadolint` (Dockerfile best practices on `Dockerfile` & `Dockerfile.push-relay`), `shellcheck`, `golangci-lint` (pointing `config_file` to `.golangci.yml` once added), `clippy`, `oxc` (or `eslint` for `mobile/`).
   - **Disable noisy comment chrome** (`schema.v2.json` defaults are `true` for all of these):
     - Set `poem: false`, `in_progress_fortune: false`, `sequence_diagrams: false`, `suggested_labels: false`, `suggested_reviewers: false`, `related_issues: false`, `related_prs: false`, `estimate_code_review_effort: false`, `changed_files_summary: false`, `collapse_walkthrough: true`, `finishing_touches.docstrings.enabled: false`, `finishing_touches.unit_tests.enabled: false`.

### 5.2 Draft Outpost-Tailored `.coderabbit.yaml` (Schema V2 Verified)

Every key below has been verified against `https://coderabbit.ai/integrations/schema.v2.json`:

```yaml
# yaml-language-server: $schema=https://coderabbit.ai/integrations/schema.v2.json
language: "en-US"
early_access: false

reviews:
  profile: "chill"
  request_changes_workflow: false
  high_level_summary: true
  high_level_summary_in_walkthrough: false
  collapse_walkthrough: true
  changed_files_summary: false
  sequence_diagrams: false
  estimate_code_review_effort: false
  assess_linked_issues: false
  related_issues: false
  related_prs: false
  suggested_labels: false
  suggested_reviewers: false
  poem: false
  in_progress_fortune: false
  review_status: true
  commit_status: false
  abort_on_close: true

  auto_review:
    enabled: true
    drafts: false
    auto_incremental_review: true
    auto_pause_after_reviewed_commits: 8
    base_branches:
      - "main"
    ignore_title_keywords:
      - "WIP"
      - "DO NOT MERGE"
      - "chore(format)"

  finishing_touches:
    docstrings:
      enabled: false
    unit_tests:
      enabled: false

  # Keep large ADR-0024 spec PRs well below CodeRabbit's 500-file skip threshold
  # and focus LLM budget on hand-written code. Note: `!`-only list excludes
  # listed globs while keeping everything else included.
  path_filters:
    - "!api/openapi.json"
    - "!packages/api-client/src/schema.d.ts"
    - "!packages/design-tokens/src/generated.ts"
    - "!internal/db/sqlcgen/**"
    - "!docs/configuration.md"
    - "!NOTICE"
    - "!notices/**"
    - "!CHANGELOG.md"
    - "!**/package-lock.json"
    - "!**/bun.lock*"
    - "!**/Cargo.lock"
    - "!go.sum"
    - "!testdata/**"
    - "!**/testdata/**"
    - "!web/dist/**"
    - "!web/build/**"
    - "!**/*.png"
    - "!**/*.jpg"
    - "!**/*.svg"
    - "!**/*.ico"
    - "!**/*.woff2"

  path_instructions:
    - path: "{cmd,internal}/**/*.go"
      instructions: |
        Enforce Outpost Go server invariants (ADRs 0001, 0002, 0003, 0006, 0027):
        - Pure-Go build (`CGO_ENABLED=0`): flag any cgo import (`import "C"`), CGO build tag, or GPL/AGPL dependency (Apache-2.0 repo; GPL tools like ffmpeg/poppler must run only as isolated CLI subprocesses).
        - SQLite single-writer discipline (`outpost.db` WAL via `modernc.org/sqlite`): flag any `sql.Rows` not closed via `defer rows.Close()`, write transactions holding long I/O or network calls, or unbounded queries missing pagination/limits.
        - Multi-user `workspace_id` isolation: every Workspace-owned SQL query, cache key, SSE event, and Storage Backend path MUST be scoped by the authenticated user's `workspace_id`. Flag any lookup by raw item ID without a `workspace_id` check (IDOR risk).
        - Domain Write Origin & Provider Outbox (ADR-0027): Calendar and Contacts mutations must pass an explicit `Origin` and enqueue outbound provider sync inside the same SQLite transaction via `ProviderOutbox` so mirrored updates never echo back.
        - Credentials & secrets (ADR-0002): external credentials must be AEAD-encrypted via DEK wrapped by the Instance Master Key; never log tokens, passwords, or raw email/note bodies; high-impact security/Admin mutations require Step-up Re-authentication.

    - path: "internal/httpapi/**/*.go"
      instructions: |
        Enforce Outpost HTTP API & contract invariants (ADR-0013, ADR-0037, ADR-0039):
        - `/api/v1` is strictly additive after v1.0.0: flag removed/renamed fields, narrowed enums, changed status codes, or newly required request fields.
        - Public Share Link routes (`/api/v1/public/shares/{token}/...`) must NEVER leak `workspace_id`, user PII, device attribution, or `content_sha256`.
        - Mutations that support offline replay or client retries must preserve `If-Match` ETag preconditions and idempotency semantics.

    - path: "internal/db/migrations/**/*.sql"
      instructions: |
        Enforce Outpost SQLite migration invariants (ADR-0003, ADR-0025):
        - SQLite dialect only (no Postgres-only syntax).
        - Workspace-owned tables must carry `workspace_id` and `ON DELETE CASCADE` foreign keys where appropriate.
        - Verify migrations are safe on existing production databases (nullable or defaulted `ADD COLUMN`, idempotent index creation, no destructive data loss without explicit backfill).

    - path: "web/src/**/*.{ts,tsx,css}"
      instructions: |
        Enforce Outpost Web UI invariants (ADR-0008, ADR-0038, ADR-0040):
        - React 19 `<Activity>` keep-alive: any `:has(...)` CSS rule on `:root`, `.workspace`, or `.workspace-main` must positively scope App content selectors under `[data-activity-state="visible"]` (except allowlisted shell chrome).
        - Phone look (`data-surface="phone"`): never write raw `@media (max-width: 767px)` / `width < 768px` queries in CSS or TS outside `web/src/lib/phone.ts`; never mix `[data-surface="phone"]` with `inset`/`hybrid` Surface styles.
        - Never register `window` `unload` listeners (breaks bfcache; use `pagehide`/`freeze`).
        - Shared Device Sessions must never persist Workspace data to `localStorage` or IndexedDB.
        - Follow React Rules of Hooks (no hooks after early returns or inside conditions/try-catch) and keep reversible delete labels as "Move to Trash" with Undo.

    - path: "mobile/{app,src}/**/*.{ts,tsx}"
      instructions: |
        Enforce Outpost Mobile invariants (ADR-0035, ADR-0036, ADR-0037, ADR-0038):
        - Shared Primitive Rule (ADR-0038): flag raw React Native `Modal`, `ActionSheetIOS`, or `Alert.alert` outside the documented allowlist in `mobile/eslint-rules/no-raw-primitives.js`.
        - Native tablets lock to Flat Architectural (`effectiveSurface` from `useTheme()`); never read raw desktop `surface`/`desktopSurface` outside Settings sync.
        - Every `FlatList`/`SectionList`/`VirtualizedList` must pass `removeClippedSubviews={false}` after any JSX spread (Android Fabric crash #1103).
        - Keep cold-startup `app/(tabs)/_layout.tsx` free of eager CodeMirror/Lezer or heavy detail pane static imports.

    - path: "drive/**/*.rs"
      instructions: |
        Enforce Outpost Drive Rust invariants (ADR-0001, ADR-0039):
        - `#![forbid(unsafe_code)]`, zero `.unwrap()` / `.expect()` in non-test code (propagated via `thiserror`).
        - Never evict `Available Offline` items during automatic cache cleanup; block single-item `Free Up Space` when unsent `Pending Changes` exist.
        - Keep IPC sockets per-user `0600` and preserve zero-knowledge/least-privilege TLS (never disable certificate verification; use explicit custom CA roots).

    - path: "drive/tray/ui/**/*.{js,html,css}"
      instructions: |
        Enforce Tauri v2 Offline Manager UI security (ADR-0039):
        - Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, inline scripts, or `eval` (strict CSP `default-src 'self'`).
        - Use exact `GLOSSARY.md` terms (`Available Offline`, `Free Up Space`, `Pending Changes`, `Sync Conflict`).

  tools:
    # Keep high-signal security & workflow checks enabled
    gitleaks:
      enabled: true
    semgrep:
      enabled: true
    actionlint:
      enabled: true
    zizmor:
      enabled: true
    hadolint:
      enabled: true
    shellcheck:
      enabled: true
    # Enable once .golangci.yml lands (point config_file: ".golangci.yml")
    golangci-lint:
      enabled: true
    clippy:
      enabled: true
    # Disable Postgres-only, prose-noisy, or CI-duplicated tools
    squawk:
      enabled: false
    sqlfluff:
      enabled: false
    oasdiff:
      enabled: false
    languagetool:
      enabled: false
    markdownlint:
      enabled: false
    vale:
      enabled: false
    yamllint:
      enabled: false
    checkmake:
      enabled: false
    stylelint:
      enabled: false
    biome:
      enabled: false
    reactDoctor:
      enabled: false
    htmlhint:
      enabled: false
    osvScanner:
      enabled: false

chat:
  auto_reply: true

knowledge_base:
  opt_out: false
  web_search:
    enabled: false
  code_guidelines:
    enabled: true
  learnings:
    scope: "local"
  issues:
    scope: "local"
  pull_requests:
    scope: "local"
```

---

## 6. Recommended Implementation Order (Feeds Into Map #1487 Grilling & Specs)

1. **Immediate bug fixes uncovered by this audit** (tiny, independent PR or folded into linter rollout):
   - Fix silent error-shadowing bug in `internal/mail/pop3_folders.go:235-252`.
   - Fix conditional React Hook call in `web/src/settings/mail-search-all.tsx:196,243`.
   - Remove dead `threadIDs = append(...)` (`internal/mail/follow_ups.go:1282`) and 12 dead Go symbols (`unused`).
2. **Zero-churn CI hygiene wins**:
   - Wire `actionlint` (`make lint-workflows`) and repo-wide `shellcheck -x` (`make lint-scripts`) into `ci-contract-checks` (both already pass 0-error today!).
   - Commit tuned `.coderabbit.yaml` and enable the CodeRabbit GitHub App on `tumbleweedlabs/outpost` (advisory only).
3. **Go formatting + curated `golangci-lint` v2**:
   - Dedicated `gofmt -w .` PR (44 files) + add SHA to `.git-blame-ignore-revs` + gate in `make ci-go-vet`.
   - Add curated `.golangci.yml` (v2) to `go-vet` (0s added to `all-go` critical path).
4. **JS/TS/CSS linting + formatting**:
   - Enable `noUnusedLocals` + `noUnusedParameters` in `web/tsconfig.json` and `mobile/tsconfig.json` (~40 small cleanups).
   - Add `oxlint` across `web/src`, `packages/*`, `drive/tray/ui` (and optionally `mobile/`, keeping `mobile/eslint-rules/` active).
   - Harden `web/src/appearance/theme.test.ts` + `packages/design-tokens/scripts/generator-core.mjs` for CSS formatting safety (§4.1), land dedicated clean-slate formatting PR(s) with generated/fixture exclusions, record commit SHA(s) in `.git-blame-ignore-revs`, and enforce `--check` in CI.
