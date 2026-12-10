import { mkdir, readFile, writeFile } from 'node:fs/promises';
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

  const crlfCell = table.getByRole('cell', { name: 'crlf' });
  await crlfCell.click();
  await expect(table).toBeVisible();
  await expect(crlfCell.locator('.cm-table-cell-editor')).toBeFocused();
  await expect(editor).not.toContainText('| eol   | crlf  |');
  await page.keyboard.press('Escape');
  await expect(editor).toBeFocused();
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
    await bar.getByRole('button', { name: 'Link', exact: true }).click();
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

async function dispatchClipboard(editor: import('@playwright/test').Locator, type: 'copy' | 'cut'): Promise<string> {
  return editor.evaluate((el, eventType) => {
    const data = new DataTransfer();
    el.dispatchEvent(new ClipboardEvent(eventType, { clipboardData: data, bubbles: true, cancelable: true }));
    return data.getData('text/plain');
  }, type);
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

test('preserves heading and line-marker formatting on full-line copy/cut in Styled mode while keeping partial copies plain', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'StyledCopy.md');
  await writeFile(path, '### Project Roadmap\n\n> Quoted line\n- Bullet item\n- [ ] Task item\n\n');
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^StyledCopy/ }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const saved = () => readFile(path, 'utf8');
  await expect(editor.locator('.cm-styled-h3')).toHaveText('Project Roadmap');

  // Partial word selection inside heading copies plain text without `### `.
  await editor.click();
  await editor.press('ControlOrMeta+Home');
  for (let i = 0; i < 'Project'.length; i++) await editor.press('Shift+ArrowRight');
  expect(await dispatchClipboard(editor, 'copy')).toBe('Project');

  // Full visible heading line selection copies `### Project Roadmap`, and pasting reproduces an H3.
  await editor.press('Home');
  await editor.press('Shift+End');
  const copiedHeading = await dispatchClipboard(editor, 'copy');
  expect(copiedHeading).toBe('### Project Roadmap');

  await editor.press('ControlOrMeta+End');
  await dispatchPlainPaste(editor, copiedHeading);
  await expect.poll(saved).toBe('### Project Roadmap\n\n> Quoted line\n- Bullet item\n- [ ] Task item\n\n### Project Roadmap');
  await expect(editor.locator('.cm-styled-h3')).toHaveCount(2);

  // Cutting a full visible heading line copies `### Project Roadmap` and leaves no orphaned `### `.
  await editor.press('ControlOrMeta+Home');
  await editor.press('Shift+End');
  expect(await dispatchClipboard(editor, 'cut')).toBe('### Project Roadmap');
  await expect.poll(saved).toBe('\n\n> Quoted line\n- Bullet item\n- [ ] Task item\n\n### Project Roadmap');
  await expect(editor.locator('.cm-styled-h3')).toHaveCount(1);

  // Raw mode stays literal: selecting just `Project Roadmap` after `### ` copies plain text.
  await editor.press('ControlOrMeta+e');
  await expect(page.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await editor.press('ControlOrMeta+End');
  await editor.press('Home');
  for (let i = 0; i < 4; i++) await editor.press('ArrowRight');
  await editor.press('Shift+End');
  expect(await dispatchClipboard(editor, 'copy')).toBe('Project Roadmap');
});

