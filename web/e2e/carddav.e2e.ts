import { expect, post, test } from './instance';

// Apple Contacts writes vCard 3.0 with item-grouped custom labels.
const appleCard = (first: string) =>
  [
    'BEGIN:VCARD',
    'VERSION:3.0',
    'PRODID:-//Apple Inc.//iOS 18.1//EN',
    `N:Lovelace;${first};;;`,
    `FN:${first} Lovelace`,
    'item1.TEL;type=pref:+1 555 0100',
    'item1.X-ABLABEL:Lab line',
    'UID:6F1A0B2C-3D4E-4F50-8A6B-7C8D9E0F1A2B',
    'END:VCARD',
    '',
  ].join('\r\n');

test('shows CardDAV changes in the open Contacts page and lists Address Book URLs', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', {
    email: 'carddav-admin@example.test',
    password: 'outpost CardDAV smoke password',
  });
  // A CardDAV client writes to the Address Book the Workspace starts with.
  const books = (await (await context.request.get(origin + '/api/v1/address-books')).json()) as {
    items: { id: string; slug: string }[];
  };
  const book = books.items[0]!;
  const credential = await post<{ password: string }>(context, origin, '/me/app-passwords', {
    label: 'Native Contacts',
  });
  const setup = await context.request.get('/api/v1/me/dav');
  await expect(setup).toBeOK();
  const { username, contacts_home_url } = await setup.json();
  const card = new URL(contacts_home_url).pathname + book.slug + '/ada.vcf';
  const headers = {
    Authorization: 'Basic ' + Buffer.from(username + ':' + credential.password).toString('base64'),
    'Content-Type': 'text/vcard; charset=utf-8',
  };

  await page.goto('/contacts');
  await expect(page.getByText('No contacts in this Address Book')).toBeVisible();
  const created = await fetch(origin + card, {
    method: 'PUT',
    headers: { ...headers, 'If-None-Match': '*' },
    body: appleCard('Ada'),
  });
  expect(created.status).toBe(201);
  // The open page refreshes from the Workspace event stream.
  const ada = page.getByRole('button', { name: 'Ada Lovelace', exact: true });
  await expect(ada).toBeVisible();
  await ada.click();
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  await expect(page.getByText('Lab line')).toBeVisible();

  const updated = await fetch(origin + card, {
    method: 'PUT',
    headers: { ...headers, 'If-Match': created.headers.get('ETag') ?? '' },
    body: appleCard('Augusta'),
  });
  expect(updated.status).toBe(204);
  await expect(page.getByRole('heading', { name: 'Augusta Lovelace' })).toBeVisible();

  await page.goto('/settings/sync-dav');
  const section = page.getByRole('region', { name: 'Use on other devices' });
  await expect(section.getByRole('textbox', { name: 'Username', exact: true })).toHaveValue(
    username,
  );
  await section.getByText('Collection URLs for clients that ask for one').click();
  await expect(section.getByRole('textbox', { name: 'Address Book URL for Contacts' })).toHaveValue(
    contacts_home_url + book.slug + '/',
  );

  // An app password made right here signs a native client in.
  const create = section.getByRole('button', { name: 'Create app password' });
  await create.click();
  const dialog = page.getByRole('dialog', { name: 'Create app password' });
  await dialog.getByLabel('Device name').fill('Tablet');
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  const shown = page.getByRole('dialog', { name: 'App password created' });
  await expect(shown).toContainText('Enter this as the password for Tablet.');
  const password = await shown.getByRole('textbox', { name: 'New App Password' }).inputValue();
  const tablet = await fetch(origin + new URL(contacts_home_url).pathname, {
    method: 'PROPFIND',
    headers: {
      Depth: '0',
      Authorization: 'Basic ' + Buffer.from(username + ':' + password).toString('base64'),
    },
  });
  expect(tablet.status).toBe(207);
  await shown.getByRole('button', { name: 'Done' }).click();
  await expect(shown).toHaveCount(0);
  await expect(create).toBeFocused();
  await section.getByRole('link', { name: 'See your app passwords' }).click();
  await expect(page.getByText('Tablet', { exact: true })).toBeVisible();
});
