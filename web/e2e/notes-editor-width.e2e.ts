import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator } from '@playwright/test';
import { admin, expect, post, setPreferences, test } from './instance';
import { expectAppearanceInPage, setAppearanceInPage } from './surface-helpers';

const LONG_BODY =
  '# Width Check\n\n' +
  'Outpost renders calm reading columns across Notes, standalone Drive Markdown files, and the full-pane Scratchpad. ' +
  'Switching between Standard, Wide, and Full width updates the column immediately and keeps comfortable side gutters even on ultrawide monitors.\n\n' +
  '| Column 1 | Column 2 | Column 3 |\n' +
  '| --- | --- | --- |\n' +
  '| First long cell that should wrap inside the selected editor width | Second long cell with plenty of prose so it never runs past the column | Third cell wrapping cleanly |\n';

async function measureColumn(column: Locator) {
  return column.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const surface = el.closest('.notes-editor-surface');
    const surfaceRect = surface ? surface.getBoundingClientRect() : rect;
    const style = getComputedStyle(el);
    return {
      width: rect.width,
      left: rect.left,
      right: rect.right,
      surfaceLeft: surfaceRect.left,
      surfaceRight: surfaceRect.right,
      paddingLeft: parseFloat(style.paddingLeft),
      paddingRight: parseFloat(style.paddingRight),
      docScrollWidth: document.documentElement.scrollWidth,
      docClientWidth: document.documentElement.clientWidth,
    };
  });
}

