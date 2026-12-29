import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { admin, expect, openUserMenu, post, test, visibleApp } from './instance';

test.describe.configure({ mode: 'parallel' });
test.use({ driveSeed: admin });

test.describe('Web React 19 Activity App host', () => {
  test('keeps visited Apps mounted without remounting, scopes App Drawer IDs, preserves window and inner scroll offsets across Rail switches, and scopes shell :has() layout rules', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const driveRoot = join(dataDir, 'storage', 'users', 'drive-smoke');
    for (let i = 1; i <= 40; i += 1) {
      await writeFile(
        join(driveRoot, `RootFile-${String(i).padStart(2, '0')}.txt`),
        `Content ${i}`,
      );
    }

    await page.setViewportSize({ width: 1440, height: 720 });
    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    await post(context, origin, '/drive/rescan');

    // Start on /drive: only drive is lazily mounted.
    await page.goto('/drive');
    await expect(visibleApp(page).getByRole('table', { name: 'All files list' })).toBeVisible();
    await expect(page.locator('.app-activity-slot[data-app]')).toHaveCount(1);
    await expect(page.locator('.app-activity-slot[data-app="drive"]')).toHaveAttribute(
      'data-activity-state',
      'visible',
    );

    // Scroll document down on /drive root so we can prove window scroll restoration on Navigation Rail return (not just Back).
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight))
      .toBeGreaterThan(300);
    await page.evaluate(() => window.scrollTo({ top: 340, behavior: 'instant' }));
    await expect
      .poll(() => page.evaluate(() => Math.round(window.scrollY)))
      .toBeGreaterThanOrEqual(320);

    // Stamp a marker property on Drive's DOM node to prove it is preserved (not remounted) across App switches.
    await page.evaluate(() => {
      const frame = document.querySelector(
        '[data-activity-state="visible"] [data-testid="pillar-frame"]',
      );
      (frame as unknown as { __outpostKeepAliveMarker?: string }).__outpostKeepAliveMarker =
        'drive-alive';
    });

    // Switch to Mail (a 100dvh multi-pane App with [data-bar-layout="panes"]).
    await page.getByTestId('nav-mail').click();
    await expect(page).toHaveURL(/\/mail/);
    await expect(visibleApp(page).locator('#pillar-sidebar-mail')).toBeVisible();
    await expect(page.locator('.app-activity-slot[data-app="mail"]')).toHaveAttribute(
      'data-activity-state',
      'visible',
    );
    await expect(page.locator('.app-activity-slot[data-app="drive"]')).toHaveAttribute(
      'data-activity-state',
      'hidden',
    );
    await expect(page.locator('.app-activity-slot[data-app="drive"]')).toHaveAttribute(
      'aria-hidden',
      'true',
    );
    await expect(page.locator('.app-activity-slot[data-app="drive"]')).toHaveAttribute('inert', '');

    // App Drawer IDs and aria-controls are uniquely scoped per App with zero duplicate IDs in the document.
    const drawerState = await page.evaluate(() => {
      const sidebars = Array.from(
        document.querySelectorAll<HTMLElement>('[data-testid="pillar-sidebar"]'),
      );
      const toggles = Array.from(
        document.querySelectorAll<HTMLElement>('[data-testid="sidebar-toggle"]'),
      );
      const ids = sidebars.map((el) => el.id).sort();
      const controls = toggles.map((el) => el.getAttribute('aria-controls')).sort();
      const uniqueIds = new Set(ids);
      return { ids, controls, hasDuplicates: uniqueIds.size !== ids.length };
    });
    expect(drawerState.ids).toEqual(['pillar-sidebar-drive', 'pillar-sidebar-mail']);
    expect(drawerState.controls).toEqual(['pillar-sidebar-drive', 'pillar-sidebar-mail']);
    expect(drawerState.hasDuplicates).toBe(false);

    // Switch to User Settings -> Keyboard shortcuts (tall document-scrolling page rendered on <Outlet />):
    // hidden Mail's [data-bar-layout="panes"] must NOT lock .workspace to 100dvh.
    const menu = await openUserMenu(page);
    await menu.getByRole('menuitem', { name: /^User Settings/ }).click();
    await expect(page).toHaveURL(/\/settings/);
    await page
      .getByRole('navigation', { name: 'User Settings sections' })
      .getByRole('link', { name: 'Keyboard shortcuts' })
      .click();
    await expect(page).toHaveURL(/\/settings\/shortcuts/);
    await expect(page.locator('[data-activity-state="visible"]')).toHaveCount(1);
    await expect(page.locator('.app-activity-slot[data-app="mail"]')).toHaveAttribute(
      'data-activity-state',
      'hidden',
    );
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight))
      .toBeGreaterThan(200);

    // Return to /drive via Navigation Rail click (bypassing browser Back native scroll restoration):
    // Drive must NOT remount and App Activity Host must restore window.scrollY after TanStack Router's onRendered reset.
    await page.getByTestId('nav-drive').click();
    await expect(page).toHaveURL(/\/drive/);
    await expect(page.locator('.app-activity-slot[data-app="drive"]')).toHaveAttribute(
      'data-activity-state',
      'visible',
    );

    const preservedMarker = await page.evaluate(() => {
      const frame = document.querySelector(
        '[data-activity-state="visible"] [data-testid="pillar-frame"]',
      );
      return (
        (frame as unknown as { __outpostKeepAliveMarker?: string })?.__outpostKeepAliveMarker ??
        null
      );
    });
    expect(preservedMarker).toBe('drive-alive');
    await expect
      .poll(() => page.evaluate(() => Math.round(window.scrollY)))
      .toBeGreaterThanOrEqual(320);

    // Drive's document-scrolling view must NOT be locked to 100dvh by hidden Mail's [data-bar-layout="panes"].
    const driveDocScroll = await page.evaluate(
      () => document.documentElement.scrollHeight - window.innerHeight,
    );
    expect(driveDocScroll).toBeGreaterThan(300);

    // Also prove inner overflow container scroll preservation across Navigation Rail switches using Notes list scroll.
    const notesDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(notesDir, { recursive: true });
    for (let i = 1; i <= 35; i += 1) {
      await writeFile(
        join(notesDir, `ScrollNote-${String(i).padStart(2, '0')}.md`),
        `# ScrollNote ${i}\n\nLine\n`,
      );
    }
    await post(context, origin, '/drive/rescan');
    await page.getByTestId('nav-notes').click();
    await expect(page).toHaveURL(/\/notes/);
    const notesListScroll = visibleApp(page).getByRole('navigation', { name: 'Notes list' });
    await expect(notesListScroll).toBeVisible();
    await expect
      .poll(() => notesListScroll.evaluate((el) => el.scrollHeight - el.clientHeight))
      .toBeGreaterThan(200);
    await notesListScroll.evaluate((el) => {
      el.scrollTop = 260;
    });
    await expect
      .poll(() => notesListScroll.evaluate((el) => Math.round(el.scrollTop)))
      .toBeGreaterThanOrEqual(240);

    await page.getByTestId('nav-mail').click();
    await expect(page.locator('.app-activity-slot[data-app="notes"]')).toHaveAttribute(
      'data-activity-state',
      'hidden',
    );
    await page.getByTestId('nav-notes').click();
    await expect(page.locator('.app-activity-slot[data-app="notes"]')).toHaveAttribute(
      'data-activity-state',
      'visible',
    );
    await expect
      .poll(() => notesListScroll.evaluate((el) => Math.round(el.scrollTop)))
      .toBeGreaterThanOrEqual(240);
  });

  test('closes native modal dialogs cleanly on browser Back so the page never becomes inert', async ({
    page,
    context,
    origin,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });

    const personal = await post<{ id: string }>(context, origin, '/address-books', {
      name: 'Personal',
    });
    await post(context, origin, `/address-books/${personal.id}/contacts`, {
      first_name: 'Ada',
      last_name: 'Lovelace',
    });

    // Visit Drive first so browser Back has a history target, then navigate to Contacts.
    await page.goto('/drive');
    await expect(visibleApp(page).getByRole('table', { name: 'All files list' })).toBeVisible();
    await page.getByTestId('nav-contacts').click();
    await expect(page).toHaveURL(/\/contacts/);
    await visibleApp(page)
      .getByTestId('pillar-sidebar')
      .getByRole('button', { name: 'Personal', exact: true })
      .click();
    const adaBtn = visibleApp(page).getByRole('button', { name: 'Ada Lovelace', exact: true });
    await expect(adaBtn).toBeVisible();

    // Open a native modal `<dialog>` (`showModal()`) via Contact Move to address book dialog, then press browser Back.
    await adaBtn.click({ button: 'right' });
    await page
      .getByRole('menu', { name: 'Actions for Ada Lovelace' })
      .getByRole('menuitem', { name: 'Move to address book…' })
      .click();
    const nativeDialog = visibleApp(page).locator('dialog.contact-bulk-dialog[open]');
    await expect(nativeDialog).toBeVisible();

    await page.goBack();
    await expect(page).toHaveURL(/\/drive/);
    await expect(page.locator('dialog[open]')).toHaveCount(0);

    // The page must remain fully interactive (not inert behind a hidden top-layer modal dialog).
    await page.getByTestId('nav-tasks').click();
    await expect(page).toHaveURL(/\/tasks/);
    await expect(page.locator('.app-activity-slot[data-app="tasks"]')).toHaveAttribute(
      'data-activity-state',
      'visible',
    );
  });

  test('caps live Activity slots to 3 MRU Apps on Phone look and isolates full-screen phone :has() rules', async ({
    browser,
    origin,
    dataDir,
  }) => {
    const notesDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(notesDir, { recursive: true });
    await writeFile(join(notesDir, 'PhoneNote.md'), '# PhoneNote\n\nBody text\n');

    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    try {
      const page = await context.newPage();
      await post(context, origin, '/auth/login', {
        identifier: admin.email,
        password: admin.password,
      });
      await post(context, origin, '/drive/rescan');

      // 1. Open Notes on phone and open PhoneNote full-screen (hides Workspace Header + Navigation Rail).
      await page.goto(`${origin}/notes`);
      await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
      await visibleApp(page)
        .getByRole('link', { name: /^PhoneNote/ })
        .click();
      await expect(page.getByTestId('note-title-input')).toHaveValue('PhoneNote');
      await expect(page.locator('.workspace-header')).toBeHidden();
      await expect(page.getByTestId('navigation-rail')).toBeHidden();

      // Switch directly to Mail via keyboard shortcut while Notes stays on data-phone-screen="note".
      await page.keyboard.press('Alt+Shift+KeyM');
      await expect(page).toHaveURL(/\/mail/);
      // Hidden Notes still has [data-phone-screen="note"] in DOM, yet Mail's header and rail MUST be visible!
      await expect(page.locator('.workspace-header')).toBeVisible();
      await expect(page.getByTestId('navigation-rail')).toBeVisible();

      // Now visit Calendar (3rd App) and Drive (4th App): on Phone look, live slots are capped at 3 MRU (Mail, Calendar, Drive), evicting Notes.
      await page.getByTestId('nav-calendar').click();
      await expect(page).toHaveURL(/\/calendar/);
      await expect(page.locator('.app-activity-slot[data-app]')).toHaveCount(3);

      await page.getByTestId('nav-drive').click();
      await expect(page).toHaveURL(/\/drive/);
      const mountedApps = await page
        .locator('.app-activity-slot[data-app]')
        .evaluateAll((els) => els.map((el) => el.getAttribute('data-app')).sort());
      expect(mountedApps).toEqual(['calendar', 'drive', 'mail']);
    } finally {
      await context.close();
    }
  });
});
