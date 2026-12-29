import { admin, connectLocalBridgeMailAccount, expect, post, test } from './instance';

test.use({ preSeedAdmin: true });

test('pauses an account the server refuses, warns in every tab without a popup, and resumes it after Reconnect', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
  });
  let dialogs = 0;
  page.on('dialog', () => {
    dialogs++;
  });

  // Mail in one tab, Settings → Mail in another.
  await page.goto('/mail');
  const sidebar = page.getByTestId('mail-sidebar');
  await expect(sidebar.getByText('Personal', { exact: true })).toBeVisible();
  const settings = await context.newPage();
  await settings.goto(`/settings/mail/${account.id}`);
  await expect(settings.getByTestId(`mail-account-${account.id}`)).toBeVisible();
  await expect(page.getByTestId('mail-rail-warning-dot')).toHaveCount(0);

  // The User changes the password at the provider; the next sync is refused.
  await fakeMail.setPassword(fakeMail.username, 'rotated-app-password');
  await post(context, origin, `/mail/accounts/${account.id}/sync`);

  const hint = page.getByTestId(`mail-account-reconnect-hint-${account.id}`);
  await expect(hint).toContainText('Sync paused: sign-in failed.');
  await expect(page.getByTestId('mail-rail-warning-dot')).toBeVisible();
  const warning = settings.getByTestId(`mail-reconnect-${account.id}`);
  await expect(warning.getByRole('heading', { name: 'Reconnect required' })).toBeVisible();
  await expect(settings.getByTestId('mail-rail-warning-dot')).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(settings.getByRole('dialog')).toHaveCount(0);

  // The sidebar link opens the account's Reconnect form in Settings.
  await hint.getByRole('link', { name: 'Reconnect Personal' }).click();
  await expect(page).toHaveURL(new RegExp(`/settings/mail/${account.id}#reconnect-${account.id}$`));
  const form = page.getByRole('form', { name: 'Reconnect Personal' });
  await expect(form).toBeVisible();

  // A wrong password is checked against the server and not saved.
  await form.getByLabel('IMAP password or app password').fill('still-wrong');
  await form.getByRole('button', { name: 'Reconnect' }).click();
  await expect(
    form.getByText('Sign-in failed. Check your username and password or app password.'),
  ).toBeVisible();
  await expect(page.getByTestId(`mail-reconnect-${account.id}`)).toBeVisible();

  await form.getByLabel('IMAP password or app password').fill('rotated-app-password');
  await form.getByRole('button', { name: 'Reconnect' }).click();
  await expect(page.getByTestId(`mail-reconnect-${account.id}`)).toHaveCount(0);
  await expect(warning).toHaveCount(0);
  await expect(page.getByTestId('mail-rail-warning-dot')).toHaveCount(0);
  await expect(settings.getByTestId('mail-rail-warning-dot')).toHaveCount(0);

  // Sync and IDLE are running again: new mail arrives by itself.
  await page.goto('/mail');
  await expect(page.getByTestId(`mail-account-reconnect-hint-${account.id}`)).toHaveCount(0);
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    subject: 'After reconnect',
    body: 'Sync is running again.',
  });
  await expect(page.locator('.mail-row-subject', { hasText: 'After reconnect' })).toBeVisible();
  expect(dialogs).toBe(0);
  await settings.close();
});
