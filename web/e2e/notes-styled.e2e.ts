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

async function dispatchPlainPaste(editor: import('@playwright/test').Locator, text: string) {
  await editor.evaluate((el, pasted) => {
    const data = new DataTransfer();
    data.setData('text/plain', pasted);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
}

test('pastes bullets without duplicating markers in Styled mode while keeping Raw mode literal', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'ListPaste.md');
  await writeFile(path, '- \r\n- [ ] \r\n');
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^ListPaste/ }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const saved = () => readFile(path, 'utf8');
  await expect(editor.locator('.cm-styled-bullet')).toHaveCount(1);
  await expect(editor.getByRole('checkbox')).toHaveCount(1);

  // Paste a multi-line Markdown list onto the empty `- ` line: single bullet + relative nesting + CRLF preserved.
  await editor.click();
  await editor.press('ControlOrMeta+Home');
  await dispatchPlainPaste(editor, '- First pasted\n  - Nested child\n- Second pasted');
  await expect.poll(saved).toBe('- First pasted\r\n  - Nested child\r\n- Second pasted\r\n- [ ] \r\n');

  // Paste an external Unicode bullet onto the empty `- [ ] ` task line.
  await editor.press('ControlOrMeta+End');
  await editor.press('ArrowUp');
  await editor.press('End');
  await dispatchPlainPaste(editor, '• External checklist item');
  await expect.poll(saved).toBe('- First pasted\r\n  - Nested child\r\n- Second pasted\r\n- [ ] External checklist item\r\n');
  await expect(editor.getByRole('checkbox', { name: 'External checklist item' })).toBeVisible();

  // Switch to Raw mode and paste a bullet onto `- `: Raw mode stays literal per ADR-0012.
  await editor.press('ControlOrMeta+e');
  await expect(page.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await editor.press('ControlOrMeta+End');
  await page.keyboard.type('- ');
  await dispatchPlainPaste(editor, '- Literal raw');
  await expect.poll(saved).toBe('- First pasted\r\n  - Nested child\r\n- Second pasted\r\n- [ ] External checklist item\r\n- - Literal raw');
});

test('wraps bullet, nested, multi-digit ordered, and task lines with hanging indents without mutating source', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'HangingIndent.md');
  const source = [
    '- Top bullet item with enough prose to wrap cleanly onto a second visual line inside the phone viewport',
    '  - Nested bullet item with enough prose to wrap cleanly onto a second visual line inside the phone viewport',
    '1. Single digit ordered item with enough prose to wrap cleanly onto a second visual line inside the phone viewport',
    '100. Multi digit ordered item with enough prose to wrap cleanly onto a second visual line inside the phone viewport',
    '- [ ] Task item with enough prose to wrap cleanly onto a second visual line inside the phone viewport',
    '',
  ].join('\n');
  await writeFile(path, source);
  await page.setViewportSize({ width: 390, height: 844 });
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^HangingIndent/ }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  await expect(editor.locator('.cm-line.cm-styled-list-line')).toHaveCount(5);

  const metrics = await editor.locator('.cm-line.cm-styled-list-line').evaluateAll((lines) =>
    lines.map((line) => {
      const marker = line.querySelector<HTMLElement>('.cm-styled-list-mark, .cm-styled-task');
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      let textNode: Text | null = null;
      while (walker.nextNode()) {
        const current = walker.currentNode as Text;
        if (!current.parentElement?.closest('.cm-styled-list-mark') && current.data.trim().length > 0) {
          textNode = current;
          break;
        }
      }
      if (!marker || !textNode) return null;
      const range = document.createRange();
      range.selectNodeContents(textNode);
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
      const distinctLines: DOMRect[] = [];
      for (const rect of rects) {
        if (!distinctLines.some((existing) => Math.abs(existing.top - rect.top) < 4)) {
          distinctLines.push(rect);
        }
      }
      return {
        markerLeft: marker.getBoundingClientRect().left,
        lineCount: distinctLines.length,
        firstLineLeft: distinctLines[0]?.left ?? 0,
        secondLineLeft: distinctLines[1]?.left ?? 0,
      };
    }),
  );

  expect(metrics).toHaveLength(5);
  for (const item of metrics) {
    expect(item).not.toBeNull();
    expect(item!.lineCount).toBeGreaterThanOrEqual(2);
    // Wrapped continuation line starts directly under the first character of line 1, past the marker.
    expect(Math.abs(item!.secondLineLeft - item!.firstLineLeft)).toBeLessThanOrEqual(1.5);
    expect(item!.secondLineLeft).toBeGreaterThan(item!.markerLeft + 8);
  }
  // Nested bullet is indented past top-level bullet; 100. reserves wider margin than 1.
  expect(metrics[1]!.markerLeft).toBeGreaterThan(metrics[0]!.markerLeft + 8);
  expect(metrics[3]!.firstLineLeft).toBeGreaterThan(metrics[2]!.firstLineLeft + 4);

  // Source bytes remain untouched on disk per ADR-0012.
  expect(await readFile(path, 'utf8')).toBe(source);
});

