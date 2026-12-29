import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Page } from '@playwright/test';
import {
  admin,
  connectLocalBridgeMailAccount,
  expect,
  pickDate,
  pickTime,
  post,
  test,
  type FakeMailServer,
} from './instance';

test.use({ preSeedAdmin: true });

/** Returns a UTC date helper anchored on the Monday at least `minDaysAhead` days from today so RSVP E2E fixtures never expire. */
function futureMonday(minDaysAhead = 60) {
  const base = new Date(Date.now() + minDaysAhead * 86_400_000);
  base.setUTCHours(0, 0, 0, 0);
  const offsetToMonday = (8 - base.getUTCDay()) % 7;
  base.setUTCDate(base.getUTCDate() + offsetToMonday);
  return (dayOffset = 0) => {
    const d = new Date(base.getTime() + dayOffset * 86_400_000);
    const ymd = d.toISOString().slice(0, 10);
    return { ymd, compact: ymd.replaceAll('-', '') };
  };
}

// newEvent fills in a timed event with attendees and saves it.
async function newEvent(page: Page, title: string, attendees: string) {
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  const quick = page.getByRole('dialog', { name: 'New event' });
  await quick.getByLabel('Event title').fill(title);
  await quick.getByRole('button', { name: 'More options' }).click();
  const full = page.getByRole('dialog', { name: 'Event options' });
  await pickDate(full.getByTestId('calendar-event-start-date'), '2027-03-15');
  await pickTime(full.getByTestId('calendar-event-start-time'), '10:00');
  await pickDate(full.getByTestId('calendar-event-end-date'), '2027-03-15');
  await pickTime(full.getByTestId('calendar-event-end-time'), '11:00');
  await full.getByRole('combobox', { name: 'Add attendee' }).fill(attendees);
  await full.getByRole('button', { name: 'Save event' }).click();
}

async function calendarMessages(fakeMail: FakeMailServer) {
  return (await fakeMail.smtpMessages()).map(({ from, to, data }) => ({
    from,
    to: [...to].sort(),
    method: /method=(REQUEST|CANCEL)/.exec(data)?.[1],
    subject: /^Subject: (.*)$/m.exec(data)?.[1],
  }));
}

