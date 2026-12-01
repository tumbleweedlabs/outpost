import type { BrowserContext, Locator, Page } from '@playwright/test';
import { admin, connectLocalBridgeMailAccount, expect, post, test, type FakeMailServer } from './instance';

type DriveItem = { id: string; name: string; size_bytes: number };
type ShareLink = { id: string; url?: string; permission: string; password_protected: boolean; expires_at?: string | null };

// connect sets Alice up with an account that sends through the fake SMTP
// server at once (no Undo delay).
async function connect(context: BrowserContext, origin: string, fakeMail: FakeMailServer) {
  await post(context, origin, '/auth/setup', admin);
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });
  const prefs = await context.request.get(origin + '/api/v1/me/preferences');
  await expect(await context.request.patch(origin + '/api/v1/me/preferences', {
    headers: { Origin: origin, 'If-Match': prefs.headers().etag! },
    data: { mail_undo_send_seconds: 0 },
  })).toBeOK();
  return account;
}

async function uploadToDrive(context: BrowserContext, origin: string, name: string, data: Buffer) {
  const response = await context.request.post(origin + '/api/v1/drive/items/upload', {
    params: { name },
    headers: { Origin: origin, 'Content-Type': 'application/octet-stream' },
    data,
  });
  await expect(response).toBeOK();
  return await response.json() as DriveItem;
}

async function startMessage(page: Page, subject: string) {
  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();
  await page.keyboard.press('c');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();
  const to = sheet.getByLabel('To', { exact: true });
  await to.fill('bob@example.test');
  await to.press('Enter');
  await expect(sheet.getByRole('list', { name: 'To recipients' })).toContainText('bob@example.test');
  await sheet.getByLabel('Subject', { exact: true }).fill(subject);
  const body = sheet.getByTestId('compose-body');
  await body.click();
  await page.keyboard.type('See below. ');
  return sheet;
}

async function pickItem(dialog: Locator, name: string, confirm: string) {
  await dialog.getByTestId('drive-item-picker-list').getByRole('button', { name, exact: false }).first().click();
  await dialog.getByRole('button', { name: confirm, exact: true }).click();
}

// The one message the fake SMTP server received.
async function sentMessage(fakeMail: FakeMailServer) {
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  return (await fakeMail.smtpMessages())[0]!.data;
}

async function shareLinks(context: BrowserContext, origin: string) {
  const response = await context.request.get(origin + '/api/v1/shares');
  await expect(response).toBeOK();
  return (await response.json() as { items: ShareLink[] }).items;
}

test('attaches a Drive file to a message on the server and sends it', async ({ page, context, origin, fakeMail }) => {
  await connect(context, origin, fakeMail);
  await uploadToDrive(context, origin, 'itinerary.txt', Buffer.from('Day 1: Ridge trail\n'));
  const sheet = await startMessage(page, 'Trip plan');

  await sheet.getByTestId('compose-attach-drive').click();
  const dialog = page.getByTestId('compose-drive-dialog');
  await expect(dialog).toBeVisible();
  await pickItem(dialog, 'itinerary.txt', 'Attach');
  await expect(dialog).toBeHidden();

  const chip = sheet.getByTestId('compose-attachment').filter({ hasText: 'itinerary' });
  await expect(chip).toBeVisible();
  // The copy belongs to the saved draft.
  await expect.poll(async () => {
    const response = await page.request.get('/api/v1/mail/drafts');
    const items = (await response.json() as { items: { subject: string; attachments?: { filename: string }[] }[] }).items;
    return items.find((item) => item.subject === 'Trip plan')?.attachments?.map(({ filename }) => filename);
  }).toEqual(['itinerary.txt']);

  await sheet.getByRole('button', { name: /^Send/ }).click();
  const raw = await sentMessage(fakeMail);
  expect(raw).toMatch(/Content-Disposition: attachment; filename=itinerary\.txt/u);
  expect(raw).not.toContain('/api/v1/');
});

test('inserts a password-protected, expiring Share Link into the message', async ({ page, context, origin, fakeMail }) => {
  await connect(context, origin, fakeMail);
  await uploadToDrive(context, origin, 'maps.pdf', Buffer.from('%PDF-1.4\nmaps\n'));
  const sheet = await startMessage(page, 'Maps');

  await sheet.getByTestId('compose-insert-share-link').click();
  const dialog = page.getByTestId('compose-drive-dialog');
  await pickItem(dialog, 'maps.pdf', 'Continue');
  const form = dialog.getByTestId('compose-share-link-form');
  await form.getByLabel('Expiration').selectOption('7d');
  const password = form.getByLabel('Password (optional)');
  await password.fill('trail-mix-42');
  // The send shortcut typed in the dialog stays there: it must not send
  // the message behind it (which would close the sheet and its dialog).
  await password.press('ControlOrMeta+Enter');
  await form.getByRole('button', { name: 'Insert Share Link' }).click();
  await expect(dialog).toBeHidden();

  const links = await shareLinks(context, origin);
  expect(links).toHaveLength(1);
  const link = links[0]!;
  expect(link.permission).toBe('read');
  expect(link.password_protected).toBe(true);
  expect(link.expires_at).toBeTruthy();
  const anchor = sheet.getByTestId('compose-body').getByRole('link', { name: 'maps.pdf' });
  await expect(anchor).toBeVisible();
  const href = await anchor.getAttribute('href');
  expect(href).toMatch(/\/s\/[^/]+$/u);

  await sheet.getByRole('button', { name: /^Send/ }).click();
  const raw = await sentMessage(fakeMail);
  const token = href!.split('/s/')[1]!;
  expect(raw).toContain(token.slice(0, 20));
});

test.describe('with small limits', () => {
  test.use({ driveMaxSimpleUploadBytes: 10_000, fakeMailSMTPMaxMessageBytes: 10_000 });

  test('offers a Share Link for a Drive file too large to attach', async ({ page, context, origin, fakeMail }) => {
    const account = await connect(context, origin, fakeMail);
    // Testing the connection records what the SMTP server accepts.
    await post(context, origin, `/mail/accounts/${account.id}/test`, {});
    // 9,000 bytes fit Drive's upload limit but take 12,324 in a message.
    await uploadToDrive(context, origin, 'deck.bin', Buffer.alloc(9000, 'd'));
    const sheet = await startMessage(page, 'Deck');

    await sheet.getByTestId('compose-attach-drive').click();
    const dialog = page.getByTestId('compose-drive-dialog');
    await pickItem(dialog, 'deck.bin', 'Attach');
    const offer = dialog.getByTestId('compose-drive-over-limit');
    await expect(offer).toContainText('deck.bin');
    await expect(offer).toContainText('Share Link');
    await expect(sheet.getByTestId('compose-attachment')).toHaveCount(0);

    await offer.getByRole('button', { name: 'Send as Share Link instead' }).click();
    await dialog.getByTestId('compose-share-link-form').getByRole('button', { name: 'Insert Share Link' }).click();
    await expect(dialog).toBeHidden();

    await expect(sheet.getByTestId('compose-body').getByRole('link', { name: 'deck.bin' })).toBeVisible();
    const links = await shareLinks(context, origin);
    expect(links).toHaveLength(1);
    expect(links[0]!.permission).toBe('read');

    await sheet.getByRole('button', { name: /^Send/ }).click();
    const raw = await sentMessage(fakeMail);
    expect(raw).not.toMatch(/filename=deck\.bin/u);
  });
});
