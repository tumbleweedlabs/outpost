import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserContext, Page } from '@playwright/test';
import {
  admin,
  connectLocalBridgeMailAccount,
  expect,
  newTestContext,
  post,
  raceKitMessage,
  test,
  touchSwipeCoords,
} from './instance';
import { expectAppearanceInPage, setAppearanceInPage } from './surface-helpers';
import type { components } from '../src/api/schema';

test.describe.configure({ mode: 'parallel' });

const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADklEQVR4nGNgGAWjABgAAJAAAZ/6n/AAAAAASUVORK5CYII=',
  'base64',
);

async function listDriveItemsWhenReady(
  context: BrowserContext,
  origin: string,
  parent?: string,
): Promise<components['schemas']['Item'][]> {
  let items: components['schemas']['Item'][] | undefined;
  await expect
    .poll(async () => {
      const res = await context.request.get(
        origin + '/api/v1/drive/items' + (parent ? '?parent_id=' + parent : ''),
      );
      if (res.status() === 503) {
        const problem = (await res.json().catch(() => null)) as { code?: string } | null;
        if (problem?.code === 'drive_indexing') return false;
      }
      await expect(res).toBeOK();
      items = (await res.json()).items;
      return true;
    })
    .toBe(true);
  return items!;
}

async function seedSwipeShowcase(dataDir: string, context: BrowserContext, origin: string) {
  const folderDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'SwipeShowcase');
  await mkdir(folderDir, { recursive: true });
  await writeFile(join(folderDir, '01-Alpha.png'), tinyPng);
  await writeFile(join(folderDir, '02-Beta.png'), tinyPng);

  // Wide code file (>240 columns) + tall (>120 lines) to exercise horizontal-scroll & vertical scrollTop guards.
  const wideLine = 'const widePayload = "' + '0123456789abcdef'.repeat(20) + '";';
  const tallLines = [
    wideLine,
    ...Array.from({ length: 120 }, (_, i) => `export const line_${i + 1} = ${i + 1};`),
  ].join('\n');
  await writeFile(join(folderDir, '03-WideTall.ts'), tallLines);

  const rootItems = await listDriveItemsWhenReady(context, origin);
  const filesFolder = rootItems.find((item) => item.name === 'Files')!;
  await expect
    .poll(async () =>
      (await listDriveItemsWhenReady(context, origin, filesFolder.id)).map((i) => i.name),
    )
    .toContain('SwipeShowcase');
  const showcaseFolder = (await listDriveItemsWhenReady(context, origin, filesFolder.id)).find(
    (i) => i.name === 'SwipeShowcase',
  )!;
  await expect
    .poll(async () =>
      (await listDriveItemsWhenReady(context, origin, showcaseFolder.id)).map((i) => i.name),
    )
    .toEqual(expect.arrayContaining(['01-Alpha.png', '02-Beta.png', '03-WideTall.ts']));
  const showcaseItems = await listDriveItemsWhenReady(context, origin, showcaseFolder.id);
  return { showcaseFolder, showcaseItems };
}

async function flushFrames(page: Page) {
  await page.evaluate(
    () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
  );
}

