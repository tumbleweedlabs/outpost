import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, post, test } from './instance';

const account = { email: 'admin@example.test', password: 'outpost smoke admin password' };
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPioAAAAASUVORK5CYII=',
  'base64',
);
test.use({ driveSeed: account, driveMaxSimpleUploadBytes: 64, driveTUSChunkBytes: 32 });

test('pastes a screenshot into the registered Note Folder and reveals its exact source', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  const root = join(dataDir, 'storage', 'users', 'drive-smoke');
  const folder = join(root, 'Notes', 'Project');
  await mkdir(folder);
  const path = join(folder, 'Plan.md');
  const source = '\uFEFF---\r\ntitle: Test # retain\r\n---\r\n\r\nUntouched _content_.\r\n\r\n';
  await writeFile(path, source);
  await post(context, origin, '/auth/login', {
    identifier: account.email,
    password: account.password,
  });
  await post(context, origin, '/drive/rescan');
  await page.goto('/notes');
  await page.getByRole('button', { name: 'Project', exact: true }).click();
  await page.getByRole('link', { name: 'Plan', exact: true }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  await editor.press('ControlOrMeta+End');
  await editor.evaluate(
    (element, bytes) => {
      const transfer = new DataTransfer();
      transfer.items.add(
        new File([new Uint8Array(bytes)], 'Screenshot (1).png', { type: 'image/png' }),
      );
      element.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }),
      );
    },
    [...png],
  );

  const embed = '![[Screenshot (1).png]]';
  await expect.poll(() => readFile(path, 'utf8')).toBe(source + embed);
  expect(await readFile(join(root, 'Notes', 'attachments', 'Screenshot (1).png'))).toEqual(png);
  await editor.press('ControlOrMeta+Home');
  const image = editor.getByRole('img', { name: 'Screenshot (1).png' });
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
    .toBe(1);
  await expect(editor).not.toContainText(embed);

  await editor.getByRole('button', { name: 'Edit image source: Screenshot (1).png' }).click();
  await expect(editor).toContainText(embed);
  await expect(image).toHaveCount(0);
  await editor.press('ControlOrMeta+e');
  await editor.press('ControlOrMeta+z');
  await expect.poll(() => readFile(path, 'utf8')).toBe(source);
});

