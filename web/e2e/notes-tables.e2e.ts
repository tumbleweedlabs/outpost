import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, post, test } from './instance';

const account = { email: 'admin@example.test', password: 'outpost smoke admin password' };
test.use({ driveSeed: account });

test('edits table cells inline with stable DOM, pipe escaping, CRLF preservation, Undo/Redo, and Raw parity', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'TableCore.md');
  const initial = [
    '# Table Core',
    '',
    '| Key   | Value | Notes     |',
    '| :---- | ----: | :-------: |',
    '| eol   | crlf  | keep\\|it  |',
    '| stay  | exact | untouched |',
  ].join('\r\n');
  await writeFile(path, initial);
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');

  await page.goto('/notes');
  await page.getByRole('link', { name: 'TableCore', exact: true }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const table = editor.getByRole('table');
  await expect(table).toBeVisible();
  await expect(table.getByRole('columnheader', { name: 'Key' })).toBeVisible();
  await expect(table.getByRole('cell', { name: 'crlf' })).toBeVisible();

  // Tag the DOM table instance so we can verify inline commits never recreate it.
  await table.evaluate((el) => {
    (el as HTMLElement & { __stableMarker?: string }).__stableMarker = 'same-table-dom';
  });

  const valueCell = table.locator('tbody tr').nth(0).locator('td').nth(1).locator('.cm-table-cell-editor');
  await valueCell.click();
  await expect(valueCell).toBeFocused();
  await expect(table).toBeVisible();

  // Select all inside the cell and replace with text containing a literal pipe.
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('a|b');

  // Table DOM node and cell focus must remain intact after committing edits.
  await expect(valueCell).toBeFocused();
  const stillSameDOM = await table.evaluate(
    (el) => (el as HTMLElement & { __stableMarker?: string }).__stableMarker === 'same-table-dom',
  );
  expect(stillSameDOM).toBe(true);

  const expectedAfterPipe = [
    '# Table Core',
    '',
    '| Key   | Value | Notes     |',
    '| :---- | ----: | :-------: |',
    '| eol   | a\\|b | keep\\|it  |',
    '| stay  | exact | untouched |',
  ].join('\r\n');
  await expect.poll(() => readFile(path, 'utf8')).toBe(expectedAfterPipe);

  // Pasting multiline text into a cell replaces newlines with spaces (never breaks the pipe row).
  const notesCell = table.locator('tbody tr').nth(1).locator('td').nth(1).locator('.cm-table-cell-editor');
  await notesCell.click();
  await expect(notesCell).toBeFocused();
  await page.keyboard.press('ControlOrMeta+a');
  await notesCell.evaluate((el) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', 'line one\nline two\r\nline three');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await expect(notesCell).toHaveText('line one line two line three');
  const expectedAfterPaste = [
    '# Table Core',
    '',
    '| Key   | Value | Notes     |',
    '| :---- | ----: | :-------: |',
    '| eol   | a\\|b | keep\\|it  |',
    '| stay  | line one line two line three | untouched |',
  ].join('\r\n');
  await expect.poll(() => readFile(path, 'utf8')).toBe(expectedAfterPaste);

  // Undo reverts the pasted cell edit while keeping focus inside the table cell.
  await page.keyboard.press('ControlOrMeta+z');
  await expect(notesCell).toHaveText('exact');
  await expect(notesCell).toBeFocused();
  await expect.poll(() => readFile(path, 'utf8')).toBe(expectedAfterPipe);

  // Redo restores the pasted edit.
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(notesCell).toHaveText('line one line two line three');
  await expect.poll(() => readFile(path, 'utf8')).toBe(expectedAfterPaste);

  // Undo twice returns to the exact original CRLF bytes.
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => readFile(path, 'utf8')).toBe(expectedAfterPipe);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => readFile(path, 'utf8')).toBe(initial);

  // Re-apply one edit and press Cmd/Ctrl+E while focused inside a cell to switch to Raw mode.
  await valueCell.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('lf');
  await expect(valueCell).toHaveText('lf');
  await page.keyboard.press('ControlOrMeta+e');

  await expect(page.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(table).toHaveCount(0);
  await expect(editor).toBeFocused();
  await expect(editor).toContainText('| eol   | lf | keep\\|it  |');

  // Switch back to Styled mode: table renders again with the updated cell.
  await editor.press('ControlOrMeta+e');
  await expect(page.getByRole('button', { name: 'Styled', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(table.getByRole('cell', { name: 'lf' })).toBeVisible();
});

test('navigates cells with Tab, Shift+Tab, Enter, Shift+Enter, Arrow keys, and Escape including EOF blank-line exit', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'TableNav.md');
  const initial = [
    'Above prose',
    '',
    '| Name | Role |',
    '| --- | --- |',
    '| Ada | Eng |',
  ].join('\n');
  await writeFile(path, initial);
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');

  await page.goto('/notes');
  await page.getByRole('link', { name: 'TableNav', exact: true }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const table = editor.getByRole('table');
  await expect(table).toBeVisible();

  const cellAt = (row: number, col: number) =>
    (row === 0
      ? table.locator('thead tr').nth(0).locator('th').nth(col)
      : table.locator('tbody tr').nth(row - 1).locator('td').nth(col)
    ).locator('.cm-table-cell-editor');

  // Click (0, 0) and Tab through header and body to append a new row on the last body cell.
  await cellAt(0, 0).click();
  await expect(cellAt(0, 0)).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(cellAt(0, 1)).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(cellAt(1, 0)).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(cellAt(1, 1)).toBeFocused();

  // Tab on last body cell appends a new empty row and focuses its first cell.
  await page.keyboard.press('Tab');
  await expect(table.locator('tbody tr')).toHaveCount(2);
  await expect(cellAt(2, 0)).toBeFocused();
  await page.keyboard.type('Grace');
  await page.keyboard.press('Tab');
  await expect(cellAt(2, 1)).toBeFocused();
  await page.keyboard.type('Lead');

  // Shift+Tab moves back to (2, 0).
  await page.keyboard.press('Shift+Tab');
  await expect(cellAt(2, 0)).toBeFocused();

  // Enter on last row appends a new row in the same column; Shift+Enter moves up.
  await page.keyboard.press('Enter');
  await expect(table.locator('tbody tr')).toHaveCount(3);
  await expect(cellAt(3, 0)).toBeFocused();
  await page.keyboard.type('Linus');
  await page.keyboard.press('Shift+Enter');
  await expect(cellAt(2, 0)).toBeFocused();

  // ArrowRight at end of (2, 0) moves to start of (2, 1); ArrowLeft at start of (2, 1) moves back to (2, 0).
  await page.keyboard.press('ArrowRight');
  await expect(cellAt(2, 1)).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(cellAt(2, 0)).toBeFocused();

  // ArrowUp on row 0 exits cleanly into prose above.
  await cellAt(0, 0).click();
  await page.keyboard.press('ArrowUp');
  await expect(editor).toBeFocused();

  // ArrowDown on the last row at EOF inserts a trailing blank line and focuses CodeMirror prose below.
  await cellAt(3, 0).click();
  await expect(cellAt(3, 0)).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(editor).toBeFocused();
  await page.keyboard.type('After table');

  await expect.poll(() => readFile(path, 'utf8')).toBe([
    'Above prose',
    '',
    '| Name | Role |',
    '| --- | --- |',
    '| Ada | Eng |',
    '| Grace | Lead |',
    '| Linus |  |',
    '',
    'After table',
  ].join('\n'));
  // Ensure the trailing prose stayed outside the table (still 3 body rows).
  await expect(table.locator('tbody tr')).toHaveCount(3);

  // Escape exits cleanly back into prose below.
  await cellAt(1, 0).click();
  await expect(cellAt(1, 0)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(editor).toBeFocused();
});

test('supports inline table editing in Scratchpad and enforces read-only Workspaces', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  const notePath = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'ReadOnlyTable.md');
  await writeFile(notePath, '| Col A | Col B |\n| --- | --- |\n| one | two |\n');
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');

  // Seed Scratchpad with a Markdown table via API and edit it inline in full-pane Scratchpad.
  const padGet = await context.request.get(`${origin}/api/v1/notes/scratchpad`);
  expect(padGet.ok()).toBe(true);
  const padData = (await padGet.json()) as { etag: string };
  const padPut = await context.request.put(`${origin}/api/v1/notes/scratchpad`, {
    headers: {
      'If-Match': padData.etag,
      Origin: origin,
    },
    data: {
      content: '| Item | Status |\n| --- | --- |\n| Draft | Open |\n',
    },
  });
  expect(padPut.ok()).toBe(true);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/notes?view=scratchpad');
  const padHost = page.getByTestId('notes-scratchpad-editor');
  const padTable = padHost.getByRole('table');
  await expect(padTable).toBeVisible();

  const statusCell = padTable.locator('tbody tr').nth(0).locator('td').nth(1).locator('.cm-table-cell-editor');
  await statusCell.click();
  await page.keyboard.press('ControlOrMeta+a');
  const saveResp = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/notes/scratchpad') && r.request().method() === 'PUT' && r.ok(),
  );
  await page.keyboard.type('Done');
  await saveResp;

  const afterPad = (await (await context.request.get(`${origin}/api/v1/notes/scratchpad`)).json()) as { content: string };
  expect(afterPad.content).toContain('| Draft | Done |');

  // Verify the Scratchpad Formatting Bar Table button inserts a 2x2 table and focuses its first header cell.
  const padFormatBar = page.getByRole('toolbar', { name: 'Formatting', exact: true });
  await padFormatBar.getByRole('button', { name: 'Table', exact: true }).click();
  await expect(padHost.getByRole('table')).toHaveCount(2);
  await expect(padHost.getByRole('table').nth(1).locator('thead th .cm-table-cell-editor').first()).toBeFocused();

  // Now simulate a read-only Workspace and verify table editing is disabled on Notes.
  await page.route('**/api/v1/me/capabilities', async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      features: { drive_write: boolean };
      drive: { read_only: boolean; can_delete: boolean };
    };
    body.features.drive_write = false;
    body.drive.read_only = true;
    body.drive.can_delete = false;
    await route.fulfill({ response, json: body });
  });

  await page.goto('/notes');
  await page.getByRole('link', { name: 'ReadOnlyTable', exact: true }).click();
  const roEditor = page.getByRole('textbox', { name: 'Note editor' });
  const roWidget = roEditor.getByTestId('styled-table-editor');
  await expect(roWidget).toBeVisible();
  await expect(roWidget).toHaveAttribute('data-readonly', 'true');
  await expect(roWidget.getByTestId('table-controls')).toHaveCount(0);

  const roCell = roWidget.locator('tbody td .cm-table-cell-editor').first();
  await expect(roCell).not.toHaveAttribute('contenteditable', /plaintext-only|true/);
  let notePutRequests = 0;
  page.on('request', (req) => {
    if (req.method() === 'PUT' && req.url().includes('/api/v1/notes/')) {
      notePutRequests++;
    }
  });
  await roCell.click();
  await page.keyboard.type('nope');
  await page.keyboard.press('Tab');
  await expect(roCell).toHaveText('one');
  await expect(roWidget.locator('tbody tr')).toHaveCount(1);
  expect(notePutRequests).toBe(0);
  expect(await readFile(notePath, 'utf8')).toBe('| Col A | Col B |\n| --- | --- |\n| one | two |\n');
});

