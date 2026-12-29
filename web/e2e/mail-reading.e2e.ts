import {
  admin,
  connectLocalBridgeMailAccount,
  expect,
  hoursAgo,
  post,
  setPreferences,
  test,
} from './instance';

test.use({ preSeedAdmin: true });

async function setMarkReadDelay(
  context: Parameters<typeof post>[0],
  origin: string,
  delay: 'short_pause' | 'immediate' | 'manual',
) {
  await setPreferences(context, origin, { mail_mark_read_delay: delay });
}

test('syncs INBOX, reads plain-text body and metadata, writes read state back to IMAP, and shows original source', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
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
  await expect(
    readingPane.getByRole('heading', { name: 'Friday cabin plan', exact: true }),
  ).toBeVisible();
  // Line 1: the name with its address beside it, each once. Line 2: who
  // else got it, by name.
  const sender = readingPane.locator(
    'details.mail-conversation-message > summary .mail-conversation-from',
  );
  await expect(sender).toContainText('Samira Chen');
  await expect(sender).toContainText('samira@studio.example');
  await expect(sender.getByText('samira@studio.example')).toHaveCount(1);
  const recipients = readingPane.getByRole('button', { name: 'to me · cc Devon Ortiz' });
  await expect(recipients).toBeVisible();
  await expect(readingPane).not.toContainText('alice@example.test');
  // One click shows every address and the full date.
  await recipients.click();
  const details = page.getByTestId('mail-message-details');
  await expect(details).toContainText('Samira Chen <samira@studio.example>');
  await expect(details).toContainText('Alice <alice@example.test>');
  await expect(details).toContainText('Devon Ortiz <devon@workshop.example>');
  await expect(details.locator('dt')).toHaveText(['From', 'To', 'Cc', 'Date']);
  await page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);
  await expect(readingPane.getByTestId('mail-message-body')).toContainText(
    'We meet at 4:00 PM sharp by the east trailhead.',
  );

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
  await expect
    .poll(async () => (await fakeMail.messageFlags(first.uid)).flags)
    .not.toContain('\\Seen');

  // View original source lives strictly in the ⋯ overflow menu and opens the native <dialog>.
  await expect(readingPane.getByRole('button', { name: 'View source', exact: true })).toHaveCount(
    0,
  );
  await readingPane.getByRole('button', { name: 'More actions', exact: true }).click();
  await page.getByRole('menu').getByRole('menuitem', { name: 'View source', exact: true }).click();
  const dialog = page.getByTestId('mail-source-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('mail-source-headers')).toContainText('X-Outpost-Probe');
  await expect(dialog.getByTestId('mail-source-headers')).toContainText('source-dialog-check');

  await dialog.getByRole('tab', { name: 'Original source', exact: true }).click();
  await expect(dialog.getByTestId('mail-source-raw')).toContainText(
    'X-Outpost-Probe: source-dialog-check',
  );
  await expect(dialog.getByTestId('mail-source-raw')).toContainText('We meet at 4:00 PM sharp');

  await dialog.getByRole('button', { name: 'Close original message', exact: true }).click();
  await expect(dialog).toBeHidden();

  // Switch preference to immediate mark-as-read, reload, and open the second message.
  await setMarkReadDelay(context, origin, 'immediate');
  await page.reload();
  await listPane.getByRole('button', { name: /Invoice ready/ }).click();
  await expect(listPane.getByRole('button', { name: /Invoice ready/ })).toHaveAttribute(
    'data-unread',
    'false',
  );
  await expect
    .poll(async () => (await fakeMail.messageFlags(second.uid)).flags)
    .toContain('\\Seen');

  // Switch preference to short_pause (default) and open the unread first message.
  await setMarkReadDelay(context, origin, 'short_pause');
  await page.reload();
  await listPane.getByRole('button', { name: /Friday cabin plan/ }).click();
  await expect(listPane.getByRole('button', { name: /Friday cabin plan/ })).toHaveAttribute(
    'data-unread',
    'false',
  );
  await expect.poll(async () => (await fakeMail.messageFlags(first.uid)).flags).toContain('\\Seen');
});