test('drops files into a custom Drive folder and inserts relative image and download links', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  const root = join(dataDir, 'storage', 'users', 'drive-smoke');
  const note = join(root, 'Notes', 'Drop.md');
  await writeFile(note, '');
  await post(context, origin, '/auth/login', {
    identifier: account.email,
    password: account.password,
  });
  await post(context, origin, '/drive/rescan');
  await page.goto('/settings/notes');
  await page.getByLabel('Save to').selectOption('custom');
  const picker = page.getByRole('dialog', { name: 'Choose attachment folder' });
  await picker.getByRole('button', { name: 'Files', exact: true }).click();
  await picker.getByRole('button', { name: 'Reports', exact: true }).click();
  await picker.getByRole('button', { name: 'Use this folder' }).click();
  await expect(picker).toHaveCount(0);
  await page.getByLabel('Link style').selectOption('markdown');
  await expect(page.getByLabel('Link style')).toHaveValue('markdown');
  // "Saved" shows right after the name of the setting that saved, and nowhere else.
  await expect(
    page
      .locator('.setting-name')
      .filter({ hasText: /^Link style/ })
      .getByRole('status'),
  ).toHaveText('Saved');
  await expect(page.getByText('Saved', { exact: true })).toHaveCount(1);
  await page.goto('/notes');
  await page.getByRole('link', { name: 'Drop', exact: true }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  await editor.click();
  const transfer = await page.evaluateHandle(
    (bytes) => {
      const data = new DataTransfer();
      data.items.add(
        new File([new Uint8Array(bytes)], 'Diagram (blue).png', { type: 'image/png' }),
      );
      data.items.add(new File(['drop contents'], 'Read [first].txt', { type: 'text/plain' }));
      return data;
    },
    [...png],
  );
  const box = (await editor.boundingBox())!;
  await editor.dispatchEvent('drop', {
    dataTransfer: transfer,
    clientX: box.x + 5,
    clientY: box.y + 5,
  });

  const before =
    '![](../Files/Reports/Diagram%20%28blue%29.png)\n[Read \\[first\\].txt](../Files/Reports/Read%20%5Bfirst%5D.txt)';
  await expect.poll(() => readFile(note, 'utf8')).toBe(before);
  expect(await readFile(join(root, 'Files', 'Reports', 'Diagram (blue).png'))).toEqual(png);
  await editor.press('ControlOrMeta+Home');
  const downloadLink = editor.getByRole('link', { name: 'Read [first].txt' });
  const [download] = await Promise.all([page.waitForEvent('download'), downloadLink.click()]);
  expect(download.suggestedFilename()).toBe('Read [first].txt');
  expect(await readFile((await download.path())!, 'utf8')).toBe('drop contents');
  await editor.press('ControlOrMeta+End');
  await expect(editor.getByRole('img', { name: 'Diagram (blue).png' })).toBeVisible();

  await page.goto('/settings/notes');
  await page.getByLabel('Save to').selectOption('same_folder');
  await expect(page.getByLabel('Save to')).toHaveValue('same_folder');
  await page.goto('/notes');
  await page.getByRole('link', { name: 'Drop', exact: true }).click();
  await editor.press('ControlOrMeta+End');
  await editor.press('Enter');
  await editor.evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['same folder'], 'Contact.txt', { type: 'text/plain' }));
    element.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }),
    );
  });
  await expect.poll(() => readFile(note, 'utf8')).toBe(before + '\n[Contact.txt](Contact.txt)');
  expect(await readFile(join(root, 'Notes', 'Contact.txt'), 'utf8')).toBe('same folder');
});

test('embeds existing Drive images by slash picker and completion without copying bytes', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  const root = join(dataDir, 'storage', 'users', 'drive-smoke');
  const note = join(root, 'Notes', 'Images.md');
  await mkdir(join(root, 'Notes', 'Project'));
  await mkdir(join(root, 'Notes', 'Other'));
  await writeFile(join(root, 'Notes', 'Project', 'Diagram.png'), png);
  await writeFile(join(root, 'Notes', 'Other', 'Diagram.png'), png);
  await writeFile(join(root, 'Photos', 'Example.png'), png);
  await writeFile(join(root, 'Notes', 'Another.md'), '# Another note\n');
  const source =
    '![External](https://example.test/remote.png)\n\n![[Existing note.md]]\n\n[Another note](Another.md)\n\n' +
    '![Markdown size|120](../Photos/Example.png)\n\n![[Example.png|240x160]]\n\n';
  await writeFile(note, source);
  await post(context, origin, '/auth/login', {
    identifier: account.email,
    password: account.password,
  });
  await post(context, origin, '/drive/rescan');
  await page.goto('/notes');
  await page.getByRole('link', { name: 'Images', exact: true }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const existing = editor.getByRole('img', { name: 'Example.png' });
  await expect(existing).toHaveAttribute('width', '240');
  await expect(existing).toHaveAttribute('height', '160');
  await expect(editor.getByRole('img', { name: 'Markdown size' })).toHaveAttribute('width', '120');
  await expect(editor).toContainText('![[Existing note.md]]');
  await expect(editor).toContainText('Another note');
  await expect(editor).not.toContainText('(Another.md)');
  await expect(editor.getByRole('link', { name: 'Another note' })).toHaveCount(0);

  await editor.press('ControlOrMeta+End');
  await page.keyboard.type('/embed');
  await page.getByRole('option', { name: 'Embed Drive image' }).click();
  const picker = page.getByRole('dialog', { name: 'Embed Drive image', exact: true });
  await picker.getByRole('searchbox', { name: 'Find a Drive image' }).fill('Diagram');
  await picker.getByRole('button', { name: 'Notes/Project/Diagram.png' }).click();
  const first = '![[Project/Diagram.png]]';
  await expect.poll(() => readFile(note, 'utf8')).toBe(source + first);
  await expect(picker).toHaveCount(0);

  await editor.press('ControlOrMeta+End');
  await editor.press('Enter');
  await page.keyboard.type('![[Examp');
  await page.getByRole('option', { name: /Example.png.*Photos/ }).click();
  await expect.poll(() => readFile(note, 'utf8')).toBe(source + first + '\n![[Example.png]]');
  await expect(editor.getByRole('img', { name: 'Diagram.png' })).toBeVisible();
  expect((await readdir(join(root, 'Notes'))).sort()).toEqual([
    'Another.md',
    'Images.md',
    'Other',
    'Project',
  ]);
});

