import { admin, expect, post, test } from './instance';

test('Audit Log screen filters entries, exports JSON/CSV, works by keyboard and on narrow screens', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);

  await page.goto('/admin');
  const nav = page.getByRole('navigation', { name: 'Admin sections' });
  await nav.getByRole('link', { name: 'Audit Log', exact: true }).click();
  await expect(page).toHaveURL(origin + '/admin/audit');

  const audit = page.getByTestId('admin-audit');
  await expect(audit.getByRole('heading', { name: 'Audit log' })).toBeVisible();

  const table = audit.getByRole('table', { name: 'Instance security and administration audit log' });
  await expect(table.getByText('admin.backup.created')).toBeVisible();
  await expect(table.getByText('cli.keys.rotated')).toBeVisible();

  // Filter by actor via keyboard.
  const actorField = audit.getByLabel('Actor');
  await actorField.focus();
  await actorField.fill('cli');
  await page.keyboard.press('Enter');
  await expect(table.getByText('cli.keys.rotated')).toBeVisible();
  await expect(table.getByText('admin.backup.created')).toHaveCount(0);

  // Filter by action as well.
  await audit.getByLabel('Action').selectOption('cli.restore.completed');
  await expect(table.getByText('cli.restore.completed')).toBeVisible();
  await expect(table.getByText('cli.keys.rotated')).toHaveCount(0);

  // Clear filters and export JSON & CSV.
  await audit.getByRole('button', { name: 'Clear' }).click();
  await expect(table.getByText('admin.backup.created')).toBeVisible();

  const [jsonDownload] = await Promise.all([
    page.waitForEvent('download'),
    audit.getByRole('button', { name: 'Export JSON' }).click(),
  ]);
  expect(jsonDownload.suggestedFilename()).toBe('outpost-audit-placeholder.json');
  await expect(audit.getByRole('status')).toContainText('as JSON');

  const [csvDownload] = await Promise.all([
    page.waitForEvent('download'),
    audit.getByRole('button', { name: 'Export CSV' }).click(),
  ]);
  expect(csvDownload.suggestedFilename()).toBe('outpost-audit-placeholder.csv');
  await expect(audit.getByRole('status')).toContainText('as CSV');

  // Narrow viewport (< 768px) stays free of horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(audit.getByRole('heading', { name: 'Audit log' })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});
