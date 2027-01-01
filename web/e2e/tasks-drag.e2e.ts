import { type Locator, type Page } from '@playwright/test';
import { admin, expect, post, test } from './instance';

test.use({ preSeedAdmin: true });

function localISO(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function centerOf(
  locator: Locator,
): Promise<{ x: number; y: number; box: { x: number; y: number; width: number; height: number } }> {
  const box = await locator.boundingBox();
  if (!box) throw new Error('Expected element to have a visible bounding box');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
}

/**
 * Starts a real Chromium HTML5 drag from `source` to `(targetX, targetY)` and
 * keeps the mouse button pressed so callers can inspect mid-drag indicators
 * (drop line, no-op suppression, armed nest slot) before releasing.
 */
/**
 * Moves the pointer during an already-active HTML5 drag. Headless Chromium can
 * skip synthesizing `dragover` for subsequent `mouse.move` calls once a drag
 * pauses for assertions, so we also dispatch a `dragover` at the new point.
 */
async function moveDragTo(page: Page, x: number, y: number) {
  await page.mouse.move(x, y, { steps: 4 });
  await page.evaluate(
    ({ x, y }) => {
      const target = document.elementFromPoint(x, y);
      if (!target) return;
      target.dispatchEvent(
        new DragEvent('dragover', { bubbles: true, cancelable: true, clientX: x, clientY: y }),
      );
    },
    { x, y },
  );
}

async function beginDragTo(page: Page, source: Locator, targetX: number, targetY: number) {
  const start = await centerOf(source);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  // Move past Chromium's drag threshold first, then glide to the target point.
  await page.mouse.move(start.x + 6, start.y + 6, { steps: 3 });
  await page.mouse.move(targetX, targetY, { steps: 10 });
}

test('Board Card drag-and-drop, flicker-free overlay drop line, no-op suppression, and Column header drag reorder (Stories 10, 23)', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = ((await colsRes.json()) as { items: { id: string; name: string; role?: string }[] })
    .items;
  const inboxCol = cols.find((c) => c.role === 'inbox')!;
  const todoCol = cols.find((c) => c.name === 'To Do')!;

  // New tasks prepend to the top of their Column, so Inbox order is [T-03, T-02, T-01].
  await post(context, origin, '/tasks', { title: 'Gamma task', column_id: inboxCol.id });
  await post(context, origin, '/tasks', { title: 'Beta task', column_id: inboxCol.id });
  await post(context, origin, '/tasks', { title: 'Alpha task', column_id: inboxCol.id });
  await post(context, origin, '/tasks', { title: 'Delta task', column_id: todoCol.id });

  await page.goto('/tasks');
  const board = page.getByTestId('tasks-board');
  const inbox = page.getByTestId('tasks-column-inbox');
  const todo = page.getByTestId('tasks-column-to-do');
  const done = page.getByTestId('tasks-column-done');

  await expect(inbox.locator('.task-card')).toHaveCount(3);
  await expect(inbox.locator('.task-card .task-number')).toHaveText(['T-03', 'T-02', 'T-01']);
  // Empty nest slot is not rendered on resting cards until a card drag starts.
  await expect(inbox.locator('.task-slot')).toHaveCount(0);

  const topCard = inbox.getByTestId('task-card-T-03');
  const midCard = inbox.getByTestId('task-card-T-02');
  const bottomCard = inbox.getByTestId('task-card-T-01');
  const todoCard = todo.getByTestId('task-card-T-04');

  // Start dragging topCard (T-03) over its own no-op boundary (upper quarter of T-02 -> before T-02):
  // Card fades and NO drop line renders for a no-op drop.
  const midBox = (await centerOf(midCard)).box;
  await beginDragTo(page, topCard, midBox.x + midBox.width / 2, midBox.y + 4);
  await expect(topCard).toHaveAttribute('data-dragging', 'true');
  await expect(inbox.locator('.task-card-wrap[data-drop-line]')).toHaveCount(0);

  // Move below bottomCard (T-01) midpoint: steady overlay drop line appears after T-01.
  const bottomBox = (await centerOf(bottomCard)).box;
  const midTopBefore = (await centerOf(midCard)).box.y;
  await moveDragTo(page, bottomBox.x + bottomBox.width / 2, bottomBox.y + bottomBox.height - 4);
  await expect(inbox.locator('.task-card-wrap[data-drop-line="after"]')).toHaveCount(1);
  // Overlay drop line does not shift other cards' vertical position.
  expect(Math.abs((await centerOf(midCard)).box.y - midTopBefore)).toBeLessThanOrEqual(1);

  await page.mouse.up();
  await expect(inbox.locator('.task-card .task-number')).toHaveText(['T-02', 'T-01', 'T-03']);

  // Drag T-02 across Columns into To Do above T-04.
  const todoBox = (await centerOf(todoCard)).box;
  await beginDragTo(
    page,
    inbox.getByTestId('task-card-T-02'),
    todoBox.x + todoBox.width / 2,
    todoBox.y + 4,
  );
  await expect(todo.locator('.task-card-wrap[data-drop-line="before"]')).toHaveCount(1);
  await page.mouse.up();

  await expect(todo.locator('.task-card .task-number')).toHaveText(['T-02', 'T-04']);
  await expect(inbox.locator('.task-card .task-number')).toHaveText(['T-01', 'T-03']);

  // Drag T-02 into empty Done column -> checks off T-02; Undo returns it to To Do unchecked.
  const doneCards = done.locator('.tasks-column-cards');
  const doneCenter = await centerOf(doneCards);
  await beginDragTo(page, todo.getByTestId('task-card-T-02'), doneCenter.x, doneCenter.y);
  await expect(doneCards).toHaveAttribute('data-drop-end', 'true');
  await page.mouse.up();

  await expect(done.getByTestId('task-card-T-02')).toHaveAttribute('data-done', 'true');
  const toast = page.getByTestId('toast').filter({ hasText: 'Checked off T-02' });
  await expect(toast).toBeVisible();
  await toast.getByRole('button', { name: 'Undo' }).click();
  await expect(todo.locator('.task-card .task-number')).toHaveText(['T-02', 'T-04']);
  await expect(todo.getByTestId('task-card-T-02')).not.toHaveAttribute('data-done', 'true');

  // Column header drag is suppressed while the column rename input is open.
  const inProgHeader = page.getByTestId('tasks-column-header-in-progress');
  const todoColBox = (await centerOf(todo)).box;
  await inProgHeader.locator('h2').dblclick();
  const renameInput = page.getByTestId('tasks-column-rename-input');
  await expect(renameInput).toBeVisible();
  await beginDragTo(page, renameInput, todoColBox.x + 16, todoColBox.y + 24);
  await expect(todo).not.toHaveAttribute('data-col-drop-edge', 'left');
  await page.mouse.up();
  await renameInput.press('Escape');
  await expect(renameInput).toHaveCount(0);
  await expect(board.locator('.tasks-column-header h2')).toHaveText([
    'Inbox',
    'To Do',
    'In Progress',
    'Done',
  ]);

  // Column header drag reorder: drag "In Progress" left of "To Do".
  await beginDragTo(page, inProgHeader, todoColBox.x + 16, todoColBox.y + 24);
  await expect(todo).toHaveAttribute('data-col-drop-edge', 'left');
  await page.mouse.up();

  await expect(board.locator('.tasks-column-header h2')).toHaveText([
    'Inbox',
    'In Progress',
    'To Do',
    'Done',
  ]);

  // Reload confirms both Card order and Column order persisted to the backend.
  await page.reload();
  await expect(page.getByTestId('tasks-board').locator('.tasks-column-header h2')).toHaveText([
    'Inbox',
    'In Progress',
    'To Do',
    'Done',
  ]);
  await expect(
    page.getByTestId('tasks-column-inbox').locator('.task-card .task-number'),
  ).toHaveText(['T-01', 'T-03']);
});

