import { admin, connectLocalBridgeMailAccount, expect, hoursAgo, post, setPreferences, test, type FakeMailServer } from './instance';

type Context = Parameters<typeof post>[0];

// Rebinds shortcuts the way Settings does: a PUT guarded by the preferences ETag.
async function setShortcuts(context: Context, origin: string, shortcuts: Record<string, string>) {
  const current = await context.request.get(origin + '/api/v1/me/preferences');
  await expect(current).toBeOK();
  const response = await context.request.put(origin + '/api/v1/me/preferences/shortcuts', {
    data: { shortcuts },
    headers: { Origin: origin, 'If-Match': current.headers()['etag']! },
  });
  await expect(response).toBeOK();
}

// Five unread Inbox messages, newest first. Every subject has an "e" in it, so
// typing "e" in the filter keeps all of them in view.
const subjects = ['Alder report', 'Beech notes', 'Cedar invoice', 'Dogwood estimate', 'Elm schedule'] as const;

async function seedInbox(fakeMail: FakeMailServer): Promise<Record<string, number>> {
  const uids: Record<string, number> = {};
  for (const [index, subject] of subjects.entries()) {
    const { uid } = await fakeMail.deliverMessage({
      from: 'Rowan Park <rowan@grove.example>',
      to: [fakeMail.username],
      subject,
      body: `About the ${subject.toLowerCase()}.`,
      headers: { 'Message-ID': `<triage-${index}@grove.example>` },
      date: hoursAgo(index + 1),
    });
    uids[subject] = uid;
  }
  return uids;
}

test('triages with the keyboard, row checkboxes and the bulk bar', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  // Archive moves to "y" instead of "e": shortcuts are customizable.
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });
  await setShortcuts(context, origin, { 'mail.archive': 'y' });
  const uids = await seedInbox(fakeMail);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const openRow = listPane.locator('.mail-message-row[aria-current="true"]');
  const rows = listPane.locator('.mail-message-row');

  await expect(rows).toHaveCount(5);
  await row('Alder report').click();
  await expect(openRow).toContainText('Alder report');

  // Shortcuts stay quiet while typing in Search mail.
  const searchBox = page.getByRole('searchbox', { name: 'Search mail' });
  await searchBox.pressSequentially('ejy');
  await expect(searchBox).toHaveValue('ejy');
  await searchBox.fill('');
  await expect(rows).toHaveCount(5);
  await expect(openRow).toContainText('Alder report');
  await row('Alder report').click();

  // J and K move between messages.
  await page.keyboard.press('j');
  await expect(openRow).toContainText('Beech notes');
  await page.keyboard.press('k');
  await expect(openRow).toContainText('Alder report');
  await expect(readingPane.getByRole('heading', { name: 'Alder report' })).toBeVisible();

  // S flags the open message, locally and on the server.
  await page.keyboard.press('s');
  await expect(readingPane.getByRole('button', { name: 'Flag', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(async () => (await fakeMail.messageFlags(uids['Alder report']!)).flags).toContain('\\Flagged');

  // U marks it read.
  await expect(row('Alder report')).toHaveAttribute('data-unread', 'true');
  await page.keyboard.press('u');
  await expect(row('Alder report')).toHaveAttribute('data-unread', 'false');
  await expect.poll(async () => (await fakeMail.messageFlags(uids['Alder report']!)).flags).toContain('\\Seen');

  // E is now Y: E does nothing, Y archives and opens the next message.
  await page.keyboard.press('e');
  await expect(rows).toHaveCount(5);
  await page.keyboard.press('y');
  await expect(row('Alder report')).toHaveCount(0);
  await expect(rows).toHaveCount(4);
  await expect(openRow).toContainText('Beech notes');

  // # moves to Trash and opens the next message.
  await page.keyboard.press('#');
  await expect(row('Beech notes')).toHaveCount(0);
  await expect(openRow).toContainText('Cedar invoice');

  // X checks the open row; Shift+Click checks the range to another row.
  await page.keyboard.press('x');
  const bulkBar = page.getByTestId('mail-bulk-bar');
  await expect(bulkBar).toContainText('1 selected');
  await listPane.getByRole('checkbox', { name: 'Select Elm schedule' }).click({ modifiers: ['Shift'] });
  await expect(bulkBar).toContainText('3 selected');
  for (const subject of ['Cedar invoice', 'Dogwood estimate', 'Elm schedule']) {
    await expect(listPane.getByRole('checkbox', { name: `Select ${subject}` })).toBeChecked();
  }

  // The bulk bar acts on every checked row.
  await bulkBar.getByRole('button', { name: 'Mark read', exact: true }).click();
  for (const subject of ['Cedar invoice', 'Dogwood estimate', 'Elm schedule']) {
    await expect(row(subject)).toHaveAttribute('data-unread', 'false');
  }
  await expect.poll(async () => (await fakeMail.messageFlags(uids['Elm schedule']!)).flags).toContain('\\Seen');

  // Clear, then Select all in view, then Trash: the Inbox empties.
  await bulkBar.getByRole('button', { name: 'Clear selection' }).click();
  await expect(bulkBar).toHaveCount(0);
  await listPane.getByRole('checkbox', { name: 'Select all in view' }).check();
  await expect(bulkBar).toContainText('3 selected');
  await bulkBar.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(rows).toHaveCount(0);

  // The trashed messages wait in Trash, where Delete forever is offered.
  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });
  await accountNav.getByRole('button', { name: /^Trash\b/ }).click();
  await expect(rows).toHaveCount(4);
  await listPane.getByRole('checkbox', { name: 'Select all in view' }).check();
  await expect(bulkBar).toContainText('4 selected');
  await bulkBar.getByRole('button', { name: 'Delete forever', exact: true }).click();
  // It can't be undone, so it asks first.
  const confirm = page.getByTestId('mail-delete-confirm');
  await expect(confirm).toContainText('These 4 messages are deleted from the mail server too');
  await confirm.getByRole('button', { name: 'Delete forever' }).click();
  await expect(rows).toHaveCount(0);

  // The archived message is in Archive, flagged and read.
  await accountNav.getByRole('button', { name: /^Archive\b/ }).click();
  await expect(rows).toHaveCount(1);
  await expect(row('Alder report')).toHaveAttribute('data-unread', 'false');
});

