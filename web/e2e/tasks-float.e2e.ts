import { admin, connectLocalBridgeMailAccount, expect, post, test } from './instance';

function localISO(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

test('floating Task List starts shown & minimized, syncs with Settings and Ctrl+], supports quick-add flash, check-off Undo, single-click dialog over Pillar, and hides inside /tasks', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  // Seed tasks across Today, Upcoming, and Inbox, including a repeating task and a subtask due today.
  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = (await colsRes.json() as { items: { id: string; name: string; role?: string }[] }).items;
  const inboxCol = cols.find((c) => c.role === 'inbox')!;
  const todoCol = cols.find((c) => c.name === 'To Do')!;

  const todayTask = await post(context, origin, '/tasks', {
    title: 'Pay electric bill',
    column_id: todoCol.id,
    due_date: localISO(0),
    tags: ['finance'],
    recurrence: { frequency: 'monthly', interval: 1 },
  }) as { id: string; ref: string };

  const parentTask = await post(context, origin, '/tasks', {
    title: 'Plan trip',
    column_id: todoCol.id,
  }) as { id: string; ref: string };

  const subDueToday = await post(context, origin, '/tasks', {
    title: 'Book flights',
    parent_id: parentTask.id,
    due_date: localISO(0),
  }) as { id: string; ref: string };

  const upcomingTask = await post(context, origin, '/tasks', {
    title: 'Prepare quarterly slides',
    column_id: todoCol.id,
    start_date: localISO(3),
    due_date: localISO(5),
  }) as { id: string; ref: string };

  // Story 58: brand-new User starts with Task List shown & minimized on another Pillar.
  await page.goto('/calendar');
  await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();

  const toggle = page.getByTestId('task-list-toggle');
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('task-list-toggle-count')).toHaveText('2');

  const float = page.getByTestId('task-float');
  await expect(float).toBeVisible();
  await expect(float).toHaveAttribute('data-view', 'minimized');
  const bar = page.getByTestId('task-float-bar');
  await expect(bar).toContainText('Tasks · 2 today');
  const minBox = (await float.boundingBox())!;
  expect(Math.round(minBox.width)).toBe(320);
  expect(minBox.height).toBeGreaterThanOrEqual(40);
  expect(minBox.height).toBeLessThanOrEqual(46);

  // Clicking the minimized bar opens docked and focuses quick-add.
  await bar.click();
  await expect(float).toHaveAttribute('data-view', 'docked');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  const quickAdd = page.getByTestId('task-float-quick-add');
  await expect(quickAdd).toBeVisible();
  await expect(quickAdd).toBeFocused();

  // Today list shows due-today task (with repeat icon, no #tag chips) and subtask with parent hint.
  const todayRow = page.getByTestId(`task-float-row-${todayTask.ref}`);
  await expect(todayRow).toContainText('Pay electric bill');
  await expect(todayRow).not.toContainText('#finance');
  await expect(page.getByTestId(`task-float-repeat-${todayTask.ref}`)).toBeVisible();
  const subRow = page.getByTestId(`task-float-row-${subDueToday.ref}`);
  await expect(subRow).toContainText('Book flights');
  await expect(subRow).toContainText('Plan trip');

  // Story 57: quick-add while viewing Today creates in Inbox and flashes clickable "Added to Inbox · T-XX".
  await quickAdd.fill('Call plumber #home');
  await quickAdd.press('Enter');
  const flash = page.getByTestId('task-float-flash');
  await expect(flash).toBeVisible();
  await expect(flash).toContainText(/Added to Inbox · T-\d+/);

  // Clicking the flash opens TaskDialogHost over /calendar without navigating away.
  await flash.click();
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Call plumber');
  await expect(page).toHaveURL(/\/calendar/);
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect(float).toBeVisible();

  // Story 57: single-click a row opens the Task dialog over /calendar without leaving /calendar.
  await page.getByTestId(`task-float-open-${todayTask.ref}`).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Pay electric bill');
  await expect(page).toHaveURL(/\/calendar/);
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();

  // Story 57: check off from floating Task List offers Undo and updates live today count.
  await todayRow.getByTestId(`task-check-${todayTask.ref}`).click();
  await expect(page.getByTestId('task-list-toggle-count')).toHaveText('1');
  const undoButton = page.locator('.toast-viewport').getByRole('button', { name: 'Undo', exact: true });
  await expect(undoButton).toBeVisible();
  await undoButton.click();
  await expect(page.getByTestId('task-list-toggle-count')).toHaveText('2');
  await expect(todayRow).not.toHaveAttribute('data-done', 'true');

  // Story 56: switch source to Upcoming -> shows "Shows <date>" on future-start task; no tags in source menu.
  const sourceSelect = page.getByTestId('task-float-source');
  const optionLabels = await sourceSelect.locator('option').allTextContents();
  expect(optionLabels.some((t) => t.includes('#'))).toBe(false);
  await sourceSelect.selectOption('upcoming');
  await expect(page.getByTestId(`task-float-row-${upcomingTask.ref}`)).toContainText('Prepare quarterly slides');
  await expect(page.getByTestId(`task-float-shows-${upcomingTask.ref}`)).toContainText(/^Shows /);

  // Switch source to Inbox -> shows the task added via quick-add, and adding directly in Inbox needs no flash.
  await sourceSelect.selectOption('inbox');
  await expect(page.getByTestId('task-float-rows')).toContainText('Call plumber');
  await quickAdd.fill('Buy stamps');
  await quickAdd.press('Enter');
  await expect(page.getByTestId('task-float-rows')).toContainText('Buy stamps');
  await expect(page.getByTestId('task-float-flash')).toHaveCount(0);

  // Story 58: reload preserves both account-synced source (inbox) and per-device view (docked),
  // and stays in sync with Settings -> Tasks.
  await page.reload();
  await expect(float).toBeVisible();
  await expect(float).toHaveAttribute('data-view', 'docked');
  await expect(sourceSelect).toHaveValue('inbox');

  await page.goto('/settings/tasks');
  await expect(page.getByTestId('tasks-float-source-select')).toHaveValue('inbox');
  const showSwitch = page.locator('#tasks-float-shown').getByRole('switch');
  await expect(showSwitch).toBeChecked();

  // Story 5: bare `]` inside a text field types normally without toggling; Ctrl+] toggles
  // from both inside and outside text fields and syncs Settings.
  const searchInput = page.getByTestId('header-search-input');
  await searchInput.click();
  await page.keyboard.press(']');
  await expect(float).toBeVisible();
  await expect(searchInput).toHaveValue(']');
  await searchInput.fill('');

  await page.keyboard.press('Control+BracketRight');
  await expect(float).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('Escape');
  await expect(showSwitch).not.toBeChecked();

  // Pressing Ctrl+] outside text fields shows and focuses quick-add.
  await page.locator('h1').first().click();
  await page.keyboard.press('Control+BracketRight');
  await expect(float).toBeVisible();
  await expect(float).toHaveAttribute('data-view', 'docked');
  await expect(quickAdd).toBeFocused();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(showSwitch).toBeChecked();

  // Story 6: navigating to /tasks hides both the floating Task List and Header toggle, and Ctrl+] does nothing there.
  await page.getByTestId('task-float-open-board').click();
  await expect(page).toHaveURL(/\/tasks/);
  await expect(page.getByTestId('tasks-board')).toBeVisible();
  await expect(float).toHaveCount(0);
  await expect(toggle).toHaveCount(0);
  await page.keyboard.press('Control+BracketRight');
  await expect(float).toHaveCount(0);

  // Leaving Tasks brings both back as they were.
  await page.getByTestId('nav-calendar').click();
  await expect(page).toHaveURL(/\/calendar/);
  await expect(float).toBeVisible();
  await expect(float).toHaveAttribute('data-view', 'docked');
  await expect(toggle).toBeVisible();

  // Clean up inbox column reference usage check.
  expect(inboxCol.id).toBeTruthy();
});

