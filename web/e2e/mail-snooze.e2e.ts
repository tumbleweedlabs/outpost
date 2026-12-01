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

/** Whether the fake server holds a message at uid in mailbox. */
async function serverHas(fakeMail: FakeMailServer, mailbox: string, uid: number): Promise<boolean> {
  try {
    await fakeMail.messageFlags(uid, { mailbox });
    return true;
  } catch {
    return false;
  }
}

/** A datetime-local value three days from now, at 10:30. */
function inThreeDays(): string {
  const at = new Date(Date.now() + 3 * 24 * 3_600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T10:30`;
}

test('snoozes with B, lists it in Snoozed with a count, changes the time and unsnoozes', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual' });
  for (const [index, subject] of ['Lunch plans', 'Quarterly report'].entries()) {
    await fakeMail.deliverMessage({
      from: 'Rowan Park <rowan@grove.example>',
      to: [fakeMail.username],
      subject,
      body: `About ${subject.toLowerCase()}.`,
      headers: { 'Message-ID': `<snooze-${index}@grove.example>` },
      date: hoursAgo(index + 1),
    });
  }
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const unified = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' });
  const snoozedNav = unified.getByRole('button', { name: /^Snoozed/ });
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });

  await row('Lunch plans').click();
  await expect(readingPane.getByRole('heading', { name: 'Lunch plans' })).toBeVisible();

  // B opens the menu with every choice, the first one it offers focused
  // (Later today is not offered after 6 PM).
  await page.keyboard.press('b');
  const menu = page.getByRole('menu').filter({ visible: true });
  for (const choice of ['Later today', 'Tomorrow', 'Next week', 'Pick a date and time…']) {
    await expect(menu.getByRole('menuitem', { name: new RegExp(`^${choice}`) })).toBeAttached();
  }
  await expect(menu.locator('[role="menuitem"]:not(:disabled)').first()).toBeFocused();

  // Tomorrow takes it out of the Inbox and into a new Snoozed folder on the server.
  await menu.getByRole('menuitem', { name: /^Tomorrow/ }).click();
  await expect(row('Lunch plans')).toHaveCount(0);
  await expect(row('Quarterly report')).toBeVisible();
  await expect.poll(() => serverHas(fakeMail, 'Snoozed', 1)).toBe(true);
  await expect(snoozedNav).toHaveAccessibleName(/^Snoozed\s*1$/);

  // The Snoozed view lists it with when it comes back.
  await snoozedNav.click();
  await expect(row('Lunch plans')).toBeVisible();
  await expect(listPane.locator('.mail-message-row')).toHaveCount(1);
  const until = row('Lunch plans').locator('.mail-row-snoozed time');
  await expect(until).toContainText('Until');
  const firstWake = await until.getAttribute('datetime');

  // A custom time changes when it comes back; it stays snoozed.
  await row('Lunch plans').click();
  await readingPane.getByTestId('mail-snooze-toolbar').click();
  await page.getByRole('menu').filter({ visible: true }).getByRole('menuitem', { name: /^Pick a date and time/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Snooze until' });
  await dialog.getByLabel('Date and time').fill(inThreeDays());
  await dialog.getByRole('button', { name: 'Snooze', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(until).not.toHaveAttribute('datetime', firstWake ?? '');
  await expect(snoozedNav).toHaveAccessibleName(/^Snoozed\s*1$/);

  // Unsnooze now brings it back to the Inbox at once.
  await row('Lunch plans').click();
  await page.keyboard.press('b');
  await page.getByRole('menu').filter({ visible: true }).getByRole('menuitem', { name: /Unsnooze now/ }).click();
  await expect(row('Lunch plans')).toHaveCount(0);
  await expect(snoozedNav).toHaveAccessibleName(/^Snoozed$/);
  await expect.poll(() => serverHas(fakeMail, 'Snoozed', 1)).toBe(false);
  await unified.getByRole('button', { name: /^All Inboxes/ }).click();
  await expect(row('Lunch plans')).toBeVisible();
  await expect(row('Quarterly report')).toBeVisible();
});
