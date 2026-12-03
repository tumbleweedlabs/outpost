import { admin, expect, post, test } from './instance';

test('Backups screen shows schedule, archives, keyboard Back up now, and narrow layout', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);

  await page.goto('/admin');
  const nav = page.getByRole('navigation', { name: 'Admin sections' });
  await nav.getByRole('link', { name: 'Backups', exact: true }).click();
  await expect(page).toHaveURL(origin + '/admin/backups');

  const backups = page.getByTestId('admin-backups');
  await expect(backups.getByRole('heading', { name: 'Backups', exact: true })).toBeVisible();
  await expect(backups.getByTestId('backups-schedule-details')).toContainText('Daily at 03:00 UTC');
  await expect(backups.getByTestId('backups-schedule-details')).toContainText('Keep newest 7 scheduled');

  const table = backups.getByRole('table', { name: 'Database backup archives and scheduled run results' });
  await expect(table.getByRole('rowheader', { name: /outpost-backup-2026-12-02/ })).toBeVisible();
  await expect(table.getByRole('cell', { name: 'Pre-migration', exact: true })).toBeVisible();
  await expect(table.getByRole('cell', { name: 'Failed', exact: true })).toBeVisible();

  // No browser download link exists for database archives.
  await expect(table.getByRole('link')).toHaveCount(0);

  // Trigger Back up now via keyboard.
  const rowsBefore = await table.locator('tbody tr').count();
  const backupButton = backups.getByRole('button', { name: 'Back up now' });
  await backupButton.focus();
  await page.keyboard.press('Enter');
  await expect(table.locator('tbody tr')).toHaveCount(rowsBefore + 1);
  await expect(backups.getByRole('status')).toContainText('written to server disk');

  // Narrow viewport (< 768px) stays free of horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(backups.getByRole('heading', { name: 'Backups', exact: true })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});