test('renders cleanly across inset, hybrid, and flat surfaces in light and dark modes with wide horizontal scroll', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'WideTable.md');
  const wide = [
    '# Surface Matrix',
    '',
    '| Col 1 | Col 2 | Col 3 | Col 4 | Col 5 | Col 6 | Col 7 | Col 8 |',
    '| :--- | :---: | ---: | --- | --- | --- | --- | --- |',
    '| Alpha value | Beta value | Gamma value | Delta value | Epsilon value | Zeta value | Eta value | Theta value |',
  ].join('\n');
  await writeFile(path, wide);
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/notes');
  await page.getByRole('link', { name: 'WideTable', exact: true }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const scrollWrap = editor.locator('.cm-table-editor-scroll');
  const controlsBar = editor.getByTestId('table-controls');
  await expect(scrollWrap).toBeVisible();
  // Focus the first cell so inline controls are active and visible across every surface check.
  await editor.locator('thead th .cm-table-cell-editor').first().click();
  await expect(controlsBar).toBeVisible();

  const metrics: Record<string, { borderRadius: string; boxShadow: string; controlsBorderRadius: string; controlsBoxShadow: string; overflowsInsideScroll: boolean }> = {};

  for (const mode of ['light', 'dark'] as const) {
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      await page.evaluate(
        ({ nextMode, nextSurface }) => {
          document.documentElement.dataset.mode = nextMode;
          document.documentElement.dataset.surface = nextSurface;
        },
        { nextMode: mode, nextSurface: surface },
      );

      const snapshot = await scrollWrap.evaluate((el) => {
        const style = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        const hostRect = el.closest('.notes-editor-host')?.getBoundingClientRect();
        const controls = el.parentElement?.querySelector('.cm-table-controls');
        const controlsStyle = controls ? getComputedStyle(controls) : null;
        const controlsRect = controls?.getBoundingClientRect();
        return {
          borderRadius: style.borderTopLeftRadius,
          boxShadow: style.boxShadow,
          controlsBorderRadius: controlsStyle?.borderTopLeftRadius ?? '',
          controlsBoxShadow: controlsStyle?.boxShadow ?? '',
          controlsWithinHost: !controlsRect || !hostRect || controlsRect.right <= hostRect.right + 2,
          overflowX: style.overflowX,
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          withinHost: !hostRect || rect.right <= hostRect.right + 2,
        };
      });

      expect(snapshot.overflowX).toBe('auto');
      expect(snapshot.withinHost).toBe(true);
      expect(snapshot.controlsWithinHost).toBe(true);
      expect(snapshot.scrollWidth).toBeGreaterThan(snapshot.clientWidth);

      metrics[`${mode}:${surface}`] = {
        borderRadius: snapshot.borderRadius,
        boxShadow: snapshot.boxShadow,
        controlsBorderRadius: snapshot.controlsBorderRadius,
        controlsBoxShadow: snapshot.controlsBoxShadow,
        overflowsInsideScroll: snapshot.scrollWidth > snapshot.clientWidth,
      };
    }
  }

  // Verify the three Surface styles remain visually distinct in both light and dark modes.
  for (const mode of ['light', 'dark'] as const) {
    expect(metrics[`${mode}:flat`]!.borderRadius).toBe('0px');
    expect(metrics[`${mode}:flat`]!.boxShadow).toBe('none');
    expect(metrics[`${mode}:flat`]!.controlsBorderRadius).toBe('0px');
    expect(metrics[`${mode}:flat`]!.controlsBoxShadow).toBe('none');
    expect(metrics[`${mode}:hybrid`]!.borderRadius).not.toBe('0px');
    expect(metrics[`${mode}:hybrid`]!.boxShadow).toBe('none');
    expect(metrics[`${mode}:hybrid`]!.controlsBoxShadow).toBe('none');
    expect(metrics[`${mode}:inset`]!.borderRadius).not.toBe('0px');
    expect(metrics[`${mode}:inset`]!.boxShadow).not.toBe('none');
    expect(metrics[`${mode}:inset`]!.controlsBoxShadow).not.toBe('none');
  }
});

