import { admin, connectLocalBridgeMailAccount, expect, post, test } from './instance';

test.use({ preSeedAdmin: true });

test('shows the account folder tree with unread counts and lets the User override a folder role in Settings', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);

  // The seeded account already has Sent, Drafts, Archive and Trash marked with SPECIAL-USE.
  await fakeMail.createMailbox('Junk Mail', { specialUse: ['\\Junk'] });
  await fakeMail.createMailbox('Projects');
  await fakeMail.createMailbox('Projects/Outpost');
  await fakeMail.deliverMessage({
    mailbox: 'Projects/Outpost',
    subject: 'Project kickoff',
    body: 'Agenda attached.',
  });
  await fakeMail.deliverMessage({
    mailbox: 'Projects/Outpost',
    subject: 'Design notes',
    body: 'Second pass.',
  });
  await fakeMail.deliverMessage({ subject: 'Hello inbox', body: 'Welcome.' });

  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
  });

  await page.goto('/mail');
  const sidebar = page.getByTestId('mail-sidebar');
  const accountNav = sidebar.getByRole('navigation', { name: 'Mail Accounts' });

  // Role folders found from SPECIAL-USE show under their role names, not their server names.
  await expect(accountNav.getByRole('button', { name: /^Inbox\b/ })).toBeVisible();
  await expect(accountNav.getByRole('button', { name: /^Sent\b/ })).toBeVisible();
  await expect(accountNav.getByRole('button', { name: /^Archive\b/ })).toBeVisible();
  const spam = accountNav.getByRole('button', { name: /^Spam\b/ });
  await expect(spam).toHaveAttribute('title', 'Junk Mail');

  // Top-level custom folders nest visually under Inbox, which starts collapsed by default.
  const expandInbox = accountNav.getByRole('button', { name: 'Expand Inbox' });
  await expect(expandInbox).toHaveAttribute('aria-expanded', 'false');
  await expect(accountNav.getByRole('button', { name: /^Projects\b/ })).toBeHidden();
  await expandInbox.click();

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
  const saved = page.waitForResponse(
    (r) => r.url().includes('/folder-roles') && r.request().method() === 'PUT',
  );
  await archive.selectOption({ label: 'Projects' });
  expect((await saved).ok()).toBe(true);

  await page.reload();
  await page
    .getByTestId(`mail-account-${account.id}`)
    .getByText('Folder roles', { exact: true })
    .click();
  const archiveAfter = page
    .getByTestId(`mail-account-${account.id}`)
    .getByRole('combobox', { name: 'Archive' });
  await expect(archiveAfter.locator('option:checked')).toHaveText('Projects');

  // The sidebar now shows Projects as the Archive folder, lifted to the top level.
  await page.goto('/mail');
  await expect(accountNav.locator('button.mail-nav-item[title="Projects"]')).toHaveAccessibleName(
    /^Archive\b/,
  );
  await expect(accountNav.getByRole('button', { name: 'Expand Projects' })).toHaveCount(0);
});

test('clicking lifted role folders or custom folders beneath them never expands Inbox', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);

  const user = 'namespace@example.test';
  const password = 'namespace-password';
  await fakeMail.addAccount(user, password, ['INBOX']);
  await fakeMail.createMailbox('INBOX/VIP', { username: user });
  await fakeMail.createMailbox('INBOX/Drafts', { username: user, specialUse: ['\\Drafts'] });
  await fakeMail.createMailbox('INBOX/Sent', { username: user, specialUse: ['\\Sent'] });
  await fakeMail.createMailbox('INBOX/Archive', { username: user, specialUse: ['\\Archive'] });
  await fakeMail.createMailbox('INBOX/Archive/2025', { username: user });
  await fakeMail.createMailbox('INBOX/Junk', { username: user, specialUse: ['\\Junk'] });
  await fakeMail.createMailbox('INBOX/Trash', { username: user, specialUse: ['\\Trash'] });

  await fakeMail.deliverMessage({
    username: user,
    mailbox: 'INBOX',
    subject: 'Inbox welcome',
    body: 'Main inbox.',
  });
  await fakeMail.deliverMessage({
    username: user,
    mailbox: 'INBOX/VIP',
    subject: 'VIP memo',
    body: 'Inside VIP.',
  });
  await fakeMail.deliverMessage({
    username: user,
    mailbox: 'INBOX/Sent',
    subject: 'Sent note',
    body: 'Outbound.',
  });
  await fakeMail.deliverMessage({
    username: user,
    mailbox: 'INBOX/Archive/2025',
    subject: 'Archived 2025 receipt',
    body: 'Old receipt.',
  });

  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Namespace',
    email: user,
    username: user,
    password,
  });

  await page.goto('/mail');
  const accountNav = page
    .getByTestId('mail-sidebar')
    .getByRole('navigation', { name: 'Mail Accounts' });
  const listPane = page.getByTestId('mail-list-pane');

  const inboxDisclosure = accountNav.getByRole('button', { name: 'Expand Inbox' });
  await expect(inboxDisclosure).toBeVisible();
  await expect(inboxDisclosure).toHaveAttribute('aria-expanded', 'false');
  await expect(accountNav.getByRole('button', { name: /^VIP\b/ })).toBeHidden();

  // Clicking lifted role folders whose server parent is INBOX must never expand Inbox.
  for (const roleName of ['Sent', 'Archive', 'Spam', 'Trash', 'Drafts']) {
    await accountNav.getByRole('button', { name: new RegExp(`^${roleName}\\b`) }).click();
    await expect(inboxDisclosure).toHaveAttribute('aria-expanded', 'false');
    await expect(accountNav.getByRole('button', { name: /^VIP\b/ })).toBeHidden();
  }

  // Clicking a custom subfolder nested beneath lifted Archive expands Archive but keeps Inbox collapsed.
  const expandArchive = accountNav.getByRole('button', { name: 'Expand Archive' });
  await expect(expandArchive).toHaveAttribute('aria-expanded', 'false');
  await expandArchive.click();
  const folder2025 = accountNav.getByRole('button', { name: /^2025\b/ });
  await expect(folder2025).toBeVisible();
  await folder2025.click();
  await expect(listPane.getByRole('button', { name: /Archived 2025 receipt/ })).toBeVisible();
  await expect(accountNav.getByRole('button', { name: 'Collapse Archive' })).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  await expect(inboxDisclosure).toHaveAttribute('aria-expanded', 'false');
  await expect(accountNav.getByRole('button', { name: /^VIP\b/ })).toBeHidden();

  // Expanding Inbox explicitly still reveals custom folders nested directly under Inbox.
  await inboxDisclosure.click();
  const vip = accountNav.getByRole('button', { name: /^VIP\b/ });
  await expect(vip).toBeVisible();
  await vip.click();
  await expect(listPane.getByRole('button', { name: /VIP memo/ })).toBeVisible();
  await expect(accountNav.getByRole('button', { name: 'Collapse Inbox' })).toHaveAttribute(
    'aria-expanded',
    'true',
  );
});
