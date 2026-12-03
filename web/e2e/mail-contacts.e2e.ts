import type { BrowserContext, Page } from '@playwright/test';
import { admin, composeRecipients, connectLocalBridgeMailAccount, expect, post, test } from './instance';

type Item = { id: string; etag: string };

async function addContact(context: BrowserContext, origin: string, bookID: string, first: string, last: string, email: string) {
  return post<Item>(context, origin, `/address-books/${bookID}/contacts`, {
    first_name: first, last_name: last,
    details: [{ line: -1, kind: 'EMAIL', label: '', value: email }],
  });
}

async function discardCompose(page: Page) {
  const sheet = page.getByTestId('compose-sheet');
  await sheet.getByRole('button', { name: 'Discard draft' }).click();
  await expect(sheet).toHaveCount(0);
}

test('adds a sender to Contacts and suggests Contacts before recent correspondents', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  const friends = await post<Item>(context, origin, '/address-books', { name: 'Friends' });
  await post(context, origin, '/address-books', { name: 'Work' });
  await addContact(context, origin, friends.id, 'Daniel', 'Contact', 'daniel@corp.example');
  await fakeMail.deliverMessage({
    from: 'Quinn Harper <quinn@harper.example>',
    to: ['Alice <alice@example.test>'],
    subject: 'Trail map',
    body: 'Here is the map.',
    date: '2026-11-20T09:00:00Z',
  });
  await fakeMail.deliverMessage({
    from: 'Dana Reed <dana@corp.example>',
    to: ['alice@example.test'],
    subject: 'Budget',
    body: 'Numbers attached.',
    date: '2026-11-21T09:00:00Z',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal', smtp_host: fakeMail.smtpHost, smtp_port: fakeMail.smtpPort, smtp_security: 'local_bridge',
  });

  await page.goto('/mail');
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Trail map/ }).click();
  const reading = page.getByTestId('mail-reading-pane');
  // The message details list everyone, each with the person menu.
  await reading.getByRole('button', { name: /^to me/ }).click();
  await page.getByTestId('mail-message-details').getByRole('button', { name: 'Quinn Harper <quinn@harper.example>', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Add to Contacts…' }).click();
  const dialog = page.getByTestId('add-to-contacts-dialog');
  await expect(dialog.getByLabel('Email')).toHaveValue('quinn@harper.example');
  await expect(dialog.getByLabel('First name')).toHaveValue('Quinn');
  await expect(dialog.getByLabel('Last name')).toHaveValue('Harper');
  await dialog.getByLabel('Address Book').selectOption({ label: 'Work' });
  await dialog.getByRole('button', { name: 'Add to Contacts' }).click();
  await expect(dialog.getByRole('status')).toHaveText('quinn@harper.example is in Work now.');
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toHaveCount(0);

  // The details stay open, and the same menu writes to the sender.
  await page.getByTestId('mail-message-details').getByRole('button', { name: 'Quinn Harper <quinn@harper.example>', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Write email' }).click();
  await expect(composeRecipients(page, 'To')).toContainText('quinn@harper.example');
  await discardCompose(page);

  await page.keyboard.press('c');
  const to = page.getByTestId('compose-sheet').getByRole('combobox', { name: 'To', exact: true });
  await to.fill('qu');
  const list = page.getByRole('listbox', { name: 'To suggestions' });
  await expect(list.getByRole('option')).toHaveCount(1);
  await expect(list.getByRole('option').first()).toContainText('Quinn Harper');
  await expect(list.getByRole('option').first()).toContainText('Work');

  // Saved Contacts come first, then people heard from.
  await to.fill('corp');
  await expect(list.getByRole('option')).toHaveCount(2);
  await expect(list.getByRole('option').nth(0)).toContainText('daniel@corp.example');
  await expect(list.getByRole('option').nth(1)).toContainText('dana@corp.example');
  await expect(list.getByRole('option').nth(1)).toContainText('Recent');
  await expect(to).toHaveAttribute('aria-expanded', 'true');
  await expect(list.getByRole('option').nth(0)).toHaveAttribute('aria-selected', 'true');
  await to.press('ArrowDown');
  await expect(list.getByRole('option').nth(1)).toHaveAttribute('aria-selected', 'true');
  await to.press('Enter');
  await expect(composeRecipients(page, 'To')).toContainText('dana@corp.example');
  await expect(to).toHaveValue('');

  // A picked address is not suggested again; Escape closes only the list.
  await to.fill('corp');
  await expect(list.getByRole('option')).toHaveCount(1);
  await to.press('Escape');
  await expect(list).toBeHidden();
  await expect(page.getByTestId('compose-sheet')).toBeVisible();
  await discardCompose(page);
});

test('emails a Contact, a Contact Group in Bcc, and Calendar attendees from the composer', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const home = await post<Item>(context, origin, '/address-books', { name: 'Home' });
  const ada = await addContact(context, origin, home.id, 'Ada', 'Lovelace', 'ada@example.test');
  const grace = await addContact(context, origin, home.id, 'Grace', 'Hopper', 'grace@example.test');
  const group = await post<Item>(context, origin, `/address-books/${home.id}/groups`, { name: 'Neighbors' });
  await expect(await context.request.patch(`${origin}/api/v1/contact-groups/${group.id}`, {
    headers: { Origin: origin, 'If-Match': group.etag },
    data: { add_contact_ids: [ada.id, grace.id] },
  })).toBeOK();

  await page.goto(`/contacts?contact=${ada.id}`);
  await page.getByRole('button', { name: 'ada@example.test', exact: true }).click();
  await expect(composeRecipients(page, 'To')).toContainText('ada@example.test');
  await discardCompose(page);

  await page.getByRole('button', { name: 'More actions for Neighbors' }).click();
  await page.getByRole('menuitem', { name: 'Email group' }).click();
  await expect(composeRecipients(page, 'Bcc')).toContainText('ada@example.test');
  await expect(composeRecipients(page, 'Bcc')).toContainText('grace@example.test');
  await expect(composeRecipients(page, 'To').getByRole('button', { name: /^Remove / })).toHaveCount(0);
  await discardCompose(page);

  const calendar = await post<Item>(context, origin, '/calendars', { name: 'Personal' });
  const invite = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Outpost//e2e//EN',
    'BEGIN:VEVENT', 'UID:mail-contacts-invite@example.test', 'DTSTAMP:20270101T000000Z',
    'DTSTART:20270314T170000Z', 'DTEND:20270314T180000Z', 'SUMMARY:Garden plan',
    'ORGANIZER;CN=Olive Organizer:mailto:olive@example.test',
    'ATTENDEE;CN=Pat:mailto:pat@example.test',
    'ATTENDEE;CN=Lee:mailto:lee@example.test',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
  const imported = await context.request.post(`${origin}/api/v1/calendar/imports`, {
    headers: { Origin: origin, 'Idempotency-Key': crypto.randomUUID() },
    data: { calendar_id: calendar.id, icalendar: invite },
  });
  await expect(imported).toBeOK();
  await expect.poll(async () => {
    const response = await context.request.get(`${origin}/api/v1/calendar/events`);
    return ((await response.json()) as { items: { summary: string }[] }).items.map(({ summary }) => summary);
  }).toContain('Garden plan');

  await page.goto('/calendar?view=agenda&date=2027-03-14');
  await page.getByRole('button', { name: 'Garden plan', exact: true }).click();
  const details = page.getByRole('dialog', { name: 'Garden plan' });
  await expect(details.getByRole('button', { name: 'olive@example.test' })).toBeVisible();
  await details.getByRole('button', { name: 'lee@example.test' }).click();
  await expect(details).toBeHidden();
  await expect(composeRecipients(page, 'To')).toContainText('lee@example.test');
  await discardCompose(page);
});
