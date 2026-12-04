import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, post, test } from './instance';

const account = { email: 'admin@example.test', password: 'outpost smoke admin password' };
test.use({ driveSeed: account, timezoneId: 'Pacific/Auckland' });

test('configures Markdown templates, creates and inserts them, and opens Today from both entry points', async ({ page, context, origin, dataDir }) => {
  const notes = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
  await mkdir(join(notes, 'Daily'));
  await mkdir(join(notes, 'Templates'));
  const source = '# {{title}}\r\n\r\nOn {{date}} at {{time}}.\r\n';
  const starter = join(notes, 'Templates', 'Starter.md');
  await writeFile(starter, source);
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');
  await page.goto('/settings/notes');
  const notesLink = page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'Notes', exact: true });

  for (const [label, folder] of [['Templates folder', 'Templates'], ['Daily Note folder', 'Daily']]) {
    await page.getByRole('button', { name: `Choose ${label}`, exact: true }).click();
    const picker = page.getByRole('dialog', { name: `Choose ${label}` });
    await picker.getByRole('button', { name: 'Notes', exact: true }).click();
    await picker.getByRole('button', { name: folder, exact: true }).click();
    await picker.getByRole('button', { name: 'Use this folder', exact: true }).click();
    await expect(picker).toHaveCount(0);
  }
  await page.getByLabel('Daily Note starter').selectOption({ label: 'Starter.md' });
  await expect(page.getByLabel('Daily Note starter')).toHaveValue(/^itm_/);
  await notesLink.click();
  // Notes opens on the most recent note's folder; this note goes in the top folder.
  await page.getByRole('navigation', { name: 'Note Folders' }).getByRole('button', { name: 'Notes', exact: true }).click();

  await page.getByRole('button', { name: 'New from Template' }).click();
  const create = page.getByRole('dialog', { name: 'New from Template' });
  await create.getByLabel('Note title').fill('Project log');
  await create.getByRole('combobox', { name: 'Template', exact: true }).selectOption({ label: 'Starter.md' });
  await create.getByRole('button', { name: 'Create note' }).click();
  const editor = page.getByRole('textbox', { name: 'Note editor' });
  await expect(editor).toContainText('Project log');
  const createdPath = join(notes, 'Project log.md');
  const original = await readFile(createdPath, 'utf8');
  expect(original).toMatch(/^# Project log\r\n\r\nOn \d{4}-\d{2}-\d{2} at \d{2}:\d{2}\.\r\n$/);

  await editor.press('ControlOrMeta+End');
  await page.keyboard.type('/template');
  await expect(page.getByRole('option', { name: 'Template', exact: true })).toBeVisible();
  await page.keyboard.press('Enter');
  const insert = page.getByRole('dialog', { name: 'Insert Template' });
  await insert.getByRole('combobox', { name: 'Template', exact: true }).selectOption({ label: 'Starter.md' });
  await insert.getByRole('button', { name: 'Insert template' }).click();
  await expect(insert).toHaveCount(0);
  await expect.poll(() => readFile(createdPath, 'utf8')).toMatch(/^# Project log\r\n\r\nOn .*\r\n# Project log\r\n\r\nOn .*\r\n$/);
  await editor.press('ControlOrMeta+z');
  await expect(editor).toContainText('/template');

  const todayRequest = page.waitForRequest((request) => request.url().endsWith('/api/v1/notes/today'));
  await page.getByRole('button', { name: 'Today', exact: true }).click();
  expect((await todayRequest).postDataJSON()).toEqual({ time_zone: 'Pacific/Auckland' });
  // The daily note opens with `# <date>`, so that heading is its one title.
  const title = page.getByTestId('note-title-input');
  await expect(title).toHaveValue(/^\d{4}-\d{2}-\d{2}$/);
  await expect(title).toBeHidden();
  const date = await title.inputValue();
  const dailyURL = page.url();
  expect(await readFile(join(notes, 'Daily', date + '.md'), 'utf8')).toContain('# ' + date + '\r\n');
  await page.getByRole('link', { name: 'Drive', exact: true }).click();
  await expect(page).toHaveURL('/drive');
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('option', { name: 'Today', exact: true }).click();
  await expect(page).toHaveURL(dailyURL);
  await expect(title).toHaveValue(date);
  expect(await readFile(starter, 'utf8')).toBe(source);

  await page.getByRole('link', { name: 'Drive', exact: true }).click();
  await expect(page).toHaveURL('/drive');
  await rm(join(notes, 'Daily'), { recursive: true });
  await post(context, origin, '/drive/rescan');
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('option', { name: 'Today', exact: true }).click();
  const error = page.getByRole('alert').filter({ hasText: 'Daily Note folder is unavailable' });
  await expect(error).toBeVisible();
  await notesLink.click();
  await expect(error).toHaveCount(0);
});
