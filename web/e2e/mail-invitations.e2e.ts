import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BrowserContext, Page } from '@playwright/test';
import type { components } from '../src/api/schema';
import { admin, connectLocalBridgeMailAccount, expect, post, test, type FakeMailServer } from './instance';

const me = 'alice@example.test';

// An invitation from Ada, in UTC so the shown time depends only on the
// User's time zone.
function invite(options: { method: 'REQUEST' | 'CANCEL'; sequence: number; start: string; end: string; location: string }) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', `METHOD:${options.method}`,
    'BEGIN:VEVENT',
    'UID:trail-planning@example.com',
    `SEQUENCE:${options.sequence}`,
    `DTSTAMP:2029120${options.sequence + 1}T120000Z`,
    `DTSTART:${options.start}`,
    `DTEND:${options.end}`,
    'SUMMARY:Trail planning',
    `LOCATION:${options.location}`,
    'ORGANIZER;CN=Ada Organizer:mailto:ada@example.com',
    'ATTENDEE;CN=Ada Organizer;PARTSTAT=ACCEPTED:mailto:ada@example.com',
    `ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${me}`,
    ...(options.method === 'CANCEL' ? ['STATUS:CANCELLED'] : []),
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

function message(subject: string, id: string, method: string, calendar: string) {
  return [
    'From: Ada Organizer <ada@example.com>',
    `To: ${me}`,
    `Subject: ${subject}`,
    `Message-ID: <${id}@example.com>`,
    'Date: Sat, 01 Dec 2029 12:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="alt"',
    '',
    '--alt',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'You are invited to Trail planning.',
    '--alt',
    `Content-Type: text/calendar; charset=utf-8; method=${method}`,
    '',
    calendar,
    '--alt--',
    '',
  ].join('\r\n');
}

async function deliver(context: BrowserContext, origin: string, fakeMail: FakeMailServer, accountID: string, subject: string, raw: string) {
  await fakeMail.deliverMessage({ subject, body: '', raw });
  await post(context, origin, `/mail/accounts/${accountID}/sync`);
  await expect
    .poll(async () => {
      const response = await context.request.get(origin + '/api/v1/mail/messages');
      const body = (await response.json()) as { items?: { subject: string }[] };
      return (body.items ?? []).map((item) => item.subject);
    })
    .toContain(subject);
}

async function open(page: Page, subject: string) {
  await page.getByTestId('mail-list-pane').getByRole('button', { name: new RegExp(subject) }).first().click();
  return page.getByTestId('mail-reading-pane').getByTestId('mail-invite-card');
}

async function setTimezone(context: BrowserContext, origin: string, zone: string) {
  const url = origin + '/api/v1/me/preferences';
  const current = await context.request.get(url);
  await expect(current).toBeOK();
  await expect(await context.request.patch(url, {
    headers: { Origin: origin, 'If-Match': current.headers().etag ?? '*' },
    data: { calendar_timezone: zone },
  })).toBeOK();
}

