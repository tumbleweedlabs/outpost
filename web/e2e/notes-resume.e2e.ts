import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { admin, expect, post, test, visibleApp } from './instance';

function makeLongNote(
  prefix: string,
  options: {
    frontmatter?: boolean;
    leadingTitle?: string;
    lines?: number;
    richBlocks?: boolean;
  } = {},
) {
  const parts: string[] = [];
  if (options.frontmatter) {
    parts.push('---', `title: ${prefix}`, 'tags: [resume-test]', '---');
  }
  if (options.leadingTitle) {
    parts.push(`# ${options.leadingTitle}`, '');
  }
  const total = options.lines ?? 110;
  for (let i = 1; i <= total; i++) {
    if (i === 8) {
      parts.push(`## ${prefix} Early Heading`, '');
    } else if (i === 85) {
      parts.push(`## ${prefix} Deep Heading`, '');
    } else if (options.richBlocks && i % 10 === 0) {
      parts.push(
        `# ${prefix} Major Section ${i}`,
        '',
        `> Callout quote in section ${i} that adds variable Styled height above deeper lines.`,
        '',
        '```ts',
        `export const section${i} = ${i};`,
        `console.log("${prefix}", section${i});`,
        '```',
        '',
      );
    }
    parts.push(
      `${prefix} paragraph ${String(i).padStart(3, '0')}: ` +
        'Detailed writing line that keeps the note tall enough to scroll cleanly across desktop panes.',
      '',
    );
  }
  return parts.join('\n');
}

async function scrollEditorTo(scroller: Locator, targetTop: number) {
  await scroller.evaluate((el, top) => {
    el.scrollTop = top;
    el.dispatchEvent(new Event('scroll'));
  }, targetTop);
}

async function readScrollTop(scroller: Locator): Promise<number> {
  return scroller.evaluate((el) => Math.round(el.scrollTop));
}

async function getLineViewportOffset(scroller: Locator, text: string): Promise<number | null> {
  return scroller.evaluate((el, needle) => {
    const rect = el.getBoundingClientRect();
    for (const line of el.querySelectorAll<HTMLElement>('.cm-line')) {
      if (!(line.textContent ?? '').includes(needle)) continue;
      const lr = line.getBoundingClientRect();
      if (lr.bottom > rect.top + 2 && lr.top < rect.bottom - 2) {
        return Math.round(lr.top - rect.top);
      }
    }
    return null;
  }, text);
}

async function isTextVisibleInScroller(scroller: Locator, text: string): Promise<boolean> {
  return (await getLineViewportOffset(scroller, text)) !== null;
}

/**
 * Waits until CodeMirror renders a paragraph line near the center of the
 * scroller viewport (avoiding offscreen buffer lines) and clicks it without
 * shifting scroll.
 */
async function clickVisibleParagraph(
  scroller: Locator,
  editor: Locator,
  prefix: string,
): Promise<string> {
  let marker: string | null = null;
  await expect
    .poll(async () => {
      marker = await scroller.evaluate((el, linePrefix) => {
        const rect = el.getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        let bestText: string | null = null;
        let bestDist = Infinity;
        for (const line of el.querySelectorAll<HTMLElement>('.cm-line')) {
          const text = line.textContent ?? '';
          if (!text.startsWith(`${linePrefix} paragraph `)) continue;
          const lr = line.getBoundingClientRect();
          if (lr.top < rect.top + 8 || lr.bottom > rect.bottom - 8) continue;
          const dist = Math.abs((lr.top + lr.bottom) / 2 - midY);
          if (dist < bestDist) {
            bestDist = dist;
            bestText = text.slice(0, `${linePrefix} paragraph 000:`.length);
          }
        }
        return bestText;
      }, prefix);
      return marker;
    })
    .toBeTruthy();

  const target = editor.locator('.cm-line', { hasText: marker! }).first();
  await expect(target).toBeVisible();
  await target.click();
  return marker!;
}

async function openEmailPillar(page: Page) {
  const rail = page.getByRole('navigation', { name: 'Workspace navigation' });
  await rail.getByRole('link', { name: 'Mail' }).click();
  await expect(page).toHaveURL(/\/mail/);
  await expect(page.locator('[data-testid="pillar-frame"][data-pillar="mail"]')).toBeVisible();
}

async function openNotesPillar(page: Page) {
  const rail = page.getByRole('navigation', { name: 'Workspace navigation' });
  await rail.getByRole('link', { name: 'Notes' }).click();
  await expect(page).toHaveURL(/\/notes/);
  await expect(page.locator('[data-testid="pillar-frame"][data-pillar="notes"]')).toBeVisible();
}

