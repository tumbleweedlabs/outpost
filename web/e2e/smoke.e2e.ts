import { createHmac } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Frame, Page } from '@playwright/test';
import { blockExternalRequests, expect, post, test } from './instance';
import { FakeS3Fixture } from './s3-fixture';
import type { components } from '../src/api/schema';

const admin = { email: 'admin@example.test', password: 'outpost smoke admin password' };
const regularUser = { email: 'user@example.test', password: 'outpost smoke user password' };

function previewPDF(): Buffer {
  const page = (contents: number) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 160 120] /Resources << /Font << /F1 8 0 R >> >> /Contents ${contents} 0 R >>`;
  const stream = (commands: string) => `<< /Length ${commands.length} >>\nstream\n${commands}\nendstream`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>',
    page(5), page(7),
    stream('0 0 1 rg 0 0 160 120 re f 1 1 1 rg BT /F1 14 Tf 40 40 Td (a) Tj ET'),
    stream('% Padding keeps the cross-reference table outside the first byte range.\n'.repeat(7500)),
    stream('1 0 0 rg 0 0 160 120 re f'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Symbol >>',
  ];
  let pdf = '%PDF-1.7\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset.toString().padStart(10, '0') + ' 00000 n \n';
  });
  const size = objects.length + 1;
  return Buffer.from(pdf + `xref\n0 ${size}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`);
}

// Outpost accepts the adjacent time steps. Use the next step for login so the
// enrollment code isn't reused and the smoke never has to wait for a rollover.
const timeStep = () => Math.floor(Date.now() / 30_000);

function totp(secret: string, step: number) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = Array.from(secret, (char) => {
    const digit = alphabet.indexOf(char);
    if (digit < 0) throw new Error('Expected an unpadded base32 enrollment secret');
    return digit.toString(2).padStart(5, '0');
  }).join('');
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', key).update(counter).digest();
  const offset = digest.readUInt8(digest.length - 1) & 15;
  return ((digest.readUInt32BE(offset) & 0x7fff_ffff) % 1_000_000).toString().padStart(6, '0');
}

async function profile(page: Page) {
  const response = await page.request.get('/api/v1/me');
  await expect(response).toBeOK();
  return response.json() as Promise<components['schemas']['UserProfileResponse']>;
}

test('first-run setup and TOTP sign-in through the embedded SPA', async ({ page, context, origin }) => {
  await page.goto('/setup');
  await expect(page.getByTestId('standalone-shell')).toBeVisible();
  await expect(page.getByTestId('workspace-shell')).toHaveCount(0);
  await page.getByLabel('Email', { exact: true }).fill(admin.email);
  await page.getByLabel('Password', { exact: true }).fill(admin.password);
  await page.getByRole('button', { name: 'Create admin', exact: true }).click();
  await expect(page.getByTestId('workspace-shell')).toBeVisible();
  expect(await profile(page)).toMatchObject({ email: admin.email, is_admin: true });

  const enrollment = await post<{ secret: string }>(context, origin, '/me/security/totp/enroll');
  const enrollmentStep = timeStep();
  await post(context, origin, '/me/security/totp/confirm', {
    code: totp(enrollment.secret, enrollmentStep),
  });

  await context.clearCookies();
  await page.goto('/notes');
  await expect(page).toHaveURL((url) => url.pathname === '/login' && url.searchParams.get('next') === '/notes');
  await expect(page.getByTestId('standalone-shell')).toBeVisible();
  await page.getByLabel('Email or username', { exact: true }).fill(admin.email);
  await page.getByLabel('Password', { exact: true }).fill(admin.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const codeField = page.getByLabel('Authenticator code', { exact: true });
  await expect(codeField).toBeVisible();
  expect((await page.request.get('/api/v1/me')).status()).toBe(401);
  const loginStep = Math.max(timeStep(), enrollmentStep + 1);
  await codeField.fill(totp(enrollment.secret, loginStep));
  await page.getByRole('button', { name: 'Verify code', exact: true }).click();
  await expect(page).toHaveURL(origin + '/notes');
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible();
  expect(await profile(page)).toMatchObject({ email: admin.email, totp_enabled: true });
});

test('isolated Workspaces and shell behavior on deep-link reload', async ({ page, context, browser, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/admin/users', regularUser);

  // Give the second User a separate cookie jar and localStorage.
  const userContext = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
  try {
    const externalRequests = await blockExternalRequests(userContext, origin);
    await post(userContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });

    await page.goto('/settings');
    await expect(page.getByTestId('admin-nav')).toBeVisible();
    const appearance = { theme: 'cobalt', mode: 'dark', surface: 'flat' };
    for (const [key, value] of Object.entries(appearance)) {
      await page.getByTestId('appearance-' + key).selectOption(value);
      await expect(page.locator('html')).toHaveAttribute('data-' + key, value);
    }

    const adminProfile = await profile(page);
    const userPage = await userContext.newPage();
    await userPage.goto('/settings');
    await expect(userPage.getByTestId('appearance-theme')).toHaveValue('graphite');
    await expect(userPage.getByTestId('admin-nav')).toHaveCount(0);
    const otherUser = await profile(userPage);
    expect(adminProfile).toMatchObject({ email: admin.email, is_admin: true });
    expect(otherUser).toMatchObject({ email: regularUser.email, is_admin: false });
    expect(otherUser.workspace_id).not.toBe(adminProfile.workspace_id);

    const path = '/api/v1/me/app-passwords';
    const label = 'Private User App Password';
    const credential = await post<{ id: string }>(userContext, origin, '/me/app-passwords', { label });

    const adminList = await page.request.get(path);
    await expect(adminList).toBeOK();
    expect((await adminList.json()).items).toEqual([]);
    const crossWorkspace = await page.request.delete(path + '/' + credential.id, {
      headers: { Origin: origin },
    });
    expect(crossWorkspace.status()).toBe(404);
    const userAppPasswords = await userContext.request.get(path);
    await expect(userAppPasswords).toBeOK();
    expect((await userAppPasswords.json()).items).toEqual([expect.objectContaining({ id: credential.id, label })]);

    const preferences = await userContext.request.get('/api/v1/me/preferences');
    await expect(preferences).toBeOK();
    expect(await preferences.json()).toMatchObject({ theme: 'graphite', mode: 'system', surface: 'inset' });

    await page.goto('/notes');
    await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+k');
    await expect(page.getByTestId('command-palette')).toBeVisible();
    await expect(page.getByTestId('command-input')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('command-palette')).toHaveCount(0);

    await page.addInitScript(() => {
      document.addEventListener('DOMContentLoaded', () => {
        const { theme, mode, surface } = document.documentElement.dataset;
        Reflect.set(window, 'appearanceAtDOMContentLoaded', { theme, mode, surface });
      }, { once: true });
    });
    const documentResponse = await page.reload({ waitUntil: 'domcontentloaded' });
    expect(documentResponse?.status()).toBe(200);
    expect(documentResponse?.headers()['content-type']).toContain('text/html');
    expect(await page.evaluate(() => Reflect.get(window, 'appearanceAtDOMContentLoaded'))).toEqual(appearance);
    await expect(page).toHaveURL(origin + '/notes');
    await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible();
    const adminPreferences = await page.request.get('/api/v1/me/preferences');
    await expect(adminPreferences).toBeOK();
    expect(await adminPreferences.json()).toMatchObject(appearance);
    expect(externalRequests, 'Second User browser requests must stay on the Outpost origin').toEqual([]);
  } finally {
    await userContext.close();
  }
});

async function driveMenuItem(page: Page, menu: string, name: string) {
  await page.getByRole('button', { name: menu, exact: true }).click();
  return page.getByRole('menuitem', { name, exact: true });
}

test.describe('Drive downloads', () => {
  test.use({ driveSeed: admin, driveArchiveMaxEntries: 3 });

  test('downloads a file, folder and selection through the browser', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/drive');
    const root = page.getByRole('table', { name: 'Drive list' });
    await expect(root.getByRole('link', { name: 'Files', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'More', exact: true })).toHaveCount(0);
    for (const checkbox of await root.getByRole('checkbox').all()) {
      await checkbox.check();
    }
    const selection = page.getByRole('group', { name: 'Selection actions' });
    await selection.getByRole('button', { name: 'Download ZIP' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'The entire Workspace cannot be downloaded as one ZIP. Choose a folder or a smaller selection.' })).toBeVisible();

    await root.getByRole('link', { name: 'Files', exact: true }).dblclick();
    const files = page.getByRole('table', { name: 'Files list' });
    const reports = page.getByRole('table', { name: 'Reports list' });
    const download = async (link: ReturnType<Page['getByRole']>, filename: string) => {
      const started = page.waitForEvent('download');
      await link.focus();
      await page.keyboard.press('Enter');
      const result = await started;
      expect(result.suggestedFilename()).toBe(filename);
      expect(new URL(result.url()).origin).toBe(origin);
      return readFile(await result.path());
    };

    await files.getByRole('checkbox', { name: 'Select Reports', exact: true }).check();
    const selectedFolder = await download(selection.getByRole('button', { name: 'Download folder', exact: true }), 'Reports.zip');
    expect(selectedFolder.includes('Reports/Budget [draft].txt')).toBe(false);
    expect(selectedFolder.includes('Budget [draft].txt')).toBe(true);
    await files.getByRole('link', { name: 'Reports', exact: true }).dblclick();

    await reports.getByRole('checkbox', { name: 'Select Budget [draft].txt', exact: true }).check();
    const file = await download(selection.getByRole('button', { name: 'Download', exact: true }), 'Budget [draft].txt');
    expect(file.toString()).toBe('Existing test file');
    const folder = await download(await driveMenuItem(page, 'More', 'Download this folder'), 'Reports.zip');
    expect(folder.includes('Reports/Budget [draft].txt')).toBe(false);
    expect(folder.includes('Budget [draft].txt')).toBe(true);
    expect(folder.includes('Summary.txt')).toBe(true);
    await reports.getByRole('checkbox', { name: 'Select Summary.txt', exact: true }).check();
    const archive = await download(selection.getByRole('button', { name: 'Download ZIP' }), 'Drive selection.zip');
    expect(archive.includes('Budget [draft].txt')).toBe(true);
    expect(archive.includes('Summary.txt')).toBe(true);
    await post(context, origin, '/drive/items/folders', {
      parent_id: new URL(page.url()).searchParams.get('folder'), name: 'One folder too many',
    });
    await (await driveMenuItem(page, 'More', 'Download this folder')).click();
    await expect(page.getByText('The ZIP exceeds the file, folder, or byte limit. Download a smaller selection.')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Reports', exact: true })).toBeVisible();
  });
});

test.describe('Drive', () => {
  test.use({ driveSeed: admin });

  test('uploads by picker and drop and keeps activity across pillars', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    let releaseCapabilities!: () => void;
    const capabilities = new Promise<void>((resolve) => { releaseCapabilities = resolve; });
    await page.route('**/api/v1/me/capabilities', async (route) => {
      await capabilities;
      await route.continue();
    }, { times: 1 });
    await page.goto('/drive');
    const dataTransfer = await page.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['hello from a drop'], 'Launch.txt', { type: 'text/plain' }));
      return transfer;
    });
    try {
      await page.getByRole('region', { name: 'Drive', exact: true }).dispatchEvent('drop', { dataTransfer });
      await expect(page.getByText('Upload availability is still loading. Try again in a moment.')).toBeVisible();
    } finally {
      releaseCapabilities();
    }
    const reports = async () => {
      await page.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Files', exact: true }).dblclick();
      await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).dblclick();
    };
    await reports();
    const tray = page.getByRole('complementary', { name: 'Activity and uploads' });
    const row = tray.getByRole('listitem').filter({ hasText: 'Launch.txt' });

    // Hold the first request before it reaches the compiled server so the
    // pending upload is observable even on a fast loopback connection.
    let releaseUpload!: () => void;
    const pending = new Promise<void>((resolve) => { releaseUpload = resolve; });
    await page.route((url) => url.pathname === '/api/v1/drive/items/upload', async (route) => {
      await pending;
      await route.continue();
    }, { times: 1 });
    const chooser = page.waitForEvent('filechooser');
    await (await driveMenuItem(page, 'Upload', 'Upload files')).click();
    await (await chooser).setFiles({ name: 'Launch.txt', mimeType: 'text/plain', buffer: Buffer.from('hello from the picker') });
    try {
      await expect(row.getByRole('progressbar', { name: 'Upload progress for Launch.txt' })).toBeVisible();
      await page.getByTestId('nav-notes').click();
      await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible();
      await expect(row.getByRole('progressbar')).toBeVisible();
    } finally {
      releaseUpload();
    }
    await expect(row.getByText('Uploaded', { exact: true })).toBeVisible();

    await page.getByRole('link', { name: 'Drive', exact: true }).click();
    await reports();
    const table = page.getByRole('table', { name: 'Reports list' });
    await expect(table.getByRole('cell', { name: 'Launch.txt', exact: true })).toBeVisible();
    await page.getByRole('region', { name: 'Reports', exact: true }).dispatchEvent('drop', { dataTransfer });
    await tray.getByRole('button', { name: 'Keep both', exact: true }).click();
    await expect(tray.getByRole('listitem').filter({ hasText: 'Launch (1).txt' }).getByText('Uploaded', { exact: true })).toBeVisible();
    await expect(table.getByRole('cell', { name: 'Launch (1).txt', exact: true })).toBeVisible();
  });

  test('drops a folder tree on a folder row and retries a blocked branch', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const source = join(dataDir, 'source', 'Project');
    const files = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files');
    const destination = join(files, 'Reports', 'Project');
    await mkdir(join(source, 'Blocked', 'Deep'), { recursive: true });
    await mkdir(join(source, 'Empty'));
    await writeFile(join(source, 'Blocked', 'Deep', 'Report.txt'), 'after retry');
    await writeFile(join(source, 'Overview.txt'), 'dropped with the folder');
    await mkdir(destination);
    await writeFile(join(destination, 'Blocked'), 'existing file');
    await page.goto('/drive');
    await page.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Files', exact: true }).dblclick();
    const reports = page.getByRole('table', { name: 'Files list' }).getByRole('row').filter({
      has: page.getByRole('link', { name: 'Reports', exact: true }),
    });
    await reports.scrollIntoViewIfNeeded();
    const bounds = (await reports.boundingBox())!;
    // CDP gives Chromium a real local directory, including its empty child.
    const drag = await context.newCDPSession(page);
    try {
      const x = bounds.x + bounds.width / 2;
      const y = bounds.y + bounds.height / 2;
      const data = { items: [], files: [source], dragOperationsMask: 1 };
      await drag.send('Input.dispatchDragEvent', { type: 'dragEnter', x, y, data });
      await drag.send('Input.dispatchDragEvent', { type: 'dragOver', x, y, data });
      await drag.send('Input.dispatchDragEvent', { type: 'drop', x, y, data });
    } finally {
      await drag.detach();
    }

    const tray = page.getByRole('complementary', { name: 'Activity and uploads' });
    const row = (path: string) => tray.getByRole('listitem').filter({ has: page.getByText(path, { exact: true }) });
    const blocked = row('Project/Blocked/Deep/Report.txt');
    await expect(blocked.getByText('Failed', { exact: true })).toBeVisible();
    await expect(blocked.getByText('Could not prepare Project/Blocked.', { exact: false })).toBeVisible();
    await expect(blocked.getByRole('button', { name: 'Retry Project/Blocked/Deep/Report.txt', exact: true })).toBeVisible();
    await expect(row('Project/Empty').getByText('Folder ready', { exact: true })).toBeVisible();
    await expect(row('Project/Overview.txt').getByText('Uploaded', { exact: true })).toBeVisible();
    expect(await readFile(join(destination, 'Blocked'), 'utf8')).toBe('existing file');
    expect(await readFile(join(destination, 'Overview.txt'), 'utf8')).toBe('dropped with the folder');
    expect(await readdir(join(destination, 'Empty'))).toEqual([]);
    expect(await readdir(files)).not.toContain('Project');

    const reportsHref = await reports.getByRole('link', { name: 'Reports', exact: true }).getAttribute('href');
    const parent = new URL(reportsHref!, origin).searchParams.get('folder')!;
    const listing = await page.request.get('/api/v1/drive/items', { params: { parent_id: parent } });
    await expect(listing).toBeOK();
    const { items } = await listing.json() as components['schemas']['Listing'];
    const project = items?.find((item) => item.name === 'Project');
    expect(project).toBeDefined();
    const trash = await page.request.post('/api/v1/drive/trash', {
      headers: { Origin: origin }, data: { item_ids: [project!.id] },
    });
    await expect(trash).toBeOK();
    const retry = blocked.getByRole('button', { name: 'Retry Project/Blocked/Deep/Report.txt', exact: true });
    await retry.click();
    await expect(blocked.getByText('Could not prepare Project/Blocked. Drive item not found', { exact: true })).toBeVisible();
    await retry.click();
    await expect(blocked.getByText('Uploaded', { exact: true })).toBeVisible();
    expect(await readFile(join(destination, 'Blocked', 'Deep', 'Report.txt'), 'utf8')).toBe('after retry');

    const transfer = await page.evaluateHandle(() => {
      const getEntry = DataTransferItem.prototype.webkitGetAsEntry;
      DataTransferItem.prototype.webkitGetAsEntry = function () {
        if (this.getAsFile()?.name !== 'Unreadable.txt') return getEntry.call(this);
        return {
          name: 'Unreadable.txt', isDirectory: false,
          file: (_success, failure) => failure?.(new DOMException('Cannot read fixture', 'NotReadableError')),
        } as FileSystemFileEntry;
      };
      const transfer = new DataTransfer();
      transfer.items.add(new File([], 'Unreadable.txt'));
      transfer.items.add(new File(['readable sibling'], 'Readable.txt'));
      return transfer;
    });
    await reports.dispatchEvent('drop', { dataTransfer: transfer });
    await expect(row('Unreadable.txt').getByText('Failed', { exact: true })).toBeVisible();
    await expect(row('Readable.txt').getByText('Uploaded', { exact: true })).toBeVisible();
  });

  test('Drive navigation returns to the Workspace root from folders and views', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/drive');
    const navigation = page.getByRole('navigation', { name: 'Workspace navigation' });
    const drive = navigation.getByRole('link', { name: 'Drive', exact: true });
    const sidebar = page.getByRole('navigation', { name: 'Drive views' });
    await expect(sidebar.getByRole('link', { name: /^(Files|Photos|Music|Videos)$/ })).toHaveCount(0);
    const root = page.getByRole('table', { name: 'Drive list' });
    const files = root.getByRole('link', { name: 'Files', exact: true });
    await files.click();
    await expect(files).toBeFocused();
    await expect(root).toBeVisible();
    await files.press('Enter');
    const reports = page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true });
    await reports.dblclick();
    const breadcrumbs = page.getByRole('navigation', { name: 'Drive breadcrumbs' });
    await expect(breadcrumbs.getByRole('link', { name: 'Reports' })).toHaveAttribute('aria-current', 'page');
    await breadcrumbs.getByRole('link', { name: 'Files', exact: true }).click();
    await expect(reports).toBeVisible();
    await reports.dblclick();
    await drive.click();
    await expect(root).toBeVisible();
    await sidebar.getByRole('link', { name: 'Starred' }).click();
    await drive.click();
    await expect(root).toBeVisible();
    await expect(breadcrumbs.getByRole('link')).toHaveText(['Drive']);
  });

  test('selects a range and acts on it through the Drive context menu', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/drive');
    await page.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Files', exact: true }).dblclick();
    await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).dblclick();
    const reports = page.getByRole('table', { name: 'Reports list' });
    const budget = reports.getByRole('button', { name: 'Budget [draft].txt', exact: true });
    const summary = reports.getByRole('button', { name: 'Summary.txt', exact: true });
    await budget.click();
    await summary.click({ modifiers: ['Shift'] });
    await expect(page.getByText('2 selected', { exact: true })).toBeVisible();
    await summary.click({ modifiers: ['ControlOrMeta'] });
    await expect(page.getByText('1 selected', { exact: true })).toBeVisible();
    await summary.click({ modifiers: ['ControlOrMeta'] });
    await summary.click({ button: 'right' });
    const menu = page.getByRole('menu', { name: 'Drive item actions' });
    await expect(menu.getByRole('menuitem', { name: 'Move to Trash' })).toBeEnabled();
    await expect(menu.getByRole('menuitem', { name: 'Rename' })).toBeDisabled();
    const download = page.waitForEvent('download');
    await menu.getByRole('menuitem', { name: 'Download ZIP' }).click();
    const zip = await readFile(await (await download).path());
    expect(zip.includes('Budget [draft].txt')).toBe(true);
    expect(zip.includes('Summary.txt')).toBe(true);

    await budget.click();
    await summary.click({ button: 'right' });
    await expect(menu.getByRole('menuitem', { name: 'Rename' })).toBeEnabled();
    await expect(menu.getByRole('menuitem', { name: 'Share' })).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(summary).toBeFocused();
    await expect(reports.getByRole('checkbox', { name: 'Select Summary.txt' })).toBeChecked();
    await expect(reports.getByRole('checkbox', { name: 'Select Budget [draft].txt' })).not.toBeChecked();
    await summary.press('Enter');
    await expect(page.getByTestId('drive-lightbox').getByRole('heading', { name: 'Summary.txt', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');

    await page.getByTestId('nav-drive').click();
    const notes = page.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Notes', exact: true });
    await notes.click({ button: 'right' });
    await expect(menu.getByRole('menuitem', { name: 'Share' })).toBeEnabled();
    await expect(menu.getByRole('menuitem', { name: 'Rename' })).toBeDisabled();
    await expect(menu.getByRole('menuitem', { name: 'Move to…' })).toBeDisabled();
    await expect(menu.getByRole('menuitem', { name: 'Move to Trash' })).toBeDisabled();
  });

  test('selects and opens live Drive search results', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const reports = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'Reports');
    await writeFile(join(reports, 'search-selection-first.txt'), 'first result');
    await writeFile(join(reports, 'search-selection-second.txt'), 'second result');
    await post(context, origin, '/drive/rescan');
    await page.goto('/drive');
    const search = page.getByRole('searchbox', { name: 'Search Drive', exact: true });
    await search.fill('search-selection');
    const results = page.getByRole('table', { name: 'Drive search results' });
    const first = results.getByRole('rowheader', { name: 'search-selection-first.txt' });
    const second = results.getByRole('rowheader', { name: 'search-selection-second.txt' });
    await first.click();
    await second.click({ modifiers: ['Shift'] });
    const selection = page.getByRole('group', { name: 'Selection actions' });
    await expect(selection.getByText('2 selected')).toBeVisible();
    await second.click({ modifiers: ['ControlOrMeta'] });
    await expect(selection.getByText('1 selected')).toBeVisible();
    await second.click({ button: 'right' });
    const menu = page.getByRole('menu', { name: 'Drive item actions' });
    await expect(menu.getByRole('menuitem', { name: 'Rename' })).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(second.getByRole('button')).toBeFocused();
    await second.getByRole('button').press('Enter');
    const preview = page.getByTestId('drive-lightbox');
    await expect(preview.getByRole('heading', { name: 'search-selection-second.txt' })).toBeVisible();
    await preview.getByRole('button', { name: 'Close preview' }).click();
    await expect(results).toBeVisible();
    await search.fill('first result');
    await expect(results.getByRole('rowheader', { name: /search-selection-first/ })).toBeVisible();
    await expect(selection.getByText('1 selected')).toHaveCount(0);
  });

  test('keeps Drive toolbar controls usable at narrow widths', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await writeFile(join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'Outside Notes.md'), '# Drive Markdown');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/drive');
    const controls = page.getByRole('group', { name: 'Drive controls' });
    const files = page.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Files', exact: true });
    await files.dblclick();
    await expect(page.getByRole('table', { name: 'Files list' })).toBeVisible();
    await expect(controls.getByRole('combobox', { name: 'Sort by' })).toBeInViewport();
    await expect(controls.getByRole('button', { name: 'New folder' })).toBeInViewport();
    await expect(controls.getByRole('button', { name: 'Sort descending' })).toHaveAttribute('title', 'Sort descending');
    const search = controls.getByRole('searchbox', { name: 'Search Drive', exact: true });

    await controls.getByRole('button', { name: 'Upload', exact: true }).press('Enter');
    const filesChoice = page.getByRole('menuitem', { name: 'Upload files', exact: true });
    const folderChoice = page.getByRole('menuitem', { name: 'Upload folder', exact: true });
    await expect(filesChoice).toBeInViewport();
    await expect(folderChoice).toBeInViewport();
    const fileChooser = page.waitForEvent('filechooser');
    await filesChoice.click();
    expect((await fileChooser).isMultiple()).toBe(true);
    await controls.getByRole('button', { name: 'Upload', exact: true }).click();
    const folderChooser = page.waitForEvent('filechooser');
    await folderChoice.click();
    expect(await (await folderChooser).element().getAttribute('webkitdirectory')).toBe('');

    await expect(search).toBeInViewport();
    await controls.getByRole('button', { name: 'Search filters' }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Markdown', exact: true }).click();
    const results = page.getByRole('table', { name: 'Drive search results' });
    await expect(results.getByRole('link', { name: 'Outside Notes.md', exact: true })).toBeVisible();
    await expect(results.getByRole('link', { name: 'Budget [draft].txt', exact: true })).toHaveCount(0);
  });

  test('browses a plain file from the initial local scan', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/mail');
    await page.getByRole('link', { name: 'Drive', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Drive', level: 1, exact: true })).toBeVisible();
    const root = page.getByRole('table', { name: 'Drive list' });
    for (const name of ['Files', 'Photos', 'Music', 'Videos', 'Notes']) {
      await expect(root.getByRole('link', { name, exact: true })).toBeVisible();
    }

    await root.getByRole('link', { name: 'Files', exact: true }).press('Enter');
    await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).press('Enter');
    const title = page.getByRole('heading', { name: 'Reports', exact: true });
    await expect(title).toBeFocused();
    const contents = page.getByRole('table', { name: 'Reports list' });
    await expect(contents.getByRole('cell', { name: 'Budget [draft].txt', exact: true })).toBeVisible();
    const breadcrumbs = page.getByRole('navigation', { name: 'Drive breadcrumbs' });
    await expect(breadcrumbs.getByRole('link', { name: 'Reports', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(breadcrumbs.getByRole('link', { name: 'Files', exact: true })).not.toHaveAttribute('aria-current');
    await page.reload();
    await expect(contents.getByRole('cell', { name: 'Budget [draft].txt', exact: true })).toBeVisible();
    await breadcrumbs.getByRole('link', { name: 'Drive', exact: true }).click();
    await expect(root).toBeVisible();
    await page.goBack();
    await expect(contents).toBeVisible();
  });

  test('shows external changes and rescans after storage becomes available', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/drive');
    await expect(page.getByText('Watching for changes', { exact: true })).toBeVisible();
    await expect(page.getByText(/Last checked/)).toBeVisible();
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    const detached = join(dataDir, 'detached-drive');
    const table = page.getByRole('table', { name: 'Drive list' });
    await writeFile(join(root, 'External.txt'), 'written directly to disk');
    await expect(table.getByRole('cell', { name: 'External.txt', exact: true })).toBeVisible();

    await rename(root, detached);
    await expect(page.getByText('Polling for changes', { exact: true })).toBeVisible();
    await expect(page.getByText('Could not check all Drive storage.', { exact: true })).toBeVisible();
    await expect(table).toBeHidden();
    await writeFile(join(detached, 'After rescan.txt'), 'written during the interruption');
    await rename(detached, root);
    const rescan = page.getByRole('button', { name: 'Rescan', exact: true });
    await rescan.focus();
    const request = page.waitForResponse((response) => response.url().endsWith('/api/v1/drive/rescan') && response.request().method() === 'POST');
    await page.keyboard.press('Space');
    expect((await request).status()).toBe(202);
    await expect(table.getByRole('cell', { name: 'After rescan.txt', exact: true })).toBeVisible();
    await expect(page.getByText('Watching for changes', { exact: true })).toBeVisible();
    await expect(rescan).toBeFocused();
  });

  test('renames dotted files, folders, and extensionless files in Drive', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const directory = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'Reports');
    await mkdir(join(directory, 'Project.v1'));
    for (const filename of ['report.final.PDF', 'README']) {
      await writeFile(join(directory, filename), 'Rename fixture');
    }
    // The fixtures reach the Reports list only after a Drive scan indexes
    // them, which can outlast an action timeout on a loaded machine.
    const fixtures = ['report.final.PDF', 'Project.v1', 'README'];
    const itemsURL = origin + '/api/v1/drive/items';
    const folderID = async (parent: string | undefined, name: string) => {
      const listing = await context.request.get(itemsURL, { params: parent ? { parent_id: parent } : {} });
      await expect(listing).toBeOK();
      const items = (await listing.json()).items as components['schemas']['Item'][];
      const folder = items.find((item) => item.name === name);
      expect(folder, 'Drive lists the ' + name + ' folder').toBeDefined();
      return folder!.id;
    };
    const reportsID = await folderID(await folderID(undefined, 'Files'), 'Reports');
    await post(context, origin, '/drive/rescan');
    await expect.poll(async () => {
      const listing = await context.request.get(itemsURL, { params: { parent_id: reportsID } });
      await expect(listing).toBeOK();
      return ((await listing.json()).items as components['schemas']['Item'][]).map(({ name }) => name);
    }, { message: 'Drive has indexed the rename fixtures', timeout: 20_000 }).toEqual(expect.arrayContaining(fixtures));

    await page.goto('/drive');
    await page.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Files', exact: true }).dblclick();
    await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).dblclick();
    const reports = page.getByRole('table', { name: 'Reports list' });
    const checkbox = (name: string) => reports.getByRole('checkbox', { name: 'Select ' + name, exact: true });
    await page.keyboard.press('ControlOrMeta+.');
    // Act only on the hidden-files listing, so its refetch can't redraw an open menu.
    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toBeVisible();
    for (const fixture of fixtures) await expect(checkbox(fixture)).toBeVisible();
    const dialog = page.getByRole('dialog', { name: 'Rename item' });
    const name = dialog.getByRole('textbox', { name: 'Name', exact: true });
    for (const entry of [
      { original: 'report.final.PDF', editable: 'report.final', extension: '.PDF', next: 'summary', saved: 'summary.PDF' },
      { original: 'Project.v1', editable: 'Project.v1', extension: '', next: 'Project.v2', saved: 'Project.v2' },
      { original: 'README', editable: 'README', extension: '', next: '.env', saved: '.env' },
    ]) {
      await checkbox(entry.original).check();
      await (await driveMenuItem(page, 'More', 'Rename')).click();
      await expect(name).toHaveValue(entry.editable);
      await expect(name).toHaveAccessibleDescription(entry.extension);
      await name.fill(entry.next);
      await dialog.getByRole('button', { name: 'Rename', exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect(checkbox(entry.original)).toHaveCount(0);
      await checkbox(entry.saved).uncheck();
    }
  });

  test('organizes a selection with the keyboard and a folder drop', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/drive');
    const create = page.getByRole('button', { name: 'New folder' });
    await create.focus();
    await page.keyboard.press('Enter');
    const createDialog = page.getByRole('dialog', { name: 'New folder' });
    const name = createDialog.getByRole('textbox', { name: 'Name' });
    await expect(name).toBeFocused();
    await name.fill('.Archive');
    await expect(createDialog.getByText('This name starts with a dot and will be hidden in Drive.')).toBeVisible();
    await name.fill('Archive');
    await page.keyboard.press('Enter');
    await expect(createDialog).toBeHidden();

    const currentTable = (folder: string) => page.getByRole('table', { name: folder + ' list' });
    await currentTable('Drive').getByRole('link', { name: 'Files', exact: true }).dblclick();
    await currentTable('Files').getByRole('link', { name: 'Reports', exact: true }).dblclick();
    const reports = currentTable('Reports');
    await create.click();
    await expect(createDialog).toBeVisible();
    await page.goBack();
    await expect(currentTable('Files')).toBeVisible();
    await page.goForward();
    await expect(reports).toBeVisible();
    await expect(createDialog).toBeHidden();
    const draft = reports.getByRole('checkbox', { name: 'Select Budget [draft].txt', exact: true });
    await draft.focus();
    await page.keyboard.press('Space');
    await expect(draft).toBeChecked();
    const rename = await driveMenuItem(page, 'More', 'Rename');
    await rename.focus();
    await page.keyboard.press('Enter');
    const renameDialog = page.getByRole('dialog', { name: 'Rename item' });
    const basename = renameDialog.getByRole('textbox', { name: 'Name' });
    await expect(basename).toHaveValue('Budget [draft]');
    await expect(basename).toHaveAccessibleDescription('.txt');
    await expect(renameDialog.getByText('.txt', { exact: true })).toBeVisible();
    await basename.fill('Summary');
    await page.keyboard.press('Enter');
    await expect(renameDialog.getByRole('alert')).toContainText('An item with this name already exists');
    await expect(basename).toHaveValue('Summary');
    await basename.fill('Budget');
    await page.keyboard.press('Enter');
    await expect(renameDialog).toBeHidden();
    const budget = reports.getByRole('checkbox', { name: 'Select Budget.txt', exact: true });
    await expect(budget).toBeChecked();
    await reports.getByRole('checkbox', { name: 'Select Summary.txt', exact: true }).click({ modifiers: ['Shift'] });
    await expect(page.getByText('2 selected', { exact: true })).toBeVisible();

    const summaryCell = reports.getByRole('cell', { name: 'Summary.txt', exact: true });
    await summaryCell.click({ modifiers: ['ControlOrMeta'] });
    await expect(page.getByText('1 selected', { exact: true })).toBeVisible();
    await summaryCell.click({ modifiers: ['ControlOrMeta'] });
    await expect(page.getByText('2 selected', { exact: true })).toBeVisible();

    const copy = await driveMenuItem(page, 'More', 'Copy to…');
    await copy.focus();
    await page.keyboard.press('Enter');
    const picker = page.getByRole('dialog', { name: 'Copy to folder' });
    await expect(picker.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'More', exact: true })).toBeFocused();
    await (await driveMenuItem(page, 'More', 'Copy to…')).click();
    await picker.getByRole('button', { name: 'Archive', exact: true }).focus();
    await page.keyboard.press('Enter');
    const confirm = picker.getByRole('button', { name: 'Copy here' });
    await expect(confirm).toBeEnabled();
    await confirm.focus();
    await page.keyboard.press('Enter');
    await expect(picker).toBeHidden();

    const breadcrumbs = page.getByRole('navigation', { name: 'Drive breadcrumbs' });
    await breadcrumbs.getByRole('link', { name: 'Drive', exact: true }).click();
    await currentTable('Drive').getByRole('link', { name: 'Archive', exact: true }).dblclick();
    const archive = currentTable('Archive');
    await expect(archive.getByRole('cell', { name: 'Budget.txt', exact: true })).toBeVisible();
    await expect(archive.getByRole('cell', { name: 'Summary.txt', exact: true })).toBeVisible();
    await archive.getByRole('cell', { name: 'Budget.txt', exact: true }).dragTo(breadcrumbs.getByRole('link', { name: 'Drive', exact: true }));
    await expect(archive.getByRole('cell', { name: 'Budget.txt', exact: true })).toHaveCount(0);
    await breadcrumbs.getByRole('link', { name: 'Drive', exact: true }).click();
    const root = currentTable('Drive');
    // Drive copies on Alt or Control. On macOS, Control+click opens the
    // context menu instead of starting a drag, and Option (Alt) is the copy key.
    const copyKey = process.platform === 'darwin' ? 'Alt' : 'Control';
    await page.keyboard.down(copyKey);
    try {
      await root.getByRole('cell', { name: 'Budget.txt', exact: true }).dragTo(root.getByRole('link', { name: 'Music', exact: true }));
    } finally {
      await page.keyboard.up(copyKey);
    }
    await expect(page.getByText('Items copied.', { exact: true })).toBeVisible();
    await expect(root.getByRole('cell', { name: 'Budget.txt', exact: true })).toBeVisible();
    await root.getByRole('link', { name: 'Music', exact: true }).dblclick();
    await expect(currentTable('Music').getByRole('cell', { name: 'Budget.txt', exact: true })).toBeVisible();
  });

  test('trashes a selection, safely restores a file, and confirms permanent deletion', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/drive');
    await page.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Files', exact: true }).dblclick();
    await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).dblclick();
    const reports = page.getByRole('table', { name: 'Reports list' });
    const trash = page.getByRole('navigation', { name: 'Drive views' }).getByRole('link', { name: 'Trash', exact: true });

    await reports.getByRole('checkbox', { name: 'Select Budget [draft].txt', exact: true }).check();
    await reports.getByRole('checkbox', { name: 'Select Summary.txt', exact: true }).check();
    await (await driveMenuItem(page, 'More', 'Move to Trash')).click();
    await expect(page.getByText('2 items moved to Trash.')).toBeVisible();
    await expect(reports.getByText('Budget [draft].txt', { exact: true })).toHaveCount(0);
    await expect(reports.getByText('Summary.txt', { exact: true })).toHaveCount(0);

    await trash.click();
    await expect(page.getByRole('heading', { name: 'Trash', exact: true })).toBeFocused();
    await page.reload();
    const listing = page.getByRole('table', { name: 'Trashed items' });
    const budget = listing.getByRole('row', { name: /Files\/Reports\/Budget/ });
    const summary = listing.getByRole('row', { name: /Files\/Reports\/Summary/ });
    await expect(budget.getByText('18 B', { exact: true })).toBeVisible();
    await expect(budget.getByText('30 days', { exact: true })).toBeVisible();
    await expect(summary).toBeVisible();

    await page.keyboard.press('/');
    const trashSearch = page.getByRole('searchbox', { name: 'Search Trash' });
    await expect(trashSearch).toBeFocused();
    await trashSearch.fill('bud');
    const searchResults = page.getByRole('table', { name: 'Drive search results' });
    await expect(searchResults.getByRole('rowheader', { name: 'Budget [draft].txt' })).toBeVisible();
    await expect(trashSearch).toBeFocused();
    await page.keyboard.type('get');
    await expect(trashSearch).toHaveValue('budget');
    await page.keyboard.press('Escape');
    await expect(listing).toBeVisible();
    await expect(trashSearch).toBeFocused();

    const directory = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'Reports');
    await writeFile(join(directory, 'Budget [draft].txt'), 'newer bytes');
    await budget.getByRole('button', { name: 'Restore', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Restored to Files/Reports/Budget [draft] (restored).txt.' })).toBeVisible();
    await page.getByRole('link', { name: 'Open containing folder' }).click();
    await expect(reports.getByText('Budget [draft] (restored).txt', { exact: true })).toBeVisible();
    expect(await readFile(join(directory, 'Budget [draft].txt'), 'utf8')).toBe('newer bytes');
    expect(await readFile(join(directory, 'Budget [draft] (restored).txt'), 'utf8')).toBe('Existing test file');

    await trash.click();
    await summary.getByRole('button', { name: 'Delete permanently', exact: true }).click();
    const deleteDialog = page.getByRole('dialog', { name: 'Delete permanently?' });
    await expect(deleteDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(deleteDialog).toBeHidden();
    await expect(summary).toBeVisible();
    await summary.getByRole('button', { name: 'Delete permanently', exact: true }).click();
    await deleteDialog.getByRole('button', { name: 'Delete permanently', exact: true }).click();
    await expect(page.getByText('Trash is empty.')).toBeVisible();

    await page.goto('/drive');
    await page.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Files', exact: true }).dblclick();
    await page.getByRole('checkbox', { name: 'Select Reports', exact: true }).check();
    await (await driveMenuItem(page, 'More', 'Move to Trash')).click();
    await expect(page.getByText('Item moved to Trash.')).toBeVisible();
    await trash.click();
    await expect(listing.getByRole('rowheader', { name: /Files\/Reports/ })).toHaveCount(1);
    await page.getByRole('button', { name: 'Empty Trash', exact: true }).click();
    const emptyDialog = page.getByRole('dialog', { name: 'Empty Trash?' });
    await expect(emptyDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await emptyDialog.getByRole('button', { name: 'Empty Trash', exact: true }).click();
    await expect(page.getByText('Trash is empty.')).toBeVisible();
  });

  test('personalizes layouts and hidden files and inspects a starred selection', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/drive');
    const sidebar = page.getByRole('navigation', { name: 'Drive views' });
    const display = page.getByRole('button', { name: 'Display', exact: true });
    const driveNav = page.getByTestId('nav-drive');
    const openFolder = async (name: string) => {
      await driveNav.click();
      if (name !== 'Drive') await page.getByRole('table', { name: 'Drive list' }).getByRole('link', { name, exact: true }).dblclick();
    };
    const layouts = (scope: string) => page.getByRole('group', { name: scope, exact: true });
    const chooseLayout = async (scope: string, name: string) => {
      await display.click();
      await layouts(scope).getByRole('menuitemradio', { name, exact: true }).click();
    };
    await openFolder('Photos');
    const photoGrid = page.getByRole('list', { name: 'Photos grid' });
    await photoGrid.getByRole('link', { name: 'Albums', exact: true }).dblclick();
    await expect(page.getByRole('list', { name: 'Albums grid' })).toBeVisible();
    await openFolder('Videos');
    await expect(page.getByRole('list', { name: 'Videos grid' })).toBeVisible();
    await openFolder('Photos');
    await chooseLayout('This folder', 'List');
    await expect(page.getByRole('table', { name: 'Photos list' })).toBeVisible();

    await openFolder('Files');
    await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).dblclick();
    const reports = page.getByRole('table', { name: 'Reports list' });
    await expect(reports.getByRole('cell', { name: 'Budget [draft].txt', exact: true })).toBeVisible();
    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+.');
    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toBeVisible();
    await expect(reports.getByRole('cell', { name: '.DS_Store', exact: true })).toHaveCount(0);
    const hiddenFolder = reports.getByRole('link', { name: '.Project', exact: true });
    await expect(page.getByRole('button', { name: 'Upload', exact: true })).toBeVisible();
    const rejectedDrop = await page.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['hidden folder drop'], 'drop.txt'));
      return transfer;
    });
    await hiddenFolder.dispatchEvent('drop', { dataTransfer: rejectedDrop });
    const activity = page.getByRole('button', { name: 'Activity & Uploads', exact: true });
    await activity.click();
    await expect(page.getByText('No upload activity.', { exact: true })).toBeVisible();
    await activity.click();
    await hiddenFolder.dblclick();
    await expect(page.getByRole('table', { name: '.Project list' }).getByRole('cell', { name: 'draft.txt', exact: true })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+.');
    await expect(page.getByRole('heading', { name: 'Reports', exact: true })).toBeFocused();
    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+.');
    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toBeVisible();
    await page.reload();
    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toBeVisible();
    await display.click();
    const hidden = page.getByRole('menuitemcheckbox', { name: 'Show hidden files' });
    await expect(hidden).toHaveAttribute('aria-checked', 'true');
    await hidden.click();
    await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toHaveCount(0);

    await page.getByRole('combobox', { name: 'Sort by', exact: true }).selectOption('size');
    await expect(reports.getByRole('row').nth(1)).toContainText('Budget [draft].txt');
    await page.getByRole('button', { name: 'Sort descending' }).click();
    await expect(reports.getByRole('row').nth(1)).toContainText('Summary.txt');
    await reports.getByRole('checkbox', { name: 'Select Budget [draft].txt', exact: true }).check();
    const details = page.getByRole('complementary', { name: 'Details', exact: true });
    await expect(details).toHaveCount(0);
    await page.setViewportSize({ width: 850, height: 750 });
    await page.keyboard.press('i');
    await expect(details.getByRole('heading', { name: 'Details' })).toBeFocused();
    await expect(details.getByText('/Files/Reports/Budget [draft].txt', { exact: true })).toBeVisible();
    await details.getByRole('button', { name: 'Close Details', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Details', exact: true })).toBeFocused();
    await reports.getByRole('checkbox', { name: 'Select Summary.txt', exact: true }).check();
    await (await driveMenuItem(page, 'More', 'Star selection')).click();

    await sidebar.getByRole('link', { name: 'Starred', exact: true }).click();
    const starred = page.getByRole('table', { name: 'Starred list' });
    await expect(starred.getByRole('cell', { name: 'Budget [draft].txt', exact: true })).toBeVisible();
    const star = starred.getByRole('button', { name: 'Star Summary.txt', exact: true });
    await expect(star).toHaveAttribute('aria-pressed', 'true');
    await star.click();
    await expect(star).toHaveCount(0);
    await sidebar.getByRole('link', { name: 'Recent', exact: true }).click();
    const recent = page.getByRole('table', { name: 'Recent list' });
    await expect(recent.getByRole('cell', { name: 'Summary.txt', exact: true })).toBeVisible();
    await expect(recent.getByRole('cell', { name: 'Photo.txt', exact: true })).toBeVisible();

    await chooseLayout('Default for other folders', 'Grid');
    await openFolder('Drive');
    await expect(page.getByRole('list', { name: 'Drive grid' })).toBeVisible();
    await page.getByRole('list', { name: 'Drive grid' }).getByRole('link', { name: 'Photos', exact: true }).dblclick();
    await page.reload();
    await expect(page.getByRole('table', { name: 'Photos list' })).toBeVisible();
    await chooseLayout('This folder', 'Default (Grid)');
    await expect(page.getByRole('list', { name: 'Photos grid' })).toBeVisible();
  });

  test('shows standard thumbnails in Drive Grid and image details', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const photos = join(dataDir, 'storage', 'users', 'drive-smoke', 'Photos');
    await writeFile(join(photos, 'External Photo.bin'), Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGMQb7sIQQxwFgBRgAiV5c0rZAAAAABJRU5ErkJggg==', 'base64',
    ));
    await writeFile(join(photos, 'Invalid.png'), 'This is text.');
    await post(context, origin, '/drive/rescan');

    await page.goto('/drive');
    await page.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Photos', exact: true }).dblclick();
    const grid = page.getByRole('list', { name: 'Photos grid' });
    const photo = grid.getByRole('button', { name: 'External Photo.bin', exact: true });
    await expect.poll(() => photo.locator('img').evaluateAll(
      (images) => (images[0] as HTMLImageElement | undefined)?.naturalWidth,
    )).toBe(3);
    await expect(grid.getByRole('button', { name: 'Invalid.png', exact: true }).locator('img')).toHaveCount(0);

    await grid.getByRole('checkbox', { name: 'Select External Photo.bin', exact: true }).check();
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    const details = page.getByRole('complementary', { name: 'Details' });
    await expect(details.getByText('3 × 2 px', { exact: true })).toBeVisible();
    await expect(details.getByText('image/png', { exact: true })).toBeVisible();
    await expect.poll(() => details.locator('img').evaluateAll(
      (images) => (images[0] as HTMLImageElement | undefined)?.naturalWidth,
    )).toBe(3);
  });

  test('previews images, source, tables, SVG safely, and fallback cards in the lightbox', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

    const previewDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'Preview');
    await mkdir(previewDir, { recursive: true });

    const tinyPNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a50AAAAASUVORK5CYII=',
      'base64',
    );
    const unsafeSVG = '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="32" height="24"><script>window.__svgExecuted = true;</script><rect width="32" height="24" fill="#2563eb"/></svg>';
    const unsafeHTML = '<!DOCTYPE html><html><body><script>window.__htmlExecuted = true;</script><h1>Raw HTML Preview</h1></body></html>';
    const csvLines = ['Name,Role'];
    for (let i = 1; i <= 1005; i += 1) {
      csvLines.push(`Member ${i},Role ${i}`);
    }

    await writeFile(join(previewDir, '01-photo.png'), tinyPNG);
    await writeFile(join(previewDir, '02-vector.svg'), unsafeSVG);
    await writeFile(join(previewDir, '03-page.html'), unsafeHTML);
    await writeFile(join(previewDir, '04-data.csv'), csvLines.join('\n') + '\n');
    await writeFile(join(previewDir, '05-binary.bin'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));

    await page.goto('/drive');
    await page.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Files', exact: true }).dblclick();
    await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Preview', exact: true }).dblclick();
    const table = page.getByRole('table', { name: 'Preview list' });

    const photoTrigger = table.getByRole('button', { name: '01-photo.png', exact: true });
    await photoTrigger.focus();
    await page.keyboard.press('Enter');

    const lightbox = page.getByTestId('drive-lightbox');
    await expect(lightbox).toBeVisible();
    await expect(lightbox.getByRole('heading', { level: 1, name: '01-photo.png', exact: true })).toBeVisible();
    await expect(lightbox.getByText('1 of 5', { exact: true })).toBeVisible();
    const photoImg = lightbox.getByRole('img', { name: '01-photo.png', exact: true });
    await expect.poll(() => photoImg.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);

    await page.keyboard.press('i');
    const metaAside = lightbox.getByRole('complementary', { name: 'File metadata', exact: true });
    await expect(metaAside.getByText('/Files/Preview/01-photo.png', { exact: true })).toBeVisible();
    await expect(metaAside.getByText('1 × 1 px', { exact: true })).toBeVisible();
    await page.keyboard.press('i');
    await expect(metaAside).toHaveCount(0);

    await page.keyboard.press('ArrowRight');
    await expect(lightbox.getByRole('heading', { level: 1, name: '02-vector.svg', exact: true })).toBeVisible();
    const svgImg = lightbox.getByRole('img', { name: '02-vector.svg', exact: true });
    await expect.poll(() => svgImg.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(32);
    await expect(lightbox.locator('.drive-lightbox-stage svg')).toHaveCount(0);
    expect(await page.evaluate(() => Reflect.get(window, '__svgExecuted'))).toBeUndefined();
    const directSvg = await page.request.get((await svgImg.getAttribute('src'))!);
    expect(directSvg.headers()['content-disposition']).toContain('attachment');
    expect(directSvg.headers()['content-security-policy']).toBe("default-src 'none'; sandbox");

    await page.keyboard.press('ArrowRight');
    await expect(lightbox.getByRole('heading', { level: 1, name: '03-page.html', exact: true })).toBeVisible();
    await expect(lightbox.getByText('HTML source', { exact: true })).toBeVisible();
    await expect(lightbox.getByText('<h1>Raw HTML Preview</h1>')).toBeVisible();
    expect(await page.evaluate(() => Reflect.get(window, '__htmlExecuted'))).toBeUndefined();

    await page.keyboard.press('ArrowRight');
    await expect(lightbox.getByRole('heading', { level: 1, name: '04-data.csv', exact: true })).toBeVisible();
    await expect(lightbox.getByRole('status')).toContainText('1,000 rows');
    const csvTable = lightbox.getByRole('table', { name: '04-data.csv (CSV table)' });
    await expect(csvTable.getByRole('cell', { name: 'Member 1', exact: true })).toBeVisible();
    await lightbox.getByRole('button', { name: 'Raw', exact: true }).click();
    await expect(lightbox.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(lightbox.getByText('Member 1,Role 1')).toBeVisible();
    await lightbox.getByRole('button', { name: 'Table', exact: true }).click();
    await expect(csvTable).toBeVisible();

    const downloadPromise = page.waitForEvent('download');
    await lightbox.getByRole('button', { name: 'Download original', exact: true }).first().click();
    expect((await downloadPromise).suggestedFilename()).toBe('04-data.csv');

    await page.keyboard.press('ArrowRight');
    await expect(lightbox.getByRole('heading', { level: 2, name: 'Preview unavailable for this file', exact: true })).toBeVisible();

    await page.keyboard.press('ArrowLeft');
    await expect(lightbox.getByRole('heading', { level: 1, name: '04-data.csv', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(lightbox).toBeHidden();
    await expect(photoTrigger).toBeFocused();
  });

  test('uses a selective display preview and falls back for RAW files with no embedded JPEG', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const root = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGMQb7sIQQxwFgBRgAiV5c0rZAAAAABJRU5ErkJggg==', 'base64');
    await writeFile(join(root, 'large.png'), Buffer.concat([png, Buffer.alloc(10_000_001)]));
    await writeFile(join(root, 'missing.dng'), Buffer.from([0x49, 0x49, 42, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    const itemsURL = origin + '/api/v1/drive/items';
    const rootListing = await context.request.get(itemsURL);
    await expect(rootListing).toBeOK();
    const rootItems = (await rootListing.json()).items as components['schemas']['Item'][];
    const folder = rootItems.find(({ name }) => name === 'Files')!;
    await post(context, origin, '/drive/rescan');
    await expect.poll(async () => {
      const listing = await context.request.get(itemsURL, { params: { parent_id: folder.id } });
      await expect(listing).toBeOK();
      const items = (await listing.json()).items as components['schemas']['Item'][];
      return items.map(({ name }) => name);
    }, { message: 'Drive has indexed the preview fixtures' }).toEqual(expect.arrayContaining(['large.png', 'missing.dng']));

    await page.goto('/drive');
    await page.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Files', exact: true }).dblclick();
    const files = page.getByRole('table', { name: 'Files list' });
    const lightbox = page.getByTestId('drive-lightbox');

    const large = files.getByRole('button', { name: 'large.png', exact: true });
    await expect(large).toBeVisible();
    const [preview] = await Promise.all([
      page.waitForResponse((res) => new URL(res.url()).pathname.endsWith('/preview') && res.status() === 200),
      large.dblclick(),
    ]);
    expect(preview.headers()['content-type']).toBe('image/webp');
    expect(new URL(preview.url()).searchParams.get('version')).toBeTruthy();
    const photo = lightbox.getByRole('img', { name: 'large.png', exact: true });
    await expect(photo).toHaveAttribute('src', /^blob:/);
    await expect.poll(() => photo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(3);
    await lightbox.getByRole('button', { name: 'Close preview' }).click();

    await files.getByRole('button', { name: 'missing.dng', exact: true }).dblclick();
    await expect(lightbox.getByRole('heading', { name: 'Preview unavailable for this file' })).toBeVisible();
    const download = page.waitForEvent('download');
    await lightbox.getByRole('button', { name: 'Download original' }).first().click();
    expect((await download).suggestedFilename()).toBe('missing.dng');
  });

  test('loads a PDF on demand, seeks native audio and video, and downloads unplayable media', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const root = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files');
    const pdf = previewPDF();
    await writeFile(join(root, 'pages.pdf'), pdf);
    for (const name of ['seek.mp3', 'seek.webm']) {
      await writeFile(join(root, name), await readFile(new URL(`../../testdata/previews/${name}`, import.meta.url)));
    }
    const videoBytes = await readFile(join(root, 'seek.webm'));
    await writeFile(join(root, 'replace.webm'), videoBytes);
    await writeFile(join(root, 'legacy.avi'), Buffer.from([82, 73, 70, 70, 4, 0, 0, 0, 65, 86, 73, 32]));

    const pdfAssets: string[] = [];
    page.on('request', (request) => {
      if (/\/assets\/pdf(?:\.|-|js)/.test(new URL(request.url()).pathname)) pdfAssets.push(request.url());
    });
    await page.goto('/drive');
    await page.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Files', exact: true }).dblclick();
    const files = page.getByRole('table', { name: 'Files list' });
    const lightbox = page.getByTestId('drive-lightbox');
    const openFile = (name: string) => files.getByRole('button', { name, exact: true }).dblclick();
    const closePreview = () => lightbox.getByRole('button', { name: 'Close preview' }).click();
    expect(pdfAssets).toEqual([]);

    const pdfRangePromise = page.waitForResponse((response) =>
      response.url().includes('/content') && response.status() === 206 && response.headers()['content-type'] === 'application/pdf');
    await openFile('pages.pdf');
    const pdfRange = await pdfRangePromise;
    expect(pdfRange.request().headers()['if-match']).toBe(pdfRange.headers()['etag']);
    expect(Number(pdfRange.headers()['content-length'])).toBeLessThan(pdf.length);
    const pagePixel = (number: number) => lightbox.getByRole('img', { name: `PDF page ${number}`, exact: true })
      .evaluate((canvas: HTMLCanvasElement) => Array.from(canvas.getContext('2d')!.getImageData(4, 4, 1, 1).data));
    expect(await pagePixel(1)).toEqual([0, 0, 255, 255]);
    await lightbox.getByRole('button', { name: 'Next page' }).click();
    await expect(lightbox.getByText('Page 2 of 2', { exact: true })).toBeVisible();
    expect(await pagePixel(2)).toEqual([255, 0, 0, 255]);
    expect(pdfAssets.some((url) => url.includes('pdf.worker'))).toBe(true);
    expect(pdfAssets.some((url) => url.endsWith('/standard_fonts/FoxitSymbol.pfb'))).toBe(true);
    await closePreview();

    for (const [name, selector, contentType] of [
      ['seek.mp3', 'audio', 'audio/mpeg'],
      ['seek.webm', 'video', 'video/webm'],
    ] as const) {
      const rangePromise = page.waitForResponse((response) =>
        response.url().includes('/content') && response.status() === 206 && response.headers()['content-type'] === contentType);
      await openFile(name);
      const range = await rangePromise;
      expect(new URL(range.url()).searchParams.get('version')).toBe(range.headers()['etag']);
      const player = lightbox.locator(selector);
      await expect.poll(() => player.evaluate((el: HTMLMediaElement) => el.seekable.length)).toBe(1);
      expect(await player.evaluate(async (el: HTMLMediaElement) => {
        const sought = new Promise<void>((resolve) => el.addEventListener('seeked', () => resolve(), { once: true }));
        el.currentTime = 4;
        await sought;
        return el.currentTime;
      })).toBeCloseTo(4);
      if (selector === 'audio') {
        for (const label of ['Blue Tone', 'Outpost Test', 'Preview Samples']) {
          await expect(lightbox.getByText(label, { exact: true })).toBeVisible();
        }
        expect(await lightbox.getByRole('img', { name: 'Embedded cover art' }).evaluate((el: HTMLImageElement) => el.decode().then(() => el.naturalWidth))).toBe(32);
      }
      await closePreview();
    }

    // Replace a real file between metadata inspection and the player's first
    // read. This avoids dependence on how much Chromium has buffered.
    await page.route((url) => url.origin === origin && url.pathname.endsWith('/content') && url.searchParams.has('version'), async (route) => {
      await writeFile(join(root, 'replace.webm'), Buffer.concat([videoBytes, Buffer.from([0])]));
      await route.continue();
    }, { times: 1 });
    await openFile('replace.webm');
    await expect(lightbox.getByRole('heading', { name: 'This file changed' })).toBeVisible();
    await lightbox.getByRole('button', { name: 'Reload preview' }).click();
    await expect.poll(() => lightbox.locator('video').evaluate((el: HTMLVideoElement) => el.seekable.length)).toBe(1);
    await closePreview();

    await openFile('legacy.avi');
    await expect(lightbox.getByRole('heading', { name: 'Cannot play this file in the browser' })).toBeVisible();
    await expect(lightbox.getByText('video/x-msvideo', { exact: true }).first()).toBeVisible();
    const download = page.waitForEvent('download');
    await lightbox.getByRole('button', { name: 'Download original' }).last().click();
    expect((await download).suggestedFilename()).toBe('legacy.avi');
  });

  test('searches Drive with slash focus, filters, sorting, safe highlights, and editor guards', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    await writeFile(join(root, 'Files', 'Reports', 'Café Quarterly Report.pdf'), 'pdf bytes');
    await writeFile(join(root, 'Files', 'Reports', 'Quarterly Draft.txt'), 'draft bytes');
    await writeFile(join(root, 'Files', 'Reports', '<img src=x> Memo.txt'), 'Notes on <img src=x> citrusatlas.');
    await mkdir(join(root, '.git'), { recursive: true });
    await writeFile(join(root, '.git', 'Quarterly-internal.txt'), 'tool dir');

    await page.goto('/drive');
    const searchBox = page.getByRole('searchbox', { name: 'Search Drive', exact: true });
    await expect(searchBox).toBeVisible();
    await expect(searchBox).not.toBeFocused();

    // Press / outside any editor to focus Drive search.
    await page.keyboard.press('/');
    await expect(searchBox).toBeFocused();

    // Typing / inside the search input inserts "/" instead of stealing or resetting focus.
    await page.keyboard.type('Files/Reports');
    await expect(searchBox).toHaveValue('Files/Reports');
    await expect(searchBox).toBeFocused();

    // Verify / is also ignored inside an active contenteditable editor.
    await page.evaluate(() => {
      const editor = document.createElement('div');
      editor.setAttribute('contenteditable', 'true');
      editor.setAttribute('data-testid', 'active-editor-probe');
      editor.tabIndex = 0;
      document.body.append(editor);
      editor.focus();
    });
    const probe = page.getByTestId('active-editor-probe');
    await expect(probe).toBeFocused();
    await page.keyboard.type('a/b');
    await expect(probe).toBeFocused();
    await expect(probe).toHaveText('a/b');
    await expect(searchBox).not.toBeFocused();
    await page.evaluate(() => document.querySelector('[data-testid="active-editor-probe"]')?.remove());

    // Focus search via / again and run accent-insensitive + safe highlight search.
    await page.getByRole('heading', { name: 'Search Drive', exact: true }).focus();
    await page.keyboard.press('/');
    await expect(searchBox).toBeFocused();
    await searchBox.fill('cafe');
    const results = page.getByRole('table', { name: 'Drive search results' });
    await expect(results.getByRole('rowheader', { name: 'Café Quarterly Report.pdf' })).toBeVisible();
    await expect(results.locator('mark').first()).toHaveText('Café');

    // Verify HTML metacharacters render strictly as safe plain text with <mark> highlights.
    await searchBox.fill('memo');
    await expect(results.getByRole('rowheader', { name: '<img src=x> Memo.txt' })).toBeVisible();
    await expect(results.locator('img')).toHaveCount(0);
    await expect(results.locator('mark').first()).toHaveText('Memo');

    await searchBox.fill('citrusatlas');
    const bodyMatch = results.getByRole('row').filter({ has: page.getByRole('button', { name: '<img src=x> Memo.txt' }) });
    await expect(bodyMatch).toContainText('Notes on <img src=x> citrusatlas.');
    await expect(bodyMatch.locator('mark')).toHaveText('citrusatlas');
    await expect(bodyMatch.locator('img')).toHaveCount(0);

    // Exclusions + sorting + filter chips + dotfile/tool-dir rules.
    await searchBox.fill('quarterly -draft');
    await expect(results.getByRole('rowheader', { name: 'Café Quarterly Report.pdf' })).toBeVisible();
    await expect(results.getByRole('rowheader', { name: 'Quarterly Draft.txt' })).toHaveCount(0);
    await expect(results.getByRole('rowheader', { name: 'Quarterly-internal.txt' })).toHaveCount(0);

    await searchBox.fill('');
    await page.getByRole('button', { name: 'Search filters', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: 'PDF', exact: true }).click();
    await expect(results.getByRole('rowheader', { name: 'Café Quarterly Report.pdf' })).toBeVisible();
    await page.getByRole('button', { name: 'Search filters', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: 'PDF', exact: true }).click();

    // Dotfiles excluded by default, shown with Include hidden, while .git stays omitted.
    await searchBox.fill('hidden');
    await expect(page.getByText('No matching items found.', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Search filters', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Include hidden', exact: true }).click();
    await expect(results.getByRole('rowheader', { name: '.hidden.txt' })).toBeVisible();
    await searchBox.fill('Quarterly-internal');
    await expect(page.getByText('No matching items found.', { exact: true })).toBeVisible();

    // Sort results by Name and navigate via a search hit link.
    await page.getByRole('button', { name: 'Search filters', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Include hidden', exact: true }).click();
    await searchBox.fill('quarterly');
    await page.getByRole('combobox', { name: 'Sort results', exact: true }).selectOption('name');
    await expect(results.getByRole('row').nth(1)).toContainText('Café Quarterly Report.pdf');
    await results.getByRole('button', { name: 'Café Quarterly Report.pdf' }).dblclick();
    await expect(page.getByTestId('drive-lightbox').getByRole('heading', { name: 'Café Quarterly Report.pdf', exact: true })).toBeVisible();
  });
});

test.describe('Workspace storage', () => {
  test.use({ driveSeed: admin, managedStorageSlug: 'drive-smoke' });

  test('an Admin attaches a directory and only its Workspace owner can browse it', async ({ page, context, browser, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/admin/users', regularUser);

    const attached = await mkdtemp(join(tmpdir(), 'outpost-attachment-'));
    const userContext = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
    try {
      const externalRequests = await blockExternalRequests(userContext, origin);
      await mkdir(join(attached, 'Reports'));
      await writeFile(join(attached, 'Reports', 'Private report.txt'), 'Existing file');

      await page.goto('/admin');
      const locked = page.getByTestId('admin-user-row').filter({ hasText: admin.email });
      const lockedButton = locked.getByRole('button', { name: 'Workspace storage' });
      await lockedButton.click();
      const dialog = page.getByTestId('workspace-storage-dialog');
      await expect(dialog.getByText('Managed by config · Environment')).toBeVisible();
      await expect(dialog.getByLabel('Local directory override')).not.toBeEditable();
      await expect(dialog.getByRole('button', { name: 'Save Workspace storage' })).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(lockedButton).toBeFocused();

      const owner = page.getByTestId('admin-user-row').filter({ hasText: regularUser.email });
      await owner.getByRole('button', { name: 'Workspace storage' }).click();
      const path = dialog.getByLabel('Local directory override');
      const save = dialog.getByRole('button', { name: 'Save Workspace storage' });
      await path.fill('relative');
      await save.click();
      await expect(path).toBeFocused();
      await expect(path).toHaveAttribute('aria-invalid', 'true');
      await expect(path).toHaveAccessibleDescription(/enter an absolute path to an existing directory/i);
      await path.fill(attached);
      await save.click();
      await expect(dialog.getByRole('status')).toHaveText(/Workspace storage saved/);
      await expect(dialog.getByText('Private report.txt')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await page.goto('/drive');
      await expect(page.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Files', exact: true })).toBeVisible();
      await post(userContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });
      const userPage = await userContext.newPage();
      await userPage.goto('/drive');
      const reports = userPage.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Reports', exact: true });
      const folderLink = await reports.getAttribute('href');
      await reports.dblclick();
      await expect(userPage.getByRole('cell', { name: 'Private report.txt', exact: true })).toBeVisible();
      await expect(userPage.getByTestId('admin-nav')).toHaveCount(0);
      await page.goto(folderLink!);
      await expect(page.getByText('This folder is no longer available.')).toBeVisible();
      expect(externalRequests).toEqual([]);
    } finally {
      await userContext.close();
      await rm(attached, { force: true, recursive: true });
    }
  });
});

test('updates storage warnings and shows private folder usage only to its owner', async ({ page, context, browser, origin, dataDir }) => {
  await post(context, origin, '/auth/setup', admin);
  const user = await post<{ username: string }>(context, origin, '/admin/users', regularUser);
  await page.goto('/admin/storage');
  const defaults = page.getByRole('form', { name: 'Default storage threshold' });
  await defaults.getByLabel('Soft storage threshold (bytes)').fill('20');
  await defaults.getByRole('button', { name: 'Save threshold' }).click();
  await expect(defaults.getByRole('status')).toHaveText('Threshold saved.');

  const owner = page.getByTestId('admin-user-row').filter({ hasText: regularUser.email });
  await page.goto('/admin');
  await owner.getByRole('button', { name: 'Storage usage', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: /Storage usage for/ });
  await dialog.getByRole('checkbox', { name: 'Use Instance default' }).uncheck();
  await dialog.getByLabel('Soft storage threshold (bytes)').fill('10');
  await dialog.getByRole('button', { name: 'Save threshold' }).click();
  await expect(dialog.getByText('Threshold saved.')).toBeVisible();
  await page.keyboard.press('Escape');

  const userContext = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
  try {
    await blockExternalRequests(userContext, origin);
    await post(userContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });
    const userPage = await userContext.newPage();
    await userPage.goto('/drive');
    const storage = userPage.getByTestId('drive-storage-usage');
    await expect(storage.getByRole('meter')).toHaveAttribute('max', '10');

    const privateFolder = 'Private Ledger';
    const hiddenFolder = '.Hidden Ledger';
    const root = join(dataDir, 'storage', 'users', user.username);
    const source = join(root, privateFolder);
    await mkdir(source);
    await mkdir(join(root, hiddenFolder));
    await writeFile(join(source, 'budget.txt'), '12345678');
    await writeFile(join(root, hiddenFolder, 'hidden.txt'), 'x');
    await expect(userPage.getByTestId('workspace-storage-notice')).toContainText('approaching your storage threshold');
    await expect(page.getByTestId('admin-storage-notice')).toContainText('1 approaching', { timeout: 10_000 });
    await storage.getByText('Usage by category', { exact: true }).click();
    await expect(storage.getByText(privateFolder, { exact: true })).toBeVisible();
    await expect(storage.getByText(hiddenFolder, { exact: true })).toHaveCount(0);
    await expect(storage.getByText('Other folders', { exact: true })).toBeVisible();
    await userPage.keyboard.press('ControlOrMeta+.');
    await expect(storage.getByText(hiddenFolder, { exact: true })).toBeVisible();
    await storage.getByRole('link', { name: 'Storage usage' }).click();
    await expect(userPage).toHaveURL(origin + '/settings/storage');
    await expect(userPage.getByText(privateFolder, { exact: true })).toBeVisible();
    await expect(userPage.getByText(hiddenFolder, { exact: true })).toBeVisible();

    await writeFile(join(source, 'budget.txt'), '123456789');
    await expect(userPage.getByTestId('workspace-storage-notice')).toContainText('reached your storage threshold');
    await expect(page.getByTestId('admin-storage-notice')).toContainText('1 reached', { timeout: 10_000 });
    await owner.getByRole('button', { name: 'Storage usage', exact: true }).click();
    await expect(dialog.getByText('Other folders', { exact: true })).toBeVisible();
    await expect(dialog.getByText(privateFolder, { exact: true })).toHaveCount(0);
    await expect(dialog.getByText(hiddenFolder, { exact: true })).toHaveCount(0);
  } finally {
    await userContext.close();
  }
});

test.describe('Resumable Drive uploads', () => {
  test.use({ driveSeed: admin, driveMaxSimpleUploadBytes: 1024, driveTUSChunkBytes: 1024 });

  test('picks a nested folder, stages both upload tiers, and applies collision choices within the batch', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/drive');
    await page.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Files', exact: true }).dblclick();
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
    const row = (path: string) => tray.getByRole('listitem').filter({ has: page.getByText(path, { exact: true }) });
    const pickFolder = async () => {
      const chooser = page.waitForEvent('filechooser');
      await (await driveMenuItem(page, 'Upload', 'Upload folder')).click();
      await (await chooser).setFiles(source);
    };
    await page.route((url) => url.pathname === '/api/v1/drive/items/upload', async (route) => {
      try {
        await expect(tray.getByRole('progressbar', { name: /^Upload progress for Project\// })).toBeVisible();
      } finally {
        await route.continue();
      }
    }, { times: 1 });
    let staged = false;
    await page.route('**/api/v1/uploads/*', async (route) => {
      const request = route.request();
      try {
        if (!staged && request.method() === 'PATCH' && request.headers()['upload-offset'] === '1024') {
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
      await expect(row(`Project/${folder}/Report.txt`).getByText('Uploaded', { exact: true })).toBeVisible();
      expect(await readFile(join(destination, folder, 'Report.txt'))).toEqual(bytes);
      await writeFile(join(source, folder, 'Report.txt'), Buffer.concat([bytes, Buffer.from(' revised')]));
    }
    expect((await readdir(destination)).sort()).toEqual(['A', 'B', 'C']);
    expect(staged).toBe(true);
    await tray.getByRole('button', { name: 'Clear finished', exact: true }).click();
    const trayToggle = tray.getByRole('button', { name: 'Activity & Uploads', exact: true });
    await expect(trayToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(trayToggle).toBeFocused();
    await trayToggle.click();
    await expect(tray.getByText('No upload activity.', { exact: true })).toBeVisible();

    await pickFolder();
    const conflict = tray.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Skip', exact: true }) });
    const skipped = await conflict.getByText(/^Project\//).textContent();
    await conflict.getByRole('button', { name: 'Skip', exact: true }).click();
    await expect(tray.getByText('Skipped', { exact: true })).toHaveCount(1);
    await expect(conflict.getByRole('button', { name: 'Keep both', exact: true })).toBeVisible();
    await tray.getByRole('button', { name: 'Clear finished', exact: true }).click();
    await expect(trayToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(tray.getByText('Skipped', { exact: true })).toHaveCount(0);
    const otherChooser = page.waitForEvent('filechooser');
    await (await driveMenuItem(page, 'Upload', 'Upload files')).click();
    await (await otherChooser).setFiles({ name: 'Reports', mimeType: 'text/plain', buffer: Buffer.from('separate batch') });
    await conflict.getByRole('checkbox', { name: 'Apply to all remaining conflicts in this batch' }).check();
    await conflict.getByRole('button', { name: 'Keep both', exact: true }).click();
    for (const { folder, bytes } of examples) {
      expect(await readFile(join(destination, folder, 'Report.txt'))).toEqual(bytes);
      if (`Project/${folder}/Report.txt` === skipped) {
        expect(await readdir(join(destination, folder))).toEqual(['Report.txt']);
      } else {
        await expect(row(`Project/${folder}/Report (1).txt`).getByText('Uploaded', { exact: true })).toBeVisible();
        expect(await readFile(join(destination, folder, 'Report (1).txt'))).toEqual(Buffer.concat([bytes, Buffer.from(' revised')]));
      }
    }
    const separate = row('Reports');
    await expect(separate.getByText('Name conflict', { exact: true })).toBeVisible();
    await separate.getByRole('button', { name: 'Skip', exact: true }).click();

    await tray.getByRole('button', { name: 'Clear finished', exact: true }).click();
    await pickFolder();
    await conflict.getByRole('checkbox', { name: 'Apply to all remaining conflicts in this batch' }).check();
    await conflict.getByRole('button', { name: 'Replace', exact: true }).click();
    for (const { folder, bytes } of examples) {
      await expect(row(`Project/${folder}/Report.txt`).getByText('Uploaded', { exact: true })).toBeVisible();
      expect(await readFile(join(destination, folder, 'Report.txt'))).toEqual(Buffer.concat([bytes, Buffer.from(' revised')]));
    }
  });

  test('interrupts, pauses, recovers offset via HEAD, and resumes a large tus upload', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/drive');
    await page.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Files', exact: true }).dblclick();
    await page.getByRole('table', { name: 'Files list' }).getByRole('link', { name: 'Reports', exact: true }).dblclick();

    const payload = Buffer.alloc(4096);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;

    const patchOffsets: string[] = [];
    let headCount = 0;
    let abortedOnce = false;
    let heldChunk2 = false;
    let notifyChunk2Arrived!: () => void;
    const chunk2Arrived = new Promise<void>((resolve) => { notifyChunk2Arrived = resolve; });
    let releaseChunk2!: () => void;
    const chunk2Hold = new Promise<void>((resolve) => { releaseChunk2 = resolve; });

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
    const row = tray.getByRole('listitem').filter({ hasText: 'Resumed.bin' });
    const finishedRow = tray.getByRole('listitem').filter({ hasText: 'Finished.txt' });
    await page.getByLabel('Files to upload').setInputFiles({
      name: 'Finished.txt', mimeType: 'text/plain', buffer: Buffer.from('finished'),
    });
    await expect(finishedRow.getByText('Uploaded', { exact: true })).toBeVisible();

    await page.route((url) => url.pathname === '/api/v1/drive/items/upload'
      && url.searchParams.get('name') === 'Interrupted.txt', (route) => route.abort('failed'), { times: 1 });
    const smallFailure = tray.getByRole('listitem').filter({ hasText: 'Interrupted.txt' });
    await page.getByLabel('Files to upload').setInputFiles({
      name: 'Interrupted.txt', mimeType: 'text/plain', buffer: Buffer.from('interrupted'),
    });
    await expect(smallFailure.getByRole('button', { name: 'Retry Interrupted.txt', exact: true })).toBeVisible();

    const chooser = page.waitForEvent('filechooser');
    await (await driveMenuItem(page, 'Upload', 'Upload files')).click();
    await (await chooser).setFiles({ name: 'Resumed.bin', mimeType: 'application/octet-stream', buffer: payload });

    try {
      await expect(row.getByText('Failed', { exact: true })).toBeVisible();
      await tray.getByRole('button', { name: 'Clear finished', exact: true }).click();
      await expect(finishedRow).toHaveCount(0);
      await expect(smallFailure.getByRole('button', { name: 'Retry Interrupted.txt', exact: true })).toBeVisible();
      await smallFailure.getByRole('button', { name: 'Cancel Interrupted.txt', exact: true }).click();
      await expect(smallFailure.getByText('Canceled', { exact: true })).toBeVisible();
      await expect(tray.getByRole('button', { name: 'Activity & Uploads', exact: true })).toHaveAttribute('aria-expanded', 'true');
      await row.getByRole('button', { name: 'Retry Resumed.bin', exact: true }).click();

      await chunk2Arrived;
      await row.getByRole('button', { name: 'Pause Resumed.bin', exact: true }).click();
      await expect(row.getByText('Paused', { exact: true })).toBeVisible();
      await expect(row.getByRole('progressbar', { name: 'Upload progress for Resumed.bin' })).toHaveAttribute('value', '2048');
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
    const persisted = await readFile(join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'Reports', 'Resumed.bin'));
    expect(persisted.equals(payload)).toBe(true);
  });
});

test.describe('Notes and standalone Drive Markdown', () => {
  test.use({ driveSeed: admin });

  test('shows the protected Notes tree and persists nested navigation, pins, and view preferences', async ({ page, context, origin, dataDir }) => {
    const workspaceRoot = join(dataDir, 'storage', 'users', 'drive-smoke');
    const vault = join(workspaceRoot, 'Notes', 'Projects');
    await mkdir(join(vault, 'Ideas'), { recursive: true });
    await mkdir(join(vault, 'Ideas', '.obsidian'), { recursive: true });
    await writeFile(join(vault, 'Ideas', 'Alpha.md'), '# Alpha\n');
    const zuluContent = '---\nprivate: frontmatter\n---\n# Zulu\n\nAn **ordinary** note preview.\n';
    await writeFile(join(vault, 'Ideas', 'Zulu.md'), zuluContent);
    await writeFile(join(vault, 'Ideas', '.obsidian', 'Ignored.md'), '# Ignore me\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.goto('/notes');
    const tree = page.getByRole('navigation', { name: 'Note Folders' });
    await tree.getByRole('button', { name: 'Projects', exact: true }).click();
    await tree.getByRole('button', { name: 'Ideas', exact: true }).click();
    await expect(tree.getByRole('link', { name: 'Alpha', exact: true })).toBeVisible();
    await expect(tree.getByText('Ignored')).toHaveCount(0);

    await page.getByLabel('Sort notes').selectOption('name');
    await tree.getByRole('button', { name: 'Pin Zulu', exact: true }).click();
    await expect(tree.getByRole('link')).toHaveText(['Zulu', 'Alpha']);
    await page.getByLabel('Notes layout').selectOption('comfortable');
    await expect(page.getByRole('navigation', { name: 'Notes list' })).toBeVisible();
    await page.reload();
    await expect(page.getByLabel('Notes layout')).toHaveValue('comfortable');
    await expect(page.getByLabel('Sort notes')).toHaveValue('name');
    if (await tree.getByRole('button', { name: 'Projects', exact: true }).getAttribute('aria-expanded') === 'false') {
      await tree.getByRole('button', { name: 'Projects', exact: true }).click();
    }
    await tree.getByRole('button', { name: 'Ideas', exact: true }).click();
    const list = page.getByRole('navigation', { name: 'Notes list' });
    await expect(list.getByRole('button', { name: 'Unpin Zulu', exact: true })).toBeVisible();
    await expect(list.getByText('An ordinary note preview.')).toBeVisible();
    await expect(list.getByText('private: frontmatter')).toHaveCount(0);
    await list.getByRole('link', { name: 'Zulu', exact: false }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Projects/Ideas/Zulu.md');

    await page.getByRole('button', { name: 'Move note', exact: true }).click();
    const move = page.getByRole('dialog', { name: 'Move to folder' });
    await move.getByRole('button', { name: 'Notes', exact: true }).click();
    await move.getByRole('button', { name: 'Projects', exact: true }).click();
    await move.getByRole('button', { name: 'Move here', exact: true }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Projects/Zulu.md');
    const noteURL = page.url();
    expect(await readFile(join(vault, 'Zulu.md'), 'utf8')).toBe(zuluContent);

    await page.getByRole('button', { name: 'New subfolder' }).click();
    const newFolder = page.getByRole('dialog', { name: 'New folder' });
    await newFolder.getByLabel('Name').fill('Drafts');
    await newFolder.getByRole('button', { name: 'Create folder' }).click();
    const drafts = tree.getByRole('button', { name: 'Drafts', exact: true });
    await expect(drafts).toBeVisible();
    await tree.getByRole('button', { name: 'Ideas', exact: true }).click();
    await list.getByRole('link', { name: /^Alpha/ }).dragTo(drafts);
    await drafts.click();
    await expect(list.getByRole('link', { name: /^Alpha/ })).toBeVisible();
    expect(await readFile(join(vault, 'Drafts', 'Alpha.md'), 'utf8')).toBe('# Alpha\n');

    await page.goto('/drive');
    await page.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Notes', exact: true }).dblclick();
    await page.getByRole('table', { name: 'Notes list' }).getByRole('link', { name: 'Projects', exact: true }).dblclick();
    await page.getByRole('table', { name: 'Projects list' }).getByRole('link', { name: 'Zulu.md', exact: true }).dblclick();
    await expect(page).toHaveURL(noteURL);

  });

  test('searches registered Notes, filters by a tag, and reopens a matched note', async ({ page, context, origin, dataDir }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await writeFile(join(root, 'Map.md'), '---\ntitle: Café Map\n---\n# Ravines\n\nNeedleleaf near `<img src=x>`. #field/wood\n');
    await writeFile(join(root, 'Meadow.md'), 'More needleleaf. #field/meadow\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.goto('/notes');
    const search = page.getByRole('searchbox', { name: 'Search Notes', exact: true });
    await expect(search).toBeVisible();
    await page.keyboard.press('/');
    await expect(search).toBeFocused();
    await search.fill('needle');

    const results = page.getByRole('region', { name: 'Notes search results' });
    const map = results.getByRole('listitem').filter({ has: page.getByRole('link', { name: 'Café Map', exact: true }) });
    await expect(map).toContainText('Needleleaf near <img src=x>.');
    await expect(map.locator('mark')).toHaveText('Needleleaf');
    await expect(results.locator('img')).toHaveCount(0);
    await expect(results.getByRole('status')).toHaveText('2 results');

    await page.getByText('Tags', { exact: true }).click();
    await page.getByRole('button', { name: '#field/wood 1', exact: true }).click();
    await expect(results.getByRole('status')).toHaveText('1 result');
    await expect(results.getByRole('link', { name: 'Meadow', exact: true })).toHaveCount(0);
    await results.getByRole('combobox', { name: 'Sort results', exact: true }).selectOption('newest');
    await expect(page).toHaveURL(/sort=newest/);
    await map.getByRole('link').click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Map.md');
    await page.getByRole('link', { name: 'Back to search results' }).click();
    await expect(map).toBeVisible();
    await page.getByRole('button', { name: 'Remove tag #field/wood' }).click();
    await expect(results.getByRole('status')).toHaveText('2 results');
  });

  test('opens grouped Command Palette results in Notes and Drive', async ({ page, context, origin, dataDir }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    await writeFile(join(root, 'Notes', 'Ridgeline Log.md'), '# Ridgeline\n');
    await writeFile(join(root, 'Files', 'Reports', 'Ridgeline.txt'), 'Ridgeline file contents');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');
    await page.goto('/mail');
    await expect(page.getByTestId('workspace-shell')).toBeVisible();

    const palette = page.getByRole('dialog', { name: 'Search and commands' });
    const input = palette.getByRole('combobox');
    const notes = palette.getByRole('group', { name: 'Notes', exact: true });
    const drive = palette.getByRole('group', { name: 'Drive', exact: true });
    await page.keyboard.press('ControlOrMeta+k');
    await expect(input).toBeFocused();
    await input.fill('ridgeline');
    const note = notes.getByRole('option', { name: /Ridgeline Log/ });
    await expect(note).toBeVisible();
    await expect(drive.getByRole('option', { name: /Ridgeline\.txt/ })).toBeVisible();
    await expect(palette.getByRole('option', { name: /Ridgeline Log/ })).toHaveCount(1);
    await input.press('Enter');
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Ridgeline Log.md');

    await page.keyboard.press('ControlOrMeta+k');
    await input.fill('drive: ridgeline');
    await expect(notes).toHaveCount(0);
    await drive.getByRole('option', { name: /Ridgeline\.txt/ }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Ridgeline.txt', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Close preview' }).click();
    await expect(page.getByRole('heading', { name: 'Reports', exact: true })).toBeVisible();

    await page.keyboard.press('ControlOrMeta+k');
    await input.fill('Drive: file contents');
    await expect(drive.getByRole('option', { name: /Ridgeline\.txt/ })).toBeVisible();
    await drive.getByRole('option', { name: 'See all in Drive' }).click();
    await expect(page.getByRole('searchbox', { name: 'Search Drive', exact: true })).toHaveValue('file contents');
    await expect(page.getByRole('table', { name: 'Drive search results' }).getByRole('button', { name: 'Ridgeline.txt' })).toBeVisible();

    await page.keyboard.press('ControlOrMeta+k');
    await input.fill('drive: ridgeline');
    const paths: string[] = [];
    const recordNavigation = (frame: Frame) => {
      if (frame === page.mainFrame()) paths.push(new URL(frame.url()).pathname);
    };
    page.on('framenavigated', recordNavigation);
    await drive.getByRole('option', { name: /Ridgeline Log\.md/ }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Ridgeline Log.md');
    page.off('framenavigated', recordNavigation);
    expect(paths).toEqual([expect.stringMatching(/^\/notes\/itm_/)]);
  });

  test('keeps Command Palette search scoped when switching Workspaces', async ({ page, context, origin, dataDir }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    await writeFile(join(root, 'Files', 'Reports', 'Private Observatory.txt'), 'Same term in both Workspaces');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/admin/users', regularUser);
    await post(context, origin, '/notes', { name: 'Private Observatory.md', content: 'Admin note body' });
    await post(context, origin, '/drive/rescan');
    await page.goto('/mail');
    await expect(page.getByTestId('workspace-shell')).toBeVisible();

    const palette = page.getByRole('dialog', { name: 'Search and commands' });
    const input = palette.getByRole('combobox');
    const openSearch = async (q: string) => {
      await page.keyboard.press('ControlOrMeta+k');
      await expect(input).toBeFocused();
      await input.fill(q);
    };
    await openSearch('observatory');
    await expect(palette.getByRole('option', { name: /Private Observatory\.txt/ })).toBeVisible();
    await expect(palette.getByRole('group', { name: 'Notes', exact: true })
      .getByRole('option', { name: /Private Observatory/ })).toBeVisible();
    await input.press('Escape');

    await page.getByRole('button', { name: 'Profile menu' }).click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login/);
    await page.getByLabel('Email or username', { exact: true }).fill(regularUser.email);
    await page.getByLabel('Password', { exact: true }).fill(regularUser.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByTestId('workspace-shell')).toBeVisible();
    await post(context, origin, '/notes', { name: 'Public-facing log.md', content: 'An observatory is visible from here.' });

    await openSearch('observatory');
    await expect(palette.getByRole('option', { name: /Public-facing log/ })).toBeVisible();
    await expect(palette.getByRole('option', { name: /Private Observatory/ })).toHaveCount(0);
    await input.fill('notes: observatory');
    await expect(palette.getByRole('group', { name: 'Drive', exact: true })).toHaveCount(0);
    await palette.getByRole('option', { name: 'See all in Notes' }).click();
    await expect(page.getByRole('searchbox', { name: 'Search Notes', exact: true })).toHaveValue('observatory');
    await expect(page.getByRole('region', { name: 'Notes search results' })
      .getByRole('link', { name: 'Public-facing log' })).toBeVisible();

    await openSearch('> keyboard');
    await expect(palette.getByRole('option')).toHaveCount(1);
    await input.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible();
  });

  test('edits Properties without changing unrelated bytes and navigates by tag and heading', async ({ page, context, origin, dataDir }) => {
    const workspaceRoot = join(dataDir, 'storage', 'users', 'drive-smoke');
    const notePath = join(workspaceRoot, 'Notes', 'Field Notes.md');
    const source = '\uFEFF---\r\ntitle: "Original" # keep title comment\r\n' +
      "tags: ['garden/trees', 'garden/herbs'] # keep tag comment\r\n" +
      'aliases:\r\n  - \u0027Old name\u0027 # keep alias comment\r\n' +
      'untouched: {nested: true}\r\nfeature: true\r\nvisits: 2\r\n---\r\n' +
      '# Start\r\n\r\nText with #garden/trees.\n\r\n' +
      'Second Section\r\n--------------\r\n\r\n```md\r\n# Not a heading\r\n```\r\n';
    await writeFile(notePath, source);
    await writeFile(join(workspaceRoot, 'Notes', 'Other.md'), '# Other\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.goto('/notes');
    await page.getByText('Tags', { exact: true }).click();
    await page.getByRole('button', { name: '#garden 1', exact: true }).click();
    const results = page.getByRole('region', { name: 'Notes search results' });
    await expect(results.getByRole('link', { name: 'Other' })).toHaveCount(0);
    await results.getByRole('link', { name: 'Original', exact: true }).click();

    const editor = page.getByRole('textbox', { name: 'Note editor' });
    await editor.focus();
    await editor.press('Backspace');

    await page.getByText('Properties (6)', { exact: true }).click();
    await page.getByLabel('title', { exact: true }).fill('Revised: field notes');
    await page.getByLabel('tags item 2', { exact: true }).fill('garden/flowers');
    await page.getByLabel('aliases item 1', { exact: true }).fill("Today's name");
    await page.getByRole('button', { name: 'Apply properties' }).click();

    const expected = source.replace('"Original"', '"Revised: field notes"')
      .replace("'garden/herbs'", "'garden/flowers'").replace("'Old name'", "'Today''s name'");
    await expect.poll(() => readFile(notePath, 'utf8')).toBe(expected);
    await expect(page.getByRole('button', { name: '#garden/flowers 1' })).toBeVisible();
    await expect(page.getByRole('button', { name: '#garden/herbs 1' })).toHaveCount(0);
    await page.getByText('Outline & links', { exact: true }).click();
    await expect(page.getByRole('button', { name: 'Not a heading' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Second Section', exact: true }).click();
    await expect(editor).toBeFocused();
    const selectedLine = await editor.evaluate((element) => {
      const selection = element.ownerDocument.getSelection();
      return selection?.anchorNode?.parentElement?.closest('.cm-line')?.textContent;
    });
    expect(selectedLine?.trim()).toBe('Second Section');

    await page.getByRole('button', { name: 'Edit raw YAML' }).click();
    await expect(page.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(editor).toBeFocused();
  });

  test('suggests existing property spelling and searches frontmatter', async ({ page, context, origin, dataDir }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    const source = '---\nnested: {keep: true} # preserve\n---\nBody stays.\n';
    const target = join(root, 'Target.md');
    await writeFile(target, source);
    await writeFile(join(root, 'Template.md'), '---\nReviewStatus: published\ntags: [work, draft]\n---\n');
    await writeFile(join(root, 'Decoy.md'), 'reviewstatus = draft\n');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.goto('/notes');
    await page.getByRole('link', { name: 'Target', exact: true }).click();
    await page.getByText('Properties (1)', { exact: true }).click();
    const name = page.getByLabel('Property name');
    const value = page.getByLabel('Property value');
    await name.fill('reviewstatus');
    await expect.poll(() => name.evaluate((input: HTMLInputElement) =>
      Array.from(input.list?.options ?? [], (option) => option.value))).toEqual(['ReviewStatus']);
    await value.fill('draft');
    await page.getByRole('button', { name: 'Apply properties' }).click();
    const expected = source.replace('---\nBody', 'ReviewStatus: draft\n---\nBody');
    await expect.poll(() => readFile(target, 'utf8')).toBe(expected);

    await name.fill('CustomField');
    await value.fill('frontmatteronly');
    await page.getByRole('button', { name: 'Apply properties' }).click();
    await expect.poll(() => readFile(target, 'utf8')).toBe(expected.replace('---\nBody', 'CustomField: frontmatteronly\n---\nBody'));

    await page.goto('/notes');
    const search = page.getByRole('searchbox', { name: 'Search Notes' });
    const results = page.getByRole('region', { name: 'Notes search results' });
    for (const [query, title] of [
      ['customfield', 'Target'], ['frontmatteronly', 'Target'],
      ['reviewstatus = draft', 'Target'], ['tags = draft', 'Template'],
    ] as const) {
      await search.fill(query);
      await search.press('Enter');
      await expect(results.getByRole('link')).toHaveText([title]);
    }
  });

  test('captures Untitled notes, edits Styled/Raw with shortcuts safe, handles 412 conflict, and routes Drive Markdown', async ({ page, context, origin, dataDir }) => {
    const workspaceRoot = join(dataDir, 'storage', 'users', 'drive-smoke');
    await mkdir(join(workspaceRoot, 'Notes', '.obsidian', 'plugins'), { recursive: true });
    await writeFile(join(workspaceRoot, 'Notes', '.obsidian', 'plugins', 'ignored.md'), '# Hidden Obsidian Plugin\n');
    await writeFile(join(workspaceRoot, 'Notes', '.hidden.md'), '# Hidden Dotfile\n');
    await writeFile(
      join(workspaceRoot, 'Notes', 'Fixture.md'),
      '---\r\ntitle: "Seed" # keep comment\r\n---\r\n\r\n# Seed Heading\r\n\r\n' +
        Array.from({ length: 70 }, (_, i) => `Line ${i + 1} with _underscore_ and *asterisk*`).join('\r\n') +
        '\r\n',
    );
    await writeFile(join(workspaceRoot, 'Files', 'README.md'), '# Standalone Drive Doc\n\nUntouched *line*.\n');

    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    // Trigger a Drive rescan so the files written after bootstrap are indexed immediately.
    await post(context, origin, '/drive/rescan');

    // 1. Notes view applies discovery exclusions and immediately captures numbered Untitled notes.
    await page.goto('/notes');
    const notesList = page.getByTestId('notes-list');
    await expect(notesList.getByRole('link', { name: 'Fixture' })).toBeVisible();
    await expect(notesList.getByText('ignored')).toHaveCount(0);
    await expect(notesList.getByText('.hidden')).toHaveCount(0);

    await page.getByTestId('new-note-button').click();
    const titleInput = page.getByTestId('note-title-input');
    await expect(titleInput).toHaveValue('Untitled');
    await expect(titleInput).toBeFocused();
    await expect(page).toHaveURL(/\/notes\/itm_/);

    // Inline rename updates filename without rewriting body bytes, and next New note creates Untitled 2.
    await titleInput.fill('Quick Capture');
    await titleInput.press('Enter');
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Quick Capture.md');
    await expect(notesList.getByRole('link', { name: 'Quick Capture' })).toBeVisible();

    await page.getByTestId('new-note-button').click();
    await expect(titleInput).toHaveValue('Untitled');
    await page.getByTestId('new-note-button').click();
    await expect(titleInput).toHaveValue('Untitled 2');
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Untitled 2.md');

    // 2. Global single-key shortcuts stay out of CodeMirror input while editing.
    const editorContent = page.locator('.cm-content');
    await editorContent.click();
    await page.keyboard.type('? [ \\ / i g d');
    await expect(page.getByTestId('shortcut-guide')).toHaveCount(0);
    await expect(page.getByTestId('pillar-sidebar')).toBeVisible();
    await expect(page).toHaveURL(/\/notes\/itm_/);
    await expect(page.getByTestId('note-save-status')).toHaveText('Saved', { timeout: 5_000 });
    expect(await readFile(join(workspaceRoot, 'Notes', 'Untitled 2.md'), 'utf8')).toBe('? [ \\ / i g d');

    // 3. Styled/Raw switching preserves cursor, selection, scroll, undo, and untouched CRLF bytes.
    await notesList.getByRole('link', { name: 'Fixture' }).click();
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Fixture.md');
    await expect(editorContent).toContainText('Seed Heading');

    await editorContent.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' EDIT');
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('Shift+ArrowLeft');
    }
    expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('EDIT');

    const scroller = page.locator('.cm-scroller');
    await scroller.evaluate((el) => { el.scrollTop = 260; });
    const scrollBefore = await scroller.evaluate((el) => el.scrollTop);
    expect(scrollBefore).toBeGreaterThan(100);

    const rawButton = page.getByRole('button', { name: 'Raw', exact: true });
    const styledButton = page.getByRole('button', { name: 'Styled', exact: true });
    await rawButton.click();
    await expect(rawButton).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('markdown-editor')).toHaveAttribute('data-mode', 'raw');
    expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('EDIT');
    const scrollInRaw = await scroller.evaluate((el) => el.scrollTop);
    expect(scrollInRaw).toBeGreaterThan(150);
    expect(Math.abs(scrollInRaw - scrollBefore)).toBeLessThanOrEqual(48);

    // Undo after switching from Styled -> Raw reverts the edit cleanly and preserves untouched CRLF bytes.
    await editorContent.focus();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(editorContent).not.toContainText('EDIT');
    await styledButton.click();
    await expect(styledButton).toHaveAttribute('aria-pressed', 'true');
    await expect(editorContent).not.toContainText('EDIT');
    const scrollBackInStyled = await scroller.evaluate((el) => el.scrollTop);
    expect(scrollBackInStyled).toBeGreaterThan(150);

    // 4. Real external-edit 412 conflict pauses autosave, preserves external bytes, supports Copy + Reload latest.
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    const fixtureDiskPath = join(workspaceRoot, 'Notes', 'Fixture.md');
    const externalText = '---\r\ntitle: "External Edit" # keep comment\r\n---\r\n\r\nExternal disk version wins.\r\n';
    // Hold the browser write until the external edit is in place, then let the
    // compiled server evaluate the original If-Match.
    await page.route('**/api/v1/notes/itm_*', async (route) => {
      if (route.request().method() === 'PUT') await writeFile(fixtureDiskPath, externalText);
      await route.continue();
    });
    const staleSave = page.waitForResponse((response) => response.request().method() === 'PUT' &&
      response.url().includes('/api/v1/notes/') && response.status() === 412);
    await editorContent.click();
    await page.keyboard.type('Unsaved browser text');
    const conflictBanner = page.getByTestId('note-conflict-banner');
    await expect(conflictBanner).toBeVisible({ timeout: 5_000 });
    await staleSave;
    await page.unroute('**/api/v1/notes/itm_*');
    await expect(page.getByTestId('note-save-status')).toHaveText('Autosave paused');
    expect(await readFile(fixtureDiskPath, 'utf8')).toBe(externalText);
    await conflictBanner.getByText('Compare changes', { exact: true }).click();
    await expect(conflictBanner.getByText(/External disk version wins/)).toBeVisible();
    await expect(conflictBanner.getByText(/Unsaved browser text/)).toBeVisible();

    await conflictBanner.getByRole('button', { name: 'Copy unsaved text' }).click();
    await expect(conflictBanner.getByRole('status')).toHaveText(/Copied/);
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toContain('Unsaved browser text');

    await conflictBanner.getByRole('button', { name: 'Reload latest' }).click();
    const confirmDialog = page.getByTestId('reload-latest-dialog');
    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await confirmDialog.getByRole('button', { name: 'Discard and reload' }).click();
    await expect(conflictBanner).toHaveCount(0);
    await expect(editorContent).toContainText('External disk version wins.');

    // 5. Drive routes Notes/ Markdown to /notes/<id> and standalone Files/README.md in-place in Drive.
    await page.goto('/drive');
    const allFiles = page.getByRole('table', { name: 'Drive list' });
    await allFiles.getByRole('link', { name: 'Notes', exact: true }).dblclick();
    const notesTable = page.getByRole('table', { name: 'Notes list' });
    const fixtureLink = notesTable.getByRole('link', { name: 'Fixture.md', exact: true });
    const fixtureHref = await fixtureLink.getAttribute('href');
    expect(fixtureHref).toMatch(/^\/notes\/itm_/);
    await fixtureLink.dblclick();
    await expect(page).toHaveURL(origin + fixtureHref!);
    await expect(page.getByTestId('note-path')).toHaveText('Notes/Fixture.md');

    await page.goto('/drive');
    await page.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Files', exact: true }).dblclick();
    const filesTable = page.getByRole('table', { name: 'Files list' });
    await filesTable.getByRole('link', { name: 'README.md', exact: true }).dblclick();
    await expect(page).toHaveURL(/\/drive\?.*file=itm_/);
    await expect(page.getByTestId('note-path')).toHaveText('Files/README.md');
    await expect(editorContent).toContainText('Standalone Drive Doc');
    await editorContent.click();
    await page.keyboard.press('End');
    await page.keyboard.type('/');
    await expect(editorContent).toBeFocused();
    await expect(editorContent).toContainText('/');
    await expect(page.getByTestId('note-save-status')).toHaveText('Saved', { timeout: 5_000 });
    await page.getByRole('link', { name: 'Back to folder' }).click();
    await page.getByRole('heading', { name: 'Files', exact: true }).focus();
    await page.keyboard.press('/');
    await expect(page.getByRole('searchbox', { name: 'Search Drive', exact: true })).toBeFocused();
  });

  test('follows an external Markdown move and recovers a disconnected draft', async ({ page, context, origin, dataDir }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const note = await post<components['schemas']['NoteDocument']>(context, origin, '/notes', {
      name: 'Recovery.md', content: '\uFEFFfirst\r\n[[Keep|alias]]',
    });
    await page.goto('/notes/' + note.id);
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    await expect(editor).toContainText('first');
    await page.getByRole('button', { name: 'Raw', exact: true }).click();
    await editor.focus();

    const original = join(root, 'Notes', 'Recovery.md');
    const external = '\uFEFFexternal\r\n[[Keep|alias]]';
    await writeFile(original, external);
    await post(context, origin, '/drive/rescan');
    await expect(editor).toContainText('external');
    await expect(editor).toBeFocused();
    await expect(page.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');

    const moved = join(root, 'Files', 'Moved.md');
    await rename(original, moved);
    await post(context, origin, '/drive/rescan');
    await expect(page.getByTestId('note-path')).toHaveText('Files/Moved.md');
    await expect(page).toHaveURL(new RegExp('/drive\\?.*file=' + note.id));
    await expect(page.getByTestId('note-title-input')).toHaveValue('Moved');
    const originalURL = page.url();

    // Fail only the browser's API transport. The compiled Instance stays live
    // so an external tool can continue writing.
    const disconnect = (route: import('@playwright/test').Route) => route.abort('internetdisconnected');
    await page.route('**/api/v1/notes/itm_*', disconnect);
    await page.getByRole('button', { name: 'Raw', exact: true }).click();
    await editor.press('ControlOrMeta+End');
    await page.keyboard.insertText(' DRAFT');
    await expect(page.getByTestId('note-save-status')).toHaveText(/saved locally/i);
    expect(await readFile(moved, 'utf8')).toBe(external);
    await writeFile(moved, 'a newer external version\r\n');
    await page.unroute('**/api/v1/notes/itm_*', disconnect);
    await page.reload();
    await expect(editor).toContainText('DRAFT');
    const conflict = page.getByTestId('note-conflict-banner');
    await expect(conflict).toBeVisible();
    await conflict.getByRole('button', { name: 'Save as Conflict Copy', exact: true }).click();
    await expect(conflict).toHaveCount(0);
    const names = await readdir(join(root, 'Files'));
    const copied = names.find((name) => /^Moved \(conflict .+\)\.md$/.test(name));
    expect(copied).toBeDefined();
    expect(await readFile(join(root, 'Files', copied!), 'utf8')).toBe(external + ' DRAFT');
    expect(await readFile(moved, 'utf8')).toBe('a newer external version\r\n');
    await page.goto(originalURL);
    await expect(editor).toContainText('a newer external version');
    await expect(conflict).toHaveCount(0);

    // A disconnect with no intervening write resumes against the live ETag.
    await page.route('**/api/v1/notes/itm_*', disconnect);
    await editor.press('ControlOrMeta+End');
    await page.keyboard.insertText('Resume automatically');
    await expect(page.getByTestId('note-save-status')).toHaveText(/saved locally/i);
    await page.unroute('**/api/v1/notes/itm_*', disconnect);
    await expect.poll(() => readFile(moved, 'utf8')).toBe('a newer external version\r\nResume automatically');
    await expect(conflict).toHaveCount(0);
    await expect(page.getByTestId('note-save-status')).toHaveText('Saved');
    await writeFile(moved, 'external write after the draft saved\r\n');
    await page.reload();
    await expect(editor).toContainText('external write after the draft saved');
    await expect(conflict).toHaveCount(0);

    // The server can commit the first save while the browser loses its response.
    // Keep a later edit from the same buffer across revalidation.
    let rejectedResponse = false;
    const lostResponse = async (route: import('@playwright/test').Route) => {
      if (route.request().method() !== 'PUT') return route.continue();
      if (!rejectedResponse) {
        rejectedResponse = true;
        await expect(await route.fetch()).toBeOK();
      }
      await route.abort('connectionreset');
    };
    await page.route('**/api/v1/notes/' + note.id, lostResponse);
    await editor.press('ControlOrMeta+End');
    await page.keyboard.insertText('Committed');
    await expect(page.getByTestId('note-save-status')).toHaveText(/saved locally/i);
    await expect.poll(() => readFile(moved, 'utf8')).toContain('Committed');
    await page.keyboard.insertText(' then edited again');
    await page.unroute('**/api/v1/notes/' + note.id, lostResponse);
    await expect.poll(() => readFile(moved, 'utf8')).toBe('external write after the draft saved\r\nCommitted then edited again');
    await expect(conflict).toHaveCount(0);
  });

  test('requires approval of the current overwrite version and recovers a deleted Note safely', async ({ page, context, origin, dataDir }) => {
    const root = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const note = await post<components['schemas']['NoteDocument']>(context, origin, '/notes', {
      name: 'Overwrite.md', content: 'initial\n',
    });
    const disk = join(root, 'Overwrite.md');
    await page.goto('/notes/' + note.id);
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    await expect(editor).toContainText('initial');

    const editBeforeSave = async (route: import('@playwright/test').Route) => {
      if (route.request().method() === 'PUT') await writeFile(disk, 'second version\n');
      await route.continue();
    };
    const noteEndpoint = '**/api/v1/notes/' + note.id;
    await page.route(noteEndpoint, editBeforeSave);
    await editor.press('ControlOrMeta+End');
    await page.keyboard.insertText('unsaved draft');
    const banner = page.getByTestId('note-conflict-banner');
    const overwrite = banner.getByRole('button', { name: 'Overwrite', exact: true });
    await expect(overwrite).toBeEnabled();
    await page.unroute(noteEndpoint, editBeforeSave);
    await overwrite.click();
    const confirmation = page.getByRole('dialog', { name: 'Overwrite the version in storage?' });
    await expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await writeFile(disk, 'third version\n');
    const staleOverwrite = page.waitForResponse((response) => response.url().endsWith('/notes/' + note.id) &&
      response.request().method() === 'PUT' && response.status() === 412);
    await confirmation.getByRole('button', { name: 'Overwrite version in storage' }).click();
    await staleOverwrite;
    await expect(overwrite).toBeEnabled();
    expect(await readFile(disk, 'utf8')).toBe('third version\n');
    await overwrite.click();
    await confirmation.getByRole('button', { name: 'Overwrite version in storage' }).click();
    await expect(banner).toHaveCount(0);
    await expect.poll(() => readFile(disk, 'utf8')).toBe('initial\nunsaved draft');

    const deleteBeforeSave = async (route: import('@playwright/test').Route) => {
      if (route.request().method() === 'PUT') await rm(disk);
      await route.continue();
    };
    await page.route(noteEndpoint, deleteBeforeSave);
    await editor.press('ControlOrMeta+End');
    await page.keyboard.insertText(' after deletion');
    const deleted = page.getByTestId('note-deleted-banner');
    await expect(deleted).toBeVisible();
    await page.unroute(noteEndpoint, deleteBeforeSave);
    await deleted.getByRole('button', { name: 'Recreate file' }).click();
    await expect(deleted).toHaveCount(0);
    await expect(page).not.toHaveURL(origin + '/notes/' + note.id);
    expect(await readFile(disk, 'utf8')).toBe('initial\nunsaved draft after deletion');
  });

  test('keeps recovery drafts independent when a tab is copied and clears them on sign-out', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const note = await post<components['schemas']['NoteDocument']>(context, origin, '/notes', {
      name: 'Private draft.md', content: 'Version in storage\n',
    });
    const path = '/notes/' + note.id;
    const endpoint = '**/api/v1/notes/' + note.id;
    const disconnect = (route: import('@playwright/test').Route) => route.abort('internetdisconnected');
    await page.goto(path);
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    await expect(editor).toContainText('Version in storage');
    await page.route(endpoint, disconnect);
    await editor.press('ControlOrMeta+End');
    await page.keyboard.insertText('Private text from first tab');
    await expect(page.getByTestId('note-save-status')).toHaveText(/saved locally/i);

    // A popup with an opener clones the first tab's sessionStorage.
    await page.evaluate(() => sessionStorage.setItem('duplicate-tab-fixture', 'copied'));
    const opening = page.waitForEvent('popup');
    await page.evaluate((url) => { window.open(url, '_blank'); }, path);
    const second = await opening;
    const secondEditor = second.getByRole('textbox', { name: 'Note editor' });
    await expect(secondEditor).toHaveText('Version in storage');
    expect(await second.evaluate(() => sessionStorage.getItem('duplicate-tab-fixture'))).toBe('copied');
    await second.route(endpoint, disconnect);
    await secondEditor.press('ControlOrMeta+End');
    await second.keyboard.insertText('Independent text in second tab');
    await expect(second.getByTestId('note-save-status')).toHaveText(/saved locally/i);
    await expect(editor).toContainText('Private text from first tab');

    await page.getByRole('button', { name: 'Profile menu' }).click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login/);
    await expect(second).toHaveURL(/\/login/);
    await page.unroute(endpoint, disconnect);
    await second.unroute(endpoint, disconnect);
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto(path);
    await expect(editor).toHaveText('Version in storage');
    await second.goto(path);
    await expect(secondEditor).toHaveText('Version in storage');
  });
});

