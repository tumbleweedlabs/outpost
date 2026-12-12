import { admin, expect, post, searchIn, test } from './instance';

test.use({ preSeedAdmin: true });

test('moves Calendar events and recurring series to Trash, searches in:trash, restores, permanently deletes, and empties Trash', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });

  const standalone = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Dentist Visit',
    start: '2027-03-16T10:00:00',
    end: '2027-03-16T11:00:00',
    location: 'Downtown Dental',
  });
  const second = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Design Review',
    start: '2027-03-17T14:00:00',
    end: '2027-03-17T15:00:00',
  });
  const seriesIcal = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Outpost//Test//EN',
    'BEGIN:VEVENT',
    'UID:weekly-sync-trash@example.test',
    'DTSTAMP:20260101T000000Z',
    'DTSTART:20270315T090000Z',
    'DTEND:20270315T093000Z',
    'RRULE:FREQ=DAILY;COUNT=3',
    'SUMMARY:Daily Sync',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
  const series = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    icalendar: seriesIcal,
  });

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/calendar?view=week&date=2027-03-15');

  // Trash standalone event -> disappears from grid and shows Undo toast.
  await page.getByRole('button', { name: 'Dentist Visit', exact: true }).click();
  await page.getByRole('button', { name: 'Delete event' }).click();
  await expect(page.getByRole('button', { name: 'Dentist Visit', exact: true })).toHaveCount(0);
  await expect(page.getByTestId('toast').filter({ hasText: 'Event moved to Trash' })).toBeVisible();

  // Trash second standalone event.
  await page.getByRole('button', { name: 'Design Review', exact: true }).click();
  await page.getByRole('button', { name: 'Delete event' }).click();
  await expect(page.getByRole('button', { name: 'Design Review', exact: true })).toHaveCount(0);

  // Delete entire recurring series -> moves to Trash.
  await page.getByRole('button', { name: 'Daily Sync', exact: true }).first().click();
  await page.getByRole('button', { name: 'Delete event' }).click();
  const confirmSeries = page.getByRole('dialog', { name: 'Delete recurring event?' });
  await confirmSeries.getByRole('radio', { name: 'Entire series' }).check();
  await confirmSeries.getByRole('button', { name: 'Delete series', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Daily Sync', exact: true })).toHaveCount(0);

  // Normal search hides trashed events; in:trash search finds them.
  await searchIn(page, 'calendar', 'Dentist');
  await expect(page.locator('#calendar-search-results')).toContainText('No matching events');
  await searchIn(page, 'calendar', 'in:trash Dentist');
  await expect(page.locator('#calendar-search-results')).toContainText('Dentist Visit');
  await expect(page.locator('#calendar-search-results')).toContainText('In Trash');

  // Clicking an in:trash hit navigates to Calendar Trash view.
  await page.locator('#calendar-search-results').getByRole('button', { name: /Dentist Visit/ }).click();
  await expect(page.getByTestId('calendar-trash')).toBeVisible();
  await expect(page.getByText('Items in Trash are permanently deleted after 30 days.')).toBeVisible();
  await expect(page.getByTestId(`calendar-trash-row-${standalone.id}`)).toContainText('Dentist Visit');
  await expect(page.getByTestId(`calendar-trash-row-${series.id}`)).toContainText('Daily Sync');
  await expect(page.getByTestId(`calendar-trash-row-${series.id}`)).toContainText('Recurring');

  // Restore Dentist Visit from Trash.
  await page.getByTestId(`calendar-trash-restore-${standalone.id}`).click();
  await expect(page.getByTestId(`calendar-trash-row-${standalone.id}`)).toHaveCount(0);

  // Permanently delete Design Review with confirmation.
  await page.getByTestId(`calendar-trash-delete-${second.id}`).click();
  const delConfirm = page.getByTestId('calendar-trash-delete-confirm');
  await expect(delConfirm).toBeVisible();
  await delConfirm.getByRole('button', { name: 'Delete permanently', exact: true }).click();
  await expect(page.getByTestId(`calendar-trash-row-${second.id}`)).toHaveCount(0);

  // Empty Trash clears remaining Daily Sync series.
  await page.getByTestId('calendar-empty-trash').click();
  const emptyConfirm = page.getByTestId('calendar-empty-trash-confirm');
  await expect(emptyConfirm).toBeVisible();
  await emptyConfirm.getByRole('button', { name: 'Empty Trash', exact: true }).click();
  await expect(page.getByTestId('calendar-trash-empty')).toBeVisible();

  // Switch back to Week view and confirm Dentist Visit is restored!
  await page.getByRole('button', { name: 'Week', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Dentist Visit', exact: true })).toBeVisible();
});

test('auto-loads Calendar Trash events on scroll without a Load more button and recovers via Try again', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });

  for (let i = 1; i <= 55; i++) {
    const label = String(i).padStart(3, '0');
    const day = String(1 + ((i - 1) % 28)).padStart(2, '0');
    const month = String(1 + Math.floor((i - 1) / 28)).padStart(2, '0');
    const ev = await post<{ id: string; etag: string }>(context, origin, '/calendar/events', {
      calendar_id: calendar.id,
      summary: `Trashed item ${label}`,
      start: `2027-${month}-${day}T10:00:00`,
      end: `2027-${month}-${day}T10:30:00`,
      timezone: 'UTC',
    });
    const res = await context.request.delete(`${origin}/api/v1/calendar/events/${ev.id}`, {
      headers: { Origin: origin, 'If-Match': ev.etag },
    });
    expect(res.ok(), `delete trashed event ${label}: ${res.status()}`).toBe(true);
  }

  let failPage2 = true;
  let page2FailureCount = 0;

  await page.route(
    (url) => url.pathname === '/api/v1/calendar/trash' && url.searchParams.has('cursor'),
    async (route) => {
      if (failPage2) {
        page2FailureCount += 1;
        await route.fulfill({
          status: 500,
          contentType: 'application/problem+json',
          body: '{"title":"Internal Server Error","status":500}',
        });
        return;
      }
      await route.continue().catch(() => {});
    },
  );

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/calendar?trash=1');

  const trash = page.getByTestId('calendar-trash');
  const rows = page.getByTestId('calendar-trash-list').locator(':scope > li');
  const listEnd = trash.getByTestId('calendar-trash-list-end');

  await expect(rows).toHaveCount(50);
  await expect(trash.getByTestId('calendar-trash-load-more')).toHaveCount(0);
  await expect(trash.getByRole('button', { name: 'Load more' })).toHaveCount(0);
  await expect(listEnd).toHaveText('Loading more trashed events…');

  // Scrolling to the end triggers page 2, which fails: loaded rows remain intact with inline Try again and no retry loop.
  await listEnd.scrollIntoViewIfNeeded();
  await expect(listEnd).toContainText('More trashed events could not be loaded.');
  await expect(listEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(rows).toHaveCount(50);
  expect(page2FailureCount).toBe(2);

  // Allowing page 2 and clicking Try again loads the remaining 5 trashed events.
  failPage2 = false;
  await listEnd.getByRole('button', { name: 'Try again' }).click();
  await expect(rows).toHaveCount(55);
  await expect(listEnd).toHaveText('No more trashed events');
});
