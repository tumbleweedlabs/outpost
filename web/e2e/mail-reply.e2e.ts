import type { BrowserContext, Page } from '@playwright/test';
import { admin, composeRecipients, connectLocalBridgeMailAccount, connectSendingAccount, expect, hoursAgo, post, setPreferences, test, type FakeMailServer } from './instance';

test.use({ preSeedAdmin: true });

// Samira writes to the User and Carol, copying Dave.
async function seedPlans(fakeMail: FakeMailServer) {
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [fakeMail.username, 'carol@example.test'],
    subject: 'Ridge trip plan',
    body: 'Shall we take the north ridge on Saturday?',
    headers: {
      Cc: 'dave@example.test',
      'Message-ID': '<ridge-2@studio.example>',
      'In-Reply-To': '<ridge-1@studio.example>',
      References: '<ridge-1@studio.example>',
    },
  });
}

async function openPlans(page: Page) {
  await page.goto('/mail');
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Ridge trip plan/ }).click();
  const reading = page.getByTestId('mail-reading-pane');
  await expect(reading.getByRole('heading', { name: 'Ridge trip plan', exact: true })).toBeVisible();
  return reading;
}

async function groupConversations(context: BrowserContext, origin: string, on: boolean) {
  await setPreferences(context, origin, { mail_conversation_grouping: on });
}

test('replies to everyone inline with A, quoting the original collapsed, and threads the reply', async ({ page, context, origin, fakeMail }) => {
  await seedPlans(fakeMail);
  await connectSendingAccount(context, origin, fakeMail);
  const reading = await openPlans(page);

  await page.keyboard.press('a');
  const sheet = reading.getByTestId('compose-sheet');
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  // Inline right below the message it answers, from the account that received it.
  await expect(reading.locator('details.mail-conversation-message[open] + .compose-sheet[data-view="inline"]')).toHaveCount(1);
  await expect(sheet.getByTestId('compose-from')).toHaveText(/<alice@example\.test>$/u);
  await expect(composeRecipients(page, 'To')).toContainText('samira@studio.example');
  await expect(composeRecipients(page, 'Cc')).toContainText('carol@example.test');
  await expect(composeRecipients(page, 'Cc')).toContainText('dave@example.test');
  await expect(composeRecipients(page, 'Cc')).not.toContainText(fakeMail.username);
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Re: Ridge trip plan');
  // The cursor starts in the body.
  await expect(sheet.getByTestId('compose-body')).toBeFocused();

  // The quote is folded below the reply until asked for.
  const quote = sheet.locator('details.compose-quote');
  await expect(quote).toHaveJSProperty('open', false);
  await quote.getByText('Show quoted text').click();
  await expect(sheet.getByTestId('compose-quote')).toContainText('Shall we take the north ridge on Saturday?');
  await expect(sheet.getByTestId('compose-quote')).toContainText('Samira Chen <samira@studio.example> wrote:');

  await sheet.getByTestId('compose-body').click();
  await page.keyboard.type('Saturday works for me.');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');

  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.to.sort()).toEqual(['carol@example.test', 'dave@example.test', 'samira@studio.example']);
  expect(sent!.data).toContain('Subject: Re: Ridge trip plan');
  expect(sent!.data).toMatch(/^In-Reply-To: <ridge-2@studio\.example>/mu);
  expect(sent!.data).toMatch(/^References: <ridge-1@studio\.example> <ridge-2@studio\.example>/mu);
  expect(sent!.data).toContain('Saturday works for me.');
  expect(sent!.data).toContain('> Shall we take the north ridge on Saturday?');

  // Once Sent syncs, the reply joins the conversation.
  await expect(reading.getByRole('list', { name: 'Messages, newest first' }).locator('details')).toHaveCount(2);
});