test('floating Task List lines up beside Mail composer, folds on narrow windows, enforces expanded mutual exclusion, steps back with Esc, and pops out to /tasks/float', async ({ page, context, origin, fakeMail }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  const cols = (await colsRes.json() as { items: { id: string; name: string }[] }).items;
  const todoCol = cols.find((c) => c.name === 'To Do')!;

  const task = await post(context, origin, '/tasks', {
    title: 'Review release checklist',
    column_id: todoCol.id,
    due_date: localISO(0),
  }) as { id: string; ref: string };

  await page.goto('/mail');
  const float = page.getByTestId('task-float');
  await expect(float).toBeVisible();

  // Dock the Task List and open Mail Compose side by side on 1440px.
  await page.getByTestId('task-float-bar').click();
  await expect(float).toHaveAttribute('data-view', 'docked');

  await page.getByTestId('header-new-primary').click();
  const compose = page.getByTestId('compose-sheet');
  await expect(compose).toBeVisible();
  await expect(compose).toHaveAttribute('data-view', 'docked');

  // Story 54: Mail composer lines up strictly to the left of the Task List with no overlap.
  const floatBox = (await float.boundingBox())!;
  const composeBox = (await compose.boundingBox())!;
  expect(composeBox.x + composeBox.width).toBeLessThanOrEqual(floatBox.x - 4);

  // Story 55: Mutual exclusion on expanded state between Mail composer and Task List,
  // with zero overlap between the expanded Task List and the minimized composer bar.
  await compose.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(compose).toHaveAttribute('data-view', 'expanded');

  await page.getByTestId('task-float-expand').click();
  await expect(float).toHaveAttribute('data-view', 'expanded');
  await expect(float).toHaveAttribute('role', 'dialog');
  await expect(float).toHaveAttribute('aria-modal', 'true');
  await expect(compose).toHaveAttribute('data-view', 'minimized');
  const expandedFloatBox = (await float.boundingBox())!;
  const minComposeBox = (await compose.boundingBox())!;
  expect(expandedFloatBox.y + expandedFloatBox.height).toBeLessThanOrEqual(minComposeBox.y);
  // Expanded Task List shows each row's Column.
  await expect(page.getByTestId(`task-float-col-${task.ref}`)).toHaveText('To Do');

  // Expanding composer shrinks expanded Task List back to docked.
  await compose.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(compose).toHaveAttribute('data-view', 'expanded');
  await expect(float).toHaveAttribute('data-view', 'docked');

  // Shrink compose and close it so we can test Esc step-back cleanly.
  await compose.getByRole('button', { name: 'Shrink', exact: true }).click();
  await compose.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(compose).toHaveCount(0);

  // Story 55: Esc steps back one level at a time (Task dialog -> Expanded list -> focus page without hiding).
  await page.getByTestId('task-float-expand').click();
  await expect(float).toHaveAttribute('data-view', 'expanded');
  await page.getByTestId(`task-float-open-${task.ref}`).click();
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();

  // 1st Esc closes Task dialog; Task List stays expanded.
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect(float).toHaveAttribute('data-view', 'expanded');

  // 2nd Esc shrinks expanded list -> docked.
  await page.keyboard.press('Escape');
  await expect(float).toHaveAttribute('data-view', 'docked');

  // 3rd Esc returns focus to #workspace-main without hiding the Task List.
  await page.keyboard.press('Escape');
  await expect(float).toBeVisible();
  await expect(float).toHaveAttribute('data-view', 'docked');
  await expect(page.locator('#workspace-main')).toBeFocused();

  // Story 54: Narrow desktop window (< 75rem, >= 768px) folds Task List while composer is open,
  // and unfolds automatically when composer closes.
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.getByTestId('header-new-primary').click();
  await expect(compose).toBeVisible();
  await expect(float).toHaveAttribute('data-folded', 'true');
  await expect(float).toHaveAttribute('data-view', 'minimized');
  await expect(page.getByTestId('task-float-body')).toHaveCount(0);

  const narrowFloatBox = (await float.boundingBox())!;
  const narrowComposeBox = (await compose.boundingBox())!;
  expect(narrowComposeBox.x + narrowComposeBox.width).toBeLessThanOrEqual(narrowFloatBox.x - 4);

  await compose.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(compose).toHaveCount(0);
  await expect(float).not.toHaveAttribute('data-folded', 'true');
  await expect(float).toHaveAttribute('data-view', 'docked');
  await expect(page.getByTestId('task-float-body')).toBeVisible();

  // Clicking a manually minimized Task List bar on a narrow window while composer is docked
  // minimizes the composer and opens the Task List instead of folding right back.
  await page.getByTestId('task-float-minimize').click();
  await expect(float).toHaveAttribute('data-view', 'minimized');
  await page.getByTestId('header-new-primary').click();
  await expect(compose).toHaveAttribute('data-view', 'docked');
  await page.getByTestId('task-float-bar').click();
  await expect(float).toHaveAttribute('data-view', 'docked');
  await expect(compose).toHaveAttribute('data-view', 'minimized');
  await expect(page.getByTestId('task-float-quick-add')).toBeFocused();
  await compose.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(compose).toHaveCount(0);

  // Story 55: Pop out opens /tasks/float in its own window and hides the in-tab float until closed.
  // Story 8 while popped out: `create:task` forwards the title & focuses quick-add inside the pop-out window.
  await page.setViewportSize({ width: 1440, height: 900 });
  const popupPromise = page.waitForEvent('popup');
  await page.getByTestId('task-float-popout').click();
  const popup = await popupPromise;
  await popup.waitForLoadState('domcontentloaded');
  await expect(popup).toHaveURL(/\/tasks\/float$/);
  await expect(popup.getByTestId('task-float')).toHaveAttribute('data-view', 'window');
  await expect(popup.getByTestId('workspace-header')).toHaveCount(0);
  await expect(popup.getByTestId(`task-float-row-${task.ref}`)).toContainText('Review release checklist');
  await expect(float).toHaveCount(0);

  const searchInput = page.getByTestId('header-search-input');
  await page.keyboard.press('ControlOrMeta+k');
  await searchInput.fill('create:task Popout capture');
  await expect(page.getByTestId('header-search-create-tasks.newTask')).toBeVisible();
  await searchInput.press('Enter');
  await expect(popup.getByTestId('task-float-quick-add')).toHaveValue('Popout capture');
  await expect(float).toHaveCount(0);

  await popup.close();
  await expect(float).toBeVisible();
  await expect(float).toHaveAttribute('data-view', 'docked');
});

