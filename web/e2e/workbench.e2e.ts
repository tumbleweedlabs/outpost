import {
  admin,
  connectLocalBridgeMailAccount,
  connectSendingAccount,
  expect,
  hoursAgo,
  post,
  setPreferences,
  test,
} from './instance';

function localISO(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

test('Workbench toggle, Ctrl+] shortcut, non-modal layout, Escape close, Mini Calendar navigation, and /tasks Scratchpad-direct mode', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = ((await colsRes.json()) as { items: { id: string; name: string; role?: string }[] }).items;
  const todoCol = cols.find((c) => c.name === 'To Do')!;

  await post(context, origin, '/tasks', {
    title: 'Submit expense report',
    column_id: todoCol.id,
    due_date: localISO(0),
  });
  await post(context, origin, '/tasks', {
    title: 'Renew domain',
    column_id: todoCol.id,
    due_date: localISO(-1),
  });

  await page.goto('/calendar?view=month');
  await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();

  // Header toggle is visible with open-task count badge and Ctrl+] tooltip.
  const toggle = page.getByTestId('workbench-toggle');
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('workbench-toggle-count')).toHaveText('2');
  await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);

  await toggle.hover();
  const workbenchKeys = process.platform === 'darwin' ? ['⌃', ']'] : ['Ctrl', ']'];
  const tip = page.locator('.ui-tooltip').filter({ hasText: 'Workbench' });
  await expect(tip).toBeVisible();
  await expect(tip.locator('kbd')).toHaveText(workbenchKeys);

  // Opening Workbench overlays the right edge below WorkspaceHeader with zero layout shift.
  const mainBefore = (await page.locator('#workspace-main').boundingBox())!;
  await toggle.click();
  const drawer = page.getByTestId('workbench-drawer');
  await expect(drawer).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');

  const drawerBox = (await drawer.boundingBox())!;
  const mainAfter = (await page.locator('#workspace-main').boundingBox())!;
  expect(drawerBox.y).toBe(48);
  expect(Math.round(drawerBox.x + drawerBox.width)).toBe(1440);
  expect(Math.round(drawerBox.width)).toBe(360);
  expect(mainAfter.width).toBe(mainBefore.width);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--workbench-offset').trim())).toBe('360px');

  // Mini Calendar mounts with week numbers, today highlight, month navigation, and day click -> /calendar?date=...
  // While already on /calendar?view=month, clicking a day preserves the active Calendar view.
  const miniCal = page.getByTestId('workbench-mini-calendar');
  await expect(miniCal).toBeVisible();
  await expect(miniCal.locator('th.calendar-mini-week-head')).toHaveText('W');
  await expect(miniCal.locator('button[aria-current="date"]')).toHaveCount(1);
  const initialHeading = await miniCal.locator('.calendar-mini-heading strong').textContent();
  await miniCal.getByRole('button', { name: 'Next month in date picker' }).click();
  await expect(miniCal.locator('.calendar-mini-heading strong')).not.toHaveText(initialHeading ?? '');
  const targetDayButton = miniCal.locator('button.calendar-date-button:not([data-outside])').nth(10);
  const targetDate = await targetDayButton.getAttribute('data-date');
  expect(targetDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  await targetDayButton.click();
  await expect(page).toHaveURL(new RegExp(`/calendar\\?.*date=${targetDate}`));
  await expect(page).toHaveURL(/view=month/);

  // Compact tab switcher works on non-/tasks Pillars; /tasks hides Tasks tab and shows Scratchpad directly.
  await expect(page.getByTestId('workbench-tab-tasks')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('workbench-panel-tasks')).toBeVisible();
  await page.getByTestId('workbench-tab-scratchpad').click();
  await expect(page.getByTestId('workbench-tab-scratchpad')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('workbench-panel-scratchpad')).toBeVisible();
  await page.getByTestId('workbench-tab-tasks').click();
  await expect(page.getByTestId('workbench-tab-tasks')).toHaveAttribute('aria-selected', 'true');

  // On desktop /tasks: Workbench toggle stays visible with badge, Tasks tab is hidden, Scratchpad shows directly.
  await page.getByTestId('nav-tasks').click();
  await expect(page).toHaveURL(/\/tasks/);
  await expect(toggle).toBeVisible();
  await expect(page.getByTestId('workbench-toggle-count')).toHaveText('2');
  await expect(drawer).toBeVisible();
  await expect(page.getByTestId('workbench-tab-tasks')).toHaveCount(0);
  await expect(page.getByTestId('workbench-panel-scratchpad')).toBeVisible();

  // Navigating away from /tasks restores the user's preferred Tasks tab.
  await page.getByTestId('nav-contacts').click();
  await expect(page).toHaveURL(/\/contacts/);
  await expect(page.getByTestId('workbench-tab-tasks')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('workbench-panel-tasks')).toBeVisible();

  // Pressing Escape outside Workbench leaves it open; pressing Escape inside Workbench closes it.
  await page.locator('#workspace-main').focus();
  await page.keyboard.press('Escape');
  await expect(drawer).toBeVisible();

  await page.getByTestId('workbench-tab-tasks').focus();
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(toggle).toBeFocused();
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--workbench-offset').trim())).toBe('');

  // Ctrl+] toggles Workbench open and closed and restores focus when closing from inside Workbench.
  await page.keyboard.press('Control+BracketRight');
  await expect(drawer).toBeVisible();
  await page.getByTestId('workbench-tab-tasks').focus();
  await expect(page.getByTestId('workbench-tab-tasks')).toBeFocused();
  await page.keyboard.press('Control+BracketRight');
  await expect(drawer).toHaveCount(0);
  await expect(toggle).toBeFocused();
});