test('forwards with F, quotes inline, and keeps the reply when leaving the conversation', async ({ page, context, origin, fakeMail }) => {
  await seedPlans(fakeMail);
  await fakeMail.deliverMessage({
    from: 'Gear Shop <orders@gear.example>',
    to: [fakeMail.username],
    subject: 'Your headlamp shipped',
    body: 'Tracking number inside.',
    headers: { 'Message-ID': '<order-1@gear.example>' },
  });
  await connectSendingAccount(context, origin, fakeMail);
  const reading = await openPlans(page);

  await page.keyboard.press('f');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Fwd: Ridge trip plan');
  // A forward starts with nobody, the cursor in To.
  await expect(composeRecipients(page, 'To')).not.toContainText('@');
  await expect(sheet.getByLabel('To', { exact: true })).toBeFocused();
  // A forward shows what it carries.
  await expect(sheet.locator('details.compose-quote')).toHaveJSProperty('open', true);
  await expect(sheet.getByTestId('compose-quote')).toContainText('Forwarded message');

  // Quote inline moves the original into the body to answer point by point.
  await sheet.getByRole('button', { name: 'Quote inline', exact: true }).click();
  await expect(sheet.locator('details.compose-quote')).toHaveCount(0);
  await expect(sheet.getByTestId('compose-body')).toContainText('Shall we take the north ridge on Saturday?');
  const to = sheet.getByLabel('To', { exact: true });
  await to.fill('frank@example.test');
  await to.press('Enter');

  // Leaving the conversation keeps the forward, docked.
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Your headlamp shipped/ }).click();
  await expect(reading.getByRole('heading', { name: 'Your headlamp shipped', exact: true })).toBeVisible();
  await expect(sheet).not.toHaveAttribute('data-view', 'inline');
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Fwd: Ridge trip plan');
  await expect(composeRecipients(page, 'To')).toContainText('frank@example.test');

  // Coming back puts it inline again, as it was.
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Ridge trip plan/ }).click();
  await expect(reading.getByRole('heading', { name: 'Ridge trip plan', exact: true })).toBeVisible();
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Fwd: Ridge trip plan');
  await expect(composeRecipients(page, 'To')).toContainText('frank@example.test');
  await expect(sheet.getByTestId('compose-body')).toContainText('Shall we take the north ridge on Saturday?');

  await sheet.getByRole('button', { name: /^Send/ }).click();
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.to).toEqual(['frank@example.test']);
  expect(sent!.data).toContain('Subject: Fwd: Ridge trip plan');
  expect(sent!.data).toContain('Forwarded message');
  expect(sent!.data).toContain('Shall we take the north ridge on Saturday?');
  expect(sent!.data).not.toMatch(/^In-Reply-To:/mu);
});

test('opens a reply right below the message it answers, both in view, and keeps it when the User leaves and comes back', async ({ page, context, origin, fakeMail }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const paragraphs = Array.from({ length: 12 }, (_, i) => `Day ${i + 1}: we walk the ridge and camp by the lake.`).join('\n\n');
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [fakeMail.username],
    subject: 'Ridge trip plan',
    body: `Here is the whole route.\n\n${paragraphs}\n\nWhich day suits you?`,
    headers: { 'Message-ID': '<ridge-1@studio.example>' },
    date: hoursAgo(5),
  });
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [fakeMail.username],
    subject: 'Re: Ridge trip plan',
    body: 'Also: the north ridge needs crampons.',
    headers: { 'Message-ID': '<ridge-2@studio.example>', 'In-Reply-To': '<ridge-1@studio.example>', References: '<ridge-1@studio.example>' },
    date: hoursAgo(1),
  });
  await fakeMail.deliverMessage({
    from: 'Gear Shop <orders@gear.example>',
    to: [fakeMail.username],
    subject: 'Your headlamp shipped',
    body: 'Tracking number inside.',
    headers: { 'Message-ID': '<order-1@gear.example>' },
  });
  await connectSendingAccount(context, origin, fakeMail);
  const reading = await openPlans(page);
  const older = reading.locator('details.mail-conversation-message').nth(1);
  // Both are unread, so both start open.
  await expect(older.getByText('Which day suits you?')).toBeVisible();

  // Reply on the older message opens below it, with the end of what it says
  // still on screen.
  await older.getByRole('button', { name: 'Reply', exact: true }).click();
  const sheet = reading.getByTestId('compose-sheet');
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(reading.locator('details.mail-conversation-message').nth(1).locator('+ .compose-sheet')).toHaveCount(1);
  await expect(sheet.getByTestId('compose-body')).toBeFocused();
  await expect(sheet.getByTestId('compose-body')).toBeInViewport();
  await expect(older.getByText('Which day suits you?')).toBeInViewport();
  await page.keyboard.type('Day 3 suits me.');

  // Leaving docks it with what was typed.
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Your headlamp shipped/ }).click();
  await expect(reading.getByRole('heading', { name: 'Your headlamp shipped', exact: true })).toBeVisible();
  const docked = page.getByTestId('compose-sheet');
  await expect(docked).not.toHaveAttribute('data-view', 'inline');
  await expect(docked.getByTestId('compose-body')).toContainText('Day 3 suits me.');
  await docked.getByTestId('compose-body').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' Bring tea.');

  // Coming back puts it inline below the same message, with everything typed.
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Ridge trip plan/ }).click();
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(reading.locator('details.mail-conversation-message').nth(1).locator('+ .compose-sheet')).toHaveCount(1);
  await expect(sheet.getByTestId('compose-body')).toContainText('Day 3 suits me. Bring tea.');
  await expect(page.getByTestId('compose-sheet')).toHaveCount(1);

  await sheet.getByRole('button', { name: /^Send/ }).click();
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.data).toMatch(/^In-Reply-To: <ridge-1@studio\.example>/mu);
  expect(sent!.data).toContain('Day 3 suits me. Bring tea.');
});