test('leaves mail unread until the User opens it: nothing opens on arrival, after Archive or on j/k', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const subjects = [
    'Alder report',
    'Beech notes',
    'Cedar invoice',
    'Dogwood estimate',
    'Elm schedule',
  ];
  for (const [index, subject] of subjects.entries()) {
    await fakeMail.deliverMessage({
      from: 'Rowan Park <rowan@grove.example>',
      to: [fakeMail.username],
      subject,
      body: `About the ${subject.toLowerCase()}.`,
      headers: { 'Message-ID': `<unread-${index}@grove.example>` },
      date: hoursAgo(index + 1),
    });
  }
  await setMarkReadDelay(context, origin, 'short_pause');
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  // The mark-read pause runs on a clock the test moves, so "nothing happened"
  // is checked after the pause has passed, not after a sleep.
  await page.clock.install();
  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const openRow = listPane.locator('.mail-message-row[aria-current="true"]');
  await expect(listPane.locator('.mail-message-row')).toHaveCount(5);

  // Nothing opens on arrival.
  await expect(readingPane.getByRole('heading', { name: 'Select a message' })).toBeVisible();
  await expect(openRow).toHaveCount(0);

  // A click opens a message on purpose: it is read after the pause.
  await row('Alder report').click();
  await expect(openRow).toContainText('Alder report');
  await page.clock.fastForward(2_000);
  await expect(row('Alder report')).toHaveAttribute('data-unread', 'false');

  // Archiving three in a row opens each next message, but leaves it unread.
  for (const next of ['Beech notes', 'Cedar invoice', 'Dogwood estimate']) {
    await page.keyboard.press('e');
    await expect(openRow).toContainText(next);
    await expect(readingPane.getByRole('heading', { name: next })).toBeVisible();
    await page.clock.fastForward(2_000);
  }
  await expect(listPane.locator('.mail-message-row')).toHaveCount(2);

  // Skimming with j/k changes no read state.
  await page.keyboard.press('j');
  await expect(openRow).toContainText('Elm schedule');
  await page.clock.fastForward(2_000);
  await page.keyboard.press('k');
  await expect(openRow).toContainText('Dogwood estimate');
  await page.clock.fastForward(5_000);

  // A message opened on purpose after all that is marked read, and the skimmed
  // one still is not.
  await row('Elm schedule').click();
  await page.clock.fastForward(2_000);
  await expect(row('Elm schedule')).toHaveAttribute('data-unread', 'false');
  await expect(row('Dogwood estimate')).toHaveAttribute('data-unread', 'true');

  // Acting on a message that opened by itself (a click inside the reader)
  // starts the pause.
  await page.keyboard.press('k');
  await expect(openRow).toContainText('Dogwood estimate');
  await readingPane.getByRole('heading', { name: 'Dogwood estimate' }).click();
  await page.clock.fastForward(2_000);
  await expect(row('Dogwood estimate')).toHaveAttribute('data-unread', 'false');
});

