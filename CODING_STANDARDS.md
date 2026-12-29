# Outpost Coding Standards

Review-time judgment standards loaded during `/code-review` and critic reviews. Mechanical checks enforced by CI (`scripts/check-repo-contracts`, `make ci-contract-scripts`, TypeScript, ESLint, `go vet`, `shellcheck`, `actionlint`) are omitted here.

## Testing & Verification

- **Prove real behavior.** Test observable behavior, edge cases, and failure modes that break when the feature breaks. Skip trivial wrappers and mocked-out tests; keep pure logic in fast unit tests instead of repeating it in `internal/app` or Playwright.
- **No wall-clock waits in tests.** Wait on observable events, rows, responses, channels, or SSE messages—avoid `time.Sleep`, `time.After`, `time.NewTimer`, and `time.Tick` fixed-delay waits (and in Go tests, start any `context.WithTimeout` deadline *after* opening the DB or fixture so slow `-race` migrations cannot expire it). In Go HTTP/network timeout tests, warm the keep-alive socket or synchronize `handlerEntered` before arming short timeouts, and bound post-call channel waits with a short `context.WithTimeout` started *after* the call returns instead of blocking on `<-t.Context().Done()`.
- **Fast Go fixtures.** Use `dbtest.Open` / `dbtest.SeedMigratedDB` (automatic in `testutil.NewTestInstance`) instead of per-test `db.Migrate()`. Default to `t.Parallel()` and single-user fixtures (`newSingleUserFixture` / `apiclient.NewSingleUserFixture`) unless testing multi-user or admin boundaries. Add SQL backfill, FTS, or table-rebuild migration checks as stages in `internal/db/migrations_backfill_test.go` (pure DDL needs no upgrade test). Reference migrations by name (`testutil.MigrationsBefore`), never by number.
- **E2E settled-state assertions.** Do not assert post-mutation DOM state immediately after `await response` on a `PATCH` or `POST`: Playwright resolves the network promise before the app parses JSON, writes TanStack Query cache, commits React state, and runs effects. Wait on an observable post-`onSuccess` UI indicator (such as a `Saved` status mark) or a `MutationObserver` audit.
- **Pre-rollout test fixtures.** Never test "missing file" error paths by assuming a future production file (such as `mobile/certs/certificate.pem`) stays absent in the repo. Pass an explicit nonexistent path or a temporary directory fixture so the test remains valid after rollout.
- **Cheap, parallel Chromium E2E.** Put scenarios in per-feature `web/e2e/<feature>.e2e.ts` (shared helpers in `web/e2e/instance.ts`) with `fullyParallel: true` and `test.use({ preSeedAdmin: true })` when only an admin login is needed. Keep Surface-style matrix checks in `web/e2e/settings.e2e.ts` and import boundaries in `web/src/import-boundaries.test.ts`.

## Error Handling & Privacy

- **Error-summary matching (`internal/logging/errsummary.go` & CLI/script stderr matchers).** Match structured HTTP/protocol status codes or specific error phrases with explicit boundaries (`HTTP 404`, `"Not Found"`)—never bare numeric substrings (e.g., `"401"` falsely matches loopback TCP ports like `127.0.0.1:40123`; bare `"404"` matches cache IDs like `14042` or ports) or broad stdlib phrases (e.g., `"authentication failed"` falsely matches `cipher: message authentication failed`). Every new Go matcher needs negative regression cases for overlapping stdlib and network error strings.
- **Workspace isolation & Admin privacy registration.**
  - Every new ID-taking endpoint registers its isolation case via `registerIsolationCases` in `internal/app/isolation_<feature>_test.go` `init()` (`TestOpenAPIWorkspaceIDIsolation`).
  - Every new Admin feature registers via `registerAdminContentCheck` in `internal/app/<feature>_test.go` `init()` (`TestAdminContentPrivacy`); non-OpenAPI Admin routes also register via `registerAdminAccessRoutes`.

## Frontend & Cross-Platform UI

- **Feature CSS.** Colocate beside the module (`web/src/<feature>/<feature>.css`), imported there inside `@layer components.<feature>`. Keep design tokens, base/shell styles, and layer order in `web/src/styles.css`.
- **Surface styles (Web vs. Mobile).** Every **web** tablet/desktop UI change (Apps, Settings, Admin, dialogs/menus/popovers) must be distinct and verified in all three Surface styles (`data-surface="inset"` Inset & Cards, `"hybrid"` Inset & Flat, `"flat"` Flat Architectural) in both Light and Dark modes—never flatten `.work-surface`. **Native mobile tablets** lock exclusively to Flat Architectural (`docs/adr/0035-mobile-apps-use-react-native-with-expo.md`): consume `effectiveSurface` (`'phone' | 'flat'`) and keep raw desktop `surface` restricted to Settings sync.
- **Phone look (`Spec #1002`).** Windows `<768px` wide or touch `<500px` tall use the single edge-to-edge phone look (hairline dividers, tight padding, no inset margins/sheet shadows, no per-Surface rules).
- **Cross-platform primitives (`ADR-0038`) & browsers (`ADR-0008`).** Follow `docs/adr/0038-cross-platform-ui-primitives-action-parity-and-toast-undo-contract.md` (Two-Editor Rule, Single Shared Primitive Rule, `single`-vs-`batch` parity, 5s/8s Global Toast & Trash/Undo). Target modern Chromium (`ADR-0008`); prefer Baseline/Chromium-native platform features over heavy polyfills.
- **Pre-upgrade IndexedDB snapshots.** When adding an optional boolean to an API resource persisted in `UserCacheStore` (IndexedDB), emit explicit `true`/`false` on the wire (`*bool` with `omitempty`) and default client guards for `undefined` to the safe pre-upgrade behavior (e.g., `!== false`) so cached records keep working across upgrades.
- **Pre-`DELETE` detachment & symmetric rollback.** Cancel/remove scoped queries and detach active selection in `onMutate` before sending `DELETE` (not `onSuccess`) so concurrent SSE invalidations cannot refetch deleted IDs into `404`. Pair every `onMutate` suppression (warmup trash marks, optimistic removal, cleared selection) with symmetric rollback in `onError` and release on Undo/restore.

## Specs & Cross-Repo Rollouts

- **Cross-repo honesty.** When a spec spans another repository (such as private `tumbleweedlabs/outpost-ops`) or live VPS/store infrastructure, either track explicit external rollout items alongside the spec or clearly label docs as pending operator rollout until merged and verified live. Never describe unshipped private-repo workflows as already live.
- **ADR upkeep.** Rewrite changed ADRs in place (keep a short "Tried and dropped" section for lessons that still matter); delete obsolete ADRs and fix every link.
