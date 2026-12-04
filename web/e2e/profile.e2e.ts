import { admin, expect, post, test } from './instance';

test.describe('Profile & Appearance', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('the display name edits in place and shows in the account menu at once', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/settings/profile');
    const profile = page.getByTestId('profile-settings');
    const menu = page.getByTestId('profile-menu');
    const name = (await profile.locator('#display-name .profile-value > span').textContent()) ?? '';
    expect(name).not.toBe('');
    await expect(menu).toContainText(name);

    // Username and email belong to the Admin.
    await expect(profile.getByText('Managed by your Admin')).toHaveCount(2);
    await expect(profile.getByRole('textbox')).toHaveCount(0);

    // Esc cancels.
    await profile.getByRole('button', { name: 'Change display name' }).click();
    const field = profile.getByRole('textbox', { name: 'Display name' });
    await expect(field).toBeFocused();
    await field.fill('Not saved');
    await page.keyboard.press('Escape');
    await expect(field).toHaveCount(0);
    await expect(profile).toContainText(name);
    await expect(profile.getByRole('button', { name: 'Change display name' })).toBeFocused();

    // There is no Save or Cancel button: Enter or leaving the field saves.
    await profile.getByRole('button', { name: 'Change display name' }).click();
    await expect(profile.getByRole('button', { name: /^(Save|Cancel)$/ })).toHaveCount(0);
    await expect(profile.getByText('Enter to save · Esc to cancel')).toBeVisible();

    // An empty name is never saved: leaving the field puts the old name back.
    await field.fill('   ');
    await field.blur();
    await expect(field).toHaveCount(0);
    await expect(profile).toContainText(name);

    // Enter saves, and the account menu shows the new name without a reload.
    await profile.getByRole('button', { name: 'Change display name' }).click();
    await field.fill('  Avery Quinn  ');
    await page.keyboard.press('Enter');
    await expect(field).toHaveCount(0);
    await expect(page.getByTestId('toast').filter({ hasText: 'Display name saved' })).toBeVisible();
    await expect(profile).toContainText('Avery Quinn');
    await expect(menu).toContainText('Avery Quinn');
    await expect(profile.getByRole('button', { name: 'Change display name' })).toBeFocused();

    // Leaving the field saves too.
    await profile.getByRole('button', { name: 'Change display name' }).click();
    await field.fill('Avery Q');
    await field.blur();
    await expect(field).toHaveCount(0);
    await expect(profile).toContainText('Avery Q');
    await expect(menu).toContainText('Avery Q');
    await expect.poll(async () => (await (await page.request.get('/api/v1/me')).json()).display_name).toBe('Avery Q');

    await profile.getByRole('button', { name: 'Change display name' }).click();
    await field.fill('Avery Quinn');
    await page.keyboard.press('Enter');
    await expect(profile.locator('#display-name .profile-value > span')).toHaveText('Avery Quinn');

    await page.reload();
    await expect(page.getByTestId('profile-settings')).toContainText('Avery Quinn');
    await expect(menu).toContainText('Avery Quinn');
  });

  test('each appearance choice is one click and applies at once', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/settings/profile');
    const html = page.locator('html');
    const mode = page.getByRole('group', { name: 'Color mode' });
    const palette = page.getByRole('group', { name: 'Palette' });
    const surface = page.getByRole('group', { name: 'Surface' });

    await mode.getByRole('radio', { name: 'Dark' }).click();
    await expect(html).toHaveAttribute('data-mode', 'dark');
    await expect(mode.getByRole('radio', { name: 'Dark' })).toBeChecked();

    await palette.getByRole('radio', { name: 'Evergreen' }).click();
    await expect(html).toHaveAttribute('data-theme', 'evergreen');

    await surface.getByRole('radio', { name: /^Flat Architectural/ }).click();
    await expect(html).toHaveAttribute('data-surface', 'flat');

    // The keyboard moves between choices like any radio group.
    await mode.getByRole('radio', { name: 'Dark' }).focus();
    await page.keyboard.press('ArrowLeft');
    await expect(html).toHaveAttribute('data-mode', 'light');

    // Wait until the server has every choice before reloading.
    await expect.poll(async () => {
      const saved = await (await page.request.get('/api/v1/me/preferences')).json();
      return [saved.theme, saved.surface, saved.mode];
    }).toEqual(['evergreen', 'flat', 'light']);
    await page.reload();
    await expect(html).toHaveAttribute('data-theme', 'evergreen');
    await expect(html).toHaveAttribute('data-surface', 'flat');
    await expect(html).toHaveAttribute('data-mode', 'light');
    await expect(page.getByRole('group', { name: 'Palette' }).getByRole('radio', { name: 'Evergreen' })).toBeChecked();
  });
});
