import { defineConfig } from '@playwright/test';

// Each scenario starts its own Outpost instance on an OS-assigned port with a
// fresh data directory, so files can run side by side. PLAYWRIGHT_WORKERS
// overrides how many run at once.
const workers = Number(process.env.PLAYWRIGHT_WORKERS || 4);
if (!Number.isInteger(workers) || workers < 1) {
  throw new Error('PLAYWRIGHT_WORKERS must be a positive whole number, got ' + JSON.stringify(process.env.PLAYWRIGHT_WORKERS));
}

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.e2e.ts',
  forbidOnly: Boolean(process.env.CI),
  workers,
  timeout: 45_000,
  reporter: 'line',
  use: {
    browserName: 'chromium',
    colorScheme: 'light',
    actionTimeout: 5_000,
    serviceWorkers: 'block',
    trace: 'retain-on-failure',
  },
});
