import type { BrowserContext, Page } from '@playwright/test';
import { admin, expect, post, setPreferences, test } from './instance';

test.use({ preSeedAdmin: true, viewport: { width: 1440, height: 900 } });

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

async function setupClockedCalendar(
  page: Page,
  context: BrowserContext,
  origin: string,
  startISO: string,
  url: string,
) {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    calendar_timezone: 'UTC',
    calendar_week_start: 'sunday',
    calendar_time_format: '24h',
  });
  await page.clock.install({ time: new Date(startISO) });
  await page.goto(url);
  await expect(
    page.locator('.calendar-period').getByRole('button', { name: 'Today', exact: true }),
  ).toBeVisible();
  await page.getByTestId('workbench-toggle').click();
  const workbenchMini = page.getByTestId('workbench-mini-calendar');
  const sidebarMini = page.locator('#workspace-main .calendar-mini');
  await expect(workbenchMini).toBeVisible();
  return { workbenchMini, sidebarMini };
}

async function expectTodayRendered(
  page: Page,
  sidebarMini: ReturnType<Page['locator']>,
  workbenchMini: ReturnType<Page['locator']>,
  ymd: string,
  nowPrefix: RegExp,
) {
  await expect(page.locator(`.calendar-time-column[data-calendar-day="${ymd}"]`)).toHaveAttribute(
    'data-today',
    'true',
  );
  await expect(
    page.locator(`.calendar-time-column[data-calendar-day="${ymd}"] .calendar-now`),
  ).toBeVisible();
  await expect(page.locator('.calendar-now')).toHaveAttribute('datetime', nowPrefix);
  await expect(sidebarMini.locator('[aria-current="date"]')).toHaveAttribute('data-date', ymd);
  await expect(workbenchMini.locator('[aria-current="date"]')).toHaveAttribute('data-date', ymd);
}

test('explicit midnight rollover updates Calendar and Workbench without waiting for the 30s interval', async ({
  page,
  context,
  origin,
}) => {
  const { sidebarMini, workbenchMini } = await setupClockedCalendar(
    page,
    context,
    origin,
    '2027-03-14T23:59:50Z',
    '/calendar?view=week&date=2027-03-14',
  );
  await expect(sidebarMini.locator('[aria-current="date"]')).toHaveAttribute(
    'data-date',
    '2027-03-14',
  );
  await expect(workbenchMini.locator('[aria-current="date"]')).toHaveAttribute(
    'data-date',
    '2027-03-14',
  );

  // Advance 15 seconds across midnight (shorter than the 30-second periodic tick).
  await page.clock.runFor(15_000);
  await expect(
    page.locator('.calendar-time-column[data-calendar-day="2027-03-14"]'),
  ).not.toHaveAttribute('data-today', 'true');
  await expectTodayRendered(page, sidebarMini, workbenchMini, '2027-03-15', /^2027-03-15T00:00:/);
});

test('hidden tab jumping two days updates independently on visibilitychange and when Today is clicked before any wake event', async ({
  page,
  context,
  origin,
}) => {
  const { sidebarMini, workbenchMini } = await setupClockedCalendar(
    page,
    context,
    origin,
    '2027-03-14T10:00:00Z',
    '/calendar?view=week&date=2027-03-01',
  );
  await expect(workbenchMini.locator('[aria-current="date"]')).toHaveAttribute(
    'data-date',
    '2027-03-14',
  );

  // 1. Hide tab, jump two days with no timers, then return via visibilitychange BEFORE any Today click.
  await setDocumentHidden(page, true);
  await page.clock.setSystemTime(new Date('2027-03-16T09:15:00Z'));
  await setDocumentHidden(page, false);
  await expect(sidebarMini.locator('[aria-current="date"]')).toHaveAttribute(
    'data-date',
    '2027-03-16',
  );
  await expect(workbenchMini.locator('[aria-current="date"]')).toHaveAttribute(
    'data-date',
    '2027-03-16',
  );

  // Clicking Today navigates to 2027-03-16 with the highlight and current-time line in place.
  await page
    .locator('.calendar-period')
    .getByRole('button', { name: 'Today', exact: true })
    .click();
  await expect(page).toHaveURL(/date=2027-03-16/);
  await expectTodayRendered(page, sidebarMini, workbenchMini, '2027-03-16', /^2027-03-16T09:15:/);

  // 2. Hide tab again, jump two more days, and click Today WITHOUT unhiding or ticking timers:
  //    the Today button reads a fresh Date() and navigates to 2027-03-18 (never stale 2027-03-16).
  await page.getByRole('button', { name: 'Previous period', exact: true }).click();
  await expect(page).toHaveURL(/date=2027-03-09/);
  await setDocumentHidden(page, true);
  await page.clock.setSystemTime(new Date('2027-03-18T11:20:00Z'));
  await page
    .locator('.calendar-period')
    .getByRole('button', { name: 'Today', exact: true })
    .click();
  await expect(page).toHaveURL(/date=2027-03-18/);
  await expectTodayRendered(page, sidebarMini, workbenchMini, '2027-03-18', /^2027-03-18T11:20:/);
});