test('answers an emailed invitation, then applies the organizer\'s update and cancellation', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await setTimezone(context, origin, 'America/New_York');
  await post(context, origin, '/calendars', { name: 'Personal' });
  const work = await post<components['schemas']['CalendarResource']>(context, origin, '/calendars', { name: 'Work' });
  await post(context, origin, '/calendar/events', {
    calendar_id: work.id,
    icalendar: ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'BEGIN:VEVENT', 'UID:standup@example.test',
      'DTSTAMP:20290101T000000Z', 'DTSTART:20300115T153000Z', 'DTEND:20300115T160000Z', 'SUMMARY:Standup',
      'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n'),
  });
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal', smtp_host: fakeMail.smtpHost, smtp_port: fakeMail.smtpPort, smtp_security: 'local_bridge',
  });
  await deliver(context, origin, fakeMail, account.id, 'Invitation: Trail planning', message('Invitation: Trail planning', 'invite-1', 'REQUEST',
    invite({ method: 'REQUEST', sequence: 0, start: '20300115T150000Z', end: '20300115T160000Z', location: 'Ranger station' })));

  await page.goto('/mail');
  const card = await open(page, 'Invitation: Trail planning');
  await expect(card.getByRole('heading', { name: 'Trail planning' })).toBeVisible();
  // 15:00 UTC in January is 10 AM in New York.
  await expect(card).toContainText('Jan 15, 2030 · 10:00 AM – 11:00 AM');
  await expect(card).toContainText('Ranger station');
  await expect(card).toContainText('Ada Organizer <ada@example.com>');
  await expect(card).toContainText('Clashes with Standup');

  // The Workspace's starting Calendar is offered first and chosen until the
  // User picks another.
  const saveTo = card.getByRole('combobox', { name: 'Save to' });
  await expect(saveTo.locator('option')).toHaveText(['Calendar', 'Personal', 'Work']);
  await expect(saveTo.locator('option:checked')).toHaveText('Calendar');
  await saveTo.selectOption({ label: 'Work' });
  await card.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(card.getByRole('button', { name: 'Accept', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(card).toContainText('In your Calendar.');
  await expect(saveTo).toHaveCount(0);

  // The reply goes to Ada from the account that got the invitation.
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.to).toEqual(['ada@example.com']);
  expect(sent!.from).toBe(me);
  expect(sent!.data).toContain('METHOD:REPLY');
  // The calendar part is quoted-printable, so = is written =3D.
  expect(sent!.data).toMatch(/PARTSTAT=(3D)?ACCEPTED[^\r\n]*:mailto:alice@example\.test/);

  // The choice is remembered.
  const prefs = await context.request.get(origin + '/api/v1/me/preferences');
  expect((await prefs.json()).mail_invite_calendar_id).toBe(work.id);

  // Ada moves the meeting: the card shows what changed and applies it.
  await deliver(context, origin, fakeMail, account.id, 'Updated invitation: Trail planning', message('Updated invitation: Trail planning', 'invite-2', 'REQUEST',
    invite({ method: 'REQUEST', sequence: 1, start: '20300115T180000Z', end: '20300115T190000Z', location: 'Trailhead' })));
  const update = await open(page, 'Updated invitation: Trail planning');
  await expect(update).toContainText('Updated invitation');
  const changes = update.getByRole('list', { name: 'What changed' });
  await expect(changes).toContainText('Ranger station');
  await expect(changes).toContainText('Trailhead');
  await update.getByRole('button', { name: 'Update event', exact: true }).click();
  await expect(update.getByRole('button', { name: 'Update event', exact: true })).toHaveCount(0);
  await expect(update).toContainText('In your Calendar.');
  await expect(update).toContainText('Jan 15, 2030 · 1:00 PM – 2:00 PM');

  // Ada cancels it: the card offers to remove it.
  await deliver(context, origin, fakeMail, account.id, 'Cancelled: Trail planning', message('Cancelled: Trail planning', 'invite-3', 'CANCEL',
    invite({ method: 'CANCEL', sequence: 2, start: '20300115T180000Z', end: '20300115T190000Z', location: 'Trailhead' })));
  const cancel = await open(page, 'Cancelled: Trail planning');
  await expect(cancel).toContainText('Cancelled event');
  await cancel.getByRole('button', { name: 'Remove from Calendar', exact: true }).click();
  await expect(cancel.getByRole('button', { name: 'Remove from Calendar', exact: true })).toHaveCount(0);
  await expect.poll(async () => {
    const response = await context.request.get(origin + '/api/v1/calendar/events');
    const body = (await response.json()) as { items?: { summary?: string }[] };
    return (body.items ?? []).map((item) => item.summary);
  }).not.toContain('Trail planning');
});

test('explains why an invitation cannot be answered when the account cannot send', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/calendars', { name: 'Personal' });
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await deliver(context, origin, fakeMail, account.id, 'Invitation: Trail planning', message('Invitation: Trail planning', 'invite-1', 'REQUEST',
    invite({ method: 'REQUEST', sequence: 0, start: '20300115T150000Z', end: '20300115T160000Z', location: 'Ranger station' })));

  await page.goto('/mail');
  const card = await open(page, 'Invitation: Trail planning');
  await expect(card.getByRole('heading', { name: 'Trail planning' })).toBeVisible();
  const accept = card.getByRole('button', { name: 'Accept', exact: true });
  await expect(accept).toHaveAttribute('aria-disabled', 'true');
  await expect(card).toContainText(`Set up sending for ${me} in Mail settings to answer invitations.`);
  const propose = card.getByRole('button', { name: 'Propose new time', exact: true });
  await expect(propose).toHaveAttribute('aria-disabled', 'true');
  await expect(card.getByTestId('mail-invite-counter-blocked'))
    .toContainText(`Set up sending for ${me} in Mail settings to propose a new time.`);
  expect(await fakeMail.smtpMessages()).toEqual([]);
});

