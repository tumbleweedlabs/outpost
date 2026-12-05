import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, post, test } from './instance';

const account = { email: 'admin@example.test', password: 'outpost smoke admin password' };
test.use({ driveSeed: account });

test('reads and edits Styled Markdown widgets without rewriting the source', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'Styled.md');
  const corpus = await readFile(new URL('../../testdata/obsidian/02-crlf-windows-obsidian.md', import.meta.url), 'utf8');
  const source = corpus + '\r\n%%\r\n# A hidden heading\r\n\r\n- [ ] Hidden task\r\n%% Visible after the comment.\r\n';
  await writeFile(path, source);
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');
  await page.goto('/notes');
  await page.getByRole('link', { name: 'Styled', exact: true }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const table = editor.getByRole('table');
  await expect(table.getByRole('columnheader', { name: 'Key' })).toBeVisible();
  await expect(table.getByRole('cell', { name: 'crlf' })).toBeVisible();
  await expect(editor).toContainText('Line Endings');
  await expect(editor).not.toContainText('[!warning]');
  await expect(editor.locator('.cm-styled-highlight')).toHaveText('highlights');
  await expect(editor).not.toContainText('inline comment');
  await expect(editor).not.toContainText('A hidden heading');
  await expect(editor.getByRole('checkbox', { name: 'Hidden task' })).toHaveCount(0);
  await expect(editor).toContainText('Visible after the comment.');

  await table.getByRole('cell', { name: 'crlf' }).click();
  await expect(table).toHaveCount(0);
  await expect(editor).toContainText('| eol   | crlf  |');
  await editor.press('ControlOrMeta+Home');
  await expect(table).toBeVisible();

  await editor.getByRole('button', { name: 'Edit hidden comment' }).first().click();
  await expect(editor).toContainText('%%inline comment%%');
  await expect(editor).not.toContainText('==highlights==');
  await editor.press('ControlOrMeta+Home');
  await expect(editor).not.toContainText('inline comment');

  await editor.getByRole('checkbox', { name: /Sync with/ }).check();
  await expect.poll(() => readFile(path, 'utf8')).toBe(source.replace('* [ ] Sync', '* [x] Sync'));
  await editor.press('ControlOrMeta+e');
  await expect(page.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(table).toHaveCount(0);
  await editor.press('ControlOrMeta+z');
  await expect.poll(() => readFile(path, 'utf8')).toBe(source);
});