test('replies inline with R when conversation grouping is off', async ({ page, context, origin, fakeMail }) => {
  await seedPlans(fakeMail);
  await connectSendingAccount(context, origin, fakeMail);
  await groupConversations(context, origin, false);
  const reading = await openPlans(page);

  await page.keyboard.press('r');
  const sheet = reading.getByTestId('compose-sheet');
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(composeRecipients(page, 'To')).toContainText('samira@studio.example');
  await expect(sheet.getByTestId('compose-body')).toBeFocused();
  await page.keyboard.type('See you there.');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');

  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.to).toEqual(['samira@studio.example']);
  expect(sent!.data).toMatch(/^In-Reply-To: <ridge-2@studio\.example>/mu);
});

test('keeps an inline reply in place when Mail moves from All Inboxes to the Inbox by itself', async ({ page, context, origin, fakeMail }) => {
  await seedPlans(fakeMail);
  await connectSendingAccount(context, origin, fakeMail);
  // Until the first sync has listed the folders, Mail opens on All Inboxes.
  let showFolders = false;
  await page.route((url) => url.pathname === '/api/v1/mail/folders', async (route) => {
    if (showFolders) return route.continue();
    return route.fulfill({ json: { items: [] } });
  });
  const reading = await openPlans(page);
  const inbox = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' }).getByRole('button', { name: /^Inbox\b/ });
  await expect(inbox).toHaveCount(0);

  await page.keyboard.press('r');
  const sheet = reading.getByTestId('compose-sheet');
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(sheet.getByTestId('compose-body')).toBeFocused();
  await page.keyboard.type('Count me in.');

  // The folders arrive and Mail switches to the account's Inbox on its own.
  showFolders = true;
  await page.getByRole('button', { name: 'Sync now' }).click();
  await expect(inbox).toHaveAttribute('aria-current', 'page');

  // The conversation and the reply being written stay where they were.
  await expect(reading.getByRole('heading', { name: 'Ridge trip plan', exact: true })).toBeVisible();
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(sheet.getByTestId('compose-body')).toContainText('Count me in.');
  await expect(page.getByTestId('compose-sheet')).toHaveCount(1);
});

test('turns reply off, saying why, when no account can send', async ({ page, context, origin, fakeMail }) => {
  await seedPlans(fakeMail);
  await // An account with no outgoing server: nothing can send.
  await post(context, origin, '/auth/setup', admin);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  const reading = await openPlans(page);

  for (const name of ['Reply', 'Reply all', 'Forward']) {
    const button = reading.getByRole('button', { name, exact: true }).first();
    await expect(button).toBeDisabled();
    await expect(button).toHaveAccessibleDescription('No account can send mail');
  }
  await page.keyboard.press('r');
  await expect(page.getByTestId('compose-sheet')).toHaveCount(0);
});

