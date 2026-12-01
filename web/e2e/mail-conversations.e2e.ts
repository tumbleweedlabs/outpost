import { admin, connectLocalBridgeMailAccount, expect, post, test, type FakeMailServer } from './instance';

type Context = Parameters<typeof post>[0];

async function setPreferences(context: Context, origin: string, prefs: Record<string, unknown>) {
  const response = await context.request.patch(origin + '/api/v1/me/preferences', {
    data: prefs,
    headers: { Origin: origin },
  });
  await expect(response).toBeOK();
}

function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 3_600_000).toISOString().replace(/\.\d+Z$/, 'Z');
}

// A trip-planning conversation: Samira writes, the User replies from Sent,
// Samira answers. Gmail-style, Samira's first message is also in Archive.
// An unrelated older message sits in the Inbox too.
async function seedTripConversation(fakeMail: FakeMailServer) {
  const me = fakeMail.username;
  const first = {
    from: 'Samira Chen <samira@studio.example>',
    to: [me],
    subject: 'Ridge trip plan',
    body: 'Shall we take the north ridge on Saturday?',
    headers: { 'Message-ID': '<trip-1@studio.example>' },
    date: hoursAgo(3),
    flags: ['\\Seen'],
  };
  await fakeMail.deliverMessage(first);
  await fakeMail.deliverMessage({ ...first, mailbox: 'Archive' });
  await fakeMail.deliverMessage({
    mailbox: 'Sent',
    from: me,
    to: ['samira@studio.example'],
    subject: 'Re: Ridge trip plan',
    body: 'Yes, north ridge works. I will bring the rope.',
    headers: {
      'Message-ID': '<trip-2@outpost.example>',
      'In-Reply-To': '<trip-1@studio.example>',
      References: '<trip-1@studio.example>',
    },
    date: hoursAgo(2),
    flags: ['\\Seen'],
  });
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [me],
    subject: 'Re: Ridge trip plan',
    body: 'Great. See you at the trailhead at seven.',
    headers: {
      'Message-ID': '<trip-3@studio.example>',
      'In-Reply-To': '<trip-2@outpost.example>',
      References: '<trip-1@studio.example> <trip-2@outpost.example>',
    },
    date: hoursAgo(1),
  });
  await fakeMail.deliverMessage({
    from: 'Gear Shop <orders@gear.example>',
    to: [me],
    subject: 'Your headlamp shipped',
    body: 'Tracking number inside.',
    headers: { 'Message-ID': '<order-1@gear.example>' },
    date: hoursAgo(4),
  });
}

test('shows mail from the first sync without a reload', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [fakeMail.username],
    subject: 'First sync arrives',
    body: 'This message comes from the very first sync.',
    headers: { 'Message-ID': '<first-sync@studio.example>' },
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  // Opening Mail starts the first sync. Hold that sync until the list has read the empty
  // database, then hold the list's answer until the sync's events have reached the page, so
  // the list's first answer is out of date by the time it arrives.
  let listRead!: () => void;
  const listHasRead = new Promise<void>((resolve) => (listRead = resolve));
  await page.route(
    (url) => /^\/api\/v1\/mail\/accounts\/[^/]+\/sync$/.test(url.pathname),
    async (route) => {
      await listHasRead;
      await route.continue();
    },
  );
  const inbox = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' }).getByRole('button', { name: /^Inbox\b/ });
  let heldFirstList = false;
  await page.route(
    (url) => url.pathname === '/api/v1/mail/conversations' || url.pathname === '/api/v1/mail/messages',
    async (route) => {
      if (heldFirstList) return route.continue();
      heldFirstList = true;
      const response = await route.fetch();
      listRead();
      await expect(inbox.locator('.mail-nav-count')).toHaveText('1');
      await route.fulfill({ response });
    },
  );

  await page.goto('/mail');
  await expect(page.getByTestId('mail-list-pane').getByRole('button', { name: /First sync arrives/ })).toBeVisible();
});

test('groups a reply thread with the sent reply, newest on top, older read messages folded', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual' });
  await seedTripConversation(fakeMail);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const trip = listPane.getByRole('button', { name: /Ridge trip plan/ });

  // One row for the conversation: three messages, not four, though one is in Inbox and Archive.
  await expect(trip).toBeVisible();
  await expect(trip.locator('.mail-row-count')).toHaveText('3');
  await expect(trip).toHaveAttribute('data-unread', 'true');
  await expect(trip.locator('.mail-row-snippet')).toHaveText(/See you at the trailhead/);
  await expect(listPane.locator('.mail-message-row')).toHaveCount(2);
  await expect(listPane.locator('.mail-message-row').first()).toHaveAccessibleName(/Ridge trip plan/);

  await trip.click();
  await expect(readingPane.getByRole('heading', { name: 'Ridge trip plan', exact: true })).toBeVisible();
  const messages = readingPane.getByRole('list', { name: 'Messages, newest first' }).locator('details');
  await expect(messages).toHaveCount(3);
  // Newest on top and open; the two older read messages are folded to one line.
  await expect(messages.nth(0)).toHaveJSProperty('open', true);
  await expect(messages.nth(0).getByTestId('mail-message-body')).toContainText('See you at the trailhead at seven.');
  await expect(messages.nth(1)).toHaveJSProperty('open', false);
  await expect(messages.nth(1)).toContainText('I will bring the rope.');
  await expect(messages.nth(2)).toHaveJSProperty('open', false);
  await expect(messages.nth(2)).toContainText('north ridge on Saturday');

  // Expand all opens every message and loads each body.
  const expandAll = readingPane.getByRole('button', { name: 'Expand all' });
  await expect(expandAll).toHaveAttribute('aria-expanded', 'false');
  await expandAll.click();
  const collapseAll = readingPane.getByRole('button', { name: 'Collapse all' });
  await expect(collapseAll).toHaveAttribute('aria-expanded', 'true');
  await expect(readingPane.getByTestId('mail-message-body')).toHaveCount(3);
  await expect(messages.nth(1).getByTestId('mail-message-body')).toContainText('Yes, north ridge works.');

  // Opening one message by hand leaves the others as they are.
  await collapseAll.click();
  await expect(readingPane.getByTestId('mail-message-body')).toHaveCount(0);
  await messages.nth(2).locator('summary').click();
  await expect(messages.nth(2).getByTestId('mail-message-body')).toContainText('north ridge on Saturday');
  await expect(readingPane.getByTestId('mail-message-body')).toHaveCount(1);

  // Mark read covers the whole conversation.
  await readingPane.getByRole('button', { name: 'Mark read', exact: true }).click();
  await expect(trip).toHaveAttribute('data-unread', 'false');
});

test('lists one row per message when conversation grouping is off', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });
  await seedTripConversation(fakeMail);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  await expect(listPane.getByRole('button', { name: /Re: Ridge trip plan/ })).toBeVisible();
  // The Inbox holds three messages: the first, Samira's answer and the order.
  await expect(listPane.locator('.mail-message-row')).toHaveCount(3);
  await expect(listPane.locator('.mail-row-count')).toHaveCount(0);

  await listPane.getByRole('button', { name: /Re: Ridge trip plan/ }).click();
  await expect(readingPane.getByRole('heading', { name: 'Re: Ridge trip plan', exact: true })).toBeVisible();
  await expect(readingPane.getByTestId('mail-message-body')).toContainText('See you at the trailhead at seven.');
  await expect(readingPane.locator('details')).toHaveCount(0);
});
