import type { Page } from '@playwright/test';
import { admin, expect, post, setPreferences, test } from './instance';

test.use({ preSeedAdmin: true });

async function setDocumentHidden(page: Page, hidden: boolean) {
  await page.evaluate((nextHidden) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => nextHidden });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (nextHidden ? 'hidden' : 'visible'),
    });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

async function openClockedCalendar(page: Page, startISO: string, url: string) {
  await page.clock.install({ time: new Date(startISO) });
  await page.goto(url);
  await expect(page.locator('.calendar-period').getByRole('button', { name: 'Today', exact: true })).toBeVisible();
}

test('explicit midnight rollover updates Calendar and Workbench without waiting for the 30s interval', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    calendar_timezone: 'UTC',
    calendar_week_start: 'sunday',
    calendar_time_format: '24h',
  });

  await openClockedCalendar(page, '2027-03-14T23:59:50Z', '/calendar?view=week&date=2027-03-14');
  await page.getByTestId('workbench-toggle').click();
  const workbenchMini = page.getByTestId('workbench-mini-calendar');
  const sidebarMini = page.locator('#workspace-main .calendar-mini');
  await expect(sidebarMini.locator('[aria-current="date"]')).toHaveAttribute('data-date', '2027-03-14');
  await expect(workbenchMini.locator('[aria-current="date"]')).toHaveAttribute('data-date', '2027-03-14');

  // Advance 15 seconds across midnight (shorter than the 30-second periodic tick).
  await page.clock.runFor(15_000);
  await expect(page.locator('.calendar-time-column[data-calendar-day="2027-03-15"]')).toHaveAttribute('data-today', 'true');
  await expect(page.locator('.calendar-time-column[data-calendar-day="2027-03-14"]')).not.toHaveAttribute('data-today', 'true');
  await expect(page.locator('.calendar-time-column[data-calendar-day="2027-03-15"] .calendar-now')).toBeVisible();
  await expect(page.locator('.calendar-now')).toHaveAttribute('datetime', /^2027-03-15T00:00:/);
  await expect(sidebarMini.locator('[aria-current="date"]')).toHaveAttribute('data-date', '2027-03-15');
  await expect(workbenchMini.locator('[aria-current="date"]')).toHaveAttribute('data-date', '2027-03-15');
});

test('hidden tab jumping two days with no timer ticks updates on return and when pressing Today', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    calendar_timezone: 'UTC',
    calendar_week_start: 'sunday',
    calendar_time_format: '24h',
  });

  await openClockedCalendar(page, '2027-03-14T10:00:00Z', '/calendar?view=week&date=2027-03-01');
  await page.getByTestId('workbench-toggle').click();
  const workbenchMini = page.getByTestId('workbench-mini-calendar');
  const sidebarMini = page.locator('#workspace-main .calendar-mini');
  await expect(workbenchMini.locator('[aria-current="date"]')).toHaveAttribute('data-date', '2027-03-14');

  // Tab stays hidden across two days with no timers firing; pressing Today reads fresh Date()
  // and returning via visibilitychange updates highlights and current-time line without reload.
  await setDocumentHidden(page, true);
  await page.clock.setSystemTime(new Date('2027-03-16T09:15:00Z'));
  await page.locator('.calendar-period').getByRole('button', { name: 'Today', exact: true }).click();
  await expect(page).toHaveURL(/date=2027-03-16/);

  await setDocumentHidden(page, false);
  await expect(page.locator('.calendar-time-column[data-calendar-day="2027-03-16"]')).toHaveAttribute('data-today', 'true');
  await expect(page.locator('.calendar-time-column[data-calendar-day="2027-03-16"] .calendar-now')).toBeVisible();
  await expect(page.locator('.calendar-now')).toHaveAttribute('datetime', /^2027-03-16T09:15:/);
  await expect(sidebarMini.locator('[aria-current="date"]')).toHaveAttribute('data-date', '2027-03-16');
  await expect(workbenchMini.locator('[aria-current="date"]')).toHaveAttribute('data-date', '2027-03-16');
});