test('emails attendees of a local event only when the User says to', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });
  await post(context, origin, '/calendars', { name: 'Personal' });
  await page.goto('/calendar?view=week&date=2027-03-15');

  await newEvent(page, 'Trail planning', 'bob@example.test, cy@example.test');
  const ask = page.getByRole('dialog', { name: 'Email the attendees?' });
  await expect(ask.getByText('bob@example.test, cy@example.test')).toBeVisible();
  await expect(ask.getByText(fakeMail.username)).toBeVisible();
  await ask.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(ask).toBeHidden();
  await expect
    .poll(() => calendarMessages(fakeMail))
    .toEqual([
      {
        from: fakeMail.username,
        to: ['bob@example.test', 'cy@example.test'],
        method: 'REQUEST',
        subject: 'Invitation: Trail planning',
      },
    ]);

  // A new place, saved without emailing anyone: the event changes, no mail.
  await page.getByRole('button', { name: 'Trail planning', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Trail planning' })
    .getByRole('button', { name: 'Edit event' })
    .click();
  const editor = page.getByRole('dialog', { name: 'Edit event' });
  await editor.getByRole('button', { name: 'More options' }).click();
  await editor.getByLabel('Location').fill('Trailhead');
  await editor.getByRole('button', { name: 'Save event' }).click();
  await expect(ask.getByText('Update')).toBeVisible();
  await ask.getByRole('button', { name: "Don't send" }).click();
  await expect(ask).toBeHidden();
  await page.getByRole('button', { name: 'Trail planning', exact: true }).click();
  await expect(
    page.getByRole('dialog', { name: 'Trail planning' }).getByText('Trailhead'),
  ).toBeVisible();
  await page.keyboard.press('Escape');

  // Removing Cy and deleting the event each email what changed.
  await page.getByRole('button', { name: 'Trail planning', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Trail planning' })
    .getByRole('button', { name: 'Edit event' })
    .click();
  await editor.getByRole('button', { name: 'More options' }).click();
  await editor
    .getByRole('list', { name: 'Attendees' })
    .getByRole('button', { name: 'Remove cy@example.test' })
    .click();
  await editor.getByRole('button', { name: 'Save event' }).click();
  await ask.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(ask).toBeHidden();
  await expect
    .poll(async () => (await calendarMessages(fakeMail)).slice(1))
    .toEqual(
      expect.arrayContaining([
        {
          from: fakeMail.username,
          to: ['bob@example.test'],
          method: 'REQUEST',
          subject: 'Updated invitation: Trail planning',
        },
        {
          from: fakeMail.username,
          to: ['cy@example.test'],
          method: 'CANCEL',
          subject: 'Canceled: Trail planning',
        },
      ]),
    );
  expect(await calendarMessages(fakeMail)).toHaveLength(3);
});

test('keeps a Calendar message out of the draft actions when it fails', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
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

test('saves an event with attendees and says why nobody is emailed without a Mail Account', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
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

  const gates = new Map<
    string,
    {
      markRequested: () => void;
      requested: Promise<void>;
      release: () => void;
      released: Promise<void>;
      failStatus?: number;
    }
  >();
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
      await route
        .fulfill({
          status: gate.failStatus,
          contentType: 'application/json',
          body: JSON.stringify({ code: 'internal', message: 'search failed' }),
        })
        .catch(() => {});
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
    await expect(full.getByRole('list', { name: 'Attendees' })).toContainText(
      'newguest@example.test',
    );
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

test('answers a recurring email invitation for this event only or all events and shows per-occurrence attendee badges', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  const me = fakeMail.username;
  await post(context, origin, '/auth/setup', admin);
  const prefsURL = origin + '/api/v1/me/preferences';
  const curPrefs = await context.request.get(prefsURL);
  await expect(curPrefs).toBeOK();
  await expect(
    await context.request.patch(prefsURL, {
      headers: { Origin: origin, 'If-Match': curPrefs.headers().etag ?? '*' },
      data: { calendar_timezone: 'UTC' },
    }),
  ).toBeOK();

  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });

  const day = futureMonday(60);
  const week1 = day(0);
  const week2 = day(7);
  const recurringInvite = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//EN',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    'UID:weekly-standup-rsvp@example.com',
    'SEQUENCE:0',
    'DTSTAMP:20260101T120000Z',
    `DTSTART:${week1.compact}T100000Z`,
    `DTEND:${week1.compact}T110000Z`,
    'RRULE:FREQ=WEEKLY;COUNT=3',
    'SUMMARY:Weekly standup',
    'ORGANIZER;CN=Ada Organizer:mailto:ada@example.com',
    'ATTENDEE;CN=Ada Organizer;PARTSTAT=ACCEPTED:mailto:ada@example.com',
    'ATTENDEE;CN=Bob Guest;PARTSTAT=TENTATIVE:mailto:bob@example.com',
    'ATTENDEE;CN=Cy Guest;PARTSTAT=NEEDS-ACTION:mailto:cy@example.com',
    `ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${me}`,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');

  const rawMail = [
    'From: Ada Organizer <ada@example.com>',
    `To: ${me}`,
    'Subject: Invitation: Weekly standup',
    'Message-ID: <weekly-standup-1@example.com>',
    'Date: Fri, 01 Jan 2027 12:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="alt"',
    '',
    '--alt',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Join the weekly standup.',
    '--alt',
    'Content-Type: text/calendar; charset=utf-8; method=REQUEST',
    '',
    recurringInvite,
    '--alt--',
    '',
  ].join('\r\n');

  await fakeMail.deliverMessage({ subject: 'Invitation: Weekly standup', body: '', raw: rawMail });
  await post(context, origin, `/mail/accounts/${account.id}/sync`);
  await expect
    .poll(async () => {
      const resp = await context.request.get(origin + '/api/v1/mail/messages');
      const body = (await resp.json()) as { items?: { id: string; subject: string }[] };
      return body.items?.find((m) => m.subject === 'Invitation: Weekly standup')?.id ?? '';
    })
    .not.toBe('');

  const listResp = await context.request.get(origin + '/api/v1/mail/messages');
  const messageID = (
    (await listResp.json()) as { items: { id: string; subject: string }[] }
  ).items.find((m) => m.subject === 'Invitation: Weekly standup')!.id;
  const calendarsResp = await context.request.get(origin + '/api/v1/calendars');
  const calendarID = ((await calendarsResp.json()) as { items: { id: string }[] }).items[0]!.id;

  // Accept the whole series once from Mail so it is saved in Calendar as an email invitation.
  await post(context, origin, `/mail/messages/${messageID}/invitation/response`, {
    status: 'accepted',
    calendar_id: calendarID,
  });
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);

  const requestedRecurrenceIDs: string[] = [];
  const submittedResponses: unknown[] = [];
  await page.route('**/api/v1/calendar/events/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === 'GET' && url.searchParams.has('recurrence_id')) {
      requestedRecurrenceIDs.push(url.searchParams.get('recurrence_id')!);
    }
    await route.continue();
  });
  await page.route('**/api/v1/calendar/events/*/response', async (route) => {
    submittedResponses.push(route.request().postDataJSON());
    await route.continue();
  });

  try {
    await page.goto(`/calendar?view=agenda&date=${week1.ymd}`);
    await page.getByRole('button', { name: 'Weekly standup', exact: true }).first().click();

    const details = page.getByRole('dialog', { name: 'Weekly standup' });
    const attendees = details.getByTestId('calendar-attendee-statuses');
    await expect(
      attendees.getByRole('listitem').filter({ hasText: 'ada@example.com' }),
    ).toContainText('Accepted');
    await expect(
      attendees.getByRole('listitem').filter({ hasText: 'bob@example.com' }),
    ).toContainText('Maybe');
    await expect(
      attendees.getByRole('listitem').filter({ hasText: 'cy@example.com' }),
    ).toContainText('Pending');
    await expect(attendees.getByRole('listitem').filter({ hasText: me })).toContainText('Accepted');
    expect(requestedRecurrenceIDs).toContain(`${week1.ymd}T10:00:00Z`);

    const rsvpStatus = details.getByTestId('calendar-rsvp-status');
    await expect(rsvpStatus).toHaveText("You're going");
    await expect(details.getByRole('button', { name: 'Accept' })).toHaveCount(0);

    // Expanding Edit RSVP reveals Accept, Maybe, Decline plus This event only / All events.
    await details.getByTestId('calendar-edit-rsvp').click();
    const rsvpEditor = details.getByTestId('calendar-rsvp-editor');
    await expect(rsvpEditor.getByRole('radio', { name: 'This event only' })).toBeChecked();
    await expect(rsvpEditor.getByRole('radio', { name: 'All events' })).toBeVisible();
    await expect(rsvpEditor.getByText(/This and following/i)).toHaveCount(0);
    await expect(rsvpEditor.getByRole('button', { name: 'Accept' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Decline just this occurrence: Outlook-style decline dialog restricts scope to This event only / All events.
    await rsvpEditor.getByRole('button', { name: 'Decline' }).click();
    const prompt = page.getByTestId('calendar-decline-dialog');
    await expect(prompt).toBeVisible();
    await expect(prompt.getByRole('radio', { name: 'This event only' })).toBeChecked();
    await expect(prompt.getByRole('radio', { name: 'All events' })).toBeVisible();
    await expect(prompt.getByText(/This and following/i)).toHaveCount(0);

    await prompt.getByTestId('calendar-decline-send').click();
    await expect(prompt).toBeHidden();
    await expect(page.getByTestId('calendar-event-popover')).toBeHidden();
    await expect(
      page.getByTestId('toast').filter({ hasText: 'Moved "Weekly standup" to Trash' }),
    ).toBeVisible();

    expect(submittedResponses[0]).toEqual({
      status: 'declined',
      scope: 'occurrence',
      recurrence_id: `${week1.ymd}T10:00:00Z`,
      notify: true,
    });

    await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(2);
    const secondReply = (await fakeMail.smtpMessages())[1]!;
    expect(secondReply.data).toContain('METHOD:REPLY');
    expect(secondReply.data).toContain('RECURRENCE-ID');
    expect(secondReply.data).toMatch(/PARTSTAT=(3D)?DECLINED/);

    // Week 1 occurrence is cleared off the grid, while Week 2 occurrence stays live and Accepted.
    const week1Day = page.locator('.calendar-agenda > div', {
      has: page.locator(`h3 time[datetime="${week1.ymd}"]`),
    });
    await expect(week1Day.getByRole('button', { name: 'Weekly standup', exact: true })).toHaveCount(
      0,
    );

    // Click Undo on the decline toast -> restores occurrence 1 as declined and shows persistent restore toast.
    await page
      .getByTestId('toast')
      .filter({ hasText: 'Moved "Weekly standup" to Trash' })
      .getByRole('button', { name: 'Undo' })
      .click();
    const restoreToast = page
      .getByTestId('toast')
      .filter({ hasText: "Restored. You'd declined this." });
    await expect(restoreToast).toBeVisible();
    await expect(restoreToast).toHaveAttribute('data-persistent', 'true');
    await expect(restoreToast.getByRole('button', { name: 'Accept' })).toBeVisible();
    await expect(restoreToast.getByRole('button', { name: 'Maybe' })).toBeVisible();
    await expect(restoreToast.getByRole('button', { name: 'Keep private' })).toBeVisible();

    // Scope-aware recurring delete: opening the declined occurrence and clicking Move to Trash
    // starts with plain Trash for "This event only", then switching to "All events" (series is still Accepted)
    // switches immediately into the Outlook-style decline dialog instead of silently deleting the series.
    await week1Day.getByRole('button', { name: 'Weekly standup', exact: true }).click();
    await expect(details.getByTestId('calendar-rsvp-status')).toHaveText('You declined');
    await details.getByRole('button', { name: 'Move to Trash' }).click();
    const scopeDeleteDialog = page.getByRole('dialog', { name: 'Move recurring event to Trash?' });
    await expect(scopeDeleteDialog).toBeVisible();
    await expect(scopeDeleteDialog.getByRole('radio', { name: 'This event only' })).toBeChecked();
    await scopeDeleteDialog.getByRole('radio', { name: 'All events' }).click();
    const switchedDecline = page.getByTestId('calendar-decline-dialog');
    await expect(switchedDecline).toBeVisible();
    await expect(switchedDecline.getByRole('radio', { name: 'All events' })).toBeChecked();
    await expect(switchedDecline.getByTestId('calendar-decline-send')).toBeVisible();
    await switchedDecline.getByRole('button', { name: 'Cancel' }).click();
    await details.getByRole('button', { name: 'Close' }).click();

    // Choosing Maybe on the restore toast sends single-occurrence tentative reply and closes the toast.
    await restoreToast.getByRole('button', { name: 'Maybe' }).click();
    await expect(restoreToast).toBeHidden();
    await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(3);
    const thirdReply = (await fakeMail.smtpMessages())[2]!;
    expect(thirdReply.data).toContain('RECURRENCE-ID');
    expect(thirdReply.data).toMatch(/PARTSTAT=(3D)?TENTATIVE/);

    // Check occurrence 2 (next week): Alice is still Accepted there ("You're going").
    await page.goto(`/calendar?view=agenda&date=${week2.ymd}`);
    await page.getByRole('button', { name: 'Weekly standup', exact: true }).first().click();
    const occ2 = page.getByRole('dialog', { name: 'Weekly standup' });
    await expect(occ2.getByTestId('calendar-rsvp-status')).toHaveText("You're going");
    await expect(
      occ2.getByTestId('calendar-attendee-statuses').getByRole('listitem').filter({ hasText: me }),
    ).toContainText('Accepted');

    // Answer "Maybe" for "All events" via Edit RSVP.
    await occ2.getByTestId('calendar-edit-rsvp').click();
    const occ2Editor = occ2.getByTestId('calendar-rsvp-editor');
    await occ2Editor.getByRole('radio', { name: 'All events' }).check();
    await occ2Editor.getByRole('button', { name: 'Maybe' }).click();
    await expect(occ2.getByTestId('calendar-rsvp-status')).toHaveText('Maybe');
    await expect(
      occ2.getByTestId('calendar-attendee-statuses').getByRole('listitem').filter({ hasText: me }),
    ).toContainText('Maybe');

    expect(submittedResponses[2]).toEqual({
      status: 'tentative',
      scope: 'series',
    });

    // Occurrence 1 now reflects the series-wide Maybe answer as well.
    await page.goto(`/calendar?view=agenda&date=${week1.ymd}`);
    await page.getByRole('button', { name: 'Weekly standup', exact: true }).first().click();
    await expect(
      page
        .getByRole('dialog', { name: 'Weekly standup' })
        .getByTestId('calendar-attendee-statuses')
        .getByRole('listitem')
        .filter({ hasText: me }),
    ).toContainText('Maybe');
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

test('proposes a new time for a recurring occurrence from Calendar and shows blocked reason without SMTP', async ({
  page,
  context,
  origin,
  fakeMail,
  dataDir,
}) => {
  const me = fakeMail.username;
  await post(context, origin, '/auth/setup', admin);
  const prefsURL = origin + '/api/v1/me/preferences';
  const curPrefs = await context.request.get(prefsURL);
  await expect(curPrefs).toBeOK();
  await expect(
    await context.request.patch(prefsURL, {
      headers: { Origin: origin, 'If-Match': curPrefs.headers().etag ?? '*' },
      data: { calendar_timezone: 'UTC' },
    }),
  ).toBeOK();

  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });

  const recurringInvite = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//EN',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    'UID:weekly-counter-cal@example.com',
    'SEQUENCE:0',
    'DTSTAMP:20270101T120000Z',
    'DTSTART:20270315T100000Z',
    'DTEND:20270315T110000Z',
    'RRULE:FREQ=WEEKLY;COUNT=2',
    'SUMMARY:Design sync',
    'ORGANIZER;CN=Ada Organizer:mailto:ada@example.com',
    'ATTENDEE;CN=Ada Organizer;PARTSTAT=ACCEPTED:mailto:ada@example.com',
    `ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${me}`,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');

  const rawMail = [
    'From: Ada Organizer <ada@example.com>',
    `To: ${me}`,
    'Subject: Invitation: Design sync',
    'Message-ID: <design-sync-1@example.com>',
    'Date: Fri, 01 Jan 2027 12:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="alt"',
    '',
    '--alt',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Join Design sync.',
    '--alt',
    'Content-Type: text/calendar; charset=utf-8; method=REQUEST',
    '',
    recurringInvite,
    '--alt--',
    '',
  ].join('\r\n');

  await fakeMail.deliverMessage({ subject: 'Invitation: Design sync', body: '', raw: rawMail });
  await post(context, origin, `/mail/accounts/${account.id}/sync`);
  await expect
    .poll(async () => {
      const resp = await context.request.get(origin + '/api/v1/mail/messages');
      const body = (await resp.json()) as { items?: { id: string; subject: string }[] };
      return body.items?.find((m) => m.subject === 'Invitation: Design sync')?.id ?? '';
    })
    .not.toBe('');

  const listResp = await context.request.get(origin + '/api/v1/mail/messages');
  const messageID = (
    (await listResp.json()) as { items: { id: string; subject: string }[] }
  ).items.find((m) => m.subject === 'Invitation: Design sync')!.id;
  const calendarsResp = await context.request.get(origin + '/api/v1/calendars');
  const calendarID = ((await calendarsResp.json()) as { items: { id: string }[] }).items[0]!.id;

  // Save the recurring invitation by accepting the series first.
  await post(context, origin, `/mail/messages/${messageID}/invitation/response`, {
    status: 'accepted',
    calendar_id: calendarID,
  });
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);

  // Open occurrence 1 in Calendar and propose a new time for "This event only".
  await page.goto('/calendar?view=agenda&date=2027-03-15');
  const mar15Day = page.locator('.calendar-agenda > div', {
    has: page.locator('h3 time[datetime="2027-03-15"]'),
  });
  await mar15Day.getByRole('button', { name: 'Design sync', exact: true }).click();
  const details = page.getByRole('dialog', { name: 'Design sync' });
  const proposeBtn = details.getByRole('button', { name: 'Propose new time', exact: true });
  await expect(proposeBtn).toBeVisible();
  await expect(proposeBtn).not.toHaveAttribute('aria-disabled', 'true');
  await proposeBtn.click();

  const form = details.getByTestId('counter-proposal-form');
  await expect(form).toBeVisible();
  await expect(form.getByRole('radio', { name: 'This event only' })).toBeChecked();
  await expect(form.getByRole('radio', { name: 'Maybe' })).toBeChecked();

  // Start change preserves 1-hour duration automatically.
  await pickDate(form.getByTestId('counter-proposal-start-date'), '2027-03-15');
  await pickTime(form.getByTestId('counter-proposal-start-time'), '14:00');
  await expect(form.getByTestId('counter-proposal-end-date')).toHaveAttribute(
    'data-value',
    '2027-03-15',
  );
  await expect(form.getByTestId('counter-proposal-end-time')).toHaveAttribute(
    'data-value',
    '15:00',
  );
  await form.getByLabel('Note (optional)').fill('Afternoon works better for this week.');
  await form.getByRole('button', { name: 'Send proposal', exact: true }).click();

  await expect(form).toHaveCount(0);
  await expect(details.getByTestId('calendar-event-counter-status')).toHaveText(
    'Time proposal sent.',
  );
  await expect(details.getByTestId('calendar-rsvp-status')).toHaveText('Maybe');

  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(2);
  const counterMail = (await fakeMail.smtpMessages())[1]!;
  expect(counterMail.to).toEqual(['ada@example.com']);
  expect(counterMail.data).toContain('METHOD:COUNTER');
  expect(counterMail.data).toContain('RECURRENCE-ID');
  expect(counterMail.data).toMatch(/PARTSTAT=(3D)?TENTATIVE/);
  expect(counterMail.data).toContain('Afternoon works better for this week.');

  // Next week's occurrence stays Accepted.
  await page.goto('/calendar?view=agenda&date=2027-03-22');
  const mar22Day = page.locator('.calendar-agenda > div', {
    has: page.locator('h3 time[datetime="2027-03-22"]'),
  });
  await mar22Day.getByRole('button', { name: 'Design sync', exact: true }).click();
  const occ2 = page.getByRole('dialog', { name: 'Design sync' });
  await expect(occ2.getByTestId('calendar-rsvp-status')).toHaveText("You're going");

  // Remove SMTP from the Mail Account: Calendar popover shows disabled Propose new time + inline counter_blocked_reason.
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    database.prepare("UPDATE mail_accounts SET smtp_host = '' WHERE id = ?").run(account.id);
    database.exec('COMMIT');
  } finally {
    database.close();
  }

  await page.reload();
  await mar22Day.getByRole('button', { name: 'Design sync', exact: true }).click();
  const blockedDetails = page.getByRole('dialog', { name: 'Design sync' });
  const blockedBtn = blockedDetails.getByRole('button', { name: 'Propose new time', exact: true });
  await expect(blockedBtn).toHaveAttribute('aria-disabled', 'true');
  await expect(blockedDetails.getByTestId('calendar-event-counter-blocked')).toContainText(
    `Set up sending for ${me} in Mail settings to propose a new time.`,
  );
});

