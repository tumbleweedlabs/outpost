import { admin, connectLocalBridgeMailAccount, expect, post, test } from './instance';

test('removes a Mail Account from Outpost after saying what goes, and leaves the provider mailbox alone', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const { uid } = await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    subject: 'Stays at the provider',
    body: 'Removing the account in Outpost must not touch this.',
  });
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await post(context, origin, `/mail/accounts/${account.id}/sync`);
  await page.goto('/mail');
  await expect(page.locator('.mail-row-subject', { hasText: 'Stays at the provider' })).toBeVisible();
  const flagsBefore = await fakeMail.messageFlags(uid);

  await page.goto('/settings/mail');
  const card = page.getByTestId(`mail-account-${account.id}`);
  await card.getByRole('button', { name: 'Remove account' }).click();
  const dialog = page.getByRole('dialog', { name: 'Remove Personal?' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('the copy of your mail stored in Outpost');
  await expect(dialog).toContainText('the saved password or sign-in');
  await expect(dialog).toContainText(`Your mailbox at ${fakeMail.imapHost} is not touched.`);
  // The safe choice has focus, and Escape backs out without removing.
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(card).toBeVisible();

  await card.getByRole('button', { name: 'Remove account' }).click();
  await dialog.getByRole('button', { name: 'Remove account' }).click();
  await expect(dialog).toBeHidden();
  await expect(card).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: 'Removed Personal from Outpost.' })).toBeVisible();
  await expect(page.getByText('No Mail Accounts connected yet.')).toBeVisible();

  await page.goto('/mail');
  await expect(page.locator('.mail-row-subject', { hasText: 'Stays at the provider' })).toHaveCount(0);
  await expect(page.getByTestId('mail-sidebar').getByText('Personal', { exact: true })).toHaveCount(0);

  // The message is still at the provider, with its flags unchanged.
  expect(await fakeMail.messageFlags(uid)).toEqual(flagsBefore);
});
