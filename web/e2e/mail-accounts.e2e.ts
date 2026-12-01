import { admin, expect, post, test } from './instance';

test('tests and connects IMAP Mail Accounts via Local bridge, renames and recolors, and adds a second account', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.addAccount('work@example.test', 'work-secret-pw', ['Archive']);

  await page.goto('/settings/mail');
  const section = page.getByTestId('mail-settings');
  await expect(section).toBeVisible();
  await expect(section.getByText('No Mail Accounts connected yet.')).toBeVisible();

  const form = section.getByRole('form', { name: 'Add a Generic IMAP/SMTP account' });
  const imapAdvanced = form.getByTestId('imap-advanced-disclosure');

  // Default security mode is verified implicit TLS; Local bridge lives under Advanced with a warning.
  await expect(form.getByRole('radio', { name: /TLS \(implicit/ }).first()).toBeChecked();
  await imapAdvanced.locator('summary').click();
  await expect(imapAdvanced).toContainText('Local bridge connects without TLS encryption');
  await expect(imapAdvanced).toContainText('Outpost refuses any non-loopback address');
  await imapAdvanced.getByRole('radio', { name: /Local bridge/ }).check();

  // Local bridge refuses a non-loopback address during live connection test.
  await form.getByLabel('IMAP host').fill('imap.example.test');
  await form.getByLabel('IMAP port').fill(String(fakeMail.imapPort));
  await form.getByLabel('IMAP username').fill(fakeMail.username);
  await form.getByLabel('IMAP password or app password').fill(fakeMail.password);
  await form.getByRole('button', { name: 'Test connection' }).click();
  await expect(form.getByRole('alert')).toContainText('loopback');

  // Wrong password fails cleanly without exposing the entered secret.
  await form.getByLabel('IMAP host').fill(fakeMail.imapHost);
  await form.getByLabel('IMAP password or app password').fill('wrong-e2e-secret-999');
  await form.getByRole('button', { name: 'Test connection' }).click();
  await expect(form.getByRole('alert')).toContainText('Sign-in failed');
  await expect(page.getByText('wrong-e2e-secret-999')).toHaveCount(0);

  // Correct credentials pass the live IMAP connection test against outpost-fakemail.
  await form.getByLabel('IMAP password or app password').fill(fakeMail.password);
  await form.getByRole('button', { name: 'Test connection' }).click();
  await expect(form.getByRole('status')).toContainText(`Connected to ${fakeMail.imapHost}:${fakeMail.imapPort}`);
  await expect(form.getByRole('status')).toContainText('5 mailboxes');

  // Fill Account and optional SMTP details and save.
  await form.getByLabel('Account name').fill('Personal');
  await form.getByLabel('Email address').fill(fakeMail.username);
  await form.getByRole('group', { name: 'Preset account colors' }).getByRole('button', { name: 'Emerald' }).click();
  const smtpAdvanced = form.getByTestId('smtp-advanced-disclosure');
  await smtpAdvanced.locator('summary').click();
  await smtpAdvanced.getByRole('radio', { name: /Local bridge/ }).check();
  await form.getByLabel('SMTP host').fill('127.0.0.1');
  await form.getByLabel('SMTP port').fill('1025');
  await form.getByRole('button', { name: 'Add account' }).click();

  await expect(section.getByText(`Added Personal (${fakeMail.username}).`)).toBeVisible();
  const list = section.getByRole('list', { name: 'Connected Mail Accounts' });
  const personalCard = list.getByRole('article', { name: 'Personal' });
  await expect(personalCard).toBeVisible();
  await expect(personalCard).toContainText(fakeMail.username);
  await expect(personalCard).toContainText(`${fakeMail.imapHost}:${fakeMail.imapPort}`);
  await expect(personalCard).toContainText('127.0.0.1:1025');
  await expect(personalCard).toContainText('Not synced yet');
  await expect(page.getByText(fakeMail.password)).toHaveCount(0);

  // Rename and change color, then verify persistence across reload.
  await personalCard.getByRole('button', { name: 'Rename & color' }).click();
  const editForm = personalCard.getByRole('form', { name: 'Edit Personal' });
  await editForm.getByLabel('Account name').fill('Home Inbox');
  await editForm.getByRole('group', { name: 'Preset colors' }).getByRole('button', { name: 'Rose' }).click();
  await editForm.getByRole('button', { name: 'Save changes' }).click();
  await expect(section.getByText('Saved changes to Home Inbox.')).toBeVisible();

  await page.reload();
  const reloadedCard = page.getByRole('list', { name: 'Connected Mail Accounts' }).getByRole('article', { name: 'Home Inbox' });
  await expect(reloadedCard).toBeVisible();
  await expect(reloadedCard.locator('.mail-account-swatch')).toHaveAttribute('style', /#f43f5e/i);

  // Add a second Mail Account (receive-only without SMTP).
  const reloadedForm = page.getByRole('form', { name: 'Add a Generic IMAP/SMTP account' });
  await reloadedForm.getByLabel('Account name').fill('Work');
  await reloadedForm.getByLabel('Email address').fill('work@example.test');
  const reloadedImapAdv = reloadedForm.getByTestId('imap-advanced-disclosure');
  await reloadedImapAdv.locator('summary').click();
  await reloadedImapAdv.getByRole('radio', { name: /Local bridge/ }).check();
  await reloadedForm.getByLabel('IMAP host').fill(fakeMail.imapHost);
  await reloadedForm.getByLabel('IMAP port').fill(String(fakeMail.imapPort));
  await reloadedForm.getByLabel('IMAP username').fill('work@example.test');
  await reloadedForm.getByLabel('IMAP password or app password').fill('work-secret-pw');
  await reloadedForm.getByRole('button', { name: 'Test connection' }).click();
  await expect(reloadedForm.getByRole('status')).toContainText('2 mailboxes');
  await reloadedForm.getByRole('button', { name: 'Add account' }).click();

  const workCard = page.getByRole('list', { name: 'Connected Mail Accounts' }).getByRole('article', { name: 'Work' });
  await expect(workCard).toBeVisible();
  await expect(workCard).toContainText('Not configured (receive only)');
  await expect(page.getByRole('list', { name: 'Connected Mail Accounts' }).getByRole('article')).toHaveCount(2);
});
