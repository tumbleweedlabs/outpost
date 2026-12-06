import { admin, connectLocalBridgeMailAccount, expect, hoursAgo, post, test } from './instance';
import type { Locator, Page } from '@playwright/test';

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
  // A choice saves the moment it is picked.
  await keptMail.getByRole('radio', { name: 'Last year' }).check();
  await expect(keptMail.getByRole('status')).toHaveText('Saved');
  await expect(keptMail.getByRole('button', { name: 'Save' })).toHaveCount(0);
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
  const card = page.getByTestId(`mail-account-card-${account.id}`);
  const reading = page.getByTestId('mail-reading-sending');
  await expect(card).toContainText('Personal');
  await expect(reading).toBeVisible();
  await expect(page.getByTestId('mail-undo-send-seconds')).toBeEnabled();
  const fits = await page.evaluate(() => {
    const scroller = document.querySelector('[data-testid="settings-layout"] .section-layout-content') as HTMLElement | null;
    const readingEl = document.querySelector('[data-testid="mail-reading-sending"]') as HTMLElement | null;
    if (!readingEl) return { bottom: Infinity, limit: 0 };
    const bottom = readingEl.getBoundingClientRect().bottom;
    const limit = scroller ? Math.min(window.innerHeight, scroller.getBoundingClientRect().bottom) : window.innerHeight;
    return { bottom, limit };
  });
  expect(fits.bottom).toBeLessThanOrEqual(fits.limit);
});

