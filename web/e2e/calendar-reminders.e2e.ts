import type { Page } from '@playwright/test';
import { expect, post, test } from './instance';
import type { components } from '../src/api/schema';

const admin = { email: 'admin@example.test', password: 'outpost smoke admin password' };

type TestNotification = EventTarget & { title: string };

declare global {
  interface Window {
    reminderTest: {
      permissionRequests: number;
      notifications: TestNotification[];
    };
  }
}

async function fakeDesktopNotifications(page: Page, result: 'granted' | 'denied' | 'unsupported') {
  await page.addInitScript((answer) => {
    window.reminderTest = { permissionRequests: 0, notifications: [] };
    class TestNotification extends EventTarget {
      static permission = sessionStorage.getItem('outpost.test.notifications.permission') ?? 'default';
      static requestPermission() {
        window.reminderTest.permissionRequests++;
        this.permission = answer;
        sessionStorage.setItem('outpost.test.notifications.permission', answer);
        return Promise.resolve(answer);
      }

      constructor(public title: string) {
        super();
        window.reminderTest.notifications.push(this);
      }

      onclick: ((event: Event) => void) | null = null;
      close() {
        this.dispatchEvent(new Event('close'));
      }
    }
    Object.defineProperty(window, 'Notification', {
      value: answer === 'unsupported' ? undefined : TestNotification,
      configurable: true,
    });
  }, result);
}

function notificationCounts(page: Page) {
  return page.evaluate(() => ({
    prompts: window.reminderTest.permissionRequests,
    alerts: window.reminderTest.notifications.map(({ title }) => title),
  }));
}

function reminderPoll(page: Page) {
  return page.waitForResponse((response) => response.url().includes('/api/v1/calendar/reminders?') && response.ok());
}

async function advanceToReminder(page: Page, milliseconds: number) {
  await page.clock.fastForward(milliseconds);
  // Playwright fast-forward fires each existing timer once. Run a full poll
  // period afterward in case the query had not yet scheduled its next timer.
  await page.clock.runFor(16_000);
}

