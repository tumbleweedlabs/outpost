import type { Locator } from '@playwright/test';
import { admin, expect, openAddCalendarAccount, openAdminUser, pickCalendarProvider, post, setUpProvider, test } from './instance';

/** The Show/Hide eye button that belongs to a password or secret input. */
function eyeButton(input: Locator) {
  return input.locator('xpath=..').getByRole('button', { name: /^(Show|Hide) / });
}

function caret(input: Locator) {
  return input.evaluate((element: HTMLInputElement) => [element.selectionStart, element.selectionEnd]);
}

test('a password is masked until its eye button shows it, and the text, caret and focus stay put', async ({ page }) => {
  await page.goto('/setup');
  const password = page.getByLabel('Password', { exact: true });
  const eye = eyeButton(password);

  // Masked to start with, with one icon button that says what it will do.
  await expect(password).toHaveAttribute('type', 'password');
  await expect(eye).toHaveAccessibleName('Show password');
  await expect(eye.locator('svg')).toBeVisible();
  await expect(eye).toHaveText('Show password');
  const field = (await password.boundingBox())!;
  const button = (await eye.boundingBox())!;
  expect(button.x).toBeGreaterThan(field.x);
  expect(button.x + button.width).toBeLessThanOrEqual(field.x + field.width);
  expect(button.y).toBeGreaterThanOrEqual(field.y);
  expect(button.y + button.height).toBeLessThanOrEqual(field.y + field.height);

  // Clicking it mid-typing shows the text and leaves the caret where it was.
  await password.pressSequentially('correct horse');
  for (let moved = 0; moved < 5; moved += 1) await password.press('ArrowLeft');
  expect(await caret(password)).toEqual([8, 8]);
  await eye.click();
  await expect(password).toHaveAttribute('type', 'text');
  await expect(password).toHaveValue('correct horse');
  await expect(password).toBeFocused();
  expect(await caret(password)).toEqual([8, 8]);
  await expect(eye).toHaveAccessibleName('Hide password');
  await page.keyboard.type('battery ');
  await expect(password).toHaveValue('correct battery horse');

  // Clicking again masks it, still without moving anything.
  await eye.click();
  await expect(password).toHaveAttribute('type', 'password');
  await expect(password).toHaveValue('correct battery horse');
  await expect(password).toBeFocused();
  expect(await caret(password)).toEqual([16, 16]);
  await expect(eye).toHaveAccessibleName('Show password');

  // From the keyboard the button is the next stop, and it keeps focus while it toggles.
  await page.keyboard.press('Tab');
  await expect(eye).toBeFocused();
  await page.keyboard.press('Space');
  await expect(password).toHaveAttribute('type', 'text');
  await expect(eye).toHaveAccessibleName('Hide password');
  await expect(eye).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(password).toHaveAttribute('type', 'password');
  await expect(password).toHaveValue('correct battery horse');
  await expect(eye).toBeFocused();
});

/** A masked input whose eye button shows and hides what was typed, keeping it focused. */
async function expectEyeToggle(input: Locator, noun = 'password') {
  const eye = eyeButton(input);
  await expect(input).toHaveAttribute('type', 'password');
  await expect(eye).toHaveAccessibleName('Show ' + noun);
  await input.fill('typed secret 42');
  await eye.click();
  await expect(input).toHaveAttribute('type', 'text');
  await expect(input).toHaveValue('typed secret 42');
  await expect(input).toBeFocused();
  await expect(eye).toHaveAccessibleName('Hide ' + noun);
  await eye.click();
  await expect(input).toHaveAttribute('type', 'password');
  await expect(input).toHaveValue('typed secret 42');
}