test('formats a selection and inserts a slash action in the same editor history', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'Formatting.md');
  await writeFile(path, 'Alpha beta\r\n\r\n');
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');
  await page.goto('/notes');
  await page.getByRole('link', { name: 'Formatting', exact: true }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  await editor.press('ControlOrMeta+Home');
  for (let count = 0; count < 5; count++) await editor.press('Shift+ArrowRight');
  const formats = page.getByRole('toolbar', { name: 'Text formatting' });
  await expect(formats).toBeVisible();
  await editor.press('Alt+F10');
  await expect(formats.getByRole('button', { name: 'Bold' })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(formats.getByRole('button', { name: 'Italic' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(editor).toBeFocused();
  await expect.poll(() => readFile(path, 'utf8')).toBe('*Alpha* beta\r\n\r\n');
  // Ctrl+I on italic text turns it off, and on again.
  await editor.press('ControlOrMeta+i');
  await expect.poll(() => readFile(path, 'utf8')).toBe('Alpha beta\r\n\r\n');
  await editor.press('ControlOrMeta+i');
  await expect.poll(() => readFile(path, 'utf8')).toBe('*Alpha* beta\r\n\r\n');

  await editor.press('ControlOrMeta+End');
  await page.keyboard.type('/tip');
  await expect(page.getByRole('option', { name: /Tip callout/i })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect.poll(() => readFile(path, 'utf8')).toBe('*Alpha* beta\r\n\r\n> [!tip] Tip\r\n> ');

  await editor.press('ControlOrMeta+e');
  await expect(formats).toHaveCount(0);
  await editor.press('ControlOrMeta+z');
  await expect(editor).toContainText('/tip');

  // A divider inserted immediately after prose must stay a divider.
  await editor.press('ControlOrMeta+e');
  await editor.press('ControlOrMeta+Home');
  await editor.press('End');
  await editor.press('Enter');
  await page.keyboard.type('/divider');
  await expect(page.getByRole('option', { name: 'Divider' })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect.poll(() => readFile(path, 'utf8')).toBe('*Alpha* beta\r\n\r\n---\r\n\r\n/tip');
});

for (const mode of ['Styled', 'Raw'] as const) {
  test(`the formatting bar writes plain Markdown in ${mode} mode, and Ctrl+B toggles cleanly`, async ({ page, context, origin, dataDir }) => {
    const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', `Bar ${mode}.md`);
    await writeFile(path, 'Plan\n\nMilk\n');
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
    await post(context, origin, '/drive/rescan');
    await page.goto('/notes');
    await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: new RegExp(`^Bar ${mode}`) }).click();
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    await expect(editor).toContainText('Milk');
    await page.getByRole('button', { name: mode, exact: true }).click();
    const bar = page.getByRole('toolbar', { name: 'Formatting', exact: true });
    const saved = () => readFile(path, 'utf8');

    // Aa → Heading on the first line.
    await editor.press('ControlOrMeta+Home');
    await bar.getByRole('button', { name: 'Text style' }).click();
    await page.getByRole('menuitemradio', { name: 'Heading', exact: true }).click();
    await expect.poll(saved).toBe('## Plan\n\nMilk\n');
    await expect(editor).toBeFocused();

    // Checklist on the last line, shown as pressed at the caret.
    await editor.press('ControlOrMeta+End');
    await editor.press('ArrowUp');
    await bar.getByRole('button', { name: 'Checklist' }).click();
    await expect.poll(saved).toBe('## Plan\n\n- [ ] Milk\n');
    await expect(bar.getByRole('button', { name: 'Checklist' })).toHaveAttribute('aria-pressed', 'true');

    // Ctrl+B, type, Ctrl+B leaves **text** and nothing else.
    await editor.press('End');
    await page.keyboard.type(' ');
    await editor.press('ControlOrMeta+b');
    await page.keyboard.type('fresh');
    await expect(bar.getByRole('button', { name: 'Bold' })).toHaveAttribute('aria-pressed', 'true');
    await editor.press('ControlOrMeta+b');
    await expect(bar.getByRole('button', { name: 'Bold' })).toHaveAttribute('aria-pressed', 'false');
    await page.keyboard.type(' and');
    await expect.poll(saved).toBe('## Plan\n\n- [ ] Milk **fresh** and\n');

    // Italic and Link buttons on a selection.
    await page.keyboard.type(' cheap');
    for (let count = 0; count < 5; count++) await editor.press('Shift+ArrowLeft');
    await bar.getByRole('button', { name: 'Italic' }).click();
    await expect.poll(saved).toBe('## Plan\n\n- [ ] Milk **fresh** and *cheap*\n');
    await expect(bar.getByRole('button', { name: 'Italic' })).toHaveAttribute('aria-pressed', 'true');
    await editor.press('ControlOrMeta+End');
    await page.keyboard.type('Shop');
    for (let count = 0; count < 4; count++) await editor.press('Shift+ArrowLeft');
    await bar.getByRole('button', { name: 'Link' }).click();
    await page.keyboard.type('https://shop.example');
    await expect.poll(saved).toBe('## Plan\n\n- [ ] Milk **fresh** and *cheap*\n[Shop](https://shop.example)');

    // The Bold button on a selection, then Aa → Quote and Aa → Code block.
    await editor.press('End');
    await editor.press('Enter');
    await page.keyboard.type('Wise');
    for (let count = 0; count < 4; count++) await editor.press('Shift+ArrowLeft');
    await bar.getByRole('button', { name: 'Bold' }).click();
    await expect.poll(saved).toBe('## Plan\n\n- [ ] Milk **fresh** and *cheap*\n[Shop](https://shop.example)\n**Wise**');
    await expect(bar.getByRole('button', { name: 'Bold' })).toHaveAttribute('aria-pressed', 'true');
    await bar.getByRole('button', { name: 'Text style' }).click();
    await page.getByRole('menuitemradio', { name: 'Quote', exact: true }).click();
    await expect.poll(saved).toBe('## Plan\n\n- [ ] Milk **fresh** and *cheap*\n[Shop](https://shop.example)\n> **Wise**');
    await bar.getByRole('button', { name: 'Text style' }).click();
    await page.getByRole('menuitemradio', { name: 'Code block', exact: true }).click();
    await expect.poll(saved).toBe('## Plan\n\n- [ ] Milk **fresh** and *cheap*\n[Shop](https://shop.example)\n```\n> **Wise**\n```');
    await bar.getByRole('button', { name: 'Text style' }).click();
    await expect(page.getByRole('menuitemradio', { name: 'Code block', exact: true })).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');

    // The tooltip names the shortcut.
    await bar.getByRole('button', { name: 'Bold' }).hover();
    await expect(page.locator('.ui-tooltip').filter({ hasText: 'Bold' })).toContainText(/Ctrl|⌘/);
  });
}

test('Styled mode hides Markdown markers beside the caret and draws list bullets, on a phone', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'Markers.md');
  await writeFile(path, '- Ship the new **onboarding** flow\n1. Draft\n\nPlain\n');
  await page.setViewportSize({ width: 390, height: 844 });
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Markers/ }).click();
  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const bar = page.getByRole('toolbar', { name: 'Formatting', exact: true });
  const saved = () => readFile(path, 'utf8');
  await expect(editor).toContainText('onboarding');

  // A bullet glyph and the item's number stand in for `- ` and `1. `.
  await expect(editor.locator('.cm-styled-bullet')).toHaveText('•');
  await expect(editor.locator('.cm-styled-number')).toHaveText('1.');
  await expect(editor).not.toContainText('- Ship');
  await expect(editor).not.toContainText('**');

  // The caret right after the bold word keeps the markers hidden.
  const bold = editor.locator('.cm-styled-bold');
  const box = (await bold.boundingBox())!;
  await page.mouse.click(box.x + box.width - 1, box.y + box.height / 2);
  await expect(bar.getByRole('button', { name: 'Bold' })).toHaveAttribute('aria-pressed', 'true');
  await expect(editor).not.toContainText('**');

  // Ctrl+B on, type, Ctrl+B off: no markers show at any step, and the file gets **text**.
  await editor.press('ControlOrMeta+End');
  await editor.press('ArrowUp');
  await editor.press('End');
  await page.keyboard.type(' ');
  await editor.press('ControlOrMeta+b');
  await expect(bar.getByRole('button', { name: 'Bold' })).toHaveAttribute('aria-pressed', 'true');
  await expect(editor).not.toContainText('**');
  await page.keyboard.type('bold');
  await expect(editor).not.toContainText('**');
  await editor.press('ControlOrMeta+b');
  await page.keyboard.type(' after');
  await expect.poll(saved).toBe('- Ship the new **onboarding** flow\n1. Draft\n\nPlain **bold** after\n');
  await expect(editor).not.toContainText('**');
  await expect(editor.locator('.cm-styled-bold').last()).toHaveText('bold');

  // Backspace beside the hidden closing marks deletes the last visible letter.
  for (let count = 0; count < 7; count++) await editor.press('Backspace');
  await expect.poll(saved).toBe('- Ship the new **onboarding** flow\n1. Draft\n\nPlain **bol**\n');

  // Strikethrough is in the Aa menu.
  await editor.press('Home');
  for (let count = 0; count < 5; count++) await editor.press('Shift+ArrowRight');
  await bar.getByRole('button', { name: 'Text style' }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Strikethrough' }).click();
  await expect.poll(saved).toBe('- Ship the new **onboarding** flow\n1. Draft\n\n~~Plain~~ **bol**\n');
  await expect(editor).not.toContainText('~~');

  // On a phone, Raw is in the note's ⋯ menu, and shows every marker.
  await page.getByRole('button', { name: 'Actions for Markers' }).click();
  await page.getByRole('menuitemradio', { name: 'Raw Markdown' }).click();
  await expect(editor).toContainText('~~Plain~~ **bol**');
  await expect(editor).toContainText('- Ship the new **onboarding** flow');
});

