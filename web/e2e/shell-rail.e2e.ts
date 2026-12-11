import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { admin, connectLocalBridgeMailAccount, expect, post, setPreferences, test } from './instance';

// The navigation rail: icons only on every page unless pinned open.

test('Mail gets the width: the rail shows icons with tooltips and a badge, and pinning it open is remembered', async ({ page, context, origin, fakeMail }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: ['alice@example.test'],
    subject: 'Friday cabin plan',
    body: 'We meet at 4:00 PM by the east trailhead.',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await page.goto('/mail');
  const rail = page.getByTestId('navigation-rail');
  const reading = page.getByTestId('mail-reading-pane');

  // Fresh installs default to a calm dot tucked inside the collapsed Mail entry.
  const mailDot = rail.getByTestId('mail-rail-dot');
  await expect(mailDot).toBeVisible();
  await expect(rail.getByTestId('mail-rail-count')).toHaveCount(0);
  const navMailBox = (await page.getByTestId('nav-mail').boundingBox())!;
  const mailDotBox = (await mailDot.boundingBox())!;
  expect(mailDotBox.y).toBeGreaterThanOrEqual(navMailBox.y);
  expect(mailDotBox.x + mailDotBox.width).toBeLessThanOrEqual(navMailBox.x + navMailBox.width);

  // In Count mode, the unread count is a readable pill that sits clear of the envelope.
  await setPreferences(context, origin, { badge_mode: 'count' });
  await page.reload();
  const count = rail.getByTestId('mail-rail-count');
  await expect(count).toHaveText('1');
  const countBox = (await count.boundingBox())!;
  const iconBox = (await page.getByTestId('nav-mail').locator('svg').first().boundingBox())!;
  expect(countBox.height).toBeGreaterThanOrEqual(15);
  expect(countBox.x).toBeGreaterThanOrEqual(iconBox.x + iconBox.width);
  expect(countBox.x + countBox.width).toBeLessThanOrEqual((await rail.boundingBox())!.width);

  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Friday cabin plan/ }).click();
  await expect(reading.getByRole('heading', { name: 'Friday cabin plan', exact: true })).toBeVisible();

  await expect(rail).toHaveAttribute('data-expanded', 'false');
  // Default Inset & Cards surface frames multi-pane Mail with an 8px inset margin + 1px border (791px at 1440px).
  expect((await reading.boundingBox())!.width).toBeGreaterThanOrEqual(790);

  // Pillars appear in Mail, Calendar, Contacts, Tasks, Drive, Notes order; Notes uses the notebook-and-pen icon; no ? button on the rail.
  expect(
    await rail.locator('.rail-pillars > a[data-testid]').evaluateAll((links) => links.map((link) => link.getAttribute('data-testid'))),
  ).toEqual(['nav-mail', 'nav-calendar', 'nav-contacts', 'nav-tasks', 'nav-drive', 'nav-notes']);
  await expect(page.getByTestId('nav-notes').locator('svg')).toHaveClass(/lucide-notebook-pen\b/);
  await expect(page.getByTestId('rail-shortcuts')).toHaveCount(0);

  // Pinning the rail open is a pin, not the app sidebar's panel icon beside it.
  await expect(page.getByTestId('rail-toggle').locator('svg')).toHaveClass(/lucide-pin\b/);
  await expect(page.getByRole('button', { name: /^(Hide|Show) sidebar$/ }).locator('svg')).not.toHaveClass(/lucide-pin\b/);

  // Every destination is one click away, named by its tooltip.
  await page.getByTestId('nav-drive').hover();
  const tooltip = page.locator('.ui-tooltip');
  await expect(tooltip).toContainText('Drive');
  await expect(tooltip.locator('kbd')).not.toHaveCount(0);
  await page.getByTestId('nav-drive').click();
  await expect(page).toHaveURL(/\/drive/);
  await expect(rail).toHaveAttribute('data-expanded', 'false');

  // Calendar and Contacts are icons only too: the rail is the same on every page.
  await page.getByTestId('nav-calendar').click();
  await expect(page).toHaveURL(/\/calendar/);
  await expect(rail).toHaveAttribute('data-expanded', 'false');
  await expect(rail.getByText('Contacts', { exact: true })).toBeHidden();

  // Pinning in Mail sticks across a reload.
  await page.getByTestId('nav-mail').click();
  await expect(rail).toHaveAttribute('data-expanded', 'false');
  await page.getByRole('button', { name: 'Pin navigation rail open' }).click();
  await expect(rail).toHaveAttribute('data-expanded', 'true');
  await expect(rail.getByText('Notes', { exact: true })).toBeVisible();
  await page.reload();
  await expect(rail).toHaveAttribute('data-expanded', 'true');
  await page.getByTestId('nav-notes').click();
  await expect(rail).toHaveAttribute('data-expanded', 'true');
  await page.keyboard.press('\\');
  await expect(rail).toHaveAttribute('data-expanded', 'false');
  await page.getByTestId('nav-calendar').click();
  await expect(page).toHaveURL(/\/calendar/);
  await expect(rail).toHaveAttribute('data-expanded', 'false');

  // The Notes rail icon matches the notebook-and-pen icon User Settings uses for Notes.
  await page.goto('/settings/notes');
  await expect(page.getByRole('link', { name: 'Notes', exact: true }).locator('svg').first()).toHaveClass(/lucide-notebook-pen\b/);
  await expect(page.getByTestId('nav-notes').locator('svg')).toHaveClass(/lucide-notebook-pen\b/);
});

