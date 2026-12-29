import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BrowserContext, Page } from '@playwright/test';
import {
  connectLocalBridgeMailAccount,
  expect,
  post,
  regularUser,
  setPreferences,
  visibleApp,
  type FakeMailServer,
} from './instance';
import {
  phoneLandmarksForRow,
  phoneRowProblems,
  surfaceRowProblems,
  surfaceStyles,
  type LandmarkReadings,
  type PhoneLandmarkReading,
  type PhoneLandmarkReadings,
  type SurfaceRow,
  type SurfaceSeed,
  type SurfaceStyle,
} from './surface-manifest';

/*
 * Surface walk and in-page appearance helpers. The desktop Surface scenarios in
 * `settings.e2e.ts` and the split phone Surface parity scenarios in
 * `settings-phone-surfaces-*.e2e.ts` share these helpers.
 */

/** Stops transitions and animations for every page load, so a style read right after a switch is the final one. */
export async function turnMotionOff(page: Page) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(
      '*, *::before, *::after { transition: none !important; animation: none !important; }',
    );
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  });
}

/** Switches the Surface style in the open page, without saving it. */
export async function setSurfaceInPage(page: Page, style: SurfaceStyle) {
  await page.evaluate((next) => {
    document.documentElement.dataset.surface = next;
  }, style);
}

/**
 * Switches `data-surface` and/or `data-mode` in-page without a server round-trip
 * or full page reload, suppressing CSS transitions only across the synchronous
 * style flush so subsequent computed-style reads see settled values while later
 * interactions (such as swipe settling) keep normal transitions.
 */
export async function setAppearanceInPage(
  page: Page,
  { surface, mode }: { surface?: SurfaceStyle; mode?: 'light' | 'dark' },
) {
  await page.evaluate(
    ([s, m]) => {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync('*, *::before, *::after { transition: none !important; }');
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      try {
        if (s !== undefined) document.documentElement.dataset.surface = s;
        if (m !== undefined) document.documentElement.dataset.mode = m;
        void document.documentElement.offsetHeight;
      } finally {
        document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
          (entry) => entry !== sheet,
        );
      }
    },
    [surface, mode] as const,
  );
}

/** Asserts that `data-surface` and/or `data-mode` on `<html>` match the expected appearance. */
export async function expectAppearanceInPage(
  page: Page,
  { surface, mode }: { surface?: SurfaceStyle; mode?: 'light' | 'dark' },
) {
  const html = page.locator('html');
  if (surface !== undefined) await expect(html).toHaveAttribute('data-surface', surface);
  if (mode !== undefined) await expect(html).toHaveAttribute('data-mode', mode);
}

/**
 * Reads how the first element matching each selector is drawn in each Surface
 * style: its margins, corners, shadow, borders and background. It switches the
 * style and reads in one step, then puts the page's own style back.
 */
export async function readInEverySurfaceStyle<Key extends string>(
  page: Page,
  selectors: Record<Key, string>,
): Promise<Record<Key, LandmarkReadings>> {
  const active = visibleApp(page);
  for (const selector of Object.values<string>(selectors)) {
    await expect(
      active.locator(selector).first(),
      `${selector} on ${new URL(page.url()).pathname}`,
    ).toBeVisible();
  }
  return page.evaluate(
    ([wanted, styles]) => {
      const root = document.documentElement;
      const saved = root.dataset.surface;
      const activeSlot = document.querySelector('[data-activity-state="visible"]');
      const queryVisible = (selector: string): Element => {
        const scoped = activeSlot?.querySelector(selector);
        if (scoped) return scoped;
        const fallback = Array.from(document.querySelectorAll(selector)).find(
          (el) => !el.closest('[data-activity-state="hidden"]'),
        );
        if (!fallback) throw new Error(`Visible landmark not found for selector: ${selector}`);
        return fallback;
      };
      const read = (selector: string) => {
        const style = getComputedStyle(queryVisible(selector));
        const sides = ['top', 'right', 'bottom', 'left'].map((side) => {
          const width = style.getPropertyValue(`border-${side}-width`);
          const line = style.getPropertyValue(`border-${side}-style`);
          // A border that is not drawn has no colour worth comparing.
          const drawn = parseFloat(width) > 0 && line !== 'none' && line !== 'hidden';
          return drawn
            ? [width, line, style.getPropertyValue(`border-${side}-color`)].join(' ')
            : 'none';
        });
        return JSON.stringify({
          margin: style.margin,
          radius: style.borderRadius,
          shadow: style.boxShadow,
          border: sides,
          background: style.backgroundColor,
          image: style.backgroundImage,
        });
      };
      const readings: Record<string, Record<string, string>> = {};
      for (const key of Object.keys(wanted)) readings[key] = {};
      for (const next of styles) {
        root.dataset.surface = next;
        for (const [key, selector] of Object.entries(wanted)) readings[key]![next] = read(selector);
      }
      if (saved === undefined) delete root.dataset.surface;
      else root.dataset.surface = saved;
      return readings;
    },
    [selectors as Record<string, string>, [...surfaceStyles]] as [Record<string, string>, string[]],
  ) as Promise<Record<Key, LandmarkReadings>>;
}