test('loads older Inbox mail on scroll without skipping or repeating rows when new mail arrives mid-load', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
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
  const listEnd = listPane.locator('.mail-list-end');
  const messageList = listPane.locator('ul.mail-message-list');
  await expect(
    listPane.getByRole('heading', { name: 'Inbox', level: 2, exact: true }),
  ).toBeVisible();
  await expect(listEnd).toHaveText('Loading older mail…');
  await expect(messageList).toHaveAttribute('data-row-count', '50');
  await expect(listPane.getByRole('button', { name: /Load more/ })).toHaveCount(0);

  // Hold the first request for the second page, so new mail arrives while
  // that page is still loading.
  let sawNextPage!: () => void;
  const nextPageAsked = new Promise<void>((resolve) => {
    sawNextPage = resolve;
  });
  let releaseNextPage!: () => void;
  const nextPageReleased = new Promise<void>((resolve) => {
    releaseNextPage = resolve;
  });
  let held = false;
  await page.route(
    (url) => url.pathname.startsWith('/api/v1/mail/') && url.searchParams.has('cursor'),
    async (route) => {
      if (!held) {
        held = true;
        sawNextPage();
        await nextPageReleased;
      }
      await route.continue().catch(() => {});
    },
  );

  // Scrolling to the end of the list asks for the next page.
  await listEnd.scrollIntoViewIfNeeded();
  await nextPageAsked;

  // Deliver a new message and sync while the second page is loading.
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
  // Wait for the list to show it: a refresh that lands while the next page
  // is loading drops that page, and the end of the list asks for it again.
  await expect(messageList).toHaveAttribute('data-row-count', '53');

  // The list asks again by itself and reaches the end, with no click.
  await expect(listEnd).toHaveText('No more mail');
  releaseNextPage();

  // Sweep the virtualized list from top to bottom and verify all 53 unique
  // messages (including Paged message 01, 02, and Arrived mid-scroll) render
  // with zero duplicates.
  const scrollBox = listPane.locator('.mail-message-list-scroll');
  const seen = new Map<string, string>();
  const { scrollHeight, clientHeight } = await scrollBox.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }));
  const maxScroll = Math.max(0, scrollHeight - clientHeight);
  const step = Math.max(200, Math.floor(clientHeight * 0.6));
  const collectVisible = async () => {
    const batch = await listPane.locator('.mail-message-row').evaluateAll((els) =>
      els.map((el) => ({
        id: el.getAttribute('data-message-id') ?? '',
        text: el.textContent ?? '',
      })),
    );
    for (const entry of batch) {
      if (entry.id) seen.set(entry.id, entry.text);
    }
  };
  await scrollBox.evaluate((el) => {
    el.scrollTop = 0;
  });
  await expect(listPane.locator('li.mail-row-item[aria-posinset="1"]')).toBeAttached();
  await collectVisible();
  for (let top = step; top <= maxScroll + step; top += step) {
    const target = Math.min(top, maxScroll);
    const prevFirst = await listPane
      .locator('li.mail-row-item')
      .first()
      .getAttribute('aria-posinset');
    const prevLast = await listPane
      .locator('li.mail-row-item')
      .last()
      .getAttribute('aria-posinset');
    await scrollBox.evaluate((el, y) => {
      el.scrollTop = y;
    }, target);
    await expect
      .poll(async () => {
        const currentFirst = await listPane
          .locator('li.mail-row-item')
          .first()
          .getAttribute('aria-posinset');
        const currentLast = await listPane
          .locator('li.mail-row-item')
          .last()
          .getAttribute('aria-posinset');
        return currentFirst !== prevFirst || currentLast !== prevLast || currentLast === '53';
      })
      .toBe(true);
    await collectVisible();
    if (target >= maxScroll) break;
  }
  expect(seen.size).toBe(53);
  const allTexts = [...seen.values()];
  expect(allTexts.some((t) => t.includes('Paged message 01'))).toBe(true);
  expect(allTexts.some((t) => t.includes('Paged message 02'))).toBe(true);
  expect(allTexts.some((t) => t.includes('Arrived mid-scroll'))).toBe(true);
});

