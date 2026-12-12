import type { Page } from '@playwright/test';
import { addRecipient, admin, connectLocalBridgeMailAccount, connectSendingAccount, expect, hoursAgo, post, setPreferences, test, type FakeMailServer } from './instance';

test.use({ preSeedAdmin: true });

const subjects = ['Alder report', 'Beech notes', 'Cedar invoice'] as const;

/** Matches an active toast (excluding toasts still running their exit transition). */
function liveToast(page: Page, text: string | RegExp) {
  return page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: text });
}

async function seed(fakeMail: FakeMailServer, list: readonly string[], username?: string) {
  for (const [index, subject] of list.entries()) {
    await fakeMail.deliverMessage({
      username,
      from: 'Rowan Park <rowan@grove.example>',
      to: [username ?? fakeMail.username],
      subject,
      body: `About the ${subject.toLowerCase()}.`,
      headers: { 'Message-ID': `<undo-${username ?? 'me'}-${index}@grove.example>` },
      date: hoursAgo(index + 1),
    });
  }
}

test('E then Z puts the message back in the Inbox, unread and open; Ctrl+Z and the Undo button work too', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });
  await seed(fakeMail, subjects);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const openRow = listPane.locator('.mail-message-row[aria-current="true"]');
  const toast = (text: string | RegExp) => liveToast(page, text);

  await expect(rows).toHaveCount(3);
  await row('Alder report').click();
  await expect(openRow).toContainText('Alder report');
  await expect(row('Alder report')).toHaveAttribute('data-unread', 'true');

  // E archives and opens the next message; the notice sits bottom-center.
  await page.keyboard.press('e');
  await expect(row('Alder report')).toHaveCount(0);
  await expect(openRow).toContainText('Beech notes');
  const archivedToast = toast('Archived 1 message');
  await expect(archivedToast).toBeVisible();
  await expect(archivedToast).toHaveCSS('opacity', '1');
  const viewport = page.viewportSize()!;
  const notice = (await archivedToast.boundingBox())!;
  expect(Math.abs((notice.x + notice.width / 2) - viewport.width / 2)).toBeLessThanOrEqual(2);
  expect(notice.y + notice.height).toBeLessThanOrEqual(viewport.height);
  expect(viewport.height - (notice.y + notice.height)).toBeLessThanOrEqual(32);

  // Z puts it back: in the Inbox, still unread, and open again.
  await page.keyboard.press('z');
  await expect(row('Alder report')).toHaveAttribute('data-unread', 'true');
  await expect(openRow).toContainText('Alder report');
  await expect(rows).toHaveCount(3);
  await expect(row('Alder report')).toHaveAttribute('data-unread', 'true');

  // Star Alder report, move it to Trash with #, then Ctrl+Z restores it unread and starred.
  const item = (subject: string) => listPane.locator('.mail-row-item', { hasText: subject });
  await page.keyboard.press('s');
  await expect(item('Alder report').getByLabel('Starred')).toBeVisible();
  await page.keyboard.press('#');
  await expect(row('Alder report')).toHaveCount(0);
  await expect(toast('Moved 1 message to Trash')).toBeVisible();
  await page.keyboard.press('Control+z');
  await expect(openRow).toContainText('Alder report');
  await expect(rows).toHaveCount(3);
  await expect(row('Alder report')).toHaveAttribute('data-unread', 'true');
  await expect(item('Alder report').getByLabel('Starred')).toBeVisible();

  // The Undo button undoes a snooze of the middle message: it is back, and
  // nothing is snoozed.
  const unified = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' });
  await row('Beech notes').click();
  await expect(openRow).toContainText('Beech notes');
  await page.keyboard.press('b');
  await page.getByRole('menu').filter({ visible: true }).getByRole('menuitem', { name: /^Tomorrow/ }).click();
  await expect(row('Beech notes')).toHaveCount(0);
  const snoozedToast = toast(/Snoozed 1 message until/);
  await expect(snoozedToast).toBeVisible();
  await expect(unified.getByRole('button', { name: /^Snoozed/ })).toHaveAccessibleName(/^Snoozed\s*1$/);
  await snoozedToast.getByRole('button', { name: 'Undo' }).click();
  await expect(openRow).toContainText('Beech notes');
  await expect(rows).toHaveCount(3);
  await expect(unified.getByRole('button', { name: /^Snoozed/ })).toHaveAccessibleName(/^Snoozed$/);
  // Back where it was in the list, not at the top as a wake would put it.
  await expect(rows.nth(1)).toContainText('Beech notes');

  // Nothing is left in Archive or Trash.
  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });
  await accountNav.getByRole('button', { name: /^Archive\b/ }).click();
  await expect(rows).toHaveCount(0);
  await accountNav.getByRole('button', { name: /^Trash\b/ }).click();
  await expect(rows).toHaveCount(0);
});

