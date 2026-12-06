import { admin, connectLocalBridgeMailAccount, expect, post, setPreferences, test } from './instance';

test('opens on All Inboxes with two accounts, marks each row with its account, and leaves an account out of All Inboxes', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'immediate' });

  const work = { username: 'work@example.test', password: 'work-secret-pw' };
  await fakeMail.addAccount(work.username, work.password);
  await fakeMail.createMailbox('Sent', { username: work.username, specialUse: ['\\Sent'] });
  await fakeMail.deliverMessage({
    subject: 'Cabin weekend plan',
    body: 'Personal inbox.',
    flags: ['\\Flagged'],
    date: '2026-11-30T08:00:00Z',
  });
  await fakeMail.deliverMessage({ mailbox: 'Sent', subject: 'Re: Dentist time', body: 'Personal sent.', flags: ['\\Seen'], date: '2026-11-30T08:30:00Z' });
  await fakeMail.deliverMessage({
    username: work.username,
    subject: 'Quarterly numbers',
    body: 'Work inbox.',
    flags: ['\\Flagged'],
    date: '2026-11-30T09:00:00Z',
  });
  await fakeMail.deliverMessage({
    username: work.username,
    mailbox: 'Sent',
    subject: 'Re: Launch checklist',
    body: 'Work sent.',
    flags: ['\\Seen'],
    date: '2026-11-30T09:30:00Z',
  });

  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal', color: '#3b82f6' });
  const workAccount = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Work',
    email: work.username,
    username: work.username,
    password: work.password,
    color: '#f97316',
  });

  // With two accounts, Mail opens on All Inboxes, newest first, each row
  // marked with a 3px account tag at the edge and an unread dot only while unread.
  await page.goto('/mail');
  const sidebar = page.getByTestId('mail-sidebar');
  const unified = sidebar.getByRole('navigation', { name: 'Unified views' });
  const listPane = page.getByTestId('mail-list-pane');
  await expect(unified.getByRole('button', { name: /^All Inboxes/ })).toHaveAttribute('aria-current', 'page');
  await expect(listPane.getByRole('heading', { name: 'All Inboxes', level: 2 })).toBeVisible();
  const workRow = listPane.getByRole('button', { name: /Quarterly numbers/ });
  const personalRow = listPane.getByRole('button', { name: /Cabin weekend plan/ });

  const workTag = workRow.locator('.mail-account-tag[title="Work"]');
  const personalTag = personalRow.locator('.mail-account-tag[title="Personal"]');
  await expect(workTag).toBeVisible();
  await expect(personalTag).toBeVisible();
  expect(await workTag.evaluate((el) => getComputedStyle(el).inlineSize)).toBe('3px');
  await expect(workRow.locator('.mail-account-dot')).toHaveCount(0);
  await expect(personalRow.locator('.mail-account-dot')).toHaveCount(0);
  await expect(listPane.locator('.mail-message-row').first()).toContainText('Quarterly numbers');

  // Unread dot shows on unread mail and disappears once the message is read;
  // the account tag stays.
  await expect(workRow).toHaveAttribute('data-unread', 'true');
  await expect(workRow.locator('.mail-unread-dot')).toBeVisible();
  await workRow.click();
  await expect(workRow).toHaveAttribute('data-unread', 'false');
  await expect(workRow.locator('.mail-unread-dot')).not.toBeVisible();
  await expect(workTag).toBeVisible();

  // Flagged (mixed view) shows the account tag for each row.
  await unified.getByRole('button', { name: 'Flagged', exact: true }).click();
  await expect(listPane.getByRole('heading', { name: 'Flagged', level: 2 })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Quarterly numbers/ }).locator('.mail-account-tag[title="Work"]')).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Cabin weekend plan/ }).locator('.mail-account-tag[title="Personal"]')).toBeVisible();

  // Sent lists what both accounts sent, without the mixed-view account tag.
  await unified.getByRole('button', { name: 'Sent', exact: true }).click();
  await expect(listPane.getByRole('heading', { name: 'Sent', level: 2 })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Re: Launch checklist/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Re: Dentist time/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Quarterly numbers/ })).toHaveCount(0);
  await expect(listPane.locator('.mail-account-tag')).toHaveCount(0);

  // Single-account folder views never show the account tag.
  const accountsNav = sidebar.getByRole('navigation', { name: 'Mail Accounts' });
  await accountsNav.locator('.mail-account-group').filter({ hasText: 'Work' }).getByRole('button', { name: /^Inbox/ }).click();
  await expect(listPane.getByRole('button', { name: /Quarterly numbers/ })).toBeVisible();
  await expect(listPane.locator('.mail-account-tag')).toHaveCount(0);
  await expect(listPane.getByRole('button', { name: /Quarterly numbers/ }).locator('.mail-unread-dot')).not.toBeVisible();

  // Settings → Mail, reached inside the app: take Work out of All Inboxes.
  await unified.getByRole('button', { name: /^All Inboxes/ }).click();
  await expect(listPane.getByRole('button', { name: /Quarterly numbers/ })).toBeVisible();
  await page.getByTestId('mail-settings-link').click();
  await page.getByRole('list', { name: 'Mail accounts' }).getByRole('link', { name: /^Work/ }).click();
  const workSwitch = page.getByTestId(`mail-account-${workAccount.id}`).getByRole('switch', { name: 'Include in All Inboxes' });
  await expect(workSwitch).toBeChecked();
  const saved = page.waitForResponse((r) => r.url().endsWith(`/mail/accounts/${workAccount.id}`) && r.request().method() === 'PATCH');
  await workSwitch.uncheck();
  expect((await saved).ok()).toBe(true);

  // Back in Mail, All Inboxes leaves Work's mail out (so only Personal remains,
  // with no mixed-view account tag); All Mail still lists both with account tags.
  await page.getByTestId('nav-mail').click();
  await expect(listPane.getByRole('heading', { name: 'All Inboxes', level: 2 })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Cabin weekend plan/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Quarterly numbers/ })).toHaveCount(0);
  await expect(listPane.locator('.mail-account-tag')).toHaveCount(0);
  await unified.getByRole('button', { name: 'All Mail', exact: true }).click();
  const allMailWorkRow = listPane.getByRole('button', { name: /Quarterly numbers/ });
  await expect(allMailWorkRow).toBeVisible();
  await expect(allMailWorkRow.locator('.mail-account-tag[title="Work"]')).toBeVisible();

  // The setting is saved.
  await page.goto(`/settings/mail/${workAccount.id}`);
  await expect(page.getByTestId(`mail-account-${workAccount.id}`).getByRole('switch', { name: 'Include in All Inboxes' })).not.toBeChecked();
});
