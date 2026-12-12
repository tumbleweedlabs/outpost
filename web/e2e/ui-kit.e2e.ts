import { admin, expect, post, test } from './instance';
import type { Page } from '@playwright/test';

test.use({ preSeedAdmin: true });

// The shared primitives in web/src/components/ui, verified in one fast tour through /ui-kit.

const phone = { width: 390, height: 844 };

async function openKit(page: Page, section: string) {
  await page.goto('/ui-kit/' + section);
  await expect(page.getByRole('heading', { name: 'Interface kit' })).toBeVisible();
}

test('shared UI primitives: toasts, popovers, responsive sheet, coarse touch targets, confirm dialog, and phone section layout', async ({ page, browser, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);

  // Toasts: Undo by button and Z key, and dismissible notice.
  await openKit(page, 'toasts');
  const count = page.getByTestId('kit-count');
  const remove = page.getByRole('button', { name: 'Remove an item' });
  const toast = page.getByTestId('toast');
  await remove.click();
  await expect(count).toHaveText('Items: 2');
  await toast.getByRole('button', { name: 'Undo' }).click();
  await expect(count).toHaveText('Items: 3');
  await expect(toast).toHaveCount(0);
  await remove.click();
  await expect(count).toHaveText('Items: 2');
  await expect(toast).toHaveCount(1);
  await page.keyboard.press('z');
  await expect(count).toHaveText('Items: 3');
  await expect(toast).toHaveCount(0);
  await page.getByRole('button', { name: 'Show a notice' }).click();
  await expect(toast).toHaveCount(1);
  await toast.getByRole('button', { name: 'Dismiss notice' }).click();
  await expect(toast).toHaveCount(0);

  // Popover: opens from keyboard, focuses first option, closes on Escape and returns focus.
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

  // Sheet: side panel on desktop, bottom sheet on phone.
  await openKit(page, 'sheet');
  const openSheet = page.getByRole('button', { name: 'Edit details' });
  await openSheet.click();
  const sheet = page.getByTestId('kit-sheet');
  await expect(sheet).toBeVisible();
  const viewport = page.viewportSize()!;
  await expect.poll(async () => {
    const box = await sheet.boundingBox();
    return box && Math.round(box.x + box.width) === viewport.width && Math.round(box.height) === viewport.height;
  }).toBe(true);
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  await expect(openSheet).toBeFocused();

  // Confirm dialog: typed-name confirmation gates destructive action.
  await openKit(page, 'confirm');
  await page.getByRole('button', { name: 'Delete account' }).click();
  const danger = page.getByRole('alertdialog', { name: 'Delete this account?' });
  const confirm = danger.getByRole('button', { name: 'Delete account' });
  const field = danger.getByLabel('Type work to confirm');
  await expect(confirm).toBeDisabled();
  await field.fill('work');
  await page.keyboard.press('Enter');
  await expect(danger).toBeHidden();

  // Compact desktop controls & coarse touch targets.
  await openKit(page, 'buttons');
  const bar = page.getByTestId('kit-pillar-bar');
  const barBefore = (await bar.boundingBox())!;
  await page.getByRole('button', { name: 'Toggle selection', exact: true }).click();
  await expect(page.getByTestId('kit-selection-bar')).toContainText('2 selected');
  expect(Math.round((await bar.boundingBox())!.height)).toBe(Math.round(barBefore.height));

  const touchContext = await browser.newContext({
    baseURL: origin,
    serviceWorkers: 'block',
    viewport: { width: 1280, height: 800 },
    hasTouch: true,
  });
  try {
    await post(touchContext, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const touchPage = await touchContext.newPage();
    await openKit(touchPage, 'buttons');
    const touchPrimary = (await touchPage.getByTestId('kit-compact-buttons').getByRole('button', { name: 'Primary', exact: true }).boundingBox())!;
    expect(touchPrimary.height).toBeGreaterThanOrEqual(44);
  } finally {
    await touchContext.close();
  }

  // Phone section layout drills in and returns cleanly.
  await page.setViewportSize(phone);
  await page.goto('/ui-kit');
  const nav = page.getByRole('navigation', { name: 'Interface kit sections' });
  await nav.getByRole('link', { name: 'Toasts' }).click();
  await expect(page).toHaveURL(/\/ui-kit\/toasts$/);
  await page.getByTestId('section-back').click();
  await expect(page).toHaveURL(/\/ui-kit$/);
});