test('hides blockquote > markers in Notes and Scratchpad with nested quotes, callouts, Backspace unwrap, and Return exit', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'Quotes.md');
  const source = [
    '> Plain quote',
    '',
    '> > Nested quote',
    '',
    '> First lazy line',
    'lazy continuation line',
    '',
    '- List parent',
    '  > Quoted in list',
    '',
    '> [!tip] Custom tip',
    '> Callout body line',
    '',
  ].join('\n');
  await writeFile(path, source);
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Quotes/ }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const saved = () => readFile(path, 'utf8');
  await expect(editor).toContainText('Callout body line');

  // No literal `>` markers show in Styled mode across regular quotes, nested quotes, list quotes, or callouts.
  await expect(editor).not.toContainText('>');
  await expect(editor).not.toContainText('[!tip]');

  // Regular quotes match Email Compose's border-only muted style, and nested quotes step further inward.
  const depth1 = editor.locator('.cm-styled-quote-line[data-quote-depth="1"]').first();
  const depth2 = editor.locator('.cm-styled-quote-line[data-quote-depth="2"]').first();
  await expect(depth1).toBeVisible();
  await expect(depth2).toBeVisible();

  const quoteMetrics = await page.evaluate(() => {
    const d1 = document.querySelector<HTMLElement>('.cm-styled-quote-line[data-quote-depth="1"]')!;
    const d2 = document.querySelector<HTMLElement>('.cm-styled-quote-line[data-quote-depth="2"]')!;
    const probe = document.createElement('div');
    probe.style.color = 'var(--text-secondary)';
    document.body.append(probe);
    const expectedColor = getComputedStyle(probe).color;
    probe.remove();
    const s1 = getComputedStyle(d1);
    const s2 = getComputedStyle(d2);
    return {
      borderLeftWidth: s1.borderLeftWidth,
      color: s1.color,
      expectedColor,
      backgroundColor: s1.backgroundColor,
      pad1: parseFloat(s1.paddingLeft),
      pad2: parseFloat(s2.paddingLeft),
    };
  });
  expect(quoteMetrics.borderLeftWidth).toBe('3px');
  expect(quoteMetrics.color).toBe(quoteMetrics.expectedColor);
  expect(quoteMetrics.backgroundColor).toBe('rgba(0, 0, 0, 0)');
  expect(quoteMetrics.pad2).toBeGreaterThan(quoteMetrics.pad1 + 8);

  // Obsidian callout retains its accent callout styling.
  await expect(editor.locator('.cm-styled-callout[data-kind="tip"]').first()).toBeVisible();

  // Verify blockquote border, muted color, transparent background, and nested indent across all three Surface styles in light and dark modes.
  for (const mode of ['light', 'dark'] as const) {
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      const m = await page.evaluate(({ nextMode, nextSurface }) => {
        document.documentElement.dataset.mode = nextMode;
        document.documentElement.dataset.surface = nextSurface;
        const d1 = document.querySelector<HTMLElement>('.cm-styled-quote-line[data-quote-depth="1"]')!;
        const d2 = document.querySelector<HTMLElement>('.cm-styled-quote-line[data-quote-depth="2"]')!;
        const probe = document.createElement('div');
        probe.style.color = 'var(--text-secondary)';
        document.body.append(probe);
        const expectedColor = getComputedStyle(probe).color;
        probe.remove();
        const s1 = getComputedStyle(d1);
        const s2 = getComputedStyle(d2);
        return {
          borderLeftWidth: s1.borderLeftWidth,
          color: s1.color,
          expectedColor,
          backgroundColor: s1.backgroundColor,
          pad1: parseFloat(s1.paddingLeft),
          pad2: parseFloat(s2.paddingLeft),
        };
      }, { nextMode: mode, nextSurface: surface });
      expect(m.borderLeftWidth, `${mode}/${surface} quote border`).toBe('3px');
      expect(m.color, `${mode}/${surface} quote color`).toBe(m.expectedColor);
      expect(m.backgroundColor, `${mode}/${surface} quote bg`).toBe('rgba(0, 0, 0, 0)');
      expect(m.pad2, `${mode}/${surface} nested indent`).toBeGreaterThan(m.pad1 + 8);
    }
  }

  // Pressing Return on `> Plain quote` continues the quote; a second Return exits cleanly without lazy continuation.
  await editor.click();
  await editor.press('ControlOrMeta+Home');
  await editor.press('End');
  await editor.press('Enter');
  await editor.press('Enter');
  await page.keyboard.type('Outside text');
  await expect.poll(saved).toContain('> Plain quote\n\nOutside text\n');
  await expect(editor.locator('.cm-line', { hasText: 'Outside text' })).not.toHaveClass(/cm-styled-quote-line/);

  // Backspace at the start of `> > Nested quote` unwraps one quote level at a time.
  const nestedLine = editor.locator('.cm-line', { hasText: 'Nested quote' });
  await nestedLine.click();
  await editor.press('Home');
  await editor.press('Backspace');
  await expect.poll(saved).toContain('\n> Nested quote\n');
  await expect(editor.locator('.cm-line', { hasText: 'Nested quote' })).toHaveAttribute('data-quote-depth', '1');
  await editor.press('Backspace');
  await expect.poll(saved).toContain('\nNested quote\n');
  await expect(editor.locator('.cm-line', { hasText: 'Nested quote' })).not.toHaveClass(/cm-styled-quote-line/);

  // Scratchpad (standalone editor with explicit surface="scratchpad") hides `> ` identically and exits on empty Return.
  await page.getByTestId('notes-nav-scratchpad').click();
  const scratchpadHost = page.getByTestId('notes-scratchpad-editor');
  await expect(scratchpadHost).toHaveAttribute('data-editor-surface', 'scratchpad');
  const scratchpad = scratchpadHost.locator('.cm-content');
  await scratchpad.click();
  await page.keyboard.type('> Scratchpad quote');
  await expect(scratchpadHost.locator('.cm-styled-quote-line')).toContainText('Scratchpad quote');
  await expect(scratchpad).not.toContainText('>');
  await scratchpad.press('Enter');
  await scratchpad.press('Enter');
  await page.keyboard.type('Plain scratchpad');
  await expect(scratchpadHost.locator('.cm-line', { hasText: 'Plain scratchpad' })).not.toHaveClass(/cm-styled-quote-line/);

  // Workbench Scratchpad (explicit surface="workbench") also renders the quote without `>`.
  await page.getByTestId('workbench-toggle').click();
  await page.getByTestId('workbench-tab-scratchpad').click();
  const workbenchHost = page.getByTestId('workbench-scratchpad-editor');
  await expect(workbenchHost).toHaveAttribute('data-editor-surface', 'workbench');
  await expect(workbenchHost.locator('.cm-styled-quote-line')).toContainText('Scratchpad quote');
  await expect(workbenchHost.locator('.cm-content')).not.toContainText('>');
});