/** Creates the records the rows ask for and returns each one's ID. */
export async function seedSurfaceRecords(
  rows: SurfaceRow[],
  {
    context,
    origin,
    fakeMail,
    dataDir,
  }: {
    context: BrowserContext;
    origin: string;
    fakeMail: FakeMailServer;
    dataDir: string;
  },
) {
  const create: Record<SurfaceSeed, () => Promise<string>> = {
    mailAccount: async () => (await connectLocalBridgeMailAccount(context, origin, fakeMail)).id,
    adminUser: async () =>
      (await post<{ id: string }>(context, origin, '/admin/users', regularUser)).id,
    task: async () =>
      (await post<{ ref: string }>(context, origin, '/tasks', { title: 'Surface walk Task' })).ref,
    note: async () =>
      (
        await post<{ id: string }>(context, origin, '/notes', {
          name: 'Surface walk.md',
          content: 'Surface walk',
        })
      ).id,
    driveFolder: async () =>
      (
        await post<{ id: string }>(context, origin, '/drive/items/folders', {
          name: 'Surface walk',
        })
      ).id,
    trashedDriveFolder: async () => {
      const folder = await post<{ id: string }>(context, origin, '/drive/items/folders', {
        name: 'Surface walk trash',
      });
      // Trashing answers with no body, which `post` cannot read.
      const trashed = await context.request.post(origin + '/api/v1/drive/trash', {
        headers: { Origin: origin },
        data: { item_ids: [folder.id] },
      });
      await expect(trashed).toBeOK();
      return folder.id;
    },
    // A calendar subscription, written straight to the database: the API only makes one by fetching a real feed.
    syncConnection: async () => {
      const calendar = await post<{ id: string }>(context, origin, '/calendars', {
        name: 'Surface walk feed',
      });
      const id = 'syn_01ab7736-a7a2-7000-8000-000000000003';
      const database = new DatabaseSync(join(dataDir, 'outpost.db'));
      try {
        database.exec('PRAGMA busy_timeout = 5000');
        database.exec('BEGIN IMMEDIATE');
        database
          .prepare(`INSERT INTO sync_connections (id, workspace_id, kind, state)
          SELECT ?, workspace_id, 'ical_feed', 'ready' FROM calendars WHERE id = ?`)
          .run(id, calendar.id);
        database
          .prepare(`INSERT INTO calendar_subscriptions (connection_id, origin, source_cipher)
          VALUES (?, 'https://calendar.example.test', '')`)
          .run(id);
        database
          .prepare(
            'UPDATE calendars SET sync_connection_id = ?, read_only = TRUE, dav_exposed = FALSE WHERE id = ?',
          )
          .run(id, calendar.id);
        database.exec('COMMIT');
      } finally {
        database.close();
      }
      return id;
    },
  };
  const ids: Partial<Record<SurfaceSeed, string>> = {};
  for (const row of rows) {
    if (row.seed && !ids[row.seed]) ids[row.seed] = await create[row.seed]();
  }
  return ids;
}

/**
 * Opens every row at desktop width and checks that its landmarks tell the
 * three Surface styles apart.
 */
