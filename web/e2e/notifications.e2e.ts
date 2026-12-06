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

/**
 * Installs a deterministic PushManager stub so headless Chromium never contacts
 * Google FCM during tests while still exercising the real /sw.js registration,
 * VAPID fetch, subscription API, and Settings UI.
 */
async function installFakePushManager(page: Page, endpoint: string) {
  await page.addInitScript(({ subEndpoint }) => {
    const decodeB64URL = (s: string) => {
      const pad = '='.repeat((4 - (s.length % 4)) % 4);
      const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
      const out = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
      return out.buffer;
    };
    // Valid uncompressed P-256 point + 16-byte auth secret (RFC 8291 Appendix A).
    const p256dhBuf = decodeB64URL('BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4');
    const authBuf = decodeB64URL('BTBZMqHH6r4Tts7J_aSIgg');

    // In chromium-headless-shell on macOS, Notification.permission defaults to
    // 'denied' even when Playwright grants permissions. Mirror a normal browser
    // starting in 'default' and granting when the User flips the switch.
    const permKey = '__outpost_test_notif_perm';
    const NativeNotification = window.Notification;
    if (NativeNotification) {
      Object.defineProperty(NativeNotification, 'permission', {
        configurable: true,
        get: () => (sessionStorage.getItem(permKey) as NotificationPermission | null) ?? 'default',
      });
      NativeNotification.requestPermission = async () => {
        sessionStorage.setItem(permKey, 'granted');
        return 'granted';
      };
    }

    let activeSub: unknown = null;
    if (typeof PushManager !== 'undefined') {
      PushManager.prototype.getSubscription = async function () {
        return activeSub as PushSubscription | null;
      };
      PushManager.prototype.subscribe = async function (options?: PushSubscriptionOptionsInit) {
        const appKey = options?.applicationServerKey ?? null;
        const appKeyBuf = appKey instanceof ArrayBuffer
          ? appKey
          : ArrayBuffer.isView(appKey)
            ? appKey.buffer.slice(appKey.byteOffset, appKey.byteOffset + appKey.byteLength)
            : null;
        activeSub = {
          endpoint: subEndpoint,
          expirationTime: null,
          options: {
            userVisibleOnly: true,
            applicationServerKey: appKeyBuf,
          },
          getKey(name: PushEncryptionKeyName) {
            if (name === 'p256dh') return p256dhBuf.slice(0);
            if (name === 'auth') return authBuf.slice(0);
            return null;
          },
          unsubscribe: async () => {
            activeSub = null;
            return true;
          },
          toJSON() {
            return { endpoint: subEndpoint };
          },
        };
        return activeSub as PushSubscription;
      };
    }
  }, { subEndpoint: endpoint });
}

test.describe('Web Push', () => {
  test.use({ serviceWorkers: 'allow' });

  test('signs up a browser for Web Push from Settings, lists and removes it, cleans up on sign-out, and respects the Admin off-switch', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await context.grantPermissions(['notifications'], { origin });
  await installFakePushManager(page, 'https://fcm.googleapis.com/fcm/send/e2e-settings-browser');

  await page.goto('/settings/notifications');
  const browsersSection = page.getByTestId('push-browsers-section');
  await expect(browsersSection).toBeVisible();
  await expect(browsersSection.getByTestId('push-browsers-empty')).toBeVisible();

  // Turning on Calendar desktop notifications signs this browser up with no extra steps.
  const calSection = page.locator('#calendar-reminders');
  const calSwitch = calSection.getByRole('switch', { name: 'Desktop notifications' });
  await calSwitch.click();
  await expect(calSwitch).toBeChecked();

  const browserRows = browsersSection.getByTestId('push-browser-row');
  await expect(browserRows).toHaveCount(1);
  await expect(browserRows.first()).toContainText('This browser');

  // Persists across reload.
  await page.reload();
  await expect(browsersSection.getByTestId('push-browser-row')).toHaveCount(1);

  // Removing the browser deletes the sign-up.
  await browsersSection.getByRole('button', { name: /^Remove / }).click();
  await expect(browsersSection.getByTestId('push-browsers-empty')).toBeVisible();

  // Re-sign up this browser, then sign out -> sign-out removes this browser's sign-up.
  await browsersSection.getByRole('button', { name: 'Sign up this browser' }).click();
  await expect(browsersSection.getByTestId('push-browser-row')).toHaveCount(1);

  await page.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login/);

  await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
  await page.goto('/settings/notifications');
  await expect(page.getByTestId('push-browsers-empty')).toBeVisible();

  // Admin turns Web Push off -> Settings -> Notifications explains why and falls back to tab-open mode.
  await post(context, origin, '/auth/step-up', { password: admin.password });
  await page.goto('/admin/general');
  const adminWebPushSwitch = page.getByTestId('web-push-switch');
  await expect(adminWebPushSwitch).toBeChecked();
  await adminWebPushSwitch.click();
  await expect(adminWebPushSwitch).not.toBeChecked();
  await expect(page.getByTestId('web-push-enabled-row')).toContainText('Off. Desktop notifications work only while an Outpost tab is open.');

  await page.goto('/settings/notifications');
  await expect(page.getByTestId('web-push-disabled-notice')).toBeVisible();
  await expect(page.getByTestId('web-push-disabled-notice')).toContainText('turned off by your administrator');
});

