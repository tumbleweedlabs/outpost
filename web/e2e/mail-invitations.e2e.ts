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