test('keeps repeated pasted screenshots distinct and reports a link skipped after switching notes', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  const root = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
  const path = join(root, 'Screenshots.md');
  await writeFile(path, '');
  await writeFile(join(root, 'Other.md'), '');
  await post(context, origin, '/auth/login', {
    identifier: account.email,
    password: account.password,
  });
  await post(context, origin, '/drive/rescan');
  await page.goto('/notes');
  await page.getByRole('link', { name: 'Screenshots', exact: true }).click();
  const editor = page.getByRole('textbox', { name: 'Note editor' });

  const pasteScreenshot = (text?: string) =>
    editor.evaluate(
      (element, { bytes, text }) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([new Uint8Array(bytes)], 'image.png', { type: 'image/png' }));
        if (text) transfer.setData('text/plain', text);
        element.dispatchEvent(
          new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }),
        );
      },
      { bytes: [...png], text },
    );

  await editor.press('ControlOrMeta+End');
  await pasteScreenshot();
  await expect.poll(() => readFile(path, 'utf8')).toMatch(/^!\[\[Pasted image .+\.png\]\]$/);
  const first = await readFile(path, 'utf8');
  await editor.press('Enter');
  await pasteScreenshot();
  await expect.poll(() => readFile(path, 'utf8')).toMatch(/\n!\[\[Pasted image .+\.png\]\]$/);
  const second = await readFile(path, 'utf8');
  const attachments = join(root, 'attachments');
  const files = await readdir(attachments);
  expect(files).toHaveLength(2);
  expect(second.startsWith(first + '\n')).toBe(true);
  for (const file of files) expect(await readFile(join(attachments, file))).toEqual(png);

  // An Office-style clipboard may carry an image fallback alongside copied text.
  await editor.press('Enter');
  await pasteScreenshot('Sheet data');
  await expect.poll(() => readFile(path, 'utf8')).toBe(second + '\nSheet data');
  expect(await readdir(attachments)).toHaveLength(2);

  // Pause the post-upload inspection to switch notes after the committed upload.
  let releaseMetadata!: () => void;
  const holdMetadata = new Promise<void>((resolve) => {
    releaseMetadata = resolve;
  });
  await page.route('**/api/v1/drive/items/*/metadata', async (route) => {
    await holdMetadata;
    await route.continue();
  });
  try {
    const metadataRequest = page.waitForRequest('**/api/v1/drive/items/*/metadata');
    await pasteScreenshot();
    await metadataRequest;
    await page.getByRole('link', { name: 'Other', exact: true }).click();
  } finally {
    releaseMetadata();
  }
  await expect(
    page
      .getByRole('complementary', { name: 'Activity and uploads' })
      .getByText('The note changed or closed before its attachment link could be inserted.', {
        exact: true,
      }),
  ).toBeVisible();
  expect(await readFile(join(root, 'Other.md'), 'utf8')).toBe('');
  expect(await readdir(attachments)).toHaveLength(3);
});
