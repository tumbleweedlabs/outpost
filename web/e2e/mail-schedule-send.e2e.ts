import { addRecipient, connectSendingAccount, expect, setPreferences, test } from './instance';

/** A datetime-local value N days from now at 10:30 local time. */
function daysFromNow(days: number): string {
  const at = new Date(Date.now() + days * 24 * 3_600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T10:30`;
}

test('schedules a send, lists it in Scheduled with a count, reschedules, turns back into a draft and sends now', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: null });
  await page.goto('/mail');

  const unified = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' });
  const scheduledNav = unified.getByRole('button', { name: /^Scheduled/ });
  const sheet = page.getByTestId('compose-sheet');

  // 1) Compose a message and schedule it for Tomorrow.
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  await expect(sheet).toBeVisible();
  await addRecipient(sheet, 'samira@studio.example');
  await sheet.getByLabel('Subject', { exact: true }).fill('Tomorrow brief');
  await sheet.getByTestId('compose-body').click();
  await page.keyboard.type('Sending this in the morning.');

  await sheet.getByTestId('compose-schedule-send').click();
  const menu = page.getByRole('menu').filter({ visible: true });
  for (const choice of ['Later today', 'Tomorrow', 'Next week', 'Pick a date and time…']) {
    await expect(menu.getByRole('menuitem', { name: new RegExp(`^${choice}`) })).toBeAttached();
  }
  await menu.getByRole('menuitem', { name: /^Tomorrow/ }).click();

  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('compose-notice')).toContainText('Message scheduled for');
  await expect(scheduledNav).toHaveAccessibleName(/^Scheduled\s*1$/);
  await expect(page.getByTestId('mail-outbox-nav')).toHaveCount(0);
  expect(await fakeMail.smtpMessages()).toHaveLength(0);

  // 2) Open Scheduled view and verify the row and count.
  await scheduledNav.click();
  const scheduledView = page.getByTestId('mail-scheduled-view');
  await expect(scheduledView).toBeVisible();
  await expect(scheduledView.getByTestId('mail-scheduled-count')).toHaveText('1');
  const firstRow = scheduledView.getByTestId('mail-scheduled-row').filter({ hasText: 'Tomorrow brief' });
  await expect(firstRow).toContainText('To samira@studio.example');
  const firstTime = firstRow.locator('.scheduled-row-when time');
  await expect(firstTime).toContainText('Scheduled for');
  const initialDeliverAt = await firstTime.getAttribute('datetime');

  // 3) Reschedule to a custom date and time.
  await firstRow.getByTestId('mail-scheduled-reschedule').click();
  await page.getByRole('menu').filter({ visible: true }).getByRole('menuitem', { name: /^Pick a date and time/ }).click();
  const rescheduleDialog = page.getByRole('dialog', { name: 'Reschedule send' });
  await rescheduleDialog.getByLabel('Date and time').fill(daysFromNow(4));
  await rescheduleDialog.getByRole('button', { name: 'Reschedule', exact: true }).click();
  await expect(rescheduleDialog).toBeHidden();
  await expect(firstTime).not.toHaveAttribute('datetime', initialDeliverAt ?? '');
  await expect(scheduledNav).toHaveAccessibleName(/^Scheduled\s*1$/);

  // 4) Schedule a second message using the custom picker from the composer.
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  await addRecipient(sheet, 'rowan@grove.example');
  await sheet.getByLabel('Subject', { exact: true }).fill('Next week note');
  await sheet.getByTestId('compose-body').click();
  await page.keyboard.type('Custom scheduled body.');

  await sheet.getByTestId('compose-schedule-send').click();
  await page.getByRole('menu').filter({ visible: true }).getByRole('menuitem', { name: /^Pick a date and time/ }).click();
  const scheduleDialog = page.getByRole('dialog', { name: 'Schedule send' });
  await scheduleDialog.getByLabel('Date and time').fill(daysFromNow(3));
  await scheduleDialog.getByRole('button', { name: 'Schedule send', exact: true }).click();
  await expect(scheduleDialog).toBeHidden();
  await expect(sheet).toHaveCount(0);

  await expect(scheduledNav).toHaveAccessibleName(/^Scheduled\s*2$/);
  await expect(scheduledView.getByTestId('mail-scheduled-count')).toHaveText('2');

  // 5) Turn "Tomorrow brief" back into a draft and verify its fields come back.
  await firstRow.getByRole('button', { name: 'Back to draft' }).click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Tomorrow brief');
  await expect(sheet.getByRole('list', { name: 'To recipients' })).toContainText('samira@studio.example');
  await expect(sheet.getByTestId('compose-body')).toContainText('Sending this in the morning.');
  await expect(scheduledNav).toHaveAccessibleName(/^Scheduled\s*1$/);
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  // 6) Send the remaining scheduled message now and confirm SMTP receives only it.
  const secondRow = scheduledView.getByTestId('mail-scheduled-row').filter({ hasText: 'Next week note' });
  await secondRow.getByRole('button', { name: 'Send now' }).click();
  await expect(secondRow).toHaveCount(0);
  await expect(scheduledNav).toHaveAccessibleName(/^Scheduled$/);
  await expect(scheduledView).toContainText('No scheduled messages.');

  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.to).toEqual(['rowan@grove.example']);
  expect(sent!.data).toContain('Subject: Next week note');
  expect(sent!.data).toContain('Custom scheduled body.');
});

test('schedules a Mail-first meeting invite, restores invite on Back to draft, and creates the Calendar event on delivery', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: null });
  await setPreferences(context, origin, { calendar_timezone: 'America/New_York' });
  await page.goto('/mail');

  const unified = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' });
  const scheduledNav = unified.getByRole('button', { name: /^Scheduled/ });
  const sheet = page.getByTestId('compose-sheet');
  const strip = sheet.getByTestId('compose-invite-strip');

  // 1) Compose a meeting invite and schedule it for Tomorrow.
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  await expect(sheet).toBeVisible();
  await sheet.getByTestId('compose-invite-toggle').click();
  await expect(strip).toBeVisible();

  await addRecipient(sheet, 'samira@studio.example');
  await sheet.getByLabel('Subject', { exact: true }).fill('Scheduled roadmap review');
  await strip.getByLabel('Start', { exact: true }).fill('2027-05-14T13:00');
  await strip.getByLabel('End', { exact: true }).fill('2027-05-14T14:00');
  await strip.getByLabel('Location', { exact: true }).fill('North Hall');
  await strip.getByLabel('Video meeting link', { exact: true }).fill('https://meet.google.com/sch-edul-edd');

  await sheet.getByTestId('compose-schedule-send').click();
  await page.getByRole('menu').filter({ visible: true }).getByRole('menuitem', { name: /^Tomorrow/ }).click();
  await expect(sheet).toHaveCount(0);
  await expect(scheduledNav).toHaveAccessibleName(/^Scheduled\s*1$/);

  // Neither SMTP nor Calendar event should exist yet while scheduled.
  expect(await fakeMail.smtpMessages()).toHaveLength(0);
  const beforeRes = await context.request.get(
    `${origin}/api/v1/calendar/occurrences?start=2027-05-13&end=2027-05-16&timezone=America/New_York`,
  );
  await expect(beforeRes).toBeOK();
  const beforeBody = (await beforeRes.json()) as { items: { summary: string }[] };
  expect(beforeBody.items.find((item) => item.summary === 'Scheduled roadmap review')).toBeUndefined();

  // 2) Turn back to draft and confirm invite fields come back intact.
  await scheduledNav.click();
  const scheduledView = page.getByTestId('mail-scheduled-view');
  const row = scheduledView.getByTestId('mail-scheduled-row').filter({ hasText: 'Scheduled roadmap review' });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Back to draft' }).click();

  await expect(sheet).toBeVisible();
  await expect(strip).toBeVisible();
  await expect(strip.getByLabel('Start', { exact: true })).toHaveValue('2027-05-14T13:00');
  await expect(strip.getByLabel('End', { exact: true })).toHaveValue('2027-05-14T14:00');
  await expect(strip.getByLabel('Location', { exact: true })).toHaveValue('North Hall');
  await expect(strip.getByLabel('Video meeting link', { exact: true })).toHaveValue('https://meet.google.com/sch-edul-edd');

  // 3) Re-schedule and click Send now -> email sends AND Calendar event is created on delivery.
  await sheet.getByTestId('compose-schedule-send').click();
  await page.getByRole('menu').filter({ visible: true }).getByRole('menuitem', { name: /^Tomorrow/ }).click();
  await expect(sheet).toHaveCount(0);
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Send now' }).click();

  await expect(page.getByTestId('compose-notice')).toContainText('Message sent and added to your Calendar');
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.data).toContain('text/calendar');
  expect(sent!.data).toContain('invite.ics');

  const afterRes = await context.request.get(
    `${origin}/api/v1/calendar/occurrences?start=2027-05-13&end=2027-05-16&timezone=America/New_York`,
  );
  await expect(afterRes).toBeOK();
  const afterBody = (await afterRes.json()) as { items: { id: string; summary: string }[] };
  const created = afterBody.items.find((item) => item.summary === 'Scheduled roadmap review');
  expect(created).toBeDefined();
});
