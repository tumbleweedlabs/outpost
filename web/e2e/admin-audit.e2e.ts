import { readFile } from 'node:fs/promises';
import type { BrowserContext } from '@playwright/test';
import { admin, expect, post, regularUser, test } from './instance';

async function seedAuditEntries(context: BrowserContext, browser: import('@playwright/test').Browser, origin: string) {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/auth/step-up', { password: admin.password });
  // Two actors: the Admin, and a regular User who signs in.
  const user = await post<{ id: string }>(context, origin, '/admin/users', {
    email: regularUser.email,
    username: 'regular',
    display_name: 'Regular User',
    password: regularUser.password,
  });
  await post(context, origin, '/admin/invites', { email: 'invited@example.test' });
  const userContext = await browser.newContext();
  try {
    await post(userContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });
  } finally {
    await userContext.close();
  }
  return user;
}

test.describe('Audit log at desktop size', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('reads in plain words, opens for the raw record, and filters as the filters change', async ({
    page, context, browser, origin,
  }) => {
    const user = await seedAuditEntries(context, browser, origin);

    await page.goto('/admin/audit');
    const audit = page.getByTestId('admin-audit');
    const entries = audit.getByRole('list', { name: 'Audit log entries' });
    const entry = (label: string) => entries.getByTestId('audit-entry').filter({ hasText: label });

    // Plain words, the target by name, and no raw codes until an entry is opened.
    await expect(entry('Created a user')).toContainText(`${admin.email} → Regular User`);
    await expect(entry('Created an invite')).toContainText('Invite for invited@example.test');
    await expect(entry('Signed in')).toContainText(regularUser.email);
    await expect(entry('Set up the server')).toBeVisible();
    await expect(entries.getByText('admin.user_created')).toBeHidden();

    // The keyboard opens an entry to its raw code, target ID and address.
    const created = entry('Created a user');
    await created.locator('summary').focus();
    await page.keyboard.press('Enter');
    await expect(created.getByText('admin.user_created')).toBeVisible();
    await expect(created).toContainText(user.id);
    await expect(created).toContainText('Local connection');

    // The "Who" box filters after a pause in typing, with no Apply button.
    await expect(audit.getByRole('button', { name: /Apply/ })).toHaveCount(0);
    await audit.getByLabel('Who').fill(regularUser.email);
    await expect(entry('Created an invite')).toHaveCount(0);
    await expect(entry('Signed in')).toBeVisible();
    await audit.getByRole('button', { name: 'Clear filters' }).click();
    await expect(entry('Created an invite')).toBeVisible();
    await expect(audit.getByRole('button', { name: 'Clear filters' })).toHaveCount(0);

    // "What happened" lists plain labels and applies at once.
    await audit.getByLabel('What happened').selectOption({ label: 'Created an invite' });
    await expect(entry('Created an invite')).toBeVisible();
    await expect(entry('Created a user')).toHaveCount(0);

    // Exports keep the raw codes.
    const [jsonDownload] = await Promise.all([
      page.waitForEvent('download'),
      audit.getByRole('button', { name: 'Export JSON' }).click(),
    ]);
    expect(jsonDownload.suggestedFilename()).toBe('outpost-audit-log.json');
    await expect(audit.getByRole('status')).toContainText('as JSON');
    const exportedJSON = JSON.parse(await readFile((await jsonDownload.path())!, 'utf8')) as Array<{ action: string; actor_email?: string }>;
    expect(exportedJSON).toHaveLength(1);
    expect(exportedJSON[0]?.action).toBe('admin.invite_created');
    expect(exportedJSON[0]?.actor_email).toBe(admin.email);

    const exportCSV = audit.getByRole('button', { name: 'Export CSV' });
    await exportCSV.focus();
    const [csvDownload] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('Enter')]);
    expect(csvDownload.suggestedFilename()).toBe('outpost-audit-log.csv');
    const csvLines = (await readFile((await csvDownload.path())!, 'utf8')).trim().split(/\r?\n/);
    expect(csvLines[0]).toBe('id,created_at,actor_type,actor_id,actor_email,actor_username,action,target_type,target_id,client_ip,metadata');
    expect(csvLines).toHaveLength(2);
    expect(csvLines[1]).toContain('admin.invite_created');

    // Date presets: today keeps everything; chosen dates in the future match nothing.
    await audit.getByRole('button', { name: 'Clear filters' }).click();
    const when = audit.getByLabel('When');
    // Each preset ends today, so a row dated later never matches.
    for (const preset of ['Last 30 days', 'Last 7 days', 'Today']) {
      const [request] = await Promise.all([
        page.waitForRequest((r) => r.url().includes('/api/v1/admin/audit-log?')),
        when.selectOption({ label: preset }),
      ]);
      const params = new URL(request.url()).searchParams;
      expect(params.get('to'), preset).toBeTruthy();
      expect(params.get('from')! <= params.get('to')!, preset).toBe(true);
    }
    await expect(entry('Created a user')).toBeVisible();
    await expect(entry('Signed in')).toBeVisible();
    await when.selectOption({ label: 'Choose dates…' });
    await audit.getByLabel('From', { exact: true }).fill('2099-01-01');
    await expect(audit.getByText('Nothing matches these filters.')).toBeVisible();
    await audit.getByRole('button', { name: 'Clear filters' }).click();
    await expect(audit.getByLabel('From', { exact: true })).toHaveCount(0);
    await expect(entry('Created a user')).toBeVisible();

    // A deleted User still shows, as "Deleted user", with its ID in the record.
    const removed = await context.request.delete(`${origin}/api/v1/admin/users/${user.id}`, { headers: { Origin: origin } });
    expect(removed.ok()).toBe(true);
    await page.reload();
    await expect(entry('Deleted a user')).toContainText('→ Deleted user');
    const deleted = entry('Created a user');
    await expect(deleted).toContainText('→ Deleted user');
    await deleted.locator('summary').click();
    await expect(deleted).toContainText(user.id);
  });
});

test.describe('Audit log at phone size', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('entries and filters fit, and a tap opens an entry', async ({ page, context, browser, origin }) => {
    await seedAuditEntries(context, browser, origin);
    await page.goto('/admin/audit');
    const audit = page.getByTestId('admin-audit');
    const created = audit.getByTestId('audit-entry').filter({ hasText: 'Created a user' });
    await expect(created).toBeVisible();
    await created.locator('summary').tap();
    await expect(created.getByText('admin.user_created')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    // Export comes after the filters, so the entries start higher on a phone.
    const when = await audit.getByLabel('When').boundingBox();
    const exportCSV = await audit.getByRole('button', { name: 'Export CSV' }).boundingBox();
    expect(exportCSV!.y).toBeGreaterThan(when!.y);
  });
});
