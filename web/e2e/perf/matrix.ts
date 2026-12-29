import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  expect,
  test,
  type CDPSession,
  type Locator,
  type Page,
  type Request,
} from '@playwright/test';
import {
  SEED_EMAIL,
  SEED_PASSWORD,
  startReferencePerfInstance,
  type PerfInstance,
} from './instance';

interface MetricSummary {
  value: number;
  unit: 'ms';
  samples: number;
  p50_ms: number;
  p95_ms: number;
  max_ms: number;
  target_ms: number;
}

interface ProfileConfig {
  id: 'idle' | 'throttled';
  label: string;
  cpuThrottlingRate: number;
  network: {
    preset: 'broadband' | 'fast-3g';
    latencyMs: number;
    downloadBps: number;
    uploadBps: number;
  };
  targets: {
    warmAppSwitchMs: number;
    mailViewSwitchMs: number;
    prewarmedMailOpenMs: number;
    prewarmedNoteOpenMs: number;
    calendarRangeSwitchMs: number;
    coldReloadFmpMs: number;
  };
}

// ADR-0040 Reference Workspace performance profiles:
// - idle: unthrottled broadband / local loopback
// - throttled: Chromium CDP 6x CPU slowdown + Chrome DevTools Fast 3G (150ms RTT, 1.6 Mbps down, 750 Kbps up)
const PROFILES: readonly ProfileConfig[] = [
  {
    id: 'idle',
    label: 'Idle / Broadband',
    cpuThrottlingRate: 1,
    network: {
      preset: 'broadband',
      latencyMs: 0,
      downloadBps: -1,
      uploadBps: -1,
    },
    targets: {
      warmAppSwitchMs: 50,
      mailViewSwitchMs: 50,
      prewarmedMailOpenMs: 50,
      prewarmedNoteOpenMs: 50,
      calendarRangeSwitchMs: 50,
      coldReloadFmpMs: 200,
    },
  },
  {
    id: 'throttled',
    label: 'Throttled (6x CPU / Fast 3G)',
    cpuThrottlingRate: 6,
    network: {
      preset: 'fast-3g',
      latencyMs: 150,
      downloadBps: Math.floor((1.6 * 1024 * 1024) / 8),
      uploadBps: Math.floor((750 * 1024) / 8),
    },
    targets: {
      warmAppSwitchMs: 150,
      mailViewSwitchMs: 150,
      prewarmedMailOpenMs: 150,
      prewarmedNoteOpenMs: 150,
      calendarRangeSwitchMs: 150,
      coldReloadFmpMs: 1500,
    },
  },
];

function visibleApp(page: Page): Locator {
  return page.locator('[data-activity-state="visible"]');
}

function roundMs(val: number): number {
  return Math.round(val * 100) / 100;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  const idx = Math.max(0, Math.min(sorted.length - 1, rank));
  return sorted[idx]!;
}

// Alerts use the median (p50) as the primary metric value so a single runner GC
// pause never dominates a nightly signal, while p95 and max are recorded in the
// structured JSON for diagnostic trend inspection.
function summarize(samples: readonly number[], targetMs: number): MetricSummary {
  const sorted = [...samples].sort((a, b) => a - b);
  const p50 = roundMs(percentile(sorted, 50));
  const p95 = roundMs(percentile(sorted, 95));
  const max = roundMs(sorted[sorted.length - 1] ?? 0);
  return {
    value: p50,
    unit: 'ms',
    samples: sorted.length,
    p50_ms: p50,
    p95_ms: p95,
    max_ms: max,
    target_ms: targetMs,
  };
}

interface TrafficTracker {
  isSSEConnected: () => boolean;
  inFlightCount: () => number;
  reset: () => void;
}

