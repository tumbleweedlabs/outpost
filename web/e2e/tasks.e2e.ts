import { admin, expect, post, setPreferences, test } from './instance';

test.use({ preSeedAdmin: true });

function localISO(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

test('Tasks Board renders 4 default Columns, supports quick-add (c/n/+ New), check-off synced with Done, and live SSE Rail badge', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  // Navigate to Tasks via Alt+Shift+T from Mail, and confirm Rail badge is hidden at zero.
  await page.goto('/mail');
  const rail = page.getByTestId('navigation-rail');
  await expect(rail).toBeVisible();
  await expect(page.getByTestId('nav-tasks')).toBeVisible();
  await expect(page.getByTestId('header-new-primary')).toBeEnabled();
  await expect(rail.getByTestId('tasks-rail-dot')).toHaveCount(0);
  await expect(rail.getByTestId('tasks-rail-count')).toHaveCount(0);

  await page.keyboard.press('Alt+Shift+KeyT');
  await expect(page).toHaveURL(/\/tasks/);

  // Default 4 Columns appear in Board order: Inbox, To Do, In Progress, Done.
  const board = page.getByTestId('tasks-board');
  await expect(board.locator('.tasks-column-header h2')).toHaveText([
    'Inbox',
    'To Do',
    'In Progress',
    'Done',
  ]);

  // Sidebar holds Board, Today, Upcoming, Archive, Trash, and the bottom Tasks settings link.
  const sidebar = page.getByTestId('tasks-sidebar');
  await expect(sidebar.getByRole('button', { name: 'Board', exact: true })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'Today', exact: true })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'Upcoming', exact: true })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'Archive', exact: true })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'Trash', exact: true })).toBeVisible();
  await expect(page.getByTestId('tasks-settings-link')).toHaveAttribute('href', '/settings/tasks');

  // Story 7: pressing `c` focuses quick-add at the top of Inbox; Enter creates T-01 and stays open.
  await page.keyboard.press('c');
  const quickAdd = page.getByTestId('tasks-quick-add-input');
  await expect(quickAdd).toBeVisible();
  await expect(quickAdd).toBeFocused();
  await quickAdd.fill('Buy coffee beans');
  await quickAdd.press('Enter');

  const inboxCol = page.getByTestId('tasks-column-inbox');
  const doneCol = page.getByTestId('tasks-column-done');
  await expect(inboxCol.getByTestId('task-card-T-01')).toContainText('Buy coffee beans');
  await expect(inboxCol.getByTestId('task-card-T-01')).toContainText('T-01');
  await expect(quickAdd).toBeFocused();
  await quickAdd.press('Escape');
  await expect(quickAdd).toHaveCount(0);

  // Story 7: pressing `n` also focuses Inbox quick-add, and clicking + New does too.
  // Hold the POST until the input commits disabled so focus restoration after
  // re-enabling is exercised deterministically even on a fast machine.
  await page.keyboard.press('n');
  await expect(quickAdd).toBeFocused();
  await quickAdd.fill('Write weekly notes');
  let releaseCreate!: () => void;
  const createGate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  const tasksCreateURL = (url: URL) => url.pathname === '/api/v1/tasks';
  const createRoute = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    if (route.request().method() === 'POST') {
      await createGate;
    }
    await route.continue();
  };
  await page.route(tasksCreateURL, createRoute);
  try {
    await quickAdd.press('Enter');
    await expect(quickAdd).toBeDisabled();
    releaseCreate();
    await expect(inboxCol.getByTestId('task-card-T-02')).toContainText('Write weekly notes');
    await expect(quickAdd).toBeFocused();
  } finally {
    releaseCreate();
    await page.unroute(tasksCreateURL, createRoute);
  }
  await quickAdd.press('Escape');
  await expect(quickAdd).toHaveCount(0);

  await page.getByTestId('header-new-primary').click();
  await expect(quickAdd).toBeFocused();
  await quickAdd.press('Escape');
  await expect(quickAdd).toHaveCount(0);

  // Story 14 & Story 2: creating an overdue high-priority task via API updates Board and Rail badge via SSE.
  const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsRes).toBeOK();
  const cols = (await colsRes.json() as { items: { id: string; name: string }[] }).items;
  const todoCol = cols.find((c) => c.name === 'To Do')!;

  const createdDue = (await post(context, origin, '/tasks', {
    title: 'Renew passport',
    description: 'Bring two photos',
    column_id: todoCol.id,
    priority: 'high',
    due_date: localISO(-1),
  })) as { ref: string };
  expect(createdDue.ref).toBe('T-03');

  const todoColEl = page.getByTestId('tasks-column-to-do');
  const passportCard = todoColEl.getByTestId('task-card-T-03');
  await expect(passportCard).toBeVisible();
  await expect(passportCard.locator('.task-due')).toHaveAttribute('data-overdue', 'true');
  await expect(passportCard.locator('.task-priority')).toHaveText('!!');
  await expect(passportCard.getByLabel('Has a description')).toBeVisible();
  await expect(rail.getByTestId('tasks-rail-dot')).toBeVisible();
  await expect(rail.getByTestId('tasks-rail-count')).toHaveCount(0);

  // Story 17: checking off T-03 moves it from To Do to Done and clears the Rail badge; unchecking restores To Do.
  await passportCard.getByTestId('task-check-T-03').click();
  await expect(doneCol.getByTestId('task-card-T-03')).toBeVisible();
  await expect(todoColEl.getByTestId('task-card-T-03')).toHaveCount(0);
  await expect(rail.getByTestId('tasks-rail-dot')).toHaveCount(0);

  await doneCol.getByTestId('task-check-T-03').click();
  await expect(todoColEl.getByTestId('task-card-T-03')).toBeVisible();
  await expect(doneCol.getByTestId('task-card-T-03')).toHaveCount(0);
  await expect(rail.getByTestId('tasks-rail-dot')).toBeVisible();

  // Layout switcher switches cleanly to List view and Today view shows overdue task.
  await page.getByRole('radio', { name: 'List' }).click();
  await expect(page.getByTestId('tasks-list')).toContainText('Renew passport');
  await sidebar.getByRole('button', { name: /Today/ }).click();
  await expect(page.getByTestId('tasks-today')).toContainText('Overdue · 1');
  await expect(page.getByTestId('tasks-today')).toContainText('Renew passport');
});