test('Half-second hover-to-nest with growing slot, reduced motion, Undo with Subtasks, and Subtask drag-out promote (Stories 24, 25)', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  const cols = ((await colsRes.json()) as { items: { id: string; name: string; role?: string }[] })
    .items;
  const inboxCol = cols.find((c) => c.role === 'inbox')!;

  // New tasks prepend to the top of Inbox, so initial order is [T-04, T-02, T-01].
  const parentA = (await post(context, origin, '/tasks', {
    title: 'Plan offsite',
    column_id: inboxCol.id,
  })) as { id: string; ref: string };
  const cardB = (await post(context, origin, '/tasks', {
    title: 'Book travel',
    column_id: inboxCol.id,
  })) as { id: string; ref: string };
  await post(context, origin, '/tasks', { title: 'Compare flights', parent_id: cardB.id });
  await post(context, origin, '/tasks', { title: 'Order snacks', column_id: inboxCol.id });

  await page.goto('/tasks');
  const inbox = page.getByTestId('tasks-column-inbox');
  const todo = page.getByTestId('tasks-column-to-do');

  await expect(inbox.locator('.task-card .task-number')).toHaveText(['T-04', 'T-02', 'T-01']);

  const cardT1 = inbox.getByTestId('task-card-T-01');
  const cardT2 = inbox.getByTestId('task-card-T-02');
  const cardT4 = inbox.getByTestId('task-card-T-04');

  await expect(cardT2.getByTestId('task-subtask-T-03')).toBeVisible();

  // Quick drag T-04 below T-01's lower edge reorders T-04 to the bottom without nesting.
  const boxT1 = (await centerOf(cardT1)).box;
  await beginDragTo(page, cardT4, boxT1.x + boxT1.width / 2, boxT1.y + boxT1.height - 4);
  await page.mouse.up();
  await expect(inbox.locator('.task-card .task-number')).toHaveText(['T-02', 'T-01', 'T-04']);

  // Hold T-02 over the middle of T-01 until half-second timer arms "Make subtask".
  const midT1 = await centerOf(cardT1);
  await beginDragTo(page, cardT2, midT1.x, midT1.y);
  await expect(cardT1).toHaveAttribute('data-armed', 'true');
  await expect(cardT1.getByTestId('task-nest-slot-T-01')).toContainText('Drop to make a subtask');

  // Moving away shrinks the slot back and disarms T-01.
  const boxT4 = (await centerOf(cardT4)).box;
  await moveDragTo(page, boxT4.x + boxT4.width / 2, boxT4.y + boxT4.height - 4);
  await expect(cardT1).not.toHaveAttribute('data-armed', 'true');

  // Hold back over T-01's middle until armed again, then drop to demote T-02 + its Subtask T-03.
  const midT1Again = await centerOf(cardT1);
  await moveDragTo(page, midT1Again.x, midT1Again.y);
  await expect(cardT1).toHaveAttribute('data-armed', 'true');
  await page.mouse.up();

  await expect(inbox.getByTestId('task-card-T-02')).toHaveCount(0);
  await expect(cardT1.getByTestId('task-subtask-T-02')).toBeVisible();
  await expect(cardT1.getByTestId('task-subtask-T-03')).toBeVisible();

  // Undo restores T-02 as top-level Card and moves T-03 back under T-02.
  const nestToast = page.getByTestId('toast').filter({
    hasText: `Made ${cardB.ref} a subtask of ${parentA.ref}`,
  });
  await expect(nestToast).toBeVisible();
  await nestToast.getByRole('button', { name: 'Undo' }).click();
  await expect(inbox.locator('.task-card .task-number')).toHaveText(['T-02', 'T-01', 'T-04']);
  await expect(inbox.getByTestId('task-card-T-02').getByTestId('task-subtask-T-03')).toBeVisible();
  await expect(cardT1.getByTestId('task-subtask-T-02')).toHaveCount(0);

  // Reduced motion: slot expands with no transition animation when prefers-reduced-motion: reduce.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const midReduced = await centerOf(cardT1);
  await beginDragTo(page, inbox.getByTestId('task-card-T-02'), midReduced.x, midReduced.y);
  await expect(cardT1).toHaveAttribute('data-armed', 'true');
  const transitionDuration = await cardT1
    .getByTestId('task-nest-slot-T-01')
    .evaluate((el) => getComputedStyle(el).transitionDuration);
  expect(transitionDuration).toBe('0s');
  await page.mouse.up();
  await expect(cardT1.getByTestId('task-subtask-T-02')).toBeVisible();

  // Story 25: An accidental tiny Subtask drag dropped back inside its own parent Card does not promote it.
  const parentBox = (await centerOf(cardT1)).box;
  await beginDragTo(
    page,
    cardT1.getByTestId('task-subtask-T-02'),
    parentBox.x + parentBox.width / 2,
    parentBox.y + 12,
  );
  await expect(inbox.locator('.task-card-wrap[data-drop-line]')).toHaveCount(0);
  await page.mouse.up();
  await expect(cardT1.getByTestId('task-subtask-T-02')).toBeVisible();
  await expect(inbox.getByTestId('task-card-T-02')).toHaveCount(0);

  // Story 25: Drag Subtask T-02 out onto the To Do Column to promote it to a top-level Task.
  const todoCenter = await centerOf(todo.locator('.tasks-column-cards'));
  await beginDragTo(page, cardT1.getByTestId('task-subtask-T-02'), todoCenter.x, todoCenter.y);
  await expect(todo.locator('.tasks-column-cards')).toHaveAttribute('data-drop-end', 'true');
  await page.mouse.up();

  await expect(todo.getByTestId('task-card-T-02')).toBeVisible();
  await expect(cardT1.getByTestId('task-subtask-T-02')).toHaveCount(0);
});