test('treats solo events with self ATTENDEE as Events, promotes/reverts cleanly preserving stored self RSVP, and keeps 1-on-1 received invitations interactive', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  const me = fakeMail.username;
  await post(context, origin, '/auth/setup', admin);
  const prefsURL = origin + '/api/v1/me/preferences';
  const curPrefs = await context.request.get(prefsURL);
  await expect(curPrefs).toBeOK();
  await expect(
    await context.request.patch(prefsURL, {
      headers: { Origin: origin, 'If-Match': curPrefs.headers().etag ?? '*' },
      data: { calendar_timezone: 'UTC' },
    }),
  ).toBeOK();

  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });

  // 1. Seed a solo event whose stored iCal lists self as an accepted ATTENDEE (like Google Calendar).
  const selfMixedCase = me.replace(/^./, (ch) => ch.toUpperCase());
  const soloIcal = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//EN',
    'BEGIN:VEVENT',
    'UID:solo-self-attendee@example.test',
    'DTSTAMP:20270301T090000Z',
    'DTSTART:20270316T100000Z',
    'DTEND:20270316T110000Z',
    'SUMMARY:Solo focus block',
    `ORGANIZER;CN=Alice:mailto:${me}`,
    `ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED:mailto:${selfMixedCase}`,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
  const solo = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    icalendar: soloIcal,
  });

  await page.goto('/calendar?view=week&date=2027-03-15');
  await page.getByRole('button', { name: 'Solo focus block', exact: true }).click();
  const details = page.getByRole('dialog', { name: 'Solo focus block' });
  await expect(details).toBeVisible();
  // Solo Event hides self in read-only guest list.
  await expect(details.getByTestId('calendar-attendee-statuses')).toHaveCount(0);
  await expect(details.getByRole('list', { name: 'Attendees' })).toHaveCount(0);

  // Editing location on a solo Event never prompts to email attendees and preserves self ATTENDEE.
  await details.getByRole('button', { name: 'Edit event' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit event' });
  await editor.getByRole('button', { name: 'More options' }).click();
  await expect(editor.getByRole('list', { name: 'Attendees' })).toHaveCount(0);
  await editor.getByLabel('Location').fill('Quiet room');
  await editor.getByRole('button', { name: 'Save event' }).click();
  await expect(editor).toBeHidden();
  await expect(page.getByRole('dialog', { name: 'Email the attendees?' })).toHaveCount(0);
  expect(await fakeMail.smtpMessages()).toEqual([]);

  // Promote Event -> Sent Invitation by adding Bob: prompts ONLY for Bob and preserves hidden self RSVP.
  await page.getByRole('button', { name: 'Solo focus block', exact: true }).click();
  await details.getByRole('button', { name: 'Edit event' }).click();
  await editor.getByRole('button', { name: 'More options' }).click();
  await editor.getByRole('combobox', { name: 'Add attendee' }).fill('bob@example.test');
  await editor.getByRole('button', { name: 'Save event' }).click();
  const ask = page.getByRole('dialog', { name: 'Email the attendees?' });
  await expect(ask).toBeVisible();
  const recipients = ask.locator('.calendar-invitation-recipients');
  await expect(recipients).toContainText('bob@example.test');
  await expect(recipients).not.toContainText(selfMixedCase);
  await expect(recipients).not.toContainText(me);
  await ask.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(ask).toBeHidden();
  await expect
    .poll(() => calendarMessages(fakeMail))
    .toEqual([
      {
        from: me,
        to: ['bob@example.test'],
        method: 'REQUEST',
        subject: 'Invitation: Solo focus block',
      },
    ]);

  const promotedDoc = (await (
    await context.request.get(`${origin}/api/v1/calendar/events/${solo.id}`)
  ).json()) as {
    has_guests?: boolean;
    icalendar: string;
  };
  expect(promotedDoc.has_guests).toBe(true);
  expect(promotedDoc.icalendar).toContain(
    `ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED:mailto:${selfMixedCase}`,
  );

  // Read-only details on Sent Invitation show Bob and hide self.
  await page.getByRole('button', { name: 'Solo focus block', exact: true }).click();
  const sentStatuses = details.getByTestId('calendar-attendee-statuses');
  await expect(sentStatuses.getByRole('listitem')).toHaveCount(1);
  await expect(sentStatuses).toContainText('bob@example.test');
  await expect(sentStatuses).not.toContainText(me);

  // Revert Sent Invitation -> solo Event by removing Bob: cancels ONLY Bob and preserves hidden self RSVP.
  await details.getByRole('button', { name: 'Edit event' }).click();
  await editor.getByRole('button', { name: 'More options' }).click();
  await editor
    .getByRole('list', { name: 'Attendees' })
    .getByRole('button', { name: 'Remove bob@example.test' })
    .click();
  await editor.getByRole('button', { name: 'Save event' }).click();
  await expect(ask).toBeVisible();
  await expect(ask.getByText('Cancellation')).toBeVisible();
  await expect(ask.getByText('bob@example.test')).toBeVisible();
  await ask.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(ask).toBeHidden();
  await expect.poll(async () => (await calendarMessages(fakeMail)).length).toBe(2);
  expect((await calendarMessages(fakeMail))[1]).toEqual({
    from: me,
    to: ['bob@example.test'],
    method: 'CANCEL',
    subject: 'Canceled: Solo focus block',
  });

  const revertedDoc = (await (
    await context.request.get(`${origin}/api/v1/calendar/events/${solo.id}`)
  ).json()) as {
    has_guests?: boolean;
    icalendar: string;
  };
  expect(revertedDoc.has_guests).toBe(false);
  expect(revertedDoc.icalendar).toContain(
    `ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED:mailto:${selfMixedCase}`,
  );

  // Deleting the reverted solo Event deletes straight to Trash with Undo — no confirmation or email prompt.
  await page.getByRole('button', { name: 'Solo focus block', exact: true }).click();
  await expect(details.getByTestId('calendar-attendee-statuses')).toHaveCount(0);
  await details.getByRole('button', { name: 'Move to Trash' }).click();
  await expect(page.getByRole('dialog', { name: 'Move event to Trash?' })).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: 'Email the attendees?' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Solo focus block', exact: true })).toHaveCount(0);
  await expect(page.getByText('Moved "Solo focus block" to Trash')).toBeVisible();
  expect(await calendarMessages(fakeMail)).toHaveLength(2);

  // 2. 1-on-1 received invitation whose organizer is NOT listed as an ATTENDEE:
  //    has_guests is false while participation is non-empty -> still shows RSVP and confirms before delete.
  const oneOnOneInvite = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//EN',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    'UID:one-on-one-received@example.com',
    'SEQUENCE:0',
    'DTSTAMP:20270101T120000Z',
    'DTSTART:20270317T140000Z',
    'DTEND:20270317T150000Z',
    'SUMMARY:One-on-one check-in',
    'ORGANIZER;CN=Ada Organizer:mailto:ada@example.com',
    `ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${me}`,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
  const rawInviteMail = [
    'From: Ada Organizer <ada@example.com>',
    `To: ${me}`,
    'Subject: Invitation: One-on-one check-in',
    'Message-ID: <one-on-one-1@example.com>',
    'Date: Fri, 01 Jan 2027 12:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="alt"',
    '',
    '--alt',
    'Content-Type: text/plain; charset=utf-8',
    '',
    '1-on-1 sync.',
    '--alt',
    'Content-Type: text/calendar; charset=utf-8; method=REQUEST',
    '',
    oneOnOneInvite,
    '--alt--',
    '',
  ].join('\r\n');

  await fakeMail.deliverMessage({
    subject: 'Invitation: One-on-one check-in',
    body: '',
    raw: rawInviteMail,
  });
  await post(context, origin, `/mail/accounts/${account.id}/sync`);
  let inviteMsgID = '';
  await expect
    .poll(async () => {
      const resp = await context.request.get(origin + '/api/v1/mail/messages');
      const body = (await resp.json()) as { items?: { id: string; subject: string }[] };
      inviteMsgID =
        body.items?.find((m) => m.subject === 'Invitation: One-on-one check-in')?.id ?? '';
      return inviteMsgID;
    })
    .not.toBe('');

  await post(context, origin, `/mail/messages/${inviteMsgID}/invitation/response`, {
    status: 'accepted',
    calendar_id: calendar.id,
  });

  await page.goto('/calendar?view=week&date=2027-03-15');
  await page.getByRole('button', { name: 'One-on-one check-in', exact: true }).click();
  const receivedDetails = page.getByRole('dialog', { name: 'One-on-one check-in' });
  await expect(receivedDetails.getByTestId('calendar-rsvp-status')).toHaveText("You're going");
  await expect(receivedDetails.getByTestId('calendar-attendee-statuses')).toContainText(me);

  // Deleting a non-declined 1-on-1 received invitation opens the Outlook-style decline dialog instead of deleting silently.
  await receivedDetails.getByRole('button', { name: 'Move to Trash' }).click();
  const confirmDecline = page.getByTestId('calendar-decline-dialog');
  await expect(confirmDecline).toBeVisible();
  await expect(confirmDecline.getByTestId('calendar-decline-send')).toBeVisible();
  await expect(confirmDecline.getByTestId('calendar-decline-with-note')).toBeVisible();
  await expect(confirmDecline.getByTestId('calendar-decline-silent')).toBeVisible();
  await confirmDecline.getByRole('button', { name: 'Cancel' }).click();
});

