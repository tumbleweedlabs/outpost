import { readFile } from 'node:fs/promises';
import { admin, expect, post, regularUser, test } from './instance';

function localTodayISO(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

test('Audit Log screen filters real entries, exports JSON/CSV, works by keyboard and on narrow screens', async ({
  page,
  context,
  browser,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/auth/step-up', { password: admin.password });

  // Generate distinct real audited events across two actors (Admin + regular User).
  await post(context, origin, '/admin/users', {
    email: regularUser.email,
    username: 'regular',
    display_name: 'Regular User',
    password: regularUser.password,
  });
  await post(context, origin, '/admin/invites', { email: 'invited@example.test' });

  const userContext = await browser.newContext();
  try {
    await post(userContext, origin, '/auth/login', {
      identifier: regularUser.email,
      password: regularUser.password,
    });
  } finally {
    await userContext.close();
  }

  await page.goto('/admin');
  const nav = page.getByRole('navigation', { name: 'Admin sections' });
  await nav.getByRole('link', { name: 'Audit log', exact: true }).click();
  await expect(page).toHaveURL(origin + '/admin/audit');

  const audit = page.getByTestId('admin-audit');
  await expect(audit.getByRole('heading', { name: 'Audit log' })).toBeVisible();
  await expect(audit.getByText('Placeholder data')).toHaveCount(0);

  const table = audit.getByRole('table', { name: 'Instance security and administration audit log' });
  await expect(table.getByText('admin.user_created')).toBeVisible();
  await expect(table.getByText('admin.invite_created')).toBeVisible();
  await expect(table.getByText('auth.login')).toBeVisible();

  // Filter by actor via keyboard (focus -> type -> Enter submits form).
  const actorField = audit.getByLabel('Actor');
  await actorField.focus();
  await actorField.fill(regularUser.email);
  await page.keyboard.press('Enter');
  await expect(table.getByText('auth.login')).toBeVisible();
  await expect(table.getByText('admin.invite_created')).toHaveCount(0);

  // Clear filters and filter by action dropdown.
  await audit.getByRole('button', { name: 'Clear' }).click();
  await expect(table.getByText('admin.invite_created')).toBeVisible();

  await audit.getByLabel('Action').selectOption('admin.invite_created');
  await expect(table.getByText('admin.invite_created')).toBeVisible();
  await expect(table.getByText('admin.user_created')).toHaveCount(0);

  // Export filtered JSON via click and CSV via keyboard (focus + Enter) and verify streamed files.
  const [jsonDownload] = await Promise.all([
    page.waitForEvent('download'),
    audit.getByRole('button', { name: 'Export JSON' }).click(),
  ]);
  expect(jsonDownload.suggestedFilename()).toBe('outpost-audit-log.json');
  await expect(audit.getByRole('status')).toContainText('as JSON');
  const jsonPath = await jsonDownload.path();
  const exportedJSON = JSON.parse(await readFile(jsonPath!, 'utf8')) as Array<{ action: string; actor_email?: string }>;
  expect(exportedJSON).toHaveLength(1);
  expect(exportedJSON[0]?.action).toBe('admin.invite_created');
  expect(exportedJSON[0]?.actor_email).toBe(admin.email);

  const exportCSVButton = audit.getByRole('button', { name: 'Export CSV' });
  await exportCSVButton.focus();
  const [csvDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.keyboard.press('Enter'),
  ]);
  expect(csvDownload.suggestedFilename()).toBe('outpost-audit-log.csv');
  await expect(audit.getByRole('status')).toContainText('as CSV');
  const csvPath = await csvDownload.path();
  const csvLines = (await readFile(csvPath!, 'utf8')).trim().split(/\r?\n/);
  expect(csvLines[0]).toBe('id,created_at,actor_type,actor_id,actor_email,actor_username,action,target_type,target_id,client_ip,metadata');
  expect(csvLines).toHaveLength(2);
  expect(csvLines[1]).toContain('admin.invite_created');
  expect(csvLines[1]).toContain(admin.email);

  // Positive date-range filter for today in the browser's local timezone keeps entries visible.
  await audit.getByRole('button', { name: 'Clear' }).click();
  await expect(table.getByText('admin.user_created')).toBeVisible();
  const today = localTodayISO();
  await audit.getByLabel('From date').fill(today);
  await audit.getByLabel('To date').fill(today);
  await expect(table.getByText('admin.user_created')).toBeVisible();
  await expect(table.getByText('auth.login')).toBeVisible();

  // Future date range yields the empty state.
  await audit.getByRole('button', { name: 'Clear' }).click();
  await audit.getByLabel('From date').fill('2099-01-01');
  await expect(table.getByText('No audit entries match the current filters.')).toBeVisible();

  await audit.getByRole('button', { name: 'Clear' }).click();
  await expect(table.getByText('admin.user_created')).toBeVisible();

  // Narrow viewport (< 768px) switches table into stacked cards with no horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(audit.getByRole('heading', { name: 'Audit log' })).toBeVisible();
  await expect(table.locator('thead')).toBeHidden();
  await expect(table.getByText('admin.user_created')).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});