test('marks spam and not spam from the reader, and offers Delete forever only in Spam and Trash', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });
  await fakeMail.createMailbox('Junk', { specialUse: ['\\Junk'] });
  await fakeMail.deliverMessage({
    from: 'Prize Desk <win@prizes.example>',
    to: [fakeMail.username],
    subject: 'You won a canoe',
    body: 'Claim it now.',
    headers: { 'Message-ID': '<canoe@prizes.example>' },
    date: hoursAgo(2),
  });
  await fakeMail.deliverMessage({
    from: 'Rowan Park <rowan@grove.example>',
    to: [fakeMail.username],
    subject: 'Trail map',
    body: 'Attached is the map.',
    headers: { 'Message-ID': '<map@grove.example>' },
    date: hoursAgo(3),
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const rows = listPane.locator('.mail-message-row');
  const openRow = listPane.locator('.mail-message-row[aria-current="true"]');
  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });

  await expect(rows).toHaveCount(2);
  await rows.filter({ hasText: 'You won a canoe' }).click();
  await expect(openRow).toContainText('You won a canoe');
  const actions = readingPane.getByRole('toolbar', { name: 'Message actions' });
  const more = actions.getByRole('button', { name: 'More actions' });
  const menu = page.getByRole('menu');
  // One row: Archive, Trash, Move | Snooze, Flag, Mark read | More.
  await expect(actions.getByRole('button', { name: 'Archive' })).toBeVisible();
  await expect(actions.getByRole('button', { name: 'Move to folder' })).toBeVisible();
  await expect(actions.getByRole('button', { name: 'Delete forever' })).toHaveCount(0);
  await expect(actions.getByRole('button', { name: 'Not spam' })).toHaveCount(0);
  await more.click();
  await expect(menu.getByRole('menuitem', { name: 'Delete forever' })).toHaveCount(0);
  await expect(menu.getByRole('menuitem', { name: 'View source' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Print' })).toBeVisible();

  // Spam from the reader moves it out and opens the next message.
  await menu.getByRole('menuitem', { name: 'Spam', exact: true }).click();
  await expect(listPane.locator('.mail-message-row', { hasText: 'You won a canoe' })).toHaveCount(0);
  await expect(openRow).toContainText('Trail map');

  await accountNav.getByRole('button', { name: /^(Junk|Spam)\b/ }).click();
  await expect(rows).toHaveCount(1);
  await rows.first().click();
  // In Spam, Not spam takes Archive's place and Delete forever is under More.
  await expect(actions.getByRole('button', { name: 'Archive' })).toHaveCount(0);
  await more.click();
  await expect(menu.getByRole('menuitem', { name: 'Delete forever' })).toBeVisible();
  await page.keyboard.press('Escape');

  // Not spam puts it back in the Inbox.
  await actions.getByRole('button', { name: 'Not spam' }).click();
  await expect(rows).toHaveCount(0);
  await accountNav.getByRole('button', { name: /^Inbox\b/ }).click();
  await expect(rows).toHaveCount(2);

  // Trash from the reader, then delete it for good from Trash.
  await listPane.locator('.mail-message-row', { hasText: 'You won a canoe' }).click();
  await actions.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(rows).toHaveCount(1);
  await accountNav.getByRole('button', { name: /^Trash\b/ }).click();
  await expect(rows).toHaveCount(1);
  await rows.first().click();
  await actions.getByRole('button', { name: 'Delete forever' }).click();
  // Cancel keeps it; confirming deletes it.
  const confirm = page.getByTestId('mail-delete-confirm');
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(rows).toHaveCount(1);
  await actions.getByRole('button', { name: 'Delete forever' }).click();
  await confirm.getByRole('button', { name: 'Delete forever' }).click();
  await expect(rows).toHaveCount(0);
});

test('triages rows in All Inboxes and in search results', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });
  const uids = await seedInbox(fakeMail);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const unifiedNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' });

  // Switch to the All Inboxes unified view and archive one row via bulk selection.
  await unifiedNav.getByRole('button', { name: /^All Inboxes\b/ }).click();
  await expect(rows).toHaveCount(5);
  await listPane.getByRole('checkbox', { name: 'Select Alder report' }).check();
  const bulkBar = page.getByTestId('mail-bulk-bar');
  await expect(bulkBar).toContainText('1 selected');
  await bulkBar.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(row('Alder report')).toHaveCount(0);
  await expect(rows).toHaveCount(4);

  // Search for a message and flag it straight from the search results list.
  const searchBox = page.getByRole('searchbox', { name: 'Search mail' });
  await searchBox.fill('invoice');
  await expect(page.getByTestId('mail-search-results')).toBeVisible();
  await expect(row('Cedar invoice')).toBeVisible();
  await listPane.getByRole('checkbox', { name: 'Select Cedar invoice' }).check();
  await bulkBar.getByRole('button', { name: 'Flag', exact: true }).click();
  await expect.poll(async () => (await fakeMail.messageFlags(uids['Cedar invoice']!)).flags).toContain('\\Flagged');
});