test('Keyboard Shift+Arrow moves, Make subtask of… / Make task menus, and polite aria-live announcements (Stories 25, 27)', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  const cols = ((await colsRes.json()) as { items: { id: string; name: string; role?: string }[] })
    .items;
  const inboxCol = cols.find((c) => c.role === 'inbox')!;

  // New tasks prepend to the top of Inbox -> [T-03, T-02, T-01].
  await post(context, origin, '/tasks', { title: 'Third task', column_id: inboxCol.id });
  await post(context, origin, '/tasks', { title: 'Second task', column_id: inboxCol.id });
  await post(context, origin, '/tasks', { title: 'First task', column_id: inboxCol.id });

  await page.goto('/tasks');
  const inbox = page.getByTestId('tasks-column-inbox');
  const todo = page.getByTestId('tasks-column-to-do');

  await expect(inbox.locator('.task-card .task-number')).toHaveText(['T-03', 'T-02', 'T-01']);

  // First ArrowDown selects T-03. Two back-to-back Shift+ArrowDown keydowns in the
  // same tick are guarded so only one move runs (no 412 conflict toast), leaving T-03
  // cleanly at position 2 of 3 with a polite live-region announcement.
  await page.keyboard.press('ArrowDown');
  await expect(inbox.getByTestId('task-card-T-03')).toHaveAttribute('data-selected', 'true');

  await page.evaluate(() => {
    const target = document.activeElement ?? window;
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true }),
    );
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true }),
    );
  });
  await expect(inbox.locator('.task-card .task-number')).toHaveText(['T-02', 'T-03', 'T-01']);
  await expect(inbox.getByTestId('task-card-T-03')).toHaveAttribute('data-selected', 'true');
  const liveRegion = page.locator('body > [role="status"][aria-live="polite"]');
  await expect(liveRegion).toContainText('Moved T-03 down to position 2 of 3 in Inbox');
  const kbToast = page.getByTestId('toast').filter({ hasText: 'Reordered T-03' });
  await expect(kbToast).toBeVisible();
  await expect(page.getByTestId('toast').filter({ hasText: 'Could not move task' })).toHaveCount(0);

  // A follow-up Shift+ArrowDown immediately after uses the updated ETag/order from cache
  // (no 412 conflict) to reach position 3 of 3, and Undo restores position 2.
  await page.keyboard.press('Shift+ArrowDown');
  await expect(inbox.locator('.task-card .task-number')).toHaveText(['T-02', 'T-01', 'T-03']);
  await expect(page.getByTestId('toast').filter({ hasText: 'Could not move task' })).toHaveCount(0);
  await expect(liveRegion).toContainText('Moved T-03 down to position 3 of 3 in Inbox');

  await kbToast.getByRole('button', { name: 'Undo' }).click();
  await expect(inbox.locator('.task-card .task-number')).toHaveText(['T-02', 'T-03', 'T-01']);
  await expect(liveRegion).toContainText('Undid move of T-03');
  await expect(inbox.getByTestId('task-card-T-03')).toHaveAttribute('data-selected', 'true');

  // Shift+ArrowRight moves T-03 into To Do and keeps it selected.
  await page.keyboard.press('Shift+ArrowRight');
  await expect(todo.getByTestId('task-card-T-03')).toBeVisible();
  await expect(todo.getByTestId('task-card-T-03')).toHaveAttribute('data-selected', 'true');
  await expect(liveRegion).toContainText('Moved T-03 to To Do');

  // Right-click T-01 -> "Make subtask of…" -> pick T-02.
  await inbox.getByTestId('task-card-T-01').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Make subtask of…' }).click();
  const nestDialog = page.getByTestId('tasks-make-subtask-dialog');
  await expect(nestDialog).toBeVisible();
  await nestDialog.getByTestId('tasks-make-subtask-option-T-02').click();
  await expect(nestDialog).toHaveCount(0);
  await expect(inbox.getByTestId('task-card-T-02').getByTestId('task-subtask-T-01')).toBeVisible();
  await expect(liveRegion).toContainText('Made T-01 a subtask of T-02');

  // Story 25: Right-click inline Subtask T-01 -> "Make task" promotes it below T-02 in Inbox.
  await inbox
    .getByTestId('task-card-T-02')
    .getByTestId('task-subtask-T-01')
    .click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Make task' }).click();
  await expect(inbox.locator('.task-card .task-number')).toHaveText(['T-02', 'T-01']);
  await expect(liveRegion).toContainText('Promoted T-01 to a task');
});