test('treats a synced Google/CalDAV solo event with participation=accepted as a solo Event (hides self & RSVP, deletes directly)', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const prefsURL = origin + '/api/v1/me/preferences';
  const curPrefs = await context.request.get(prefsURL);
  await expect(curPrefs).toBeOK();
  await expect(
    await context.request.patch(prefsURL, {
      headers: { Origin: origin, 'If-Match': curPrefs.headers().etag ?? '*' },
      data: { calendar_timezone: 'UTC' },
    }),
  ).toBeOK();

  const syncedCal = await post<{ id: string }>(context, origin, '/calendars', {
    name: 'Google Primary',
  });
  const syncedAccountEmail = 'alice.google@gmail.test';

  // Link the calendar to a real Google sync_connection so the backend sets
  // participation="accepted", is_self=true, and has_guests=false on solo events.
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    const row = database
      .prepare('SELECT workspace_id FROM calendars WHERE id = ?')
      .get(syncedCal.id) as { workspace_id: string };
    const connID = 'scn_e2e_solo_google';
    const colID = 'scl_e2e_solo_google';
    database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    database
      .prepare('INSERT INTO sync_connections (id, workspace_id, kind) VALUES (?, ?, ?)')
      .run(connID, row.workspace_id, 'google');
    database
      .prepare(
        'INSERT INTO dav_connections (connection_id, provider, account_label, server_url, origin, auth_kind, oauth_application_id, credential_cipher, calendar_home_url, grant_read_only) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, 0)',
      )
      .run(
        connID,
        'google',
        syncedAccountEmail,
        'https://www.googleapis.com/calendar/v3',
        'https://www.googleapis.com',
        'oauth',
        'sealed',
        '',
      );
    database
      .prepare(
        'UPDATE calendars SET sync_connection_id = ?, read_only = 0, dav_exposed = 0 WHERE workspace_id = ? AND id = ?',
      )
      .run(connID, row.workspace_id, syncedCal.id);
    database
      .prepare(
        'INSERT INTO dav_collections (id, connection_id, workspace_id, pillar, href, remote_name, remote_color, remote_writable, calendar_id) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)',
      )
      .run(
        colID,
        connID,
        row.workspace_id,
        'calendar',
        'https://www.googleapis.com/calendar/v3/calendars/primary',
        'Primary',
        '#2563eb',
        syncedCal.id,
      );
    database.exec('COMMIT');
  } finally {
    database.close();
  }

  const syncedSoloIcal = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//EN',
    'BEGIN:VEVENT',
    'UID:synced-solo-google@example.test',
    'DTSTAMP:20270301T090000Z',
    'DTSTART:20270318T100000Z',
    'DTEND:20270318T110000Z',
    'SUMMARY:Synced solo dentist',
    `ORGANIZER;CN=Alice:mailto:${syncedAccountEmail}`,
    `ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED:mailto:${syncedAccountEmail}`,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
  const syncedSolo = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: syncedCal.id,
    icalendar: syncedSoloIcal,
  });

  // Verify the real server response carries participation="accepted" + has_guests=false + is_self=true.
  const serverDoc = (await (
    await context.request.get(`${origin}/api/v1/calendar/events/${syncedSolo.id}`)
  ).json()) as {
    participation?: string;
    has_guests?: boolean;
    organizer?: string;
    attendee_statuses?: { email: string; is_self?: boolean }[];
  };
  expect(serverDoc.participation).toBe('accepted');
  expect(serverDoc.has_guests).toBe(false);
  expect(serverDoc.organizer).toBe(syncedAccountEmail);
  expect(serverDoc.attendee_statuses?.[0]?.is_self).toBe(true);

  await page.goto('/calendar?view=week&date=2027-03-15');
  await page.getByRole('button', { name: 'Synced solo dentist', exact: true }).click();
  const details = page.getByRole('dialog', { name: 'Synced solo dentist' });
  await expect(details).toBeVisible();
  // Hides self in read-only guest list AND hides RSVP controls on the User's own synced solo event.
  await expect(details.getByTestId('calendar-attendee-statuses')).toHaveCount(0);
  await expect(details.getByRole('group', { name: 'Your answer' })).toHaveCount(0);

  // Deletes straight to Trash with Undo — no confirmation dialog.
  await details.getByRole('button', { name: 'Move to Trash' }).click();
  await expect(page.getByRole('dialog', { name: 'Move event to Trash?' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Synced solo dentist', exact: true })).toHaveCount(
    0,
  );
  await expect(page.getByText('Moved "Synced solo dentist" to Trash')).toBeVisible();
});