test('places the empty checklist caret at the exact post-checkbox text offset with zero sideways jump', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'ChecklistCaret.md');
  await writeFile(path, '- [ ] \n');
  await page.setViewportSize({ width: 1280, height: 800 });
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^ChecklistCaret/ }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const saved = () => readFile(path, 'utf8');
  await expect(editor.locator('.cm-styled-task-box input.cm-styled-task')).toBeVisible();

  await editor.click();
  await editor.press('ControlOrMeta+Home');
  const cursor = page.locator('.notes-editor-host .cm-cursor-primary');
  await expect(cursor).toBeVisible();

  // Wait for CodeMirror's measure frame to paint the caret on line 1 (the checklist line), not stale line 2.
  await expect.poll(() =>
    page.evaluate(() => {
      const line = document.querySelector<HTMLElement>('.notes-editor-host .cm-line.cm-styled-list-line');
      const caret = document.querySelector<HTMLElement>('.notes-editor-host .cm-cursor-primary');
      if (!line || !caret) return false;
      const lineRect = line.getBoundingClientRect();
      const caretRect = caret.getBoundingClientRect();
      return caretRect.height > 0 && caretRect.top >= lineRect.top - 2 && caretRect.bottom <= lineRect.bottom + 2;
    }),
  ).toBe(true);

  const beforeTyping = await page.evaluate(() => {
    const box = document.querySelector<HTMLElement>('.notes-editor-host .cm-styled-task-box')!;
    const input = box.querySelector<HTMLInputElement>('input.cm-styled-task')!;
    const caret = document.querySelector<HTMLElement>('.notes-editor-host .cm-cursor-primary')!;
    const boxStyle = getComputedStyle(box);
    const inputStyle = getComputedStyle(input);
    return {
      boxRight: box.getBoundingClientRect().right,
      inputRight: input.getBoundingClientRect().right,
      caretLeft: caret.getBoundingClientRect().left,
      boxPaddingRight: parseFloat(boxStyle.paddingRight),
      inputMarginRight: parseFloat(inputStyle.marginRight),
    };
  });

  // Spacing lives in .cm-styled-task-box padding (not outer margin on the checkbox), so the empty-line caret sits past the gap.
  expect(beforeTyping.boxPaddingRight).toBeGreaterThan(2);
  expect(beforeTyping.inputMarginRight).toBe(0);
  expect(beforeTyping.caretLeft).toBeGreaterThan(beforeTyping.inputRight + 2);
  expect(Math.abs(beforeTyping.caretLeft - beforeTyping.boxRight)).toBeLessThanOrEqual(1.5);

  // Typing the first character must not shift the text start sideways relative to the empty-line caret.
  await page.keyboard.type('Ship polish');
  await expect.poll(saved).toBe('- [ ] Ship polish\n');

  const firstCharLeft = await editor.locator('.cm-line.cm-styled-list-line').first().evaluate((line) => {
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      if (node.data.trim().length > 0) {
        const range = document.createRange();
        range.setStart(node, 0);
        range.setEnd(node, 1);
        return range.getBoundingClientRect().left;
      }
    }
    return -1;
  });

  expect(firstCharLeft).toBeGreaterThan(0);
  expect(Math.abs(firstCharLeft - beforeTyping.caretLeft)).toBeLessThanOrEqual(1.5);

  // Verify task box internal padding, zero checkbox margin, and box-to-text alignment across all three Surface styles in light and dark modes.
  for (const mode of ['light', 'dark'] as const) {
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      const m = await page.evaluate(({ nextMode, nextSurface }) => {
        document.documentElement.dataset.mode = nextMode;
        document.documentElement.dataset.surface = nextSurface;
        const line = document.querySelector<HTMLElement>('.notes-editor-host .cm-line.cm-styled-list-line')!;
        const box = line.querySelector<HTMLElement>('.cm-styled-task-box')!;
        const input = box.querySelector<HTMLInputElement>('input.cm-styled-task')!;
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        let textLeft = -1;
        while (walker.nextNode()) {
          const node = walker.currentNode as Text;
          if (node.data.trim().length > 0) {
            const range = document.createRange();
            range.setStart(node, 0);
            range.setEnd(node, 1);
            textLeft = range.getBoundingClientRect().left;
            break;
          }
        }
        return {
          boxRight: box.getBoundingClientRect().right,
          inputRight: input.getBoundingClientRect().right,
          boxPaddingRight: parseFloat(getComputedStyle(box).paddingRight),
          inputMarginRight: parseFloat(getComputedStyle(input).marginRight),
          textLeft,
        };
      }, { nextMode: mode, nextSurface: surface });
      expect(m.boxPaddingRight, `${mode}/${surface} padding`).toBeGreaterThan(2);
      expect(m.inputMarginRight, `${mode}/${surface} input margin`).toBe(0);
      expect(m.boxRight, `${mode}/${surface} gap`).toBeGreaterThan(m.inputRight + 2);
      expect(Math.abs(m.textLeft - m.boxRight), `${mode}/${surface} alignment`).toBeLessThanOrEqual(1.5);
    }
  }
});

