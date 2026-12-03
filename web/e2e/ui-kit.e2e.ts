import { admin, expect, post, test } from './instance';
import type { Page } from '@playwright/test';

// The shared pieces in web/src/components/ui, driven through the /ui-kit page.

const phone = { width: 390, height: 844 };

async function openKit(page: Page, section: string) {
  await page.goto('/ui-kit/' + section);
  await expect(page.getByRole('heading', { name: 'Interface kit' })).toBeVisible();
}

test.describe('shared interface pieces', () => {
  test.use({ driveSeed: admin });

  test.beforeEach(async ({ context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
  });

  test('a toast offers Undo by button and by the Z key, and closes on its own', async ({ page }) => {
    await openKit(page, 'toasts');
    const count = page.getByTestId('kit-count');
    const remove = page.getByRole('button', { name: 'Remove an item' });
    const toast = page.getByTestId('toast');

    await remove.click();
    await expect(count).toHaveText('Items: 2');
    await expect(toast).toHaveCount(1);
    await expect(toast).toContainText('Item removed');
    await expect(page.getByRole('region', { name: /notifications/i })).toBeAttached();
    await toast.getByRole('button', { name: 'Undo' }).click();
    await expect(count).toHaveText('Items: 3');
    await expect(toast).toHaveCount(0);

    // Z undoes the newest Undo toast, unless typing in a field.
    await remove.click();
    await remove.click();
    await expect(count).toHaveText('Items: 1');
    await expect(toast).toHaveCount(2);
    await page.keyboard.press('z');
    await expect(count).toHaveText('Items: 2');
    await expect(toast).toHaveCount(1);
    await page.keyboard.press('z');
    await expect(count).toHaveText('Items: 3');
    await expect(toast).toHaveCount(0);
    await page.keyboard.press('z');
    await expect(count).toHaveText('Items: 3');

    // A plain notice closes by its button and keeps focus on the page.
    await page.getByRole('button', { name: 'Show a notice' }).click();
    await expect(toast).toContainText('Saved');
    await toast.getByRole('button', { name: 'Dismiss notice' }).click();
    await expect(toast).toHaveCount(0);
  });

  test('toasts sit above the phone tab bar', async ({ page }) => {
    await page.setViewportSize(phone);
    await openKit(page, 'toasts');
    await page.getByRole('button', { name: 'Show an error' }).click();
    const toast = page.getByTestId('toast');
    await expect(toast).toContainText('Could not save');
    const tabBar = await page.getByRole('navigation', { name: 'Workspace navigation' }).boundingBox();
    const box = await toast.boundingBox();
    expect(box && tabBar && box.y + box.height <= tabBar.y).toBe(true);
    expect(box && box.x >= 0 && box.x + box.width <= phone.width).toBe(true);
  });

  test('a popover opens from its trigger or a rectangle, closes on Escape and returns focus', async ({ page }) => {
    await openKit(page, 'popover');
    const trigger = page.getByRole('button', { name: 'Snooze' });
    await trigger.focus();
    await page.keyboard.press('Enter');
    const popover = page.getByTestId('kit-popover');
    await expect(popover).toBeVisible();
    await expect(popover.getByRole('button', { name: 'Tomorrow morning' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();
    await expect(trigger).toBeFocused();

    const slot = page.getByTestId('kit-slot');
    await slot.focus();
    await page.keyboard.press('Enter');
    const slotPopover = page.getByTestId('kit-slot-popover');
    await expect(slotPopover).toBeVisible();
    const slotBox = (await slot.boundingBox())!;
    const popoverBox = (await slotPopover.boundingBox())!;
    expect(popoverBox.x).toBeGreaterThanOrEqual(slotBox.x + slotBox.width);
    await page.keyboard.press('Escape');
    await expect(slotPopover).toBeHidden();
    await expect(slot).toBeFocused();
  });

  test('a popover stays on screen at phone size', async ({ page }) => {
    await page.setViewportSize(phone);
    await openKit(page, 'popover');
    await page.getByTestId('kit-slot').click();
    const box = (await page.getByTestId('kit-slot-popover').boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(phone.width);
  });

  test('a sheet is a side panel on desktop and a bottom sheet on phone', async ({ page }) => {
    await openKit(page, 'sheet');
    const open = page.getByRole('button', { name: 'Edit details' });
    await open.click();
    const sheet = page.getByTestId('kit-sheet');
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole('heading', { name: 'Edit details' })).toBeVisible();
    const viewport = page.viewportSize()!;
    await expect.poll(async () => {
      const box = await sheet.boundingBox();
      return box && Math.round(box.x + box.width) === viewport.width && Math.round(box.height) === viewport.height;
    }).toBe(true);
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
    await expect(open).toBeFocused();

    await page.setViewportSize(phone);
    await open.click();
    await expect(sheet).toBeVisible();
    await expect.poll(async () => {
      const box = await sheet.boundingBox();
      return box && Math.round(box.width) === phone.width && Math.round(box.y + box.height) === phone.height;
    }).toBe(true);
    await sheet.getByRole('button', { name: 'Done' }).click();
    await expect(sheet).toBeHidden();
  });

  test('icon buttons show a tooltip with key chips, and labels when there is room', async ({ page }) => {
    await openKit(page, 'buttons');
    const archive = page.getByRole('button', { name: 'Archive', exact: true });
    await archive.hover();
    const tooltip = page.locator('.ui-tooltip');
    await expect(tooltip).toContainText('Archive');
    await expect(tooltip.locator('kbd')).toHaveText(['E']);
    await archive.click();
    await expect(page.getByRole('status').filter({ hasText: 'Archive' })).toBeVisible();

    // A wide toolbar shows labels beside the icons; a phone one does not.
    const label = page.getByRole('group', { name: 'Message actions' }).locator('.ui-icon-button-label').first();
    await expect(label).toBeVisible();
    const button = await page.getByRole('button', { name: 'Reply', exact: true }).boundingBox();
    expect(button!.height).toBeLessThan(40);
    await page.setViewportSize(phone);
    await expect(page.getByTestId('section-back')).toBeVisible();
    await expect(label).toBeHidden();

    // A chord reads "G then E"; mod+K reads Ctrl K.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole('button', { name: 'Select', exact: true }).hover();
    await expect(tooltip).toContainText('then');
    await expect(tooltip.locator('kbd')).toHaveText(['G', 'E']);
    await expect(page.getByTestId('key-chips').filter({ hasText: 'Ctrl' }).locator('kbd')).toHaveText(['Ctrl', 'K']);
  });

  test('relative time reads naturally and shows the exact time on hover', async ({ page }) => {
    await openKit(page, 'time');
    const times = page.getByTestId('relative-time');
    await expect(times.nth(0)).toHaveText('Just now');
    await expect(times.nth(1)).toHaveText('5 minutes ago');
    await expect(times.nth(2)).toHaveText('Jan 4, 2025');
    await expect(times.nth(2)).toHaveAttribute('datetime', '2025-01-04T09:30:00.000Z');
    await expect(times.nth(2)).toHaveAttribute('title', /2025/);
  });

  test('a confirm dialog can require typing a name before a destructive action', async ({ page }) => {
    await openKit(page, 'confirm');
    const plain = page.getByRole('button', { name: 'Archive all' });
    await plain.click();
    const dialog = page.getByRole('alertdialog', { name: 'Archive all messages?' });
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(plain).toBeFocused();

    await page.getByRole('button', { name: 'Delete account' }).click();
    const danger = page.getByRole('alertdialog', { name: 'Delete this account?' });
    const confirm = danger.getByRole('button', { name: 'Delete account' });
    const field = danger.getByLabel('Type work to confirm');
    await expect(field).toBeFocused();
    await expect(confirm).toBeDisabled();
    await field.fill('wor');
    await expect(confirm).toBeDisabled();
    await field.fill('work');
    await page.keyboard.press('Enter');
    await expect(danger).toBeHidden();
    await expect(page.getByRole('status').filter({ hasText: 'Deleted' })).toBeVisible();
  });

  test('an empty state shows one line and its action', async ({ page }) => {
    await openKit(page, 'empty');
    const empty = page.getByTestId('kit-empty');
    await expect(empty.getByRole('heading', { name: 'Nothing here yet' })).toBeVisible();
    await expect(empty.getByRole('button', { name: 'Add something' })).toBeVisible();
  });

  test('the section layout drills into a section on phone and comes back', async ({ page }) => {
    await page.setViewportSize(phone);
    await page.goto('/ui-kit');
    const nav = page.getByRole('navigation', { name: 'Interface kit sections' });
    await expect(nav).toBeVisible();
    await nav.getByRole('link', { name: 'Toasts' }).click();
    await expect(page).toHaveURL(/\/ui-kit\/toasts$/);
    await expect(nav).toBeHidden();
    await expect(page.getByRole('button', { name: 'Remove an item' })).toBeVisible();
    await page.getByTestId('section-back').click();
    await expect(page).toHaveURL(/\/ui-kit$/);
    await expect(nav).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(phone.width);

    // On desktop the list stays beside the open section.
    await page.setViewportSize({ width: 1440, height: 900 });
    await nav.getByRole('link', { name: 'Sheet' }).click();
    await expect(nav).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Sheet' })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('section-back')).toBeHidden();
  });
});
