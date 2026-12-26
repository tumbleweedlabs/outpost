import type { Locator, Page } from '@playwright/test';
import {
  admin,
  connectLocalBridgeMailAccount,
  expect,
  hoursAgo,
  post,
  searchIn,
  setPreferences,
  test,
  type FakeMailServer,
} from './instance';

test.describe.configure({ mode: 'parallel' });
test.use({ preSeedAdmin: true });

async function seedMessages(fakeMail: FakeMailServer, count: number, prefix = 'Swipe note') {
  for (let index = 0; index < count; index += 1) {
    const n = String(index + 1).padStart(2, '0');
    await fakeMail.deliverMessage({
      from: 'Rowan Park <rowan@grove.example>',
      to: [fakeMail.username],
      subject: `${prefix} ${n}`,
      body: `Message body ${n}.`,
      headers: { 'Message-ID': `<swipe-${n}-${Date.now()}@grove.example>` },
      date: hoursAgo(index + 1),
    });
  }
}

async function openMail(
  page: Page,
  context: Parameters<typeof post>[0],
  origin: string,
  fakeMail: FakeMailServer,
  count: number,
  extraPrefs: Record<string, unknown> = {},
) {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    mail_mark_read_delay: 'manual',
    mail_conversation_grouping: false,
    ...extraPrefs,
  });
  await seedMessages(fakeMail, count);
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await page.goto('/mail');
  return account;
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