test('every password a User types in Settings has the eye button, and a new App Password stays a copy box', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);

  // Calendar & contacts: the app password of a CalDAV account.
  const addCalendar = await openAddCalendarAccount(page);
  await pickCalendarProvider(page, 'Other CalDAV server');
  await expectEyeToggle(addCalendar.getByLabel('App password'));

  // Mail: the account password and the separate SMTP password.
  await page.goto('/settings/mail');
  await page.getByTestId('mail-settings').getByRole('button', { name: 'Add account' }).click();
  const addMail = page.getByRole('dialog', { name: 'Add a mail account' });
  await addMail.getByTestId('mail-provider-picker').getByRole('button', { name: /^Set up manually/ }).click();
  await expectEyeToggle(addMail.getByLabel('Password', { exact: true }));
  await expectEyeToggle(addMail.getByLabel('SMTP password (optional)'));
  // Each button shows only its own field.
  await eyeButton(addMail.getByLabel('SMTP password (optional)')).click();
  await expect(addMail.getByLabel('SMTP password (optional)')).toHaveAttribute('type', 'text');
  await expect(addMail.getByLabel('Password', { exact: true })).toHaveAttribute('type', 'password');

  // Security: both fields of Change password.
  await page.goto('/settings/security');
  await page.getByRole('button', { name: 'Change password' }).click();
  const change = page.getByRole('dialog', { name: 'Change password' });
  await expectEyeToggle(change.getByLabel('Current password'));
  await expectEyeToggle(change.getByLabel('New password'));

  // A new App Password is shown once, in the open, to be copied: no eye button.
  await page.goto('/settings/security');
  await page.getByTestId('app-password-settings').getByRole('button', { name: 'Create app password' }).click();
  const create = page.getByRole('dialog', { name: 'Create app password' });
  await create.getByLabel('Device name').fill('Phone calendar');
  await create.getByRole('button', { name: 'Create', exact: true }).click();
  const shown = page.getByRole('dialog', { name: 'App password created' });
  const created = shown.getByRole('textbox', { name: 'New App Password' });
  await expect(created).toHaveValue(/\S{16,}/);
  await expect(created).toHaveAttribute('readonly', '');
  await expect(created).not.toHaveAttribute('type', 'password');
  await expect(shown.getByRole('button', { name: 'Copy', exact: true })).toBeVisible();
  await expect(shown.getByRole('button', { name: /^(Show|Hide) / })).toHaveCount(0);
});

test('every secret an Admin types has the eye button', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);

  // Single sign-on: the client secret.
  await page.goto('/admin/sign-in');
  await page.getByTestId('admin-oidc').getByRole('button', { name: 'Set up' }).click();
  const sso = page.getByTestId('sso-setup-dialog');
  await sso.getByRole('button', { name: 'Next' }).click();
  await expectEyeToggle(sso.getByLabel('Client secret'), 'client secret');

  // Storage: the S3 secret access key.
  await page.goto('/admin/storage');
  await page.getByRole('button', { name: 'Edit storage location' }).click();
  const storage = page.getByTestId('storage-settings-dialog');
  await storage.getByRole('radio', { name: 'S3-compatible storage' }).check();
  await expectEyeToggle(storage.getByLabel('Secret access key'), 'secret access key');
  // The access key ID is a name, not a secret: it stays in the open.
  await expect(storage.getByLabel('Access key ID')).toHaveAttribute('type', 'text');

  // One User's storage location: the same key.
  await page.goto('/admin');
  const user = await openAdminUser(page, admin.email);
  await user.getByRole('button', { name: 'Storage location' }).click();
  const workspace = page.getByTestId('workspace-storage-dialog');
  await workspace.getByRole('radio', { name: 'S3-compatible storage' }).check();
  await expectEyeToggle(workspace.getByLabel('Secret access key'), 'secret access key');

  // Email delivery: the mail server password.
  await page.goto('/admin/email');
  await page.getByTestId('admin-smtp').getByRole('button', { name: 'Set up' }).click();
  const smtp = page.getByTestId('smtp-dialog');
  await smtp.getByRole('switch', { name: 'Needs sign-in' }).check();
  await expectEyeToggle(smtp.getByLabel('Password', { exact: true }));

  // Connected accounts: a provider's client secret.
  const { dialog: provider } = await setUpProvider(page, 'Fastmail');
  await expectEyeToggle(provider.getByLabel('Client secret'), 'client secret');
});
