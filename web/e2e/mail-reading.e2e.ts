import { admin, connectLocalBridgeMailAccount, expect, post, test } from './instance';

async function setMarkReadDelay(
  context: Parameters<typeof post>[0],
  origin: string,
  delay: 'short_pause' | 'immediate' | 'manual',
) {
  const response = await context.request.patch(origin + '/api/v1/me/preferences', {
    data: { mail_mark_read_delay: delay },
    headers: { Origin: origin },
  });
  await expect(response).toBeOK();
}

test('syncs INBOX, reads plain-text body and metadata, writes read state back to IMAP, and shows original source', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);

  const first = await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: ['Alice <alice@example.test>'],
    subject: 'Friday cabin plan',
    body: 'Hi Alice,\n\nWe meet at 4:00 PM sharp by the east trailhead.',
    headers: {
      Cc: 'Devon Ortiz <devon@workshop.example>',
      'Message-ID': '<friday-cabin@studio.example>',
      'X-Outpost-Probe': 'source-dialog-check',
    },
  });
  const second = await fakeMail.deliverMessage({
    from: 'Northwind Billing <billing@northwind.example>',
    to: ['alice@example.test'],
    subject: 'Invoice ready',
    body: 'Your November invoice is ready for review.',
    headers: {
      'Message-ID': '<invoice-ready@northwind.example>',
    },
  });

  // Start in manual mode so opening the first message never auto-marks it read.
  await setMarkReadDelay(context, origin, 'manual');
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');

  // Both messages appear from real IMAP sync; first auto-selected on desktop.
  const firstRow = listPane.getByRole('button', { name: /Friday cabin plan/ });
  const secondRow = listPane.getByRole('button', { name: /Invoice ready/ });
  await expect(firstRow).toBeVisible();
  await expect(secondRow).toBeVisible();

  await firstRow.click();
  await expect(readingPane.getByRole('heading', { name: 'Friday cabin plan', exact: true })).toBeVisible();
  await expect(readingPane).toContainText('Samira Chen');
  await expect(readingPane).toContainText('samira@studio.example');
  await expect(readingPane).toContainText('To Alice <alice@example.test>');
  await expect(readingPane).toContainText('Cc Devon Ortiz <devon@workshop.example>');
  await expect(readingPane.getByTestId('mail-message-body')).toContainText('We meet at 4:00 PM sharp by the east trailhead.');

  // Manual mode keeps the message unread locally and on the fake IMAP server until clicked.
  await expect(firstRow).toHaveAttribute('data-unread', 'true');
  expect((await fakeMail.messageFlags(first.uid)).flags).not.toContain('\\Seen');

  // Mark read by hand -> updates UI and writes \Seen back to the IMAP server.
  await readingPane.getByRole('button', { name: 'Mark read', exact: true }).click();
  await expect(firstRow).toHaveAttribute('data-unread', 'false');
  await expect.poll(async () => (await fakeMail.messageFlags(first.uid)).flags).toContain('\\Seen');

  // Mark unread by hand -> stays unread and removes \Seen on the IMAP server.
  await readingPane.getByRole('button', { name: 'Mark unread', exact: true }).click();
  await expect(firstRow).toHaveAttribute('data-unread', 'true');
  await expect.poll(async () => (await fakeMail.messageFlags(first.uid)).flags).not.toContain('\\Seen');

  // View original source and headers in the native <dialog>.
  await readingPane.getByRole('button', { name: 'View source', exact: true }).click();
  const dialog = page.getByTestId('mail-source-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('mail-source-headers')).toContainText('X-Outpost-Probe');
  await expect(dialog.getByTestId('mail-source-headers')).toContainText('source-dialog-check');

  await dialog.getByRole('tab', { name: 'Original source', exact: true }).click();
  await expect(dialog.getByTestId('mail-source-raw')).toContainText('X-Outpost-Probe: source-dialog-check');
  await expect(dialog.getByTestId('mail-source-raw')).toContainText('We meet at 4:00 PM sharp');

  await dialog.getByRole('button', { name: 'Close original message', exact: true }).click();
  await expect(dialog).toBeHidden();

  // Switch preference to immediate mark-as-read, reload, and open the second message.
  await setMarkReadDelay(context, origin, 'immediate');
  await page.reload();
  await listPane.getByRole('button', { name: /Invoice ready/ }).click();
  await expect(listPane.getByRole('button', { name: /Invoice ready/ })).toHaveAttribute('data-unread', 'false');
  await expect.poll(async () => (await fakeMail.messageFlags(second.uid)).flags).toContain('\\Seen');

  // Switch preference to short_pause (default) and open the unread first message.
  await setMarkReadDelay(context, origin, 'short_pause');
  await page.reload();
  await listPane.getByRole('button', { name: /Friday cabin plan/ }).click();
  await expect(listPane.getByRole('button', { name: /Friday cabin plan/ })).toHaveAttribute('data-unread', 'false');
  await expect.poll(async () => (await fakeMail.messageFlags(first.uid)).flags).toContain('\\Seen');
});

test('keyset-paginates Inbox with Load more without skipping or repeating rows when new mail arrives', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await setMarkReadDelay(context, origin, 'manual');

  // Seed 52 messages so page 1 (50) has a next_cursor.
  for (let i = 1; i <= 52; i++) {
    const label = String(i).padStart(2, '0');
    await fakeMail.deliverMessage({
      from: `sender${label}@example.test`,
      to: [fakeMail.username],
      subject: `Paged message ${label}`,
      body: `Message body ${label}`,
    });
  }
  const acct = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const loadMore = listPane.getByRole('button', { name: 'Load more messages', exact: true });
  await expect(loadMore).toBeVisible();
  await expect(listPane.locator('.mail-message-row')).toHaveCount(50);

  // Deliver a new message and sync mid-scroll before clicking Load more.
  await fakeMail.deliverMessage({
    from: 'late@example.test',
    to: [fakeMail.username],
    subject: 'Arrived mid-scroll',
    body: 'Brand new message.',
  });
  const syncResp = await context.request.post(origin + `/api/v1/mail/accounts/${acct.id}/sync`, {
    headers: { Origin: origin },
  });
  await expect(syncResp).toBeOK();

  await loadMore.click();
  await expect(loadMore).toBeHidden();

  // Every originally paginated message is present with zero duplicates.
  const ids = await listPane.locator('.mail-message-row').evaluateAll((els) =>
    els.map((el) => el.getAttribute('data-message-id')),
  );
  expect(new Set(ids).size).toBe(ids.length);
  await expect(listPane.getByRole('button', { name: /Paged message 01/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Paged message 02/ })).toBeVisible();
});
