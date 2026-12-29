import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Locator, Page, Request } from '@playwright/test';
import type { components } from '../src/api/schema';
import {
  admin,
  connectLocalBridgeMailAccount,
  expect,
  hoursAgo,
  newTestContext,
  post,
  profile,
  setPreferences,
  test,
  visibleApp,
} from './instance';

test.describe.configure({ mode: 'parallel' });

/**
 * Picks a timezone whose current wall-clock hour is guaranteed to be well away
 * from local midnight (>= 6 hours away) so midnight-rollover timers never fire
 * during simulated idle checks regardless of when CI runs.
 */
function middaySafeTimeZone(): string {
  const utcHour = new Date().getUTCHours();
  return utcHour >= 6 && utcHour < 18 ? 'UTC' : 'Pacific/Auckland';
}

/** Formats a Date to Go `db.TimestampFormat` (`2006-01-02T15:04:05.000000Z`). */
function sqliteTimestamp(date: Date): string {
  return date.toISOString().replace('Z', '000Z');
}

/** Formats a civil date `YYYY-MM-DD` offset by `deltaDays` in `timeZone`. */
function dateOffsetInTimeZone(deltaDays: number, timeZone: string): string {
  const target = new Date(Date.now() + deltaDays * 86_400_000);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(target);
}

/**
 * Waits one animation frame + idle callback in Chromium (zero setTimeout/sleep)
 * so any post-render microtask or deferred query start flushes before reading
 * recorded network traffic.
 */
async function flushBrowserTasks(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(() => resolve());
          } else {
            requestAnimationFrame(() => resolve());
          }
        });
      }),
  );
}

interface ApiTrafficMonitor {
  readonly isSSEConnected: () => boolean;
  readonly inFlightCount: () => number;
  readonly startRecording: () => void;
  readonly stopRecording: () => void;
  readonly clearRecorded: () => void;
  readonly recorded: () => string[];
  readonly allApiRequests: () => { method: string; path: string; search: string }[];
}

function attachApiTrafficMonitor(page: Page): ApiTrafficMonitor {
  let sseConnected = false;
  let recording = false;
  const inFlight = new Set<Request>();
  const recorded: string[] = [];
  const allApi: { method: string; path: string; search: string }[] = [];

  const isApi = (req: Request): URL | null => {
    try {
      const url = new URL(req.url());
      return url.pathname.startsWith('/api/v1/') ? url : null;
    } catch {
      return null;
    }
  };

  page.on('request', (req) => {
    const url = isApi(req);
    if (!url) return;
    const isLongLivedStream =
      url.pathname === '/api/v1/events' || url.pathname === '/api/v1/admin/events';
    if (!isLongLivedStream) {
      inFlight.add(req);
    }
    allApi.push({ method: req.method(), path: url.pathname, search: url.search });
    if (recording && !isLongLivedStream) {
      recorded.push(`${req.method()} ${url.pathname}${url.search}`);
    }
  });

  page.on('response', (res) => {
    try {
      const url = new URL(res.url());
      if (url.pathname === '/api/v1/events' && res.status() === 200) {
        sseConnected = true;
      }
    } catch {
      // ignore non-HTTP URLs
    }
  });

  const finish = (req: Request) => {
    inFlight.delete(req);
  };
  page.on('requestfinished', finish);
  page.on('requestfailed', finish);

  return {
    isSSEConnected: () => sseConnected,
    inFlightCount: () => inFlight.size,
    startRecording: () => {
      recorded.length = 0;
      recording = true;
    },
    stopRecording: () => {
      recording = false;
    },
    clearRecorded: () => {
      recorded.length = 0;
    },
    recorded: () => [...recorded],
    allApiRequests: () => [...allApi],
  };
}

interface WarmupAudit {
  readonly appsWithSnapshots: string[];
  readonly mailHtmlCount: number;
  readonly mailDetailCount: number;
  readonly noteBodyCount: number;
  readonly calendarOccCount: number;
  readonly calendarTasksCount: number;
  readonly driveRecursiveReady: boolean;
}

async function readWarmupAudit(page: Page, userID: string): Promise<WarmupAudit> {
  return page.evaluate(async (uid) => {
    const empty: WarmupAudit = {
      appsWithSnapshots: [],
      mailHtmlCount: 0,
      mailDetailCount: 0,
      noteBodyCount: 0,
      calendarOccCount: 0,
      calendarTasksCount: 0,
      driveRecursiveReady: false,
    };
    const dbName = `outpost-cache-v1-${encodeURIComponent(uid)}`;
    const dbs = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
    if (!dbs.some((d) => d.name === dbName)) {
      return empty;
    }
    return new Promise<WarmupAudit>((resolve) => {
      const req = indexedDB.open(dbName, 1);
      req.onerror = () => resolve(empty);
      req.onsuccess = () => {
        const db = req.result;
        if (
          !db.objectStoreNames.contains('snapshots') ||
          !db.objectStoreNames.contains('records')
        ) {
          db.close();
          resolve(empty);
          return;
        }
        const tx = db.transaction(['snapshots', 'records'], 'readonly');
        const snapReq = tx.objectStore('snapshots').getAll();
        const recReq = tx.objectStore('records').getAll();
        tx.oncomplete = () => {
          const snaps = (snapReq.result ?? []) as Array<{
            app?: string;
            tier?: string;
            queryKey?: unknown[];
          }>;
          const recs = (recReq.result ?? []) as Array<{
            app?: string;
            entityType?: string;
            tier?: string;
          }>;
          const apps = new Set<string>();
          let mailHtmlCount = 0;
          let mailDetailCount = 0;
          let noteBodyCount = 0;
          let calendarOccCount = 0;
          let calendarTasksCount = 0;
          let driveRecursiveReady = false;
          for (const s of snaps) {
            if (s.app) apps.add(s.app);
            if (s.app === 'mail' && s.tier === 'mail_html') mailHtmlCount += 1;
            if (s.app === 'mail' && s.tier === 'detail') mailDetailCount += 1;
            if (
              s.app === 'notes' &&
              s.tier === 'note_body' &&
              Array.isArray(s.queryKey) &&
              s.queryKey[2] === 'note'
            ) {
              noteBodyCount += 1;
            }
            if (
              s.app === 'calendar' &&
              Array.isArray(s.queryKey) &&
              s.queryKey[2] === 'occurrences'
            ) {
              calendarOccCount += 1;
            }
            if (s.app === 'tasks' && Array.isArray(s.queryKey) && s.queryKey[2] === 'calendar') {
              calendarTasksCount += 1;
            }
          }
          for (const r of recs) {
            if (r.app === 'drive' && r.entityType === 'item') driveRecursiveReady = true;
          }
          db.close();
          resolve({
            appsWithSnapshots: [...apps].sort(),
            mailHtmlCount,
            mailDetailCount,
            noteBodyCount,
            calendarOccCount,
            calendarTasksCount,
            driveRecursiveReady,
          });
        };
        tx.onabort = () => {
          db.close();
          resolve(empty);
        };
      };
    });
  }, userID);
}

async function waitForAllAppsWarmed(
  page: Page,
  monitor: ApiTrafficMonitor,
  userID: string,
  options: {
    requireMailHtml?: boolean;
    minNoteBodies?: number;
    requireDriveRecursive?: boolean;
    tickFakeClock?: boolean;
  } = {},
) {
  await expect
    .poll(() => monitor.isSSEConnected(), { message: 'SSE /api/v1/events stream opens' })
    .toBe(true);
  await expect
    .poll(
      async () => {
        if (options.tickFakeClock) {
          // Advance Playwright's fake rAF/setTimeout clock so warmup boot,
          // hydration gate timers, and retry timers never stall under CI load.
          await page.clock.runFor(250);
        }
        const audit = await readWarmupAudit(page, userID);
        const coreApps = ['calendar', 'contacts', 'drive', 'mail', 'notes', 'tasks'];
        const hasAllApps = coreApps.every((app) => audit.appsWithSnapshots.includes(app));
        return {
          hasAllApps,
          mailReady: options.requireMailHtml
            ? audit.mailHtmlCount > 0 && audit.mailDetailCount >= 2
            : true,
          notesReady: audit.noteBodyCount >= (options.minNoteBodies ?? 1),
          calendarReady: audit.calendarOccCount > 0 && audit.calendarTasksCount > 0,
          driveReady: options.requireDriveRecursive ? audit.driveRecursiveReady : true,
          inFlight: monitor.inFlightCount(),
        };
      },
      {
        message: 'Background warm-up finishes populating all 6 Apps with 0 in-flight requests',
        timeout: options.tickFakeClock ? 30_000 : 20_000,
      },
    )
    .toEqual({
      hasAllApps: true,
      mailReady: true,
      notesReady: true,
      calendarReady: true,
      driveReady: true,
      inFlight: 0,
    });
  await flushBrowserTasks(page);
  await expect.poll(() => monitor.inFlightCount()).toBe(0);
}