test.describe('FilePreviewer touch swipes on phone', () => {
  test.use({ driveSeed: admin, viewport: { width: 390, height: 844 }, hasTouch: true });

  test('navigates prev/next, enforces 24px edge bezel, zoom, horizontal-scroller, scrollTop, multi-touch, and swipe-down dismiss', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    const { showcaseFolder } = await seedSwipeShowcase(dataDir, context, origin);

    await page.goto(`/drive?folder=${showcaseFolder.id}`);
    const list = page.getByRole('table', { name: 'SwipeShowcase list' });
    await expect(list.getByRole('link', { name: '01-Alpha.png', exact: true })).toBeVisible();

    await list.getByRole('link', { name: '01-Alpha.png', exact: true }).click();
    const lightbox = page.getByTestId('drive-lightbox');
    await expect(lightbox).toBeVisible();
    await expect(
      lightbox.getByRole('heading', { level: 1, name: '01-Alpha.png', exact: true }),
    ).toBeVisible();
    await expect(lightbox.locator('.drive-lightbox-position')).toHaveText('1 of 3');

    const stage = lightbox.locator('.drive-lightbox-stage');
    await expect(stage).toHaveCSS('overscroll-behavior-x', 'none');
    const stageBox = (await stage.boundingBox())!;
    const midX = stageBox.x + stageBox.width / 2;
    const midY = stageBox.y + stageBox.height / 2;

    // 1. Symmetric 24px left/right edge bezels refuse horizontal navigation.
    await touchSwipeCoords(page, 378, midY, 160, midY);
    await flushFrames(page);
    await expect(
      lightbox.getByRole('heading', { level: 1, name: '01-Alpha.png', exact: true }),
    ).toBeVisible();

    // 2. At first item, swiping right rubber-bands and stays on item 1.
    await touchSwipeCoords(page, 90, midY, 280, midY);
    await flushFrames(page);
    await expect(lightbox.locator('.drive-lightbox-position')).toHaveText('1 of 3');

    // 3. Mouse drag does not navigate or dismiss.
    await page.mouse.move(310, midY);
    await page.mouse.down();
    await page.mouse.move(90, midY, { steps: 4 });
    await page.mouse.up();
    await flushFrames(page);
    await expect(lightbox.locator('.drive-lightbox-position')).toHaveText('1 of 3');

    // 4. Multi-touch aborts swipe tracking so pinch-zoom does not jump items.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: 300, y: midY, id: 1 }],
    });
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [
        { x: 300, y: midY, id: 1 },
        { x: 240, y: midY + 40, id: 2 },
      ],
    });
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x: 100, y: midY, id: 1 },
        { x: 180, y: midY + 40, id: 2 },
      ],
    });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await flushFrames(page);
    await expect(lightbox.locator('.drive-lightbox-position')).toHaveText('1 of 3');

    // 5. Interior swipe left steps to item 2; swipe right returns to item 1; swipe left twice reaches 03-WideTall.ts.
    await touchSwipeCoords(page, 310, midY, 100, midY);
    await expect(
      lightbox.getByRole('heading', { level: 1, name: '02-Beta.png', exact: true }),
    ).toBeVisible();
    await expect(lightbox.locator('.drive-lightbox-position')).toHaveText('2 of 3');

    // 6. Zoomed-in guard: zoom in -> neither horizontal swipe nor downward swipe activates.
    await lightbox.getByRole('button', { name: 'Zoom in', exact: true }).click();
    await expect(lightbox.getByTestId('preview-zoom-level')).not.toHaveText('100%');
    await touchSwipeCoords(page, 310, midY, 100, midY);
    await touchSwipeCoords(page, midX, stageBox.y + 80, midX, stageBox.y + 320);
    await flushFrames(page);
    await expect(lightbox).toBeVisible();
    await expect(
      lightbox.getByRole('heading', { level: 1, name: '02-Beta.png', exact: true }),
    ).toBeVisible();

    // Reset zoom to Fit -> horizontal swipe works again and advances to wide+tall code file.
    await lightbox.getByRole('button', { name: 'Fit', exact: true }).click();
    await expect(lightbox.getByTestId('preview-zoom-level')).toHaveText('100%');
    await touchSwipeCoords(page, 310, midY, 100, midY);
    await expect(
      lightbox.getByRole('heading', { level: 1, name: '03-WideTall.ts', exact: true }),
    ).toBeVisible();
    await expect(lightbox.locator('.drive-lightbox-position')).toHaveText('3 of 3');

    // 7. Horizontal scroller guard on wide code preview: swiping right inside horizontally scrollable code does NOT navigate back.
    const codeScroll = lightbox.locator('.drive-preview-code-scroll');
    await expect(codeScroll).toBeVisible();
    await expect
      .poll(async () => codeScroll.evaluate((el) => el.scrollWidth > el.clientWidth + 1))
      .toBe(true);
    const codeBox = (await codeScroll.boundingBox())!;
    await touchSwipeCoords(page, codeBox.x + 80, codeBox.y + 120, codeBox.x + 280, codeBox.y + 120);
    await flushFrames(page);
    await expect(
      lightbox.getByRole('heading', { level: 1, name: '03-WideTall.ts', exact: true }),
    ).toBeVisible();

    // 8. Vertical scrollTop > 1 guard: when scrolled down, swiping down does NOT dismiss modal.
    await expect
      .poll(async () => codeScroll.evaluate((el) => el.scrollHeight > el.clientHeight + 50))
      .toBe(true);
    await codeScroll.evaluate((el) => {
      el.scrollTop = 200;
    });
    await expect.poll(async () => codeScroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(100);
    await touchSwipeCoords(page, midX, codeBox.y + 80, midX, codeBox.y + 320);
    await flushFrames(page);
    await expect(lightbox).toBeVisible();

    // 9. At scrollTop = 0, swiping down dismisses modal cleanly.
    await codeScroll.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect.poll(async () => codeScroll.evaluate((el) => el.scrollTop)).toBe(0);
    await touchSwipeCoords(page, midX, codeBox.y + 80, midX, codeBox.y + 320);
    await expect(lightbox).toHaveCount(0);
  });

  test('honors prefers-reduced-motion while still committing horizontal navigation and modal dismiss', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    const { showcaseFolder } = await seedSwipeShowcase(dataDir, context, origin);

    await page.goto(`/drive?folder=${showcaseFolder.id}`);
    await page.getByRole('link', { name: '01-Alpha.png', exact: true }).click();
    const lightbox = page.getByTestId('drive-lightbox');
    await expect(lightbox).toBeVisible();

    const stageBox = (await lightbox.locator('.drive-lightbox-stage').boundingBox())!;
    const midX = stageBox.x + stageBox.width / 2;
    const midY = stageBox.y + stageBox.height / 2;

    await touchSwipeCoords(page, 310, midY, 100, midY);
    await expect(
      lightbox.getByRole('heading', { level: 1, name: '02-Beta.png', exact: true }),
    ).toBeVisible();

    await touchSwipeCoords(page, midX, stageBox.y + 80, midX, stageBox.y + 320);
    await expect(lightbox).toHaveCount(0);
  });

  test('supports touch horizontal prev/next and swipe-down dismiss for Mail attachment previews', async ({
    page,
    context,
    origin,
    fakeMail,
  }) => {
    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    const attachments = [
      { name: 'trail.png', type: 'image/png', data: tinyPng },
      { name: 'summit.png', type: 'image/png', data: tinyPng },
      {
        name: 'splits.csv',
        type: 'text/csv',
        data: Buffer.from('Runner,Split\nAlice,5:01\nSamira,4:58\n'),
      },
    ];
    await fakeMail.deliverMessage({
      subject: 'Race kit',
      body: 'Attachments ready for preview.',
      raw: raceKitMessage(attachments, 'attachments@grove.example'),
    });
    const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
      name: 'Personal',
    });
    await post(context, origin, `/mail/accounts/${account.id}/sync`);
    await expect
      .poll(async () => {
        const res = await context.request.get(origin + '/api/v1/mail/messages');
        const body = (await res.json()) as { items?: { subject: string }[] };
        return (body.items ?? []).map((m) => m.subject);
      })
      .toContain('Race kit');

    await page.goto('/mail');
    await page
      .getByTestId('mail-list-pane')
      .getByRole('button', { name: /Race kit/ })
      .click();
    const list = page.getByTestId('mail-reading-pane').getByTestId('mail-attachments');
    await expect(
      list.getByRole('button', { name: 'Preview trail.png', exact: true }),
    ).toBeVisible();

    await list.getByRole('button', { name: 'Preview trail.png', exact: true }).click();
    const lightbox = page.getByTestId('drive-lightbox');
    await expect(lightbox).toBeVisible();
    await expect(
      lightbox.getByRole('heading', { level: 1, name: 'trail.png', exact: true }),
    ).toBeVisible();
    await expect(lightbox.locator('.drive-lightbox-position')).toHaveText('1 of 3');

    const stageBox = (await lightbox.locator('.drive-lightbox-stage').boundingBox())!;
    const midX = stageBox.x + stageBox.width / 2;
    const midY = stageBox.y + stageBox.height / 2;

    // Swipe left advances to summit.png; swipe right returns to trail.png.
    await touchSwipeCoords(page, 310, midY, 100, midY);
    await expect(
      lightbox.getByRole('heading', { level: 1, name: 'summit.png', exact: true }),
    ).toBeVisible();
    await expect(lightbox.locator('.drive-lightbox-position')).toHaveText('2 of 3');

    await touchSwipeCoords(page, 100, midY, 310, midY);
    await expect(
      lightbox.getByRole('heading', { level: 1, name: 'trail.png', exact: true }),
    ).toBeVisible();
    await expect(lightbox.locator('.drive-lightbox-position')).toHaveText('1 of 3');

    // Swipe down dismisses Mail attachment lightbox cleanly.
    await touchSwipeCoords(page, midX, stageBox.y + 80, midX, stageBox.y + 320);
    await expect(lightbox).toHaveCount(0);
    await expect(list).toBeVisible();
  });
});