test('U in an open conversation marks it unread and keeps it unread', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  // Grouped conversations, marked read as soon as they open.
  await setPreferences(context, origin, { mail_mark_read_delay: 'immediate', mail_conversation_grouping: true });
  const uids = await seedInbox(fakeMail);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });

  await row('Cedar invoice').click();
  await expect(readingPane.getByRole('heading', { name: 'Cedar invoice', exact: true })).toBeVisible();
  await expect(row('Cedar invoice')).toHaveAttribute('data-unread', 'false');
  await expect.poll(async () => (await fakeMail.messageFlags(uids['Cedar invoice']!)).flags).toContain('\\Seen');
  // The reader has its own read toggle, so the action buttons leave it out.
  await expect(readingPane.getByRole('button', { name: /^Mark (read|unread)$/ })).toHaveCount(1);

  await page.keyboard.press('u');
  await expect(row('Cedar invoice')).toHaveAttribute('data-unread', 'true');
  await expect(readingPane.getByRole('button', { name: 'Mark read', exact: true })).toBeVisible();
  await expect.poll(async () => (await fakeMail.messageFlags(uids['Cedar invoice']!)).flags).not.toContain('\\Seen');

  // A later round trip to the server finds it still unread: opening it does
  // not mark it read again.
  await page.keyboard.press('s');
  await expect.poll(async () => (await fakeMail.messageFlags(uids['Cedar invoice']!)).flags).toContain('\\Flagged');
  expect((await fakeMail.messageFlags(uids['Cedar invoice']!)).flags).not.toContain('\\Seen');
  await expect(row('Cedar invoice')).toHaveAttribute('data-unread', 'true');
});

