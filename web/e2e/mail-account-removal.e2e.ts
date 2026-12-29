import {
  admin,
  connectLocalBridgeMailAccount,
  connectSendingAccount,
  expect,
  post,
  test,
} from './instance';

test.use({ preSeedAdmin: true });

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
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
  });
  await post(context, origin, `/mail/accounts/${account.id}/sync`);
  await page.goto('/mail');
  await expect(
    page.locator('.mail-row-subject', { hasText: 'Stays at the provider' }),
  ).toBeVisible();
  const flagsBefore = await fakeMail.messageFlags(uid);

  await page.goto(`/settings/mail/${account.id}`);
  const card = page.getByTestId(`mail-account-${account.id}`);
  const previewDone = page.waitForResponse(
    (res) =>
      res.url().endsWith(`/api/v1/mail/accounts/${account.id}/removal-preview`) &&
      res.status() === 200,
  );
  await card.getByRole('button', { name: 'Remove account' }).click();
  await previewDone;
  const dialog = page.getByRole('dialog', { name: 'Remove Personal?' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('the copy of your mail stored in Outpost');
  await expect(dialog).toContainText('the saved password or sign-in');
  await expect(dialog).toContainText(`Your mailbox at ${fakeMail.imapHost} is not touched.`);
  await expect(dialog).not.toContainText('upcoming event');
  // The safe choice has focus, and Escape backs out without removing.
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(card).toBeVisible();

  await card.getByRole('button', { name: 'Remove account' }).click();
  await dialog.getByRole('button', { name: 'Remove account' }).click();
  await expect(dialog).toBeHidden();
  await expect(card).toHaveCount(0);
  await expect(page.getByText('Removed Personal', { exact: true })).toBeVisible();
  await expect(page).toHaveURL(origin + '/settings/mail');
  await expect(page.getByTestId('mail-accounts-empty')).toBeVisible();

  await page.goto('/mail');
  await expect(page.locator('.mail-row-subject', { hasText: 'Stays at the provider' })).toHaveCount(
    0,
  );
  await expect(page.getByTestId('mail-sidebar').getByText('Personal', { exact: true })).toHaveCount(
    0,
  );

  // The message is still at the provider, with its flags unchanged.
  expect(await fakeMail.messageFlags(uid)).toEqual(flagsBefore);
});

function futureLocalWallTime(hoursAhead: number): string {
  return new Date(Date.now() + hoursAhead * 60 * 60 * 1000).toISOString().slice(0, 19);
}

test('warns about upcoming organized events before removing a Mail Account', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  const account = await connectSendingAccount(context, origin, fakeMail);
  const calendar = (await post(context, origin, '/calendars', { name: 'Personal' })) as {
    id: string;
  };
  const primaryIdentityID = `sid_${account.id.slice(4)}`;

  await post(
    context,
    origin,
    `/calendar/events?send_invitations_from=${encodeURIComponent(primaryIdentityID)}`,
    {
      calendar_id: calendar.id,
      summary: 'Design review',
      start: futureLocalWallTime(24),
      end: futureLocalWallTime(25),
      timezone: 'UTC',
      attendees: ['guest@example.org'],
    },
  );

  await page.goto(`/settings/mail/${account.id}`);
  const card = page.getByTestId(`mail-account-${account.id}`);
  await card.getByRole('button', { name: 'Remove account' }).click();
  const dialog = page.getByRole('dialog', { name: 'Remove Personal?' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(
    'You organize 1 upcoming event from this account. After you remove it, Outpost can no longer send its guests updates or cancellations.',
  );

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();

  await post(
    context,
    origin,
    `/calendar/events?send_invitations_from=${encodeURIComponent(primaryIdentityID)}`,
    {
      calendar_id: calendar.id,
      summary: 'Launch sync',
      start: futureLocalWallTime(48),
      end: futureLocalWallTime(49),
      timezone: 'UTC',
      attendees: ['guest@example.org'],
    },
  );

  await card.getByRole('button', { name: 'Remove account' }).click();
  await expect(dialog).toContainText(
    'You organize 2 upcoming events from this account. After you remove it, Outpost can no longer send their guests updates or cancellations.',
  );

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();

  // A failure to load the preview count does not block removing the account.
  await page.route(`**/api/v1/mail/accounts/${account.id}/removal-preview`, (route) =>
    route.fulfill({
      status: 500,
      contentType: 'application/problem+json',
      body: '{"status":500,"code":"internal_error"}',
    }),
  );
  const failedPreview = page.waitForResponse(
    (res) =>
      res.url().endsWith(`/api/v1/mail/accounts/${account.id}/removal-preview`) &&
      res.status() === 500,
  );
  await card.getByRole('button', { name: 'Remove account' }).click();
  await failedPreview;
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toContainText('upcoming event');
  await dialog.getByRole('button', { name: 'Remove account' }).click();
  await expect(dialog).toBeHidden();
  await expect(card).toHaveCount(0);
});
