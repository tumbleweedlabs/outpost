import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { admin, connectLocalBridgeMailAccount, expect, post, test } from './instance';

// The navigation rail: icons only in Mail, Notes and Drive unless pinned open.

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

  // Every destination is one click away, named by its tooltip.
  await page.getByTestId('nav-drive').hover();
  const tooltip = page.locator('.ui-tooltip');
  await expect(tooltip).toContainText('Drive');
  await expect(tooltip.locator('kbd')).not.toHaveCount(0);
  await page.getByTestId('nav-drive').click();
  await expect(page).toHaveURL(/\/drive/);
  await expect(rail).toHaveAttribute('data-expanded', 'false');

  // Other apps keep labels by default; their choice is separate.
  await page.getByTestId('nav-calendar').click();
  await expect(rail).toHaveAttribute('data-expanded', 'true');
  await expect(rail.getByText('Contacts', { exact: true })).toBeVisible();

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
  await expect(rail).toHaveAttribute('data-expanded', 'true');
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
    await tree.getByRole('link', { name: 'Plan', exact: true }).click();
    const editor = page.getByTestId('markdown-editor');
    await expect(editor).toContainText('A short note.');
    await expect(page.getByTestId('navigation-rail')).toHaveAttribute('data-expanded', 'false');
    const surface = page.locator('.notes-editor-surface');
    expect((await surface.boundingBox())!.width).toBeGreaterThanOrEqual(700);
  });
});
