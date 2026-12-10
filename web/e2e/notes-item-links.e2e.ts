import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { admin, expect, post, setPreferences, test } from './instance';

test.describe('Styled mode external links and autolinks', () => {
  test.use({ driveSeed: admin });

  test('creates pretty clickable website links, handles bare autolinks, rejects dangerous schemes, and reveals source via Edit button and arrow keys', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const bareOriginUrl = `${origin}/healthz?src=bare`;
    const docsOriginUrl = `${origin}/healthz?src=docs`;
    const notesDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    const notePath = join(notesDir, 'Links.md');
    const initialSource = [
      '# Links',
      '',
      `Bare web: ${bareOriginUrl} and https://secure.example.test/info.`,
      'Angle: <https://angle.example.test/home> and mailto:team@example.test.',
      'Unsafe: [Run JS](javascript:alert(1)) [Data](data:text/html,<script>alert(1)</script>) [VB](vbscript:msgbox(1)) [MCP](outpost://notes/123).',
      '',
      'Outpost Docs',
    ].join('\n');
    await writeFile(notePath, initialSource);

    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.goto('/notes');
    await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Links/ }).click();

    const editor = page.getByRole('textbox', { name: 'Note editor' });
    const bar = page.getByRole('toolbar', { name: 'Formatting', exact: true });
    await expect(editor).toContainText('Outpost Docs');

    // 1. Dangerous schemes and MCP outpost:// never render as clickable links.
    for (const label of ['Run JS', 'Data', 'VB', 'MCP']) {
      await expect(editor.getByRole('link', { name: label })).toHaveCount(0);
    }

    // 2. Bare autolinks (http, https, mailto) and angle autolinks render as clickable new-tab links.
    const bareHttp = editor.getByRole('link', { name: bareOriginUrl });
    await expect(bareHttp).toBeVisible();
    await expect(bareHttp).toHaveAttribute('target', '_blank');
    await expect(bareHttp).toHaveAttribute('rel', 'noopener noreferrer');

    const bareHttps = editor.getByRole('link', { name: 'https://secure.example.test/info' });
    await expect(bareHttps).toBeVisible();
    await expect(bareHttps).toHaveAttribute('href', 'https://secure.example.test/info');
    await expect(bareHttps).toHaveAttribute('target', '_blank');
    await expect(bareHttps).toHaveAttribute('rel', 'noopener noreferrer');

    const angleLink = editor.getByRole('link', { name: 'https://angle.example.test/home' });
    await expect(angleLink).toBeVisible();
    await expect(editor).not.toContainText('<https://angle.example.test/home>');

    const bareMailto = editor.getByRole('link', { name: 'mailto:team@example.test' });
    await expect(bareMailto).toBeVisible();
    await expect(bareMailto).toHaveAttribute('href', 'mailto:team@example.test');
    await expect(bareMailto).toHaveAttribute('target', '_blank');
    await expect(bareMailto).toHaveAttribute('rel', 'noopener noreferrer');

    // Clicking a bare URL opens it in a new tab with no opener reference.
    const [barePopup] = await Promise.all([
      context.waitForEvent('page'),
      bareHttp.click(),
    ]);
    await barePopup.waitForLoadState('domcontentloaded');
    expect(barePopup.url()).toBe(bareOriginUrl);
    expect(await barePopup.evaluate(() => window.opener)).toBeNull();
    await barePopup.close();

    // 3. Create a Markdown link via the Formatting Bar Link button.
    await editor.click();
    await editor.press('ControlOrMeta+End');
    for (let i = 0; i < 'Outpost Docs'.length; i++) {
      await editor.press('Shift+ArrowLeft');
    }
    await bar.getByRole('button', { name: 'Link', exact: true }).click();
    // Placeholder URL is selected; typing replaces "https://".
    await page.keyboard.type(docsOriginUrl);
    const expectedSaved = initialSource.replace('Outpost Docs', `[Outpost Docs](${docsOriginUrl})`);
    await expect.poll(() => readFile(notePath, 'utf8')).toBe(expectedSaved);
    // While selection touches the link, raw Markdown stays visible.
    await expect(editor).toContainText(`[Outpost Docs](${docsOriginUrl})`);

    // Move cursor off the link: URL syntax hides and pretty clickable title renders.
    await editor.press('End');
    await editor.press('Enter');
    await page.keyboard.type('After');
    await expect.poll(() => readFile(notePath, 'utf8')).toBe(`${expectedSaved}\nAfter`);

    const prettyLink = editor.getByRole('link', { name: 'Outpost Docs' });
    await expect(prettyLink).toBeVisible();
    await expect(prettyLink).toHaveAttribute('href', docsOriginUrl);
    await expect(prettyLink).toHaveAttribute('target', '_blank');
    await expect(prettyLink).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(editor).not.toContainText(`](${docsOriginUrl})`);

    // 4. Clicking the pretty link opens a new tab with noopener,noreferrer.
    const [prettyPopup] = await Promise.all([
      context.waitForEvent('page'),
      prettyLink.click(),
    ]);
    await prettyPopup.waitForLoadState('domcontentloaded');
    expect(prettyPopup.url()).toBe(docsOriginUrl);
    expect(await prettyPopup.evaluate(() => window.opener)).toBeNull();
    await prettyPopup.close();

    // 5. Hovering or focusing the rendered link shows the accessible Edit button; clicking it reveals raw source.
    const editBtn = editor.getByRole('button', { name: 'Edit link source: Outpost Docs' });
    await page.mouse.move(0, 0);
    await expect(editBtn).toHaveCSS('opacity', '0');
    await prettyLink.hover();
    await expect(editBtn).toHaveCSS('opacity', '1');
    await editBtn.click();
    await expect(editor).toContainText(`[Outpost Docs](${docsOriginUrl})`);
    await expect(prettyLink).toHaveCount(0);

    // Move cursor away to re-conceal, then verify keyboard focus also reveals Edit.
    await editor.press('ControlOrMeta+End');
    await page.mouse.move(0, 0);
    await expect(prettyLink).toBeVisible();
    await expect(editBtn).toHaveCSS('opacity', '0');
    await prettyLink.focus();
    await expect(editBtn).toHaveCSS('opacity', '1');

    // 6. Moving the cursor into the link with arrow keys reveals the raw Markdown source for editing.
    await editor.click();
    await editor.press('ControlOrMeta+End');
    await expect(prettyLink).toBeVisible();
    await editor.press('ArrowUp');
    await expect(editor).toContainText(`[Outpost Docs](${docsOriginUrl})`);
    await expect(prettyLink).toHaveCount(0);

    // Edit the revealed title directly and confirm lossless save + re-conceal.
    await editor.press('Home');
    await editor.press('ArrowRight');
    await page.keyboard.type('New ');
    await editor.press('ControlOrMeta+End');
    const updatedLink = editor.getByRole('link', { name: 'New Outpost Docs' });
    await expect(updatedLink).toBeVisible();
    await expect.poll(() => readFile(notePath, 'utf8')).toBe(
      `${initialSource.replace('Outpost Docs', `[New Outpost Docs](${docsOriginUrl})`)}\nAfter`,
    );

    // 7. Switching to Raw mode shows literal Markdown without pretty widgets.
    await editor.press('ControlOrMeta+e');
    await expect(page.getByTestId('markdown-editor')).toHaveAttribute('data-mode', 'raw');
    await expect(editor.locator('a.cm-styled-external-link-anchor')).toHaveCount(0);
    await expect(editor).toContainText(`[New Outpost Docs](${docsOriginUrl})`);
    await editor.press('ControlOrMeta+e');
    await expect(updatedLink).toBeVisible();
  });

  test('renders external links cleanly across Scratchpad and all three Surface styles in light and dark modes', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const notesDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await writeFile(
      join(notesDir, 'Surfaces.md'),
      '# Surface Check\n\nCheck [Outpost Site](https://site.example.test) and https://status.example.test.\n',
    );

    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.goto('/notes');
    await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Surfaces/ }).click();
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    const link = editor.getByRole('link', { name: 'Outpost Site' });
    await expect(link).toBeVisible();

    const seenColorsByMode: Record<'light' | 'dark', Set<string>> = { light: new Set(), dark: new Set() };
    const seenBgByMode: Record<'light' | 'dark', Set<string>> = { light: new Set(), dark: new Set() };

    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      for (const mode of ['light', 'dark'] as const) {
        await setPreferences(context, origin, { surface, mode });
        await page.reload();
        await expect(page.locator('html')).toHaveAttribute('data-surface', surface);
        await expect(page.locator('html')).toHaveAttribute('data-mode', mode);
        await expect(link).toBeVisible();
        const metrics = await link.evaluate((el) => {
          const style = getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          const probe = document.createElement('span');
          probe.style.color = 'var(--accent-text)';
          document.body.append(probe);
          const expectedAccent = getComputedStyle(probe).color;
          probe.remove();
          const editorSurface = el.closest('.notes-editor-surface');
          const surfaceBg = editorSurface ? getComputedStyle(editorSurface).backgroundColor : '';
          return {
            width: rect.width,
            height: rect.height,
            textDecorationLine: style.textDecorationLine,
            color: style.color,
            expectedAccent,
            surfaceBg,
            docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          };
        });
        expect(metrics.width).toBeGreaterThan(20);
        expect(metrics.height).toBeGreaterThan(10);
        expect(metrics.textDecorationLine).toContain('underline');
        expect(metrics.color).toBe(metrics.expectedAccent);
        expect(metrics.color).not.toBe(metrics.surfaceBg);
        expect(metrics.docOverflow).toBe(false);
        seenColorsByMode[mode].add(metrics.color);
        seenBgByMode[mode].add(metrics.surfaceBg);
      }
    }
    // Light and dark modes resolve to distinct accent link colors and editor surface backgrounds.
    expect([...seenColorsByMode.light][0]).not.toBe([...seenColorsByMode.dark][0]);
    expect([...seenBgByMode.light][0]).not.toBe([...seenBgByMode.dark][0]);

    // Verify standalone Scratchpad also renders pretty clickable external links in Styled mode.
    await page.getByTestId('notes-nav-scratchpad').click();
    const scratchpadHost = page.getByTestId('notes-scratchpad-editor');
    await expect(scratchpadHost).toHaveAttribute('data-editor-surface', 'scratchpad');
    const scratchpad = scratchpadHost.locator('.cm-content');
    await scratchpad.click();
    await page.keyboard.type('Check [Pad Link](https://pad.example.test)\nNext line');
    const padLink = scratchpadHost.getByRole('link', { name: 'Pad Link' });
    await expect(padLink).toBeVisible();
    await expect(padLink).toHaveAttribute('href', 'https://pad.example.test/');
    await expect(padLink).toHaveAttribute('target', '_blank');
    await expect(padLink).toHaveAttribute('rel', 'noopener noreferrer');
  });
});

