import type { Locator, Page } from '@playwright/test';
import { admin, expect, post, test } from './instance';
import type { components } from '../src/api/schema';

type Settings = components['schemas']['OIDCSettingsView'];

const issuer = 'https://id.example.test';

/**
 * A stand-in for the identity provider: the settings and link endpoints answer
 * from memory, and "signing in" returns straight to the address Outpost asked for.
 * The server's own refusal of single sign-on only without a linked admin is
 * covered by the Go OIDC tests.
 */
async function fakeProvider(page: Page, origin: string) {
  const state = {
    linked: false,
    patches: [] as Record<string, unknown>[],
    settings: {
      login_mode: 'built_in', issuer: '', client_id: '', client_secret_set: false, display_name: '',
      auto_link_email: false, jit_provisioning: false, allowed_groups: [], admin_groups: [], sync_admin_groups: false,
      rp_initiated_logout: false, managed_fields: [], redirect_uri: origin + '/api/v1/auth/oidc/callback',
    } as Settings,
  };
  await page.route('**/api/v1/admin/settings/oidc', async (route) => {
    if (route.request().method() === 'PATCH') {
      const patch = route.request().postDataJSON() as Record<string, unknown>;
      state.patches.push(patch);
      const { client_secret: secret, ...rest } = patch;
      state.settings = { ...state.settings, ...rest, client_secret_set: secret === undefined ? state.settings.client_secret_set : secret !== '' };
    }
    await route.fulfill({ json: state.settings });
  });
  await page.route('**/api/v1/me/oidc', (route) =>
    route.fulfill({ json: { items: state.linked ? [{ issuer, subject: 'admin-at-provider' }] : [] } }));
  await page.route('**/api/v1/me/oidc/link?*', async (route) => {
    const next = new URL(route.request().url()).searchParams.get('next')!;
    state.linked = true;
    await route.fulfill({ json: { authorization_url: origin + next } });
  });
  return state;
}

/** Copy sits at the end of the callback URL field, and the field shows the whole address. */
async function expectCopyBesideWholeURL(dialog: Locator) {
  const field = dialog.getByLabel('Callback URL');
  const [fieldBox, copyBox] = await Promise.all([field.boundingBox(), dialog.getByRole('button', { name: 'Copy' }).boundingBox()]);
  expect(copyBox!.x).toBeGreaterThanOrEqual(fieldBox!.x + fieldBox!.width - 2);
  expect(copyBox!.y).toBeLessThan(fieldBox!.y + fieldBox!.height);
  expect(await field.evaluate((element) => element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight)).toBe(true);
}