test('keeps the loaded Inbox rows when older mail fails to load, and loads it on Try again', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setMarkReadDelay(context, origin, 'manual');
  for (let i = 1; i <= 52; i++) {
    const label = String(i).padStart(2, '0');
    await fakeMail.deliverMessage({
      from: `sender${label}@example.test`,
      to: [fakeMail.username],
      subject: `Paged message ${label}`,
      body: `Message body ${label}`,
    });
  }
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const listEnd = listPane.locator('.mail-list-end');
  const messageList = listPane.locator('ul.mail-message-list');
  await expect(
    listPane.getByRole('heading', { name: 'Inbox', level: 2, exact: true }),
  ).toBeVisible();
  await expect(listEnd).toHaveText('Loading older mail…');
  await expect(messageList).toHaveAttribute('data-row-count', '50');

  // Every request for the second page fails until the test lets it through.
  let failing = true;
  await page.route(
    (url) => url.pathname.startsWith('/api/v1/mail/') && url.searchParams.has('cursor'),
    async (route) => {
      if (failing) {
        await route.fulfill({
          status: 500,
          contentType: 'application/problem+json',
          body: '{"title":"Internal Server Error","status":500}',
        });
        return;
      }
      await route.continue().catch(() => {});
    },
  );

  await listEnd.scrollIntoViewIfNeeded();
  await expect(listEnd).toContainText('Older mail could not be loaded.');
  await expect(messageList).toHaveAttribute('data-row-count', '50');

  failing = false;
  await listEnd.getByRole('button', { name: 'Try again' }).click();
  await expect(messageList).toHaveAttribute('data-row-count', '52');
  await expect(listEnd).toHaveText('No more mail');
});

