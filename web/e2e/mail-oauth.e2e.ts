import {
  admin,
  connectLocalBridgeMailAccount,
  expect,
  post,
  setUpProvider,
  test,
} from './instance';

test.use({ preSeedAdmin: true });

// The smoke Instance and the browser must never reach Microsoft. The real
// backend starts each sign-in; a page route reads the Microsoft address it
// chose and sends the browser where Microsoft would. The cancelled sign-in
// returns through the real callback. The token exchange, refresh and the
// mail server checks are covered by the TestMailOAuth*HTTP tests.
test('sets up Microsoft 365 sign-in, handles a cancelled sign-in, and adds a Mail Account without a password', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const authorizations: URL[] = [];
  let signIn: 'deny' | 'grant' = 'deny';
  await page.route('**/api/v1/mail/oauth/authorizations', async (route) => {
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    const asked = new URL((await response.json()).authorization_url);
    authorizations.push(asked);
    const back =
      signIn === 'deny'
        ? `${origin}/api/v1/sync/oauth/callback?state=${encodeURIComponent(asked.searchParams.get('state') ?? '')}&error=access_denied`
        : `${origin}/settings/mail?oauth_grant=grant-from-microsoft&provider=microsoft365`;
    await route.fulfill({ response, json: { authorization_url: back } });
  });

  // Without an OAuth application, Microsoft 365 says who can set it up.
  await page.goto('/settings/mail');
  const form = page.getByRole('dialog', { name: 'Add a mail account' });
  const pickMicrosoft = async () => {
    await page.getByRole('button', { name: 'Add account' }).click();
    await form
      .getByTestId('mail-provider-picker')
      .getByRole('button', { name: /^Microsoft 365/ })
      .click();
  };
  await pickMicrosoft();
  await expect(form.getByTestId('mail-oauth-unavailable')).toContainText(
    'Sign in with Microsoft is not set up on this Instance yet.',
  );

  // Admin: Microsoft's endpoints and the IMAP and SMTP scopes are filled in.
  const scopes =
    'https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send offline_access';
  const { card, dialog: setup } = await setUpProvider(page, 'Microsoft 365');
  await setup.getByText('More options').click();
  await expect(setup.getByLabel('Name people see')).toHaveValue('Microsoft 365');
  await expect(setup.getByLabel('Authorization URL')).toHaveValue(
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
  );
  await expect(setup.getByLabel('Token URL')).toHaveValue(
    'https://login.microsoftonline.com/common/oauth2/v2.0/token',
  );
  await expect(setup.getByLabel('Scopes')).toHaveValue(scopes);
  await setup.getByLabel('Client ID').fill('outpost-microsoft-client');
  await setup.getByLabel('Client secret').fill('microsoft smoke secret');
  await setup.getByRole('button', { name: 'Save and turn on' }).click();
  await expect(setup).toHaveCount(0);
  await expect(card.getByTestId('provider-status')).toContainText(
    'Sign in with Microsoft 365 is on',
  );
  await expect(page.getByText('microsoft smoke secret')).toHaveCount(0);

  // Microsoft 365 now signs in on Microsoft's page: no password fields.
  await page.goto('/settings/mail');
  await pickMicrosoft();
  await expect(
    form.getByRole('radio', { name: 'Sign in with Microsoft', exact: true }),
  ).toBeChecked();
  await expect(form.getByRole('radio', { name: 'App password', exact: true })).toHaveCount(0);
  await expect(form.getByLabel('Password', { exact: true })).toHaveCount(0);
  await expect(form.getByRole('button', { name: 'Test connection' })).toHaveCount(0);
  await form.getByLabel('Account name').fill('Work');
  await form.getByLabel('Email address').fill('jane@contoso.example');

  // A cancelled sign-in comes back through the real callback.
  await form.getByRole('button', { name: 'Continue to Microsoft sign-in' }).click();
  await expect(page.getByText('Sign-in was cancelled, so nothing changed.')).toBeVisible();
  await expect(page).toHaveURL(`${origin}/settings/mail`);
  const asked = authorizations[0]!;
  expect(asked.origin + asked.pathname).toBe(
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
  );
  expect(Object.fromEntries(asked.searchParams)).toMatchObject({
    client_id: 'outpost-microsoft-client',
    scope: scopes,
    login_hint: 'jane@contoso.example',
    code_challenge_method: 'S256',
    response_type: 'code',
  });
  expect(new URL(asked.searchParams.get('redirect_uri') ?? '').pathname).toBe(
    '/api/v1/sync/oauth/callback',
  );
  expect(asked.searchParams.has('client_secret')).toBe(false);

  // A finished sign-in creates the account with the grant, never a password.
  let created: { body: unknown; key: string | null } | undefined;
  await page.route('**/api/v1/mail/accounts', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    created = {
      body: route.request().postDataJSON(),
      key: route.request().headers()['idempotency-key'] ?? null,
    };
    await route.fulfill({
      status: 201,
      json: { id: 'mac_work', name: 'Work', email: 'jane@contoso.example' },
    });
  });
  signIn = 'grant';
  await pickMicrosoft();
  await form.getByLabel('Account name').fill('Work');
  await form.getByLabel('Email address').fill('jane@contoso.example');
  await form.getByRole('button', { name: 'Continue to Microsoft sign-in' }).click();
  await expect(page.getByText('Added Work (jane@contoso.example).')).toBeVisible();
  await expect(page).toHaveURL(`${origin}/settings/mail`);
  expect(created?.body).toMatchObject({
    oauth_grant_id: 'grant-from-microsoft',
    provider: 'microsoft365',
    name: 'Work',
    email: 'jane@contoso.example',
    imap_host: 'outlook.office365.com',
    imap_username: 'jane@contoso.example',
    smtp_host: 'smtp.office365.com',
  });
  expect(created?.body).not.toHaveProperty('imap_password');
  expect(created?.body).not.toHaveProperty('smtp_password');
  expect(created?.key).toMatch(/^[0-9a-f-]{36}$/);
  expect(authorizations).toHaveLength(2);
});

