import { admin, expect, post, test } from './instance';

test.use({ preSeedAdmin: true });

test('Backups screen shows read-only schedule, triggers real Back up now by keyboard, and adapts to narrow viewports', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);

  await page.goto('/admin');
  const nav = page.getByRole('navigation', { name: 'Admin sections' });
  await nav.getByRole('link', { name: 'Backups', exact: true }).click();
  await expect(page).toHaveURL(origin + '/admin/backups');

  const backups = page.getByTestId('admin-backups');
  await expect(backups.getByRole('heading', { name: 'Backups', exact: true })).toBeVisible();
  await expect(backups.getByText('Placeholder data')).toHaveCount(0);

  const scheduleDetails = backups.getByTestId('backups-schedule-details');
  await expect(scheduleDetails).toContainText('Daily (every 24 hours)');
  await expect(scheduleDetails).toContainText('Keep newest 7 scheduled');
  await expect(scheduleDetails).toContainText('Keep newest 5 pre-migration');
  await expect(scheduleDetails).toContainText('Managed by config');

  // Trigger Back up now via keyboard (focus + Enter) and wait for the real archive to appear.
  const backupButton = backups.getByRole('button', { name: 'Back up now' });
  await backupButton.focus();
  await page.keyboard.press('Enter');

  const table = backups.getByRole('table', {
    name: 'Database backup archives and scheduled run results',
  });
  const manualArchive = table.getByRole('rowheader', {
    name: /^outpost-backup-\d{8}T\d{6}Z(?:-\d+)?\.tar\.gz$/,
  });
  await expect(manualArchive.first()).toBeVisible();
  await expect(table.getByRole('cell', { name: 'Manual', exact: true }).first()).toBeVisible();
  await expect(table.getByRole('cell', { name: 'Succeeded', exact: true }).first()).toBeVisible();
  await expect(backups.getByRole('status')).toContainText("written to the Instance's disk");

  // No browser download link exists for database archives.
  await expect(table.getByRole('link')).toHaveCount(0);

  // Reload to prove the archive is read from the Instance's disk rather than local state.
  await page.reload();
  const reloadedTable = backups.getByRole('table', {
    name: 'Database backup archives and scheduled run results',
  });
  await expect(
    reloadedTable
      .getByRole('rowheader', { name: /^outpost-backup-\d{8}T\d{6}Z(?:-\d+)?\.tar\.gz$/ })
      .first(),
  ).toBeVisible();

  // Narrow viewport (< 768px) switches table into stacked cards with no horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(backups.getByRole('heading', { name: 'Backups', exact: true })).toBeVisible();
  await expect(reloadedTable.locator('thead')).toBeHidden();
  await expect(
    reloadedTable
      .getByRole('rowheader', { name: /^outpost-backup-\d{8}T\d{6}Z(?:-\d+)?\.tar\.gz$/ })
      .first(),
  ).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
});
