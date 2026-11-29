import { expect, post, test } from './instance';

// The smoke Instance cannot reach a real CalDAV provider, so discovery is
// answered by a page route. Connecting, listing, the sidebar and Safe
// Disconnect run against the real backend.
test('connects a CalDAV account from Settings, shows its calendars, and disconnects safely', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', {
    email: 'caldav-connect@example.test',
    password: 'outpost CalDAV connect password',
  });
  await page.goto('/settings/sync-dav');

  // Admin: a provider OAuth application keeps its client secret server-side.
  const oauth = page.getByRole('region', { name: 'Provider sign-in (OAuth)' });
  await oauth.getByRole('button', { name: 'Add OAuth application' }).click();
  await oauth.getByLabel('Authorization URL').fill('https://login.fastmail.example/authorize');
  await oauth.getByLabel('Token URL').fill('https://login.fastmail.example/token');
  await oauth.getByLabel('Client ID').fill('outpost-smoke');
  await oauth.getByLabel('Client secret').fill('smoke client secret');
  await oauth.getByLabel('Scopes').fill('caldav');
  await oauth.getByRole('button', { name: 'Save OAuth application' }).click();
  await expect(oauth.getByRole('list', { name: 'OAuth applications' })).toContainText('Fastmail · Fastmail · Client secret saved');
  await expect(page.getByText('smoke client secret')).toHaveCount(0);

  const accounts = page.getByRole('form', { name: 'Connect an account' });
  await expect(accounts.getByText(/app-specific password/)).toBeVisible();
  await accounts.getByRole('radio', { name: 'Fastmail', exact: true }).check();
  await expect(accounts.getByRole('radio', { name: 'Sign in with Fastmail' })).toBeVisible();
  await accounts.getByRole('radio', { name: 'Other CalDAV server', exact: true }).check();

  // The real outbound policy refuses loopback addresses.
  await accounts.getByLabel('Server URL').fill('http://127.0.0.1:9/dav/');
  await accounts.getByLabel('Username').fill('jane@example.test');
  await accounts.getByLabel('App password').fill('provider app password');
  await accounts.getByRole('button', { name: 'Find calendars' }).click();
  await expect(accounts.getByRole('alert')).toContainText('outbound policy');

  const server = 'https://caldav.example.invalid/';
  await page.route('**/api/v1/sync/connections/caldav/discover', async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({ provider: 'generic', server_url: server, username: 'jane@example.test' });
    await route.fulfill({ json: { calendars: [
      { href: server + 'calendars/jane/home/', name: 'Home', color: '#aa3300', writable: true },
      { href: server + 'calendars/jane/holidays/', name: 'Holidays', color: '#118833' },
    ] } });
  });
  await accounts.getByLabel('Server URL').fill(server);
  await accounts.getByRole('button', { name: 'Find calendars' }).click();
  const picker = page.getByRole('form', { name: 'Found 2 calendars' });
  await expect(picker.getByRole('heading', { name: 'Found 2 calendars' })).toBeFocused();
  await expect(picker.getByText('read only on the provider')).toBeVisible();
  await picker.getByRole('checkbox', { name: /Holidays/ }).uncheck();
  await picker.getByRole('button', { name: 'Connect account' }).click();
  await expect(page.getByText('Account connected. First sync queued.')).toBeVisible();

  const card = page.getByRole('article', { name: 'caldav.example.invalid · jane@example.test' });
  await expect(card.getByRole('list', { name: /Calendars in/ })).toContainText('Home · Following');
  // The fixture host does not exist, so the first sync reports an error.
  await expect(card.getByRole('status').first()).toContainText('Sync failed');

  await page.goto('/calendar');
  const sidebar = page.getByRole('heading', { name: 'caldav.example.invalid · jane@example.test' });
  await expect(sidebar).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Show Home' })).toBeChecked();

  await page.goto('/settings/sync-dav');
  await card.getByRole('button', { name: 'Disconnect' }).click();
  const dialog = page.getByRole('dialog', { name: /Disconnect/ });
  await expect(dialog).toContainText('0 events affected');
  await dialog.getByRole('radio', { name: 'Keep as local Calendars' }).check();
  await dialog.getByRole('button', { name: 'Disconnect' }).click();
  await expect(page.getByText('Kept 0 events as local Calendars.')).toBeVisible();
  await expect(card).toHaveCount(0);
});