function makeLongNote(prefix: string, lines = 110): string {
  const parts = [`# ${prefix}`, ''];
  for (let i = 1; i <= lines; i += 1) {
    parts.push(
      `${prefix} paragraph ${String(i).padStart(3, '0')}: ` +
        'Detailed writing line that keeps the note tall enough to scroll cleanly across desktop panes.',
      '',
    );
  }
  return parts.join('\n');
}

async function readScrollTop(scroller: Locator): Promise<number> {
  return scroller.evaluate((el) => Math.round(el.scrollTop));
}

// ---------------------------------------------------------------------------
// 1. Zero blocking API requests on warm App switches, warm Mail View / folder
//    switches, prewarmed Email thread & Note opens, and in-window Calendar ranges.
// ---------------------------------------------------------------------------
test.describe('Zero-Wait warm switches, prewarmed opens, and Calendar ranges', () => {
  test.use({ driveSeed: admin });

  test('fires 0 blocking API requests on warm App switches across all 6 Apps, warm Mail View/folder switches, prewarmed Email thread & Note opens, and in-window Calendar range switches', async ({
    page,
    context,
    origin,
    dataDir,
    fakeMail,
  }) => {
    const userRoot = join(dataDir, 'storage', 'users', 'drive-smoke');
    await mkdir(join(userRoot, 'Notes'), { recursive: true });
    await writeFile(
      join(userRoot, 'Notes', 'ZeroAlpha.md'),
      '# ZeroAlpha\n\nPrewarmed Alpha note body content.\n',
    );
    await writeFile(
      join(userRoot, 'Notes', 'ZeroBeta.md'),
      '# ZeroBeta\n\nPrewarmed Beta note body content.\n',
    );

    const tz = middaySafeTimeZone();
    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    await post(context, origin, '/drive/rescan');
    await expect
      .poll(async () => {
        const [notesRes, watchRes] = await Promise.all([
          context.request.get(`${origin}/api/v1/notes`),
          context.request.get(`${origin}/api/v1/drive/watch`),
        ]);
        if (!notesRes.ok() || !watchRes.ok()) return false;
        const notesBody = (await notesRes.json()) as { items?: Array<{ title?: string }> };
        const watchBody = (await watchRes.json()) as { state?: string };
        const titles = new Set((notesBody.items ?? []).map((n) => n.title));
        return titles.has('ZeroAlpha') && titles.has('ZeroBeta') && watchBody.state !== 'scanning';
      })
      .toBe(true);
    await setPreferences(context, origin, {
      calendar_timezone: tz,
      calendar_tasks_enabled: true,
      calendar_tasks_visible: true,
      mail_mark_read_delay: 'manual',
      mail_conversation_grouping: true,
    });

    const meRes = await context.request.get(`${origin}/api/v1/me`);
    await expect(meRes).toBeOK();
    const me = (await meRes.json()) as { id: string };

    // Seed Mail: HTML inbox conversation + Sent & Archive messages (Sent & Archive exist by default in fakeMail).
    const htmlRaw = [
      'From: Claire <claire@example.test>',
      `To: ${fakeMail.username}`,
      'Subject: Zero-Wait Launch Plan',
      'Message-ID: <zw-launch-1@example.test>',
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<html><body><p>Zero-Wait HTML thread body ready on frame one.</p></body></html>',
      '',
    ].join('\r\n');
    await fakeMail.deliverMessage({
      mailbox: 'INBOX',
      subject: 'Zero-Wait Launch Plan',
      body: 'Zero-Wait HTML thread body ready on frame one.',
      raw: htmlRaw,
      flags: ['\\Seen'],
      date: hoursAgo(2),
    });
    await fakeMail.deliverMessage({
      mailbox: 'INBOX',
      from: 'Newsletter <news@updates.example.test>',
      to: [fakeMail.username],
      subject: 'Weekly Digest Issue 42',
      body: 'Weekly digest newsletter update.',
      headers: {
        'Message-ID': '<zw-news-1@example.test>',
        'List-Unsubscribe': '<mailto:unsub@updates.example.test>',
      },
      flags: ['\\Seen'],
      date: hoursAgo(4),
    });
    await fakeMail.deliverMessage({
      mailbox: 'Sent',
      from: fakeMail.username,
      to: ['claire@example.test'],
      subject: 'Re: Zero-Wait Sent Note',
      body: 'Sent folder verification message.',
      headers: { 'Message-ID': '<zw-sent-1@example.test>' },
      flags: ['\\Seen'],
      date: hoursAgo(3),
    });
    await fakeMail.deliverMessage({
      mailbox: 'Archive',
      from: 'Ops <ops@example.test>',
      to: [fakeMail.username],
      subject: 'Archived Q3 Summary',
      body: 'Archived folder verification message.',
      headers: { 'Message-ID': '<zw-arch-1@example.test>' },
      flags: ['\\Seen'],
      date: hoursAgo(5),
    });

    const mailAccount = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
      name: 'Personal',
    });
    await post(context, origin, `/mail/accounts/${mailAccount.id}/sync`);
    await post(context, origin, '/mail/vips', { email_address: 'claire@example.test' });
    await expect
      .poll(async () => {
        const res = await context.request.get(`${origin}/api/v1/mail/conversations`, {
          params: { view: 'all_inboxes', limit: '20' },
        });
        if (!res.ok()) return 0;
        const body = (await res.json()) as { items?: unknown[] };
        return body.items?.length ?? 0;
      })
      .toBeGreaterThanOrEqual(2);

    // Seed Calendar events today and next month (using the configured calendar_timezone so date aligns with grid).
    const todayDate = dateOffsetInTimeZone(0, tz);
    const nextMonthDate = dateOffsetInTimeZone(32, tz);
    const calsRes = await context.request.get(`${origin}/api/v1/calendars`);
    await expect(calsRes).toBeOK();
    const cals = ((await calsRes.json()) as { items: { id: string }[] }).items;
    const defaultCalID = cals[0]!.id;
    await post(context, origin, '/calendar/events', {
      calendar_id: defaultCalID,
      summary: 'Zero-Wait Today Sync',
      start: todayDate,
    });
    await post(context, origin, '/calendar/events', {
      calendar_id: defaultCalID,
      summary: 'Zero-Wait Next Month Review',
      start: nextMonthDate,
    });

    // Seed Contacts (into the default address book if present, otherwise create one) & Tasks (including a dated task next month).
    const booksRes = await context.request.get(`${origin}/api/v1/address-books`);
    await expect(booksRes).toBeOK();
    const existingBooks = ((await booksRes.json()) as { items?: { id: string }[] }).items ?? [];
    const bookID =
      existingBooks[0]?.id ??
      (await post<{ id: string }>(context, origin, '/address-books', { name: 'Team' })).id;
    await post(context, origin, `/address-books/${bookID}/contacts`, {
      first_name: 'Grace',
      last_name: 'Hopper',
    });
    const colsRes = await context.request.get(`${origin}/api/v1/tasks/columns`);
    await expect(colsRes).toBeOK();
    const inboxCol = (
      (await colsRes.json()) as { items: { id: string; role?: string }[] }
    ).items.find((c) => c.role === 'inbox')!;
    await post(context, origin, '/tasks', {
      title: 'Verify Zero-Wait gate',
      column_id: inboxCol.id,
    });
    await post(context, origin, '/tasks', {
      title: 'Zero-Wait Next Month Task',
      column_id: inboxCol.id,
      due_date: nextMonthDate,
    });

    const monitor = attachApiTrafficMonitor(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/mail');
    await expect(visibleApp(page).getByTestId('mail-list-pane')).toBeVisible();
    await expect(visibleApp(page).getByText('Zero-Wait Launch Plan')).toBeVisible();

    // Wait observably for SSE connected + background warm-up across all 6 Apps to settle.
    await waitForAllAppsWarmed(page, monitor, me.id, {
      requireMailHtml: true,
      minNoteBodies: 2,
      requireDriveRecursive: true,
    });

    // 1a. Prewarmed Email thread open: 0 blocking API requests.
    monitor.startRecording();
    await visibleApp(page).getByText('Zero-Wait Launch Plan').click();
    const mailReader = visibleApp(page).getByTestId('mail-reading-pane');
    await expect(mailReader).toBeVisible();
    await expect(mailReader).toContainText('Zero-Wait Launch Plan');
    await expect
      .poll(() =>
        mailReader
          .getByTestId('mail-html-frame')
          .first()
          .evaluate((el) => (el as HTMLIFrameElement).getAttribute('srcdoc') ?? ''),
      )
      .toContain('Zero-Wait HTML thread body ready on frame one.');
    await flushBrowserTasks(page);
    // LinkedTasksList (hideWhenEmpty=true) is an optional non-blocking cross-App badge strip (at most 1 request);
    // zero Mail conversation, message, or HTML requests may fire.
    const threadReqs = monitor.recorded();
    const linkedReqs = threadReqs.filter((r) => r.startsWith('GET /api/v1/tasks/linked?'));
    const threadOpenBlocking = threadReqs.filter((r) => !r.startsWith('GET /api/v1/tasks/linked?'));
    expect(linkedReqs.length).toBeLessThanOrEqual(1);
    expect(
      threadOpenBlocking,
      'Prewarmed Email thread open must fire 0 blocking API requests',
    ).toEqual([]);

    // 1b. Warm Mail View & standard folder switches: 0 blocking API requests.
    const mailSidebar = visibleApp(page).getByTestId('pillar-sidebar');
    const viewsList = mailSidebar.getByTestId('mail-views-list');
    await expect(viewsList).toBeVisible();
    const newslettersViewBtn = viewsList.getByRole('button', { name: /Newsletters/ });
    const vipViewBtn = viewsList.getByRole('button', { name: /VIP/ });
    const accountsNav = mailSidebar.getByRole('navigation', { name: 'Mail Accounts' });
    const accountToggle = accountsNav.getByRole('button', { name: /Personal/ });
    const sentFolderBtn = accountsNav.getByRole('button', { name: /^Sent/ });
    const archiveFolderBtn = accountsNav.getByRole('button', { name: /^Archive/ });
    const inboxFolderBtn = accountsNav.getByRole('button', { name: /^Inbox/ });

    monitor.clearRecorded();
    await newslettersViewBtn.click();
    await expect(newslettersViewBtn).toHaveAttribute('aria-current', 'page');
    await expect(visibleApp(page).getByText('Weekly Digest Issue 42')).toBeVisible();
    await vipViewBtn.click();
    await expect(vipViewBtn).toHaveAttribute('aria-current', 'page');
    await expect(visibleApp(page).getByText('Zero-Wait Launch Plan')).toBeVisible();

    // Expand the Personal account folder tree if auto-collapsed when leaving a folder, then switch across warmed primary folders.
    if ((await accountToggle.getAttribute('aria-expanded')) !== 'true') {
      await accountToggle.click();
    }
    await sentFolderBtn.click();
    await expect(visibleApp(page).getByText('Re: Zero-Wait Sent Note')).toBeVisible();
    await archiveFolderBtn.click();
    await expect(visibleApp(page).getByText('Archived Q3 Summary')).toBeVisible();
    await inboxFolderBtn.click();
    await expect(visibleApp(page).getByText('Zero-Wait Launch Plan')).toBeVisible();
    await flushBrowserTasks(page);
    expect(
      monitor.recorded(),
      'Warm Mail View & folder switches must fire 0 blocking API requests',
    ).toEqual([]);

    // 1c. First switch into each prewarmed App (Calendar, Contacts, Tasks, Drive, Notes)
    //     must also fire 0 blocking data requests for any prewarmed core list/view!
    const navRail = page.getByRole('navigation', { name: 'Workspace navigation' });
    const nonBlockingFirstMountPrefixes = [
      'GET /api/v1/sync/connections',
      'GET /api/v1/drive/watch',
      'GET /api/v1/tasks/reminders',
      'GET /api/v1/calendar/reminders',
      'GET /api/v1/notes/property-suggestions',
      'GET /api/v1/mail/signatures',
    ];
    monitor.clearRecorded();

    await navRail.getByRole('link', { name: 'Calendar' }).click();
    await expect(
      visibleApp(page).getByRole('button', { name: 'Today', exact: true }),
    ).toBeVisible();
    await expect(visibleApp(page).getByText('Zero-Wait Today Sync')).toBeVisible();

    await navRail.getByRole('link', { name: 'Contacts' }).click();
    await expect(
      visibleApp(page).getByRole('button', { name: 'Grace Hopper', exact: true }),
    ).toBeVisible();

    await navRail.getByRole('link', { name: 'Tasks' }).click();
    await expect(visibleApp(page).getByText('Verify Zero-Wait gate')).toBeVisible();

    await navRail.getByRole('link', { name: 'Drive' }).click();
    await expect(visibleApp(page).getByRole('table', { name: 'All files list' })).toBeVisible();

    await navRail.getByRole('link', { name: 'Notes' }).click();
    await expect(visibleApp(page).getByRole('navigation', { name: 'Notes list' })).toBeVisible();

    await flushBrowserTasks(page);
    await expect.poll(() => monitor.inFlightCount()).toBe(0);
    const firstSwitchBlocking = monitor
      .recorded()
      .filter((r) => !nonBlockingFirstMountPrefixes.some((p) => r.startsWith(p)));
    expect(
      firstSwitchBlocking,
      'First switch into prewarmed Apps must fire 0 blocking API requests',
    ).toEqual([]);

    // 1d. Prewarmed Note open: click ZeroBeta and ZeroAlpha -> 0 blocking API requests.
    const notesList = visibleApp(page).getByRole('navigation', { name: 'Notes list' });
    monitor.clearRecorded();
    await notesList.getByRole('link', { name: /^ZeroBeta/ }).click();
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('ZeroBeta');
    await expect(visibleApp(page).getByRole('textbox', { name: 'Note editor' })).toContainText(
      'Prewarmed Beta note body content.',
    );
    await notesList.getByRole('link', { name: /^ZeroAlpha/ }).click();
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('ZeroAlpha');
    await expect(visibleApp(page).getByRole('textbox', { name: 'Note editor' })).toContainText(
      'Prewarmed Alpha note body content.',
    );
    await flushBrowserTasks(page);
    expect(monitor.recorded(), 'Prewarmed Note opens must fire 0 blocking API requests').toEqual(
      [],
    );

    // 1e. Warm App switches across all 6 Apps: Notes -> Mail -> Calendar -> Contacts -> Tasks -> Drive -> Notes.
    monitor.clearRecorded();
    await navRail.getByRole('link', { name: /^Mail/ }).click();
    await expect(visibleApp(page).getByTestId('mail-list-pane')).toBeVisible();

    await navRail.getByRole('link', { name: 'Calendar' }).click();
    await expect(
      visibleApp(page).getByRole('button', { name: 'Today', exact: true }),
    ).toBeVisible();

    await navRail.getByRole('link', { name: 'Contacts' }).click();
    await expect(
      visibleApp(page).getByRole('button', { name: 'Grace Hopper', exact: true }),
    ).toBeVisible();

    await navRail.getByRole('link', { name: 'Tasks' }).click();
    await expect(visibleApp(page).getByText('Verify Zero-Wait gate')).toBeVisible();

    await navRail.getByRole('link', { name: 'Drive' }).click();
    await expect(visibleApp(page).getByRole('table', { name: 'All files list' })).toBeVisible();

    await navRail.getByRole('link', { name: 'Notes' }).click();
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('ZeroAlpha');
    await flushBrowserTasks(page);
    expect(
      monitor.recorded(),
      'Warm App switches across all 6 Apps must fire 0 blocking API requests',
    ).toEqual([]);

    // 1f. In-window Calendar range switches (within ±6 months): 0 blocking API requests,
    //     verifying both the seeded next-month event AND the seeded next-month dated task render from cache.
    await navRail.getByRole('link', { name: 'Calendar' }).click();
    await expect(
      visibleApp(page).getByRole('button', { name: 'Today', exact: true }),
    ).toBeVisible();
    await expect.poll(() => monitor.inFlightCount()).toBe(0);

    monitor.clearRecorded();
    await page.keyboard.press('m');
    await expect(page).toHaveURL(/view=month/);
    await expect(visibleApp(page).getByText('Zero-Wait Today Sync')).toBeVisible();

    const nextPeriod = visibleApp(page).getByRole('button', { name: 'Next period', exact: true });
    const prevPeriod = visibleApp(page).getByRole('button', {
      name: 'Previous period',
      exact: true,
    });
    // Step into next month (or month after if today+32 crosses two months) and assert both event & dated task appear.
    const todayMonth = todayDate.slice(0, 7);
    const targetMonth = nextMonthDate.slice(0, 7);
    const [ty, tm] = todayMonth.split('-').map(Number) as [number, number];
    const [ny, nm] = targetMonth.split('-').map(Number) as [number, number];
    const monthSteps = (ny - ty) * 12 + (nm - tm);
    for (let s = 0; s < monthSteps; s += 1) {
      await nextPeriod.click();
    }
    await expect(visibleApp(page).getByText('Zero-Wait Next Month Review')).toBeVisible();
    await expect(visibleApp(page).getByText('Zero-Wait Next Month Task')).toBeVisible();

    // Step further forward and backward within ±6 months, then back to Today.
    await nextPeriod.click();
    await prevPeriod.click();
    await prevPeriod.click();
    await prevPeriod.click();
    await visibleApp(page).getByRole('button', { name: 'Today', exact: true }).click();
    await expect(visibleApp(page).getByText('Zero-Wait Today Sync')).toBeVisible();
    await flushBrowserTasks(page);
    expect(
      monitor.recorded(),
      'In-window Calendar range switches (±6 months) must fire 0 blocking API requests',
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2. Zero redundant refetches on tab focus (healthy SSE), zero duplicate root
//    Drive fetches, and zero idle polling loops while sitting on an App.
// ---------------------------------------------------------------------------
test.describe('Zero-Wait focus storm, Drive root dedupe, and idle polling gates', () => {
  test.describe('Drive root fetch deduplication', () => {
    test.use({ driveSeed: admin });

    test('fires 0 duplicate root Drive fetches (no folders_only=true root fetch) on Drive root open', async ({
      page,
      context,
      origin,
    }) => {
      await post(context, origin, '/auth/login', {
        identifier: admin.email,
        password: admin.password,
      });
      await post(context, origin, '/drive/rescan');
      const me = (await (await context.request.get(`${origin}/api/v1/me`)).json()) as {
        id: string;
      };

      const monitor = attachApiTrafficMonitor(page);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto('/drive');

      const driveApp = visibleApp(page);
      await expect(driveApp.getByRole('table', { name: 'All files list' })).toBeVisible();
      await expect(
        driveApp.getByTestId('drive-folder-tree').getByRole('link', { name: 'Files' }),
      ).toBeVisible();

      // Wait for Drive warm-up & initial requests to settle so any late duplicate would be caught.
      await waitForAllAppsWarmed(page, monitor, me.id, { minNoteBodies: 0 });

      const rootDriveReqs = monitor.allApiRequests().filter((r) => {
        if (r.method !== 'GET' || r.path !== '/api/v1/drive/items') return false;
        const params = new URLSearchParams(r.search);
        return (
          !params.get('parent_id') && !params.get('view') && params.get('recursive') !== 'true'
        );
      });
      const foldersOnlyTrueRoot = rootDriveReqs.filter(
        (r) => new URLSearchParams(r.search).get('folders_only') === 'true',
      );
      const rootListingFetches = rootDriveReqs.filter(
        (r) => new URLSearchParams(r.search).get('folders_only') !== 'true',
      );

      expect(
        foldersOnlyTrueRoot,
        'Drive root open must fire 0 folders_only=true root fetches',
      ).toEqual([]);
      expect(
        rootListingFetches.length,
        `Drive root open must fire exactly 1 root listing fetch, got: ${JSON.stringify(rootDriveReqs)}`,
      ).toBe(1);
    });
  });

  test.describe('Healthy SSE focus storm & zero idle polling loops', () => {
    test.use({ preSeedAdmin: true });

    test('fires 0 redundant refetches on browser tab focus when SSE is healthy and 0 idle polling requests while sitting on Apps', async ({
      page,
      context,
      origin,
    }) => {
      await post(context, origin, '/auth/setup', admin);
      await setPreferences(context, origin, { calendar_timezone: middaySafeTimeZone() });
      const me = (await (await context.request.get(`${origin}/api/v1/me`)).json()) as {
        id: string;
      };

      // Install Playwright fake clock before boot so we can fast-forward idle intervals
      // deterministically without wall-clock sleeps.
      await page.clock.install();

      const monitor = attachApiTrafficMonitor(page);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto('/tasks');
      await expect(visibleApp(page).getByTestId('tasks-board')).toBeVisible();

      // Mount all 6 Apps once so every kept-alive App's queries are active before focus & idle checks.
      await waitForAllAppsWarmed(page, monitor, me.id, { minNoteBodies: 0, tickFakeClock: true });
      const navRail = page.getByRole('navigation', { name: 'Workspace navigation' });
      await navRail.getByRole('link', { name: 'Drive' }).click();
      await expect(visibleApp(page).getByRole('table', { name: 'All files list' })).toBeVisible();
      await navRail.getByRole('link', { name: 'Calendar' }).click();
      await expect(
        visibleApp(page).getByRole('button', { name: 'Today', exact: true }),
      ).toBeVisible();
      await navRail.getByRole('link', { name: 'Contacts' }).click();
      await expect(visibleApp(page).getByTestId('pillar-sidebar')).toBeVisible();
      await navRail.getByRole('link', { name: 'Notes' }).click();
      await expect(visibleApp(page).getByRole('navigation', { name: 'Notes list' })).toBeVisible();
      await navRail.getByRole('link', { name: /^Mail/ }).click();
      await expect(visibleApp(page).getByTestId('mail-surface')).toBeVisible();
      // Let first-mount Mail/App auxiliary queries settle before recording focus-storm / idle traffic.
      await page.clock.runFor(500);
      await expect.poll(() => monitor.inFlightCount()).toBe(0);

      // 1. Sit idle across ALL 6 Apps (Mail, Drive, Tasks, Calendar, Contacts, Notes) for 65 simulated seconds
      //    each (390s total, 0 wall-clock sleep) covering the legacy 5s/15s/30s/60s polling intervals -> 0 API requests!
      //    (Cumulative elapsed time is 6.5 min > DELTA_SYNCED_STALE_TIME_MS, so the focus check immediately below
      //     cannot be masked by staleTime!)
      const idleApps: ReadonlyArray<{ name: string; link: RegExp | string; ready: () => Locator }> =
        [
          {
            name: 'Mail',
            link: /^Mail/,
            ready: () => visibleApp(page).getByTestId('mail-surface'),
          },
          {
            name: 'Drive',
            link: 'Drive',
            ready: () => visibleApp(page).getByRole('table', { name: 'All files list' }),
          },
          {
            name: 'Tasks',
            link: 'Tasks',
            ready: () => visibleApp(page).getByTestId('tasks-board'),
          },
          {
            name: 'Calendar',
            link: 'Calendar',
            ready: () => visibleApp(page).getByRole('button', { name: 'Today', exact: true }),
          },
          {
            name: 'Contacts',
            link: 'Contacts',
            ready: () => visibleApp(page).getByTestId('pillar-sidebar'),
          },
          {
            name: 'Notes',
            link: 'Notes',
            ready: () => visibleApp(page).getByRole('navigation', { name: 'Notes list' }),
          },
        ];
      monitor.startRecording();
      for (const app of idleApps) {
        await navRail.getByRole('link', { name: app.link }).click();
        await expect(app.ready()).toBeVisible();
        await expect.poll(() => monitor.inFlightCount()).toBe(0);
        monitor.clearRecorded();
        await page.clock.runFor(65_000);
        await flushBrowserTasks(page);
        expect(
          monitor.recorded(),
          `Sitting idle on ${app.name} for 65 simulated seconds must fire 0 API requests`,
        ).toEqual([]);
      }

      // 2. Browser tab focus / bubbling visibilitychange AFTER >5 minutes with healthy SSE:
      //    TanStack Query's focusManager listens on `window` for `visibilitychange`, so we dispatch
      //    with `{ bubbles: true }`. Non-delta `/api/v1/me` & `/api/v1/me/capabilities` (stale >60s)
      //    refetch as a positive control proving focusManager ran, while ZERO delta-synced App/Settings
      //    queries may refetch!
      monitor.clearRecorded();
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => 'hidden',
        });
        document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
        window.dispatchEvent(new Event('blur'));
      });
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => 'visible',
        });
        document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
        window.dispatchEvent(new Event('focus'));
      });

      await page.clock.runFor(5_000);
      await flushBrowserTasks(page);
      await expect.poll(() => monitor.inFlightCount()).toBe(0);

      const focusReqs = monitor.recorded();
      // Positive control: TanStack Query's focusManager actually fired and refetched non-delta session/capabilities.
      expect(
        focusReqs.some((r) => r === 'GET /api/v1/me' || r === 'GET /api/v1/me/capabilities'),
        `Expected bubbling visibilitychange to trigger focusManager (non-delta /me or /capabilities), got: ${JSON.stringify(focusReqs)}`,
      ).toBe(true);
      // Zero-Wait invariant: ZERO delta-synced App, Settings, or Storage queries refetched on tab focus!
      // Only documented non-delta-synced roots (session /me, capabilities, instance /meta, admin/*, jobs, sync-disconnect)
      // retain focus refetching per web/src/routing/query-client.ts.
      const redundantDeltaFocusReqs = focusReqs.filter(
        (r) =>
          r !== 'GET /api/v1/me' &&
          r !== 'GET /api/v1/me/capabilities' &&
          r !== 'GET /api/v1/meta' &&
          !r.startsWith('GET /api/v1/admin/') &&
          !r.startsWith('GET /api/v1/sync/connections') &&
          !r.startsWith('GET /api/v1/jobs'),
      );
      expect(
        redundantDeltaFocusReqs,
        'Browser tab focus while SSE is healthy must fire 0 redundant delta-synced API refetches',
      ).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------
// 3. DOM node ceilings (<= 1,500 total DOM nodes) on all four virtualized lists:
//    Tasks Board/List, Drive Table/Grid, Notes List, and Email List.
// ---------------------------------------------------------------------------
test.describe('Zero-Wait DOM node ceilings (<= 1,500) on all four virtualized lists', () => {
  test.describe('Email List DOM ceiling', () => {
    test.use({ preSeedAdmin: true });

    test('keeps Email List <= 1,500 DOM nodes with 120 messages loaded', async ({
      page,
      context,
      origin,
      fakeMail,
    }) => {
      await post(context, origin, '/auth/setup', admin);
      await setPreferences(context, origin, {
        mail_mark_read_delay: 'manual',
        mail_conversation_grouping: false,
      });

      for (let i = 1; i <= 120; i += 1) {
        const label = String(i).padStart(3, '0');
        await fakeMail.deliverMessage({
          from: `Sender ${label} <sender${label}@example.test>`,
          to: [fakeMail.username],
          subject: `CeilingMail ${label}`,
          body: `Body preview for CeilingMail ${label}.`,
          headers: { 'Message-ID': `<ceiling-mail-${label}@example.test>` },
          date: hoursAgo((120 - i) * 0.1),
        });
      }

      const acct = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
        name: 'Personal',
      });
      await post(context, origin, `/mail/accounts/${acct.id}/sync`);
      await expect
        .poll(async () => {
          const res = await context.request.get(`${origin}/api/v1/mail/messages`, {
            params: { limit: '50' },
          });
          return res.ok() ? (((await res.json()) as { items?: unknown[] }).items?.length ?? 0) : 0;
        })
        .toBe(50);

      await page.setViewportSize({ width: 1280, height: 720 });
      await page.goto('/mail');

      const listPane = visibleApp(page).getByTestId('mail-list-pane');
      const messageList = listPane.locator('ul.mail-message-list');
      const listEnd = listPane.locator('.mail-list-end');

      await expect(messageList).toHaveAttribute('data-row-count', '50');
      await listEnd.scrollIntoViewIfNeeded();
      await expect(messageList).toHaveAttribute('data-row-count', '100');
      await listEnd.scrollIntoViewIfNeeded();
      await expect(messageList).toHaveAttribute('data-row-count', '120');

      const metrics = await page.evaluate(() => ({
        totalNodes: document.querySelectorAll('*').length,
        renderedRows: document.querySelectorAll('[data-activity-state="visible"] li.mail-row-item')
          .length,
      }));
      expect(metrics.totalNodes, 'Email List total DOM nodes must be <= 1,500').toBeLessThanOrEqual(
        1500,
      );
      expect(metrics.renderedRows).toBeGreaterThan(0);
      expect(metrics.renderedRows).toBeLessThan(50);
    });
  });

  test.describe('Tasks Board & List DOM ceiling', () => {
    test.use({ preSeedAdmin: true });

    test('keeps Tasks Board and List <= 1,500 DOM nodes with 120 tasks', async ({
      page,
      context,
      origin,
    }) => {
      await post(context, origin, '/auth/setup', admin);
      const colsRes = await context.request.get(`${origin}/api/v1/tasks/columns`);
      await expect(colsRes).toBeOK();
      const cols = (
        (await colsRes.json()) as { items: { id: string; name: string; role?: string }[] }
      ).items;
      const inboxCol = cols.find((c) => c.role === 'inbox')!;
      const todoCol = cols.find((c) => c.name === 'To Do')!;

      for (let i = 1; i <= 70; i += 1) {
        await post(context, origin, '/tasks', {
          title: `Ceiling inbox task ${String(i).padStart(3, '0')}`,
          column_id: inboxCol.id,
        });
      }
      for (let i = 1; i <= 50; i += 1) {
        await post(context, origin, '/tasks', {
          title: `Ceiling todo task ${String(i).padStart(3, '0')}`,
          column_id: todoCol.id,
        });
      }

      await page.setViewportSize({ width: 1280, height: 720 });
      await page.goto('/tasks');

      const tasksApp = visibleApp(page);
      const inboxCards = tasksApp.getByTestId('tasks-column-inbox').locator('.tasks-column-cards');
      const inboxList = inboxCards.locator('[role="list"]');
      await expect(inboxList).toHaveAttribute('data-row-count', '70');

      const boardMetrics = await page.evaluate(() => ({
        totalNodes: document.querySelectorAll('*').length,
        renderedCards: document.querySelectorAll('[data-activity-state="visible"] .task-card')
          .length,
      }));
      expect(
        boardMetrics.totalNodes,
        'Tasks Board total DOM nodes must be <= 1,500',
      ).toBeLessThanOrEqual(1500);
      expect(boardMetrics.renderedCards).toBeGreaterThan(0);
      expect(boardMetrics.renderedCards).toBeLessThan(80);

      // Scroll Inbox column partway down and assert DOM node ceiling still holds while virtualized cards recycle.
      await inboxCards.evaluate((el) => {
        el.scrollTop = 900;
      });
      await expect
        .poll(() => inboxCards.evaluate((el) => Math.round(el.scrollTop)))
        .toBeGreaterThanOrEqual(700);
      const scrolledBoardMetrics = await page.evaluate(() => ({
        totalNodes: document.querySelectorAll('*').length,
        renderedCards: document.querySelectorAll('[data-activity-state="visible"] .task-card')
          .length,
      }));
      expect(
        scrolledBoardMetrics.totalNodes,
        'Tasks Board scrolled DOM nodes must be <= 1,500',
      ).toBeLessThanOrEqual(1500);
      expect(scrolledBoardMetrics.renderedCards).toBeGreaterThan(0);
      expect(scrolledBoardMetrics.renderedCards).toBeLessThan(80);

      // Switch to Tasks List view and assert DOM ceiling there too.
      await tasksApp.getByRole('radio', { name: 'List' }).click();
      await expect(
        tasksApp.getByTestId('tasks-list').locator('.tasks-list-virtual'),
      ).toHaveAttribute('aria-rowcount', '120');
      const listMetrics = await page.evaluate(() => ({
        totalNodes: document.querySelectorAll('*').length,
        renderedRows: document.querySelectorAll('[data-activity-state="visible"] li.tasks-row')
          .length,
      }));
      expect(
        listMetrics.totalNodes,
        'Tasks List total DOM nodes must be <= 1,500',
      ).toBeLessThanOrEqual(1500);
      expect(listMetrics.renderedRows).toBeGreaterThan(0);
      expect(listMetrics.renderedRows).toBeLessThan(50);
    });
  });

  test.describe('Notes List and Drive Table & Grid DOM ceilings', () => {
    test.use({ driveSeed: admin });

    test('keeps Notes List <= 1,500 DOM nodes with 120 notes', async ({
      page,
      context,
      origin,
      dataDir,
    }) => {
      const notesRoot = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
      await mkdir(notesRoot, { recursive: true });
      await Promise.all(
        Array.from({ length: 120 }, (_, i) => {
          const label = String(i + 1).padStart(3, '0');
          return writeFile(
            join(notesRoot, `CeilingNote-${label}.md`),
            `# CeilingNote-${label}\n\nSummary ${label}.\n`,
          );
        }),
      );

      await post(context, origin, '/auth/login', {
        identifier: admin.email,
        password: admin.password,
      });
      await post(context, origin, '/drive/rescan');
      await expect
        .poll(async () => {
          const res = await context.request.get(`${origin}/api/v1/notes`, {
            params: { limit: '200' },
          });
          return res.ok()
            ? (((await res.json()) as components['schemas']['NoteList']).items?.length ?? 0)
            : 0;
        })
        .toBeGreaterThanOrEqual(120);

      await page.setViewportSize({ width: 1280, height: 720 });
      await page.goto('/notes?in=all');

      const listNav = visibleApp(page).getByRole('navigation', { name: 'Notes list' });
      const notesList = listNav.getByTestId('notes-list');
      const listEnd = listNav.getByTestId('notes-list-end');

      await expect(notesList).toHaveAttribute('aria-rowcount', /\d+/);
      while (Number(await notesList.getAttribute('aria-rowcount')) < 120) {
        const prevCount = Number(await notesList.getAttribute('aria-rowcount'));
        await listEnd.scrollIntoViewIfNeeded();
        await expect
          .poll(async () => {
            const count = Number(await notesList.getAttribute('aria-rowcount'));
            const endText = (await listEnd.textContent()) ?? '';
            return count > prevCount || endText.includes('No more notes');
          })
          .toBe(true);
        if (((await listEnd.textContent()) ?? '').includes('No more notes')) break;
      }
      await expect(notesList).toHaveAttribute('aria-rowcount', '120');

      const metrics = await page.evaluate(() => ({
        totalNodes: document.querySelectorAll('*').length,
        renderedRows: document.querySelectorAll('[data-activity-state="visible"] .notes-list-row')
          .length,
      }));
      expect(metrics.totalNodes, 'Notes List total DOM nodes must be <= 1,500').toBeLessThanOrEqual(
        1500,
      );
      expect(metrics.renderedRows).toBeGreaterThan(0);
      expect(metrics.renderedRows).toBeLessThan(50);
    });

    test('keeps Drive Table and Grid <= 1,500 DOM nodes with 120 files', async ({
      page,
      context,
      origin,
      dataDir,
    }) => {
      const bulkDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'CeilingDrive');
      await mkdir(bulkDir, { recursive: true });
      await Promise.all(
        Array.from({ length: 120 }, (_, i) => {
          const label = String(i + 1).padStart(3, '0');
          return writeFile(join(bulkDir, `CeilingFile-${label}.txt`), `Content ${label}\n`);
        }),
      );

      await post(context, origin, '/auth/login', {
        identifier: admin.email,
        password: admin.password,
      });
      await post(context, origin, '/drive/rescan');

      let bulkDirID = '';
      await expect
        .poll(async () => {
          const rootRes = await context.request.get(`${origin}/api/v1/drive/items`);
          if (!rootRes.ok()) return '';
          const filesFolder = (
            (await rootRes.json()) as { items?: { id: string; name: string }[] }
          ).items?.find((it) => it.name === 'Files');
          if (!filesFolder) return '';
          const filesRes = await context.request.get(`${origin}/api/v1/drive/items`, {
            params: { parent_id: filesFolder.id },
          });
          if (!filesRes.ok()) return '';
          bulkDirID =
            ((await filesRes.json()) as { items?: { id: string; name: string }[] }).items?.find(
              (it) => it.name === 'CeilingDrive',
            )?.id ?? '';
          return bulkDirID;
        })
        .not.toBe('');

      await page.setViewportSize({ width: 1280, height: 720 });
      await page.goto(`/drive?folder=${encodeURIComponent(bulkDirID)}`);

      const driveApp = visibleApp(page);
      const table = driveApp.getByRole('table', { name: 'CeilingDrive list' });
      const listEnd = driveApp.getByTestId('drive-list-end');

      await expect(table).toHaveAttribute('aria-rowcount', '51');
      await listEnd.scrollIntoViewIfNeeded();
      await expect(table).toHaveAttribute('aria-rowcount', '101');
      await listEnd.scrollIntoViewIfNeeded();
      await expect(table).toHaveAttribute('aria-rowcount', '121');

      const tableMetrics = await page.evaluate(() => ({
        totalNodes: document.querySelectorAll('*').length,
        renderedRows: document.querySelectorAll(
          '[data-activity-state="visible"] .drive-table tbody tr',
        ).length,
      }));
      expect(
        tableMetrics.totalNodes,
        'Drive Table total DOM nodes must be <= 1,500',
      ).toBeLessThanOrEqual(1500);
      expect(tableMetrics.renderedRows).toBeGreaterThan(0);
      expect(tableMetrics.renderedRows).toBeLessThan(50);

      // Switch to Drive Grid view and assert DOM ceiling there too.
      await page.evaluate(() => window.scrollTo(0, 0));
      await driveApp.getByRole('button', { name: 'View' }).click();
      await page
        .getByRole('group', { name: 'This folder' })
        .getByRole('menuitemradio', { name: 'Grid', exact: true })
        .click();
      const grid = driveApp.getByRole('list', { name: 'CeilingDrive grid' });
      await expect(grid).toBeVisible();
      await expect(grid).toHaveAttribute('data-row-count', '120');

      const gridMetrics = await page.evaluate(() => ({
        totalNodes: document.querySelectorAll('*').length,
        renderedCards: document.querySelectorAll('[data-activity-state="visible"] .drive-card')
          .length,
      }));
      expect(
        gridMetrics.totalNodes,
        'Drive Grid total DOM nodes must be <= 1,500',
      ).toBeLessThanOrEqual(1500);
      expect(gridMetrics.renderedCards).toBeGreaterThan(0);
      expect(gridMetrics.renderedCards).toBeLessThan(70);
    });
  });
});

