import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { admin, expect, post, searchIn, setPreferences, test } from './instance';
import type { components } from '../src/api/schema';

test.describe.configure({ mode: 'parallel' });
test.use({ driveSeed: admin });

type DriveItem = NonNullable<components['schemas']['Listing']['items']>[number];

async function listDriveItems(
  context: Parameters<typeof post>[0],
  origin: string,
  parentID?: string,
): Promise<DriveItem[]> {
  const url = parentID
    ? `${origin}/api/v1/drive/items?parent_id=${encodeURIComponent(parentID)}`
    : `${origin}/api/v1/drive/items`;
  const res = await context.request.get(url);
  expect(res.ok()).toBe(true);
  const body = (await res.json()) as components['schemas']['Listing'];
  return body.items ?? [];
}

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

test.describe('Drive phone upright (390x844)', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('supports Star/Unstar (removing inside Starred), Trash + 8s Undo, Share Link cancel restore, Search swipes, and swipe-free guards', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const reportsDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'Reports');
    await mkdir(reportsDir, { recursive: true });
    await writeFile(join(reportsDir, '.hidden-secret.txt'), 'hidden content');
    await writeFile(join(reportsDir, 'Shared Brief.txt'), 'shared brief content');
    await writeFile(join(reportsDir, 'Quarterly Notes.txt'), 'quarterly report notes');
    const older = new Date('2025-01-01T00:00:00Z');
    for (let i = 1; i <= 12; i += 1) {
      const fillerPath = join(reportsDir, `Z-Report-${String(i).padStart(2, '0')}.txt`);
      await writeFile(fillerPath, `report ${i}`);
      await utimes(fillerPath, older, older);
    }
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    // Locate Files -> Reports -> Shared Brief.txt and create an active Share Link on it.
    const rootItems = await listDriveItems(context, origin);
    const filesFolder = rootItems.find((item) => item.name === 'Files')!;
    const filesChildren = await listDriveItems(context, origin, filesFolder.id);
    const reportsFolder = filesChildren.find((item) => item.name === 'Reports')!;
    const reportItems = await listDriveItems(context, origin, reportsFolder.id);
    const sharedFile = reportItems.find((item) => item.name === 'Shared Brief.txt')!;
    await post<components['schemas']['ShareLink']>(context, origin, '/shares', { item_id: sharedFile.id });

    // 1. Root folder: verify protected Notes/ folder is swipe-free & HTML5 draggable is off in Phone look.
    await page.goto('/drive');
    const rootTable = page.getByRole('table', { name: 'All files list' });
    const notesRow = rootTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'Notes', exact: true }) });
    const filesRow = rootTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'Files', exact: true }) });
    await expect(notesRow).toBeVisible();
    await expect(notesRow).toHaveAttribute('data-swipe-enabled', 'false');
    await expect(notesRow).toHaveAttribute('draggable', 'false');
    await expect(filesRow).toHaveAttribute('data-swipe-enabled', 'true');
    await expect(filesRow).toHaveAttribute('draggable', 'false');

    // Protected Notes/ does not open any tray on touch swipe.
    await touchSwipe(page, notesRow, { startX: 310, dx: -140 });
    await expect(notesRow).not.toHaveAttribute('data-swipe-open', /.*/);

    // Navigate into Files -> Reports.
    await page.goto(`/drive?folder=${encodeURIComponent(reportsFolder.id)}`);
    const reportsTable = page.getByRole('table', { name: 'Reports list' });
    const rowByName = (name: string) =>
      reportsTable.getByRole('row').filter({ has: page.getByRole('link', { name, exact: true }) });
    const summaryRow = rowByName('Summary.txt');
    const quarterlyRow = rowByName('Quarterly Notes.txt');
    const sharedRow = rowByName('Shared Brief.txt');
    await expect(summaryRow).toBeVisible();
    await expect(sharedRow).toBeVisible();

    // Preserve table accessibility roles & HTML5 draggable disabled on Phone look.
    await expect(reportsTable).toHaveAttribute('role', 'table');
    await expect(summaryRow).toHaveAttribute('role', 'row');
    await expect(summaryRow).toHaveAttribute('draggable', 'false');
    await expect(summaryRow.getByRole('cell')).toHaveCount(2);

    // 2. Symmetric 24px viewport-edge bezel exclusion.
    await touchSwipe(page, summaryRow, { startX: 12, dx: 150 });
    await expect(summaryRow).not.toHaveAttribute('data-swipe-open', /.*/);
    await touchSwipe(page, summaryRow, { startX: 378, dx: -150 });
    await expect(summaryRow).not.toHaveAttribute('data-swipe-open', /.*/);

    // 3. Single-open-row coordination & tapping open foreground closes without opening preview.
    await touchSwipe(page, summaryRow, { startX: 310, dx: -100 });
    await expect(summaryRow).toHaveAttribute('data-swipe-open', 'left');
    await expect(summaryRow.getByRole('button', { name: 'Move Summary.txt to Trash' })).toBeVisible();

    const summaryBox = await waitForBox(summaryRow);
    await page.touchscreen.tap(summaryBox.x + 40, summaryBox.y + summaryBox.height / 2);
    await expect(summaryRow).not.toHaveAttribute('data-swipe-open', /.*/);
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await touchSwipe(page, summaryRow, { startX: 310, dx: -100 });
    await expect(summaryRow).toHaveAttribute('data-swipe-open', 'left');
    await touchSwipe(page, quarterlyRow, { startX: 310, dx: -100 });
    await expect(quarterlyRow).toHaveAttribute('data-swipe-open', 'left');
    await expect(summaryRow).not.toHaveAttribute('data-swipe-open', /.*/);

    // Tap outside closes cleanly.
    const sharedBox = await waitForBox(sharedRow);
    await page.touchscreen.tap(sharedBox.x + 40, sharedBox.y + sharedBox.height / 2);
    await expect(quarterlyRow).not.toHaveAttribute('data-swipe-open', /.*/);

    // Scrolling closes an open row automatically.
    await touchSwipe(page, summaryRow, { startX: 310, dx: -100 });
    await expect(summaryRow).toHaveAttribute('data-swipe-open', 'left');
    await page.evaluate(() => window.scrollTo(0, 140));
    await expect(summaryRow).not.toHaveAttribute('data-swipe-open', /.*/);
    await page.evaluate(() => window.scrollTo(0, 0));

    // 4. Right-swipe Star (in-place in folder) -> then verify Recent view -> then Unstar inside Starred view (removing).
    await touchSwipe(page, summaryRow, { startX: 70, dx: 280 });
    await expect(summaryRow).toBeVisible();
    await expect(summaryRow).not.toHaveAttribute('data-swipe-open', /.*/);

    await page.goto('/drive?view=recent');
    const recentTable = page.getByRole('table', { name: 'Recent list' });
    const recentSummary = recentTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'Summary.txt', exact: true }) });
    await expect(recentSummary).toBeVisible();
    await touchSwipe(page, recentSummary, { startX: 80, dx: 110 });
    await expect(recentSummary).toHaveAttribute('data-swipe-open', 'right');
    await expect(recentSummary.getByRole('button', { name: 'Unstar Summary.txt' })).toBeVisible();

    await page.goto('/drive?view=starred');
    const starredTable = page.getByRole('table', { name: 'Starred list' });
    const starredSummary = starredTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'Summary.txt', exact: true }) });
    await expect(starredSummary).toBeVisible();
    // Full right-swipe Unstar removes the item from Starred view.
    await touchSwipe(page, starredSummary, { startX: 70, dx: 280 });
    await expect(starredSummary).toHaveCount(0);

    // 5. Left-swipe Trash on a shared file opens TrashRevokeWarningDialog; Cancel restores the row cleanly!
    await page.goto(`/drive?folder=${encodeURIComponent(reportsFolder.id)}`);
    await expect(sharedRow).toBeVisible();
    await touchSwipe(page, sharedRow, { startX: 330, dx: -290 });
    const warning = page.getByTestId('drive-trash-share-warning');
    await expect(warning).toBeVisible();
    await warning.getByRole('button', { name: 'Cancel' }).click();
    await expect(warning).toBeHidden();
    // Row is restored cleanly to resting position and stays visible & interactive.
    await expect(sharedRow).toBeVisible();
    await expect(sharedRow).toHaveAttribute('data-swipe-state', 'idle');
    await expect(sharedRow).not.toHaveAttribute('data-swipe-open', /.*/);

    // Re-swiping the restored shared row and confirming Move to Trash removes it with 8s Undo toast.
    await touchSwipe(page, sharedRow, { startX: 330, dx: -290 });
    await expect(warning).toBeVisible();
    await warning.getByRole('button', { name: 'Move to Trash' }).click();
    await expect(warning).toBeHidden();
    await expect(sharedRow).toHaveCount(0);
    await expect(page.getByTestId('toast').filter({ hasText: 'Shared Brief.txt' })).toContainText('Trash');

    // 6. Left-swipe Trash on a normal file + 8s Undo restores it!
    await touchSwipe(page, quarterlyRow, { startX: 330, dx: -290 });
    await expect(quarterlyRow).toHaveCount(0);
    const trashToast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Quarterly Notes.txt' });
    await expect(trashToast).toBeVisible();
    await trashToast.getByRole('button', { name: 'Undo' }).click();
    await expect(quarterlyRow).toBeVisible();

    // 7. Drive Search supports touch swipes (Star & Trash + Undo).
    await searchIn(page, 'drive', 'Quarterly Notes');
    const searchRow = page.locator('.drive-search-table tbody tr').filter({ hasText: 'Quarterly Notes.txt' });
    await expect(searchRow).toBeVisible();
    await touchSwipe(page, searchRow, { startX: 80, dx: 110 });
    await expect(searchRow).toHaveAttribute('data-swipe-open', 'right');
    await expect(searchRow.getByRole('button', { name: 'Star Quarterly Notes.txt' })).toBeVisible();
    await searchRow.getByRole('button', { name: 'Star Quarterly Notes.txt' }).click();
    await expect(searchRow).not.toHaveAttribute('data-swipe-open', /.*/);

    await touchSwipe(page, searchRow, { startX: 330, dx: -290 });
    await expect(searchRow).toHaveCount(0);
    const searchTrashToast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Quarterly Notes.txt' });
    await expect(searchTrashToast).toBeVisible();
    await searchTrashToast.getByRole('button', { name: 'Undo' }).click();
    await expect(searchRow).toBeVisible();
    await page.getByTestId('header-search-close').click();

    // 8. Touch multi-select mode disables row swipes; hidden items stay swipe-free.
    await setPreferences(context, origin, { show_hidden_files: true });
    await page.goto(`/drive?folder=${encodeURIComponent(reportsFolder.id)}`);
    const hiddenRow = rowByName('.hidden-secret.txt');
    await expect(hiddenRow).toBeVisible();
    await expect(hiddenRow).toHaveAttribute('data-swipe-enabled', 'false');

    // Enter touch multi-select via Folder options -> Select all.
    await page.getByRole('button', { name: 'Folder options' }).click();
    await page.getByRole('menuitem', { name: 'Select all' }).click();
    await expect(summaryRow).toHaveAttribute('data-swipe-enabled', 'false');
    await touchSwipe(page, summaryRow, { startX: 310, dx: -120 });
    await expect(summaryRow).not.toHaveAttribute('data-swipe-open', /.*/);
    await page.getByRole('button', { name: 'Done' }).click();

    // 9. Drive Grid and Drive Trash remain swipe-free.
    await page.getByRole('button', { name: 'Folder options' }).click();
    await page.getByRole('group', { name: 'This folder' }).getByRole('menuitemradio', { name: 'Grid' }).click();
    await expect(page.locator('.drive-grid')).toBeVisible();
    await expect(page.locator('.drive-grid .swipeable-row')).toHaveCount(0);

    await page.goto('/drive?view=trash');
    await expect(page.locator('.drive-trash-table')).toBeVisible();
    await expect(page.locator('.drive-trash-table .swipeable-row')).toHaveCount(0);
  });
});

