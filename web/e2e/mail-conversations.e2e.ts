import { admin, connectLocalBridgeMailAccount, expect, post, test } from './instance';

test('shows mail from the first sync without a reload', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [fakeMail.username],
    subject: 'First sync arrives',
    body: 'This message comes from the very first sync.',
    headers: { 'Message-ID': '<first-sync@studio.example>' },
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  // Opening Mail starts the first sync. Hold that sync until the list has read the empty
  // database, then hold the list's answer until the sync's events have reached the page, so
  // the list's first answer is out of date by the time it arrives.
  let listRead!: () => void;
  const listHasRead = new Promise<void>((resolve) => (listRead = resolve));
  await page.route(
    (url) => /^\/api\/v1\/mail\/accounts\/[^/]+\/sync$/.test(url.pathname),
    async (route) => {
      await listHasRead;
      await route.continue();
    },
  );
  const inbox = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' }).getByRole('button', { name: /^Inbox\b/ });
  let heldFirstList = false;
  await page.route(
    (url) => url.pathname === '/api/v1/mail/messages',
    async (route) => {
      if (heldFirstList) return route.continue();
      heldFirstList = true;
      const response = await route.fetch();
      listRead();
      await expect(inbox.locator('.mail-nav-count')).toHaveText('1');
      await route.fulfill({ response });
    },
  );

  await page.goto('/mail');
  await expect(page.getByTestId('mail-list-pane').getByRole('button', { name: /First sync arrives/ })).toBeVisible();
});
