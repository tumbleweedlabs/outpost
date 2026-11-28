import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, post, test } from './instance';

const account = { email: 'admin@example.test', password: 'outpost smoke admin password' };
test.use({ driveSeed: account });

test('completes, follows and creates wikilinks, then opens indexed backlinks', async ({ page, context, origin, dataDir }) => {
  const notes = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
  const projects = join(notes, 'Projects');
  const other = join(notes, 'Other');
  await mkdir(projects);
  await mkdir(other);
  const sourcePath = join(notes, 'Plan.md');
  const source = 'Overview\n\nRead [[Projects/Leaf#Growth|Read more]] or [[Future Note]].\n';
  await writeFile(sourcePath, source);
  await writeFile(join(projects, 'Leaf.md'), '---\naliases: [Green]\n---\n\n# Growth\n\nA plant.\n');
  await writeFile(join(other, 'Leaf.md'), '# Other leaf\n');
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');
  await page.goto('/notes');
  await page.getByRole('link', { name: 'Plan', exact: true }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  await editor.getByRole('link', { name: 'Read more' }).press('Enter');
  await expect(page.getByTestId('note-title-input')).toHaveValue('Leaf');
  await expect(editor.locator('.cm-activeLine')).toContainText('Growth');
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
  await expect.poll(() => readFile(sourcePath, 'utf8')).toBe(source + '[[Projects/Leaf|Green]]\n[[Projects/Leaf#Growth]]');
  await editor.press('ControlOrMeta+e');

  await editor.press('ControlOrMeta+Home');
  const edit = editor.getByRole('button', { name: 'Edit wikilink source: Read more' });
  await edit.click();
  await expect(editor).toContainText('[[Projects/Leaf#Growth|Read more]]');
  await editor.press('ControlOrMeta+End');
  await editor.getByRole('button', { name: 'Create Note: Future Note' }).click();
  await expect(page.getByTestId('note-title-input')).toHaveValue('Future Note');
  expect(await readFile(join(notes, 'Future Note.md'), 'utf8')).toBe('');

  await page.getByRole('link', { name: 'Plan', exact: true }).click();
  await page.getByText('Outline & links', { exact: true }).click();
  const outgoing = page.getByRole('region', { name: 'Outgoing links' });
  await expect(outgoing.getByRole('link', { name: 'Future Note' })).toBeVisible();
});