test('shows clickable links and a Join meeting button on the invite card', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await setTimezone(context, origin, 'UTC');
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal', smtp_host: fakeMail.smtpHost, smtp_port: fakeMail.smtpPort, smtp_security: 'local_bridge',
  });

  const withConference = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'METHOD:REQUEST',
    'BEGIN:VEVENT',
    'UID:invite-links-1@example.com',
    'SEQUENCE:0',
    'DTSTAMP:20291201T120000Z',
    'DTSTART:20300116T150000Z',
    'DTEND:20300116T160000Z',
    'SUMMARY:Quarterly sync',
    'LOCATION:Room 2 https://maps.example.test/r2',
    'URL:https://docs.example.test/q1',
    'DESCRIPTION:Agenda: https://wiki.example.test/q1 and ignore javascript:alert(1) or mailto:skip@example.test.',
    'X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij',
    'ORGANIZER;CN=Ada Organizer:mailto:ada@example.com',
    `ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${me}`,
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');

  const withPlainURL = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'METHOD:REQUEST',
    'BEGIN:VEVENT',
    'UID:invite-links-2@example.com',
    'SEQUENCE:0',
    'DTSTAMP:20291202T120000Z',
    'DTSTART:20300117T150000Z',
    'DTEND:20300117T160000Z',
    'SUMMARY:Design walkthrough',
    'LOCATION:Studio B',
    'URL:https://example.test/walkthrough',
    'DESCRIPTION:Dial in: https://us02web.zoom.us/j/998877665',
    'ORGANIZER;CN=Ada Organizer:mailto:ada@example.com',
    `ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${me}`,
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');

  await deliver(
    context, origin, fakeMail, account.id,
    'Invitation: Quarterly sync',
    message('Invitation: Quarterly sync', 'invite-links-1', 'REQUEST', withConference),
  );
  await deliver(
    context, origin, fakeMail, account.id,
    'Invitation: Design walkthrough',
    message('Invitation: Design walkthrough', 'invite-links-2', 'REQUEST', withPlainURL),
  );

  await page.goto('/mail');

  const card1 = await open(page, 'Invitation: Quarterly sync');
  await expect(card1.getByRole('heading', { name: 'Quarterly sync' })).toBeVisible();
  const join1 = card1.getByRole('link', { name: 'Join meeting', exact: true });
  await expect(join1).toHaveAttribute('href', 'https://meet.google.com/abc-defg-hij');
  await expect(join1).toHaveAttribute('target', '_blank');
  await expect(join1).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(join1).toHaveAccessibleDescription('meet.google.com');
  await expect(card1.getByText('meet.google.com', { exact: true })).toBeVisible();

  for (const href of [
    'https://maps.example.test/r2',
    'https://docs.example.test/q1',
    'https://wiki.example.test/q1',
  ]) {
    const link = card1.getByRole('link', { name: href, exact: true });
    await expect(link).toHaveAttribute('href', href);
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  }
  await expect(card1).toContainText('javascript:alert(1)');
  await expect(card1).toContainText('mailto:skip@example.test');
  await expect(card1.locator('a[href^="javascript:"], a[href^="mailto:"]')).toHaveCount(0);

  const card2 = await open(page, 'Invitation: Design walkthrough');
  await expect(card2.getByRole('heading', { name: 'Design walkthrough' })).toBeVisible();
  await expect(card2.getByRole('link', { name: 'Join meeting', exact: true })).toHaveAttribute('href', 'https://us02web.zoom.us/j/998877665');
  const plainLink = card2.getByRole('link', { name: 'https://example.test/walkthrough', exact: true });
  await expect(plainLink).toHaveAttribute('href', 'https://example.test/walkthrough');
  await expect(plainLink).toHaveAttribute('target', '_blank');
  await expect(plainLink).toHaveAttribute('rel', 'noopener noreferrer');
});

