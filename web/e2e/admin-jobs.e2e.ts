import type { BrowserContext } from '@playwright/test';
import { admin, connectLocalBridgeMailAccount, expect, post, test, type FakeMailServer } from './instance';

/**
 * Breaks the account's password at the fake server and asks for a sync, so a
 * real mail.sync job fails. Another connection (IDLE, say) can meet the new
 * password first and pause the account, which refuses the sync with 422: then
 * reconnect with the good password and try again.
 */
async function failMailSync(context: BrowserContext, origin: string, fakeMail: FakeMailServer, accountID: string, badPassword: string) {
  await expect(async () => {
    await fakeMail.setPassword(fakeMail.username, badPassword);
    const response = await context.request.post(`${origin}/api/v1/mail/accounts/${accountID}/sync`, {
      data: {},
      headers: { Origin: origin },
    });
    if (response.status() === 422) {
      await fakeMail.setPassword(fakeMail.username, fakeMail.password);
      await post(context, origin, `/mail/accounts/${accountID}/reconnect`, { imap_password: fakeMail.password });
    }
    expect(response.status()).toBe(202);
  }).toPass();
}

test('Jobs screen shows live queue counts, retries a failed job via keyboard, cancels a queued job, and fits narrow screens', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    color: '#3b82f6',
  });

  // Wait for the initial healthy mail.sync job to finish before breaking auth.
  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/admin/jobs/queues`);
    if (!res.ok()) return -1;
    const body = await res.json() as { queues: { queue: string; queued: number; running: number; failed: number }[] };
    const io = body.queues.find((q) => q.queue === 'io');
    return io ? io.queued + io.running : -1;
  }).toBe(0);

  await page.goto('/admin');
  const nav = page.getByRole('navigation', { name: 'Admin sections' });
  await nav.getByRole('link', { name: 'Background jobs', exact: true }).click();
  await expect(page).toHaveURL(origin + '/admin/jobs');

  const jobs = page.getByTestId('admin-jobs');
  await expect(jobs.getByRole('heading', { name: 'Background jobs' })).toBeVisible();
  await expect(jobs.getByText('Live updates active')).toBeVisible();
  // Queues read in plain words, with the raw name as small text, and every count is a button.
  const queues = jobs.getByTestId('admin-jobs-queues');
  await expect(queues.getByRole('heading', { name: /File work/ })).toContainText('io');
  await expect(queues.getByRole('heading', { name: /Maintenance/ })).toContainText('maintenance');
  await expect(queues.getByRole('button')).toHaveCount(6);
  await expect(page.getByText(/pillar/i)).toHaveCount(0);

  // A real mail.sync job fails permanently and arrives live over the Admin stream.
  await failMailSync(context, origin, fakeMail, account.id, 'rotated-invalid-password');

  const list = page.getByTestId('admin-jobs-list');
  const ioFailed = queues.getByRole('button', { name: /failed in File work$/ });
  await expect(ioFailed).toHaveAccessibleName('1 failed in File work');
  // The list shows every state at first, so the failed job is already there.
  await expect(list.getByRole('row', { name: /^mail\.sync\S* File work failed/ })).toBeVisible();
  await expect(list.locator('tbody')).toContainText('File work');
  // Workspace address and password must never appear in the Admin Jobs screen.
  await expect(list).not.toContainText(fakeMail.username);
  await expect(list).not.toContainText('rotated-invalid-password');

  // Choosing the failed count by keyboard shows just those jobs.
  await ioFailed.focus();
  await page.keyboard.press('Enter');
  await expect(ioFailed).toHaveAttribute('aria-pressed', 'true');
  await expect(list.getByLabel('State', { exact: true })).toHaveValue('failed');
  await expect(list.getByLabel('Queue', { exact: true })).toHaveValue('io');
  await expect(list.locator('tbody tr')).toHaveCount(1);

  // Restore the fake mail server password, then retry the failed job via keyboard
  // and verify the screen updates live without reloading.
  await fakeMail.setPassword(fakeMail.username, fakeMail.password);
  const retryButton = list.getByRole('button', { name: /Retry mail\.sync/ });
  await retryButton.focus();
  await page.keyboard.press('Enter');
  await expect(list.getByRole('status')).toContainText('Queued mail.sync');

  // The retried job succeeds and disappears from the failed view live.
  await expect(ioFailed).toHaveAccessibleName('0 failed in File work');
  await expect(list.getByRole('rowheader', { name: 'mail.sync' })).toHaveCount(0);

  // The queued count on Maintenance shows exactly that many jobs. Cancel one.
  const maintenanceQueued = queues.getByRole('button', { name: /queued in Maintenance$/ });
  const queuedCount = Number((await maintenanceQueued.textContent())?.match(/\d+/)?.[0]);
  expect(queuedCount).toBeGreaterThan(0);
  await maintenanceQueued.click();
  await expect(maintenanceQueued).toHaveAttribute('aria-pressed', 'true');
  await expect(ioFailed).toHaveAttribute('aria-pressed', 'false');
  await expect(list.locator('tbody tr')).toHaveCount(queuedCount);
  const cancelButton = list.getByRole('button', { name: /^Cancel maintenance\./ }).first();
  await expect(cancelButton).toBeVisible();
  const targetLabel = await cancelButton.getAttribute('aria-label');
  await cancelButton.click();
  await expect(list.getByRole('status')).toContainText('Cancelled maintenance.');
  if (targetLabel) {
    await expect(list.getByRole('button', { name: targetLabel })).toHaveCount(0);
  }

  // Narrow viewport (< 768px) stays free of horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(jobs.getByRole('heading', { name: 'Background jobs' })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);

  // Choosing the same count again shows every job.
  await maintenanceQueued.click();
  await expect(maintenanceQueued).toHaveAttribute('aria-pressed', 'false');
  await expect(list.getByLabel('State', { exact: true })).toHaveValue('all');
});

test('retries a failed job on a narrow screen without horizontal overflow', async ({ page, context, origin, fakeMail }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await post(context, origin, '/auth/setup', admin);
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Mobile',
    color: '#3b82f6',
  });

  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/admin/jobs/queues`);
    if (!res.ok()) return -1;
    const body = await res.json() as { queues: { queue: string; queued: number; running: number; failed: number }[] };
    const io = body.queues.find((q) => q.queue === 'io');
    return io ? io.queued + io.running : -1;
  }).toBe(0);

  await page.goto('/admin/jobs');
  const jobs = page.getByTestId('admin-jobs');
  await expect(jobs.getByRole('heading', { name: 'Background jobs' })).toBeVisible();
  await expect(jobs.getByText('Live updates active')).toBeVisible();

  // Trigger a real failed mail.sync job while already on the narrow viewport.
  await failMailSync(context, origin, fakeMail, account.id, 'narrow-screen-invalid-password');

  const list = page.getByTestId('admin-jobs-list');
  const ioFailed = jobs.getByTestId('admin-jobs-queues').getByRole('button', { name: /failed in File work$/ });
  await expect(ioFailed).toHaveAccessibleName('1 failed in File work');
  await ioFailed.click();
  const retryButton = list.getByRole('button', { name: /Retry mail\.sync/ });
  await expect(retryButton).toBeVisible();

  const beforeOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(beforeOverflow).toBeLessThanOrEqual(1);

  await fakeMail.setPassword(fakeMail.username, fakeMail.password);
  await retryButton.click();
  await expect(list.getByRole('status')).toContainText('Queued mail.sync');
  await expect(ioFailed).toHaveAccessibleName('0 failed in File work');
  await expect(list.getByRole('rowheader', { name: 'mail.sync' })).toHaveCount(0);

  const afterOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(afterOverflow).toBeLessThanOrEqual(1);
});

