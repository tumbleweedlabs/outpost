import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { admin, expect, post, searchIn, setPreferences, test } from './instance';
import type { components } from '../src/api/schema';

test.describe.configure({ mode: 'parallel' });
test.use({ driveSeed: admin });

async function waitForBox(target: Locator) {
  let box: Awaited<ReturnType<Locator['boundingBox']>> = null;
  await expect
    .poll(async () => {
      box = await target.boundingBox();
      return box && box.width > 0 && box.height > 0;
    })
    .toBe(true);
  return box!;
}

/** Dispatches a realistic multi-step touch swipe on `target` via CDP. */
async function touchSwipe(
  page: Page,
  target: Locator,
  {
    dx,
    dy = 0,
    startX,
    steps = 6,
  }: {
    dx: number;
    dy?: number;
    startX?: number;
    steps?: number;
  },
) {
  const cdp = await page.context().newCDPSession(page);
  await target.waitFor();
  const box = await waitForBox(target);
  const x0 = startX ?? box.x + box.width / 2;
  const y0 = box.y + box.height / 2;
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: x0, y: y0, id: 1 }],
  });
  for (let i = 1; i <= steps; i += 1) {
    const frac = i / steps;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: x0 + dx * frac, y: y0 + dy * frac, id: 1 }],
    });
  }
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
}

/** Asserts that an element's computed background color is fully opaque (alpha === 1). */
async function expectOpaqueBackground(el: Locator) {
  const bg = await el.evaluate((node) => getComputedStyle(node).backgroundColor);
  expect(bg).not.toBe('transparent');
  expect(bg).not.toBe('rgba(0, 0, 0, 0)');
  const rgbaMatch = bg.match(/^rgba?\(([^)]+)\)$/);
  if (rgbaMatch) {
    const parts = rgbaMatch[1]!.split(/[,\s/]+/).filter(Boolean);
    const alpha = parts.length >= 4 ? Number(parts[3]) : 1;
    expect(alpha).toBe(1);
  } else {
    const slashAlpha = bg.match(/\/\s*([\d.]+)\s*\)$/);
    const alpha = slashAlpha ? Number(slashAlpha[1]) : 1;
    expect(alpha).toBe(1);
  }
}

async function seedNotes(
  context: Parameters<typeof post>[0],
  origin: string,
  dataDir: string,
) {
  const notesRoot = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
  await mkdir(join(notesRoot, 'Work'), { recursive: true });
  await mkdir(join(notesRoot, 'Personal'), { recursive: true });
  await writeFile(join(notesRoot, 'Work', 'Alpha Plan.md'), '# Alpha Plan\n\nLaunch checklist #roadmap\n');
  await writeFile(join(notesRoot, 'Work', 'Beta Memo.md'), '# Beta Memo\n\nQuarterly notes #roadmap\n');
  await writeFile(join(notesRoot, 'Work', 'Shared Note.md'), '# Shared Note\n\nPublic roadmap summary.\n');
  await writeFile(join(notesRoot, 'Personal', 'Pinned Elsewhere.md'), '# Pinned Elsewhere\n\nCross-folder pinned note.\n');
  const older = new Date('2025-01-01T00:00:00Z');
  for (let i = 1; i <= 10; i += 1) {
    const fillerPath = join(notesRoot, 'Work', `Z-Note-${String(i).padStart(2, '0')}.md`);
    await writeFile(fillerPath, `# Z-Note-${i}\n\nFiller note ${i}.\n`);
    await utimes(fillerPath, older, older);
  }
  await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
  await post(context, origin, '/drive/rescan');

  // Create an active Share Link on Shared Note.md and pin Pinned Elsewhere.md.
  const listRes = await context.request.get(`${origin}/api/v1/notes`);
  expect(listRes.ok()).toBe(true);
  const listBody = (await listRes.json()) as components['schemas']['NoteList'];
  const shared = (listBody.items ?? []).find((n) => n.title === 'Shared Note')!;
  expect(shared).toBeTruthy();
  await post<components['schemas']['ShareLink']>(context, origin, '/shares', { item_id: shared.id });
  const pinnedElsewhere = (listBody.items ?? []).find((n) => n.title === 'Pinned Elsewhere')!;
  expect(pinnedElsewhere).toBeTruthy();
  const pinRes = await context.request.put(`${origin}/api/v1/notes/${encodeURIComponent(pinnedElsewhere.id)}/pin`, {
    headers: { Origin: origin },
    data: { pinned: true },
  });
  expect(pinRes.ok()).toBe(true);
  return { shared, pinnedElsewhere };
}

