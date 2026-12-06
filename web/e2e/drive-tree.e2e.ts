import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { admin, driveMenuItem, expect, post, test } from './instance';

/**
 * Fires a dragstart on `source` and dragover on `target` to check whether
 * `target` lights up as a valid drop target (`data-drive-drop="true"`), then
 * cleanly ends the drag without dropping.
 */
async function checkDropHighlight(page: Page, source: Locator, target: Locator): Promise<string | null> {
  const transfer = await page.evaluateHandle(() => new DataTransfer());
  try {
    await source.dispatchEvent('dragstart', { dataTransfer: transfer });
    await target.dispatchEvent('dragover', { dataTransfer: transfer });
    const value = await target.getAttribute('data-drive-drop');
    await target.dispatchEvent('dragleave', { dataTransfer: transfer });
    await source.dispatchEvent('dragend', { dataTransfer: transfer });
    return value;
  } finally {
    await transfer.dispose();
  }
}

test.describe('Drive sidebar folder tree', () => {
  test.use({ driveSeed: admin });

  test('removes sidebar storage usage, lazy-loads the collapsible My files folder tree, highlights active folders, and updates on folder mutations', async ({ page, context, origin, dataDir }) => {
    const rootDir = join(dataDir, 'storage', 'users', 'drive-smoke');
    await mkdir(join(rootDir, 'Files', 'Reports', 'Q1', 'Final'), { recursive: true });
    await writeFile(join(rootDir, 'Files', 'Reports', 'Q1', 'Final', 'Plan.txt'), 'plan');

    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

    const folderTreeRequests: Array<string | null> = [];
    page.on('request', (request) => {
      if (request.method() !== 'GET') return;
      const url = new URL(request.url());
      if (url.pathname === '/api/v1/drive/items' && url.searchParams.get('folders_only') === 'true') {
        folderTreeRequests.push(url.searchParams.get('parent_id'));
      }
    });

    await page.goto('/drive');

    // Storage usage and category breakdowns are removed from the Drive sidebar.
    await expect(page.getByTestId('drive-storage-usage')).toHaveCount(0);
    await expect(page.locator('#pillar-sidebar').getByText('Usage by category')).toHaveCount(0);

    // Collapsible My files folder tree loads top-level folders only (lazy-loading subfolders).
    const tree = page.getByTestId('drive-folder-tree');
    await expect(tree).toBeVisible();
    const sectionToggle = tree.getByRole('button', { name: 'My files', exact: true });
    await expect(sectionToggle).toHaveAttribute('aria-expanded', 'true');
    for (const name of ['Files', 'Music', 'Photos', 'Videos']) {
      await expect(tree.getByRole('link', { name, exact: true })).toBeVisible();
    }
    await expect(tree.getByRole('link', { name: 'Reports', exact: true })).toHaveCount(0);
    // Only the root folders_only request ran; no subfolder parent_id was eagerly fetched.
    expect(folderTreeRequests.some((parentID) => parentID === null)).toBe(true);
    expect(folderTreeRequests.filter((parentID) => parentID !== null)).toEqual([]);

    // Collapsing and expanding the My files section hides and restores the tree.
    await sectionToggle.click();
    await expect(sectionToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(tree.getByRole('link', { name: 'Files', exact: true })).toHaveCount(0);
    await sectionToggle.click();
    await expect(sectionToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(tree.getByRole('link', { name: 'Files', exact: true })).toBeVisible();

    // Expanding Files lazy-loads its subfolders on demand (and only Files, not deeper descendants or siblings).
    const filesHref = await tree.getByRole('link', { name: 'Files', exact: true }).getAttribute('href');
    const filesID = new URL(filesHref!, origin).searchParams.get('folder');
    await tree.getByRole('button', { name: 'Expand Files', exact: true }).click();
    await expect(tree.getByRole('button', { name: 'Collapse Files', exact: true })).toHaveAttribute('aria-expanded', 'true');
    const reportsLink = tree.getByRole('link', { name: 'Reports', exact: true });
    await expect(reportsLink).toBeVisible();
    expect([...new Set(folderTreeRequests.filter((parentID) => parentID !== null))]).toEqual([filesID]);

    // Clicking a folder in the tree navigates cleanly and highlights it as active.
    await reportsLink.click();
    await expect(page.getByRole('table', { name: 'Reports list' })).toBeVisible();
    await expect(reportsLink).toHaveAttribute('aria-current', 'page');
    await expect(tree.getByRole('link', { name: 'Files', exact: true })).not.toHaveAttribute('aria-current', 'page');

    // Navigating deeper via the tree highlights the active descendant; collapsing an ancestor marks it as location.
    await tree.getByRole('button', { name: 'Expand Reports', exact: true }).click();
    const q1Link = tree.getByRole('link', { name: 'Q1', exact: true });
    await expect(q1Link).toBeVisible();
    await q1Link.click();
    await expect(page.getByRole('table', { name: 'Q1 list' })).toBeVisible();
    await expect(q1Link).toHaveAttribute('aria-current', 'page');

    await tree.getByRole('button', { name: 'Collapse Files', exact: true }).click();
    await expect(q1Link).toHaveCount(0);
    await expect(tree.getByRole('link', { name: 'Files', exact: true })).toHaveAttribute('aria-current', 'location');

    // Clicking another folder in the tree navigates there cleanly.
    await tree.getByRole('link', { name: 'Files', exact: true }).click();
    await expect(page.getByRole('table', { name: 'Files list' })).toBeVisible();
    await expect(tree.getByRole('link', { name: 'Files', exact: true })).toHaveAttribute('aria-current', 'page');
    await tree.getByRole('button', { name: 'Expand Files', exact: true }).click();
    await expect(reportsLink).toBeVisible();

    // Folder creation, rename, and deletion keep the sidebar tree in sync.
    await (await driveMenuItem(page, 'New', 'New folder')).click();
    const nameInput = page.getByRole('textbox', { name: 'New folder name', exact: true });
    await nameInput.fill('Projects');
    await page.keyboard.press('Enter');
    await expect(nameInput).toBeHidden();
    const projectsTreeLink = tree.getByRole('link', { name: 'Projects', exact: true });
    await expect(projectsTreeLink).toBeVisible();

    const filesTable = page.getByRole('table', { name: 'Files list' });
    await filesTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'Projects', exact: true }) }).getByRole('cell').nth(1).click();
    await (await driveMenuItem(page, 'More', 'Rename')).click();
    const renameInput = filesTable.getByRole('textbox', { name: 'Rename Projects', exact: true });
    await renameInput.fill('Roadmap');
    await page.keyboard.press('Enter');
    await expect(renameInput).toBeHidden();
    await expect(projectsTreeLink).toHaveCount(0);
    const roadmapTreeLink = tree.getByRole('link', { name: 'Roadmap', exact: true });
    await expect(roadmapTreeLink).toBeVisible();

    await filesTable.getByRole('row').filter({ has: page.getByRole('link', { name: 'Roadmap', exact: true }) }).getByRole('cell').nth(1).click();
    await page.getByRole('group', { name: 'Selection actions' }).getByRole('button', { name: 'Move to Trash', exact: true }).click();
    await expect(roadmapTreeLink).toHaveCount(0);

    // Storage usage remains available in User Settings → Storage via the sidebar footer.
    await page.getByTestId('drive-settings-link').click();
    await expect(page).toHaveURL(origin + '/settings/storage');
    await expect(page.getByTestId('storage-settings')).toBeVisible();
    await expect(page.getByTestId('storage-total')).toBeVisible();
  });

  test('moves files and folders via sidebar tree drag-and-drop with highlight and invalid-drop guards, keeping row and breadcrumb drops working', async ({ page, context, origin, dataDir }) => {
    const rootDir = join(dataDir, 'storage', 'users', 'drive-smoke');
    await mkdir(join(rootDir, 'Files', 'Reports', 'Q1'), { recursive: true });
    await writeFile(join(rootDir, 'Files', 'Reports', 'Notes.md'), '# Notes');

    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await expect.poll(async () => {
      const recent = await context.request.get(origin + '/api/v1/drive/items', { params: { view: 'recent' } });
      return recent.ok() ? ((await recent.json()) as { items: { name: string }[] }).items.map(({ name }) => name) : [];
    }).toContain('Notes.md');
    await page.goto('/drive');

    const tree = page.getByTestId('drive-folder-tree');
    const treeRow = (name: string) => tree.locator('.drive-tree-row').filter({ has: page.getByRole('link', { name, exact: true }) });
    const table = (name: string) => page.getByRole('table', { name: name + ' list' });
    const tableRow = (folder: string, name: string) => table(folder).locator('tr').filter({ has: page.getByRole('link', { name, exact: true }) });

    // Open Files → Reports via the tree so ancestors are expanded.
    await tree.getByRole('button', { name: 'Expand Files', exact: true }).click();
    await tree.getByRole('link', { name: 'Reports', exact: true }).click();
    const reportsTable = table('Reports');
    await expect(reportsTable.getByRole('link', { name: 'Budget [draft].txt', exact: true })).toBeVisible();
    await expect(reportsTable.getByRole('link', { name: 'Notes.md', exact: true })).toBeVisible();

    // Dragging a file over a valid sidebar tree folder shows the drop highlight, and dropping moves it.
    const budgetRow = tableRow('Reports', 'Budget [draft].txt');
    const musicTreeRow = treeRow('Music');
    expect(await checkDropHighlight(page, budgetRow, musicTreeRow)).toBe('true');

    await reportsTable.getByRole('link', { name: 'Budget [draft].txt', exact: true }).dragTo(musicTreeRow);
    await expect(reportsTable.getByRole('link', { name: 'Budget [draft].txt', exact: true })).toHaveCount(0);

    // Dragging a Markdown file by its name onto a sidebar tree folder moves it cleanly too.
    await reportsTable.getByRole('link', { name: 'Notes.md', exact: true }).dragTo(treeRow('Photos'));
    await expect(reportsTable.getByRole('link', { name: 'Notes.md', exact: true })).toHaveCount(0);

    // Dragging a subfolder onto a folder in the sidebar tree moves it and updates the tree.
    await reportsTable.getByRole('link', { name: 'Q1', exact: true }).dragTo(musicTreeRow);
    await expect(reportsTable.getByRole('link', { name: 'Q1', exact: true })).toHaveCount(0);

    // Verify the moved file and folder arrived in Music, then drag Q1 from the tree into Photos.
    await tree.getByRole('link', { name: 'Music', exact: true }).click();
    const musicTable = table('Music');
    await expect(musicTable.getByRole('link', { name: 'Budget [draft].txt', exact: true })).toBeVisible();
    await expect(musicTable.getByRole('link', { name: 'Q1', exact: true })).toBeVisible();
    await tree.getByRole('button', { name: 'Expand Music', exact: true }).click();
    await expect(tree.getByRole('link', { name: 'Q1', exact: true })).toBeVisible();

    const photosTreeRow = treeRow('Photos');
    expect(await checkDropHighlight(page, treeRow('Q1'), photosTreeRow)).toBe('true');
    await treeRow('Q1').dragTo(photosTreeRow);
    await expect(musicTable.getByRole('link', { name: 'Q1', exact: true })).toHaveCount(0);
    await tree.getByRole('button', { name: 'Expand Photos', exact: true }).click();
    await expect(tree.getByRole('link', { name: 'Q1', exact: true })).toBeVisible();

    // Verify invalid-drop guards on the sidebar tree:
    // 1) Dropping a folder into itself is rejected (no highlight, no move).
    // 2) Dropping a folder into its own descendant is rejected (no highlight, no move).
    // 3) Dropping a root folder onto the My files root header (its current parent) is rejected.
    await page.getByRole('navigation', { name: 'Drive views' }).getByRole('link', { name: 'All files', exact: true }).click();
    const rootTable = table('All files');
    await expect(rootTable.getByRole('link', { name: 'Files', exact: true })).toBeVisible();
    const filesTableRow = tableRow('All files', 'Files');
    const filesTreeRow = treeRow('Files');
    const reportsTreeRow = treeRow('Reports');
    const myFilesHead = tree.locator('.drive-tree-section-head');

    expect(await checkDropHighlight(page, filesTableRow, filesTreeRow)).toBeNull();
    expect(await checkDropHighlight(page, filesTableRow, reportsTreeRow)).toBeNull();
    expect(await checkDropHighlight(page, filesTableRow, myFilesHead)).toBeNull();
    expect(await checkDropHighlight(page, filesTreeRow, reportsTreeRow)).toBeNull();

    await filesTableRow.dragTo(filesTreeRow);
    await filesTableRow.dragTo(reportsTreeRow);
    await expect(rootTable.getByRole('link', { name: 'Files', exact: true })).toBeVisible();
    await expect(tree.getByRole('link', { name: 'Reports', exact: true })).toBeVisible();

    // 4) Dropping a folder into its current parent in the tree is rejected.
    await tree.getByRole('link', { name: 'Files', exact: true }).click();
    const filesTable = table('Files');
    const reportsTableRow = tableRow('Files', 'Reports');
    expect(await checkDropHighlight(page, reportsTableRow, filesTreeRow)).toBeNull();
    await reportsTableRow.dragTo(filesTreeRow);
    await expect(filesTable.getByRole('link', { name: 'Reports', exact: true })).toBeVisible();

    // Existing breadcrumb and folder-row drag-and-drop continues working alongside tree drops.
    await tree.getByRole('link', { name: 'Reports', exact: true }).click();
    const breadcrumbs = page.getByRole('navigation', { name: 'Drive breadcrumbs' });
    await reportsTable.getByRole('link', { name: 'Summary.txt', exact: true }).dragTo(breadcrumbs.getByRole('link', { name: 'Files', exact: true }));
    await expect(reportsTable.getByRole('link', { name: 'Summary.txt', exact: true })).toHaveCount(0);

    await breadcrumbs.getByRole('link', { name: 'Files', exact: true }).click();
    await expect(filesTable.getByRole('link', { name: 'Summary.txt', exact: true })).toBeVisible();
    await filesTable.getByRole('link', { name: 'Summary.txt', exact: true }).dragTo(filesTable.getByRole('link', { name: 'Reports', exact: true }));
    await expect(filesTable.getByRole('link', { name: 'Summary.txt', exact: true })).toHaveCount(0);

    await filesTable.getByRole('link', { name: 'Reports', exact: true }).click();
    await expect(reportsTable.getByRole('link', { name: 'Summary.txt', exact: true })).toBeVisible();

    // Dropping a nested file onto the My files root header moves it to Workspace root.
    const summaryRow = tableRow('Reports', 'Summary.txt');
    expect(await checkDropHighlight(page, summaryRow, myFilesHead)).toBe('true');
    await reportsTable.getByRole('link', { name: 'Summary.txt', exact: true }).dragTo(myFilesHead);
    await expect(reportsTable.getByRole('link', { name: 'Summary.txt', exact: true })).toHaveCount(0);

    await page.getByRole('navigation', { name: 'Drive views' }).getByRole('link', { name: 'All files', exact: true }).click();
    await expect(rootTable.getByRole('link', { name: 'Summary.txt', exact: true })).toBeVisible();
  });
});
