import type { BrowserContext } from '@playwright/test';
import type { components } from '../src/api/schema';
import { admin, connectLocalBridgeMailAccount, expect, post, test, type FakeMailServer } from './instance';

type Identity = components['schemas']['MailIdentityResource'];

// connect sets Alice up with an account that sends through the fake SMTP
// server. Sends leave at once.
async function connect(context: BrowserContext, origin: string, fakeMail: FakeMailServer) {
  await post(context, origin, '/auth/setup', admin);
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal', smtp_host: fakeMail.smtpHost, smtp_port: fakeMail.smtpPort, smtp_security: 'local_bridge',
  });
  const prefs = await context.request.get(origin + '/api/v1/me/preferences');
  await expect(await context.request.patch(origin + '/api/v1/me/preferences', {
    headers: { Origin: origin, 'If-Match': prefs.headers().etag! },
    data: { mail_undo_send_seconds: 0 },
  })).toBeOK();
  return account;
}

async function identities(context: BrowserContext, origin: string): Promise<Identity[]> {
  const response = await context.request.get(origin + '/api/v1/mail/identities');
  await expect(response).toBeOK();
  return (await response.json() as { items: Identity[] }).items;
}

async function setSignature(context: BrowserContext, origin: string, identity: Identity, html: string) {
  await expect(await context.request.patch(origin + '/api/v1/mail/identities/' + identity.id, {
    headers: { Origin: origin, 'If-Match': identity.etag },
    data: { signature_html: html },
  })).toBeOK();
}

test('adds an address in Settings and swaps the signature when From changes, unless it was edited', async ({ page, context, origin, fakeMail }) => {
  await connect(context, origin, fakeMail);
  const [primary] = await identities(context, origin);
  await setSignature(context, origin, primary!, '<p>Alice from Personal</p>');

  // Settings → Mail adds a second address with its own name, Reply-To and signature.
  await page.goto('/settings/mail');
  const section = page.getByTestId('mail-identities');
  await section.getByText('Addresses and signatures').click();
  await section.getByRole('button', { name: 'Add an address' }).click();
  await section.getByLabel('Email address').fill('hello@example.test');
  await section.getByLabel('Name (optional)').fill('Hello Team');
  await section.getByLabel('Reply-To (optional)').fill('support@example.test');
  await section.getByTestId('identity-signature').click();
  await page.keyboard.type('Cheers, Hello Team');
  // Linking the signature's words uses the editor's own small form, which
  // must not save the address on its way.
  await page.keyboard.press('ControlOrMeta+a');
  await section.getByRole('button', { name: 'Link', exact: true }).click();
  await section.getByLabel('Link address').fill('https://hello.example.test');
  await section.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(section.getByTestId('identity-signature').locator('a[href="https://hello.example.test"]')).toHaveText('Cheers, Hello Team');
  await expect(section.getByRole('button', { name: 'Add address' })).toBeVisible();
  expect(await identities(context, origin)).toHaveLength(1);
  await section.getByRole('button', { name: 'Add address' }).click();
  await expect(section.getByTestId('mail-identity')).toHaveCount(2);
  await expect(section.getByTestId('mail-identity').nth(1)).toContainText('hello@example.test');
  await expect(section.getByTestId('mail-identity').nth(1)).toContainText('Replies go to support@example.test');
  const hello = (await identities(context, origin)).find(({ email }) => email === 'hello@example.test')!;
  expect(hello.signature_html).toContain('Cheers, Hello Team');
  expect(hello.signature_html).toContain('href="https://hello.example.test"');

  // A new message starts from the account's own address, with its signature.
  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();
  await page.keyboard.press('c');
  const sheet = page.getByTestId('compose-sheet');
  const from = sheet.getByRole('combobox', { name: 'From' });
  const body = sheet.getByTestId('compose-body');
  const signature = body.locator('[data-signature]');
  await expect(from).toHaveValue(primary!.id);
  await expect(signature).toHaveText('Alice from Personal');

  const to = sheet.getByLabel('To', { exact: true });
  await to.fill('bob@example.test');
  await to.press('Enter');
  await sheet.getByLabel('Subject', { exact: true }).fill('Opening hours');
  await body.locator('p').first().click();
  await page.keyboard.type('We open at nine.');

  // Switching From keeps what was typed and swaps the untouched signature.
  await from.selectOption(hello.id);
  await expect(signature).toHaveText('Cheers, Hello Team');
  await expect(body).toContainText('We open at nine.');
  await expect(body).not.toContainText('Alice from Personal');
  await expect(sheet.getByRole('list', { name: 'To recipients' })).toContainText('bob@example.test');

  // A signature the User edited is theirs: switching back leaves it alone.
  // The paragraph is wider than its linked words, so a click at its middle
  // lands after them.
  await signature.locator('p').click();
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await from.selectOption(primary!.id);
  await expect(signature).toHaveText('Cheers, Hello Team!');
  await expect(body).not.toContainText('Alice from Personal');
  await from.selectOption(hello.id);
  await expect(signature).toHaveText('Cheers, Hello Team!');

  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.from).toBe('hello@example.test');
  expect(sent!.data).toMatch(/^From: "?Hello Team"? <hello@example\.test>/mu);
  expect(sent!.data).toMatch(/^Reply-To: <?support@example\.test>?/mu);
  expect(sent!.data).toContain('We open at nine.');
  // Each part carries the signature once, below what was typed.
  const raw = sent!.data.replace(/=\r?\n/gu, '');
  expect(raw).toMatch(/We open at nine\.\r?\n\r?\nCheers, Hello Team!/u);
  expect(raw.match(/Cheers, Hello Team!/gu)).toHaveLength(2);
  expect(sent!.data).not.toContain('data-signature');
  expect(sent!.data).not.toContain('Alice from Personal');
});