test.describe('Notes', () => {
  test.use({ driveSeed: admin });

  test('the Notes editor gets at least 700px at desktop size', async ({ page, context, origin, dataDir }) => {
    const folder = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'Projects');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'Plan.md'), '# Plan\n\nA short note.\n');
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');
    await page.goto('/notes');
    const tree = page.getByRole('navigation', { name: 'Note Folders' });
    await tree.getByRole('button', { name: 'Projects', exact: true }).click();
    await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Plan/ }).click();
    const editor = page.getByTestId('markdown-editor');
    await expect(editor).toContainText('A short note.');
    await expect(page.getByTestId('navigation-rail')).toHaveAttribute('data-expanded', 'false');
    const surface = page.locator('.notes-editor-surface');
    expect((await surface.boundingBox())!.width).toBeGreaterThanOrEqual(700);
    await expect(page.locator('.notes-format-slot')).toHaveCSS('scrollbar-width', 'none');
  });
});

test('on phone, with nothing running, the page runs down to the tab bar', async ({ page, context, origin, fakeMail }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: ['alice@example.test'],
    subject: 'Friday cabin plan',
    body: 'We meet at 4:00 PM by the east trailhead.',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  const tabBar = page.getByRole('navigation', { name: 'Workspace navigation' });
  const surface = page.locator('#workspace-main .work-surface').last();
  for (const [path, ready] of [
    ['/mail', page.getByTestId('mail-list-pane')],
    ['/calendar', page.getByRole('button', { name: 'Today', exact: true })],
  ] as const) {
    await page.goto(path);
    await expect(ready).toBeVisible();
    await expect(page.getByRole('complementary', { name: 'Activity and uploads' })).toHaveCount(0);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const bar = (await tabBar.boundingBox())!;
    const main = (await page.locator('#workspace-main').boundingBox())!;
    expect(Math.abs(main.y + main.height - bar.y), path).toBeLessThanOrEqual(1);
    // Only the surface's own 12px margin is left between it and the tab bar.
    const box = (await surface.boundingBox())!;
    expect(bar.y - (box.y + box.height), path).toBeLessThanOrEqual(13);
  }
});

