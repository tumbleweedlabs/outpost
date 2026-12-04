import { admin, expect, post, test, timeStep, totp } from './instance';

const iPhone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';

test('Security fits on one screen, with every change in a dialog', async ({ page, browser, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  // A second session, signed in from a phone.
  const phone = await browser.newContext({ baseURL: origin, userAgent: iPhone });
  try {
    await post(phone, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/me/app-passwords', { label: 'Laptop calendar', access: 'read_only' });

    await page.goto('/settings/security');
    // No form is open until asked for.
    await expect(page.getByRole('heading', { name: 'Signing in' })).toBeVisible();
    await expect(page.getByRole('form')).toHaveCount(0);
    await expect(page.getByRole('textbox')).toHaveCount(0);
    expect(await page.evaluate(() => document.querySelector('.settings-content')!.getBoundingClientRect().height)).toBeLessThan(1300);

    // Sessions read as devices. Only the current one says "This device", and
    // it comes first; the server's own address names no place.
    const sessions = page.getByRole('region', { name: 'Signed-in devices' });
    const rows = sessions.getByTestId('session-row');
    await expect(rows).toHaveCount(2);
    await expect(rows.first().getByRole('strong')).toHaveText('Chrome on Linux');
    await expect(rows.first().locator('p')).toHaveText('This device · Active now');
    await expect(rows.first().getByRole('button', { name: 'Sign out of this device' })).toBeVisible();
    await expect(rows.filter({ hasText: 'Safari on iPhone' }).locator('p')).toHaveText('Last active just now');
    await expect(rows.filter({ hasText: 'Safari on iPhone' }).getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
    await expect(sessions.getByText('This device', { exact: true })).toHaveCount(1);
    await expect(sessions).not.toContainText('This computer');
    await expect(sessions).not.toContainText('::1');
    await sessions.getByRole('button', { name: 'Sign out of other sessions' }).click();
    await page.getByRole('dialog', { name: 'Sign out of other sessions?' }).getByRole('button', { name: 'Sign out of other sessions' }).click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Signed out 1 other session' })).toBeVisible();
    await expect(rows).toHaveCount(1);
    await expect(sessions.getByRole('button', { name: 'Sign out of other sessions' })).toHaveCount(0);
    expect((await phone.request.get(origin + '/api/v1/me')).status()).toBe(401);

    // Password: a dialog that keeps the sign-out choice.
    const changeButton = page.getByRole('button', { name: 'Change password' });
    await changeButton.click();
    const password = page.getByRole('dialog', { name: 'Change password' });
    await expect(password.getByRole('checkbox', { name: 'Sign out of other sessions' })).toBeChecked();
    await password.getByLabel('Current password').fill(admin.password);
    await password.getByLabel('New password').fill('outpost smoke admin password 2');
    await password.getByRole('button', { name: 'Change password' }).click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Password changed' })).toBeVisible();
    await expect(password).toHaveCount(0);
    await expect(changeButton).toBeFocused();

    // Two-step verification: set up, then manage.
    const totpRow = page.getByTestId('totp-settings');
    await expect(totpRow).toContainText('Off');
    await totpRow.getByRole('button', { name: 'Set up' }).click();
    const twoStep = page.getByRole('dialog', { name: 'Two-step verification' });
    await twoStep.getByRole('button', { name: 'Continue' }).click();
    const secret = await twoStep.getByRole('textbox', { name: 'Authenticator setup key' }).inputValue();
    await twoStep.getByRole('textbox', { name: /code/i }).fill(totp(secret, timeStep()));
    await twoStep.getByRole('button', { name: 'Turn on' }).click();
    await expect(twoStep.getByTestId('recovery-codes')).toBeVisible();
    await twoStep.getByRole('button', { name: 'Done' }).click();
    await expect(totpRow).toContainText('On ·');
    await totpRow.getByRole('button', { name: 'Manage' }).click();
    await expect(twoStep.getByRole('button', { name: 'New recovery codes' })).toBeVisible();
    await expect(twoStep.getByRole('button', { name: 'Turn off' })).toBeVisible();
    await twoStep.getByRole('button', { name: 'Close dialog' }).click();

    // App passwords: list with access and dates, create shows the password once.
    const passwords = page.getByRole('region', { name: 'App passwords' });
    await expect(passwords.getByTestId('app-password-row')).toContainText('Laptop calendarRead only · Created just now · Never used');
    await expect(passwords.getByRole('textbox')).toHaveCount(0);
    await passwords.getByRole('button', { name: 'Create app password' }).click();
    const create = page.getByRole('dialog', { name: 'Create app password' });
    await create.getByLabel('Device name').fill('Phone contacts');
    await create.getByRole('button', { name: 'Create', exact: true }).click();
    const shown = page.getByRole('dialog', { name: 'App password created' });
    await expect(shown.getByRole('textbox', { name: 'New App Password' })).toHaveValue(/\S{16,}/);
    await shown.getByRole('button', { name: 'Done' }).click();
    const row = passwords.getByTestId('app-password-row').filter({ hasText: 'Phone contacts' });
    await expect(row).toContainText('Read and write');
    await expect(page.getByText(/shown only once/)).toHaveCount(0);
    await page.reload();
    await expect(row).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'New App Password' })).toHaveCount(0);
    await row.getByRole('button', { name: 'Rename Phone contacts' }).click();
    const rename = page.getByRole('dialog', { name: 'Rename app password' });
    await rename.getByLabel('Device name').fill('Pixel contacts');
    await rename.getByRole('button', { name: 'Save' }).click();
    await expect(rename).toHaveCount(0);
    const renamed = passwords.getByTestId('app-password-row').filter({ hasText: 'Pixel contacts' });
    await renamed.getByRole('button', { name: 'Revoke' }).click();
    await page.getByRole('dialog', { name: 'Revoke Pixel contacts?' }).getByRole('button', { name: 'Revoke' }).click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Revoked Pixel contacts' })).toBeVisible();
    await expect(renamed).toHaveCount(0);

    // Recent activity names what happened, and View all opens the full list.
    const activity = page.getByRole('region', { name: 'Recent activity' });
    await expect(activity).toContainText('Revoked an app password');
    await expect(activity).toContainText('Turned on two-step verification');
    await expect(activity.getByRole('listitem')).toHaveCount(5);
    await activity.getByRole('link', { name: 'View all' }).click();
    await expect(page).toHaveURL(origin + '/settings/security/activity');
    await expect(page.getByTestId('security-activity')).toContainText('Changed password');
    await page.getByTestId('security-back').click();
    await expect(page).toHaveURL(origin + '/settings/security');
  } finally {
    await phone.close();
  }
});

test.describe('Security at phone size', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('keeps every row inside the screen', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await post(context, origin, '/me/app-passwords', { label: 'A device with quite a long descriptive name' });
    await page.goto('/settings/security');
    await expect(page.getByTestId('app-password-row')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.getByRole('button', { name: 'Change password' }).click();
    const dialog = page.getByRole('dialog', { name: 'Change password' });
    await expect(dialog.getByRole('button', { name: 'Change password' })).toBeInViewport();
  });
});