test('undoes an inline reply back into its conversation, and docks it if the user moved on', async ({ page, context, origin, fakeMail }) => {
  await seedPlans(fakeMail);
  await fakeMail.deliverMessage({
    from: 'Gear Shop <orders@gear.example>',
    to: [fakeMail.username],
    subject: 'Your headlamp shipped',
    body: 'Tracking number inside.',
    headers: { 'Message-ID': '<order-1@gear.example>' },
  });
  await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: 30 });
  const reading = await openPlans(page);
  const notice = page.getByTestId('compose-notice');

  await page.keyboard.press('r');
  const inlineSheet = reading.getByTestId('compose-sheet');
  await expect(inlineSheet).toHaveAttribute('data-view', 'inline');
  await expect(inlineSheet.getByTestId('compose-body')).toBeFocused();
  await page.keyboard.type('Wait, check the map first.');
  await page.keyboard.press('ControlOrMeta+Enter');

  // Sending closes the inline reply and shows the Undo countdown.
  await expect(inlineSheet).toHaveCount(0);
  await expect(notice).toContainText(/Sending in \d+s/u);
  await notice.getByTestId('send-undo').click();

  // Still on the same conversation: Undo reopens it inline with quote and body.
  await expect(notice).toHaveCount(0);
  await expect(inlineSheet).toHaveAttribute('data-view', 'inline');
  await expect(inlineSheet.getByRole('heading', { name: 'Reply', exact: true })).toBeVisible();
  await expect(inlineSheet.getByTestId('compose-body')).toContainText('Wait, check the map first.');
  await expect(inlineSheet.locator('details.compose-quote')).toHaveJSProperty('open', false);
  expect(await fakeMail.smtpMessages()).toEqual([]);

  // Send again, move to another conversation, then Undo: it reopens docked.
  await inlineSheet.getByTestId('compose-body').click();
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(inlineSheet).toHaveCount(0);
  await expect(notice).toContainText(/Sending in \d+s/u);
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Your headlamp shipped/ }).click();
  await expect(reading.getByRole('heading', { name: 'Your headlamp shipped', exact: true })).toBeVisible();

  await notice.getByTestId('send-undo').click();
  await expect(notice).toHaveCount(0);
  const dockedSheet = page.getByTestId('compose-sheet');
  await expect(dockedSheet).toHaveAttribute('data-view', 'docked');
  await expect(dockedSheet.getByTestId('compose-body')).toContainText('Wait, check the map first.');
  await expect(dockedSheet.locator('details.compose-quote')).toHaveCount(1);

  // Sending the undone reply still threads with the original conversation.
  await dockedSheet.getByRole('button', { name: /^Send/ }).click();
  await notice.getByTestId('send-now').click();
  await expect(notice).toContainText('Message sent');
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.to).toEqual(['samira@studio.example']);
  expect(sent!.data).toMatch(/^In-Reply-To: <ridge-2@studio\.example>/mu);
  expect(sent!.data).toMatch(/^References: <ridge-1@studio\.example> <ridge-2@studio\.example>/mu);
  expect(sent!.data).toContain('Wait, check the map first.');
  expect(sent!.data).toContain('> Shall we take the north ridge on Saturday?');
});

test('replies to an older message in a conversation from that message’s own Reply button', async ({ page, context, origin, fakeMail }) => {
  await fakeMail.deliverMessage({
    from: 'Devon Ortiz <devon@workshop.example>',
    to: [fakeMail.username],
    subject: 'Ridge trip plan',
    body: 'I can drive on Saturday.',
    headers: { 'Message-ID': '<ridge-1@studio.example>' },
    date: hoursAgo(2),
  });
  await seedPlans(fakeMail);
  await connectSendingAccount(context, origin, fakeMail);
  const reading = await openPlans(page);
  const messages = reading.getByRole('list', { name: 'Messages, newest first' }).locator('details');
  await expect(messages).toHaveCount(2);

  // Both are unread, so both are open, each with its own Reply.
  const older = messages.nth(1);
  await expect(older.getByRole('button', { name: 'Reply', exact: true })).toBeVisible();
  await older.getByRole('button', { name: 'Reply', exact: true }).click();

  const sheet = reading.getByTestId('compose-sheet');
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(composeRecipients(page, 'To')).toContainText('devon@workshop.example');
  await expect(composeRecipients(page, 'To')).not.toContainText('samira@studio.example');
});