test('uses Default Calendar for email invites, keeps default on one-off picks, and falls back to last picked', async ({ page, context, origin, fakeMail, dataDir }) => {
  await post(context, origin, '/auth/setup', admin);
  await setTimezone(context, origin, 'UTC');
  const personal = await post<components['schemas']['CalendarResource']>(context, origin, '/calendars', { name: 'Personal' });
  const work = await post<components['schemas']['CalendarResource']>(context, origin, '/calendars', { name: 'Work' });
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal', smtp_host: fakeMail.smtpHost, smtp_port: fakeMail.smtpPort, smtp_security: 'local_bridge',
  });

  const makeInvite = (uid: string, summary: string, day: string) =>
    [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'METHOD:REQUEST',
      'BEGIN:VEVENT',
      `UID:${uid}@example.com`,
      'SEQUENCE:0',
      'DTSTAMP:20291201T120000Z',
      `DTSTART:${day}T150000Z`,
      `DTEND:${day}T160000Z`,
      `SUMMARY:${summary}`,
      'ORGANIZER;CN=Ada Organizer:mailto:ada@example.com',
      `ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${me}`,
      'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n');

  await deliver(context, origin, fakeMail, account.id, 'Invite: Sprint 1', message('Invite: Sprint 1', 'def-1', 'REQUEST', makeInvite('def-1', 'Sprint 1', '20300201')));
  await deliver(context, origin, fakeMail, account.id, 'Invite: Sprint 2', message('Invite: Sprint 2', 'def-2', 'REQUEST', makeInvite('def-2', 'Sprint 2', '20300202')));
  await deliver(context, origin, fakeMail, account.id, 'Invite: Sprint 3', message('Invite: Sprint 3', 'def-3', 'REQUEST', makeInvite('def-3', 'Sprint 3', '20300203')));
  await deliver(context, origin, fakeMail, account.id, 'Invite: Sprint 4', message('Invite: Sprint 4', 'def-4', 'REQUEST', makeInvite('def-4', 'Sprint 4', '20300204')));

  // 1) Without a Default Calendar, picking Personal remembers Personal as last picked.
  await page.goto('/mail');
  const card1 = await open(page, 'Invite: Sprint 1');
  const saveTo1 = card1.getByRole('combobox', { name: 'Save to' });
  await saveTo1.selectOption(personal.id);
  await card1.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(card1.getByRole('button', { name: 'Accept', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(saveTo1).toHaveCount(0);

  // 2) Setting Default Calendar = Work pre-selects Work even though Personal was last picked.
  const prefsURL = origin + '/api/v1/me/preferences';
  const curPrefs = await context.request.get(prefsURL);
  await expect(await context.request.patch(prefsURL, {
    headers: { Origin: origin, 'If-Match': curPrefs.headers().etag ?? '*' },
    data: { calendar_default_id: work.id },
  })).toBeOK();

  await page.reload();
  const card2 = await open(page, 'Invite: Sprint 2');
  const saveTo2 = card2.getByRole('combobox', { name: 'Save to' });
  await expect(saveTo2).toHaveValue(work.id);

  // Picking Personal for one invite updates mail_invite_calendar_id and NEVER changes calendar_default_id.
  await saveTo2.selectOption(personal.id);
  const resp2 = page.waitForResponse((r) => r.url().endsWith('/invitation/response') && r.request().method() === 'POST' && r.ok());
  await card2.getByRole('button', { name: 'Accept', exact: true }).click();
  const body2 = (await (await resp2).json()) as { invitation: components['schemas']['MailInvitation'] };
  expect(body2.invitation.saved?.calendar_id).toBe(personal.id);
  await expect(saveTo2).toHaveCount(0);

  const afterOneOff = (await (await context.request.get(prefsURL)).json()) as components['schemas']['Preferences'];
  expect(afterOneOff.mail_invite_calendar_id).toBe(personal.id);
  expect(afterOneOff.calendar_default_id).toBe(work.id);

  // 3) Next invite still pre-selects Default Calendar (Work), and accepting without changing it
  // saves into Work while preserving mail_invite_calendar_id (Personal) as the last-picked fallback.
  const card3 = await open(page, 'Invite: Sprint 3');
  const saveTo3 = card3.getByRole('combobox', { name: 'Save to' });
  await expect(saveTo3).toHaveValue(work.id);
  const resp3 = page.waitForResponse((r) => r.url().endsWith('/invitation/response') && r.request().method() === 'POST' && r.ok());
  await card3.getByRole('button', { name: 'Accept', exact: true }).click();
  const body3 = (await (await resp3).json()) as { invitation: components['schemas']['MailInvitation'] };
  expect(body3.invitation.saved?.calendar_id).toBe(work.id);
  await expect(saveTo3).toHaveCount(0);

  const afterDefaultAccept = (await (await context.request.get(prefsURL)).json()) as components['schemas']['Preferences'];
  expect(afterDefaultAccept.calendar_default_id).toBe(work.id);
  expect(afterDefaultAccept.mail_invite_calendar_id).toBe(personal.id);

  // 4) Removing the Default Calendar falls back quietly to last picked (Personal).
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    database.prepare('DELETE FROM calendars WHERE id = ?').run(work.id);
    database.exec('COMMIT');
  } finally {
    database.close();
  }

  await page.reload();
  const card4 = await open(page, 'Invite: Sprint 4');
  const saveTo4 = card4.getByRole('combobox', { name: 'Save to' });
  await expect(saveTo4).toHaveValue(personal.id);
  const resp4 = page.waitForResponse((r) => r.url().endsWith('/invitation/response') && r.request().method() === 'POST' && r.ok());
  await card4.getByRole('button', { name: 'Accept', exact: true }).click();
  const body4 = (await (await resp4).json()) as { invitation: components['schemas']['MailInvitation'] };
  expect(body4.invitation.saved?.calendar_id).toBe(personal.id);
  await expect(saveTo4).toHaveCount(0);
});

