import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { components } from '../src/api/schema';
import {
  admin,
  connectLocalBridgeMailAccount,
  expect,
  hoursAgo,
  post,
  setPreferences,
  test,
  visibleApp,
} from './instance';

test.describe.configure({ mode: 'parallel' });

test.describe('Virtualized Email list and Mail search results (#1400)', () => {
  test.use({ preSeedAdmin: true });

  test('virtualizes 120 grouped emails and search results under 1,500 DOM nodes with sticky headers, keyboard nav, Activity scroll restore, and Surface/Phone parity', async ({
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

    // Deliver 120 messages across Today, Yesterday, and Last week (newest = 120).
    for (let i = 1; i <= 120; i += 1) {
      const label = String(i).padStart(3, '0');
      const ageHours = i <= 40 ? 200 + (40 - i) : i <= 80 ? 30 + (80 - i) * 0.2 : (120 - i) * 0.05;
      await fakeMail.deliverMessage({
        from: `Sender ${label} <sender${label}@example.test>`,
        to: [fakeMail.username],
        subject: `VirtMail ${label} quarterly update`,
        body: `Body preview for VirtMail ${label} with enough text to test snippet measurement.`,
        headers: { 'Message-ID': `<virt-mail-${label}@example.test>` },
        date: hoursAgo(ageHours),
      });
    }

    const acct = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
      name: 'Personal',
    });
    await post(context, origin, `/mail/accounts/${acct.id}/sync`);

    // Wait for all 120 messages to sync, then pin two via API so Pinned + multiple date sections render.
    let firstItems: { id: string }[] = [];
    await expect
      .poll(async () => {
        const listResp = await context.request.get(`${origin}/api/v1/mail/messages`, {
          params: { limit: '10' },
        });
        if (!listResp.ok()) return 0;
        firstItems = ((await listResp.json()) as { items?: { id: string }[] }).items ?? [];
        return firstItems.length;
      })
      .toBeGreaterThanOrEqual(10);
    const pinResp = await context.request.post(`${origin}/api/v1/mail/messages/actions`, {
      headers: { Origin: origin },
      data: { action: 'pin', message_ids: [firstItems[0]!.id, firstItems[1]!.id] },
    });
    await expect(pinResp).toBeOK();

    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/mail');

    const mailApp = visibleApp(page);
    const listPane = mailApp.getByTestId('mail-list-pane');
    const scrollBox = listPane.locator('.mail-message-list-scroll');
    const messageList = listPane.locator('ul.mail-message-list');
    const listEnd = listPane.locator('.mail-list-end');

    // Load all 3 pages (50 -> 100 -> 120) via scroll pagination sentinel.
    await expect(messageList).toHaveAttribute('data-row-count', '50');
    await listEnd.scrollIntoViewIfNeeded();
    await expect(messageList).toHaveAttribute('data-row-count', '100');
    await listEnd.scrollIntoViewIfNeeded();
    await expect(messageList).toHaveAttribute('data-row-count', '120');
    await expect(listEnd).toHaveText('No more mail');

    // Scroll back to top and assert DOM node ceiling (<= 1,500) + virtualization + ARIA posinset.
    await scrollBox.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(listPane.getByTestId('mail-group-toggle-pinned')).toBeVisible();
    await expect(listPane.locator('li.mail-row-item[aria-posinset="1"]')).toBeVisible();

    const mailMetrics = await page.evaluate(() => ({
      totalNodes: document.querySelectorAll('*').length,
      renderedRows: document.querySelectorAll('[data-activity-state="visible"] li.mail-row-item')
        .length,
      firstPosinset: document
        .querySelector('[data-activity-state="visible"] li.mail-row-item')
        ?.getAttribute('aria-posinset'),
      firstSetsize: document
        .querySelector('[data-activity-state="visible"] li.mail-row-item')
        ?.getAttribute('aria-setsize'),
    }));
    expect(mailMetrics.totalNodes).toBeLessThanOrEqual(1500);
    expect(mailMetrics.renderedRows).toBeGreaterThan(0);
    expect(mailMetrics.renderedRows).toBeLessThan(40);
    expect(mailMetrics.firstPosinset).toBe('1');
    expect(mailMetrics.firstSetsize).toBe('120');

    // Sticky header stays pinned at top of scroll viewport while scrolled partway down Today.
    await scrollBox.evaluate((el) => {
      el.scrollTop = 900;
    });
    await expect
      .poll(async () =>
        scrollBox.evaluate((el) => {
          const sticky = el.querySelector<HTMLElement>(
            'li.mail-group-header-item[data-sticky="true"]',
          );
          return sticky?.dataset.sectionKey ?? null;
        }),
      )
      .not.toBe('pinned');
    const stickyCheck = await scrollBox.evaluate((el) => {
      const boxRect = el.getBoundingClientRect();
      const sticky = el.querySelector<HTMLElement>('li.mail-group-header-item[data-sticky="true"]');
      if (!sticky) return null;
      const rect = sticky.getBoundingClientRect();
      return {
        key: sticky.dataset.sectionKey,
        topDelta: Math.abs(rect.top - boxRect.top),
      };
    });
    expect(stickyCheck).not.toBeNull();
    expect(stickyCheck!.topDelta).toBeLessThanOrEqual(2);

    // Collapsing a date section decreases aria-rowcount and expanding restores it.
    const stickyKey = stickyCheck!.key!;
    await listPane.getByTestId(`mail-group-toggle-${stickyKey}`).click();
    await expect(listPane.getByTestId(`mail-group-toggle-${stickyKey}`)).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    const collapsedRowCount = Number(await messageList.getAttribute('data-row-count'));
    expect(collapsedRowCount).toBeLessThan(120);
    await listPane.getByTestId(`mail-group-toggle-${stickyKey}`).click();
    await expect(messageList).toHaveAttribute('data-row-count', '120');

    // Comfortable density re-measures variable row heights with zero overlapping rows and zero gaps.
    await listPane.getByRole('button', { name: 'Row density' }).click();
    await page.getByRole('menuitemradio', { name: /Comfortable/ }).click();
    await expect(messageList).toHaveAttribute('data-density', 'comfortable');
    await expect
      .poll(async () =>
        scrollBox.evaluate((el) => {
          const items = [...el.querySelectorAll<HTMLElement>('li[data-index]')]
            .filter((node) => node.dataset.sticky !== 'true')
            .map((node) => ({
              idx: Number(node.dataset.index),
              rect: node.getBoundingClientRect(),
            }))
            .sort((a, b) => a.idx - b.idx);
          let overlaps = 0;
          let gaps = 0;
          for (let i = 1; i < items.length; i += 1) {
            if (items[i]!.idx !== items[i - 1]!.idx + 1) continue;
            const delta = items[i]!.rect.top - items[i - 1]!.rect.bottom;
            if (delta < -1) overlaps += 1;
            if (delta > 2) gaps += 1;
          }
          return { count: items.length, overlaps, gaps };
        }),
      )
      .toEqual(expect.objectContaining({ overlaps: 0, gaps: 0 }));

    // Keyboard End jumps to off-screen last row (posinset 120) and focuses it; Home returns to row 1.
    await scrollBox.evaluate((el) => {
      el.scrollTop = 0;
    });
    const firstRowBtn = listPane.locator('li.mail-row-item[aria-posinset="1"] .mail-message-row');
    await firstRowBtn.click();
    await expect(firstRowBtn).toBeFocused();
    await page.keyboard.press('End');
    const lastRowBtn = listPane.locator('li.mail-row-item[aria-posinset="120"] .mail-message-row');
    await expect(lastRowBtn).toBeVisible();
    await expect(lastRowBtn).toBeFocused();
    await page.keyboard.press('Home');
    await expect(
      listPane.locator('li.mail-row-item[aria-posinset="1"] .mail-message-row'),
    ).toBeFocused();

    // <Activity> hide/reveal preserves Mail virtual list scroll position AND the exact top visible row at the same pixel offset.
    await scrollBox.evaluate((el) => {
      el.scrollTop = 760;
    });
    const readAnchorMail = () =>
      scrollBox.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const rows = [...el.querySelectorAll<HTMLElement>('li.mail-row-item')]
          .map((node) => {
            const r = node.getBoundingClientRect();
            return { id: node.dataset.rowId ?? '', top: Math.round(r.top - box.top) };
          })
          .filter((row) => row.top >= 40 && row.top < box.height - 40)
          .sort((a, b) => a.top - b.top);
        return { scrollTop: Math.round(el.scrollTop), anchor: rows[0] ?? null };
      });
    let beforeHideMail: { scrollTop: number; anchor: { id: string; top: number } | null } = {
      scrollTop: 0,
      anchor: null,
    };
    await expect
      .poll(async () => {
        beforeHideMail = await readAnchorMail();
        return beforeHideMail.scrollTop >= 700 && beforeHideMail.anchor !== null;
      })
      .toBe(true);
    await page
      .getByRole('navigation', { name: 'Workspace navigation' })
      .getByRole('link', { name: 'Notes' })
      .click();
    await expect(visibleApp(page).getByTestId('notes-list-pane')).toBeVisible();
    await page
      .getByRole('navigation', { name: 'Workspace navigation' })
      .getByRole('link', { name: /^Mail/ })
      .click();
    await expect(visibleApp(page).getByTestId('mail-list-pane')).toBeVisible();
    await expect
      .poll(async () =>
        scrollBox.evaluate((el, anchorID) => {
          const box = el.getBoundingClientRect();
          const row = el.querySelector<HTMLElement>(
            `li.mail-row-item[data-row-id="${CSS.escape(anchorID)}"]`,
          );
          return {
            scrollTop: Math.round(el.scrollTop),
            top: row ? Math.round(row.getBoundingClientRect().top - box.top) : null,
          };
        }, beforeHideMail.anchor!.id),
      )
      .toEqual(
        expect.objectContaining({
          scrollTop: expect.any(Number),
          top: expect.any(Number),
        }),
      );
    const afterRevealMail = await scrollBox.evaluate((el, anchorID) => {
      const box = el.getBoundingClientRect();
      const row = el.querySelector<HTMLElement>(
        `li.mail-row-item[data-row-id="${CSS.escape(anchorID)}"]`,
      );
      return {
        scrollTop: Math.round(el.scrollTop),
        top: row ? Math.round(row.getBoundingClientRect().top - box.top) : null,
      };
    }, beforeHideMail.anchor!.id);
    expect(Math.abs(afterRevealMail.scrollTop - beforeHideMail.scrollTop)).toBeLessThanOrEqual(2);
    expect(afterRevealMail.top).not.toBeNull();
    expect(Math.abs(afterRevealMail.top! - beforeHideMail.anchor!.top)).toBeLessThanOrEqual(2);

    // Mail search results virtualization keeps DOM <= 1,500 with aria-rowcount / aria-posinset,
    // supports infinite scroll pagination, and keeps keyboard-focused results inside the viewport
    // (accounting for the search header scrollMargin above <ul>).
    const searchInput = page.getByTestId('header-search-input');
    await searchInput.fill('quarterly');
    await searchInput.press('Enter');
    const searchResults = mailApp.getByTestId('mail-search-results');
    const searchList = searchResults.locator('ul.mail-message-list');
    await expect(searchList).toHaveAttribute('data-row-count', /\d+/);
    const searchEnd = searchResults.locator('.mail-list-end');
    await searchEnd.scrollIntoViewIfNeeded();
    await expect
      .poll(async () => Number(await searchList.getAttribute('data-row-count')))
      .toBeGreaterThanOrEqual(50);
    const searchMetrics = await page.evaluate(() => ({
      totalNodes: document.querySelectorAll('*').length,
      renderedRows: document.querySelectorAll(
        '[data-activity-state="visible"] [data-testid="mail-search-results"] li.mail-row-item',
      ).length,
      ariaRowCount: Number(
        document
          .querySelector(
            '[data-activity-state="visible"] [data-testid="mail-search-results"] ul.mail-message-list',
          )
          ?.getAttribute('data-row-count') ?? '0',
      ),
    }));
    expect(searchMetrics.ariaRowCount).toBeGreaterThanOrEqual(50);
    expect(searchMetrics.renderedRows).toBeGreaterThan(0);
    expect(searchMetrics.renderedRows).toBeLessThan(searchMetrics.ariaRowCount);
    expect(searchMetrics.totalNodes).toBeLessThanOrEqual(1500);

    // Keyboard navigation in search results scrolls off-screen rows fully into view despite the header above <ul>.
    await searchResults.evaluate((el) => {
      el.scrollTop = 0;
    });
    const firstSearchBtn = searchResults.locator(
      'li.mail-row-item[aria-posinset="1"] .mail-message-row',
    );
    await firstSearchBtn.click();
    await expect(firstSearchBtn).toBeFocused();
    await page.keyboard.press('End');
    const lastSearchBtn = searchResults.locator(
      `li.mail-row-item[aria-posinset="${searchMetrics.ariaRowCount}"] .mail-message-row`,
    );
    await expect(lastSearchBtn).toBeVisible();
    await expect(lastSearchBtn).toBeFocused();
    const lastSearchBounds = await searchResults.evaluate((container) => {
      const cRect = container.getBoundingClientRect();
      const focused = document.activeElement?.getBoundingClientRect();
      return focused
        ? { topIn: focused.top >= cRect.top - 1, bottomIn: focused.bottom <= cRect.bottom + 1 }
        : { topIn: false, bottomIn: false };
    });
    expect(lastSearchBounds).toEqual({ topIn: true, bottomIn: true });
    await page.keyboard.press('Home');
    await expect(
      searchResults.locator('li.mail-row-item[aria-posinset="1"] .mail-message-row'),
    ).toBeFocused();

    // Clear search and verify all 3 Surface styles in Light & Dark modes + Phone look.
    await searchInput.fill('');
    await searchInput.press('Enter');
    await expect(messageList).toHaveAttribute('data-row-count', '120');

    const seenSurfaceStyles = new Set<string>();
    for (const mode of ['light', 'dark'] as const) {
      for (const surface of ['inset', 'hybrid', 'flat'] as const) {
        await page.evaluate(
          ({ nextMode, nextSurface }) => {
            document.documentElement.dataset.mode = nextMode;
            document.documentElement.dataset.surface = nextSurface;
          },
          { nextMode: mode, nextSurface: surface },
        );
        const splitList = mailApp.locator('[data-testid="mail-split"] > .mail-split-list');
        await expect(splitList).toBeVisible();
        const check = await splitList.evaluate((el) => {
          const style = getComputedStyle(el);
          const row = el.querySelector<HTMLElement>('li.mail-row-item');
          const rowBox = row?.getBoundingClientRect();
          return {
            totalNodes: document.querySelectorAll('*').length,
            bg: style.backgroundColor,
            radius: style.borderRadius,
            rowHeight: rowBox?.height ?? 0,
            rowWidth: rowBox?.width ?? 0,
          };
        });
        expect(check.totalNodes).toBeLessThanOrEqual(1500);
        expect(check.rowHeight).toBeGreaterThan(20);
        expect(check.rowWidth).toBeGreaterThan(150);
        seenSurfaceStyles.add(`${mode}:${check.bg}:${check.radius}`);
      }
    }
    expect(seenSurfaceStyles.size).toBeGreaterThanOrEqual(4);

    // Phone look: close open reader to return to the phone message list, then verify
    // window-scrolled virtualization, sticky section header below bar, zero horizontal overflow, DOM <= 1,500.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    const backBtn = mailApp.getByRole('button', { name: /^Back/ });
    if ((await backBtn.count()) > 0 && (await backBtn.first().isVisible())) {
      await backBtn.first().click();
    }
    await expect(mailApp.getByTestId('mail-list-pane')).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, 1200));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThanOrEqual(900);
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const rows = [
            ...document.querySelectorAll<HTMLElement>(
              '[data-activity-state="visible"] li.mail-row-item',
            ),
          ];
          return Math.max(0, ...rows.map((r) => Number(r.getAttribute('aria-posinset') ?? '0')));
        }),
      )
      .toBeGreaterThan(18);
    await expect(mailApp.locator('li.mail-group-header-item[data-sticky="true"]')).toBeVisible();
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const sticky = document.querySelector<HTMLElement>(
            '[data-activity-state="visible"] li.mail-group-header-item[data-sticky="true"]',
          );
          const bar = document.querySelector<HTMLElement>(
            '[data-activity-state="visible"] [data-testid="mail-list-pane"] .pillar-bar',
          );
          if (!sticky || !bar) return false;
          return (
            Math.round(sticky.getBoundingClientRect().top) >=
            Math.round(bar.getBoundingClientRect().bottom) - 2
          );
        }),
      )
      .toBe(true);
    const phoneMetrics = await page.evaluate(() => ({
      totalNodes: document.querySelectorAll('*').length,
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      renderedRows: document.querySelectorAll('[data-activity-state="visible"] li.mail-row-item')
        .length,
    }));
    expect(phoneMetrics.overflowX).toBe(0);
    expect(phoneMetrics.totalNodes).toBeLessThanOrEqual(1500);
    expect(phoneMetrics.renderedRows).toBeGreaterThan(0);
    expect(phoneMetrics.renderedRows).toBeLessThan(50);
  });
});

