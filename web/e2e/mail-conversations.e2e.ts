import { admin, connectLocalBridgeMailAccount, connectSendingAccount, expect, hoursAgo, post, setPreferences, test, type FakeMailServer } from './instance';

test.use({ preSeedAdmin: true });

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
  let firstListAnswered!: () => void;
  const firstListHasAnswered = new Promise<void>((resolve) => (firstListAnswered = resolve));
  await page.route(
    (url) => url.pathname === '/api/v1/mail/conversations' || url.pathname === '/api/v1/mail/messages',
    async (route) => {
      if (heldFirstList) return route.continue();
      heldFirstList = true;
      const response = await route.fetch();
      listRead();
      await expect(inbox.locator('.mail-nav-count')).toHaveText('1');
      await route.fulfill({ response });
      firstListAnswered();
    },
  );

  await page.goto('/mail');
  // The message can show from a later list before the held answer lands. Wait for the held
  // answer, so the check below proves the out-of-date answer did not replace the list.
  await firstListHasAnswered;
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

test('renders saved reply drafts as cards at the top of the open conversation with resume and discard', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual' });
  await seedTripConversation(fakeMail);
  // Also deliver an unowned remote IMAP reply draft started on another device.
  await fakeMail.deliverMessage({
    mailbox: 'Drafts',
    from: fakeMail.username,
    to: ['Samira Chen <samira@studio.example>'],
    subject: 'Re: Ridge trip plan',
    body: 'Remote phone draft: bringing extra headlamps.',
    headers: {
      'Message-ID': '<trip-remote-draft@phone.example>',
      'In-Reply-To': '<trip-3@studio.example>',
      References: '<trip-1@studio.example> <trip-2@outpost.example> <trip-3@studio.example>',
    },
    date: hoursAgo(0.5),
    flags: ['\\Draft', '\\Seen'],
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const trip = listPane.getByRole('button', { name: /Ridge trip plan/ });
  await expect(trip).toBeVisible();
  await trip.click();
  await expect(readingPane.getByRole('heading', { name: 'Ridge trip plan', exact: true })).toBeVisible();

  // Draft messages are excluded from the message list and rendered as draft cards above it.
  const messageList = readingPane.getByRole('list', { name: 'Messages, newest first' });
  await expect(messageList.locator('details')).toHaveCount(3);

  const draftCards = readingPane.getByTestId('mail-thread-draft-card');
  await expect(draftCards).toHaveCount(1);
  const remoteCard = draftCards.first();
  await expect(remoteCard).toContainText('Draft');
  await expect(remoteCard).toContainText('Samira Chen');
  await expect(remoteCard).toContainText('Remote phone draft: bringing extra headlamps.');

  // Draft cards render above the newest received message in the conversation.
  const cardBox = await remoteCard.boundingBox();
  const listBox = await messageList.boundingBox();
  expect(cardBox).not.toBeNull();
  expect(listBox).not.toBeNull();
  expect(cardBox!.y).toBeLessThan(listBox!.y);

  // Resume editing the remote IMAP draft promotes it, hides its card, and opens the inline composer.
  await remoteCard.getByRole('button', { name: 'Resume editing', exact: true }).click();
  const inlineSheet = readingPane.getByTestId('compose-sheet');
  await expect(inlineSheet).toBeVisible();
  await expect(inlineSheet.getByTestId('compose-body')).toContainText('Remote phone draft: bringing extra headlamps.');
  await expect(draftCards).toHaveCount(0);

  // Edit the draft and close the inline composer: it saves and reappears as a local draft card.
  await inlineSheet.getByTestId('compose-body').click();
  await page.keyboard.type(' Count me in for seven.');
  await inlineSheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(inlineSheet).toHaveCount(0);

  await expect(draftCards).toHaveCount(1);
  const localCard = draftCards.first();
  await expect(localCard).toHaveAttribute('data-draft-kind', 'draft');
  await expect(localCard).toContainText('Draft');
  await expect(localCard).toContainText('Count me in for seven.');

  // Resume editing the local drf_ draft hides the card and reopens the inline composer.
  await localCard.getByRole('button', { name: 'Resume editing', exact: true }).click();
  await expect(inlineSheet).toBeVisible();
  await expect(inlineSheet.getByTestId('compose-body')).toContainText('Count me in for seven.');
  await expect(draftCards).toHaveCount(0);

  // Closing restores the card; Discard removes it cleanly.
  await inlineSheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(inlineSheet).toHaveCount(0);
  await expect(draftCards).toHaveCount(1);
  await draftCards.first().getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(draftCards).toHaveCount(0);
});

test('bumps threads with saved drafts in Inbox with halftone/italic styling and preserves drafts on triage', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  const me = fakeMail.username;
  await fakeMail.deliverMessage({
    from: 'Alex Rivera <alex@studio.example>',
    to: [me],
    subject: 'Older bumped conversation',
    body: 'Can we move the rehearsal to Thursday?',
    headers: { 'Message-ID': '<bump-older@studio.example>' },
    date: hoursAgo(6),
    flags: ['\\Seen'],
  });
  await fakeMail.deliverMessage({
    from: 'Morgan Diaz <morgan@studio.example>',
    to: [me],
    subject: 'Newer quiet conversation',
    body: 'Sending over the updated schedule.',
    headers: { 'Message-ID': '<bump-newer@studio.example>' },
    date: hoursAgo(2),
    flags: ['\\Seen'],
  });
  const acct = await connectSendingAccount(context, origin, fakeMail);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual' });

  // Also create a standalone new-message draft: it must stay strictly in Drafts, never in Inbox.
  const standaloneRes = await page.request.post(`${origin}/api/v1/mail/drafts`, {
    headers: { Origin: origin },
    data: {
      account_id: acct.id,
      subject: 'Standalone draft only',
      body_html: '<p>Not linked to any Inbox thread.</p>',
    },
  });
  await expect(standaloneRes).toBeOK();

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');

  const olderRow = listPane.getByRole('button', { name: /Older bumped conversation/ });
  const newerRow = listPane.getByRole('button', { name: /Newer quiet conversation/ });
  await expect(olderRow).toBeVisible();
  await expect(newerRow).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Standalone draft only/ })).toHaveCount(0);

  // Initially the newer conversation sits above the older one, and neither has draft styling.
  await expect(olderRow).not.toHaveAttribute('data-has-draft', 'true');
  await expect(newerRow).not.toHaveAttribute('data-has-draft', 'true');
  const initialOlderBox = (await olderRow.boundingBox())!;
  const initialNewerBox = (await newerRow.boundingBox())!;
  expect(initialNewerBox.y).toBeLessThan(initialOlderBox.y);

  // Open the older conversation, write a reply draft, wait for it to save, and close compose.
  await olderRow.click();
  await expect(readingPane.getByRole('heading', { name: 'Older bumped conversation', exact: true })).toBeVisible();
  await readingPane.getByRole('button', { name: 'Reply', exact: true }).click();
  const inlineSheet = readingPane.getByTestId('compose-sheet');
  await expect(inlineSheet).toBeVisible();
  await inlineSheet.getByTestId('compose-body').click();
  await page.keyboard.type('Draft bump: Thursday evening works great.');
  await inlineSheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(inlineSheet).toHaveCount(0);

  // The older conversation updates live in Inbox as ONE row with data-has-draft="true",
  // italic Draft indicator, italic draft snippet, and bumps above the newer conversation.
  await expect(olderRow).toHaveAttribute('data-has-draft', 'true');
  await expect(listPane.locator('[data-has-draft="true"]')).toHaveCount(1);
  await expect(olderRow.locator('.mail-row-draft-indicator')).toContainText('Draft');
  await expect(olderRow.locator('.mail-row-snippet')).toContainText('Draft bump: Thursday evening works great.');

  const styles = await olderRow.evaluate((btn) => {
    const indicator = btn.querySelector('.mail-row-draft-indicator');
    const snippet = btn.querySelector('.mail-row-snippet');
    const li = btn.closest('li.mail-row-item');
    return {
      indicatorFontStyle: indicator ? getComputedStyle(indicator).fontStyle : '',
      snippetFontStyle: snippet ? getComputedStyle(snippet).fontStyle : '',
      hasRowItem: Boolean(li),
    };
  });
  expect(styles.indicatorFontStyle).toBe('italic');
  expect(styles.snippetFontStyle).toBe('italic');
  expect(styles.hasRowItem).toBe(true);

  await expect(async () => {
    const bumpedOlderBox = await olderRow.boundingBox();
    const bumpedNewerBox = await newerRow.boundingBox();
    expect(bumpedOlderBox).not.toBeNull();
    expect(bumpedNewerBox).not.toBeNull();
    expect(bumpedOlderBox!.y).toBeLessThan(bumpedNewerBox!.y);
  }).toPass();

  // Archiving the conversation removes it from Inbox while leaving the saved draft intact in Drafts.
  await readingPane.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(olderRow).toHaveCount(0);

  await page.getByTestId('mail-sidebar').getByRole('button', { name: /^Drafts\b/u }).first().click();
  const draftsView = page.getByTestId('mail-drafts-view');
  await expect(draftsView.getByText('Draft bump: Thursday evening works great.')).toBeVisible();
  await expect(draftsView.getByText('Standalone draft only')).toBeVisible();
});