test('lazy-loads TaskDialogHost when opening a linked task from a Calendar event on a fresh page load', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const prefsRes = await context.request.get(`${origin}/api/v1/me/preferences`);
  await expect(prefsRes).toBeOK();
  await expect(
    await context.request.patch(`${origin}/api/v1/me/preferences`, {
      headers: { Origin: origin, 'If-Match': prefsRes.headers().etag! },
      data: { calendar_timezone: 'UTC' },
    }),
  ).toBeOK();

  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
  const icalendar = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//EN',
    'BEGIN:VEVENT',
    'UID:lazy-dialog-sync-618@example.test',
    'DTSTAMP:20261206T000000Z',
    'DTSTART:20261215T170000Z',
    'DTEND:20261215T180000Z',
    'SUMMARY:Architecture Sync',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
  const event = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    icalendar,
  });

  const linkedTask = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
    title: 'Draft ADR outline',
    links: [{ kind: 'event', target_id: event.id }],
  });

  // Fresh page load on Calendar with minimized floating Task List (TaskFloatSurface not mounted yet).
  await page.goto('/calendar?view=agenda&date=2026-12-15');
  const float = page.getByTestId('task-float');
  await expect(float).toBeVisible();
  await expect(float).toHaveAttribute('data-view', 'minimized');
  await expect(page.getByTestId('task-dialog')).toHaveCount(0);

  // Open the Calendar event popover and click the linked task -> TaskDialogHost lazy-loads and opens.
  await page.getByRole('button', { name: 'Architecture Sync', exact: true }).click();
  const eventPopover = page.getByTestId('calendar-event-popover');
  await expect(eventPopover).toBeVisible();
  const eventLinked = eventPopover.getByTestId('calendar-event-linked-tasks');
  await expect(eventLinked.getByTestId(`linked-task-row-${linkedTask.ref}`)).toContainText('Draft ADR outline');

  await eventLinked.getByTestId(`linked-task-open-${linkedTask.ref}`).click();
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Draft ADR outline');
  await expect(dialog.getByTestId(`task-link-event-${event.id}`)).toContainText('Architecture Sync');
  await expect(page).toHaveURL(/\/calendar/);
  // Opening a linked task does not expand/dock the minimized floating Task List.
  await expect(float).toHaveAttribute('data-view', 'minimized');

  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect(page).toHaveURL(/\/calendar/);
});