test('Workbench resizes via left-edge drag and keyboard, persists across reload, and resets on double-click', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await page.goto('/contacts');
  await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();

  await page.getByTestId('workbench-toggle').click();
  const drawer = page.getByTestId('workbench-drawer');
  const handle = page.getByTestId('workbench-resize-handle');
  await expect(drawer).toBeVisible();
  await expect(handle).toHaveAttribute('role', 'separator');
  await expect(handle).toHaveAttribute('aria-valuenow', '360');

  // Drag left edge 100px to the left -> widens Workbench from 360px to 460px.
  const handleBox = (await handle.boundingBox())!;
  const startX = handleBox.x + handleBox.width / 2;
  const startY = handleBox.y + handleBox.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX - 100, startY, { steps: 5 });
  await page.mouse.up();

  await expect.poll(async () => Math.round((await drawer.boundingBox())!.width)).toBe(460);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--workbench-offset').trim())).toBe('460px');

  // Reload and re-open: persisted width restores from localStorage.
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();
  await page.getByTestId('workbench-toggle').click();
  await expect(drawer).toBeVisible();
  await expect.poll(async () => Math.round((await drawer.boundingBox())!.width)).toBe(460);

  // Keyboard resize: ArrowLeft grows (+16), Home clamps to 300, End clamps to 560.
  await handle.focus();
  await page.keyboard.press('ArrowLeft');
  await expect.poll(async () => Math.round((await drawer.boundingBox())!.width)).toBe(476);
  await page.keyboard.press('Home');
  await expect.poll(async () => Math.round((await drawer.boundingBox())!.width)).toBe(300);
  await page.keyboard.press('End');
  await expect.poll(async () => Math.round((await drawer.boundingBox())!.width)).toBe(560);

  // Double-click resets back to default 360px.
  await handle.dblclick();
  await expect.poll(async () => Math.round((await drawer.boundingBox())!.width)).toBe(360);
});