test('Keyboard Shift+Arrow suppresses overlapping moves while a move request is still in flight', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  const cols = ((await colsRes.json()) as { items: { id: string; name: string; role?: string }[] })
    .items;
  const inboxCol = cols.find((c) => c.role === 'inbox')!;

  await post(context, origin, '/tasks', { title: 'In-flight guard task', column_id: inboxCol.id });

  await page.goto('/tasks');
  const inbox = page.getByTestId('tasks-column-inbox');
  const todo = page.getByTestId('tasks-column-to-do');
  const inProgress = page.getByTestId('tasks-column-in-progress');
  const liveRegion = page.locator('body > [role="status"][aria-live="polite"]');

  await expect(inbox.getByTestId('task-card-T-01')).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(inbox.getByTestId('task-card-T-01')).toHaveAttribute('data-selected', 'true');

  let moveCount = 0;
  let notifyMoveStarted!: () => void;
  const moveStarted = new Promise<void>((resolve) => {
    notifyMoveStarted = resolve;
  });
  let releaseFirstMove!: () => void;
  const holdFirstMove = new Promise<void>((resolve) => {
    releaseFirstMove = resolve;
  });

  await page.route('**/api/v1/tasks/*/move*', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    moveCount += 1;
    if (moveCount === 1) {
      notifyMoveStarted();
      await holdFirstMove;
    }
    await route.continue();
  });

  try {
    await page.keyboard.press('Shift+ArrowRight');
    await moveStarted;
    await expect(todo.getByTestId('task-card-T-01')).toBeVisible();

    // A second Shift+ArrowRight while the first move request is still in flight
    // must be suppressed cleanly instead of issuing a conflicting move to In Progress.
    await page.keyboard.press('Shift+ArrowRight');
    expect(moveCount).toBe(1);
    await expect(inProgress.getByTestId('task-card-T-01')).toHaveCount(0);

    releaseFirstMove();
    await expect(liveRegion).toContainText('Moved T-01 to To Do');
    await expect(todo.getByTestId('task-card-T-01')).toBeVisible();
    await expect(todo.getByTestId('task-card-T-01')).toHaveAttribute('data-selected', 'true');
    await expect(inProgress.getByTestId('task-card-T-01')).toHaveCount(0);
    await expect(page.getByTestId('toast').filter({ hasText: 'Could not move task' })).toHaveCount(
      0,
    );
    expect(moveCount).toBe(1);
  } finally {
    releaseFirstMove();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

test('Keyboard Shift+Arrow pressed while an Undo save is in flight queues and runs once Undo settles (#1424)', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  const cols = ((await colsRes.json()) as { items: { id: string; name: string; role?: string }[] })
    .items;
  const inboxCol = cols.find((c) => c.role === 'inbox')!;

  // New tasks prepend to the top of Inbox -> [T-02, T-01].
  await post(context, origin, '/tasks', { title: 'Second task', column_id: inboxCol.id });
  await post(context, origin, '/tasks', { title: 'First task', column_id: inboxCol.id });

  await page.goto('/tasks');
  const inbox = page.getByTestId('tasks-column-inbox');
  const todo = page.getByTestId('tasks-column-to-do');
  const inProgress = page.getByTestId('tasks-column-in-progress');
  const liveRegion = page.locator('body > [role="status"][aria-live="polite"]');

  await expect(inbox.locator('.task-card .task-number')).toHaveText(['T-02', 'T-01']);

  // Select T-02 and move it down to position 2 of 2 in Inbox.
  await page.keyboard.press('ArrowDown');
  await expect(inbox.getByTestId('task-card-T-02')).toHaveAttribute('data-selected', 'true');
  await page.keyboard.press('Shift+ArrowDown');
  await expect(inbox.locator('.task-card .task-number')).toHaveText(['T-01', 'T-02']);
  await expect(liveRegion).toContainText('Moved T-02 down to position 2 of 2 in Inbox');
  const undoToast = page.getByTestId('toast').filter({ hasText: 'Reordered T-02' });
  await expect(undoToast).toBeVisible();

  // Hold the Undo move POST in flight so we can press Shift+ArrowRight while Undo is still saving.
  let postMoveCount = 0;
  let notifyUndoMoveStarted!: () => void;
  const undoMoveStarted = new Promise<void>((resolve) => {
    notifyUndoMoveStarted = resolve;
  });
  let releaseUndoMove!: () => void;
  const holdUndoMove = new Promise<void>((resolve) => {
    releaseUndoMove = resolve;
  });

  await page.route('**/api/v1/tasks/*/move*', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    postMoveCount += 1;
    if (postMoveCount === 1) {
      notifyUndoMoveStarted();
      await holdUndoMove;
    }
    await route.continue();
  });

  try {
    await undoToast.getByRole('button', { name: 'Undo' }).click();
    await undoMoveStarted;

    // Press Shift+ArrowRight twice while the Undo save is in flight:
    // the latest move queues cleanly (coalesced to 1 move, never issued concurrently).
    await page.keyboard.press('Shift+ArrowRight');
    await page.keyboard.press('Shift+ArrowRight');
    expect(postMoveCount).toBe(1);

    releaseUndoMove();

    // Once Undo settles, the queued Shift+ArrowRight executes once: T-02 moves to To Do
    // (not In Progress) with no 412 conflict toast and stays selected.
    await expect(todo.getByTestId('task-card-T-02')).toBeVisible();
    await expect(todo.getByTestId('task-card-T-02')).toHaveAttribute('data-selected', 'true');
    await expect(inProgress.getByTestId('task-card-T-02')).toHaveCount(0);
    await expect(liveRegion).toContainText('Moved T-02 to To Do');
    await expect(page.getByTestId('toast').filter({ hasText: 'Could not move task' })).toHaveCount(
      0,
    );
    await expect(page.getByTestId('toast').filter({ hasText: 'Could not undo move' })).toHaveCount(
      0,
    );
    expect(postMoveCount).toBe(2);
  } finally {
    releaseUndoMove();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

test('Keyboard Shift+Arrow queued during Undo is discarded when Undo fails or user switches away from Tasks (#1424)', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  const cols = ((await colsRes.json()) as { items: { id: string; name: string; role?: string }[] })
    .items;
  const inboxCol = cols.find((c) => c.role === 'inbox')!;

  await post(context, origin, '/tasks', { title: 'Second task', column_id: inboxCol.id });
  await post(context, origin, '/tasks', { title: 'First task', column_id: inboxCol.id });

  await page.goto('/tasks');
  const inbox = page.getByTestId('tasks-column-inbox');
  const todo = page.getByTestId('tasks-column-to-do');
  const liveRegion = page.locator('body > [role="status"][aria-live="polite"]');

  // 1. Failed Undo discards any queued Shift+Arrow move (never fires a follow-up move).
  await expect(inbox.locator('.task-card .task-number')).toHaveText(['T-02', 'T-01']);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Shift+ArrowDown');
  await expect(liveRegion).toContainText('Moved T-02 down to position 2 of 2 in Inbox');
  const firstToast = page.getByTestId('toast').filter({ hasText: 'Reordered T-02' });
  await expect(firstToast).toBeVisible();

  let failMoveCount = 0;
  let notifyFailUndoStarted!: () => void;
  const failUndoStarted = new Promise<void>((resolve) => {
    notifyFailUndoStarted = resolve;
  });
  let releaseFailUndo!: () => void;
  const holdFailUndo = new Promise<void>((resolve) => {
    releaseFailUndo = resolve;
  });

  await page.route('**/api/v1/tasks/*/move*', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    failMoveCount += 1;
    if (failMoveCount === 1) {
      notifyFailUndoStarted();
      await holdFailUndo;
    }
    await route.fulfill({
      status: 500,
      contentType: 'application/problem+json',
      body: JSON.stringify({ status: 500, code: 'internal_error', detail: 'simulated failure' }),
    });
  });

  try {
    await firstToast.getByRole('button', { name: 'Undo' }).click();
    await failUndoStarted;
    await page.keyboard.press('Shift+ArrowRight');
    releaseFailUndo();

    await expect(
      page.getByTestId('toast').filter({ hasText: 'Could not undo move' }),
    ).toBeVisible();
    // Both the neighbor-targeted undo and its fallback retry fail, and no Shift+ArrowRight move runs.
    await expect(todo.getByTestId('task-card-T-02')).toHaveCount(0);
    await expect(inbox.locator('.task-card .task-number')).toHaveText(['T-01', 'T-02']);
    expect(failMoveCount).toBe(2);
  } finally {
    releaseFailUndo();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }

  // 2. Switching away from Tasks (React <Activity> hide) while Undo is in flight clears the queued move
  // so returning to Tasks later does not unexpectedly move the card.
  await page.keyboard.press('Shift+ArrowUp');
  await expect(liveRegion).toContainText('Moved T-02 up to position 1 of 2 in Inbox');
  const secondToast = page.getByTestId('toast').filter({ hasText: 'Reordered T-02' });
  await expect(secondToast).toBeVisible();

  let switchMoveCount = 0;
  let notifySwitchUndoStarted!: () => void;
  const switchUndoStarted = new Promise<void>((resolve) => {
    notifySwitchUndoStarted = resolve;
  });
  let releaseSwitchUndo!: () => void;
  const holdSwitchUndo = new Promise<void>((resolve) => {
    releaseSwitchUndo = resolve;
  });

  await page.route('**/api/v1/tasks/*/move*', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    switchMoveCount += 1;
    if (switchMoveCount === 1) {
      notifySwitchUndoStarted();
      await holdSwitchUndo;
    }
    await route.continue();
  });

  try {
    await secondToast.getByRole('button', { name: 'Undo' }).click();
    await switchUndoStarted;
    await page.keyboard.press('Shift+ArrowRight');
    // Leave Tasks for Mail while Undo is still in flight, then let Undo settle before returning.
    await page.getByTestId('nav-mail').click();
    await expect(page).toHaveURL(/\/mail/);
    releaseSwitchUndo();
    await expect(liveRegion).toContainText('Undid move of T-02');

    // Returning to Tasks must keep T-02 in Inbox (queued Shift+ArrowRight was cleared on hide).
    await page.getByTestId('nav-tasks').click();
    await expect(page).toHaveURL(/\/tasks/);
    await expect(inbox.locator('.task-card .task-number')).toHaveText(['T-01', 'T-02']);
    await expect(todo.getByTestId('task-card-T-02')).toHaveCount(0);
    expect(switchMoveCount).toBe(1);
  } finally {
    releaseSwitchUndo();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

test('List view grouping/sorting persistence, row drag into collapsed Done, and phone <768px List-only view (Stories 26, 30, 89)', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  const cols = ((await colsRes.json()) as { items: { id: string; name: string; role?: string }[] })
    .items;
  const inboxCol = cols.find((c) => c.role === 'inbox')!;
  const todoCol = cols.find((c) => c.name === 'To Do')!;

  // New tasks prepend to the top of Inbox -> [T-02, T-01].
  await post(context, origin, '/tasks', {
    title: 'Low later',
    column_id: inboxCol.id,
    priority: 'low',
    due_date: localISO(10),
    tags: ['home'],
  });
  await post(context, origin, '/tasks', {
    title: 'Urgent overdue',
    column_id: inboxCol.id,
    priority: 'high',
    due_date: localISO(-1),
    tags: ['work'],
  });
  await post(context, origin, '/tasks', {
    title: 'Medium today',
    column_id: todoCol.id,
    priority: 'medium',
    due_date: localISO(0),
    tags: ['work'],
  });
  const finished = (await post(context, origin, '/tasks', {
    title: 'Already shipped',
    column_id: inboxCol.id,
  })) as { id: string };
  await post(context, origin, `/tasks/${finished.id}/complete`, {});

  await page.goto('/tasks');
  await page.getByRole('radio', { name: 'List' }).click();

  const list = page.getByTestId('tasks-list');
  await expect(list).toBeVisible();

  // Default: grouped by Column in Board order with Done collapsed.
  const doneToggle = list.getByTestId('tasks-list-done-toggle');
  await expect(doneToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(doneToggle).toContainText('Done · 1');
  await expect(list.getByTestId('tasks-row-T-04')).toHaveCount(0);

  // List row reorder within Inbox group: drag top row (T-02) below T-01.
  const inboxGroup = list.getByTestId('tasks-list-group-inbox');
  await expect(inboxGroup.locator('.tasks-row .task-number')).toHaveText(['T-02', 'T-01']);
  const row1Box = (await centerOf(inboxGroup.getByTestId('tasks-row-T-01'))).box;
  await beginDragTo(
    page,
    inboxGroup.getByTestId('tasks-row-T-02'),
    row1Box.x + row1Box.width / 2,
    row1Box.y + row1Box.height - 2,
  );
  await expect(inboxGroup.getByTestId('tasks-row-T-01')).toHaveAttribute('data-drop-line', 'after');
  await page.mouse.up();
  await expect(inboxGroup.locator('.tasks-row .task-number')).toHaveText(['T-01', 'T-02']);

  // Undo after List row reorder restores original order, then re-drag to keep flow.
  const listUndoToast = page.getByTestId('toast').filter({ hasText: 'Reordered T-02' });
  await expect(listUndoToast).toBeVisible();
  await listUndoToast.getByRole('button', { name: 'Undo' }).click();
  await expect(inboxGroup.locator('.tasks-row .task-number')).toHaveText(['T-02', 'T-01']);

  // Dragging across non-Done Column groups works even while sorted by Due date.
  const groupSelect = list.getByTestId('tasks-list-group-by');
  const sortSelect = list.getByTestId('tasks-list-sort-by');
  await sortSelect.selectOption('due');
  const todoGroup = list.getByTestId('tasks-list-group-to-do');
  const todoGroupCenter = await centerOf(todoGroup);
  await beginDragTo(
    page,
    inboxGroup.getByTestId('tasks-row-T-02'),
    todoGroupCenter.x,
    todoGroupCenter.y,
  );
  await page.mouse.up();
  await expect(todoGroup.getByTestId('tasks-row-T-02')).toBeVisible();
  await expect(inboxGroup.getByTestId('tasks-row-T-02')).toHaveCount(0);
  await sortSelect.selectOption('manual');

  // Story 26: Drag T-01 across groups into collapsed Done -> checks it off!
  const doneGroup = list.getByTestId('tasks-list-group-done');
  const doneCenter = await centerOf(doneGroup);
  await beginDragTo(page, inboxGroup.getByTestId('tasks-row-T-01'), doneCenter.x, doneCenter.y);
  await expect(doneGroup).toHaveAttribute('data-drop-end', 'true');
  await page.mouse.up();

  await expect(doneToggle).toContainText('Done · 2');
  await doneToggle.click();
  await expect(doneToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(doneGroup.getByTestId('tasks-row-T-01')).toHaveAttribute('data-done', 'true');

  // Story 30: Change Group by & Sort by and verify localStorage remembers them across reload.
  await groupSelect.selectOption('priority');
  await sortSelect.selectOption('due');
  await expect(list.locator('.tasks-group-heading').first()).toContainText('High · 1');
  await expect(list.locator('.tasks-group-heading').nth(1)).toContainText('Medium · 1');

  await page.reload();
  await expect(page.getByTestId('tasks-list-group-by')).toHaveValue('priority');
  await expect(page.getByTestId('tasks-list-sort-by')).toHaveValue('due');

  // Verify remaining group-by options: due, tag, and none (flat list).
  await page.getByTestId('tasks-list-group-by').selectOption('due');
  await expect(list.locator('.tasks-group-heading').first()).toContainText('Overdue · 1');
  await page.getByTestId('tasks-list-group-by').selectOption('tag');
  await expect(list.locator('.tasks-group-heading').first()).toContainText('#work · 2');
  await page.getByTestId('tasks-list-group-by').selectOption('none');
  await expect(list.locator('.tasks-group-heading')).toHaveCount(0);

  // Story 89: Phone (<768px) defaults to List-only view, hides Columns/List switch, opens full-screen dialog.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/tasks');
  await expect(page.getByTestId('tasks-list')).toBeVisible();
  await expect(page.getByTestId('tasks-board')).toHaveCount(0);
  await expect(page.getByRole('radiogroup', { name: 'Layout' })).toHaveCount(0);

  // Tapping a row opens the full-screen task dialog.
  await page.getByTestId('tasks-row-T-02').click();
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();
  const dialogBox = (await centerOf(dialog)).box;
  expect(dialogBox.width).toBeGreaterThanOrEqual(380);
});
