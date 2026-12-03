import { admin, connectLocalBridgeMailAccount, expect, post, test } from './instance';

test('opens on All Inboxes with two accounts, marks each row with its account, and leaves an account out of All Inboxes', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);

  const work = { username: 'work@example.test', password: 'work-secret-pw' };
  await fakeMail.addAccount(work.username, work.password);
  await fakeMail.createMailbox('Sent', { username: work.username, specialUse: ['\\Sent'] });
  await fakeMail.deliverMessage({ subject: 'Cabin weekend plan', body: 'Personal inbox.', date: '2026-11-30T08:00:00Z' });
  await fakeMail.deliverMessage({ mailbox: 'Sent', subject: 'Re: Dentist time', body: 'Personal sent.', flags: ['\\Seen'], date: '2026-11-30T08:30:00Z' });
  await fakeMail.deliverMessage({ username: work.username, subject: 'Quarterly numbers', body: 'Work inbox.', date: '2026-11-30T09:00:00Z' });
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
  // marked with its account's color.
  await page.goto('/mail');
  const unified = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' });
  const listPane = page.getByTestId('mail-list-pane');
  await expect(unified.getByRole('button', { name: /^All Inboxes/ })).toHaveAttribute('aria-current', 'page');
  await expect(listPane.getByRole('heading', { name: 'All Inboxes', level: 2 })).toBeVisible();
  const workRow = listPane.getByRole('button', { name: /Quarterly numbers/ });
  const personalRow = listPane.getByRole('button', { name: /Cabin weekend plan/ });
  await expect(workRow.locator('.mail-account-dot[title="Work"]')).toBeVisible();
  await expect(personalRow.locator('.mail-account-dot[title="Personal"]')).toBeVisible();
  await expect(listPane.locator('.mail-message-row').first()).toContainText('Quarterly numbers');

  // Sent lists what both accounts sent.
  await unified.getByRole('button', { name: 'Sent', exact: true }).click();
  await expect(listPane.getByRole('heading', { name: 'Sent', level: 2 })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Re: Launch checklist/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Re: Dentist time/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Quarterly numbers/ })).toHaveCount(0);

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

  // Back in Mail, All Inboxes leaves Work's mail out; All Mail still lists it.
  await page.getByTestId('nav-mail').click();
  await expect(listPane.getByRole('heading', { name: 'All Inboxes', level: 2 })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Cabin weekend plan/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Quarterly numbers/ })).toHaveCount(0);
  await unified.getByRole('button', { name: 'All Mail', exact: true }).click();
  await expect(listPane.getByRole('button', { name: /Quarterly numbers/ })).toBeVisible();

  // The setting is saved.
  await page.goto(`/settings/mail/${workAccount.id}`);
  await expect(page.getByTestId(`mail-account-${workAccount.id}`).getByRole('switch', { name: 'Include in All Inboxes' })).not.toBeChecked();
});
