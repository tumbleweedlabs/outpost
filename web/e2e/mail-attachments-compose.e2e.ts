import type { Locator, Page } from '@playwright/test';
import {
  addRecipient,
  connectSendingAccount,
  expect,
  post,
  test,
  type FakeMailServer,
} from './instance';

test.use({ preSeedAdmin: true });

// A 1×1 PNG.
const pixelPNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

// Bob's message with two files, as it arrives from his mail server.
const figuresRaw = [
  'From: Bob <bob@example.test>',
  'To: alice@example.test',
  'Subject: Figures',
  'Date: Mon, 30 Nov 2026 09:00:00 +0000',
  'Message-ID: <figures@example.test>',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="b1"',
  '',
  '--b1',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'The figures are attached.',
  '--b1',
  'Content-Type: application/pdf; name="figures.pdf"',
  'Content-Disposition: attachment; filename="figures.pdf"',
  'Content-Transfer-Encoding: base64',
  '',
  'JVBERi0xLjQKZmlndXJlcwo=',
  '--b1',
  'Content-Type: text/csv; name="raw.csv"',
  'Content-Disposition: attachment; filename="raw.csv"',
  '',
  'a,b',
  '1,2',
  '--b1--',
  '',
].join('\r\n');

async function startMessage(page: Page, subject: string) {
  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();
  await page.keyboard.press('c');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();
  await addRecipient(sheet, 'bob@example.test');
  await sheet.getByLabel('Subject', { exact: true }).fill(subject);
  return sheet;
}

// The one message the fake SMTP server received.
async function sentMessage(fakeMail: FakeMailServer) {
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  return (await fakeMail.smtpMessages())[0]!.data;
}

// pasteImage pastes a PNG into the body the way a browser hands over a
// copied image: as a file on the clipboard.
async function pasteImage(body: Locator, name: string) {
  await body.click();
  await body.evaluate(
    (element, { base64, filename }) => {
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([bytes], filename, { type: 'image/png' }));
      element.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      );
    },
    { base64: pixelPNG, filename: name },
  );
}

test('attaches a file and pastes an image, and sends them as an attachment and an inline image', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await connectSendingAccount(context, origin, fakeMail);
  const sheet = await startMessage(page, 'Trip photos');
  const body = sheet.getByTestId('compose-body');
  await body.click();
  await page.keyboard.type('The route and the view.');

  // A file from the computer becomes a chip with its size.
  await sheet.getByTestId('compose-attach-input').setInputFiles({
    name: 'route.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('day,km\n1,12\n2,9\n'),
  });
  const chip = sheet.getByTestId('compose-attachment').filter({ hasText: 'route' });
  await expect(chip).toContainText('.csv');
  await expect(sheet.getByTestId('compose-upload')).toHaveCount(0);

  // A pasted image lands in the body, loaded from the draft.
  await pasteImage(body, 'view.png');
  const image = body.locator('img.compose-inline-image');
  await expect(image).toHaveAttribute(
    'src',
    /^\/api\/v1\/mail\/drafts\/drf_[^/]+\/attachments\/att_/u,
  );
  await expect
    .poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth))
    .toBe(1);
  // The image is in the body, not a chip.
  await expect(sheet.getByTestId('compose-attachment')).toHaveCount(1);

  // Both belong to the saved draft.
  await expect
    .poll(async () => {
      const response = await page.request.get('/api/v1/mail/drafts');
      const items = (
        (await response.json()) as {
          items: { subject: string; attachments?: { filename: string; inline: boolean }[] }[];
        }
      ).items;
      return items
        .find((item) => item.subject === 'Trip photos')
        ?.attachments?.map(({ filename, inline }) => `${filename}${inline ? ' (inline)' : ''}`)
        .sort();
    })
    .toEqual(['route.csv', 'view.png (inline)']);

  await sheet.getByRole('button', { name: /^Send/ }).click();
  const raw = await sentMessage(fakeMail);
  expect(raw).toMatch(/Content-Type: multipart\/mixed/u);
  expect(raw).toMatch(/Content-Type: multipart\/related/u);
  expect(raw).toMatch(/Content-Disposition: attachment; filename=route\.csv/u);
  expect(raw).toMatch(/Content-Disposition: inline; filename=view\.png/u);
  expect(raw).toMatch(/src=3D"cid:/u);
  // The draft's own address never leaves the Instance.
  expect(raw).not.toContain('/api/v1/');
});