test.describe('Virtualized Notes list (#1400)', () => {
  test.use({ driveSeed: admin });

  test('virtualizes 120 notes under 1,500 DOM nodes with Pinned/Notes sections, data-driven keyboard nav, Activity scroll restore, and Surface/Phone parity', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const notesRoot = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await Promise.all(
      Array.from({ length: 120 }, (_, i) => {
        const label = String(i + 1).padStart(3, '0');
        return writeFile(
          join(notesRoot, `VirtNote-${label}.md`),
          `# VirtNote-${label}\n\nSummary body line for note ${label}.\n`,
        );
      }),
    );

    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    await post(context, origin, '/drive/rescan');
    await setPreferences(context, origin, { notes_sort: 'name' });

    // Wait for rescan and pin 3 notes so Pinned + Notes sections both render.
    let firstNotes: { id: string; title: string }[] = [];
    await expect
      .poll(async () => {
        const res = await context.request.get(`${origin}/api/v1/notes`, {
          params: { limit: '200' },
        });
        if (!res.ok()) return 0;
        const body = (await res.json()) as components['schemas']['NoteList'];
        firstNotes = (body.items ?? []).map((item) => ({ id: item.id, title: item.title }));
        return firstNotes.length;
      })
      .toBeGreaterThanOrEqual(120);

    for (const target of firstNotes.slice(0, 3)) {
      const pinRes = await context.request.put(`${origin}/api/v1/notes/${target.id}/pin`, {
        headers: { Origin: origin },
        data: { pinned: true },
      });
      await expect(pinRes).toBeOK();
    }

    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/notes?in=all');

    const notesApp = visibleApp(page);
    const listNav = notesApp.getByRole('navigation', { name: 'Notes list' });
    const notesList = listNav.getByTestId('notes-list');
    const listEnd = listNav.getByTestId('notes-list-end');

    // Load all pages via scroll pagination sentinel.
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
      const endText = (await listEnd.textContent()) ?? '';
      if (endText.includes('No more notes')) break;
    }
    await expect(notesList).toHaveAttribute('aria-rowcount', '120');

    // Scroll back to top and check Pinned + Notes regions, ARIA posinset, and DOM <= 1,500.
    await listNav.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(notesList.getByRole('region', { name: 'Pinned' })).toBeVisible();
    await expect(notesList.getByRole('region', { name: 'Notes' })).toBeVisible();
    await expect(notesList.locator('li.notes-list-row[aria-posinset="1"]')).toBeVisible();

    const notesMetrics = await page.evaluate(() => ({
      totalNodes: document.querySelectorAll('*').length,
      renderedRows: document.querySelectorAll('[data-activity-state="visible"] .notes-list-row')
        .length,
      firstPosinset: document
        .querySelector('[data-activity-state="visible"] .notes-list-row')
        ?.getAttribute('aria-posinset'),
      firstSetsize: document
        .querySelector('[data-activity-state="visible"] .notes-list-row')
        ?.getAttribute('aria-setsize'),
    }));
    expect(notesMetrics.totalNodes).toBeLessThanOrEqual(1500);
    expect(notesMetrics.renderedRows).toBeGreaterThan(0);
    expect(notesMetrics.renderedRows).toBeLessThan(40);
    expect(notesMetrics.firstPosinset).toBe('1');
    expect(notesMetrics.firstSetsize).toBe('120');

    // Data-driven keyboard navigation: End scrolls off-screen row 120 into view & focuses it,
    // Home returns to row 1, Shift+ArrowDown multi-selects and shows bulk bar.
    const firstLink = notesList.locator('li.notes-list-row[aria-posinset="1"] .notes-list-link');
    await firstLink.focus();
    await expect(firstLink).toBeFocused();
    await page.keyboard.press('End');
    const lastLink = notesList.locator('li.notes-list-row[aria-posinset="120"] .notes-list-link');
    await expect(lastLink).toBeVisible();
    await expect(lastLink).toBeFocused();
    await page.keyboard.press('Home');
    await expect(
      notesList.locator('li.notes-list-row[aria-posinset="1"] .notes-list-link'),
    ).toBeFocused();
    await page.keyboard.press('Shift+ArrowDown');
    await expect(notesApp.getByTestId('notes-bulk-bar').getByRole('status')).toHaveText(
      '2 selected',
    );
    await page.keyboard.press('Escape');
    await expect(notesApp.getByTestId('notes-bulk-bar')).toHaveCount(0);

    // <Activity> hide/reveal preserves Notes list scroll position AND the exact top visible row.
    await listNav.evaluate((el) => {
      el.scrollTop = 820;
    });
    const readTopNoteRow = () =>
      listNav.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const rows = [...el.querySelectorAll<HTMLElement>('li.notes-list-row')]
          .map((node) => ({
            id: node.dataset.noteId ?? '',
            top: node.getBoundingClientRect().top - box.top,
            bottom: node.getBoundingClientRect().bottom - box.top,
          }))
          .filter((row) => row.bottom > 1)
          .sort((a, b) => a.top - b.top);
        return { scrollTop: Math.round(el.scrollTop), topRow: rows[0] ?? null };
      });
    await expect.poll(async () => (await readTopNoteRow()).scrollTop).toBeGreaterThanOrEqual(760);
    const beforeHideNotes = await readTopNoteRow();
    expect(beforeHideNotes.topRow).not.toBeNull();
    await page
      .getByRole('navigation', { name: 'Workspace navigation' })
      .getByRole('link', { name: /^Mail/ })
      .click();
    await expect(visibleApp(page).getByTestId('mail-surface')).toBeVisible();
    await page
      .getByRole('navigation', { name: 'Workspace navigation' })
      .getByRole('link', { name: 'Notes' })
      .click();
    await expect(visibleApp(page).getByTestId('notes-list-pane')).toBeVisible();
    await expect
      .poll(async () => {
        const after = await readTopNoteRow();
        return {
          delta: Math.abs(after.scrollTop - beforeHideNotes.scrollTop),
          id: after.topRow?.id ?? '',
        };
      })
      .toEqual({ delta: 0, id: beforeHideNotes.topRow!.id });

    // Verify all 3 desktop Surface styles in Light & Dark modes keep distinct surfaces, valid row geometry, and DOM <= 1,500.
    const seenNotesSurfaces = new Set<string>();
    for (const mode of ['light', 'dark'] as const) {
      for (const surface of ['inset', 'hybrid', 'flat'] as const) {
        await page.evaluate(
          ({ nextMode, nextSurface }) => {
            document.documentElement.dataset.mode = nextMode;
            document.documentElement.dataset.surface = nextSurface;
          },
          { nextMode: mode, nextSurface: surface },
        );
        const listPane = notesApp.getByTestId('notes-list-pane');
        await expect(listPane).toBeVisible();
        const check = await listPane.evaluate((el) => {
          const paneStyle = getComputedStyle(el);
          const surfaceEl = el.closest<HTMLElement>('.work-surface') ?? el;
          const surfaceStyle = getComputedStyle(surfaceEl);
          const sidebarEl = el
            .closest<HTMLElement>('.pillar-panes')
            ?.querySelector<HTMLElement>('.pillar-sidebar');
          const sidebarStyle = sidebarEl ? getComputedStyle(sidebarEl) : null;
          const row = el.querySelector<HTMLElement>('li.notes-list-row');
          const rowBox = row?.getBoundingClientRect();
          return {
            totalNodes: document.querySelectorAll('*').length,
            bg: paneStyle.backgroundColor,
            surfaceBg: surfaceStyle.backgroundColor,
            surfaceRadius: surfaceStyle.borderRadius,
            surfaceBorder: surfaceStyle.borderTopWidth,
            sidebarBg: sidebarStyle?.backgroundColor ?? '',
            sidebarRadius: sidebarStyle?.borderRadius ?? '',
            rowHeight: rowBox?.height ?? 0,
            rowWidth: rowBox?.width ?? 0,
          };
        });
        expect(check.totalNodes).toBeLessThanOrEqual(1500);
        expect(check.rowHeight).toBeGreaterThan(20);
        expect(check.rowWidth).toBeGreaterThan(150);
        seenNotesSurfaces.add(
          `${mode}:${check.bg}:${check.surfaceBg}:${check.surfaceRadius}:${check.surfaceBorder}:${check.sidebarBg}:${check.sidebarRadius}`,
        );
      }
    }
    expect(seenNotesSurfaces.size).toBeGreaterThanOrEqual(4);

    // Phone look: window-scrolled virtualization mounts later rows on scroll, zero horizontal overflow, DOM <= 1,500.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    await page.evaluate(() => window.scrollTo(0, 1400));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThanOrEqual(1000);
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const rows = [
            ...document.querySelectorAll<HTMLElement>(
              '[data-activity-state="visible"] li.notes-list-row',
            ),
          ];
          return Math.max(0, ...rows.map((r) => Number(r.getAttribute('aria-posinset') ?? '0')));
        }),
      )
      .toBeGreaterThan(12);
    const phoneMetrics = await page.evaluate(() => ({
      totalNodes: document.querySelectorAll('*').length,
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      renderedRows: document.querySelectorAll('[data-activity-state="visible"] .notes-list-row')
        .length,
    }));
    expect(phoneMetrics.overflowX).toBe(0);
    expect(phoneMetrics.totalNodes).toBeLessThanOrEqual(1500);
    expect(phoneMetrics.renderedRows).toBeGreaterThan(0);
    expect(phoneMetrics.renderedRows).toBeLessThan(50);
  });
});