test.describe('phone upright (390x844)', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('two-stage trays, Trash + 8s Undo, single-open-row, scroll close, and symmetric 24px edge bezel exclusion', async ({
    page,
    context,
    origin,
    fakeMail,
  }) => {
    await openMail(page, context, origin, fakeMail, 16);
    const listPane = page.getByTestId('mail-list-pane');
    const rowItem = (subject: string) => listPane.locator(`li.mail-row-item:has-text("${subject}")`);
    const swipeRow = (subject: string) => rowItem(subject).locator('.swipeable-row');
    await expect(rowItem('Swipe note 01')).toBeVisible();

    // Symmetric 24px edge bezel exclusion: touches starting within 24px of left or right edge never open a tray.
    await touchSwipe(page, rowItem('Swipe note 01'), { startX: 12, dx: 150 });
    await expect(swipeRow('Swipe note 01')).not.toHaveAttribute('data-swipe-open', /.*/);
    await touchSwipe(page, rowItem('Swipe note 01'), { startX: 378, dx: -150 });
    await expect(swipeRow('Swipe note 01')).not.toHaveAttribute('data-swipe-open', /.*/);

    // Partial left swipe snaps open 3 action buttons (Archive, Trash, Snooze).
    await touchSwipe(page, rowItem('Swipe note 01'), { startX: 310, dx: -120 });
    await expect(swipeRow('Swipe note 01')).toHaveAttribute('data-swipe-open', 'left');
    await expect(swipeRow('Swipe note 01').locator('.swipeable-row-action')).toHaveCount(3);
    await expect(swipeRow('Swipe note 01').getByRole('button', { name: 'Archive Swipe note 01' })).toBeVisible();
    await expect(swipeRow('Swipe note 01').getByRole('button', { name: 'Move Swipe note 01 to Trash' })).toBeVisible();
    await expect(swipeRow('Swipe note 01').getByRole('button', { name: 'Snooze Swipe note 01' })).toBeVisible();

    // Tapping the foreground of an open row closes its tray without opening the message.
    const row1Box = await waitForBox(rowItem('Swipe note 01'));
    await page.touchscreen.tap(row1Box.x + 40, row1Box.y + row1Box.height / 2);
    await expect(swipeRow('Swipe note 01')).not.toHaveAttribute('data-swipe-open', /.*/);
    await expect(page.getByTestId('mail-reading-pane')).toBeHidden();

    // Re-open Row 1, then open Row 2 -> single-open-row coordination closes Row 1.
    await touchSwipe(page, rowItem('Swipe note 01'), { startX: 310, dx: -120 });
    await expect(swipeRow('Swipe note 01')).toHaveAttribute('data-swipe-open', 'left');
    await touchSwipe(page, rowItem('Swipe note 02'), { startX: 310, dx: -120 });
    await expect(swipeRow('Swipe note 02')).toHaveAttribute('data-swipe-open', 'left');
    await expect(swipeRow('Swipe note 01')).not.toHaveAttribute('data-swipe-open', /.*/);

    // Scrolling closes the open row automatically.
    await page.evaluate(() => window.scrollTo(0, 120));
    await expect(swipeRow('Swipe note 02')).not.toHaveAttribute('data-swipe-open', /.*/);
    await page.evaluate(() => window.scrollTo(0, 0));

    // Partial left swipe -> tap Trash -> moves to Trash with canonical Undo toast -> Undo restores it.
    await touchSwipe(page, rowItem('Swipe note 01'), { startX: 310, dx: -120 });
    await expect(swipeRow('Swipe note 01')).toHaveAttribute('data-swipe-open', 'left');
    await swipeRow('Swipe note 01').getByRole('button', { name: 'Move Swipe note 01 to Trash' }).click();
    const trashToast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Swipe note 01' });
    await expect(trashToast).toBeVisible();
    await expect(trashToast).toContainText('Trash');
    await expect(rowItem('Swipe note 01')).toHaveCount(0);
    await trashToast.getByRole('button', { name: 'Undo' }).click();
    await expect(rowItem('Swipe note 01')).toBeVisible();

    // Right swipe: partial opens Mark read / Pin / Star.
    await expect(rowItem('Swipe note 01').locator('.mail-message-row')).toHaveAttribute('data-unread', 'true');
    await touchSwipe(page, rowItem('Swipe note 01'), { startX: 80, dx: 120 });
    await expect(swipeRow('Swipe note 01')).toHaveAttribute('data-swipe-open', 'right');
    await expect(swipeRow('Swipe note 01').getByRole('button', { name: 'Mark read Swipe note 01' })).toBeVisible();

    // Dragging the open foreground back closes the tray without triggering actions.
    await touchSwipe(page, rowItem('Swipe note 01'), { startX: 300, dx: -120 });
    await expect(swipeRow('Swipe note 01')).not.toHaveAttribute('data-swipe-open', /.*/);

    // Full right swipe from closed marks read in-place without removing the row.
    await touchSwipe(page, rowItem('Swipe note 01'), { startX: 60, dx: 290 });
    await expect(rowItem('Swipe note 01').locator('.mail-message-row')).toHaveAttribute('data-unread', 'false');
    await expect(swipeRow('Swipe note 01')).not.toHaveAttribute('data-swipe-open', /.*/);
  });

  test('folder-role adaptation (Archive, Trash confirm cancel), Mail Search swipes, and Drafts left-only Discard', async ({
    page,
    context,
    origin,
    fakeMail,
  }) => {
    const account = await openMail(page, context, origin, fakeMail, 3);
    const createDraftRes = await page.request.post(`${origin}/api/v1/mail/drafts`, {
      headers: { Origin: origin },
      data: { account_id: account.id, subject: 'Swipe draft 01', body_html: '<p>Unsent draft</p>' },
    });
    await expect(createDraftRes).toBeOK();

    const listPane = page.getByTestId('mail-list-pane');
    const rowItem = (subject: string) => listPane.locator(`li.mail-row-item:has-text("${subject}")`);
    const swipeRow = (subject: string) => rowItem(subject).locator('.swipeable-row');
    await expect(listPane.locator('.mail-message-row')).toHaveCount(3);

    // Full left swipe archives Swipe note 01.
    await touchSwipe(page, rowItem('Swipe note 01'), { startX: 330, dx: -290 });
    await expect(rowItem('Swipe note 01')).toHaveCount(0);

    // Partial left swipe + Trash moves Swipe note 02 to Trash.
    await touchSwipe(page, rowItem('Swipe note 02'), { startX: 310, dx: -120 });
    await swipeRow('Swipe note 02').getByRole('button', { name: 'Move Swipe note 02 to Trash' }).click();
    await expect(rowItem('Swipe note 02')).toHaveCount(0);

    // Archive folder adapts left swipe Archive -> Move to Inbox.
    await listPane.getByRole('button', { name: 'Mailboxes' }).click();
    const accountNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });
    await accountNav.getByRole('button', { name: /^Archive\b/ }).click();
    await expect(rowItem('Swipe note 01')).toBeVisible();
    await touchSwipe(page, rowItem('Swipe note 01'), { startX: 310, dx: -120 });
    await expect(swipeRow('Swipe note 01').getByRole('button', { name: 'Move Swipe note 01 to Inbox' })).toBeVisible();
    await swipeRow('Swipe note 01').getByRole('button', { name: 'Move Swipe note 01 to Inbox' }).click();
    await expect(rowItem('Swipe note 01')).toHaveCount(0);

    // Trash folder adapts left swipe to Delete permanently with confirmation; cancelling keeps row intact.
    await listPane.getByRole('button', { name: 'Mailboxes' }).click();
    await accountNav.getByRole('button', { name: /^Trash\b/ }).click();
    await expect(rowItem('Swipe note 02')).toBeVisible();
    await touchSwipe(page, rowItem('Swipe note 02'), { startX: 330, dx: -290 });
    const deleteConfirm = page.getByTestId('mail-delete-confirm');
    await expect(deleteConfirm).toBeVisible();
    await deleteConfirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(deleteConfirm).toBeHidden();
    await expect(rowItem('Swipe note 02')).toBeVisible();

    // Mail Search results support touch swipes too.
    await listPane.getByRole('button', { name: 'Mailboxes' }).click();
    await accountNav.getByRole('button', { name: /^Inbox\b/ }).click();
    await searchIn(page, 'mail', 'Swipe note 01');
    const searchRow = page.getByTestId('mail-search-results').locator('li.mail-row-item:has-text("Swipe note 01")');
    await expect(searchRow).toBeVisible();
    await touchSwipe(page, searchRow, { startX: 310, dx: -120 });
    await expect(searchRow.locator('.swipeable-row')).toHaveAttribute('data-swipe-open', 'left');
    // Tap the open search row foreground to close it without opening the message, then close search.
    const searchBox = await waitForBox(searchRow);
    await page.touchscreen.tap(searchBox.x + 40, searchBox.y + searchBox.height / 2);
    await expect(searchRow.locator('.swipeable-row')).not.toHaveAttribute('data-swipe-open', /.*/);
    await expect(page.getByTestId('mail-reading-pane')).toBeHidden();
    await page.getByTestId('header-search-close').click();

    // Drafts view supports left-swipe Discard only (no right swipe).
    await listPane.getByRole('button', { name: 'Mailboxes' }).click();
    await page.getByTestId('mail-sidebar').getByRole('button', { name: /^Drafts\b/ }).first().click();
    const draftsView = page.getByTestId('mail-drafts-view');
    const draftRow = draftsView.locator('li.drafts-row:has-text("Swipe draft 01")');
    await expect(draftRow).toBeVisible();

    // Right swipe does nothing in Drafts.
    await touchSwipe(page, draftRow, { startX: 80, dx: 140 });
    await expect(draftRow.locator('.swipeable-row')).not.toHaveAttribute('data-swipe-open', /.*/);

    // Partial left swipe reveals only Discard; full left swipe discards draft cleanly.
    await touchSwipe(page, draftRow, { startX: 310, dx: -100 });
    await expect(draftRow.locator('.swipeable-row')).toHaveAttribute('data-swipe-open', 'left');
    await expect(draftRow.locator('.swipeable-row-action')).toHaveCount(1);
    await expect(draftRow.getByRole('button', { name: 'Discard Swipe draft 01' })).toBeVisible();
    await draftRow.getByRole('button', { name: 'Discard Swipe draft 01' }).click();
    await expect(draftRow).toHaveCount(0);
  });

  test('User Settings → Mail → Swipe actions persists Swipe left/right and updates Mail swipes immediately', async ({
    page,
    context,
    origin,
    fakeMail,
  }) => {
    await openMail(page, context, origin, fakeMail, 2);
    await page.goto('/settings/mail');

    const swipeSection = page.getByTestId('mail-swipe-actions-setting');
    await expect(swipeSection).toBeVisible();
    await expect(swipeSection).toContainText('Applies on touch devices and the Outpost mobile app.');

    const leftSelect = page.getByTestId('mail-swipe-left-select');
    const rightSelect = page.getByTestId('mail-swipe-right-select');
    await expect(leftSelect).toHaveValue('archive');
    await expect(rightSelect).toHaveValue('toggle_read');

    const patchLeft = page.waitForResponse(
      (res) => res.url().includes('/api/v1/me/preferences') && res.request().method() === 'PATCH' && res.ok(),
    );
    await leftSelect.selectOption('trash');
    await patchLeft;

    const patchRight = page.waitForResponse(
      (res) => res.url().includes('/api/v1/me/preferences') && res.request().method() === 'PATCH' && res.ok(),
    );
    await rightSelect.selectOption('none');
    await patchRight;

    // Persists across full reload.
    await page.reload();
    await expect(page.getByTestId('mail-swipe-left-select')).toHaveValue('trash');
    await expect(page.getByTestId('mail-swipe-right-select')).toHaveValue('none');

    // Immediately reflected in Mail list: right swipe is Off, left swipe moves to Trash.
    await page.goto('/mail');
    const listPane = page.getByTestId('mail-list-pane');
    const row1 = listPane.locator('li.mail-row-item:has-text("Swipe note 01")');
    await expect(row1).toBeVisible();

    await touchSwipe(page, row1, { startX: 80, dx: 140 });
    await expect(row1.locator('.swipeable-row')).not.toHaveAttribute('data-swipe-open', /.*/);

    await touchSwipe(page, row1, { startX: 330, dx: -290 });
    await expect(row1).toHaveCount(0);
    await expect(page.getByTestId('toast').filter({ hasText: 'Moved "Swipe note 01" to Trash' })).toBeVisible();
  });
});

