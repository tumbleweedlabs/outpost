import { defineConfig } from '@playwright/test';

// Dedicated Playwright configuration for the nightly Reference Workspace
// performance matrix (`scripts/run-web-perf` / `.github/workflows/nightly-perf.yml`).
// Kept strictly outside `playwright.config.ts`'s `testMatch: '**/*.e2e.ts'` so
// per-PR CI, `npm --prefix web run test:e2e`, and `scripts/check-new-tests`
// never run wall-clock timing benchmarks.
export default defineConfig({
  testDir: './e2e/perf',
  testMatch: 'matrix.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  // Full Reference Workspace seeding (10,000 emails, 5,000 files, 1,000 notes,
  // 1,000 events, 1,000 contacts, 550 tasks) plus idle and 6x CPU / Fast 3G
  // throttled benchmark passes need generous headroom on shared CI runners.
  timeout: 20 * 60 * 1000,
  expect: { timeout: 60_000 },
  reporter: [['list']],
  use: {
    browserName: 'chromium',
    viewport: { width: 1440, height: 900 },
    timezoneId: 'UTC',
    colorScheme: 'light',
    ignoreHTTPSErrors: true,
    serviceWorkers: 'block',
    actionTimeout: 60_000,
    trace: 'off',
  },
});
