import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { admin, expect, post, setPreferences, test } from './instance';

test.describe('Pinned Notes view', () => {
  test.use({ driveSeed: admin });

  test('shows Pinned in the App Drawer with live count badge, empty state, unpinning, and floating pins in folders', async ({ page, context, origin, dataDir }) => {
    const notesRoot = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(join(notesRoot, 'Work'), { recursive: true });
    await writeFile(join(notesRoot, 'Top.md'), '# Top\n\nRoot note body.\n');
    await writeFile(join(notesRoot, 'Work', 'Alpha.md'), '# Alpha\n\nAlpha note preview.\n');
    await writeFile(join(notesRoot, 'Work', 'Zulu.md'), '# Zulu\n\nZulu note preview.\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/notes');

    const tree = page.getByRole('navigation', { name: 'Note Folders' });
    const list = page.getByRole('navigation', { name: 'Notes list' });
    const heading = page.getByTestId('notes-list-pane').getByRole('heading', { level: 2 });

    // Pinned sits between All notes and Scratchpad, and Today is gone.
    const topNavButtons = tree.locator('> ul.notes-tree > li button.notes-folder-button > span:not(.notes-count)');
    await expect(topNavButtons).toHaveText(['All notes', 'Pinned', 'Scratchpad']);
    await expect(tree.getByRole('button', { name: /^Today/ })).toHaveCount(0);

    // Initially no notes are pinned: badge is hidden and Pinned view shows an empty state.
    const pinnedNav = page.getByTestId('notes-nav-pinned');
    await expect(pinnedNav.locator('.notes-count')).toHaveCount(0);
    await pinnedNav.click();
    await expect(heading).toHaveText('Pinned');
    await expect(pinnedNav).toHaveAttribute('aria-current', 'true');
    await expect(tree.locator('[data-folder-id] .notes-folder-button[aria-current="true"]')).toHaveCount(0);
    await expect.poll(() => new URL(page.url()).searchParams.get('in')).toBe('pinned');
    await expect(page.getByTestId('notes-pinned-empty')).toBeVisible();
    await expect(page.getByTestId('notes-pinned-empty')).toContainText('No pinned notes');

    // Pin two notes across different folders: count badge updates immediately without reload.
    await tree.getByRole('button', { name: 'Work', exact: true }).click();
    await expect(heading).toHaveText('Work');
    await page.getByRole('button', { name: 'View options' }).click();
    await page.getByRole('menuitemradio', { name: 'Title' }).click();

    await list.getByRole('button', { name: 'Pin Zulu', exact: true }).click();
    await expect(pinnedNav.locator('.notes-count')).toHaveText('1');
    // Inside a folder view, pinned notes still float under the "Pinned" group sub-header.
    await expect(list.locator('#notes-group-pinned')).toHaveText('Pinned');
    await expect(list.locator('.notes-list-title')).toHaveText(['Zulu', 'Alpha']);

    await tree.getByRole('button', { name: 'All notes' }).click();
    await expect(heading).toHaveText('All notes');
    await expect(list.locator('#notes-group-pinned')).toHaveText('Pinned');
    await list.getByRole('button', { name: 'Pin Top', exact: true }).click();
    await expect(pinnedNav.locator('.notes-count')).toHaveText('2');

    // Open Pinned view: shows both pinned notes with folder chips, omits redundant "Pinned" sub-header.
    await pinnedNav.click();
    await expect(heading).toHaveText('Pinned');
    await expect(page.getByTestId('notes-list-pane').locator('.notes-list-count')).toHaveText('2');
    await expect(list.locator('#notes-group-pinned')).toHaveCount(0);
    await expect(list.locator('.notes-list-title')).toHaveText(['Top', 'Zulu']);
    await expect(list.getByRole('listitem').filter({ hasText: 'Zulu' }).locator('.notes-list-folder')).toHaveText('Work');

    // Opening a note from Pinned keeps in=pinned across reload and highlights no folder row.
    await list.getByRole('link', { name: /^Zulu/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Work/Zulu.md');
    await expect.poll(() => new URL(page.url()).searchParams.get('in')).toBe('pinned');
    await page.reload();
    await expect(heading).toHaveText('Pinned');
    await expect(pinnedNav).toHaveAttribute('aria-current', 'true');
    await expect(tree.locator('[data-folder-id] .notes-folder-button[aria-current="true"]')).toHaveCount(0);

    // Creating a new note while in Pinned creates it in the root Notes folder (never parent_id=pinned).
    await page.getByRole('button', { name: 'New note', exact: true }).click();
    await expect(page.getByTestId('note-path')).toHaveText(/^Notes\/Untitled.*\.md$/);

    // Return to Pinned and verify all three Surface styles render cleanly.
    await pinnedNav.click();
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      await setPreferences(context, origin, { surface });
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('data-surface', surface);
      await expect(heading).toHaveText('Pinned');
      await expect(pinnedNav).toHaveAttribute('aria-current', 'true');
      await expect(pinnedNav.locator('.notes-count')).toHaveText('2');
      await expect(list.locator('#notes-group-pinned')).toHaveCount(0);
    }

    // Unpinning inside Pinned via keyboard immediately removes the note, moves focus to the next row, and updates the count badge.
    const unpinTop = list.getByRole('button', { name: 'Unpin Top', exact: true });
    await unpinTop.focus();
    await page.keyboard.press('Enter');
    await expect(list.locator('.notes-list-title')).toHaveText(['Zulu']);
    await expect(pinnedNav.locator('.notes-count')).toHaveText('1');
    await expect(list.getByRole('link', { name: /^Zulu/ })).toBeFocused();

    await list.getByRole('button', { name: 'Unpin Zulu', exact: true }).click();
    await expect(list.locator('.notes-list-title')).toHaveCount(0);
    await expect(pinnedNav.locator('.notes-count')).toHaveCount(0);
    await expect(page.getByTestId('notes-pinned-empty')).toBeVisible();
  });
});
