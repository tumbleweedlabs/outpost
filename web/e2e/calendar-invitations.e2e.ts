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

test('shows Calendar attendee suggestions across keystrokes without stale Enter picks', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/calendars', { name: 'Personal' });
  const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'Friends' });
  await post(context, origin, `/address-books/${book.id}/contacts`, {
    first_name: 'Daniel',
    last_name: 'Contact',
    details: [{ line: -1, kind: 'EMAIL', label: '', value: 'daniel@corp.example' }],
  });
  await post(context, origin, `/address-books/${book.id}/contacts`, {
    first_name: 'Dana',
    last_name: 'Reed',
    details: [{ line: -1, kind: 'EMAIL', label: '', value: 'dana@corp.example' }],
  });

  const gates = new Map<string, {
    markRequested: () => void;
    requested: Promise<void>;
    release: () => void;
    released: Promise<void>;
    failStatus?: number;
  }>();
  function addGate(query: string, failStatus?: number) {
    let markRequested!: () => void;
    let release!: () => void;
    const requested = new Promise<void>((resolve) => {
      markRequested = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gate = { markRequested, requested, release, released, failStatus };
    gates.set(query, gate);
    return gate;
  }

  const danGate = addGate('dan');
  const dazGate = addGate('daz');
  const typedEmailGate = addGate('newguest@example.test');
  const errorGate = addGate('failquery', 500);

  await page.route('**/api/v1/contacts/search*', async (route) => {
    const q = new URL(route.request().url()).searchParams.get('q') ?? '';
    const gate = gates.get(q);
    if (!gate) {
      await route.continue().catch(() => {});
      return;
    }
    gate.markRequested();
    await gate.released;
    if (gate.failStatus) {
      await route.fulfill({
        status: gate.failStatus,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'internal', message: 'search failed' }),
      }).catch(() => {});
      return;
    }
    await route.continue().catch(() => {});
  });

  try {
    await page.goto('/calendar?view=week&date=2027-03-15');
    await page.getByRole('button', { name: 'New event', exact: true }).click();
    const quick = page.getByRole('dialog', { name: 'New event' });
    await quick.getByLabel('Event title').fill('Lunch sync');
    await quick.getByRole('button', { name: 'More options' }).click();
    const full = page.getByRole('dialog', { name: 'Event options' });
    const input = full.getByRole('combobox', { name: 'Add attendee' });
    const list = full.getByRole('listbox');

    // 1. Matching suggestions stay visible across keystrokes while a newer
    // search is in flight (no dropdown wipe).
    await input.fill('da');
    await expect(list.getByRole('option')).toHaveCount(2);
    await input.fill('dan');
    await danGate.requested;
    await expect(list.getByRole('option')).toHaveCount(2);
    danGate.release();

    // 2. Typing non-matching characters drops stale Contacts while in flight,
    // so Enter never picks a stale Contact from the previous keystroke.
    await input.fill('daz');
    await dazGate.requested;
    await expect(list.getByRole('option')).toHaveCount(0);
    await input.press('Enter');
    await expect(full.getByRole('list', { name: 'Attendees' })).toHaveCount(0);
    dazGate.release();

    // 3. A complete typed email stays selectable ("Add <email>") even while
    // its Contacts search is still in flight.
    await input.fill('newguest@example.test');
    await typedEmailGate.requested;
    await expect(list.getByRole('option', { name: 'Add newguest@example.test' })).toBeVisible();
    await input.press('Enter');
    await expect(full.getByRole('list', { name: 'Attendees' })).toContainText('newguest@example.test');
    await expect(input).toHaveValue('');
    await expect(list.getByRole('option')).toHaveCount(0);
    typedEmailGate.release();

    // 4. Picking a Contact clears input and closes suggestions cleanly,
    // Escape closes only the list, and comma-separated addresses split cleanly.
    await input.fill('dana');
    await expect(list.getByRole('option')).toHaveCount(1);
    await expect(list.getByRole('option').first()).toContainText('dana@corp.example');
    await input.press('Enter');
    await expect(full.getByRole('list', { name: 'Attendees' })).toContainText('dana@corp.example');
    await expect(input).toHaveValue('');
    await expect(list.getByRole('option')).toHaveCount(0);

    await input.fill('daniel');
    await expect(list.getByRole('option')).toHaveCount(1);
    await input.press('Escape');
    await expect(list.getByRole('option')).toHaveCount(0);
    await expect(full).toBeVisible();

    await input.fill('one@example.test, two@example.test;');
    await expect(full.getByRole('list', { name: 'Attendees' })).toContainText('one@example.test');
    await expect(full.getByRole('list', { name: 'Attendees' })).toContainText('two@example.test');
    await expect(input).toHaveValue('');

    // 5. Error alert only shows for the current failing query and clears when
    // the input changes.
    errorGate.release();
    await input.fill('failquery');
    await errorGate.requested;
    await expect(full.getByRole('alert')).toHaveText('Could not search Contacts.');
    await input.fill('');
    await expect(full.getByRole('alert')).toHaveCount(0);
  } finally {
    for (const gate of gates.values()) {
      gate.release();
    }
    await page.unroute('**/api/v1/contacts/search*');
  }
});