// ---------------------------------------------------------------------------
// 4. CodeMirror undo/scroll preservation across App switches + fresh Note open
//    at top.
// ---------------------------------------------------------------------------
test.describe('Zero-Wait CodeMirror keep-alive and fresh Note open at top', () => {
  test.use({ driveSeed: admin });

  test('preserves CodeMirror EditorView, undo history, and scroll across App switches while fresh Note opens start at top', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const notesDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(notesDir, { recursive: true });
    await writeFile(join(notesDir, 'KeepAliveAlpha.md'), makeLongNote('KeepAliveAlpha', 120));
    await writeFile(join(notesDir, 'KeepAliveBeta.md'), makeLongNote('KeepAliveBeta', 120));

    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    await post(context, origin, '/drive/rescan');

    await page.setViewportSize({ width: 1440, height: 860 });
    await page.goto('/notes');

    const list = visibleApp(page).getByRole('navigation', { name: 'Notes list' });
    await list.getByRole('link', { name: /^KeepAliveAlpha/ }).click();

    const editorHost = visibleApp(page).getByTestId('markdown-editor');
    const editor = visibleApp(page).getByRole('textbox', { name: 'Note editor' });
    const scroller = editorHost.locator('.cm-scroller');
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('KeepAliveAlpha');
    await expect(editor).toBeVisible();
    expect(await readScrollTop(scroller)).toBe(0);

    // Scroll deep, click a centered visible paragraph, type an edit, and wait for Saved.
    await expect
      .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight))
      .toBeGreaterThan(1500);
    await scroller.evaluate((el) => {
      el.scrollTop = 1800;
      el.dispatchEvent(new Event('scroll'));
    });

    let marker: string | null = null;
    await expect
      .poll(async () => {
        marker = await scroller.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          const midY = rect.top + rect.height / 2;
          let bestText: string | null = null;
          let bestDist = Infinity;
          for (const line of el.querySelectorAll<HTMLElement>('.cm-line')) {
            const text = line.textContent ?? '';
            if (!text.startsWith('KeepAliveAlpha paragraph ')) continue;
            const lr = line.getBoundingClientRect();
            if (lr.top < rect.top + 8 || lr.bottom > rect.bottom - 8) continue;
            const dist = Math.abs((lr.top + lr.bottom) / 2 - midY);
            if (dist < bestDist) {
              bestDist = dist;
              bestText = text.slice(0, 'KeepAliveAlpha paragraph 000:'.length);
            }
          }
          return bestText;
        });
        return marker;
      })
      .toBeTruthy();

    await editor.locator('.cm-line', { hasText: marker! }).first().click();
    const saveResp = page.waitForResponse(
      (r) =>
        r.request().method() === 'PUT' &&
        /\/api\/v1\/notes\/[^/]+$/.test(new URL(r.url()).pathname) &&
        r.ok(),
    );
    await page.keyboard.type(' [ZW-UNDO]');
    await expect(editor.locator('.cm-line', { hasText: marker! })).toContainText('[ZW-UNDO]');
    await saveResp;
    await expect(visibleApp(page).getByTestId('note-save-status')).toContainText('Saved');
    const savedScrollTop = await readScrollTop(scroller);
    expect(savedScrollTop).toBeGreaterThan(1200);

    // Stamp the CodeMirror DOM root to prove EditorView is preserved, not remounted.
    await editorHost.locator('.cm-editor').evaluate((el) => {
      (el as unknown as { __zwKeepAlive?: string }).__zwKeepAlive = 'cm-kept-alive';
    });

    // Switch to Mail and back to Notes via Navigation Rail -> lastUrlByApp returns directly to KeepAliveAlpha.
    const rail = page.getByRole('navigation', { name: 'Workspace navigation' });
    await rail.getByRole('link', { name: /^Mail/ }).click();
    await expect(visibleApp(page).getByTestId('mail-surface')).toBeVisible();
    await rail.getByRole('link', { name: 'Notes' }).click();
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('KeepAliveAlpha');

    // EditorView identity, scroll offset, and undo history all survived intact!
    const keptToken = await editorHost
      .locator('.cm-editor')
      .evaluate((el) => (el as unknown as { __zwKeepAlive?: string }).__zwKeepAlive ?? null);
    expect(keptToken).toBe('cm-kept-alive');
    await expect
      .poll(async () => Math.abs((await readScrollTop(scroller)) - savedScrollTop))
      .toBeLessThanOrEqual(40);

    await editor.focus();
    await editor.press('ControlOrMeta+z');
    await expect(editor.locator('.cm-line', { hasText: marker! })).not.toContainText('[ZW-UNDO]');

    // Fresh Note open rule: switching to Beta and back to Alpha always opens at the top (scrollTop === 0).
    await list.getByRole('link', { name: /^KeepAliveBeta/ }).click();
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('KeepAliveBeta');
    await expect.poll(() => readScrollTop(scroller)).toBe(0);

    await list.getByRole('link', { name: /^KeepAliveAlpha/ }).click();
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('KeepAliveAlpha');
    await expect.poll(() => readScrollTop(scroller)).toBe(0);

    // Cold reload on a deep-scrolled note also opens cleanly at top with zero outpost.notes.positions.* keys.
    await scroller.evaluate((el) => {
      el.scrollTop = 1800;
      el.dispatchEvent(new Event('scroll'));
    });
    expect(await readScrollTop(scroller)).toBeGreaterThan(1200);
    await page.reload();
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('KeepAliveAlpha');
    await expect
      .poll(() =>
        readScrollTop(visibleApp(page).getByTestId('markdown-editor').locator('.cm-scroller')),
      )
      .toBe(0);
    const legacyPosKeys = await page.evaluate(() =>
      Object.keys(localStorage).filter((k) => k.startsWith('outpost.notes.positions.')),
    );
    expect(legacyPosKeys).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 5. Two-level browser cache opt-out live cross-tab wipe & Shared Device