test('hides scrollbars on navigation chrome and reveals thin themed scrollbars on scrollable panes in light and dark modes', async ({ page, context, origin, fakeMail }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: ['alice@example.test'],
    subject: 'Scrollbar check message',
    body: 'Checking calm thin scrollbars.',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const rail = page.getByTestId('navigation-rail');
  const header = page.getByTestId('workspace-header');
  const listScroll = page.locator('.mail-message-list-scroll');
  const sidebarBody = page.locator('.pillar-sidebar-body');
  await expect(listScroll).toBeVisible();
  await expect(sidebarBody).toBeVisible();

  // Navigation chrome hides scrollbars completely on desktop.
  await expect(rail).toHaveCSS('scrollbar-width', 'none');
  await expect(rail.locator('.rail-pillars')).toHaveCSS('scrollbar-width', 'none');
  await expect(rail.locator('.rail-foot')).toHaveCSS('scrollbar-width', 'none');
  await expect(header).toHaveCSS('scrollbar-width', 'none');
  await expect(page.locator('.pillar-bar').first()).toHaveCSS('scrollbar-width', 'none');
  await expect(sidebarBody).toHaveCSS('scrollbar-width', 'none');

  const revealedColors: Record<'light' | 'dark', string> = { light: '', dark: '' };

  for (const mode of ['light', 'dark'] as const) {
    await setPreferences(context, origin, { mode });
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-mode', mode);
    await expect(listScroll).toBeVisible();

    // Scrollable content panes use pure CSS thin transparent tracks.
    await expect(listScroll, mode).toHaveCSS('scrollbar-width', 'thin');

    // At rest (no hover or focus inside), both thumb and track are transparent.
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await page.mouse.move(10, 10);
    await expect(listScroll, `${mode} rest`).toHaveCSS('scrollbar-color', 'rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)');

    // Hovering a pane reveals a subtle thumb on a transparent track without revealing sibling panes.
    await listScroll.hover({ position: { x: 40, y: 40 } });
    const hoveredColor = await listScroll.evaluate((element) => getComputedStyle(element).scrollbarColor);
    expect(hoveredColor, `${mode} hovered track transparent`).toMatch(/ rgba\(0, 0, 0, 0\)$/);
    expect(hoveredColor, `${mode} hovered thumb visible`).not.toBe('rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)');
    await expect(sidebarBody, `${mode} sibling stays calm`).toHaveCSS('scrollbar-color', 'rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)');
    revealedColors[mode] = hoveredColor;

    // Focusing an element inside a pane also reveals its scrollbar thumb while the pointer is away.
    await page.mouse.move(10, 10);
    await listScroll.getByRole('button', { name: /Scrollbar check message/ }).focus();
    const focusedColor = await listScroll.evaluate((element) => getComputedStyle(element).scrollbarColor);
    expect(focusedColor, `${mode} focused thumb visible`).toBe(hoveredColor);
  }

  // Light and dark themes resolve distinct thumb colors from theme tokens.
  expect(revealedColors.dark).not.toBe(revealedColors.light);

  // On phones, bottom navigation chrome keeps scrollbars hidden too.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('navigation', { name: 'Workspace navigation' })).toHaveCSS('scrollbar-width', 'none');
  await expect(header).toHaveCSS('scrollbar-width', 'none');
});

