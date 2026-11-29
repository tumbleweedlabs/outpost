import { expect, post, test } from './instance';

// The smoke Instance and the browser must never reach Google. The real
// backend starts each sign-in; a page route reads the Google address it chose
// and sends the browser where Google would. The cancelled sign-in returns
// through the real callback. Calls that need a real Google token are routed.
test('sets up Google sign-in, handles a cancelled sign-in, and connects Google Calendars and Contacts', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', {
    email: 'google-connect@example.test',
    password: 'outpost Google connect password',
  });
  const authorizations: URL[] = [];
  let signIn: 'deny' | 'grant' = 'deny';
  await page.route('**/api/v1/sync/oauth/authorizations', async (route) => {
    const response = await route.fetch();
    const asked = new URL((await response.json()).authorization_url);
    authorizations.push(asked);
    const back = signIn === 'deny' ?
      `${origin}/api/v1/sync/oauth/callback?state=${encodeURIComponent(asked.searchParams.get('state') ?? '')}&error=access_denied` :
      `${origin}/settings/sync-dav?oauth_grant=grant-from-google&provider=google`;
    await route.fulfill({ response, json: { authorization_url: back } });
  });
  await page.goto('/settings/sync-dav');

  // Without an OAuth application, Google explains who can set it up.
  const accounts = page.getByRole('form', { name: 'Connect an account' });
  await accounts.getByRole('radio', { name: 'Google', exact: true }).check();
  await expect(accounts.getByText('Google sign-in is not set up yet.')).toBeVisible();
  await expect(accounts.getByRole('button', { name: 'Continue to sign-in' })).toBeDisabled();
  await expect(accounts.getByLabel('App password')).toHaveCount(0);

  // Admin: Google's endpoints and read-only scopes are filled in.
  const scopes = 'https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/contacts.readonly';
  const oauth = page.getByRole('region', { name: 'Provider sign-in (OAuth)' });
  await oauth.getByRole('button', { name: 'Add OAuth application' }).click();
  await oauth.getByRole('radio', { name: 'Google' }).check();
  await expect(oauth.getByLabel('Name shown to Users')).toHaveValue('Google');
  await expect(oauth.getByLabel('Authorization URL')).toHaveValue('https://accounts.google.com/o/oauth2/v2/auth');
  await expect(oauth.getByLabel('Token URL')).toHaveValue('https://oauth2.googleapis.com/token');
  await expect(oauth.getByLabel('Scopes')).toHaveValue(scopes);
  await expect(oauth.getByText('Keep contacts.readonly to offer Google Contacts.')).toBeVisible();
  await oauth.getByLabel('Client ID').fill('outpost-google.apps.googleusercontent.com');
  await oauth.getByLabel('Client secret').fill('google smoke secret');
  await oauth.getByRole('button', { name: 'Save OAuth application' }).click();
  await expect(oauth.getByRole('list', { name: 'OAuth applications' })).toContainText('Google · Google · Client secret saved');
  await expect(page.getByText('google smoke secret')).toHaveCount(0);

  // A cancelled sign-in comes back through the real callback.
  await accounts.getByRole('radio', { name: 'Google', exact: true }).check();
  await expect(accounts.getByRole('radio', { name: 'Sign in with Google' })).toBeChecked();
  await accounts.getByRole('button', { name: 'Continue to sign-in' }).click();
  await expect(page.getByText('The provider sign-in was cancelled.')).toBeVisible();
  const asked = authorizations[0]!;
  expect(asked.origin + asked.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
  expect(Object.fromEntries(asked.searchParams)).toMatchObject({
    client_id: 'outpost-google.apps.googleusercontent.com', scope: scopes,
    access_type: 'offline', prompt: 'consent', code_challenge_method: 'S256', response_type: 'code',
  });
  expect(asked.searchParams.has('client_secret')).toBe(false);

  // A completed sign-in lists the account's calendars, and its contacts once
  // the User allows Outpost to see them.
  const api = 'https://www.googleapis.com/calendar/v3/calendars/';
  const contacts = { href: 'https://people.googleapis.com/v1/people/me/connections', name: 'Google Contacts' };
  let discoveries = 0;
  await page.route('**/api/v1/sync/connections/google/discover', async (route) => {
    expect(route.request().postDataJSON()).toEqual({ oauth_grant_id: 'grant-from-google' });
    const allowed = ++discoveries > 1;
    await route.fulfill({ json: {
      calendars: [
        { href: api + 'jane%40example.test', name: 'Jane', color: '#9fe1e7', writable: true },
        { href: api + 'en.usa%23holiday%40group.v.calendar.google.com', name: 'Holidays in United States', color: '#16a765' },
      ],
      ...(allowed ? { address_books: [contacts], contacts_access: 'available' } : { contacts_access: 'sign_in_again' }),
    } });
  });
  // A connection made before contacts were allowed says how to add them.
  await page.route('**/api/v1/sync/connections', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({ json: { items: [{
      id: 'conn_old', kind: 'google', name: 'Old Google', origin: 'https://www.googleapis.com', state: 'ready',
      refreshable: true, provider: 'google', auth_kind: 'oauth', read_only: true, contacts_access: 'sign_in_again', collections: [],
    }] } });
  });
  let connected: unknown;
  await page.route('**/api/v1/sync/connections/google', async (route) => {
    connected = route.request().postDataJSON();
    await route.fulfill({ status: 201, json: { id: 'conn_google', kind: 'google', name: 'Google' } });
  });
  signIn = 'grant';
  await page.reload();
  await accounts.getByRole('radio', { name: 'Google', exact: true }).check();
  await expect(page.getByRole('article', { name: 'Old Google' }))
    .toContainText('Choose Reauthorize, sign in, and allow Outpost to see your contacts.');
  await accounts.getByRole('button', { name: 'Continue to sign-in' }).click();
  // The User unticked contacts on Google's screen: Calendars only, and how to
  // add contacts.
  const calendarsOnly = page.getByRole('form', { name: 'Found 2 calendars' });
  await expect(calendarsOnly.getByRole('heading', { name: 'Found 2 calendars' })).toBeFocused();
  await expect(calendarsOnly.getByText('Google did not let Outpost see your contacts.')).toBeVisible();
  await expect(calendarsOnly.getByRole('group', { name: 'Address Books to follow' })).toHaveCount(0);
  await calendarsOnly.getByRole('button', { name: 'Back' }).click();
  await page.goto('/settings/sync-dav');
  await accounts.getByRole('radio', { name: 'Google', exact: true }).check();
  await accounts.getByRole('button', { name: 'Continue to sign-in' }).click();
  const picker = page.getByRole('form', { name: 'Found 2 calendars and 1 address book' });
  await expect(picker.getByRole('heading', { name: 'Found 2 calendars and 1 address book' })).toBeFocused();
  await expect(picker.getByText('read only on the provider')).toBeVisible();
  await expect(picker.getByRole('checkbox', { name: 'Google Contacts' })).toBeChecked();
  await expect(picker.getByText('Google did not let Outpost see your contacts.')).toHaveCount(0);
  await picker.getByRole('checkbox', { name: /Holidays/ }).uncheck();
  await picker.getByRole('button', { name: 'Connect account' }).click();
  await expect(page.getByText('Account connected. First sync queued.')).toBeVisible();
  expect(connected).toEqual({
    oauth_grant_id: 'grant-from-google',
    calendars: [{ href: api + 'jane%40example.test', name: 'Jane', color: '#9fe1e7', writable: true }],
    address_books: [contacts],
  });
  expect(authorizations).toHaveLength(3);
});