// The Instance looks the servers up over DNS and HTTPS, which this test
// machine can't reach, so the lookup's answers are stubbed here. Go tests
// cover the lookup itself (internal/mail/discover_test.go).
test('Other provider looks up the servers from the address and falls back to manual setup', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const lookups: string[] = [];
  await page.route('**/api/v1/mail/accounts/discover', async (route) => {
    const { email } = route.request().postDataJSON() as { email: string };
    lookups.push(email);
    if (email.endsWith('@example.org')) {
      await route.fulfill({ json: {
        found: true,
        incoming: { protocol: 'imap', host: 'imap.example.org', port: 993, security: 'tls', username: 'sam', source: 'srv' },
        outgoing: { protocol: 'smtp', host: 'smtp.example.org', port: 587, security: 'starttls', username: email, source: 'srv' },
      } });
      return;
    }
    if (email.endsWith('@other.example')) {
      await route.fulfill({ json: {
        found: true,
        incoming: { protocol: 'imap', host: 'mail.provider.example', port: 993, security: 'tls', username: email, source: 'srv' },
        outgoing: { protocol: 'smtp', host: 'mail.provider.example', port: 465, security: 'tls', username: 'pat-send', source: 'srv' },
      } });
      return;
    }
    await route.fulfill({ json: { found: false } });
  });

  await page.goto('/settings/mail');
  await page.getByTestId('mail-settings').getByRole('button', { name: 'Add account' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a mail account' });
  await dialog.getByTestId('mail-provider-picker').getByRole('button', { name: /^Other provider/ }).click();
  const email = dialog.getByLabel('Email address');
  await expect(email).toBeFocused();
  // No server fields until the lookup needs them.
  await expect(dialog.getByLabel('IMAP server')).toBeHidden();
  await expect(dialog.getByRole('radio', { name: /^IMAP/ })).toBeHidden();

  await email.fill('sam@example.org');
  await dialog.getByLabel('Password', { exact: true }).focus();
  const lookup = dialog.getByTestId('mail-lookup');
  await expect(lookup).toContainText('Found imap.example.org and smtp.example.org.');
  expect(lookups).toEqual(['sam@example.org']);
  await expect(dialog.getByLabel('IMAP server')).toBeHidden();
  await lookup.getByRole('button', { name: 'Edit' }).click();
  await expect(dialog.getByLabel('IMAP server')).toHaveValue('imap.example.org');
  await expect(dialog.getByLabel('IMAP port')).toHaveValue('993');
  await expect(dialog.getByLabel('IMAP username')).toHaveValue('sam');
  await expect(dialog.getByLabel('SMTP server')).toHaveValue('smtp.example.org');
  await expect(dialog.getByLabel('SMTP port')).toHaveValue('587');
  await expect(dialog.getByRole('radio', { name: /^STARTTLS/ }).last()).toBeChecked();

  // A different address looks its own servers up instead of keeping these.
  await email.fill('pat@other.example');
  await dialog.getByLabel('Password', { exact: true }).focus();
  await expect(lookup).toContainText('Found mail.provider.example.');
  // DNS pointed outside other.example, so the user is asked to check it.
  await expect(lookup).toContainText("mail.provider.example isn't at other.example");
  expect(lookups).toEqual(['sam@example.org', 'pat@other.example']);
  await expect(dialog.getByLabel('IMAP server')).toHaveValue('mail.provider.example');
  await expect(dialog.getByLabel('IMAP username')).toHaveValue('');
  await expect(dialog.getByLabel('SMTP server')).toHaveValue('mail.provider.example');
  await expect(dialog.getByLabel('SMTP username (optional)')).toHaveValue('pat-send');

  // Nothing found: the server fields open, with the IMAP or POP3 choice.
  await dialog.getByRole('button', { name: 'Back' }).click();
  await dialog.getByTestId('mail-provider-picker').getByRole('button', { name: /^Other provider/ }).click();
  await email.fill('kim@unknown.example');
  await email.press('Enter');
  await expect(lookup).toContainText("Couldn't find the servers for unknown.example. Enter them under Server settings.");
  await expect(dialog.getByLabel('IMAP server')).toBeVisible();
  await expect(dialog.getByLabel('IMAP server')).toHaveValue('');
  await expect(dialog.getByRole('radio', { name: /^POP3/ })).toBeVisible();
  // The server fields the user has to fill come before the optional name and color.
  const serverTop = (await dialog.getByLabel('IMAP server').boundingBox())!.y;
  expect(serverTop).toBeLessThan((await dialog.getByLabel('Account name').boundingBox())!.y);
  expect(lookups).toEqual(['sam@example.org', 'pat@other.example', 'kim@unknown.example']);

  // An address Outpost has a preset for switches to it, with no lookup.
  await dialog.getByRole('button', { name: 'Back' }).click();
  await dialog.getByTestId('mail-provider-picker').getByRole('button', { name: /^Other provider/ }).click();
  await email.fill('lee@fastmail.com');
  await dialog.getByLabel('Password', { exact: true }).focus();
  await expect(dialog.getByTestId('mail-provider-guide')).toContainText('Fastmail app password');
  await expect(dialog.getByLabel('App password')).toBeVisible();
  await expect(lookup).toHaveCount(0);
  expect(lookups).toHaveLength(3);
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

async function dragAccountTo(
  page: Page,
  sourceToggle: Locator,
  targetGroup: Locator,
  placement: 'before' | 'after',
  options: { checkNoFolderDrop?: boolean } = {},
) {
  const box = (await targetGroup.boundingBox())!;
  const clientY = placement === 'before' ? box.y + 4 : box.y + box.height - 4;
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
  try {
    await sourceToggle.dispatchEvent('dragstart', { dataTransfer });
    await targetGroup.dispatchEvent('dragenter', { dataTransfer, clientY });
    await targetGroup.dispatchEvent('dragover', { dataTransfer, clientY });
    await expect(targetGroup).toHaveAttribute('data-account-drop', placement);
    if (options.checkNoFolderDrop) {
      await expect(page.locator('[data-drop]')).toHaveCount(0);
    }
    await targetGroup.dispatchEvent('drop', { dataTransfer, clientY });
    await expect(targetGroup).not.toHaveAttribute('data-account-drop');
    await sourceToggle.dispatchEvent('dragend', { dataTransfer });
  } finally {
    await dataTransfer.dispose();
  }
}

test('reorders mail accounts by dragging in the sidebar, keeps the order everywhere, and stays separate from message drags', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.addAccount('work@example.test', 'work-secret-pw');
  await fakeMail.addAccount('archive@example.test', 'archive-secret-pw');
  await fakeMail.deliverMessage({
    from: 'Rowan Park <rowan@grove.example>',
    to: [fakeMail.username],
    subject: 'Reorder separation check',
    body: 'Checking message drag isolation.',
    headers: { 'Message-ID': '<account-order-drag-check@grove.example>' },
    date: hoursAgo(1),
  });

  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Work',
    email: 'work@example.test',
    username: 'work@example.test',
    password: 'work-secret-pw',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Archive',
    email: 'archive@example.test',
    username: 'archive@example.test',
    password: 'archive-secret-pw',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });

  await page.goto('/mail');
  const accountsNav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });
  const accountLabels = accountsNav.locator('.mail-account-group .mail-account-label > span');
  await expect(accountLabels).toHaveText(['Personal', 'Work', 'Archive']);

  const groupByName = (name: string) =>
    accountsNav.locator('.mail-account-group', {
      has: page.locator('.mail-account-label > span', { hasText: new RegExp(`^${name}$`) }),
    });
  const toggleByName = (name: string) => groupByName(name).locator('> .mail-account-toggle');

  // Drag Archive above Personal: shows insertion cue, never triggers folder/unified drop cues.
  const orderSaved = page.waitForResponse(
    (res) => res.url().endsWith('/api/v1/mail/accounts/order') && res.request().method() === 'PUT' && res.status() === 200,
  );
  await dragAccountTo(page, toggleByName('Archive'), groupByName('Personal'), 'before', { checkNoFolderDrop: true });
  await orderSaved;
  await expect(accountLabels).toHaveText(['Archive', 'Personal', 'Work']);

  // Order persists across reload.
  await page.reload();
  await expect(accountLabels).toHaveText(['Archive', 'Personal', 'Work']);

  // Dragging a mail message onto Trash does not trigger account reorder cues and still moves the message.
  const row = page.getByTestId('mail-list-pane').locator('.mail-message-row', { hasText: 'Reorder separation check' });
  await expect(row).toBeVisible();
  const personalTrash = groupByName('Personal').getByRole('button', { name: /^Trash\b/ });
  const msgDT = await page.evaluateHandle(() => new DataTransfer());
  try {
    await row.dispatchEvent('dragstart', { dataTransfer: msgDT });
    await personalTrash.dispatchEvent('dragenter', { dataTransfer: msgDT });
    await personalTrash.dispatchEvent('dragover', { dataTransfer: msgDT });
    await expect(accountsNav.locator('[data-account-drop]')).toHaveCount(0);
    await expect(accountsNav.locator('[data-account-dragging]')).toHaveCount(0);
    await personalTrash.dispatchEvent('drop', { dataTransfer: msgDT });
  } finally {
    await msgDT.dispose();
  }
  await expect(row).toHaveCount(0);

  // Compose From picker lists accounts in the saved order.
  await page.getByTestId('header-new-primary').click();
  const fromSelect = page.getByTestId('compose-from');
  await expect(fromSelect).toBeVisible();
  await expect(fromSelect.locator('optgroup')).toHaveCount(3);
  const optgroupLabels = await fromSelect.locator('optgroup').evaluateAll((els) =>
    els.map((el) => el.getAttribute('label') ?? ''),
  );
  expect(optgroupLabels).toEqual(['Archive', 'Personal', 'Work']);

  // Settings lists accounts in the saved order and keeps drag-to-reorder sidebar-only.
  await page.goto('/settings/mail');
  const cardsList = page.getByRole('list', { name: 'Mail accounts' });
  await expect(cardsList.getByRole('listitem')).toHaveCount(3);
  const cardTexts = await cardsList.getByRole('listitem').allTextContents();
  expect(cardTexts.map((text) => ['Archive', 'Personal', 'Work'].find((name) => text.includes(name)))).toEqual([
    'Archive',
    'Personal',
    'Work',
  ]);
  await expect(cardsList.locator('[draggable="true"]')).toHaveCount(0);

  // Server failure rolls back optimistic reorder in the Mail sidebar.
  await page.goto('/mail');
  await expect(accountLabels).toHaveText(['Archive', 'Personal', 'Work']);
  await page.route('**/api/v1/mail/accounts/order', (route) =>
    route.fulfill({
      status: 500,
      contentType: 'application/problem+json',
      body: JSON.stringify({ title: 'Internal Error', status: 500, detail: 'simulated failure' }),
    }),
  );
  await dragAccountTo(page, toggleByName('Work'), groupByName('Archive'), 'before');
  await expect(accountLabels).toHaveText(['Archive', 'Personal', 'Work']);
  await expect(page.getByTestId('toast').getByText('Could not save account order')).toBeVisible();
});
