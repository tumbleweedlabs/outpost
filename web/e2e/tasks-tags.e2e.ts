import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { admin, expect, post, test } from './instance';

const isMac = process.platform === 'darwin';
const modKey = isMac ? 'Meta' : 'Control';

test.describe('Tasks shared # tags, quick-add parsing & filtering', () => {
  test.use({ driveSeed: admin });

  test('quick-add parses #tags and natural dates with live autocomplete, rejects token-only input, filters via nested sidebar tags, supports dialog/menu/bulk tagging, and spans Unified Search tag:', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const notesRoot = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(notesRoot, { recursive: true });
    await writeFile(
      join(notesRoot, 'Launch Plan.md'),
      '# Launch Plan\n\nCross-pillar brief tagged #work/q2 and #project/outpost.\n',
    );
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    // Seed one task with #home so multi-tag OR filtering and MRU have data.
    await post(context, origin, '/tasks', {
      title: 'Fix porch light',
      tags: ['home'],
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/tasks');
    const board = page.getByTestId('tasks-board');
    await expect(board).toBeVisible();

    const inboxCol = page.getByTestId('tasks-column-inbox');
    await expect(inboxCol.getByTestId('task-card-T-01')).toContainText('Fix porch light');
    await expect(inboxCol.getByTestId('task-tags-T-01')).toContainText('#home');

    // 1. Open quick-add, test token-only rejection (#home and tomorrow alone add nothing).
    await page.keyboard.press('c');
    const quickAdd = page.getByTestId('tasks-quick-add-input');
    await expect(quickAdd).toBeVisible();
    await expect(quickAdd).toBeFocused();

    await quickAdd.fill('#home');
    await quickAdd.press('Escape'); // dismiss autocomplete if open
    await quickAdd.press('Enter');
    await expect(page.getByTestId('tasks-quick-add-token-only')).toBeVisible();
    await expect(quickAdd).toHaveValue('#home');
    await expect(inboxCol.locator('.task-card')).toHaveCount(1);

    await quickAdd.fill('tomorrow');
    await quickAdd.press('Enter');
    await expect(page.getByTestId('tasks-quick-add-token-only')).toBeVisible();
    await expect(quickAdd).toHaveValue('tomorrow');
    await expect(inboxCol.locator('.task-card')).toHaveCount(1);

    // 2. Live # autocomplete backed by GET /api/v1/tags suggests the Note's #project/outpost on nested prefix #out.
    await quickAdd.fill('Ship sync #out');
    const suggestList = page.getByTestId('tasks-quick-add-tag-suggestions');
    await expect(suggestList).toBeVisible();
    await expect(suggestList).toContainText('project/outpost');
    await suggestList.getByRole('option', { name: /project\/outpost/ }).click();
    await expect(quickAdd).toHaveValue('Ship sync #project/outpost ');

    // Add two more tags + natural date/time and verify live preview chips (and removing one chip).
    await quickAdd.fill('Ship sync #project/outpost #work/q2 #urgent #dropme tomorrow 5pm');
    const previewChips = page.getByTestId('tasks-quick-add-chips');
    await expect(previewChips).toBeVisible();
    await expect(previewChips).toContainText('#project/outpost');
    await expect(previewChips).toContainText('#work/q2');
    await expect(previewChips).toContainText('#urgent');
    await expect(previewChips).toContainText('#dropme');
    await expect(previewChips).toContainText(/Tomorrow 5:00\s*PM/i);

    // Remove #dropme via its preview chip '×'.
    await previewChips.getByRole('button', { name: 'Remove #dropme' }).click();
    await expect(previewChips).not.toContainText('#dropme');

    // Submit with Enter: saved title has tokens stripped, card displays 2 tags + '+1', and due date/time is set.
    await quickAdd.press('Enter');
    const shipCard = inboxCol.getByTestId('task-card-T-02');
    await expect(shipCard).toBeVisible();
    await expect(shipCard.locator('.task-card-title')).toHaveText('Ship sync');
    await expect(shipCard.locator('.task-due')).toContainText(/Tomorrow 5:00\s*PM/i);
    await expect(shipCard.getByTestId('task-tags-T-02')).toContainText('#project/outpost');
    await expect(shipCard.getByTestId('task-tags-T-02')).toContainText('#urgent');
    await expect(shipCard.getByTestId('task-tags-T-02').locator('.task-tag-more')).toHaveText('+1');
    await quickAdd.press('Escape');

    // 3. Sidebar nested Tags tree: single-click #work filters Board to nested #work/q2; Cmd/Ctrl-click #home OR-filters.
    const sidebarTags = page.getByTestId('tasks-sidebar-tags');
    await expect(sidebarTags.getByTestId('tasks-side-tag-work')).toBeVisible();
    await expect(sidebarTags.getByTestId('tasks-side-tag-work/q2')).toBeVisible();
    await expect(sidebarTags.getByTestId('tasks-side-tag-home')).toBeVisible();

    await sidebarTags.getByTestId('tasks-side-tag-work').click();
    await expect(page.getByTestId('tasks-tag-chip-work')).toBeVisible();
    await expect(inboxCol.getByTestId('task-card-T-02')).toBeVisible();
    await expect(inboxCol.getByTestId('task-card-T-01')).toHaveCount(0);

    // Cmd/Ctrl-click #home to show tasks matching #work OR #home.
    await sidebarTags.getByTestId('tasks-side-tag-home').click({ modifiers: [modKey] });
    await expect(page.getByTestId('tasks-tag-chip-work')).toBeVisible();
    await expect(page.getByTestId('tasks-tag-chip-home')).toBeVisible();
    await expect(inboxCol.getByTestId('task-card-T-01')).toBeVisible();
    await expect(inboxCol.getByTestId('task-card-T-02')).toBeVisible();

    // Remove toolbar chips to clear filter.
    await page.getByTestId('tasks-tag-chip-remove-work').click();
    await expect(page.getByTestId('tasks-tag-chip-work')).toHaveCount(0);
    await expect(inboxCol.getByTestId('task-card-T-01')).toBeVisible();
    await expect(inboxCol.getByTestId('task-card-T-02')).toHaveCount(0);
    await page.getByTestId('tasks-tag-chip-remove-home').click();
    await expect(page.getByTestId('tasks-tag-filter-chips')).toHaveCount(0);
    await expect(inboxCol.locator('.task-card')).toHaveCount(2);

    // 4. Task dialog Tags editor + '#' stays plain text inside Task description.
    await shipCard.dblclick();
    const dialog = page.getByTestId('task-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('task-dialog-tag-work/q2')).toBeVisible();
    await expect(dialog.getByTestId('task-dialog-tag-urgent')).toBeVisible();

    // Add a brand-new tag via Create #ops in dialog tag editor.
    const dialogTagInput = dialog.getByTestId('task-dialog-tag-input');
    await dialogTagInput.fill('ops');
    const dialogSuggestions = dialog.getByTestId('task-dialog-tag-suggestions');
    await expect(dialogSuggestions).toContainText('Create #ops');
    await dialogSuggestions.getByRole('option', { name: 'Create #ops' }).click();
    await expect(dialog.getByTestId('task-dialog-tag-ops')).toBeVisible();

    // Remove #urgent via chip '×'.
    await dialog.getByTestId('task-dialog-tag-remove-urgent').click();
    await expect(dialog.getByTestId('task-dialog-tag-urgent')).toHaveCount(0);

    // Verify typing '#' in Task description does NOT open a tag autocomplete popup (Story 22).
    const descEditor = dialog.getByTestId('task-dialog-description').locator('.cm-content');
    await descEditor.click();
    await page.keyboard.type('Plain #work note');
    await expect(page.locator('.cm-tooltip-autocomplete')).toHaveCount(0);

    await dialog.getByTestId('task-dialog-close').click();
    await expect(dialog).toBeHidden();

    // 5. Right-click context menu 'Add tag…' and multi-selection bulk bar 'Tag'.
    const porchCard = inboxCol.getByTestId('task-card-T-01');
    await porchCard.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Add tag…' }).click();
    const tagDialog = page.getByTestId('tasks-tag-action-dialog');
    await expect(tagDialog).toBeVisible();
    await tagDialog.getByTestId('tasks-tag-dialog-input').fill('errand');
    await tagDialog.getByTestId('tasks-tag-dialog-apply').click();
    await expect(tagDialog).toHaveCount(0);
    await expect(porchCard.getByTestId('task-tags-T-01')).toContainText('#errand');

    // Multi-select T-01 and T-02 and apply bulk Tag '#sprint'.
    await porchCard.click();
    await shipCard.click({ modifiers: [modKey] });
    const bulkBar = page.getByTestId('tasks-bulk-bar');
    await expect(bulkBar).toBeVisible();
    await bulkBar.getByTestId('tasks-bulk-tag').click();
    await expect(tagDialog).toBeVisible();
    await tagDialog.getByTestId('tasks-tag-dialog-input').fill('sprint');
    await tagDialog.getByTestId('tasks-tag-dialog-apply').click();
    await expect(tagDialog).toHaveCount(0);
    await expect(sidebarTags.getByTestId('tasks-side-tag-sprint')).toContainText('2');

    // 6. Cross-Pillar Unified Search: `tag:work` spans both Notes and Tasks (Story 79).
    await page.keyboard.press('ControlOrMeta+k');
    const headerSearch = page.getByTestId('header-search-input');
    const searchDropdown = page.getByTestId('header-search-dropdown');
    await expect(headerSearch).toBeFocused();
    await headerSearch.fill('tag:work');
    await expect(searchDropdown.getByRole('group', { name: 'Notes', exact: true })).toContainText('Launch Plan');
    await expect(searchDropdown.getByRole('group', { name: 'Tasks', exact: true })).toContainText('Ship sync');
  });
});