test.describe('Notes CodeMirror keep-alive, lastUrlByApp return, and fresh-open rule', () => {
  test.use({ driveSeed: admin });

  test('preserves EditorView, cursor, selection, undo history, and scroll across App switches with zero loading flash, while fresh Note/Drive opens and cold reloads start at top', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const userRoot = join(dataDir, 'storage', 'users', 'drive-smoke');
    await mkdir(join(userRoot, 'Notes'), { recursive: true });
    await mkdir(join(userRoot, 'Documents'), { recursive: true });
    await writeFile(
      join(userRoot, 'Notes', 'Alpha.md'),
      makeLongNote('Alpha', { frontmatter: true, lines: 120, richBlocks: true }),
    );
    await writeFile(join(userRoot, 'Notes', 'Beta.md'), makeLongNote('Beta', { lines: 120 }));
    await writeFile(
      join(userRoot, 'Documents', 'StandaloneLong.md'),
      makeLongNote('DriveDoc', { lines: 120, richBlocks: true }),
    );
    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    await post(context, origin, '/drive/rescan');
    const meRes = await context.request.get(`${origin}/api/v1/me`);
    await expect(meRes).toBeOK();
    const me = (await meRes.json()) as { id: string };

    // Pre-seed the real logged-in user's legacy outpost.notes.positions.<userID> key
    // before opening the workspace to prove boot cleanup retires it in the browser.
    await page.goto('/login');
    await page.evaluate((userID) => {
      localStorage.setItem(
        `outpost.notes.positions.${userID}`,
        JSON.stringify({
          v: 1,
          entries: [{ key: 'note:any', anchor: 500, head: 500, scrollTop: 1800, scrollLeft: 0 }],
        }),
      );
    }, me.id);

    await page.setViewportSize({ width: 1440, height: 860 });
    await page.goto('/notes');

    const list = visibleApp(page).getByRole('navigation', { name: 'Notes list' });
    await list.getByRole('link', { name: /^Alpha/ }).click();

    const editorHost = visibleApp(page).getByTestId('markdown-editor');
    const editor = visibleApp(page).getByRole('textbox', { name: 'Note editor' });
    const scroller = editorHost.locator('.cm-scroller');
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('Alpha');
    await expect(editor).toBeVisible();
    // YAML frontmatter starts concealed in Styled mode and fresh open starts at top.
    await expect(editor).not.toContainText('tags: [resume-test]');
    expect(await readScrollTop(scroller)).toBe(0);

    // Scroll deep past multiple H1 headings, blockquotes, and code blocks, type an edit (building undo history),
    // and select a range so we prove exact cursor, selection, undo history, and scroll survive App switches.
    await expect
      .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight))
      .toBeGreaterThan(2000);
    await scrollEditorTo(scroller, 2200);
    const alphaMarker = await clickVisibleParagraph(scroller, editor, 'Alpha');
    await page.keyboard.type(' [BEFORE-SWITCH]');
    await expect(editor.locator('.cm-line', { hasText: alphaMarker })).toContainText(
      '[BEFORE-SWITCH]',
    );
    await expect(visibleApp(page).getByTestId('note-save-status')).toContainText('Saved');

    // Create an active text selection of 6 characters ("SWITCH") to verify selection preservation too.
    await page.keyboard.press('ArrowLeft'); // step before "]"
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Shift+ArrowLeft');
    }
    const savedAlphaOffset = await getLineViewportOffset(scroller, alphaMarker);
    expect(savedAlphaOffset).not.toBeNull();
    expect(await readScrollTop(scroller)).toBeGreaterThan(1500);

    // Stamp the CodeMirror root DOM element to prove EditorView is kept alive (never destroyed/recreated).
    await editorHost.locator('.cm-editor').evaluate((el) => {
      (el as unknown as { __cmKeepAliveToken?: string }).__cmKeepAliveToken = 'alpha-cm-alive';
    });

    // Switch to Mail via Navigation Rail.
    await openEmailPillar(page);

    // Watch the DOM while returning to Notes to ensure the kept-alive note never flashes "Opening note…".
    await page.evaluate(() => {
      const w = window as unknown as {
        __sawOpeningNote?: boolean;
        __openingObserver?: MutationObserver;
      };
      w.__sawOpeningNote = false;
      const check = () => {
        if (document.body.textContent?.includes('Opening note')) {
          w.__sawOpeningNote = true;
        }
      };
      w.__openingObserver?.disconnect();
      w.__openingObserver = new MutationObserver(check);
      w.__openingObserver.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    });

    // Return to Notes via Navigation Rail (lastUrlByApp returns directly to /notes/<alphaId>).
    await openNotesPillar(page);
    await expect(page).toHaveURL(/\/notes\/[^/]+/);
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('Alpha');
    const sawOpeningNote = await page.evaluate(() => {
      const w = window as unknown as {
        __sawOpeningNote?: boolean;
        __openingObserver?: MutationObserver;
      };
      w.__openingObserver?.disconnect();
      return Boolean(w.__sawOpeningNote);
    });
    expect(sawOpeningNote).toBe(false);

    // Same CodeMirror EditorView DOM instance is still mounted (detached from useLayoutEffect teardown).
    const cmToken = await editorHost
      .locator('.cm-editor')
      .evaluate(
        (el) => (el as unknown as { __cmKeepAliveToken?: string }).__cmKeepAliveToken ?? null,
      );
    expect(cmToken).toBe('alpha-cm-alive');

    await expect
      .poll(async () => {
        const offset = await getLineViewportOffset(scroller, alphaMarker);
        return offset === null ? Infinity : Math.abs(offset - savedAlphaOffset!);
      })
      .toBeLessThanOrEqual(24);
    await expect.poll(() => readScrollTop(scroller)).toBeGreaterThan(1000);
    await expect(editor).not.toContainText('tags: [resume-test]');

    // Focus without clicking and type: replaces the preserved 6-char selection "SWITCH" -> proves selection stayed intact!
    await editor.focus();
    await page.keyboard.type('KEPT');
    await expect(editor.locator('.cm-line', { hasText: alphaMarker })).toContainText(
      '[BEFORE-KEPT]',
    );

    // Undo (Cmd/Ctrl+Z) twice: first undoes "KEPT" back to "[BEFORE-SWITCH]", second undoes "[BEFORE-SWITCH]"!
    // Proves CodeMirror undo history survived the App switch intact.
    await editor.press('ControlOrMeta+z');
    await expect(editor.locator('.cm-line', { hasText: alphaMarker })).toContainText(
      '[BEFORE-SWITCH]',
    );
    await editor.press('ControlOrMeta+z');
    await expect(editor.locator('.cm-line', { hasText: alphaMarker })).not.toContainText(
      '[BEFORE-SWITCH]',
    );

    // Redo back and verify Styled <-> Raw toggle still preserves cursor & keeps the active line visible.
    await editor.press('ControlOrMeta+Shift+z');
    await expect(editor.locator('.cm-line', { hasText: alphaMarker })).toContainText(
      '[BEFORE-SWITCH]',
    );
    await editor.press('ControlOrMeta+e');
    await expect(editorHost).toHaveAttribute('data-mode', 'raw');
    await expect(editor.locator('.cm-activeLine')).toContainText('[BEFORE-SWITCH]');
    await expect.poll(() => isTextVisibleInScroller(scroller, '[BEFORE-SWITCH]')).toBe(true);

    await editor.press('ControlOrMeta+e');
    await expect(editorHost).toHaveAttribute('data-mode', 'styled');
    await expect.poll(() => isTextVisibleInScroller(scroller, alphaMarker)).toBe(true);
    await editor.focus();
    await page.keyboard.type(' [AFTER-TOGGLE]');
    await expect(editor.locator('.cm-line', { hasText: alphaMarker })).toContainText(
      '[AFTER-TOGGLE]',
    );
    await expect(visibleApp(page).getByTestId('note-save-status')).toContainText('Saved');

    // Fresh-open rule: switching to Beta and back to Alpha ALWAYS starts cleanly at the top (scrollTop === 0).
    await list.getByRole('link', { name: /^Beta/ }).click();
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('Beta');
    await expect
      .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight))
      .toBeGreaterThan(1000);
    expect(await readScrollTop(scroller)).toBe(0);
    await scrollEditorTo(scroller, 2000);
    await clickVisibleParagraph(scroller, editor, 'Beta');
    expect(await readScrollTop(scroller)).toBeGreaterThan(1500);

    await list.getByRole('link', { name: /^Alpha/ }).click();
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('Alpha');
    await expect.poll(() => readScrollTop(scroller)).toBe(0);
    await expect(editor).not.toContainText('tags: [resume-test]');

    // Cold F5 reload on a deep-scrolled note ALWAYS starts cleanly at the top, and writes no outpost.notes.positions.* key.
    await scrollEditorTo(scroller, 2000);
    await clickVisibleParagraph(scroller, editor, 'Alpha');
    expect(await readScrollTop(scroller)).toBeGreaterThan(1500);
    const positionKeysForUser = await page.evaluate(() =>
      Object.keys(localStorage).filter((k) => k.startsWith('outpost.notes.positions.')),
    );
    expect(positionKeysForUser).toEqual([]);

    await page.reload();
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('Alpha');
    await expect(visibleApp(page).getByRole('textbox', { name: 'Note editor' })).toBeVisible();
    await expect
      .poll(() =>
        readScrollTop(visibleApp(page).getByTestId('markdown-editor').locator('.cm-scroller')),
      )
      .toBe(0);

    // Standalone Drive Markdown: App switch preserves EditorView/cursor/scroll/undo via lastUrlByApp,
    // while closing back to folder and reopening starts fresh at the top.
    await page.goto('/drive');
    await visibleApp(page)
      .getByTestId('drive-folder-tree')
      .getByRole('link', { name: 'Documents' })
      .click();
    await visibleApp(page).getByRole('link', { name: 'StandaloneLong.md' }).click();
    const driveEditorHost = visibleApp(page).getByTestId('markdown-editor');
    const driveEditor = visibleApp(page).getByRole('textbox', { name: 'Note editor' });
    const driveScroller = driveEditorHost.locator('.cm-scroller');
    await expect(driveEditor).toBeVisible();
    await expect
      .poll(() => driveScroller.evaluate((el) => el.scrollHeight - el.clientHeight))
      .toBeGreaterThan(1500);
    await scrollEditorTo(driveScroller, 1600);
    const driveMarker = await clickVisibleParagraph(driveScroller, driveEditor, 'DriveDoc');
    await page.keyboard.type(' [DRIVE-KEEP]');
    await expect(visibleApp(page).getByTestId('note-save-status')).toContainText('Saved');
    const savedDriveTop = await readScrollTop(driveScroller);
    expect(savedDriveTop).toBeGreaterThan(1200);

    // Switch to Mail and back to Drive via Navigation Rail -> returns directly to StandaloneLong.md with scroll & undo intact!
    await openEmailPillar(page);
    await page.getByTestId('nav-drive').click();
    await expect(page).toHaveURL(/\/drive\?.*file=/);
    await expect(driveEditor).toBeVisible();
    await expect.poll(() => isTextVisibleInScroller(driveScroller, driveMarker)).toBe(true);
    await driveEditor.focus();
    await driveEditor.press('ControlOrMeta+z');
    await expect(driveEditor.locator('.cm-line', { hasText: driveMarker })).not.toContainText(
      '[DRIVE-KEEP]',
    );
    await expect(visibleApp(page).getByTestId('note-save-status')).toContainText('Saved');

    // Close Drive Markdown back to Documents and reopen -> fresh open starts at top (scrollTop === 0).
    await visibleApp(page).getByRole('link', { name: 'Back to folder' }).click();
    await expect(visibleApp(page).getByRole('link', { name: 'StandaloneLong.md' })).toBeVisible();
    await visibleApp(page).getByRole('link', { name: 'StandaloneLong.md' }).click();
    await expect(driveEditor).toBeVisible();
    await expect.poll(() => readScrollTop(driveScroller)).toBe(0);
  });

  test('tracks lastUrlByApp across Navigation Rail, Alt+Shift+<letter>, and Ctrl+`, while re-clicking the active App icon resets to root', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const userRoot = join(dataDir, 'storage', 'users', 'drive-smoke');
    await mkdir(join(userRoot, 'Notes'), { recursive: true });
    await mkdir(join(userRoot, 'Projects'), { recursive: true });
    await writeFile(
      join(userRoot, 'Notes', 'ActiveNote.md'),
      'Body text without leading heading.\n',
    );
    await writeFile(join(userRoot, 'Projects', 'Spec.txt'), 'Spec contents');
    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    await post(context, origin, '/drive/rescan');

    await page.setViewportSize({ width: 1440, height: 860 });

    // 1. Open a Drive subfolder (/drive?folder=...).
    await page.goto('/drive');
    await visibleApp(page)
      .getByTestId('drive-folder-tree')
      .getByRole('link', { name: 'Projects' })
      .click();
    await expect(page).toHaveURL(/\/drive\?.*folder=/);
    await expect(visibleApp(page).getByRole('link', { name: 'Spec.txt' })).toBeVisible();
    const driveFolderUrl = page.url();

    // 2. Open Calendar in Month view on a specific date (/calendar?view=month&date=...).
    await page.getByTestId('nav-calendar').click();
    await expect(page).toHaveURL(/\/calendar/);
    await expect(
      visibleApp(page).getByRole('button', { name: 'Today', exact: true }),
    ).toBeVisible();
    await page.keyboard.press('m');
    await expect(page).toHaveURL(/view=month/);
    await visibleApp(page).getByRole('button', { name: 'Next period', exact: true }).click();
    await expect(page).toHaveURL(/date=/);
    const calendarRangeUrl = page.url();

    // 3. Open Notes on ActiveNote (/notes/<id>).
    await page.getByTestId('nav-notes').click();
    await expect(page).toHaveURL(/\/notes\/[^/]+/);
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('ActiveNote');
    const activeNoteUrl = page.url();

    // 4. Switch to Drive via Alt+Shift+D -> returns directly to Projects folder.
    await page.keyboard.press('Alt+Shift+KeyD');
    await expect(page).toHaveURL(driveFolderUrl);
    await expect(visibleApp(page).getByRole('link', { name: 'Spec.txt' })).toBeVisible();

    // 5. Switch to Calendar via Navigation Rail -> returns directly to saved Month range.
    await page.getByTestId('nav-calendar').click();
    await expect(page).toHaveURL(calendarRangeUrl);

    // 6. Switch back to Notes via Ctrl+` (MRU switcher) -> returns directly to ActiveNote!
    await page.keyboard.down('Control');
    await page.keyboard.press('Backquote');
    await expect(page.getByTestId('pillar-switcher')).toBeVisible();
    // Index 1 is Drive (most recently visited before Calendar); tap Backquote once more for Notes.
    await page.keyboard.press('Backquote');
    await page.keyboard.up('Control');
    await expect(page).toHaveURL(activeNoteUrl);
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('ActiveNote');

    // 7. Re-clicking the already-active Drive icon resets /drive?folder=... back to /drive (All files).
    await page.getByTestId('nav-drive').click();
    await expect(page).toHaveURL(driveFolderUrl);
    await page.getByTestId('nav-drive').click();
    await expect(page).toHaveURL(/\/drive$/);
    await expect(visibleApp(page).getByRole('table', { name: 'All files list' })).toBeVisible();

    // 8. Re-clicking the already-active Calendar icon resets /calendar?view=month&date=... back to /calendar.
    await page.getByTestId('nav-calendar').click();
    await expect(page).toHaveURL(calendarRangeUrl);
    await page.getByTestId('nav-calendar').click();
    await expect(page).toHaveURL(/\/calendar$/);

    // 9. Clearing a note's title and choosing "Discard and leave" clears the Notes Rail unsaved-draft dot.
    await page.getByTestId('nav-notes').click();
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('ActiveNote');
    await visibleApp(page).getByTestId('note-title-input').fill('');
    await expect(page.getByTestId('nav-notes-draft-dot')).toBeVisible();
    await page.getByTestId('nav-calendar').click();
    const leaveDialog = page.getByTestId('leave-unsaved-dialog');
    await expect(leaveDialog).toBeVisible();
    await leaveDialog.getByRole('button', { name: 'Discard and leave' }).click();
    await expect(page).toHaveURL(/\/calendar/);
    await expect(page.getByTestId('nav-notes-draft-dot')).toHaveCount(0);
  });

  test('discards an untouched blank new note on reload after switching Apps while keeping it alive on App return', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const notesDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(notesDir, { recursive: true });
    await writeFile(join(notesDir, 'Seeded.md'), '# Seeded\n\nExisting content.\n');
    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    await post(context, origin, '/drive/rescan');

    await page.setViewportSize({ width: 1440, height: 860 });
    await page.goto('/notes');
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('Seeded');

    // Create a brand-new blank untitled note via the Workspace Header primary create button.
    await page.getByTestId('header-new-primary').click();
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('');
    const blankNoteURL = page.url();

    // Switching briefly to Mail and back keeps the untouched blank note open so the user can paste into it.
    await openEmailPillar(page);
    await openNotesPillar(page);
    await expect(page).toHaveURL(blankNoteURL);
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('');

    // Switching to Mail and reloading discards the untouched blank note via pagehide keepalive.
    await openEmailPillar(page);
    await page.reload();
    await expect(page).toHaveURL(/\/mail/);
    await page.getByTestId('nav-notes').click();
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('Seeded');
    await expect(
      visibleApp(page)
        .getByRole('navigation', { name: 'Notes list' })
        .getByRole('link', { name: /^Untitled/ }),
    ).toHaveCount(0);
  });

  test('enforces fresh-open precedence (autoFocusTitle > Outline/wikilink ?line=N > top of note) without re-jumping on Activity reveal', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const notesDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(notesDir, { recursive: true });
    await writeFile(
      join(notesDir, 'Target.md'),
      makeLongNote('Target', { frontmatter: true, lines: 120 }),
    );
    await writeFile(
      join(notesDir, 'Hub.md'),
      'Jump to [[Target#Target Deep Heading|Deep section]] or [[Target|Plain link]].\n',
    );
    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    await post(context, origin, '/drive/rescan');

    await page.setViewportSize({ width: 1440, height: 860 });
    await page.goto('/notes');

    const list = visibleApp(page).getByRole('navigation', { name: 'Notes list' });
    const editorHost = visibleApp(page).getByTestId('markdown-editor');
    const editor = visibleApp(page).getByRole('textbox', { name: 'Note editor' });
    const scroller = editorHost.locator('.cm-scroller');

    // Open Target, scroll deep, then switch to Hub.
    await list.getByRole('link', { name: /^Target/ }).click();
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('Target');
    await expect
      .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight))
      .toBeGreaterThan(1000);
    await scrollEditorTo(scroller, 2000);
    await clickVisibleParagraph(scroller, editor, 'Target');
    expect(await readScrollTop(scroller)).toBeGreaterThan(1500);

    // 1. Outline click jumps directly to Target Early Heading near the top.
    await visibleApp(page).getByRole('button', { name: 'Note info' }).click();
    await page.getByText('Outline & links', { exact: true }).click();
    await page
      .locator('.notes-outline-list')
      .getByRole('button', { name: 'Target Early Heading' })
      .click();
    await expect.poll(() => readScrollTop(scroller)).toBeLessThan(700);
    await expect(editor.locator('.cm-activeLine')).toContainText('Target Early Heading');

    // 2. Wikilink WITH ?line=N jumps directly to Target Deep Heading.
    await list.getByRole('link', { name: /^Hub/ }).click();
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('Hub');
    await editor.getByRole('link', { name: 'Deep section' }).click();
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('Target');
    await expect(page).toHaveURL(/[?&]line=\d+/);
    await expect.poll(() => readScrollTop(scroller)).toBeGreaterThan(1000);
    await expect(editor.locator('.cm-activeLine')).toContainText('Target Deep Heading');

    // After jumping to ?line=N, scrolling back near the top, switching to Mail, and returning to Notes
    // must keep our new scroll spot (must NOT re-jump back to ?line=N!).
    await scrollEditorTo(scroller, 120);
    await expect.poll(() => readScrollTop(scroller)).toBeLessThan(200);
    await openEmailPillar(page);
    await openNotesPillar(page);
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('Target');
    await expect.poll(() => readScrollTop(scroller)).toBeLessThan(200);

    // 3. Wikilink WITHOUT ?line=N starts cleanly at the top (scrollTop === 0) with frontmatter concealed.
    await scrollEditorTo(scroller, 2000);
    expect(await readScrollTop(scroller)).toBeGreaterThan(1500);
    await list.getByRole('link', { name: /^Hub/ }).click();
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('Hub');
    await editor.getByRole('link', { name: 'Plain link' }).click();
    await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('Target');
    await expect.poll(() => readScrollTop(scroller)).toBe(0);
    await expect(editor).not.toContainText('tags: [resume-test]');

    // 4. autoFocusTitle (Rename from list row menu) focuses the title and starts at top.
    await list.getByRole('link', { name: /^Hub/ }).click();
    const targetRow = list.locator('.notes-list-row', { hasText: 'Target' });
    await targetRow.hover();
    await targetRow.locator('.notes-row-menu').click();
    await page.getByRole('menuitem', { name: 'Rename' }).click();
    const titleInput = visibleApp(page).getByTestId('note-title-input');
    await expect(titleInput).toHaveValue('Target');
    await expect(titleInput).toBeFocused();
    await expect.poll(() => readScrollTop(scroller)).toBe(0);
  });

  test('preserves full-pane Scratchpad across App switches via Activity and starts fresh Scratchpad opens at top', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });

    const longScratchpad = makeLongNote('Scratch', { lines: 110 });
    const getRes = await context.request.get(`${origin}/api/v1/notes/scratchpad`);
    await expect(getRes).toBeOK();
    const initial = (await getRes.json()) as { etag: string };
    const putRes = await context.request.put(`${origin}/api/v1/notes/scratchpad`, {
      headers: {
        Origin: origin,
        'If-Match': initial.etag,
      },
      data: { content: longScratchpad },
    });
    await expect(putRes).toBeOK();

    await page.setViewportSize({ width: 1440, height: 860 });
    await page.goto('/notes?view=scratchpad');

    const fullHost = visibleApp(page).getByTestId('notes-scratchpad-editor');
    const fullScroller = fullHost.locator('.cm-scroller');
    const fullEditor = fullHost.locator('.cm-content');
    await expect(fullEditor).toBeVisible();
    await expect
      .poll(() => fullScroller.evaluate((el) => el.scrollHeight - el.clientHeight))
      .toBeGreaterThan(1000);
    expect(await readScrollTop(fullScroller)).toBe(0);

    // Scroll full-pane Scratchpad deep down, place cursor, and type an edit for undo history.
    await scrollEditorTo(fullScroller, 1300);
    const fullMarker = await clickVisibleParagraph(fullScroller, fullEditor, 'Scratch');
    await page.keyboard.type(' [SP-KEEP]');
    await expect(visibleApp(page).getByTestId('notes-scratchpad-status')).toContainText('Saved');
    const savedFullTop = await readScrollTop(fullScroller);
    expect(savedFullTop).toBeGreaterThan(1000);

    await fullHost.locator('.cm-editor').evaluate((el) => {
      (el as unknown as { __spKeepAlive?: string }).__spKeepAlive = 'scratchpad-alive';
    });

    // Open Workbench Scratchpad alongside full-pane Scratchpad: starts cleanly at top independently.
    await page.getByTestId('workbench-toggle').click();
    await expect(page.getByTestId('workbench-drawer')).toBeVisible();
    await page.getByTestId('workbench-tab-scratchpad').click();
    const wbHost = page.getByTestId('workbench-scratchpad-editor');
    const wbScroller = wbHost.locator('.cm-scroller');
    const wbEditor = wbHost.locator('.cm-content');
    await expect(wbEditor).toBeVisible();
    await expect
      .poll(() => wbScroller.evaluate((el) => el.scrollHeight - el.clientHeight))
      .toBeGreaterThan(1000);
    expect(await readScrollTop(wbScroller)).toBe(0);

    // Scrolling Workbench Scratchpad does NOT move full-pane Scratchpad.
    await scrollEditorTo(wbScroller, 360);
    expect(Math.abs((await readScrollTop(fullScroller)) - savedFullTop)).toBeLessThanOrEqual(40);

    // Close Workbench drawer, switch to Mail, then return to Notes via Rail ->
    // lastUrlByApp returns directly to /notes?view=scratchpad with EditorView, scroll, cursor, and undo intact!
    await page.getByTestId('workbench-toggle').click();
    await expect(page.getByTestId('workbench-drawer')).toBeHidden();
    await openEmailPillar(page);

    await openNotesPillar(page);
    await expect(page).toHaveURL(/\/notes\?.*view=scratchpad/);
    await expect(fullEditor).toBeVisible();
    const spToken = await fullHost
      .locator('.cm-editor')
      .evaluate((el) => (el as unknown as { __spKeepAlive?: string }).__spKeepAlive ?? null);
    expect(spToken).toBe('scratchpad-alive');
    await expect.poll(() => isTextVisibleInScroller(fullScroller, fullMarker)).toBe(true);
    await expect
      .poll(async () => Math.abs((await readScrollTop(fullScroller)) - savedFullTop))
      .toBeLessThanOrEqual(80);

    // Undo works on the preserved StandaloneMarkdownEditor instance.
    await fullEditor.focus();
    await fullEditor.press('ControlOrMeta+z');
    await expect(fullEditor.locator('.cm-line', { hasText: fullMarker })).not.toContainText(
      '[SP-KEEP]',
    );

    // Reopening Workbench Scratchpad is a fresh open -> starts cleanly at top (scrollTop === 0).
    await page.getByTestId('workbench-toggle').click();
    await expect(page.getByTestId('workbench-drawer')).toBeVisible();
    await page.getByTestId('workbench-tab-scratchpad').click();
    await expect(wbEditor).toBeVisible();
    await expect.poll(() => readScrollTop(wbScroller)).toBe(0);

    // Cold F5 reload on /notes?view=scratchpad also starts cleanly at top.
    await page.reload();
    await expect(
      visibleApp(page).getByTestId('notes-scratchpad-editor').locator('.cm-content'),
    ).toBeVisible();
    await expect
      .poll(() =>
        readScrollTop(
          visibleApp(page).getByTestId('notes-scratchpad-editor').locator('.cm-scroller'),
        ),
      )
      .toBe(0);
  });

  test('preserves phone window scroll on App switch and starts cleanly at top on fresh Note open from list', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const notesDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(notesDir, { recursive: true });
    await writeFile(
      join(notesDir, 'PhoneLong.md'),
      makeLongNote('Phone', { lines: 110, richBlocks: true }),
    );
    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    await post(context, origin, '/drive/rescan');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/notes');

    const list = visibleApp(page).getByRole('navigation', { name: 'Notes list' });
    await list.getByRole('link', { name: /^PhoneLong/ }).click();

    const editor = visibleApp(page).getByRole('textbox', { name: 'Note editor' });
    await expect(editor).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight))
      .toBeGreaterThan(1500);

    // Scroll the page itself on phone and pick a visible paragraph near the center of the window.
    await page.evaluate(() => {
      window.scrollTo(0, 1800);
      window.dispatchEvent(new Event('scroll'));
    });
    let phoneMarker: string | null = null;
    await expect
      .poll(async () => {
        phoneMarker = await page.evaluate(() => {
          const midY = window.innerHeight / 2;
          let bestText: string | null = null;
          let bestDist = Infinity;
          for (const line of document.querySelectorAll<HTMLElement>(
            '[data-activity-state="visible"] .cm-line',
          )) {
            const text = line.textContent ?? '';
            if (!text.startsWith('Phone paragraph ')) continue;
            const lr = line.getBoundingClientRect();
            if (lr.top < 100 || lr.bottom > window.innerHeight - 20) continue;
            const dist = Math.abs((lr.top + lr.bottom) / 2 - midY);
            if (dist < bestDist) {
              bestDist = dist;
              bestText = text.slice(0, 'Phone paragraph 000:'.length);
            }
          }
          return bestText;
        });
        return phoneMarker;
      })
      .toBeTruthy();
    await editor.locator('.cm-line', { hasText: phoneMarker! }).first().click();
    const savedWindowY = await page.evaluate(() => Math.round(window.scrollY));
    expect(savedWindowY).toBeGreaterThan(1200);

    // Switch Apps (Notes -> Mail -> Notes via Alt+Shift+M / Alt+Shift+N):
    // returns directly to PhoneLong with exact window scroll preserved in memory.
    await page.keyboard.press('Alt+Shift+KeyM');
    await expect(page).toHaveURL(/\/mail/);
    await page.keyboard.press('Alt+Shift+KeyN');
    await expect(page).toHaveURL(/\/notes\/[^/]+/);
    await expect(editor).toBeVisible();
    await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBeGreaterThan(1000);

    // Navigate back to the notes list and reopen PhoneLong -> fresh open starts cleanly at the top!
    await visibleApp(page).getByRole('button', { name: 'Back to Notes' }).click();
    await expect(list).toBeVisible();
    await list.getByRole('link', { name: /^PhoneLong/ }).click();
    await expect(editor).toBeVisible();
    await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBe(0);
  });

  test('preserves the active note and EditorView when returning to Notes while a sibling Pillar chunk is still suspended', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const notesDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(notesDir, { recursive: true });
    await writeFile(
      join(notesDir, 'Alpha.md'),
      makeLongNote('Alpha', { frontmatter: true, lines: 120, richBlocks: true }),
    );
    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    await post(context, origin, '/drive/rescan');

    await page.setViewportSize({ width: 1440, height: 860 });

    let releaseChunk!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseChunk = resolve;
    });
    let onChunkRequested!: () => void;
    const chunkRequested = new Promise<void>((resolve) => {
      onChunkRequested = resolve;
    });
    let onChunkContinued!: () => void;
    const chunkContinued = new Promise<void>((resolve) => {
      onChunkContinued = resolve;
    });
    const mailChunkPattern = /\/assets\/mail-page-[^/]+\.js$/;
    let intercepted = false;

    await page.route(mailChunkPattern, async (route) => {
      intercepted = true;
      onChunkRequested();
      await released;
      try {
        await route.continue();
      } finally {
        onChunkContinued();
      }
    });

    try {
      await page.goto('/notes');

      const editorHost = visibleApp(page).getByTestId('markdown-editor');
      const editor = visibleApp(page).getByRole('textbox', { name: 'Note editor' });
      const scroller = editorHost.locator('.cm-scroller');
      await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('Alpha');
      await expect(editor).toBeVisible();

      await expect
        .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight))
        .toBeGreaterThan(2000);
      await scrollEditorTo(scroller, 2200);
      const alphaMarker = await clickVisibleParagraph(scroller, editor, 'Alpha');
      const savedAlphaOffset = await getLineViewportOffset(scroller, alphaMarker);
      expect(savedAlphaOffset).not.toBeNull();
      expect(await readScrollTop(scroller)).toBeGreaterThan(1500);

      const rail = page.getByRole('navigation', { name: 'Workspace navigation' });
      await rail.getByRole('link', { name: 'Mail' }).click();
      await chunkRequested;
      await expect(page.getByTestId('workspace-pending')).toBeVisible();
      // Confirm React <Activity> kept NotesPage mounted-but-hidden instead of unmounting it.
      const hiddenNotesFrame = page.locator('[data-testid="pillar-frame"][data-pillar="notes"]');
      await expect(hiddenNotesFrame).toHaveCount(1);
      await expect(hiddenNotesFrame).toBeHidden();

      // Return to Notes before Mail finishes loading: React unhides the existing
      // NotesPage & EditorView intact and restores the exact scroll offset.
      await openNotesPillar(page);
      await expect(visibleApp(page).getByTestId('note-title-input')).toHaveValue('Alpha');
      await expect(page).toHaveURL(/\/notes\/[^/]+/);
      await expect
        .poll(async () => {
          const offset = await getLineViewportOffset(scroller, alphaMarker);
          return offset === null ? Infinity : Math.abs(offset - savedAlphaOffset!);
        })
        .toBeLessThanOrEqual(24);
      await expect.poll(() => readScrollTop(scroller)).toBeGreaterThan(1000);
    } finally {
      releaseChunk();
      if (intercepted) await chunkContinued;
      await page.unroute(mailChunkPattern);
    }
  });
});