test('a reply to an alias on another account starts from that alias, its signature above the quote', async ({ page, context, origin, fakeMail }) => {
  await connect(context, origin, fakeMail);
  await fakeMail.addAccount('work@example.test', 'work-password', ['INBOX', 'Sent', 'Drafts']);
  const work = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Work', email: 'work@example.test', username: 'work@example.test', password: 'work-password',
    smtp_host: fakeMail.smtpHost, smtp_port: fakeMail.smtpPort, smtp_security: 'local_bridge',
  });
  const team = await post<Identity>(context, origin, '/mail/identities', {
    account_id: work.id, email: 'team@example.test', display_name: 'The Team',
    signature_html: '<p>Thanks,<br>The Team</p>', signature_on_replies: true,
  });
  // Bob writes to the team alias, and the message reaches Alice's inbox.
  await fakeMail.deliverMessage({
    from: 'Bob <bob@example.test>',
    to: ['team@example.test'],
    subject: 'Group booking',
    body: 'Can we book for twelve people?',
    headers: { 'Message-ID': '<booking-1@example.test>' },
  });

  await page.goto('/mail');
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Group booking/ }).click();
  const reading = page.getByTestId('mail-reading-pane');
  await expect(reading.getByRole('heading', { name: 'Group booking', exact: true })).toBeVisible();
  await page.keyboard.press('r');
  const sheet = reading.getByTestId('compose-sheet');
  const from = sheet.getByRole('combobox', { name: 'From' });
  const body = sheet.getByTestId('compose-body');
  const signature = body.locator('[data-signature]');
  await expect(from).toHaveValue(team.id);
  await expect(signature).toHaveText(/Thanks,\s*The Team/u);
  await expect(sheet.getByTestId('compose-quote')).not.toContainText('The Team');

  // Alice's own address has no signature: it goes, and comes back with the alias.
  const [alice] = (await identities(context, origin)).filter(({ email }) => email === fakeMail.username);
  await from.selectOption(alice!.id);
  await expect(signature).toHaveCount(0);
  await from.selectOption(team.id);
  await expect(signature).toHaveText(/Thanks,\s*The Team/u);

  await body.locator('p').first().click();
  await page.keyboard.type('Yes, twelve is fine.');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.username).toBe('work@example.test');
  expect(sent!.from).toBe('team@example.test');
  expect(sent!.to).toEqual(['bob@example.test']);
  const text = sent!.data.replace(/=\r?\n/gu, '');
  // In both parts the signature sits between the answer and the quote.
  const answer = text.indexOf('Yes, twelve is fine.');
  const signed = text.indexOf('The Team', answer);
  const quoted = text.indexOf('> Can we book for twelve people?');
  expect(answer).toBeGreaterThan(-1);
  expect(signed).toBeGreaterThan(answer);
  expect(quoted).toBeGreaterThan(signed);
  const html = text.indexOf('<blockquote');
  expect(text.lastIndexOf('The Team', html)).toBeGreaterThan(text.indexOf('Yes, twelve is fine.', text.indexOf('text/html')));
});

