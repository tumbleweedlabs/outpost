import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { admin, expect, post, test } from './instance';

async function seedCrossPillarBeacon(
  context: Parameters<typeof post>[0],
  origin: string,
  dataDir: string,
) {
  const root = join(dataDir, 'storage', 'users', 'drive-smoke');
  await writeFile(join(root, 'Notes', 'Beacon Guide.md'), '# Beacon Guide\nNotes entry for unified search.\n');
  await writeFile(join(root, 'Files', 'Reports', 'Beacon Spec.txt'), 'Beacon file specification in Drive.');
  await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
  await post(context, origin, '/drive/rescan');

  const books = await context.request.get(origin + '/api/v1/address-books');
  const bookItems = (await books.json()).items as { id: string }[];
  const bookID = bookItems[0]?.id ?? (await post<{ id: string }>(context, origin, '/address-books', { name: 'Personal' })).id;
  await post(context, origin, `/address-books/${bookID}/contacts`, {
    first_name: 'Beacon',
    last_name: 'Coordinator',
    details: [{ kind: 'EMAIL', line: -1, label: 'Work', value: 'beacon@example.test' }],
  });

  const calendars = await context.request.get(origin + '/api/v1/calendars');
  const calItems = (await calendars.json()).items as { id: string }[];
  const calID = calItems[0]?.id ?? (await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' })).id;
  await post(context, origin, '/calendar/events', {
    calendar_id: calID,
    summary: 'Beacon Sync',
    start: '2026-12-10T10:00:00',
    end: '2026-12-10T11:00:00',
    timezone: 'UTC',
  });
}

test.describe('Unified Workspace Header search on desktop', () => {
  test.use({ driveSeed: admin, viewport: { width: 1440, height: 900 } });

  test('pins active pillar first, deduplicates Notes/Drive, runs > commands, persists recents, and supports Back', async ({ page, context, origin, dataDir }) => {
    await seedCrossPillarBeacon(context, origin, dataDir);
    await page.goto('/drive');
    await expect(page.getByRole('heading', { level: 1, name: 'Drive', exact: true })).toBeVisible();

    const header = page.getByTestId('workspace-header');
    const searchInput = page.getByTestId('header-search-input');
    const dropdown = page.getByTestId('header-search-dropdown');

    // Persistent combobox in Workspace Header; no modal palette or old rail button.
    await expect(header.getByRole('combobox', { name: 'Search' })).toBeVisible();
    await expect(page.getByTestId('command-trigger')).toHaveCount(0);
    await expect(page.getByTestId('command-palette')).toHaveCount(0);

    // Cmd/Ctrl+K focuses the combobox and opens the empty dropdown with quick links and zero shortcut hints.
    await page.keyboard.press('ControlOrMeta+k');
    await expect(searchInput).toBeFocused();
    await expect(dropdown).toBeVisible();
    await expect(dropdown.getByRole('group', { name: 'Quick links', exact: true })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: 'Commands', exact: true })).toBeVisible();
    await expect(dropdown.locator('kbd')).toHaveCount(0);
    await expect(page.getByTestId('header-search').locator('kbd')).toHaveCount(0);
    // Current Drive view stays visible and undisturbed behind the floating dropdown while searching.
    await expect(page.locator('#workspace-main h1')).toHaveText('Drive');
    await expect(page.locator('#workspace-main h1')).toBeVisible();

    // Typing on /drive pins Drive hits first, other pillars below, and deduplicates Notes from Drive.
    await searchInput.fill('beacon');
    await expect(dropdown.getByRole('group', { name: 'Drive', exact: true }).getByRole('option', { name: /Beacon Spec\.txt/ })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: 'Notes', exact: true }).getByRole('option', { name: /Beacon Guide/ })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: 'Contacts', exact: true }).getByRole('option', { name: /Beacon Coordinator/ })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: 'Calendar', exact: true }).getByRole('option', { name: /Beacon Sync/ })).toBeVisible();
    await expect(dropdown.getByRole('option', { name: /Beacon Guide/ })).toHaveCount(1);

    const driveFirstOrder = await dropdown.locator('.header-search-group-label').allTextContents();
    expect(driveFirstOrder[0]).toBe('Drive');
    expect(driveFirstOrder).toEqual(expect.arrayContaining(['Drive', 'Notes', 'Contacts', 'Calendar']));

    // `>` command mode lists matching commands only.
    await searchInput.fill('>sidebar');
    await expect(dropdown.getByRole('group', { name: 'Commands', exact: true }).getByRole('option', { name: 'Hide sidebar' })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: /^(Drive|Notes|Contacts|Calendar|Email)$/ })).toHaveCount(0);

    // Clicking a result from another Pillar navigates there and browser Back returns to Drive.
    await searchInput.fill('beacon');
    await dropdown.getByRole('group', { name: 'Contacts', exact: true }).getByRole('option', { name: /Beacon Coordinator/ }).click();
    await expect(page).toHaveURL(/\/contacts\?contact=/);
    await expect(page.getByRole('heading', { name: 'Beacon Coordinator' })).toBeVisible();
    await expect(dropdown).toHaveCount(0);

    await page.goBack();
    await expect(page).toHaveURL(origin + '/drive');
    await expect(page.getByRole('heading', { level: 1, name: 'Drive', exact: true })).toBeVisible();

    // Switching active Pillar to Notes pins Notes first above Drive.
    await page.goto('/notes');
    await expect(page.getByRole('heading', { level: 1, name: 'Notes', exact: true })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('beacon');
    await expect(dropdown.getByRole('group', { name: 'Notes', exact: true }).getByRole('option', { name: /Beacon Guide/ })).toBeVisible();
    await expect(dropdown.getByRole('group', { name: 'Drive', exact: true }).getByRole('option', { name: /Beacon Spec\.txt/ })).toBeVisible();
    const notesFirstOrder = await dropdown.locator('.header-search-group-label').allTextContents();
    expect(notesFirstOrder[0]).toBe('Notes');

    // Persisted recent searches survive reload, show on empty focus, and re-run on click.
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Notes', exact: true })).toBeVisible();
    await searchInput.click();
    const recentGroup = dropdown.getByRole('group', { name: 'Recent', exact: true });
    await expect(recentGroup.getByRole('option', { name: 'beacon', exact: true })).toBeVisible();
    await recentGroup.getByRole('option', { name: 'beacon', exact: true }).click();
    await expect(searchInput).toHaveValue('beacon');
    await expect(searchInput).toBeFocused();
    await expect(dropdown.getByRole('group', { name: 'Notes', exact: true }).getByRole('option', { name: /Beacon Guide/ })).toBeVisible();

    // Clearing recent searches removes the Recent group.
    await searchInput.press('Escape');
    await expect(recentGroup).toBeVisible();
    await dropdown.getByTestId('header-search-clear-recent').click();
    await expect(recentGroup).toHaveCount(0);
  });

  test('uses two-step Escape in header search without affecting form fields or note editors', async ({ page, context, origin, dataDir }) => {
    await seedCrossPillarBeacon(context, origin, dataDir);
    await page.goto('/settings/profile');
    await expect(page.getByTestId('profile-settings')).toBeVisible();

    const searchInput = page.getByTestId('header-search-input');
    const dropdown = page.getByTestId('header-search-dropdown');

    // First Escape clears the query while staying focused and open; second Escape closes and unfocuses.
    await page.keyboard.press('ControlOrMeta+k');
    await searchInput.fill('beacon');
    await expect(dropdown.getByRole('option', { name: /Beacon Guide/ })).toBeVisible();

    await searchInput.press('Escape');
    await expect(searchInput).toHaveValue('');
    await expect(searchInput).toBeFocused();
    await expect(dropdown).toBeVisible();

    await searchInput.press('Escape');
    await expect(dropdown).toHaveCount(0);
    await expect(searchInput).not.toBeFocused();

    // Non-search form inputs are never cleared by Escape.
    await page.goto('/contacts');
    await page.getByRole('button', { name: 'New contact', exact: true }).first().click();
    const firstName = page.getByLabel('First name', { exact: true });
    await firstName.fill('Ada Unsaved Name');
    await firstName.press('Escape');
    await firstName.press('Escape');
    await expect(firstName).toHaveValue('Ada Unsaved Name');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('alertdialog', { name: 'Discard your changes?' }).getByRole('button', { name: 'Discard changes' }).click();

    // Note editors are never cleared by Escape.
    await page.goto('/notes');
    await page.getByRole('link', { name: /Beacon Guide/ }).click();
    const editor = page.locator('.cm-content');
    await expect(editor).toContainText('Notes entry for unified search.');
    await editor.click();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(editor).toContainText('Notes entry for unified search.');
  });

  test('supports / pre-scoping, one-click scope chips, Backspace removal, default Enter See all, and live refinement', async ({ page, context, origin, dataDir }) => {
    await seedCrossPillarBeacon(context, origin, dataDir);
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    await writeFile(join(root, 'Files', 'Reports', 'Beacon Alpha.txt'), 'Alpha beacon details.');
    await writeFile(join(root, 'Files', 'Reports', 'Beacon Beta.txt'), 'Beta beacon details.');
    await post(context, origin, '/drive/rescan');

    await page.goto('/drive');
    await expect(page.getByRole('heading', { level: 1, name: 'Drive', exact: true })).toBeVisible();

    const searchInput = page.getByTestId('header-search-input');
    const dropdown = page.getByTestId('header-search-dropdown');
    const scopeChip = page.getByTestId('header-search-scope');

    // No duplicate per-Pillar search inputs anywhere in the main surface.
    await expect(page.locator('#workspace-main input[type="search"]')).toHaveCount(0);

    // `/` focuses Workspace Header search pre-scoped to the active Pillar (`In: Drive`).
    await page.keyboard.press('/');
    await expect(searchInput).toBeFocused();
    await expect(scopeChip).toContainText('In: Drive');
    await expect(dropdown).toBeVisible();
    await expect(dropdown.getByTestId('header-search-scope-drive')).toHaveAttribute('aria-pressed', 'true');

    // Backspace on an empty query removes the active scope chip and shows unscoped suggestions.
    await searchInput.press('Backspace');
    await expect(scopeChip).toHaveCount(0);
    await expect(dropdown.getByTestId('header-search-scope-drive')).toHaveAttribute('aria-pressed', 'false');
    await expect(dropdown.getByRole('group', { name: 'Quick links', exact: true })).toBeVisible();

    // One-click Pillar scope chip re-scopes to Notes without blurring the input.
    await dropdown.getByTestId('header-search-scope-notes').click();
    await expect(scopeChip).toContainText('In: Notes');
    await expect(searchInput).toBeFocused();
    await expect(dropdown.getByTestId('header-search-scope-notes')).toHaveAttribute('aria-pressed', 'true');

    // Switching back to Drive via one-click chip and typing shows "See all in Drive" highlighted by default.
    await dropdown.getByTestId('header-search-scope-drive').click();
    await expect(scopeChip).toContainText('In: Drive');
    await searchInput.fill('beacon');
    const seeAllDrive = dropdown.getByTestId('header-search-see-all-drive');
    await expect(seeAllDrive).toBeVisible();
    await expect(seeAllDrive).toHaveText('See all in Drive');
    await expect(seeAllDrive).toHaveAttribute('data-highlighted', '');

    // Pressing Enter opens full paginated Drive results while keeping query + scope chip in the header bar.
    await searchInput.press('Enter');
    await expect(dropdown).toHaveCount(0);
    await expect(page).toHaveURL((url) => url.pathname === '/drive' && url.searchParams.get('q') === 'beacon');
    await expect(searchInput).toHaveValue('beacon');
    await expect(scopeChip).toContainText('In: Drive');
    const results = page.getByRole('table', { name: 'Drive search results' });
    await expect(results.getByRole('rowheader', { name: 'Beacon Alpha.txt' })).toBeVisible();
    await expect(results.getByRole('rowheader', { name: 'Beacon Beta.txt' })).toBeVisible();

    // Subsequent edits in the header bar refine full results live without reopening the dropdown.
    await searchInput.fill('Beacon Alpha');
    await expect(dropdown).toHaveCount(0);
    await expect(page).toHaveURL((url) => url.pathname === '/drive' && url.searchParams.get('q') === 'Beacon Alpha');
    await expect(results.getByRole('rowheader', { name: 'Beacon Alpha.txt' })).toBeVisible();
    await expect(results.getByRole('rowheader', { name: 'Beacon Beta.txt' })).toHaveCount(0);

    // Two-step Escape exits full results on first press (staying focused) and clears scope + blurs on second press.
    await searchInput.press('Escape');
    await expect(searchInput).toHaveValue('');
    await expect(searchInput).toBeFocused();
    await expect(results).toHaveCount(0);
    await expect(page.getByRole('table', { name: 'All files list' })).toBeVisible();
    await searchInput.press('Escape');
    await expect(scopeChip).toHaveCount(0);
    await expect(searchInput).not.toBeFocused();

    // `/` pre-scopes cleanly across Notes, Calendar, Contacts, and Email too, with no local search inputs.
    for (const [path, label] of [
      ['/notes', 'In: Notes'],
      ['/calendar', 'In: Calendar'],
      ['/contacts', 'In: Contacts'],
      ['/mail', 'In: Email'],
    ] as const) {
      await page.goto(path);
      await expect(page.locator('#workspace-main h1')).toBeVisible();
      await expect(page.locator('#workspace-main input[type="search"]')).toHaveCount(0);
      await page.keyboard.press('/');
      await expect(searchInput).toBeFocused();
      await expect(scopeChip).toContainText(label);
      await searchInput.press('Escape');
    }
  });
});

