import { admin, connectLocalBridgeMailAccount, expect, post, previewPDF, test } from './instance';

const tinyPNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a50AAAAASUVORK5CYII=',
  'base64',
);

const attachments = [
  { name: 'trail.png', type: 'image/png', data: tinyPNG },
  { name: 'route.pdf', type: 'application/pdf', data: previewPDF() },
];

function raceKit() {
  const parts = attachments.map(({ name, type, data }) => [
    '--mix',
    `Content-Type: ${type}`,
    `Content-Disposition: attachment; filename="${name}"`,
    'Content-Transfer-Encoding: base64',
    '',
    data.toString('base64').replace(/.{76}/g, '$&\r\n'),
  ].join('\r\n'));
  return [
    'From: Samira <samira@studio.example>',
    'To: alice@example.test',
    'Subject: Race kit',
    'Message-ID: <race-kit-drive@studio.example>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="mix"',
    '',
    '--mix',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Everything for Saturday is attached.',
    ...parts,
    '--mix--',
    '',
  ].join('\r\n');
}

type DriveItem = { id: string; name: string; size_bytes: number };

test('saves one attachment or all of them to a Drive folder chosen in a picker', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  const receipts = await post<DriveItem>(context, origin, '/drive/items/folders', { name: 'Receipts' });
  await fakeMail.deliverMessage({ subject: 'Race kit', body: '', raw: raceKit() });
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await post(context, origin, `/mail/accounts/${account.id}/sync`);
  await expect
    .poll(async () => {
      const response = await context.request.get(origin + '/api/v1/mail/messages');
      const body = (await response.json()) as { items?: { subject: string }[] };
      return (body.items ?? []).map((message) => message.subject);
    })
    .toContain('Race kit');
  const namesIn = async (folder?: string) => {
    const response = await context.request.get(origin + '/api/v1/drive/items', { params: folder ? { parent_id: folder } : {} });
    const body = (await response.json()) as { items?: DriveItem[] };
    return (body.items ?? []).map((item) => item.name).sort();
  };

  await page.goto('/mail');
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Race kit/ }).click();
  const list = page.getByTestId('mail-reading-pane').getByTestId('mail-attachments');
  const saved = list.getByTestId('mail-attachments-saved');

  // Save to Drive asks for a folder, then copies the attachment there.
  await list.getByRole('button', { name: 'Save route.pdf to Drive', exact: true }).click();
  const dialog = page.getByTestId('mail-save-to-drive');
  await expect(dialog.getByRole('heading', { name: 'Save route.pdf to Drive', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Receipts', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Drive / Receipts', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Save here', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(saved).toContainText('Saved route.pdf to Drive.');
  expect(await namesIn(receipts.id)).toEqual(['route.pdf']);

  // Saving it again opens at the folder used last, and keeps both files.
  await list.getByRole('button', { name: 'Save route.pdf to Drive', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Drive / Receipts', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Save here', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await namesIn(receipts.id)).toEqual(['route (1).pdf', 'route.pdf']);

  // A failed save keeps the dialog open with the reason, and Cancel leaves.
  await list.getByRole('button', { name: 'Save trail.png to Drive', exact: true }).click();
  await page.route((url) => url.pathname.endsWith('/save-to-drive'), (route) => route.fulfill({
    status: 403, contentType: 'application/problem+json',
    body: JSON.stringify({ status: 403, code: 'storage_read_only', title: 'Forbidden', detail: 'Drive storage for this Workspace is read-only.' }),
  }), { times: 1 });
  await dialog.getByRole('button', { name: 'Save here', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('read-only');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  // New folder makes a folder where the picker is, to save every
  // attachment into.
  await list.getByRole('button', { name: 'Save all to Drive', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Save all attachments to Drive', exact: true })).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Drive / Receipts', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'New folder', exact: true }).click();
  await dialog.getByLabel('New folder name').fill('Race day');
  await dialog.getByRole('button', { name: 'Create folder', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Drive / Receipts / Race day', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Save here', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(saved).toContainText('Saved 2 attachments to Drive.');
  const receiptsList = await context.request.get(origin + '/api/v1/drive/items', { params: { parent_id: receipts.id } });
  const raceDay = ((await receiptsList.json()) as { items: DriveItem[] }).items.find((item) => item.name === 'Race day');
  expect(raceDay).toBeDefined();
  expect(await namesIn(raceDay!.id)).toEqual(['route.pdf', 'trail.png']);
  expect(await namesIn(receipts.id)).toEqual(['Race day', 'route (1).pdf', 'route.pdf']);

  // The notice links to where the files went.
  await saved.getByRole('link', { name: 'Open in Drive', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/drive.*${raceDay!.id}`));
  await expect(page.getByText('trail.png', { exact: true }).first()).toBeVisible();
});