test('undoing a bulk archive in All Inboxes puts each message back in its own account', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });
  const work = { username: 'work@example.test', password: 'work-secret-pw' };
  await fakeMail.addAccount(work.username, work.password);
  await fakeMail.createMailbox('Archive', { username: work.username, specialUse: ['\\Archive'] });
  await seed(fakeMail, subjects);
  await seed(fakeMail, ['Dogwood estimate', 'Elm schedule', 'Fir budget'], work.username);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Work',
    email: work.username,
    username: work.username,
    password: work.password,
  });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  const unified = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' });
  await unified.getByRole('button', { name: /^All Inboxes\b/ }).click();
  await expect(rows).toHaveCount(6);

  await page.keyboard.press('ControlOrMeta+a');
  const bulkBar = page.getByTestId('mail-bulk-bar');
  await expect(bulkBar).toContainText('6 selected');
  await bulkBar.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(rows).toHaveCount(0);

  const toast = liveToast(page, 'Archived 6 messages');
  await expect(toast).toBeVisible();
  await toast.getByRole('button', { name: 'Undo' }).click();
  await expect(rows).toHaveCount(6);
  // The rows come back checked, as they were.
  await expect(bulkBar).toContainText('6 selected');
  for (const row of await rows.all()) await expect(row).toHaveAttribute('data-unread', 'true');

  // Each account's Inbox has its own three again, and Archive is empty.
  const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });
  const personal = accountNav.locator('.mail-account-group', { hasText: 'Personal' });
  const workNav = accountNav.locator('.mail-account-group', { hasText: 'Work' });
  for (const [nav, mine] of [[personal, subjects], [workNav, ['Dogwood estimate', 'Elm schedule', 'Fir budget']]] as const) {
    await nav.getByRole('button', { name: /^Inbox\b/ }).click();
    await expect(rows).toHaveCount(3);
    for (const subject of mine) await expect(listPane.locator('.mail-message-row', { hasText: subject })).toBeVisible();
    await nav.getByRole('button', { name: /^Archive\b/ }).click();
    await expect(rows).toHaveCount(0);
  }
});