test.describe('compact narrow phone (<380px)', () => {
  test.use({ viewport: { width: 360, height: 844 }, hasTouch: true });

  test('caps revealed secondary actions to 1 (2 buttons total) when row width < 380px', async ({
    page,
    context,
    origin,
    fakeMail,
  }) => {
    await openMail(page, context, origin, fakeMail, 2);
    const listPane = page.getByTestId('mail-list-pane');
    const row1 = listPane.locator('li.mail-row-item:has-text("Swipe note 01")');
    await expect(row1).toBeVisible();

    await touchSwipe(page, row1, { startX: 280, dx: -110 });
    await expect(row1.locator('.swipeable-row')).toHaveAttribute('data-swipe-open', 'left');
    await expect(row1.locator('.swipeable-row-action')).toHaveCount(2);
    await expect(row1.getByRole('button', { name: 'Archive Swipe note 01' })).toBeVisible();
    await expect(row1.getByRole('button', { name: 'Move Swipe note 01 to Trash' })).toBeVisible();
  });
});

test.describe('phone sideways (844x390)', () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true });

  test('supports touch row swipes in landscape Phone look', async ({ page, context, origin, fakeMail }) => {
    await openMail(page, context, origin, fakeMail, 2);
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.surface)).toBe('phone');
    const listPane = page.getByTestId('mail-list-pane');
    const row1 = listPane.locator('li.mail-row-item:has-text("Swipe note 01")');
    await expect(row1).toBeVisible();

    await touchSwipe(page, row1, { startX: 700, dx: -600 });
    await expect(row1).toHaveCount(0);
    await expect(page.getByTestId('toast').filter({ hasText: 'Archived 1 message' })).toBeVisible();
  });
});