test.describe('Unified Workspace Header search on phone', () => {
  test.use({ driveSeed: admin, viewport: { width: 390, height: 844 }, hasTouch: true });

  test('collapses to a Search icon button that opens a full-width search bar with zero overflow', async ({ page, context, origin, dataDir }) => {
    await seedCrossPillarBeacon(context, origin, dataDir);
    await page.goto('/drive');
    await expect(page.getByRole('heading', { name: 'All files', exact: true })).toBeVisible();

    const trigger = page.getByTestId('header-search-trigger');
    const searchInput = page.getByTestId('header-search-input');
    const dropdown = page.getByTestId('header-search-dropdown');

    await expect(trigger).toBeVisible();
    await expect(searchInput).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);

    // Tapping Search opens the full-width search bar cleanly with zero horizontal overflow.
    await trigger.tap();
    await expect(searchInput).toBeVisible();
    await expect(searchInput).toBeFocused();
    await expect(dropdown).toBeVisible();
    const barBox = (await page.getByTestId('header-search').boundingBox())!;
    expect(barBox.x).toBe(0);
    expect(barBox.width).toBe(390);
    const popupBox = (await dropdown.boundingBox())!;
    expect(popupBox.x).toBeGreaterThanOrEqual(0);
    expect(popupBox.x + popupBox.width).toBeLessThanOrEqual(390);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);

    // Two-step Escape clears first, then closes the full-width bar.
    await searchInput.fill('beacon');
    await expect(dropdown.getByRole('option', { name: /Beacon Guide/ })).toBeVisible();
    await searchInput.press('Escape');
    await expect(searchInput).toHaveValue('');
    await expect(searchInput).toBeFocused();
    await searchInput.press('Escape');
    await expect(dropdown).toHaveCount(0);
    await expect(searchInput).toBeHidden();
    await expect(trigger).toBeVisible();

    // Selecting a cross-Pillar result navigates and Back returns to Drive.
    await trigger.tap();
    await searchInput.fill('beacon');
    await dropdown.getByRole('group', { name: 'Notes', exact: true }).getByRole('option', { name: /Beacon Guide/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Beacon Guide.md');
    await page.goBack();
    await expect(page).toHaveURL(origin + '/drive');

    // Close button dismisses the full-width search bar.
    await trigger.tap();
    await expect(searchInput).toBeVisible();
    await page.getByTestId('header-search-close').tap();
    await expect(searchInput).toBeHidden();
    await expect(trigger).toBeVisible();
  });
});