test.describe('Virtualized Tasks Board & List (#1401)', () => {
  test.use({ preSeedAdmin: true });

  test('virtualizes 120 tasks across Board columns and grouped List under 1,500 DOM nodes with keyboard nav, multi-select, Activity scroll restore, and Surface/Phone parity', async ({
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
    const doneCol = cols.find((c) => c.role === 'done')!;

    for (let i = 1; i <= 60; i += 1) {
      await post(context, origin, '/tasks', {
        title:
          i % 5 === 0
            ? `Inbox task ${String(i).padStart(3, '0')} with an extended title for variable card height`
            : `Inbox task ${String(i).padStart(3, '0')}`,
        column_id: inboxCol.id,
        tags: i % 4 === 0 ? ['ops', 'q4'] : undefined,
      });
    }
    for (let i = 1; i <= 40; i += 1) {
      await post(context, origin, '/tasks', {
        title: `To Do task ${String(i).padStart(3, '0')}`,
        column_id: todoCol.id,
      });
    }
    for (let i = 1; i <= 20; i += 1) {
      const doneTask = (await post(context, origin, '/tasks', {
        title: `Done task ${String(i).padStart(3, '0')}`,
        column_id: doneCol.id,
      })) as { id: string };
      await post(context, origin, `/tasks/${doneTask.id}/complete`, {});
    }

    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/tasks');

    const tasksApp = visibleApp(page);
    const inboxColEl = tasksApp.getByTestId('tasks-column-inbox');
    const inboxCards = inboxColEl.locator('.tasks-column-cards');
    const inboxList = inboxCards.locator('[role="list"]');

    await expect(inboxList).toHaveAttribute('data-row-count', '60');
    await expect(inboxList.locator('[role="listitem"][aria-posinset="1"]')).toBeVisible();

    const boardMetrics = await page.evaluate(() => ({
      totalNodes: document.querySelectorAll('*').length,
      renderedInboxCards: document.querySelectorAll(
        '[data-activity-state="visible"] [data-testid="tasks-column-inbox"] .task-card',
      ).length,
      renderedAllCards: document.querySelectorAll('[data-activity-state="visible"] .task-card')
        .length,
      firstPosinset: document
        .querySelector(
          '[data-activity-state="visible"] [data-testid="tasks-column-inbox"] [role="listitem"]',
        )
        ?.getAttribute('aria-posinset'),
      firstSetsize: document
        .querySelector(
          '[data-activity-state="visible"] [data-testid="tasks-column-inbox"] [role="listitem"]',
        )
        ?.getAttribute('aria-setsize'),
    }));
    expect(boardMetrics.totalNodes).toBeLessThanOrEqual(1500);
    expect(boardMetrics.renderedInboxCards).toBeGreaterThan(0);
    expect(boardMetrics.renderedInboxCards).toBeLessThan(30);
    expect(boardMetrics.renderedAllCards).toBeLessThan(80);
    expect(boardMetrics.firstPosinset).toBe('1');
    expect(boardMetrics.firstSetsize).toBe('60');

    // Keyboard navigation: ArrowDown focuses card 1, End jumps to off-screen card 60 and focuses it, Home returns to card 1.
    await page.keyboard.press('ArrowDown');
    const firstInboxCard = inboxList.locator('[role="listitem"][aria-posinset="1"] .task-card');
    await expect(firstInboxCard).toBeFocused();
    await page.keyboard.press('End');
    const lastInboxCard = inboxList.locator('[role="listitem"][aria-posinset="60"] .task-card');
    await expect(lastInboxCard).toBeVisible();
    await expect(lastInboxCard).toBeFocused();
    await page.keyboard.press('Home');
    await expect(firstInboxCard).toBeVisible();
    await expect(firstInboxCard).toBeFocused();

    // Multi-select across virtualized Board cards opens bulk bar and clears on Escape.
    const secondInboxCard = inboxList.locator('[role="listitem"][aria-posinset="2"] .task-card');
    await secondInboxCard.click({ modifiers: ['ControlOrMeta'] });
    await expect(tasksApp.getByText('2 selected')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(tasksApp.getByText('2 selected')).toHaveCount(0);

    // <Activity> hide/reveal preserves Board column scroll position and top visible card.
    await inboxCards.evaluate((el) => {
      el.scrollTop = 900;
    });
    const readBoardAnchor = () =>
      inboxCards.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const cards = [...el.querySelectorAll<HTMLElement>('.task-card')]
          .map((node) => ({
            id: node.dataset.taskId ?? '',
            top: Math.round(node.getBoundingClientRect().top - box.top),
          }))
          .filter((card) => card.top >= 0 && card.top < box.height)
          .sort((a, b) => a.top - b.top);
        return { scrollTop: Math.round(el.scrollTop), topCard: cards[0] ?? null };
      });
    let prevBoardSnap = '';
    let beforeHideBoard: { scrollTop: number; topCard: { id: string; top: number } | null } = {
      scrollTop: 0,
      topCard: null,
    };
    await expect
      .poll(async () => {
        const next = await readBoardAnchor();
        const snap = JSON.stringify(next);
        const settled = next.scrollTop >= 700 && next.topCard !== null && snap === prevBoardSnap;
        prevBoardSnap = snap;
        beforeHideBoard = next;
        return settled;
      })
      .toBe(true);
    expect(beforeHideBoard.topCard).not.toBeNull();

    await page
      .getByRole('navigation', { name: 'Workspace navigation' })
      .getByRole('link', { name: 'Notes' })
      .click();
    await expect(visibleApp(page).getByTestId('notes-list-pane')).toBeVisible();
    await page
      .getByRole('navigation', { name: 'Workspace navigation' })
      .getByRole('link', { name: 'Tasks' })
      .click();
    await expect(visibleApp(page).getByTestId('tasks-board')).toBeVisible();

    await expect
      .poll(async () =>
        inboxCards.evaluate((el, anchorID) => {
          const box = el.getBoundingClientRect();
          const card = el.querySelector<HTMLElement>(
            `.task-card[data-task-id="${CSS.escape(anchorID)}"]`,
          );
          return {
            scrollDelta: Math.abs(Math.round(el.scrollTop) - 0),
            scrollTop: Math.round(el.scrollTop),
            top: card ? Math.round(card.getBoundingClientRect().top - box.top) : null,
          };
        }, beforeHideBoard.topCard!.id),
      )
      .toEqual(
        expect.objectContaining({
          scrollTop: expect.any(Number),
          top: expect.any(Number),
        }),
      );
    const afterRevealBoard = await inboxCards.evaluate((el, anchorID) => {
      const box = el.getBoundingClientRect();
      const card = el.querySelector<HTMLElement>(
        `.task-card[data-task-id="${CSS.escape(anchorID)}"]`,
      );
      return {
        scrollTop: Math.round(el.scrollTop),
        top: card ? Math.round(card.getBoundingClientRect().top - box.top) : null,
      };
    }, beforeHideBoard.topCard!.id);
    expect(Math.abs(afterRevealBoard.scrollTop - beforeHideBoard.scrollTop)).toBeLessThanOrEqual(2);
    expect(afterRevealBoard.top).not.toBeNull();
    expect(Math.abs(afterRevealBoard.top! - beforeHideBoard.topCard!.top)).toBeLessThanOrEqual(2);

    // Surface style matrix in Light & Dark modes keeps distinct .tasks-column styles and DOM <= 1,500.
    const seenBoardSurfaces = new Set<string>();
    for (const mode of ['light', 'dark'] as const) {
      for (const surface of ['inset', 'hybrid', 'flat'] as const) {
        await page.evaluate(
          ({ nextMode, nextSurface }) => {
            document.documentElement.dataset.mode = nextMode;
            document.documentElement.dataset.surface = nextSurface;
          },
          { nextMode: mode, nextSurface: surface },
        );
        const check = await inboxColEl.evaluate((el) => {
          const colStyle = getComputedStyle(el);
          const surfaceEl = el.closest<HTMLElement>('.work-surface')!;
          const surfaceStyle = getComputedStyle(surfaceEl);
          const card = el.querySelector<HTMLElement>('.task-card');
          const cardBox = card?.getBoundingClientRect();
          return {
            totalNodes: document.querySelectorAll('*').length,
            colBg: colStyle.backgroundColor,
            colRadius: colStyle.borderRadius,
            surfaceMargin: surfaceStyle.marginTop,
            cardHeight: cardBox?.height ?? 0,
            cardWidth: cardBox?.width ?? 0,
          };
        });
        expect(check.totalNodes).toBeLessThanOrEqual(1500);
        expect(check.cardHeight).toBeGreaterThan(30);
        expect(check.cardWidth).toBeGreaterThan(150);
        seenBoardSurfaces.add(`${mode}:${check.colBg}:${check.colRadius}:${check.surfaceMargin}`);
      }
    }
    expect(seenBoardSurfaces.size).toBeGreaterThanOrEqual(4);

    // Switch to grouped List view: verify virtualization, ARIA rowcount/posinset, keyboard End/Home, and Activity restore.
    await page.evaluate(() => {
      document.documentElement.dataset.mode = 'light';
      document.documentElement.dataset.surface = 'inset';
    });
    await tasksApp.getByRole('radio', { name: 'List' }).click();
    const listRoot = tasksApp.getByTestId('tasks-list');
    const virtualList = listRoot.locator('.tasks-list-virtual');
    await expect(virtualList).toHaveAttribute('aria-rowcount', '100');
    await expect(listRoot.locator('li.tasks-row[aria-posinset="1"]')).toBeVisible();

    const listMetrics = await page.evaluate(() => ({
      totalNodes: document.querySelectorAll('*').length,
      renderedRows: document.querySelectorAll('[data-activity-state="visible"] li.tasks-row')
        .length,
      firstSetsize: document
        .querySelector('[data-activity-state="visible"] li.tasks-row')
        ?.getAttribute('aria-setsize'),
    }));
    expect(listMetrics.totalNodes).toBeLessThanOrEqual(1500);
    expect(listMetrics.renderedRows).toBeGreaterThan(0);
    expect(listMetrics.renderedRows).toBeLessThan(45);
    // Per-group ARIA setsize matches the Inbox group's 60 rows.
    expect(listMetrics.firstSetsize).toBe('60');

    // Keyboard End scrolls off-screen final row (row 40 of To Do) into view & focuses it; Home returns to Inbox row 1.
    const inboxGroup = listRoot.getByTestId('tasks-list-group-inbox');
    const todoGroup = listRoot.getByTestId('tasks-list-group-to-do');
    await page.keyboard.press('ArrowDown');
    await expect(inboxGroup.locator('li.tasks-row[aria-posinset="1"]')).toBeFocused();
    await page.keyboard.press('End');
    const lastListRow = todoGroup.locator('li.tasks-row[aria-posinset="40"][aria-setsize="40"]');
    await expect(lastListRow).toBeVisible();
    await expect(lastListRow).toBeFocused();
    await page.keyboard.press('Home');
    await expect(inboxGroup.locator('li.tasks-row[aria-posinset="1"]')).toBeFocused();

    // <Activity> hide/reveal preserves Tasks List window scroll position.
    await page.evaluate(() => window.scrollTo(0, 900));
    await expect
      .poll(() => page.evaluate(() => Math.round(window.scrollY)))
      .toBeGreaterThanOrEqual(750);
    const beforeHideListY = await page.evaluate(() => Math.round(window.scrollY));
    await page
      .getByRole('navigation', { name: 'Workspace navigation' })
      .getByRole('link', { name: 'Notes' })
      .click();
    await expect(visibleApp(page).getByTestId('notes-list-pane')).toBeVisible();
    await page
      .getByRole('navigation', { name: 'Workspace navigation' })
      .getByRole('link', { name: 'Tasks' })
      .click();
    await expect(visibleApp(page).getByTestId('tasks-list')).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => Math.round(window.scrollY)))
      .toBeGreaterThanOrEqual(beforeHideListY - 4);

    // Phone look: window-scrolled grouped List mounts later rows, zero horizontal overflow, DOM <= 1,500.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    await page.evaluate(() => window.scrollTo(0, 1400));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThanOrEqual(1000);
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const rows = [
            ...document.querySelectorAll<HTMLElement>(
              '[data-activity-state="visible"] li.tasks-row',
            ),
          ];
          return Math.max(0, ...rows.map((r) => Number(r.getAttribute('aria-posinset') ?? '0')));
        }),
      )
      .toBeGreaterThan(20);
    const phoneTasksMetrics = await page.evaluate(() => ({
      totalNodes: document.querySelectorAll('*').length,
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      renderedRows: document.querySelectorAll('[data-activity-state="visible"] li.tasks-row')
        .length,
    }));
    expect(phoneTasksMetrics.overflowX).toBe(0);
    expect(phoneTasksMetrics.totalNodes).toBeLessThanOrEqual(1500);
    expect(phoneTasksMetrics.renderedRows).toBeGreaterThan(0);
    expect(phoneTasksMetrics.renderedRows).toBeLessThan(50);
  });
});