export async function walkSurfaceRows(
  page: Page,
  rows: SurfaceRow[],
  ids: Partial<Record<SurfaceSeed, string>>,
) {
  await turnMotionOff(page);
  const problems: string[] = [];
  for (const row of rows) {
    const path = row.route.replace(/\$\w+/, () => {
      const id = row.seed && ids[row.seed];
      if (!id) throw new Error(`${row.route} takes an ID but no record was seeded for it`);
      return id;
    });
    await page.goto(path + (row.search ? '?' + row.search : ''));
    if (row.ready)
      await expect(page.locator(row.ready).first(), `${row.ready} on ${row.route}`).toBeVisible();
    const readings = await readInEverySurfaceStyle(page, {
      frame: row.frame.selector,
      container: row.container.selector,
    });
    problems.push(...surfaceRowProblems(row, readings));
  }
  expect(problems).toEqual([]);
}

/** Reads the computed style snapshot for one visible landmark selector on phone. */
export async function readPhoneLandmark(
  page: Page,
  selector: string,
): Promise<PhoneLandmarkReading> {
  await expect(
    visibleApp(page).locator(selector).first(),
    `${selector} on ${new URL(page.url()).pathname}`,
  ).toBeVisible();
  return page.evaluate((wanted) => {
    const activeSlot = document.querySelector('[data-activity-state="visible"]');
    const target =
      activeSlot?.querySelector(wanted) ??
      Array.from(document.querySelectorAll(wanted)).find(
        (el) => !el.closest('[data-activity-state="hidden"]'),
      );
    if (!target) throw new Error(`Visible phone landmark not found for selector: ${wanted}`);
    const style = getComputedStyle(target);
    const sides = ['top', 'right', 'bottom', 'left'].map((side) => {
      const width = style.getPropertyValue(`border-${side}-width`);
      const line = style.getPropertyValue(`border-${side}-style`);
      const drawn = parseFloat(width) > 0 && line !== 'none' && line !== 'hidden';
      return drawn
        ? [width, line, style.getPropertyValue(`border-${side}-color`)].join(' ')
        : 'none';
    });
    return {
      margin: style.margin,
      radius: style.borderRadius,
      shadow: style.boxShadow,
      border: sides,
      background: style.backgroundColor,
      image: style.backgroundImage,
    };
  }, selector);
}

/**
 * Saves each of the three desktop Surface styles via API, navigates every row
 * in the group (full document load per route), confirms `data-surface="phone"`,
 * and asserts identical computed landmark styles across all three saved styles
 * plus phone-look invariants (no card shadow, no inset margin, no frame radius).
 */
export async function walkPhoneSurfaceParity(
  page: Page,
  context: BrowserContext,
  origin: string,
  rows: SurfaceRow[],
  ids: Partial<Record<SurfaceSeed, string>>,
) {
  await turnMotionOff(page);
  const resolvedPath = (row: SurfaceRow) => {
    const path = row.route.replace(/\$\w+/, () => {
      const id = row.seed && ids[row.seed];
      if (!id) throw new Error(`${row.route} takes an ID but no record was seeded for it`);
      return id;
    });
    return path + (row.search ? '?' + row.search : '');
  };

  const collected = new Map<
    string,
    { frame: Partial<PhoneLandmarkReadings>; container: Partial<PhoneLandmarkReadings> }
  >();
  for (const row of rows) {
    const key = row.route + (row.search ? '?' + row.search : '');
    collected.set(key, { frame: {}, container: {} });
  }

  const html = page.locator('html');
  for (const style of surfaceStyles) {
    await setPreferences(context, origin, { surface: style });
    for (const row of rows) {
      const key = row.route + (row.search ? '?' + row.search : '');
      const landmarks = phoneLandmarksForRow(row);
      await page.goto(resolvedPath(row));
      if (row.ready)
        await expect(page.locator(row.ready).first(), `${row.ready} on ${row.route}`).toBeVisible();
      await expect(html, `${key} under saved ${style}`).toHaveAttribute('data-surface', 'phone');
      const entry = collected.get(key)!;
      entry.frame[style] = await readPhoneLandmark(page, landmarks.frame.selector);
      entry.container[style] = await readPhoneLandmark(page, landmarks.container.selector);
    }
  }

  const problems: string[] = [];
  for (const row of rows) {
    const key = row.route + (row.search ? '?' + row.search : '');
    const entry = collected.get(key)!;
    problems.push(
      ...phoneRowProblems(row, {
        frame: entry.frame as PhoneLandmarkReadings,
        container: entry.container as PhoneLandmarkReadings,
      }),
    );
  }
  expect(problems).toEqual([]);
}
