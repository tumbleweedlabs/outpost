import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, post, test } from './instance';

const account = { email: 'admin@example.test', password: 'outpost smoke admin password' };
test.use({ driveSeed: account, timezoneId: 'Pacific/Auckland' });

test('configures Markdown templates, creates and inserts them, and omits Daily Notes controls', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  const notes = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
  await mkdir(join(notes, 'Templates'));
  const source = '# {{title}}\r\n\r\nOn {{date}} at {{time}}.\r\n';
  const starter = join(notes, 'Templates', 'Starter.md');
  await writeFile(starter, source);
  const existingDatedNote = join(notes, '2026-11-01.md');
  await writeFile(existingDatedNote, '# Existing daily note\r\n');
  await post(context, origin, '/auth/login', {
    identifier: account.email,
    password: account.password,
  });
  await post(context, origin, '/drive/rescan');
  await page.goto('/settings/notes');
  const notesLink = page
    .getByRole('navigation', { name: 'Workspace navigation' })
    .getByRole('link', { name: 'Notes', exact: true });

  await expect(page.getByRole('heading', { name: 'Templates', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Choose Daily Note folder' })).toHaveCount(0);
  await expect(page.getByLabel('Daily Note starter')).toHaveCount(0);

  await page.getByRole('button', { name: 'Choose Templates folder', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Choose Templates folder' });
  await picker.getByRole('button', { name: 'Notes', exact: true }).click();
  await picker.getByRole('button', { name: 'Templates', exact: true }).click();
  await picker.getByRole('button', { name: 'Use this folder', exact: true }).click();
  await expect(picker).toHaveCount(0);

  await expect(page.getByLabel('Daily Note starter')).toHaveCount(0);
  await notesLink.click();
  const drawer = page.getByRole('navigation', { name: 'Note Folders' });
  await expect(drawer.getByRole('button', { name: 'All notes', exact: true })).toBeVisible();
  await expect(drawer.getByRole('button', { name: 'Today', exact: true })).toHaveCount(0);

  // Command Palette no longer offers a Notes Today command.
  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.getByRole('option', { name: 'Keyboard shortcuts', exact: true })).toBeVisible();
  await expect(page.getByRole('option', { name: 'Today', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Notes opens on the most recent note's folder; this note goes in the top folder.
  await drawer.getByRole('button', { name: 'Notes', exact: true }).click();

  await page.getByRole('button', { name: 'New from Template' }).click();
  const create = page.getByRole('dialog', { name: 'New from Template' });
  await create.getByLabel('Note title').fill('Project log');
  await create
    .getByRole('combobox', { name: 'Template', exact: true })
    .selectOption({ label: 'Starter.md' });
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
  await insert
    .getByRole('combobox', { name: 'Template', exact: true })
    .selectOption({ label: 'Starter.md' });
  await insert.getByRole('button', { name: 'Insert template' }).click();
  await expect(insert).toHaveCount(0);
  await expect
    .poll(() => readFile(createdPath, 'utf8'))
    .toMatch(/^# Project log\r\n\r\nOn .*\r\n# Project log\r\n\r\nOn .*\r\n$/);
  await editor.press('ControlOrMeta+z');
  await expect(editor).toContainText('/template');

  expect(await readFile(starter, 'utf8')).toBe(source);
  expect(await readFile(existingDatedNote, 'utf8')).toBe('# Existing daily note\r\n');
});
