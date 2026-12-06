import type { BrowserContext, Locator, Page } from '@playwright/test';
import { admin, expect, post, test } from './instance';
import type { components } from '../src/api/schema';

type TaskResource = components['schemas']['TaskResource'];
type ColumnResource = components['schemas']['ColumnResource'];

test.use({ timezoneId: 'America/New_York' });

function zoneDateISO(offsetDays = 0): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const [y, m, d] = parts.split('-').map(Number) as [number, number, number];
  const utc = new Date(Date.UTC(y, m - 1, d + offsetDays));
  return utc.toISOString().slice(0, 10);
}

function dayOfWeekUTC(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/**
 * Picks a week start and adjacent days inside the same visible week as `today`
 * so Week-view assertions work on every weekday including Sunday and Saturday.
 */
function weekAnchors() {
  const today = zoneDateISO(0);
  const yesterday = zoneDateISO(-1);
  const tomorrow = zoneDateISO(1);
  const dow = dayOfWeekUTC(today);
  // On Sunday, Monday-start keeps Sat (yesterday) and Sun (today) in one week.
  // On Mon–Sat, Sunday-start keeps yesterday and today in one week.
  const weekStart: 'sunday' | 'monday' = dow === 0 ? 'monday' : 'sunday';
  // Pick two distinct days inside the same visible week for drag-to-snooze.
  const sameWeekOtherDay = dow === 0 || dow === 6 ? yesterday : tomorrow;
  return { today, yesterday, tomorrow, weekStart, sameWeekOtherDay };
}

async function setCalendarPrefs(
  context: BrowserContext,
  origin: string,
  patch: Record<string, unknown>,
) {
  const prefs = await context.request.get(origin + '/api/v1/me/preferences');
  await expect(prefs).toBeOK();
  await expect(
    await context.request.patch(origin + '/api/v1/me/preferences', {
      headers: { Origin: origin, 'If-Match': prefs.headers().etag! },
      data: patch,
    }),
  ).toBeOK();
}

async function readTask(context: BrowserContext, origin: string, id: string): Promise<TaskResource> {
  const resp = await context.request.get(origin + '/api/v1/tasks/' + id);
  await expect(resp).toBeOK();
  return (await resp.json()) as TaskResource;
}

async function minutePixels(dayCol: Locator): Promise<number> {
  const box = await dayCol.boundingBox();
  expect(box).not.toBeNull();
  return box!.height / 1440;
}

async function dragBy(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}

test('shows Tasks calendar across views at chip height, marks overdue in red, updates live, and obeys visibility toggles', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await post(context, origin, '/auth/setup', admin);
  const { today, yesterday, weekStart } = weekAnchors();
  await setCalendarPrefs(context, origin, {
    calendar_timezone: 'America/New_York',
    calendar_week_start: weekStart,
  });

  // Create a 1-hour Calendar event at 11:00–12:00 today for chip-height comparison.
  const cal = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  await post(context, origin, '/calendar/events', {
    calendar_id: cal.id,
    summary: 'Design review',
    start: `${today}T11:00:00`,
    end: `${today}T12:00:00`,
    timezone: 'America/New_York',
  });

  // Seed date-only, timed, overdue, undated parent + dated subtask, and trashed tasks.
  const dateOnly = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Pay rent',
    due_date: today,
  });
  const timed = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Call dentist',
    due_date: today,
    due_time: '10:00',
  });
  const overdue = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Renew passport',
    due_date: yesterday,
  });
  const undatedParent = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Plan trip',
  });
  const datedSubtask = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Book flights',
    parent_id: undatedParent.id,
    due_date: today,
  });
  const trashed = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Old discarded task',
    due_date: today,
  });
  await expect(
    await context.request.delete(origin + '/api/v1/tasks/' + trashed.id, {
      headers: { Origin: origin, 'If-Match': trashed.etag },
    }),
  ).toBeOK();

  const connected = page.waitForResponse(
    (response) => response.url() === origin + '/api/v1/events' && response.ok(),
  );
  await page.goto(`/calendar?view=week&date=${today}`);
  await connected;

  // Week view: date-only task and dated subtask sit in the all-day strip; timed task sits in today's time column.
  const allDayStrip = page.getByRole('region', { name: 'All-day and multi-day events' });
  const dateOnlyChip = allDayStrip.getByTestId(`calendar-task-${dateOnly.ref}`);
  const subtaskChip = allDayStrip.getByTestId(`calendar-task-${datedSubtask.ref}`);
  const overdueChip = allDayStrip.getByTestId(`calendar-task-${overdue.ref}`);
  await expect(dateOnlyChip).toBeVisible();
  await expect(subtaskChip).toBeVisible();
  await expect(overdueChip).toBeVisible();

  const todayCol = page.locator(`.calendar-time-column[data-calendar-day="${today}"]`);
  const timedChip = todayCol.getByTestId(`calendar-task-${timed.ref}`);
  await timedChip.scrollIntoViewIfNeeded();
  await expect(timedChip).toBeVisible();
  await expect(timedChip).toContainText('Call dentist');

  // Undated parent and trashed task must never appear on the Calendar.
  await expect(page.getByTestId(`calendar-task-${undatedParent.ref}`)).toHaveCount(0);
  await expect(page.getByTestId(`calendar-task-${trashed.ref}`)).toHaveCount(0);

  // Chip height parity: timed task matches date-only chip height and stays strictly shorter than the 1-hour meeting.
  const meetingEvent = todayCol.getByRole('button', { name: 'Design review' });
  await expect(meetingEvent).toBeVisible();
  const dateOnlyBox = (await dateOnlyChip.boundingBox())!;
  const timedBox = (await timedChip.boundingBox())!;
  const meetingBox = (await meetingEvent.boundingBox())!;
  expect(Math.abs(dateOnlyBox.height - timedBox.height)).toBeLessThanOrEqual(2);
  expect(timedBox.height).toBeLessThan(meetingBox.height - 15);

  // Overdue task renders on its own due day with destructive red styling (distinct from non-overdue tasks).
  await expect(overdueChip).toHaveAttribute('data-overdue', 'true');
  await expect(dateOnlyChip).not.toHaveAttribute('data-overdue', 'true');
  const overdueColor = await overdueChip.evaluate((el) => getComputedStyle(el).color);
  const normalColor = await dateOnlyChip.evaluate((el) => getComputedStyle(el).color);
  expect(overdueColor).not.toBe(normalColor);

  // Live SSE update: creating a due task via API appears on the Calendar without reload.
  const liveTask = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Send invoice',
    due_date: today,
  });
  await expect(allDayStrip.getByTestId(`calendar-task-${liveTask.ref}`)).toBeVisible();

  // Day view renders today's tasks (and keeps overdue task off today).
  await page.goto(`/calendar?view=day&date=${today}`);
  await expect(page.getByTestId(`calendar-task-${dateOnly.ref}`)).toBeVisible();
  await expect(page.getByTestId(`calendar-task-${timed.ref}`)).toBeVisible();
  await expect(page.getByTestId(`calendar-task-${overdue.ref}`)).toHaveCount(0);

  // Month view renders overdue on yesterday's cell and today's tasks on today's cell.
  await page.goto(`/calendar?view=month&date=${today}`);
  const todayCell = page.locator(`.calendar-month-day[data-calendar-day="${today}"]`);
  const yesterdayCell = page.locator(`.calendar-month-day[data-calendar-day="${yesterday}"]`);
  await expect(todayCell.getByTestId(`calendar-task-${dateOnly.ref}`)).toBeVisible();
  await expect(todayCell.getByTestId(`calendar-task-${timed.ref}`)).toBeVisible();
  await expect(yesterdayCell.getByTestId(`calendar-task-${overdue.ref}`)).toBeVisible();
  await expect(yesterdayCell.getByTestId(`calendar-task-${overdue.ref}`)).toHaveAttribute('data-overdue', 'true');

  // Agenda view shows tasks with Tasks calendar metadata (including subtask parent name).
  await page.goto(`/calendar?view=agenda&date=${yesterday}`);
  await expect(page.getByTestId(`calendar-task-${overdue.ref}`)).toBeVisible();
  await expect(page.getByTestId(`calendar-task-${dateOnly.ref}`)).toBeVisible();
  await expect(page.getByTestId(`calendar-task-${timed.ref}`)).toBeVisible();
  await expect(page.getByTestId(`calendar-task-${datedSubtask.ref}`)).toBeVisible();
  await expect(page.locator('.agenda-events').filter({ hasText: 'Book flights' })).toContainText('Plan trip');

  // Sidebar checkbox hides and restores Tasks on the grid.
  const fromApps = page.getByTestId('calendar-from-apps');
  const tasksCheckbox = fromApps.getByRole('checkbox', { name: 'Show Tasks', exact: true });
  await expect(tasksCheckbox).toBeChecked();
  await tasksCheckbox.click();
  await expect(tasksCheckbox).not.toBeChecked();
  await expect(page.getByTestId(`calendar-task-${dateOnly.ref}`)).toHaveCount(0);
  await tasksCheckbox.click();
  await expect(tasksCheckbox).toBeChecked();
  await expect(page.getByTestId(`calendar-task-${dateOnly.ref}`)).toBeVisible();

  // Turning Tasks off in Settings -> Calendar removes it from both sidebar and grid.
  await page.getByTestId('calendar-settings-link').click();
  await expect(page).toHaveURL(/\/settings\/calendar$/);
  const tasksSwitch = page.getByRole('switch', { name: 'Show Tasks calendar' });
  const savedOff = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok(),
  );
  await tasksSwitch.uncheck();
  await savedOff;

  await page.goto(`/calendar?view=agenda&date=${yesterday}`);
  await expect(page.getByTestId(`calendar-task-${dateOnly.ref}`)).toHaveCount(0);
  await expect(fromApps.getByRole('checkbox', { name: 'Show Tasks', exact: true })).toHaveCount(0);
});