test.describe('touch tablet (1024x768) across Surface styles and themes', () => {
  test.use({ viewport: { width: 1024, height: 768 }, hasTouch: true });

  test('supports touch swipes across inset, hybrid, flat in Light & Dark while mouse stays unaffected', async ({
    page,
    context,
    origin,
    fakeMail,
  }) => {
    await openMail(page, context, origin, fakeMail, 3, { surface: 'inset', mode: 'light' });
    const listPane = page.getByTestId('mail-list-pane');
    const row1 = listPane.locator('li.mail-row-item:has-text("Swipe note 01")');
    await expect(row1).toBeVisible();

    // Mouse drag on the same touch-capable tablet viewport MUST NOT open any swipe tray.
    const box = await waitForBox(row1);
    await page.mouse.move(box.x + box.width - 40, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 40, box.y + box.height / 2, { steps: 6 });
    await page.mouse.up();
    await expect(row1.locator('.swipeable-row')).not.toHaveAttribute('data-swipe-open', /.*/);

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
      await expect(row1).toBeVisible();
      const rowBox = await waitForBox(row1);
      // Tablet 2-pane split list row is narrower than 380px -> caps at 2 buttons; wider -> 3 buttons.
      const expectedButtons = rowBox.width < 380 ? 2 : 3;
      await touchSwipe(page, row1, { startX: rowBox.x + rowBox.width - 40, dx: -110 });
      await expect(row1.locator('.swipeable-row')).toHaveAttribute('data-swipe-open', 'left');
      await expect(row1.locator('.swipeable-row-action')).toHaveCount(expectedButtons);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      // Tap outside closes cleanly.
      await page.locator('li.mail-row-item:has-text("Swipe note 02")').tap();
      await expect(row1.locator('.swipeable-row')).not.toHaveAttribute('data-swipe-open', /.*/);
    }
  });
});