test('answers a single-occurrence REQUEST and applies a single-occurrence REPLY guest update in Mail', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setTimezone(context, origin, 'UTC');
  const work = await post<components['schemas']['CalendarResource']>(context, origin, '/calendars', { name: 'Work' });
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });

  // 1. Standalone single-occurrence REQUEST (RECURRENCE-ID): enabled Accept/Maybe/Decline + "One occurrence" indicator.
  const singleOccRequest = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'METHOD:REQUEST',
    'BEGIN:VEVENT',
    'UID:single-occ-invite@example.com',
    'SEQUENCE:0',
    'DTSTAMP:20291201T120000Z',
    'RECURRENCE-ID:20300319T150000Z',
    'DTSTART:20300319T160000Z',
    'DTEND:20300319T170000Z',
    'SUMMARY:Design critique',
    'LOCATION:Studio A',
    'ORGANIZER;CN=Ada Organizer:mailto:ada@example.com',
    'ATTENDEE;CN=Ada Organizer;PARTSTAT=ACCEPTED:mailto:ada@example.com',
    `ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${me}`,
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');

  await deliver(
    context,
    origin,
    fakeMail,
    account.id,
    'Invitation: Design critique (Mar 19)',
    message('Invitation: Design critique (Mar 19)', 'single-occ-req-1', 'REQUEST', singleOccRequest),
  );

  await page.goto('/mail');
  const reqCard = await open(page, 'Invitation: Design critique \\(Mar 19\\)');
  await expect(reqCard.getByRole('heading', { name: 'Design critique' })).toBeVisible();
  await expect(reqCard.getByTestId('mail-invite-occurrence-badge')).toHaveText('One occurrence');
  await expect(reqCard).toContainText('Your answer applies to this occurrence only.');
  for (const label of ['Accept', 'Maybe', 'Decline']) {
    await expect(reqCard.getByRole('button', { name: label, exact: true })).not.toHaveAttribute('aria-disabled', 'true');
  }
  await reqCard.getByRole('combobox', { name: 'Save to' }).selectOption(work.id);
  await reqCard.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(reqCard.getByRole('button', { name: 'Accept', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(reqCard).toContainText('In your Calendar.');

  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [occReply] = await fakeMail.smtpMessages();
  expect(occReply!.to).toEqual(['ada@example.com']);
  expect(occReply!.data).toContain('METHOD:REPLY');
  expect(occReply!.data).toContain('RECURRENCE-ID');
  expect(occReply!.data).toMatch(/PARTSTAT=(3D)?ACCEPTED/);

  // 2. Single-occurrence REPLY from an attendee: enables "Update guest list" and updates only that occurrence.
  const hostedSeries = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN',
    'BEGIN:VEVENT',
    'UID:hosted-weekly@example.test',
    'DTSTAMP:20291201T120000Z',
    'DTSTART:20300315T100000Z',
    'DTEND:20300315T110000Z',
    'RRULE:FREQ=WEEKLY;COUNT=3',
    'SUMMARY:Product sync',
    `ORGANIZER;CN=Alice:mailto:${me}`,
    'ATTENDEE;CN=Bob Guest;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:bob@example.com',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
  await post(context, origin, '/calendar/events', { calendar_id: work.id, icalendar: hostedSeries });

  const bobOccReply = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'METHOD:REPLY',
    'BEGIN:VEVENT',
    'UID:hosted-weekly@example.test',
    'SEQUENCE:0',
    'DTSTAMP:20291202T120000Z',
    'RECURRENCE-ID:20300322T100000Z',
    'DTSTART:20300322T100000Z',
    'DTEND:20300322T110000Z',
    'SUMMARY:Product sync',
    `ORGANIZER;CN=Alice:mailto:${me}`,
    'ATTENDEE;CN=Bob Guest;PARTSTAT=DECLINED:mailto:bob@example.com',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');

  const rawReplyMail = [
    'From: Bob Guest <bob@example.com>',
    `To: ${me}`,
    'Subject: Declined: Product sync',
    'Message-ID: <bob-occ-reply-1@example.com>',
    'Date: Sun, 02 Dec 2029 12:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="alt"',
    '',
    '--alt',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'I cannot make March 22.',
    '--alt',
    'Content-Type: text/calendar; charset=utf-8; method=REPLY',
    '',
    bobOccReply,
    '--alt--',
    '',
  ].join('\r\n');

  await deliver(context, origin, fakeMail, account.id, 'Declined: Product sync', rawReplyMail);

  const replyCard = await open(page, 'Declined: Product sync');
  await expect(replyCard.getByRole('heading', { name: 'Product sync' })).toBeVisible();
  await expect(replyCard.getByTestId('mail-invite-occurrence-badge')).toHaveText('One occurrence');
  await expect(replyCard).toContainText('Bob Guest <bob@example.com> declined one occurrence of this event.');
  const updateButton = replyCard.getByRole('button', { name: 'Update guest list', exact: true });
  await expect(updateButton).toBeVisible();
  await expect(updateButton).not.toHaveAttribute('aria-disabled', 'true');
  await updateButton.click();
  await expect(updateButton).toHaveCount(0);

  // Verify Calendar reflects Bob's Declined status on Mar 22 only, while Mar 15 stays Pending.
  await page.goto('/calendar?view=agenda&date=2030-03-22');
  await page.getByRole('button', { name: 'Product sync', exact: true }).first().click();
  await expect(page.getByRole('dialog', { name: 'Product sync' })
    .getByTestId('calendar-attendee-statuses').getByRole('listitem').filter({ hasText: 'bob@example.com' }))
    .toContainText('Declined');

  await page.goto('/calendar?view=agenda&date=2030-03-15');
  await page.getByRole('button', { name: 'Product sync', exact: true }).first().click();
  await expect(page.getByRole('dialog', { name: 'Product sync' })
    .getByTestId('calendar-attendee-statuses').getByRole('listitem').filter({ hasText: 'bob@example.com' }))
    .toContainText('Pending');
});

test('proposes a new time from Mail and handles incoming counter-proposals and declined proposals', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setTimezone(context, origin, 'UTC');
  const work = await post<components['schemas']['CalendarResource']>(context, origin, '/calendars', { name: 'Work' });
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });

  // 1. Attendee proposes a new time from an incoming REQUEST in Mail.
  await deliver(
    context,
    origin,
    fakeMail,
    account.id,
    'Invitation: Trail planning',
    message(
      'Invitation: Trail planning',
      'counter-req-1',
      'REQUEST',
      invite({
        method: 'REQUEST',
        sequence: 0,
        start: '2030-01-15T15:00:00Z'.replace(/[-:]/g, ''),
        end: '2030-01-15T16:00:00Z'.replace(/[-:]/g, ''),
        location: 'Ranger station',
      }),
    ),
  );

  await page.goto('/mail');
  const reqCard = await open(page, 'Invitation: Trail planning');
  await reqCard.getByRole('combobox', { name: 'Save to' }).selectOption(work.id);
  await reqCard.getByRole('button', { name: 'Propose new time', exact: true }).click();
  const form = reqCard.getByTestId('counter-proposal-form');
  await expect(form).toBeVisible();
  await expect(form.getByRole('radio', { name: 'Maybe' })).toBeChecked();

  // Changing Start auto-shifts End by the original 1-hour duration.
  const startInput = form.getByLabel('Start', { exact: true });
  const endInput = form.getByLabel('End', { exact: true });
  await startInput.fill('2030-01-15T17:00');
  await expect(endInput).toHaveValue(/^2030-01-15T18:00/);
  await form.getByRole('radio', { name: 'Decline' }).check();
  await form.getByLabel('Note (optional)').fill('Two hours later works better.');
  await form.getByRole('button', { name: 'Send proposal', exact: true }).click();

  await expect(form).toHaveCount(0);
  await expect(reqCard.getByTestId('mail-invite-status')).toHaveText('Time proposal sent.');
  await expect(reqCard.getByRole('button', { name: 'Decline', exact: true })).toHaveAttribute('aria-pressed', 'true');

  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sentCounter] = await fakeMail.smtpMessages();
  expect(sentCounter!.to).toEqual(['ada@example.com']);
  expect(sentCounter!.data).toContain('METHOD:COUNTER');
  expect(sentCounter!.data).toMatch(/PARTSTAT=(3D)?DECLINED/);
  expect(sentCounter!.data).toContain('Two hours later works better.');

  // 2. Organizer receives incoming METHOD:COUNTER with clash against proposed slot & accepts it.
  await post(context, origin, '/calendar/events', {
    calendar_id: work.id,
    icalendar: [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN',
      'BEGIN:VEVENT',
      'UID:clash-slot@example.test',
      'DTSTAMP:20291201T120000Z',
      'DTSTART:20300410T183000Z',
      'DTEND:20300410T193000Z',
      'SUMMARY:Budget review',
      'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n'),
  });
  const hostedEvent = await post<components['schemas']['CalendarEventDocument']>(context, origin, '/calendar/events', {
    calendar_id: work.id,
    icalendar: [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN',
      'BEGIN:VEVENT',
      'UID:hosted-counter-accept@example.test',
      'SEQUENCE:0',
      'DTSTAMP:20291201T120000Z',
      'DTSTART:20300410T150000Z',
      'DTEND:20300410T160000Z',
      'SUMMARY:Roadmap review',
      `ORGANIZER;CN=Alice:mailto:${me}`,
      'ATTENDEE;CN=Bob Guest;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:bob@example.com',
      'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n'),
  });

  const counterAcceptICS = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'METHOD:COUNTER',
    'BEGIN:VEVENT',
    'UID:hosted-counter-accept@example.test',
    'SEQUENCE:0',
    'DTSTAMP:20291202T120000Z',
    'DTSTART:20300410T180000Z',
    'DTEND:20300410T190000Z',
    'SUMMARY:Roadmap review',
    'COMMENT:Can we do 6 PM UTC?',
    `ORGANIZER;CN=Alice:mailto:${me}`,
    'ATTENDEE;CN=Bob Guest;PARTSTAT=TENTATIVE:mailto:bob@example.com',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');

  const rawCounterAccept = [
    'From: Bob Guest <bob@example.com>',
    `To: ${me}`,
    'Subject: New time proposed: Roadmap review',
    'Message-ID: <bob-counter-accept-1@example.com>',
    'Date: Sun, 02 Dec 2029 12:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="alt"',
    '',
    '--alt',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Can we do 6 PM UTC?',
    '--alt',
    'Content-Type: text/calendar; charset=utf-8; method=COUNTER',
    '',
    counterAcceptICS,
    '--alt--',
    '',
  ].join('\r\n');

  await deliver(context, origin, fakeMail, account.id, 'New time proposed: Roadmap review', rawCounterAccept);
  const acceptCard = await open(page, 'New time proposed: Roadmap review');
  await expect(acceptCard).toContainText('New time proposed');
  await expect(acceptCard.getByTestId('mail-invite-original-time')).toContainText('Apr 10, 2030 · 3:00 PM – 4:00 PM');
  await expect(acceptCard.getByTestId('mail-invite-proposed-time')).toContainText('Apr 10, 2030 · 6:00 PM – 7:00 PM');
  await expect(acceptCard.getByTestId('mail-invite-clash')).toContainText('Proposed time clashes with Budget review');
  await expect(acceptCard.getByTestId('mail-invite-comment')).toContainText('Can we do 6 PM UTC?');

  await acceptCard.getByRole('button', { name: 'Accept new time', exact: true }).click();
  await expect(acceptCard.getByTestId('mail-invite-counter-decision')).toHaveText('Accepted new time');
  await expect(acceptCard.getByRole('button', { name: 'Accept new time', exact: true })).toHaveCount(0);

  // Persists across reload and moved the organizer's Calendar event.
  await page.reload();
  const reloadedAccept = await open(page, 'New time proposed: Roadmap review');
  await expect(reloadedAccept.getByTestId('mail-invite-counter-decision')).toHaveText('Accepted new time');
  const updatedEvent = await context.request.get(`${origin}/api/v1/calendar/events/${hostedEvent.id}`);
  expect((await updatedEvent.json()).start).toBe('2030-04-10T18:00:00Z');

  // 3. Organizer declines another proposal with an optional note, then handles 409 counter_outdated cleanly.
  const hostedDecline = await post<components['schemas']['CalendarEventDocument']>(context, origin, '/calendar/events', {
    calendar_id: work.id,
    icalendar: [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN',
      'BEGIN:VEVENT',
      'UID:hosted-counter-decline@example.test',
      'SEQUENCE:0',
      'DTSTAMP:20291201T120000Z',
      'DTSTART:20300412T150000Z',
      'DTEND:20300412T160000Z',
      'SUMMARY:Launch prep',
      `ORGANIZER;CN=Alice:mailto:${me}`,
      'ATTENDEE;CN=Bob Guest;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:bob@example.com',
      'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n'),
  });

  const counterDeclineICS = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'METHOD:COUNTER',
    'BEGIN:VEVENT',
    'UID:hosted-counter-decline@example.test',
    'SEQUENCE:0',
    'DTSTAMP:20291203T120000Z',
    'DTSTART:20300412T190000Z',
    'DTEND:20300412T200000Z',
    'SUMMARY:Launch prep',
    `ORGANIZER;CN=Alice:mailto:${me}`,
    'ATTENDEE;CN=Bob Guest;PARTSTAT=TENTATIVE:mailto:bob@example.com',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');

  const rawCounterDecline = [
    'From: Bob Guest <bob@example.com>',
    `To: ${me}`,
    'Subject: New time proposed: Launch prep',
    'Message-ID: <bob-counter-decline-1@example.com>',
    'Date: Mon, 03 Dec 2029 12:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="alt"',
    '',
    '--alt',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Could we move Launch prep?',
    '--alt',
    'Content-Type: text/calendar; charset=utf-8; method=COUNTER',
    '',
    counterDeclineICS,
    '--alt--',
    '',
  ].join('\r\n');

  await deliver(context, origin, fakeMail, account.id, 'New time proposed: Launch prep', rawCounterDecline);
  const declineCard = await open(page, 'New time proposed: Launch prep');
  await declineCard.getByRole('button', { name: 'Decline proposal', exact: true }).click();
  const declineForm = declineCard.getByTestId('mail-invite-decline-form');
  await declineForm.getByLabel('Note for guest (optional)').fill('We need to stick with the original slot.');
  await declineForm.getByRole('button', { name: 'Send decline', exact: true }).click();
  await expect(declineCard.getByTestId('mail-invite-counter-decision')).toHaveText('Declined proposal');

  await expect.poll(async () => (await fakeMail.smtpMessages()).some((m) => m.data.includes('METHOD:DECLINECOUNTER'))).toBe(true);
  const declineMail = (await fakeMail.smtpMessages()).find((m) => m.data.includes('METHOD:DECLINECOUNTER'))!;
  expect(declineMail.to).toEqual(['bob@example.com']);
  expect(declineMail.data).toContain('We need to stick with the original slot.');

  // 4. Outdated proposal returns 409 counter_outdated when the event moved after the card loaded.
  const counterOutdatedICS = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'METHOD:COUNTER',
    'BEGIN:VEVENT',
    'UID:hosted-counter-decline@example.test',
    'SEQUENCE:0',
    'DTSTAMP:20291204T120000Z',
    'DTSTART:20300412T200000Z',
    'DTEND:20300412T210000Z',
    'SUMMARY:Launch prep',
    `ORGANIZER;CN=Alice:mailto:${me}`,
    'ATTENDEE;CN=Bob Guest;PARTSTAT=TENTATIVE:mailto:bob@example.com',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
  const rawCounterOutdated = [
    'From: Bob Guest <bob@example.com>',
    `To: ${me}`,
    'Subject: Second time proposed: Launch prep',
    'Message-ID: <bob-counter-outdated-1@example.com>',
    'Date: Tue, 04 Dec 2029 12:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="alt"',
    '',
    '--alt',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'How about 8 PM?',
    '--alt',
    'Content-Type: text/calendar; charset=utf-8; method=COUNTER',
    '',
    counterOutdatedICS,
    '--alt--',
    '',
  ].join('\r\n');

  await deliver(context, origin, fakeMail, account.id, 'Second time proposed: Launch prep', rawCounterOutdated);
  const outdatedCard = await open(page, 'Second time proposed: Launch prep');
  await expect(outdatedCard.getByRole('button', { name: 'Accept new time', exact: true })).toBeVisible();

  // Organizer moves the event behind the scenes, bumping SEQUENCE to 1.
  const patchResp = await context.request.patch(`${origin}/api/v1/calendar/events/${hostedDecline.id}`, {
    headers: { Origin: origin, 'If-Match': hostedDecline.etag },
    data: { start: '2030-04-12T16:00:00', end: '2030-04-12T17:00:00', timezone: 'UTC' },
  });
  await expect(patchResp).toBeOK();

  await outdatedCard.getByRole('button', { name: 'Accept new time', exact: true }).click();
  await expect(outdatedCard.getByRole('alert')).toContainText('This event has moved since this time was proposed');
  await expect(outdatedCard.getByRole('button', { name: 'Accept new time', exact: true })).toHaveCount(0);
  await expect(outdatedCard.getByTestId('mail-invite-counter-outdated')).toHaveCount(0);

  // 5. Attendee receives trusted and untrusted METHOD:DECLINECOUNTER cards.
  const declineCounterICS = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'METHOD:DECLINECOUNTER',
    'BEGIN:VEVENT',
    'UID:trail-planning@example.com',
    'SEQUENCE:0',
    'DTSTAMP:20291205T120000Z',
    'DTSTART:20300115T150000Z',
    'DTEND:20300115T160000Z',
    'SUMMARY:Trail planning',
    'COMMENT:Sorry, the ranger station closes early.',
    'ORGANIZER;CN=Ada Organizer:mailto:ada@example.com',
    `ATTENDEE;CN=Alice:mailto:${me}`,
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');

  await deliver(
    context,
    origin,
    fakeMail,
    account.id,
    'Time proposal declined: Trail planning',
    message('Time proposal declined: Trail planning', 'decline-counter-trusted', 'DECLINECOUNTER', declineCounterICS),
  );
  const trustedDeclineCard = await open(page, 'Time proposal declined: Trail planning');
  await expect(trustedDeclineCard).toContainText('Time proposal declined');
  await expect(trustedDeclineCard.getByTestId('mail-invite-comment')).toContainText('Sorry, the ranger station closes early.');
  await expect(trustedDeclineCard.getByTestId('mail-invite-original-time')).toContainText('Jan 15, 2030 · 3:00 PM – 4:00 PM');
  await expect(trustedDeclineCard.getByTestId('mail-invite-untrusted-warning')).toHaveCount(0);

  const rawUntrustedDecline = [
    'From: Spoofer <spoof@example.net>',
    `To: ${me}`,
    'Subject: Spoofed decline: Trail planning',
    'Message-ID: <decline-counter-untrusted@example.net>',
    'Date: Thu, 06 Dec 2029 12:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="alt"',
    '',
    '--alt',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Declined.',
    '--alt',
    'Content-Type: text/calendar; charset=utf-8; method=DECLINECOUNTER',
    '',
    declineCounterICS,
    '--alt--',
    '',
  ].join('\r\n');

  await deliver(context, origin, fakeMail, account.id, 'Spoofed decline: Trail planning', rawUntrustedDecline);
  const untrustedDeclineCard = await open(page, 'Spoofed decline: Trail planning');
  await expect(untrustedDeclineCard).toContainText('Time proposal declined');
  await expect(untrustedDeclineCard.getByTestId('mail-invite-untrusted-warning')).toContainText('organizer');
});