test('checks off tasks in place with Undo, opens Task dialog over Calendar, and drags to snooze with Undo', async ({
  page,
  context,
  origin,
}) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await post(context, origin, '/auth/setup', admin);
  const { today, weekStart, sameWeekOtherDay } = weekAnchors();
  await setCalendarPrefs(context, origin, {
    calendar_timezone: 'America/New_York',
    calendar_week_start: weekStart,
  });

  // Put the timed task in a non-Inbox column so we can assert drag-to-snooze preserves its Column.
  const colsResp = await context.request.get(origin + '/api/v1/tasks/columns');
  await expect(colsResp).toBeOK();
  const cols = ((await colsResp.json()) as { items: ColumnResource[] }).items;
  const inProgress = cols.find((c) => c.name === 'In Progress') ?? cols[1]!;

  const allDayTask = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Prepare agenda',
    due_date: today,
  });
  const timedTask = await post<TaskResource>(context, origin, '/tasks', {
    title: 'Client check-in',
    due_date: today,
    due_time: '10:00',
    column_id: inProgress.id,
  });

  await page.goto(`/calendar?view=week&date=${today}`);
  const allDayStrip = page.getByRole('region', { name: 'All-day and multi-day events' });
  const allDayChip = allDayStrip.getByTestId(`calendar-task-${allDayTask.ref}`);
  await expect(allDayChip).toBeVisible();

  // 1. In-place check-off crosses out the finished-today task without removing it, and Undo restores it.
  const checkBox = page.getByTestId(`calendar-task-check-${allDayTask.ref}`);
  await checkBox.click();
  await expect(checkBox).toBeChecked();
  await expect(allDayChip).toHaveAttribute('data-done', 'true');
  const titleLine = await allDayChip.locator('.calendar-event-title').evaluate((el) => getComputedStyle(el).textDecorationLine);
  expect(titleLine).toContain('line-through');
  const checkToast = page.getByTestId('toast').filter({ hasText: `Checked off ${allDayTask.ref}` });
  await expect(checkToast).toBeVisible();
  await checkToast.getByRole('button', { name: 'Undo' }).click();
  await expect(checkBox).not.toBeChecked();
  await expect(allDayChip).not.toHaveAttribute('data-done', 'true');

  // 2. Clicking a task chip opens the Task dialog over Calendar; closing returns cleanly to Calendar.
  await allDayChip.getByRole('button', { name: 'Prepare agenda' }).click();
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(/\/calendar/);
  const titleInput = dialog.getByTestId('task-dialog-title');
  await expect(titleInput).toHaveValue('Prepare agenda');
  await titleInput.fill('Prepare board agenda');
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect(page).toHaveURL(/\/calendar/);
  await expect(allDayStrip.getByTestId(`calendar-task-${allDayTask.ref}`)).toContainText('Prepare board agenda');

  // 3. Drag-to-snooze timed task in Week view to another day and +90 minutes (10:00 -> 11:30).
  const sourceCol = page.locator(`.calendar-time-column[data-calendar-day="${today}"]`);
  const targetCol = page.locator(`.calendar-time-column[data-calendar-day="${sameWeekOtherDay}"]`);
  const timedChip = sourceCol.getByTestId(`calendar-task-${timedTask.ref}`);
  const minute = await minutePixels(sourceCol);
  // Scroll 08:30 to the top of the grid so both 10:00 and 11:30 sit comfortably inside the viewport.
  await page.locator('.calendar-time-scroll').evaluate((el, top) => { el.scrollTop = top; }, 8.5 * 60 * minute);
  await expect(timedChip).toBeVisible();
  await expect(timedChip).toHaveAttribute('data-draggable', 'true');

  const chipBox = (await timedChip.boundingBox())!;
  const targetBox = (await targetCol.boundingBox())!;
  const grab = { x: chipBox.x + chipBox.width * 0.65, y: chipBox.y + chipBox.height / 2 };
  await dragBy(page, grab, { x: targetBox.x + targetBox.width / 2, y: grab.y + 90 * minute });

  // Dropping snoozes without opening the Task dialog and shows an Undo toast.
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(targetCol.getByTestId(`calendar-task-${timedTask.ref}`)).toBeVisible();
  const snoozeToast = page.getByTestId('toast').filter({ hasText: `Snoozed ${timedTask.ref}` });
  await expect(snoozeToast).toBeVisible();

  await expect.poll(async () => {
    const t = await readTask(context, origin, timedTask.id);
    return `${t.due_date}|${t.due_time}|${t.scheduled_due_date}|${t.scheduled_due_time}|${t.column_id}`;
  }).toBe(`${sameWeekOtherDay}|11:30|${today}|10:00|${inProgress.id}`);

  // Clicking Undo restores the original due date and due time.
  await snoozeToast.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(async () => {
    const t = await readTask(context, origin, timedTask.id);
    return `${t.due_date}|${t.due_time}`;
  }).toBe(`${today}|10:00`);
  await expect(sourceCol.getByTestId(`calendar-task-${timedTask.ref}`)).toBeVisible();

  // 4. Drag-to-snooze date-only task across days inside the Week all-day strip.
  const allDayBox = (await allDayChip.boundingBox())!;
  const stripTargetColBox = (await targetCol.boundingBox())!;
  await dragBy(
    page,
    { x: allDayBox.x + allDayBox.width * 0.65, y: allDayBox.y + allDayBox.height / 2 },
    { x: stripTargetColBox.x + stripTargetColBox.width / 2, y: allDayBox.y + allDayBox.height / 2 },
  );
  await expect.poll(async () => {
    const t = await readTask(context, origin, allDayTask.id);
    return `${t.due_date}|${t.due_time ?? ''}`;
  }).toBe(`${sameWeekOtherDay}|`);

  // 5. Drag date-only task from the all-day strip down onto a timed slot (sets due_time),
  //    then drag it back up into the all-day strip (clears due_time).
  const movedAllDayChip = allDayStrip.getByTestId(`calendar-task-${allDayTask.ref}`);
  await expect(movedAllDayChip).toBeVisible();
  const movedAllDayBox = (await movedAllDayChip.boundingBox())!;
  const freshTargetColBox = (await targetCol.boundingBox())!;
  await dragBy(
    page,
    { x: movedAllDayBox.x + movedAllDayBox.width * 0.65, y: movedAllDayBox.y + movedAllDayBox.height / 2 },
    { x: freshTargetColBox.x + freshTargetColBox.width / 2, y: freshTargetColBox.y + 11 * 60 * minute },
  );
  await expect(targetCol.getByTestId(`calendar-task-${allDayTask.ref}`)).toBeVisible();
  await expect.poll(async () => {
    const t = await readTask(context, origin, allDayTask.id);
    return `${t.due_date}|${t.due_time ?? ''}`;
  }).toBe(`${sameWeekOtherDay}|11:00`);

  const nowTimedChip = targetCol.getByTestId(`calendar-task-${allDayTask.ref}`);
  const nowTimedBox = (await nowTimedChip.boundingBox())!;
  const stripBox = (await allDayStrip.boundingBox())!;
  await dragBy(
    page,
    { x: nowTimedBox.x + nowTimedBox.width * 0.65, y: nowTimedBox.y + nowTimedBox.height / 2 },
    { x: freshTargetColBox.x + freshTargetColBox.width / 2, y: stripBox.y + stripBox.height / 2 },
  );
  await expect(allDayStrip.getByTestId(`calendar-task-${allDayTask.ref}`)).toBeVisible();
  await expect.poll(async () => {
    const t = await readTask(context, origin, allDayTask.id);
    return `${t.due_date}|${t.due_time ?? ''}`;
  }).toBe(`${sameWeekOtherDay}|`);

  // 6. Drag-to-snooze timed task between days in Month view preserves its due_time.
  await page.goto(`/calendar?view=month&date=${today}`);
  const monthSource = page.locator(`.calendar-month-day[data-calendar-day="${today}"]`);
  const monthTarget = page.locator(`.calendar-month-day[data-calendar-day="${sameWeekOtherDay}"]`);
  const monthTimedChip = monthSource.getByTestId(`calendar-task-${timedTask.ref}`);
  await expect(monthTimedChip).toBeVisible();
  const mChipBox = (await monthTimedChip.boundingBox())!;
  const mTargetBox = (await monthTarget.boundingBox())!;
  await dragBy(
    page,
    { x: mChipBox.x + mChipBox.width * 0.65, y: mChipBox.y + mChipBox.height / 2 },
    { x: mTargetBox.x + mTargetBox.width / 2, y: mTargetBox.y + mTargetBox.height / 2 },
  );
  await expect(monthTarget.getByTestId(`calendar-task-${timedTask.ref}`)).toBeVisible();
  await expect.poll(async () => {
    const t = await readTask(context, origin, timedTask.id);
    return `${t.due_date}|${t.due_time}`;
  }).toBe(`${sameWeekOtherDay}|10:00`);
});