test('discarding a message cancels a file still uploading', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await connectSendingAccount(context, origin, fakeMail);
  const sheet = await startMessage(page, 'Never mind');

  // The server never answers, so the upload is still on its way.
  const uploads = /\/api\/v1\/mail\/drafts\/[^/]+\/attachments\?/u;
  await page.route(uploads, () => {});
  const started = page.waitForRequest(uploads);
  await sheet.getByTestId('compose-attach-input').setInputFiles({
    name: 'draft-notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Not needed after all.\n'),
  });
  const upload = await started;
  await expect(sheet.getByTestId('compose-upload')).toHaveCount(1);

  const aborted = page.waitForEvent('requestfailed', (request) => request === upload);
  await sheet.getByRole('button', { name: 'Discard draft' }).click();
  await expect(sheet).toHaveCount(0);
  expect((await aborted).failure()?.errorText).toBe('net::ERR_ABORTED');
});

test.describe('with small limits', () => {
  test.use({ driveMaxSimpleUploadBytes: 10_000, fakeMailSMTPMaxMessageBytes: 10_000 });

  test('warns as the message nears the limit and refuses a file that would pass it', async ({
    page,
    context,
    origin,
    fakeMail,
  }) => {
    const account = await connectSendingAccount(context, origin, fakeMail);
    // Testing the connection records what the SMTP server accepts.
    await post(context, origin, `/mail/accounts/${account.id}/test`, {});
    const sheet = await startMessage(page, 'Big files');
    await expect(sheet.getByTestId('compose-size-warning')).toHaveCount(0);

    // 6,000 bytes take 8,268 in the message: past 80% of 10,000.
    await sheet.getByTestId('compose-attach-input').setInputFiles({
      name: 'first.bin',
      mimeType: 'application/octet-stream',
      buffer: Buffer.alloc(6000, 'a'),
    });
    await expect(sheet.getByTestId('compose-attachment')).toHaveCount(1);
    const warning = sheet.getByTestId('compose-size-warning');
    await expect(warning).toContainText('of the 10 KB this account');
    await expect(warning).not.toHaveAttribute('data-over');

    // A second file would take the message past the limit.
    await sheet.getByTestId('compose-attach-input').setInputFiles({
      name: 'second.bin',
      mimeType: 'application/octet-stream',
      buffer: Buffer.alloc(3000, 'b'),
    });
    await expect(sheet.getByTestId('compose-upload')).toContainText('larger than this account');
    await expect(sheet.getByTestId('compose-attachment')).toHaveCount(1);

    // A file over the limit on its own is turned away before it uploads.
    await sheet.getByTestId('compose-attach-input').setInputFiles({
      name: 'huge.bin',
      mimeType: 'application/octet-stream',
      buffer: Buffer.alloc(12_000, 'c'),
    });
    await expect(sheet.getByTestId('compose-upload').filter({ hasText: 'huge' })).toContainText(
      'Larger than the 10 KB a file can be',
    );

    // What fits still sends.
    await sheet.getByRole('button', { name: 'Dismiss second.bin' }).click();
    await sheet.getByRole('button', { name: 'Dismiss huge.bin' }).click();
    await sheet.getByRole('button', { name: /^Send/ }).click();
    const raw = await sentMessage(fakeMail);
    expect(raw).toContain('filename=first.bin');
    expect(raw).not.toContain('second.bin');
  });
});

test('switches a message to plain text after a warning and sends text only', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await connectSendingAccount(context, origin, fakeMail);
  const sheet = await startMessage(page, 'Plain note');
  const body = sheet.getByTestId('compose-body');
  await body.click();
  await page.keyboard.type('**Bring** the map');
  await expect(body.locator('strong')).toHaveText('Bring');

  // Formatting would be lost, so the composer asks first.
  const plainSwitch = sheet.getByRole('switch', { name: 'Plain text' });
  // The switch stays off while the warning asks.
  await plainSwitch.click();
  const warning = sheet.getByTestId('compose-plain-warning');
  await expect(warning).toContainText('removes the formatting');
  await warning.getByRole('button', { name: 'Keep formatting' }).click();
  await expect(warning).toHaveCount(0);
  await expect(plainSwitch).not.toBeChecked();
  await expect(body.locator('strong')).toHaveText('Bring');

  await plainSwitch.click();
  await warning.getByRole('button', { name: 'Switch to plain text' }).click();
  const text = sheet.getByTestId('compose-plain-body');
  await expect(text).toHaveValue('Bring the map');
  await expect(plainSwitch).toBeChecked();
  await text.fill('Bring the map\nand the stove');

  await sheet.getByRole('button', { name: /^Send/ }).click();
  const raw = await sentMessage(fakeMail);
  expect(raw).toMatch(/Content-Type: text\/plain; charset=utf-8/u);
  expect(raw).not.toContain('text/html');
  expect(raw).not.toContain('multipart/');
  expect(raw).toContain('and the stove');
});