test.describe('Styled mode outpost-item:// Item Links', () => {
  test.use({ driveSeed: admin });

  test('renders outpost-item:// widgets with kind icons, hover/Edit reveal, Pillar navigation, trashed/deleted/disabled feedback, and Task description exclusion', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

    // Seed real resources across Contacts, Tasks, Calendar, Drive, and Notes.
    const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'Team' });
    const contact = await post<{ id: string }>(context, origin, `/address-books/${book.id}/contacts`, {
      first_name: 'Dana',
      last_name: 'Vance',
      details: [{ kind: 'EMAIL', line: -1, label: 'Work', value: 'dana@example.test' }],
    });

    const liveTask = await post<{ id: string; ref: string; etag: string }>(context, origin, '/tasks', {
      title: 'Finalize launch budget',
    });
    const trashedTask = await post<{ id: string; ref: string; etag: string }>(context, origin, '/tasks', {
      title: 'Old errant task',
    });
    const deleteTaskRes = await context.request.delete(`${origin}/api/v1/tasks/${trashedTask.id}`, {
      headers: { Origin: origin, 'If-Match': trashedTask.etag },
    });
    expect(deleteTaskRes.status()).toBe(204);

    const cal = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
    const recEvent = await post<{ id: string }>(context, origin, '/calendar/events', {
      calendar_id: cal.id,
      icalendar: [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Outpost//Test//EN',
        'BEGIN:VEVENT',
        'UID:weekly-standup-e2e@example.test',
        'DTSTAMP:20261201T090000Z',
        'DTSTART:20261207T090000Z',
        'DTEND:20261207T093000Z',
        'RRULE:FREQ=WEEKLY;COUNT=5',
        'SUMMARY:Weekly Standup',
        'END:VEVENT',
        'END:VCALENDAR',
        '',
      ].join('\r\n'),
    });

    const projectsFolder = await post<{ id: string }>(context, origin, '/drive/items/folders', { name: 'Projects' });
    const destNote = await post<{ id: string }>(context, origin, '/notes', {
      name: 'Destination.md',
      content: '# Destination Note\n\nTarget note body.\n',
    });
    const destNoteID = destNote.id;

    const driveRoot = join(dataDir, 'storage', 'users', 'drive-smoke');
    await writeFile(join(driveRoot, 'Projects', 'brief.txt'), 'Launch brief contents\n');
    await writeFile(join(driveRoot, 'old.txt'), 'Old file to trash\n');
    await post(context, origin, '/drive/rescan');

    let oldFileID: string | undefined;
    await expect.poll(async () => {
      const res = await context.request.get(`${origin}/api/v1/drive/items`);
      if (!res.ok()) return undefined;
      const items = (await res.json()).items as Array<{ id: string; name: string }> | undefined;
      oldFileID = items?.find((i) => i.name === 'old.txt')?.id;
      return oldFileID;
    }, { timeout: 15_000 }).toBeTruthy();

    let briefFileID: string | undefined;
    await expect.poll(async () => {
      const res = await context.request.get(`${origin}/api/v1/drive/items?parent_id=${projectsFolder.id}`);
      if (!res.ok()) return undefined;
      const items = (await res.json()).items as Array<{ id: string; name: string }> | undefined;
      briefFileID = items?.find((i) => i.name === 'brief.txt')?.id;
      return briefFileID;
    }, { timeout: 15_000 }).toBeTruthy();

    const trashRes = await context.request.post(`${origin}/api/v1/drive/trash`, {
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      data: { item_ids: [oldFileID] },
    });
    expect(trashRes.status()).toBe(204);

    const contactURI = `outpost-item://contact/${contact.id}`;
    const taskURI = `outpost-item://task/${liveTask.ref}`;
    const eventURI = `outpost-item://event/${recEvent.id}?uid=weekly-standup-e2e%40example.test&occ=2026-12-14T09%3A00%3A00Z&date=2026-12-14`;
    const fileURI = `outpost-item://file/${briefFileID}`;
    const folderURI = `outpost-item://file/${projectsFolder.id}`;
    const noteURI = `outpost-item://note/${destNoteID}`;
    const trashedFileURI = `outpost-item://file/${oldFileID}`;
    const trashedTaskURI = `outpost-item://task/${trashedTask.ref}`;
    const deletedContactURI = 'outpost-item://contact/cnt_00000000-0000-0000-0000-000000000000';
    const disabledMailURI = 'outpost-item://email/msg_00000000-0000-0000-0000-000000000000';

    const hostNote = await post<{ id: string }>(context, origin, '/notes', {
      name: 'Item Links Hub.md',
      content: [
        '# Item Links Hub',
        '',
        `Contact: [Dana Vance](${contactURI})`,
        `Task: [Finalize launch budget](${taskURI})`,
        `Event: [Weekly Standup](${eventURI})`,
        `File: [brief.txt](${fileURI})`,
        `Folder: [Projects](${folderURI})`,
        `Note: [Destination](${noteURI})`,
        `Trashed file: [Old File](${trashedFileURI})`,
        `Trashed task: [Old Task](${trashedTaskURI})`,
        `Deleted contact: [Gone Contact](${deletedContactURI})`,
        `Disabled mail: [Disabled Mail](${disabledMailURI})`,
        '',
        'Tail line',
      ].join('\n'),
    });

    const openHostNote = async () => {
      await page.goto(`/notes/${hostNote.id}`);
      await expect(page.getByRole('textbox', { name: 'Note editor' })).toContainText('Tail line');
    };

    await openHostNote();
    const editor = page.getByRole('textbox', { name: 'Note editor' });

    // 1. URIs are hidden and every Pillar kind renders with its matching icon.
    await expect(editor).not.toContainText('outpost-item://');
    for (const [label, kind] of [
      ['Dana Vance', 'contact'],
      ['Finalize launch budget', 'task'],
      ['Weekly Standup', 'event'],
      ['brief.txt', 'file'],
      ['Projects', 'file'],
      ['Destination', 'note'],
      ['Disabled Mail', 'email'],
    ] as const) {
      const trigger = editor.locator(`.cm-styled-item-link-trigger[data-item-kind="${kind}"]`, { hasText: label });
      await expect(trigger).toBeVisible();
      await expect(trigger.locator(`svg[data-item-icon="${kind}"]`)).toBeVisible();
    }

    // 2. Hover and focus show the Edit button; clicking Edit reveals raw Markdown; moving away re-conceals.
    const contactTrigger = editor.locator('.cm-styled-item-link-trigger[data-item-kind="contact"]', { hasText: 'Dana Vance' });
    const contactEdit = editor.getByRole('button', { name: 'Edit item link source: Dana Vance' });
    await page.mouse.move(0, 0);
    await expect(contactEdit).toHaveCSS('opacity', '0');
    await contactTrigger.hover();
    await expect(contactEdit).toHaveCSS('opacity', '1');
    await contactEdit.click();
    await expect(editor).toContainText(`[Dana Vance](${contactURI})`);
    await expect(contactTrigger).toHaveCount(0);

    // Move cursor to end to re-conceal, then verify focus reveals Edit and arrow keys reveal source.
    await editor.press('ControlOrMeta+End');
    await page.mouse.move(0, 0);
    await expect(contactTrigger).toBeVisible();
    await contactTrigger.focus();
    await expect(contactEdit).toHaveCSS('opacity', '1');

    // Arrow-key navigation into the disabled mail link on the line above the blank line reveals its Markdown source.
    await editor.click();
    await editor.press('ControlOrMeta+End');
    await editor.press('ArrowUp');
    await editor.press('ArrowLeft');
    await expect(editor).toContainText(`[Disabled Mail](${disabledMailURI})`);

    // Raw mode shows literal Markdown with zero item link widgets.
    await editor.press('ControlOrMeta+e');
    await expect(page.getByTestId('markdown-editor')).toHaveAttribute('data-mode', 'raw');
    await expect(editor.locator('.cm-styled-item-link-trigger')).toHaveCount(0);
    await expect(editor).toContainText(`[Dana Vance](${contactURI})`);
    await editor.press('ControlOrMeta+e');
    await expect(page.getByTestId('markdown-editor')).toHaveAttribute('data-mode', 'styled');
    await editor.press('ControlOrMeta+End');
    await expect(contactTrigger).toBeVisible();

    // 3. Click-through navigation across live Pillars.
    await contactTrigger.click();
    await expect(page).toHaveURL(new RegExp(`/contacts\\?.*contact=${contact.id}`));
    await expect(page.getByText('Dana Vance').first()).toBeVisible();

    await openHostNote();
    await editor.locator('.cm-styled-item-link-trigger[data-item-kind="task"]', { hasText: 'Finalize launch budget' }).click();
    await expect(page).toHaveURL(new RegExp(`/tasks/${liveTask.ref}`));
    await expect(page.getByTestId('task-dialog-main')).toBeVisible();

    await openHostNote();
    await editor.locator('.cm-styled-item-link-trigger[data-item-kind="event"]', { hasText: 'Weekly Standup' }).click();
    await expect(page).toHaveURL(new RegExp(`/calendar\\?.*event=${recEvent.id}`));
    expect(new URL(page.url()).searchParams.get('occurrence')).toBe('2026-12-14T09:00:00Z');
    expect(new URL(page.url()).searchParams.get('occurrenceDate')).toBe('2026-12-14');

    await openHostNote();
    await editor.locator('.cm-styled-item-link-trigger[data-item-kind="file"]', { hasText: 'brief.txt' }).click();
    await expect(page).toHaveURL(new RegExp(`/drive\\?.*preview=${briefFileID}`));

    await openHostNote();
    await editor.locator('.cm-styled-item-link-trigger[data-item-kind="file"]', { hasText: 'Projects' }).click();
    await expect(page).toHaveURL(new RegExp(`/drive\\?.*folder=${projectsFolder.id}`));

    await openHostNote();
    await editor.locator('.cm-styled-item-link-trigger[data-item-kind="note"]', { hasText: 'Destination' }).click();
    await expect(page).toHaveURL(new RegExp(`/notes/${destNoteID}`));
    await expect(editor).toContainText('Target note body.');

    // 4. Deleted, disabled-Pillar, and trashed feedback.
    await openHostNote();
    await editor.locator('.cm-styled-item-link-trigger[data-item-kind="contact"]', { hasText: 'Gone Contact' }).click();
    await expect(page.getByTestId('toast').filter({ hasText: 'This contact was deleted.' })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/notes/${hostNote.id}`));

    await page.route('**/api/v1/notes/resolve-item-link', async (route) => {
      const body = route.request().postDataJSON() as { kind?: string };
      if (body?.kind === 'email') {
        await route.fulfill({
          status: 503,
          contentType: 'application/problem+json',
          body: JSON.stringify({
            type: 'urn:outpost:error:pillar_disabled',
            title: 'Service Unavailable',
            status: 503,
            code: 'pillar_disabled',
            detail: 'Email is turned off in this Workspace.',
          }),
        });
        return;
      }
      await route.continue();
    });
    await editor.locator('.cm-styled-item-link-trigger[data-item-kind="email"]', { hasText: 'Disabled Mail' }).click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Email is turned off in this Workspace.' })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/notes/${hostNote.id}`));
    await page.unroute('**/api/v1/notes/resolve-item-link');

    await editor.locator('.cm-styled-item-link-trigger[data-item-kind="file"]', { hasText: 'Old File' }).click();
    await expect(page).toHaveURL(/\/drive\?.*view=trash/);
    await expect(page.getByTestId('toast').filter({ hasText: 'This file is in Trash.' })).toBeVisible();

    await openHostNote();
    await editor.locator('.cm-styled-item-link-trigger[data-item-kind="task"]', { hasText: 'Old Task' }).click();
    await expect(page).toHaveURL(new RegExp(`/tasks/${trashedTask.ref}\\?.*view=trash`));
    await expect(page.getByTestId('toast').filter({ hasText: 'This task is in Trash.' })).toBeVisible();

    // 5. Scratchpad enables Styled outpost-item:// widgets; Task descriptions gate them OFF.
    await page.goto('/notes?view=scratchpad');
    const scratchpadHost = page.getByTestId('notes-scratchpad-editor');
    await expect(scratchpadHost).toHaveAttribute('data-editor-surface', 'scratchpad');
    await scratchpadHost.locator('.cm-content').click();
    await page.keyboard.type(`Pad ref: [Budget](${taskURI})\nDone`);
    await expect(scratchpadHost.locator('.cm-styled-item-link-trigger[data-item-kind="task"]', { hasText: 'Budget' })).toBeVisible();

    await page.goto(`/tasks/${liveTask.ref}`);
    const taskDialog = page.getByTestId('task-dialog-main');
    await expect(taskDialog).toBeVisible();
    const taskDescEditor = taskDialog.locator('[data-editor-surface="task"]');
    await expect(taskDescEditor).toBeVisible();
    await taskDescEditor.locator('.cm-content').click();
    await page.keyboard.type(`Task ref: [Budget](${taskURI})\nNext`);
    await expect(taskDescEditor).toContainText(`[Budget](${taskURI})`);
    await expect(taskDescEditor.locator('.cm-styled-item-link-trigger')).toHaveCount(0);
  });

  test('renders outpost-item:// widgets cleanly across all three Surface styles in light and dark modes', async ({
    page,
    context,
    origin,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

    const note = await post<{ id: string }>(context, origin, '/notes', {
      name: 'Item Surface Check.md',
      content: '# Surface Check\n\nSee [Launch Task](outpost-item://task/T-01) and [Team Mail](outpost-item://email/msg_1).\n\nFooter',
    });

    await page.goto(`/notes/${note.id}`);
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    const trigger = editor.locator('.cm-styled-item-link-trigger[data-item-kind="task"]', { hasText: 'Launch Task' });
    await expect(trigger).toBeVisible();

    const seenBgByMode: Record<'light' | 'dark', Set<string>> = { light: new Set(), dark: new Set() };

    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      for (const mode of ['light', 'dark'] as const) {
        await setPreferences(context, origin, { surface, mode });
        await page.reload();
        await expect(page.locator('html')).toHaveAttribute('data-surface', surface);
        await expect(page.locator('html')).toHaveAttribute('data-mode', mode);
        await expect(trigger).toBeVisible();

        const metrics = await trigger.evaluate((el) => {
          const style = getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          const icon = el.querySelector('svg');
          const iconRect = icon?.getBoundingClientRect();
          const editorSurface = el.closest('.notes-editor-surface');
          const surfaceBg = editorSurface ? getComputedStyle(editorSurface).backgroundColor : '';
          return {
            width: rect.width,
            height: rect.height,
            iconWidth: iconRect?.width ?? 0,
            color: style.color,
            bg: style.backgroundColor,
            surfaceBg,
            docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          };
        });
        expect(metrics.width).toBeGreaterThan(40);
        expect(metrics.height).toBeGreaterThan(14);
        expect(metrics.iconWidth).toBeGreaterThan(8);
        expect(metrics.color).not.toBe(metrics.bg);
        expect(metrics.docOverflow).toBe(false);
        seenBgByMode[mode].add(metrics.surfaceBg);
      }
    }
    expect([...seenBgByMode.light][0]).not.toBe([...seenBgByMode.dark][0]);
  });
});

