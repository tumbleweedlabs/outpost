import type { Locator, Page } from '@playwright/test';
import { admin, expect, post, setPreferences, test } from './instance';

test.describe.configure({ mode: 'parallel' });
test.use({ preSeedAdmin: true });

function localISO(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function waitForBox(target: Locator) {
  let box: Awaited<ReturnType<Locator['boundingBox']>> = null;
  await expect
    .poll(async () => {
      box = await target.boundingBox();
      return box && box.width > 0 && box.height > 0;
    })
    .toBe(true);
  return box!;
}

/** Dispatches a realistic multi-step touch swipe on `target` via CDP. */
async function touchSwipe(
  page: Page,
  target: Locator,
  {
    dx,
    dy = 0,
    startX,
    steps = 6,
  }: {
    dx: number;
    dy?: number;
    startX?: number;
    steps?: number;
  },
) {
  const cdp = await page.context().newCDPSession(page);
  await target.waitFor();
  const box = await waitForBox(target);
  const x0 = startX ?? box.x + box.width / 2;
  const y0 = box.y + box.height / 2;
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: x0, y: y0, id: 1 }],
  });
  for (let i = 1; i <= steps; i += 1) {
    const frac = i / steps;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: x0 + dx * frac, y: y0 + dy * frac, id: 1 }],
    });
  }
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
}

async function getColumns(context: Parameters<typeof post>[0], origin: string) {
  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  return ((await colsRes.json()) as { items: { id: string; name: string; role?: string }[] }).items;
}

async function isOpaqueBackground(locator: Locator): Promise<boolean> {
  return locator.evaluate((el) => {
    const bg = getComputedStyle(el).backgroundColor;
    if (!bg || bg === 'transparent') return false;
    const rgba = bg.match(/^rgba?\(([^)]+)\)$/);
    if (rgba) {
      const parts = rgba[1]!.split(/[\s,/]+/).filter(Boolean);
      if (parts.length >= 4) {
        return Number(parts[3]) >= 0.99;
      }
      return true;
    }
    const slash = bg.match(/\/\s*([0-9.]+)\s*\)$/);
    return slash ? Number(slash[1]) >= 0.99 : true;
  });
}

const ALL_SURFACE_MODES: readonly { surface: 'inset' | 'hybrid' | 'flat'; mode: 'light' | 'dark' }[] = [
  { surface: 'inset', mode: 'light' },
  { surface: 'inset', mode: 'dark' },
  { surface: 'hybrid', mode: 'light' },
  { surface: 'hybrid', mode: 'dark' },
  { surface: 'flat', mode: 'light' },
  { surface: 'flat', mode: 'dark' },
];