test('starts new messages in plain text when the account is set to', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  const account = await connectSendingAccount(context, origin, fakeMail);
  await page.goto(`/settings/mail/${account.id}`);
  const setting = page
    .getByTestId(`mail-account-${account.id}`)
    .getByRole('switch', { name: 'Write new messages in plain text' });
  await expect(setting).not.toBeChecked();
  const saved = page.waitForResponse(
    (r) => r.url().endsWith(`/mail/accounts/${account.id}`) && r.request().method() === 'PATCH',
  );
  await setting.check();
  expect((await saved).ok()).toBe(true);
  await page.reload();
  await expect(setting).toBeChecked();

  const sheet = await startMessage(page, 'Default plain');
  await expect(sheet.getByRole('switch', { name: 'Plain text' })).toBeChecked();
  const text = sheet.getByTestId('compose-plain-body');
  await text.fill('Just text.');
  // A file still attaches in plain text.
  await sheet.getByTestId('compose-attach-input').setInputFiles({
    name: 'list.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('tent\nstove\n'),
  });
  await expect(sheet.getByTestId('compose-attachment')).toContainText('list');

  await sheet.getByRole('button', { name: /^Send/ }).click();
  const raw = await sentMessage(fakeMail);
  expect(raw).toMatch(/Content-Type: multipart\/mixed/u);
  expect(raw).not.toContain('text/html');
  expect(raw).not.toContain('multipart/alternative');
  expect(raw).toContain('filename=list.txt');
});

test('forwards the original files as chips the User can remove', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await fakeMail.deliverMessage({ subject: 'Figures', body: '', raw: figuresRaw });
  await connectSendingAccount(context, origin, fakeMail);
  await page.goto('/mail');
  await page
    .getByTestId('mail-list-pane')
    .getByRole('button', { name: /Figures/ })
    .click();
  const reading = page.getByTestId('mail-reading-pane');
  await expect(reading.getByRole('heading', { name: 'Figures', exact: true })).toBeVisible();

  await page.keyboard.press('f');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Fwd: Figures');
  const chips = sheet.getByTestId('compose-attachment');
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(0)).toContainText('figures');
  await expect(chips.nth(1)).toContainText('raw');

  await sheet.getByRole('button', { name: 'Remove raw.csv' }).click();
  await expect(chips).toHaveCount(1);
  await addRecipient(sheet, 'carol@example.test');

  await sheet.getByRole('button', { name: /^Send/ }).click();
  const raw = await sentMessage(fakeMail);
  expect(raw).toMatch(/Content-Disposition: attachment; filename=figures\.pdf/u);
  // The PDF's bytes, as Bob sent them.
  expect(raw).toContain('JVBERi0xLjQKZmlndXJlcwo=');
  expect(raw).not.toContain('raw.csv');
});

test('quotes the original inline as text in a plain-text message', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await fakeMail.deliverMessage({ subject: 'Figures', body: '', raw: figuresRaw });
  await connectSendingAccount(context, origin, fakeMail);
  await page.goto('/mail');
  await page
    .getByTestId('mail-list-pane')
    .getByRole('button', { name: /Figures/ })
    .click();
  await expect(
    page.getByTestId('mail-reading-pane').getByRole('heading', { name: 'Figures', exact: true }),
  ).toBeVisible();

  await page.keyboard.press('f');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet.getByTestId('compose-attachment')).toHaveCount(2);
  await sheet.getByRole('switch', { name: 'Plain text' }).click();
  const text = sheet.getByTestId('compose-plain-body');
  await expect(text).toBeVisible();

  await sheet.getByRole('button', { name: 'Quote inline', exact: true }).click();
  await expect(sheet.locator('details.compose-quote')).toHaveCount(0);
  await expect(text).toHaveValue(/The figures are attached\./u);
  await addRecipient(sheet, 'carol@example.test');

  await sheet.getByRole('button', { name: /^Send/ }).click();
  const raw = await sentMessage(fakeMail);
  expect(raw).toContain('The figures are attached.');
  expect(raw).not.toContain('text/html');
});

test('puts a pasted image where it was pasted, even when typing goes on while it uploads', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await connectSendingAccount(context, origin, fakeMail);
  const sheet = await startMessage(page, 'Typing on');
  const body = sheet.getByTestId('compose-body');
  await body.click();
  await page.keyboard.type('Before');

  // The upload waits until the User has typed on.
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/attachments\?.*inline=true/u, async (route) => {
    await held;
    await route.continue();
  });
  const uploadStarted = page.waitForRequest(/\/attachments\?.*inline=true/u);
  await pasteImage(body, 'first.png');
  await uploadStarted;
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('After');
  release();

  const image = body.locator('img.compose-inline-image');
  await expect(image).toHaveCount(1);
  const [before, at, after] = await body.evaluate((element) => {
    const html = element.innerHTML;
    return [
      html.indexOf('Before'),
      html.indexOf('compose-inline-image'),
      html.indexOf('After'),
    ] as const;
  });
  expect(before).toBeLessThan(at);
  expect(at).toBeLessThan(after);
});
