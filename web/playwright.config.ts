import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.e2e.ts',
  forbidOnly: Boolean(process.env.CI),
  workers: 1,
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