test.describe('Tasks phone touch swipes (390x844)', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('List view: 24px bezel exclusion, Snooze + outer-edge Trash + Undo, Complete/Reopen (including recurring), opaque phone foreground, single-open-row, and swipe-free Archive/Trash/Subtasks', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    const cols = await getColumns(context, origin);
    const inboxCol = cols.find((c) => c.role === 'inbox')!;
    const todoCol = cols.find((c) => c.name === 'To Do')!;

    const t1 = (await post(context, origin, '/tasks', {
      title: 'Draft roadmap memo',
      column_id: inboxCol.id,
    })) as { id: string; ref: string };
    const t2 = (await post(context, origin, '/tasks', {
      title: 'Review design tokens',
      column_id: inboxCol.id,
    })) as { id: string; ref: string };
    const t3 = (await post(context, origin, '/tasks', {
      title: 'Prepare sprint demo',
      column_id: todoCol.id,
    })) as { id: string; ref: string };
    const recurring = (await post(context, origin, '/tasks', {
      title: 'Monthly team sync notes',
      column_id: todoCol.id,
      due_date: localISO(0),
      recurrence: { frequency: 'monthly', interval: 1, show_days_before_due: 5 },
    })) as { id: string; ref: string };
    // Subtask under t2 so we can verify dialog Subtasks stay swipe-free.
    await post(context, origin, '/tasks', {
      title: 'Verify contrast ratio',
      column_id: inboxCol.id,
      parent_id: t2.id,
    });
    // Archived & trashed tasks to verify Archive and Trash views stay swipe-free.
    const archivedTask = (await post(context, origin, '/tasks', {
      title: 'Old archived task',
      column_id: inboxCol.id,
    })) as { id: string; ref: string };
    const archiveRes = await context.request.post(`${origin}/api/v1/tasks/${archivedTask.id}/archive`, {
      headers: { Origin: origin },
    });
    await expect(archiveRes).toBeOK();

    const trashedTask = (await post(context, origin, '/tasks', {
      title: 'Already trashed task',
      column_id: inboxCol.id,
    })) as { id: string; ref: string };
    const trashRes = await context.request.delete(`${origin}/api/v1/tasks/${trashedTask.id}`, {
      headers: { Origin: origin },
    });
    await expect(trashRes).toBeOK();

    await page.goto('/tasks?view=list');
    // Each List row is a single <li class="swipeable-row tasks-row tasks-row-swipe"> element.
    const row = (ref: string) => page.locator(`li.tasks-row[data-testid="tasks-row-${ref}"]`);
    await expect(row(t1.ref)).toBeVisible();
    await expect(row(t2.ref)).toBeVisible();
    await expect(row(t3.ref)).toBeVisible();
    await expect(row(recurring.ref)).toBeVisible();

    // Symmetric 24px edge bezel exclusion: touches starting within 24px of left or right edge do not open trays.
    await touchSwipe(page, row(t1.ref), { startX: 12, dx: 150 });
    await expect(row(t1.ref)).not.toHaveAttribute('data-swipe-open', /.*/);
    await touchSwipe(page, row(t1.ref), { startX: 378, dx: -150 });
    await expect(row(t1.ref)).not.toHaveAttribute('data-swipe-open', /.*/);

    // Partial left swipe reveals Snooze (inner) + Trash (outer-edge) with opaque phone foreground.
    await touchSwipe(page, row(t1.ref), { startX: 310, dx: -110 });
    await expect(row(t1.ref)).toHaveAttribute('data-swipe-open', 'left');
    await expect(row(t1.ref).locator('.swipeable-row-action')).toHaveCount(2);
    expect(await isOpaqueBackground(row(t1.ref).locator('> .swipeable-row-foreground'))).toBe(true);
    const snoozeBtn = row(t1.ref).getByTestId(`tasks-swipe-snooze-${t1.ref}`);
    const trashBtn = row(t1.ref).getByTestId(`tasks-swipe-trash-${t1.ref}`);
    await expect(snoozeBtn).toBeVisible();
    await expect(trashBtn).toBeVisible();
    await expect(snoozeBtn).toHaveAttribute('data-outer-secondary', 'true');
    await expect(trashBtn).toHaveAttribute('data-outer-primary', 'true');

    // Single-open-row coordination across sections: opening t3 closes t1.
    await touchSwipe(page, row(t3.ref), { startX: 310, dx: -110 });
    await expect(row(t3.ref)).toHaveAttribute('data-swipe-open', 'left');
    await expect(row(t1.ref)).not.toHaveAttribute('data-swipe-open', /.*/);

    // Tap Snooze -> opens TaskSnoozeDialog; selecting Tomorrow snoozes the task cleanly.
    await row(t3.ref).getByTestId(`tasks-swipe-snooze-${t3.ref}`).click();
    const snoozeDialog = page.getByTestId('task-snooze-dialog');
    await expect(snoozeDialog).toBeVisible();
    await snoozeDialog.getByRole('button', { name: /Tomorrow/ }).click();
    await expect(snoozeDialog).toBeHidden();
    await expect(page.getByTestId('toast').filter({ hasText: `Snoozed ${t3.ref}` })).toBeVisible();

    // Failed removing Trash swipe restores the row cleanly instead of leaving a blank gap.
    const deleteURL = (url: URL) => url.pathname === `/api/v1/tasks/${t1.id}`;
    await page.route(deleteURL, async (route) => {
      if (route.request().method() === 'DELETE') {
        await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' });
        return;
      }
      await route.continue();
    });
    try {
      await touchSwipe(page, row(t1.ref), { startX: 340, dx: -290 });
      await expect(page.getByTestId('toast').filter({ hasText: 'Could not delete task' })).toBeVisible();
      await expect(row(t1.ref)).toBeVisible();
      await expect(row(t1.ref)).toHaveAttribute('data-swipe-state', 'idle');
      await expect(row(t1.ref)).not.toHaveAttribute('data-swipe-open', /.*/);
    } finally {
      await page.unroute(deleteURL);
    }

    // Full left swipe commits outer-edge Trash with canonical 8s Undo toast; Undo restores the task.
    await touchSwipe(page, row(t1.ref), { startX: 340, dx: -290 });
    await expect(row(t1.ref)).toHaveCount(0);
    const trashToast = page
      .locator('[data-testid="toast"]:not([data-ending-style])')
      .filter({ hasText: 'Moved "Draft roadmap memo" to Trash' });
    await expect(trashToast).toBeVisible();
    await trashToast.getByRole('button', { name: 'Undo' }).click();
    await expect(row(t1.ref)).toBeVisible();

    // Full right swipe in List (groupBy=column, Done collapsed) removes both normal & recurring tasks into Done.
    await touchSwipe(page, row(t1.ref), { startX: 50, dx: 290 });
    await expect(row(t1.ref)).toHaveCount(0);
    await expect(
      page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: `Checked off ${t1.ref}` }),
    ).toBeVisible();

    await touchSwipe(page, row(recurring.ref), { startX: 50, dx: 290 });
    await expect(row(recurring.ref)).toHaveCount(0);
    await expect(
      page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: `Checked off ${recurring.ref}` }),
    ).toBeVisible();

    // Expand Done -> both completed tasks appear (recurring shows "Back ..."); right swipe Reopen works in-place.
    await page.getByTestId('tasks-list-done-toggle').click();
    await expect(row(t1.ref)).toBeVisible();
    await expect(row(t1.ref)).toHaveAttribute('data-done', 'true');
    await expect(row(recurring.ref)).toBeVisible();
    await expect(row(recurring.ref).getByTestId(`task-back-${recurring.ref}`)).toContainText('Back ');

    await touchSwipe(page, row(t1.ref), { startX: 50, dx: 290 });
    await expect(row(t1.ref)).toBeVisible();
    await expect(row(t1.ref)).not.toHaveAttribute('data-done', 'true');

    // Group by None -> right swipe Complete keeps row visible in-place (struck through).
    await page.getByTestId('tasks-list-group-by').selectOption('none');
    await expect(row(t1.ref)).toBeVisible();
    await touchSwipe(page, row(t1.ref), { startX: 50, dx: 290 });
    await expect(row(t1.ref)).toBeVisible();
    await expect(row(t1.ref)).toHaveAttribute('data-done', 'true');

    // Opening t2 dialog: Subtasks inside Task dialog remain swipe-free.
    await row(t2.ref).click();
    const subtasksList = page.getByTestId('task-dialog-subtasks');
    await expect(subtasksList).toBeVisible();
    await expect(subtasksList.locator('.swipeable-row')).toHaveCount(0);
    await page.keyboard.press('Escape');

    // Archive and Trash views remain completely swipe-free.
    await page.goto('/tasks?view=archive');
    await expect(page.getByText('Old archived task')).toBeVisible();
    await expect(page.locator('.swipeable-row')).toHaveCount(0);

    await page.goto('/tasks?view=trash');
    await expect(page.getByText('Already trashed task')).toBeVisible();
    await expect(page.locator('.swipeable-row')).toHaveCount(0);
  });

  test('Today and Upcoming views support Complete/Reopen, Snooze, and outer-edge Trash + Undo', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    const cols = await getColumns(context, origin);
    const inboxCol = cols.find((c) => c.role === 'inbox')!;

    const dueToday = (await post(context, origin, '/tasks', {
      title: 'Send invoice today',
      column_id: inboxCol.id,
      due_date: localISO(0),
    })) as { id: string; ref: string };
    const upcomingTask = (await post(context, origin, '/tasks', {
      title: 'Renew SSL cert next week',
      column_id: inboxCol.id,
      start_date: localISO(4),
    })) as { id: string; ref: string };

    // Today view: right-swipe Complete stays visible in-place (crossed out), Reopen unchecks it.
    await page.goto('/tasks?view=today');
    const todayRow = page.locator(`li.tasks-row[data-testid="tasks-row-${dueToday.ref}"]`);
    await expect(todayRow).toBeVisible();

    await touchSwipe(page, todayRow, { startX: 50, dx: 290 });
    await expect(todayRow).toBeVisible();
    await expect(todayRow).toHaveAttribute('data-done', 'true');

    await touchSwipe(page, todayRow, { startX: 50, dx: 290 });
    await expect(todayRow).toBeVisible();
    await expect(todayRow).not.toHaveAttribute('data-done', 'true');

    // Today view: partial left swipe opens Snooze + Trash; tap Snooze opens dialog.
    await touchSwipe(page, todayRow, { startX: 310, dx: -110 });
    await expect(todayRow).toHaveAttribute('data-swipe-open', 'left');
    await todayRow.getByTestId(`tasks-swipe-snooze-${dueToday.ref}`).click();
    await expect(page.getByTestId('task-snooze-dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('task-snooze-dialog')).toBeHidden();

    // Today view: full left swipe commits outer-edge Trash + Undo restores it.
    await touchSwipe(page, todayRow, { startX: 340, dx: -290 });
    await expect(todayRow).toHaveCount(0);
    const todayTrashToast = page
      .locator('[data-testid="toast"]:not([data-ending-style])')
      .filter({ hasText: 'Moved "Send invoice today" to Trash' });
    await expect(todayTrashToast).toBeVisible();
    await todayTrashToast.getByRole('button', { name: 'Undo' }).click();
    await expect(todayRow).toBeVisible();

    // Upcoming view: right-swipe Complete removes the non-recurring task immediately + Undo restores it.
    await page.goto('/tasks?view=upcoming');
    const upcomingRow = page.locator(`li.tasks-row[data-testid="tasks-row-${upcomingTask.ref}"]`);
    await expect(upcomingRow).toBeVisible();

    await touchSwipe(page, upcomingRow, { startX: 50, dx: 290 });
    await expect(upcomingRow).toHaveCount(0);
    const upcomingDoneToast = page
      .locator('[data-testid="toast"]:not([data-ending-style])')
      .filter({ hasText: `Checked off ${upcomingTask.ref}` });
    await expect(upcomingDoneToast).toBeVisible();
    await upcomingDoneToast.getByRole('button', { name: 'Undo' }).click();
    await expect(upcomingRow).toBeVisible();

    // Upcoming view: full left swipe commits Trash + Undo restores it.
    await touchSwipe(page, upcomingRow, { startX: 340, dx: -290 });
    await expect(upcomingRow).toHaveCount(0);
    const upcomingTrashToast = page
      .locator('[data-testid="toast"]:not([data-ending-style])')
      .filter({ hasText: 'Moved "Renew SSL cert next week" to Trash' });
    await expect(upcomingTrashToast).toBeVisible();
    await upcomingTrashToast.getByRole('button', { name: 'Undo' }).click();
    await expect(upcomingRow).toBeVisible();
  });
});