// TestMailOAuthRevokedPausesUntilReconnectHTTP covers the revoked grant and
// the real Reconnect. Here a route shows an OAuth account Microsoft stopped
// accepting, and the sign-in returns as the callback would.
test('asks a paused Microsoft 365 account to sign in again and confirms when it is back', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Work' });
  await page.route('**/api/v1/mail/accounts', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    const list = await response.json();
    for (const item of list.items) {
      if (item.id === account.id)
        Object.assign(item, {
          auth_kind: 'oauth',
          provider: 'microsoft365',
          state: 'reauthorization_required',
        });
    }
    await route.fulfill({ response, json: list });
  });
  let started: unknown;
  await page.route('**/api/v1/mail/oauth/authorizations', async (route) => {
    started = route.request().postDataJSON();
    await route.fulfill({
      status: 201,
      json: { authorization_url: `${origin}/settings/mail?reconnected=${account.id}` },
    });
  });

  await page.goto(`/settings/mail/${account.id}`);
  const warning = page.getByTestId(`mail-reconnect-${account.id}`);
  await expect(warning.getByRole('heading', { name: 'Reconnect required' })).toBeVisible();
  await expect(warning).toContainText('Microsoft no longer accepts Outpost');
  await expect(warning.getByLabel('IMAP password or app password')).toHaveCount(0);
  await warning.getByRole('button', { name: 'Sign in with Microsoft' }).click();
  await expect(page.getByText('Signed in again. Sync is starting.')).toBeVisible();
  expect(started).toEqual({ account_id: account.id, login_hint: account.email });
  // The page keeps refetching the account list; let a fetch still in flight
  // when the test ends finish quietly.
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});
