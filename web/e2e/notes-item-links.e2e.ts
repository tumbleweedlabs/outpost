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
      'Unsafe: [Run JS](javascript:alert(1)) [Data](data:text/html,<script>alert(1)</script>) [VB](vbscript:msgbox(1)) [Item](outpost-item://task/T-01).',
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

    // 1. Dangerous schemes and outpost-item:// never render as clickable links.
    for (const label of ['Run JS', 'Data', 'VB', 'Item']) {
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
    await bar.getByRole('button', { name: 'Link' }).click();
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
