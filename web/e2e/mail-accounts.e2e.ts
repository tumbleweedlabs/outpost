import { admin, connectLocalBridgeMailAccount, expect, post, test } from './instance';

test('adds accounts through the Add account dialog, shows them as cards, and edits one on its own page', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.addAccount('work@example.test', 'work-secret-pw', ['Archive']);

  await page.goto('/settings/mail');
  const section = page.getByTestId('mail-settings');
  await expect(section.getByTestId('mail-accounts-empty')).toContainText('No mail accounts yet');
  // No form fields until the user asks to add an account.
  await expect(page.getByTestId('mail-settings').getByRole('textbox')).toHaveCount(0);

  await section.getByRole('button', { name: 'Add account' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a mail account' });
  const picker = dialog.getByTestId('mail-provider-picker');
  await expect(picker.getByRole('button', { name: /^Gmail/ })).toBeVisible();
  await expect(picker.getByRole('button', { name: /^Set up manually/ })).toBeVisible();

  // A preset fills in the servers, which stay folded under Server settings.
  const servers = dialog.getByTestId('mail-add-servers');
  for (const [name, imap, smtp, port, guide] of [
    ['Gmail', 'imap.gmail.com', 'smtp.gmail.com', '465', 'Sign in with Google'],
    ['Fastmail', 'imap.fastmail.com', 'smtp.fastmail.com', '465', 'app password'],
    ['iCloud', 'imap.mail.me.com', 'smtp.mail.me.com', '587', 'app-specific password'],
  ] as const) {
    await picker.getByRole('button', { name: new RegExp(`^${name}`) }).click();
    await expect(dialog.getByTestId('mail-provider-guide')).toContainText(guide);
    await expect(dialog.getByLabel('Email address')).toBeFocused();
    await expect(dialog.getByLabel('IMAP server')).toBeHidden();
    await servers.getByText('Server settings', { exact: true }).click();
    await expect(dialog.getByLabel('IMAP server')).toHaveValue(imap);
    await expect(dialog.getByLabel('SMTP server')).toHaveValue(smtp);
    await expect(dialog.getByLabel('SMTP port')).toHaveValue(port);
    await dialog.getByRole('button', { name: 'Back' }).click();
  }

  // Set up manually shows the servers from the start.
  await picker.getByRole('button', { name: /^Set up manually/ }).click();
  await expect(dialog.getByRole('radio', { name: /^IMAP/ })).toBeChecked();
  await expect(dialog.getByLabel('IMAP server')).toBeVisible();
  await expect(dialog.getByLabel('IMAP server')).toHaveValue('');
  await dialog.getByLabel('Email address').fill(fakeMail.username);
  await dialog.getByLabel('Password', { exact: true }).fill(fakeMail.password);

  // The pinned certificate and the local bridge sit under Advanced, with warnings.
  const imapAdvanced = dialog.getByTestId('imap-advanced-disclosure');
  await imapAdvanced.locator('summary').click();
  const pinnedSection = imapAdvanced.getByTestId('imap-pinned-cert-section');
  await expect(pinnedSection).toContainText('bypasses standard certificate authority verification for this account only');
  await pinnedSection.getByRole('checkbox', { name: /Trust a pinned custom certificate/ }).check();
  await pinnedSection.getByLabel('Custom TLS certificate (PEM)').fill('not-a-pem-cert');
  await dialog.getByLabel('IMAP server').fill('imap.example.test');
  await dialog.getByRole('button', { name: 'Test connection' }).click();
  await expect(dialog.getByRole('alert')).toContainText('PEM');

  // The local bridge refuses an address that is not on this machine.
  await expect(imapAdvanced).toContainText('Outpost refuses any non-loopback address');
  await imapAdvanced.getByRole('radio', { name: /Local bridge/ }).check();
  await expect(pinnedSection.getByRole('checkbox', { name: /Trust a pinned custom certificate/ })).toBeDisabled();
  await dialog.getByLabel('IMAP port').fill(String(fakeMail.imapPort));
  await dialog.getByRole('button', { name: 'Test connection' }).click();
  await expect(dialog.getByRole('alert')).toContainText('loopback');

  // A wrong password fails without showing it.
  await dialog.getByLabel('IMAP server').fill(fakeMail.imapHost);
  await dialog.getByLabel('Password', { exact: true }).fill('wrong-e2e-secret-999');
  await dialog.getByRole('button', { name: 'Test connection' }).click();
  await expect(dialog.getByRole('alert')).toContainText('Sign-in failed');
  await expect(page.getByText('wrong-e2e-secret-999')).toHaveCount(0);

  await dialog.getByLabel('Password', { exact: true }).fill(fakeMail.password);
  await dialog.getByRole('button', { name: 'Test connection' }).click();
  await expect(dialog.locator('.mail-test-success')).toContainText(`Connected to ${fakeMail.imapHost}:${fakeMail.imapPort}`);
  await expect(dialog.locator('.mail-test-success')).toContainText('5 mailboxes');

  await dialog.getByLabel('Account name').fill('Personal');
  await dialog.getByRole('group', { name: 'Account color' }).getByRole('button', { name: 'Emerald' }).click();
  const smtpAdvanced = dialog.getByTestId('smtp-advanced-disclosure');
  await smtpAdvanced.locator('summary').click();
  await smtpAdvanced.getByRole('radio', { name: /Local bridge/ }).check();
  await dialog.getByLabel('SMTP server').fill(fakeMail.smtpHost);
  await dialog.getByLabel('SMTP port').fill(String(fakeMail.smtpPort));
  // Add tests the connection again before it saves, then opens the account.
  await dialog.getByRole('button', { name: 'Add account' }).click();
  await expect(dialog).toBeHidden();
  const personal = page.getByRole('article', { name: 'Personal' });
  await expect(personal).toBeVisible();
  await expect(page).toHaveURL(new RegExp('/settings/mail/[^/]+$'));
  await expect(personal).toContainText(fakeMail.username);
  await expect(personal).toContainText('Not synced yet');
  await expect(page.getByText(fakeMail.password)).toHaveCount(0);

  // Server details sit behind Server settings.
  const serverSettings = personal.getByTestId('mail-server-settings');
  await expect(serverSettings.getByText(`${fakeMail.imapHost}:${fakeMail.imapPort}`)).toBeHidden();
  await serverSettings.getByText('Server settings', { exact: true }).click();
  await expect(serverSettings).toContainText('Generic IMAP/SMTP');
  await expect(serverSettings).toContainText(`${fakeMail.imapHost}:${fakeMail.imapPort}`);
  await expect(serverSettings).toContainText(`${fakeMail.smtpHost}:${fakeMail.smtpPort}`);

  // Rename and recolour, and the change survives a reload.
  await personal.getByRole('button', { name: 'Rename & color' }).click();
  const editForm = personal.getByRole('form', { name: 'Edit Personal' });
  await editForm.getByLabel('Account name').fill('Home Inbox');
  await editForm.getByRole('group', { name: 'Preset colors' }).getByRole('button', { name: 'Rose' }).click();
  await editForm.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('article', { name: 'Home Inbox' }).getByRole('heading', { name: 'Home Inbox' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('article', { name: 'Home Inbox' }).locator('.mail-account-swatch')).toHaveAttribute('style', /#f43f5e/i);

  // Back on the list, the account is a card.
  await page.getByTestId('mail-account-back').click();
  const cards = page.getByRole('list', { name: 'Mail accounts' });
  await expect(cards.getByRole('link', { name: /^Home Inbox/ })).toContainText(fakeMail.username);

  // A second, receive-only account.
  await page.getByRole('button', { name: 'Add account' }).click();
  await dialog.getByTestId('mail-provider-picker').getByRole('button', { name: /^Set up manually/ }).click();
  await dialog.getByLabel('Email address').fill('work@example.test');
  await dialog.getByLabel('Password', { exact: true }).fill('work-secret-pw');
  await dialog.getByLabel('Account name').fill('Work');
  await dialog.getByTestId('imap-advanced-disclosure').locator('summary').click();
  await dialog.getByTestId('imap-advanced-disclosure').getByRole('radio', { name: /Local bridge/ }).check();
  await dialog.getByLabel('IMAP server').fill(fakeMail.imapHost);
  await dialog.getByLabel('IMAP port').fill(String(fakeMail.imapPort));
  await dialog.getByRole('button', { name: 'Test connection' }).click();
  await expect(dialog.locator('.mail-test-success')).toContainText('2 mailboxes');
  await dialog.getByRole('button', { name: 'Add account' }).click();

  const work = page.getByRole('article', { name: 'Work' });
  await work.getByTestId('mail-server-settings').getByText('Server settings', { exact: true }).click();
  await expect(work).toContainText('Not configured (receive only)');

  // Each account chooses how much mail Outpost keeps a full copy of: 90 days by default.
  const keptMail = work.locator('details.mail-local-copy');
  await keptMail.getByText('Mail kept on Outpost').click();
  await expect(keptMail.getByRole('radio', { name: 'Last 90 days' })).toBeChecked();
  await keptMail.getByRole('radio', { name: 'Last year' }).check();
  await keptMail.getByRole('button', { name: 'Save' }).click();
  await expect(keptMail.getByRole('status')).toHaveText('Saved');
  await page.reload();
  const reloadedKept = page.getByRole('article', { name: 'Work' }).locator('details.mail-local-copy');
  await reloadedKept.getByText('Mail kept on Outpost').click();
  await expect(reloadedKept.getByRole('radio', { name: 'Last year' })).toBeChecked();

  await page.goto('/settings/mail');
  await expect(page.getByRole('list', { name: 'Mail accounts' }).getByRole('listitem')).toHaveCount(2);
});

test('fits one account and the Reading & sending card in one desktop screen', async ({ page, context, origin, fakeMail }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail);
  await page.goto('/settings/mail');
  await expect(page.getByTestId(`mail-account-card-${account.id}`)).toContainText('Personal');
  await expect(page.getByTestId('mail-reading-sending')).toBeVisible();
  await expect(page.getByTestId('mail-undo-send-seconds')).toBeEnabled();
  const overflow = await page.evaluate(() => {
    const scroller = document.querySelector('[data-testid="settings-layout"] .section-layout-content') as HTMLElement | null;
    const pageScroll = document.scrollingElement!.scrollHeight - window.innerHeight;
    return Math.max(pageScroll, scroller ? scroller.scrollHeight - scroller.clientHeight : 0);
  });
  expect(overflow).toBeLessThanOrEqual(0);
});

test.describe('Mail settings at phone size', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('lists accounts first and keeps the dialog field and Next above the keyboard', async ({ page, context, origin, fakeMail }) => {
    await post(context, origin, '/auth/setup', admin);
    const account = await connectLocalBridgeMailAccount(context, origin, fakeMail);
    await page.goto('/settings/mail');
    const card = page.getByTestId(`mail-account-card-${account.id}`);
    await expect(card).toBeInViewport();
    await expect(page.getByRole('button', { name: 'Add account' })).toBeInViewport();

    await page.getByRole('button', { name: 'Add account' }).tap();
    const dialog = page.getByRole('dialog', { name: 'Add a mail account' });
    await dialog.getByRole('button', { name: /^Set up manually/ }).tap();
    // The keyboard opening shrinks the layout viewport (interactive-widget=resizes-content).
    await page.setViewportSize({ width: 390, height: 480 });
    const email = dialog.getByLabel('Email address');
    await email.focus();
    await expect(email).toBeInViewport();
    await expect(dialog.getByRole('button', { name: 'Add account' })).toBeInViewport();
    const box = await dialog.boundingBox();
    expect(box!.y + box!.height).toBeLessThanOrEqual(480);
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(width).toBeLessThanOrEqual(390);

    // The account opens on its own page with a way back.
    await page.setViewportSize({ width: 390, height: 844 });
    await dialog.getByRole('button', { name: 'Close' }).tap();
    await card.getByRole('link', { name: /^Personal/ }).tap();
    await expect(page.getByRole('article', { name: 'Personal' })).toBeVisible();
    await page.getByTestId('mail-account-back').tap();
    await expect(card).toBeVisible();
  });
});
