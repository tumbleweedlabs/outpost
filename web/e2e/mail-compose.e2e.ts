import type { BrowserContext, Page } from '@playwright/test';
import { admin, connectLocalBridgeMailAccount, expect, post, test, type FakeMailServer } from './instance';

type Draft = { id: string; subject: string; to: { address: string; name?: string }[]; body_html: string };

async function connectSendingAccount(context: BrowserContext, origin: string, fakeMail: FakeMailServer) {
  await post(context, origin, '/auth/setup', admin);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });
}

async function drafts(page: Page): Promise<Draft[]> {
  const response = await page.request.get('/api/v1/mail/drafts');
  await expect(response).toBeOK();
  return (await response.json() as { items: Draft[] }).items;
}

// The one message the fake SMTP server received.
async function onlySent(fakeMail: FakeMailServer) {
  const messages = await fakeMail.smtpMessages();
  expect(messages).toHaveLength(1);
  return messages[0]!;
}

async function addRecipient(page: Page, label: string, address: string) {
  const input = page.getByTestId('compose-sheet').getByLabel(label, { exact: true });
  await input.fill(address);
  await input.press('Enter');
  await expect(page.getByTestId('compose-sheet').getByRole('list', { name: `${label} recipients` })).toContainText(address);
}

test('writes a rich-text message with the C shortcut and sends it through SMTP', async ({ page, context, origin, fakeMail }) => {
  await connectSendingAccount(context, origin, fakeMail);
  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();

  await page.keyboard.press('c');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText('Personal <alice@example.test>')).toBeVisible();

  // Cc and Bcc stay hidden until asked for.
  await expect(sheet.getByLabel('Cc', { exact: true })).toHaveCount(0);
  await addRecipient(page, 'To', 'Samira Chen <samira@studio.example>');
  await sheet.getByRole('button', { name: 'Bcc', exact: true }).click();
  await addRecipient(page, 'Bcc', 'hidden@example.test');
  await sheet.getByLabel('Subject', { exact: true }).fill('Cabin checklist');

  // Markdown input rules format as you type; there is no raw mode.
  const body = sheet.getByTestId('compose-body');
  await body.click();
  await page.keyboard.type('Bring the **lantern** please');
  await page.keyboard.press('Enter');
  await page.keyboard.type('- rope');
  await expect(body.locator('strong')).toHaveText('lantern');
  await expect(body.locator('ul li')).toHaveText('rope');

  // The sheet stays open, with what was typed, on another pillar.
  await page.getByTestId('nav-drive').click();
  await expect(page.getByRole('heading', { name: 'Drive', level: 1, exact: true })).toBeVisible();
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Cabin checklist');
  await page.getByTestId('nav-mail').click();

  // Minimize hides the form and stores the draft.
  await sheet.getByRole('button', { name: 'Minimize', exact: true }).click();
  await expect(sheet.getByLabel('Subject', { exact: true })).toBeHidden();
  await expect.poll(async () => (await drafts(page)).map(({ subject }) => subject)).toEqual(['Cabin checklist']);
  await sheet.getByRole('button', { name: 'Restore', exact: true }).click();
  await sheet.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'expanded');

  await body.click();
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');

  // What the SMTP server received: both recipients on the envelope, Bcc kept
  // out of the headers, and an HTML part beside a plain-text one.
  const sent = await onlySent(fakeMail);
  expect(sent.from).toBe('alice@example.test');
  expect(sent.to.sort()).toEqual(['hidden@example.test', 'samira@studio.example']);
  expect(sent.data).toContain('Subject: Cabin checklist');
  expect(sent.data).toMatch(/^To: "?Samira Chen"? <samira@studio\.example>/mu);
  expect(sent.data).not.toContain('hidden@example.test');
  expect(sent.data).toContain('multipart/alternative');
  expect(sent.data).toContain('Bring the lantern please');
  expect(sent.data).toMatch(/<strong>lantern<\/strong>/u);
  expect(await drafts(page)).toEqual([]);
});

test('keeps one draft open at a time, discards a draft, and checks recipients before sending', async ({ page, context, origin, fakeMail }) => {
  await connectSendingAccount(context, origin, fakeMail);
  await page.goto('/mail');
  const sheet = page.getByTestId('compose-sheet');

  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  await sheet.getByLabel('Subject', { exact: true }).fill('First idea');

  // Starting another message stores the open one first.
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('');
  await expect.poll(async () => (await drafts(page)).map(({ subject }) => subject)).toEqual(['First idea']);

  // Recipients are checked before anything is sent.
  await sheet.getByLabel('Subject', { exact: true }).fill('Second idea');
  await sheet.getByRole('button', { name: /^Send/ }).click();
  await expect(sheet.locator('.compose-status')).toHaveText('Add at least one recipient.');
  await addRecipient(page, 'To', 'not-an-address');
  await sheet.getByRole('button', { name: /^Send/ }).click();
  await expect(sheet.locator('.compose-status')).toHaveText('not-an-address is not an email address.');

  // Close stores it; Discard deletes it.
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect.poll(async () => (await drafts(page)).map(({ subject }) => subject).sort()).toEqual(['First idea', 'Second idea']);

  await page.keyboard.press('c');
  await sheet.getByLabel('Subject', { exact: true }).fill('Throwaway');
  await sheet.getByRole('button', { name: 'Minimize', exact: true }).click();
  await expect.poll(async () => (await drafts(page)).length).toBe(3);
  await sheet.getByRole('button', { name: 'Restore', exact: true }).click();
  await sheet.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect.poll(async () => (await drafts(page)).map(({ subject }) => subject).sort()).toEqual(['First idea', 'Second idea']);
  expect(await fakeMail.smtpMessages()).toEqual([]);
});

test('pops a draft out into its own window and sends it from there', async ({ page, context, origin, fakeMail }) => {
  await connectSendingAccount(context, origin, fakeMail);
  await page.goto('/mail');
  const sheet = page.getByTestId('compose-sheet');

  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  await addRecipient(page, 'To', 'devon@workshop.example');
  await sheet.getByLabel('Subject', { exact: true }).fill('Popped out');

  const opened = context.waitForEvent('page');
  await sheet.getByRole('button', { name: 'Pop out', exact: true }).click();
  const popup = await opened;
  await expect(sheet).toHaveCount(0);
  await expect(popup).toHaveURL(/\/compose\/drf_/u);

  const windowSheet = popup.getByTestId('compose-sheet');
  await expect(windowSheet.getByLabel('Subject', { exact: true })).toHaveValue('Popped out');
  await expect(windowSheet.getByRole('list', { name: 'To recipients' })).toContainText('devon@workshop.example');
  await windowSheet.getByTestId('compose-body').click();
  await popup.keyboard.type('Sent from its own window.');

  const closed = popup.waitForEvent('close');
  await windowSheet.getByRole('button', { name: /^Send/ }).click();
  await closed;

  // The tab that opened it hears about the send.
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');
  const sent = await onlySent(fakeMail);
  expect(sent.to).toEqual(['devon@workshop.example']);
  expect(sent.data).toContain('Sent from its own window.');
  expect(await drafts(page)).toEqual([]);
});
