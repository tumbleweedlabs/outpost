import { expect, post, test } from './instance';

// The smoke Instance and the browser must never reach Google. The real
// backend starts each sign-in; a page route reads the Google address it chose
// and sends the browser where Google would. The cancelled sign-in returns
// through the real callback. Calls that need a real Google token are routed.
test('sets up Google sign-in, handles a cancelled sign-in, and connects Google Calendars', async ({ page, context, origin }) => {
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

  // Admin: Google's endpoints and read-only scope are filled in.
  const oauth = page.getByRole('region', { name: 'Provider sign-in (OAuth)' });
  await oauth.getByRole('button', { name: 'Add OAuth application' }).click();
  await oauth.getByRole('radio', { name: 'Google' }).check();
  await expect(oauth.getByLabel('Name shown to Users')).toHaveValue('Google');
  await expect(oauth.getByLabel('Authorization URL')).toHaveValue('https://accounts.google.com/o/oauth2/v2/auth');
  await expect(oauth.getByLabel('Token URL')).toHaveValue('https://oauth2.googleapis.com/token');
  await expect(oauth.getByLabel('Scopes')).toHaveValue('https://www.googleapis.com/auth/calendar.readonly');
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
    client_id: 'outpost-google.apps.googleusercontent.com', scope: 'https://www.googleapis.com/auth/calendar.readonly',
    access_type: 'offline', prompt: 'consent', code_challenge_method: 'S256', response_type: 'code',
  });
  expect(asked.searchParams.has('client_secret')).toBe(false);

  // A completed sign-in lists the account's calendars.
  const api = 'https://www.googleapis.com/calendar/v3/calendars/';
  await page.route('**/api/v1/sync/connections/google/discover', async (route) => {
    expect(route.request().postDataJSON()).toEqual({ oauth_grant_id: 'grant-from-google' });
    await route.fulfill({ json: { calendars: [
      { href: api + 'jane%40example.test', name: 'Jane', color: '#9fe1e7', writable: true },
      { href: api + 'en.usa%23holiday%40group.v.calendar.google.com', name: 'Holidays in United States', color: '#16a765' },
    ] } });
  });
  let connected: unknown;
  await page.route('**/api/v1/sync/connections/google', async (route) => {
    connected = route.request().postDataJSON();
    await route.fulfill({ status: 201, json: { id: 'conn_google', kind: 'google', name: 'Google' } });
  });
  signIn = 'grant';
  await page.reload();
  await accounts.getByRole('radio', { name: 'Google', exact: true }).check();
  await accounts.getByRole('button', { name: 'Continue to sign-in' }).click();
  const picker = page.getByRole('form', { name: 'Found 2 calendars' });
  await expect(picker.getByRole('heading', { name: 'Found 2 calendars' })).toBeFocused();
  await expect(picker.getByText('read only on the provider')).toBeVisible();
  await picker.getByRole('checkbox', { name: /Holidays/ }).uncheck();
  await picker.getByRole('button', { name: 'Connect account' }).click();
  await expect(page.getByText('Account connected. First sync queued.')).toBeVisible();
  expect(connected).toEqual({
    oauth_grant_id: 'grant-from-google',
    calendars: [{ href: api + 'jane%40example.test', name: 'Jane', color: '#9fe1e7', writable: true }],
  });
  expect(authorizations).toHaveLength(2);
});

// The smoke Instance's public URL is plain HTTP, so the real backend says
// why webhooks are unavailable. A routed reply stands in for an Instance
// Google can reach, and for an account whose webhooks Google refused.
test('explains when Google webhooks are unavailable and shows their status on the account', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', {
    email: 'google-webhooks@example.test',
    password: 'outpost Google webhooks password',
  });
  await page.goto('/settings/sync-dav');
  const settings = page.getByRole('form', { name: 'Instance sync settings' });
  const toggle = settings.getByRole('checkbox', { name: 'Instant updates from Google Calendar' });
  await expect(toggle).toBeDisabled();
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toHaveAccessibleDescription(/Can't be turned on: OUTPOST_PUBLIC_URL must use HTTPS\./);

  const address = 'https://outpost.example.com/api/v1/sync/google/notifications';
  await page.route('**/api/v1/admin/settings/sync', async (route) => {
    if (route.request().method() === 'PUT') {
      // The real Instance refuses webhooks over HTTP, so it saves everything
      // else and the routed reply reports the switch as on.
      const { google_webhooks: requested, ...rest } = route.request().postDataJSON();
      expect(requested).toBe(true);
      const response = await route.fetch({ postData: rest });
      expect(response.status()).toBe(200);
      await route.fulfill({ response, json: { ...await response.json(), google_webhooks: true,
        google_webhooks_available: true, google_webhook_url: address, google_webhooks_unavailable_reason: undefined } });
      return;
    }
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, google_webhooks_available: true, google_webhook_url: address,
      google_webhooks_unavailable_reason: undefined } });
  });
  await page.route((url) => url.pathname === '/api/v1/sync/connections', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, items: [...(body.items ?? []), {
      id: 'syn_google', kind: 'google', name: 'Google · jane@example.test', provider: 'google', auth_kind: 'oauth',
      account_label: 'jane@example.test', origin: 'https://www.googleapis.com', state: 'ready', refreshable: true, read_only: true,
      collections: [], pending_changes: 0, failed_changes: 0, conflicts: 0, webhooks: 'failed',
      webhooks_detail: 'Google Calendar did not accept the webhook address: Unauthorized WebHook callback channel.',
    }] } });
  });
  await page.reload();
  await expect(toggle).toBeEnabled();
  await expect(toggle).toHaveAccessibleDescription(`Google tells Outpost when a Calendar changes, at ${address}. Outpost still checks on the polling schedule above.`);
  await toggle.check();
  await settings.getByRole('button', { name: 'Save sync settings' }).click();
  await expect(settings.getByText('Sync settings saved.')).toBeVisible();
  await expect(toggle).toBeChecked();

  const card = page.getByRole('article', { name: 'Google · jane@example.test' });
  await expect(card.getByText('Instant updates are not working, so Outpost checks on its regular schedule. ' +
    'Google Calendar did not accept the webhook address: Unauthorized WebHook callback channel.')).toBeVisible();
});
