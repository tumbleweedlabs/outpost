import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { admin, driveMenuItem, expect, openUserMenu, post, test } from './instance';

test.describe('Resumable Drive uploads', () => {
  test.use({ driveSeed: admin, driveMaxSimpleUploadBytes: 1024, driveTUSChunkBytes: 1024 });

  test('picks a nested folder, stages both upload tiers, and applies collision choices within the batch', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    await page.goto('/drive');
    await page
      .getByRole('table', { name: 'All files list' })
      .getByRole('link', { name: 'Files', exact: true })
      .click();
    const source = join(dataDir, 'source', 'Project');
    const destination = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'Project');
    const examples = [
      { folder: 'A', bytes: Buffer.from('small A') },
      { folder: 'B/Deep', bytes: Buffer.alloc(2048, 31) },
      { folder: 'C', bytes: Buffer.from('small C') },
    ];
    for (const { folder, bytes } of examples) {
      await mkdir(join(source, folder), { recursive: true });
      await writeFile(join(source, folder, 'Report.txt'), bytes);
    }
    for (const hidden of ['.git', '.github']) {
      await mkdir(join(source, hidden, 'nested'), { recursive: true });
      await writeFile(join(source, hidden, 'example.txt'), 'hidden');
      await writeFile(join(source, hidden, 'nested', 'example.txt'), 'hidden and nested');
    }
    const tray = page.getByRole('complementary', { name: 'Activity and uploads' });
    const row = (path: string) =>
      tray.getByRole('listitem').filter({ has: page.getByText(path, { exact: true }) });
    const pickFolder = async () => {
      const chooser = page.waitForEvent('filechooser');
      await (await driveMenuItem(page, 'New', 'Upload folder')).click();
      await (await chooser).setFiles(source);
    };
    await page.route(
      (url) => url.pathname === '/api/v1/drive/items/upload',
      async (route) => {
        try {
          await expect(
            tray.getByRole('progressbar', { name: /^Upload progress for Project\// }),
          ).toBeVisible();
        } finally {
          await route.continue();
        }
      },
      { times: 1 },
    );
    let staged = false;
    await page.route('**/api/v1/uploads/*', async (route) => {
      const request = route.request();
      try {
        if (
          !staged &&
          request.method() === 'PATCH' &&
          request.headers()['upload-offset'] === '1024'
        ) {
          const large = row('Project/B/Deep/Report.txt');
          await expect(large.getByRole('progressbar')).toHaveAttribute('value', '1024');
          expect(await readdir(join(destination, 'B', 'Deep'))).toEqual([]);
          staged = true;
        }
      } finally {
        await route.continue();
      }
    });

    await pickFolder();
    for (const hidden of ['.git', '.github']) {
      await expect(row(`Project/${hidden}`).getByText('Skipped', { exact: true })).toBeVisible();
      await rm(join(source, hidden), { recursive: true });
    }
    for (const { folder, bytes } of examples) {
      await expect(
        row(`Project/${folder}/Report.txt`).getByText('Uploaded', { exact: true }),
      ).toBeVisible();
      expect(await readFile(join(destination, folder, 'Report.txt'))).toEqual(bytes);
      await writeFile(
        join(source, folder, 'Report.txt'),
        Buffer.concat([bytes, Buffer.from(' revised')]),
      );
    }
    expect((await readdir(destination)).sort()).toEqual(['A', 'B', 'C']);
    expect(staged).toBe(true);
    // Clearing the last result hides the pill; the User menu still opens it.
    await tray.getByRole('button', { name: 'Clear finished', exact: true }).click();
    await expect(tray).toHaveCount(0);
    await expect(page.locator('#workspace-main')).toBeFocused();
    await (await openUserMenu(page)).getByRole('menuitem', { name: 'Activity & uploads' }).click();
    const trayToggle = tray.getByRole('button', { name: 'Activity & Uploads', exact: true });
    await expect(trayToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(trayToggle).toBeFocused();
    await expect(tray.getByText('No upload activity.', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(tray).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'User menu', exact: true })).toBeFocused();

    await pickFolder();
    const conflict = tray
      .getByRole('listitem')
      .filter({ has: page.getByRole('button', { name: 'Skip', exact: true }) });
    const skipped = await conflict.getByText(/^Project\//).textContent();
    await conflict.getByRole('button', { name: 'Skip', exact: true }).click();
    await expect(tray.getByText('Skipped', { exact: true })).toHaveCount(1);
    await expect(conflict.getByRole('button', { name: 'Keep both', exact: true })).toBeVisible();
    await tray.getByRole('button', { name: 'Clear finished', exact: true }).click();
    await expect(trayToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(tray.getByText('Skipped', { exact: true })).toHaveCount(0);
    const otherChooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Upload', exact: true }).click();
    await (
      await otherChooser
    ).setFiles({ name: 'Reports', mimeType: 'text/plain', buffer: Buffer.from('separate batch') });
    await conflict
      .getByRole('checkbox', { name: 'Apply to all remaining conflicts in this batch' })
      .check();
    await conflict.getByRole('button', { name: 'Keep both', exact: true }).click();
    for (const { folder, bytes } of examples) {
      expect(await readFile(join(destination, folder, 'Report.txt'))).toEqual(bytes);
      if (`Project/${folder}/Report.txt` === skipped) {
        expect(await readdir(join(destination, folder))).toEqual(['Report.txt']);
      } else {
        await expect(
          row(`Project/${folder}/Report (1).txt`).getByText('Uploaded', { exact: true }),
        ).toBeVisible();
        expect(await readFile(join(destination, folder, 'Report (1).txt'))).toEqual(
          Buffer.concat([bytes, Buffer.from(' revised')]),
        );
      }
    }
    const separate = row('Reports');
    await expect(separate.getByText('Name conflict', { exact: true })).toBeVisible();
    await separate.getByRole('button', { name: 'Skip', exact: true }).click();

    await tray.getByRole('button', { name: 'Clear finished', exact: true }).click();
    await pickFolder();
    await conflict
      .getByRole('checkbox', { name: 'Apply to all remaining conflicts in this batch' })
      .check();
    await conflict.getByRole('button', { name: 'Replace', exact: true }).click();
    await expect(trayToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(trayToggle).toContainText('uploads done');
    for (const { folder, bytes } of examples) {
      await expect
        .poll(() => readFile(join(destination, folder, 'Report.txt')))
        .toEqual(Buffer.concat([bytes, Buffer.from(' revised')]));
    }
  });

  test('the Activity pill shows only while an upload runs and covers no control', async ({
    page,
    context,
    origin,
  }) => {
    await page.clock.install();
    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    const tray = page.getByRole('complementary', { name: 'Activity and uploads' });
    const tabBar = page.getByRole('navigation', { name: 'Workspace navigation' });
    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto('/drive');
      await page
        .getByRole('table', { name: 'All files list' })
        .getByRole('link', { name: 'Files', exact: true })
        .press('Enter');
      await expect(page.getByRole('table', { name: 'Files list' })).toBeVisible();
      await expect(tray).toHaveCount(0);

      // Hold the upload so the running state can be measured.
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let arrived!: () => void;
      const started = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      await page.route(
        (url) => url.pathname === '/api/v1/drive/items/upload',
        async (route) => {
          arrived();
          await held;
          await route.continue();
        },
        { times: 1 },
      );
      const name = `Pill ${viewport.width}.txt`;
      await page
        .getByLabel('Files to upload')
        .setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from('pill') });
      await started;
      const toggle = tray.getByRole('button', { name: 'Activity & Uploads', exact: true });
      await expect(toggle).toContainText('Uploading');
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      const pill = (await toggle.boundingBox())!;
      expect(pill.x).toBeGreaterThanOrEqual(0);
      expect(pill.x + pill.width).toBeLessThanOrEqual(viewport.width);
      if (viewport.width < 768) {
        // A full-width strip docked on the tab bar.
        const bar = (await tabBar.boundingBox())!;
        expect(pill.width).toBe(viewport.width);
        expect(Math.abs(pill.y + pill.height - bar.y)).toBeLessThanOrEqual(1);
      } else {
        expect(pill.y + pill.height).toBeLessThanOrEqual(viewport.height);
      }
      // The page makes room for it: scrolled to the end, no control is under it.
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await expect
        .poll(() =>
          page.evaluate(
            () => window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1,
          ),
        )
        .toBe(true);
      const covered = await page.evaluate(() => {
        const strip = document.querySelector('.upload-tray-toggle')!.getBoundingClientRect();
        return [
          ...document.querySelectorAll<HTMLElement>(
            '#workspace-main :is(a[href], button, input, select, textarea, [role="button"])',
          ),
        ]
          .filter((control) => control.checkVisibility())
          .map((control) => ({ control, box: control.getBoundingClientRect() }))
          .filter(
            ({ box }) =>
              box.width > 0 &&
              box.bottom > strip.top &&
              box.top < strip.bottom &&
              box.right > strip.left &&
              box.left < strip.right,
          )
          .map(
            ({ control }) =>
              control.getAttribute('aria-label') || control.textContent?.trim() || control.tagName,
          );
      });
      expect(covered).toEqual([]);

      // Done: it says so, then goes away by itself once collapsed.
      release();
      await expect(toggle).toContainText('1 upload done');
      await page.clock.fastForward(7_000);
      await expect(tray).toHaveCount(0);
      await page.unroute((url) => url.pathname === '/api/v1/drive/items/upload');
    }
  });

  test('interrupts, pauses, recovers offset via HEAD, and resumes a large tus upload', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    await page.goto('/drive');
    await page
      .getByRole('table', { name: 'All files list' })
      .getByRole('link', { name: 'Files', exact: true })
      .click();
    await page
      .getByRole('table', { name: 'Files list' })
      .getByRole('link', { name: 'Reports', exact: true })
      .click();

    const payload = Buffer.alloc(4096);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;

    const patchOffsets: string[] = [];
    let headCount = 0;
    let abortedOnce = false;
    let heldChunk2 = false;
    let notifyChunk2Arrived!: () => void;
    const chunk2Arrived = new Promise<void>((resolve) => {
      notifyChunk2Arrived = resolve;
    });
    let releaseChunk2!: () => void;
    const chunk2Hold = new Promise<void>((resolve) => {
      releaseChunk2 = resolve;
    });

    await page.route('**/api/v1/uploads/*', async (route) => {
      const request = route.request();
      const method = request.method();
      if (method === 'HEAD') {
        headCount++;
        await route.continue();
        return;
      }
      if (method === 'PATCH') {
        const offset = request.headers()['upload-offset'] ?? '';
        patchOffsets.push(offset);
        if (offset === '1024' && !abortedOnce) {
          abortedOnce = true;
          await route.abort('failed');
          return;
        }
        if (offset === '2048' && !heldChunk2) {
          heldChunk2 = true;
          notifyChunk2Arrived();
          await chunk2Hold;
          await route.continue().catch(() => {});
          return;
        }
      }
      await route.continue();
    });

    const tray = page.getByRole('complementary', { name: 'Activity and uploads' });
    const trayToggle = tray.getByRole('button', { name: 'Activity & Uploads', exact: true });
    const row = tray.getByRole('listitem').filter({ hasText: 'Resumed.bin' });
    const finishedRow = tray.getByRole('listitem').filter({ hasText: 'Finished.txt' });
    await page.getByLabel('Files to upload').setInputFiles({
      name: 'Finished.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('finished'),
    });
    await expect(trayToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(trayToggle).toContainText('1 upload done');

    await page.route(
      (url) =>
        url.pathname === '/api/v1/drive/items/upload' &&
        url.searchParams.get('name') === 'Interrupted.txt',
      (route) => route.abort('failed'),
      { times: 1 },
    );
    const smallFailure = tray.getByRole('listitem').filter({ hasText: 'Interrupted.txt' });
    await page.getByLabel('Files to upload').setInputFiles({
      name: 'Interrupted.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('interrupted'),
    });
    await expect(
      smallFailure.getByRole('button', { name: 'Retry Interrupted.txt', exact: true }),
    ).toBeVisible();

    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Upload', exact: true }).click();
    await (
      await chooser
    ).setFiles({ name: 'Resumed.bin', mimeType: 'application/octet-stream', buffer: payload });

    try {
      await expect(row.getByText('Failed', { exact: true })).toBeVisible();
      await tray.getByRole('button', { name: 'Clear finished', exact: true }).click();
      await expect(finishedRow).toHaveCount(0);
      await expect(
        smallFailure.getByRole('button', { name: 'Retry Interrupted.txt', exact: true }),
      ).toBeVisible();
      await smallFailure
        .getByRole('button', { name: 'Cancel Interrupted.txt', exact: true })
        .click();
      await expect(smallFailure.getByText('Canceled', { exact: true })).toBeVisible();
      await expect(
        tray.getByRole('button', { name: 'Activity & Uploads', exact: true }),
      ).toHaveAttribute('aria-expanded', 'true');
      await row.getByRole('button', { name: 'Retry Resumed.bin', exact: true }).click();

      await chunk2Arrived;
      await row.getByRole('button', { name: 'Pause Resumed.bin', exact: true }).click();
      await expect(row.getByText('Paused', { exact: true })).toBeVisible();
      await expect(
        row.getByRole('progressbar', { name: 'Upload progress for Resumed.bin' }),
      ).toHaveAttribute('value', '2048');
    } finally {
      releaseChunk2();
    }

    await row.getByRole('button', { name: 'Resume Resumed.bin', exact: true }).click();
    await expect(row.getByText('Uploaded', { exact: true })).toBeVisible();

    expect(headCount).toBeGreaterThanOrEqual(2);
    expect(patchOffsets[0]).toBe('0');
    expect(patchOffsets.filter((offset) => offset === '0')).toHaveLength(1);
    expect(patchOffsets).toContain('1024');
    expect(patchOffsets).toContain('2048');
    expect(patchOffsets).toContain('3072');

    const reports = page.getByRole('table', { name: 'Reports list' });
    await expect(reports.getByRole('cell', { name: 'Resumed.bin', exact: true })).toBeVisible();
    const persisted = await readFile(
      join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'Reports', 'Resumed.bin'),
    );
    expect(persisted.equals(payload)).toBe(true);
  });

  test('Activity panel closes by itself on success and stays open on failure or cancel, including background storage jobs', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });

    type MockStorageJob = {
      id: string;
      name: string;
      operation: 'move' | 'copy';
      status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
      attempts: number;
      error?: string;
    };
    let storageJobs: MockStorageJob[] = [];

    await page.route(origin + '/api/v1/me/capabilities', async (route) => {
      const upstream = await route.fetch();
      const json = (await upstream.json()) as { drive: Record<string, unknown> };
      json.drive.backend = 's3';
      await route.fulfill({ response: upstream, json });
    });
    await page.route(origin + '/api/v1/drive/jobs', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: { jobs: storageJobs },
      });
    });

    await page.goto('/drive');
    await page
      .getByRole('table', { name: 'All files list' })
      .getByRole('link', { name: 'Files', exact: true })
      .click();
    await expect(page.getByRole('table', { name: 'Files list' })).toBeVisible();

    const tray = page.getByRole('complementary', { name: 'Activity and uploads' });
    const toggle = tray.getByRole('button', { name: 'Activity & Uploads', exact: true });

    // 1. A successful file upload closes the panel automatically.
    await page.getByLabel('Files to upload').setInputFiles({
      name: 'AutoClose.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('done'),
    });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toContainText('1 upload done');

    // 2. Cancelling an upload does not count as success: the panel stays open.
    let arrived!: () => void;
    const uploadStarted = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let release!: () => void;
    const uploadHeld = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      (url) =>
        url.pathname === '/api/v1/drive/items/upload' &&
        url.searchParams.get('name') === 'Cancelled.txt',
      async (route) => {
        arrived();
        await uploadHeld;
        await route.continue().catch(() => {});
      },
      { times: 1 },
    );
    await page.getByLabel('Files to upload').setInputFiles({
      name: 'Cancelled.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('cancel me'),
    });
    await uploadStarted;
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await tray.getByRole('button', { name: 'Cancel Cancelled.txt', exact: true }).click();
    release();
    await expect(tray.getByText('Canceled', { exact: true })).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await tray.getByRole('button', { name: 'Clear finished', exact: true }).click();
    await expect(tray).toHaveCount(0);

    // 3. Background storage job: running -> succeeded closes the open panel by itself.
    storageJobs = [
      { id: 'job_ok', name: 'Archive', operation: 'move', status: 'running', attempts: 1 },
    ];
    await page.goto('/drive');
    await expect(toggle).toContainText('Storage job active');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(tray.getByText('In progress', { exact: true })).toBeVisible();

    storageJobs = [
      { id: 'job_ok', name: 'Archive', operation: 'move', status: 'succeeded', attempts: 1 },
    ];
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(toggle).toHaveAttribute('aria-expanded', 'false', { timeout: 12_000 });
    await expect(toggle).toContainText('Done');

    // 4. Background storage job: running -> failed keeps the panel open with Retry.
    storageJobs = [
      { id: 'job_fail', name: 'Photos', operation: 'copy', status: 'running', attempts: 1 },
      { id: 'job_ok', name: 'Archive', operation: 'move', status: 'succeeded', attempts: 1 },
    ];
    await page.goto('/drive');
    await expect(toggle).toContainText('Storage job active');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');

    storageJobs = [
      {
        id: 'job_fail',
        name: 'Photos',
        operation: 'copy',
        status: 'failed',
        attempts: 3,
        error: 'S3 timeout',
      },
      { id: 'job_ok', name: 'Archive', operation: 'move', status: 'succeeded', attempts: 1 },
    ];
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(tray.getByText('S3 timeout', { exact: true })).toBeVisible({ timeout: 12_000 });
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(tray.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();

    // 5. Background storage job: running -> cancelled keeps the panel open.
    storageJobs = [
      { id: 'job_cancel', name: 'Drafts', operation: 'move', status: 'running', attempts: 1 },
    ];
    await page.goto('/drive');
    await expect(toggle).toContainText('Storage job active');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');

    storageJobs = [
      { id: 'job_cancel', name: 'Drafts', operation: 'move', status: 'cancelled', attempts: 1 },
    ];
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(tray.getByText('Canceled', { exact: true })).toBeVisible({ timeout: 12_000 });
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  });
});