function trackApiTraffic(page: Page): TrafficTracker {
  let sseConnected = false;
  const inFlight = new Set<Request>();
  page.on('request', (req) => {
    try {
      const url = new URL(req.url());
      if (!url.pathname.startsWith('/api/v1/')) return;
      if (url.pathname === '/api/v1/events' || url.pathname === '/api/v1/admin/events') return;
      inFlight.add(req);
    } catch {
      // ignore
    }
  });
  page.on('response', (res) => {
    try {
      const url = new URL(res.url());
      if (url.pathname === '/api/v1/events' && res.status() === 200) {
        sseConnected = true;
      }
    } catch {
      // ignore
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
    reset: () => {
      sseConnected = false;
      inFlight.clear();
    },
  };
}

async function readWarmupAudit(page: Page, userID: string) {
  return page.evaluate(async (uid) => {
    const empty = {
      appsWithSnapshots: [] as string[],
      mailHtmlCount: 0,
      mailDetailCount: 0,
      noteBodyCount: 0,
      calendarOccCount: 0,
      driveRecursiveReady: false,
    };
    const dbName = `outpost-cache-v1-${encodeURIComponent(uid)}`;
    const dbs = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
    if (!dbs.some((d) => d.name === dbName)) {
      return empty;
    }
    return new Promise<typeof empty>((resolve) => {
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
          const recs = (recReq.result ?? []) as Array<{ app?: string; entityType?: string }>;
          const apps = new Set<string>();
          let mailHtmlCount = 0;
          let mailDetailCount = 0;
          let noteBodyCount = 0;
          let calendarOccCount = 0;
          let driveRecursiveReady = false;
          for (const s of snaps) {
            if (s.app) apps.add(s.app);
            if (s.app === 'mail' && s.tier === 'mail_html') mailHtmlCount += 1;
            if (s.app === 'mail' && s.tier === 'detail') mailDetailCount += 1;
            if (s.app === 'notes' && s.tier === 'note_body') noteBodyCount += 1;
            if (
              s.app === 'calendar' &&
              Array.isArray(s.queryKey) &&
              s.queryKey[2] === 'occurrences'
            ) {
              calendarOccCount += 1;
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

async function waitForWarmupComplete(
  page: Page,
  tracker: TrafficTracker,
  userID: string,
): Promise<void> {
  await expect
    .poll(() => tracker.isSSEConnected(), { message: 'SSE stream opens', timeout: 30_000 })
    .toBe(true);
  await expect
    .poll(
      async () => {
        const audit = await readWarmupAudit(page, userID);
        const coreApps = ['calendar', 'contacts', 'drive', 'mail', 'notes', 'tasks'];
        return {
          hasAllApps: coreApps.every((a) => audit.appsWithSnapshots.includes(a)),
          hasMailBodies: audit.mailDetailCount >= 2,
          hasNoteBodies: audit.noteBodyCount >= 2,
          hasCalendarOcc: audit.calendarOccCount > 0,
          hasDrive: audit.driveRecursiveReady,
          inFlight: tracker.inFlightCount(),
        };
      },
      {
        message: 'Background warm-up populates all 6 Apps with 0 in-flight requests',
        timeout: 120_000,
      },
    )
    .toEqual({
      hasAllApps: true,
      hasMailBodies: true,
      hasNoteBodies: true,
      hasCalendarOcc: true,
      hasDrive: true,
      inFlight: 0,
    });
}

async function applyProfile(cdp: CDPSession, profile: ProfileConfig): Promise<void> {
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: profile.cpuThrottlingRate });
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: profile.network.latencyMs,
    downloadThroughput: profile.network.downloadBps,
    uploadThroughput: profile.network.uploadBps,
  });
}

/**
 * Measures an interaction strictly inside the browser (zero Node/Playwright
 * polling backoff):
 * 1. Captures `performance.now()` on the real DOM `click` event (capture phase).
 * 2. Watches `document.body` via `MutationObserver` until `checkReady(arg)`
 *    returns true.
 * 3. Stops the clock on the immediately following `requestAnimationFrame` so
 *    layout & paint are included without Playwright retry-interval distortion.
 */
async function measureInPageClick(
  page: Page,
  target: Locator,
  predicateExpr: string,
  arg: Record<string, unknown>,
  label: string,
  timeoutMs = 30_000,
): Promise<number> {
  await expect(target).toBeVisible();
  const timingPromise = page.evaluate(
    ({ predSrc, predArg, timeout, desc }) =>
      new Promise<number>((resolve, reject) => {
        const pred = new Function('arg', `return (${predSrc})(arg);`) as (
          a: Record<string, unknown>,
        ) => boolean;
        let startTime: number | null = null;
        let settled = false;
        let observer: MutationObserver | null = null;
        let rafId = 0;

        const cleanup = () => {
          window.removeEventListener('click', onClick, true);
          observer?.disconnect();
          if (rafId) cancelAnimationFrame(rafId);
          clearTimeout(timer);
        };

        const check = () => {
          if (settled || startTime === null) return;
          if (!pred(predArg)) return;
          settled = true;
          const startedAt = startTime;
          cleanup();
          requestAnimationFrame(() => {
            resolve(Math.round((performance.now() - startedAt) * 100) / 100);
          });
        };

        const onClick = () => {
          startTime = performance.now();
          // Check once on microtask + animation frame in case React commits synchronously.
          queueMicrotask(check);
          rafId = requestAnimationFrame(check);
        };

        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(`Timed out after ${timeout}ms waiting for in-page transition: ${desc}`));
        }, timeout);

        observer = new MutationObserver(check);
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true,
        });
        window.addEventListener('click', onClick, { capture: true, once: true });
      }),
    { predSrc: predicateExpr, predArg: arg, timeout: timeoutMs, desc: label },
  );

  await target.click();
  return timingPromise;
}