test('Column management: + Column, double-click rename, menu reorder, protected Inbox/Done, and delete with card transfer', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  await page.goto('/tasks');
  const board = page.getByTestId('tasks-board');
  await expect(board.locator('.tasks-column-header h2')).toHaveText([
    'Inbox',
    'To Do',
    'In Progress',
    'Done',
  ]);

  // Story 10: + Column adds a new Column at the end of the Board.
  await page.getByTestId('tasks-add-column').click();
  const addColInput = page.getByTestId('tasks-add-column-input');
  await expect(addColInput).toBeFocused();
  await addColInput.fill('Review');
  await addColInput.press('Enter');
  await expect(board.locator('.tasks-column-header h2')).toHaveText([
    'Inbox',
    'To Do',
    'In Progress',
    'Done',
    'Review',
  ]);

  // Story 10 & 11: double-click Column name to rename (both custom and protected Inbox).
  await page.getByTestId('tasks-column-review').locator('h2').dblclick();
  const renameInput = page.getByTestId('tasks-column-rename-input');
  await expect(renameInput).toBeFocused();
  await renameInput.fill('QA Review');
  await renameInput.press('Enter');
  await expect(board.locator('.tasks-column-header h2')).toHaveText([
    'Inbox',
    'To Do',
    'In Progress',
    'Done',
    'QA Review',
  ]);

  await page.getByTestId('tasks-column-inbox').locator('h2').dblclick();
  await expect(renameInput).toBeFocused();
  await renameInput.fill('Triage');
  await renameInput.press('Enter');
  await expect(page.getByTestId('tasks-column-inbox').locator('h2')).toHaveText('Triage');

  // Column menu Rename keeps the inline input open and focused after the menu closes.
  await page.getByTestId('tasks-column-menu-done').click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await expect(renameInput).toBeFocused();
  await renameInput.fill('Completed');
  await renameInput.press('Enter');
  await expect(page.getByTestId('tasks-column-done').locator('h2')).toHaveText('Completed');

  // Story 10: reorder Column via its menu (Move left puts QA Review before Done).
  await page.getByTestId('tasks-column-menu-qa-review').click();
  await page.getByRole('menuitem', { name: 'Move left' }).click();
  await expect(board.locator('.tasks-column-header h2')).toHaveText([
    'Triage',
    'To Do',
    'In Progress',
    'QA Review',
    'Completed',
  ]);

  // Story 11 & 12: protected Inbox and Done menus have no Delete option.
  await page.getByTestId('tasks-column-menu-inbox').click();
  await expect(page.getByRole('menuitem', { name: 'Rename' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /Delete/ })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.getByTestId('tasks-column-menu-done').click();
  await expect(page.getByRole('menuitem', { name: 'Rename' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /Delete/ })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Add a card to QA Review, then delete QA Review with default transfer to Inbox (Triage).
  const qaCol = page.getByTestId('tasks-column-qa-review');
  await qaCol.getByRole('button', { name: 'Add a task to QA Review' }).click();
  const quickAdd = page.getByTestId('tasks-quick-add-input');
  await quickAdd.fill('Verify release checklist');
  await quickAdd.press('Enter');
  await quickAdd.press('Escape');
  await expect(qaCol.getByTestId('task-card-T-01')).toBeVisible();
  await expect(qaCol.getByTestId('tasks-column-count')).toHaveText('1');

  await page.getByTestId('tasks-column-menu-qa-review').click();
  await page.getByRole('menuitem', { name: 'Delete column…' }).click();
  const deleteDialog = page.getByTestId('tasks-delete-column-dialog');
  await expect(deleteDialog).toBeVisible();
  const transferSelect = deleteDialog.getByTestId('tasks-delete-column-transfer');
  // Destination defaults to Inbox (renamed Triage).
  await expect(transferSelect.locator('option:checked')).toHaveText('Triage');
  await deleteDialog.getByRole('button', { name: 'Delete column' }).click();
  await expect(deleteDialog).toHaveCount(0);

  await expect(board.locator('.tasks-column-header h2')).toHaveText([
    'Triage',
    'To Do',
    'In Progress',
    'Completed',
  ]);
  const inboxCol = page.getByTestId('tasks-column-inbox');
  await expect(inboxCol.getByTestId('task-card-T-01')).toBeVisible();
  await expect(inboxCol.getByTestId('tasks-column-count')).toHaveText('1');
});

test('Inline Card Subtasks (+N more, 2/7 done toggle, no internal scroll), parent cascade with Undo, and Subtask Rail badge', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { badge_mode: 'count' });

  // Seed one parent task (no due date) with 7 subtasks (2 due today/overdue).
  const parent = (await post(context, origin, '/tasks', {
    title: 'Launch beta',
  })) as { id: string; ref: string };
  expect(parent.ref).toBe('T-01');

  const subTitles = [
    { title: 'Subtask one', due_date: localISO(-1) },
    { title: 'Subtask two', due_date: localISO(0) },
    { title: 'Subtask three' },
    { title: 'Subtask four' },
    { title: 'Subtask five' },
    { title: 'Subtask six' },
    { title: 'Subtask seven' },
  ];
  for (const sub of subTitles) {
    await post(context, origin, '/tasks', {
      title: sub.title,
      parent_id: parent.id,
      ...(sub.due_date ? { due_date: sub.due_date } : {}),
    });
  }

  await page.goto('/tasks');
  const rail = page.getByTestId('navigation-rail');
  // Story 19: Subtask due dates count toward Rail badge independently of parent.
  await expect(rail.getByTestId('tasks-rail-count')).toHaveText('2');

  const inboxCol = page.getByTestId('tasks-column-inbox');
  const doneCol = page.getByTestId('tasks-column-done');
  const parentCard = inboxCol.getByTestId('task-card-T-01');
  await expect(parentCard).toBeVisible();

  // Story 15: shows first 5 open subtasks + "+2 more" and has no internal card scroll.
  await expect(parentCard.locator('.task-subtask')).toHaveCount(5);
  const moreBtn = parentCard.getByTestId('task-subtasks-more-T-01');
  await expect(moreBtn).toHaveText('+2 more');
  await moreBtn.click();
  await expect(parentCard.locator('.task-subtask')).toHaveCount(7);
  await expect(moreBtn).toHaveCount(0);

  const cardOverflow = await parentCard.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { overflowY: cs.overflowY, scrollDiff: el.scrollHeight - el.clientHeight };
  });
  expect(cardOverflow.overflowY).not.toBe('auto');
  expect(cardOverflow.overflowY).not.toBe('scroll');
  expect(cardOverflow.scrollDiff).toBeLessThanOrEqual(1);

  // Leaving the Board resets "+N more" expansion when returning.
  await page.getByTestId('tasks-sidebar').getByRole('button', { name: /Today/ }).click();
  await expect(page.getByTestId('tasks-today')).toContainText('Subtask one');
  await expect(page.getByTestId('tasks-today')).toContainText('Launch beta');
  await page.getByTestId('tasks-sidebar').getByRole('button', { name: 'Board', exact: true }).click();
  await expect(inboxCol.getByTestId('task-card-T-01').locator('.task-subtask')).toHaveCount(5);
  await expect(inboxCol.getByTestId('task-subtasks-more-T-01')).toHaveText('+2 more');

  // Check off 2 open subtasks (T-04 and T-05, no due dates) directly on the Card -> "2/7 done" toggle.
  await inboxCol.getByTestId('task-check-T-04').click();
  await inboxCol.getByTestId('task-check-T-05').click();
  const doneToggle = inboxCol.getByTestId('task-subtasks-done-T-01');
  await expect(doneToggle).toHaveText('2/7 done');
  await expect(inboxCol.getByTestId('task-card-T-01').locator('.task-subtask')).toHaveCount(5);
  await doneToggle.click();
  await expect(doneToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(inboxCol.getByTestId('task-card-T-01').locator('.task-subtask')).toHaveCount(7);
  await doneToggle.click();
  await expect(doneToggle).toHaveAttribute('aria-expanded', 'false');

  // Story 18: checking off parent cascades to the 5 remaining open subtasks, clears Rail badge,
  // and clicking Undo restores parent + those 5 subtasks while keeping the 2 previously-done subtasks done!
  await inboxCol.getByTestId('task-check-T-01').click();
  await expect(doneCol.getByTestId('task-card-T-01')).toBeVisible();
  await expect(doneCol.getByTestId('task-subtasks-done-T-01')).toHaveText('7/7 done');
  await expect(rail.getByTestId('tasks-rail-count')).toHaveCount(0);

  const toast = page.getByTestId('toast').filter({ hasText: 'Also checked off 5 subtasks' });
  await expect(toast).toBeVisible();
  await toast.getByRole('button', { name: 'Undo' }).click();

  await expect(inboxCol.getByTestId('task-card-T-01')).toBeVisible();
  await expect(inboxCol.getByTestId('task-subtasks-done-T-01')).toHaveText('2/7 done');
  await expect(rail.getByTestId('tasks-rail-count')).toHaveText('2');
});