test('delivers Web Push via CDP ServiceWorker.deliverPushMessage, opens target on click, skips duplicates on focused tab, and falls back when session expires', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await context.grantPermissions(['notifications'], { origin });
  await installFakePushManager(page, 'https://fcm.googleapis.com/fcm/send/e2e-cdp-browser');

  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const firstEvent = await post<components['schemas']['CalendarEventDocument']>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Quarterly planning',
    start: '2027-06-15T10:00:00',
    timezone: 'UTC',
  });
  const secondEvent = await post<components['schemas']['CalendarEventDocument']>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Follow-up sync',
    start: '2027-06-15T14:00:00',
    timezone: 'UTC',
  });

  // Start CDP ServiceWorker domain before registering so we capture the active registrationId deterministically.
  const cdp = await context.newCDPSession(page);
  await cdp.send('ServiceWorker.enable');
  let registrationId = '';
  const wantScope = origin + '/';
  const registrationReady = new Promise<string>((resolve) => {
    cdp.on('ServiceWorker.workerRegistrationUpdated', (params) => {
      for (const reg of params.registrations) {
        if (!reg.isDeleted && reg.scopeURL === wantScope) {
          registrationId = reg.registrationId;
          resolve(reg.registrationId);
        }
      }
    });
  });

  const swPromise = context.waitForEvent('serviceworker');
  await page.goto('/settings/notifications');
  await page.locator('#calendar-reminders').getByRole('switch', { name: 'Desktop notifications' }).click();
  await expect(page.getByTestId('push-browser-row')).toHaveCount(1);

  const sw = await swPromise;
  registrationId = registrationId || await registrationReady;
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });

  // In chromium-headless-shell, the OS notification center is absent so
  // registration.showNotification() may reject or drop notifications from
  // getNotifications(). Instrument the real SW registration to observe every
  // showNotification() call our /sw.js makes (while still calling through when
  // supported) and let us invoke the real notificationclick listener.
  await sw.evaluate(() => {
    type CapturedNotification = { title: string; body: string; tag: string; data: unknown; closed: boolean; close: () => void };
    const swGlobal = self as unknown as {
      registration: ServiceWorkerRegistration;
      clients: { matchAll: (options?: unknown) => Promise<unknown[]> };
      __shownNotifications: CapturedNotification[];
      __checkedClientsCount: number;
    };
    swGlobal.__shownNotifications = [];
    swGlobal.__checkedClientsCount = 0;
    const origMatchAll = swGlobal.clients.matchAll.bind(swGlobal.clients);
    swGlobal.clients.matchAll = async (options?: unknown) => {
      const result = await origMatchAll(options);
      swGlobal.__checkedClientsCount++;
      return result;
    };
    const origShow = swGlobal.registration.showNotification.bind(swGlobal.registration);
    swGlobal.registration.showNotification = async (title: string, options?: NotificationOptions) => {
      const record: CapturedNotification = {
        title,
        body: options?.body ?? '',
        tag: options?.tag ?? '',
        data: options?.data ?? null,
        closed: false,
        close() {
          record.closed = true;
          swGlobal.__shownNotifications = swGlobal.__shownNotifications.filter((n) => n !== record);
        },
      };
      if (record.tag) {
        swGlobal.__shownNotifications = swGlobal.__shownNotifications.filter((n) => n.tag !== record.tag);
      }
      swGlobal.__shownNotifications.push(record);
      try {
        await origShow(title, options);
      } catch {
        // Expected in headless shell without a native notification daemon.
      }
    };
  });

  const getNotifications = () => sw.evaluate(() => {
    const swGlobal = self as unknown as {
      __shownNotifications: Array<{ title: string; body: string; tag: string; data: unknown }>;
    };
    return swGlobal.__shownNotifications.map(({ title, body, tag, data }) => ({ title, body, tag, data }));
  });

  // Navigate away from the event so the push displays a notification.
  await page.goto('/drive');
  await cdp.send('ServiceWorker.deliverPushMessage', {
    origin,
    registrationId,
    data: JSON.stringify({ type: 'calendar_reminder', id: firstEvent.id }),
  });

  await expect.poll(getNotifications).toEqual([
    expect.objectContaining({
      title: 'Quarterly planning',
      body: 'Calendar reminder',
      data: expect.objectContaining({
        type: 'calendar_reminder',
        target_id: firstEvent.id,
      }),
    }),
  ]);

  // Clicking the notification invokes /sw.js's notificationclick handler and opens the event.
  await sw.evaluate(async () => {
    const swGlobal = self as unknown as EventTarget & {
      __shownNotifications: Array<{ title: string; body: string; tag: string; data: unknown; close: () => void }>;
    };
    const [record] = swGlobal.__shownNotifications;
    if (!record) throw new Error('expected an active notification to click');
    const waitPromises: Promise<unknown>[] = [];
    const clickEvent = Object.assign(new Event('notificationclick'), {
      notification: record,
      action: '',
      waitUntil(p: Promise<unknown>) {
        waitPromises.push(Promise.resolve(p));
      },
    });
    swGlobal.dispatchEvent(clickEvent);
    await Promise.all(waitPromises);
  });

  await expect(page).toHaveURL(new RegExp(`/calendar\\?.*event=${firstEvent.id}`));
  await expect(page.getByRole('dialog', { name: 'Quarterly planning' })).toBeVisible();
  await expect.poll(async () => (await getNotifications()).length).toBe(0);

  // No duplicate when the focused Outpost tab is already showing firstEvent:
  // deliver a push for firstEvent and wait deterministically until /sw.js
  // finishes checking focused clients, confirming zero notifications were shown,
  // then deliver secondEvent and verify it DOES show.
  await page.bringToFront();
  const checksBefore = await sw.evaluate(() => (self as unknown as { __checkedClientsCount: number }).__checkedClientsCount);
  await cdp.send('ServiceWorker.deliverPushMessage', {
    origin,
    registrationId,
    data: JSON.stringify({ type: 'calendar_reminder', id: firstEvent.id }),
  });
  await expect.poll(() => sw.evaluate(() => (self as unknown as { __checkedClientsCount: number }).__checkedClientsCount))
    .toBeGreaterThan(checksBefore);
  expect(await getNotifications()).toEqual([]);

  await cdp.send('ServiceWorker.deliverPushMessage', {
    origin,
    registrationId,
    data: JSON.stringify({ type: 'calendar_reminder', id: secondEvent.id }),
  });

  await expect.poll(getNotifications).toEqual([
    expect.objectContaining({
      title: 'Follow-up sync',
      body: 'Calendar reminder',
      data: expect.objectContaining({
        target_id: secondEvent.id,
      }),
    }),
  ]);

  // Clear active notifications, expire the browser's session, and verify generic fallback -> /login.
  await sw.evaluate(() => {
    const swGlobal = self as unknown as {
      __shownNotifications: Array<{ close: () => void }>;
    };
    for (const n of [...swGlobal.__shownNotifications]) n.close();
  });
  await expect.poll(async () => (await getNotifications()).length).toBe(0);

  // Clear cookies to simulate an expired session on this browser while the service worker stays active.
  await context.clearCookies();
  await cdp.send('ServiceWorker.deliverPushMessage', {
    origin,
    registrationId,
    data: JSON.stringify({ type: 'calendar_reminder', id: firstEvent.id }),
  });

  await expect.poll(getNotifications).toEqual([
    expect.objectContaining({
      title: 'Calendar reminder',
      body: 'Sign in to view.',
      data: expect.objectContaining({
        url: '/login',
        expired: true,
      }),
    }),
  ]);
  });
});