test('standardizes list Return and list Tab/Shift+Tab indentation with ordered renumbering and clear visual nesting', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'Lists.md');
  await writeFile(path, '1. Alpha\n2. Beta\n3. Gamma\n');
  await page.setViewportSize({ width: 1280, height: 800 });
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Lists/ }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const saved = () => readFile(path, 'utf8');
  await expect(editor.locator('.cm-styled-number')).toHaveCount(3);

  // Tab on `2. Beta` indents to CommonMark 3-space depth, restarts at `1.`, and renumbers `3. Gamma` -> `2. Gamma`.
  await editor.click();
  await editor.press('ControlOrMeta+Home');
  await editor.press('ArrowDown');
  await editor.press('End');
  await editor.press('Tab');
  await expect.poll(saved).toBe('1. Alpha\n   1. Beta\n2. Gamma\n');
  await expect(editor.locator('.cm-styled-number')).toHaveText(['1.', '1.', '2.']);

  // Verify nested `1. Beta` steps clearly inward beneath `1. Alpha` text across all three Surface styles in light & dark modes.
  for (const mode of ['light', 'dark'] as const) {
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      const m = await page.evaluate(({ nextMode, nextSurface }) => {
        document.documentElement.dataset.mode = nextMode;
        document.documentElement.dataset.surface = nextSurface;
        const lines = Array.from(document.querySelectorAll<HTMLElement>('.notes-editor-host .cm-line.cm-styled-list-line'));
        const parent = lines[0]!;
        const child = lines[1]!;
        const parentMark = parent.querySelector<HTMLElement>('.cm-styled-list-mark')!;
        const childMark = child.querySelector<HTMLElement>('.cm-styled-list-mark')!;
        const firstTextLeft = (el: HTMLElement) => {
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) {
            const node = walker.currentNode as Text;
            if (!node.parentElement?.closest('.cm-styled-list-mark') && node.data.trim().length > 0) {
              const range = document.createRange();
              range.setStart(node, 0);
              range.setEnd(node, 1);
              return range.getBoundingClientRect().left;
            }
          }
          return -1;
        };
        return {
          parentMarkLeft: parentMark.getBoundingClientRect().left,
          parentTextLeft: firstTextLeft(parent),
          childMarkLeft: childMark.getBoundingClientRect().left,
          childTextLeft: firstTextLeft(child),
        };
      }, { nextMode: mode, nextSurface: surface });
      expect(m.childMarkLeft, `${mode}/${surface} nested marker past parent text`).toBeGreaterThan(m.parentTextLeft + 2);
      expect(m.childTextLeft, `${mode}/${surface} nested text indented clearly`).toBeGreaterThan(m.parentTextLeft + 20);
      expect(m.childMarkLeft, `${mode}/${surface} nested marker past parent marker`).toBeGreaterThan(m.parentMarkLeft + 20);
    }
  }

  // Single atomic Undo reverts both indentation and sibling renumbering in one step.
  await editor.press('ControlOrMeta+z');
  await expect.poll(saved).toBe('1. Alpha\n2. Beta\n3. Gamma\n');
  await expect(editor.locator('.cm-styled-number')).toHaveText(['1.', '2.', '3.']);

  // Tab then Shift+Tab round-trips cleanly.
  await editor.press('Tab');
  await expect.poll(saved).toBe('1. Alpha\n   1. Beta\n2. Gamma\n');
  await editor.press('Shift+Tab');
  await expect.poll(saved).toBe('1. Alpha\n2. Beta\n3. Gamma\n');

  // Numbered list Return in Styled mode: Return continues `4.`, second Return clears `4.` on the same line (no blank line before 4.), third Return inserts a blank line.
  await editor.press('ControlOrMeta+End');
  await editor.press('ArrowUp');
  await editor.press('End');
  await editor.press('Enter');
  await expect.poll(saved).toBe('1. Alpha\n2. Beta\n3. Gamma\n4. \n');
  await editor.press('Enter');
  await expect.poll(saved).toBe('1. Alpha\n2. Beta\n3. Gamma\n\n');
  await editor.press('Enter');
  await page.keyboard.type('After styled');
  await expect.poll(saved).toBe('1. Alpha\n2. Beta\n3. Gamma\n\nAfter styled\n');

  // Raw mode uses the exact same Return handler (no tight-to-loose blank line between `1.` and `2.`).
  await editor.press('ControlOrMeta+e');
  await expect(page.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await editor.press('ControlOrMeta+End');
  await page.keyboard.type('1. Raw item');
  await editor.press('Enter');
  await expect.poll(saved).toContain('1. Raw item\n2. ');
  await editor.press('Enter');
  await page.keyboard.type('Plain after raw');
  await expect.poll(saved).toContain('1. Raw item\nPlain after raw');
  await expect.poll(saved).not.toContain('1. Raw item\n\n2.');

  // Full-pane Scratchpad enables list-aware Tab/Shift+Tab, while compact Workbench Scratchpad keeps Tab disabled.
  await page.getByTestId('notes-nav-scratchpad').click();
  const scratchpadHost = page.getByTestId('notes-scratchpad-editor');
  await expect(scratchpadHost).toHaveAttribute('data-editor-surface', 'scratchpad');
  const scratchpad = scratchpadHost.locator('.cm-content');
  await scratchpad.click();
  await page.keyboard.type('1. First');
  await scratchpad.press('Enter');
  await page.keyboard.type('Second');
  await expect(scratchpadHost.locator('.cm-styled-number')).toHaveText(['1.', '2.']);
  await scratchpad.press('Tab');
  await expect(scratchpadHost.locator('.cm-styled-number')).toHaveText(['1.', '1.']);
  await scratchpad.press('Shift+Tab');
  await expect(scratchpadHost.locator('.cm-styled-number')).toHaveText(['1.', '2.']);

  await page.getByTestId('workbench-toggle').click();
  await page.getByTestId('workbench-tab-scratchpad').click();
  const workbenchHost = page.getByTestId('workbench-scratchpad-editor');
  await expect(workbenchHost).toHaveAttribute('data-editor-surface', 'workbench');
  await expect(workbenchHost.locator('.cm-styled-number')).toHaveText(['1.', '2.']);
  const workbenchEditor = workbenchHost.locator('.cm-content');
  await workbenchEditor.click();
  await expect(workbenchEditor).toBeFocused();
  await workbenchEditor.press('ControlOrMeta+End');
  await workbenchEditor.press('Tab');
  // Workbench Scratchpad leaves Tab for focus navigation rather than nesting the list.
  await expect(workbenchEditor).not.toBeFocused();
  await expect(workbenchHost.locator('.cm-styled-number')).toHaveText(['1.', '2.']);
});