test('switches reading layouts, resizes the split, and keeps the choice on the next visit', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setMarkReadDelay(context, origin, 'manual');
  await fakeMail.deliverMessage({
    from: 'samira@studio.example',
    to: [fakeMail.username],
    subject: 'Ridge map',
    body: 'The ridge map is attached.',
  });
  await fakeMail.deliverMessage({
    from: 'devon@workshop.example',
    to: [fakeMail.username],
    subject: 'Gear list',
    body: 'Bring two headlamps.',
  });
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
  });

  // Sync and wait for both messages to be stored, so the list loads with them.
  await post(context, origin, `/mail/accounts/${account.id}/sync`);
  await expect
    .poll(async () => {
      const response = await context.request.get(origin + '/api/v1/mail/messages');
      const body = (await response.json()) as { items?: { subject: string }[] };
      return (body.items ?? []).map((message) => message.subject).sort();
    })
    .toEqual(['Gear list', 'Ridge map']);

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/mail');
  const split = page.getByTestId('mail-split');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const layouts = page.getByRole('group', { name: 'Reading layout' });
  const separator = page.getByRole('separator', { name: 'Resize message list' });
  const box = async (locator: typeof listPane) => (await locator.boundingBox())!;

  // Right Split is the default: list beside the reader, first message open.
  await expect(split).toHaveAttribute('data-layout', 'right_split');
  // Beside the reader the list is narrow, so the layouts fold into one menu.
  const layoutMenu = listPane.getByRole('button', { name: 'Reading layout' });
  await expect(layouts).toBeHidden();
  await layoutMenu.click();
  await expect(page.getByRole('menuitemradio', { name: 'Right split' })).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(readingPane.getByRole('heading', { level: 2 })).toBeVisible();
  expect((await box(listPane)).x + (await box(listPane)).width).toBeLessThanOrEqual(
    (await box(readingPane)).x,
  );
  await expect(separator).toHaveAttribute('aria-orientation', 'vertical');

  // The separator moves with the keyboard...
  const widthBefore = (await box(listPane)).width;
  await separator.focus();
  await page.keyboard.press('Shift+ArrowRight');
  await expect
    .poll(async () => Math.round((await box(listPane)).width))
    .toBe(Math.round(widthBefore + 64));

  // ...and with the pointer.
  const handle = await box(separator);
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x - 80, handle.y + handle.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect
    .poll(async () => Math.round((await box(listPane)).width))
    .toBe(Math.round(widthBefore + 64 - 80));

  // Top/Bottom Split puts the list above the reader, wide enough for all three buttons.
  await layoutMenu.click();
  await page.getByRole('menuitemradio', { name: 'Top and bottom split' }).click();
  await expect(layouts.getByRole('button', { name: 'Top and bottom split' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(split).toHaveAttribute('data-layout', 'bottom_split');
  await expect(separator).toHaveAttribute('aria-orientation', 'horizontal');
  await expect(readingPane.getByRole('heading', { level: 2 })).toBeVisible();
  expect((await box(listPane)).y + (await box(listPane)).height).toBeLessThanOrEqual(
    (await box(readingPane)).y,
  );
  const heightBefore = (await box(listPane)).height;
  await separator.focus();
  await page.keyboard.press('ArrowDown');
  await expect
    .poll(async () => Math.round((await box(listPane)).height))
    .toBe(Math.round(heightBefore + 16));

  // Full-width List shows the list alone, then the message alone with a way back.
  await layouts.getByRole('button', { name: 'Full-width list' }).click();
  await expect(split).toHaveAttribute('data-layout', 'list');
  await expect(separator).toHaveCount(0);
  await expect(readingPane).toBeHidden();
  await expect(listPane).toBeVisible();
  await listPane.getByRole('button', { name: /Gear list/ }).click();
  await expect(listPane).toBeHidden();
  await expect(readingPane.getByRole('heading', { name: 'Gear list', exact: true })).toBeVisible();
  await expect(readingPane.getByTestId('mail-message-body')).toContainText('Bring two headlamps.');
  await readingPane.getByRole('button', { name: /^Back to / }).click();
  await expect(readingPane).toBeHidden();
  await expect(listPane.getByRole('button', { name: /Gear list/ })).toBeFocused();

  // The choice is saved and applies on the next visit.
  await expect
    .poll(async () => {
      const response = await context.request.get(origin + '/api/v1/me/preferences');
      return ((await response.json()) as { mail_layout: string }).mail_layout;
    })
    .toBe('list');
  await page.reload();
  await expect(split).toHaveAttribute('data-layout', 'list');
  await expect(layouts.getByRole('button', { name: 'Full-width list' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(listPane.getByRole('button', { name: /Ridge map/ })).toBeVisible();
  await expect(readingPane).toBeHidden();

  // Under 768 px the list and the message stack, even in a split layout.
  await layouts.getByRole('button', { name: 'Right split' }).click();
  await expect(split).toHaveAttribute('data-layout', 'right_split');
  await page.setViewportSize({ width: 600, height: 850 });
  await page.reload();
  await expect(split).toHaveAttribute('data-layout', 'right_split');
  await expect(separator).toBeHidden();
  await expect(layouts).toBeHidden();
  await expect(readingPane).toBeHidden();
  await listPane.getByRole('button', { name: /Ridge map/ }).click();
  await expect(listPane).toBeHidden();
  await expect(readingPane.getByRole('heading', { name: 'Ridge map', exact: true })).toBeVisible();
  await readingPane.getByRole('button', { name: /^Back to / }).click();
  await expect(listPane).toBeVisible();
});

test('shows who sent a message on one line and who got it on the next, with every detail one click away', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const work = { username: 'work@example.test', password: 'work-secret-pw' };
  await fakeMail.addAccount(work.username, work.password);
  await fakeMail.deliverMessage({
    username: work.username,
    from: 'Samira Chen <samira@studio.example>',
    to: [`Alice <${work.username}>`, 'Lee Park <lee@example.test>'],
    subject: 'Studio keys',
    body: 'The spare keys are with the front desk.',
    headers: { 'Reply-To': 'Front Desk <desk@studio.example>' },
  });
  await setPreferences(context, origin, { mail_conversation_grouping: false });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Work',
    email: work.username,
    username: work.username,
    password: work.password,
  });

  // All Inboxes: two accounts are in view.
  await page.goto('/mail');
  await page
    .getByTestId('mail-list-pane')
    .getByRole('button', { name: /Studio keys/ })
    .click();
  const reading = page.getByTestId('mail-reading-pane');
  await expect(reading.getByRole('heading', { name: 'Studio keys', exact: true })).toBeVisible();

  // Line 1: the name, its address beside it once, and a short time that
  // shows the full date on hover.
  const sender = reading.locator('.mail-header-sender');
  await expect(sender.getByRole('button', { name: 'Samira Chen', exact: true })).toBeVisible();
  await expect(sender.locator('.mail-sender-address')).toHaveText('samira@studio.example');
  await expect(sender.locator('time')).toHaveAttribute('title', /\d{4}/u);
  const header = reading.locator('.mail-message-header');
  await expect(header.getByText('samira@studio.example', { exact: true })).toHaveCount(1);

  // Line 2: "me" and the others by name, beside the account that got it.
  const line = reading.locator('.mail-header-recipients');
  await expect(line.getByRole('button', { name: 'to me, Lee Park', exact: true })).toBeVisible();
  await expect(line.locator('.mail-account-pill')).toHaveText('Work');
  await expect(header).not.toContainText('lee@example.test');

  // One click shows every address, the full date and the account.
  await line.getByRole('button', { name: 'to me, Lee Park', exact: true }).click();
  const details = page.getByTestId('mail-message-details');
  await expect(details.locator('dt')).toHaveText(['From', 'Reply to', 'To', 'Date', 'Account']);
  await expect(details).toContainText('Front Desk <desk@studio.example>');
  await expect(details).toContainText(`Alice <${work.username}>`);
  await expect(details).toContainText('Lee Park <lee@example.test>');
  await expect(details).toContainText(`Work (${work.username})`);
});

test('adapts the reader toolbar priority overflow when resizing the split pane', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setMarkReadDelay(context, origin, 'manual');
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: ['Alice <alice@example.test>'],
    subject: 'Toolbar resize check',
    body: 'Checking responsive toolbar overflow across split widths.',
    headers: { 'X-Outpost-Probe': 'overflow-resize-check' },
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/mail');

  const split = page.getByTestId('mail-split');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const bar = readingPane.getByRole('toolbar', { name: 'Conversation actions' });
  const separator = split.getByRole('separator', { name: 'Resize message list' });

  await listPane.getByRole('button', { name: /Toolbar resize check/ }).click();
  await expect(bar).toBeVisible();

  const buttonNames = () =>
    bar
      .getByRole('button')
      .evaluateAll((buttons) =>
        buttons.map((b) => b.getAttribute('aria-label') ?? b.textContent?.trim() ?? ''),
      );

  const expectSingleRowNoClip = async () => {
    await expect
      .poll(async () => {
        const barBox = await bar.boundingBox();
        if (!barBox) return false;
        const boxes = await bar.getByRole('button').evaluateAll((buttons) =>
          buttons.map((b) => {
            const r = b.getBoundingClientRect();
            return { top: Math.round(r.top), height: r.height, right: r.right, left: r.left };
          }),
        );
        if (boxes.length === 0) return false;
        const singleRow = new Set(boxes.map((b) => b.top)).size === 1;
        const fitsHorizontally = boxes.every(
          (b) => b.left >= barBox.x - 1 && b.right <= barBox.x + barBox.width + 1,
        );
        const fitsVertically = boxes.every((b) => b.height <= 44);
        return singleRow && fitsHorizontally && fitsVertically;
      })
      .toBe(true);
  };

  // Wide reader pane: every inline action renders in fixed priority order, while menu-only View source permanently reserves More actions.
  const fullOrder = [
    'Archive',
    'Trash',
    'Move to folder',
    'Snooze',
    'Add to Tasks',
    'Add to calendar',
    'Pin',
    'Star',
    'Mark read',
    'Spam',
    'Print',
    'More actions',
  ];
  const more = bar.getByRole('button', { name: 'More actions' });
  await expect.poll(buttonNames).toEqual(fullOrder);
  await expect(bar).toHaveAttribute('data-labelled', 'true');
  await expect(bar.getByRole('button', { name: 'View source' })).toHaveCount(0);
  await expect(more).toBeVisible();
  await expectSingleRowNoClip();

  // Even when wide, View source is reachable from More actions and opens the source dialog.
  await more.click();
  const wideMenu = page.getByRole('menu');
  await expect(wideMenu.getByRole('menuitem', { name: 'View source', exact: true })).toBeVisible();
  await expect(wideMenu.getByRole('menuitem', { name: 'Print', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Inline icon buttons keep hover-and-focus tooltips.
  const printBtn = bar.getByRole('button', { name: 'Print', exact: true });
  await printBtn.hover();
  await expect(page.locator('.ui-tooltip')).toContainText('Print');
  await page.mouse.move(0, 0);
  await expect(page.locator('.ui-tooltip')).toHaveCount(0);
  await bar.getByRole('button', { name: 'Spam', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(printBtn).toBeFocused();
  await expect(page.locator('.ui-tooltip[data-open]')).toContainText('Print');

  // Drag the split pane handle right to an intermediate reader width: primary labels fold away while all inline actions and More actions remain visible.
  const handle = (await separator.boundingBox())!;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + 140, handle.y + handle.height / 2, { steps: 6 });
  await page.mouse.up();

  await expect(bar).not.toHaveAttribute('data-labelled', 'true');
  await expect.poll(buttonNames).toEqual(fullOrder);
  await expect(more).toBeVisible();
  await expectSingleRowNoClip();

  // Resize the split pane to the minimum reader width: lower-priority actions fold into More actions.
  await separator.focus();
  await page.keyboard.press('End');

  await expect(more).toBeVisible();
  await expect(bar.getByRole('button', { name: 'View source' })).toHaveCount(0);
  await expect(bar.getByRole('button', { name: 'Print' })).toHaveCount(0);
  await expect
    .poll(buttonNames)
    .toEqual([
      'Archive',
      'Trash',
      'Move to folder',
      'Snooze',
      'Add to Tasks',
      'Add to calendar',
      'Pin',
      'More actions',
    ]);
  await expectSingleRowNoClip();

  // Overflowed actions work directly from the More actions menu.
  await more.click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem', { name: 'Print', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'View source', exact: true })).toBeVisible();
  await menu.getByRole('menuitem', { name: 'View source', exact: true }).click();
  const dialog = page.getByTestId('mail-source-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('mail-source-headers')).toContainText('overflow-resize-check');
  await dialog.getByRole('button', { name: 'Close original message', exact: true }).click();
  await expect(dialog).toBeHidden();

  // Narrower desktop viewport pushes additional lower-priority actions into overflow without wrapping or clipping.
  await page.setViewportSize({ width: 800, height: 900 });
  await expect(bar.getByRole('button', { name: 'Spam' })).toHaveCount(0);
  await expect(bar.getByRole('button', { name: 'Mark read' })).toHaveCount(0);
  await expect(bar.getByRole('button', { name: 'Archive' })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Trash' })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Move to folder' })).toBeVisible();
  await expect(more).toBeVisible();
  await expectSingleRowNoClip();

  await more.click();
  const overflowStar = menu.getByRole('menuitem', { name: 'Star', exact: true });
  await expect(overflowStar).toBeVisible();
  await expect(overflowStar.locator('svg')).toHaveCSS('fill', 'none');
  await expect(menu.getByRole('menuitem', { name: 'Mark read', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Spam', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Print', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'View source', exact: true })).toBeVisible();
  await overflowStar.click();
  await more.click();
  const overflowUnstar = menu.getByRole('menuitem', { name: 'Unstar', exact: true });
  await expect(overflowUnstar).toBeVisible();
  await expect(overflowUnstar.locator('svg')).not.toHaveCSS('fill', 'none');
  await overflowUnstar.click();

  // Expanding back out restores every inline action in priority order while keeping More actions for View source.
  await page.setViewportSize({ width: 1280, height: 900 });
  await separator.focus();
  await page.keyboard.press('Home');
  await expect.poll(buttonNames).toEqual(fullOrder);
  await expect(bar).toHaveAttribute('data-labelled', 'true');
  await expect(more).toBeVisible();
  await expect(bar.getByRole('button', { name: 'View source' })).toHaveCount(0);
  await expectSingleRowNoClip();
});