const PRED_VISIBLE_SELECTOR = `(arg) => {
  const host = document.querySelector('[data-activity-state="visible"]');
  if (!host) return false;
  const el = host.querySelector(arg.selector);
  if (!el) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}`;

const PRED_MAIL_VIEW_READY = `(arg) => {
  const host = document.querySelector('[data-activity-state="visible"]');
  if (!host) return false;
  const buttons = host.querySelectorAll('[data-testid="mail-views-list"] button');
  const btn = buttons[arg.index];
  if (!btn || btn.getAttribute('aria-current') !== 'page') return false;
  const pane = host.querySelector('[data-testid="mail-list-pane"]');
  if (!pane) return false;
  if (pane.querySelector('[aria-busy="true"]')) return false;
  const firstRow = pane.querySelector('li.mail-row-item[data-row-id]');
  if (arg.expectedFirstRowId) {
    return Boolean(firstRow && firstRow.getAttribute('data-row-id') === arg.expectedFirstRowId);
  }
  return Boolean(firstRow || pane.querySelector('.empty-state, .mail-empty'));
}`;

const PRED_MAIL_THREAD_READY = `(arg) => {
  const host = document.querySelector('[data-activity-state="visible"]');
  if (!host) return false;
  const row = host.querySelector('li.mail-row-item[data-row-id="' + CSS.escape(arg.rowId) + '"]');
  if (!row || row.getAttribute('data-selected') !== 'true') return false;
  const reader = host.querySelector('[data-testid="mail-reading-pane"]');
  if (!reader) return false;
  const subj = reader.querySelector('.mail-message-subject');
  if (!subj || (subj.textContent || '').trim() !== arg.subject) return false;
  const bodies = reader.querySelectorAll('[data-testid="mail-message-body"]');
  for (const body of bodies) {
    if (body.getAttribute('role') === 'status') continue;
    const iframe = body.querySelector('[data-testid="mail-html-frame"]');
    if (iframe) {
      if ((iframe.getAttribute('srcdoc') || '').length > 0) return true;
      continue;
    }
    if ((body.textContent || '').trim().length > 0) return true;
  }
  return false;
}`;

const PRED_NOTE_OPEN_READY = `(arg) => {
  const host = document.querySelector('[data-activity-state="visible"]');
  if (!host) return false;
  const editor = host.querySelector('[role="textbox"][aria-label="Note editor"]');
  if (!editor) return false;
  const rect = editor.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const suffix = '/' + arg.noteName + '.md';
  const exact = arg.noteName + '.md';
  const text = host.textContent || '';
  return text.includes(suffix) || text.includes(exact);
}`;

