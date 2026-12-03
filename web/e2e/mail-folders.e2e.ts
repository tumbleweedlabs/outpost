import { admin, connectLocalBridgeMailAccount, expect, post, test } from './instance';

test('shows the account folder tree with unread counts and lets the User override a folder role in Settings', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);

  // The seeded account already has Sent, Drafts, Archive and Trash marked with SPECIAL-USE.
  await fakeMail.createMailbox('Junk Mail', { specialUse: ['\\Junk'] });
  await fakeMail.createMailbox('Projects');
  await fakeMail.createMailbox('Projects/Outpost');
  await fakeMail.deliverMessage({ mailbox: 'Projects/Outpost', subject: 'Project kickoff', body: 'Agenda attached.' });
  await fakeMail.deliverMessage({ mailbox: 'Projects/Outpost', subject: 'Design notes', body: 'Second pass.' });
  await fakeMail.deliverMessage({ subject: 'Hello inbox', body: 'Welcome.' });

  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const sidebar = page.getByTestId('mail-sidebar');
  const accountNav = sidebar.getByRole('navigation', { name: 'Mail Accounts' });

  // Role folders found from SPECIAL-USE show under their role names, not their server names.
  await expect(accountNav.getByRole('button', { name: /^Inbox\b/ })).toBeVisible();
  await expect(accountNav.getByRole('button', { name: /^Sent\b/ })).toBeVisible();
  await expect(accountNav.getByRole('button', { name: /^Archive\b/ })).toBeVisible();
  const spam = accountNav.getByRole('button', { name: /^Spam\b/ });
  await expect(spam).toHaveAttribute('title', 'Junk Mail');

  // A nested folder sits behind its parent's disclosure and carries its unread count.
  const expand = accountNav.getByRole('button', { name: 'Expand Projects' });
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expand.click();
  const outpost = accountNav.getByRole('button', { name: /^Outpost\b/ });
  await expect(outpost).toBeVisible();
  await expect(outpost.locator('.mail-nav-count')).toHaveText('2');

  // Opening the folder lists its messages.
  await outpost.click();
  const listPane = page.getByTestId('mail-list-pane');
  await expect(listPane.getByRole('button', { name: /Project kickoff/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Design notes/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Hello inbox/ })).toHaveCount(0);

  // Settings → Mail: the role picker shows what was detected, and a choice sticks.
  await page.goto(`/settings/mail/${account.id}`);
  const card = page.getByTestId(`mail-account-${account.id}`);
  await card.getByText('Folder roles', { exact: true }).click();
  const archive = card.getByRole('combobox', { name: 'Archive' });
  await expect(archive).toHaveValue('__automatic__');
  await expect(archive.locator('option:checked')).toHaveText('Automatic (Archive)');
  const saved = page.waitForResponse((r) => r.url().includes('/folder-roles') && r.request().method() === 'PUT');
  await archive.selectOption({ label: 'Projects' });
  expect((await saved).ok()).toBe(true);

  await page.reload();
  await page.getByTestId(`mail-account-${account.id}`).getByText('Folder roles', { exact: true }).click();
  const archiveAfter = page.getByTestId(`mail-account-${account.id}`).getByRole('combobox', { name: 'Archive' });
  await expect(archiveAfter.locator('option:checked')).toHaveText('Projects');

  // The sidebar now shows Projects as the Archive folder, lifted to the top level.
  await page.goto('/mail');
  await expect(accountNav.locator('button.mail-nav-item[title="Projects"]')).toHaveAccessibleName(/^Archive\b/);
  await expect(accountNav.getByRole('button', { name: 'Expand Projects' })).toHaveCount(0);
});
