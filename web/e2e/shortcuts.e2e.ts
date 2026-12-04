import type { Page } from '@playwright/test';
import { admin, expect, post, test } from './instance';

/** One shortcut row in User Settings, found by its group and action. */
function shortcutRow(page: Page, group: string, label: string) {
  return page.getByTestId('shortcut-settings').getByRole('table', { name: group, exact: true }).getByRole('row')
    .filter({ has: page.getByRole('rowheader', { name: new RegExp(`^${label}(\\s|$)`) }) });
}

/** The button that shows a row's keys and records new ones. */
function keysButton(page: Page, group: string, label: string) {
  return shortcutRow(page, group, label).getByRole('button').first();
}

/** The row's inline error, which says why a recorded shortcut was not saved. */
function rowError(page: Page, group: string, label: string) {
  return shortcutRow(page, group, label).getByRole('alert');
}

test.describe('keyboard shortcuts', () => {
  test.use({ driveSeed: admin });

  test('on a phone, says recording a shortcut needs a keyboard', async ({ page, context, origin }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/settings/shortcuts');
    const settings = page.getByTestId('shortcut-settings');
    await expect(settings.getByTestId('shortcut-keyboard-note')).toHaveText(/^Changing a shortcut needs a keyboard\./);
    await expect(keysButton(page, 'Calendar', 'Today')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });

  test('records a shortcut with one click, warns about conflicts within an app, and fires it only in that app', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/calendars', { name: 'Personal' });

    await page.goto('/settings/shortcuts');
    const settings = page.getByTestId('shortcut-settings');
    await expect(settings).toBeVisible();
    await expect(settings).not.toContainText(/pillar/i);
    await expect(settings.getByRole('button', { name: /save/i })).toHaveCount(0);
    await expect(settings.getByRole('button', { name: 'Reset all' })).toHaveCount(0);

    const driveDetails = keysButton(page, 'Drive', 'Toggle Details');
    const calendarNewEvent = keysButton(page, 'Calendar', 'New event');
    const calendarToday = keysButton(page, 'Calendar', 'Today');
    const shellSidebar = keysButton(page, 'Layout', 'Toggle sidebar');
    await expect(driveDetails).toHaveAccessibleName(/, now I$/);
    await expect(calendarNewEvent).toHaveAccessibleName(/, now N$/);

    // The filter narrows the list.
    await settings.getByRole('searchbox', { name: 'Filter shortcuts' }).fill('details');
    await expect(settings.getByRole('table')).toHaveCount(1);
    await expect(driveDetails).toBeVisible();
    await settings.getByRole('searchbox', { name: 'Filter shortcuts' }).fill('');

    // Esc cancels recording and keeps the old keys.
    await calendarToday.click();
    await expect(calendarToday).toHaveAccessibleName(/^Recording a shortcut for Today/);
    await expect(calendarToday).toHaveText('Press keys · Esc to cancel');
    await expect(settings.getByTestId('shortcut-keyboard-note')).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(calendarToday).toHaveAccessibleName(/, now T$/);
    await expect(calendarToday).toBeFocused();

    // Tab is never captured: it moves focus on and stops recording.
    await calendarToday.click();
    await page.keyboard.press('Tab');
    await expect(calendarToday).not.toBeFocused();
    await expect(calendarToday).toHaveAccessibleName(/, now T$/);

    // A conflict in the same app is refused, with the reason on the row.
    await calendarToday.click();
    await page.keyboard.press('n');
    await page.keyboard.press('Enter');
    await expect(rowError(page, 'Calendar', 'Today')).toHaveText(/Conflicts with “New event”/);
    await expect(calendarToday).toHaveAccessibleName(/, now T$/);

    // Shortcuts that work everywhere still conflict with an app's shortcuts.
    await shellSidebar.click();
    await page.keyboard.press('n');
    await page.keyboard.press('Enter');
    await expect(rowError(page, 'Layout', 'Toggle sidebar')).toHaveText(/Conflicts with “New event”/);

    await driveDetails.click();
    await page.keyboard.press('/');
    await page.keyboard.press('Enter');
    await expect(rowError(page, 'Drive', 'Toggle Details')).toHaveText(/Conflicts with “Focus filter”/);

    // `g` starts the Go to shortcuts, so it can't be a key of its own.
    await driveDetails.click();
    await page.keyboard.press('g');
    await page.keyboard.press('Enter');
    await expect(rowError(page, 'Drive', 'Toggle Details')).toHaveText(/Conflicts with/);

    // Two apps can share a key. A single key saves on its own after a moment.
    await driveDetails.click();
    await page.keyboard.press('n');
    await expect(driveDetails).toHaveAccessibleName(/, now N$/);
    await expect(rowError(page, 'Drive', 'Toggle Details')).toHaveCount(0);
    await expect(page.getByTestId('toast').filter({ hasText: 'Toggle Details: N' })).toBeVisible();

    // A two-key sequence records both keys.
    const goToNotes = keysButton(page, 'Go to', 'Go to Notes');
    await goToNotes.click();
    await page.keyboard.press('g');
    await page.keyboard.press('o');
    await expect(goToNotes).toHaveAccessibleName(/, now G then O$/);

    // A key with Ctrl saves at once, and each changed row can go back to its default.
    await calendarToday.click();
    await page.keyboard.press('Control+Shift+Y');
    await expect(calendarToday).toHaveAccessibleName(/, now Ctrl Shift Y$/);
    await settings.getByRole('button', { name: 'Reset Today to T' }).click();
    await expect(calendarToday).toHaveAccessibleName(/, now T$/);
    await expect(calendarToday).toBeFocused();
    await expect(settings.getByRole('button', { name: 'Reset Today to T' })).toHaveCount(0);

    await page.reload();
    await expect(driveDetails).toHaveAccessibleName(/, now N$/);
    await expect(goToNotes).toHaveAccessibleName(/, now G then O$/);

    // In Drive, pressing `n` triggers Drive's Toggle Details (not Calendar's New event),
    // existing Drive shortcuts keep working, and Navigation chord `g c` still takes precedence.
    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
    await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).click();
    const reports = page.getByRole('table', { name: 'Reports list' });
    await expect(reports.getByRole('cell', { name: 'Budget [draft].txt', exact: true })).toBeVisible();
    await reports.getByRole('checkbox', { name: 'Select Budget [draft].txt', exact: true }).check();

    const details = page.getByRole('complementary', { name: 'Details', exact: true });
    await expect(details).toHaveCount(0);
    await page.keyboard.press('n');
    await expect(details.getByRole('heading', { name: 'Details' })).toBeVisible();
    await expect(details.getByText('All files › Files › Reports', { exact: true })).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'New event' })).toHaveCount(0);
    await page.keyboard.press('n');
    await expect(details).toHaveCount(0);

    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+.');
    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toBeVisible();

    // The recorded sequence works at once.
    await page.keyboard.press('g');
    await page.keyboard.press('o');
    await expect(page).toHaveURL(/\/notes/);

    await page.keyboard.press('g');
    await page.keyboard.press('c');
    await expect(page).toHaveURL(/\/calendar/);

    // In Calendar, pressing `n` opens New event and existing view shortcuts keep working.
    await expect(page.getByRole('button', { name: 'New event', exact: true })).toBeEnabled();
    await page.keyboard.press('n');
    const newEventDialog = page.getByRole('dialog', { name: 'New event' });
    await expect(newEventDialog).toBeVisible();
    await newEventDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(newEventDialog).toHaveCount(0);

    await page.keyboard.press('a');
    await expect(page).toHaveURL(/view=agenda/);
    await page.keyboard.press('d');
    await expect(page).toHaveURL(/view=day/);

    // In Mail, Calendar and Drive shortcuts (`n`, `a`) do not fire,
    // while Global and Navigation shortcuts keep working.
    await page.keyboard.press('g');
    await page.keyboard.press('e');
    await expect(page).toHaveURL(/\/mail$/);
    await page.keyboard.press('n');
    await page.keyboard.press('a');
    await expect(page).toHaveURL(/\/mail$/);
    await expect(page.getByRole('dialog', { name: 'New event' })).toHaveCount(0);
    await expect(details).toHaveCount(0);

    await page.keyboard.press('?');
    const guide = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    await expect(guide).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(guide).toHaveCount(0);

    await page.keyboard.press('g');
    await page.keyboard.press('d');
    await expect(page).toHaveURL(/\/drive$/);

    // Reset all puts every shortcut back.
    await page.goto('/settings/shortcuts');
    await settings.getByRole('button', { name: 'Reset all' }).click();
    await page.getByTestId('confirm-dialog').getByRole('button', { name: 'Reset all' }).click();
    await expect(driveDetails).toHaveAccessibleName(/, now I$/);
    await expect(goToNotes).toHaveAccessibleName(/, now G then N$/);
    await expect(settings.getByRole('button', { name: 'Reset all' })).toHaveCount(0);
  });
});
