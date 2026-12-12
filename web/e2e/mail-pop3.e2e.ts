import type { components } from '../src/api/schema';
import { admin, expect, post, test } from './instance';

test.use({ preSeedAdmin: true });

test('downloads POP3 mail into local folders, keeps it on the server by default, and deletes it there once the User chooses', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.deliverPOP3({
    from: 'Samira Chen <samira@studio.example>',
    to: ['alice@example.test'],
    subject: 'Cabin keys',
    body: 'The keys are under the blue flowerpot.',
    headers: { 'Message-ID': '<cabin-keys@studio.example>' },
  });
  await fakeMail.deliverPOP3({
    from: 'Northwind Billing <billing@northwind.example>',
    to: ['alice@example.test'],
    subject: 'Invoice ready',
    body: 'Your November invoice is ready.',
  });

  const account = await post<components['schemas']['MailAccountResource']>(context, origin, '/mail/accounts', {
    name: 'Home POP',
    email: fakeMail.username,
    color: '#3b82f6',
    provider: 'pop3',
    imap_host: fakeMail.pop3Host,
    imap_port: fakeMail.pop3Port,
    imap_security: 'local_bridge',
    imap_username: fakeMail.username,
    imap_password: fakeMail.password,
  });

  // Both messages land in Outpost's own Inbox, beside its own Sent, Drafts, Archive and Trash.
  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  await expect(listPane.getByRole('button', { name: /Cabin keys/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Invoice ready/ })).toBeVisible();
  const accountFolders = page.getByRole('navigation', { name: 'Mail Accounts' });
  await expect(accountFolders.getByRole('button', { name: 'Inbox 2', exact: true })).toBeVisible();
  for (const folder of ['Drafts', 'Sent', 'Archive', 'Trash']) {
    await expect(accountFolders.getByRole('button', { name: folder, exact: true })).toBeVisible();
  }

  // Leaving mail on the server is the default.
  expect((await fakeMail.pop3Messages()).map((m) => m.subject).sort()).toEqual(['Cabin keys', 'Invoice ready']);

  // Settings → Mail: choose to delete mail from the server once Outpost has it.
  await page.goto(`/settings/mail/${account.id}`);
  const card = page.getByRole('article', { name: 'Home POP' });
  await expect(card).toContainText('Incoming (POP3)');
  const retention = card.locator('details.mail-pop3-retention');
  await retention.locator('summary').click();
  await expect(retention.getByRole('radio', { name: 'Leave it on the server' })).toBeChecked();
  await expect(retention.getByRole('checkbox', { name: /when I empty Trash/ })).not.toBeChecked();
  // Typing a day count picks that choice, and Enter saves it.
  await retention.getByLabel('Days to keep mail on the server').fill('7');
  await retention.getByLabel('Days to keep mail on the server').press('Enter');
  await expect(retention.getByRole('status')).toHaveText('Saved');
  await expect(retention.getByRole('button', { name: 'Save' })).toHaveCount(0);
  await page.reload();
  const reloaded = page
    .getByRole('article', { name: 'Home POP' })
    .locator('details.mail-pop3-retention');
  await reloaded.locator('summary').click();
  await expect(reloaded.getByRole('radio', { name: 'Delete it from the server after' })).toBeChecked();
  await expect(reloaded.getByLabel('Days to keep mail on the server')).toHaveValue('7');

  // A choice saves the moment it is picked.
  await reloaded.getByRole('radio', { name: 'Delete it from the server once downloaded' }).check();
  await expect(reloaded.getByRole('status')).toHaveText('Saved');
  await page.reload();
  await reloaded.locator('summary').click();
  await expect(reloaded.getByRole('radio', { name: 'Delete it from the server once downloaded' })).toBeChecked();

  // The next sync deletes both from the server; Outpost keeps its copies.
  // A sync that was already running when the User saved still has the old
  // setting, and a sync request while it runs joins it, so sync until a run
  // that started after the save has finished.
  await expect(async () => {
    const { job_id: jobID } = await post<{ job_id: string }>(context, origin, `/mail/accounts/${account.id}/sync`);
    await expect
      .poll(async () => {
        const response = await context.request.get(`${origin}/api/v1/jobs/${jobID}`);
        await expect(response).toBeOK();
        return ((await response.json()) as { status: string }).status;
      })
      .toMatch(/^(succeeded|failed|cancelled)$/);
    expect(await fakeMail.pop3Messages()).toEqual([]);
  }).toPass();
  await page.goto('/mail');
  await expect(listPane.getByRole('button', { name: /Cabin keys/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Invoice ready/ })).toBeVisible();
});
