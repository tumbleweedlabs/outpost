import type { Page } from '@playwright/test';
import { admin, expect, post, test } from './instance';

const sections = (page: Page) => page.getByRole('navigation', { name: 'User Settings sections' });

test.describe('Settings at desktop size', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('groups sections in a list, gives each a URL and keeps old URLs working', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/settings');
    const nav = sections(page);
    for (const group of ['Account', 'Apps', 'General']) {
      await expect(nav.getByRole('heading', { name: group, exact: true })).toBeVisible();
    }
    await expect(nav.getByRole('link')).toHaveText([
      'Profile & Appearance', 'Security', 'Mail', 'Calendar', 'Calendar & Contacts', 'Notes', 'Notifications', 'Storage', 'Keyboard shortcuts',
    ]);
    // The list route shows Profile beside the list on desktop.
    await expect(page.getByTestId('profile-settings')).toBeVisible();

    await nav.getByRole('link', { name: 'Calendar & Contacts' }).click();
    await expect(page).toHaveURL(origin + '/settings/calendar-contacts');
    await expect(page.getByRole('heading', { level: 1, name: 'Calendar & contacts accounts' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Calendar & Contacts' })).toHaveAttribute('aria-current', 'page');
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Calendar & contacts accounts' })).toBeVisible();

    await nav.getByRole('link', { name: 'Notes' }).click();
    await expect(page).toHaveURL(origin + '/settings/notes');
    await page.goBack();
    await expect(page).toHaveURL(origin + '/settings/calendar-contacts');

    // Old addresses still open the right page.
    await page.goto('/settings/sync-dav?provider=google');
    await expect(page).toHaveURL((url) => url.pathname === '/settings/calendar-contacts' && url.searchParams.get('provider') === 'google');
    await page.goto('/settings/security/activity');
    await expect(page.getByTestId('security-activity')).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Security' })).toHaveAttribute('aria-current', 'page');
    for (const [path, heading] of [
      ['/settings/storage', 'Storage'], ['/settings/mail', 'Mail'], ['/settings/calendar', 'Calendar'], ['/settings/notes', 'Notes'],
      ['/settings/notifications', 'Notifications'], ['/settings/security', 'Security'], ['/settings/shortcuts', 'Keyboard shortcuts'],
    ] as const) {
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1, name: heading, exact: true })).toBeVisible();
    }
  });

  test('Ctrl+K finds a setting and lands on its control', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/settings/profile');
    await expect(page.getByTestId('profile-settings')).toBeVisible();
    await page.keyboard.press('Control+k');
    const dropdown = page.getByTestId('header-search-dropdown');
    const searchInput = page.getByTestId('header-search-input');
    // Settings stay out of the empty search dropdown.
    await expect(dropdown.getByRole('option', { name: /Undo send/ })).toHaveCount(0);
    await searchInput.fill('undo send');
    await dropdown.getByRole('option', { name: /Undo send/ }).click();
    await expect(page).toHaveURL(origin + '/settings/mail#undo-send');
    await expect(page.getByTestId('mail-undo-send-seconds')).toBeFocused();
    await expect(page.getByTestId('mail-undo-send-seconds')).toBeInViewport();

    await page.keyboard.press('Control+k');
    await searchInput.fill('caldav');
    await dropdown.getByRole('option', { name: /Use on other devices/ }).click();
    await expect(page).toHaveURL(origin + '/settings/calendar-contacts#dav-address');

    await page.keyboard.press('Control+k');
    await searchInput.fill('week starts');
    await dropdown.getByRole('option', { name: /Week starts on/ }).click();
    await expect(page).toHaveURL(origin + '/settings/calendar#calendar-week-start');
    const weekStart = page.getByRole('combobox', { name: 'Week starts on', exact: true });
    await expect(weekStart).toBeFocused();
    await expect(weekStart).toBeInViewport();

    await page.keyboard.press('Control+k');
    await searchInput.fill('settings: calendar');
    await dropdown.getByRole('option', { name: 'Settings: Calendar', exact: true }).click();
    await expect(page).toHaveURL(origin + '/settings/calendar');
    await expect(page.getByRole('heading', { level: 1, name: 'Calendar', exact: true })).toBeVisible();
  });

  test('the section list stays in view on a tall section', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/settings/shortcuts');
    const nav = sections(page);
    await expect(nav.getByRole('link', { name: 'Keyboard shortcuts' })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('heading', { level: 1, name: 'Keyboard shortcuts', exact: true })).toBeVisible();
    // The page is taller than the window, so scrolling to its end moves the content.
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight)).toBeGreaterThan(900);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await expect(nav.getByRole('link', { name: 'Profile & Appearance' })).toBeInViewport();
    await expect(nav.getByRole('link', { name: 'Keyboard shortcuts' })).toBeInViewport();
  });
});

test.describe('Settings at phone size', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('the section list comes first and each section is one tap away', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/settings');
    const nav = sections(page);
    const profileLink = nav.getByRole('link', { name: 'Profile & Appearance' });
    await expect(profileLink).toBeInViewport();
    await expect(page.getByTestId('profile-settings')).toBeHidden();
    await expect(page.getByTestId('section-back')).toHaveCount(0);

    await profileLink.tap();
    await expect(page).toHaveURL(origin + '/settings/profile');
    await expect(page.getByTestId('profile-settings')).toBeInViewport();
    await expect(nav).toBeHidden();

    await page.getByTestId('section-back').tap();
    await expect(page).toHaveURL(origin + '/settings');
    await nav.getByRole('link', { name: 'Keyboard shortcuts' }).tap();
    await expect(page.getByRole('heading', { level: 1, name: 'Keyboard shortcuts' })).toBeVisible();
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(width).toBeLessThanOrEqual(390);
  });
});
