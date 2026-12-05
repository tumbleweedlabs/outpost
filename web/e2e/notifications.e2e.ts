import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { admin, connectLocalBridgeMailAccount, expect, post, test } from './instance';
import type { components } from '../src/api/schema';

function reminderPoll(page: Page) {
  return page.waitForResponse((response) => response.url().includes('/api/v1/calendar/reminders?') && response.ok());
}

async function advanceToReminder(page: Page, milliseconds: number) {
  await page.clock.fastForward(milliseconds);
  await page.clock.runFor(16_000);
}

test('keeps the Master Key banner inline while collecting routine Admin notices in the bell with per-device dismissal and phone fit', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await page.setViewportSize({ width: 1440, height: 900 });

  await page.goto('/drive');
  // Critical Admin Master Key backup notice remains inline, never hidden in the bell.
  await expect(page.getByTestId('master-key-notice')).toBeVisible();

  const bell = page.getByTestId('notification-bell');
  await expect(bell).toBeVisible();
  await expect(bell).toHaveAccessibleName('Notifications');
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);

  await bell.click();
  const popover = page.getByTestId('notifications-popover');
  await expect(popover).toBeVisible();
  await expect(popover.getByTestId('notifications-empty')).toContainText('All caught up');
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
  await expect(bell).toBeFocused();

  // Routine Admin insecure-HTTP notice appears in the bell instead of an inline banner.
  await page.route(origin + '/api/v1/meta', async (route) => {
    const upstream = await route.fetch();
    const json = await upstream.json() as Record<string, unknown>;
    await route.fulfill({ response: upstream, json: { ...json, insecure_http_warning: true } });
  });

  await page.reload();
  await expect(page.getByTestId('master-key-notice')).toBeVisible();
  await expect(page.getByTestId('insecure-http-notice')).toHaveCount(0);
  await expect(page.getByTestId('notification-bell-indicator')).toBeVisible();
  await expect(bell).toHaveAccessibleName('Notifications (1 active)');

  await bell.click();
  const adminGroup = popover.getByTestId('notifications-group-admin');
  await expect(adminGroup).toBeVisible();
  const httpItem = adminGroup.getByTestId('notification-insecure-http');
  await expect(httpItem).toContainText('Insecure HTTP');
  await httpItem.getByRole('link').click();
  await expect(page).toHaveURL(origin + '/admin/system');
  await expect(popover).toHaveCount(0);

  // Per-device dismissal clears the indicator and persists across reloads, with optional restore.
  await bell.click();
  await popover.getByRole('button', { name: 'Dismiss Insecure HTTP' }).click();
  await expect(popover.getByTestId('notifications-empty')).toContainText('All caught up');
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.reload();
  await expect(bell).toBeVisible();
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);

  await bell.click();
  await expect(popover.getByTestId('notifications-empty')).toBeVisible();
  await popover.getByRole('button', { name: 'Show dismissed (1)' }).click();
  await expect(popover.getByTestId('notification-insecure-http')).toBeVisible();
  await expect(page.getByTestId('notification-bell-indicator')).toBeVisible();
  await page.keyboard.press('Escape');

  // On a 390px phone viewport, both the bell button and popover stay within bounds with no sideways overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/calendar');
  await expect(bell).toBeVisible();
  const bellBox = (await bell.boundingBox())!;
  expect(bellBox.x).toBeGreaterThanOrEqual(0);
  expect(bellBox.x + bellBox.width).toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);

  await bell.click();
  await expect(popover).toBeVisible();
  const popBox = (await popover.boundingBox())!;
  expect(popBox.x).toBeGreaterThanOrEqual(0);
  expect(popBox.x + popBox.width).toBeLessThanOrEqual(390);
  await page.unroute(origin + '/api/v1/meta');
});

