import { admin, expect, post, test } from './instance';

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
  await page.keyboard.press('n');
  await expect(quickAdd).toBeFocused();
  await quickAdd.fill('Write weekly notes');
  await quickAdd.press('Enter');
  await expect(inboxCol.getByTestId('task-card-T-02')).toContainText('Write weekly notes');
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
  await expect(rail.getByTestId('tasks-rail-count')).toHaveText('1');

  // Story 17: checking off T-03 moves it from To Do to Done and clears the Rail badge; unchecking restores To Do.
  await passportCard.getByTestId('task-check-T-03').click();
  await expect(doneCol.getByTestId('task-card-T-03')).toBeVisible();
  await expect(todoColEl.getByTestId('task-card-T-03')).toHaveCount(0);
  await expect(rail.getByTestId('tasks-rail-count')).toHaveCount(0);

  await doneCol.getByTestId('task-check-T-03').click();
  await expect(todoColEl.getByTestId('task-card-T-03')).toBeVisible();
  await expect(doneCol.getByTestId('task-card-T-03')).toHaveCount(0);
  await expect(rail.getByTestId('tasks-rail-count')).toHaveText('1');

  // Layout switcher switches cleanly to List view and Today view shows overdue task.
  await page.getByRole('radio', { name: 'List' }).click();
  await expect(page.getByTestId('tasks-list')).toContainText('Renew passport');
  await sidebar.getByRole('button', { name: /Today/ }).click();
  await expect(page.getByTestId('tasks-today')).toContainText('Overdue · 1');
  await expect(page.getByTestId('tasks-today')).toContainText('Renew passport');
});
