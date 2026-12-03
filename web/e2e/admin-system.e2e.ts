import { admin, blockExternalRequests, expect, post, regularUser, test } from './instance';

test('System screen streams live logs without reload, filters, pauses, copies, and handles keyboard and narrow layout', async ({ page, context, browser, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/admin/users', regularUser);

  await page.goto('/admin');
  const nav = page.getByRole('navigation', { name: 'Admin sections' });
  await nav.getByRole('link', { name: 'System', exact: true }).click();
  await expect(page).toHaveURL(origin + '/admin/system');

  const system = page.getByTestId('admin-system');
  await expect(system.getByRole('heading', { name: 'System overview' })).toBeVisible();
  await expect(system.getByRole('heading', { name: 'Instance runtime' })).toBeVisible();
  await expect(system.getByRole('heading', { name: 'Database & local disk' })).toBeVisible();
  await expect(system.getByRole('heading', { name: 'Media tools' })).toBeVisible();
  await expect(system.getByRole('heading', { name: 'Storage Backends' })).toBeVisible();
  await expect(system.getByText('poppler')).toBeVisible();
  await expect(system.getByText('Unreachable')).toBeVisible();

  const charts = page.getByTestId('admin-system-charts');
  await expect(charts.getByRole('img')).toHaveCount(4);

  const storageTable = system.getByRole('table', { name: 'Per-User storage totals by category' });
  await expect(storageTable).toBeVisible();
  await expect(storageTable.getByRole('rowheader', { name: 'Alex Rivera' })).toBeVisible();

  const logs = page.getByTestId('admin-system-logs');
  const viewport = logs.getByTestId('system-log-viewport');
  const streamBadge = logs.getByTestId('system-log-stream-badge');
  await expect(streamBadge).toHaveText('Streaming');

  // Trigger a fresh server log line while System is open and verify it arrives live without reloading.
  const liveProbePath = '/api/v1/live-log-tail-probe-01';
  const probeResp = await context.request.get(origin + liveProbePath);
  expect(probeResp.status()).toBe(404);
  await expect(viewport).toContainText(liveProbePath);

  // Filter by subsystem and level.
  await logs.getByLabel('Subsystem').selectOption('http');
  await expect(viewport).toContainText(liveProbePath);

  await logs.getByLabel('Level').selectOption('error');
  await expect(viewport).not.toContainText(liveProbePath);

  await logs.getByLabel('Level').selectOption('all');
  await logs.getByLabel('Subsystem').selectOption('all');
  await expect(viewport).toContainText(liveProbePath);

  // Keyboard: pause holds live log lines until resumed.
  const pauseButton = logs.getByRole('button', { name: 'Pause' });
  await pauseButton.focus();
  await page.keyboard.press('Enter');
  await expect(logs.getByRole('button', { name: 'Resume' })).toHaveAttribute('aria-pressed', 'true');
  await expect(logs.getByRole('status')).toHaveText('Log tail paused.');

  const pausedProbePath = '/api/v1/live-log-tail-paused-02';
  const pausedResp = await context.request.get(origin + pausedProbePath);
  expect(pausedResp.status()).toBe(404);
  await expect(streamBadge).toContainText(/Paused · \d+ new/);
  await expect(viewport).not.toContainText(pausedProbePath);

  // Keyboard: resume flushes queued live lines into the viewport.
  const resumeButton = logs.getByRole('button', { name: 'Resume' });
  await resumeButton.focus();
  await page.keyboard.press('Enter');
  await expect(streamBadge).toHaveText('Streaming');
  await expect(viewport).toContainText(pausedProbePath);

  // Keyboard: copy lines announces result.
  await logs.getByRole('button', { name: 'Copy lines' }).focus();
  await page.keyboard.press('Enter');
  await expect(logs.getByRole('status')).toContainText(/Copied \d+ log line|Could not copy/);

  // Narrow viewport (< 768px) stays free of horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(system.getByRole('heading', { name: 'Live log tail' })).toBeVisible();
  await expect(viewport).toContainText(pausedProbePath);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);

  // Non-Admin Users are redirected away from Admin routes and cannot open the Admin stream or log API.
  const userContext = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
  try {
    await blockExternalRequests(userContext, origin);
    await post(userContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });
    const streamDenied = await userContext.request.get(origin + '/api/v1/admin/events');
    expect(streamDenied.status()).toBe(403);
    const logsDenied = await userContext.request.get(origin + '/api/v1/admin/system/logs');
    expect(logsDenied.status()).toBe(403);

    const userPage = await userContext.newPage();
    await userPage.goto('/admin/system');
    await expect(userPage).toHaveURL(origin + '/mail');
  } finally {
    await userContext.close();
  }
});