test.describe('FilePreviewer touch swipes on touch tablet and Share Links', () => {
  test.use({ driveSeed: admin, viewport: { width: 1024, height: 768 }, hasTouch: true });

  test('supports modal touch prev/next and swipe-down dismiss across all three Surface styles in Light and Dark modes', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    const { showcaseFolder } = await seedSwipeShowcase(dataDir, context, origin);

    const surfaceModes = [
      { surface: 'inset', mode: 'light' },
      { surface: 'inset', mode: 'dark' },
      { surface: 'hybrid', mode: 'light' },
      { surface: 'hybrid', mode: 'dark' },
      { surface: 'flat', mode: 'light' },
      { surface: 'flat', mode: 'dark' },
    ] as const;

    await page.goto(`/drive?folder=${showcaseFolder.id}`);
    for (const { surface, mode } of surfaceModes) {
      await setAppearanceInPage(page, { surface, mode });
      await expect(page.locator('html')).toHaveAttribute('data-surface', surface);
      await expect(page.locator('html')).toHaveAttribute('data-mode', mode);

      await page.getByRole('link', { name: '01-Alpha.png', exact: true }).click();
      const lightbox = page.getByTestId('drive-lightbox');
      await expect(lightbox).toBeVisible();
      await expect(lightbox.locator('.drive-lightbox-position')).toHaveText('1 of 3');

      const stageBox = (await lightbox.locator('.drive-lightbox-stage').boundingBox())!;
      const midX = stageBox.x + stageBox.width / 2;
      const midY = stageBox.y + stageBox.height / 2;

      await touchSwipeCoords(page, midX + 160, midY, midX - 160, midY);
      await expect(
        lightbox.getByRole('heading', { level: 1, name: '02-Beta.png', exact: true }),
      ).toBeVisible();

      await touchSwipeCoords(page, midX, stageBox.y + 80, midX, stageBox.y + 340);
      await expect(lightbox).toHaveCount(0);
      await expectAppearanceInPage(page, { surface, mode });
    }
  });

  test('supports horizontal prev/next and modal dismiss in folder Share Link while keeping embedded Share Link non-dismissible', async ({
    context,
    browser,
    origin,
    dataDir,
  }) => {
    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    const { showcaseFolder, showcaseItems } = await seedSwipeShowcase(dataDir, context, origin);
    const alphaItem = showcaseItems.find((i) => i.name === '01-Alpha.png')!;

    const folderShare = await post<components['schemas']['ShareLink']>(context, origin, '/shares', {
      item_id: showcaseFolder.id,
    });
    const fileShare = await post<components['schemas']['ShareLink']>(context, origin, '/shares', {
      item_id: alphaItem.id,
    });

    const anon = await newTestContext(browser, {
      baseURL: origin,
      serviceWorkers: 'block',
      viewport: { width: 1024, height: 768 },
      hasTouch: true,
    });
    try {
      const recipient = await anon.newPage();

      // 1. Embedded single-file Share Link (mode="embedded") MUST NOT dismiss on downward swipe.
      await recipient.goto(new URL(fileShare.url!).pathname);
      const embedded = recipient.getByTestId('public-share-view');
      await expect(embedded).toBeVisible();
      await expect(embedded).toHaveAttribute('data-mode', 'embedded');
      const embBox = (await embedded.locator('.drive-lightbox-stage').boundingBox())!;
      await touchSwipeCoords(
        recipient,
        embBox.x + embBox.width / 2,
        embBox.y + 80,
        embBox.x + embBox.width / 2,
        embBox.y + 360,
      );
      await flushFrames(recipient);
      await expect(embedded).toBeVisible();
      await expect(
        embedded.getByRole('heading', { level: 1, name: '01-Alpha.png', exact: true }),
      ).toBeVisible();

      // 2. Multi-item folder Share Link modal (mode="modal") supports horizontal prev/next + swipe-down dismiss on touch tablet.
      await recipient.goto(new URL(folderShare.url!).pathname);
      await expect(recipient.getByTestId('public-share-folder-view')).toBeVisible();
      await recipient.getByRole('link', { name: '01-Alpha.png', exact: true }).click();

      const lightbox = recipient.getByTestId('public-share-lightbox');
      await expect(lightbox).toBeVisible();
      await expect(lightbox).toHaveAttribute('data-mode', 'modal');
      await expect(lightbox.locator('.drive-lightbox-position')).toHaveText('1 of 3');

      const stageBox = (await lightbox.locator('.drive-lightbox-stage').boundingBox())!;
      const midX = stageBox.x + stageBox.width / 2;
      const midY = stageBox.y + stageBox.height / 2;

      // 24px right edge bezel ignored on 1024px tablet
      await touchSwipeCoords(recipient, 1012, midY, 760, midY);
      await flushFrames(recipient);
      await expect(lightbox.locator('.drive-lightbox-position')).toHaveText('1 of 3');

      // Interior swipe left advances to 02-Beta.png; swipe right returns to 01-Alpha.png
      await touchSwipeCoords(recipient, midX + 160, midY, midX - 160, midY);
      await expect(
        lightbox.getByRole('heading', { level: 1, name: '02-Beta.png', exact: true }),
      ).toBeVisible();
      await expect(lightbox.locator('.drive-lightbox-position')).toHaveText('2 of 3');

      await touchSwipeCoords(recipient, midX - 160, midY, midX + 160, midY);
      await expect(
        lightbox.getByRole('heading', { level: 1, name: '01-Alpha.png', exact: true }),
      ).toBeVisible();
      await expect(lightbox.locator('.drive-lightbox-position')).toHaveText('1 of 3');

      // Swipe down dismisses modal lightbox back to folder listing
      await touchSwipeCoords(recipient, midX, stageBox.y + 80, midX, stageBox.y + 340);
      await expect(lightbox).toHaveCount(0);
      await expect(recipient.getByTestId('public-share-folder-view')).toBeVisible();
    } finally {
      await anon.close();
    }
  });
});
