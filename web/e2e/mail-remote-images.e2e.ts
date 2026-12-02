import type { BrowserContext, Page } from '@playwright/test';
import { admin, blockExternalRequests, connectLocalBridgeMailAccount, expect, type FakeMailServer, post, test } from './instance';

// A 3x2 PNG, so the test can tell the remote image really loaded.
const photoPNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAAEUlEQVR4nGPgqrD5D8MMyBwAf8cKbzF43gsAAAAASUVORK5CYII=',
  'base64',
);
const photoURL = 'https://photos.example/ridge.png';

function photoMessage(): string {
  return [
    'From: Samira Chen <samira@studio.example>',
    'To: alice@example.test',
    'Subject: Ridge photos',
    'Date: Mon, 30 Nov 2026 12:00:00 +0000',
    'Message-ID: <ridge-photos@studio.example>',
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=utf-8',
    '',
    `<html><body><h1>Ridge photos</h1><img src="${photoURL}" alt="Ridge photo"></body></html>`,
    '',
  ].join('\r\n');
}

async function deliverAndSync(context: BrowserContext, origin: string, fakeMail: FakeMailServer) {
  await fakeMail.deliverMessage({ subject: 'Ridge photos', body: '', raw: photoMessage() });
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await post(context, origin, `/mail/accounts/${account.id}/sync`);
  await expect
    .poll(async () => {
      const response = await context.request.get(origin + '/api/v1/mail/messages');
      const page = (await response.json()) as { items?: { subject: string }[] };
      return (page.items ?? []).map((message) => message.subject);
    })
    .toContain('Ridge photos');
}

async function openMessage(page: Page) {
  await page.goto('/mail');
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Ridge photos/ }).click();
  const frame = page.frameLocator('[data-testid=mail-html-frame]');
  await expect(frame.getByRole('heading', { name: 'Ridge photos' })).toBeVisible();
  return { readingPane: page.getByTestId('mail-reading-pane'), photo: frame.getByRole('img', { name: 'Ridge photo' }) };
}

function naturalWidth(photo: ReturnType<Page['locator']>) {
  return photo.evaluate((img: HTMLImageElement) => img.complete ? img.naturalWidth : 0);
}

test('loads remote images through the image proxy on request and for allowed senders', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await deliverAndSync(context, origin, fakeMail);
  const externalRequests = await blockExternalRequests(context, origin);

  // The proxy's own fetch is covered by the Go tests against a fake
  // internet. Here the browser half is checked: the sandboxed frame's policy
  // lets it load the proxy URL, with no referrer.
  const proxyRequests: { url: URL; referer?: string }[] = [];
  await page.route('**/api/v1/mail/remote-image?*', async (route) => {
    const headers = await route.request().allHeaders();
    proxyRequests.push({ url: new URL(route.request().url()), referer: headers['referer'] });
    await route.fulfill({
      status: 200,
      body: photoPNG,
      headers: { 'Content-Type': 'image/png', 'Cross-Origin-Resource-Policy': 'cross-origin', 'X-Content-Type-Options': 'nosniff' },
    });
  });

  let { readingPane, photo } = await openMessage(page);
  await expect(readingPane.getByTestId('mail-remote-blocked')).toContainText('Remote images in this message are blocked');
  await expect(photo).not.toHaveAttribute('src', /.+/);

  // Load images for this message only.
  await readingPane.getByRole('button', { name: 'Load images', exact: true }).click();
  await expect(readingPane.getByTestId('mail-remote-notice')).toHaveCount(0);
  await expect(photo).toHaveAttribute('src', /^\/api\/v1\/mail\/remote-image\?/);
  await expect.poll(() => naturalWidth(photo)).toBe(3);
  const [proxied] = proxyRequests;
  expect(proxied?.url.origin).toBe(origin);
  expect(proxied?.url.searchParams.get('url')).toBe(photoURL);
  expect(proxied?.referer).toBeUndefined();

  // Opening the message again blocks the images again.
  ({ readingPane, photo } = await openMessage(page));
  await expect(readingPane.getByTestId('mail-remote-blocked')).toBeVisible();

  // Always load images from this sender.
  await readingPane.getByRole('button', { name: 'Always load images from samira@studio.example' }).click();
  await expect(readingPane.getByTestId('mail-remote-notice')).toHaveCount(0);
  await expect.poll(() => naturalWidth(photo)).toBe(3);

  ({ readingPane, photo } = await openMessage(page));
  await expect.poll(() => naturalWidth(photo)).toBe(3);
  await expect(readingPane.getByTestId('mail-remote-notice')).toHaveCount(0);

  // The sender is listed in Mail settings and can be removed there.
  await page.goto('/settings/mail');
  const senders = page.getByTestId('mail-remote-senders');
  await expect(senders.getByTestId('mail-remote-sender')).toHaveText(/samira@studio\.example/);
  await senders.getByRole('button', { name: 'Stop always loading images from samira@studio.example' }).click();
  await expect(senders.getByText('No senders yet.')).toBeVisible();

  ({ readingPane, photo } = await openMessage(page));
  await expect(readingPane.getByTestId('mail-remote-blocked')).toBeVisible();

  // Nothing left the Instance: every image came through the proxy.
  expect(externalRequests).toEqual([]);
});

// Direct mode leaves the Instance by design, so this scenario runs in its own
// browser context instead of the shared one that fails any request off the
// Outpost origin. Every other external request is still aborted.
test('loads remote images straight from the sender with no referrer when the Admin switches the proxy off', async ({
  browser,
  origin,
  fakeMail,
}) => {
  const context = await browser.newContext({ baseURL: origin });
  try {
    const externalRequests = await blockExternalRequests(context, origin);
    const senderRequests: { referer?: string }[] = [];
    await context.route(photoURL, async (route) => {
      const headers = await route.request().allHeaders();
      senderRequests.push({ referer: headers['referer'] });
      await route.fulfill({ status: 200, body: photoPNG, headers: { 'Content-Type': 'image/png' } });
    });
    const page = await context.newPage();
    await post(context, origin, '/auth/setup', admin);

    await page.goto('/admin/general');
    await page.getByTestId('mail_remote_image_proxy').selectOption('direct');
    await page.getByRole('button', { name: 'Save general settings' }).click();
    await expect.poll(async () => {
      const response = await context.request.get(origin + '/api/v1/admin/settings');
      const body = (await response.json()) as { settings?: { key: string; value: unknown }[] };
      return body.settings?.find((setting) => setting.key === 'mail.remote_image_proxy')?.value;
    }).toBe(false);

    await deliverAndSync(context, origin, fakeMail);
    const { readingPane, photo } = await openMessage(page);
    await expect(readingPane.getByTestId('mail-remote-blocked')).toBeVisible();
    expect(externalRequests).toEqual([]);

    await readingPane.getByRole('button', { name: 'Load images', exact: true }).click();
    await expect(photo).toHaveAttribute('src', photoURL);
    await expect.poll(() => naturalWidth(photo)).toBe(3);

    expect(senderRequests.length).toBeGreaterThan(0);
    expect(senderRequests[0]?.referer).toBeUndefined();
    expect(new Set(externalRequests)).toEqual(new Set(['https://photos.example']));
  } finally {
    await context.close();
  }
});