const PRED_CALENDAR_RANGE_READY = `(arg) => {
  const host = document.querySelector('[data-activity-state="visible"]');
  if (!host) return false;
  const heading = host.querySelector('#calendar-view-heading');
  if (!heading) return false;
  const nextText = (heading.getAttribute('aria-label') || heading.textContent || '').trim();
  if (!nextText || nextText === arg.beforeHeading) return false;
  const dayCells = host.querySelectorAll('.calendar-month-day[data-calendar-day]');
  return dayCells.length >= 28;
}`;

async function measureProfile(
  page: Page,
  cdp: CDPSession,
  tracker: TrafficTracker,
  origin: string,
  userID: string,
  profile: ProfileConfig,
): Promise<Record<string, MetricSummary>> {
  const navRail = page.getByRole('navigation', { name: 'Workspace navigation' });

  // Warm and mount all 6 Apps at full speed first so we measure true warm-cache
  // interaction latency under the target CPU/network profile. Reset SSE state
  // before each profile's navigation so every profile verifies its own stream.
  await applyProfile(cdp, PROFILES[0]!);
  tracker.reset();
  await page.goto(`${origin}/mail`);
  await expect(visibleApp(page).getByTestId('mail-list-pane')).toBeVisible();
  await expect(visibleApp(page).locator('li.mail-row-item').first()).toBeVisible();
  await waitForWarmupComplete(page, tracker, userID);

  // Mount every kept-alive App slot once so <Activity> hosts all 6 Apps,
  // verifying an App-exclusive landmark for each App (including Contacts).
  await navRail.getByRole('link', { name: 'Calendar' }).click();
  await expect(visibleApp(page).locator('section.calendar-workspace')).toBeVisible();
  await page.keyboard.press('m');
  await expect(visibleApp(page).locator('.calendar-month-grid')).toBeVisible();

  await navRail.getByRole('link', { name: 'Contacts' }).click();
  await expect(
    visibleApp(page).locator('section.contacts-list[aria-label="Contact list"]'),
  ).toBeVisible();

  await navRail.getByRole('link', { name: 'Tasks' }).click();
  await expect(visibleApp(page).getByTestId('tasks-board')).toBeVisible();

  await navRail.getByRole('link', { name: 'Drive' }).click();
  await expect(visibleApp(page).getByRole('table', { name: 'All files list' })).toBeVisible();

  await navRail.getByRole('link', { name: 'Notes' }).click();
  await expect(visibleApp(page).getByRole('navigation', { name: 'Notes list' })).toBeVisible();

  await navRail.getByRole('link', { name: /^Mail/ }).click();
  await expect(visibleApp(page).getByTestId('mail-list-pane')).toBeVisible();
  await expect.poll(() => tracker.inFlightCount(), { timeout: 30_000 }).toBe(0);

  // Probe each Mail View's expected first row ID while unthrottled so the timed
  // Mail View switches verify that the actual list rows rendered for each view.
  const viewsList = visibleApp(page).getByTestId('pillar-sidebar').getByTestId('mail-views-list');
  await expect(viewsList).toBeVisible();
  const viewButtons = viewsList.getByRole('button');
  const viewCount = Math.min(await viewButtons.count(), 4);
  expect(
    viewCount,
    'Expected at least 2 visible Mail Views in Reference Workspace',
  ).toBeGreaterThanOrEqual(2);
  const viewExpectedFirstRow: string[] = [];
  for (let i = 0; i < viewCount; i += 1) {
    const btn = viewButtons.nth(i);
    await btn.click();
    await expect(btn).toHaveAttribute('aria-current', 'page');
    await expect.poll(() => tracker.inFlightCount(), { timeout: 30_000 }).toBe(0);
    const firstRowId = await visibleApp(page)
      .locator('li.mail-row-item[data-row-id]')
      .first()
      .getAttribute('data-row-id')
      .catch(() => null);
    viewExpectedFirstRow.push(firstRowId ?? '');
  }
  await viewButtons.nth(0).click();
  await expect(viewButtons.nth(0)).toHaveAttribute('aria-current', 'page');
  await expect.poll(() => tracker.inFlightCount(), { timeout: 30_000 }).toBe(0);

  // Activate the target CDP CPU + network profile for all timed measurements.
  await applyProfile(cdp, profile);

  // 1. Warm App switch across all 6 Apps (3 full cycles = 18 switches).
  const appSwitchSamples: number[] = [];
  const appSteps: ReadonlyArray<{ name: string; link: RegExp | string; selector: string }> = [
    { name: 'Calendar', link: 'Calendar', selector: 'section.calendar-workspace' },
    {
      name: 'Contacts',
      link: 'Contacts',
      selector: 'section.contacts-list[aria-label="Contact list"]',
    },
    { name: 'Tasks', link: 'Tasks', selector: '[data-testid="tasks-board"]' },
    { name: 'Drive', link: 'Drive', selector: 'table[aria-label="All files list"]' },
    { name: 'Notes', link: 'Notes', selector: 'nav[aria-label="Notes list"]' },
    { name: 'Mail', link: /^Mail/, selector: '[data-testid="mail-list-pane"]' },
  ];
  for (let round = 0; round < 3; round += 1) {
    for (const step of appSteps) {
      const dt = await measureInPageClick(
        page,
        navRail.getByRole('link', { name: step.link }),
        PRED_VISIBLE_SELECTOR,
        { selector: step.selector },
        `warm app switch -> ${step.name}`,
      );
      appSwitchSamples.push(dt);
    }
  }

  // 2. Warm Mail View switches across visible Mail Views (3 cycles).
  const mailViewSamples: number[] = [];
  for (let round = 0; round < 3; round += 1) {
    for (let i = 1; i < viewCount; i += 1) {
      const dt = await measureInPageClick(
        page,
        viewButtons.nth(i),
        PRED_MAIL_VIEW_READY,
        { index: i, expectedFirstRowId: viewExpectedFirstRow[i] },
        `mail view switch -> index ${i}`,
      );
      mailViewSamples.push(dt);
    }
    const dt = await measureInPageClick(
      page,
      viewButtons.nth(0),
      PRED_MAIL_VIEW_READY,
      { index: 0, expectedFirstRowId: viewExpectedFirstRow[0] },
      'mail view switch -> index 0',
    );
    mailViewSamples.push(dt);
  }

  // 3. Prewarmed Email thread opens (toggle between top 3 visible rows, 3 cycles = 9 opens).
  //    Wait for both the thread subject AND rendered message body inside mail-reading-pane.
  const mailOpenSamples: number[] = [];
  const mailRows = visibleApp(page).locator('li.mail-row-item[data-row-id]');
  const rowCount = Math.min(await mailRows.count(), 3);
  expect(rowCount, 'Expected at least 2 seeded Mail rows').toBeGreaterThanOrEqual(2);
  const rowMeta: Array<{ id: string; subject: string }> = [];
  for (let i = 0; i < rowCount; i += 1) {
    const row = mailRows.nth(i);
    const id = (await row.getAttribute('data-row-id')) ?? '';
    const subject = ((await row.locator('.mail-row-subject').first().textContent()) ?? '').trim();
    expect(id.length, `Expected data-row-id on mail row ${i}`).toBeGreaterThan(0);
    expect(subject.length, `Expected subject on mail row ${i}`).toBeGreaterThan(0);
    rowMeta.push({ id, subject });
  }
  for (let round = 0; round < 3; round += 1) {
    for (let i = 0; i < rowCount; i += 1) {
      const meta = rowMeta[i]!;
      const dt = await measureInPageClick(
        page,
        visibleApp(page).locator(`li.mail-row-item[data-row-id="${meta.id}"]`),
        PRED_MAIL_THREAD_READY,
        { rowId: meta.id, subject: meta.subject },
        `prewarmed mail open -> ${meta.subject}`,
      );
      mailOpenSamples.push(dt);
    }
  }

  // 4. Prewarmed Note opens (toggle between top 3 visible Notes, 3 cycles = 9 opens).
  const noteOpenSamples: number[] = [];
  await navRail.getByRole('link', { name: 'Notes' }).click();
  const notesList = visibleApp(page).getByRole('navigation', { name: 'Notes list' });
  await expect(notesList).toBeVisible();
  const noteLinks = notesList.getByRole('link');
  const noteCount = Math.min(await noteLinks.count(), 3);
  expect(noteCount, 'Expected at least 2 seeded Notes').toBeGreaterThanOrEqual(2);
  const noteTitles: string[] = [];
  for (let i = 0; i < noteCount; i += 1) {
    const label =
      (await noteLinks.nth(i).getAttribute('aria-label'))?.trim() ||
      (await noteLinks.nth(i).innerText()).split('\n')[0]?.trim() ||
      '';
    expect(label.length, `Expected non-empty title on note link ${i}`).toBeGreaterThan(0);
    noteTitles.push(label);
  }
  for (let round = 0; round < 3; round += 1) {
    for (let i = 0; i < noteCount; i += 1) {
      const noteName = noteTitles[i]!;
      const dt = await measureInPageClick(
        page,
        noteLinks.nth(i),
        PRED_NOTE_OPEN_READY,
        { noteName },
        `prewarmed note open -> ${noteName}`,
      );
      noteOpenSamples.push(dt);
    }
  }

  // 5. In-window Calendar range switches (month view: forward 3 months, back 3 months = 6 switches).
  //    Wait for #calendar-view-heading to update AND month grid day cells to paint.
  const calendarSamples: number[] = [];
  await navRail.getByRole('link', { name: 'Calendar' }).click();
  await expect(visibleApp(page).locator('section.calendar-workspace')).toBeVisible();
  const nextPeriod = visibleApp(page).getByRole('button', { name: 'Next period', exact: true });
  const prevPeriod = visibleApp(page).getByRole('button', { name: 'Previous period', exact: true });
  const readCalendarHeading = () =>
    page.evaluate(() => {
      const host = document.querySelector('[data-activity-state="visible"]');
      const h = host?.querySelector('#calendar-view-heading');
      return (h?.getAttribute('aria-label') || h?.textContent || '').trim();
    });
  for (let step = 0; step < 3; step += 1) {
    const beforeHeading = await readCalendarHeading();
    const dt = await measureInPageClick(
      page,
      nextPeriod,
      PRED_CALENDAR_RANGE_READY,
      { beforeHeading },
      `calendar next period (from ${beforeHeading})`,
    );
    calendarSamples.push(dt);
  }
  for (let step = 0; step < 3; step += 1) {
    const beforeHeading = await readCalendarHeading();
    const dt = await measureInPageClick(
      page,
      prevPeriod,
      PRED_CALENDAR_RANGE_READY,
      { beforeHeading },
      `calendar prev period (from ${beforeHeading})`,
    );
    calendarSamples.push(dt);
  }
  await visibleApp(page).getByRole('button', { name: 'Today', exact: true }).click();

  // 6. Cold reload from warm IndexedDB cache (active App = /mail, 3 reloads -> median FMP).
  //    Uses an in-page init-script MutationObserver so FMP is timestamped directly
  //    at navigationStart -> first painted Mail row with zero Playwright polling delay.
  await navRail.getByRole('link', { name: /^Mail/ }).click();
  await expect(visibleApp(page).getByTestId('mail-list-pane')).toBeVisible();
  const coldReloadSamples: number[] = [];
  for (let run = 0; run < 3; run += 1) {
    await page.reload({ waitUntil: 'domcontentloaded' });
    const fmpMs = await page.evaluate(() => {
      const w = window as unknown as { __outpostPerfFmpPromise?: Promise<number> };
      if (!w.__outpostPerfFmpPromise) {
        throw new Error('Missing __outpostPerfFmpPromise init script hook');
      }
      return w.__outpostPerfFmpPromise;
    });
    coldReloadSamples.push(fmpMs);
  }

  return {
    warm_app_switch_ms: summarize(appSwitchSamples, profile.targets.warmAppSwitchMs),
    mail_view_switch_ms: summarize(mailViewSamples, profile.targets.mailViewSwitchMs),
    prewarmed_mail_open_ms: summarize(mailOpenSamples, profile.targets.prewarmedMailOpenMs),
    prewarmed_note_open_ms: summarize(noteOpenSamples, profile.targets.prewarmedNoteOpenMs),
    calendar_range_switch_ms: summarize(calendarSamples, profile.targets.calendarRangeSwitchMs),
    cold_reload_fmp_ms: summarize(coldReloadSamples, profile.targets.coldReloadFmpMs),
  };
}