test('Workspace badge mode governs Tasks rail and Workbench toggle across Dot (default), Count, and Off, and skips counts fetches when Off', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { calendar_timezone: 'UTC' });

  const rail = page.getByTestId('navigation-rail');
  const navTasks = page.getByTestId('nav-tasks');
  const workbenchToggle = page.getByTestId('workbench-toggle');

  // With zero tasks due today, both badges stay hidden.
  await page.goto('/drive');
  await expect(navTasks).toBeVisible();
  await expect(workbenchToggle).toBeVisible();
  await expect(rail.getByTestId('tasks-rail-count')).toHaveCount(0);
  await expect(rail.getByTestId('tasks-rail-dot')).toHaveCount(0);
  await expect(page.getByTestId('workbench-toggle-count')).toHaveCount(0);
  await expect(page.getByTestId('workbench-toggle-dot')).toHaveCount(0);
  await expect(navTasks).toHaveAccessibleName('Tasks');
  await expect(workbenchToggle).toHaveAccessibleName('Workbench');

  // Create two tasks due today (UTC) and verify default Dot mode shows subtle dots on Tasks rail and Workbench toggle.
  const todayUTC = new Date().toISOString().slice(0, 10);
  await post(context, origin, '/tasks', { title: 'First due task', due_date: todayUTC });
  await post(context, origin, '/tasks', { title: 'Second due task', due_date: todayUTC });

  await page.reload();
  const tasksDot = rail.getByTestId('tasks-rail-dot');
  await expect(tasksDot).toBeVisible();
  const navTasksBox = (await navTasks.boundingBox())!;
  const tasksDotBox = (await tasksDot.boundingBox())!;
  expect(tasksDotBox.y).toBeGreaterThanOrEqual(navTasksBox.y);
  expect(tasksDotBox.x + tasksDotBox.width).toBeLessThanOrEqual(navTasksBox.x + navTasksBox.width);
  await expect(rail.getByTestId('tasks-rail-count')).toHaveCount(0);
  await expect(navTasks).toHaveAccessibleName('Tasks, tasks due today');

  await expect(page.getByTestId('workbench-toggle-dot')).toBeVisible();
  await expect(page.getByTestId('workbench-toggle-count')).toHaveCount(0);
  await expect(workbenchToggle).toHaveAccessibleName('Workbench, tasks due today');

  await page.getByTestId('rail-toggle').click();
  await expect(rail).toHaveAttribute('data-expanded', 'true');
  await expect(rail.getByTestId('tasks-rail-dot')).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(rail.getByTestId('tasks-rail-dot')).toBeVisible();

  // Count mode shows "2" on both Tasks rail and Workbench toggle.
  await setPreferences(context, origin, { badge_mode: 'count' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload();
  await expect(rail.getByTestId('tasks-rail-count')).toHaveText('2');
  await expect(rail.getByTestId('tasks-rail-dot')).toHaveCount(0);
  await expect(navTasks).toHaveAccessibleName('Tasks, 2 due today');
  await expect(page.getByTestId('workbench-toggle-count')).toHaveText('2');
  await expect(page.getByTestId('workbench-toggle-dot')).toHaveCount(0);
  await expect(workbenchToggle).toHaveAccessibleName('Workbench, 2 tasks due today');

  // Off mode hides both badges completely and avoids querying /api/v1/tasks/counts on desktop and phone.
  await setPreferences(context, origin, { badge_mode: 'off' });
  let countsRequests = 0;
  page.on('request', (req) => {
    if (req.url().includes('/api/v1/tasks/counts')) countsRequests++;
  });

  const prefsLoaded = page.waitForResponse((response) =>
    response.url().endsWith('/api/v1/me/preferences') && response.request().method() === 'GET' && response.ok(),
  );
  await page.goto('/drive');
  await prefsLoaded;
  await expect(navTasks).toBeVisible();
  // Navigate to a second non-Tasks pillar so React has committed the loaded preferences before checking request count.
  await page.getByTestId('nav-notes').click();
  await expect(page).toHaveURL(/\/notes/);
  await expect(rail.getByTestId('tasks-rail-count')).toHaveCount(0);
  await expect(rail.getByTestId('tasks-rail-dot')).toHaveCount(0);
  await expect(page.getByTestId('workbench-toggle-count')).toHaveCount(0);
  await expect(page.getByTestId('workbench-toggle-dot')).toHaveCount(0);
  await expect(navTasks).toHaveAccessibleName('Tasks');
  await expect(workbenchToggle).toHaveAccessibleName('Workbench');
  expect(countsRequests).toBe(0);

  await page.setViewportSize({ width: 390, height: 844 });
  const phonePrefsLoaded = page.waitForResponse((response) =>
    response.url().endsWith('/api/v1/me/preferences') && response.request().method() === 'GET' && response.ok(),
  );
  await page.goto('/drive');
  await phonePrefsLoaded;
  await page.getByTestId('nav-notes').click();
  await expect(page).toHaveURL(/\/notes/);
  await expect(rail.getByTestId('tasks-rail-count')).toHaveCount(0);
  await expect(rail.getByTestId('tasks-rail-dot')).toHaveCount(0);
  await expect(navTasks).toHaveAccessibleName('Tasks');
  expect(countsRequests).toBe(0);

  // Turning badge mode back to Count resumes fetching /api/v1/tasks/counts and shows both count badges again.
  await setPreferences(context, origin, { badge_mode: 'count' });
  await page.setViewportSize({ width: 1440, height: 900 });
  const countsResumed = page.waitForResponse((response) =>
    response.url().includes('/api/v1/tasks/counts') && response.ok(),
  );
  await page.reload();
  await countsResumed;
  await expect(rail.getByTestId('tasks-rail-count')).toHaveText('2');
  await expect(page.getByTestId('workbench-toggle-count')).toHaveText('2');
  expect(countsRequests).toBeGreaterThan(0);
});