test.describe('@ Item Link autocomplete and Formatting Bar @ button', () => {
  test.use({ driveSeed: admin });

  test('supports bare @ recent items without search, multi-Pillar @ search, Note wikilinks, durable Event URIs, FormatBar @ button across Notes/Scratchpad/Workbench, email exclusion, and Task exclusion', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

    // Seed resources across Contacts, Tasks, Calendar, Drive, and Notes.
    const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'Team' });
    const contact = await post<{ id: string }>(context, origin, `/address-books/${book.id}/contacts`, {
      first_name: 'Nora',
      last_name: 'Solis',
      details: [{ kind: 'EMAIL', line: -1, label: 'Work', value: 'nora@example.test' }],
    });

    const task = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
      title: 'Audit Aurora metrics',
    });

    const cal = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
    const event = await post<{ id: string }>(context, origin, '/calendar/events', {
      calendar_id: cal.id,
      icalendar: [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Outpost//Test//EN',
        'BEGIN:VEVENT',
        'UID:aurora-sync-e2e@example.test',
        'DTSTAMP:20261201T090000Z',
        'DTSTART:20261215T100000Z',
        'DTEND:20261215T103000Z',
        'SUMMARY:Aurora Sync',
        'END:VEVENT',
        'END:VCALENDAR',
        '',
      ].join('\r\n'),
    });

    const destNote = await post<{ id: string }>(context, origin, '/notes', {
      name: 'Aurora Guide.md',
      content: '# Aurora Guide\n\nDestination note body.\n',
    });

    const driveRoot = join(dataDir, 'storage', 'users', 'drive-smoke');
    await writeFile(join(driveRoot, 'aurora-spec.txt'), 'Aurora spec contents\n');
    await writeFile(join(driveRoot, 'DriveDoc.md'), '# Drive Doc\n\n');
    await post(context, origin, '/drive/rescan');

    let specFileID: string | undefined;
    let driveDocID: string | undefined;
    await expect.poll(async () => {
      const res = await context.request.get(`${origin}/api/v1/drive/items`);
      if (!res.ok()) return undefined;
      const items = (await res.json()).items as Array<{ id: string; name: string }> | undefined;
      specFileID = items?.find((i) => i.name === 'aurora-spec.txt')?.id;
      driveDocID = items?.find((i) => i.name === 'DriveDoc.md')?.id;
      return specFileID && driveDocID ? specFileID : undefined;
    }, { timeout: 15_000 }).toBeTruthy();

    const hostNote = await post<{ id: string }>(context, origin, '/notes', {
      name: 'At Picker Host.md',
      content: '# At Picker Host\n\n',
    });
    const hostNotePath = join(driveRoot, 'Notes', 'At Picker Host.md');

    // Visit Contact and Task first so recent-items is populated naturally.
    await page.goto(`/contacts?contact=${contact.id}`);
    await expect(page.getByText('Nora Solis').first()).toBeVisible();
    await page.goto(`/tasks/${task.ref}`);
    await expect(page.getByTestId('task-dialog-main')).toBeVisible();

    await page.goto(`/notes/${hostNote.id}`);
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    const bar = page.getByRole('toolbar', { name: 'Formatting', exact: true });
    await expect(editor).toBeVisible();

    // 1. Bare `@` shows recent items immediately with ZERO /api/v1/search requests.
    let searchRequests = 0;
    const onRequest = (req: { url: () => string }) => {
      if (req.url().includes('/api/v1/search')) searchRequests++;
    };
    page.on('request', onRequest);

    await editor.click();
    await editor.press('ControlOrMeta+End');
    await page.keyboard.type('Email alice@example.com should stay plain.\nSee @');

    const tooltip = page.locator('.cm-tooltip-autocomplete');
    await expect(tooltip).toBeVisible();
    await expect(tooltip.locator('completion-section')).toHaveText('Recently opened');
    const recentTaskOpt = tooltip.locator('li.cm-item-link-option', { hasText: 'Audit Aurora metrics' });
    await expect(recentTaskOpt).toBeVisible();
    await expect(recentTaskOpt.locator('.cm-item-link-option-badge')).toHaveText('Task');
    await expect(recentTaskOpt.locator('.cm-item-link-option-sub')).toContainText(task.ref);
    expect(searchRequests).toBe(0);

    // Pick Task from bare `@` recent items -> inserts [Audit Aurora metrics](outpost-item://task/T-...)
    await recentTaskOpt.click();
    await page.keyboard.type('\n');
    await expect.poll(() => readFile(hostNotePath, 'utf8')).toContain(
      `[Audit Aurora metrics](outpost-item://task/${task.ref})`,
    );

    // 2. Typing `@Aurora` queries /api/v1/search across Pillars with badges and subtitles.
    const searchResponse = page.waitForResponse((res) =>
      res.url().includes('/api/v1/search') && res.url().includes('q=Aurora') && res.status() === 200,
    );
    await page.keyboard.type('Note: @Aurora');
    await searchResponse;
    await expect(tooltip).toBeVisible();

    // Picking a Note inserts a standard `[[Aurora Guide]]` wikilink.
    const noteOpt = tooltip.locator('li.cm-item-link-option', { hasText: 'Aurora Guide' });
    await expect(noteOpt).toBeVisible();
    await expect(noteOpt.locator('.cm-item-link-option-badge')).toHaveText('Note');
    await noteOpt.click();
    await page.keyboard.type('\n');
    await expect.poll(() => readFile(hostNotePath, 'utf8')).toContain('Note: [[Aurora Guide]]');

    // 3. Picking a Calendar event resolves durable ?uid= via /api/v1/notes/resolve-item-link before inserting.
    const eventResolveResponse = page.waitForResponse((res) =>
      res.url().includes('/api/v1/notes/resolve-item-link') && res.status() === 200,
    );
    await page.keyboard.type('Event: @Aurora');
    const eventOpt = tooltip.locator('li.cm-item-link-option', { hasText: 'Aurora Sync' });
    await expect(eventOpt).toBeVisible();
    await expect(eventOpt.locator('.cm-item-link-option-badge')).toHaveText('Calendar');
    await eventOpt.click();
    await eventResolveResponse;
    await page.keyboard.type('\n');
    await expect.poll(() => readFile(hostNotePath, 'utf8')).toContain(
      `Event: [Aurora Sync](outpost-item://event/${event.id}?uid=aurora-sync-e2e%40example.test)`,
    );

    // 4. Picking a Drive file inserts [aurora-spec.txt](outpost-item://file/<id>).
    await page.keyboard.type('File: @aurora-spec');
    const fileOpt = tooltip.locator('li.cm-item-link-option', { hasText: 'aurora-spec.txt' });
    await expect(fileOpt).toBeVisible();
    await expect(fileOpt.locator('.cm-item-link-option-badge')).toHaveText('Drive');
    await fileOpt.click();
    await page.keyboard.type('\n');
    await expect.poll(() => readFile(hostNotePath, 'utf8')).toContain(
      `File: [aurora-spec.txt](outpost-item://file/${specFileID})`,
    );

    // 5. Clicking the Formatting Bar `@` ("Link Outpost item") button inserts `@` (spacing cleanly after a word) and opens the picker.
    await page.keyboard.type('Contact:');
    const atButton = bar.getByRole('button', { name: 'Link Outpost item' });
    await expect(atButton).toBeVisible();
    await atButton.click();
    await expect(tooltip).toBeVisible();
    const contactSearchResponse = page.waitForResponse((res) =>
      res.url().includes('/api/v1/search') && res.url().includes('q=Nora') && res.status() === 200,
    );
    await page.keyboard.type('Nora');
    await contactSearchResponse;
    await expect(tooltip.locator('completion-section', { hasText: 'Contacts' })).toBeVisible();
    const contactOpt = tooltip.locator('li.cm-item-link-option', { hasText: 'Nora Solis' });
    await expect(contactOpt).toBeVisible();
    await expect(contactOpt.locator('.cm-item-link-option-badge')).toHaveText('Contact');
    await contactOpt.click();
    await page.keyboard.type('\nEnd line');
    await expect.poll(() => readFile(hostNotePath, 'utf8')).toContain(
      `Contact: [Nora Solis](outpost-item://contact/${contact.id})`,
    );

    // Confirm `alice@example.com` stayed plain text and did not get turned into an item link.
    const savedSource = await readFile(hostNotePath, 'utf8');
    expect(savedSource).toContain('Email alice@example.com should stay plain.');

    // 6. Verify `[[` stays strictly Notes-only in Notes documents (no Task or Contact options).
    await page.keyboard.type('\n[[Aurora');
    await expect(tooltip).toBeVisible();
    await expect(tooltip.locator('li[role="option"]', { hasText: 'Aurora Guide' })).toBeVisible();
    await expect(tooltip.locator('li[role="option"]', { hasText: 'Audit Aurora metrics' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(tooltip).toHaveCount(0);
    // Clean up trailing `[[Aurora` line so widgets below stay settled.
    await editor.press('ControlOrMeta+z');

    // 7. Click through inserted Note wikilink and inserted Contact Item Link.
    const wikiLink = editor.locator('.cm-note-wikilink a', { hasText: 'Aurora Guide' });
    await expect(wikiLink).toBeVisible();
    await wikiLink.click();
    await expect(page).toHaveURL(new RegExp(`/notes/${destNote.id}`));
    await expect(editor).toContainText('Destination note body.');

    await page.goto(`/notes/${hostNote.id}`);
    await expect(editor).toContainText('End line');
    const insertedContactTrigger = editor.locator('.cm-styled-item-link-trigger[data-item-kind="contact"]', {
      hasText: 'Nora Solis',
    });
    await expect(insertedContactTrigger).toBeVisible();
    await insertedContactTrigger.click();
    await expect(page).toHaveURL(new RegExp(`/contacts\\?.*contact=${contact.id}`));

    // 8. Scratchpad & Workbench Scratchpad: `@` works inline and via Workbench Insert overflow menu.
    await page.goto('/notes?view=scratchpad');
    const scratchpadHost = page.getByTestId('notes-scratchpad-editor');
    await expect(scratchpadHost).toHaveAttribute('data-editor-surface', 'scratchpad');
    const padBar = page.getByRole('toolbar', { name: 'Formatting', exact: true });
    await expect(padBar.getByRole('button', { name: 'Link Outpost item' })).toBeVisible();
    await scratchpadHost.locator('.cm-content').click();
    await padBar.getByRole('button', { name: 'Link Outpost item' }).click();
    await expect(tooltip).toBeVisible();
    const padContactOpt = tooltip.locator('li.cm-item-link-option', { hasText: 'Nora Solis' });
    await expect(padContactOpt).toBeVisible();
    await padContactOpt.click();
    await page.keyboard.type('\nPad end');
    await expect(
      scratchpadHost.locator('.cm-styled-item-link-trigger[data-item-kind="contact"]', { hasText: 'Nora Solis' }),
    ).toBeVisible();

    // Open Workbench drawer and verify Link Outpost item is inside the Insert menu and opens picker.
    await page.getByTestId('workbench-toggle').click();
    await page.getByTestId('workbench-tab-scratchpad').click();
    const wbPanel = page.getByTestId('workbench-scratchpad');
    await expect(wbPanel).toBeVisible();
    const wbBar = wbPanel.getByRole('toolbar', { name: 'Formatting', exact: true });
    await expect(wbBar).toHaveAttribute('data-overflow', 'compact');
    const wbEditor = wbPanel.getByTestId('workbench-scratchpad-editor').locator('.cm-content');
    await wbEditor.click();
    await wbEditor.press('ControlOrMeta+End');
    await wbBar.getByRole('button', { name: 'Insert', exact: true }).click();
    const wbItemLinkMenuItem = page.getByRole('menuitem', { name: 'Link Outpost item' });
    await expect(wbItemLinkMenuItem).toBeVisible();
    await wbItemLinkMenuItem.click();
    await expect(wbPanel.locator('.cm-tooltip-autocomplete')).toBeVisible();
    await page.keyboard.press('Escape');

    // 9. Standalone Drive Markdown (outside Notes/): `@` button works and picking a Note inserts a clickable outpost-item://note/ link.
    await page.goto(`/drive?file=${driveDocID}`);
    const driveBar = page.getByRole('toolbar', { name: 'Formatting', exact: true });
    await expect(driveBar).toHaveAttribute('data-format-surface', 'drive');
    const driveEditor = page.getByRole('textbox', { name: 'Note editor' });
    await expect(driveEditor).toBeVisible();
    await driveEditor.click();
    await driveEditor.press('ControlOrMeta+End');
    await driveBar.getByRole('button', { name: 'Link Outpost item' }).click();
    await expect(tooltip).toBeVisible();
    const driveNoteSearch = page.waitForResponse((res) =>
      res.url().includes('/api/v1/search') && res.url().includes('q=Aurora') && res.status() === 200,
    );
    await page.keyboard.type('Aurora');
    await driveNoteSearch;
    const driveNoteOpt = tooltip.locator('li.cm-item-link-option', { hasText: 'Aurora Guide' });
    await expect(driveNoteOpt).toBeVisible();
    await driveNoteOpt.click();
    await page.keyboard.type('\nDrive end');
    await expect.poll(() => readFile(join(driveRoot, 'DriveDoc.md'), 'utf8')).toContain(
      `[Aurora Guide](outpost-item://note/${destNote.id})`,
    );
    const driveNoteTrigger = driveEditor.locator('.cm-styled-item-link-trigger[data-item-kind="note"]', {
      hasText: 'Aurora Guide',
    });
    await expect(driveNoteTrigger).toBeVisible();
    await driveNoteTrigger.click();
    await expect(page).toHaveURL(new RegExp(`/notes/${destNote.id}`));

    // 10. Task descriptions do NOT get cross-Pillar `@` autocomplete or `@` button.
    await page.goto(`/tasks/${task.ref}`);
    const taskDialog = page.getByTestId('task-dialog-main');
    await expect(taskDialog).toBeVisible();
    await expect(taskDialog.getByRole('button', { name: 'Link Outpost item' })).toHaveCount(0);
    const taskDescEditor = taskDialog.locator('[data-editor-surface="task"]');
    await taskDescEditor.locator('.cm-content').click();
    // Prove autocomplete itself is active in the Task description editor via `[[`, then confirm `@` stays silent with zero search requests.
    await page.keyboard.type('[[Aurora');
    await expect(page.locator('.cm-tooltip-autocomplete')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.cm-tooltip-autocomplete')).toHaveCount(0);
    const searchCountBeforeAt = searchRequests;
    await page.keyboard.type('\nPing @Nora');
    await expect(taskDescEditor).toContainText('Ping @Nora');
    await expect(page.locator('.cm-tooltip-autocomplete')).toHaveCount(0);
    expect(searchRequests).toBe(searchCountBeforeAt);

    page.off('request', onRequest);
  });

  test('renders @ Item Link autocomplete cleanly across all three Surface styles in light and dark modes', async ({
    page,
    context,
    origin,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

    const task = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
      title: 'Surface Check Task',
    });
    const note = await post<{ id: string }>(context, origin, '/notes', {
      name: 'Autocomplete Surfaces.md',
      content: '# Autocomplete Surfaces\n\n',
    });

    // Populate recent-items by visiting the Task.
    await page.goto(`/tasks/${task.ref}`);
    await expect(page.getByTestId('task-dialog-main')).toBeVisible();

    await page.goto(`/notes/${note.id}`);
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    await expect(editor).toBeVisible();

    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      for (const mode of ['light', 'dark'] as const) {
        await setPreferences(context, origin, { surface, mode });
        await page.reload();
        await expect(page.locator('html')).toHaveAttribute('data-surface', surface);
        await expect(page.locator('html')).toHaveAttribute('data-mode', mode);
        await expect(editor).toBeVisible();

        const bar = page.getByRole('toolbar', { name: 'Formatting', exact: true });
        await editor.click();
        await editor.press('ControlOrMeta+End');
        await bar.getByRole('button', { name: 'Link Outpost item' }).click();

        const tooltip = page.locator('.cm-tooltip-autocomplete');
        await expect(tooltip).toBeVisible();
        const option = tooltip.locator('li.cm-item-link-option', { hasText: 'Surface Check Task' });
        await expect(option).toBeVisible();

        const metrics = await option.evaluate((el) => {
          const tip = el.closest('.cm-tooltip-autocomplete') as HTMLElement;
          const tipRect = tip.getBoundingClientRect();
          const optRect = el.getBoundingClientRect();
          const icon = el.querySelector('svg');
          const badge = el.querySelector('.cm-item-link-option-badge');
          const tipStyle = getComputedStyle(tip);
          return {
            tipWidth: tipRect.width,
            tipRight: tipRect.right,
            viewportWidth: window.innerWidth,
            optHeight: optRect.height,
            hasIcon: Boolean(icon && icon.getBoundingClientRect().width > 8),
            badgeText: badge?.textContent?.trim() ?? '',
            tipBorderRadius: tipStyle.borderRadius,
            docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          };
        });

        expect(metrics.tipWidth).toBeGreaterThan(120);
        expect(metrics.tipRight).toBeLessThanOrEqual(metrics.viewportWidth);
        expect(metrics.optHeight).toBeGreaterThanOrEqual(24);
        expect(metrics.hasIcon).toBe(true);
        expect(metrics.badgeText).toBe('Task');
        expect(metrics.docOverflow).toBe(false);
        if (surface === 'flat') {
          expect(metrics.tipBorderRadius).toBe('4px');
        } else {
          expect(metrics.tipBorderRadius).toBe('8px');
        }
      }
    }
  });
});