test('uses the theme accent color for CodeMirror and native input cursors in dark mode', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'DarkCursor.md');
  await writeFile(path, 'Theme cursor check\n');
  await page.emulateMedia({ colorScheme: 'dark' });
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^DarkCursor/ }).click();

  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.mode)).toBe('dark');

  const expectedAccent = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.style.color = 'var(--accent)';
    document.body.append(probe);
    const resolved = getComputedStyle(probe).color;
    probe.remove();
    return resolved;
  });
  expect(expectedAccent).not.toBe('rgb(0, 0, 0)');

  // Native input caret-color uses --accent.
  const searchInput = page.locator('input').first();
  await expect(searchInput).toBeVisible();
  expect(await searchInput.evaluate((el) => getComputedStyle(el).caretColor)).toBe(expectedAccent);

  // Styled CodeMirror cursor uses --accent (not CodeMirror's black default).
  const editor = page.getByRole('textbox', { name: 'Note editor' });
  await editor.click();
  const cursor = page.locator('.notes-editor-host .cm-cursor-primary');
  await expect(cursor).toBeVisible();
  expect(await cursor.evaluate((el) => getComputedStyle(el).borderLeftColor)).toBe(expectedAccent);

  // Raw CodeMirror cursor also uses --accent.
  await editor.press('ControlOrMeta+e');
  await expect(page.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(cursor).toBeVisible();
  expect(await cursor.evaluate((el) => getComputedStyle(el).borderLeftColor)).toBe(expectedAccent);
});

