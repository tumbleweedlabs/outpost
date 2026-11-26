import { createHmac } from 'node:crypto';
import type { Page } from '@playwright/test';
import { blockExternalRequests, expect, post, test } from './instance';
import type { components } from '../src/api/schema';

const admin = { email: 'admin@example.test', password: 'outpost smoke admin password' };
const member = { email: 'member@example.test', password: 'outpost smoke member password' };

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
  await post(context, origin, '/admin/users', member);

  // Give the member a separate cookie jar and separate localStorage.
  const memberContext = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
  try {
    const externalRequests = await blockExternalRequests(memberContext, origin);
    await post(memberContext, origin, '/auth/login', { identifier: member.email, password: member.password });

    await page.goto('/settings');
    await expect(page.getByTestId('admin-nav')).toBeVisible();
    const appearance = { theme: 'cobalt', mode: 'dark', surface: 'flat' };
    for (const [key, value] of Object.entries(appearance)) {
      await page.getByTestId('appearance-' + key).selectOption(value);
      await expect(page.locator('html')).toHaveAttribute('data-' + key, value);
    }

    const adminProfile = await profile(page);
    const memberPage = await memberContext.newPage();
    await memberPage.goto('/settings');
    await expect(memberPage.getByTestId('appearance-theme')).toHaveValue('graphite');
    await expect(memberPage.getByTestId('admin-nav')).toHaveCount(0);
    const otherUser = await profile(memberPage);
    expect(adminProfile).toMatchObject({ email: admin.email, is_admin: true });
    expect(otherUser).toMatchObject({ email: member.email, is_admin: false });
    expect(otherUser.workspace_id).not.toBe(adminProfile.workspace_id);

    const path = '/api/v1/me/app-passwords';
    const label = 'Private member DAV credential';
    const credential = await post<{ id: string }>(memberContext, origin, '/me/app-passwords', { label });
    const memberList = await memberContext.request.get(path);
    await expect(memberList).toBeOK();
    expect((await memberList.json()).items).toEqual([expect.objectContaining({ id: credential.id, label })]);

    const adminList = await page.request.get(path);
    await expect(adminList).toBeOK();
    expect((await adminList.json()).items).toEqual([]);
    const crossWorkspace = await page.request.delete(path + '/' + credential.id, {
      headers: { Origin: origin },
    });
    expect(crossWorkspace.status()).toBe(404);
    const preferences = await memberContext.request.get('/api/v1/me/preferences');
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
    expect(externalRequests, 'Member browser requests must stay on the Outpost origin').toEqual([]);
  } finally {
    await memberContext.close();
  }
});
