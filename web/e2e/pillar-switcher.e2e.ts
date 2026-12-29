import type { Page } from '@playwright/test';
import { admin, connectLocalBridgeMailAccount, expect, post, test } from './instance';

test.use({ preSeedAdmin: true });

function shortcutRow(page: Page, group: string, label: string) {
  return page
    .getByTestId('shortcut-settings')
    .getByRole('table', { name: group, exact: true })
    .getByRole('row')
    .filter({ has: page.getByRole('rowheader', { name: new RegExp(`^${label}(\\s|$)`) }) });
}

function keysButton(page: Page, group: string, label: string) {
  return shortcutRow(page, group, label).getByRole('button').first();
}

test.describe('Pillar switcher (Ctrl+` / Ctrl+Shift+`)', () => {
  test('switches Pillars in MRU order, toggles on quick tap, reverses with Shift, lists only the 6 Pillars, and handles outside-Pillar routes', async ({
    page,
    context,
    origin,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/setup', admin);

    // Start in Mail, then visit Notes and Drive to build MRU order:
    // [Drive, Notes, Mail, Calendar, Contacts, Tasks]
    await page.goto('/mail');
    await expect(page.getByTestId('workspace-shell')).toBeVisible();
    await expect(page).toHaveURL(/\/mail$/);
    await page.keyboard.press('Alt+Shift+KeyN');
    await expect(page).toHaveURL(/\/notes$/);
    await page.keyboard.press('Alt+Shift+KeyD');
    await expect(page).toHaveURL(/\/drive$/);

    const switcher = page.getByTestId('pillar-switcher');
    const options = switcher.getByRole('option');

    // Hold Ctrl and tap Backquote: shows the 6 Pillars only in MRU order with Notes pre-selected.
    await page.keyboard.down('Control');
    await page.keyboard.press('Backquote');
    await expect(switcher).toBeVisible();
    await expect(switcher).toHaveAttribute('data-pillar-switcher', '');
    await expect(switcher).toHaveAttribute('role', 'dialog');
    await expect(switcher).toHaveAttribute('aria-modal', 'false');
    await expect(
      page.locator('dialog[open][data-pillar-switcher], .dialog[data-open][data-pillar-switcher]'),
    ).toHaveCount(0);

    await expect(options).toHaveText(['Drive', 'Notes', 'Mail', 'Calendar', 'Contacts', 'Tasks']);
    await expect(switcher).not.toContainText(/User Settings|Admin/);
    await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');

    // Tap Backquote again while holding Ctrl -> advances to Mail (index 2).
    await page.keyboard.press('Backquote');
    await expect(options.nth(2)).toHaveAttribute('aria-selected', 'true');

    // Hold Shift and tap Backquote -> reverses back to Notes (index 1).
    await page.keyboard.down('Shift');
    await page.keyboard.press('Backquote');
    await page.keyboard.up('Shift');
    await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');

    // Release Ctrl -> commits Notes immediately.
    await page.keyboard.up('Control');
    await expect(switcher).toHaveCount(0);
    await expect(page).toHaveURL(/\/notes$/);

    // Quick tap-and-release of Ctrl+` toggles straight back to Drive, then back to Notes.
    await page.keyboard.press('Control+Backquote');
    await expect(page).toHaveURL(/\/drive$/);
    await expect(switcher).toHaveCount(0);

    await page.keyboard.press('Control+Backquote');
    await expect(page).toHaveURL(/\/notes$/);
    await expect(switcher).toHaveCount(0);

    // Holding Ctrl+Shift+` from Notes wraps to the last Pillar in MRU (Tasks, index 5).
    await page.keyboard.down('Control');
    await page.keyboard.down('Shift');
    await page.keyboard.press('Backquote');
    await page.keyboard.up('Shift');
    await expect(switcher).toBeVisible();
    await expect(options).toHaveText(['Notes', 'Drive', 'Mail', 'Calendar', 'Contacts', 'Tasks']);
    await expect(options.nth(5)).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.up('Control');
    await expect(switcher).toHaveCount(0);
    await expect(page).toHaveURL(/\/tasks$/);

    // Outside a Pillar (/settings), forward pre-selects index 0 (most recently visited: Tasks),
    // and Escape cancels without navigating.
    await page.keyboard.press('Alt+Shift+KeyS');
    await expect(page).toHaveURL(/\/settings$/);

    await page.keyboard.down('Control');
    await page.keyboard.press('Backquote');
    await expect(switcher).toBeVisible();
    await expect(options).toHaveText(['Tasks', 'Notes', 'Drive', 'Mail', 'Calendar', 'Contacts']);
    await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Escape');
    await expect(switcher).toHaveCount(0);
    await page.keyboard.up('Control');
    await expect(page).toHaveURL(/\/settings$/);

    // Outside a Pillar, quick tap Ctrl+` jumps straight back to Tasks (index 0).
    await page.keyboard.press('Control+Backquote');
    await expect(page).toHaveURL(/\/tasks$/);

    // Clicking a Pillar tile switches immediately.
    await page.keyboard.down('Control');
    await page.keyboard.press('Backquote');
    await expect(switcher).toBeVisible();
    await options.filter({ hasText: 'Calendar' }).click();
    await page.keyboard.up('Control');
    await expect(switcher).toHaveCount(0);
    await expect(page).toHaveURL(/\/calendar/);
  });

  test('hands off cleanly from the ? shortcut card, works in inputs and above Workbench, and never pops up while recording Ctrl+` in /settings/shortcuts', async ({
    page,
    context,
    origin,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/setup', admin);
    await post(context, origin, '/notes', {
      name: 'SwitcherNote.md',
      content: '# SwitcherNote\n\nKeep typing here',
    });

    await page.goto('/mail');
    await expect(page.getByTestId('workspace-shell')).toBeVisible();
    await expect(page).toHaveURL(/\/mail$/);
    await page.goto('/notes');
    const list = page.getByRole('navigation', { name: 'Notes list' });
    await list.getByRole('link', { name: /SwitcherNote/ }).click();
    const editor = page.locator('.cm-content[aria-label="Note editor"]');
    await expect(editor).toBeVisible();

    const switcher = page.getByTestId('pillar-switcher');
    const card = page.getByTestId('shortcut-guide');

    // Open Workbench so we can confirm the Pillar switcher renders above it.
    await page.keyboard.press('Control+BracketRight');
    const workbench = page.getByTestId('workbench-drawer');
    await expect(workbench).toBeVisible();

    // Open the ? shortcut card while focused on the note link, then trigger Ctrl+`:
    // closes ? and opens the switcher above Workbench; cancelling restores focus to the note link.
    const noteLink = list.getByRole('link', { name: /SwitcherNote/ });
    await noteLink.focus();
    await expect(noteLink).toBeFocused();
    await page.keyboard.press('?');
    await expect(card).toBeVisible();
    await page.keyboard.down('Control');
    await page.keyboard.press('Backquote');
    await expect(card).toHaveCount(0);
    await expect(switcher).toBeVisible();

    const switcherZ = await switcher.evaluate((el) => Number(getComputedStyle(el).zIndex));
    const workbenchZ = await workbench.evaluate((el) => Number(getComputedStyle(el).zIndex));
    expect(switcherZ).toBeGreaterThan(workbenchZ);

    // Escape cancels cleanly without navigating away from Notes and preserves focus on the opener.
    await page.keyboard.press('Escape');
    await page.keyboard.up('Control');
    await expect(switcher).toHaveCount(0);
    await expect(page).toHaveURL(/\/notes/);
    await expect(noteLink).toBeFocused();

    // Window blur and document visibilitychange cancel an open switcher cleanly without navigating.
    await page.keyboard.down('Control');
    await page.keyboard.press('Backquote');
    await expect(switcher).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await expect(switcher).toHaveCount(0);
    await page.keyboard.up('Control');
    await expect(page).toHaveURL(/\/notes/);

    await page.keyboard.down('Control');
    await page.keyboard.press('Backquote');
    await expect(switcher).toBeVisible();
    await page.evaluate(() => {
      const original = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
      try {
        document.dispatchEvent(new Event('visibilitychange'));
      } finally {
        if (original) Object.defineProperty(document, 'visibilityState', original);
        else delete (document as unknown as Record<string, unknown>).visibilityState;
      }
    });
    await expect(switcher).toHaveCount(0);
    await page.keyboard.up('Control');
    await expect(page).toHaveURL(/\/notes/);

    // Works inside the CodeMirror editor: quick tap Ctrl+` switches back to Mail.
    await editor.click();
    await page.keyboard.press('Control+Backquote');
    await expect(page).toHaveURL(/\/mail$/);

    // Works inside a text input (Workspace Header search).
    const searchInput = page.getByTestId('header-search-input');
    await searchInput.click();
    await page.keyboard.press('Control+Backquote');
    await expect(page).toHaveURL(/\/notes(?:\/|$)/);

    // Recording Ctrl+` in /settings/shortcuts must NEVER pop up the Pillar switcher.
    await page.goto('/settings/shortcuts');
    const settings = page.getByTestId('shortcut-settings');
    await expect(settings).toBeVisible();
    await expect(settings).not.toContainText(/pillar/i);

    const switchAppBtn = keysButton(page, 'Go to', 'Switch app');
    await expect(switchAppBtn).toBeVisible();

    // Try recording Ctrl+` on another shortcut row: switcher stays hidden and conflict error appears.
    const goToDriveBtn = keysButton(page, 'Go to', 'Go to Drive');
    await goToDriveBtn.click();
    await expect(goToDriveBtn).toHaveAttribute('data-listening', 'true');
    await page.keyboard.down('Control');
    await page.keyboard.press('Backquote');
    await expect(switcher).toHaveCount(0);
    await page.keyboard.up('Control');
    await expect(switcher).toHaveCount(0);
    await expect(shortcutRow(page, 'Go to', 'Go to Drive').getByRole('alert')).toContainText(
      /Conflicts with “Switch app”/,
    );

    // Recording Ctrl+` on Switch app itself also does not open the switcher.
    await switchAppBtn.click();
    await expect(switchAppBtn).toHaveAttribute('data-listening', 'true');
    await page.keyboard.down('Control');
    await page.keyboard.press('Backquote');
    await expect(switcher).toHaveCount(0);
    await page.keyboard.up('Control');
    await expect(switcher).toHaveCount(0);
    await expect(page).toHaveURL(/\/settings\/shortcuts$/);

    // Rebinding Switch app to a plain key (`q`) enables non-modifier mode: ArrowRight/Tab + Enter commits.
    await switchAppBtn.click();
    await page.keyboard.press('q');
    await page.keyboard.press('Enter');
    await expect(switchAppBtn).toHaveAccessibleName(/, now Q$/);

    // Plain `q` is ignored inside the filter search box, and opens the switcher outside inputs.
    const filter = settings.getByRole('searchbox', { name: 'Filter shortcuts' });
    await filter.focus();
    await page.keyboard.type('q');
    await expect(filter).toHaveValue('q');
    await expect(switcher).toHaveCount(0);

    await filter.blur();
    await page.keyboard.press('q');
    await expect(switcher).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(switcher.getByRole('option').nth(1)).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Enter');
    await expect(switcher).toHaveCount(0);
    await expect(page).toHaveURL(/\/mail$/);
  });

  test('renders above an expanded top-layer Compose sheet when triggered', async ({
    page,
    context,
    origin,
    fakeMail,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/setup', admin);
    await connectLocalBridgeMailAccount(context, origin, fakeMail, {
      name: 'Personal',
      smtp_host: fakeMail.smtpHost,
      smtp_port: fakeMail.smtpPort,
      smtp_security: 'local_bridge',
    });

    await page.goto('/mail');
    await expect(page.getByRole('heading', { level: 1, name: 'Mail', exact: true })).toBeVisible();
    await page.getByTestId('header-new-primary').click();
    const compose = page.getByTestId('compose-sheet');
    await expect(compose).toBeVisible();
    await compose.getByRole('button', { name: 'Expand', exact: true }).click();
    await expect(compose).toHaveAttribute('data-view', 'expanded');

    // Holding Ctrl+` opens the Pillar switcher in the top layer ABOVE the expanded compose popover.
    await page.keyboard.down('Control');
    await page.keyboard.press('Backquote');
    const switcher = page.getByTestId('pillar-switcher');
    await expect(switcher).toBeVisible();
    const box = (await switcher.boundingBox())!;
    const hitSwitcherFirst = await page.evaluate(
      ({ x, y }) => {
        const hit = document.elementsFromPoint(x, y);
        const switcherIdx = hit.findIndex((el) => el.matches('[data-pillar-switcher]'));
        const composeIdx = hit.findIndex((el) => el.matches('.compose-sheet'));
        return switcherIdx !== -1 && (composeIdx === -1 || switcherIdx < composeIdx);
      },
      { x: box.x + box.width / 2, y: box.y + box.height / 2 },
    );
    expect(hitSwitcherFirst).toBe(true);

    // Escape cancels cleanly without switching away from Mail or dropping the Compose draft.
    await page.keyboard.press('Escape');
    await page.keyboard.up('Control');
    await expect(switcher).toHaveCount(0);
    await expect(compose).toBeVisible();
    await expect(page).toHaveURL(/\/mail$/);
  });
});
