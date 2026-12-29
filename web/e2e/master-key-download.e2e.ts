import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, openUserMenu, post, test } from './instance';

test.describe('over HTTPS', () => {
  test.use({ httpsProxy: true, ignoreHTTPSErrors: true });

  test('Admin verifies to download the key and confirms backup separately', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const password = 'outpost smoke admin password';
    await post(context, origin, '/auth/setup', { email: 'admin@example.test', password });
    await page.goto('/admin');
    const notice = page.getByTestId('master-key-notice');
    await notice.getByRole('button', { name: 'Show steps', exact: true }).click();
    const details = page.getByTestId('master-key-dialog');
    // Download, with the server path still there to copy.
    await expect(details.getByTestId('master-key-path')).toHaveText(join(dataDir, 'master.key'));
    const downloadButton = details.getByRole('button', { name: 'Download Master Key' });
    await downloadButton.click();

    const prompt = page.getByRole('dialog', { name: 'Verify your identity' });
    await expect(
      prompt.getByText('Verify your identity to download the Master Key.'),
    ).toBeVisible();
    await prompt.getByLabel('Current password').fill(password);
    const downloading = page.waitForEvent('download');
    await prompt.getByRole('button', { name: 'Verify and continue' }).click();
    const download = await downloading;
    expect(download.suggestedFilename()).toBe('master.key');
    const key = await readFile(join(dataDir, 'master.key'));
    expect(
      (await readFile((await download.path())!)).equals(key),
      'download matches the generated key file',
    ).toBe(true);
    await expect(details).toBeVisible();
    await expect(notice).toBeVisible();

    await details.getByRole('button', { name: 'I backed up the key', exact: true }).click();
    await expect(details).toHaveCount(0);
    await expect(notice).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(notice).toHaveCount(0);
  });
});

test('the Master Key reminder is one short line on phone, with the details one tap away', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  const password = 'outpost smoke admin password';
  await page.setViewportSize({ width: 390, height: 844 });
  await post(context, origin, '/auth/setup', { email: 'admin@example.test', password });
  await page.goto('/notes');
  const notice = page.getByTestId('master-key-notice');
  await expect(notice).toContainText('Back up your Master Key');
  expect((await notice.boundingBox())!.height).toBeLessThanOrEqual(48);
  await expect(notice).not.toContainText(dataDir);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  const open = notice.getByRole('button', { name: 'Show steps', exact: true });
  await open.click();
  const details = page.getByTestId('master-key-dialog');
  await expect(details.getByTestId('master-key-path')).toHaveText(join(dataDir, 'master.key'));
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await details.getByRole('button', { name: 'Copy key file path' }).click();
  await expect(details.getByRole('status')).toHaveText('Copied.');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    join(dataDir, 'master.key'),
  );
  await page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);
  await expect(open).toBeFocused();

  // Hidden for this sign-in, even across a reload; back after signing in again.
  const hide = notice.getByRole('button', { name: 'Hide until next sign-in' });
  await hide.focus();
  await expect(page.locator('.ui-tooltip')).toHaveText('Hide until next sign-in');
  await hide.click();
  await expect(notice).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId('navigation-rail')).toBeVisible();
  await expect(notice).toHaveCount(0);
  await (await openUserMenu(page)).getByRole('menuitem', { name: 'Sign out' }).click();
  await page.getByLabel('Email or username').fill('admin@example.test');
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(notice).toContainText('Back up your Master Key');
});