test('edits Calendar alarms and links recurring toasts and desktop notifications to the due occurrence', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const series = await post<components['schemas']['CalendarEventDocument']>(context, origin, '/calendar/events', {
    calendar_id: calendar.id, summary: 'Studio reminder', start: '2027-03-09T10:00:00',
    timezone: 'UTC', recurrence: { frequency: 'daily', count: 4 },
  });
  await fakeDesktopNotifications(page, 'granted');
  await page.clock.install({ time: new Date('2027-03-10T09:44:00Z') });

  await page.goto('/calendar?view=agenda&date=2027-03-09');
  await page.getByRole('button', { name: series.summary, exact: true }).first().click();
  await page.getByRole('button', { name: 'Edit event' }).click();
  const scope = page.getByRole('dialog', { name: 'Edit recurring event' });
  await scope.getByRole('radio', { name: 'Entire series' }).check();
  await scope.getByRole('button', { name: 'Continue' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit series' });
  await editor.getByRole('button', { name: 'Add reminder' }).click();
  await editor.getByLabel('Minutes before start').fill('10');
  await editor.getByRole('button', { name: 'Add reminder' }).click();
  await editor.getByRole('button', { name: 'Remove reminder 1' }).click();
  await expect(editor.getByLabel('Minutes before start')).toHaveValue('15');
  await editor.getByRole('button', { name: 'Save series' }).click();
  await expect(editor).toBeHidden();
  const saved = await page.request.get('/api/v1/calendar/events/' + series.id);
  await expect(saved).toBeOK();
  expect(await saved.json()).toMatchObject({ alarm_offsets: [{ position: 1, minutes_before: 15 }] });

  const initialPoll = reminderPoll(page);
  await page.goto('/settings/notifications');
  await initialPoll;
  await expect(page.getByRole('switch', { name: 'Desktop notifications' })).not.toBeChecked();
  const reminderTray = page.getByRole('region', { name: 'Due Calendar reminders' });
  await expect(reminderTray).toBeHidden();
  await advanceToReminder(page, 75_000);
  await expect(reminderTray.getByRole('link', { name: series.summary })).toBeVisible();
  expect(await notificationCounts(page)).toEqual({ prompts: 0, alerts: [] });
  // A pending reminder beyond the usual two-minute overlap survives reload.
  await page.clock.fastForward(180_000);
  const reloadPoll = reminderPoll(page);
  await page.reload();
  await reloadPoll;
  await expect(reminderTray.getByRole('link', { name: series.summary })).toBeVisible();
  expect(await notificationCounts(page)).toEqual({ prompts: 0, alerts: [] });
  await reminderTray.getByRole('link', { name: series.summary }).click();
  const details = page.getByRole('dialog', { name: series.summary });
  await expect(details.locator('time').first()).toHaveAttribute('datetime', '2027-03-10T10:00:00Z');
  await details.getByRole('button', { name: 'Close' }).click();
  await expect(details).toBeHidden();

  await page.goto('/settings/notifications');
  const desktopSwitch = page.getByRole('region', { name: 'Calendar', exact: true }).getByRole('switch', { name: 'Desktop notifications' });
  await desktopSwitch.click();
  await expect(desktopSwitch).toBeChecked();
  expect(await notificationCounts(page)).toEqual({ prompts: 1, alerts: [] });
  await expect(reminderTray).toBeHidden();
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Calendar', exact: true }).click();
  // Advance to the next reminder while the Workspace stays open.
  await advanceToReminder(page, 86_400_000);
  await expect(reminderTray.getByRole('link', { name: series.summary })).toBeVisible();
  expect(await notificationCounts(page)).toEqual({ prompts: 1, alerts: [series.summary] });
  const clickDesktop = () => page.evaluate(() => {
    const notification = window.reminderTest.notifications[0]!;
    (notification as Notification).onclick?.call(notification as Notification, new Event('click', { cancelable: true }));
  });
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  const draft = page.getByRole('dialog', { name: 'New event' });
  await draft.getByLabel('Event title').fill('Unsaved draft');
  await clickDesktop();
  await expect(draft.getByLabel('Event title')).toHaveValue('Unsaved draft');
  await draft.getByRole('button', { name: 'Cancel' }).click();
  await expect(reminderTray.getByRole('link', { name: series.summary })).toBeVisible();
  await clickDesktop();
  await expect(details.locator('time').first()).toHaveAttribute('datetime', '2027-03-11T10:00:00Z');
  await details.getByRole('button', { name: 'Close' }).click();
  await expect(details).toBeHidden();

  const fetchedReminders = reminderPoll(page);
  await page.reload();
  await fetchedReminders;
  await expect(reminderTray).toBeHidden();
  expect(await notificationCounts(page)).toEqual({ prompts: 0, alerts: [] });
  await page.goto('/settings/notifications');
  await expect(desktopSwitch).toBeChecked();
  await desktopSwitch.click();
  await expect(desktopSwitch).not.toBeChecked();
  await expect(page.getByRole('region', { name: 'Calendar', exact: true }).getByRole('status')).toHaveText('Saved');
  await page.reload();
  await expect(desktopSwitch).not.toBeChecked();
  expect(await notificationCounts(page)).toEqual({ prompts: 0, alerts: [] });
});

for (const permission of ['denied', 'unsupported'] as const) {
  test('keeps Calendar toasts available with desktop notifications ' + permission, async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
    await post(context, origin, '/calendar/events', {
      calendar_id: calendar.id, summary: 'Water the plants', start: '2027-03-10T10:00:00', timezone: 'UTC',
      alarm_offsets: [{ minutes_before: 15 }],
    });
    await fakeDesktopNotifications(page, permission);
    await page.clock.install({ time: new Date('2027-03-10T09:44:00Z') });
    const initialPoll = reminderPoll(page);
    await page.goto('/settings/notifications');
    await initialPoll;
    const enable = page.getByRole('switch', { name: 'Desktop notifications' });
    if (permission === 'denied') {
      await enable.click();
      await expect(enable).toHaveAccessibleDescription(/Blocked by the browser\. To allow it/);
    } else {
      await expect(enable).toHaveAccessibleDescription(/can’t show desktop notifications/);
    }
    await expect(enable).toBeDisabled();
    await expect(enable).not.toBeChecked();
    await advanceToReminder(page, 75_000);
    const tray = page.getByRole('region', { name: 'Due Calendar reminders' });
    await expect(tray.getByRole('link', { name: 'Water the plants' })).toBeVisible();
    expect(await notificationCounts(page)).toEqual({ prompts: permission === 'denied' ? 1 : 0, alerts: [] });
    await tray.getByRole('button', { name: 'Dismiss reminder for Water the plants' }).click();
    await expect(tray).toBeHidden();
  });
}
