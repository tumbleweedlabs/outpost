import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, post, test } from './instance';

const account = { email: 'admin@example.test', password: 'outpost smoke admin password' };
test.use({ driveSeed: account });

test('completes, follows and creates wikilinks, then opens indexed backlinks', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  const notes = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
  const projects = join(notes, 'Projects');
  const other = join(notes, 'Other');
  await mkdir(projects);
  await mkdir(other);
  const sourcePath = join(notes, 'Plan.md');
  const source = 'Overview\n\nRead [[Projects/Leaf#Growth|Read more]] or [[Future Note]].\n';
  await writeFile(sourcePath, source);
  await writeFile(
    join(projects, 'Leaf.md'),
    '---\naliases: [Green]\n---\n\n# Growth\n\nA plant.\n',
  );
  await writeFile(join(other, 'Leaf.md'), '# Other leaf\n');
  await post(context, origin, '/auth/login', {
    identifier: account.email,
    password: account.password,
  });
  await post(context, origin, '/drive/rescan');
  await page.goto('/notes?in=all');
  await page.getByRole('link', { name: 'Plan', exact: true }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  await editor.getByRole('link', { name: 'Read more' }).press('Enter');
  await expect(page.getByTestId('note-title-input')).toHaveValue('Leaf');
  await expect(editor.locator('.cm-activeLine')).toContainText('Growth');
  await page.getByRole('button', { name: 'Note info' }).click();
  await page.getByText('Outline & links', { exact: true }).click();
  const backlinks = page.getByRole('region', { name: 'Linked Backlinks' });
  await expect(backlinks).toContainText('Read [[Projects/Leaf#Growth|Read more]]');
  await backlinks.getByRole('link', { name: 'Plan' }).click();
  await expect(editor.locator('.cm-activeLine')).toContainText('Read');

  await editor.press('ControlOrMeta+End');
  await editor.pressSequentially('[[Gre');
  await expect(page.getByRole('option', { name: /Green/ })).toBeVisible();
  await editor.press('Enter');
  await expect.poll(() => readFile(sourcePath, 'utf8')).toBe(source + '[[Projects/Leaf|Green]]');

  await editor.press('ControlOrMeta+e');
  await expect(page.getByTestId('markdown-editor')).toHaveAttribute('data-mode', 'raw');
  await editor.press('Enter');
  await editor.pressSequentially('[[Projects/Leaf#Gro');
  await expect(page.getByRole('option', { name: /Growth/ })).toBeVisible();
  await editor.press('Enter');
  await expect
    .poll(() => readFile(sourcePath, 'utf8'))
    .toBe(source + '[[Projects/Leaf|Green]]\n[[Projects/Leaf#Growth]]');
  await editor.press('ControlOrMeta+e');

  await editor.press('ControlOrMeta+Home');
  await editor.getByRole('link', { name: 'Read more' }).hover();
  const edit = editor.getByRole('button', { name: 'Edit wikilink source: Read more' });
  await edit.click();
  await expect(editor).toContainText('[[Projects/Leaf#Growth|Read more]]');
  await editor.press('ControlOrMeta+End');
  await editor.getByRole('button', { name: 'Create Note: Future Note' }).click();
  await expect(page.getByTestId('note-title-input')).toHaveValue('Future Note');
  expect(await readFile(join(notes, 'Future Note.md'), 'utf8')).toBe('');

  await page.getByRole('link', { name: 'Plan', exact: true }).click();
  await page.getByRole('button', { name: 'Note info' }).click();
  await page.getByText('Outline & links', { exact: true }).click();
  const outgoing = page.getByRole('region', { name: 'Outgoing links' });
  await expect(outgoing.getByRole('link', { name: 'Future Note' })).toBeVisible();
});

test('updates incoming links on rename and move and honors the Notes preference', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  const notes = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
  const sourcePath = join(notes, 'Plan.md');
  const body = '[[Target#Heading|Keep this label]] and [Read](Target.md#Heading).\r\n';
  await mkdir(join(notes, 'Archive'));
  await writeFile(sourcePath, body);
  await writeFile(join(notes, 'Target.md'), '# Heading\n');
  await post(context, origin, '/auth/login', {
    identifier: account.email,
    password: account.password,
  });
  await post(context, origin, '/drive/rescan');

  await page.goto('/notes');
  await page.getByRole('link', { name: 'Target', exact: true }).click();
  const title = page.getByTestId('note-title-input');
  await title.fill('Renamed');
  await title.press('Enter');
  await expect(page.getByTestId('note-save-status')).toContainText('Updated 2 links.');
  const renamed = body.replace('Target#', 'Renamed#').replace('Target.md', 'Renamed.md');
  await expect.poll(() => readFile(sourcePath, 'utf8')).toBe(renamed);

  await page.getByRole('button', { name: 'Move note' }).click();
  const move = page.getByRole('dialog', { name: 'Move note' });
  await move.getByRole('radiogroup').getByText('Archive', { exact: true }).click();
  await move.getByRole('button', { name: 'Move', exact: true }).click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Updated 1 link.' })).toBeVisible();
  await expect(page.getByTestId('note-path')).toContainText('Archive/Renamed.md');
  const updated = renamed.replace('Renamed.md', 'Archive/Renamed.md');
  await expect.poll(() => readFile(sourcePath, 'utf8')).toBe(updated);
  const noteURL = page.url();

  await page.goto('/settings/notes');
  const toggle = page.getByRole('switch', { name: 'Update links when a note moves' });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await page.reload();
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();

  await page.goto(noteURL);
  await expect(title).toHaveValue('Renamed');
  await title.fill('Opted Out');
  await title.press('Enter');
  await expect(page.getByTestId('note-path')).toContainText('Opted Out.md');
  expect(await readFile(sourcePath, 'utf8')).toBe(updated);
});