test('inserts a table via Formatting Bar, runs row/column/alignment/delete controls with Undo/Redo and Raw parity', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'TableControls.md');
  await writeFile(path, '# Table Controls\n\nIntro');
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/notes');
  await page.getByRole('link', { name: 'TableControls', exact: true }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const formatBar = page.getByRole('toolbar', { name: 'Formatting', exact: true });
  await expect(editor).toContainText('Intro');

  // Move caret to end of "Intro" and click the Formatting Bar Table button.
  await editor.click();
  await page.keyboard.press('ControlOrMeta+End');
  await formatBar.getByRole('button', { name: 'Table', exact: true }).click();

  const table = editor.getByRole('table');
  await expect(table).toBeVisible();
  const cellAt = (row: number, col: number) =>
    (row === 0
      ? table.locator('thead tr').nth(0).locator('th').nth(col)
      : table.locator('tbody tr').nth(row - 1).locator('td').nth(col)
    ).locator('.cm-table-cell-editor');

  // First header cell is focused directly with "Column A" selected, so typing replaces it.
  await expect(cellAt(0, 0)).toBeFocused();
  await page.keyboard.type('Metric');
  await page.keyboard.press('Tab');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Owner');
  await page.keyboard.press('Tab');
  await page.keyboard.type('Latency');
  await page.keyboard.press('Tab');
  await page.keyboard.type('Ada');

  await expect.poll(() => readFile(path, 'utf8')).toBe([
    '# Table Controls',
    '',
    'Intro',
    '',
    '| Metric | Owner |',
    '| --- | --- |',
    '| Latency | Ada |',
  ].join('\n'));

  // Inline structural controls on header row: insert-above and delete-row disabled; insert-below enabled.
  const controls = editor.getByTestId('table-controls');
  await cellAt(0, 0).click();
  await expect(controls).toBeVisible();
  await expect(controls.getByRole('button', { name: 'Insert row above' })).toHaveAttribute('aria-disabled', 'true');
  await expect(controls.getByRole('button', { name: 'Delete row' })).toHaveAttribute('aria-disabled', 'true');

  // Insert row below header -> inserts new row 1 and focuses (1, 0).
  await controls.getByRole('button', { name: 'Insert row below' }).click();
  await expect(table.locator('tbody tr')).toHaveCount(2);
  await expect(cellAt(1, 0)).toBeFocused();
  await page.keyboard.type('Uptime');

  // On body row 1, Insert row above and Delete row are enabled.
  await expect(controls.getByRole('button', { name: 'Insert row above' })).not.toHaveAttribute('aria-disabled', 'true');
  await expect(controls.getByRole('button', { name: 'Delete row' })).not.toHaveAttribute('aria-disabled', 'true');
  await controls.getByRole('button', { name: 'Insert row above' }).click();
  await expect(table.locator('tbody tr')).toHaveCount(3);
  await expect(cellAt(1, 0)).toBeFocused();
  await page.keyboard.type('Errors');

  // Delete body row 1 ("Errors") -> back to 2 body rows ("Uptime", "Latency").
  await controls.getByRole('button', { name: 'Delete row' }).click();
  await expect(table.locator('tbody tr')).toHaveCount(2);
  await expect(cellAt(1, 0)).toHaveText('Uptime');

  // Insert column right of col 0 -> new middle column at col 1; insert left of col 0; delete col 0.
  await controls.getByRole('button', { name: 'Insert column right' }).click();
  await expect(table.locator('thead th')).toHaveCount(3);
  await expect(cellAt(1, 1)).toBeFocused();
  await page.keyboard.type('99.9%');

  await cellAt(0, 0).click();
  await controls.getByRole('button', { name: 'Insert column left' }).click();
  await expect(table.locator('thead th')).toHaveCount(4);
  await expect(cellAt(0, 0)).toBeFocused();
  await controls.getByRole('button', { name: 'Delete column' }).click();
  await expect(table.locator('thead th')).toHaveCount(3);

  // Toggle column alignment on col 1 (initially unaligned -> center -> right -> left -> toggle off -> Undo/Redo).
  await cellAt(1, 1).click();
  await expect(controls.getByRole('button', { name: 'Align column left' })).toHaveAttribute('aria-pressed', 'false');
  await controls.getByRole('button', { name: 'Align column center' }).click();
  await expect(controls.getByRole('button', { name: 'Align column center' })).toHaveAttribute('aria-pressed', 'true');
  await expect(table.locator('tbody tr').nth(0).locator('td').nth(1)).toHaveCSS('text-align', 'center');
  await expect.poll(() => readFile(path, 'utf8')).toContain('| --- | :---: | --- |');

  await controls.getByRole('button', { name: 'Align column right' }).click();
  await expect(controls.getByRole('button', { name: 'Align column right' })).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => readFile(path, 'utf8')).toContain('| --- | ---: | --- |');

  await controls.getByRole('button', { name: 'Align column left' }).click();
  await expect(controls.getByRole('button', { name: 'Align column left' })).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => readFile(path, 'utf8')).toContain('| --- | :--- | --- |');

  // Undo reverts alignment to right, Redo re-applies left, Undo returns to right.
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => readFile(path, 'utf8')).toContain('| --- | ---: | --- |');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect.poll(() => readFile(path, 'utf8')).toContain('| --- | :--- | --- |');
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => readFile(path, 'utf8')).toContain('| --- | ---: | --- |');

  // Keyboard-only access to inline table controls via Alt+F10, arrow navigation, and Escape back to the cell.
  await cellAt(1, 1).click();
  await expect(cellAt(1, 1)).toBeFocused();
  await page.keyboard.press('Alt+F10');
  await expect(controls.getByRole('button', { name: 'Insert row above' })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(controls.getByRole('button', { name: 'Insert row below' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(cellAt(1, 1)).toBeFocused();

  // Delete entire table returns focus cleanly to CodeMirror prose, and Undo restores it in one step.
  await controls.getByRole('button', { name: 'Delete table' }).click();
  await expect(table).toHaveCount(0);
  await expect(editor).toBeFocused();
  await expect.poll(() => readFile(path, 'utf8')).toBe('# Table Controls\n\nIntro');

  await page.keyboard.press('ControlOrMeta+z');
  await expect(table).toBeVisible();
  await expect(table.locator('thead th')).toHaveCount(3);
  await expect(table.locator('tbody tr')).toHaveCount(2);

  // Switch to Raw mode: verify exact GFM pipe Markdown parity and Raw-mode Table button insertion.
  await page.getByRole('button', { name: 'Raw', exact: true }).click();
  await expect(table).toHaveCount(0);
  await expect(editor).toContainText('| --- | ---: | --- |');
  await expect(editor).toContainText('| Uptime | 99.9% |  |');

  await editor.click();
  await page.keyboard.press('ControlOrMeta+End');
  await formatBar.getByRole('button', { name: 'Table', exact: true }).click();
  // First header cell ("Column A") is selected in Raw mode so typing replaces it cleanly.
  await page.keyboard.type('RawCol');
  await expect(editor).toContainText('| RawCol | Column B |');
  // Undo the typing + Raw table insertion so Styled mode starts with 1 table.
  await page.keyboard.press('ControlOrMeta+z');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(editor).not.toContainText('| RawCol | Column B |');

  // Compact Insert menu at phone viewport also exposes Table and focuses first header cell.
  await page.getByRole('button', { name: 'Styled', exact: true }).click();
  await expect(table).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(formatBar).toHaveAttribute('data-overflow', 'compact');
  await formatBar.getByTestId('notes-format-insert-trigger').click();
  const insertMenu = page.getByTestId('notes-format-insert-menu');
  await expect(insertMenu).toBeVisible();
  await insertMenu.getByRole('menuitem', { name: 'Table', exact: true }).click();
  await expect(editor.getByRole('table')).toHaveCount(2);
  await expect(editor.getByRole('table').nth(1).locator('thead th .cm-table-cell-editor').first()).toBeFocused();
});

test('renders styled inline Markdown previews inside unfocused cells (styles, external links, wikilinks, @ Item Links) and reveals raw syntax only while editing', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  const notesDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });

  const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'TableContacts' });
  const contact = await post<{ id: string }>(context, origin, `/address-books/${book.id}/contacts`, {
    first_name: 'Maya',
    last_name: 'Lin',
    details: [{ kind: 'EMAIL', line: -1, label: 'Work', value: 'maya@example.test' }],
  });

  const externalUrl = `${origin}/healthz?from=table-cell`;
  await writeFile(join(notesDir, 'TargetDoc.md'), '# Target Doc\n\nArrived from table wikilink.\n');
  const tableNotePath = join(notesDir, 'RichTable.md');
  await writeFile(tableNotePath, [
    '# Rich Table',
    '',
    '| Feature | Links |',
    '| --- | --- |',
    `| **bold** *italic* ~~strike~~ \`code\` | [Health](${externalUrl}) [Bad](javascript:alert(1)) |`,
    `| [[TargetDoc]] | [Maya Lin](outpost-item://contact/${contact.id}) |`,
  ].join('\n'));
  await post(context, origin, '/drive/rescan');

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/notes');
  await page.getByRole('link', { name: 'RichTable', exact: true }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const table = editor.getByRole('table');
  await expect(table).toBeVisible();

  const cellAt = (row: number, col: number) =>
    (row === 0
      ? table.locator('thead tr').nth(0).locator('th').nth(col)
      : table.locator('tbody tr').nth(row - 1).locator('td').nth(col)
    ).locator('.cm-table-cell-editor');

  // 1. Unfocused cells render styled strong/em/del/code (no raw syntax visible).
  const styleCell = cellAt(1, 0);
  await expect(styleCell.locator('strong')).toHaveText('bold');
  await expect(styleCell.locator('em')).toHaveText('italic');
  await expect(styleCell.locator('del')).toHaveText('strike');
  await expect(styleCell.locator('code')).toHaveText('code');
  await expect(styleCell).not.toContainText('**bold**');

  // 2. External link renders clickable with target=_blank + noopener,noreferrer; dangerous scheme is inert.
  const linkCell = cellAt(1, 1);
  const extLink = linkCell.getByRole('link', { name: 'Health' });
  await expect(extLink).toBeVisible();
  await expect(extLink).toHaveAttribute('href', externalUrl);
  await expect(extLink).toHaveAttribute('target', '_blank');
  await expect(extLink).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(linkCell.getByRole('link', { name: 'Bad' })).toHaveCount(0);

  // Clicking the external link opens it in a new tab with no opener and does NOT switch the cell to raw syntax.
  const [popup] = await Promise.all([
    context.waitForEvent('page'),
    extLink.click(),
  ]);
  await popup.waitForLoadState('domcontentloaded');
  expect(popup.url()).toBe(externalUrl);
  expect(await popup.evaluate(() => window.opener)).toBeNull();
  await popup.close();
  await expect(linkCell).toHaveAttribute('data-editing', 'false');

  // 3. Clicking the formatted cell reveals raw Markdown ONLY in that active cell; Tab restores styled preview immediately.
  await styleCell.click();
  await expect(styleCell).toBeFocused();
  await expect(styleCell).toHaveAttribute('data-editing', 'true');
  await expect(styleCell).toHaveText('**bold** *italic* ~~strike~~ `code`');
  await expect(styleCell.locator('strong')).toHaveCount(0);
  // Neighbor cell stays in styled preview while (1, 0) is edited.
  await expect(linkCell.getByRole('link', { name: 'Health' })).toBeVisible();

  await page.keyboard.press('Tab');
  await expect(linkCell).toBeFocused();
  await expect(styleCell).toHaveAttribute('data-editing', 'false');
  await expect(styleCell.locator('strong')).toHaveText('bold');
  await expect(linkCell).toHaveText(`[Health](${externalUrl}) [Bad](javascript:alert(1))`);

  // Blur out of the table so all cells return to styled preview.
  await page.keyboard.press('Escape');
  await expect(linkCell.getByRole('link', { name: 'Health' })).toBeVisible();

  // 4. Clicking [[TargetDoc]] wikilink inside an unfocused cell navigates to TargetDoc.
  const wikiButton = cellAt(2, 0).getByRole('button', { name: 'TargetDoc' });
  await expect(wikiButton).toBeVisible();
  await wikiButton.click();
  await expect(editor).toContainText('Arrived from table wikilink.');

  // 5. Return to RichTable and click the @ outpost-item:// Item Link (with kind icon) to navigate to Contact.
  await page.getByRole('link', { name: 'RichTable', exact: true }).click();
  await expect(table).toBeVisible();
  const itemButton = cellAt(2, 1).getByRole('button', { name: 'Maya Lin' });
  await expect(itemButton).toBeVisible();
  await expect(itemButton.locator('svg[data-item-icon="contact"]')).toBeVisible();
  await itemButton.click();
  await expect(page).toHaveURL(/\/contacts/);
  await expect(page.getByRole('button', { name: 'maya@example.test' })).toBeVisible();

  // 5b. Typing @ inside an editable table cell opens the Item Link picker right beside the cell and inserts a clickable chip.
  await page.goto('/notes');
  await page.getByRole('link', { name: 'RichTable', exact: true }).click();
  await expect(table).toBeVisible();
  await cellAt(2, 1).click();
  await page.keyboard.press('Tab'); // appends row 3 and focuses (3, 0)
  const newCell = cellAt(3, 0);
  await expect(newCell).toBeFocused();
  await page.keyboard.type('@Maya');
  const cellPicker = page.getByTestId('table-cell-item-link-picker');
  await expect(cellPicker).toBeVisible();
  await expect(cellPicker.getByRole('option', { name: /Maya Lin/ })).toBeVisible();
  await expect(newCell).toHaveAttribute('aria-expanded', 'true');
  await expect(newCell).toHaveAttribute('aria-controls', /.+/);
  await expect(newCell).toHaveAttribute('aria-activedescendant', /.+/);
  // Picker must be anchored near the active cell (not shifted off by container-type: inline-size).
  const cellBox = await newCell.boundingBox();
  const pickerBox = await cellPicker.boundingBox();
  expect(cellBox).not.toBeNull();
  expect(pickerBox).not.toBeNull();
  expect(Math.abs(pickerBox!.x - cellBox!.x)).toBeLessThan(260);
  expect(pickerBox!.y).toBeGreaterThanOrEqual(cellBox!.y - pickerBox!.height - 24);
  expect(pickerBox!.y).toBeLessThanOrEqual(cellBox!.y + cellBox!.height + 24);
  await page.keyboard.press('Enter');
  await expect(cellPicker).toHaveCount(0);
  await expect(newCell).toContainText(`[Maya Lin](outpost-item://contact/${contact.id})`);
  await page.keyboard.press('Escape');
  await expect(newCell.getByRole('button', { name: 'Maya Lin' })).toBeVisible();

  // 5c. Clicking the Formatting Bar @ button while inside a table cell also opens the cell picker and inserts a chip.
  const secondCell = cellAt(3, 1);
  await secondCell.click();
  await expect(secondCell).toBeFocused();
  const barItemLinkBtn = page.getByTestId('notes-format-bar').getByRole('button', { name: 'Link Outpost item', exact: true });
  await barItemLinkBtn.click();
  await page.keyboard.type('Maya');
  await expect(cellPicker).toBeVisible();
  await expect(cellPicker.getByRole('option', { name: /Maya Lin/ })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(cellPicker).toHaveCount(0);
  await expect(secondCell).toContainText(`[Maya Lin](outpost-item://contact/${contact.id})`);
  await page.keyboard.press('Escape');
  await expect(secondCell.getByRole('button', { name: 'Maya Lin' })).toBeVisible();
  // Wait for autosave to flush before reloading in read-only mode so no unsaved draft carries over.
  await expect.poll(() => readFile(tableNotePath, 'utf8')).toContain(
    `| [Maya Lin](outpost-item://contact/${contact.id}) | [Maya Lin](outpost-item://contact/${contact.id}) |`,
  );

  // 6. In a read-only Workspace, structural controls stay hidden while links inside cells remain clickable.
  await page.route('**/api/v1/me/capabilities', async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      features: { drive_write: boolean };
      drive: { read_only: boolean; can_delete: boolean };
    };
    body.features.drive_write = false;
    body.drive.read_only = true;
    body.drive.can_delete = false;
    await route.fulfill({ response, json: body });
  });

  await page.goto('/notes');
  await page.getByRole('link', { name: 'RichTable', exact: true }).click();
  const roWidget = editor.getByTestId('styled-table-editor');
  await expect(roWidget).toHaveAttribute('data-readonly', 'true');
  await expect(roWidget.getByTestId('table-controls')).toHaveCount(0);
  const roWikiBtn = roWidget.locator('tbody tr').nth(1).locator('td').nth(0).getByRole('button', { name: 'TargetDoc' });
  await expect(roWikiBtn).toBeVisible();
  await roWikiBtn.click();
  await expect(editor).toContainText('Arrived from table wikilink.');
});