let instance: PerfInstance;

test.beforeAll(async () => {
  instance = await startReferencePerfInstance();
});

test.afterAll(async () => {
  if (instance) {
    await instance.stop();
  }
});

test('measures Reference Workspace web latency across idle and throttled (6x CPU / Fast 3G) profiles', async ({
  browser,
}) => {
  const startedAt = new Date().toISOString();
  const resultsPath = process.env.OUTPOST_PERF_RESULTS_PATH?.trim();
  const runner =
    process.env.OUTPOST_PERF_RUNNER?.trim() || `local-${process.platform}-${process.arch}`;
  const commit = process.env.OUTPOST_PERF_COMMIT?.trim() || process.env.GITHUB_SHA?.trim() || '';

  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    timezoneId: 'UTC',
    colorScheme: 'light',
    ignoreHTTPSErrors: true,
    serviceWorkers: 'block',
  });
  try {
    // Init script records exact in-page cold-reload FMP (navigationStart -> first
    // painted Mail row + animation frame) without Playwright polling intervals.
    await context.addInitScript(() => {
      const w = window as unknown as { __outpostPerfFmpPromise?: Promise<number> };
      w.__outpostPerfFmpPromise = new Promise<number>((resolve, reject) => {
        let settled = false;
        let observer: MutationObserver | null = null;
        const finish = () => {
          if (settled) return;
          const row = document.querySelector('[data-activity-state="visible"] li.mail-row-item');
          if (!row) return;
          const rect = row.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return;
          settled = true;
          observer?.disconnect();
          clearTimeout(timer);
          requestAnimationFrame(() => {
            resolve(Math.round(performance.now() * 100) / 100);
          });
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          observer?.disconnect();
          reject(new Error('Timed out waiting for cold-reload Mail list FMP'));
        }, 60_000);
        const startObserver = () => {
          finish();
          if (settled) return;
          observer = new MutationObserver(finish);
          observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
          });
        };
        if (document.documentElement) {
          startObserver();
        } else {
          document.addEventListener('DOMContentLoaded', startObserver, { once: true });
        }
      });
    });

    const loginRes = await context.request.post(`${instance.origin}/api/v1/auth/login`, {
      headers: { Origin: instance.origin },
      data: { identifier: SEED_EMAIL, password: SEED_PASSWORD },
    });
    expect(loginRes.ok(), `login failed with status ${loginRes.status()}`).toBe(true);

    const prefRes = await context.request.patch(`${instance.origin}/api/v1/me/preferences`, {
      headers: { Origin: instance.origin },
      data: {
        calendar_timezone: 'UTC',
        mail_mark_read_delay: 'manual',
        mail_conversation_grouping: true,
      },
    });
    expect(prefRes.ok(), `preferences patch failed with status ${prefRes.status()}`).toBe(true);

    const page = await context.newPage();
    const tracker = trackApiTraffic(page);
    const cdp = await context.newCDPSession(page);

    const profileResults: Record<string, unknown> = {};
    const writeSnapshot = async () => {
      const payload = {
        schema_version: 1,
        runner,
        commit,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        seed: instance.seedCounts,
        profiles: profileResults,
      };
      if (resultsPath) {
        await mkdir(dirname(resultsPath), { recursive: true });
        await writeFile(resultsPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
      }
      return payload;
    };

    let lastPayload: unknown = null;
    for (const profile of PROFILES) {
      const metrics = await measureProfile(
        page,
        cdp,
        tracker,
        instance.origin,
        instance.seed.user_id,
        profile,
      );
      profileResults[profile.id] = {
        label: profile.label,
        cpu_throttling_rate: profile.cpuThrottlingRate,
        network: {
          preset: profile.network.preset,
          latency_ms: profile.network.latencyMs,
          download_bps: profile.network.downloadBps,
          upload_bps: profile.network.uploadBps,
        },
        metrics,
      };
      // Persist after each profile so an error in throttled never discards idle metrics.
      lastPayload = await writeSnapshot();
    }

    console.log(JSON.stringify(lastPayload, null, 2));
  } finally {
    await context.close();
  }
});