test('keeps the thread toolbar on one row and offers Move without a shortcut', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual' });
  await fakeMail.createMailbox('Receipts');
  await seedInbox(fakeMail);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const bar = readingPane.getByRole('toolbar', { name: 'Conversation actions' });

  for (const width of [1440, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/mail');
    await listPane.locator('.mail-message-row', { hasText: 'Alder report' }).click();
    await expect(bar).toBeVisible();
    // Every button sits on the same row, and none is cut off.
    const boxes = await bar.getByRole('button').evaluateAll((buttons) =>
      buttons.map((b) => { const r = b.getBoundingClientRect(); return { top: Math.round(r.top), right: r.right }; }));
    const barBox = (await bar.boundingBox())!;
    expect(boxes.length).toBeGreaterThanOrEqual(7);
    expect(new Set(boxes.map((b) => b.top)).size).toBe(1);
    for (const b of boxes) expect(b.right).toBeLessThanOrEqual(barBox.x + barBox.width + 1);
  }

  // Move is on the bar and opens the folder picker.
  await bar.getByRole('button', { name: 'Move to folder' }).click();
  const picker = page.getByTestId('mail-move-picker');
  await picker.getByRole('option', { name: /Receipts/ }).click();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Alder report' })).toHaveCount(0);
});

test('keeps the list quiet until a row is hovered, and Shift+Click checks a range', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });
  await seedInbox(fakeMail);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await page.setViewportSize({ width: 1440, height: 900 });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  await expect(rows).toHaveCount(5);
  const item = (subject: string) => listPane.locator('.mail-row-item', { hasText: subject });
  const box = (subject: string) => item(subject).getByRole('checkbox');
  const opacity = (subject: string) => box(subject).evaluate((el) => getComputedStyle(el).opacity);

  // An idle list shows no checkboxes, only the unread dots in their place.
  await page.mouse.move(0, 0);
  for (const subject of subjects) await expect.poll(() => opacity(subject)).toBe('0');
  await expect(item('Cedar invoice').locator('.mail-gutter-dot')).toHaveAttribute('data-unread', 'true');
  await expect(listPane.getByRole('checkbox', { name: 'Select all in view' })).toHaveCSS('opacity', '0');

  // Hovering a row shows its checkbox, and nothing in the row moves.
  const before = await item('Cedar invoice').locator('.mail-row-subject').boundingBox();
  await item('Cedar invoice').hover();
  await expect.poll(() => opacity('Cedar invoice')).toBe('1');
  await expect.poll(() => opacity('Beech notes')).toBe('0');
  expect(await item('Cedar invoice').locator('.mail-row-subject').boundingBox()).toEqual(before);

  // Open one, then Shift+Click another: every row between is checked, and
  // every checkbox shows while any is checked.
  await rows.filter({ hasText: 'Beech notes' }).click();
  await rows.filter({ hasText: 'Dogwood estimate' }).click({ modifiers: ['Shift'] });
  const bulk = page.getByTestId('mail-bulk-bar');
  await expect(bulk).toContainText('3 selected');
  for (const subject of ['Beech notes', 'Cedar invoice', 'Dogwood estimate']) await expect(box(subject)).toBeChecked();
  await expect(box('Alder report')).not.toBeChecked();
  await page.mouse.move(0, 0);
  for (const subject of subjects) await expect.poll(() => opacity(subject)).toBe('1');

  // Ctrl+Click adds one more, and X still checks the open row.
  await rows.filter({ hasText: 'Elm schedule' }).click({ modifiers: ['ControlOrMeta'] });
  await expect(bulk).toContainText('4 selected');
  await expect(box('Elm schedule')).toBeChecked();
  await bulk.getByRole('button', { name: 'Clear selection' }).click();
  await expect(bulk).toHaveCount(0);
  await rows.filter({ hasText: 'Alder report' }).click();
  await page.keyboard.press('x');
  await expect(box('Alder report')).toBeChecked();
  await expect(bulk).toContainText('1 selected');
});