test.describe('Read-only Share Links', () => {
  test.use({ driveSeed: admin });

  test('Admin caps and revokes another User’s Share Links without viewing their files', async ({ page, context, browser, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/admin/users', regularUser);
    await page.goto('/admin/general');
    const hours = page.getByLabel('Maximum Share Link lifetime (hours)', { exact: true });
    await expect(hours).toBeVisible();
    await hours.fill('2');
    await page.getByRole('button', { name: 'Save general settings' }).click();
    await expect(page.getByText('General settings saved.')).toBeVisible();

    const ownerContext = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
    try {
      await post(ownerContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });
      const owner = await ownerContext.newPage();
      await owner.goto('/drive');
      await owner.getByLabel('Files to upload').setInputFiles({
        name: 'Private governance note.md',
        mimeType: 'text/markdown',
        buffer: Buffer.from('# Private governance title\n\nPrivate governance contents'),
      });
      const list = owner.getByRole('table', { name: 'Drive list' });
      await list.getByRole('checkbox', { name: 'Select Private governance note.md', exact: true }).check();
      await owner.getByRole('button', { name: 'Share', exact: true }).click();
      const shareDialog = owner.getByTestId('drive-share-dialog');
      await expect(shareDialog.getByLabel('Expiration')).toHaveValue('never');
      await expect(shareDialog.getByRole('option', { name: 'Instance maximum (2 hours)' })).toBeAttached();
      await shareDialog.getByLabel('Link name (optional)').fill('Owner-only link label');
      await shareDialog.getByRole('button', { name: 'Create Share Link', exact: true }).click();
      const shareRow = shareDialog.getByTestId('share-link-row').filter({ hasText: 'Owner-only link label' });
      await expect(shareRow).toContainText('Expires');
      const url = new URL((await shareRow.locator('code').textContent())!.trim());
      const download = '/api/v1/public/shares/' + url.pathname.slice(3) + '/download';
      expect((await page.request.get(download)).status()).toBe(200);

      await page.goto('/admin');
      const user = page.getByTestId('admin-user-row').filter({ hasText: regularUser.email });
      await user.getByRole('button', { name: 'Revoke all Share Links', exact: true }).click();
      const confirmation = page.getByRole('dialog', { name: 'Revoke all Share Links?' });
      await expect(confirmation.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
      await confirmation.getByRole('button', { name: 'Revoke all Share Links', exact: true }).click();
      await expect(user.getByRole('status')).toHaveText('Share Links revoked.');
      expect((await page.request.get(download)).status()).toBe(404);
      await expect(shareRow).toContainText('Revoked');
      await expect(page.locator('main')).not.toContainText(/Private governance|Owner-only link label/);
      await expect(page.locator('main')).not.toContainText(url.pathname);
    } finally {
      await ownerContext.close();
    }
  });

  test('recipients read an isolated Note and preview shared PDF and video over byte ranges', async ({ context, browser, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    const note = [
      '# Field notes',
      '',
      'Shared **read-only** text.',
      '',
      '[Other note](Sibling.md) and [[Sibling|Related note]].',
      '',
      '![Private picture](private-card.png)',
      '',
      '![[private-card.png]]',
      '',
      '![External picture](https://example.test/remote.png)',
      '',
      '<script>document.body.dataset.rawMarkdown = "executed"</script>',
      '',
      '<img src="private-card.png" alt="Raw HTML image">',
    ].join('\n');
    await writeFile(join(root, 'Notes', 'Shared.md'), note);
    const pdf = previewPDF();
    await writeFile(join(root, 'Notes', 'Shared.pdf'), pdf);
    await writeFile(join(root, 'Notes', 'Shared.webm'), await readFile(new URL('../../testdata/previews/seek.webm', import.meta.url)));
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGMQb7sIQQxwFgBRgAiV5c0rZAAAAABJRU5ErkJggg==', 'base64');
    await writeFile(join(root, 'Notes', 'Shared.png'), Buffer.concat([png, Buffer.alloc(10_000_001)]));

    async function driveItems(parent?: string): Promise<components['schemas']['Item'][]> {
      const res = await context.request.get(origin + '/api/v1/drive/items' + (parent ? '?parent_id=' + parent : ''));
      await expect(res).toBeOK();
      return (await res.json()).items;
    }
    const folder = (await driveItems()).find((item) => item.name === 'Notes')!;
    await expect.poll(async () => (await driveItems(folder.id)).map(({ name }) => name)).toEqual(expect.arrayContaining(['Shared.md', 'Shared.pdf', 'Shared.webm', 'Shared.png']));
    const items = await driveItems(folder.id);
    const password = 'private note passphrase';
    const shareNote = await post<components['schemas']['ShareLink']>(context, origin, '/shares', {
      item_id: items.find((item) => item.name === 'Shared.md')!.id, password,
    });
    const sharePDF = await post<components['schemas']['ShareLink']>(context, origin, '/shares', {
      item_id: items.find((item) => item.name === 'Shared.pdf')!.id,
    });

    const shareVideo = await post<components['schemas']['ShareLink']>(context, origin, '/shares', {
      item_id: items.find((item) => item.name === 'Shared.webm')!.id,
    });

    const sharePhoto = await post<components['schemas']['ShareLink']>(context, origin, '/shares', {
      item_id: items.find((item) => item.name === 'Shared.png')!.id,
    });

    const anon = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
    try {
      const externalRequests = await blockExternalRequests(anon, origin);
      const recipient = await anon.newPage();
      const requests: string[] = [];
      recipient.on('request', (req) => requests.push(new URL(req.url()).pathname));
      const notePage = new URL(shareNote.url!).pathname;
      const noteAPI = '/api/v1/public/shares/' + notePage.slice(3);
      const shell = await recipient.goto(notePage);
      expect(await shell?.text()).not.toContain('Field notes');
      await expect(recipient.getByRole('heading', { name: 'Unlock Share Link' })).toBeVisible();
      expect(requests.filter((path) => path.startsWith(noteAPI + '/'))).toEqual([]);
      await recipient.getByLabel('Password', { exact: true }).fill(password);
      await recipient.getByRole('button', { name: 'Unlock' }).click();
      const rendered = recipient.getByRole('article', { name: 'Shared Markdown' });
      await expect(rendered.getByRole('heading', { name: 'Field notes', exact: true })).toBeVisible();
      await expect(rendered.locator('strong')).toHaveText('read-only');
      await expect(rendered.getByText('Other note', { exact: true })).toBeVisible();
      await expect(rendered.getByText('Related note', { exact: true })).toBeVisible();
      await expect(rendered.getByText(/Attachment unavailable/)).toHaveCount(3);
      await expect(rendered.locator('a[href], img, script, iframe, [contenteditable]')).toHaveCount(0);
      await expect(recipient.locator('body')).not.toHaveAttribute('data-raw-markdown');
      expect(requests.filter((path) => /private-card|Sibling|\/api\/v1\/drive/.test(path))).toEqual([]);
      expect(externalRequests).toEqual([]);

      const revoked = await context.request.delete(origin + '/api/v1/shares/' + shareNote.id, { headers: { Origin: origin } });
      expect(revoked.status()).toBe(204);
      expect((await anon.request.get(noteAPI + '/content')).status()).toBe(404);
      await recipient.reload();
      await expect(recipient.getByRole('heading', { name: 'This link is no longer available' })).toBeVisible();
      await expect(rendered).toHaveCount(0);

      const pdfPage = new URL(sharePDF.url!).pathname;
      const range = recipient.waitForResponse((res) => res.url().includes('/public/shares/' + pdfPage.slice(3) + '/content') && res.status() === 206);
      await recipient.goto(pdfPage);
      expect(Number((await range).headers()['content-length'])).toBeLessThan(pdf.length);
      await expect(recipient.getByRole('img', { name: 'PDF page 1', exact: true })).toBeVisible();
      await recipient.getByRole('button', { name: 'Next page' }).click();
      await expect(recipient.getByText('Page 2 of 2', { exact: true })).toBeVisible();

      const videoPage = new URL(shareVideo.url!).pathname;
      const videoRange = recipient.waitForResponse((res) => res.url().includes('/public/shares/' + videoPage.slice(3) + '/content') && res.status() === 206);
      await recipient.goto(videoPage);
      const videoBytes = await videoRange;
      expect(new URL(videoBytes.url()).searchParams.get('version')).toBe(videoBytes.headers()['etag']);
      const player = recipient.getByLabel('Video player for Shared.webm');
      await expect.poll(() => player.evaluate((el: HTMLMediaElement) => el.seekable.length)).toBe(1);
      expect(await player.evaluate(async (el: HTMLMediaElement) => {
        const sought = new Promise<void>((resolve) => el.addEventListener('seeked', () => resolve(), { once: true }));
        el.currentTime = 4;
        await sought;
        return el.currentTime;
      })).toBeCloseTo(4);

      const photoPage = new URL(sharePhoto.url!).pathname;
      const display = recipient.waitForResponse((res) => res.url().includes('/public/shares/' + photoPage.slice(3) + '/preview') && res.status() === 200);
      await recipient.goto(photoPage);
      expect((await display).headers()['content-type']).toBe('image/webp');
      const image = recipient.getByRole('img', { name: 'Shared.png', exact: true });
      await expect(image).toHaveAttribute('src', /^blob:/);
      await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(3);
      expect(externalRequests).toEqual([]);
    } finally {
      await anon.close();
    }
  });

  test('recipient browses a protected folder and resolves only scoped Note assets', async ({ page, context, browser, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const root = join(dataDir, 'storage', 'users', 'drive-smoke');
    await mkdir(join(root, 'Notes', 'Field trip'));
    await mkdir(join(root, 'Notes', 'Attachments'));
    await writeFile(join(root, 'Notes', 'Field trip', 'Journal.md'), [
      '# A shared journal',
      '![Permit](../Attachments/permit.png)',
      '![[PERMIT.PNG|Permit wiki embed]]',
      '[Travel plan](../Plan.md)',
      '[[Plan|Wiki itinerary]]',
      '[[Meeting 2024.01.05]]',
      '[Missing](../missing.md)',
      '![Outside image](../../Files/private.png)',
      '![Hidden image](../.hidden.png)',
      '![Remote](https://example.test/remote.png)',
    ].join('\n\n'));
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU/8AAAAASUVORK5CYII=', 'base64');
    await writeFile(join(root, 'Notes', 'Attachments', 'permit.png'), png);
    const largePhoto = 'Large & bright.png';
    const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGMQb7sIQQxwFgBRgAiV5c0rZAAAAABJRU5ErkJggg==', 'base64');
    await writeFile(join(root, 'Notes', largePhoto), Buffer.concat([photo, Buffer.alloc(10_000_001)]));
    await writeFile(join(root, 'Notes', '.hidden.png'), png);
    await writeFile(join(root, 'Files', 'private.png'), png);
    await writeFile(join(root, 'Notes', 'Plan.md'), '# Route plan');
    await writeFile(join(root, 'Notes', 'Meeting 2024.01.05.md'), '# Meeting');
    await writeFile(join(root, 'Notes', 'Supplies.txt'), 'Pack water');
    await writeFile(join(root, 'Notes', 'Équipement Straße.txt'), 'Pack water');

    await page.goto('/drive');
    await page.getByRole('checkbox', { name: 'Select Notes', exact: true }).check();
    await page.getByRole('button', { name: 'Share', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Share Notes' });
    await dialog.getByLabel('Password (optional)', { exact: true }).fill('folder recipient password');
    await dialog.getByRole('button', { name: 'Create Share Link', exact: true }).click();
    const link = dialog.getByTestId('share-link-row').locator('code');
    await expect(link).toHaveText(/\/s\/[A-Za-z0-9_-]{22}$/);

    const anon = await browser.newContext({ baseURL: origin, serviceWorkers: 'block', acceptDownloads: true });
    try {
      const externalRequests = await blockExternalRequests(anon, origin);
      const listingRequests: URL[] = [];
      await anon.route(/\/entries(?:\?|$)/, async (route) => {
        const url = new URL(route.request().url());
        listingRequests.push(new URL(route.request().url()));
        url.searchParams.set('limit', '2');
        await route.continue({ url: url.href });
      });
      const recipient = await anon.newPage();
      await recipient.goto(new URL((await link.textContent())!.trim()).pathname);
      await recipient.getByLabel('Password', { exact: true }).fill('folder recipient password');
      await recipient.getByRole('button', { name: 'Unlock' }).click();

      const filter = recipient.getByLabel('Filter by filename');
      const loadMore = recipient.getByRole('button', { name: 'Load more' });
      await expect(loadMore).toBeVisible();
      const initialRequests = listingRequests.length;
      await filter.fill('e\u0301QUIPEMENT STRASSE');
      await expect(recipient.getByText('No filenames match in loaded entries. Load more to keep searching.')).toBeVisible();
      expect(listingRequests).toHaveLength(initialRequests);
      const match = recipient.getByRole('link', { name: 'Équipement Straße.txt', exact: true });
      while (await loadMore.isVisible()) {
        const nextPage = recipient.waitForResponse((response) => new URL(response.url()).searchParams.has('cursor'));
        await loadMore.click();
        await nextPage;
        await expect(loadMore.and(recipient.locator(':disabled'))).toHaveCount(0);
      }
      await expect(match).toBeVisible();
      await expect(recipient.getByRole('link', { name: 'Plan.md', exact: true })).toHaveCount(0);
      const pagedRequests = listingRequests.length;
      await filter.clear();
      await expect(recipient.getByRole('link', { name: 'Supplies.txt', exact: true })).toBeVisible();
      expect(listingRequests).toHaveLength(pagedRequests);
      expect(listingRequests.every((url) => !url.searchParams.has('filter'))).toBe(true);
      await anon.unroute(/\/entries(?:\?|$)/);
      await recipient.getByRole('link', { name: 'Field trip', exact: true }).click();
      await recipient.getByRole('link', { name: 'Journal.md', exact: true }).click();
      const rendered = recipient.getByRole('article', { name: 'Shared Markdown' });
      await expect(rendered.getByRole('heading', { name: 'A shared journal' })).toBeVisible();
      await expect(rendered.getByRole('img', { name: 'Permit', exact: true })).toBeVisible();
      await expect(rendered.getByRole('img', { name: 'Permit wiki embed', exact: true })).toBeVisible();
      await expect.poll(() => rendered.getByRole('img', { name: 'Permit', exact: true }).evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
      await expect(rendered.getByRole('link', { name: 'Wiki itinerary' })).toBeVisible();
      await expect(rendered.getByRole('link', { name: 'Meeting 2024.01.05' })).toBeVisible();
      await expect(rendered.getByText('Missing', { exact: true })).toBeVisible();
      await expect(rendered.getByRole('link', { name: 'Missing' })).toHaveCount(0);
      await expect(rendered.getByText(/Attachment unavailable/)).toHaveCount(3);
      expect(externalRequests).toEqual([]);

      await rendered.getByRole('link', { name: 'Travel plan' }).click();
      await expect(recipient.getByRole('heading', { name: 'Route plan' })).toBeVisible();
      const fileDownload = recipient.waitForEvent('download');
      await recipient.getByRole('link', { name: 'Download file' }).click();
      const downloaded = await fileDownload;
      expect(downloaded.suggestedFilename()).toBe('Plan.md');
      expect(await readFile((await downloaded.path())!, 'utf8')).toBe('# Route plan');
      await recipient.getByRole('navigation', { name: 'Shared folder path' }).getByRole('link', { name: 'Notes', exact: true }).click();
      const zip = recipient.waitForEvent('download');
      await recipient.getByRole('button', { name: 'Download ZIP' }).click();
      expect((await zip).suggestedFilename()).toBe('Notes.zip');

      const display = recipient.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname.endsWith('/preview') && url.searchParams.get('path') === largePhoto && response.status() === 200;
      });
      await recipient.getByRole('link', { name: largePhoto, exact: true }).click();
      const derived = await display;
      expect(new URL(derived.url()).searchParams.get('version')).toBeTruthy();
      expect(derived.headers()['content-type']).toBe('image/webp');
      await expect(recipient.getByRole('img', { name: largePhoto, exact: true })).toHaveAttribute('src', /^blob:/);
      expect(externalRequests).toEqual([]);
    } finally {
      await anon.close();
    }
  });

  test('unnamed Share Links follow renames and expire into the read-only Archive', async ({ page, context, browser, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await page.goto('/drive');
    await page.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Files', exact: true }).dblclick();
    await page.getByLabel('Files to upload').setInputFiles({
      name: 'Original.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Archive fixture'),
    });
    await page.getByRole('checkbox', { name: 'Select Original.txt', exact: true }).check();
    await page.getByRole('button', { name: 'Share', exact: true }).click();
    const dialog = page.getByTestId('drive-share-dialog');
    await dialog.getByRole('button', { name: 'Create Share Link', exact: true }).click();
    const row = dialog.getByTestId('share-link-row');
    await row.getByRole('button', { name: 'Edit Original.txt', exact: true }).click();
    const form = dialog.getByRole('form', { name: 'Edit Original.txt', exact: true });
    await expect(form.getByLabel('Link name', { exact: true })).toHaveValue('');
    await form.getByLabel('Expiration', { exact: true }).selectOption('1h');
    await form.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(row).toContainText('Expires');
    await page.keyboard.press('Escape');

    const response = await context.request.get(origin + '/api/v1/shares?lifecycle=current');
    await expect(response).toBeOK();
    const { items: [link] } = await response.json() as { items: components['schemas']['ShareLink'][] };
    if (!link?.url) throw new Error('Expected a current Share Link with a URL');
    const ownerURL = origin + '/api/v1/shares/' + link.id;
    const headers = { Origin: origin };
    await expect(await context.request.patch(origin + '/api/v1/drive/items/' + link.item_id, {
      headers, data: { name: 'Renamed.txt' },
    })).toBeOK();
    await page.getByRole('link', { name: 'Shared', exact: true }).click();
    const current = page.getByRole('list', { name: 'Current Share Links' });
    await expect(current.getByRole('button', { name: 'Copy link for Renamed.txt' })).toBeVisible();

    const recipientPath = new URL(link.url).pathname;
    const recipient = await browser.newContext({ baseURL: origin });
    try {
      expect((await recipient.request.get(recipientPath)).status()).toBe(200);
      const deadline = new Date(Math.ceil(Date.now() / 1000) * 1000 + 6_000).toISOString().replace('.000Z', 'Z');
      await expect(await context.request.patch(ownerURL, { headers, data: { expires_at: deadline } })).toBeOK();

      const archive = page.getByRole('region', { name: 'Archive', exact: true });
      const expired = archive.getByTestId('share-link-row');
      await expect(expired).toContainText('Renamed.txt', { timeout: 15_000 });
      await expect(expired).toContainText('Expired');
      await expect(expired.locator('time').first()).toHaveAttribute('datetime', deadline);
      await expect(expired.getByRole('button')).toHaveCount(0);
      await expect(current.getByTestId('share-link-row')).toHaveCount(0);
      expect((await recipient.request.get(recipientPath)).status()).toBe(404);
      const revive = await context.request.patch(ownerURL, { headers, data: { clear_expiration: true } });
      expect(revive.status()).toBe(409);
      expect((await recipient.request.get(recipientPath)).status()).toBe(404);

      // A later revocation records both events and preserves the original expiry date.
      expect((await context.request.delete(ownerURL, { headers })).status()).toBe(204);
      await expect(expired.locator('time')).toHaveCount(2, { timeout: 10_000 });
      await expect(expired.locator('time').first()).toHaveAttribute('datetime', deadline);
      await expect(expired).toContainText(/Expired .* · Revoked /);
    } finally {
      await recipient.close();
    }
  });

  test('owner manages Share Links, recipient unlocks and downloads, and policy and Trash gate access', async ({ page, context, browser, origin, dataDir }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    await page.goto('/drive');
    const filesTable = page.getByRole('table', { name: 'Drive list' });
    await filesTable.getByRole('link', { name: 'Files', exact: true }).dblclick();
    await page.getByLabel('Files to upload').setInputFiles({
      name: 'Release notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Share Link v1 payload'),
    });
    const list = page.getByRole('table', { name: 'Files list' });
    await expect(list.getByRole('cell', { name: 'Release notes.txt', exact: true })).toBeVisible();
    const trayToggle = page.getByRole('button', { name: 'Activity & Uploads' });
    if (await trayToggle.getAttribute('aria-expanded') === 'true') {
      await trayToggle.click();
    }

    // Select the file and create the first named link via the Share dialog.
    await list.getByRole('checkbox', { name: 'Select Release notes.txt', exact: true }).check();
    await page.getByRole('button', { name: 'Share', exact: true }).click();
    const shareDialog = page.getByTestId('drive-share-dialog');
    await expect(shareDialog).toBeVisible();
    await shareDialog.getByLabel('Link name (optional)').fill('Partner link');
    const passwordInput = shareDialog.getByLabel('Password (optional)', { exact: true });
    await shareDialog.getByRole('button', { name: 'Generate password', exact: true }).click();
    await expect(passwordInput).toHaveValue(/^[0-9a-f]{32}$/);
    const generated = await passwordInput.inputValue();
    await shareDialog.getByRole('button', { name: 'Create Share Link', exact: true }).click();
    const firstRow = shareDialog.getByTestId('share-link-row').filter({ hasText: 'Partner link' });
    await expect(firstRow).toBeVisible();
    const firstURL = (await firstRow.locator('code').textContent())?.trim() ?? '';
    expect(firstURL).toMatch(/\/s\/[A-Za-z0-9_-]{22}$/);

    const created = shareDialog.getByRole('group', { name: 'New Share Link' });
    await created.getByRole('button', { name: 'Copy link for Partner link' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(firstURL);
    await created.getByRole('button', { name: 'Copy password for Partner link' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(generated);
    await created.getByRole('button', { name: 'Done' }).click();
    await firstRow.getByRole('button', { name: 'Copy link for Partner link' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(firstURL);
    await firstRow.getByRole('button', { name: 'Reveal password', exact: true }).click();
    await expect(firstRow.locator('code').filter({ hasText: generated })).toBeVisible();
    await firstRow.getByRole('button', { name: 'Copy password for Partner link' }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(generated);

    // Age the session while the password is still revealed.
    const database = new DatabaseSync(join(dataDir, 'outpost.db'));
    try {
      database.exec('PRAGMA busy_timeout = 5000');
      database.prepare('UPDATE sessions SET step_up_at = ?').run(new Date(Date.now() - 16 * 60_000).toISOString());
    } finally {
      database.close();
    }
    await firstRow.getByRole('button', { name: 'Copy link for Partner link' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(firstURL);
    await firstRow.getByRole('button', { name: 'Copy password for Partner link' }).click();
    const verification = page.getByTestId('step-up-dialog');
    await expect(verification).toBeVisible();
    await expect(firstRow.getByText(generated, { exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(firstURL);
    await verification.getByLabel('Current password').fill(admin.password);
    await verification.getByRole('button', { name: 'Verify and continue' }).click();
    await expect(firstRow.getByText(generated, { exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(generated);
    await firstRow.getByRole('button', { name: 'Hide password', exact: true }).click();
    await expect(firstRow.getByText(generated, { exact: true })).toHaveCount(0);

    // Edit the first link in place without rotating its URL.
    await firstRow.getByRole('button', { name: 'Edit Partner link' }).click();
    await shareDialog.getByLabel('Link name', { exact: true }).fill('Partner review');
    await shareDialog.getByLabel('Password protection').selectOption('change');
    await shareDialog.getByLabel('New password', { exact: true }).fill('partner access password');
    await shareDialog.getByRole('button', { name: 'Save changes', exact: true }).click();
    const editedRow = shareDialog.getByTestId('share-link-row').filter({ hasText: 'Partner review' });
    await expect(editedRow).toBeVisible();
    await expect(editedRow.locator('code')).toHaveText(firstURL);
    await page.keyboard.press('Escape');

    // Create a second independent link directly from the Details inspector.
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    const details = page.getByRole('complementary', { name: 'Details', exact: true });
    await details.getByRole('button', { name: 'Create Share Link', exact: true }).click();
    const secondRow = details.getByTestId('share-link-row').filter({ has: page.getByRole('button', { name: 'Copy link for Release notes.txt' }) });
    await expect(secondRow).toBeVisible();
    const secondURL = (await secondRow.locator('code').textContent())?.trim() ?? '';
    expect(secondURL).not.toBe(firstURL);

    // Anonymous recipient opens the first Share Link without an account and downloads bytes.
    const anonContext = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
    try {
      const externalRequests = await blockExternalRequests(anonContext, origin);
      const recipientPage = await anonContext.newPage();
      const firstPath = new URL(firstURL).pathname;
      const secondPath = new URL(secondURL).pathname;

      const response = await recipientPage.goto(firstPath);
      expect(response?.status()).toBe(200);
      await expect(recipientPage.getByRole('heading', { name: 'Unlock Share Link' })).toBeVisible();
      await recipientPage.getByLabel('Password', { exact: true }).fill('wrong password');
      await recipientPage.getByRole('button', { name: 'Unlock' }).click();
      await expect(recipientPage.getByRole('alert')).toHaveText('Enter the correct password to unlock this Share Link');
      await recipientPage.getByLabel('Password', { exact: true }).fill('partner access password');
      await recipientPage.getByRole('button', { name: 'Unlock' }).click();
      await expect(recipientPage.getByRole('heading', { name: 'Release notes.txt', exact: true })).toBeVisible();
      await recipientPage.reload();
      await expect(recipientPage.getByRole('heading', { name: 'Release notes.txt', exact: true })).toBeVisible();
      await recipientPage.evaluate(() => {
        window.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('offline'));
        window.dispatchEvent(new Event('online'));
      });
      const downloadPromise = recipientPage.waitForEvent('download');
      await recipientPage.getByRole('link', { name: 'Download file' }).click();
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toBe('Release notes.txt');
      const dlResponse = await anonContext.request.get(origin + '/api/v1/public/shares/' + firstPath.slice(3) + '/download');
      expect(dlResponse.status()).toBe(200);
      expect(await dlResponse.text()).toBe('Share Link v1 payload');

      // Revoke only the first link; second link continues working.
      await details.getByRole('button', { name: 'Revoke Partner review' }).click();
      const currentLinks = details.getByRole('list', { name: 'Current Share Links' });
      await expect(currentLinks.getByTestId('share-link-row').filter({ hasText: 'Partner review' })).toHaveCount(0);
      const detailsArchive = details.getByRole('region', { name: 'Archive', exact: true });
      await expect(detailsArchive.getByTestId('share-link-row').filter({ hasText: 'Partner review' })).toContainText('Revoked');
      await page.getByRole('link', { name: 'Shared', exact: true }).click();
      const revokedRow = page.getByRole('region', { name: 'Archive', exact: true }).getByTestId('share-link-row').filter({ hasText: 'Partner review' });
      await expect(revokedRow).toContainText('Revoked');
      await expect(revokedRow.locator('time').first()).toHaveAttribute('datetime', /T.*Z$/);
      await expect(revokedRow.getByRole('button')).toHaveCount(0);
      await expect(revokedRow).toContainText('2 views · 2 downloads', { timeout: 12_000 });
      await expect(revokedRow).toContainText('Last access');
      const revokedResponse = await recipientPage.goto(firstPath);
      expect(revokedResponse?.status()).toBe(404);
      await expect(recipientPage.getByRole('heading', { name: 'This link is no longer available' })).toBeVisible();
      const stillActive = await recipientPage.goto(secondPath);
      expect(stillActive?.status()).toBe(200);

      // Admin pauses sharing Instance-wide via General settings; recipient sees generic 404.
      await page.goto('/admin/general');
      const adminGeneral = page.getByTestId('admin-general');
      await adminGeneral.getByLabel('Share Links').selectOption('paused');
      await adminGeneral.getByRole('button', { name: 'Save general settings' }).click();
      await expect(adminGeneral.getByRole('status')).toHaveText(/General settings saved/);
      const pausedResponse = await recipientPage.goto(secondPath);
      expect(pausedResponse?.status()).toBe(404);
      await expect(recipientPage.getByRole('heading', { name: 'This link is no longer available' })).toBeVisible();

      // Admin resumes sharing; second link serves again.
      await adminGeneral.getByLabel('Share Links').selectOption('enabled');
      await adminGeneral.getByRole('button', { name: 'Save general settings' }).click();
      await expect(adminGeneral.getByRole('status')).toHaveText(/General settings saved/);
      const resumedResponse = await recipientPage.goto(secondPath);
      expect(resumedResponse?.status()).toBe(200);

      // Owner moves file to Trash -> sees Share Link revocation warning -> confirms -> link revoked permanently.
      await page.goto('/drive');
      await page.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Files', exact: true }).dblclick();
      await list.getByRole('checkbox', { name: 'Select Release notes.txt', exact: true }).check();
      await (await driveMenuItem(page, 'More', 'Move to Trash')).click();
      const warning = page.getByTestId('drive-trash-share-warning');
      await expect(warning).toBeVisible();
      await expect(warning).toContainText(/permanently revoke 1 active Share Link/i);
      await expect(warning.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
      await warning.getByRole('button', { name: 'Move to Trash', exact: true }).click();
      await expect(warning).toHaveCount(0);
      await expect(list.getByRole('cell', { name: 'Release notes.txt', exact: true })).toHaveCount(0);

      // The unnamed archived link falls back when its target is in Trash.
      await page.getByRole('link', { name: 'Shared', exact: true }).click();
      const archive = page.getByRole('region', { name: 'Archive', exact: true });
      await expect(archive.getByText('Unavailable item', { exact: true })).toBeVisible();

      // Restore from Trash: file returns private and old link stays unavailable.
      await page.getByRole('link', { name: 'Trash', exact: true }).click();
      await page.getByRole('button', { name: 'Restore', exact: true }).click();
      await expect(page.getByText(/Restored to/i)).toBeVisible();
      const afterRestore = await recipientPage.goto(secondPath);
      expect(afterRestore?.status()).toBe(404);
      await expect(recipientPage.getByRole('heading', { name: 'This link is no longer available' })).toBeVisible();
      expect(externalRequests).toEqual([]);
    } finally {
      await anonContext.close();
    }
  });
});

test.describe('S3-compatible storage', () => {
  test.use({ driveSeed: admin });

  test('browses, uploads, and completes a durable S3 folder move through Outpost', async ({ page, context, browser, origin }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/admin/users', regularUser);

    const s3 = new FakeS3Fixture();
    await s3.start();
    s3.put('ws/Reports/Quarterly.txt', 'Q1 S3 report bytes');
    s3.put('ws/Reports/Readme.md', '# S3 Markdown');
    s3.put('ws/EmptyDir/', '');
    s3.put('ws/Reports/.hidden.txt', 'Hidden S3 file');

    const userContext = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
    try {
      const externalRequests = await blockExternalRequests(userContext, origin);

      // Verify Admin Storage settings page renders.
      await page.goto('/admin/storage');
      await expect(page.getByTestId('admin-storage')).toBeVisible();
      await expect(page.getByRole('radio', { name: 'Local directory' })).toBeChecked();
      await expect(page.getByRole('radio', { name: 'S3-compatible storage' })).toBeVisible();

      // Attach regularUser to the in-process S3 bucket via Admin UI.
      await page.goto('/admin');
      const owner = page.getByTestId('admin-user-row').filter({ hasText: regularUser.email });
      await owner.getByRole('button', { name: 'Workspace storage' }).click();
      const dialog = page.getByTestId('workspace-storage-dialog');
      await dialog.getByRole('radio', { name: 'S3-compatible storage' }).check();
      await dialog.getByLabel('Endpoint URL').fill(s3.endpoint);
      await dialog.getByLabel('Region').fill(s3.region);
      await dialog.getByLabel('Bucket', { exact: true }).fill(s3.bucket);
      await dialog.getByLabel('Prefix (optional)').fill('ws');
      await expect(dialog.getByText(`${s3.bucket}/ws`, { exact: true })).toBeVisible();
      const write = dialog.getByRole('checkbox', { name: 'Write', exact: true });
      const remove = dialog.getByRole('checkbox', { name: 'Delete', exact: true });
      await expect(remove).toBeDisabled();
      await write.check();
      await remove.check();
      await write.uncheck();
      await expect(remove).not.toBeChecked();
      await expect(remove).toBeDisabled();
      await dialog.getByRole('checkbox', { name: 'Use path-style bucket URLs' }).check();
      await dialog.getByLabel('Access key ID').fill(s3.accessKey);
      await dialog.getByLabel('Secret access key').fill(s3.secretKey);
      const saveStorage = dialog.getByRole('button', { name: 'Save Workspace storage' });
      await saveStorage.click();
      await expect(dialog.getByRole('status')).toHaveText(/Workspace storage saved/);
      await expect(write).not.toBeChecked();
      await write.check();
      await saveStorage.click();
      await expect(dialog.getByRole('status')).toHaveText(/Workspace storage saved/);
      await expect(remove).not.toBeChecked();
      await remove.check();
      await saveStorage.click();
      await expect(dialog.getByRole('status')).toHaveText(/Workspace storage saved/);

      await post(userContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });
      const userPage = await userContext.newPage();
      await userPage.goto('/drive');

      await expect(userPage.getByText('Polling for changes', { exact: true })).toBeVisible();
      await expect(userPage.getByRole('button', { name: 'Upload', exact: true })).toBeVisible();
      await expect(userPage.getByRole('button', { name: 'New folder' })).toBeVisible();

      const rootTable = userPage.getByRole('table', { name: 'Drive list' });
      await expect(rootTable.getByRole('link', { name: 'EmptyDir', exact: true })).toBeVisible();
      await rootTable.getByRole('link', { name: 'Reports', exact: true }).dblclick();
      const reports = userPage.getByRole('table', { name: 'Reports list' });
      await expect(reports.getByRole('cell', { name: 'Quarterly.txt', exact: true })).toBeVisible();
      await expect(reports.getByRole('cell', { name: '.hidden.txt', exact: true })).toHaveCount(0);

      const search = userPage.getByRole('searchbox', { name: 'Search Drive' });
      await search.fill('Quarterly');
      await expect(userPage.getByRole('table', { name: 'Drive search results' })
        .getByRole('button', { name: 'Quarterly.txt', exact: true })).toBeVisible();
      await search.press('Escape');

      await reports.getByRole('checkbox', { name: 'Select Quarterly.txt', exact: true }).check();
      const selection = userPage.getByRole('group', { name: 'Selection actions' });
      // Stream file download strictly through Outpost origin (never direct S3).
      const downloadPromise = userPage.waitForEvent('download');
      await selection.getByRole('button', { name: 'Download', exact: true }).click();
      const dl = await downloadPromise;
      expect(dl.suggestedFilename()).toBe('Quarterly.txt');
      expect(new URL(dl.url()).origin).toBe(origin);
      expect((await readFile(await dl.path())).toString()).toBe('Q1 S3 report bytes');

      // SQLite-only metadata (starring) still works on S3.
      await (await driveMenuItem(userPage, 'More', 'Star selection')).click();
      await userPage.getByRole('navigation', { name: 'Drive views' }).getByRole('link', { name: 'Starred', exact: true }).click();
      await expect(userPage.getByRole('table', { name: 'Starred list' }).getByRole('cell', { name: 'Quarterly.txt', exact: true })).toBeVisible();

      // External addition in S3 appears after manual Rescan.
      s3.put('ws/Reports/ExternalAdded.txt', 'added in s3');
      await userPage.getByTestId('nav-drive').click();
      await userPage.getByRole('table', { name: 'Drive list' }).getByRole('link', { name: 'Reports', exact: true }).dblclick();
      await userPage.getByRole('button', { name: 'Rescan', exact: true }).click();
      await expect(reports.getByRole('cell', { name: 'ExternalAdded.txt', exact: true })).toBeVisible();

      await expect(reports.getByRole('link', { name: 'Readme.md', exact: true })).toBeVisible();
      await userPage.getByLabel('Files to upload').setInputFiles({
        name: 'Attachment.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([0, 9, 255, 128]),
      });
      const tray = userPage.getByRole('complementary', { name: 'Activity and uploads' });
      await expect(tray.getByRole('list', { name: 'Uploads' }).getByText('Uploaded', { exact: true })).toBeVisible();
      expect(s3.get('ws/Reports/Attachment.bin')).toEqual(Buffer.from([0, 9, 255, 128]));

      await userPage.getByTestId('nav-drive').click();
      await rootTable.getByRole('checkbox', { name: 'Select Reports', exact: true }).check();
      await (await driveMenuItem(userPage, 'More', 'Move to…')).click();
      const picker = userPage.getByRole('dialog', { name: 'Move to folder' });
      await picker.getByRole('button', { name: 'EmptyDir', exact: true }).click();
      await picker.getByRole('button', { name: 'Move here', exact: true }).click();
      const jobs = tray.getByRole('list', { name: 'Storage jobs' });
      await expect(jobs.getByText('Move items', { exact: true })).toBeVisible();
      await expect(jobs.getByText('Complete', { exact: true })).toBeVisible();
      await tray.getByRole('button', { name: 'Clear finished', exact: true }).click();
      await expect(tray.getByRole('list', { name: 'Uploads' })).toHaveCount(0);
      await expect(tray.getByRole('button', { name: 'Activity & Uploads', exact: true })).toHaveAttribute('aria-expanded', 'true');
      await expect(jobs.getByText('Complete', { exact: true })).toBeVisible();
      await expect(rootTable.getByRole('link', { name: 'Reports', exact: true })).toHaveCount(0);
      await rootTable.getByRole('link', { name: 'EmptyDir', exact: true }).dblclick();
      await expect(userPage.getByRole('table', { name: 'EmptyDir list' }).getByRole('link', { name: 'Reports', exact: true })).toBeVisible();
      expect(s3.get('ws/EmptyDir/Reports/Attachment.bin')).toEqual(Buffer.from([0, 9, 255, 128]));
      expect(s3.get('ws/Reports/Attachment.bin')).toBeUndefined();

      expect(externalRequests, 'Browser must stream through Outpost, never directly from S3').toEqual([]);
    } finally {
      await userContext.close();
      await s3.close();
    }
  });
});

test('navigates Calendar views, lays out timed overlaps and falls back to Agenda', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  for (const [summary, times] of [
    ['First meeting', ['DTSTART:20270314T150000Z', 'DTEND:20270314T170000Z']],
    ['Overlap meeting', ['DTSTART:20270314T160000Z', 'DTEND:20270314T180000Z']],
    ['Trip', ['DTSTART;VALUE=DATE:20270313', 'DTEND;VALUE=DATE:20270316']],
    ['Overnight', ['DTSTART:20270314T040000Z', 'DTEND:20270314T090000Z']],
    ['Checkpoint', ['DTSTART:20270314T163000Z']],
  ] as const) {
    const icalendar = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'BEGIN:VEVENT',
      'UID:' + summary.replaceAll(' ', '-') + '@example.test', 'DTSTAMP:20260101T000000Z', ...times,
      'SUMMARY:' + summary, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
    await post(context, origin, '/calendar/events', { calendar_id: calendar.id, icalendar });
  }

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.clock.setFixedTime(new Date('2027-03-14T16:00:00Z'));
  await page.goto('/calendar?date=2027-03-14');
  await expect(page.getByRole('button', { name: 'Week', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const strip = page.getByRole('region', { name: 'All-day and multi-day events' });
  await expect(strip.getByRole('button', { name: 'Trip' })).toBeVisible();
  await expect(strip.getByRole('button', { name: 'Trip' })).toHaveCSS('grid-column', '2 / 4');
  await page.getByText('Calendar preferences', { exact: true }).click();
  await page.getByRole('combobox', { name: 'Time zone', exact: true }).selectOption('America/New_York');
  await page.getByRole('combobox', { name: 'Time format', exact: true }).selectOption('24h');
  await page.getByRole('combobox', { name: 'Week starts on', exact: true }).selectOption('monday');
  await page.getByRole('button', { name: 'Save preferences' }).click();
  await expect(page.getByRole('button', { name: 'Save preferences' })).toBeEnabled();
  await page.keyboard.press('d');
  await expect(page).toHaveURL(/view=day/);
  const timed = page.getByRole('region', { name: 'Timed events' });
  const first = timed.getByRole('button', { name: 'First meeting' });
  const overlap = timed.getByRole('button', { name: 'Overlap meeting' });
  await expect(first).toContainText('11:00');
  await expect(overlap).toContainText('12:00');
  await expect(timed.getByRole('button', { name: 'Checkpoint' })).toHaveAccessibleDescription(/12:30/);
  const [left, right] = await Promise.all([first.boundingBox(), overlap.boundingBox()]);
  expect(left).not.toBeNull();
  expect(right).not.toBeNull();
  expect(right!.x).toBeGreaterThanOrEqual(left!.x + left!.width);
  expect(right!.y).toBeLessThan(left!.y + left!.height);
  await expect(strip.getByRole('button', { name: 'Trip' })).toBeVisible();
  await expect(strip.getByRole('button', { name: 'Overnight' })).toBeVisible();
  await expect(timed.getByText('Current time', { exact: true })).toBeAttached();
  await first.click();
  const firstDetails = page.getByRole('dialog', { name: 'First meeting' });
  await expect(firstDetails).toBeVisible();
  await firstDetails.getByRole('button', { name: 'Close', exact: true }).click();

  await page.keyboard.press('ArrowRight');
  await expect(page).toHaveURL(/date=2027-03-15/);
  await page.keyboard.press('ArrowLeft');
  await expect(page).toHaveURL(/date=2027-03-14/);
  await page.keyboard.press('m');
  await expect(page).toHaveURL(/view=month/);
  await expect(page.getByRole('group', { name: 'Monday, March 15, 2027' }).getByRole('button', { name: 'Trip' })).toBeVisible();
  await expect(page.getByRole('group', { name: 'Tuesday, March 16, 2027' }).getByRole('button', { name: 'Trip' })).toHaveCount(0);
  const picker = page.getByRole('grid', { name: 'March 2027' });
  await picker.getByRole('button', { name: 'Monday, March 1, 2027' }).focus();
  await page.keyboard.press('ArrowUp');
  const february = page.getByRole('grid', { name: 'February 2027' });
  await expect(february.getByRole('button', { name: 'Monday, February 22, 2027' })).toBeFocused();
  await page.keyboard.press('PageDown');
  await expect(picker.getByRole('button', { name: 'Monday, March 22, 2027' })).toBeFocused();
  await page.keyboard.press('End');
  await expect(picker.getByRole('button', { name: 'Sunday, March 28, 2027' })).toBeFocused();
  await page.keyboard.press('Home');
  await expect(picker.getByRole('button', { name: 'Monday, March 22, 2027' })).toBeFocused();
  await picker.getByRole('button', { name: 'Sunday, March 14, 2027' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(picker.getByRole('button', { name: 'Monday, March 15, 2027' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/date=2027-03-15/);
  await page.keyboard.press('t');
  await expect(page).toHaveURL(/date=2027-03-14/);

  const visible = page.getByRole('checkbox', { name: 'Show Personal' });
  await visible.click();
  await expect(page.getByRole('button', { name: 'First meeting' })).toHaveCount(0);
  await page.reload();
  await expect(visible).not.toBeChecked();
  await page.getByText('Calendar preferences', { exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'Week starts on' })).toHaveValue('monday');
  await expect(page.getByRole('combobox', { name: 'Time zone' })).toHaveValue('America/New_York');
  await visible.click();
  await expect(page.getByRole('button', { name: 'First meeting' })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 800 });
  await expect(page.getByRole('heading', { name: 'Agenda', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'First meeting' })).toBeVisible();
  await expect(page).toHaveURL(/view=month/);
  await page.setViewportSize({ width: 1280, height: 850 });
  await expect(page.getByRole('button', { name: 'Month', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Edit Personal', exact: true }).click();
  await page.getByLabel('Calendar name').fill('Home Calendar');
  await visible.click();
  await expect(visible).not.toBeChecked();
  await page.getByRole('button', { name: 'Save calendar' }).click();
  await expect(page.getByRole('checkbox', { name: 'Show Home Calendar' })).not.toBeChecked();

  await page.getByRole('button', { name: 'Edit Home Calendar', exact: true }).click();
  await page.getByLabel('Calendar name').fill('Draft Calendar name');
  const endpoint = origin + '/api/v1/calendars/' + calendar.id;
  const latestCalendar = await context.request.get(endpoint);
  await expect(latestCalendar).toBeOK();
  const updatedElsewhere = await context.request.patch(endpoint, {
    headers: { Origin: origin, 'If-Match': latestCalendar.headers().etag! },
    data: { name: 'Renamed elsewhere' },
  });
  await expect(updatedElsewhere).toBeOK();
  await expect(page.getByRole('button', { name: 'Save calendar' })).toBeDisabled();
  await expect(page.getByLabel('Calendar name')).toHaveValue('Draft Calendar name');
  await page.getByRole('button', { name: 'Reload Calendar' }).click();
  await expect(page.getByLabel('Calendar name')).toHaveValue('Renamed elsewhere');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Edit Renamed elsewhere', exact: true })).toBeFocused();
  await page.keyboard.press('g');
  await page.keyboard.press('d');
  await expect(page).toHaveURL(/\/drive$/);
});

test('creates, renames and uses a local Calendar in Agenda', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await page.goto('/calendar?view=agenda&date=2027-03-14');
  await expect(page.getByRole('heading', { name: 'Agenda' })).toBeVisible();

  await page.getByRole('button', { name: 'Create calendar', exact: true }).click();
  await page.getByLabel('Calendar name').fill('Personal');
  await page.getByRole('button', { name: 'Save calendar' }).click();
  await page.getByRole('button', { name: 'Edit Personal' }).click();
  await page.getByLabel('Calendar name').fill('Home');
  await page.getByLabel('Calendar color').fill('#a21caf');
  await page.getByRole('button', { name: 'Save calendar' }).click();

  await expect(page.getByRole('button', { name: 'New event', exact: true })).toBeEnabled();
  await page.keyboard.press('c');
  await page.getByLabel('Event title').fill('Garden day');
  await page.getByLabel('All day').check();
  await page.getByLabel('Start', { exact: true }).fill('2027-03-14');
  await page.getByRole('button', { name: 'Save event' }).click();
  await expect(page.getByText('All day · Home')).toBeVisible();

  await page.reload();
  await expect(page.getByRole('button', { name: 'Garden day' })).toHaveCSS('border-inline-start-color', 'rgb(162, 28, 175)');
  await page.getByRole('button', { name: 'Garden day' }).click();
  await page.getByRole('button', { name: 'Edit event' }).click();
  await page.getByLabel('Event title').fill('Plant seedlings');
  await page.getByRole('button', { name: 'Save event' }).click();
  await page.getByRole('button', { name: 'Plant seedlings' }).click();
  await page.getByRole('button', { name: 'Delete event' }).click();
  const confirmation = page.getByRole('dialog', { name: 'Delete event?' });
  await expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(confirmation).toBeHidden();
  await page.getByRole('button', { name: 'Delete event' }).click();
  await confirmation.getByRole('button', { name: 'Delete event' }).click();
  await expect(page.getByText('No events in this period.')).toBeVisible();
});

test('opens, edits and duplicates Calendar event details with the keyboard', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const preferencesURL = origin + '/api/v1/me/preferences';
  const preferences = await context.request.get(preferencesURL);
  await expect(preferences).toBeOK();
  const preferencesETag = preferences.headers().etag;
  if (!preferencesETag) throw new Error('Calendar preferences response is missing an ETag');
  await expect(await context.request.patch(preferencesURL, {
    headers: { Origin: origin, 'If-Match': preferencesETag },
    data: { calendar_timezone: 'America/Los_Angeles' },
  })).toBeOK();
  const personal = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const work = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
  const allDay = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: personal.id, summary: 'Convert me', start: '2027-03-14',
  });
  await page.goto('/calendar?view=agenda&date=2027-03-14');
  const details = page.getByRole('dialog', { name: 'Planning' });
  const editor = page.getByRole('dialog', { name: 'Edit event' });
  await page.getByRole('button', { name: 'Convert me', exact: true }).press('Enter');
  await page.getByRole('dialog', { name: 'Convert me' }).getByRole('button', { name: 'Edit event' }).press('Enter');
  await editor.getByLabel('All day').uncheck();
  await expect(editor.getByRole('combobox', { name: 'Event time zone' })).toHaveValue('America/Los_Angeles');
  await editor.getByRole('button', { name: 'Save event' }).press('Enter');
  await expect(editor).toBeHidden();
  const converted = await context.request.get(origin + '/api/v1/calendar/events/' + allDay.id);
  await expect(converted).toBeOK();
  expect(await converted.json()).toMatchObject({
    wall_start: '2027-03-14T09:00:00', timezone: 'America/Los_Angeles', start: '2027-03-14T16:00:00Z',
  });
  const create = page.getByRole('button', { name: 'New event', exact: true });
  await expect(create).toBeEnabled();
  await create.press('Enter');

  const quick = page.getByRole('dialog', { name: 'New event' });
  await expect(quick.getByLabel('Event title')).toBeFocused();
  await quick.getByLabel('Event title').fill('Planning');
  await page.keyboard.press('Tab');
  const quickCalendar = quick.getByRole('combobox', { name: 'Calendar', exact: true });
  await expect(quickCalendar).toBeFocused();
  await quickCalendar.selectOption(personal.id);
  await quick.getByLabel('Location').fill('Room 3');
  await quick.getByRole('button', { name: 'More options' }).press('Enter');

  const full = page.getByRole('dialog', { name: 'Event options' });
  await expect(full.getByLabel('Event title')).toBeFocused();
  await expect(full.getByLabel('Event title')).toHaveValue('Planning');
  await expect(full.getByLabel('Location')).toHaveValue('Room 3');
  await full.getByLabel('Start', { exact: true }).fill('2027-03-14T09:00');
  const end = full.getByLabel('End', { exact: true });
  await end.fill('2027-03-15T10:00');
  await full.getByLabel('All day').check();
  await expect(end).toHaveValue('2027-03-16');
  await full.getByLabel('All day').uncheck();
  await expect(end).toHaveValue('2027-03-15T10:00');
  await end.fill('2027-03-14T10:00');
  await full.getByRole('combobox', { name: 'Event time zone' }).selectOption('America/New_York');
  await full.getByLabel('Meeting URL').fill('https://meet.example.test/team');
  await full.getByLabel('Description').fill('Read the brief');
  await full.getByRole('combobox', { name: 'Availability' }).selectOption('free');
  await full.getByRole('combobox', { name: 'Add attendee' }).fill('alex@example.test, pat@example.test');
  await full.getByRole('button', { name: 'Save event' }).press('Enter');

  const event = page.getByRole('button', { name: 'Planning', exact: true });
  await expect(event).toBeVisible();
  await expect(create).toBeFocused();
  await event.press('Enter');
  await expect(details.getByRole('heading', { name: 'Planning' })).toBeFocused();
  await expect(details.getByRole('link', { name: 'Join meeting' })).toHaveAttribute('href', 'https://meet.example.test/team');
  await expect(details.getByText('Read the brief')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(event).toBeFocused();
  await event.press('Enter');
  await details.getByRole('button', { name: 'Edit event' }).press('Enter');

  await expect(editor.getByLabel('Event title')).toBeFocused();
  await expect(editor.getByRole('combobox', { name: 'Event time zone' })).toHaveValue('America/New_York');
  await expect(editor.getByLabel('Start', { exact: true })).toHaveValue('2027-03-14T09:00');
  await editor.getByRole('combobox', { name: 'Calendar', exact: true }).selectOption(work.id);
  await editor.getByLabel('End', { exact: true }).fill('2027-03-14T10:30');
  await editor.getByRole('button', { name: 'Save event' }).press('Enter');
  await expect(editor).toBeHidden();
  const workEntry = page.getByRole('listitem').filter({ hasText: 'Work' }).filter({ has: event });
  await workEntry.getByRole('button', { name: 'Planning' }).press('Enter');

  await details.getByRole('button', { name: 'Duplicate event' }).press('Enter');
  const duplicate = page.getByRole('dialog', { name: 'Duplicate event' });
  await expect(duplicate.getByRole('combobox', { name: 'Calendar', exact: true })).toBeFocused();
  await duplicate.getByRole('combobox', { name: 'Calendar', exact: true }).selectOption(personal.id);
  await duplicate.getByRole('button', { name: 'Duplicate event' }).press('Enter');
  await expect(page.getByRole('button', { name: 'Planning', exact: true })).toHaveCount(2);

  await workEntry.getByRole('button', { name: 'Planning' }).press('Enter');
  await details.getByRole('button', { name: 'Edit event' }).press('Enter');
  const listed = await context.request.get(origin + '/api/v1/calendar/events');
  await expect(listed).toBeOK();
  const { items } = await listed.json() as { items: components['schemas']['CalendarEventResource'][] };
  const saved = items.find(item => item.calendar_id === work.id)!;
  expect(saved.end).toBe('2027-03-14T14:30:00Z');
  await expect(await context.request.patch(origin + '/api/v1/calendar/events/' + saved.id, {
    headers: { Origin: origin, 'If-Match': saved.etag },
    data: { location: 'Changed elsewhere' },
  })).toBeOK();
  await editor.getByLabel('Event title').fill('My draft title');
  await editor.getByRole('button', { name: 'Save event' }).press('Enter');
  await expect(editor.getByRole('alert')).toContainText('This item changed');
  await expect(editor.getByLabel('Event title')).toHaveValue('My draft title');
});

test('suggests Contact addresses when adding event attendees', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'Friends' });
  const email = (value: string) => ({ line: -1, label: '', kind: 'EMAIL', value });
  await post(context, origin, '/address-books/' + book.id + '/contacts', {
    first_name: 'Alex', last_name: 'Rivera', details: [email('alex@work.test'), email('alex.r@home.test')],
  });
  await post(context, origin, '/address-books/' + book.id + '/contacts', {
    first_name: 'Rivera', last_name: 'Phone', details: [{ line: -1, label: '', kind: 'TEL', value: '555 0100' }],
  });
  const event = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id, summary: 'Standup', start: '2027-03-14T09:00:00', end: '2027-03-14T09:30:00', timezone: 'UTC',
  });
  await page.goto('/calendar?view=agenda&date=2027-03-14');
  await page.getByRole('button', { name: 'Standup', exact: true }).press('Enter');
  await page.getByRole('dialog', { name: 'Standup' }).getByRole('button', { name: 'Edit event' }).press('Enter');
  const editor = page.getByRole('dialog', { name: 'Edit event' });
  const input = editor.getByRole('combobox', { name: 'Add attendee' });
  const attendees = editor.getByRole('list', { name: 'Attendees' });

  await input.fill('rivera');
  const suggestions = editor.getByRole('listbox');
  await expect(suggestions.getByRole('option')).toHaveCount(2);
  await expect(suggestions.getByRole('option').first()).toContainText('Alex Rivera');
  await expect(suggestions.getByRole('option').first()).toContainText('alex@work.test');
  await expect(suggestions.getByRole('option').nth(1)).toContainText('alex.r@home.test');
  await input.press('ArrowDown');
  await input.press('Enter');
  await expect(attendees.getByRole('listitem')).toHaveText(['alex.r@home.test']);
  await expect(input).toHaveValue('');
  await expect(input).toBeFocused();
  await expect(editor).toBeVisible();

  await input.fill('alex');
  await expect(suggestions.getByRole('option')).toHaveText([/alex@work\.test/]);
  await input.fill('sam@example.test');
  await expect(suggestions.getByRole('option').first()).toContainText('sam@example.test');
  await input.press('Enter');
  await input.fill('drop@example.test');
  await input.press('Enter');
  await expect(attendees.getByRole('listitem')).toHaveText(['alex.r@home.test', 'sam@example.test', 'drop@example.test']);
  await attendees.getByRole('button', { name: 'Remove drop@example.test' }).click();
  await input.fill('lee@example.test');
  await input.press('Escape');
  await expect(editor).toBeVisible();
  await editor.getByRole('button', { name: 'Save event' }).press('Enter');
  await expect(editor).toBeHidden();

  const saved = await context.request.get(origin + '/api/v1/calendar/events/' + event.id);
  await expect(saved).toBeOK();
  expect((await saved.json()).attendees).toEqual(['alex.r@home.test', 'sam@example.test', 'lee@example.test']);
  await page.reload();
  await page.getByRole('button', { name: 'Standup', exact: true }).press('Enter');
  const details = page.getByRole('dialog', { name: 'Standup' });
  await expect(details.getByText('alex.r@home.test, sam@example.test, lee@example.test')).toBeVisible();
  await details.getByRole('button', { name: 'Edit event' }).press('Enter');
  await expect(attendees.getByRole('listitem')).toHaveText(['alex.r@home.test', 'sam@example.test', 'lee@example.test']);
});

test('preserves imported recurrence when editing details and hides unsafe meeting links', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const icalendar = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'BEGIN:VEVENT',
    'UID:weekly@example.test', 'DTSTAMP:20260101T000000Z', 'DTSTART;VALUE=DATE:20270314',
    'RRULE:FREQ=WEEKLY;WKST=SU;COUNT=2', 'SUMMARY:Weekly', 'URL:javascript:alert(1)', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
  const series = await post<{ id: string }>(context, origin, '/calendar/events', { calendar_id: calendar.id, icalendar });
  await page.goto('/calendar?view=agenda&date=2027-03-21');
  const opener = page.getByRole('button', { name: 'Weekly', exact: true });
  await opener.press('Enter');
  const details = page.getByRole('dialog', { name: 'Weekly' });
  await expect(details.getByText('Advanced recurrence · weekly · 2 occurrences', { exact: true })).toBeVisible();
  await expect(details.getByRole('link', { name: 'Join meeting' })).toHaveCount(0);
  await expect(details.getByRole('button', { name: 'Duplicate series' })).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(opener).toBeFocused();

  await opener.click();
  await details.getByRole('button', { name: 'Edit event', exact: true }).click();
  const scope = page.getByRole('dialog', { name: 'Edit recurring event' });
  await scope.getByRole('radio', { name: 'Entire series' }).check();
  await scope.getByRole('button', { name: 'Continue' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit series' });
  const repeat = editor.getByRole('combobox', { name: 'Repeat', exact: true });
  const seriesStart = editor.getByLabel('Start', { exact: true });
  await expect(repeat).toHaveValue('preserve');
  await repeat.selectOption('daily');
  await seriesStart.fill('2027-03-22');
  await repeat.selectOption('preserve');
  await expect(seriesStart).toHaveValue('2027-03-14');
  await editor.getByLabel('Event title').fill('Renamed weekly series');
  await editor.getByRole('button', { name: 'Save series', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Renamed weekly series', exact: true })).toBeVisible();
  const saved = await context.request.get(origin + '/api/v1/calendar/events/' + series.id);
  await expect(saved).toBeOK();
  expect(await saved.json()).toMatchObject({ icalendar: icalendar.replace('SUMMARY:Weekly', 'SUMMARY:Renamed weekly series') });
});

test('Agenda shows and sorts zoned events in the browser timezone', async ({ browser, origin }) => {
  const context = await browser.newContext({ timezoneId: 'America/Los_Angeles' });
  try {
    await post(context, origin, '/auth/setup', admin);
    const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
    await post(context, origin, '/calendar/events', {
      calendar_id: calendar.id, summary: 'Floating', start: '2027-03-14T09:00',
    });
    const icalendar = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', 'BEGIN:VEVENT',
      'UID:zoned@example.test', 'DTSTAMP:20260101T000000Z', 'DTSTART:20270314T140000Z',
      'SUMMARY:Zoned', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
    await post(context, origin, '/calendar/events', { calendar_id: calendar.id, icalendar });
    const page = await context.newPage();
    await page.goto(origin + '/calendar?view=agenda&date=2027-03-14');
    const events = page.locator('.agenda-events li');
    await expect(events.first().getByRole('button', { name: 'Zoned' })).toBeVisible();
    await expect(events.first().locator('time')).toHaveText('7:00 AM');
    await expect(events.nth(1).getByRole('button', { name: 'Floating' })).toBeVisible();
    await events.first().getByRole('button', { name: 'Zoned' }).click();
    await page.getByRole('button', { name: 'Edit event' }).click();
    await expect(page.getByLabel('Start', { exact: true })).toHaveValue('2027-03-14T14:00');
    await page.getByLabel('Event title').fill('Zoned meeting');
    await page.getByRole('button', { name: 'Save event' }).click();
    await expect(events.first().getByRole('button', { name: 'Zoned meeting' })).toBeVisible();
  } finally {
    await context.close();
  }
});

test('creates, reads, edits and deletes a local Contact', async ({ page }) => {
  await page.goto('/setup');
  await page.getByLabel('Email', { exact: true }).fill(admin.email);
  await page.getByLabel('Password', { exact: true }).fill(admin.password);
  await page.getByRole('button', { name: 'Create admin', exact: true }).click();
  await expect(page.getByTestId('workspace-shell')).toBeVisible();
  await page.goto('/contacts');
  await page.getByLabel('Address Book name').fill('Friends');
  await page.getByRole('button', { name: 'Create Address Book' }).click();
  await page.getByRole('button', { name: 'New Contact' }).click();
  await page.getByLabel('First name').fill('Ada');
  await page.getByLabel('Last name').fill('Lovelace');
  await page.getByRole('button', { name: 'Add detail' }).click();
  await page.getByLabel('Label', { exact: true }).fill('Personal');
  await page.getByLabel('Email', { exact: true }).fill('ada&friends@example.test');
  await page.getByLabel('Detail type').selectOption('ADR');
  await page.getByRole('button', { name: 'Add detail' }).click();
  await page.getByLabel('Street address').fill('1 Main St\nSuite 2');
  await page.getByLabel('City').fill('Springfield');
  await page.getByLabel('Detail type').selectOption('NOTE');
  await page.getByRole('button', { name: 'Add detail' }).click();
  await page.getByLabel('Note', { exact: true }).fill('Literal <strong>text</strong>');
  await page.getByRole('button', { name: 'Save Contact' }).click();
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: 'Ada Lovelace' }).click();
  await page.setViewportSize({ width: 640, height: 900 });
  await expect(page.getByRole('button', { name: 'Back to Contacts' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit Contact' }).click();
  await page.getByLabel('First name').fill('Augusta Ada');
  await page.getByRole('button', { name: 'Save Contact' }).click();
  await expect(page.getByRole('heading', { name: 'Augusta Ada Lovelace' })).toBeVisible();
  await expect(page.getByText('Email · Personal')).toBeVisible();
  await expect(page.getByRole('link', { name: 'ada&friends@example.test' })).toHaveAttribute('href', 'mailto:ada%26friends@example.test');
  await expect(page.getByText('1 Main St Suite 2 Springfield')).toBeVisible();
  const viewVCard = page.getByRole('button', { name: 'View raw vCard' });
  await viewVCard.click();
  const vCardDialog = page.getByRole('dialog', { name: 'Raw vCard' });
  const source = vCardDialog.getByRole('region', { name: 'vCard source' });
  await expect(source).toContainText('FN:Augusta Ada Lovelace');
  await expect(source).toContainText('item1.X-ABLABEL:Personal');
  await expect(source).toContainText('NOTE:Literal <strong>text</strong>');
  await expect(source.locator('strong')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(vCardDialog).toBeHidden();
  await expect(viewVCard).toBeFocused();
  await page.getByRole('button', { name: 'Delete Contact' }).click();
  await page.getByRole('button', { name: 'Confirm deletion' }).click();
  await expect(page.getByText('No contacts in this Address Book')).toBeVisible();
});

test('crops, replaces, and removes a Contact photo', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/address-books', { name: 'Friends' });
  await page.goto('/contacts');
  const list = page.getByRole('region', { name: 'Contact list' });
  const detail = page.getByRole('region', { name: 'Contact details' });
  const crop = page.getByRole('dialog', { name: 'Crop photo' });
  const portrait = detail.getByRole('img', { name: 'Contact photo' });

  const imageFile = async (left: string, right: string, type = 'image/png') => {
    const encoded = await page.evaluate(([first, second, mime]) => {
      const canvas = document.createElement('canvas');
      canvas.width = 240;
      canvas.height = 120;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = first;
      ctx.fillRect(0, 0, 120, 120);
      ctx.fillStyle = second;
      ctx.fillRect(120, 0, 120, 120);
      return canvas.toDataURL(mime).split(',')[1]!;
    }, [left, right, type] as const);
    return { name: type === 'image/jpeg' ? 'portrait.jpg' : 'portrait.png', mimeType: type, buffer: Buffer.from(encoded, 'base64') };
  };
  const checkPixel = async (image: typeof portrait, rgb: number[]) => {
    await expect(image).toBeVisible();
    await expect.poll(async () => {
      const pixel = await image.evaluate((node: HTMLImageElement) => {
        if (!node.complete || !node.naturalWidth) return null;
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d')!;
        context.drawImage(node, node.naturalWidth / 4, node.naturalHeight / 2, 1, 1, 0, 0, 1, 1);
        return Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3);
      });
      return pixel?.every((channel, index) => Math.abs(channel - rgb[index]!) <= 5);
    }).toBe(true);
  };

  await page.getByRole('button', { name: 'New Contact' }).click();
  await detail.getByLabel('First name').fill('Ada');
  await detail.getByLabel('Last name').fill('Lovelace');
  await detail.getByLabel('Upload photo').setInputFiles(await imageFile('#ff0000', '#0000ff'));
  await expect(crop).toBeVisible();
  await crop.getByLabel('Horizontal position').press('End');
  await crop.getByLabel('Zoom').press('ArrowRight');
  await crop.getByRole('button', { name: 'Use crop' }).click();
  await detail.getByRole('button', { name: 'Save Contact' }).click();
  await expect(detail.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  const row = list.getByRole('button', { name: 'Ada Lovelace' });
  await checkPixel(portrait, [0, 0, 255]);
  await checkPixel(row.locator('img'), [0, 0, 255]);
  const photoURL = await portrait.getAttribute('src');
  if (!photoURL) throw new Error('Contact photo has no URL');
  expect((await context.request.get(origin + photoURL)).headers()['content-type']).toBe('image/jpeg');

  await page.reload();
  await row.click();
  await checkPixel(portrait, [0, 0, 255]);
  await detail.getByRole('button', { name: 'Edit Contact' }).click();
  await detail.getByLabel('Replace photo').setInputFiles({
    name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('invalid image data'),
  });
  await expect(detail.getByRole('alert')).toContainText('Choose a valid JPEG or PNG');
  await checkPixel(portrait, [0, 0, 255]);
  const oversized = await imageFile('#ff0000', '#0000ff');
  oversized.buffer.writeUInt32BE(10_000, 16);
  oversized.buffer.writeUInt32BE(10_000, 20);
  await detail.getByLabel('Replace photo').setInputFiles(oversized);
  await expect(detail.getByRole('alert')).toContainText('40 megapixels');
  await checkPixel(portrait, [0, 0, 255]);
  await detail.getByLabel('Organization').fill('Analytical Engine');
  await detail.getByRole('button', { name: 'Save Contact' }).click();
  await expect(detail.getByText('Analytical Engine')).toBeVisible();
  await checkPixel(portrait, [0, 0, 255]);

  await detail.getByRole('button', { name: 'Edit Contact' }).click();
  const newPhoto = await imageFile('#00ff00', '#ffff00', 'image/jpeg');
  await detail.getByLabel('Replace photo').setInputFiles(newPhoto);
  await expect(crop).toBeVisible();
  await crop.getByLabel('Horizontal position').press('Home');
  await page.keyboard.press('Escape');
  // Picking again at once opens a fresh crop dialog.
  await detail.getByLabel('Replace photo').setInputFiles(newPhoto);
  await expect(crop).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(crop).toBeHidden();
  await checkPixel(portrait, [0, 0, 255]);

  await detail.getByLabel('Replace photo').setInputFiles(newPhoto);
  await crop.getByLabel('Horizontal position').press('Home');
  await crop.getByRole('button', { name: 'Use crop' }).click();
  await detail.getByRole('button', { name: 'Save Contact' }).click();
  await checkPixel(portrait, [0, 255, 0]);
  await checkPixel(row.locator('img'), [0, 255, 0]);

  await detail.getByRole('button', { name: 'Edit Contact' }).click();
  await detail.getByRole('button', { name: 'Remove photo' }).click();
  await detail.getByRole('button', { name: 'Cancel', exact: true }).click();
  await checkPixel(portrait, [0, 255, 0]);
  await detail.getByRole('button', { name: 'Edit Contact' }).click();
  await detail.getByRole('button', { name: 'Remove photo' }).click();
  await detail.getByRole('button', { name: 'Save Contact' }).click();
  await expect(portrait).toHaveCount(0);
  await expect(row.locator('img')).toHaveCount(0);
});

test('reloads a stale Contact before saving or deleting it', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'Friends' });
  const contact = await post<{ id: string }>(context, origin, '/address-books/' + book.id + '/contacts', {
    first_name: 'Ada', last_name: 'Lovelace',
  });
  await page.goto('/contacts');
  await page.getByRole('button', { name: 'Ada Lovelace' }).click();
  const path = '/api/v1/contacts/' + contact.id;
  const updateElsewhere = async (firstName: string) => {
    const current = await page.request.get(path);
    await expect(current).toBeOK();
    const etag = current.headers().etag;
    if (!etag) throw new Error('Contact GET did not return an ETag');
    const update = await page.request.patch(path, {
      headers: { Origin: origin, 'If-Match': etag },
      data: { first_name: firstName },
    });
    await expect(update).toBeOK();
  };
  await page.getByRole('button', { name: 'Edit Contact' }).click();
  await page.getByLabel('First name').fill('Draft');
  await updateElsewhere('Augusta');
  await page.getByRole('button', { name: 'Save Contact' }).click();
  await expect(page.getByRole('alert')).toContainText('changed');
  await expect(page.getByLabel('First name')).toHaveValue('Draft');
  await expect(page.getByRole('button', { name: 'Save Contact' })).toBeDisabled();
  await page.getByRole('button', { name: 'Reload Contact' }).click();
  await expect(page.getByLabel('First name')).toHaveValue('Augusta');
  await page.getByLabel('Last name').fill('Byron');
  await page.getByRole('button', { name: 'Save Contact' }).click();
  await expect(page.getByRole('heading', { name: 'Augusta Byron' })).toBeVisible();

  await page.getByRole('button', { name: 'Delete Contact' }).click();
  await updateElsewhere('Ada Augusta');
  await page.getByRole('button', { name: 'Confirm deletion' }).click();
  await expect(page.getByRole('button', { name: 'Confirm deletion' })).toBeDisabled();
  await page.getByRole('button', { name: 'Reload Contact' }).click();
  await expect(page.getByText('Delete Ada Augusta Byron from this Address Book?')).toBeVisible();
  await page.getByRole('button', { name: 'Confirm deletion' }).click();
  await expect(page.getByText('No contacts in this Address Book')).toBeVisible();
});

test('DAV settings provide copyable credentials for live discovery', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const credential = await post<{ password: string }>(context, origin, '/me/app-passwords', { label: 'Calendar client' });

  await page.goto('/settings/security');
  const settings = page.getByRole('region', { name: 'App Passwords' });
  const urlField = settings.getByRole('textbox', { name: 'DAV server URL' });
  const usernameField = settings.getByRole('textbox', { name: 'DAV username' });
  await expect(urlField).toHaveValue(/^http:\/\/127\.0\.0\.1\/dav\/admin-[a-f0-9]{12}\/$/);
  const serverURL = new URL(await urlField.inputValue());
  const username = await usernameField.inputValue();
  expect(serverURL.pathname).toBe('/dav/' + username + '/');

  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await urlField.locator('..').getByRole('button', { name: 'Copy' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(serverURL.href);
  await usernameField.locator('..').getByRole('button', { name: 'Copy' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(username);

  // The fixture's configured public URL has no port. Use the ephemeral
  // listener for the HTTP request while checking the advertised principal.
  const response = await context.request.fetch(origin + serverURL.pathname, {
    method: 'PROPFIND',
    headers: {
      Authorization: 'Basic ' + Buffer.from(username + ':' + credential.password).toString('base64'),
      Depth: '0',
    },
  });
  expect(response.status()).toBe(207);
  expect(await response.text()).toContain(serverURL.pathname + 'calendars/');
});

test('creates nickname-only and company-only Contacts with labeled dates', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/address-books', { name: 'Friends' });
  await page.goto('/contacts');
  const newContact = page.getByRole('button', { name: 'New Contact' });
  const saveContact = page.getByRole('button', { name: 'Save Contact' });
  const detailType = page.getByLabel('Detail type');
  const addDetail = page.getByRole('button', { name: 'Add detail' });
  await newContact.click();
  await detailType.selectOption('NICKNAME');
  await addDetail.click();
  await page.getByLabel('Nickname', { exact: true }).fill('Augusta');
  await saveContact.click();
  await expect(page.getByRole('heading', { name: 'Augusta' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Augusta' })).toBeVisible();

  await newContact.click();
  await page.getByLabel('Organization').fill('Analytical Engine');
  await detailType.selectOption('X-ABDATE');
  await addDetail.click();
  await page.getByLabel('Label', { exact: true }).fill('Founding date');
  await page.getByLabel('Other important date', { exact: true }).fill('2000-01-01');
  await saveContact.click();
  await expect(page.getByRole('heading', { name: 'Analytical Engine' })).toBeVisible();
  await expect(page.getByText('Other important date · Founding date')).toBeVisible();
  await expect(page.getByText('2000-01-01')).toBeVisible();
});

test('manages Contact Groups from the sidebar and Contact card', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'Personal' });
  const work = await post<{ id: string }>(context, origin, '/address-books', { name: 'Work' });
  for (const first_name of ['Ada', 'Lin', 'Grace']) {
    await post(context, origin, '/address-books/' + book.id + '/contacts', { first_name });
  }
  await post(context, origin, '/address-books/' + work.id + '/contacts', { first_name: 'Pat' });
  await page.goto('/contacts');
  await expect(page.getByRole('button', { name: 'Personal', exact: true })).toHaveAttribute('aria-current', 'true');

  await page.getByRole('button', { name: 'New Group' }).click();
  await page.getByLabel('Group name').fill('Neighbors');
  await page.getByRole('button', { name: 'Create Group' }).click();
  await page.getByRole('button', { name: 'Neighbors', exact: true }).click();
  await expect(page.getByText('No Contacts in this Group')).toBeVisible();

  await page.getByRole('button', { name: 'Add members', exact: true }).click();
  await expect(page.getByText('Select Contacts to add to the Group.')).toBeVisible();
  await expect(page.getByLabel('Group for selected Contacts').locator('option:checked')).toHaveText('Neighbors');
  await page.getByRole('checkbox', { name: 'Select Ada' }).check();
  await page.getByRole('checkbox', { name: 'Select Lin' }).check();
  await page.getByRole('button', { name: 'Add selected Contacts' }).click();
  await page.getByRole('button', { name: 'Neighbors', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Ada', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Lin', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Grace', exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: 'Rename Group' }).click();
  await page.getByLabel('Group name').fill('Friends');
  await page.getByRole('button', { name: 'Save name' }).click();
  await expect(page.getByRole('button', { name: 'Friends', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Ada', exact: true }).click();
  const detail = page.getByRole('region', { name: 'Contact details' });
  await expect(detail.getByText('Friends', { exact: true })).toBeVisible();
  await detail.getByRole('button', { name: 'Remove from Friends' }).click();
  await expect(detail.getByRole('button', { name: 'Remove from Friends' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Ada', exact: true })).toHaveCount(0);

  await detail.getByLabel('Group for this Contact').selectOption({ label: 'Friends' });
  await detail.getByRole('button', { name: 'Add to Group' }).click();
  await expect(detail.getByRole('button', { name: 'Remove from Friends' })).toBeVisible();

  await page.getByRole('button', { name: 'Work', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Pat', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Friends', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Personal', exact: true }).click();
  await page.getByRole('button', { name: 'Friends', exact: true }).click();
  await page.getByRole('button', { name: 'Delete Group' }).click();
  await page.getByRole('button', { name: 'Confirm Group deletion' }).click();
  await expect(page.getByRole('button', { name: 'Friends', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Ada', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Lin', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Grace', exact: true })).toBeVisible();
});

test('shows live read-only Birthdays and opens the source Contact', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/address-books', { name: 'Family' });
  const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'Work' });
  const prefs = await context.request.get(origin + '/api/v1/me/preferences');
  await expect(await context.request.patch(origin + '/api/v1/me/preferences', {
    headers: { Origin: origin, 'If-Match': prefs.headers().etag! },
    data: { calendar_timezone: 'Pacific/Honolulu' },
  })).toBeOK();
  const calendarURL = '/calendar?view=agenda&date=2027-03-13';
  const connected = page.waitForResponse((response) =>
    response.url() === origin + '/api/v1/events' && response.ok());
  await page.goto(calendarURL);
  await connected;
  const visibility = page.getByRole('checkbox', { name: 'Show Birthdays', exact: true });
  await expect(visibility).toBeChecked();
  await expect(page.getByText('Read only', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'New event', exact: true })).toBeDisabled();
  await expect(page.getByText('No events in this period.')).toBeVisible();

  const contact = await post<{ id: string; details: components['schemas']['Detail'][] }>(context, origin,
    '/address-books/' + book.id + '/contacts', {
      first_name: 'Ada', last_name: 'Lovelace',
      details: [{ kind: 'BDAY', line: -1, label: '', value: '--0314' }],
    });
  const entry = page.getByRole('link', { name: 'Ada Lovelace’s birthday', exact: true });
  await expect(entry).toBeVisible();
  await expect(page.getByText('All day · Birthdays', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Sunday, March 14, 2027' })).toBeVisible();

  await visibility.click();
  await expect(visibility).not.toBeChecked();
  await expect(entry).toHaveCount(0);
  await page.reload();
  await expect(visibility).not.toBeChecked();
  await expect(entry).toHaveCount(0);
  await visibility.click();
  await expect(visibility).toBeChecked();
  await expect(entry).toBeVisible();

  await entry.click();
  await expect(page).toHaveURL(new RegExp('/contacts\\?contact=' + contact.id + '$'));
  await expect(page.getByRole('heading', { name: 'Ada Lovelace', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Work', exact: true })).toHaveAttribute('aria-current', 'true');
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Ada Lovelace', exact: true })).toBeVisible();
  await page.goto(calendarURL.replace('2027', '2028'));
  await expect(entry).toBeVisible();

  const path = origin + '/api/v1/contacts/' + contact.id;
  const current = await context.request.get(path);
  const changed = await context.request.patch(path, {
    headers: { Origin: origin, 'If-Match': current.headers().etag! },
    data: { first_name: 'Augusta', details: [{ ...contact.details[0], value: '--0315' }] },
  });
  await expect(changed).toBeOK();
  const updatedEntry = page.getByRole('link', { name: 'Augusta Lovelace’s birthday', exact: true });
  await expect(updatedEntry).toBeVisible();
  await expect(entry).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Wednesday, March 15, 2028' })).toBeVisible();
  await expect(await context.request.delete(path, {
    headers: { Origin: origin, 'If-Match': changed.headers().etag! },
  })).toBeOK();
  await expect(updatedEntry).toHaveCount(0);
});

test('coalesces Contact changes and refreshes Birthdays during the initial read', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'Friends' });
  const connected = page.waitForResponse((response) =>
    response.url() === origin + '/api/v1/events' && response.ok());
  await page.goto('/contacts');
  await connected;

  let read: () => void = () => {};
  const readSnapshot = new Promise<void>((resolve) => { read = resolve; });
  let release: () => void = () => {};
  const releaseSnapshot = new Promise<void>((resolve) => { release = resolve; });
  let reads = 0;
  await page.route('**/api/v1/calendar/birthdays?*', async (route) => {
    reads++;
    if (reads !== 1) {
      await route.continue();
      return;
    }
    const snapshot = await route.fetch();
    read();
    await releaseSnapshot;
    // A fresh request can cancel this stale response.
    await route.fulfill({ response: snapshot }).catch(() => {});
  });

  try {
    await page.getByRole('link', { name: 'Calendar', exact: true }).click();
    await readSnapshot;
    const today = await page.evaluate(() => {
      const date = new Date();
      return String(date.getMonth() + 1).padStart(2, '0') + String(date.getDate()).padStart(2, '0');
    });
    const names = ['Grace', 'Ada', 'Mary'];
    await Promise.all(names.map((first_name) => post(context, origin, '/address-books/' + book.id + '/contacts', {
      first_name,
      details: [{ kind: 'BDAY', line: -1, label: '', value: '--' + today }],
    })));
    for (const name of names) await expect(page.getByRole('link', { name: name + '’s birthday' })).toBeVisible();
    expect(reads).toBe(2);
  } finally {
    release();
  }
});

test('moves and deletes selected Contacts with conditional writes', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const source = await post<{ id: string }>(context, origin, '/address-books', { name: 'Personal' });
  await post(context, origin, '/address-books', { name: 'Work' });
  const cards = '/address-books/' + source.id + '/contacts';
  const ada = await post<{ id: string; etag: string }>(context, origin, cards, { first_name: 'Ada' });
  await post(context, origin, cards, { first_name: 'Lin' });

  await page.goto('/contacts');
  await page.getByRole('button', { name: 'Personal', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Select Ada' }).check();
  await page.getByRole('checkbox', { name: 'Select Lin' }).check();
  await expect(page.getByRole('status').filter({ hasText: '2 selected' })).toBeVisible();
  await page.getByRole('button', { name: 'Move selected Contacts', exact: true }).click();
  const move = page.getByRole('dialog', { name: 'Move 2 Contacts' });
  const destination = move.getByLabel('Destination Address Book');
  await expect(destination.locator('option')).toHaveText(['Choose an Address Book', 'Work']);
  await expect(move.getByRole('button', { name: 'Move Contacts', exact: true })).toBeDisabled();
  await destination.selectOption({ label: 'Work' });
  await move.getByRole('button', { name: 'Move Contacts', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Moved 2 Contacts to Work.' })).toBeVisible();
  await expect(page.getByText('No contacts in this Address Book')).toBeVisible();

  await page.getByRole('button', { name: 'Work', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Select Ada' }).check();
  await page.getByRole('checkbox', { name: 'Select Lin' }).check();
  const deleteSelection = page.getByRole('button', { name: 'Delete selected Contacts', exact: true });
  await deleteSelection.click();
  const confirm = page.getByRole('dialog', { name: 'Delete 2 Contacts?' });
  await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await expect(deleteSelection).toBeFocused();

  const contactURL = origin + '/api/v1/contacts/' + ada.id;
  const latest = await context.request.get(contactURL);
  await expect(latest).toBeOK();
  expect(latest.headers().etag).not.toBe(ada.etag);
  await expect(await context.request.patch(contactURL, {
    headers: { Origin: origin, 'If-Match': latest.headers().etag! }, data: { first_name: 'Ada Updated' },
  })).toBeOK();
  await deleteSelection.click();
  await confirm.getByRole('button', { name: 'Delete Contacts', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Ada: The Contact has changed' })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Select Lin' })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'Select Ada Updated' })).toBeChecked();

  await page.getByRole('button', { name: 'Clear selection' }).click();
  await page.getByRole('checkbox', { name: 'Select Lin' }).check();
  await page.getByRole('checkbox', { name: 'Select Ada Updated' }).check();
  await page.getByRole('button', { name: 'Ada Updated', exact: true }).click();
  await page.getByRole('button', { name: 'Edit Contact' }).click();
  await page.getByLabel('First name').fill('Ada Lovelace');
  await page.getByRole('button', { name: 'Save Contact' }).click();
  await expect(page.getByRole('checkbox', { name: 'Select Ada Lovelace' })).toBeChecked();
  await deleteSelection.click();
  await confirm.getByRole('button', { name: 'Delete Contacts', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Deleted 2 Contacts.' })).toBeVisible();
  await expect(page.getByText('No contacts in this Address Book')).toBeVisible();
});

test('authors and changes a recurring Calendar series from a later occurrence', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/calendars', { name: 'Personal' });
  await page.goto('/calendar?view=week&date=2027-03-15');
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  const quick = page.getByRole('dialog', { name: 'New event' });
  await quick.getByLabel('Event title').fill('Studio hours');
  await quick.getByLabel('All day').check();
  await quick.getByRole('button', { name: 'More options' }).click();
  const options = page.getByRole('dialog', { name: 'Event options' });
  await options.getByRole('combobox', { name: 'Repeat', exact: true }).selectOption('custom');
  await options.getByLabel('Repeat every').fill('1');
  await options.getByRole('combobox', { name: 'Repeat unit', exact: true }).selectOption('weekly');
  await options.getByRole('checkbox', { name: 'Monday', exact: true }).check();
  await options.getByRole('checkbox', { name: 'Wednesday', exact: true }).check();
  await options.getByRole('combobox', { name: 'Repeat ends', exact: true }).selectOption('count');
  await options.getByLabel('Occurrence count').fill('3');
  await options.getByRole('button', { name: 'Save event' }).click();
  const occurrence = page.getByRole('button', { name: 'Studio hours', exact: true });
  await expect(occurrence).toHaveCount(2);
  await occurrence.nth(1).click();
  const details = page.getByRole('dialog', { name: 'Studio hours' });
  await expect(details.locator('time').first()).toHaveAttribute('datetime', '2027-03-17');
  await details.getByRole('button', { name: 'Edit event', exact: true }).click();
  const scope = page.getByRole('dialog', { name: 'Edit recurring event' });
  await scope.getByRole('radio', { name: 'Entire series' }).check();
  await scope.getByRole('button', { name: 'Continue' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit series' });
  await expect(editor.getByLabel('Start', { exact: true })).toHaveValue('2027-03-15');
  await editor.getByRole('combobox', { name: 'Repeat', exact: true }).selectOption('daily');
  await editor.getByLabel('Occurrence count').fill('4');
  await editor.getByRole('button', { name: 'Save series', exact: true }).click();
  await expect(occurrence).toHaveCount(4);

  await occurrence.nth(3).click();
  await details.getByRole('button', { name: 'Delete event', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: 'Delete recurring event?' });
  await confirm.getByRole('radio', { name: 'Entire series' }).check();
  await expect(confirm.getByText('This deletes every occurrence in the series.')).toBeVisible();
  await confirm.getByRole('button', { name: 'Delete series', exact: true }).click();
  await expect(occurrence).toHaveCount(0);
});

test('previews and imports vCards into a new Address Book and exports Contacts', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await page.goto('/contacts');
  await page.getByRole('button', { name: 'Import vCard' }).click();
  const dialog = page.getByRole('dialog', { name: 'Import vCard' });
  await dialog.getByLabel('New Address Book name').fill('Imported Friends');
  const card = 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ada Lovelace\r\nN:Lovelace;Ada;;;\r\nUID:ada\r\nitem1.EMAIL:ada@example.test\r\nitem1.X-ABLABEL:Personal\r\nEND:VCARD\r\n';
  const group = 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Friends\r\nUID:friends\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nX-ADDRESSBOOKSERVER-MEMBER:ada\r\nEND:VCARD\r\n';
  await dialog.getByLabel('vCard file').setInputFiles({
    name: 'contacts.vcf',
    mimeType: 'text/vcard',
    buffer: Buffer.from(group + card + 'BEGIN:VCARD\nVERSION:5.0\nEND:VCARD\n'),
  });
  await dialog.getByRole('button', { name: 'Preview import' }).click();
  await expect(dialog.getByText('1 Contact · 1 Group · 1 malformed · 0 UID collisions')).toBeVisible();
  await expect(dialog.getByText('Expected a single VERSION of 3.0 or 4.0.')).toBeVisible();
  await expect(dialog.getByLabel('Duplicate policy')).toHaveValue('skip');
  await dialog.getByRole('button', { name: 'Import cards' }).click();
  await expect(dialog.getByText('2 created · 0 updated · 0 skipped · 1 malformed')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect(page.getByRole('button', { name: 'Imported Friends' })).toHaveAttribute('aria-current', 'true');
  await page.getByRole('button', { name: 'Ada Lovelace' }).click();
  await expect(page.getByText('Email · Personal')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove from Friends' })).toBeVisible();

  async function download(action: () => Promise<void>, filename: string) {
    const [file] = await Promise.all([page.waitForEvent('download'), action()]);
    expect(file.suggestedFilename()).toBe(filename);
    const stream = await file.createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe(card);
  }
  await download(() => page.getByRole('link', { name: 'Export Contact', exact: true }).click(), 'contact.vcf');
  await page.getByRole('checkbox', { name: 'Select Ada Lovelace' }).check();
  await download(() => page.getByRole('button', { name: 'Export selected Contacts' }).click(), 'contacts.vcf');

  await page.getByRole('button', { name: 'Import vCard' }).click();
  await expect(dialog.getByLabel('Import into Address Book').locator('option:checked')).toHaveText('Imported Friends');
  await dialog.getByLabel('vCard file').setInputFiles({
    name: 'contacts.vcf', mimeType: 'text/vcard', buffer: Buffer.from(group + card),
  });
  await dialog.getByRole('button', { name: 'Preview import' }).click();
  await expect(dialog.getByText('1 Contact · 1 Group · 0 malformed · 2 UID collisions')).toBeVisible();
  await dialog.getByLabel('Duplicate policy').selectOption('duplicate');
  await dialog.getByRole('button', { name: 'Import cards' }).click();
  await expect(dialog.getByText('2 created · 0 updated · 0 skipped · 0 malformed')).toBeVisible();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.getByRole('button', { name: 'Ada Lovelace', exact: true })).toHaveCount(2);
});

test('searches Contacts in place and opens a card from the Command Palette', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const home = await post<{ id: string }>(context, origin, '/address-books', { name: 'Personal' });
  const work = await post<{ id: string }>(context, origin, '/address-books', { name: 'Work' });
  const ada = await post<{ id: string }>(context, origin, '/address-books/' + home.id + '/contacts', {
    first_name: 'Áda', last_name: 'Quartz',
    details: [
      { line: -1, kind: 'NOTE', label: '', value: 'Literal <strong>ridge</strong> notes' },
      { line: -1, kind: 'TEL', label: '', value: '+1 (415) 555-6327' },
    ],
  });
  await post(context, origin, '/address-books/' + home.id + '/contacts', { first_name: 'Lin Quartz' });
  await post(context, origin, '/address-books/' + work.id + '/contacts', { first_name: 'Grace Quartz' });
  const group = await post<{ id: string; etag: string }>(context, origin, '/address-books/' + home.id + '/groups', { name: 'Neighbors' });
  await expect(await context.request.patch(origin + '/api/v1/contact-groups/' + group.id, {
    headers: { Origin: origin, 'If-Match': group.etag },
    data: { add_contact_ids: [ada.id] },
  })).toBeOK();

  await page.goto('/contacts');
  const search = page.getByRole('searchbox', { name: 'Search Contacts' });
  await expect(search).toBeVisible();
  await page.keyboard.press('/');
  await expect(search).toBeFocused();
  await search.fill('quar');
  const contactsSearch = page.getByRole('search', { name: 'Search Contacts' });
  await expect(contactsSearch.getByRole('status')).toHaveText('3 matching Contacts');
  await contactsSearch.getByLabel('Address Book').selectOption({ label: 'Personal' });
  await expect(contactsSearch.getByRole('status')).toHaveText('2 matching Contacts');
  await contactsSearch.getByLabel('Contact Group').selectOption({ label: 'Neighbors' });
  await expect(contactsSearch.getByRole('status')).toHaveText('1 matching Contact');
  await search.fill('ridge');
  const hit = contactsSearch.getByRole('button', { name: /Áda Quartz/ });
  await expect(hit).toContainText('Literal <strong>ridge</strong> notes');
  await expect(hit.locator('mark')).toHaveText('ridge');
  await expect(hit.locator('strong')).toHaveCount(0);
  await hit.click();
  await expect(page.getByRole('heading', { name: 'Áda Quartz' })).toBeVisible();
  await search.press('Escape');
  await expect(search).toHaveValue('');

  await page.goto('/contacts?q=4155556327');
  await expect(search).toHaveValue('4155556327');
  await expect(contactsSearch.getByRole('button', { name: /Áda Quartz/ })).toBeVisible();

  await page.goto('/mail');
  await expect(page.getByTestId('workspace-shell')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Search and commands' });
  const command = palette.getByRole('combobox');
  const contacts = palette.getByRole('group', { name: 'Contacts', exact: true });
  await command.fill('quartz');
  await expect(contacts.getByRole('option', { name: /Áda Quartz/ })).toBeVisible();
  await command.fill('contacts:ridge');
  await expect(contacts.getByRole('option', { name: /Áda Quartz/ })).toBeVisible();
  await expect(palette.getByRole('group', { name: /^(Notes|Drive)$/ })).toHaveCount(0);
  await contacts.getByRole('option', { name: 'See all in Contacts' }).click();
  await expect(search).toHaveValue('ridge');
  await expect(contactsSearch.getByRole('status')).toHaveText('1 matching Contact');
  await hit.click();
  await page.getByRole('button', { name: 'Edit Contact' }).click();
  await page.getByLabel('First name').fill('Draft name');
  await search.fill('');
  await search.pressSequentially('quartz');
  await expect(page).toHaveURL((url) => url.searchParams.get('q') === 'quartz');
  await search.press('Escape');
  await expect(page).toHaveURL((url) => !url.searchParams.has('q') && url.searchParams.get('contact') === ada.id);
  await expect(page.getByLabel('First name')).toHaveValue('Draft name');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();

  await page.keyboard.press('ControlOrMeta+k');
  await command.fill('contacts:ridge');
  await contacts.getByRole('option', { name: /Áda Quartz/ }).click();
  await expect(page).toHaveURL(new RegExp('/contacts\\?contact=' + ada.id));
  await expect(page.getByRole('heading', { name: 'Áda Quartz' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Áda Quartz' })).toBeVisible();
});

test('changes and removes single and following Calendar occurrences', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  await post(context, origin, '/calendar/events', {
    calendar_id: calendar.id, summary: 'Workshop', start: '2027-03-15',
    recurrence: { frequency: 'daily', count: 6 },
  });
  await page.goto('/calendar?view=week&date=2027-03-15');
  const workshop = page.getByRole('button', { name: 'Workshop', exact: true });
  await expect(workshop).toHaveCount(6);

  await workshop.nth(1).click();
  const details = page.getByRole('dialog', { name: 'Workshop', exact: true });
  await details.getByRole('button', { name: 'Edit event' }).click();
  const scope = page.getByRole('dialog', { name: 'Edit recurring event' });
  await expect(scope.getByRole('group', { name: 'Apply to' }).getByRole('radio')).toHaveCount(3);
  await expect(scope.getByRole('radio', { name: 'This occurrence', exact: true })).toBeChecked();
  await scope.getByRole('button', { name: 'Continue' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit event', exact: true });
  await expect(editor.getByLabel('Start', { exact: true })).toHaveValue('2027-03-16');
  await expect(editor.getByRole('combobox', { name: 'Repeat', exact: true })).toHaveCount(0);
  await editor.getByLabel('Event title').fill('Workshop exception');
  await editor.getByRole('button', { name: 'Save event' }).click();
  const exception = page.getByRole('button', { name: 'Workshop exception', exact: true });
  await expect(exception).toHaveCount(1);
  await expect(workshop).toHaveCount(5);

  await workshop.nth(2).click();
  await details.getByRole('button', { name: 'Edit event' }).click();
  await scope.getByRole('radio', { name: 'This and following occurrences' }).check();
  await scope.getByRole('button', { name: 'Continue' }).click();
  await expect(editor.getByLabel('Start', { exact: true })).toHaveValue('2027-03-18');
  await editor.getByLabel('Event title').fill('Future workshop');
  await editor.getByRole('button', { name: 'Save event' }).click();
  const future = page.getByRole('button', { name: 'Future workshop', exact: true });
  await expect(future).toHaveCount(3);
  await expect(workshop).toHaveCount(2);
  await expect(exception).toHaveCount(1);

  const remove = page.getByRole('dialog', { name: 'Delete recurring event?' });
  await exception.click();
  await page.getByRole('dialog', { name: 'Workshop exception' }).getByRole('button', { name: 'Delete event' }).click();
  await expect(remove.getByRole('radio', { name: 'This occurrence', exact: true })).toBeChecked();
  await remove.getByRole('button', { name: 'Delete event', exact: true }).click();
  await expect(exception).toHaveCount(0);

  await future.nth(1).click();
  await page.getByRole('dialog', { name: 'Future workshop' }).getByRole('button', { name: 'Delete event' }).click();
  await remove.getByRole('radio', { name: 'This and following occurrences' }).check();
  await remove.getByRole('button', { name: 'Delete event', exact: true }).click();
  await expect(future).toHaveCount(1);
  await expect(workshop).toHaveCount(2);
});

test('merges selected Contacts only after choosing a survivor and confirming', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'Personal' });
  const path = '/address-books/' + book.id + '/contacts';
  const copy = await post<{ id: string }>(context, origin, path, {
    first_name: 'Ada', last_name: 'Copy',
    details: [{ kind: 'EMAIL', line: -1, label: 'Work', value: 'ada@work.test' }],
  });
  const survivor = await post<{ id: string }>(context, origin, path, {
    first_name: 'Ada', last_name: 'Lovelace',
    details: [{ kind: 'EMAIL', line: -1, label: 'Home', value: 'ada@home.test' }],
  });

  await page.goto('/contacts');
  const merge = page.getByRole('button', { name: 'Merge selected Contacts' });
  await page.getByRole('checkbox', { name: 'Select Ada Copy' }).check();
  await expect(merge).toHaveCount(0);
  await page.getByRole('checkbox', { name: 'Select Ada Lovelace' }).check();
  await merge.click();
  const dialog = page.getByRole('dialog', { name: 'Merge Contacts' });
  const confirm = dialog.getByRole('button', { name: 'Confirm merge' });
  await expect(confirm).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await dialog.getByLabel('Contact to keep').selectOption({ label: 'Ada Lovelace' });
  await expect(dialog.getByText('ada@home.test')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(merge).toBeFocused();
  await expect(page.getByRole('button', { name: 'Ada Copy', exact: true })).toBeVisible();

  async function addDetail(id: string, kind: 'NOTE' | 'TEL', value: string) {
    const path = '/api/v1/contacts/' + id;
    const original = await page.request.get(path);
    await expect(original).toBeOK();
    const etag = original.headers().etag;
    if (!etag) throw new Error('Contact GET did not return an ETag');
    await expect(await page.request.patch(path, {
      headers: { Origin: origin, 'If-Match': etag },
      data: { details: [{ kind, line: -1, label: '', value }] },
    })).toBeOK();
  }
  await addDetail(survivor.id, 'NOTE', 'Updated elsewhere');
  await merge.click();
  await dialog.getByLabel('Contact to keep').selectOption({ label: 'Ada Lovelace' });
  await expect(dialog.getByText('This Contact changed.', { exact: false })).toBeVisible();
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  const selectCopy = page.getByRole('checkbox', { name: 'Select Ada Copy' });
  const selectSurvivor = page.getByRole('checkbox', { name: 'Select Ada Lovelace' });
  await expect(selectSurvivor).not.toBeChecked();
  await selectCopy.check();
  await selectSurvivor.check();

  await addDetail(copy.id, 'TEL', '+15550100');
  await merge.click();
  await dialog.getByLabel('Contact to keep').selectOption({ label: 'Ada Lovelace' });
  await confirm.click();
  await expect(page.getByRole('alert')).toContainText('A selected Contact changed');
  await expect(page.getByRole('button', { name: 'Ada Copy', exact: true })).toBeVisible();
  await page.getByRole('checkbox', { name: 'Select Ada Copy' }).check();
  await page.getByRole('checkbox', { name: 'Select Ada Lovelace' }).check();

  await merge.click();
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Contact to keep').selectOption({ label: 'Ada Lovelace' });
  await confirm.click();
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'ada@home.test' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'ada@work.test' })).toBeVisible();
  await expect(page.getByText('+15550100')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Ada Copy', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Edit Contact' }).click();
  await page.getByLabel('First name').fill('Augusta');
  await page.getByRole('button', { name: 'Save Contact' }).click();
  await expect(page.getByRole('heading', { name: 'Augusta Lovelace' })).toBeVisible();
  await expect(await page.request.get('/api/v1/contacts/' + survivor.id)).toBeOK();
  expect((await page.request.get('/api/v1/contacts/' + copy.id)).status()).toBe(404);

  // Search finds the survivor by the merged phone and forgets the retired copy.
  const search = page.getByRole('searchbox', { name: 'Search Contacts' });
  const status = page.getByRole('search', { name: 'Search Contacts' }).getByRole('status');
  await search.fill('15550100');
  await expect(status).toHaveText('1 matching Contact');
  await expect(page.getByRole('search', { name: 'Search Contacts' }).getByRole('button', { name: /Augusta Lovelace/ })).toBeVisible();
  await search.fill('copy');
  await expect(status).toHaveText('No matching Contacts');
});

test('manages a read-only Calendar subscription from Sync & DAV', async ({ page, context, origin, dataDir }) => {
  await post(context, origin, '/auth/setup', admin);
  const local = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const feed = await post<{ id: string }>(context, origin, '/calendars', { name: 'Published schedule' });
  const event = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: feed.id, summary: 'Community concert', start: '2027-03-14',
  });
  const connection = 'syn_01ab7736-a7a2-7000-8000-000000000003';
  // The HTTP suite uses a policy-checked in-process network fixture. Seed its
  // resulting storage state for native browser interaction with the binary.
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    database.prepare(`
      INSERT INTO sync_connections (id, workspace_id, kind, state)
      SELECT ?, workspace_id, 'ical_feed', 'ready' FROM calendars WHERE id = ?
    `).run(connection, feed.id);
    database.prepare(`
      INSERT INTO calendar_subscriptions (connection_id, origin, source_cipher)
      VALUES (?, 'https://calendar.example.test', '')
    `).run(connection);
    database.prepare('UPDATE calendars SET sync_connection_id = ?, read_only = TRUE, dav_exposed = FALSE WHERE id = ?')
      .run(connection, feed.id);
    database.exec('COMMIT');
  } finally {
    database.close();
  }

  await page.goto('/calendar?view=agenda&date=2027-03-14');
  const eventButton = page.getByRole('button', { name: 'Community concert', exact: true });
  await eventButton.click();
  const details = page.getByRole('dialog', { name: 'Community concert' });
  await expect(details.getByText('Published schedule · Read only')).toBeVisible();
  await expect(details.getByRole('button', { name: 'Edit event' })).toHaveCount(0);
  await expect(details.getByRole('button', { name: 'Delete event' })).toHaveCount(0);
  await details.getByRole('button', { name: 'Copy to Calendar' }).click();
  const copy = page.getByRole('dialog', { name: 'Copy to Calendar' });
  await expect(copy.getByRole('combobox', { name: 'Calendar' })).toHaveValue(local.id);
  await expect(copy.getByRole('option')).toHaveText('Personal');
  await copy.getByRole('button', { name: 'Copy to Calendar' }).click();
  await expect(eventButton).toHaveCount(2);

  await page.getByRole('link', { name: 'Manage connections' }).click();
  await expect(page.getByRole('heading', { name: 'Sync & DAV' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Manage App Passwords in Security' })).toBeVisible();
  await expect(page.getByText('Server URL', { exact: true })).toBeVisible();
  await page.getByLabel('iCalendar feed URL').fill(origin + '/fixture.ics');
  await page.getByRole('button', { name: 'Test URL' }).click();
  await expect(page.getByRole('alert')).toContainText('blocked by the Instance outbound policy');

  const saved = page.getByRole('article', { name: 'Published schedule' });
  await expect(saved.getByText('Up to date')).toBeVisible();
  // The seeded subscription has no readable feed URL, as after Master Key recovery.
  await expect(saved.getByRole('button', { name: 'Sync now for Published schedule' })).toHaveCount(0);
  const disconnect = saved.getByRole('button', { name: 'Disconnect', exact: true });
  await disconnect.click();
  const confirmation = page.getByRole('dialog', { name: 'Disconnect Published schedule?' });
  await expect(confirmation.getByText('1 event affected')).toBeVisible();
  await expect(confirmation.getByRole('radio', { name: 'Remove synced copies from Outpost' })).toBeChecked();
  await expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(disconnect).toBeFocused();
  await disconnect.click();
  await confirmation.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(disconnect).toBeFocused();

  await disconnect.click();
  await confirmation.getByRole('radio', { name: 'Keep as a local Calendar' }).check();
  await confirmation.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(saved).toHaveCount(0);
  // The invoker is gone, so focus lands on the list heading with an announcement.
  await expect(page.getByRole('heading', { name: 'Calendar subscriptions' })).toBeFocused();
  await expect(page.getByRole('status').filter({ hasText: 'Disconnected Published schedule. Kept 1 event as a local Calendar.' })).toBeVisible();
  await page.goto('/calendar?view=agenda&date=2027-03-14');
  const response = await context.request.get(origin + '/api/v1/calendar/events/' + event.id);
  await expect(response).toBeOK();
  await page.getByRole('button', { name: 'Community concert', exact: true }).first().click();
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Edit event' })).toBeVisible();
});

test('searches Calendar immediately, opens a moved occurrence, and restores the prior view', async ({ page, context, origin, browser, dataDir }) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/admin/users', regularUser);
  const adminWorkspace = (await profile(page)).workspace_id;
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Studio' });
  const otherCalendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const userContext = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
  let otherEvent: { id: string };
  let otherWorkspace: string;
  try {
    await post(userContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });
    const userPage = await userContext.newPage();
    otherWorkspace = (await profile(userPage)).workspace_id;
    const privateCalendar = await post<{ id: string }>(userContext, origin, '/calendars', { name: 'Private collection' });
    otherEvent = await post(userContext, origin, '/calendar/events', {
      calendar_id: privateCalendar.id, start: '2027-03-22', summary: 'Café private entry',
    });
  } finally {
    await userContext.close();
  }

  await page.goto('/calendar?view=month&date=2027-03-15');
  await expect(page.getByRole('button', { name: 'Month', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  const quick = page.getByRole('dialog', { name: 'New event' });
  await quick.getByLabel('Event title').fill('Café local session');
  await quick.getByRole('combobox', { name: 'Calendar', exact: true }).selectOption(calendar.id);
  await quick.getByRole('button', { name: 'Save event' }).click();
  await expect(quick).toHaveCount(0);
  await page.keyboard.press('/');
  const search = page.getByRole('search', { name: 'Search Calendar Agenda' });
  const input = search.getByRole('searchbox', { name: 'Search events' });
  await expect(input).toBeFocused();
  await input.fill('cafe');
  const live = search.getByRole('link', { name: /Café local session/ });
  await expect(live.locator('mark')).toHaveText('Café');
  await expect(search.getByRole('link', { name: /Café private entry/ })).toHaveCount(0);

  await search.getByRole('combobox', { name: 'Calendar', exact: true }).selectOption(otherCalendar.id);
  await expect(search.getByText('No matching events')).toBeVisible();
  await search.getByRole('combobox', { name: 'Calendar', exact: true }).selectOption(calendar.id);
  await expect(live).toBeVisible();

  const icalendar = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Outpost Test//EN',
    'BEGIN:VEVENT', 'UID:studio-search', 'DTSTAMP:20260101T000000Z', 'DTSTART;VALUE=DATE:20270314',
    'RRULE:FREQ=WEEKLY;COUNT=3', 'SUMMARY:Studio booking', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:studio-search', 'DTSTAMP:20260101T000000Z', 'RECURRENCE-ID;VALUE=DATE:20270321',
    'DTSTART;VALUE=DATE:20270322', 'SUMMARY:Moved studio booking', 'LOCATION:Print shop',
    'DESCRIPTION:🌲 <strong>Hazelnut</strong>', 'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
  const event = await post<{ id: string }>(context, origin, '/calendar/events', { calendar_id: calendar.id, icalendar });
  await input.fill('studio booking');
  await search.getByLabel('From', { exact: true }).fill('2027-03-22');
  await search.getByLabel('Through', { exact: true }).fill('2027-03-22');
  await expect(search.getByRole('list', { name: 'Matching events' }).getByRole('link')).toHaveCount(1);
  await input.fill('hazelnut');
  const result = search.getByRole('link', { name: /Moved studio booking/ });
  await expect(result.locator('mark')).toHaveText('Hazelnut');
  await expect(result.locator('strong')).toHaveCount(0);
  await expect(result).toContainText('<strong>Hazelnut</strong>');
  await result.click();
  const details = page.getByRole('dialog', { name: 'Moved studio booking' });
  await expect(details.getByText('Print shop')).toBeVisible();
  await expect(details.locator('time').first()).toHaveAttribute('datetime', '2027-03-22');
  await expect(page).toHaveURL((url) => url.searchParams.get('event') === event.id &&
    url.searchParams.get('occurrence') === '2027-03-21');
  const deepLink = page.url();
  await page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);
  await expect(result).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(search).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Month', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page).toHaveURL((url) => url.searchParams.get('date') === '2027-03-15');
  await page.goto(deepLink);
  await expect(details.getByText('Print shop')).toBeVisible();

  await page.goto('/notes');
  const openPalette = () => page.getByRole('button', { name: 'Search and commands' }).click();
  await openPalette();
  const palette = page.getByRole('dialog', { name: 'Search and commands' });
  const paletteInput = palette.getByRole('combobox', { name: 'Search and commands' });
  await paletteInput.fill('calendar:hazelnut');
  const paletteResult = palette.getByRole('option', { name: /Moved studio booking/ });
  await paletteResult.click();
  await expect(details.getByText('Print shop')).toBeVisible();
  await page.keyboard.press('Escape');
  await openPalette();
  await paletteInput.fill('calendar:hazelnut');
  await palette.getByRole('option', { name: 'See all in Calendar' }).click();
  await expect(input).toHaveValue('hazelnut');
  await expect(result).toBeVisible();
  await page.keyboard.press('Escape');

  // Give each event the other Workspace's FTS token. Both rows match only
  // one of the two scope checks for the current authenticated account.
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout=2000');
    const token = (workspace: string) => 'ws' + Buffer.from(workspace).toString('hex');
    const setToken = database.prepare('UPDATE calendar_fts SET ws_token = ? WHERE event_id = ?');
    setToken.run(token(otherWorkspace), event.id);
    setToken.run(token(adminWorkspace), otherEvent.id);
  } finally {
    database.close();
  }
  await page.reload();
  await openPalette();
  await paletteInput.fill('calendar:hazelnut');
  await expect(palette.getByText('No matches')).toBeVisible();
  await paletteInput.fill('calendar:cafe');
  await expect(palette.getByRole('option', { name: /Café local session/ })).toBeVisible();
  await expect(palette.getByRole('option', { name: /Café private entry/ })).toHaveCount(0);
});