test('aggregates Mail reconnect errors, DAV sync errors, and storage warnings with direct navigation and escalation re-surfacing', async ({
  page,
  context,
  origin,
  dataDir,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const mailAccount = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Work' });

  // Configure a 1 MB threshold for Admin and write 900 KB (> 85% warning line).
  await post(context, origin, '/auth/step-up', { password: admin.password });
  const thresholdResp = await context.request.patch(origin + '/api/v1/admin/settings/storage/threshold', {
    headers: { Origin: origin },
    data: { threshold_bytes: 1_000_000 },
  });
  await expect(thresholdResp).toBeOK();
  const meResp = await context.request.get(origin + '/api/v1/me');
  const me = await meResp.json() as { username: string };
  const userRoot = join(dataDir, 'storage', 'users', me.username);
  await mkdir(join(userRoot, 'Files'), { recursive: true });
  await writeFile(join(userRoot, 'Files', 'archive.bin'), Buffer.alloc(900_000, 'a'));

  // Rotate the mail password so the real IMAP sync enters reauthorization_required.
  await fakeMail.setPassword(fakeMail.username, 'rotated-password');
  await post(context, origin, `/mail/accounts/${mailAccount.id}/sync`);

  // Expose one broken DAV/provider connection alongside one healthy and one actively syncing connection.
  await page.route(origin + '/api/v1/sync/connections*', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({
      status: 200,
      json: {
        items: [
          {
            id: 'conn_ok',
            kind: 'caldav',
            calendar_id: '',
            name: 'Healthy CalDAV',
            origin: 'https://caldav.example.test',
            state: 'ready',
            refreshable: true,
          },
          {
            id: 'conn_running',
            kind: 'caldav',
            calendar_id: '',
            name: 'Currently Syncing',
            origin: 'https://caldav.example.test',
            state: 'error',
            job_status: 'running',
            refreshable: true,
          },
          {
            id: 'conn_broken',
            kind: 'google',
            calendar_id: '',
            name: 'Google Calendar',
            origin: 'https://www.googleapis.com',
            state: 'reauthorization_required',
            detail: 'Provider revoked access',
            refreshable: false,
          },
        ],
      },
    });
  });

  await page.goto('/drive');
  const bell = page.getByTestId('notification-bell');
  const popover = page.getByTestId('notifications-popover');

  await expect(page.getByTestId('notification-bell-indicator')).toBeVisible({ timeout: 10_000 });
  await bell.click();

  // Grouped cleanly by type: Sync errors and Storage.
  const syncGroup = popover.getByTestId('notifications-group-sync');
  const storageGroup = popover.getByTestId('notifications-group-storage');
  await expect(syncGroup).toBeVisible();
  await expect(storageGroup).toBeVisible();

  await expect(syncGroup.getByTestId(`notification-mail-${mailAccount.id}`)).toContainText('Work');
  await expect(syncGroup.getByTestId('notification-sync-conn_broken')).toContainText('Google Calendar');
  await expect(syncGroup.getByTestId('notification-sync-conn_broken')).toContainText('Provider revoked access');
  await expect(syncGroup).not.toContainText('Healthy CalDAV');
  await expect(syncGroup).not.toContainText('Currently Syncing');

  await expect(storageGroup.getByTestId('notification-workspace-storage')).toContainText('approaching your storage threshold');
  await expect(storageGroup.getByTestId('notification-admin-storage')).toContainText('1 approaching');

  // Direct navigation from Mail reconnect alert opens the account's reconnect form.
  await syncGroup.getByTestId(`notification-mail-${mailAccount.id}`).getByRole('link').click();
  await expect(page).toHaveURL(new RegExp(`/settings/mail/${mailAccount.id}#reconnect-${mailAccount.id}$`));
  await expect(page.getByRole('form', { name: 'Reconnect Work' })).toBeVisible();

  // Direct navigation from DAV sync alert opens that connection's details page.
  await bell.click();
  await popover.getByTestId('notification-sync-conn_broken').getByRole('link').click();
  await expect(page).toHaveURL(origin + '/settings/calendar-contacts/conn_broken');

  // Dismiss workspace storage warning, reload to confirm it stays dismissed, then escalate to exceeded -> resurfaces!
  await bell.click();
  await popover.getByRole('button', { name: 'Dismiss Approaching storage threshold' }).click();
  await expect(popover.getByTestId('notification-workspace-storage')).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.reload();
  await bell.click();
  await expect(popover.getByTestId('notification-workspace-storage')).toHaveCount(0);
  await page.keyboard.press('Escape');

  await writeFile(join(userRoot, 'Files', 'archive.bin'), Buffer.alloc(1_050_000, 'a'));
  await bell.click();
  await expect(popover.getByTestId('notification-workspace-storage')).toContainText('reached your storage threshold', { timeout: 10_000 });

  // Dismiss all clears all active alerts and removes the indicator dot.
  await popover.getByRole('button', { name: 'Dismiss all' }).click();
  await expect(popover.getByTestId('notifications-empty')).toBeVisible();
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);

  await page.unroute(origin + '/api/v1/sync/connections*');
});

test('keeps live Calendar reminder toasts active while syncing unacknowledged reminders in the Notification Bell', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const first = await post<components['schemas']['CalendarEventDocument']>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Design review',
    start: '2027-03-10T10:00:00',
    timezone: 'UTC',
    alarm_offsets: [{ minutes_before: 15 }],
  });
  await post<components['schemas']['CalendarEventDocument']>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Dentist appointment',
    start: '2027-03-10T11:00:00',
    timezone: 'UTC',
    alarm_offsets: [{ minutes_before: 15 }],
  });

  await page.clock.install({ time: new Date('2027-03-10T09:44:00Z') });
  const initialPoll = reminderPoll(page);
  await page.goto('/settings/notifications');
  await initialPoll;

  const tray = page.getByRole('region', { name: 'Due Calendar reminders' });
  const bell = page.getByTestId('notification-bell');
  const popover = page.getByTestId('notifications-popover');

  await expect(tray).toBeHidden();
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);

  // First reminder fires: appears in BOTH live toast and Notification Bell.
  await advanceToReminder(page, 75_000);
  await expect(tray.getByRole('link', { name: first.summary })).toBeVisible();
  await expect(page.getByTestId('notification-bell-indicator')).toBeVisible();

  await bell.click();
  const calGroup = popover.getByTestId('notifications-group-calendar');
  await expect(calGroup).toBeVisible();
  const calItem = calGroup.getByTestId(`notification-calendar-${first.id}`);
  await expect(calItem).toContainText(first.summary);

  // Clicking the reminder in the bell opens the event in Calendar and acknowledges both bell and live toast.
  await calItem.getByRole('link').click();
  await expect(page).toHaveURL(/\/calendar/);
  const details = page.getByRole('dialog', { name: first.summary });
  await expect(details).toBeVisible();
  await expect(tray).toBeHidden();
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);
  await details.getByRole('button', { name: 'Close' }).click();

  // Second reminder fires one hour later: dismissing from the bell clears BOTH bell and live toast across reload.
  await advanceToReminder(page, 3_600_000);
  await expect(tray.getByRole('link', { name: 'Dentist appointment' })).toBeVisible();
  await expect(page.getByTestId('notification-bell-indicator')).toBeVisible();

  await bell.click();
  await popover.getByRole('button', { name: 'Dismiss Dentist appointment' }).click();
  await expect(popover.getByTestId('notifications-empty')).toBeVisible();
  await expect(tray).toBeHidden();
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);
  await page.keyboard.press('Escape');

  const reloadPoll = reminderPoll(page);
  await page.reload();
  await reloadPoll;
  await expect(tray).toBeHidden();
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);
});