test('Rebuild search queues a maintenance job for the chosen app, updates live, writes an audit entry, and fits narrow screens', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post(context, origin, '/calendars', { name: 'Reindex E2E' }) as { id: string };
  const event = await post(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'ChromiumReindexEvent4201',
    start: '2027-06-01',
  }) as { id: string };

  await page.goto('/admin/jobs');
  const jobs = page.getByTestId('admin-jobs');
  const reindexPanel = jobs.getByTestId('admin-jobs-reindex');
  const list = jobs.getByTestId('admin-jobs-list');

  await expect(jobs.getByRole('heading', { name: 'Background jobs' })).toBeVisible();
  await expect(jobs.getByText('Live updates active')).toBeVisible();
  await expect(reindexPanel.getByRole('heading', { name: 'Search' })).toBeVisible();

  const app = reindexPanel.getByLabel('App', { exact: true });
  await expect(app.locator('option')).toHaveText(['All apps', 'Mail', 'Calendar', 'Contacts', 'Drive', 'Notes']);
  await app.selectOption({ label: 'Calendar' });
  await reindexPanel.getByRole('button', { name: 'Rebuild search' }).click();

  await expect(list.getByRole('status')).toContainText('Queued a search rebuild for Calendar.');
  const row = list.locator('tbody tr').filter({ has: page.getByRole('rowheader', { name: 'search.reindex' }) }).first();
  await expect(row).toBeVisible();
  await expect(row).toContainText('Maintenance');
  await expect(row).toContainText('succeeded');

  // Verify the audit entry was written for the queued search reindex job.
  const auditRes = await context.request.get(`${origin}/api/v1/admin/audit-log?action=admin.search_reindex_queued`);
  expect(auditRes.ok()).toBe(true);
  const auditPage = await auditRes.json() as {
    items: { action: string; target_type?: string; metadata?: { pillar?: string; kind?: string } }[];
  };
  expect(auditPage.items.length).toBeGreaterThanOrEqual(1);
  expect(auditPage.items[0]?.target_type).toBe('job');
  expect(auditPage.items[0]?.metadata?.pillar).toBe('calendar');
  expect(auditPage.items[0]?.metadata?.kind).toBe('search.reindex');

  // Search still finds the seeded Calendar event after the live rebuild.
  const searchRes = await context.request.get(`${origin}/api/v1/search?q=ChromiumReindexEvent4201`);
  expect(searchRes.ok()).toBe(true);
  const searchBody = await searchRes.json() as {
    calendar: { id: string; summary_highlight: { text: string } }[];
  };
  expect(searchBody.calendar.some((hit) => hit.id === event.id && hit.summary_highlight.text === 'ChromiumReindexEvent4201')).toBe(true);

  // Verify narrow screen has no horizontal overflow with the Search controls.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(reindexPanel.getByRole('button', { name: 'Rebuild search' })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});