test.describe('Notes editor width preference', () => {
  test.use({ driveSeed: admin });

  test('switches Standard, Wide, and Full width via View Options and Settings across Notes, Scratchpad, Drive Markdown, surfaces, Workbench, and mobile', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const userRoot = join(dataDir, 'storage', 'users', 'drive-smoke');
    await mkdir(join(userRoot, 'Notes'), { recursive: true });
    await mkdir(join(userRoot, 'Documents'), { recursive: true });
    await writeFile(join(userRoot, 'Notes', 'WidthDemo.md'), LONG_BODY);
    await writeFile(join(userRoot, 'Documents', 'Standalone.md'), LONG_BODY);
    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    await post(context, origin, '/drive/rescan');

    // Use a wide desktop viewport so Standard (~70ch), Wide (~96ch), and Full width are clearly distinct.
    await page.setViewportSize({ width: 1680, height: 900 });
    await page.goto('/notes');

    const list = page.getByRole('navigation', { name: 'Notes list' });
    await list.getByRole('link', { name: /^WidthDemo/ }).click();
    const editorPane = page.getByTestId('note-editor-pane');
    const editorColumn = editorPane.locator('.notes-editor-column');
    await expect(editorColumn).toBeVisible();
    await expect(editorColumn).toHaveAttribute('data-editor-width', 'standard');

    const standardBox = await measureColumn(editorColumn);
    const styledTable = editorPane.getByTestId('styled-table-editor');
    await expect(styledTable).toBeVisible();
    const standardTableBox = await styledTable.boundingBox();
    expect(standardTableBox).not.toBeNull();
    expect(standardTableBox!.x + standardTableBox!.width).toBeLessThanOrEqual(
      standardBox.right + 1,
    );

    // Switch to Wide from Notes' View Options menu.
    const viewMenuButton = page.getByTestId('notes-view-menu');
    await viewMenuButton.click();
    const widthGroup = page.getByRole('group', { name: 'Editor width' });
    await expect(widthGroup.getByRole('menuitemradio', { name: 'Standard' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await widthGroup.getByRole('menuitemradio', { name: 'Wide' }).click();
    await expect(editorColumn).toHaveAttribute('data-editor-width', 'wide');

    const wideBox = await measureColumn(editorColumn);
    expect(wideBox.width).toBeGreaterThan(standardBox.width + 80);
    const wideTableBox = await styledTable.boundingBox();
    expect(wideTableBox).not.toBeNull();
    expect(wideTableBox!.x + wideTableBox!.width).toBeLessThanOrEqual(wideBox.right + 1);
    expect(wideTableBox!.width).toBeGreaterThan(standardTableBox!.width + 40);

    // Persists across reload.
    await page.reload();
    await expect(editorColumn).toHaveAttribute('data-editor-width', 'wide');
    await viewMenuButton.click();
    await expect(
      page
        .getByRole('group', { name: 'Editor width' })
        .getByRole('menuitemradio', { name: 'Wide' }),
    ).toHaveAttribute('aria-checked', 'true');

    // Switch to Full width from View Options and verify comfortable gutters on an ultrawide viewport.
    await page
      .getByRole('group', { name: 'Editor width' })
      .getByRole('menuitemradio', { name: 'Full width' })
      .click();
    await expect(editorColumn).toHaveAttribute('data-editor-width', 'full');

    const fullBox = await measureColumn(editorColumn);
    expect(fullBox.width).toBeGreaterThan(wideBox.width + 20);
    expect(fullBox.paddingLeft).toBeGreaterThanOrEqual(20);
    expect(fullBox.paddingRight).toBeGreaterThanOrEqual(20);
    const fullTableBox = await styledTable.boundingBox();
    expect(fullTableBox).not.toBeNull();
    expect(fullTableBox!.x + fullTableBox!.width).toBeLessThanOrEqual(fullBox.right + 1);

    await page.setViewportSize({ width: 2200, height: 900 });
    const ultrawideBox = await measureColumn(editorColumn);
    expect(ultrawideBox.width).toBeGreaterThan(fullBox.width + 200);
    expect(ultrawideBox.paddingLeft).toBeGreaterThanOrEqual(32);
    expect(ultrawideBox.paddingRight).toBeGreaterThanOrEqual(32);
    expect(ultrawideBox.left).toBeGreaterThanOrEqual(ultrawideBox.surfaceLeft - 1);
    expect(ultrawideBox.right).toBeLessThanOrEqual(ultrawideBox.surfaceRight + 1);
    expect(ultrawideBox.docScrollWidth).toBeLessThanOrEqual(ultrawideBox.docClientWidth);
    await page.setViewportSize({ width: 1680, height: 900 });

    // Full-pane Scratchpad applies the selected width and updates immediately via View Options.
    const tree = page.getByRole('navigation', { name: 'Note Folders' });
    await tree.getByRole('button', { name: 'Scratchpad' }).click();
    const scratchpadColumn = page
      .getByTestId('notes-scratchpad-pane')
      .locator('.notes-editor-column');
    await expect(scratchpadColumn).toBeVisible();
    await expect(scratchpadColumn).toHaveAttribute('data-editor-width', 'full');

    await viewMenuButton.click();
    await page
      .getByRole('group', { name: 'Editor width' })
      .getByRole('menuitemradio', { name: 'Wide' })
      .click();
    await expect(scratchpadColumn).toHaveAttribute('data-editor-width', 'wide');

    // Standalone Drive Markdown (outside Notes/) also receives notes_editor_width.
    await page.goto('/drive');
    await page.getByTestId('drive-folder-tree').getByRole('link', { name: 'Documents' }).click();
    await page.getByRole('link', { name: 'Standalone.md' }).click();
    const driveEditorColumn = page.getByTestId('note-editor-pane').locator('.notes-editor-column');
    await expect(driveEditorColumn).toBeVisible();
    await expect(driveEditorColumn).toHaveAttribute('data-editor-width', 'wide');

    // User Settings -> Notes exposes the Editor width select with the standard "Saved" indicator and persists across reload.
    await page.goto('/settings/notes');
    const editorWidthSelect = page.getByLabel('Editor width');
    await expect(editorWidthSelect).toHaveValue('wide');

    const editorField = page.locator('#notes-editor-width');
    await editorWidthSelect.selectOption('full');
    await expect(editorField.getByText('Saved')).toBeVisible();

    await page.reload();
    await expect(page.getByLabel('Editor width')).toHaveValue('full');

    // Verify all three Surface styles render cleanly in both light and dark modes with full width.
    await page.goto('/notes');
    await list.getByRole('link', { name: /^WidthDemo/ }).click();
    await expect(editorColumn).toHaveAttribute('data-editor-width', 'full');

    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      for (const mode of ['light', 'dark'] as const) {
        await setAppearanceInPage(page, { surface, mode });
        await expect(editorColumn).toHaveAttribute('data-editor-width', 'full');
        const box = await measureColumn(editorColumn);
        expect(box.paddingLeft).toBeGreaterThanOrEqual(20);
        expect(box.paddingRight).toBeGreaterThanOrEqual(20);
        expect(box.docScrollWidth).toBeLessThanOrEqual(box.docClientWidth);
        await expectAppearanceInPage(page, { surface, mode });
      }
    }

    // Restore persisted server appearance before measuring Workbench across a preference save.
    await page.reload();
    await expect(editorColumn).toHaveAttribute('data-editor-width', 'full');

    // Workbench Scratchpad drawer stays unaffected when switching between Full width and Standard.
    await page.getByTestId('workbench-toggle').click();
    await expect(page.getByTestId('workbench-drawer')).toBeVisible();
    await page.getByTestId('workbench-tab-scratchpad').click();
    const workbenchEditor = page.getByTestId('workbench-scratchpad-editor');
    await expect(workbenchEditor).toBeVisible();
    const workbenchWidthAtFull = Math.round((await workbenchEditor.boundingBox())?.width ?? 0);
    expect(workbenchWidthAtFull).toBeGreaterThan(200);

    await viewMenuButton.click();
    await page
      .getByRole('group', { name: 'Editor width' })
      .getByRole('menuitemradio', { name: 'Standard' })
      .click();
    await expect(editorColumn).toHaveAttribute('data-editor-width', 'standard');
    const workbenchWidthAtStandard = Math.round((await workbenchEditor.boundingBox())?.width ?? 0);
    expect(workbenchWidthAtStandard).toBe(workbenchWidthAtFull);
    await page.getByTestId('workbench-toggle').click();

    // Narrow mobile viewport: Standard, Wide, and Full width are visual no-ops with identical column width & padding.
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileBoxes: Array<{ width: number; paddingLeft: number; paddingRight: number }> = [];
    for (const width of ['standard', 'wide', 'full'] as const) {
      await setPreferences(context, origin, { notes_editor_width: width });
      await page.reload();
      await expect(editorColumn).toBeVisible();
      await expect(editorColumn).toHaveAttribute('data-editor-width', width);
      const box = await measureColumn(editorColumn);
      expect(box.width).toBeGreaterThan(300);
      expect(box.docScrollWidth).toBeLessThanOrEqual(box.docClientWidth);
      mobileBoxes.push({
        width: Math.round(box.width),
        paddingLeft: box.paddingLeft,
        paddingRight: box.paddingRight,
      });
    }
    expect(mobileBoxes[1]).toEqual(mobileBoxes[0]);
    expect(mobileBoxes[2]).toEqual(mobileBoxes[0]);

    // Switch back to Standard from Settings and verify Notes reflects it.
    await page.setViewportSize({ width: 1680, height: 900 });
    await page.goto('/settings/notes');
    await page.getByLabel('Editor width').selectOption('standard');
    await expect(page.locator('#notes-editor-width').getByText('Saved')).toBeVisible();
    await page.goto('/notes');
    await expect(
      page.getByTestId('note-editor-pane').locator('.notes-editor-column'),
    ).toHaveAttribute('data-editor-width', 'standard');
  });
});