test('keeps checklist items rendered as checkboxes when the cursor sits at the start of the line', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'Checklist.md');
  await writeFile(path, '- [ ] First item\n- [ ] Second item\n');
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Checklist/ }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const saved = () => readFile(path, 'utf8');
  await expect(editor.getByRole('checkbox', { name: 'First item' })).toBeVisible();
  await expect(editor.getByRole('checkbox', { name: 'Second item' })).toBeVisible();

  // Cursor at the very start of the first checklist line keeps the checkbox rendered.
  await editor.click();
  await editor.press('ControlOrMeta+Home');
  await expect(editor.getByRole('checkbox', { name: 'First item' })).toBeVisible();
  await expect(editor).not.toContainText('- [ ]');

  // Typing at the start inserts into the item's text without breaking the checkbox.
  await page.keyboard.type('Urgent: ');
  await expect.poll(saved).toBe('- [ ] Urgent: First item\n- [ ] Second item\n');
  await expect(editor.getByRole('checkbox', { name: 'Urgent: First item' })).toBeVisible();
  await expect(editor).not.toContainText('- [ ]');

  // Moving to the start of the second checklist line keeps its checkbox rendered too.
  await editor.press('ArrowDown');
  await editor.press('Home');
  await expect(editor.getByRole('checkbox', { name: 'Second item' })).toBeVisible();
  await expect(editor).not.toContainText('- [ ]');

  // Checking works while the cursor is at the start of the line.
  await editor.getByRole('checkbox', { name: 'Second item' }).check();
  await expect.poll(saved).toBe('- [ ] Urgent: First item\n- [x] Second item\n');
  await expect(editor.getByRole('checkbox', { name: 'Second item' })).toBeChecked();
  await expect(editor).not.toContainText('- [x]');

  // Backspace at the start of the item text turns the checklist line back into plain text.
  await editor.press('Home');
  await editor.press('Backspace');
  await expect.poll(saved).toBe('- [ ] Urgent: First item\nSecond item\n');
  await expect(editor.getByRole('checkbox', { name: 'Second item' })).toHaveCount(0);
});
