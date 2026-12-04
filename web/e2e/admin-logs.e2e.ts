import { admin, expect, post, test } from './instance';

/** Asks for a page that does not exist, which writes one log line, and returns its request ID. */
async function logProbe(context: import('@playwright/test').BrowserContext, origin: string, name: string) {
  const response = await context.request.get(`${origin}/api/v1/${name}`);
  expect(response.status()).toBe(404);
  const requestID = response.headers()['x-request-id'] ?? '';
  expect(requestID).toMatch(/^req_/);
  return requestID;
}

test('Logs streams new lines while open, filters, pauses, copies and fits a phone', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  // Logs is its own section under Server; Overview no longer shows log lines.
  await page.goto('/admin/system');
  const system = page.getByTestId('admin-system');
  await expect(system).toHaveAttribute('data-stream', 'connected');
  const unseenID = await logProbe(context, origin, 'logs-probe-on-overview');
  await expect(system.getByRole('heading', { name: 'System overview' })).toBeVisible();
  await expect(page.getByText(unseenID)).toHaveCount(0);

  const nav = page.getByRole('navigation', { name: 'Admin sections' });
  await nav.getByRole('link', { name: 'Logs', exact: true }).click();
  await expect(page).toHaveURL(origin + '/admin/logs');

  const logs = page.getByTestId('admin-logs');
  const viewport = logs.getByTestId('logs-viewport');
  const badge = logs.getByTestId('logs-stream-badge');
  await expect(logs.getByRole('heading', { name: 'Logs' })).toBeVisible();
  await expect(badge).toHaveText('Live');
  // Recent lines load when the page opens, including the one written on Overview.
  await expect(viewport).toContainText(unseenID);

  // A new line arrives live. The log never shows a raw request path, so each probe is found by its request ID.
  const liveID = await logProbe(context, origin, 'logs-probe-live-01');
  await expect(viewport).toContainText(liveID);
  await expect(viewport).not.toContainText('logs-probe-live-01');

  // Filter by part of Outpost and by level.
  await logs.getByLabel('Part of Outpost').selectOption('http');
  await expect(viewport).toContainText(liveID);
  await logs.getByLabel('Level').selectOption({ label: 'Errors' });
  await expect(viewport).not.toContainText(liveID);
  await logs.getByLabel('Level').selectOption('all');
  await logs.getByLabel('Part of Outpost').selectOption('all');
  await expect(viewport).toContainText(liveID);

  // Keyboard: pause holds new lines until resumed.
  await logs.getByRole('button', { name: 'Pause' }).focus();
  await page.keyboard.press('Enter');
  await expect(logs.getByRole('button', { name: 'Resume' })).toHaveAttribute('aria-pressed', 'true');
  await expect(logs.getByRole('status')).toHaveText('Log paused.');
  const pausedID = await logProbe(context, origin, 'logs-probe-paused-02');
  await expect(badge).toContainText(/Paused · \d+ new/);
  await expect(viewport).not.toContainText(pausedID);

  await logs.getByRole('button', { name: 'Resume' }).focus();
  await page.keyboard.press('Enter');
  await expect(badge).toHaveText('Live');
  await expect(viewport).toContainText(pausedID);

  // Keyboard: copy lines announces the result.
  await logs.getByRole('button', { name: 'Copy lines' }).focus();
  await page.keyboard.press('Enter');
  await expect(logs.getByRole('status')).toContainText(/Copied \d+ log line|Could not copy/);

  // Phone size: no horizontal scroll.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(logs.getByRole('heading', { name: 'Logs' })).toBeVisible();
  await expect(viewport).toContainText(pausedID);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);

});
