import { defineConfig } from '@playwright/test';

// Each scenario starts its own Outpost instance on an OS-assigned port with a
// fresh data directory, so files can run side by side. PLAYWRIGHT_WORKERS
// overrides how many run at once.
const workers = Number(process.env.PLAYWRIGHT_WORKERS || 4);
if (!Number.isInteger(workers) || workers < 1) {
  throw new Error('PLAYWRIGHT_WORKERS must be a positive whole number, got ' + JSON.stringify(process.env.PLAYWRIGHT_WORKERS));
}

// CI runs on small shared machines, where a page or a mail sync that takes a
// moment here can take several seconds. Waits get three times as long there,
// so a slow runner is not read as a failure.
const wait = process.env.CI ? 15_000 : 5_000;

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.e2e.ts',
  forbidOnly: Boolean(process.env.CI),
  workers,
  timeout: process.env.CI ? 120_000 : 45_000,
  expect: { timeout: wait },
  reporter: 'line',
  use: {
    browserName: 'chromium',
    colorScheme: 'light',
    actionTimeout: wait,
    serviceWorkers: 'block',
    trace: 'retain-on-failure',
  },
});