test('docked and minimized Compose shift left by --workbench-offset while expanded Compose sits above Workbench', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await connectSendingAccount(context, origin, fakeMail);
  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();

  // Open docked Mail Compose.
  await page.keyboard.press('c');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();
  const dockedBefore = (await sheet.boundingBox())!;
  expect(Math.round(dockedBefore.x + dockedBefore.width)).toBe(1440 - 16);

  // Open Workbench: docked Compose shifts left cleanly with zero overlap.
  await page.getByTestId('workbench-toggle').click();
  const drawer = page.getByTestId('workbench-drawer');
  await expect(drawer).toBeVisible();

  const drawerBox = (await drawer.boundingBox())!;
  const dockedAfter = (await sheet.boundingBox())!;
  expect(Math.round(dockedAfter.x + dockedAfter.width)).toBe(Math.round(drawerBox.x - 16));
  expect(dockedAfter.x + dockedAfter.width).toBeLessThanOrEqual(drawerBox.x);

  // Minimized Compose also clears Workbench cleanly.
  await sheet.getByRole('button', { name: 'Minimize', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'minimized');
  const minimizedBox = (await sheet.boundingBox())!;
  expect(minimizedBox.x + minimizedBox.width).toBeLessThanOrEqual(drawerBox.x);

  // Expanded Compose stays centered modal (inset: 2rem) and sits above Workbench in the top layer.
  await sheet.getByRole('button', { name: 'Restore', exact: true }).click();
  await sheet.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'expanded');
  const expandedBox = (await sheet.boundingBox())!;
  expect(expandedBox.x + expandedBox.width).toBeGreaterThan(drawerBox.x);

  const topAtOverlap = await page.evaluate(
    ({ x, y }) => {
      const stack = document.elementsFromPoint(x, y);
      const composeIdx = stack.findIndex((el) => el.closest('[data-testid="compose-sheet"]'));
      const workbenchIdx = stack.findIndex((el) => el.closest('[data-testid="workbench-drawer"]'));
      return { composeIdx, workbenchIdx };
    },
    { x: Math.round(drawerBox.x + 24), y: Math.round(expandedBox.y + expandedBox.height / 2) },
  );
  expect(topAtOverlap.composeIdx).toBeGreaterThanOrEqual(0);
  if (topAtOverlap.workbenchIdx >= 0) {
    expect(topAtOverlap.composeIdx).toBeLessThan(topAtOverlap.workbenchIdx);
  }
});

test('keyboard isolation blocks j/k/e/#/Delete on background Mail and Tasks while focus is inside Workbench', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_conversation_grouping: false });

  await fakeMail.deliverMessage({
    from: 'Rowan Park <rowan@grove.example>',
    to: [fakeMail.username],
    subject: 'First message',
    body: 'First body.',
    headers: { 'Message-ID': '<wb-iso-1@grove.example>' },
    date: hoursAgo(1),
  });
  await fakeMail.deliverMessage({
    from: 'Rowan Park <rowan@grove.example>',
    to: [fakeMail.username],
    subject: 'Second message',
    body: 'Second body.',
    headers: { 'Message-ID': '<wb-iso-2@grove.example>' },
    date: hoursAgo(2),
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = ((await colsRes.json()) as { items: { id: string; name: string }[] }).items;
  const todoCol = cols.find((c) => c.name === 'To Do')!;
  const taskOne = (await post(context, origin, '/tasks', { title: 'Keep task alpha', column_id: todoCol.id })) as { ref: string };
  const taskTwo = (await post(context, origin, '/tasks', { title: 'Keep task beta', column_id: todoCol.id })) as { ref: string };

  // Mail isolation: focus inside Workbench blocks j/k/e/# from acting on Inbox messages.
  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  const openRow = listPane.locator('.mail-message-row[aria-current="true"]');
  await expect(rows).toHaveCount(2);
  await rows.first().click();
  await expect(openRow).toContainText('First message');

  await page.getByTestId('workbench-toggle').click();
  await expect(page.getByTestId('workbench-drawer')).toBeVisible();
  await page.getByTestId('workbench-tab-tasks').focus();

  for (const key of ['j', 'k', 'e', '#']) {
    await page.keyboard.press(key);
  }
  await expect(rows).toHaveCount(2);
  await expect(openRow).toContainText('First message');

  // Moving focus back into Mail while Workbench stays open restores Mail shortcuts immediately.
  await rows.first().click();
  await page.keyboard.press('j');
  await expect(openRow).toContainText('Second message');
  await expect(page.getByTestId('workbench-drawer')).toBeVisible();

  // Tasks isolation: focus inside Workbench blocks j/k/e/#/Delete from acting on /tasks cards.
  await page.getByTestId('nav-tasks').click();
  const cardOne = page.getByTestId(`task-card-${taskOne.ref}`);
  const cardTwo = page.getByTestId(`task-card-${taskTwo.ref}`);
  await expect(cardOne).toBeVisible();
  await expect(cardTwo).toBeVisible();
  await cardOne.focus();

  const workbenchClose = page.getByTestId('workbench-close');
  await workbenchClose.focus();
  await expect(workbenchClose).toBeFocused();
  for (const key of ['j', 'k', 'e', '#', 'Delete']) {
    await page.keyboard.press(key);
  }
  await expect(workbenchClose).toBeFocused();
  await expect(cardOne).toBeVisible();
  await expect(cardTwo).toBeVisible();

  // Moving focus back into /tasks while Workbench stays open restores Tasks shortcuts immediately.
  await cardOne.focus();
  await page.keyboard.press('j');
  await expect(cardTwo).toBeFocused();
  await expect(page.getByTestId('workbench-drawer')).toBeVisible();
});