test('a plain-text message keeps its signature under a "-- " line and swaps it when From changes', async ({ page, context, origin, fakeMail }) => {
  await connect(context, origin, fakeMail);
  const [primary] = await identities(context, origin);
  // Two paragraphs: the editor spaces them with one line break, the server with two.
  await setSignature(context, origin, primary!, '<p>Alice</p><p>from Personal</p>');
  const hello = await post<Identity>(context, origin, '/mail/identities', {
    account_id: primary!.account_id, email: 'hello@example.test', display_name: 'Hello Team',
    signature_html: '<p>Cheers, Hello Team</p>',
  });

  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();
  await page.keyboard.press('c');
  const sheet = page.getByTestId('compose-sheet');
  const from = sheet.getByRole('combobox', { name: 'From' });
  await expect(sheet.getByTestId('compose-body').locator('[data-signature]')).toContainText('from Personal');
  await sheet.getByRole('switch', { name: 'Plain text' }).click();
  const text = sheet.getByTestId('compose-plain-body');
  await expect(text).toHaveValue(/\n-- \nAlice\n+from Personal$/u);

  const to = sheet.getByLabel('To', { exact: true });
  await to.fill('bob@example.test');
  await to.press('Enter');
  await sheet.getByLabel('Subject', { exact: true }).fill('Plain hours');
  await text.evaluate((area: HTMLTextAreaElement) => area.setSelectionRange(0, 0));
  await text.focus();
  await page.keyboard.type('Open at nine.');

  await from.selectOption(hello.id);
  await expect(sheet.getByRole('switch', { name: 'Plain text' })).toBeChecked();
  await expect(text).toHaveValue(/^Open at nine\.[\s\S]*\n-- \nCheers, Hello Team$/u);
  await expect(text).not.toHaveValue(/Alice|from Personal/u);

  // A line added under the signature makes it the User's: it stays put.
  await text.evaluate((area: HTMLTextAreaElement) => area.setSelectionRange(area.value.length, area.value.length));
  await text.focus();
  await page.keyboard.type('\nRing first.');
  await from.selectOption(primary!.id);
  await expect(text).toHaveValue(/\n-- \nCheers, Hello Team\nRing first\.$/u);
  await expect(text).not.toHaveValue(/from Personal/u);
  await from.selectOption(hello.id);

  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.from).toBe('hello@example.test');
  expect(sent!.data).not.toContain('text/html');
  // Quoted-printable writes the separator's trailing space as =20.
  const decoded = sent!.data.replace(/=\r?\n/gu, '').replace(/=([0-9A-F]{2})/gu, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  expect(decoded).toMatch(/Open at nine\.\r?\n(\r?\n)+-- \r?\nCheers, Hello Team\r?\nRing first\./u);
  expect(sent!.data).not.toContain('from Personal');
});

test('a new message holding only its signature is not kept, but one typed into the signature is', async ({ page, context, origin, fakeMail }) => {
  await connect(context, origin, fakeMail);
  const [primary] = await identities(context, origin);
  await setSignature(context, origin, primary!, '<p>Alice from Personal</p>');
  const drafts = async () => {
    const response = await context.request.get(origin + '/api/v1/mail/drafts');
    await expect(response).toBeOK();
    return (await response.json() as { items: { body_html: string }[] }).items;
  };

  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();
  const sheet = page.getByTestId('compose-sheet');
  const signature = sheet.getByTestId('compose-body').locator('[data-signature]');
  await page.keyboard.press('c');
  await expect(signature).toHaveText('Alice from Personal');
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  await page.keyboard.press('c');
  await expect(signature).toHaveText('Alice from Personal');
  await signature.getByText('Alice from Personal').click();
  await page.keyboard.press('End');
  await page.keyboard.type(', at home');
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  // Only the second message was kept.
  await expect.poll(async () => (await drafts()).map(({ body_html }) => body_html.includes('Alice from Personal, at home'))).toEqual([true]);
});