test.describe('Notes phone upright (390x844)', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('supports Pin/Unpin (removing inside Pinned), Trash + 8s Undo, Share Link cancel restore, Search/Tagged swipes, and swipe-free guards', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    await seedNotes(context, origin, dataDir);

    await page.goto('/notes?in=all');
    const listNav = page.getByRole('navigation', { name: 'Notes list' });
    const rowItem = (title: string) => listNav.locator('li.notes-list-row').filter({ hasText: title });
    const swipeRow = (title: string) => rowItem(title).locator('.swipeable-row');
    await expect(rowItem('Alpha Plan')).toBeVisible();
    await expect(rowItem('Beta Memo')).toBeVisible();
    await expect(rowItem('Shared Note')).toBeVisible();

    // HTML5 draggable is disabled on Notes rows in Phone look.
    await expect(rowItem('Alpha Plan').locator('.notes-list-link')).toHaveAttribute('draggable', 'false');

    // 1. Symmetric 24px viewport-edge bezel exclusion.
    await touchSwipe(page, rowItem('Alpha Plan'), { startX: 12, dx: 150 });
    await expect(swipeRow('Alpha Plan')).not.toHaveAttribute('data-swipe-open', /.*/);
    await touchSwipe(page, rowItem('Alpha Plan'), { startX: 378, dx: -150 });
    await expect(swipeRow('Alpha Plan')).not.toHaveAttribute('data-swipe-open', /.*/);

    // 2. Single-open-row coordination & tapping open foreground closes without opening note.
    await touchSwipe(page, rowItem('Alpha Plan'), { startX: 310, dx: -100 });
    await expect(swipeRow('Alpha Plan')).toHaveAttribute('data-swipe-open', 'left');
    await expect(swipeRow('Alpha Plan').getByRole('button', { name: 'Move Alpha Plan to Trash' })).toBeVisible();

    const alphaBox = await waitForBox(rowItem('Alpha Plan'));
    await page.touchscreen.tap(alphaBox.x + 40, alphaBox.y + alphaBox.height / 2);
    await expect(swipeRow('Alpha Plan')).not.toHaveAttribute('data-swipe-open', /.*/);
    await expect(page.getByTestId('note-editor-pane')).toHaveCount(0);

    await touchSwipe(page, rowItem('Alpha Plan'), { startX: 310, dx: -100 });
    await expect(swipeRow('Alpha Plan')).toHaveAttribute('data-swipe-open', 'left');
    await touchSwipe(page, rowItem('Beta Memo'), { startX: 310, dx: -100 });
    await expect(swipeRow('Beta Memo')).toHaveAttribute('data-swipe-open', 'left');
    await expect(swipeRow('Alpha Plan')).not.toHaveAttribute('data-swipe-open', /.*/);

    // Tap outside closes cleanly.
    const sharedBox = await waitForBox(rowItem('Shared Note'));
    await page.touchscreen.tap(sharedBox.x + 40, sharedBox.y + sharedBox.height / 2);
    await expect(swipeRow('Beta Memo')).not.toHaveAttribute('data-swipe-open', /.*/);

    // Scrolling closes an open row automatically.
    await touchSwipe(page, rowItem('Alpha Plan'), { startX: 310, dx: -100 });
    await expect(swipeRow('Alpha Plan')).toHaveAttribute('data-swipe-open', 'left');
    await page.evaluate(() => window.scrollTo(0, 140));
    await expect(swipeRow('Alpha Plan')).not.toHaveAttribute('data-swipe-open', /.*/);
    await page.evaluate(() => window.scrollTo(0, 0));

    // 3. Right-swipe Pin (in-place in All notes) -> then Unpin inside Pinned view (removing).
    await touchSwipe(page, rowItem('Alpha Plan'), { startX: 70, dx: 280 });
    await expect(rowItem('Alpha Plan')).toHaveAttribute('data-pinned', 'true');
    await expect(swipeRow('Alpha Plan')).not.toHaveAttribute('data-swipe-open', /.*/);

    await page.goto('/notes?in=pinned');
    await expect(rowItem('Alpha Plan')).toBeVisible();
    await touchSwipe(page, rowItem('Alpha Plan'), { startX: 70, dx: 280 });
    await expect(rowItem('Alpha Plan')).toHaveCount(0);
    await expect(rowItem('Pinned Elsewhere')).toBeVisible();

    // 4. Left-swipe Trash on a Note with an active Share Link prompts TrashRevokeWarningDialog; Cancel restores row cleanly!
    await page.goto('/notes?in=all');
    await expect(rowItem('Shared Note')).toBeVisible();
    await touchSwipe(page, rowItem('Shared Note'), { startX: 330, dx: -290 });
    const warning = page.getByTestId('drive-trash-share-warning');
    await expect(warning).toBeVisible();
    await warning.getByRole('button', { name: 'Cancel' }).click();
    await expect(warning).toBeHidden();
    // Row is restored cleanly and remains visible & interactive.
    await expect(rowItem('Shared Note')).toBeVisible();
    await expect(swipeRow('Shared Note')).toHaveAttribute('data-swipe-state', 'idle');
    await expect(swipeRow('Shared Note')).not.toHaveAttribute('data-swipe-open', /.*/);

    // Confirming Move to Trash removes the Note with canonical 8s Undo toast.
    await touchSwipe(page, rowItem('Shared Note'), { startX: 330, dx: -290 });
    await expect(warning).toBeVisible();
    await warning.getByRole('button', { name: 'Move to Trash' }).click();
    await expect(warning).toBeHidden();
    await expect(rowItem('Shared Note')).toHaveCount(0);
    await expect(page.getByTestId('toast').filter({ hasText: 'Shared Note' })).toContainText('Trash');

    // 5. Left-swipe Trash on a normal Note + 8s Undo restores it!
    await touchSwipe(page, rowItem('Beta Memo'), { startX: 330, dx: -290 });
    await expect(rowItem('Beta Memo')).toHaveCount(0);
    const trashToast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Beta Memo' });
    await expect(trashToast).toBeVisible();
    await trashToast.getByRole('button', { name: 'Undo' }).click();
    await expect(rowItem('Beta Memo')).toBeVisible();

    // 6. Notes Search and Tagged views support authoritative Pin/Unpin (even for notes in other folders) and Trash + Undo.
    // Navigate to Work folder first (so Personal/Pinned Elsewhere is not in the active folder list) and search for Pinned Elsewhere.
    await page.goto('/notes?view=folders');
    await page.getByRole('button', { name: 'Work', exact: true }).click();
    await expect(rowItem('Alpha Plan')).toBeVisible();
    await searchIn(page, 'notes', 'Pinned Elsewhere');
    const pinnedSearchHit = page.locator('#notes-search-hits .notes-search-hit').filter({ hasText: 'Pinned Elsewhere' });
    await expect(pinnedSearchHit).toBeVisible();
    await expect(pinnedSearchHit).toHaveAttribute('data-pinned', 'true');
    await touchSwipe(page, pinnedSearchHit, { startX: 80, dx: 110 });
    await expect(pinnedSearchHit).toHaveAttribute('data-swipe-open', 'right');
    await expect(pinnedSearchHit.getByRole('button', { name: 'Unpin Pinned Elsewhere' })).toBeVisible();
    await page.getByTestId('header-search-close').click();

    await searchIn(page, 'notes', 'Beta Memo');
    const searchHit = page.locator('#notes-search-hits .notes-search-hit').filter({ hasText: 'Beta Memo' });
    await expect(searchHit).toBeVisible();
    await touchSwipe(page, searchHit, { startX: 80, dx: 110 });
    await expect(searchHit).toHaveAttribute('data-swipe-open', 'right');
    await expect(searchHit.getByRole('button', { name: 'Pin Beta Memo' })).toBeVisible();
    await searchHit.getByRole('button', { name: 'Pin Beta Memo' }).click();
    await expect(searchHit).not.toHaveAttribute('data-swipe-open', /.*/);
    await expect(searchHit).toHaveAttribute('data-pinned', 'true');
    // Re-opening right tray now offers Unpin!
    await touchSwipe(page, searchHit, { startX: 80, dx: 110 });
    await expect(searchHit.getByRole('button', { name: 'Unpin Beta Memo' })).toBeVisible();
    await searchHit.getByRole('button', { name: 'Unpin Beta Memo' }).click();

    // Left-swipe Trash inside Notes Search + Undo restores the hit.
    await touchSwipe(page, searchHit, { startX: 330, dx: -290 });
    await expect(searchHit).toHaveCount(0);
    const searchTrashToast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Beta Memo' });
    await expect(searchTrashToast).toBeVisible();
    await searchTrashToast.getByRole('button', { name: 'Undo' }).click();
    await expect(searchHit).toBeVisible();
    await page.getByTestId('header-search-close').click();

    // Tagged view (`?tags=roadmap`) supports swipes too.
    await page.goto('/notes?tags=roadmap');
    const taggedHit = page.locator('#notes-search-hits .notes-search-hit').filter({ hasText: 'Alpha Plan' });
    await expect(taggedHit).toBeVisible();
    await touchSwipe(page, taggedHit, { startX: 310, dx: -100 });
    await expect(taggedHit).toHaveAttribute('data-swipe-open', 'left');
    await expect(taggedHit.getByRole('button', { name: 'Move Alpha Plan to Trash' })).toBeVisible();

    // Recent view (`?in=recent`) supports swipes too.
    await page.goto('/notes?in=recent');
    await expect(rowItem('Alpha Plan')).toBeVisible();
    await touchSwipe(page, rowItem('Alpha Plan'), { startX: 80, dx: 110 });
    await expect(swipeRow('Alpha Plan')).toHaveAttribute('data-swipe-open', 'right');
    await expect(swipeRow('Alpha Plan').locator('.swipeable-row-tray').getByRole('button', { name: 'Pin Alpha Plan' })).toBeVisible();

    // 7. Scratchpad row (in Folders screen) and Notes Trash remain swipe-free.
    await page.goto('/notes?view=folders');
    const scratchpadBtn = page.getByTestId('notes-nav-scratchpad');
    await expect(scratchpadBtn).toBeVisible();
    await expect(page.locator('.notes-phone-folders .swipeable-row')).toHaveCount(0);

    await page.goto('/notes?in=deleted');
    await expect(page.getByTestId('notes-deleted-pane')).toBeVisible();
    await expect(page.locator('[data-testid="notes-deleted-pane"] .swipeable-row')).toHaveCount(0);
  });

  test('coexists cleanly with touch long-press multi-select and disables swipes while touchMode is active', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    await seedNotes(context, origin, dataDir);
    await page.clock.install();
    await page.goto('/notes?in=all');

    const listNav = page.getByRole('navigation', { name: 'Notes list' });
    const alphaRow = listNav.locator('li.notes-list-row').filter({ hasText: 'Alpha Plan' });
    const alphaSwipe = alphaRow.locator('.swipeable-row');
    await expect(alphaRow).toBeVisible();

    const cdp = await page.context().newCDPSession(page);
    const box = await waitForBox(alphaRow);
    const x = box.x + 80;
    const y = box.y + box.height / 2;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x, y, id: 1 }],
    });
    await page.clock.fastForward(550);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
    });

    await expect(page.getByTestId('notes-bulk-bar')).toBeVisible();
    await expect(alphaSwipe).toHaveAttribute('data-swipe-enabled', 'false');
    await touchSwipe(page, alphaRow, { startX: 310, dx: -120 });
    await expect(alphaSwipe).not.toHaveAttribute('data-swipe-open', /.*/);
  });
});