test('inserts UTF-8 emojis from the FormatBar picker and :shortcode: menu while skipping code blocks and frontmatter', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'EmojiTest.md');
  const initial = [
    '---',
    'title: Emoji Demo',
    '---',
    'Hello',
    '',
    '```',
    'code',
    '```',
    '',
    'Inline `code ` end',
    '',
  ].join('\n');
  await writeFile(path, initial);
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^EmojiTest/ }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const bar = page.getByRole('toolbar', { name: 'Formatting', exact: true });
  const saved = () => readFile(path, 'utf8');
  await expect(editor).toContainText('Hello');

  // 1. Open EmojiPickerPopover from FormatBar, verify auto-focused search, and Escape returns focus to editor.
  // Click the body line ("Hello") rather than Ctrl+Home, which jumps into hidden frontmatter.
  await editor.getByText('Hello').click();
  await editor.press('End');
  await bar.getByRole('button', { name: 'Insert emoji' }).click();
  const picker = page.getByTestId('emoji-picker');
  await expect(picker).toBeVisible();
  const search = picker.getByRole('searchbox', { name: 'Search emojis' });
  await expect(search).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
  await expect(editor).toBeFocused();

  // 2. Pick a skin tone, search, navigate with arrow keys, and insert plain UTF-8 emoji in Styled mode.
  await bar.getByRole('button', { name: 'Insert emoji' }).click();
  await expect(picker).toBeVisible();
  await picker.getByRole('radio', { name: 'Medium skin tone' }).click();
  await search.fill('thumbs');
  const thumbsCell = picker.getByRole('gridcell', { name: /thumbs up/i }).first();
  await expect(thumbsCell).toBeVisible();
  await search.press('ArrowDown');
  const gridCells = picker.getByRole('gridcell');
  await expect(gridCells.nth(0)).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(gridCells.nth(1)).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(gridCells.nth(0)).toBeFocused();
  await thumbsCell.click();
  await expect(picker).toHaveCount(0);
  await expect(editor).toBeFocused();
  await expect.poll(saved).toContain('Hello👍🏽\n');

  // Verify recents persistence in the picker.
  await bar.getByRole('button', { name: 'Insert emoji' }).click();
  await expect(picker).toBeVisible();
  await picker.getByRole('tab', { name: 'Recently used' }).click();
  await expect(picker.getByRole('gridcell', { name: /thumbs up/i }).first()).toHaveAttribute('data-emoji', '👍🏽');
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
  await expect(editor).toBeFocused();

  // 3. :shortcode: inline autocomplete: ArrowDown/ArrowUp, Escape dismisses only menu, Enter/Tab inserts UTF-8.
  await page.keyboard.type(' :smi');
  const menu = page.getByTestId('emoji-shortcode-menu');
  await expect(menu).toBeVisible();
  const options = menu.getByRole('option');
  await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowDown');
  await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowUp');
  await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(editor).toBeFocused();

  // Times (10:30), URLs (https://example.com), and emoticons (:-p) never trigger the menu.
  await page.keyboard.type(' 10:30');
  await expect(menu).toHaveCount(0);
  await page.keyboard.type(' https://example.com');
  await expect(menu).toHaveCount(0);
  await page.keyboard.type(' :-p');
  await expect(menu).toHaveCount(0);

  // Typing a new trigger replaces :rocket: (including optional trailing colon) with 🚀.
  await page.keyboard.type(' :rocket:');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('option').first()).toContainText(':rocket:');
  await page.keyboard.press('Enter');
  await expect(menu).toHaveCount(0);
  await expect.poll(saved).toContain('Hello👍🏽 :smi 10:30 https://example.com :-p 🚀\n');

  // 4. Switch to Raw mode: picker still inserts UTF-8, while frontmatter, fenced code, and inline code skip :shortcode:.
  await editor.press('ControlOrMeta+e');
  await expect(page.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');

  // Inside YAML frontmatter (line 2: "title: Emoji Demo").
  await editor.press('ControlOrMeta+Home');
  await editor.press('ArrowDown');
  await editor.press('End');
  await page.keyboard.type(' :rocket');
  await expect.poll(saved).toContain('title: Emoji Demo :rocket\n');
  await expect(menu).toHaveCount(0);

  // Inside fenced code block (line 7: "code").
  for (let i = 0; i < 5; i++) await editor.press('ArrowDown');
  await editor.press('End');
  await page.keyboard.type(' :rocket');
  await expect.poll(saved).toContain('code :rocket\n');
  await expect(menu).toHaveCount(0);

  // Inside inline code (line 10: "Inline `code ` end").
  for (let i = 0; i < 3; i++) await editor.press('ArrowDown');
  await editor.press('Home');
  for (let i = 0; i < 13; i++) await editor.press('ArrowRight');
  await page.keyboard.type(':rocket');
  await expect.poll(saved).toContain('Inline `code :rocket` end\n');
  await expect(menu).toHaveCount(0);

  // Picker button also inserts UTF-8 in Raw mode.
  await editor.press('ControlOrMeta+End');
  await bar.getByRole('button', { name: 'Insert emoji' }).click();
  await expect(picker).toBeVisible();
  await search.fill('fire');
  await expect(picker.getByRole('gridcell', { name: /fire/i }).first()).toBeVisible();
  await search.press('Enter');
  await expect(picker).toHaveCount(0);
  await expect.poll(saved).toMatch(/🔥$/);
});

test('Escape closes only the :shortcode: menu inside a Task dialog description without closing the dialog', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  const colsRes = await context.request.get(`${origin}/api/v1/tasks/columns`);
  await expect(colsRes).toBeOK();
  const cols = ((await colsRes.json()) as { items: Array<{ id: string; role?: string }> }).items;
  const inboxID = cols.find((c) => c.role === 'inbox')!.id;
  const task = (await post(context, origin, '/tasks', {
    title: 'Emoji Escape Check',
    column_id: inboxID,
  })) as { id: string; ref: string };

  await page.goto(`/tasks/${task.ref}`);
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();

  const description = dialog.getByTestId('task-dialog-description').getByRole('textbox', { name: 'Description' });
  await description.click();
  await page.keyboard.type(':rocket');
  const menu = page.getByTestId('emoji-shortcode-menu');
  await expect(menu).toBeVisible();

  // First Escape dismisses only the shortcode menu; the Task dialog remains open and description stays focused.
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(description).toBeFocused();

  // Subsequent trigger accepts with Tab and inserts plain UTF-8 emoji.
  await page.keyboard.type(' :fire');
  await expect(menu).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(menu).toHaveCount(0);
  await expect(description).toContainText(':rocket 🔥');
});