test.describe('Single sign-on at desktop size', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('is set up in steps, tested, and only then offered without passwords', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    const provider = await fakeProvider(page, origin);
    await page.goto('/admin/sign-in');

    // Off: an explanation and Set up, with no empty fields.
    const sso = page.getByTestId('admin-oidc');
    await expect(sso.getByTestId('admin-oidc-off')).toBeVisible();
    await expect(sso.getByRole('textbox')).toHaveCount(0);
    await sso.getByRole('button', { name: 'Set up' }).click();

    // Step 1: the callback address comes first, ready to copy.
    const dialog = page.getByTestId('sso-setup-dialog');
    await expect(dialog).toContainText('Step 1 of 4');
    await expect(dialog.getByLabel('Callback URL')).toHaveValue(origin + '/api/v1/auth/oidc/callback');
    await expect(dialog.getByRole('button', { name: 'Copy' })).toBeVisible();
    await expectCopyBesideWholeURL(dialog);
    await dialog.getByRole('button', { name: 'Next' }).click();

    // Step 2: provider details; group rules wait under a disclosure.
    await expect(dialog.getByLabel('Only these groups can sign in')).toBeHidden();
    await dialog.getByLabel('Name on the sign-in button').fill('Example ID');
    await dialog.getByLabel('Issuer URL').fill(issuer);
    await dialog.getByLabel('Client ID').fill('outpost');
    await dialog.getByLabel('Client secret').fill('example-client-secret');
    await dialog.getByText('Who can sign in').click();
    await dialog.getByLabel('Only these groups can sign in').fill('family\nfriends');
    await dialog.getByRole('button', { name: 'Save and continue' }).click();
    await expect(dialog).toContainText('Step 3 of 4');
    expect(provider.patches.at(-1)).toMatchObject({
      login_mode: 'hybrid', issuer, client_id: 'outpost', client_secret: 'example-client-secret',
      display_name: 'Example ID', allowed_groups: ['family', 'friends'],
    });
    // Untested, there is no way past this step.
    await expect(dialog.getByRole('button', { name: 'Go on without testing' })).toHaveCount(0);

    // Step 3: the test sign-in leaves for the provider and comes back to the last step.
    await dialog.getByRole('button', { name: 'Test sign-in' }).click();
    await expect(page).toHaveURL(origin + '/admin/sign-in');
    await expect(dialog).toContainText('Step 4 of 4');
    await expect(dialog.getByRole('status')).toHaveText('Test sign-in worked.');

    // Step 4: passwords can go only now, with a warning about getting locked out.
    const only = dialog.getByRole('radio', { name: 'Single sign-on only' });
    await expect(only).toBeEnabled();
    await expect(dialog.getByTestId('sso-lockout-warning')).toHaveCount(0);
    await only.check();
    await expect(dialog.getByTestId('sso-lockout-warning')).toContainText('outpost admin enable-hybrid');
    await dialog.getByRole('button', { name: 'Finish' }).click();
    await expect(dialog).toHaveCount(0);
    expect(provider.patches.at(-1)).toEqual({ login_mode: 'oidc_only' });

    // On: a status card in plain words.
    const status = sso.getByTestId('admin-oidc-status');
    await expect(status).toContainText('Signing in with Example ID');
    await expect(status).toContainText('Single sign-on only');
    await expect(status).toContainText('2 groups allowed');
    await expect(status.getByRole('button', { name: 'Edit' })).toBeVisible();
    await expect(status.getByRole('button', { name: 'Test sign-in' })).toBeVisible();

    await status.getByRole('button', { name: 'Turn off' }).click();
    await page.getByRole('alertdialog', { name: 'Turn off single sign-on?' }).getByRole('button', { name: 'Turn off' }).click();
    await expect(sso.getByTestId('admin-oidc-off')).toBeVisible();
    expect(provider.patches.at(-1)).toEqual({ login_mode: 'built_in' });
  });

  test('passwords cannot be turned off without a test sign-in', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    const provider = await fakeProvider(page, origin);
    provider.settings = { ...provider.settings, login_mode: 'hybrid', issuer, client_id: 'outpost', display_name: 'Example ID' };
    // Arriving at the last step without a linked account (a sign-in that did not finish).
    await page.goto('/admin/sign-in?sso=setup');
    const dialog = page.getByTestId('sso-setup-dialog');
    await expect(dialog).toContainText('Step 4 of 4');
    await expect(dialog).toContainText('Do a test sign-in to offer single sign-on only.');
    await expect(dialog.getByRole('radio', { name: 'Single sign-on only' })).toBeDisabled();
    await expect(dialog.getByRole('radio', { name: 'Password or single sign-on' })).toBeChecked();
    await dialog.getByRole('button', { name: 'Close dialog' }).click();
    await expect(page.getByTestId('admin-oidc-status')).toContainText('Not tested yet');
  });
});

test.describe('Single sign-on at phone size', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('the setup dialog fits the screen', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await fakeProvider(page, origin);
    await page.goto('/admin/sign-in');
    await page.getByTestId('admin-oidc').getByRole('button', { name: 'Set up' }).tap();
    const dialog = page.getByTestId('sso-setup-dialog');
    await expectCopyBesideWholeURL(dialog);
    await dialog.getByRole('button', { name: 'Next' }).tap();
    await expect(dialog.getByLabel('Issuer URL')).toBeVisible();
    const box = await dialog.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });
});