test('Formatting Bar formats active Styled table cells, inserts Horizontal rule below the table, and disables block/item-link controls', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'TableFormatBar.md');
  const initialTable = [
    '| Topic | Details |',
    '| --- | --- |',
    '| Alpha | Beta |',
    '| Gamma | Delta |',
  ].join('\n');
  await writeFile(path, initialTable);
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await post(context, origin, '/drive/rescan');

  await page.goto('/notes');
  await page.getByRole('link', { name: 'TableFormatBar', exact: true }).click();
  const editor = page.getByTestId('markdown-editor');
  const table = editor.getByTestId('styled-table-editor');
  await expect(table).toBeVisible();

  const formatBar = page.getByTestId('notes-format-bar');
  const textStyleBtn = formatBar.getByRole('button', { name: 'Text style', exact: true });
  const boldBtn = formatBar.getByRole('button', { name: 'Bold', exact: true });
  const italicBtn = formatBar.getByRole('button', { name: 'Italic', exact: true });
  const checklistBtn = formatBar.getByRole('button', { name: 'Checklist', exact: true });
  const linkBtn = formatBar.getByRole('button', { name: 'Link', exact: true });
  const itemLinkBtn = formatBar.getByRole('button', { name: 'Link Outpost item', exact: true });
  const tableBtn = formatBar.getByRole('button', { name: 'Table', exact: true });
  const hrBtn = formatBar.getByRole('button', { name: 'Horizontal rule', exact: true });

  const cellAt = (row: number, col: number) =>
    row === 0
      ? table.locator('thead tr').first().locator('th').nth(col).locator('.cm-table-cell-editor')
      : table.locator('tbody tr').nth(row - 1).locator('td').nth(col).locator('.cm-table-cell-editor');

  // 1. A table at the very top of a note places controls below and floating controls never shift table height/top.
  const inactiveBox = await table.boundingBox();
  expect(inactiveBox).not.toBeNull();
  await expect(table).toHaveAttribute('data-controls-placement', 'below');

  // Focusing a table cell disables Text style and Checklist while keeping Bold, Italic, Link, @, Table, and HR enabled.
  const alphaCell = cellAt(1, 0);
  await alphaCell.click();
  await expect(alphaCell).toBeFocused();
  const activeBox = await table.boundingBox();
  expect(activeBox).not.toBeNull();
  expect(Math.abs(activeBox!.y - inactiveBox!.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(activeBox!.height - inactiveBox!.height)).toBeLessThanOrEqual(1);
  await expect(textStyleBtn).toBeDisabled();
  await expect(checklistBtn).toBeDisabled();
  await expect(itemLinkBtn).toBeEnabled();
  await expect(boldBtn).toBeEnabled();
  await expect(italicBtn).toBeEnabled();
  await expect(linkBtn).toBeEnabled();
  await expect(tableBtn).toBeEnabled();
  await expect(hrBtn).toBeEnabled();

  // 2. Bold wraps the active cell's selection, keeps focus in the cell, and undoes cleanly in one step.
  await page.keyboard.press('ControlOrMeta+a');
  await boldBtn.click();
  await expect(alphaCell).toBeFocused();
  await expect(alphaCell).toHaveText('**Alpha**');

  await page.keyboard.press('ControlOrMeta+z');
  await expect(alphaCell).toBeFocused();
  await expect(alphaCell).toHaveText('Alpha');

  await page.keyboard.press('ControlOrMeta+a');
  await boldBtn.click();
  await expect(alphaCell).toHaveText('**Alpha**');

  // 3. Italic wraps the active cell's selection while keeping focus in the cell (and previous cell renders styled <strong>).
  await page.keyboard.press('Tab');
  const betaCell = cellAt(1, 1);
  await expect(betaCell).toBeFocused();
  await expect(alphaCell.locator('strong')).toHaveText('Alpha');

  await page.keyboard.press('ControlOrMeta+a');
  await italicBtn.click();
  await expect(betaCell).toBeFocused();
  await expect(betaCell).toHaveText('*Beta*');

  // 4. Link wraps the active cell's selection and selects https:// so typing replaces the URL in place.
  await page.keyboard.press('Tab');
  const gammaCell = cellAt(2, 0);
  await expect(gammaCell).toBeFocused();
  await expect(betaCell.locator('em')).toHaveText('Beta');

  await page.keyboard.press('ControlOrMeta+a');
  await linkBtn.click();
  await expect(gammaCell).toBeFocused();
  await expect(gammaCell).toHaveText('[Gamma](https://)');
  await page.keyboard.type('https://outpost.example');
  await expect(gammaCell).toHaveText('[Gamma](https://outpost.example)');

  // 5. Horizontal rule flushes the cell, inserts --- cleanly below the table, moves focus to prose, and re-enables block controls.
  await page.keyboard.press('Tab');
  const deltaCell = cellAt(2, 1);
  await expect(deltaCell).toBeFocused();
  await expect(gammaCell.getByRole('link', { name: 'Gamma' })).toHaveAttribute('href', 'https://outpost.example/');

  await hrBtn.click();
  await expect(textStyleBtn).toBeEnabled();
  await expect(checklistBtn).toBeEnabled();
  await expect(itemLinkBtn).toBeEnabled();
  await expect(editor.locator('.cm-styled-divider')).toHaveCount(1);
  await page.keyboard.type('After divider');

  const expectedMarkdown = [
    '| Topic | Details |',
    '| --- | --- |',
    '| **Alpha** | *Beta* |',
    '| [Gamma](https://outpost.example) | Delta |',
    '',
    '---',
    '',
    'After divider',
  ].join('\n');
  await expect.poll(() => readFile(path, 'utf8')).toBe(expectedMarkdown);

  // Verify exact clean Markdown in Raw mode as well (no corrupted table pipes).
  await page.getByRole('button', { name: 'Raw', exact: true }).click();
  await expect(editor).toHaveAttribute('data-mode', 'raw');
  const rawLines = await editor.locator('.cm-line').allTextContents();
  expect(rawLines.map((line) => line.replace(/\u200B/g, ''))).toEqual(expectedMarkdown.split('\n'));
});