test('Undo Send on a Mail-first meeting invite restores invite fields with zero orphan Calendar events and removing clears the invite', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: 30 });
  await setPreferences(context, origin, { calendar_timezone: 'America/New_York' });

  await page.goto('/mail');
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();

  await sheet.getByTestId('compose-invite-toggle').click();
  const strip = sheet.getByTestId('compose-invite-strip');
  await expect(strip).toBeVisible();

  await addRecipient(sheet, 'samira@studio.example', 'To');
  await sheet.getByLabel('Subject', { exact: true }).fill('Undoable sync');
  await strip.getByLabel('Start', { exact: true }).fill('2027-04-12T10:00');
  await strip.getByLabel('End', { exact: true }).fill('2027-04-12T11:00');
  await strip.getByLabel('Location', { exact: true }).fill('Studio B');
  await strip.getByLabel('Video meeting link', { exact: true }).fill('https://meet.google.com/xyz-abcd-efg');
  await strip.getByRole('combobox', { name: 'Repeat', exact: true }).selectOption('daily');

  await sheet.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  const notice = page.getByTestId('compose-notice');
  await expect(notice.getByTestId('send-undo')).toBeVisible();
  await notice.getByTestId('send-undo').click();

  // Composer reopens with every invite field restored.
  await expect(sheet).toBeVisible();
  await expect(strip).toBeVisible();
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Undoable sync');
  await expect(strip.getByLabel('Start', { exact: true })).toHaveValue('2027-04-12T10:00');
  await expect(strip.getByLabel('End', { exact: true })).toHaveValue('2027-04-12T11:00');
  await expect(strip.getByLabel('Location', { exact: true })).toHaveValue('Studio B');
  await expect(strip.getByLabel('Video meeting link', { exact: true })).toHaveValue('https://meet.google.com/xyz-abcd-efg');
  await expect(strip.getByRole('combobox', { name: 'Repeat', exact: true })).toHaveValue('daily');

  // Zero emails sent and zero orphan Calendar events created.
  expect(await fakeMail.smtpMessages()).toHaveLength(0);
  const occRes = await context.request.get(
    `${origin}/api/v1/calendar/occurrences?start=2027-04-11&end=2027-04-14&timezone=America/New_York`,
  );
  await expect(occRes).toBeOK();
  const occBody = (await occRes.json()) as { items: { summary: string }[] };
  expect(occBody.items.find((item) => item.summary === 'Undoable sync')).toBeUndefined();

  // Removing the invite sends explicit calendar_invite: null on save so reloading keeps it cleared.
  await strip.getByTestId('compose-invite-remove').click();
  const removeWarning = sheet.getByTestId('compose-invite-remove-warning');
  await expect(removeWarning).toBeVisible();
  await removeWarning.getByRole('button', { name: 'Remove invite', exact: true }).click();
  await expect(strip).toHaveCount(0);
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  await page.reload();
  const unified = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' });
  await unified.getByRole('button', { name: /^Drafts/u }).click();
  await page.getByTestId('mail-drafts-view').getByRole('button', { name: /Undoable sync/ }).click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('compose-invite-strip')).toHaveCount(0);
  await expect(sheet.getByTestId('compose-invite-toggle')).toHaveAttribute('aria-pressed', 'false');
});

test('stacks action toasts cleanly above bottom-center Undo send on desktop and phone', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await seed(fakeMail, ['Alder report', 'Beech notes']);
  await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: 30 });
  await setPreferences(context, origin, {
    mail_mark_read_delay: 'manual',
    mail_conversation_grouping: false,
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  await expect(row('Alder report')).toBeVisible();

  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();
  await addRecipient(sheet, 'rowan@grove.example');
  await sheet.getByLabel('Subject', { exact: true }).fill('Bottom center notice');
  await sheet.getByTestId('compose-body').click();
  await page.keyboard.type('Checking toast stacking.');
  await sheet.getByRole('button', { name: /^Send/ }).click();
  await expect(sheet).toHaveCount(0);

  const sendNotice = page.getByTestId('compose-notice');
  await expect(sendNotice).toContainText(/Sending in \d+s/u);

  await row('Alder report').click();
  await page.keyboard.press('e');
  const archivedToast = liveToast(page, 'Archived 1 message');
  await expect(archivedToast).toBeVisible();
  await expect(archivedToast).toHaveCSS('opacity', '1');

  const desktop = page.viewportSize()!;
  const sendBox = (await sendNotice.boundingBox())!;
  const toastBox = (await archivedToast.boundingBox())!;
  expect(Math.abs((sendBox.x + sendBox.width / 2) - desktop.width / 2)).toBeLessThanOrEqual(2);
  expect(Math.abs((toastBox.x + toastBox.width / 2) - desktop.width / 2)).toBeLessThanOrEqual(2);
  expect(toastBox.y + toastBox.height).toBeLessThanOrEqual(sendBox.y);

  // On phone both clear the bottom tab bar and remain centered and stacked.
  const phone = { width: 390, height: 844 };
  await page.setViewportSize(phone);
  await page.locator('.mail-back-button').click();
  const tabBar = page.getByRole('navigation', { name: 'Workspace navigation' });
  await expect(tabBar).toBeVisible();
  await expect.poll(async () => {
    const [tabBox, sBox, tBox] = await Promise.all([
      tabBar.boundingBox(),
      sendNotice.boundingBox(),
      archivedToast.boundingBox(),
    ]);
    if (!tabBox || !sBox || !tBox) return false;
    return (
      Math.abs((sBox.x + sBox.width / 2) - phone.width / 2) <= 2
      && Math.abs((tBox.x + tBox.width / 2) - phone.width / 2) <= 2
      && sBox.y + sBox.height <= tabBox.y
      && tBox.y + tBox.height <= sBox.y
    );
  }).toBe(true);
});
