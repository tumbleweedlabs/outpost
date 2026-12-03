import type { Page } from '@playwright/test';
import { admin, connectLocalBridgeMailAccount, expect, post, test, type FakeMailServer } from './instance';

// newEvent fills in a timed event with attendees and saves it.
async function newEvent(page: Page, title: string, attendees: string) {
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  const quick = page.getByRole('dialog', { name: 'New event' });
  await quick.getByLabel('Event title').fill(title);
  await quick.getByRole('button', { name: 'More options' }).click();
  const full = page.getByRole('dialog', { name: 'Event options' });
  await full.getByLabel('Start', { exact: true }).fill('2027-03-15T10:00');
  await full.getByLabel('End', { exact: true }).fill('2027-03-15T11:00');
  await full.getByRole('combobox', { name: 'Add attendee' }).fill(attendees);
  await full.getByRole('button', { name: 'Save event' }).click();
}

async function calendarMessages(fakeMail: FakeMailServer) {
  return (await fakeMail.smtpMessages()).map(({ from, to, data }) => ({
    from, to: [...to].sort(), method: /method=(REQUEST|CANCEL)/.exec(data)?.[1], subject: /^Subject: (.*)$/m.exec(data)?.[1],
  }));
}

test('emails attendees of a local event only when the User says to', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal', smtp_host: fakeMail.smtpHost, smtp_port: fakeMail.smtpPort, smtp_security: 'local_bridge',
  });
  await post(context, origin, '/calendars', { name: 'Personal' });
  await page.goto('/calendar?view=week&date=2027-03-15');

  await newEvent(page, 'Trail planning', 'bob@example.test, cy@example.test');
  const ask = page.getByRole('dialog', { name: 'Email the attendees?' });
  await expect(ask.getByText('bob@example.test, cy@example.test')).toBeVisible();
  await expect(ask.getByText(fakeMail.username)).toBeVisible();
  await ask.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(ask).toBeHidden();
  await expect.poll(() => calendarMessages(fakeMail)).toEqual([{
    from: fakeMail.username, to: ['bob@example.test', 'cy@example.test'], method: 'REQUEST', subject: 'Invitation: Trail planning',
  }]);

  // A new place, saved without emailing anyone: the event changes, no mail.
  await page.getByRole('button', { name: 'Trail planning', exact: true }).click();
  await page.getByRole('dialog', { name: 'Trail planning' }).getByRole('button', { name: 'Edit event' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit event' });
  await editor.getByRole('button', { name: 'More options' }).click();
  await editor.getByLabel('Location').fill('Trailhead');
  await editor.getByRole('button', { name: 'Save event' }).click();
  await expect(ask.getByText('Update')).toBeVisible();
  await ask.getByRole('button', { name: "Don't send" }).click();
  await expect(ask).toBeHidden();
  await page.getByRole('button', { name: 'Trail planning', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Trail planning' }).getByText('Trailhead')).toBeVisible();
  await page.keyboard.press('Escape');

  // Removing Cy and deleting the event each email what changed.
  await page.getByRole('button', { name: 'Trail planning', exact: true }).click();
  await page.getByRole('dialog', { name: 'Trail planning' }).getByRole('button', { name: 'Edit event' }).click();
  await editor.getByRole('button', { name: 'More options' }).click();
  await editor.getByRole('list', { name: 'Attendees' }).getByRole('button', { name: 'Remove cy@example.test' }).click();
  await editor.getByRole('button', { name: 'Save event' }).click();
  await ask.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(ask).toBeHidden();
  await expect.poll(async () => (await calendarMessages(fakeMail)).slice(1)).toEqual(expect.arrayContaining([
    { from: fakeMail.username, to: ['bob@example.test'], method: 'REQUEST', subject: 'Updated invitation: Trail planning' },
    { from: fakeMail.username, to: ['cy@example.test'], method: 'CANCEL', subject: 'Canceled: Trail planning' },
  ]));
  expect(await calendarMessages(fakeMail)).toHaveLength(3);
});

test('keeps a Calendar message out of the draft actions when it fails', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal', smtp_host: fakeMail.smtpHost, smtp_port: fakeMail.smtpPort, smtp_security: 'local_bridge',
  });
  await post(context, origin, '/calendars', { name: 'Personal' });
  await page.goto('/calendar?view=week&date=2027-03-15');
  await newEvent(page, 'Site visit', 'bob@example.test');
  const ask = page.getByRole('dialog', { name: 'Email the attendees?' });
  await expect(ask.getByText(fakeMail.username)).toBeVisible();
  // The provider password changes, so the send is refused.
  await fakeMail.setPassword(fakeMail.username, 'rotated-app-password');
  await ask.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(ask).toBeHidden();

  await page.goto('/mail');
  await page.getByTestId('mail-outbox-nav').click();
  const row = page.getByTestId('mail-outbox-row').filter({ hasText: 'Invitation: Site visit' });
  await expect(row).toHaveAttribute('data-status', 'failed');
  await expect(row.getByRole('button', { name: 'Discard' })).toBeVisible();
  await expect(row.getByRole('button', { name: 'Edit as draft' })).toHaveCount(0);
});

test('saves an event with attendees and says why nobody is emailed without a Mail Account', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/calendars', { name: 'Personal' });
  await page.goto('/calendar?view=week&date=2027-03-15');
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  const quick = page.getByRole('dialog', { name: 'New event' });
  await quick.getByLabel('Event title').fill('Solo hike');
  await quick.getByRole('button', { name: 'More options' }).click();
  const full = page.getByRole('dialog', { name: 'Event options' });
  await full.getByRole('combobox', { name: 'Add attendee' }).fill('bob@example.test');
  await full.getByRole('combobox', { name: 'Add attendee' }).press('Enter');
  await expect(full.getByRole('note')).toHaveText(/won't be emailed/);
  await full.getByRole('button', { name: 'Save event' }).click();
  await expect(full).toBeHidden();
  await expect(page.getByRole('dialog', { name: 'Email the attendees?' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Solo hike', exact: true })).toBeVisible();
  expect(await fakeMail.smtpMessages()).toEqual([]);
});
