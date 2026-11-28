import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, post, test } from './instance';

test.use({ httpsProxy: true, ignoreHTTPSErrors: true });

test('Admin verifies to download the key and confirms backup separately', async ({ page, context, origin, dataDir }) => {
  const password = 'outpost smoke admin password';
  await post(context, origin, '/auth/setup', { email: 'admin@example.test', password });
  await page.goto('/admin');
  const notice = page.getByTestId('master-key-notice');
  const downloadButton = notice.getByRole('button', { name: 'Download Master Key' });
  await downloadButton.click();

  const prompt = page.getByRole('dialog', { name: 'Verify your identity' });
  await expect(prompt.getByText('Verify your identity to download the Master Key.')).toBeVisible();
  await prompt.getByLabel('Current password').fill(password);
  const downloading = page.waitForEvent('download');
  await prompt.getByRole('button', { name: 'Verify and continue' }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('master.key');
  const key = await readFile(join(dataDir, 'master.key'));
  expect((await readFile((await download.path())!)).equals(key), 'download matches the generated key file').toBe(true);
  await expect(notice).toBeVisible();

  await notice.getByRole('button', { name: 'I backed up the key' }).click();
  await page.getByRole('dialog', { name: 'Confirm Master Key backup' }).getByRole('button', { name: 'I backed up the key', exact: true }).click();
  await expect(notice).toHaveCount(0);
});
