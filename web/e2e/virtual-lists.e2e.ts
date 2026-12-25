import { writeFile } from 'node:fs/promises';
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

    const acct = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
    await post(context, origin, `/mail/accounts/${acct.id}/sync`);

    // Wait for all 120 messages to sync, then pin two via API so Pinned + multiple date sections render.
    let firstItems: { id: string }[] = [];
    await expect.poll(async () => {
      const listResp = await context.request.get(`${origin}/api/v1/mail/messages`, {
        params: { limit: '10' },
      });
      if (!listResp.ok()) return 0;
      firstItems = ((await listResp.json()) as { items?: { id: string }[] }).items ?? [];
      return firstItems.length;
    }).toBeGreaterThanOrEqual(10);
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
    await expect(messageList).toHaveAttribute('aria-rowcount', '50');
    await listEnd.scrollIntoViewIfNeeded();
    await expect(messageList).toHaveAttribute('aria-rowcount', '100');
    await listEnd.scrollIntoViewIfNeeded();
    await expect(messageList).toHaveAttribute('aria-rowcount', '120');
    await expect(listEnd).toHaveText('No more mail');

    // Scroll back to top and assert DOM node ceiling (<= 1,500) + virtualization + ARIA posinset.
    await scrollBox.evaluate((el) => { el.scrollTop = 0; });
    await expect(listPane.getByTestId('mail-group-toggle-pinned')).toBeVisible();
    await expect(listPane.locator('li.mail-row-item[aria-posinset="1"]')).toBeVisible();

    const mailMetrics = await page.evaluate(() => ({
      totalNodes: document.querySelectorAll('*').length,
      renderedRows: document.querySelectorAll('[data-activity-state="visible"] li.mail-row-item').length,
      firstPosinset: document.querySelector('[data-activity-state="visible"] li.mail-row-item')?.getAttribute('aria-posinset'),
      firstSetsize: document.querySelector('[data-activity-state="visible"] li.mail-row-item')?.getAttribute('aria-setsize'),
    }));
    expect(mailMetrics.totalNodes).toBeLessThanOrEqual(1500);
    expect(mailMetrics.renderedRows).toBeGreaterThan(0);
    expect(mailMetrics.renderedRows).toBeLessThan(40);
    expect(mailMetrics.firstPosinset).toBe('1');
    expect(mailMetrics.firstSetsize).toBe('120');

    // Sticky header stays pinned at top of scroll viewport while scrolled partway down Today.
    await scrollBox.evaluate((el) => { el.scrollTop = 900; });
    await expect
      .poll(async () =>
        scrollBox.evaluate((el) => {
          const sticky = el.querySelector<HTMLElement>('li.mail-group-header-item[data-sticky="true"]');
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
    await expect(listPane.getByTestId(`mail-group-toggle-${stickyKey}`)).toHaveAttribute('aria-expanded', 'false');
    const collapsedRowCount = Number(await messageList.getAttribute('aria-rowcount'));
    expect(collapsedRowCount).toBeLessThan(120);
    await listPane.getByTestId(`mail-group-toggle-${stickyKey}`).click();
    await expect(messageList).toHaveAttribute('aria-rowcount', '120');

    // Comfortable density re-measures variable row heights with zero overlapping rows and zero gaps.
    await listPane.getByRole('button', { name: 'Row density' }).click();
    await page.getByRole('menuitemradio', { name: /Comfortable/ }).click();
    await expect(messageList).toHaveAttribute('data-density', 'comfortable');
    await expect.poll(async () => scrollBox.evaluate((el) => {
      const items = [...el.querySelectorAll<HTMLElement>('li[data-index]')]
        .filter((node) => node.dataset.sticky !== 'true')
        .map((node) => ({ idx: Number(node.dataset.index), rect: node.getBoundingClientRect() }))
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
    })).toEqual(expect.objectContaining({ overlaps: 0, gaps: 0 }));

    // Keyboard End jumps to off-screen last row (posinset 120) and focuses it; Home returns to row 1.
    await scrollBox.evaluate((el) => { el.scrollTop = 0; });
    const firstRowBtn = listPane.locator('li.mail-row-item[aria-posinset="1"] .mail-message-row');
    await firstRowBtn.click();
    await expect(firstRowBtn).toBeFocused();
    await page.keyboard.press('End');
    const lastRowBtn = listPane.locator('li.mail-row-item[aria-posinset="120"] .mail-message-row');
    await expect(lastRowBtn).toBeVisible();
    await expect(lastRowBtn).toBeFocused();
    await page.keyboard.press('Home');
    await expect(listPane.locator('li.mail-row-item[aria-posinset="1"] .mail-message-row')).toBeFocused();

    // <Activity> hide/reveal preserves Mail virtual list scroll position AND the exact top visible row at the same pixel offset.
    await scrollBox.evaluate((el) => { el.scrollTop = 760; });
    const readAnchorMail = () => scrollBox.evaluate((el) => {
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
    let beforeHideMail: { scrollTop: number; anchor: { id: string; top: number } | null } = { scrollTop: 0, anchor: null };
    await expect.poll(async () => {
      beforeHideMail = await readAnchorMail();
      return beforeHideMail.scrollTop >= 700 && beforeHideMail.anchor !== null;
    }).toBe(true);
    await page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'Notes' }).click();
    await expect(visibleApp(page).getByTestId('notes-list-pane')).toBeVisible();
    await page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: /^Mail/ }).click();
    await expect(visibleApp(page).getByTestId('mail-list-pane')).toBeVisible();
    await expect.poll(async () => scrollBox.evaluate((el, anchorID) => {
      const box = el.getBoundingClientRect();
      const row = el.querySelector<HTMLElement>(`li.mail-row-item[data-row-id="${CSS.escape(anchorID)}"]`);
      return {
        scrollTop: Math.round(el.scrollTop),
        top: row ? Math.round(row.getBoundingClientRect().top - box.top) : null,
      };
    }, beforeHideMail.anchor!.id)).toEqual(
      expect.objectContaining({
        scrollTop: expect.any(Number),
        top: expect.any(Number),
      }),
    );
    const afterRevealMail = await scrollBox.evaluate((el, anchorID) => {
      const box = el.getBoundingClientRect();
      const row = el.querySelector<HTMLElement>(`li.mail-row-item[data-row-id="${CSS.escape(anchorID)}"]`);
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
    await expect(searchList).toHaveAttribute('aria-rowcount', /\d+/);
    const searchEnd = searchResults.locator('.mail-list-end');
    await searchEnd.scrollIntoViewIfNeeded();
    await expect.poll(async () => Number(await searchList.getAttribute('aria-rowcount'))).toBeGreaterThanOrEqual(50);
    const searchMetrics = await page.evaluate(() => ({
      totalNodes: document.querySelectorAll('*').length,
      renderedRows: document.querySelectorAll('[data-activity-state="visible"] [data-testid="mail-search-results"] li.mail-row-item').length,
      ariaRowCount: Number(document.querySelector('[data-activity-state="visible"] [data-testid="mail-search-results"] ul.mail-message-list')?.getAttribute('aria-rowcount') ?? '0'),
    }));
    expect(searchMetrics.ariaRowCount).toBeGreaterThanOrEqual(50);
    expect(searchMetrics.renderedRows).toBeGreaterThan(0);
    expect(searchMetrics.renderedRows).toBeLessThan(searchMetrics.ariaRowCount);
    expect(searchMetrics.totalNodes).toBeLessThanOrEqual(1500);

    // Keyboard navigation in search results scrolls off-screen rows fully into view despite the header above <ul>.
    await searchResults.evaluate((el) => { el.scrollTop = 0; });
    const firstSearchBtn = searchResults.locator('li.mail-row-item[aria-posinset="1"] .mail-message-row');
    await firstSearchBtn.click();
    await expect(firstSearchBtn).toBeFocused();
    await page.keyboard.press('End');
    const lastSearchBtn = searchResults.locator(`li.mail-row-item[aria-posinset="${searchMetrics.ariaRowCount}"] .mail-message-row`);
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
    await expect(searchResults.locator('li.mail-row-item[aria-posinset="1"] .mail-message-row')).toBeFocused();

    // Clear search and verify all 3 Surface styles in Light & Dark modes + Phone look.
    await searchInput.fill('');
    await searchInput.press('Enter');
    await expect(messageList).toHaveAttribute('aria-rowcount', '120');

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
    await expect.poll(async () => page.evaluate(() => {
      const rows = [...document.querySelectorAll<HTMLElement>('[data-activity-state="visible"] li.mail-row-item')];
      return Math.max(0, ...rows.map((r) => Number(r.getAttribute('aria-posinset') ?? '0')));
    })).toBeGreaterThan(18);
    await expect(mailApp.locator('li.mail-group-header-item[data-sticky="true"]')).toBeVisible();
    await expect.poll(async () => page.evaluate(() => {
      const sticky = document.querySelector<HTMLElement>('[data-activity-state="visible"] li.mail-group-header-item[data-sticky="true"]');
      const bar = document.querySelector<HTMLElement>('[data-activity-state="visible"] [data-testid="mail-list-pane"] .pillar-bar');
      if (!sticky || !bar) return false;
      return Math.round(sticky.getBoundingClientRect().top) >= Math.round(bar.getBoundingClientRect().bottom) - 2;
    })).toBe(true);
    const phoneMetrics = await page.evaluate(() => ({
      totalNodes: document.querySelectorAll('*').length,
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      renderedRows: document.querySelectorAll('[data-activity-state="visible"] li.mail-row-item').length,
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

    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');
    await setPreferences(context, origin, { notes_sort: 'name' });

    // Wait for rescan and pin 3 notes so Pinned + Notes sections both render.
    let firstNotes: { id: string; title: string }[] = [];
    await expect.poll(async () => {
      const res = await context.request.get(`${origin}/api/v1/notes`, { params: { limit: '200' } });
      if (!res.ok()) return 0;
      const body = (await res.json()) as components['schemas']['NoteList'];
      firstNotes = (body.items ?? []).map((item) => ({ id: item.id, title: item.title }));
      return firstNotes.length;
    }).toBeGreaterThanOrEqual(120);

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
      await expect.poll(async () => {
        const count = Number(await notesList.getAttribute('aria-rowcount'));
        const endText = (await listEnd.textContent()) ?? '';
        return count > prevCount || endText.includes('No more notes');
      }).toBe(true);
      const endText = (await listEnd.textContent()) ?? '';
      if (endText.includes('No more notes')) break;
    }
    await expect(notesList).toHaveAttribute('aria-rowcount', '120');

    // Scroll back to top and check Pinned + Notes regions, ARIA posinset, and DOM <= 1,500.
    await listNav.evaluate((el) => { el.scrollTop = 0; });
    await expect(notesList.getByRole('region', { name: 'Pinned' })).toBeVisible();
    await expect(notesList.getByRole('region', { name: 'Notes' })).toBeVisible();
    await expect(notesList.locator('li.notes-list-row[aria-posinset="1"]')).toBeVisible();

    const notesMetrics = await page.evaluate(() => ({
      totalNodes: document.querySelectorAll('*').length,
      renderedRows: document.querySelectorAll('[data-activity-state="visible"] .notes-list-row').length,
      firstPosinset: document.querySelector('[data-activity-state="visible"] .notes-list-row')?.getAttribute('aria-posinset'),
      firstSetsize: document.querySelector('[data-activity-state="visible"] .notes-list-row')?.getAttribute('aria-setsize'),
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
    await expect(notesList.locator('li.notes-list-row[aria-posinset="1"] .notes-list-link')).toBeFocused();
    await page.keyboard.press('Shift+ArrowDown');
    await expect(notesApp.getByTestId('notes-bulk-bar').getByRole('status')).toHaveText('2 selected');
    await page.keyboard.press('Escape');
    await expect(notesApp.getByTestId('notes-bulk-bar')).toHaveCount(0);

    // <Activity> hide/reveal preserves Notes list scroll position AND the exact top visible row.
    await listNav.evaluate((el) => { el.scrollTop = 820; });
    const readTopNoteRow = () => listNav.evaluate((el) => {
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
    await page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: /^Mail/ }).click();
    await expect(visibleApp(page).getByTestId('mail-surface')).toBeVisible();
    await page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'Notes' }).click();
    await expect(visibleApp(page).getByTestId('notes-list-pane')).toBeVisible();
    await expect.poll(async () => {
      const after = await readTopNoteRow();
      return {
        delta: Math.abs(after.scrollTop - beforeHideNotes.scrollTop),
        id: after.topRow?.id ?? '',
      };
    }).toEqual({ delta: 0, id: beforeHideNotes.topRow!.id });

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
          const sidebarEl = el.closest<HTMLElement>('.pillar-panes')?.querySelector<HTMLElement>('.pillar-sidebar');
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
    await expect.poll(async () => page.evaluate(() => {
      const rows = [...document.querySelectorAll<HTMLElement>('[data-activity-state="visible"] li.notes-list-row')];
      return Math.max(0, ...rows.map((r) => Number(r.getAttribute('aria-posinset') ?? '0')));
    })).toBeGreaterThan(12);
    const phoneMetrics = await page.evaluate(() => ({
      totalNodes: document.querySelectorAll('*').length,
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      renderedRows: document.querySelectorAll('[data-activity-state="visible"] .notes-list-row').length,
    }));
    expect(phoneMetrics.overflowX).toBe(0);
    expect(phoneMetrics.totalNodes).toBeLessThanOrEqual(1500);
    expect(phoneMetrics.renderedRows).toBeGreaterThan(0);
    expect(phoneMetrics.renderedRows).toBeLessThan(50);
  });
});