//    Session idle warning / "Stay signed in" / last-tab close auto sign-out.
// ---------------------------------------------------------------------------
test.describe('Zero-Wait privacy lifecycle: two-level browser cache wipe and Shared Device Session', () => {
  test.use({ preSeedAdmin: true });

  test('live-wipes IndexedDB cache, outpost-note-recovery, and user-identifying localStorage across open tabs on both User and Admin opt-out without signing out', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    const me = (await (await context.request.get(`${origin}/api/v1/me`)).json()) as { id: string };

    const seedSiblingArtifacts = async (targetPage: Page) => {
      await targetPage.evaluate(async (uid) => {
        localStorage.setItem(
          `outpost.recent.items.${uid}`,
          JSON.stringify([{ kind: 'note', id: 'n1', title: 'Secret' }]),
        );
        localStorage.setItem(
          `outpost.search.recent.${uid}`,
          JSON.stringify([{ query: 'private-query' }]),
        );
        await new Promise<void>((resolve, reject) => {
          const req = indexedDB.open('outpost-note-recovery', 1);
          req.onupgradeneeded = () => {
            if (!req.result.objectStoreNames.contains('drafts')) {
              req.result.createObjectStore('drafts').createIndex('expiresAt', 'expiresAt');
            }
          };
          req.onerror = () => reject(req.error);
          req.onsuccess = () => {
            const db = req.result;
            try {
              const tx = db.transaction('drafts', 'readwrite');
              tx.objectStore('drafts').put(
                { content: 'Unsaved private draft', expiresAt: Date.now() + 60_000 },
                ['draft', uid, 'tab-zw', 'note-zw'],
              );
              tx.oncomplete = () => {
                db.close();
                resolve();
              };
              tx.onabort = () => {
                db.close();
                reject(tx.error);
              };
            } catch (err) {
              db.close();
              reject(err);
            }
          };
        });
      }, me.id);
    };

    const auditSiblingStorage = async (targetPage: Page) =>
      targetPage.evaluate(async (uid) => {
        const userKeys: string[] = [];
        for (let i = 0; i < localStorage.length; i += 1) {
          const k = localStorage.key(i);
          if (k && (k.includes(uid) || k.startsWith('outpost.emoji.') || k === 'outpost.shell')) {
            userKeys.push(k);
          }
        }
        const existingDbs =
          typeof indexedDB.databases === 'function'
            ? new Set(
                (await indexedDB.databases())
                  .map((d) => d.name)
                  .filter((n): n is string => Boolean(n)),
              )
            : null;
        const countStore = (dbName: string, storeName: string) => {
          if (existingDbs && !existingDbs.has(dbName)) return Promise.resolve(0);
          return new Promise<number>((resolve) => {
            const req = indexedDB.open(dbName, 1);
            req.onerror = () => resolve(-1);
            req.onsuccess = () => {
              const db = req.result;
              if (!db.objectStoreNames.contains(storeName)) {
                db.close();
                resolve(0);
                return;
              }
              try {
                const tx = db.transaction(storeName, 'readonly');
                const keysReq = tx.objectStore(storeName).getAllKeys();
                keysReq.onsuccess = () => {
                  const keys = (keysReq.result as unknown[]).filter(
                    (k) => !Array.isArray(k) || k[0] !== 'logout',
                  );
                  db.close();
                  resolve(keys.length);
                };
                keysReq.onerror = () => {
                  db.close();
                  resolve(-1);
                };
              } catch {
                db.close();
                resolve(-1);
              }
            };
          });
        };
        const cacheDb = `outpost-cache-v1-${encodeURIComponent(uid)}`;
        return {
          userKeys,
          cacheSnapshots: await countStore(cacheDb, 'snapshots'),
          cacheRecords: await countStore(cacheDb, 'records'),
          noteRecoveryDrafts: await countStore('outpost-note-recovery', 'drafts'),
        };
      }, me.id);

    await page.goto('/settings/security');
    const cacheSection = page.getByTestId('browser-cache-settings');
    const userCacheSwitch = cacheSection.getByRole('switch');
    await expect(userCacheSwitch).toBeChecked();

    const siblingPage = await context.newPage();
    try {
      await siblingPage.goto('/notes');
      await expect(
        siblingPage.getByRole('heading', { level: 1, name: 'Notes', exact: true }),
      ).toBeVisible();

      // Wait until sibling tab has populated IndexedDB cache snapshots before toggling OFF.
      await expect
        .poll(async () => (await auditSiblingStorage(siblingPage)).cacheSnapshots)
        .toBeGreaterThan(0);

      // Level 1: User toggles browser_cache_enabled OFF -> live cross-tab wipe without signing out!
      await seedSiblingArtifacts(siblingPage);
      const userOffResp = page.waitForResponse(
        (r) =>
          r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok(),
      );
      await userCacheSwitch.click();
      await userOffResp;
      await expect(userCacheSwitch).not.toBeChecked();

      await expect
        .poll(() => auditSiblingStorage(siblingPage))
        .toEqual({ userKeys: [], cacheSnapshots: 0, cacheRecords: 0, noteRecoveryDrafts: 0 });
      await expect(siblingPage.getByTestId('workspace-shell')).toBeVisible();

      // Re-enable User cache, reload sibling so IndexedDB repopulates, and re-seed drafts/localStorage.
      const userOnResp = page.waitForResponse(
        (r) =>
          r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok(),
      );
      await userCacheSwitch.click();
      await userOnResp;
      await expect(userCacheSwitch).toBeChecked();

      await siblingPage.reload();
      await expect(
        siblingPage.getByRole('heading', { level: 1, name: 'Notes', exact: true }),
      ).toBeVisible();
      await expect
        .poll(async () => (await auditSiblingStorage(siblingPage)).cacheSnapshots)
        .toBeGreaterThan(0);
      await seedSiblingArtifacts(siblingPage);

      // Level 2: Admin disables browser caching Instance-wide -> live SSE wipe across sibling tab without signing out!
      await page.goto('/admin/general');
      const adminCacheSwitch = page.getByTestId('browser-cache-switch');
      await expect(adminCacheSwitch).toBeChecked();
      await adminCacheSwitch.click();
      await expect(adminCacheSwitch).not.toBeChecked();

      await expect
        .poll(() => auditSiblingStorage(siblingPage))
        .toEqual({ userKeys: [], cacheSnapshots: 0, cacheRecords: 0, noteRecoveryDrafts: 0 });
      await expect(siblingPage.getByTestId('workspace-shell')).toBeVisible();

      // User Settings -> Security reflects Admin override cleanly.
      await page.goto('/settings/security');
      await expect(cacheSection).toHaveAttribute('data-admin-disabled', 'true');
      await expect(userCacheSwitch).toBeDisabled();
      await expect(userCacheSwitch).not.toBeChecked();
    } finally {
      await siblingPage.close();
    }
  });

  test('enforces Shared Device Session zero persistent storage, 2-minute idle warning with Stay signed in, and last-tab close auto sign-out', async ({
    browser,
    context,
    origin,
    dataDir,
  }) => {
    await post(context, origin, '/auth/setup', admin);

    // Fresh context simulates a public/shared browser signing in with "Shared device" checked.
    const sharedCtx = await newTestContext(browser, { baseURL: origin, serviceWorkers: 'block' });
    try {
      const sharedPage = await sharedCtx.newPage();
      await sharedPage.goto('/login');
      const sharedCheckbox = sharedPage.getByTestId('shared-device-checkbox');
      await expect(sharedCheckbox).toBeVisible();
      await sharedCheckbox.check();
      await sharedPage.getByLabel('Email or username', { exact: true }).fill(admin.email);
      await sharedPage.getByLabel('Password', { exact: true }).fill(admin.password);
      await sharedPage.getByRole('button', { name: 'Sign in', exact: true }).click();
      await expect(sharedPage).toHaveURL(/\/mail/);
      await expect(sharedPage.locator('html')).toHaveAttribute(
        'data-shared-device-monitor',
        'ready',
      );

      const me = (await profile(sharedPage)) as {
        id: string;
        session?: { id: string; shared_device: boolean; idle_expires_at: string };
      };
      expect(me.session?.shared_device).toBe(true);
      const sessionID = me.session!.id;

      // Session cookie must be a non-persistent session cookie (expires === -1) and write 0 persistent storage.
      const cookies = await sharedCtx.cookies(origin);
      const sessionCookie = cookies.find(
        (c) => c.name === '__Host-outpost_session' || c.name === 'outpost_session',
      );
      expect(sessionCookie).toBeDefined();
      expect(sessionCookie!.expires).toBe(-1);

      const storageAudit = await sharedPage.evaluate(async (uid) => {
        const userKeys: string[] = [];
        for (let i = 0; i < localStorage.length; i += 1) {
          const k = localStorage.key(i);
          if (k && (k.includes(uid) || k.startsWith('outpost.emoji.') || k === 'outpost.shell')) {
            userKeys.push(k);
          }
        }
        const dbs =
          typeof indexedDB.databases === 'function'
            ? (await indexedDB.databases()).map((d) => d.name).filter(Boolean)
            : [];
        return { userKeys, dbs };
      }, me.id);
      expect(storageAudit.userKeys).toEqual([]);
      expect(storageAudit.dbs).not.toContain(`outpost-cache-v1-${encodeURIComponent(me.id)}`);
      expect(storageAudit.dbs).not.toContain('outpost-note-recovery');

      // 1. Backdate the Shared Device Session's idle deadline in SQLite into the 2-minute warning window
      //    so the REAL Go server returns a near-expiry idle_expires_at (zero route mocking, zero sleeps).
      const warnExpiry = new Date(Date.now() + 90_000);
      const oldLastSeen = new Date(warnExpiry.getTime() - 30 * 60_000);
      {
        const db = new DatabaseSync(join(dataDir, 'outpost.db'));
        try {
          db.exec('PRAGMA busy_timeout = 5000');
          db.prepare('UPDATE sessions SET last_seen_at = ?, idle_expires_at = ? WHERE id = ?').run(
            sqliteTimestamp(oldLastSeen),
            sqliteTimestamp(warnExpiry),
            sessionID,
          );
        } finally {
          db.close();
        }
      }

      // Reloading picks up the real server idle_expires_at and opens the quiet 2-minute idle warning modal.
      await sharedPage.reload();
      await expect(sharedPage.locator('html')).toHaveAttribute(
        'data-shared-device-monitor',
        'ready',
      );
      const warningDialog = sharedPage.getByTestId('shared-device-idle-warning');
      await expect(warningDialog).toBeVisible();
      await expect(sharedPage.getByTestId('shared-device-countdown')).toBeVisible();
      expect(await warningDialog.evaluate((el) => el.matches(':modal'))).toBe(true);

      // Clicking "Stay signed in" calls POST /api/v1/auth/shared-session/activity, extends the server deadline,
      // and dismisses the warning modal.
      let activityReqHeaders: Record<string, string> | null = null;
      sharedPage.on('request', (req) => {
        if (new URL(req.url()).pathname === '/api/v1/auth/shared-session/activity') {
          activityReqHeaders = req.headers();
        }
      });
      const extendResp = sharedPage.waitForResponse(
        (r) => new URL(r.url()).pathname === '/api/v1/auth/shared-session/activity' && r.ok(),
      );
      await sharedPage.getByTestId('shared-device-stay-signed-in').click();
      await extendResp;
      await expect(warningDialog).toHaveCount(0);
      expect(activityReqHeaders?.['x-outpost-activity']).toBe('interactive');
      expect(activityReqHeaders?.['x-outpost-tab-id']).toBeTruthy();
      const tabID = activityReqHeaders!['x-outpost-tab-id']!;

      const extended = (await profile(sharedPage)) as { session?: { idle_expires_at: string } };
      expect(Date.parse(extended.session!.idle_expires_at)).toBeGreaterThan(
        Date.now() + 10 * 60_000,
      );

      // 2. Last-tab close auto sign-out: navigating the last open tab away fires the real browser
      //    pagehide keepalive POST /api/v1/auth/shared-session/closing with X-Outpost-Tab-ID,
      //    setting closing_deadline_at and closing_tab_id on the server. Navigating to about:blank
      //    before closing the sole tab lets Chromium's network service finish dispatching the
      //    keepalive fetch deterministically (unlike CDP closing the sole WebContents in the
      //    BrowserContext). Once the 15-second grace window elapses (simulated deterministically
      //    by backdating closing_deadline_at in SQLite), reopening a tab in the same browser
      //    context (Chromium "Continue where you left off") is signed out to /login!
      await expect(sharedPage.locator('html')).toHaveAttribute(
        'data-shared-device-monitor',
        'ready',
      );
      await sharedPage.goto('about:blank');

      await expect
        .poll(
          () => {
            const db = new DatabaseSync(join(dataDir, 'outpost.db'));
            try {
              db.exec('PRAGMA busy_timeout = 5000');
              const row = db
                .prepare('SELECT closing_deadline_at, closing_tab_id FROM sessions WHERE id = ?')
                .get(sessionID) as
                | { closing_deadline_at?: string | null; closing_tab_id?: string }
                | undefined;
              return {
                closingDeadlineAt: row?.closing_deadline_at ?? null,
                closingTabID: row?.closing_tab_id ?? '',
              };
            } finally {
              db.close();
            }
          },
          {
            message:
              'Server records closing_deadline_at and closing_tab_id after last tab pagehide',
          },
        )
        .toEqual({
          closingDeadlineAt: expect.any(String),
          closingTabID: tabID,
        });

      await sharedPage.close();

      // Advance past the 15-second close grace deadline deterministically (zero wall-clock sleep).
      {
        const db = new DatabaseSync(join(dataDir, 'outpost.db'));
        try {
          db.exec('PRAGMA busy_timeout = 5000');
          db.prepare('UPDATE sessions SET closing_deadline_at = ? WHERE id = ?').run(
            sqliteTimestamp(new Date(Date.now() - 60_000)),
            sessionID,
          );
        } finally {
          db.close();
        }
      }

      // Reopen a tab in the same BrowserContext (cookie still present): server revokes session and redirects to /login.
      const reopenedPage = await sharedCtx.newPage();
      await reopenedPage.goto('/mail');
      await expect(reopenedPage).toHaveURL((url) => url.pathname === '/login');
    } finally {
      await sharedCtx.close();
    }
  });
});