test.describe('Drive phone sideways (844x390)', () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true });

  test('supports Drive List swipes in landscape Phone look with draggable disabled', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const rootItems = await listDriveItems(context, origin);
    const filesFolder = rootItems.find((item) => item.name === 'Files')!;
    const reportsFolder = (await listDriveItems(context, origin, filesFolder.id)).find((item) => item.name === 'Reports')!;

    await page.goto(`/drive?folder=${encodeURIComponent(reportsFolder.id)}`);
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.surface)).toBe('phone');
    const summaryRow = page.getByRole('table', { name: 'Reports list' }).getByRole('row').filter({
      has: page.getByRole('link', { name: 'Summary.txt', exact: true }),
    });
    await expect(summaryRow).toBeVisible();
    await expect(summaryRow).toHaveAttribute('draggable', 'false');

    await touchSwipe(page, summaryRow, { startX: 600, dx: -520 });
    await expect(summaryRow).toHaveCount(0);
    await expect(page.getByTestId('toast').filter({ hasText: 'Summary.txt' })).toContainText('Trash');
  });
});

test.describe('Drive touch tablet (1024x768) across Surface styles and themes', () => {
  test.use({ viewport: { width: 1024, height: 768 }, hasTouch: true });

  test('supports Drive touch swipes across inset, hybrid, flat in Light & Dark, disables during inline rename, and leaves mouse unaffected', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const rootItems = await listDriveItems(context, origin);
    const filesFolder = rootItems.find((item) => item.name === 'Files')!;
    const reportsFolder = (await listDriveItems(context, origin, filesFolder.id)).find((item) => item.name === 'Reports')!;
    await setPreferences(context, origin, { surface: 'inset', mode: 'light' });

    await page.goto(`/drive?folder=${encodeURIComponent(reportsFolder.id)}`);
    const reportsTable = page.getByRole('table', { name: 'Reports list' });
    const summaryRow = reportsTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'Summary.txt', exact: true }) });
    const budgetRow = reportsTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'Budget [draft].txt', exact: true }) });
    await expect(summaryRow).toBeVisible();
    // Desktop/tablet keeps HTML5 draggable active.
    await expect(summaryRow).toHaveAttribute('draggable', 'true');

    // Mouse drag on touch-capable tablet MUST NOT open any swipe tray.
    const box = await waitForBox(summaryRow);
    await page.mouse.move(box.x + box.width - 140, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 120, box.y + box.height / 2, { steps: 6 });
    await page.mouse.up();
    await expect(summaryRow).not.toHaveAttribute('data-swipe-open', /.*/);

    // Inline rename disables row swipe on the edited row.
    await summaryRow.getByRole('cell').nth(1).click();
    await page.keyboard.press('F2');
    const renameInput = page.getByRole('textbox', { name: 'Rename Summary.txt' });
    await expect(renameInput).toBeVisible();
    const editingRow = reportsTable.locator('tbody tr[data-drive-item]').filter({ has: renameInput });
    await expect(editingRow).toHaveAttribute('data-swipe-enabled', 'false');
    await page.keyboard.press('Escape');
    await expect(renameInput).toHaveCount(0);

    // Touch swipe works cleanly across all three tablet Surface styles in Light and Dark modes.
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
      await expect(summaryRow).toBeVisible();
      const rowBox = await waitForBox(summaryRow);
      const movingCell = summaryRow.locator('> td:not(.swipeable-row-tray-cell)').first();
      await touchSwipe(page, summaryRow, { startX: rowBox.x + rowBox.width - 60, dx: -110 });
      await expect(summaryRow).toHaveAttribute('data-swipe-open', 'left');
      await expect(summaryRow.getByRole('button', { name: 'Move Summary.txt to Trash' })).toBeVisible();
      await expectOpaqueBackground(movingCell);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      // Tap outside closes cleanly.
      const budgetBox = await waitForBox(budgetRow);
      await page.touchscreen.tap(budgetBox.x + 80, budgetBox.y + budgetBox.height / 2);
      await expect(summaryRow).not.toHaveAttribute('data-swipe-open', /.*/);

      // Selected row moving foreground also stays 100% opaque while swiping.
      await summaryRow.locator('> td:not(.swipeable-row-tray-cell)').nth(2).click();
      await expect(summaryRow).toHaveAttribute('data-selected', 'true');
      await touchSwipe(page, summaryRow, { startX: rowBox.x + rowBox.width - 60, dx: -110 });
      await expect(summaryRow).toHaveAttribute('data-swipe-open', 'left');
      await expectOpaqueBackground(movingCell);
      await page.touchscreen.tap(budgetBox.x + 80, budgetBox.y + budgetBox.height / 2);
      await expect(summaryRow).not.toHaveAttribute('data-swipe-open', /.*/);
    }
  });
});
