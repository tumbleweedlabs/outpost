import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { admin, blockExternalRequests, expect, post, regularUser, test } from './instance';

test('System screen renders live overview, degraded backends, missing tools, live logs, and narrow layout', async ({ page, context, browser, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const createdUser = await post<{ id: string; username: string; display_name: string }>(
    context,
    origin,
    '/admin/users',
    { ...regularUser, display_name: 'Samira Patel' },
  );

  // Upload a real file for Admin so per-User storage totals are non-zero while
  // verifying private file names never appear on the System screen.
  const filesFolder = await post<{ id: string }>(context, origin, '/drive/items/folders', { name: 'Files' });
  const uploadPayload = Buffer.alloc(2048, 'a');
  const uploadResp = await context.request.post(
    origin + `/api/v1/drive/items/upload?parent_id=${encodeURIComponent(filesFolder.id)}&name=${encodeURIComponent('private-budget-e2e.txt')}`,
    {
      headers: {
        Origin: origin,
        'Content-Type': 'application/octet-stream',
      },
      data: uploadPayload,
    },
  );
  await expect(uploadResp).toBeOK();

  const metaResp = await context.request.get(origin + '/api/v1/meta');
  await expect(metaResp).toBeOK();
  const meta = await metaResp.json() as { server_version: string };
  const expectedVersion = meta.server_version.startsWith('v') ? meta.server_version : `v${meta.server_version}`;

  await page.goto('/admin');
  const nav = page.getByRole('navigation', { name: 'Admin sections' });
  await nav.getByRole('link', { name: 'Overview', exact: true }).click();
  await expect(page).toHaveURL(origin + '/admin/system');

  const system = page.getByTestId('admin-system');
  await expect(system.getByRole('heading', { name: 'System overview' })).toBeVisible();
  await expect(system.getByTestId('system-health-badge')).toHaveText('Healthy');
  await expect(system.getByTestId('system-version-badge')).toHaveText(expectedVersion);

  const runtimeCard = system.getByTestId('system-runtime-card');
  await expect(runtimeCard.getByRole('heading', { name: 'Instance runtime' })).toBeVisible();
  await expect(runtimeCard).toContainText(expectedVersion);
  await expect(runtimeCard).toContainText(/\d+[smhd]/);

  const diskCard = system.getByTestId('system-disk-card');
  await expect(diskCard.getByRole('heading', { name: 'Database & local disk' })).toBeVisible();
  await expect(diskCard).toContainText('SQLite database');
  await expect(diskCard).toContainText('Backups folder');
  await expect(diskCard).toContainText(/\d+(\.\d+)?\s+[KMGT]?B\s+of\s+\d+(\.\d+)?\s+[KMGT]?B/);

  const mediaCard = system.getByTestId('system-media-card');
  await expect(mediaCard.getByRole('heading', { name: 'Media tools' })).toBeVisible();
  await expect(mediaCard.getByTestId('media-tool-ffmpeg')).toBeVisible();
  await expect(mediaCard.getByTestId('media-tool-libvips')).toBeVisible();
  await expect(mediaCard.getByTestId('media-tool-poppler')).toBeVisible();

  const backendsCard = system.getByTestId('system-backends-card');
  await expect(backendsCard.getByRole('heading', { name: 'Storage Backends' })).toBeVisible();
  const defaultBackend = backendsCard.getByTestId('storage-backend-default');
  await expect(defaultBackend).toContainText('Local default');
  await expect(defaultBackend).toContainText('Reachable');

  const charts = page.getByTestId('admin-system-charts');
  await expect(charts.getByRole('img')).toHaveCount(4);
  await expect(charts).not.toContainText('Placeholder data');
  await expect(charts.getByTestId('system-charts-badge')).toContainText(/Start-up reading|\d+ readings/);
  await expect(charts.getByTestId('system-charts-notice')).toContainText('in memory only');
  await expect(charts.getByTestId('system-chart-value-cpu-memory')).toContainText(/CPU · .+ RSS/);
  await expect(charts.getByTestId('system-chart-value-requests-errors')).toContainText('req/min');
  await expect(charts.getByTestId('system-chart-value-bandwidth')).toContainText('/min in');
  await expect(charts.getByTestId('system-chart-value-sync-throughput')).toContainText('items/min');
  await expect(charts.locator('svg[role="img"] circle')).toHaveCount(4);

  // Verify the empty-after-restart state renders cleanly when the buffer is empty.
  await page.route(origin + '/api/v1/admin/system/readings', async (route) => {
    const upstream = await route.fetch();
    const json = await upstream.json() as Record<string, unknown>;
    await route.fulfill({
      response: upstream,
      json: { ...json, readings: [], latest_seq: 0 },
    });
  });
  await system.getByRole('button', { name: 'Refresh' }).click();
  await expect(charts.getByTestId('system-charts-badge')).toHaveText('Empty after restart');
  await expect(charts.getByTestId('system-charts-notice')).toContainText('empty after a restart');
  await expect(charts.getByTestId('system-chart-value-cpu-memory')).toHaveText('—');
  await page.unroute(origin + '/api/v1/admin/system/readings');
  await system.getByRole('button', { name: 'Refresh' }).click();
  await expect(charts.getByTestId('system-chart-value-cpu-memory')).toContainText(/CPU · .+ RSS/);

  const storageTable = system.getByRole('table', { name: 'Per-User storage totals by category' });
  await expect(storageTable).toBeVisible();
  await expect(storageTable.getByRole('rowheader', { name: 'Samira Patel' })).toBeVisible();
  await expect(storageTable).not.toContainText('Alex Rivera');
  await expect(system).not.toContainText('private-budget-e2e.txt');
  const adminRow = storageTable.locator('tbody tr').first();
  await expect(adminRow).toContainText('2 KB');

  // Real unreachable Storage Backend: attach a temporary local directory override for
  // Samira, then remove it on disk and refresh the overview.
  await post(context, origin, '/auth/step-up', { password: admin.password });
  const overrideDir = await mkdtemp(join(tmpdir(), 'outpost-system-override-'));
  try {
    const attachResp = await context.request.put(origin + `/api/v1/admin/users/${createdUser.id}/storage`, {
      headers: { Origin: origin },
      data: { backend: 'local', local_root: overrideDir },
    });
    await expect(attachResp).toBeOK();

    await system.getByRole('button', { name: 'Refresh' }).click();
    const overrideRow = backendsCard.getByTestId(`storage-backend-local:${createdUser.username}`);
    await expect(overrideRow).toBeVisible();
    await expect(overrideRow).toContainText('Reachable');

    await rm(overrideDir, { recursive: true, force: true });
    await system.getByRole('button', { name: 'Refresh' }).click();
    await expect(system.getByTestId('system-health-badge')).toHaveText('Degraded');
    await expect(overrideRow).toContainText('Unreachable');

    // Reset override back to Instance default and confirm health recovers.
    const resetResp = await context.request.put(origin + `/api/v1/admin/users/${createdUser.id}/storage`, {
      headers: { Origin: origin },
      data: { backend: 'default' },
    });
    await expect(resetResp).toBeOK();
    await system.getByRole('button', { name: 'Refresh' }).click();
    await expect(system.getByTestId('system-health-badge')).toHaveText('Healthy');
  } finally {
    await rm(overrideDir, { recursive: true, force: true });
  }

  // Verify the Missing media tool state renders cleanly even on hosts where all tools are installed.
  await page.route(origin + '/api/v1/admin/system/overview', async (route) => {
    const upstream = await route.fetch();
    const json = await upstream.json() as {
      media_tools: { name: string; found: boolean; active: boolean; detail: string }[];
    };
    json.media_tools = json.media_tools.map((tool) =>
      tool.name === 'poppler'
        ? { ...tool, found: false, active: false, detail: 'Not found on PATH — PDF cover thumbnails and PDF text search unavailable' }
        : tool,
    );
    await route.fulfill({ response: upstream, json });
  });
  await system.getByRole('button', { name: 'Refresh' }).click();
  await expect(mediaCard.getByTestId('media-tool-poppler')).toContainText('Missing');
  await page.unroute(origin + '/api/v1/admin/system/overview');

  const logs = page.getByTestId('admin-system-logs');
  const viewport = logs.getByTestId('system-log-viewport');
  const streamBadge = logs.getByTestId('system-log-stream-badge');
  await expect(streamBadge).toHaveText('Streaming');

  // Trigger a fresh server log line while System is open and verify it arrives live without reloading.
  // The tail never shows a raw request path, so each probe is found by its request ID.
  const probeResp = await context.request.get(origin + '/api/v1/live-log-tail-probe-01');
  expect(probeResp.status()).toBe(404);
  const liveProbeID = probeResp.headers()['x-request-id'] ?? '';
  expect(liveProbeID).toMatch(/^req_/);
  await expect(viewport).toContainText(liveProbeID);
  await expect(viewport).not.toContainText('live-log-tail-probe-01');

  // Filter by subsystem and level.
  await logs.getByLabel('Subsystem').selectOption('http');
  await expect(viewport).toContainText(liveProbeID);

  await logs.getByLabel('Level').selectOption('error');
  await expect(viewport).not.toContainText(liveProbeID);

  await logs.getByLabel('Level').selectOption('all');
  await logs.getByLabel('Subsystem').selectOption('all');
  await expect(viewport).toContainText(liveProbeID);

  // Keyboard: pause holds live log lines until resumed.
  const pauseButton = logs.getByRole('button', { name: 'Pause' });
  await pauseButton.focus();
  await page.keyboard.press('Enter');
  await expect(logs.getByRole('button', { name: 'Resume' })).toHaveAttribute('aria-pressed', 'true');
  await expect(logs.getByRole('status')).toHaveText('Log tail paused.');

  const pausedResp = await context.request.get(origin + '/api/v1/live-log-tail-paused-02');
  expect(pausedResp.status()).toBe(404);
  const pausedProbeID = pausedResp.headers()['x-request-id'] ?? '';
  expect(pausedProbeID).toMatch(/^req_/);
  await expect(streamBadge).toContainText(/Paused · \d+ new/);
  await expect(viewport).not.toContainText(pausedProbeID);

  // Keyboard: resume flushes queued live lines into the viewport.
  const resumeButton = logs.getByRole('button', { name: 'Resume' });
  await resumeButton.focus();
  await page.keyboard.press('Enter');
  await expect(streamBadge).toHaveText('Streaming');
  await expect(viewport).toContainText(pausedProbeID);

  // Keyboard: copy lines announces result.
  await logs.getByRole('button', { name: 'Copy lines' }).focus();
  await page.keyboard.press('Enter');
  await expect(logs.getByRole('status')).toContainText(/Copied \d+ log line|Could not copy/);

  // Narrow viewport (< 768px) stays free of horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(system.getByRole('heading', { name: 'Live log tail' })).toBeVisible();
  await expect(viewport).toContainText(pausedProbeID);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);

  // Non-Admin Users are redirected away from Admin routes and cannot open Admin APIs or stream.
  const userContext = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
  try {
    await blockExternalRequests(userContext, origin);
    await post(userContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });
    const streamDenied = await userContext.request.get(origin + '/api/v1/admin/events');
    expect(streamDenied.status()).toBe(403);
    const logsDenied = await userContext.request.get(origin + '/api/v1/admin/system/logs');
    expect(logsDenied.status()).toBe(403);
    const overviewDenied = await userContext.request.get(origin + '/api/v1/admin/system/overview');
    expect(overviewDenied.status()).toBe(403);
    const readingsDenied = await userContext.request.get(origin + '/api/v1/admin/system/readings');
    expect(readingsDenied.status()).toBe(403);

    const userPage = await userContext.newPage();
    await userPage.goto('/admin/system');
    await expect(userPage).toHaveURL(origin + '/mail');
  } finally {
    await userContext.close();
  }
});