test.describe('Notes phone sideways (844x390)', () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true });

  test('supports Notes swipes in landscape Phone look with draggable disabled', async ({ page, context, origin, dataDir }) => {
    await seedNotes(context, origin, dataDir);
    await page.goto('/notes?in=all');
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.surface)).toBe('phone');
    const betaRow = page.getByRole('navigation', { name: 'Notes list' }).locator('li.notes-list-row').filter({ hasText: 'Beta Memo' });
    await expect(betaRow).toBeVisible();
    await betaRow.scrollIntoViewIfNeeded();
    await expect(betaRow.locator('.notes-list-link')).toHaveAttribute('draggable', 'false');

    await touchSwipe(page, betaRow, { startX: 600, dx: -520 });
    await expect(betaRow).toHaveCount(0);
    await expect(page.getByTestId('toast').filter({ hasText: 'Beta Memo' })).toContainText('Trash');
  });
});

test.describe('Notes touch tablet (1024x768) across Surface styles and themes', () => {
  test.use({ viewport: { width: 1024, height: 768 }, hasTouch: true });

  test('supports Notes touch swipes across inset, hybrid, flat in Light & Dark while mouse stays unaffected', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    await seedNotes(context, origin, dataDir);
    await setPreferences(context, origin, { surface: 'inset', mode: 'light' });
    await page.goto('/notes?in=all');

    const listNav = page.getByRole('navigation', { name: 'Notes list' });
    const alphaRow = listNav.locator('li.notes-list-row').filter({ hasText: 'Alpha Plan' });
    const betaRow = listNav.locator('li.notes-list-row').filter({ hasText: 'Beta Memo' });
    await expect(alphaRow).toBeVisible();
    // Desktop/tablet keeps HTML5 draggable active.
    await expect(alphaRow.locator('.notes-list-link')).toHaveAttribute('draggable', 'true');

    // Mouse drag on touch-capable tablet MUST NOT open any swipe tray.
    const box = await waitForBox(alphaRow);
    await page.mouse.move(box.x + box.width - 40, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 40, box.y + box.height / 2, { steps: 6 });
    await page.mouse.up();
    await expect(alphaRow.locator('.swipeable-row')).not.toHaveAttribute('data-swipe-open', /.*/);

    const combinations: readonly { surface: 'inset' | 'hybrid' | 'flat'; mode: 'light' | 'dark' }[] = [
      { surface: 'inset', mode: 'light' },
      { surface: 'inset', mode: 'dark' },
      { surface: 'hybrid', mode: 'light' },
      { surface: 'hybrid', mode: 'dark' },
      { surface: 'flat', mode: 'light' },
      { surface: 'flat', mode: 'dark' },
    ];

    for (const { surface, mode } of combinations) {
      await setPreferences(context, origin, { surface, mode });
      await page.reload();
      await expect.poll(() => page.evaluate(() => document.documentElement.dataset.surface)).toBe(surface);
      await expect(alphaRow).toBeVisible();
      const rowBox = await waitForBox(alphaRow);
      await touchSwipe(page, alphaRow, { startX: rowBox.x + rowBox.width - 40, dx: -100 });
      await expect(alphaRow.locator('.swipeable-row')).toHaveAttribute('data-swipe-open', 'left');
      await expect(alphaRow.getByRole('button', { name: 'Move Alpha Plan to Trash' })).toBeVisible();
      await expectOpaqueBackground(alphaRow.locator('.swipeable-row-foreground'));
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      // Tap outside closes cleanly.
      const betaBox = await waitForBox(betaRow);
      await page.touchscreen.tap(betaBox.x + 60, betaBox.y + betaBox.height / 2);
      await expect(alphaRow.locator('.swipeable-row')).not.toHaveAttribute('data-swipe-open', /.*/);

      // Selected row moving foreground also stays 100% opaque while swiping.
      await alphaRow.locator('.notes-list-link').click();
      await expect(alphaRow).toHaveAttribute('data-selected', 'true');
      await touchSwipe(page, alphaRow, { startX: rowBox.x + rowBox.width - 40, dx: -100 });
      await expect(alphaRow.locator('.swipeable-row')).toHaveAttribute('data-swipe-open', 'left');
      await expectOpaqueBackground(alphaRow.locator('.swipeable-row-foreground'));
      await page.touchscreen.tap(betaBox.x + 60, betaBox.y + betaBox.height / 2);
      await expect(alphaRow.locator('.swipeable-row')).not.toHaveAttribute('data-swipe-open', /.*/);
    }
  });
});
