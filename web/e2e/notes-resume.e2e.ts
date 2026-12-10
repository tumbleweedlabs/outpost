import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { admin, expect, post, test } from './instance';

function makeLongNote(prefix: string, options: { frontmatter?: boolean; leadingTitle?: string; lines?: number } = {}) {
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
    }
    parts.push(
      `${prefix} paragraph ${String(i).padStart(3, '0')}: ` +
      'Detailed writing line that keeps the note tall enough to scroll cleanly across desktop panes.',
      '',
    );
  }
  return parts.join('\n');
}

async function waitForTwoFrames(page: Page) {
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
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

/**
 * Finds a paragraph line currently visible near the center of the scroller
 * viewport (avoiding CodeMirror's offscreen buffer lines above the fold) and
 * clicks it so the caret sits there without shifting the scroll position.
 */
async function clickVisibleParagraph(scroller: Locator, editor: Locator, prefix: string): Promise<string> {
  const marker = await scroller.evaluate((el, linePrefix) => {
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
  expect(marker).toBeTruthy();
  const target = editor.locator('.cm-line', { hasText: marker! }).first();
  await expect(target).toBeVisible();
  await target.click();
  return marker!;
}

async function openEmailPillar(page: Page) {
  const rail = page.getByRole('navigation', { name: 'Workspace navigation' });
  await rail.getByRole('link', { name: 'Mail' }).click();
  await expect(page).toHaveURL(/\/mail/);
}

async function openNotesPillar(page: Page) {
  const rail = page.getByRole('navigation', { name: 'Workspace navigation' });
  await rail.getByRole('link', { name: 'Notes' }).click();
  await expect(page).toHaveURL(/\/notes/);
}

test.describe('Notes editor cursor and scroll resume', () => {
  test.use({ driveSeed: admin });

  test('restores scroll and cursor across Pillar switches, Note switches, Cmd/Ctrl+E, and Drive Markdown', async ({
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
      makeLongNote('Alpha', { frontmatter: true, lines: 120 }),
    );
    await writeFile(
      join(userRoot, 'Notes', 'Beta.md'),
      makeLongNote('Beta', { lines: 120 }),
    );
    await writeFile(
      join(userRoot, 'Documents', 'StandaloneLong.md'),
      makeLongNote('DriveDoc', { lines: 120 }),
    );
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.setViewportSize({ width: 1440, height: 860 });
    await page.goto('/notes');

    const list = page.getByRole('navigation', { name: 'Notes list' });
    await list.getByRole('link', { name: /^Alpha/ }).click();

    const editorHost = page.getByTestId('markdown-editor');
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    const scroller = editorHost.locator('.cm-scroller');
    await expect(editor).toBeVisible();
    // YAML frontmatter starts concealed in Styled mode.
    await expect(editor).not.toContainText('tags: [resume-test]');

    // Scroll deep into Alpha and place the cursor inside a visible deep paragraph.
    await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(1000);
    await scrollEditorTo(scroller, 1200);
    await waitForTwoFrames(page);
    const alphaMarker = await clickVisibleParagraph(scroller, editor, 'Alpha');
    const savedAlphaTop = await readScrollTop(scroller);
    expect(savedAlphaTop).toBeGreaterThan(1000);

    // Switch to Email (another Pillar) immediately — unmount flushes synchronously.
    await openEmailPillar(page);

    // Return to Notes: Alpha auto-resumes with its exact scroll position and cursor intact.
    await openNotesPillar(page);
    await expect(page.getByTestId('note-title-input')).toHaveValue('Alpha');
    await expect.poll(() => readScrollTop(scroller)).toBeGreaterThan(savedAlphaTop - 40);
    await waitForTwoFrames(page);
    const restoredAlphaTop = await readScrollTop(scroller);
    expect(Math.abs(restoredAlphaTop - savedAlphaTop)).toBeLessThanOrEqual(40);
    // Frontmatter remains concealed after restore.
    await expect(editor).not.toContainText('tags: [resume-test]');

    // Focus the editor without clicking (preserves restored selection) and type to prove exact caret placement.
    await editor.focus();
    await page.keyboard.type(' [PILLAR-RESUME]');
    await expect(editor.locator('.cm-line', { hasText: alphaMarker })).toContainText('[PILLAR-RESUME]');

    // Switching between Styled and Raw mode (Cmd/Ctrl+E) preserves cursor and stays scrolled deep.
    const beforeToggleTop = await readScrollTop(scroller);
    await editor.press('ControlOrMeta+e');
    await expect(editorHost).toHaveAttribute('data-mode', 'raw');
    await expect(editor.locator('.cm-activeLine')).toContainText('[PILLAR-RESUME]');
    expect(await readScrollTop(scroller)).toBeGreaterThan(600);

    await editor.press('ControlOrMeta+e');
    await expect(editorHost).toHaveAttribute('data-mode', 'styled');
    await expect.poll(() => readScrollTop(scroller)).toBeGreaterThan(Math.min(600, beforeToggleTop - 200));
    await editor.focus();
    await page.keyboard.type(' [AFTER-TOGGLE]');
    await expect(editor.locator('.cm-line', { hasText: alphaMarker })).toContainText('[AFTER-TOGGLE]');
    await expect(page.getByTestId('note-save-status')).toContainText('Saved');
    const alphaTopAfterEdit = await readScrollTop(scroller);

    // Switch to Beta, scroll to a distinct deep spot, and place cursor there.
    await list.getByRole('link', { name: /^Beta/ }).click();
    await expect(page.getByTestId('note-title-input')).toHaveValue('Beta');
    await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(1000);
    await scrollEditorTo(scroller, 2000);
    await waitForTwoFrames(page);
    const betaMarker = await clickVisibleParagraph(scroller, editor, 'Beta');
    const savedBetaTop = await readScrollTop(scroller);
    expect(savedBetaTop).toBeGreaterThan(1600);

    // Switch back to Alpha -> restores Alpha's spot.
    await list.getByRole('link', { name: /^Alpha/ }).click();
    await expect(page.getByTestId('note-title-input')).toHaveValue('Alpha');
    await expect.poll(() => readScrollTop(scroller)).toBeGreaterThan(alphaTopAfterEdit - 80);
    await waitForTwoFrames(page);
    expect(Math.abs((await readScrollTop(scroller)) - alphaTopAfterEdit)).toBeLessThanOrEqual(80);
    await expect(editor.locator('.cm-line', { hasText: alphaMarker })).toContainText('[AFTER-TOGGLE]');

    // Switch back to Beta -> restores Beta's spot and caret.
    await list.getByRole('link', { name: /^Beta/ }).click();
    await expect(page.getByTestId('note-title-input')).toHaveValue('Beta');
    await expect.poll(() => readScrollTop(scroller)).toBeGreaterThan(savedBetaTop - 60);
    await waitForTwoFrames(page);
    expect(Math.abs((await readScrollTop(scroller)) - savedBetaTop)).toBeLessThanOrEqual(60);
    await editor.focus();
    await page.keyboard.type(' [BETA-OK]');
    await expect(editor.locator('.cm-line', { hasText: betaMarker })).toContainText('[BETA-OK]');
    await expect(page.getByTestId('note-save-status')).toContainText('Saved');

    // Standalone Drive Markdown also remembers scroll and cursor across leaving and reopening.
    await page.goto('/drive');
    await page.getByTestId('drive-folder-tree').getByRole('link', { name: 'Documents' }).click();
    await page.getByRole('link', { name: 'StandaloneLong.md' }).click();
    await expect(editor).toBeVisible();
    await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(1000);
    await scrollEditorTo(scroller, 1100);
    await waitForTwoFrames(page);
    const driveMarker = await clickVisibleParagraph(scroller, editor, 'DriveDoc');
    const savedDriveTop = await readScrollTop(scroller);
    expect(savedDriveTop).toBeGreaterThan(900);

    await page.getByRole('link', { name: 'Back to folder' }).click();
    await expect(page.getByRole('link', { name: 'StandaloneLong.md' })).toBeVisible();
    await page.getByRole('link', { name: 'StandaloneLong.md' }).click();
    await expect(editor).toBeVisible();
    await expect.poll(() => readScrollTop(scroller)).toBeGreaterThan(savedDriveTop - 60);
    await waitForTwoFrames(page);
    expect(Math.abs((await readScrollTop(scroller)) - savedDriveTop)).toBeLessThanOrEqual(60);
    await editor.focus();
    await page.keyboard.type(' [DRIVE-OK]');
    await expect(editor.locator('.cm-line', { hasText: driveMarker })).toContainText('[DRIVE-OK]');
  });

  test('enforces precedence: autoFocusTitle > explicit Outline/wikilink jump > remembered position, and skips concealed frontmatter', async ({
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
      'Jump to [[Target#Target Early Heading|Early section]].\n',
    );
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.setViewportSize({ width: 1440, height: 860 });
    await page.goto('/notes');

    const list = page.getByRole('navigation', { name: 'Notes list' });
    const editorHost = page.getByTestId('markdown-editor');
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    const scroller = editorHost.locator('.cm-scroller');

    // Open Target and save a deep position.
    await list.getByRole('link', { name: /^Target/ }).click();
    await expect(page.getByTestId('note-title-input')).toHaveValue('Target');
    await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(1000);
    await scrollEditorTo(scroller, 2000);
    await waitForTwoFrames(page);
    await clickVisibleParagraph(scroller, editor, 'Target');
    expect(await readScrollTop(scroller)).toBeGreaterThan(1700);

    // 1. Outline click overrides the deep spot and jumps near the top.
    await page.getByRole('button', { name: 'Note info' }).click();
    await page.getByText('Outline & links', { exact: true }).click();
    await page.locator('.notes-outline-list').getByRole('button', { name: 'Target Early Heading' }).click();
    await expect.poll(() => readScrollTop(scroller)).toBeLessThan(700);
    await expect(editor.locator('.cm-activeLine')).toContainText('Target Early Heading');

    // Scroll deep again, then switch to Hub so Target has a saved deep position in localStorage.
    await scrollEditorTo(scroller, 2000);
    await waitForTwoFrames(page);
    await clickVisibleParagraph(scroller, editor, 'Target');
    const deepSavedTop = await readScrollTop(scroller);
    expect(deepSavedTop).toBeGreaterThan(1700);

    await list.getByRole('link', { name: /^Hub/ }).click();
    await expect(page.getByTestId('note-title-input')).toHaveValue('Hub');

    // 2. Explicit wikilink ?line=N jump beats the remembered deep position.
    await editor.getByRole('link', { name: 'Early section' }).click();
    await expect(page.getByTestId('note-title-input')).toHaveValue('Target');
    await expect(page).toHaveURL(/[?&]line=\d+/);
    await expect.poll(() => readScrollTop(scroller)).toBeLessThan(700);
    await expect(editor.locator('.cm-activeLine')).toContainText('Target Early Heading');

    // Scroll deep again and switch back to Hub.
    await scrollEditorTo(scroller, 2000);
    await waitForTwoFrames(page);
    await clickVisibleParagraph(scroller, editor, 'Target');
    await list.getByRole('link', { name: /^Hub/ }).click();
    await expect(page.getByTestId('note-title-input')).toHaveValue('Hub');

    // 3. autoFocusTitle (Rename from list row menu) beats the remembered deep position.
    const targetRow = list.locator('.notes-list-row', { hasText: 'Target' });
    await targetRow.hover();
    await targetRow.locator('.notes-row-menu').click();
    await page.getByRole('menuitem', { name: 'Rename' }).click();
    const titleInput = page.getByTestId('note-title-input');
    await expect(titleInput).toHaveValue('Target');
    await expect(titleInput).toBeFocused();
    await waitForTwoFrames(page);
    expect(await readScrollTop(scroller)).toBe(0);

    // 4. Stored caret inside frontmatter is clamped past concealed frontmatter in Styled mode.
    await list.getByRole('link', { name: /^Hub/ }).click();
    await expect(titleInput).toHaveValue('Hub');
    await page.evaluate(() => {
      const posKey = Object.keys(localStorage).find((k) => k.startsWith('outpost.notes.positions.'));
      if (!posKey) throw new Error('Expected outpost.notes.positions.* entry in localStorage');
      const payload = JSON.parse(localStorage.getItem(posKey) ?? '{}') as {
        v: number;
        entries: Array<{ key: string; anchor: number; head: number; scrollTop: number; scrollLeft: number }>;
      };
      for (const entry of payload.entries) {
        entry.anchor = 4;
        entry.head = 4;
        entry.scrollTop = 500;
      }
      localStorage.setItem(posKey, JSON.stringify(payload));
    });
    await list.getByRole('link', { name: /^Target/ }).click();
    await expect(titleInput).toHaveValue('Target');
    await expect.poll(() => readScrollTop(scroller)).toBeGreaterThan(400);
    await waitForTwoFrames(page);
    // Frontmatter stays hidden (not revealed by anchor: 4).
    await expect(editor).not.toContainText('tags: [resume-test]');
  });

  test('keeps full-pane Scratchpad and Workbench Scratchpad scroll and cursor positions independent', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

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

    const fullHost = page.getByTestId('notes-scratchpad-editor');
    const fullScroller = fullHost.locator('.cm-scroller');
    const fullEditor = fullHost.locator('.cm-content');
    await expect(fullEditor).toBeVisible();
    await expect.poll(() => fullScroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(1000);

    // Scroll full-pane Scratchpad deep down and place cursor there.
    await scrollEditorTo(fullScroller, 1300);
    await waitForTwoFrames(page);
    const fullMarker = await clickVisibleParagraph(fullScroller, fullEditor, 'Scratch');
    const savedFullTop = await readScrollTop(fullScroller);
    expect(savedFullTop).toBeGreaterThan(1000);

    // Open Workbench Scratchpad alongside full-pane Scratchpad.
    await page.getByTestId('workbench-toggle').click();
    await expect(page.getByTestId('workbench-drawer')).toBeVisible();
    await page.getByTestId('workbench-tab-scratchpad').click();
    const wbHost = page.getByTestId('workbench-scratchpad-editor');
    const wbScroller = wbHost.locator('.cm-scroller');
    const wbEditor = wbHost.locator('.cm-content');
    await expect(wbEditor).toBeVisible();
    await expect.poll(() => wbScroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(1000);

    // Workbench Scratchpad starts at top (does NOT inherit full-pane Scratchpad's scroll).
    expect(await readScrollTop(wbScroller)).toBe(0);

    // Scroll Workbench Scratchpad to a distinct mid-level offset and place cursor there.
    await scrollEditorTo(wbScroller, 360);
    await waitForTwoFrames(page);
    const wbMarker = await clickVisibleParagraph(wbScroller, wbEditor, 'Scratch');
    const savedWbTop = await readScrollTop(wbScroller);
    expect(savedWbTop).toBeGreaterThan(250);
    expect(savedWbTop).toBeLessThan(savedFullTop - 400);

    // Full-pane Scratchpad was NOT jumped by scrolling Workbench Scratchpad.
    expect(Math.abs((await readScrollTop(fullScroller)) - savedFullTop)).toBeLessThanOrEqual(40);

    // Close Workbench drawer, switch to Mail, then return to full-pane Scratchpad via the Pillar rail.
    await page.getByTestId('workbench-toggle').click();
    await expect(page.getByTestId('workbench-drawer')).toBeHidden();
    await openEmailPillar(page);

    await openNotesPillar(page);
    await page.getByRole('navigation', { name: 'Note Folders' }).getByRole('button', { name: 'Scratchpad' }).click();
    await expect(fullEditor).toBeVisible();
    await expect.poll(() => readScrollTop(fullScroller)).toBeGreaterThan(savedFullTop - 60);
    await waitForTwoFrames(page);
    expect(Math.abs((await readScrollTop(fullScroller)) - savedFullTop)).toBeLessThanOrEqual(60);
    await fullEditor.focus();
    await page.keyboard.type(' [FULL-SP]');
    await expect(fullEditor.locator('.cm-line', { hasText: fullMarker })).toContainText('[FULL-SP]');

    // Reopen Workbench Scratchpad -> restores its own independent scroll & cursor!
    await page.getByTestId('workbench-toggle').click();
    await expect(page.getByTestId('workbench-drawer')).toBeVisible();
    await page.getByTestId('workbench-tab-scratchpad').click();
    await expect(wbEditor).toBeVisible();
    await expect.poll(() => readScrollTop(wbScroller)).toBeGreaterThan(savedWbTop - 60);
    await waitForTwoFrames(page);
    expect(Math.abs((await readScrollTop(wbScroller)) - savedWbTop)).toBeLessThanOrEqual(60);
    expect(Math.abs((await readScrollTop(fullScroller)) - savedFullTop)).toBeLessThanOrEqual(60);
    await wbEditor.focus();
    await page.keyboard.type(' [WB-SP]');
    await expect(wbEditor.locator('.cm-line', { hasText: wbMarker })).toContainText('[WB-SP]');
  });
});
