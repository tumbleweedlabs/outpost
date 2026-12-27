# Evaluating Bun & JS/TS Toolchain Unification Across Web, Mobile, Packages & Drive Tray

- **Parent map:** [Codebase Deepening, Automated Hygiene & CI Optimization Architecture & Specifications (#1487)](https://github.com/tumbleweedlabs/outpost/issues/1487)
- **Research ticket:** [#1489](https://github.com/tumbleweedlabs/outpost/issues/1489)
- **Evaluated commit:** `d1596058` (`origin/main`)
- **Date:** 2026-12-26
- **Local environment verified:** `bun 1.4.5` (`a7733435c`), `node v26.14.0`, `npm 11.21.3` (`.node-version`: `26`)
- **Latest upstream releases verified (2026-12-26):** `bun 1.5.0` (2026-12-18), `typescript 7.1.2` (Go-native `tsc`, GA since `7.0.2` on 2026-07-08), `oxlint 1.99.0`, `oxlint-tsgolint 7.1.2000`, `oxfmt 0.84.0`, `@biomejs/biome 2.6.12`, `pnpm 12.31.0`, `vite 8.4.6`, `vitest 5.1.2`, `expo 58.1.5`

---

## Executive Summary

1. **Outpost now has 9 `package.json` surfaces** on `origin/main` (not 8—`packages/swipe-math` landed in `#1486`): `web/`, `mobile/`, 6 source-only shared packages under `packages/*`, and zero-dependency `drive/tray/`. Only `web/` and `mobile/` have lockfiles (`package-lock.json`); none of the repo has a formatter config, and only `mobile/` has a linter (`mobile/eslint.config.js` with two critical ADR-0035/ADR-0038/Fabric custom rules).
2. **Two December 2026 upstream milestones reshape the trade-off matrix:**
   - **Bun `1.5.0`** (released 2026-12-18, one major release ahead of locally installed `1.4.5`) ships the full built-in toolchain: `bun check` (TypeScript 7.1 compatible), `bun fmt` (Prettier-compatible), **`bun lint`** (1,000+ rules, type-aware rules via `bun check`, reads `eslint.config.js` / `.oxlintrc.json`, executes custom JS ESLint plugins with ESLint's `context`/`sourceCode`/AST API), `bun audit --prod` (lockfile-only, zero `node_modules` needed), and a native `"vitest"` shim in `bun test` (`vi.advanceTimersByTimeAsync`, `vi.waitFor`, `vi.stubGlobal`, `vi.useFakeTimers({ toFake })`, etc.). Locally installed **`bun 1.4.5` lacks `bun lint` completely and is missing 8 `vi.*` APIs used 489 times across `web/src/`**. However, `1.5.0` is an 8-day-old `.0` release.
   - **TypeScript `7.1.2` is GA on npm** (`typescript@latest`, Go-native compiler ported via `microsoft/typescript-go`, superseding `@typescript/native-preview` which stopped publishing on 2026-07-07). Outpost (`web/` on `5.9.3`, `mobile/` on `~6.0.3`) can get 8–12× multi-core native `tsc` **on Node/npm without adopting Bun**, and **must** upgrade `typescript` to `7.1.x` anyway for editor parity if adopting `bun check`.
3. **Hard runtime blockers prevent dropping Node 26 from Outpost:**
   - **`mobile/tests/integration/` (27 files)** relies on `node:module.registerHooks` (in `mobile/scripts/node-resolve-mobile.mjs`, `wave3-notes.test.ts`, and `wave3-cross-app-smoke.test.ts`) and `node:test`'s test-level `t.signal` abort. Both are explicitly documented as **unimplemented** in Bun `1.5.0` (`oven-sh/bun` `docs/runtime/nodejs-compat.mdx`).
   - **`mobile/` unit tests (234 Jest files + 461-line `jest.setup.ts`)** depend on `jest-expo`, React Native Flow stripping, platform file extensions, and `transformIgnorePatterns`; `bun test` cannot run them without fragile third-party shims.
   - **Playwright (122 E2E specs)** supports `bunx --bun playwright test` officially (and Bun natively implements `node:sqlite`'s `DatabaseSync` used in 20 E2E files), but Playwright documents missing watch mode, `--only-changed` import tracking, custom ESM loaders, and incomplete traces under Bun—so running Playwright on Node remains safer.
4. **Replacing `package-lock.json` with `bun.lock` (or `pnpm-lock.yaml`) has one non-obvious compliance coupling:** empirically verified via `bun pm migrate`, **`bun.lock` stores zero SPDX `license` fields** (and `pnpm-lock.yaml` likewise omits them). Today `mobile/scripts/check-licenses.mjs` audits all non-dev mobile licenses directly from `mobile/package-lock.json` **without requiring `mobile/node_modules`**. Dropping `package-lock.json` requires rewriting `mobile/scripts/check-licenses.mjs` to walk installed `node_modules/**/package.json` (plus `web/scripts/export-licenses.mjs` for `NOTICE` file discovery, ~20–30 files total across workflows, `Makefile`, `Dockerfile`, `cmd/outpost-dev`, `scripts/`, and 5 `.test.sh` stand-in suites—plus keeping `scripts/test-mobile-compat.sh` dual-compatible with older `package-lock.json` release tags).
5. **Best paths for grilling:**
   - **Lowest-risk / fastest win (Option A — Node 26 + native tools):** Keep Node 26 + `npm` (preserving zero-install license checks and all existing scripts/CI stand-in harnesses), upgrade `typescript` to `7.1.2` (native Go `tsc`), and adopt **`oxlint` (`1.99.0`) + `oxlint-tsgolint` + `oxfmt` (`0.84.0`)** across all JS/TS/CSS surfaces (supporting both custom mobile ESLint rules natively via `jsPlugins`, unlike Biome's syntax-only GritQL).
   - **Highest toolchain consolidation (Option B — Hybrid Bun 1.5.x + Node 26):** Adopt **Bun `>=1.5.x`** (once `1.5.1+` stabilizes) for `bun install` (with isolated workspaces for `web/`, `mobile/`, `packages/*`), `bun audit --prod`, `bun fmt`, `bun lint` (reading `mobile/eslint.config.js` directly), and `bun check` (paired with `typescript@7.1.x`), while retaining **Node 26** for Vite 8 / Vitest 5 / Playwright / `jest-expo` / `mobile/tests/integration/` / `drive/tray/` tests.
   - **Neither Option A nor Option B conflicts with `ADR-0003` or `ADR-0035`.**

---

## 1. Upstream Release Verification: Bun 1.5.0 vs. Local 1.4.5 & Native Node/TS Alternatives

### 1.1 Bun Release Reality (`1.4.5` local vs. `1.5.0` latest)

Verified directly against the [`oven-sh/bun` GitHub Releases API](https://github.com/oven-sh/bun/releases) and [`oven-sh/bun` `main` MDX documentation](https://github.com/oven-sh/bun/tree/main/docs):

| Release | Published | Notes |
| :--- | :--- | :--- |
| **`bun-v1.5.0`** | 2026-12-18 | Latest stable (8 days old; no patch release yet). Adds `bun lint`, `bun compile` (AOT), and full Vitest compatibility in `bun test`. |
| **`bun-v1.4.5`** | 2026-11-19 | Installed locally on this workstation (`bun --version` → `1.4.5`). Has `bun check`, `bun fmt`, `bun audit`, `node:sqlite`, isolated installs, but **no `bun lint`** and incomplete `vi.*` test helpers. |
| **`bun-v1.4.0`** | 2026-08-20 | Introduced core Rust ports and native `bun check` / `bun fmt`. |

### 1.2 Capability Matrix: Bun `1.4.5` vs. Bun `1.5.0` vs. Node 26 + Native Tools

| Capability | Local `bun 1.4.5` (Empirical) | Latest `bun 1.5.0` (Primary Docs) | Node 26 + Native Alternatives (Primary Docs / npm) |
| :--- | :--- | :--- | :--- |
| **Typechecking** | `bun check` present (`--project`, `-b`, `--threads`, `--timing`; matches TS 7.x, no `.d.ts` emit). | `bun check` matches **TypeScript 7.1** (`typescript-go` port), multi-core, `-i` incremental, `--check` preflight. Does not emit `.d.ts`; editor still needs `typescript` package ([`docs/runtime/check.mdx`](https://github.com/oven-sh/bun/blob/main/docs/runtime/check.mdx)). | **`typescript@7.1.2`** (`latest` on npm; Go-native `tsc` GA since [`typescript/v7.0.2`](https://github.com/microsoft/typescript-go/releases/tag/typescript/v7.0.2) on 2026-07-08, 8–12× faster, identical `tsc --noEmit` CLI and editor parity). `@typescript/native-preview` was superseded (`7.0.0-dev.20260707.2`). |
| **Formatting** | `bun fmt` present (`--check`, `--staged`, `--changed`, `--single-quote`, `--print-width`, `--doctor`). Formats JS/TS/CSS/HTML/JSON/YAML/MD. | Same Prettier-compatible formatter (`bun fmt`), reads `bunfig.toml`, `.prettierrc`, `.editorconfig`, `oxfmt` configs, supports import sorting ([`docs/format/index.mdx`](https://github.com/oven-sh/bun/blob/main/docs/format/index.mdx)). | **`oxfmt@0.84.0`** (Prettier-compatible Rust formatter from Oxc; [`oxfmt_v0.84.0`](https://github.com/oxc-project/oxc/releases/tag/oxfmt_v0.84.0)) or **`@biomejs/biome@2.6.12`** (JS/TS/CSS/JSON; narrower Markdown/YAML coverage). |
| **Linting + Custom ESLint Rules** | **Absent** (`bun lint --help` → `error: Script not found "lint"`). | **`bun lint`** ships 1,000+ built-in rules, `--type-aware` backed by `bun check`, `--max-warnings`, `--staged`, `--changed`, `--doctor`. Reads `eslint.config.js` / `.oxlintrc.json` / `bunfig.toml`. Natively accelerates `@typescript-eslint`, `react`, `react-hooks`, `import`, `n`, `prettier`, `json`, `markdown`, and **executes custom JS ESLint plugins with full `context`, `sourceCode`, scopes, and fixers** ([`docs/lint/index.mdx`](https://github.com/oven-sh/bun/blob/main/docs/lint/index.mdx), [`docs/lint/plugins.mdx`](https://github.com/oven-sh/bun/blob/main/docs/lint/plugins.mdx)). | **`oxlint@1.99.0`** + **`oxlint-tsgolint@7.1.2000`** supports custom ESLint JS rules via `jsPlugins` ([Oxc JS Plugins docs](https://oxc.rs/docs/guide/usage/linter/js-plugins)) and Go-native type-aware rules. **`@biomejs/biome@2.6.12`** uses GritQL syntax-only plugins (no JS AST/scope/allowlist plugin API; cannot port `no-raw-primitives.js` cleanly). |
| **Package Install & Workspaces** | `bun install`, `--frozen-lockfile`, `--linker=isolated\|hoisted`, `--filter`, `catalog:`, `--minimum-release-age`. Migrated `web/package-lock.json` in `17.21 ms` and `mobile/package-lock.json` in `10.93 ms`. | Same; `configVersion = 1` defaults new workspaces to `--linker=isolated` (pnpm-style `.bun/` store + per-workspace symlinks) while migrations from npm default to `configVersion = 0` (`hoisted`) unless configured in `bunfig.toml` ([`docs/pm/isolated-installs.mdx`](https://github.com/oven-sh/bun/blob/main/docs/pm/isolated-installs.mdx)). `overrides` are **root `package.json` only** ([`docs/pm/overrides.mdx`](https://github.com/oven-sh/bun/blob/main/docs/pm/overrides.mdx)). | **`npm@11.21.3`** (hoisted workspaces, `package-lock.json` v3 includes SPDX `license` fields) or **`pnpm@12.31.0`** (isolated store, `catalog:`, `nodeLinker: hoisted` option for RN/Metro, `pnpm-lock.yaml` lacks SPDX `license` fields). |
| **Security Audit** | `bun audit --prod` verified empirically on migrated lockfiles with **zero `node_modules`**: `web` (`211 packages`, `206 ms`) & `mobile` (`616 packages`, `139 ms`). | `bun audit --prod`, `--audit-level`, `--omit=dev`, `--ignore`, `--json`, `bun audit fix` ([`docs/pm/cli/audit.mdx`](https://github.com/oven-sh/bun/blob/main/docs/pm/cli/audit.mdx)). | `npm audit --omit=dev --package-lock-only` (already used in `scripts/check-vulns`); `pnpm audit --prod`. |
| **Unit Test Runner (`bun test`)** | Missing 8 `vi.*` helpers used **489 times** in `web/src/` (see §2.1). Runs `drive/tray` (`164 ms` vs `370 ms` Node) and `packages/design-tokens` (`110 ms`) cleanly. | Intercepts `import ... from "vitest"` natively; adds `vi.advanceTimersByTimeAsync`, `vi.runAllTimersAsync`, `vi.useFakeTimers({ toFake })`, `vi.waitFor`, `vi.stubGlobal`, `vi.unstubAllGlobals`, `vi.setSystemTime`, `vi.mocked`, `vi.resetModules`, `vi.hoisted`, `import.meta.env`, `--isolate`, `--parallel`, `--shard`, `--timings` ([`docs/test/dates-times.mdx`](https://github.com/oven-sh/bun/blob/main/docs/test/dates-times.mdx), [`docs/test/mocks.mdx`](https://github.com/oven-sh/bun/blob/main/docs/test/mocks.mdx)). Still has documented Vitest mocking differences and no native `jest-expo` support. | **Vitest `5.1.2`** (web) + **Jest `30.5.2` / `jest-expo`** (mobile) + **`node --test`** (mobile integration, design tokens, drive tray). |
| **Node.js Built-ins Critical to Outpost** | `node:sqlite` (`DatabaseSync`): **Works** (empirically verified). `node:module.registerHooks`: **`undefined`**. | `node:sqlite`: 🟢 Fully implemented. `node:module`: 🟡 **Missing `registerHooks`**. `node:test`: 🟡 **Missing test-level `signal` abort (`t.signal`)** and `--test` CLI runner ([`docs/runtime/nodejs-compat.mdx`](https://github.com/oven-sh/bun/blob/main/docs/runtime/nodejs-compat.mdx)). | Node `26.14.0`: Full native support for `node:sqlite`, `node:module.registerHooks`, and `node:test` (`t.signal`, `t.after`). |

---

## 2. Surface-by-Surface Compatibility Audit (All 9 `package.json` Surfaces)

All 9 `package.json` surfaces present on `origin/main` (`d1596058`):

| # | Surface | Deps / DevDeps | Lockfile | Bundler / Runtime | Test Runner & Count | Lint / Format Today |
| :-: | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | `web/package.json` | 43 / 12 | `web/package-lock.json` | Vite `8.4.0` (Rolldown) + React `19.3.1` | Vitest `5.1.2` (**247** unit) + Playwright `1.65.1` (**122** E2E) | None (only `tsc --noEmit` on TS `5.9.3`) |
| 2 | `mobile/package.json` | 73 / 11 + 5 `overrides` | `mobile/package-lock.json` | Expo `~58.1.4` / RN `0.88.2` / Metro + React `19.3.0` | Jest `30.5.2` (`jest-expo`, **234** unit) + `node --test` + `tsx` (**27** integration) | ESLint `9.39` + `eslint-config-expo` + 2 custom rules; `tsc --noEmit` on TS `~6.0.3` |
| 3 | `packages/api-client` | 0 (2 peers) | None (`file:` linked) | Source-only TS (`exports` → `./src/*.ts`) | Tested via `web/` & `mobile/` | Checked via `web`/`mobile` `tsconfig` |
| 4 | `packages/design-tokens` | 0 | None (script-only) | Zero-dep `.mjs` generator | `node --test` (**1** file, 6 tests) | None |
| 5 | `packages/mail-composer-core` | 0 (3 peers) | None (`file:` linked) | Source-only TS | Tested via `web/` & `mobile/` | Checked via `web`/`mobile` `tsconfig` |
| 6 | `packages/notes-editor-core` | 0 (13 peers) | None (`file:` linked) | Source-only TS + CSS | Tested via `web/` & `mobile/` | Checked via `web`/`mobile` `tsconfig` |
| 7 | `packages/swipe-math` *(new on `main`)* | 0 | None (`file:` linked) | Source-only TS | Tested via `web/` & `mobile/` | Checked via `web`/`mobile` `tsconfig` |
| 8 | `packages/tasks-quick-add` | 0 | None (`file:` linked) | Source-only TS | Tested via `web/` & `mobile/` | Checked via `web`/`mobile` `tsconfig` |
| 9 | `drive/tray/package.json` | **0 / 0** | None | Zero-dep vanilla ESM (`frontendDist: "../ui"` in Tauri v2) | `node --test` (**4** files, 21 tests) | None (Python static CSP/XSS check in `drive/ci/07-tray-ui.sh`) |

### 2.1 Web (`web/`)

#### Vite 8.4 + Rolldown & Custom Plugins (`web/vite.config.ts`)
- **Plugins:** `@vitejs/plugin-react` (`6.3.0`), `@tailwindcss/vite` (`4.3.5`), plus three in-tree Rollup/Rolldown plugins:
  - `pdfResources()` (`web/vite.config.ts:15-48`): uses `createRequire(import.meta.url).resolve('pdfjs-dist/package.json')`, injects `define: { __PDF_RESOURCE_BASE__ }`, serves assets in dev middleware, and emits `cmaps/`, `standard_fonts/`, `iccs/`, `wasm/` via `this.emitFile`. Uses only standard `node:fs`/`node:module`/`node:path`.
  - `bundleModules()` (`web/vite.config.ts:81-162`): build-only plugin reading `bundle` chunks, `this.getModuleIds()`, and `this.getModuleInfo()` to emit `.vite/bundle-modules.json` consumed by `web/scripts/check-bundle.mjs`. **Workspace trap:** `normalizeModuleId()` computes `relative(webRoot, clean)`. Under hoisted root workspaces, third-party modules resolve to `../node_modules/...`; `web/scripts/check-bundle.mjs:205-217` uses `lastIndexOf('node_modules/')` (which still matches), and `extractFirstPartyPackageName()` checks `../packages/` (lines 219-227). Under Bun's **isolated** linker, symlinks live under `web/node_modules/<pkg>` pointing to `../node_modules/.bun/.../node_modules/<pkg>`; because `lastIndexOf('node_modules/')` takes the final segment, package extraction stays intact, **but** `web/scripts/check-bundle.mjs` must be empirically validated against Rolldown's resolved realpaths in any workspace migration.
  - `appearanceBootstrap()` (`web/vite.config.ts:192-231`): uses `node:crypto` (`createHash`) and `transformIndexHtml`/`generateBundle`. Zero Node-only exotic APIs.
- **Running Vite 8 with Bun:** `bunx vite` / `bun run build` runs Vite on Node by default (safest with Rolldown + `@tailwindcss/vite` native N-API addons). `bun --bun vite` forces Bun's runtime, which works for standard plugins but adds N-API risk with zero meaningful speedup because Vite 8's hot path is already native Rust (Rolldown + Oxc + LightningCSS). **Keep Vite 8 itself; never attempt to replace Vite with `bun build`** (would require rewriting Tailwind v4, `manifest: true`, `build.license`, and all 3 custom plugins).

#### Vitest 5.1.2 vs. `bun test` (Exact `vi.*` Audit across 247 Test Files)
- **Surprising positive:** `web/package.json` has **zero `jsdom` or `happy-dom` dependency**! All 68 React component unit tests render via `react-dom/server` (`renderToStaticMarkup`), and zero test files import `.css`, `?raw`, or `?url` directly. A pure test (`web/src/components/ui/split-pane-math.test.ts`, importing `vitest`) ran empirically under local `bun 1.4.5` in **12 ms** (`12 pass, 0 fail`).
- **Exact `vi.*` inventory across `web/src/` (`origin/main`, 247 files):**

| `vi.*` API | Call Count in `web/src/` | Local `bun 1.4.5` (Empirical) | `bun 1.5.0` (Primary Docs) | Risk / Notes |
| :--- | :---: | :---: | :---: | :--- |
| `vi.fn` | 943 | Supported | Supported | Matches Vitest `mockReset()` semantics in 1.5 |
| `vi.advanceTimersByTimeAsync` | **404** | **Missing (`undefined`)** | Supported | Major blocker on `<1.5.0` |
| `vi.spyOn` | 127 | Supported | Supported | — |
| `vi.useFakeTimers` | **85** | Partial | Supported (`{ toFake }` supported) | Outpost uses `{ toFake: ['setTimeout', 'clearTimeout', 'performance'] }` in `storage-events.test.ts`, `reminder-scheduler.test.ts`, `events.test.ts`, `dispatcher.test.ts` |
| `vi.stubGlobal` | **37** | **Missing (`undefined`)** | Supported | — |
| `vi.mock` | **37** | Partial | Supported (hoisted) | See documented Vitest mocking differences (`docs/test/mocks.mdx`: in-place mutation, `node_modules` mocking, `doUnmock` caching, async factory settling) |
| `vi.waitFor` | **30** | **Missing (`undefined`)** | Supported | Real-time polling + fake-clock advancement |
| `vi.useRealTimers` | 21 | Supported | Supported | — |
| `vi.advanceTimersByTime` | 21 | Supported | Supported | — |
| `vi.restoreAllMocks` | 18 | Supported | Supported | — |
| `vi.unstubAllGlobals` | **15** | **Missing (`undefined`)** | Supported | — |
| `vi.setSystemTime` | **7** | **Missing (`undefined`)** | Supported | — |
| `vi.runAllTimersAsync` | **2** | **Missing (`undefined`)** | Supported | — |
| `vi.mocked` | **2** | **Missing (`undefined`)** | Supported | — |
| `vi.resetModules` | **1** | **Missing (`undefined`)** | Supported | `web/src/shell/state.test.ts:17` |
| `vi.hoisted` | **1** | **Missing (`undefined`)** | Supported | — |
| `vi.getTimerCount` | 1 | Supported | Supported | — |
| `vi.clearAllMocks` | 1 | Supported | Supported | — |

- **Additional `bun test` vs. Vitest caveat for `web/`:** `web/` has no `vitest.config.ts`—Vitest inherits `web/vite.config.ts` (`resolve.alias` for `emojibase-data/*`, `resolve.dedupe`, `define: { __PDF_RESOURCE_BASE__ }`). Under `bun test`, `vite.config.ts` is **not** loaded; `web/src/components/emoji/emoji.test.ts` (which dynamically imports `emojibase-data/en/compact.json` via `packages/notes-editor-core/src/emoji-data.ts`) and any module touching `__PDF_RESOURCE_BASE__` would depend on Bun's module resolution / `bunfig.toml` preload rather than Vite's config. Furthermore, Bun runs test files in a shared module registry unless `--isolate` or `--parallel` is passed (`docs/test/mocks.mdx`), so the 37 `vi.mock()` files must be run with `--isolate` / `--parallel` to avoid cross-file mock leakage.
- **Verdict for Web tests:** **Do not switch `web/` from Vitest to `bun test` in phase 1.** Vitest `5.1.2` already runs fast on Vite 8/Rolldown without jsdom overhead; revisit `bun test` for `web/` only as an optional benchmark once Bun `1.5.1+` has settled.

#### Playwright (`web/e2e/`, 122 Specs) + `node:sqlite`
- **20 E2E files** (`web/e2e/instance.ts` + 19 `*.e2e.ts` specs; 67 total references) import `{ DatabaseSync } from 'node:sqlite'`.
- **Empirical finding:** Bun `1.4.5` natively implements `node:sqlite` (`DatabaseSync`, `Session`, `StatementSync`, `backup`, `constants`), confirmed via in-memory SQLite query execution and `docs/runtime/nodejs-compat.mdx` (🟢 Fully implemented).
- **Playwright official Bun status:** Playwright officially supports `bunx --bun playwright test` and tests it in CI on Linux ([Playwright docs](https://playwright.dev)), **but** documents concrete limitations under Bun runtime: no watch mode / UI auto-rerun, `--only-changed` doesn't follow imports, `--tsconfig` ignored, no custom ESM loaders, incomplete async stack frames, and console trace discrepancies.
- **Verdict:** Running `playwright test` on **Node 26** (whether installed by `npm` or `bun install` and invoked via `bunx playwright test` without `--bun`) avoids all Playwright-on-Bun caveats with zero CI penalty (E2E wall time is dominated by Chromium + Go `outpost serve`, not the Playwright runner).

#### TypeScript 5.9.3 → 7.1.x Readiness on `web/`
- `web/tsconfig.json` already enables `"strict": true`, `"noUncheckedIndexedAccess": true`, `"verbatimModuleSyntax": true`, and `"moduleResolution": "Bundler"`.
- Moving to `typescript@7.1.2` or `bun check` (both enforce TypeScript 6/7 defaults per [`docs/runtime/check.mdx`](https://github.com/oven-sh/bun/blob/main/docs/runtime/check.mdx)) requires two small `web/tsconfig.json` updates:
  1. Explicitly list `"types": ["node"]` (and `"vite/client"` for CSS/asset side-effect imports), because TS 6/7 sets `"types": []` by default and checks side-effect imports (`TS2882` on `import './foo.css'`).
  2. Remove or simplify the 20 manual `./node_modules/...` path redirects if migrating to a workspace.

---

### 2.2 Mobile (`mobile/`)

#### Expo SDK 58 + Metro Bundler
- Expo SDK `~58.1.4` + React Native `0.88.2` officially supports **Bun, npm, pnpm, and Yarn**, including monorepo auto-detection and **isolated dependencies** (introduced in Expo SDK 54; [Expo Monorepos docs](https://docs.expo.dev/guides/monorepos/)).
- `mobile/metro.config.js` currently wires `watchFolders: [packagesRoot]`, `extraNodeModules` for all 6 `@outpost/*` packages, and a `blockList` regex blocking `../web/`. Under a workspace, Expo's `getDefaultConfig` auto-configures `watchFolders` and workspace root (`EXPO_USE_METRO_WORKSPACE_ROOT`), though keeping the explicit `web/` `blockList` remains good hygiene so Metro never crawls `web/`.
- **Critical version drift between `web/` and `mobile/`:** Out of 31 shared packages, 27 are identical and **4 differ**:
  - `react`: `19.3.1` (`web/`) vs. `19.3.0` (`mobile/`)
  - `react-dom`: `19.3.1` (`web/`) vs. `19.3.0` (`mobile/`)
  - `@types/react`: `19.3.3` (`web/`) vs. `~19.3.0` (`mobile/`)
  - `typescript`: `5.9.3` (`web/`) vs. `~6.0.3` (`mobile/`)
  - In a **hoisted** workspace, conflicting `react` versions risk React Native's strict renderer version check unless `react` is aligned (or `mobile/` keeps its own `react@19.3.0` via **isolated** installs). With Bun's `--linker=isolated` (default for new workspaces), each workspace sees only its own pinned `react` without leakage!
- **Critical `overrides` constraint:** `mobile/package.json:113-119` defines 5 security/compat `overrides` (`css-select`, `css-what`, `glob`, `minimatch`, `plist`). Bun (and npm/pnpm) **ignores workspace-level `overrides`** and reads `overrides` only from the root `package.json` ([`docs/pm/overrides.mdx`](https://github.com/oven-sh/bun/blob/main/docs/pm/overrides.mdx)). Moving to a unified workspace requires hoisting those overrides to the root `package.json`.

#### Jest (`jest-expo`) Unit Tests (234 Files + `jest.setup.ts`)
- `mobile/jest.config.js` uses `preset: 'jest-expo'` (`~58.0.17`), `jest` `~30.5.2`, a 461-line `mobile/jest.setup.ts` (mocking `expo-application`, `react-native-keyboard-controller/jest`, `react-native-worklets`, `react-native-reanimated`, `react-native-gesture-handler`), 14 `moduleNameMapper` entries, and a large `transformIgnorePatterns` regex.
- Mobile tests use 230 `jest.spyOn`, 56 `jest.mock`, 25 `jest.useFakeTimers`, 20 `jest.requireActual`, 4 `jest.doMock`, 3 `jest.mocked`, 1 `jest.isolateModules`, 1 `jest.advanceTimersByTimeAsync`.
- **Verdict:** **Keep Jest + `jest-expo` for mobile unit tests.** `bun test` cannot run React Native/Expo packages out of the box (Flow syntax in `react-native`, `.ios.tsx`/`.android.tsx`/`.native.tsx` resolution, Metro/Babel transforms, `jest-expo` native module shims). If adopting Bun with `--linker=isolated`, `mobile/jest.config.js`'s `transformIgnorePatterns` must be updated to handle Bun's `.bun/` symlink paths (matching `node_modules/(?!(\\.bun/[^/]+/node_modules/)?...)`).

#### Mobile Live-Server Integration Tests (`mobile/tests/integration/`, 27 Files) — **Hard Node 26 Requirement**
- Invoked via `node --import ./scripts/node-resolve-mobile.mjs --import tsx --test tests/integration/*.test.ts`.
- **Three concrete blockers under Bun runtime:**
  1. `mobile/scripts/node-resolve-mobile.mjs:19` calls `node:module.registerHooks(...)` to resolve bare specifiers imported from `../packages/*` against `mobile/node_modules`.
  2. `mobile/tests/integration/wave3-notes.test.ts:47` and `mobile/tests/integration/wave3-cross-app-smoke.test.ts:71` **directly call `node:module.registerHooks(...)`** at file top level to redirect `@/core` → `./stubs/core-runtime.ts` (preventing React Native imports in Node).
  3. All 27 integration test files use `node:test`'s `t.signal` (`startTestOutpostServer({ signal: t.signal })`, `waitForServerState(..., t.signal)`) and `t.after(...)`.
- Verified in `oven-sh/bun` [`docs/runtime/nodejs-compat.mdx`](https://github.com/oven-sh/bun/blob/main/docs/runtime/nodejs-compat.mdx) (lines 134, 190) and empirically on local `bun 1.4.5`: Bun lacks **both** `node:module.registerHooks` and `node:test` test-level `t.signal` abort.
- **Verdict:** Keep `mobile/tests/integration/` running on **Node 26** (or, if ever ported to `bun test` later, rewrite the 2 `@/core` stubs with `Bun.plugin`/`mock.module` and replace `t.signal` with explicit `AbortController` + `afterEach`—not worth the churn).

#### `mobile/eslint.config.js` & Custom Rules (`mobile/eslint-rules/`)
Outpost's mobile lint gate (`eslint --max-warnings 0 .`) enforces `eslint-config-expo/flat` plus two custom ADR/crash-prevention rules:
- `mobile/eslint-rules/no-remove-clipped-subviews.js` (143 LOC): AST inspection of `ImportDeclaration` (tracking aliases of `FlatList`/`SectionList`/`VirtualizedList`) and `JSXOpeningElement` (requiring `removeClippedSubviews={false}` after any JSX spread to prevent Android Fabric `ReactClippingViewManager` `IndexOutOfBoundsException`, `#1103`). Uses standard ESLint `create(context)` + `context.report`.
- `mobile/eslint-rules/no-raw-primitives.js` (629 LOC): Enforces ADR-0038 (bans direct `Modal`, `ActionSheetIOS`, `Alert.alert`, and RN deep-library imports outside file- and function-scoped allowlists) and ADR-0035 (bans raw desktop `surface`/`desktopSurface`/`useDesktopSurfaceSync` outside the Settings sync boundary). Uses `context.filename`, `context.cwd`, `node.parent` traversal (`isInsideNamedFunction`), `ImportDeclaration`, `ExportNamedDeclaration`, `ExportAllDeclaration`, `ImportExpression`, `VariableDeclarator`, `MemberExpression`, `JSXMemberExpression`, and `CallExpression`.

Compatibility of these two custom rules across candidate linters:

| Linter | Compatibility with `mobile/eslint-rules/*` | Compatibility with `eslint-config-expo` | Notes |
| :--- | :--- | :--- | :--- |
| **ESLint 9 (current)** | 🟢 Native (already tested & passing) | 🟢 Native | Slowest; currently mobile-only (not wired for `web/` or `packages/`). |
| **`bun lint` (Bun `>=1.5.0`)** | 🟢 **Full ESLint JS plugin API** (`context.filename`, `context.cwd`, `node.parent`, `sourceCode`, `eslint.config.js` loaded directly; [`docs/lint/plugins.mdx`](https://github.com/oven-sh/bun/blob/main/docs/lint/plugins.mdx)). | 🟢 Reads `mobile/eslint.config.js` directly; natively accelerates `@typescript-eslint`, `react`, `react-hooks`, `import` while running custom/Expo JS rules in JS. | Requires Bun `>=1.5.0` (absent in `1.4.5`). Note: plugins run across multiple threads (safe here—both custom rules are pure per-file inside `create(context)`, zero shared mutable module state). |
| **`oxlint` (`1.99.0`)** | 🟢 **ESLint JS plugin API via `jsPlugins`** ([Oxc JS Plugins docs](https://oxc.rs/docs/guide/usage/linter/js-plugins)); verify `context.cwd` & `node.parent` empirically on both custom rules. | 🟡 No flat `eslint-config-expo` loader; requires translating Expo's rule preset to `.oxlintrc.json` (or keeping `oxlint` for `web/`+`packages/` and running `eslint` or `oxlint`+`jsPlugins` on `mobile/`). | Works natively on Node/npm with zero Bun dependency; pairs with `oxlint-tsgolint@7.1.2000` for type-aware rules. |
| **`@biomejs/biome` (`2.6.12`)** | 🔴 **Incompatible as-is.** GritQL plugins are syntax-pattern queries without JS `context.filename`/function-scoped allowlist logic or import alias tracking. | 🔴 No `eslint-config-expo` support. | Would force keeping ESLint alongside Biome solely for `mobile/eslint-rules/*`, defeating unification. |

#### iOS/Android Prebuild & Release Scripts
- `mobile/scripts/release-ios.sh` (450 LOC) and `mobile/scripts/release-android.sh` invoke `node` (for inline JSON/base64 helpers and `compute-build-number.mjs` / `check-prebuilt-manifest.mjs`) and `npx expo prebuild ...`. Switching `npx` → `bunx` is trivial, **but** `node` is still required by Xcode/CocoaPods/Gradle/React Native build phases (`NODE_BINARY` in `ios/` Podfile & `android/app/build.gradle`) unless explicitly reconfigured.
- **`mobile/scripts/check-manifest.js:1316-1318`** (runs automatically on `pretest`!) **hardcodes**:
  ```js
  if (pkg.dependencies?.['@outpost/api-client'] !== 'file:../packages/api-client') {
    errors.push('mobile/package.json must link "@outpost/api-client" to "file:../packages/api-client"');
  }
  ```
  Any workspace migration changing `file:../packages/*` → `workspace:*` must update `check-manifest.js` (and `check-manifest.test.ts`). Its `resolvePackageLocation()` helper (line 1299) already tries `require.resolve(dep, { paths: [mobileRoot] })` first before falling back to `mobileRoot/node_modules`, so it handles both isolated and hoisted layouts as long as `dep` does not resolve inside `web/`.

---

### 2.3 Shared Packages (`packages/*`) & `file:../packages/*` vs. Workspaces

Today, all 5 runtime-shared packages (`api-client`, `mail-composer-core`, `notes-editor-core`, `swipe-math`, `tasks-quick-add`) are source-only TypeScript packages linked via `file:../packages/<name>` in both `web/package.json` and `mobile/package.json`, while `packages/design-tokens` is invoked via relative script paths (`../packages/design-tokens/scripts/generate.mjs`) and `tsconfig`/`metro`/`jest` aliases.

#### Measured Tax of Today's `file:../packages/*` Layout
Adding a single tiny zero-dep package (`@outpost/swipe-math` in PR `#1486`) required touching **11 non-source files** across the repo:
1. `packages/swipe-math/package.json`
2. `web/package.json` + `web/package-lock.json`
3. `web/tsconfig.json` (`paths` + `include`)
4. `web/vite.config.ts` (`optimizeDeps.exclude`)
5. `mobile/package.json` + `mobile/package-lock.json`
6. `mobile/tsconfig.json` (`paths` + `include`)
7. `mobile/metro.config.js` (`extraNodeModules`)
8. `mobile/jest.config.js` (`moduleNameMapper`)
9. `Dockerfile` (two explicit `COPY` lines for `package.json` and `src/`)
10. `scripts/pre-pr` + `scripts/pre-pr.test.sh`
11. `web/src/import-boundaries.test.ts`

In addition, the non-workspace layout forces:
- **20+ manual `./node_modules/...` `paths` hacks** in BOTH `web/tsconfig.json` and `mobile/tsconfig.json` (so TypeScript resolves peer deps imported inside `../packages/*`).
- **19 `resolve.dedupe` entries** + `emojibase-data` alias in `web/vite.config.ts`.
- **`mobile/scripts/node-resolve-mobile.mjs`** (a custom `node:module.registerHooks` shim solely because `../packages/*` has no ancestor `node_modules`).
- **Duplicated installs & caches in CI:** `web/package-lock.json` and `mobile/package-lock.json` resolve and cache 31 shared packages (including CodeMirror, Lezer, Tiptap, TanStack Query, React, YAML, Emojibase) separately across jobs.

#### What Unified Workspaces Fix vs. What They Complicate
- **Fixes:** Eliminates `file:../packages/*` symlink fragility, allows `workspace:*` + `catalog:` (in Bun or pnpm) to keep the 27+ shared versions in lockstep, simplifies `Dockerfile` (`COPY packages/ ./packages/`), eliminates `mobile/scripts/node-resolve-mobile.mjs` (under hoisted or properly declared workspace peers), and unifies root `lint`/`fmt`/`typecheck` commands.
- **Complicates (must be planned explicitly):**
  1. `web/` (`react@19.3.1`) vs. `mobile/` (`react@19.3.0`): needs `--linker=isolated` (Bun/pnpm) OR aligning `web/` and `mobile/` to the same React patch version (`19.3.1` if Expo SDK 58 allows, or `19.3.0`).
  2. `Dockerfile` `web-build` stage: with a single root lockfile, `Dockerfile` either copies `package.json` + `bun.lock` + `web/package.json` + `packages/*/package.json` + `mobile/package.json` (and runs `bun install --frozen-lockfile --filter outpost-web`) or pulls mobile metadata into Docker build context (causing Docker cache invalidation on mobile-only dep bumps unless `--filter` + selective COPY is verified!).
  3. `mobile/scripts/check-licenses.mjs` & `web/scripts/check-licenses.mjs`: both check `spec.startsWith('file:')` to exclude `@outpost/*` from third-party license checks—must also recognize `workspace:`.
  4. `mobile/scripts/check-manifest.js:1316`: hardcodes `file:../packages/api-client`.
  5. `mobile/package.json` `overrides`: must move to root `package.json`.
  6. `scripts/test-mobile-compat.sh`: checks out historical release tags (which have `web/package-lock.json` & `mobile/package-lock.json`, no root workspace).

### 2.4 Drive Tray (`drive/tray/`) & Linux Desktop Plugins (`drive/linux/`)
- `drive/tray/package.json` is a **10-line, zero-dependency manifest** (`"dependencies"` and `"devDependencies"` do not exist; no lockfile; no bundler). `drive/tray/src-tauri/tauri.conf.json` points `frontendDist` directly at `../ui` (plain ES modules + CSS).
- `drive/ci/07-tray-ui.sh` validates Tauri CSP/XSS via Python, runs `(cd "$tray_dir" && node --test tests/*.test.mjs)` (4 test files, 21 tests), and then runs Rust `cargo fmt`/`clippy`/`deny`/`test` + Xvfb WebKitGTK lifecycle test.
- `drive/ci/04-omarchy.sh` also runs `node drive/linux/omarchy-plugin/tests/test_model.mjs`.
- `drive/ci/Dockerfile` installs Debian distro `nodejs` and `npm` (not Bun).
- **Empirical check:** `cd drive/tray && bun test tests/*.test.mjs` passed all **21/21 tests in 164 ms** (vs. `370 ms` under `node --test`).
- **Recommendation for `drive/tray/`:** Keep `drive/tray/` **out of any JS workspace `node_modules` tree** (it intentionally has zero JS dependencies, preserving its self-contained Rust/Tauri packaging in `drive/packaging/aur/PKGBUILD` and `drive/ci/Dockerfile`), while **including `drive/tray/ui/` and `drive/tray/tests/` in root formatting/linting** (`bun fmt`/`oxfmt` and `bun lint`/`oxlint`).

---

## 3. Complete Repository Inventory of `npm` / `npx` / `node` / `package-lock.json` Couplings

### 3.1 Lockfile-Schema Couplings (Highest Risk)

| File | Coupling | Impact of Switching `package-lock.json` → `bun.lock` (or `pnpm-lock.yaml`) |
| :--- | :--- | :--- |
| `mobile/scripts/check-licenses.mjs` (`:310-360`) + `check-licenses.test.ts` | Parses `mobile/package-lock.json` v2/v3 `packages` map (`entry.license`, `entry.dev`, `entry.devOptional`) **without requiring `mobile/node_modules`**. | **High (Rewrite required).** Empirically verified: `bun.lock` contains **0** `license` fields (and `pnpm-lock.yaml` likewise omits them). Must rewrite to walk prod dependency graph from `bun.lock` + installed `node_modules/**/package.json`, making `mobile/node_modules` a prerequisite for `check:licenses`. Also update `collectFirstPartyPackages()` (`:166`) for `workspace:` if using workspaces. |
| `web/scripts/export-licenses.mjs` (`:30-46`) + `cmd/outpost-notices/collect.go:290` | Parses `web/package-lock.json` `packages` keys solely to locate nested `node_modules/<name>` dirs to read `NOTICE` files (`make generate-notices` / `make check-notices`). | **Medium (~30 LOC rewrite).** Replace lockfile scan with `node_modules` traversal (or `bun.lock` + `require.resolve` / `.bun/` store scan) and ensure `web/scripts/check-licenses.mjs:24` accepts `workspace:`. |
| `cmd/outpost-dev/supervisor.go` (`:306, 332, 394-399`), `watch.go` (`:38-44`), `dev_test.go` | Runs `npm ci --no-audit --no-fund`; watches `web/package-lock.json` and `packages/*/package-lock.json`; checks freshness via `web/node_modules/.package-lock.json` mtime; spawns `node node_modules/vite/bin/vite.js`. | **Medium.** Must watch `bun.lock` (root or `web/`), replace `.package-lock.json` sentinel check (Bun has no `.package-lock.json`; use `node_modules/.bun` or a sentinel file / `bun install --frozen-lockfile`), and resolve `vite` bin path cleanly if hoisted. |
| `scripts/test-mobile-compat.sh` (`:278-311, 363`) + `scripts/test-mobile-compat.test.sh` | Checks out **historical server/mobile tags (up to 12 months old)** and runs `npm --prefix ... ci` / `run build` / `run test:integration`. | **Medium (Must stay dual-compatible!).** Older tags will still have `package-lock.json` for 12 months post-migration; script must detect `bun.lock` vs. `package-lock.json` dynamically. |

### 3.2 CLI, Workflow, Build, and Test-Harness Couplings

| Category | Exact Files | Coupling Details | Effort to Migrate to Bun |
| :--- | :--- | :--- | :--- |
| **Container build** | `Dockerfile` (`:1, 7-8, 16`) | `FROM node:26-trixie-slim`, `COPY web/package.json web/package-lock.json`, `RUN npm ci`, `RUN npm run build`. | Low (`oven/bun:1.5-slim` or install Bun alongside Node; careful layer caching if unified root lockfile). |
| **Root build entrypoints** | `Makefile` (19 lines: `:14, 19-20, 43, 47, 80, 84, 93-94, 99, 103, 146-147, 267-268, 345, 359, 375-380, 444`) | `npm --prefix web ...`, `npm --prefix mobile ...`, `npm --prefix web exec -- playwright install`. | Low (mechanical swap to `bun --cwd web` / `bun --filter`). |
| **GitHub Actions workflows (5 files)** | `.github/workflows/ci.yml` (4 jobs), `release.yml` (2 jobs), `mobile-release.yml` (7 jobs), `mobile-e2e.yml` (2 jobs), `nightly-perf.yml` (2 jobs), `nightly-flake.yml` (2 jobs) | **19 `actions/setup-node@v6` + `cache: npm`** blocks pointing at `web/package-lock.json` or `mobile/package-lock.json`; Playwright cache key uses `hashFiles('web/package-lock.json')`; `mobile-native-tests` / `mobile-e2e` diff filters watch `mobile/package-lock.json`. | Medium (19 job stanzas across 6 workflow files; note Node 26 still needed in `mobile-checks`, `e2e`, `mobile-release`, `nightly-flake` if keeping Node runners). |
| **Security & release scripts** | `scripts/check-vulns` (`:40-63`), `scripts/build-release` (`:142-145`), `scripts/pre-mobile-release` (`:88, 133, 160, 167-173, 192`), `scripts/run-mobile-e2e.sh` (`:308-315, 550-559, 693-700`), `scripts/docs-screenshots` (`:105, 116`), `scripts/run-web-perf` (`:186, 204`) | `npm --prefix ... ci / run build / audit --omit=dev --package-lock-only`, `npx expo prebuild`. | Low–Medium (`check-vulns` swaps cleanly to `bun audit --prod`, verified empirically). |
| **PR & flake tooling** | `scripts/pre-pr` (`:45, 369, 593, 606, 620-622, 698-699, 748-795`), `scripts/check-new-tests` (`:326-336`), `scripts/report-flakes` (`:719`) | Hardcodes `npm --prefix web/mobile ...` and `package-lock.json` change detection. | Low–Medium. |
| **Shell test stand-in harnesses (5 suites)** | `scripts/check-vulns.test.sh`, `scripts/build-release.test.sh`, `scripts/check-new-tests.test.sh`, `scripts/pre-pr.test.sh`, `scripts/test-mobile-compat.test.sh` | Each creates fake `$bin/npm` stand-in executables and asserts exact logged `npm` argument strings and `package-lock.json` fixtures. | Medium (mechanical but ~150–250 lines of assertions across 5 test scripts). |
| **Mobile release & manifest scripts** | `mobile/scripts/release-ios.sh` (`:96, 219`), `mobile/scripts/release-android.sh` (`:111, 203`), `mobile/scripts/check-manifest.js` (`:1316`), `mobile/package.json` (`:16` `pretest: npm run check:manifest`) | `npx expo prebuild`, `node` helpers, `file:../packages/api-client` assertion. | Low. |
| **Docs & Drive QA** | `docs/development.md:51`, `drive/tests/desktop-qa/RUNBOOK.md:71`, `drive/tests/desktop-qa/seed_qa_workspace.py:1340`, `web/scripts/check-bundle.mjs:457,463`, `cmd/outpost-notices/collect.go:48`, `drive/ci/Dockerfile:44` | Help messages, error hints, and Debian container `npm` package. | Low. |

**Total coupling footprint:** ~**35 files** across the repository reference `npm`/`npx`/`package-lock.json` (plus `web/scripts/check-licenses.mjs`, `web/scripts/export-licenses.mjs`, and `mobile/scripts/check-licenses.mjs` for license compliance).

---

## 4. Formatting Baseline (Empirical Dry-Run)

Running `bun fmt --check` (read-only, <1 s total) on `origin/main` confirms **no JS/TS/CSS formatter is currently enforced anywhere in the repo**:

| Directory | Files Needing Formatting (Default Prettier) | Files Needing Formatting (`--single-quote`) |
| :--- | :---: | :---: |
| `web/src/` | 981 | 955 |
| `mobile/src/` | 661 | 619 |
| `packages/` | 70 | 61 |
| `drive/tray/ui/` | 8 | 10 |

This directly validates map `#1487`'s standing preference for a **dedicated, behavior-zero formatting PR** paired with `.git-blame-ignore-revs` once the formatter (`oxfmt` vs. `bun fmt`) is chosen, rather than gradual mixed-style formatting. (Both `bun fmt` and `oxfmt` are Prettier-compatible and achieve sub-second repo-wide checks.)

---

## 5. Architecture Options Comparison & Effort Estimates

### Option A: Stay on Node 26 + `npm`, Adopt Native Best-of-Breed Tools *(Lowest Risk, Fastest Payoff)*
- **Stack:** Node `26` + `npm` (keep `web/package-lock.json` & `mobile/package-lock.json`, OR optionally adopt `npm workspaces`), upgrade `typescript` to **`7.1.2`** (Go-native `tsc`), add **`oxlint@1.99.0` + `oxlint-tsgolint@7.1.2000`** (linting across `web/`, `mobile/`, `packages/`, `drive/tray/` with `jsPlugins` for `mobile/eslint-rules/*`) + **`oxfmt@0.84.0`** (formatting across TS/JS/CSS/JSON/MD).
- **Pros:**
  - **Zero lockfile churn** (~0 of the 35 `npm`/`package-lock.json` files need touching; `mobile/scripts/check-licenses.mjs` keeps working without `node_modules`; `scripts/test-mobile-compat.sh` needs zero dual-lockfile logic; zero `.test.sh` stand-in churn).
  - Delivers the **same 8–12× Go-native typechecking speedup** as `bun check` via official `typescript@7.1.2` with 100% editor parity.
  - Delivers **sub-second linting & formatting** across all 9 surfaces via `oxlint` + `oxfmt`, free/MIT OSS, without adopting an 8-day-old `.0` runtime release.
  - Zero dual-runtime tax in CI (Node 26 is already required by `mobile/tests/integration/`, Playwright, and `jest-expo`).
- **Cons:**
  - `npm ci` remains slower than `bun install` (though CI `actions/setup-node` caching + reusing built artifacts across E2E shards addresses most CI wall time independently).
  - Unless paired with `npm workspaces`, keeps the `file:../packages/*` boilerplate (and `npm workspaces` lacks `isolated` installs, so `react@19.3.1` vs `19.3.0` would have to be aligned first).
- **Estimated effort:** **Small (1–2 days)** for TS 7.1 + `oxlint` + `oxfmt` (excluding the separate behavior-zero formatting PR); **+2 days** if also adopting `npm workspaces`.

### Option B: Partial / Hybrid Bun (`>=1.5.x`) + Node 26 Runners *(Highest Toolchain Consolidation)*
- **Stack:** **Bun `>=1.5.x`** as the unified package manager (`bun install --frozen-lockfile`, isolated workspaces across `web/`, `mobile/`, `packages/*`, `catalog:` for shared deps), vulnerability auditor (`bun audit --prod`), formatter (`bun fmt`), linter (`bun lint` reading `mobile/eslint.config.js` + root `bunfig.toml` for `web/`/`packages/`/`drive/tray/`), and typechecker (`bun check` + `typescript@7.1.x` devDep for editor parity). Keep **Node 26** as the execution runtime for **Vite 8**, **Vitest 5**, **Playwright**, **Jest (`jest-expo`)**, **`mobile/tests/integration/`**, and **`drive/tray/`** tests.
- **Pros:**
  - Single binary replaces `npm`, `prettier`/`oxfmt`, `eslint`/`oxlint`, and CLI `tsc` (one config file `bunfig.toml` + existing `mobile/eslint.config.js` works unchanged under `bun lint`!).
  - **Dramatically faster installs** (cold & warm `bun install` vs `npm ci`, plus `--linker=isolated` cleanly isolates `web/`'s `react@19.3.1` from `mobile/`'s `react@19.3.0` while eliminating `file:../packages/*` pain).
  - `bun audit --prod` verified at ~140–206 ms lockfile-only.
  - Avoids every runtime incompatibility (`jest-expo`, `node:module.registerHooks`, `node:test` `t.signal`, Playwright-on-Bun quirks, Vite 8 N-API risk).
- **Cons:**
  - **Dual runtime in CI & dev:** Developers and CI jobs (`mobile-checks`, `e2e`, `mobile-release`, `nightly-flake`) need **both** Bun `1.5.x` and Node `26` installed.
  - **~35 files to migrate** across `Makefile`, 6 workflows, `Dockerfile`, `cmd/outpost-dev/`, scripts, and 5 `.test.sh` stand-in harnesses.
  - **Must rewrite `mobile/scripts/check-licenses.mjs`** (requires installed `node_modules` instead of lockfile-only) and **`web/scripts/export-licenses.mjs`**, plus keep `scripts/test-mobile-compat.sh` dual-compatible with older `package-lock.json` tags.
  - **`bun 1.5.0` maturity risk:** Released 2026-12-18 (8 days ago); `bun lint` is brand-new in `1.5.0` and local machines (`1.4.5`) must upgrade. Wait for `1.5.1+` or pin exact version and validate `bun lint` against `mobile/eslint.config.js` empirically before committing.
- **Estimated effort:** **Medium–Large (4–6 days)** across 2–3 clean PRs (1: license/compat scripts + Bun install/workspaces + CI/scripts; 2: `bun check` + TS 7.1 + `bun lint`; 3: dedicated `bun fmt` PR).

### Option C: Full Bun Migration (Option B + `bun test` for Web + `bun --bun` Runtime) *(Not Recommended Today)*
- **Stack:** Option B + migrate `web/`'s 247 Vitest files to `bun test` (requires Bun `>=1.5.0` + `--isolate`/`--parallel`), run `drive/tray` & `packages/design-tokens` tests on `bun test`, optionally run Vite/Playwright under `bun --bun`.
- **Why not recommended:**
  - **Still cannot remove Node 26** because `mobile/` Jest (`jest-expo`) and `mobile/tests/integration/` (`node:module.registerHooks` + `t.signal`) require Node 26 regardless!
  - Adds subtle migration surface across 37 `vi.mock()` files, `emojibase-data` alias resolution, and Playwright-on-Bun limitations for marginal wall-time savings (Vitest without jsdom is already fast relative to Go tests and Playwright E2E).
- **Estimated effort:** **Large (7–10 days)** with higher regression risk and zero reduction in required runtimes.

### Option D: `pnpm@12.31.0` Workspaces + Native Tools on Node 26 *(Middle Ground, Worse Trade-Off Ratio Here)*
- **Stack:** Node 26 + `pnpm@12.31.0` workspaces (`catalog:`, isolated installs) + `typescript@7.1.2` + `oxlint`/`oxfmt`.
- **Why worse than A or B for Outpost:** `pnpm-lock.yaml` **also** lacks SPDX `license` fields and requires migrating the **exact same ~35 `npm`/`package-lock.json` files**, `mobile/scripts/check-licenses.mjs`, `web/scripts/export-licenses.mjs`, `cmd/outpost-dev`, and `scripts/test-mobile-compat.sh` as Option B—yet adds Corepack/pnpm management without delivering Bun's unified `fmt`/`lint`/`check` binary. If Outpost pays the lockfile-migration tax, **Option B (Bun)** delivers more value per file changed; if Outpost avoids the lockfile-migration tax, **Option A (Node/npm + TS 7.1 + Oxlint/Oxfmt)** wins decisively.

### Side-by-Side Decision Table

| Criterion | Option A (Node/npm + TS 7.1 + Oxlint/Oxfmt) | Option B (Hybrid Bun 1.5.x + Node 26) | Option C (Full Bun) | Option D (pnpm 12 + Native Tools) |
| :--- | :---: | :---: | :---: | :---: |
| **Typecheck speed (Go-native TS 7.1)** | 🟢 8–12× (`tsc` 7.1) | 🟢 8–12× (`bun check`) | 🟢 8–12× (`bun check`) | 🟢 8–12× (`tsc` 7.1) |
| **Repo-wide lint + custom mobile rules** | 🟢 `oxlint` + `jsPlugins` | 🟢 `bun lint` (`eslint.config.js`) | 🟢 `bun lint` | 🟢 `oxlint` + `jsPlugins` |
| **Repo-wide formatting (Prettier-compat)** | 🟢 `oxfmt` | 🟢 `bun fmt` | 🟢 `bun fmt` | 🟢 `oxfmt` |
| **Install speed** | 🟡 `npm ci` (cached) | 🟢 Fastest (`bun install`) | 🟢 Fastest | 🟢 Fast (`pnpm`) |
| **Solves `file:../packages/*` pain** | 🟡 Only if adding `npm workspaces` | 🟢 Isolated workspaces + `catalog:` | 🟢 Isolated workspaces | 🟢 Isolated workspaces + `catalog:` |
| **Runtimes required in CI & dev** | 🟢 **Node 26 only** | 🟡 **Bun 1.5.x + Node 26** | 🟡 **Still Bun + Node 26** | 🟡 **Node 26 + pnpm** |
| **Preserves lockfile-only `mobile` license check** | 🟢 Yes | 🔴 No (needs `node_modules`) | 🔴 No | 🔴 No |
| **Script / CI / harness migration churn** | 🟢 ~0–5 files | 🟡 ~35 files | 🔴 ~45+ files + 247 tests | 🟡 ~35 files |
| **Upstream maturity (Dec 2026)** | 🟢 Mature | 🟡 `1.5.0` is 8 days old | 🔴 High `.0` risk | 🟢 Mature |

---

## 6. ADR Impact Assessment

- **[`ADR-0003` (Core Tech Stack & Packaging)](../adr/0003-core-tech-stack-and-packaging.md):** **No conflict.** ADR-0003 specifies a static React + TypeScript + Vite SPA embedded into the pure-Go binary via `embed.FS` with **zero JS runtime in production**, plus `openapi-typescript` client generation. Neither Option A nor Option B changes the production architecture, runtime, bundler (Vite), or API codegen contract. No ADR-0003 amendment is required.
- **[`ADR-0035` (Mobile Apps Use React Native with Expo)](../adr/0035-mobile-apps-use-react-native-with-expo.md):** **No conflict.** ADR-0035 settles React Native + Expo, local Xcode/Gradle releases, shared `packages/*` cores, and mobile's primitive/surface guardrail (cross-referencing ADR-0038). Under Option B, `bun lint` reads `mobile/eslint.config.js` and runs both custom ESLint rules unchanged (zero ADR update needed). Under Option A, if `mobile/` switches from `eslint` CLI to `oxlint` + `jsPlugins`, a one-line clarifying note in ADR-0035/ADR-0038 (replacing "ESLint guardrail" with "lint guardrail" or noting Oxlint runs the ESLint rules) is optional documentation hygiene—not a reopened architectural decision.

---

## 7. Recommended Framing for Follow-Up Grilling

Rather than an all-or-nothing "Bun vs. Node" bet, the evidence points to **two cleanly decoupled decisions**:

1. **Immediate Fast Win (independent of package manager):** Upgrade `typescript` to **`7.1.2`** across `web/` and `mobile/` (fixing TS 6/7 `types` + CSS ambient declarations in `web/tsconfig.json`) to capture 8–12× native Go typechecking immediately with full IDE parity.
2. **Choose between Option A (Node/npm + `oxlint`/`oxfmt`, single runtime, zero lockfile/license-script churn) vs. Option B (Hybrid Bun `>=1.5.1` workspaces + `bun lint`/`bun fmt`/`bun check`, keeping Node 26 for Vite/Vitest/Playwright/Jest/mobile-integration)** based on whether the maintainer values:
   - **Zero dual-runtime / zero lockfile-migration churn** (→ **Option A**, optionally adding `npm workspaces` after aligning `react` `19.3.0`/`19.3.1`), OR
   - **Faster installs + isolated workspaces (`catalog:`) + one binary (`bun`) for `install`/`audit`/`fmt`/`lint`/`check`** and is willing to pay the one-time ~35-file migration + `check-licenses.mjs` rewrite once Bun `1.5.1+` lands and `bun lint` is empirically verified on `mobile/eslint.config.js` (→ **Option B**).

---

## Primary Sources Cited

- **Bun Releases & Docs (`oven-sh/bun`):**
  - [`bun-v1.5.0` Release](https://github.com/oven-sh/bun/releases/tag/bun-v1.5.0) (2026-12-18) & [`bun-v1.4.5` Release](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.5) (2026-11-19)
  - [`docs/lint/index.mdx`](https://github.com/oven-sh/bun/blob/main/docs/lint/index.mdx) & [`docs/lint/plugins.mdx`](https://github.com/oven-sh/bun/blob/main/docs/lint/plugins.mdx)
  - [`docs/runtime/check.mdx`](https://github.com/oven-sh/bun/blob/main/docs/runtime/check.mdx)
  - [`docs/format/index.mdx`](https://github.com/oven-sh/bun/blob/main/docs/format/index.mdx)
  - [`docs/test/dates-times.mdx`](https://github.com/oven-sh/bun/blob/main/docs/test/dates-times.mdx), [`docs/test/mocks.mdx`](https://github.com/oven-sh/bun/blob/main/docs/test/mocks.mdx), [`docs/test/writing-tests.mdx`](https://github.com/oven-sh/bun/blob/main/docs/test/writing-tests.mdx), [`docs/test/runtime-behavior.mdx`](https://github.com/oven-sh/bun/blob/main/docs/test/runtime-behavior.mdx)
  - [`docs/pm/workspaces.mdx`](https://github.com/oven-sh/bun/blob/main/docs/pm/workspaces.mdx), [`docs/pm/isolated-installs.mdx`](https://github.com/oven-sh/bun/blob/main/docs/pm/isolated-installs.mdx), [`docs/pm/overrides.mdx`](https://github.com/oven-sh/bun/blob/main/docs/pm/overrides.mdx), [`docs/pm/lockfile.mdx`](https://github.com/oven-sh/bun/blob/main/docs/pm/lockfile.mdx), [`docs/pm/cli/audit.mdx`](https://github.com/oven-sh/bun/blob/main/docs/pm/cli/audit.mdx)
  - [`docs/runtime/nodejs-compat.mdx`](https://github.com/oven-sh/bun/blob/main/docs/runtime/nodejs-compat.mdx)
- **TypeScript, Oxc, Biome, Expo, Playwright:**
  - [`microsoft/typescript-go` Releases (`typescript/v7.0.2`)](https://github.com/microsoft/typescript-go/releases/tag/typescript/v7.0.2) & npm `typescript@7.1.2` dist-tags
  - [`oxc-project/oxc` Releases (`oxlint_v1.99.0`, `oxfmt_v0.84.0`)](https://github.com/oxc-project/oxc/releases) & [Oxc JS Plugins docs](https://oxc.rs/docs/guide/usage/linter/js-plugins)
  - [`biomejs/biome` Releases (`@biomejs/biome@2.6.12`)](https://github.com/biomejs/biome/releases) & [Biome GritQL Plugins docs](https://biomejs.dev/linter/plugins/)
  - [Expo Monorepos & Package Managers docs](https://docs.expo.dev/guides/monorepos/)
  - [Playwright official docs (Bun runner support)](https://playwright.dev)
- **Outpost Repository (`origin/main` @ `d1596058`):**
  - `web/package.json`, `web/vite.config.ts`, `web/tsconfig.json`, `web/playwright.config.ts`, `web/scripts/check-bundle.mjs`, `web/scripts/check-licenses.mjs`, `web/scripts/export-licenses.mjs`
  - `mobile/package.json`, `mobile/tsconfig.json`, `mobile/metro.config.js`, `mobile/jest.config.js`, `mobile/jest.setup.ts`, `mobile/eslint.config.js`, `mobile/eslint-rules/no-remove-clipped-subviews.js`, `mobile/eslint-rules/no-raw-primitives.js`, `mobile/scripts/check-licenses.mjs`, `mobile/scripts/check-manifest.js`, `mobile/scripts/node-resolve-mobile.mjs`, `mobile/scripts/release-ios.sh`, `mobile/scripts/release-android.sh`, `mobile/tests/integration/wave3-notes.test.ts`, `mobile/tests/integration/wave3-cross-app-smoke.test.ts`
  - `packages/*/package.json` (`api-client`, `design-tokens`, `mail-composer-core`, `notes-editor-core`, `swipe-math`, `tasks-quick-add`)
  - `drive/tray/package.json`, `drive/tray/src-tauri/tauri.conf.json`, `drive/ci/07-tray-ui.sh`, `drive/ci/04-omarchy.sh`, `drive/ci/Dockerfile`
  - `Dockerfile`, `Makefile`, `cmd/outpost-dev/supervisor.go`, `cmd/outpost-dev/watch.go`, `cmd/outpost-notices/collect.go`, `scripts/check-vulns`, `scripts/build-release`, `scripts/pre-pr`, `scripts/check-new-tests`, `scripts/report-flakes`, `scripts/test-mobile-compat.sh`, `.github/workflows/*.yml`
  - `docs/adr/0003-core-tech-stack-and-packaging.md`, `docs/adr/0035-mobile-apps-use-react-native-with-expo.md`
