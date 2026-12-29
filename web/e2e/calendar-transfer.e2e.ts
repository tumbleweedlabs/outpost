import { readFile } from 'node:fs/promises';
import { expect, post, test } from './instance';

test.use({ preSeedAdmin: true });

const admin = { email: 'admin@example.test', password: 'outpost smoke admin password' };

test('previews a Calendar import from Settings, resolves matching UIDs and downloads raw iCalendar', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await page.goto('/calendar?view=agenda&date=2027-03-14');
  // Manage calendars was removed from the Calendar sidebar; Import lives in Settings -> Calendar.
  await expect(page.getByRole('button', { name: 'Manage calendars' })).toHaveCount(0);
  await page.getByTestId('calendar-settings-link').click();
  await expect(page).toHaveURL(/\/settings\/calendar$/);
  const begin = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN'];
  const event = [
    'BEGIN:VEVENT',
    'UID:import-smoke@example.test',
    'DTSTAMP:20260101T000000Z',
    'DTSTART;VALUE=DATE:20270314',
    'RRULE:FREQ=DAILY;COUNT=2',
    'SUMMARY:Imported workshop',
    'X-ORIGINAL:folded',
    ' content',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'TRIGGER:-PT10M',
    'DESCRIPTION:Reminder',
    'END:VALARM',
    'END:VEVENT',
  ];
  const calendarBytes = [...begin, ...event, 'END:VCALENDAR', ''].join('\r\n');
  const file = {
    name: 'workshops.ics',
    mimeType: 'text/calendar',
    buffer: Buffer.from(
      [
        ...begin,
        ...event,
        'BEGIN:VEVENT',
        'UID:missing-start',
        'END:VEVENT',
        'END:VCALENDAR',
        '',
      ].join('\r\n'),
    ),
  };
  const importSection = page.getByTestId('calendar-import-section');
  await expect(importSection.getByRole('heading', { name: 'Import', exact: true })).toBeVisible();
  const open = importSection.getByRole('button', { name: 'Import events', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Import calendar events' });
  const openImport = async () => {
    await open.click();
  };
  await open.press('Enter');
  await expect(dialog.getByLabel('iCalendar file')).toBeFocused();
  await dialog.getByLabel('iCalendar file').setInputFiles(file);
  // The Workspace's starting Calendar is offered first; this import makes its own.
  await expect(dialog.getByLabel('Destination calendar').locator('option')).toHaveText([
    'Calendar',
    'Create a local calendar',
  ]);
  await dialog
    .getByLabel('Destination calendar')
    .selectOption({ label: 'Create a local calendar' });
  await dialog.getByLabel('New calendar name').fill('Workshops');
  await dialog.getByRole('button', { name: 'Preview import' }).click();
  await expect(dialog.getByText('1 event or series · 2 event components')).toBeVisible();
  await expect(dialog.getByText('1 import warning')).toBeVisible();
  await expect(dialog.getByText(/missing-start.*expected one event start/i)).toBeVisible();
  const importEvents = dialog.getByRole('button', { name: 'Import events', exact: true });
  await importEvents.click();
  await expect(dialog.getByText('Import complete')).toBeVisible();
  await expect(dialog.getByText(/1 imported, 0 updated, 0 skipped/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(open).toBeFocused();

  await page.goto('/calendar?view=agenda&date=2027-03-14');
  const imported = page.getByRole('button', { name: 'Imported workshop', exact: true });
  await expect(imported).toHaveCount(2);
  await page.getByRole('button', { name: 'Options for Workshops', exact: true }).click();
  const [calendar] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('menuitem', { name: 'Export events', exact: true }).click(),
  ]);
  expect(calendar.suggestedFilename()).toBe('calendar.ics');
  expect(await readFile((await calendar.path())!, 'utf8')).toBe(calendarBytes);

  await imported.first().click();
  await page.getByRole('button', { name: 'More event actions' }).click();
  const [series] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('menuitem', { name: 'Export series' }).click(),
  ]);
  expect(series.suggestedFilename()).toBe('event.ics');
  expect(await readFile((await series.path())!, 'utf8')).toBe(calendarBytes);
  await page.keyboard.press('Escape');

  await page.getByTestId('calendar-settings-link').click();
  await expect(page).toHaveURL(/\/settings\/calendar$/);

  await openImport();
  await expect(dialog.getByLabel('iCalendar file')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(open).toBeFocused();
  await openImport();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
  await expect(open).toBeFocused();

  await openImport();
  await dialog.getByLabel('iCalendar file').setInputFiles(file);
  await dialog.getByLabel('Destination calendar').selectOption({ label: 'Workshops' });
  await dialog.getByRole('button', { name: 'Preview import' }).click();
  await expect(dialog.getByText('1 matching UID')).toBeVisible();
  await expect(dialog.getByLabel('Matching events')).toHaveValue('skip');
  await importEvents.click();
  await expect(dialog.getByText(/0 imported, 0 updated, 1 skipped/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(open).toBeFocused();

  await openImport();
  await dialog.getByLabel('iCalendar file').setInputFiles({
    ...file,
    buffer: Buffer.from(calendarBytes.replace('Imported workshop', 'Updated workshop')),
  });
  await dialog.getByLabel('Destination calendar').selectOption({ label: 'Workshops' });
  await dialog.getByRole('button', { name: 'Preview import' }).click();
  await dialog.getByLabel('Matching events').selectOption({ label: 'Update existing' });
  await importEvents.click();
  await expect(dialog.getByText(/0 imported, 1 updated, 0 skipped/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(open).toBeFocused();

  await page.goto('/calendar?view=agenda&date=2027-03-14');
  await expect(imported).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Updated workshop', exact: true })).toHaveCount(2);

  await page.getByTestId('calendar-settings-link').click();
  await expect(page).toHaveURL(/\/settings\/calendar$/);
  await openImport();
  await dialog.getByLabel('iCalendar file').setInputFiles(file);
  await dialog.getByLabel('Destination calendar').selectOption({ label: 'Workshops' });
  await dialog.getByRole('button', { name: 'Preview import' }).click();
  await dialog.getByLabel('Matching events').selectOption({ label: 'Import as duplicates' });
  await importEvents.click();
  await expect(dialog.getByText(/1 imported, 0 updated, 0 skipped/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(open).toBeFocused();

  await page.goto('/calendar?view=agenda&date=2027-03-14');
  await expect(imported).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Updated workshop', exact: true })).toHaveCount(2);
});