test.describe('Touch tablet (1024x768) Tasks + Workbench swipes, Surface styles, multi-select, and mouse safety', () => {
  test.use({ viewport: { width: 1024, height: 768 }, hasTouch: true });

  test('Tasks Board stays swipe-free; multi-select disables swipes; selected & default List rows keep opaque foreground across all 6 Surface×theme combos while mouse stays unaffected', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    await setPreferences(context, origin, { surface: 'inset', mode: 'light' });
    const cols = await getColumns(context, origin);
    const inboxCol = cols.find((c) => c.role === 'inbox')!;

    const task = (await post(context, origin, '/tasks', {
      title: 'Audit Surface framing',
      column_id: inboxCol.id,
    })) as { id: string; ref: string };
    const sibling = (await post(context, origin, '/tasks', {
      title: 'Sibling task for selection check',
      column_id: inboxCol.id,
    })) as { id: string; ref: string };

    // Kanban Board must stay completely swipe-free.
    await page.goto('/tasks?view=board');
    await expect(page.getByTestId(`task-card-${task.ref}`)).toBeVisible();
    await expect(page.locator('.swipeable-row')).toHaveCount(0);

    // Switch to List view.
    await page.goto('/tasks?view=list');
    const row = page.locator(`li.tasks-row[data-testid="tasks-row-${task.ref}"]`);
    const siblingRow = page.locator(`li.tasks-row[data-testid="tasks-row-${sibling.ref}"]`);
    const foreground = row.locator('> .swipeable-row-foreground');
    await expect(row).toBeVisible();
    await expect(siblingRow).toBeVisible();

    // Mouse drag on the touch-capable tablet MUST NOT open any swipe tray.
    const box = await waitForBox(row);
    await page.mouse.move(box.x + box.width - 40, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 40, box.y + box.height / 2, { steps: 6 });
    await page.mouse.up();
    await expect(row).not.toHaveAttribute('data-swipe-open', /.*/);

    // Multi-select disables swipes cleanly until selection is cleared.
    await row.click();
    await siblingRow.click({ modifiers: ['Shift'] });
    await expect(row).toHaveAttribute('data-selected', 'true');
    await expect(siblingRow).toHaveAttribute('data-selected', 'true');
    await expect(row).toHaveAttribute('data-swipe-enabled', 'false');
    await touchSwipe(page, row, { startX: box.x + box.width - 40, dx: -110 });
    await expect(row).not.toHaveAttribute('data-swipe-open', /.*/);

    await page.keyboard.press('Escape');
    await expect(row).toHaveAttribute('data-swipe-enabled', 'true');

    // Verify default & selected row opaque foreground across all 6 Surface × Theme combinations.
    for (const { surface, mode } of ALL_SURFACE_MODES) {
      await setPreferences(context, origin, { surface, mode });
      await page.reload();
      await expect.poll(() => page.evaluate(() => document.documentElement.dataset.surface)).toBe(surface);
      await expect(row).toBeVisible();

      // Single-select the row so `[data-selected="true"]` is active while swipes remain enabled.
      await row.click();
      await expect(row).toHaveAttribute('data-selected', 'true');

      const rowBox = await waitForBox(row);
      await touchSwipe(page, row, { startX: rowBox.x + rowBox.width - 40, dx: -110 });
      await expect(row).toHaveAttribute('data-swipe-open', 'left');
      await expect(row.locator('.swipeable-row-action')).toHaveCount(2);
      expect(await isOpaqueBackground(foreground)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      // Tap foreground closes cleanly.
      const fgBox = await waitForBox(row);
      await page.touchscreen.tap(fgBox.x + 60, fgBox.y + fgBox.height / 2);
      await expect(row).not.toHaveAttribute('data-swipe-open', /.*/);
    }
  });

  test('Tablet Workbench Tasks panel supports Complete/Reopen, Snooze picker, outer-edge Trash + Undo, single-open-row, resize handle & opaque floating/docked Surface framing', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    await setPreferences(context, origin, { surface: 'inset', mode: 'light' });
    const cols = await getColumns(context, origin);
    const inboxCol = cols.find((c) => c.role === 'inbox')!;
    const todoCol = cols.find((c) => c.name === 'To Do')!;

    const wb1 = (await post(context, origin, '/tasks', {
      title: 'Workbench alpha task',
      column_id: inboxCol.id,
      due_date: localISO(0),
    })) as { id: string; ref: string };
    const wb2 = (await post(context, origin, '/tasks', {
      title: 'Workbench beta task',
      column_id: todoCol.id,
    })) as { id: string; ref: string };
    const wbUpcoming = (await post(context, origin, '/tasks', {
      title: 'Workbench future task',
      column_id: inboxCol.id,
      start_date: localISO(3),
    })) as { id: string; ref: string };

    await page.goto('/calendar?view=month');
    await page.getByTestId('workbench-toggle').click();
    const drawer = page.getByTestId('workbench-drawer');
    await expect(drawer).toBeVisible();

    const wbRow = (ref: string) => drawer.getByTestId(`workbench-task-row-${ref}`);
    const wbSwipe = (ref: string) =>
      wbRow(ref).locator('xpath=ancestor::div[@data-swipe-row-id][1]');
    await expect(wbRow(wb1.ref)).toBeVisible();
    await expect(wbRow(wb2.ref)).toBeVisible();

    // Mouse drag on a Workbench row must NOT open any swipe tray.
    const wb1Box = await waitForBox(wbRow(wb1.ref));
    await page.mouse.move(wb1Box.x + wb1Box.width - 36, wb1Box.y + wb1Box.height / 2);
    await page.mouse.down();
    await page.mouse.move(wb1Box.x + 36, wb1Box.y + wb1Box.height / 2, { steps: 6 });
    await page.mouse.up();
    await expect(wbSwipe(wb1.ref)).not.toHaveAttribute('data-swipe-open', /.*/);

    // Workbench resize handle still works cleanly without interference.
    const handle = page.getByTestId('workbench-resize-handle');
    const widthBefore = (await waitForBox(drawer)).width;
    await handle.focus();
    await page.keyboard.press('ArrowLeft');
    await expect.poll(async () => (await waitForBox(drawer)).width).toBeGreaterThan(widthBefore);

    // Partial left swipe reveals Snooze + outer-edge Trash; single-open-row closes wb1 when wb2 opens.
    const row1Box = await waitForBox(wbRow(wb1.ref));
    await touchSwipe(page, wbRow(wb1.ref), { startX: row1Box.x + row1Box.width - 40, dx: -110 });
    await expect(wbSwipe(wb1.ref)).toHaveAttribute('data-swipe-open', 'left');
    await expect(wbSwipe(wb1.ref).locator('.swipeable-row-action')).toHaveCount(2);
    await expect(wbSwipe(wb1.ref).getByTestId(`workbench-swipe-snooze-${wb1.ref}`)).toBeVisible();
    await expect(wbSwipe(wb1.ref).getByTestId(`workbench-swipe-trash-${wb1.ref}`)).toBeVisible();

    const row2Box = await waitForBox(wbRow(wb2.ref));
    await touchSwipe(page, wbRow(wb2.ref), { startX: row2Box.x + row2Box.width - 40, dx: -110 });
    await expect(wbSwipe(wb2.ref)).toHaveAttribute('data-swipe-open', 'left');
    await expect(wbSwipe(wb1.ref)).not.toHaveAttribute('data-swipe-open', /.*/);

    // Tap Snooze opens TaskSnoozeDialog.
    await wbSwipe(wb2.ref).getByTestId(`workbench-swipe-snooze-${wb2.ref}`).click();
    await expect(page.getByTestId('task-snooze-dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('task-snooze-dialog')).toBeHidden();

    // Outside tap closes an open Workbench row without activating the tapped row.
    const wb1ReopenBox = await waitForBox(wbRow(wb1.ref));
    await touchSwipe(page, wbRow(wb1.ref), { startX: wb1ReopenBox.x + wb1ReopenBox.width - 40, dx: -110 });
    await expect(wbSwipe(wb1.ref)).toHaveAttribute('data-swipe-open', 'left');
    await drawer.getByTestId('workbench-tasks-scope-label').tap();
    await expect(wbSwipe(wb1.ref)).not.toHaveAttribute('data-swipe-open', /.*/);

    // Full left swipe commits outer-edge Trash with canonical Undo toast -> Undo restores it.
    const row2TrashBox = await waitForBox(wbRow(wb2.ref));
    await touchSwipe(page, wbRow(wb2.ref), { startX: row2TrashBox.x + row2TrashBox.width - 36, dx: -260 });
    await expect(wbRow(wb2.ref)).toHaveCount(0);
    const wbTrashToast = page
      .locator('[data-testid="toast"]:not([data-ending-style])')
      .filter({ hasText: 'Moved "Workbench beta task" to Trash' });
    await expect(wbTrashToast).toBeVisible();
    await wbTrashToast.getByRole('button', { name: 'Undo' }).click();
    await expect(wbRow(wb2.ref)).toBeVisible();

    // Full right swipe in Columns scope removes the completed task immediately + Undo restores it.
    const row2DoneBox = await waitForBox(wbRow(wb2.ref));
    await touchSwipe(page, wbRow(wb2.ref), { startX: row2DoneBox.x + 24, dx: 260 });
    await expect(wbRow(wb2.ref)).toHaveCount(0);
    const wbDoneToast = page
      .locator('[data-testid="toast"]:not([data-ending-style])')
      .filter({ hasText: `Checked off ${wb2.ref}` });
    await expect(wbDoneToast).toBeVisible();
    await wbDoneToast.getByRole('button', { name: 'Undo' }).click();
    await expect(wbRow(wb2.ref)).toBeVisible();

    // Switch Workbench scope to Today: right-swipe Complete keeps row in-place, Reopen unchecks it.
    await page.getByTestId('workbench-tasks-filter-trigger').click();
    await page.getByTestId('workbench-filter-scope-today').click();
    await page.keyboard.press('Escape');
    await expect(wbRow(wb1.ref)).toBeVisible();
    const todayBox = await waitForBox(wbRow(wb1.ref));
    await touchSwipe(page, wbRow(wb1.ref), { startX: todayBox.x + 24, dx: 260 });
    await expect(wbRow(wb1.ref)).toBeVisible();
    await expect(wbRow(wb1.ref)).toHaveAttribute('data-done', 'true');
    await touchSwipe(page, wbRow(wb1.ref), { startX: todayBox.x + 24, dx: 260 });
    await expect(wbRow(wb1.ref)).not.toHaveAttribute('data-done', 'true');

    // Switch Workbench scope to Upcoming: right-swipe Complete removes future task + Undo restores it.
    await page.getByTestId('workbench-tasks-filter-trigger').click();
    await page.getByTestId('workbench-filter-scope-upcoming').click();
    await page.keyboard.press('Escape');
    await expect(wbRow(wbUpcoming.ref)).toBeVisible();
    const upBox = await waitForBox(wbRow(wbUpcoming.ref));
    await touchSwipe(page, wbRow(wbUpcoming.ref), { startX: upBox.x + 24, dx: 260 });
    await expect(wbRow(wbUpcoming.ref)).toHaveCount(0);
    const upToast = page
      .locator('[data-testid="toast"]:not([data-ending-style])')
      .filter({ hasText: `Checked off ${wbUpcoming.ref}` });
    await expect(upToast).toBeVisible();
    await upToast.getByRole('button', { name: 'Undo' }).click();
    await expect(wbRow(wbUpcoming.ref)).toBeVisible();

    // Switch back to Columns scope and verify opaque foreground across all 6 Surface × theme combos (floating).
    await page.getByTestId('workbench-tasks-filter-trigger').click();
    await page.getByTestId('workbench-filter-scope-columns').click();
    await page.keyboard.press('Escape');

    for (const { surface, mode } of ALL_SURFACE_MODES) {
      await setPreferences(context, origin, { surface, mode });
      await page.reload();
      await page.getByTestId('workbench-toggle').click();
      await expect(wbRow(wb1.ref)).toBeVisible();
      const box = await waitForBox(wbRow(wb1.ref));
      await touchSwipe(page, wbRow(wb1.ref), { startX: box.x + box.width - 40, dx: -110 });
      await expect(wbSwipe(wb1.ref)).toHaveAttribute('data-swipe-open', 'left');
      expect(await isOpaqueBackground(wbSwipe(wb1.ref).locator('> .swipeable-row-foreground'))).toBe(true);
      await drawer.getByTestId('workbench-tasks-scope-label').tap();
      await expect(wbSwipe(wb1.ref)).not.toHaveAttribute('data-swipe-open', /.*/);
    }

    // Also verify docked Workbench (>= 1440px) keeps opaque foreground across inset, hybrid, and flat.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByTestId('workbench-pin').click();
    await expect(drawer).toHaveAttribute('data-docked', 'true');
    for (const { surface, mode } of [
      { surface: 'inset', mode: 'light' },
      { surface: 'hybrid', mode: 'dark' },
      { surface: 'flat', mode: 'light' },
    ] as const) {
      await setPreferences(context, origin, { surface, mode });
      await page.reload();
      await expect(drawer).toHaveAttribute('data-docked', 'true');
      await expect(wbRow(wb1.ref)).toBeVisible();
      const box = await waitForBox(wbRow(wb1.ref));
      await touchSwipe(page, wbRow(wb1.ref), { startX: box.x + box.width - 40, dx: -110 });
      await expect(wbSwipe(wb1.ref)).toHaveAttribute('data-swipe-open', 'left');
      expect(await isOpaqueBackground(wbSwipe(wb1.ref).locator('> .swipeable-row-foreground'))).toBe(true);
      await drawer.getByTestId('workbench-tasks-scope-label').tap();
      await expect(wbSwipe(wb1.ref)).not.toHaveAttribute('data-swipe-open', /.*/);
    }
  });
});