test('Page Lifecycle freeze and resume across two days updates Calendar and Workbench without reload', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    calendar_timezone: 'UTC',
    calendar_week_start: 'sunday',
    calendar_time_format: '24h',
  });

  await openClockedCalendar(page, '2027-03-14T10:00:00Z', '/calendar?view=week&date=2027-03-01');
  await page.getByTestId('workbench-toggle').click();
  const workbenchMini = page.getByTestId('workbench-mini-calendar');
  const sidebarMini = page.locator('#workspace-main .calendar-mini');
  await expect(workbenchMini.locator('[aria-current="date"]')).toHaveAttribute('data-date', '2027-03-14');

  // Freeze tab, jump two days with no timers and NO visibilitychange, then fire Page Lifecycle resume.
  await page.evaluate(() => document.dispatchEvent(new Event('freeze')));
  await page.clock.setSystemTime(new Date('2027-03-16T14:30:00Z'));
  await page.evaluate(() => document.dispatchEvent(new Event('resume')));

  await expect(sidebarMini.locator('[aria-current="date"]')).toHaveAttribute('data-date', '2027-03-16');
  await expect(workbenchMini.locator('[aria-current="date"]')).toHaveAttribute('data-date', '2027-03-16');
  await page.locator('.calendar-period').getByRole('button', { name: 'Today', exact: true }).click();
  await expect(page).toHaveURL(/date=2027-03-16/);
  await expect(page.locator('.calendar-time-column[data-calendar-day="2027-03-16"]')).toHaveAttribute('data-today', 'true');
  await expect(page.locator('.calendar-time-column[data-calendar-day="2027-03-16"] .calendar-now')).toBeVisible();
  await expect(page.locator('.calendar-now')).toHaveAttribute('datetime', /^2027-03-16T14:30:/);
});

test('long gap with no timer ticks (sleep/Wayland workspace) updates on focus, pageshow, Today shortcut, Agenda heading, and New Event defaults', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  for (const [summary, start, end] of [
    ['Standup Tue', '20270316T100000Z', '20270316T103000Z'],
    ['Standup Thu', '20270318T100000Z', '20270318T103000Z'],
  ] as const) {
    const icalendar = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'BEGIN:VEVENT',
      `UID:${summary.replaceAll(' ', '-')}@example.test`, 'DTSTAMP:20260101T000000Z',
      `DTSTART:${start}`, `DTEND:${end}`, `SUMMARY:${summary}`,
      'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n');
    await post(context, origin, '/calendar/events', { calendar_id: calendar.id, icalendar });
  }
  await setPreferences(context, origin, {
    calendar_timezone: 'UTC',
    calendar_week_start: 'sunday',
    calendar_time_format: '24h',
  });

  await openClockedCalendar(page, '2027-03-14T10:00:00Z', '/calendar?view=week&date=2027-03-01');
  await page.getByTestId('workbench-toggle').click();
  const workbenchMini = page.getByTestId('workbench-mini-calendar');
  const sidebarMini = page.locator('#workspace-main .calendar-mini');

  // Jump two days with no timer ticks and no visibilitychange; press `t` shortcut immediately.
  await page.clock.setSystemTime(new Date('2027-03-16T16:45:00Z'));
  await page.keyboard.press('t');
  await expect(page).toHaveURL(/date=2027-03-16/);

  // Focus (and imperative refresh from `t`) keeps highlights, current-time line, and mini calendars current.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.calendar-time-column[data-calendar-day="2027-03-16"]')).toHaveAttribute('data-today', 'true');
  await expect(page.locator('.calendar-time-column[data-calendar-day="2027-03-16"] .calendar-now')).toBeVisible();
  await expect(page.locator('.calendar-now')).toHaveAttribute('datetime', /^2027-03-16T16:45:/);
  await expect(sidebarMini.locator('[aria-current="date"]')).toHaveAttribute('data-date', '2027-03-16');
  await expect(workbenchMini.locator('[aria-current="date"]')).toHaveAttribute('data-date', '2027-03-16');

  // Switch to Agenda view and advance two more days + pageshow: Today heading rolls over without reload.
  await page.keyboard.press('a');
  await expect(page).toHaveURL(/view=agenda/);
  await expect(page.locator('.calendar-agenda h3[aria-current="date"] time')).toHaveAttribute('datetime', '2027-03-16');
  await page.clock.setSystemTime(new Date('2027-03-18T08:05:00Z'));
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect(page.locator('.calendar-agenda h3[aria-current="date"] time')).toHaveAttribute('datetime', '2027-03-18');
  await expect(page.locator('.calendar-agenda h3[aria-current="date"] .calendar-agenda-today')).toHaveText('Today');

  // New event shortcut reads fresh time (next whole hour on 2027-03-18: 09:00..10:00).
  await page.keyboard.press('n');
  const dialog = page.getByRole('dialog', { name: 'New event' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: /Start date/i })).toContainText(/Mar 18, 2027|18 Mar 2027|2027-03-18/);
  await expect(dialog.getByRole('combobox', { name: 'Start time', exact: true })).toHaveValue('09:00');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
});
