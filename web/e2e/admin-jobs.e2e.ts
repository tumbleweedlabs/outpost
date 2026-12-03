import { admin, expect, post, test } from './instance';

test('Jobs screen shows per-queue counts, failed list, keyboard retry/cancel, and narrow layout', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);

  await page.goto('/admin');
  const nav = page.getByRole('navigation', { name: 'Admin sections' });
  await nav.getByRole('link', { name: 'Jobs', exact: true }).click();
  await expect(page).toHaveURL(origin + '/admin/jobs');

  const jobs = page.getByTestId('admin-jobs');
  await expect(jobs.getByRole('heading', { name: 'Background jobs' })).toBeVisible();
  await expect(jobs.getByTestId('admin-jobs-queues').getByRole('button')).toHaveCount(5);

  const list = page.getByTestId('admin-jobs-list');
  await expect(list.getByRole('rowheader', { name: 'mail.sync' })).toBeVisible();
  await expect(list.getByText(/\[REDACTED\]/)).toBeVisible();

  // Keyboard-select a queue card to filter the job list.
  const mailQueue = jobs.getByTestId('admin-jobs-queues').getByRole('button', { name: /mail-sync/ });
  await mailQueue.focus();
  await page.keyboard.press('Enter');
  await expect(mailQueue).toHaveAttribute('aria-pressed', 'true');
  await expect(list.getByRole('rowheader', { name: 'media.preview' })).toHaveCount(0);

  // Retry the failed mail.sync job via keyboard.
  const retryButton = list.getByRole('button', { name: /Retry mail\.sync/ });
  await retryButton.focus();
  await page.keyboard.press('Enter');
  await expect(list.getByRole('status')).toContainText('Queued mail.sync');

  // Switch to Queued state and cancel the retried job.
  await list.getByLabel('State').selectOption('queued');
  const cancelButton = list.getByRole('button', { name: /Cancel mail\.sync/ });
  await expect(cancelButton).toBeVisible();
  await cancelButton.click();
  await expect(list.getByRole('status')).toContainText('Cancelled mail.sync');

  // Trigger Rebuild search index.
  await jobs.getByRole('button', { name: 'Rebuild search index' }).click();
  await expect(list.getByRole('status')).toContainText('Queued search index rebuild');

  // Narrow viewport (< 768px) stays free of horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(jobs.getByRole('heading', { name: 'Background jobs' })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});