test('inserts horizontal rules from the Formatting Bar in Notes, Scratchpad, and Workbench with crisp dividers', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'HorizontalRule.md');
  const driveDocsDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Documents');
  const driveDocPath = join(driveDocsDir, 'DriveDivider.md');
  await mkdir(driveDocsDir, { recursive: true });
  await writeFile(path, 'First section\n');
  await writeFile(driveDocPath, 'Drive top\n');
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^HorizontalRule/ }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const bar = page.getByRole('toolbar', { name: 'Formatting', exact: true });
  const saved = () => readFile(path, 'utf8');
  await expect(editor).toContainText('First section');
  await expect(bar).toHaveAttribute('data-overflow', 'expanded');

  const hrButton = bar.getByRole('button', { name: 'Horizontal rule' });
  await expect(hrButton).toBeVisible();

  // Clicking Horizontal rule from Styled mode separates prose cleanly, keeps editor focus, and renders a crisp divider.
  await editor.click();
  await editor.press('ControlOrMeta+Home');
  await editor.press('End');
  await hrButton.click();
  await expect(editor).toBeFocused();
  await expect.poll(saved).toBe('First section\n\n---\n\n');
  await expect(editor.locator('.cm-styled-divider')).toHaveCount(1);
  await expect(editor).not.toContainText('---');

  await page.keyboard.type('Second section');
  await expect.poll(saved).toBe('First section\n\n---\n\nSecond section');

  // Verify crisp 1px horizontal divider rendering across all three Surface styles in light and dark modes.
  for (const mode of ['light', 'dark'] as const) {
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      const divider = await page.evaluate(({ nextMode, nextSurface }) => {
        document.documentElement.dataset.mode = nextMode;
        document.documentElement.dataset.surface = nextSurface;
        const line = document.querySelector<HTMLElement>('.notes-editor-host .cm-styled-divider');
        if (!line) return null;
        const rect = line.getBoundingClientRect();
        const after = getComputedStyle(line, '::after');
        return {
          width: rect.width,
          height: rect.height,
          borderTopWidth: after.borderTopWidth,
          borderTopStyle: after.borderTopStyle,
          borderTopColor: after.borderTopColor,
        };
      }, { nextMode: mode, nextSurface: surface });
      expect(divider, `${mode}/${surface} divider present`).not.toBeNull();
      expect(divider!.width, `${mode}/${surface} divider spans editor column`).toBeGreaterThan(100);
      expect(divider!.borderTopWidth, `${mode}/${surface} crisp 1px rule`).toBe('1px');
      expect(divider!.borderTopStyle, `${mode}/${surface} solid rule`).toBe('solid');
      expect(divider!.borderTopColor, `${mode}/${surface} visible rule color`).not.toBe('rgba(0, 0, 0, 0)');
    }
  }

  // Undo typing, then undo the horizontal rule in a single atomic Undo step.
  await editor.press('ControlOrMeta+z');
  await expect.poll(saved).toBe('First section\n\n---\n\n');
  await editor.press('ControlOrMeta+z');
  await expect.poll(saved).toBe('First section\n');

  // Raw mode works identically through the same command.
  await editor.press('ControlOrMeta+e');
  await expect(page.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await editor.press('ControlOrMeta+Home');
  await editor.press('End');
  await hrButton.click();
  await expect(editor).toBeFocused();
  await expect.poll(saved).toBe('First section\n\n---\n\n');
  await expect(editor).toContainText('---');

  // Narrowing a desktop viewport (still >= 768px) collapses secondary insert actions via ResizeObserver and re-expands when widened.
  await page.setViewportSize({ width: 820, height: 900 });
  await expect(bar).toHaveAttribute('data-overflow', 'compact');
  await expect(bar.getByRole('button', { name: 'Insert', exact: true })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Horizontal rule' })).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(bar).toHaveAttribute('data-overflow', 'expanded');
  await expect(hrButton).toBeVisible();

  // Keyboard toolbar navigation moves across primary and insert buttons cleanly.
  const textStyleBtn = bar.getByRole('button', { name: 'Text style' });
  const emojiBtn = bar.getByRole('button', { name: 'Insert emoji', exact: true });
  const itemLinkBtn = bar.getByRole('button', { name: 'Link Outpost item' });
  const tableBtn = bar.getByRole('button', { name: 'Table', exact: true });
  await textStyleBtn.focus();
  await page.keyboard.press('End');
  await expect(hrButton).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(tableBtn).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(itemLinkBtn).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(emojiBtn).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(bar.getByRole('button', { name: 'Link', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(emojiBtn).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(itemLinkBtn).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(tableBtn).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(hrButton).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(textStyleBtn).toBeFocused();

  // Standalone Drive Markdown exposes Horizontal rule on desktop and inserts `---` cleanly.
  await page.goto('/drive');
  await page.getByTestId('drive-folder-tree').getByRole('link', { name: 'Documents' }).click();
  await page.getByRole('link', { name: 'DriveDivider.md' }).click();
  const driveBar = page.getByRole('toolbar', { name: 'Formatting', exact: true });
  await expect(driveBar).toHaveAttribute('data-format-surface', 'drive');
  await expect(driveBar).toHaveAttribute('data-overflow', 'expanded');
  const driveEditor = page.getByRole('textbox', { name: 'Note editor' });
  await expect(driveEditor).toContainText('Drive top');
  await driveEditor.click();
  await driveEditor.press('ControlOrMeta+Home');
  await driveEditor.press('End');
  await driveBar.getByRole('button', { name: 'Horizontal rule' }).click();
  await expect(driveEditor).toBeFocused();
  await expect.poll(() => readFile(driveDocPath, 'utf8')).toBe('Drive top\n\n---\n\n');
  await expect(driveEditor.locator('.cm-styled-divider')).toHaveCount(1);

  // Return to Notes to verify full-pane Scratchpad and Workbench Scratchpad.
  await page.goto('/notes');

  // Full-pane Scratchpad exposes Horizontal rule inline on desktop.
  await page.getByTestId('notes-nav-scratchpad').click();
  const scratchpadPane = page.getByTestId('notes-scratchpad-pane');
  const scratchpadBar = scratchpadPane.getByRole('toolbar', { name: 'Formatting', exact: true });
  await expect(scratchpadBar).toHaveAttribute('data-overflow', 'expanded');
  const scratchpadEditor = page.getByTestId('notes-scratchpad-editor').locator('.cm-content');
  await scratchpadEditor.click();
  await page.keyboard.type('Scratch top');
  await scratchpadBar.getByRole('button', { name: 'Horizontal rule' }).click();
  await expect(scratchpadEditor).toBeFocused();
  await expect(page.getByTestId('notes-scratchpad-editor').locator('.cm-styled-divider')).toHaveCount(1);

  // Workbench Scratchpad collapses secondary insert actions into the Insert menu with zero clipping.
  await page.getByTestId('workbench-toggle').click();
  await page.getByTestId('workbench-tab-scratchpad').click();
  const workbench = page.getByTestId('workbench-scratchpad');
  const workbenchBar = workbench.getByRole('toolbar', { name: 'Formatting', exact: true });
  await expect(workbenchBar).toHaveAttribute('data-overflow', 'compact');
  await expect(workbenchBar.getByRole('button', { name: 'Horizontal rule' })).toHaveCount(0);

  const wbMetrics = await workbenchBar.evaluate((el) => {
    const slot = el.parentElement!;
    const slotRect = slot.getBoundingClientRect();
    const buttons = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).map((b) => b.getBoundingClientRect());
    return {
      scrollWidth: slot.scrollWidth,
      clientWidth: slot.clientWidth,
      slotLeft: slotRect.left,
      slotRight: slotRect.right,
      buttons: buttons.map((r) => ({ left: r.left, right: r.right, top: r.top, width: r.width, height: r.height })),
    };
  });
  expect(wbMetrics.scrollWidth).toBeLessThanOrEqual(wbMetrics.clientWidth + 1);
  expect(wbMetrics.buttons.length).toBeGreaterThanOrEqual(6);
  const wbFirstTop = wbMetrics.buttons[0]!.top;
  for (const rect of wbMetrics.buttons) {
    expect(rect.left).toBeGreaterThanOrEqual(wbMetrics.slotLeft - 1);
    expect(rect.right).toBeLessThanOrEqual(wbMetrics.slotRight + 1);
    expect(Math.abs(rect.top - wbFirstTop)).toBeLessThanOrEqual(4);
  }

  const workbenchEditor = page.getByTestId('workbench-scratchpad-editor').locator('.cm-content');
  await workbenchEditor.click();
  await workbenchEditor.press('ControlOrMeta+End');
  await workbenchBar.getByRole('button', { name: 'Insert', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Horizontal rule' }).click();
  await expect(workbenchEditor).toBeFocused();
  await expect(page.getByTestId('workbench-scratchpad-editor').locator('.cm-styled-divider')).toHaveCount(2);
});

test('collapses secondary Formatting Bar controls cleanly on phone width across all three Surface styles', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'PhoneFormatBar.md');
  await writeFile(path, 'Mobile note\n');
  await page.setViewportSize({ width: 390, height: 844 });
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^PhoneFormatBar/ }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const bar = page.getByRole('toolbar', { name: 'Formatting', exact: true });
  const saved = () => readFile(path, 'utf8');
  await expect(editor).toContainText('Mobile note');
  await expect(bar).toHaveAttribute('data-overflow', 'compact');
  await expect(bar.getByRole('button', { name: 'Horizontal rule' })).toHaveCount(0);

  const insertBtn = bar.getByRole('button', { name: 'Insert', exact: true });
  await expect(insertBtn).toBeVisible();

  // Verify zero horizontal clipping, zero wrapping, and accessible touch targets across all 3 Surface styles in light & dark modes.
  for (const mode of ['light', 'dark'] as const) {
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      const metrics = await page.evaluate(({ nextMode, nextSurface }) => {
        document.documentElement.dataset.mode = nextMode;
        document.documentElement.dataset.surface = nextSurface;
        const toolbar = document.querySelector<HTMLElement>('[data-testid="notes-format-bar"]')!;
        const slot = toolbar.parentElement!;
        const slotRect = slot.getBoundingClientRect();
        const buttons = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button')).map((btn) => {
          const r = btn.getBoundingClientRect();
          return { label: btn.getAttribute('aria-label'), left: r.left, right: r.right, top: r.top, width: r.width, height: r.height };
        });
        return {
          overflow: toolbar.dataset.overflow,
          scrollWidth: slot.scrollWidth,
          clientWidth: slot.clientWidth,
          slotLeft: slotRect.left,
          slotRight: slotRect.right,
          viewportWidth: window.innerWidth,
          buttons,
        };
      }, { nextMode: mode, nextSurface: surface });

      expect(metrics.overflow, `${mode}/${surface} uses compact overflow`).toBe('compact');
      expect(metrics.scrollWidth, `${mode}/${surface} slot has no horizontal overflow`).toBeLessThanOrEqual(metrics.clientWidth + 1);
      expect(metrics.buttons.length, `${mode}/${surface} renders primary + Insert trigger`).toBe(7);
      const firstTop = metrics.buttons[0]!.top;
      for (const btn of metrics.buttons) {
        expect(btn.left, `${mode}/${surface} ${btn.label} inside viewport left`).toBeGreaterThanOrEqual(0);
        expect(btn.right, `${mode}/${surface} ${btn.label} inside viewport right`).toBeLessThanOrEqual(metrics.viewportWidth + 1);
        expect(btn.left, `${mode}/${surface} ${btn.label} inside slot left`).toBeGreaterThanOrEqual(metrics.slotLeft - 1);
        expect(btn.right, `${mode}/${surface} ${btn.label} inside slot right`).toBeLessThanOrEqual(metrics.slotRight + 1);
        expect(Math.abs(btn.top - firstTop), `${mode}/${surface} ${btn.label} stays on one row`).toBeLessThanOrEqual(4);
        expect(btn.width, `${mode}/${surface} ${btn.label} min width`).toBeGreaterThanOrEqual(24);
        expect(btn.height, `${mode}/${surface} ${btn.label} min height`).toBeGreaterThanOrEqual(24);
      }
    }
  }

  // Keyboard toolbar navigation reaches the Insert menu button cleanly on phone.
  await bar.getByRole('button', { name: 'Text style' }).focus();
  await page.keyboard.press('End');
  await expect(insertBtn).toBeFocused();

  // Inserting a horizontal rule via the phone Insert menu writes `---`, renders the divider, and returns focus to the editor.
  await editor.click();
  await editor.press('ControlOrMeta+Home');
  await editor.press('End');
  await insertBtn.click();
  await page.getByRole('menuitem', { name: 'Horizontal rule' }).click();
  await expect(editor).toBeFocused();
  await expect.poll(saved).toBe('Mobile note\n\n---\n\n');
  await expect(editor.locator('.cm-styled-divider')).toHaveCount(1);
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
