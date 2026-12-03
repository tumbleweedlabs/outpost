import { admin, connectLocalBridgeMailAccount, expect, post, test } from './instance';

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
  await expect(jobs.getByTestId('admin-jobs-queues').getByRole('button')).toHaveCount(2);

  // Break the mail account password on the fake server and trigger a sync so a
  // real mail.sync job fails permanently and arrives live over the Admin stream.
  await fakeMail.setPassword(fakeMail.username, 'rotated-invalid-password');
  await post(context, origin, `/mail/accounts/${account.id}/sync`, {});

  const list = page.getByTestId('admin-jobs-list');
  const ioQueue = jobs.getByTestId('admin-jobs-queues').getByRole('button', { name: /^io\b/i });
  await expect(ioQueue).toContainText(/Failed\s*1/);
  await expect(list.getByRole('rowheader', { name: 'mail.sync' })).toBeVisible();
  // Workspace address and password must never appear in the Admin Jobs screen.
  await expect(list).not.toContainText(fakeMail.username);
  await expect(list).not.toContainText('rotated-invalid-password');

  // Keyboard-select the io queue card to filter the list.
  await ioQueue.focus();
  await page.keyboard.press('Enter');
  await expect(ioQueue).toHaveAttribute('aria-pressed', 'true');

  // Restore the fake mail server password, then retry the failed job via keyboard
  // and verify the screen updates live without reloading.
  await fakeMail.setPassword(fakeMail.username, fakeMail.password);
  const retryButton = list.getByRole('button', { name: /Retry mail\.sync/ });
  await retryButton.focus();
  await page.keyboard.press('Enter');
  await expect(list.getByRole('status')).toContainText('Queued mail.sync');

  // The retried job succeeds and disappears from the failed view live.
  await expect(ioQueue).toContainText(/Failed\s*0/);
  await expect(list.getByRole('rowheader', { name: 'mail.sync' })).toHaveCount(0);

  // Switch to queued jobs on the maintenance queue and cancel one periodic job.
  await list.getByLabel('Queue', { exact: true }).selectOption('maintenance');
  await list.getByLabel('State', { exact: true }).selectOption('queued');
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
  await fakeMail.setPassword(fakeMail.username, 'narrow-screen-invalid-password');
  await post(context, origin, `/mail/accounts/${account.id}/sync`, {});

  const list = page.getByTestId('admin-jobs-list');
  const ioQueue = jobs.getByTestId('admin-jobs-queues').getByRole('button', { name: /^io\b/i });
  await expect(ioQueue).toContainText(/Failed\s*1/);
  const retryButton = list.getByRole('button', { name: /Retry mail\.sync/ });
  await expect(retryButton).toBeVisible();

  const beforeOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(beforeOverflow).toBeLessThanOrEqual(1);

  await fakeMail.setPassword(fakeMail.username, fakeMail.password);
  await retryButton.click();
  await expect(list.getByRole('status')).toContainText('Queued mail.sync');
  await expect(ioQueue).toContainText(/Failed\s*0/);
  await expect(list.getByRole('rowheader', { name: 'mail.sync' })).toHaveCount(0);

  const afterOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(afterOverflow).toBeLessThanOrEqual(1);
});

test('Rebuild search index queues a maintenance job for the chosen pillar, updates live, writes an audit entry, and fits narrow screens', async ({ page, context, origin }) => {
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
  await expect(reindexPanel.getByRole('heading', { name: 'Search index' })).toBeVisible();

  await reindexPanel.getByLabel('Pillar', { exact: true }).selectOption('calendar');
  await reindexPanel.getByRole('button', { name: 'Rebuild search index' }).click();

  await expect(list.getByRole('status')).toContainText('Queued search index rebuild (Calendar, job_');
  const row = list.locator('tbody tr').filter({ has: page.getByRole('rowheader', { name: 'search.reindex' }) }).first();
  await expect(row).toBeVisible();
  await expect(row).toContainText('maintenance');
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

  // Verify narrow screen has no horizontal overflow with the Search index controls.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(reindexPanel.getByRole('button', { name: 'Rebuild search index' })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});