test.describe('on phones (< 768px)', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('hides the floating Task List and Header toggle while keeping quick-add capture in header +', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);

    await page.goto('/calendar');
    await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();

    // Story 89: floating Task List and Header toggle are hidden on phones.
    await expect(page.getByTestId('task-float')).toHaveCount(0);
    await expect(page.getByTestId('task-list-toggle')).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    // Header + menu -> New task opens phone quick-add dialog over /calendar without navigating away.
    await page.getByTestId('header-new-chevron').tap();
    const menu = page.getByTestId('header-new-menu');
    await expect(menu).toBeVisible();
    await menu.getByRole('menuitem', { name: 'New task', exact: true }).click();

    const phoneQuickAdd = page.getByTestId('task-phone-quick-add');
    await expect(phoneQuickAdd).toBeVisible();
    await expect(page).toHaveURL(/\/calendar/);

    const input = page.getByTestId('task-phone-quick-add-input');
    await expect(input).toBeFocused();
    await input.fill('Pick up groceries tomorrow');
    await page.getByTestId('task-phone-quick-add-submit').click();

    await expect(phoneQuickAdd).not.toBeVisible();
    await expect(page.locator('.toast-viewport')).toContainText(/Added to Inbox · T-01/);
    await expect(page).toHaveURL(/\/calendar/);

    // Verify task was created in Inbox with parsed due date.
    const tasksRes = await context.request.get(origin + '/api/v1/tasks?view=board');
    await expect(tasksRes).toBeOK();
    const tasksData = (await tasksRes.json()) as { items: { title: string; due_date?: string }[] };
    expect(tasksData.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: 'Pick up groceries', due_date: localISO(1) }),
      ]),
    );
  });

  test('lazy-loads TaskDialogHost with full-viewport single-column mobile layout when opened from Calendar', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);

    const prefsRes = await context.request.get(`${origin}/api/v1/me/preferences`);
    await expect(prefsRes).toBeOK();
    await expect(
      await context.request.patch(`${origin}/api/v1/me/preferences`, {
        headers: { Origin: origin, 'If-Match': prefsRes.headers().etag! },
        data: { calendar_timezone: 'UTC' },
      }),
    ).toBeOK();

    const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
    const icalendar = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Test//EN',
      'BEGIN:VEVENT',
      'UID:phone-dialog-layout-618@example.test',
      'DTSTAMP:20261206T000000Z',
      'DTSTART:20261215T170000Z',
      'DTEND:20261215T180000Z',
      'SUMMARY:Mobile Kickoff',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n');
    const event = await post<{ id: string }>(context, origin, '/calendar/events', {
      calendar_id: calendar.id,
      icalendar,
    });

    const linkedTask = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
      title: 'Confirm launch checklist',
      links: [{ kind: 'event', target_id: event.id }],
    });

    await page.goto('/calendar?view=agenda&date=2026-12-15');
    await expect(page.getByTestId('task-float')).toHaveCount(0);
    await expect(page.getByTestId('task-dialog')).toHaveCount(0);

    await page.getByRole('button', { name: 'Mobile Kickoff', exact: true }).click();
    const eventLinked = page.getByTestId('calendar-event-linked-tasks');
    await expect(eventLinked.getByTestId(`linked-task-row-${linkedTask.ref}`)).toContainText('Confirm launch checklist');

    await eventLinked.getByTestId(`linked-task-open-${linkedTask.ref}`).click();
    const dialog = page.getByTestId('task-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Confirm launch checklist');
    await expect(page).toHaveURL(/\/calendar/);

    // Verify tasks.css mobile media query loaded with the lazy chunk: full-viewport sheet,
    // single-column stacked layout (main above fields), and zero horizontal overflow.
    await expect
      .poll(async () => {
        const dialogBox = await dialog.boundingBox();
        const mainBox = await dialog.locator('.task-dialog-main').boundingBox();
        const fieldsBox = await dialog.locator('.task-dialog-fields').boundingBox();
        if (!dialogBox || !mainBox || !fieldsBox) return null;
        const docScrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
        const dialogFitsWidth = await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
        return {
          x: Math.round(dialogBox.x),
          y: Math.round(dialogBox.y),
          width: Math.round(dialogBox.width),
          height: Math.round(dialogBox.height),
          stacked: fieldsBox.y >= mainBox.y + mainBox.height - 1,
          aligned: Math.abs(fieldsBox.x - mainBox.x) <= 2,
          docFitsViewport: docScrollWidth <= 390,
          dialogFitsWidth,
        };
      })
      .toEqual({
        x: 0,
        y: 0,
        width: 390,
        height: 844,
        stacked: true,
        aligned: true,
        docFitsViewport: true,
        dialogFitsWidth: true,
      });

    await dialog.getByTestId('task-dialog-close').click();
    await expect(dialog).not.toBeVisible();
    await expect(page).toHaveURL(/\/calendar/);
  });
});
