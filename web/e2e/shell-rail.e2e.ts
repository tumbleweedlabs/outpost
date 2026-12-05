import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { admin, connectLocalBridgeMailAccount, expect, post, test } from './instance';

// The navigation rail: icons only on every page unless pinned open.

test('Mail gets the width: the rail shows icons with tooltips and a badge, and pinning it open is remembered', async ({ page, context, origin, fakeMail }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: ['alice@example.test'],
    subject: 'Friday cabin plan',
    body: 'We meet at 4:00 PM by the east trailhead.',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await page.goto('/mail');
  const rail = page.getByTestId('navigation-rail');
  const reading = page.getByTestId('mail-reading-pane');
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Friday cabin plan/ }).click();
  await expect(reading.getByRole('heading', { name: 'Friday cabin plan', exact: true })).toBeVisible();

  await expect(rail).toHaveAttribute('data-expanded', 'false');
  expect((await reading.boundingBox())!.width).toBeGreaterThanOrEqual(800);
  await expect(rail.locator('.mail-rail-slot')).toBeVisible();

  // The unread count is a readable pill that sits clear of the envelope.
  const count = rail.getByTestId('mail-rail-count');
  const countBox = (await count.boundingBox())!;
  const iconBox = (await page.getByTestId('nav-mail').locator('svg').first().boundingBox())!;
  expect(countBox.height).toBeGreaterThanOrEqual(15);
  expect(countBox.x).toBeGreaterThanOrEqual(iconBox.x + iconBox.width);
  expect(countBox.x + countBox.width).toBeLessThanOrEqual((await rail.boundingBox())!.width);

  // Pinning the rail open is a pin, not the app sidebar's panel icon beside it.
  await expect(page.getByTestId('rail-toggle').locator('svg')).toHaveClass(/lucide-pin\b/);
  await expect(page.getByRole('button', { name: /^(Hide|Show) sidebar$/ }).locator('svg')).not.toHaveClass(/lucide-pin\b/);

  // Every destination is one click away, named by its tooltip.
  await page.getByTestId('nav-drive').hover();
  const tooltip = page.locator('.ui-tooltip');
  await expect(tooltip).toContainText('Drive');
  await expect(tooltip.locator('kbd')).not.toHaveCount(0);
  await page.getByTestId('nav-drive').click();
  await expect(page).toHaveURL(/\/drive/);
  await expect(rail).toHaveAttribute('data-expanded', 'false');

  // Calendar and Contacts are icons only too: the rail is the same on every page.
  await page.getByTestId('nav-calendar').click();
  await expect(page).toHaveURL(/\/calendar/);
  await expect(rail).toHaveAttribute('data-expanded', 'false');
  await expect(rail.getByText('Contacts', { exact: true })).toBeHidden();

  // Pinning in Mail sticks across a reload.
  await page.getByTestId('nav-mail').click();
  await expect(rail).toHaveAttribute('data-expanded', 'false');
  await page.getByRole('button', { name: 'Pin navigation rail open' }).click();
  await expect(rail).toHaveAttribute('data-expanded', 'true');
  await expect(rail.getByText('Notes', { exact: true })).toBeVisible();
  await page.reload();
  await expect(rail).toHaveAttribute('data-expanded', 'true');
  await page.getByTestId('nav-notes').click();
  await expect(rail).toHaveAttribute('data-expanded', 'true');
  await page.keyboard.press('\\');
  await expect(rail).toHaveAttribute('data-expanded', 'false');
  await page.getByTestId('nav-calendar').click();
  await expect(page).toHaveURL(/\/calendar/);
  await expect(rail).toHaveAttribute('data-expanded', 'false');
});

test.describe('Notes', () => {
  test.use({ driveSeed: admin });

  test('the Notes editor gets at least 700px at desktop size', async ({ page, context, origin, dataDir }) => {
    const folder = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'Projects');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'Plan.md'), '# Plan\n\nA short note.\n');
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');
    await page.goto('/notes');
    const tree = page.getByRole('navigation', { name: 'Note Folders' });
    await tree.getByRole('button', { name: 'Projects', exact: true }).click();
    await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Plan/ }).click();
    const editor = page.getByTestId('markdown-editor');
    await expect(editor).toContainText('A short note.');
    await expect(page.getByTestId('navigation-rail')).toHaveAttribute('data-expanded', 'false');
    const surface = page.locator('.notes-editor-surface');
    expect((await surface.boundingBox())!.width).toBeGreaterThanOrEqual(700);
  });
});

test('on phone, with nothing running, the page runs down to the tab bar', async ({ page, context, origin, fakeMail }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: ['alice@example.test'],
    subject: 'Friday cabin plan',
    body: 'We meet at 4:00 PM by the east trailhead.',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  const tabBar = page.getByRole('navigation', { name: 'Workspace navigation' });
  const surface = page.locator('#workspace-main .work-surface').last();
  for (const [path, ready] of [
    ['/mail', page.getByTestId('mail-list-pane')],
    ['/calendar', page.getByRole('button', { name: 'Today', exact: true })],
  ] as const) {
    await page.goto(path);
    await expect(ready).toBeVisible();
    await expect(page.getByRole('complementary', { name: 'Activity and uploads' })).toHaveCount(0);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const bar = (await tabBar.boundingBox())!;
    const main = (await page.locator('#workspace-main').boundingBox())!;
    expect(Math.abs(main.y + main.height - bar.y), path).toBeLessThanOrEqual(1);
    // Only the surface's own 12px margin is left between it and the tab bar.
    const box = (await surface.boundingBox())!;
    expect(bar.y - (box.y + box.height), path).toBeLessThanOrEqual(13);
  }
});