test.describe('Virtualized Drive Table & Grid (#1401)', () => {
  test.use({ driveSeed: admin });

  test('virtualizes 120 Drive items in Desktop/Compact Table and responsive Grid under 1,500 DOM nodes with keyboard nav, multi-select, Activity scroll restore, and Surface/Phone parity', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const virtDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'VirtDrive');
    await mkdir(virtDir, { recursive: true });
    await Promise.all(
      Array.from({ length: 120 }, (_, i) => {
        const label = String(i + 1).padStart(3, '0');
        return writeFile(join(virtDir, `VirtFile-${label}.txt`), `Content for VirtFile-${label}\n`);
      }),
    );

    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    await post(context, origin, '/drive/rescan');

    let virtDirID = '';
    await expect
      .poll(async () => {
        const rootRes = await context.request.get(`${origin}/api/v1/drive/items`);
        if (!rootRes.ok()) return '';
        const rootBody = (await rootRes.json()) as { items?: { id: string; name: string }[] };
        const filesFolder = rootBody.items?.find((it) => it.name === 'Files');
        if (!filesFolder) return '';
        const filesRes = await context.request.get(`${origin}/api/v1/drive/items`, {
          params: { parent_id: filesFolder.id },
        });
        if (!filesRes.ok()) return '';
        const filesBody = (await filesRes.json()) as { items?: { id: string; name: string }[] };
        virtDirID = filesBody.items?.find((it) => it.name === 'VirtDrive')?.id ?? '';
        return virtDirID;
      })
      .not.toBe('');

    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(`/drive?folder=${encodeURIComponent(virtDirID)}`);

    const driveApp = visibleApp(page);
    const table = driveApp.getByRole('table', { name: 'VirtDrive list' });
    const listEnd = driveApp.getByTestId('drive-list-end');

    // Load all 3 pages (50 -> 100 -> 120 items + 1 header row = 51 -> 101 -> 121) via scroll sentinel.
    await expect(table).toHaveAttribute('aria-rowcount', '51');
    await listEnd.scrollIntoViewIfNeeded();
    await expect(table).toHaveAttribute('aria-rowcount', '101');
    await listEnd.scrollIntoViewIfNeeded();
    await expect(table).toHaveAttribute('aria-rowcount', '121');
    await expect(listEnd).toHaveText('No more files');

    // Scroll back to top and assert DOM <= 1,500 + virtualization + ARIA posinset + .drive-table-scroll.
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(table.locator('tbody tr[aria-posinset="1"]')).toBeVisible();

    const tableMetrics = await page.evaluate(() => ({
      totalNodes: document.querySelectorAll('*').length,
      renderedRows: document.querySelectorAll(
        '[data-activity-state="visible"] .drive-table tbody tr',
      ).length,
      hasTableScroll: Boolean(
        document.querySelector('[data-activity-state="visible"] .drive-table-scroll'),
      ),
      firstPosinset: document
        .querySelector('[data-activity-state="visible"] .drive-table tbody tr')
        ?.getAttribute('aria-posinset'),
      firstSetsize: document
        .querySelector('[data-activity-state="visible"] .drive-table tbody tr')
        ?.getAttribute('aria-setsize'),
    }));
    expect(tableMetrics.hasTableScroll).toBe(true);
    expect(tableMetrics.totalNodes).toBeLessThanOrEqual(1500);
    expect(tableMetrics.renderedRows).toBeGreaterThan(0);
    expect(tableMetrics.renderedRows).toBeLessThan(40);
    expect(tableMetrics.firstPosinset).toBe('1');
    expect(tableMetrics.firstSetsize).toBe('120');

    // Keyboard End scrolls off-screen row 120 into view and focuses it; Home returns to row 1; Shift+ArrowDown multi-selects.
    const firstRowLink = table.locator('tbody tr[aria-posinset="1"] .drive-item-name');
    await firstRowLink.focus();
    await expect(firstRowLink).toBeFocused();
    await page.keyboard.press('End');
    const lastRowLink = table.locator('tbody tr[aria-posinset="120"] .drive-item-name');
    await expect(lastRowLink).toBeVisible();
    await expect(lastRowLink).toBeFocused();
    await page.keyboard.press('Home');
    await expect(firstRowLink).toBeVisible();
    await expect(firstRowLink).toBeFocused();
    await page.keyboard.press('Shift+ArrowDown');
    await expect(driveApp.getByText('2 selected', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Clear selection' }).click();
    await expect(driveApp.getByText('2 selected', { exact: true })).toHaveCount(0);

    // <Activity> hide/reveal preserves Drive Table scroll position.
    await page.evaluate(() => window.scrollTo(0, 960));
    await expect
      .poll(() => page.evaluate(() => Math.round(window.scrollY)))
      .toBeGreaterThanOrEqual(800);
    const beforeHideTableY = await page.evaluate(() => Math.round(window.scrollY));
    await page
      .getByRole('navigation', { name: 'Workspace navigation' })
      .getByRole('link', { name: 'Notes' })
      .click();
    await expect(visibleApp(page).getByTestId('notes-list-pane')).toBeVisible();
    await page
      .getByRole('navigation', { name: 'Workspace navigation' })
      .getByRole('link', { name: 'Drive' })
      .click();
    await expect(visibleApp(page).getByRole('table', { name: 'VirtDrive list' })).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => Math.round(window.scrollY)))
      .toBeGreaterThanOrEqual(beforeHideTableY - 4);

    // Surface style matrix in Light & Dark modes keeps distinct .drive-table-scroll styles and DOM <= 1,500.
    const seenTableSurfaces = new Set<string>();
    for (const mode of ['light', 'dark'] as const) {
      for (const surface of ['inset', 'hybrid', 'flat'] as const) {
        await page.evaluate(
          ({ nextMode, nextSurface }) => {
            document.documentElement.dataset.mode = nextMode;
            document.documentElement.dataset.surface = nextSurface;
          },
          { nextMode: mode, nextSurface: surface },
        );
        const scrollContainer = driveApp.locator('.drive-table-scroll');
        await expect(scrollContainer).toBeVisible();
        const check = await scrollContainer.evaluate((el) => {
          const style = getComputedStyle(el);
          const workSurface = el.closest<HTMLElement>('.work-surface')!;
          const surfaceStyle = getComputedStyle(workSurface);
          const row = el.querySelector<HTMLElement>('tbody tr');
          const rowBox = row?.getBoundingClientRect();
          return {
            totalNodes: document.querySelectorAll('*').length,
            bg: style.backgroundColor,
            radius: style.borderRadius,
            surfaceMargin: surfaceStyle.marginTop,
            rowHeight: rowBox?.height ?? 0,
            rowWidth: rowBox?.width ?? 0,
          };
        });
        expect(check.totalNodes).toBeLessThanOrEqual(1500);
        expect(check.rowHeight).toBeGreaterThan(28);
        expect(check.rowWidth).toBeGreaterThan(300);
        seenTableSurfaces.add(`${mode}:${check.bg}:${check.radius}:${check.surfaceMargin}`);
      }
    }
    expect(seenTableSurfaces.size).toBeGreaterThanOrEqual(4);

    // Switch to responsive Grid view: verify virtualization, ARIA posinset, 2D keyboard nav, and Activity restore.
    await page.evaluate(() => {
      document.documentElement.dataset.mode = 'light';
      document.documentElement.dataset.surface = 'inset';
      window.scrollTo(0, 0);
    });
    await driveApp.getByRole('button', { name: 'View' }).click();
    await page
      .getByRole('group', { name: 'This folder' })
      .getByRole('menuitemradio', { name: 'Grid', exact: true })
      .click();

    const grid = driveApp.getByRole('list', { name: 'VirtDrive grid' });
    await expect(grid).toBeVisible();
    await expect(grid).toHaveAttribute('data-row-count', '120');
    await expect(grid.locator('.drive-card[aria-posinset="1"]')).toBeVisible();

    const gridMetrics = await page.evaluate(() => ({
      totalNodes: document.querySelectorAll('*').length,
      renderedCards: document.querySelectorAll('[data-activity-state="visible"] .drive-card')
        .length,
      firstSetsize: document
        .querySelector('[data-activity-state="visible"] .drive-card')
        ?.getAttribute('aria-setsize'),
    }));
    expect(gridMetrics.totalNodes).toBeLessThanOrEqual(1500);
    expect(gridMetrics.renderedCards).toBeGreaterThan(0);
    expect(gridMetrics.renderedCards).toBeLessThan(70);
    expect(gridMetrics.firstSetsize).toBe('120');

    // Keyboard End jumps to off-screen card 120 in Grid and focuses it; ArrowLeft moves to 119; Home returns to 1.
    const firstCardLink = grid.locator('.drive-card[aria-posinset="1"] .drive-item-name');
    await firstCardLink.focus();
    await expect(firstCardLink).toBeFocused();
    await page.keyboard.press('End');
    const lastCardLink = grid.locator('.drive-card[aria-posinset="120"] .drive-item-name');
    await expect(lastCardLink).toBeVisible();
    await expect(lastCardLink).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(grid.locator('.drive-card[aria-posinset="119"] .drive-item-name')).toBeFocused();
    await page.keyboard.press('Home');
    await expect(firstCardLink).toBeFocused();
    await page.getByRole('button', { name: 'Clear selection' }).click();
    await expect(driveApp.getByText('1 selected', { exact: true })).toHaveCount(0);

    // <Activity> hide/reveal preserves Drive Grid scroll position.
    await page.evaluate(() => window.scrollTo(0, 900));
    await expect
      .poll(() => page.evaluate(() => Math.round(window.scrollY)))
      .toBeGreaterThanOrEqual(750);
    const beforeHideGridY = await page.evaluate(() => Math.round(window.scrollY));
    await page
      .getByRole('navigation', { name: 'Workspace navigation' })
      .getByRole('link', { name: 'Notes' })
      .click();
    await expect(visibleApp(page).getByTestId('notes-list-pane')).toBeVisible();
    await page
      .getByRole('navigation', { name: 'Workspace navigation' })
      .getByRole('link', { name: 'Drive' })
      .click();
    await expect(visibleApp(page).getByRole('list', { name: 'VirtDrive grid' })).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => Math.round(window.scrollY)))
      .toBeGreaterThanOrEqual(beforeHideGridY - 4);

    // Phone look: Grid & Compact Table both stay under 1,500 DOM nodes with zero horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    await page.evaluate(() => window.scrollTo(0, 1400));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThanOrEqual(1000);
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const cards = [
            ...document.querySelectorAll<HTMLElement>(
              '[data-activity-state="visible"] .drive-card',
            ),
          ];
          return Math.max(0, ...cards.map((c) => Number(c.getAttribute('aria-posinset') ?? '0')));
        }),
      )
      .toBeGreaterThan(10);
    const phoneGridMetrics = await page.evaluate(() => ({
      totalNodes: document.querySelectorAll('*').length,
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      renderedCards: document.querySelectorAll('[data-activity-state="visible"] .drive-card')
        .length,
    }));
    expect(phoneGridMetrics.overflowX).toBe(0);
    expect(phoneGridMetrics.totalNodes).toBeLessThanOrEqual(1500);
    expect(phoneGridMetrics.renderedCards).toBeGreaterThan(0);
    expect(phoneGridMetrics.renderedCards).toBeLessThan(50);

    // Switch back to List (Compact Table) on phone and verify window-scrolled virtualization + zero overflow.
    await page.evaluate(() => window.scrollTo(0, 0));
    await driveApp.getByRole('button', { name: 'Folder options' }).click();
    await page
      .getByRole('group', { name: 'This folder' })
      .getByRole('menuitemradio', { name: 'List', exact: true })
      .click();
    const compactTable = driveApp.getByRole('table', { name: 'VirtDrive list' });
    await expect(compactTable).toHaveAttribute('data-compact', '');
    await expect(compactTable).toHaveAttribute('aria-rowcount', '121');
    await page.evaluate(() => window.scrollTo(0, 1400));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThanOrEqual(1000);
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const rows = [
            ...document.querySelectorAll<HTMLElement>(
              '[data-activity-state="visible"] .drive-table tbody tr',
            ),
          ];
          return Math.max(0, ...rows.map((r) => Number(r.getAttribute('aria-posinset') ?? '0')));
        }),
      )
      .toBeGreaterThan(18);
    const phoneTableMetrics = await page.evaluate(() => ({
      totalNodes: document.querySelectorAll('*').length,
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      renderedRows: document.querySelectorAll(
        '[data-activity-state="visible"] .drive-table tbody tr',
      ).length,
    }));
    expect(phoneTableMetrics.overflowX).toBe(0);
    expect(phoneTableMetrics.totalNodes).toBeLessThanOrEqual(1500);
    expect(phoneTableMetrics.renderedRows).toBeGreaterThan(0);
    expect(phoneTableMetrics.renderedRows).toBeLessThan(45);
  });
});