test('System screen shows failed scheduled backup warning, links to Backups, and clears live when a backup succeeds', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);

  type ScheduledBackupStatus = {
    status: 'succeeded' | 'failed';
    started_at: string;
    finished_at: string;
    error?: string;
  };
  let simulatedLastBackup: ScheduledBackupStatus | undefined;

  await page.route(origin + '/api/v1/admin/system/overview', async (route) => {
    const upstream = await route.fetch();
    const json = await upstream.json() as Record<string, unknown>;
    if (simulatedLastBackup) {
      json.last_scheduled_backup = simulatedLastBackup;
    } else {
      delete json.last_scheduled_backup;
    }
    await route.fulfill({ response: upstream, json });
  });

  try {
    await page.goto('/admin/system');
    const system = page.getByTestId('admin-system');
    await expect(system.getByTestId('system-health-badge')).toHaveText('Healthy');
    await expect(system.getByTestId('system-log-stream-badge')).toHaveText('Streaming');
    await expect(system.getByRole('button', { name: 'Refresh' })).toBeEnabled();

    // Nothing shows when no scheduled backup has run yet.
    const alert = system.getByTestId('system-backup-failure-alert');
    await expect(alert).toHaveCount(0);

    // Trigger a real backup job so the server emits backup.updated over the Admin SSE stream;
    // the System screen refreshes without a reload and displays the failed scheduled backup warning.
    const failedAt = '2026-12-02T03:00:04Z';
    simulatedLastBackup = {
      status: 'failed',
      started_at: '2026-12-02T03:00:00Z',
      finished_at: failedAt,
      error: 'create scheduled backup: disk full',
    };
    const triggerFailResp = await context.request.post(origin + '/api/v1/admin/backups', {
      headers: { Origin: origin, 'Idempotency-Key': randomUUID() },
    });
    expect(triggerFailResp.status()).toBe(202);

    await expect(alert).toBeVisible();
    await expect(alert).toHaveAttribute('role', 'alert');
    await expect(alert).toContainText('Last scheduled backup failed');
    await expect(alert).toContainText('create scheduled backup: disk full');
    await expect(alert.locator(`time[datetime="${failedAt}"]`)).toBeVisible();

    // Narrow viewport keeps the warning free of horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(alert).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width: 1280, height: 720 });

    // Clicking the warning's link navigates to the Backups screen.
    const backupsLink = alert.getByRole('link', { name: 'View Backups' });
    await expect(backupsLink).toHaveAttribute('href', '/admin/backups');
    await backupsLink.click();
    await expect(page).toHaveURL(origin + '/admin/backups');
    await expect(page.getByTestId('admin-backups')).toBeVisible();

    // Return to System, wait for the live Admin stream and initial overview fetch to settle,
    // then trigger another real backup after switching to succeeded; the warning clears without a reload.
    await page.getByRole('navigation', { name: 'Admin sections' }).getByRole('link', { name: 'Overview', exact: true }).click();
    await expect(page).toHaveURL(origin + '/admin/system');
    await expect(alert).toBeVisible();
    await expect(system.getByTestId('system-log-stream-badge')).toHaveText('Streaming');
    await expect(system.getByRole('button', { name: 'Refresh' })).toBeEnabled();

    simulatedLastBackup = {
      status: 'succeeded',
      started_at: '2026-12-03T03:00:00Z',
      finished_at: '2026-12-03T03:00:02Z',
    };
    const triggerOkResp = await context.request.post(origin + '/api/v1/admin/backups', {
      headers: { Origin: origin, 'Idempotency-Key': randomUUID() },
    });
    expect(triggerOkResp.status()).toBe(202);

    await expect(alert).toHaveCount(0);
  } finally {
    await page.unroute(origin + '/api/v1/admin/system/overview');
  }
});