test('mobile (<768px) hides Workbench toggle and drawer and shows grouped list view on /tasks', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = ((await colsRes.json()) as { items: { id: string; name: string }[] }).items;
  const todoCol = cols.find((c) => c.name === 'To Do')!;
  const task = (await post(context, origin, '/tasks', { title: 'Mobile list item', column_id: todoCol.id })) as { ref: string };

  await page.goto('/calendar');
  await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();
  await expect(page.getByTestId('workbench-toggle')).toBeHidden();
  await page.keyboard.press('Control+BracketRight');
  await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);

  // /tasks on mobile forces grouped list view.
  await page.goto('/tasks');
  await expect(page.getByTestId('workbench-toggle')).toBeHidden();
  await expect(page.getByTestId('tasks-list')).toBeVisible();
  await expect(page.getByTestId(`tasks-row-${task.ref}`)).toBeVisible();
  await page.keyboard.press('Control+BracketRight');
  await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);
});

test('Workbench lazy-loads TaskDialogHost without opening drawer and supports baseline Inbox quick-add and task open', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { calendar_timezone: 'UTC' });

  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
  const icalendar = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//EN',
    'BEGIN:VEVENT',
    'UID:wb-lazy-dialog@example.test',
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

  // Fresh page load on Calendar with Workbench closed: clicking a linked task
  // lazy-loads TaskDialogHost and opens the Task dialog without forcing Workbench open.
  await page.goto('/calendar?view=agenda&date=2026-12-15');
  await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);
  await expect(page.getByTestId('task-dialog')).toHaveCount(0);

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
  await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();

  // Opening Workbench shows baseline Inbox quick-add and active tasks list.
  await page.getByTestId('workbench-toggle').click();
  await expect(page.getByTestId('workbench-drawer')).toBeVisible();
  const quickAdd = page.getByTestId('workbench-quick-add');
  await expect(quickAdd).toBeVisible();
  await quickAdd.fill('Buy stamps');
  await quickAdd.press('Enter');
  await expect(page.getByTestId('workbench-task-rows')).toContainText('Buy stamps');
  await expect(page.locator('.toast-viewport')).toContainText(/Added to Inbox · T-\d+/);

  await page.getByTestId(`workbench-task-open-${linkedTask.ref}`).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Draft ADR outline');
  await dialog.getByTestId('task-dialog-close').click();
  await expect(dialog).not.toBeVisible();
});

test.describe('Workbench cross-pillar Task hosts on phones (< 768px)', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('keeps quick-add capture in header + menu over other Pillars', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);

    await page.goto('/calendar');
    await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();
    await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);
    await expect(page.getByTestId('workbench-toggle')).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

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

    const tasksRes = await context.request.get(origin + '/api/v1/tasks?view=board');
    await expect(tasksRes).toBeOK();
    const tasksData = (await tasksRes.json()) as { items: { title: string; due_date?: string }[] };
    expect(tasksData.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: 'Pick up groceries', due_date: localISO(1) }),
      ]),
    );
  });

  test('lazy-loads TaskDialogHost with full-viewport single-column mobile layout when opened from Calendar', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    await setPreferences(context, origin, { calendar_timezone: 'UTC' });

    const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
    const icalendar = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Test//EN',
      'BEGIN:VEVENT',
      'UID:wb-phone-dialog-layout@example.test',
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
    await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);
    await expect(page.getByTestId('task-dialog')).toHaveCount(0);

    await page.getByRole('button', { name: 'Mobile Kickoff', exact: true }).click();
    const eventLinked = page.getByTestId('calendar-event-linked-tasks');
    await expect(eventLinked.getByTestId(`linked-task-row-${linkedTask.ref}`)).toContainText('Confirm launch checklist');

    await eventLinked.getByTestId(`linked-task-open-${linkedTask.ref}`).click();
    const dialog = page.getByTestId('task-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Confirm launch checklist');
    await expect(page).toHaveURL(/\/calendar/);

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
