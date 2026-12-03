import { admin, expect, post, test } from './instance';

test.describe('per-pillar keyboard shortcuts', () => {
  test.use({ driveSeed: admin });

  test('applies per-pillar conflict rules in Settings and fires pillar shortcuts only while that pillar is open', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/calendars', { name: 'Personal' });

    await page.goto('/settings/shortcuts');
    const settings = page.getByTestId('shortcut-settings');
    await expect(settings).toBeVisible();

    const shellGroup = settings.getByRole('group', { name: 'Shell', exact: true });
    const driveGroup = settings.getByRole('group', { name: 'Drive', exact: true });
    const calendarGroup = settings.getByRole('group', { name: 'Calendar', exact: true });
    const saveButton = settings.getByRole('button', { name: 'Save shortcuts', exact: true });

    const driveDetails = driveGroup.getByLabel('Toggle Details', { exact: true });
    const calendarNewEvent = calendarGroup.getByLabel('New event', { exact: true });
    const calendarToday = calendarGroup.getByLabel('Today', { exact: true });
    const shellSidebar = shellGroup.getByLabel('Toggle sidebar', { exact: true });

    await expect(driveDetails).toHaveValue('i');
    await expect(calendarNewEvent).toHaveValue('c');

    // Same-pillar conflict is rejected.
    await calendarToday.fill('c');
    await expect(calendarToday).toHaveAttribute('aria-invalid', 'true');
    await expect(calendarToday).toHaveAccessibleDescription(/Conflicts with “New event”/);
    await expect(saveButton).toBeDisabled();
    await settings.getByRole('button', { name: 'Discard edits', exact: true }).click();
    await expect(calendarToday).toHaveValue('t');

    // Shell shortcuts still conflict with pillar shortcuts.
    await shellSidebar.fill('c');
    await expect(shellSidebar).toHaveAttribute('aria-invalid', 'true');
    await expect(shellSidebar).toHaveAccessibleDescription(/Conflicts with “New event”/);
    await expect(saveButton).toBeDisabled();
    await settings.getByRole('button', { name: 'Discard edits', exact: true }).click();
    await expect(shellSidebar).toHaveValue('[');

    // Pillar shortcuts still conflict with Shell and Navigation shortcuts and chord prefixes.
    await driveDetails.fill('/');
    await expect(driveDetails).toHaveAttribute('aria-invalid', 'true');
    await expect(driveDetails).toHaveAccessibleDescription(/Conflicts with “Focus filter”/);
    await expect(saveButton).toBeDisabled();

    await driveDetails.fill('g');
    await expect(driveDetails).toHaveAttribute('aria-invalid', 'true');
    await expect(driveDetails).toHaveAccessibleDescription(/Conflicts with/);
    await expect(saveButton).toBeDisabled();

    // Two different pillars can share the same single-key shortcut (`c`).
    await driveDetails.fill('c');
    await expect(driveDetails).toHaveAttribute('aria-invalid', 'false');
    await expect(calendarNewEvent).toHaveAttribute('aria-invalid', 'false');
    await expect(saveButton).toBeEnabled();
    await saveButton.click();
    await expect(settings.getByRole('status')).toHaveText('Shortcuts saved.');

    await page.reload();
    await expect(driveDetails).toHaveValue('c');
    await expect(calendarNewEvent).toHaveValue('c');

    // In Drive, pressing `c` triggers Drive's Toggle Details (not Calendar's New event),
    // existing Drive shortcuts keep working, and Navigation chord `g c` still takes precedence.
    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).dblclick();
    await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).dblclick();
    const reports = page.getByRole('table', { name: 'Reports list' });
    await expect(reports.getByRole('cell', { name: 'Budget [draft].txt', exact: true })).toBeVisible();
    await reports.getByRole('checkbox', { name: 'Select Budget [draft].txt', exact: true }).check();

    const details = page.getByRole('complementary', { name: 'Details', exact: true });
    await expect(details).toHaveCount(0);
    await page.keyboard.press('c');
    await expect(details.getByRole('heading', { name: 'Details' })).toBeVisible();
    await expect(details.getByText('/Files/Reports/Budget [draft].txt', { exact: true })).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'New event' })).toHaveCount(0);
    await page.keyboard.press('c');
    await expect(details).toHaveCount(0);

    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+.');
    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toBeVisible();

    await page.keyboard.press('g');
    await page.keyboard.press('c');
    await expect(page).toHaveURL(/\/calendar/);

    // In Calendar, pressing `c` opens New event and existing view shortcuts keep working.
    await expect(page.getByRole('button', { name: 'New event', exact: true })).toBeEnabled();
    await page.keyboard.press('c');
    const newEventDialog = page.getByRole('dialog', { name: 'New event' });
    await expect(newEventDialog).toBeVisible();
    await newEventDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(newEventDialog).toHaveCount(0);

    await page.keyboard.press('a');
    await expect(page).toHaveURL(/view=agenda/);
    await page.keyboard.press('d');
    await expect(page).toHaveURL(/view=day/);

    // In Email (`/mail`), Calendar and Drive shortcuts (`c`, `a`) do not fire,
    // while Global and Navigation shortcuts keep working.
    await page.keyboard.press('g');
    await page.keyboard.press('e');
    await expect(page).toHaveURL(/\/mail$/);
    await page.keyboard.press('c');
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
  });
});