test('Navigation Rail and Workspace Header stay mounted while a delayed Pillar chunk loads', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await page.goto('/mail');

  const rail = page.getByTestId('navigation-rail');
  const header = page.getByTestId('workspace-header');
  await expect(rail).toBeVisible();
  await expect(header).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: 'Mail', exact: true })).toBeVisible();

  await page.evaluate(() => {
    const railEl = document.querySelector('[data-testid="navigation-rail"]');
    const headerEl = document.querySelector('[data-testid="workspace-header"]');
    const tracker = { unmounted: false, sawOpeningOutpost: false, stop: () => {} };
    const check = () => {
      if (!railEl?.isConnected || !headerEl?.isConnected) tracker.unmounted = true;
      if (document.body.textContent?.includes('Opening Outpost…')) tracker.sawOpeningOutpost = true;
    };
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    tracker.stop = () => observer.disconnect();
    Reflect.set(window, '__shellContinuity', tracker);
  });

  let releaseChunk!: () => void;
  const released = new Promise<void>((resolve) => { releaseChunk = resolve; });
  let onChunkRequested!: () => void;
  const chunkRequested = new Promise<void>((resolve) => { onChunkRequested = resolve; });

  await page.route(/\/assets\/agenda-[^/]+\.js$/, async (route) => {
    onChunkRequested();
    await released;
    await route.continue();
  });

  try {
    await page.getByTestId('nav-calendar').click();
    await chunkRequested;

    await expect(page.getByTestId('workspace-pending')).toBeVisible();
    await expect(rail).toBeVisible();
    await expect(header).toBeVisible();
    await expect(page.getByText('Opening Outpost…')).toHaveCount(0);

    const duringPending = await page.evaluate(() => {
      const tracker = Reflect.get(window, '__shellContinuity') as { unmounted: boolean; sawOpeningOutpost: boolean };
      return { unmounted: tracker.unmounted, sawOpeningOutpost: tracker.sawOpeningOutpost };
    });
    expect(duringPending).toEqual({ unmounted: false, sawOpeningOutpost: false });

    releaseChunk();
    await expect(page).toHaveURL(/\/calendar/);
    await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();
    await expect(page.getByTestId('workspace-pending')).toHaveCount(0);

    const afterLoad = await page.evaluate(() => {
      const tracker = Reflect.get(window, '__shellContinuity') as {
        unmounted: boolean;
        sawOpeningOutpost: boolean;
        stop: () => void;
      };
      tracker.stop();
      return { unmounted: tracker.unmounted, sawOpeningOutpost: tracker.sawOpeningOutpost };
    });
    expect(afterLoad).toEqual({ unmounted: false, sawOpeningOutpost: false });
  } finally {
    releaseChunk();
    await page.unroute(/\/assets\/agenda-[^/]+\.js$/);
  }
});