test('handles Outlook-style decline on delete with note, Keep private, already-declined direct Trash, no-SMTP guard, and CalDAV quiet note', async ({
  page,
  context,
  origin,
  fakeMail,
  dataDir,
}) => {
  const me = fakeMail.username;
  await post(context, origin, '/auth/setup', admin);
  const prefsURL = origin + '/api/v1/me/preferences';
  const curPrefs = await context.request.get(prefsURL);
  await expect(curPrefs).toBeOK();
  await expect(
    await context.request.patch(prefsURL, {
      headers: { Origin: origin, 'If-Match': curPrefs.headers().etag ?? '*' },
      data: { calendar_timezone: 'UTC' },
    }),
  ).toBeOK();

  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });
  const calendarsResp = await context.request.get(origin + '/api/v1/calendars');
  const localCalID = ((await calendarsResp.json()) as { items: { id: string }[] }).items[0]!.id;

  const day = futureMonday(60);
  const mon = day(0);
  const tue = day(1);
  const wed = day(2);

  // Deliver two local emailed invitations: one we accept first, and one left unanswered (needs_action).
  const invite1Ical = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//EN',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    'UID:delete-note-invite@example.com',
    'SEQUENCE:0',
    'DTSTAMP:20260101T120000Z',
    `DTSTART:${tue.compact}T100000Z`,
    `DTEND:${tue.compact}T110000Z`,
    'SUMMARY:Product Q&A',
    'ORGANIZER;CN=Ada Organizer:mailto:ada@example.com',
    'ATTENDEE;CN=Ada Organizer;PARTSTAT=ACCEPTED:mailto:ada@example.com',
    `ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${me}`,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
  const rawMail1 = [
    'From: Ada Organizer <ada@example.com>',
    `To: ${me}`,
    'Subject: Invitation: Product Q&A',
    'Message-ID: <product-qa-1@example.com>',
    'Date: Fri, 01 Jan 2027 12:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="alt1"',
    '',
    '--alt1',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Product Q&A session.',
    '--alt1',
    'Content-Type: text/calendar; charset=utf-8; method=REQUEST',
    '',
    invite1Ical,
    '--alt1--',
    '',
  ].join('\r\n');
  await fakeMail.deliverMessage({ subject: 'Invitation: Product Q&A', body: '', raw: rawMail1 });
  await post(context, origin, `/mail/accounts/${account.id}/sync`);

  let msg1ID = '';
  await expect
    .poll(async () => {
      const resp = await context.request.get(origin + '/api/v1/mail/messages');
      const body = (await resp.json()) as { items?: { id: string; subject: string }[] };
      msg1ID = body.items?.find((m) => m.subject === 'Invitation: Product Q&A')?.id ?? '';
      return msg1ID;
    })
    .not.toBe('');

  await post(context, origin, `/mail/messages/${msg1ID}/invitation/response`, {
    status: 'accepted',
    calendar_id: localCalID,
  });
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);

  // Also seed a synced CalDAV calendar with an unanswered Received Invitation.
  const caldavCal = await post<{ id: string }>(context, origin, '/calendars', {
    name: 'Fastmail CalDAV',
  });
  const caldavEmail = 'alice@fastmail.test';
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    const row = database
      .prepare('SELECT workspace_id FROM calendars WHERE id = ?')
      .get(caldavCal.id) as { workspace_id: string };
    const connID = 'scn_e2e_caldav_decline';
    const colID = 'scl_e2e_caldav_decline';
    database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    database
      .prepare('INSERT INTO sync_connections (id, workspace_id, kind) VALUES (?, ?, ?)')
      .run(connID, row.workspace_id, 'caldav');
    database
      .prepare(
        'INSERT INTO dav_connections (connection_id, provider, account_label, server_url, origin, auth_kind, oauth_application_id, credential_cipher, calendar_home_url, grant_read_only) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, 0)',
      )
      .run(
        connID,
        'fastmail',
        caldavEmail,
        'https://caldav.fastmail.test',
        'https://caldav.fastmail.test',
        'password',
        'sealed',
        '',
      );
    database
      .prepare(
        'UPDATE calendars SET sync_connection_id = ?, read_only = 0, dav_exposed = 0 WHERE workspace_id = ? AND id = ?',
      )
      .run(connID, row.workspace_id, caldavCal.id);
    database
      .prepare(
        'INSERT INTO dav_collections (id, connection_id, workspace_id, pillar, href, remote_name, remote_color, remote_writable, calendar_id) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)',
      )
      .run(
        colID,
        connID,
        row.workspace_id,
        'calendar',
        'https://caldav.fastmail.test/calendars/main',
        'Main',
        '#2563eb',
        caldavCal.id,
      );
    database.exec('COMMIT');
  } finally {
    database.close();
  }

  const caldavInviteIcal = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//EN',
    'BEGIN:VEVENT',
    'UID:caldav-unanswered-invite@example.test',
    'DTSTAMP:20260301T090000Z',
    `DTSTART:${wed.compact}T140000Z`,
    `DTEND:${wed.compact}T150000Z`,
    'SUMMARY:CalDAV Planning',
    'ORGANIZER;CN=Sam:mailto:sam@example.test',
    `ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${caldavEmail}`,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
  await post(context, origin, '/calendar/events', {
    calendar_id: caldavCal.id,
    icalendar: caldavInviteIcal,
  });

  await page.goto(`/calendar?view=week&date=${mon.ymd}`);

  // 1. Unanswered CalDAV Received Invitation displays Accept, Maybe, Decline directly (no Edit RSVP).
  await page.getByRole('button', { name: 'CalDAV Planning', exact: true }).click();
  const caldavDetails = page.getByRole('dialog', { name: 'CalDAV Planning' });
  await expect(caldavDetails.getByTestId('calendar-edit-rsvp')).toHaveCount(0);
  await expect(caldavDetails.getByRole('button', { name: 'Accept', exact: true })).toBeVisible();
  await expect(caldavDetails.getByRole('button', { name: 'Maybe', exact: true })).toBeVisible();
  await expect(caldavDetails.getByRole('button', { name: 'Decline', exact: true })).toBeVisible();

  // Clicking Decline on synced CalDAV invite shows honest inline note on Decline without notifying.
  await caldavDetails.getByRole('button', { name: 'Decline', exact: true }).click();
  const caldavDecline = page.getByTestId('calendar-decline-dialog');
  await expect(caldavDecline.getByTestId('calendar-decline-caldav-note')).toContainText(
    'some CalDAV servers still send notifications',
  );
  await caldavDecline.getByRole('button', { name: 'Cancel' }).click();
  await page.keyboard.press('Escape');

  // 2. Deleting a non-declined Received Invitation prompts with Outlook-style decline choices;
  //    "Decline with a note…" sends the note, moves to Trash, and Undo restores with persistent toast.
  await page.getByRole('button', { name: 'Product Q&A', exact: true }).click();
  const qaDetails = page.getByRole('dialog', { name: 'Product Q&A' });
  await expect(qaDetails.getByTestId('calendar-rsvp-status')).toHaveText("You're going");
  await qaDetails.getByRole('button', { name: 'Move to Trash' }).click();

  const declineDialog = page.getByTestId('calendar-decline-dialog');
  await expect(declineDialog).toBeVisible();
  await declineDialog.getByTestId('calendar-decline-with-note').click();
  await declineDialog
    .getByTestId('calendar-decline-note-input')
    .fill('Schedule conflict this afternoon');
  await declineDialog.getByTestId('calendar-decline-note-submit').click();
  await expect(declineDialog).toBeHidden();
  await expect(page.getByRole('button', { name: 'Product Q&A', exact: true })).toHaveCount(0);

  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(2);
  const declineReply = (await fakeMail.smtpMessages())[1]!;
  expect(declineReply.data).toContain('METHOD:REPLY');
  expect(declineReply.data).toMatch(/PARTSTAT=(3D)?DECLINED/);
  expect(declineReply.data).toContain('Schedule conflict this afternoon');

  // Click Undo -> restores as declined with persistent "Restored. You'd declined this." toast.
  await page
    .getByTestId('toast')
    .filter({ hasText: 'Moved "Product Q&A" to Trash' })
    .getByRole('button', { name: 'Undo' })
    .click();
  const restoreToast = page
    .getByTestId('toast')
    .filter({ hasText: "Restored. You'd declined this." });
  await expect(restoreToast).toBeVisible();

  // Click "Keep private" -> sends zero emails, closes toast, event stays live showing "You declined" beside Edit RSVP.
  await restoreToast.getByRole('button', { name: 'Keep private' }).click();
  await expect(restoreToast).toBeHidden();
  await expect(page.getByRole('button', { name: 'Product Q&A', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Product Q&A', exact: true }).click();
  await expect(qaDetails.getByTestId('calendar-rsvp-status')).toHaveText('You declined');
  await expect(qaDetails.getByTestId('calendar-edit-rsvp')).toBeVisible();
  expect(await fakeMail.smtpMessages()).toHaveLength(2);

  // 3. Deleting an already-declined Received Invitation moves straight to Trash without re-prompting.
  await qaDetails.getByRole('button', { name: 'Move to Trash' }).click();
  await expect(page.getByTestId('calendar-decline-dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Product Q&A', exact: true })).toHaveCount(0);
  expect(await fakeMail.smtpMessages()).toHaveLength(2);

  // Restore it again and accept it so we can test the no-SMTP guard on a non-declined local invite.
  await page
    .getByTestId('toast')
    .filter({ hasText: 'Moved "Product Q&A" to Trash' })
    .getByRole('button', { name: 'Undo' })
    .click();
  const restoreToast2 = page
    .getByTestId('toast')
    .filter({ hasText: "Restored. You'd declined this." });
  await expect(restoreToast2).toBeVisible();
  await restoreToast2.getByRole('button', { name: 'Accept' }).click();
  await expect(restoreToast2).toBeHidden();
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(3);

  // 4. Remove outbound SMTP -> notify choices disabled with clear inline explanation; Decline without notifying still works.
  const db2 = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    db2.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    db2.prepare("UPDATE mail_accounts SET smtp_host = '' WHERE id = ?").run(account.id);
    db2.exec('COMMIT');
  } finally {
    db2.close();
  }

  await page.reload();
  await page.getByRole('button', { name: 'Product Q&A', exact: true }).click();
  await qaDetails.getByRole('button', { name: 'Move to Trash' }).click();
  const noSmtpDialog = page.getByTestId('calendar-decline-dialog');
  await expect(noSmtpDialog).toBeVisible();
  await expect(noSmtpDialog.getByTestId('calendar-decline-no-smtp')).toContainText(me);
  await expect(noSmtpDialog.getByTestId('calendar-decline-send')).toBeDisabled();
  await expect(noSmtpDialog.getByTestId('calendar-decline-with-note')).toBeDisabled();
  await expect(noSmtpDialog.getByTestId('calendar-decline-silent')).toBeEnabled();

  await noSmtpDialog.getByTestId('calendar-decline-silent').click();
  await expect(noSmtpDialog).toBeHidden();
  await expect(page.getByRole('button', { name: 'Product Q&A', exact: true })).toHaveCount(0);
  expect(await fakeMail.smtpMessages()).toHaveLength(3);
});
