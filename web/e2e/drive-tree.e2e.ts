import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { admin, driveMenuItem, expect, post, test, visibleApp } from './instance';

/**
 * Fires a dragstart on `source` and dragover on `target` to check whether
 * `target` lights up as a valid drop target (`data-drive-drop="true"`), then
 * cleanly ends the drag without dropping.
 */
async function checkDropHighlight(
  page: Page,
  source: Locator,
  target: Locator,
): Promise<string | null> {
  const transfer = await page.evaluateHandle(() => new DataTransfer());
  try {
    await source.dispatchEvent('dragstart', { dataTransfer: transfer });
    await target.dispatchEvent('dragover', { dataTransfer: transfer });
    // React 19 schedules continuous `dragover` state updates asynchronously;
    // wait for the browser paint commit before reading the DOM attribute.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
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

  test('removes sidebar storage usage, lazy-loads the collapsible My files folder tree, highlights active folders, and updates on folder mutations', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const rootDir = join(dataDir, 'storage', 'users', 'drive-smoke');
    await mkdir(join(rootDir, 'Files', 'Reports', 'Q1', 'Final'), { recursive: true });
    await writeFile(join(rootDir, 'Files', 'Reports', 'Q1', 'Final', 'Plan.txt'), 'plan');

    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });

    // Keep recursive background tree prewarm and background warmup fetches out of
    // this lazy per-branch expansion assertion.
    await page.route(
      (url) =>
        url.pathname === '/api/v1/drive/items' && url.searchParams.get('recursive') === 'true',
      async (route) => {
        await route.abort();
      },
    );

    const rootListingRequests: Array<string | null> = [];
    const folderTreeRequests: Array<string | null> = [];
    page.on('request', (request) => {
      if (request.method() !== 'GET') return;
      if (request.headers()['x-outpost-activity'] === 'background') return;
      const url = new URL(request.url());
      if (url.pathname !== '/api/v1/drive/items') return;
      if (url.searchParams.get('recursive') === 'true') return;
      if (url.searchParams.get('parent_id') === null && !url.searchParams.get('view')) {
        rootListingRequests.push(url.searchParams.get('folders_only'));
      }
      if (url.searchParams.get('folders_only') === 'true') {
        folderTreeRequests.push(url.searchParams.get('parent_id'));
      }
    });

    await page.goto('/drive');

    // Storage usage and category breakdowns are removed from the Drive sidebar.
    const driveSidebar = visibleApp(page).locator('#pillar-sidebar-drive');
    await expect(driveSidebar).toBeVisible();
    await expect(page.getByTestId('drive-storage-usage')).toHaveCount(0);
    await expect(driveSidebar.getByText('Usage by category')).toHaveCount(0);

    // Collapsible My files folder tree loads top-level folders only (lazy-loading subfolders).
    const tree = page.getByTestId('drive-folder-tree');
    await expect(tree).toBeVisible();
    const sectionToggle = tree.getByRole('button', { name: 'My files', exact: true });
    await expect(sectionToggle).toHaveAttribute('aria-expanded', 'true');
    for (const name of ['Files', 'Music', 'Photos', 'Videos']) {
      await expect(tree.getByRole('link', { name, exact: true })).toBeVisible();
    }
    await expect(tree.getByRole('link', { name: 'Reports', exact: true })).toHaveCount(0);
    // Opening Drive root issues a single root listing request (`folders_only=false`),
    // no duplicate `folders_only=true` root request, and no eager subfolder fetches.
    expect(rootListingRequests).toEqual(['false']);
    expect(folderTreeRequests).toEqual([]);

    // Collapsing and expanding the My files section hides and restores the tree.
    await sectionToggle.click();
    await expect(sectionToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(tree.getByRole('link', { name: 'Files', exact: true })).toHaveCount(0);
    await sectionToggle.click();
    await expect(sectionToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(tree.getByRole('link', { name: 'Files', exact: true })).toBeVisible();

    // Expanding Files lazy-loads its subfolders on demand (and only Files, not deeper descendants or siblings).
    const filesHref = await tree
      .getByRole('link', { name: 'Files', exact: true })
      .getAttribute('href');
    const filesID = new URL(filesHref!, origin).searchParams.get('folder');
    await tree.getByRole('button', { name: 'Expand Files', exact: true }).click();
    await expect(tree.getByRole('button', { name: 'Collapse Files', exact: true })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    const reportsLink = tree.getByRole('link', { name: 'Reports', exact: true });
    await expect(reportsLink).toBeVisible();
    expect([...new Set(folderTreeRequests.filter((parentID) => parentID !== null))]).toEqual([
      filesID,
    ]);

    // Clicking a folder in the tree navigates cleanly and highlights it as active.
    await reportsLink.click();
    await expect(page.getByRole('table', { name: 'Reports list' })).toBeVisible();
    await expect(reportsLink).toHaveAttribute('aria-current', 'page');
    await expect(tree.getByRole('link', { name: 'Files', exact: true })).not.toHaveAttribute(
      'aria-current',
      'page',
    );

    // Navigating deeper via the tree highlights the active descendant; collapsing an ancestor marks it as location.
    await tree.getByRole('button', { name: 'Expand Reports', exact: true }).click();
    const q1Link = tree.getByRole('link', { name: 'Q1', exact: true });
    await expect(q1Link).toBeVisible();
    await q1Link.click();
    await expect(page.getByRole('table', { name: 'Q1 list' })).toBeVisible();
    await expect(q1Link).toHaveAttribute('aria-current', 'page');

    await tree.getByRole('button', { name: 'Collapse Files', exact: true }).click();
    await expect(q1Link).toHaveCount(0);
    await expect(tree.getByRole('link', { name: 'Files', exact: true })).toHaveAttribute(
      'aria-current',
      'location',
    );

    // Clicking another folder in the tree navigates there cleanly.
    await tree.getByRole('link', { name: 'Files', exact: true }).click();
    await expect(page.getByRole('table', { name: 'Files list' })).toBeVisible();
    await expect(tree.getByRole('link', { name: 'Files', exact: true })).toHaveAttribute(
      'aria-current',
      'page',
    );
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
    await filesTable
      .getByRole('row')
      .filter({ has: page.getByRole('link', { name: 'Projects', exact: true }) })
      .getByRole('cell')
      .nth(1)
      .click();
    const selectionActions = page.getByRole('group', { name: 'Selection actions' });
    await expect(selectionActions).toBeVisible();
    await selectionActions.getByRole('button', { name: 'More', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    const renameInput = filesTable.getByRole('textbox', { name: 'Rename Projects', exact: true });
    await renameInput.fill('Roadmap');
    await page.keyboard.press('Enter');
    await expect(renameInput).toBeHidden();
    await expect(projectsTreeLink).toHaveCount(0);
    const roadmapTreeLink = tree.getByRole('link', { name: 'Roadmap', exact: true });
    await expect(roadmapTreeLink).toBeVisible();

    await filesTable
      .getByRole('row')
      .filter({ has: page.getByRole('link', { name: 'Roadmap', exact: true }) })
      .getByRole('cell')
      .nth(1)
      .click();
    await page
      .getByRole('group', { name: 'Selection actions' })
      .getByRole('button', { name: 'Move to Trash', exact: true })
      .click();
    await expect(roadmapTreeLink).toHaveCount(0);

    // Storage usage remains available in User Settings → Storage via the sidebar footer.
    await page.getByTestId('drive-settings-link').click();
    await expect(page).toHaveURL(origin + '/settings/storage');
    await expect(page.getByTestId('storage-settings')).toBeVisible();
    await expect(page.getByTestId('storage-total')).toBeVisible();
  });

  test('moves files and folders via sidebar tree drag-and-drop with highlight and invalid-drop guards, keeping row and breadcrumb drops working', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const rootDir = join(dataDir, 'storage', 'users', 'drive-smoke');
    await mkdir(join(rootDir, 'Files', 'Reports', 'Q1'), { recursive: true });
    await writeFile(join(rootDir, 'Files', 'Reports', 'Notes.md'), '# Notes');

    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    await expect
      .poll(async () => {
        const recent = await context.request.get(origin + '/api/v1/drive/items', {
          params: { view: 'recent' },
        });
        return recent.ok()
          ? ((await recent.json()) as { items: { name: string }[] }).items.map(({ name }) => name)
          : [];
      })
      .toContain('Notes.md');
    await page.goto('/drive');

    const tree = page.getByTestId('drive-folder-tree');
    const treeRow = (name: string) =>
      tree
        .locator('.drive-tree-row')
        .filter({ has: page.getByRole('link', { name, exact: true }) });
    const table = (name: string) => page.getByRole('table', { name: name + ' list' });
    const tableRow = (folder: string, name: string) =>
      table(folder)
        .locator('tr')
        .filter({ has: page.getByRole('link', { name, exact: true }) });

    // Open Files → Reports via the tree so ancestors are expanded.
    await tree.getByRole('button', { name: 'Expand Files', exact: true }).click();
    await tree.getByRole('link', { name: 'Reports', exact: true }).click();
    const reportsTable = table('Reports');
    await expect(
      reportsTable.getByRole('link', { name: 'Budget [draft].txt', exact: true }),
    ).toBeVisible();
    await expect(reportsTable.getByRole('link', { name: 'Notes.md', exact: true })).toBeVisible();

    // Dragging a file over a valid sidebar tree folder shows the drop highlight, and dropping moves it.
    const budgetRow = tableRow('Reports', 'Budget [draft].txt');
    const musicTreeRow = treeRow('Music');
    expect(await checkDropHighlight(page, budgetRow, musicTreeRow)).toBe('true');

    await reportsTable
      .getByRole('link', { name: 'Budget [draft].txt', exact: true })
      .dragTo(musicTreeRow);
    await expect(
      reportsTable.getByRole('link', { name: 'Budget [draft].txt', exact: true }),
    ).toHaveCount(0);

    // Dragging a Markdown file by its name onto a sidebar tree folder moves it cleanly too.
    await reportsTable
      .getByRole('link', { name: 'Notes.md', exact: true })
      .dragTo(treeRow('Photos'));
    await expect(reportsTable.getByRole('link', { name: 'Notes.md', exact: true })).toHaveCount(0);

    // Dragging a subfolder onto a folder in the sidebar tree moves it and updates the tree.
    await reportsTable.getByRole('link', { name: 'Q1', exact: true }).dragTo(musicTreeRow);
    await expect(reportsTable.getByRole('link', { name: 'Q1', exact: true })).toHaveCount(0);

    // Verify the moved file and folder arrived in Music, then drag Q1 from the tree into Photos.
    await tree.getByRole('link', { name: 'Music', exact: true }).click();
    const musicTable = table('Music');
    await expect(
      musicTable.getByRole('link', { name: 'Budget [draft].txt', exact: true }),
    ).toBeVisible();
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
    await page
      .getByRole('navigation', { name: 'Drive views' })
      .getByRole('link', { name: 'All files', exact: true })
      .click();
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
    await reportsTable
      .getByRole('link', { name: 'Summary.txt', exact: true })
      .dragTo(breadcrumbs.getByRole('link', { name: 'Files', exact: true }));
    await expect(reportsTable.getByRole('link', { name: 'Summary.txt', exact: true })).toHaveCount(
      0,
    );

    await breadcrumbs.getByRole('link', { name: 'Files', exact: true }).click();
    await expect(filesTable.getByRole('link', { name: 'Summary.txt', exact: true })).toBeVisible();
    await filesTable
      .getByRole('link', { name: 'Summary.txt', exact: true })
      .dragTo(filesTable.getByRole('link', { name: 'Reports', exact: true }));
    await expect(filesTable.getByRole('link', { name: 'Summary.txt', exact: true })).toHaveCount(0);

    await filesTable.getByRole('link', { name: 'Reports', exact: true }).click();
    await expect(
      reportsTable.getByRole('link', { name: 'Summary.txt', exact: true }),
    ).toBeVisible();

    // Dropping a nested file onto the My files root header moves it to Workspace root.
    const summaryRow = tableRow('Reports', 'Summary.txt');
    expect(await checkDropHighlight(page, summaryRow, myFilesHead)).toBe('true');
    await reportsTable.getByRole('link', { name: 'Summary.txt', exact: true }).dragTo(myFilesHead);
    await expect(reportsTable.getByRole('link', { name: 'Summary.txt', exact: true })).toHaveCount(
      0,
    );

    await page
      .getByRole('navigation', { name: 'Drive views' })
      .getByRole('link', { name: 'All files', exact: true })
      .click();
    await expect(rootTable.getByRole('link', { name: 'Summary.txt', exact: true })).toBeVisible();
  });

  test('hides chevrons on folders without subfolders, updates chevrons live, and toggles branches on double-click', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const rootDir = join(dataDir, 'storage', 'users', 'drive-smoke');
    await mkdir(join(rootDir, 'Files', 'Reports', 'Sub'), { recursive: true });
    await writeFile(join(rootDir, 'Files', 'Reports', 'Sub', 'doc.txt'), 'doc');
    await mkdir(join(rootDir, 'Files', 'OnlyFiles'), { recursive: true });
    await writeFile(join(rootDir, 'Files', 'OnlyFiles', 'readme.txt'), 'only a file');
    await mkdir(join(rootDir, 'Files', 'HiddenOnly', '.secret-sub'), { recursive: true });
    await writeFile(join(rootDir, 'Files', 'HiddenOnly', '.secret-sub', 'inside.txt'), 'secret');
    await writeFile(join(rootDir, 'Files', 'HiddenOnly', 'plain.txt'), 'visible file');

    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    await page.goto('/drive');

    const tree = page.getByTestId('drive-folder-tree');
    await expect(tree).toBeVisible();
    const filesLink = tree.getByRole('link', { name: 'Files', exact: true });
    await expect(filesLink).toBeVisible();

    // Before expanding anything: Files has subfolders (chevron visible), while
    // Music holds files only and has no expand chevron.
    await expect(tree.getByRole('button', { name: 'Expand Files', exact: true })).toBeVisible();
    await expect(tree.getByRole('link', { name: 'Music', exact: true })).toBeVisible();
    await expect(tree.getByRole('button', { name: 'Expand Music', exact: true })).toHaveCount(0);
    await expect(tree.getByRole('button', { name: 'Collapse Music', exact: true })).toHaveCount(0);

    // Double-clicking a folder with subfolders opens and expands it.
    await filesLink.dblclick();
    await expect(page.getByRole('table', { name: 'Files list' })).toBeVisible();
    await expect(tree.getByRole('button', { name: 'Collapse Files', exact: true })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    const reportsLink = tree.getByRole('link', { name: 'Reports', exact: true });
    const onlyFilesLink = tree.getByRole('link', { name: 'OnlyFiles', exact: true });
    const hiddenOnlyLink = tree.getByRole('link', { name: 'HiddenOnly', exact: true });
    await expect(reportsLink).toBeVisible();
    await expect(onlyFilesLink).toBeVisible();
    await expect(hiddenOnlyLink).toBeVisible();

    // Before opening any child folder: Reports has a subfolder -> chevron;
    // OnlyFiles (files only) and HiddenOnly (only a hidden subfolder) -> no chevron.
    await expect(tree.getByRole('button', { name: 'Expand Reports', exact: true })).toBeVisible();
    await expect(tree.getByRole('button', { name: 'Expand OnlyFiles', exact: true })).toHaveCount(
      0,
    );
    await expect(tree.getByRole('button', { name: 'Expand HiddenOnly', exact: true })).toHaveCount(
      0,
    );

    // Single click still opens a folder without expanding/collapsing it.
    await reportsLink.click();
    await expect(page.getByRole('table', { name: 'Reports list' })).toBeVisible();
    await expect(tree.getByRole('button', { name: 'Expand Reports', exact: true })).toBeVisible();
    await expect(tree.getByRole('link', { name: 'Sub', exact: true })).toHaveCount(0);

    // Double-clicking an expanded folder collapses it; double-clicking again expands it.
    await filesLink.dblclick();
    await expect(page.getByRole('table', { name: 'Files list' })).toBeVisible();
    await expect(tree.getByRole('button', { name: 'Expand Files', exact: true })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await expect(reportsLink).toHaveCount(0);
    await filesLink.dblclick();
    await expect(tree.getByRole('button', { name: 'Collapse Files', exact: true })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await expect(onlyFilesLink).toBeVisible();

    // Toggling Show hidden files updates chevrons immediately for hidden-only subfolders.
    await page.getByRole('button', { name: 'View', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Show hidden files' }).click();
    await expect(
      tree.getByRole('button', { name: 'Expand HiddenOnly', exact: true }),
    ).toBeVisible();
    await hiddenOnlyLink.dblclick();
    await expect(tree.getByRole('link', { name: '.secret-sub', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'View', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Show hidden files' }).click();
    await expect(tree.getByRole('button', { name: 'Expand HiddenOnly', exact: true })).toHaveCount(
      0,
    );
    await expect(
      tree.getByRole('button', { name: 'Collapse HiddenOnly', exact: true }),
    ).toHaveCount(0);
    await expect(tree.getByRole('link', { name: '.secret-sub', exact: true })).toHaveCount(0);

    // Creating the first subfolder makes the chevron appear; trashing the last
    // subfolder removes it; Undo brings it back.
    await onlyFilesLink.click();
    const onlyFilesTable = page.getByRole('table', { name: 'OnlyFiles list' });
    await expect(
      onlyFilesTable.getByRole('link', { name: 'readme.txt', exact: true }),
    ).toBeVisible();
    await expect(tree.getByRole('button', { name: 'Expand OnlyFiles', exact: true })).toHaveCount(
      0,
    );

    await (await driveMenuItem(page, 'New', 'New folder')).click();
    const newFolderInput = page.getByRole('textbox', { name: 'New folder name', exact: true });
    await newFolderInput.fill('FirstSub');
    await page.keyboard.press('Enter');
    await expect(newFolderInput).toBeHidden();
    await expect(tree.getByRole('button', { name: 'Expand OnlyFiles', exact: true })).toBeVisible();

    await onlyFilesLink.dblclick();
    await expect(tree.getByRole('link', { name: 'FirstSub', exact: true })).toBeVisible();

    await onlyFilesTable
      .getByRole('row')
      .filter({ has: page.getByRole('link', { name: 'FirstSub', exact: true }) })
      .getByRole('cell')
      .nth(1)
      .click();
    await page
      .getByRole('group', { name: 'Selection actions' })
      .getByRole('button', { name: 'Move to Trash', exact: true })
      .click();
    await expect(tree.getByRole('link', { name: 'FirstSub', exact: true })).toHaveCount(0);
    await expect(tree.getByRole('button', { name: 'Expand OnlyFiles', exact: true })).toHaveCount(
      0,
    );
    await expect(tree.getByRole('button', { name: 'Collapse OnlyFiles', exact: true })).toHaveCount(
      0,
    );

    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(tree.getByRole('button', { name: 'Expand OnlyFiles', exact: true })).toBeVisible();
  });

  test('runs actions from the Drive sidebar folder right-click menu with Shift+right-click escape hatch', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const rootDir = join(dataDir, 'storage', 'users', 'drive-smoke');
    await mkdir(join(rootDir, 'Files', 'Alpha'), { recursive: true });
    await writeFile(join(rootDir, 'Files', 'Alpha', 'hello.txt'), 'hello alpha');
    await mkdir(join(rootDir, 'Files', 'Beta'), { recursive: true });
    await writeFile(join(rootDir, 'Files', 'Beta', 'world.txt'), 'hello beta');

    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    await page.goto('/drive');

    const tree = page.getByTestId('drive-folder-tree');
    await tree.getByRole('button', { name: 'Expand Files', exact: true }).click();
    const alphaLink = tree.getByRole('link', { name: 'Alpha', exact: true });
    await expect(alphaLink).toBeVisible();

    // Shift+right-click lets the browser's native context menu through without opening Outpost's menu.
    await alphaLink.click({ button: 'right', modifiers: ['Shift'] });
    await expect(page.getByRole('menu', { name: 'Actions for Alpha' })).toHaveCount(0);
    expect(
      await alphaLink.evaluate((el) =>
        el.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true }),
        ),
      ),
    ).toBe(true);

    // Right-clicking a sidebar folder opens its actions menu; Escape closes it and restores focus.
    await alphaLink.click({ button: 'right' });
    const alphaMenu = page.getByRole('menu', { name: 'Actions for Alpha' });
    await expect(alphaMenu).toBeVisible();
    for (const label of [
      'Open',
      'Star',
      'Rename',
      'Move to…',
      'Download folder',
      'Share',
      'Move to Trash',
    ]) {
      await expect(alphaMenu.getByRole('menuitem', { name: label, exact: true })).toBeEnabled();
    }
    await page.keyboard.press('Escape');
    await expect(alphaMenu).toHaveCount(0);
    await expect(alphaLink).toBeFocused();

    // Open navigates to the folder.
    await alphaLink.click({ button: 'right' });
    await alphaMenu.getByRole('menuitem', { name: 'Open', exact: true }).click();
    await expect(
      page
        .getByRole('table', { name: 'Alpha list' })
        .getByRole('link', { name: 'hello.txt', exact: true }),
    ).toBeVisible();

    // Star / Unstar toggles folder star state (wait for the updated Starred view and refreshed tree listing).
    const starRefresh = page.waitForResponse((res) => {
      const url = new URL(res.url());
      return (
        res.request().method() === 'GET' &&
        url.pathname === '/api/v1/drive/items' &&
        url.searchParams.get('folders_only') === 'true' &&
        url.searchParams.has('parent_id') &&
        res.ok()
      );
    });
    await alphaLink.click({ button: 'right' });
    await alphaMenu.getByRole('menuitem', { name: 'Star', exact: true }).click();
    await starRefresh;
    await page
      .getByRole('navigation', { name: 'Drive views' })
      .getByRole('link', { name: 'Starred', exact: true })
      .click();
    await expect(
      page
        .getByRole('table', { name: 'Starred list' })
        .getByRole('link', { name: 'Alpha', exact: true }),
    ).toBeVisible();
    await alphaLink.click({ button: 'right' });
    await expect(alphaMenu.getByRole('menuitem', { name: 'Unstar', exact: true })).toBeVisible();
    await alphaMenu.getByRole('menuitem', { name: 'Unstar', exact: true }).click();
    await expect(page.getByText('No starred items yet.', { exact: true })).toBeVisible();

    // Navigate back to All files so Alpha is not in the main list, then Rename from the sidebar.
    await page
      .getByRole('navigation', { name: 'Drive views' })
      .getByRole('link', { name: 'All files', exact: true })
      .click();
    await expect(page.getByRole('table', { name: 'All files list' })).toBeVisible();
    await alphaLink.click({ button: 'right' });
    await alphaMenu.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    const renameDialog = page.getByTestId('drive-name');
    await expect(renameDialog).toBeVisible();
    const renameInput = renameDialog.getByRole('textbox', { name: 'Name', exact: true });
    await renameInput.fill('AlphaRenamed');
    await renameDialog.getByRole('button', { name: 'Rename', exact: true }).click();
    await expect(renameDialog).toHaveCount(0);
    const renamedLink = tree.getByRole('link', { name: 'AlphaRenamed', exact: true });
    await expect(renamedLink).toBeVisible();
    await expect(alphaLink).toHaveCount(0);

    // Download folder from sidebar context menu produces a ZIP with its contents.
    await renamedLink.click({ button: 'right' });
    const renamedMenu = page.getByRole('menu', { name: 'Actions for AlphaRenamed' });
    const downloadPromise = page.waitForEvent('download');
    await renamedMenu.getByRole('menuitem', { name: 'Download folder', exact: true }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('AlphaRenamed.zip');
    const zip = await readFile(await download.path());
    expect(zip.includes('hello.txt')).toBe(true);

    // Share opens the share dialog for the sidebar folder.
    await renamedLink.click({ button: 'right' });
    await renamedMenu.getByRole('menuitem', { name: 'Share', exact: true }).click();
    const shareDialog = page.getByRole('dialog');
    await expect(shareDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(shareDialog).toHaveCount(0);

    // Move to… moves the sidebar folder into Beta and gives Beta an expand chevron.
    await expect(tree.getByRole('button', { name: 'Expand Beta', exact: true })).toHaveCount(0);
    await renamedLink.click({ button: 'right' });
    await renamedMenu.getByRole('menuitem', { name: 'Move to…', exact: true }).click();
    const destDialog = page.getByTestId('drive-destination');
    await expect(destDialog).toBeVisible();
    await destDialog.getByRole('button', { name: 'Files', exact: true }).click();
    await destDialog.getByRole('button', { name: 'Beta', exact: true }).click();
    await destDialog.getByRole('button', { name: 'Move here', exact: true }).click();
    await expect(destDialog).toHaveCount(0);
    await expect(tree.getByRole('button', { name: 'Expand Beta', exact: true })).toBeVisible();

    // Open AlphaRenamed, then Move to Trash from the sidebar: leaves the trashed
    // folder cleanly to Beta and removes Beta's chevron.
    await tree.getByRole('button', { name: 'Expand Beta', exact: true }).click();
    await expect(renamedLink).toBeVisible();
    await renamedLink.click();
    await expect(page.getByRole('table', { name: 'AlphaRenamed list' })).toBeVisible();
    await renamedLink.click({ button: 'right' });
    await renamedMenu.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
    await expect(renamedLink).toHaveCount(0);
    await expect(tree.getByRole('button', { name: 'Expand Beta', exact: true })).toHaveCount(0);
    await expect(page.getByRole('table', { name: 'Beta list' })).toBeVisible();
  });

  test('enforces Notes root, hidden-folder, and read-only guards on the Drive sidebar folder right-click menu', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const rootDir = join(dataDir, 'storage', 'users', 'drive-smoke');
    await mkdir(join(rootDir, 'Files', '.hidden-dir'), { recursive: true });

    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    await page.goto('/drive');

    const tree = page.getByTestId('drive-folder-tree');

    // Protected Notes root folder disables Rename, Move to…, and Move to Trash.
    const notesLink = tree.getByRole('link', { name: 'Notes', exact: true });
    await expect(notesLink).toBeVisible();
    await notesLink.click({ button: 'right' });
    const notesMenu = page.getByRole('menu', { name: 'Actions for Notes' });
    await expect(notesMenu.getByRole('menuitem', { name: 'Open', exact: true })).toBeEnabled();
    await expect(
      notesMenu.getByRole('menuitem', { name: 'Download folder', exact: true }),
    ).toBeEnabled();
    await expect(notesMenu.getByRole('menuitem', { name: 'Share', exact: true })).toBeEnabled();
    await expect(notesMenu.getByRole('menuitem', { name: 'Rename', exact: true })).toBeDisabled();
    await expect(notesMenu.getByRole('menuitem', { name: 'Move to…', exact: true })).toBeDisabled();
    await expect(
      notesMenu.getByRole('menuitem', { name: 'Move to Trash', exact: true }),
    ).toBeDisabled();
    await page.keyboard.press('Escape');

    // Hidden folder disables mutating, download, and share actions while keeping Open enabled.
    await page.getByRole('button', { name: 'View', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Show hidden files' }).click();
    await tree.getByRole('button', { name: 'Expand Files', exact: true }).click();
    const hiddenDirLink = tree.getByRole('link', { name: '.hidden-dir', exact: true });
    await expect(hiddenDirLink).toBeVisible();
    await hiddenDirLink.click({ button: 'right' });
    const hiddenMenu = page.getByRole('menu', { name: 'Actions for .hidden-dir' });
    await expect(hiddenMenu.getByRole('menuitem', { name: 'Open', exact: true })).toBeEnabled();
    await expect(hiddenMenu.getByRole('menuitem', { name: 'Rename', exact: true })).toBeDisabled();
    await expect(
      hiddenMenu.getByRole('menuitem', { name: 'Move to…', exact: true }),
    ).toBeDisabled();
    await expect(
      hiddenMenu.getByRole('menuitem', { name: 'Download folder', exact: true }),
    ).toBeDisabled();
    await expect(hiddenMenu.getByRole('menuitem', { name: 'Share', exact: true })).toBeDisabled();
    await expect(
      hiddenMenu.getByRole('menuitem', { name: 'Move to Trash', exact: true }),
    ).toBeDisabled();
    await page.keyboard.press('Escape');

    // Read-only / no-delete storage omits Rename, Move to…, and Move to Trash while keeping read actions enabled.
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
    await page.reload();
    await expect(page.getByTestId('drive-readonly')).toBeVisible();
    const readOnlyFilesLink = tree.getByRole('link', { name: 'Files', exact: true });
    await expect(readOnlyFilesLink).toBeVisible();
    await readOnlyFilesLink.click({ button: 'right' });
    const readOnlyMenu = page.getByRole('menu', { name: 'Actions for Files' });
    await expect(readOnlyMenu.getByRole('menuitem', { name: 'Open', exact: true })).toBeEnabled();
    await expect(readOnlyMenu.getByRole('menuitem', { name: 'Star', exact: true })).toBeEnabled();
    await expect(
      readOnlyMenu.getByRole('menuitem', { name: 'Download folder', exact: true }),
    ).toBeEnabled();
    await expect(readOnlyMenu.getByRole('menuitem', { name: 'Share', exact: true })).toBeEnabled();
    await expect(readOnlyMenu.getByRole('menuitem', { name: 'Rename', exact: true })).toHaveCount(
      0,
    );
    await expect(readOnlyMenu.getByRole('menuitem', { name: 'Move to…', exact: true })).toHaveCount(
      0,
    );
    await expect(
      readOnlyMenu.getByRole('menuitem', { name: 'Move to Trash', exact: true }),
    ).toHaveCount(0);
  });

  test('auto-loads expanded folder tree branches on scroll without eagerly fetching collapsed folders and recovers via Try again', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const rootDir = join(dataDir, 'storage', 'users', 'drive-smoke');
    for (let i = 1; i <= 55; i++) {
      await mkdir(join(rootDir, 'Files', `Subfolder ${String(i).padStart(2, '0')}`), {
        recursive: true,
      });
    }
    await mkdir(join(rootDir, 'Music', 'HiddenUnexpanded'), { recursive: true });

    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    await post(context, origin, '/drive/rescan');

    const rootListing = await context.request.get(origin + '/api/v1/drive/items', {
      params: { folders_only: 'true' },
    });
    const rootFolders = (await rootListing.json()).items as { id: string; name: string }[];
    const filesID = rootFolders.find(({ name }) => name === 'Files')!.id;
    const musicID = rootFolders.find(({ name }) => name === 'Music')!.id;
    await expect
      .poll(async () => {
        const searchRes = await context.request.get(origin + '/api/v1/drive/search', {
          params: { q: 'Subfolder', type: 'folder' },
        });
        if (!searchRes.ok()) return 0;
        return ((await searchRes.json()) as { total_count: number }).total_count;
      })
      .toBe(55);
    await expect
      .poll(async () => {
        const musicRes = await context.request.get(origin + '/api/v1/drive/items', {
          params: { parent_id: musicID, folders_only: 'true' },
        });
        if (!musicRes.ok()) return false;
        return ((await musicRes.json()).items as { name: string }[]).some(
          ({ name }) => name === 'HiddenUnexpanded',
        );
      })
      .toBe(true);

    const fetchedParents: Array<string | null> = [];
    let failFilesPage2 = true;
    let filesPage2Failures = 0;

    // Keep recursive background tree prewarm from short-circuiting this branch-pagination test
    // (mirrors large Drive trees where recursive prewarm does not pre-seed every branch).
    await page.route(
      (url) =>
        url.pathname === '/api/v1/drive/items' && url.searchParams.get('recursive') === 'true',
      async (route) => {
        await route.abort();
      },
    );

    await page.route(
      (url) =>
        url.pathname === '/api/v1/drive/items' && url.searchParams.get('folders_only') === 'true',
      async (route) => {
        const url = new URL(route.request().url());
        const parentID = url.searchParams.get('parent_id');
        // Ignore background cross-App warmup (e.g. Notes folder-tree prewarm), which
        // always tags requests with `X-Outpost-Activity: background`.
        if (route.request().headers()['x-outpost-activity'] !== 'background') {
          fetchedParents.push(parentID);
        }
        if (parentID === filesID && url.searchParams.has('cursor') && failFilesPage2) {
          filesPage2Failures += 1;
          await route.fulfill({
            status: 500,
            contentType: 'application/problem+json',
            body: '{"title":"Internal Server Error","status":500}',
          });
          return;
        }
        await route.continue().catch(() => {});
      },
    );

    await page.setViewportSize({ width: 1280, height: 700 });
    await page.goto('/drive');

    const tree = page.getByTestId('drive-folder-tree');
    await expect(tree.getByRole('link', { name: 'Files', exact: true })).toBeVisible();
    await expect(tree.getByRole('button', { name: 'Load more folders' })).toHaveCount(0);
    // Unexpanded folders are never eagerly fetched.
    expect(fetchedParents.filter((id) => id !== null)).toEqual([]);

    // Expanding Files loads only page 1 (50 subfolders) and does not fetch page 2 or Music.
    await tree.getByRole('button', { name: 'Expand Files', exact: true }).click();
    await expect(tree.getByRole('link', { name: 'Subfolder 01', exact: true })).toBeVisible();
    await expect(tree.locator('.drive-tree-branch .drive-tree-item')).toHaveCount(50);
    await expect(tree.getByRole('link', { name: 'Subfolder 55', exact: true })).toHaveCount(0);
    expect(fetchedParents).not.toContain(musicID);
    expect(filesPage2Failures).toBe(0);

    // Scrolling the expanded branch end into view triggers page 2, which fails with inline Try again and no retry loop.
    const branchEnd = tree.getByTestId(`drive-tree-branch-list-end-${filesID}`);
    await branchEnd.scrollIntoViewIfNeeded();
    await expect(branchEnd).toContainText('Could not load more folders.');
    await expect(branchEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
    expect(filesPage2Failures).toBe(2);

    // Clicking Try again loads the remaining subfolders; Music still stays unexpanded and unfetched.
    failFilesPage2 = false;
    await branchEnd.getByRole('button', { name: 'Try again' }).click();
    await expect(tree.getByRole('link', { name: 'Subfolder 55', exact: true })).toBeVisible();
    expect(fetchedParents).not.toContain(musicID);
  });
});