test('Page Lifecycle freeze and resume across two days updates Calendar and Workbench without reload', async ({
  page,
  context,
  origin,
}) => {
  const { sidebarMini, workbenchMini } = await setupClockedCalendar(
    page,
    context,
    origin,
    '2027-03-14T10:00:00Z',
    '/calendar?view=week&date=2027-03-01',
  );
  await expect(workbenchMini.locator('[aria-current="date"]')).toHaveAttribute(
    'data-date',
    '2027-03-14',
  );

  // Freeze tab, jump two days with no timers and NO visibilitychange, then fire Page Lifecycle resume.
  await page.evaluate(() => document.dispatchEvent(new Event('freeze')));
  await page.clock.setSystemTime(new Date('2027-03-16T14:30:00Z'));
  await page.evaluate(() => document.dispatchEvent(new Event('resume')));

  await expect(sidebarMini.locator('[aria-current="date"]')).toHaveAttribute(
    'data-date',
    '2027-03-16',
  );
  await expect(workbenchMini.locator('[aria-current="date"]')).toHaveAttribute(
    'data-date',
    '2027-03-16',
  );
  await page
    .locator('.calendar-period')
    .getByRole('button', { name: 'Today', exact: true })
    .click();
  await expect(page).toHaveURL(/date=2027-03-16/);
  await expectTodayRendered(page, sidebarMini, workbenchMini, '2027-03-16', /^2027-03-16T14:30:/);
});

test('long gap with no timer ticks (sleep/Wayland workspace) updates independently on focus, pageshow, Today shortcut, Agenda heading, and New Event defaults', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  for (const [summary, start, end] of [
    ['Standup Tue', '20270316T100000Z', '20270316T103000Z'],
    ['Standup Thu', '20270318T100000Z', '20270318T103000Z'],
    ['Standup Sat', '20270320T100000Z', '20270320T103000Z'],
  ] as const) {
    const icalendar = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Test//EN',
      'BEGIN:VEVENT',
      `UID:${summary.replaceAll(' ', '-')}@example.test`,
      'DTSTAMP:20260101T000000Z',
      `DTSTART:${start}`,
      `DTEND:${end}`,
      `SUMMARY:${summary}`,
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n');
    await post(context, origin, '/calendar/events', { calendar_id: calendar.id, icalendar });
  }
  await setPreferences(context, origin, {
    calendar_timezone: 'UTC',
    calendar_week_start: 'sunday',
    calendar_time_format: '24h',
  });

  await page.clock.install({ time: new Date('2027-03-14T10:00:00Z') });
  await page.goto('/calendar?view=week&date=2027-03-01');
  await expect(
    page.locator('.calendar-period').getByRole('button', { name: 'Today', exact: true }),
  ).toBeVisible();
  await page.getByTestId('workbench-toggle').click();
  const workbenchMini = page.getByTestId('workbench-mini-calendar');
  const sidebarMini = page.locator('#workspace-main .calendar-mini');

  // 1. Jump two days with no timer ticks and no visibilitychange; verify window `focus` refreshes independently BEFORE any Today action.
  await page.clock.setSystemTime(new Date('2027-03-16T16:45:00Z'));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(sidebarMini.locator('[aria-current="date"]')).toHaveAttribute(
    'data-date',
    '2027-03-16',
  );
  await expect(workbenchMini.locator('[aria-current="date"]')).toHaveAttribute(
    'data-date',
    '2027-03-16',
  );

  // 2. Jump two more days with NO wake events and NO timer ticks; verify `t` shortcut reads fresh Date() immediately.
  await page.clock.setSystemTime(new Date('2027-03-18T08:05:00Z'));
  await page.keyboard.press('t');
  await expect(page).toHaveURL(/date=2027-03-18/);
  await expectTodayRendered(page, sidebarMini, workbenchMini, '2027-03-18', /^2027-03-18T08:05:/);

  // 3. Switch to Agenda view, jump two more days, and fire `pageshow`: Today heading rolls over without reload.
  await page.keyboard.press('a');
  await expect(page).toHaveURL(/view=agenda/);
  await expect(page.locator('.calendar-agenda h3[aria-current="date"] time')).toHaveAttribute(
    'datetime',
    '2027-03-18',
  );
  await page.clock.setSystemTime(new Date('2027-03-20T08:05:00Z'));
  await page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })),
  );
  await expect(page.locator('.calendar-agenda h3[aria-current="date"] time')).toHaveAttribute(
    'datetime',
    '2027-03-20',
  );
  await expect(
    page.locator('.calendar-agenda h3[aria-current="date"] .calendar-agenda-today'),
  ).toHaveText('Today');

  // 4. Open /calendar with no ?date= param, jump across a week boundary with no wake events, and press `n`:
  //    New event defaults to the fresh date (next whole hour on 2027-03-29: 10:00), never stale render-time date.
  await page.goto('/calendar?view=day');
  await expect(
    page.locator('.calendar-time-column[data-calendar-day="2027-03-20"]'),
  ).toHaveAttribute('data-today', 'true');
  await page.clock.setSystemTime(new Date('2027-03-29T09:15:00Z'));
  await page.keyboard.press('n');
  const dialog = page.getByRole('dialog', { name: 'New event' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('combobox', { name: /Start date/i })).toContainText(
    /Mar 29, 2027|29 Mar 2027|2027-03-29/,
  );
  await expect(dialog.getByRole('combobox', { name: 'Start time', exact: true })).toHaveValue(
    '10:00',
  );
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
});
