import { admin, blockExternalRequests, expect, post, regularUser, test } from './instance';

test('System screen shows overview panels, charts, log tail, keyboard controls, and narrow layout', async ({ page, context, browser, origin }) => {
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
  await logs.getByLabel('Level').selectOption('error');
  await expect(logs.getByTestId('system-log-viewport')).toContainText('storage probe failed');
  await expect(logs.getByTestId('system-log-viewport')).not.toContainText('imap sync completed');

  await logs.getByLabel('Level').selectOption('all');
  await logs.getByLabel('Subsystem').selectOption('mail');
  await expect(logs.getByTestId('system-log-viewport')).toContainText('[REDACTED]');

  const pauseButton = logs.getByRole('button', { name: 'Pause' });
  await pauseButton.focus();
  await page.keyboard.press('Enter');
  await expect(logs.getByRole('button', { name: 'Resume' })).toHaveAttribute('aria-pressed', 'true');
  await expect(logs.getByRole('status')).toHaveText('Log tail paused.');

  await logs.getByRole('button', { name: 'Copy lines' }).focus();
  await page.keyboard.press('Enter');
  await expect(logs.getByRole('status')).toContainText(/Copied|clipboard/);

  // Narrow viewport (< 768px) stays free of horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(system.getByRole('heading', { name: 'System overview' })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);

  // Non-Admin Users are redirected away from Admin routes.
  const userContext = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
  try {
    await blockExternalRequests(userContext, origin);
    await post(userContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });
    const userPage = await userContext.newPage();
    await userPage.goto('/admin/system');
    await expect(userPage).toHaveURL(origin + '/mail');
  } finally {
    await userContext.close();
  }
});
