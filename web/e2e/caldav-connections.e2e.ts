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

  // Writability waits for a server-side discovery, which cannot reach the
  // fixture host, so a route reports what the provider would grant. The
  // read-only switches still change the real backend.
  const listed: Record<string, number> = {};
  await page.route((url) => url.pathname === '/api/v1/sync/connections', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    for (const item of body.items) {
      Object.assign(item, listed);
      for (const collection of item.collections ?? []) collection.remote_writable = true;
    }
    await route.fulfill({ response, json: body });
  });
  await page.reload();

  // A writable provider Calendar syncs both ways until the User makes it read only.
  const calendarsList = card.getByRole('list', { name: /Calendars in/ });
  await expect(card).toContainText('caldav.example.invalid · Two-way sync');
  await expect(calendarsList).toContainText('Home · Following · Two-way sync');
  const homeSwitch = card.getByRole('switch', { name: 'Read only: Home' });
  await homeSwitch.check();
  await expect(calendarsList).toContainText('Home · Following · Read only');
  await homeSwitch.uncheck();
  await expect(calendarsList).toContainText('Home · Following · Two-way sync');
  const accountSwitch = card.getByRole('switch', { name: /Make every Calendar in .* read only/ });
  await accountSwitch.check();
  await expect(card).toContainText('caldav.example.invalid · Read only');
  await expect(calendarsList).toContainText('Home · Following · Read only for this account');
  await expect(homeSwitch).toBeDisabled();
  await accountSwitch.uncheck();
  await expect(calendarsList).toContainText('Home · Following · Two-way sync');
  await expect(homeSwitch).toBeEnabled();

  // The change counts and a conflict also come from routes. The backend's
  // versions are covered by TestCalDAVTwoWayConflictsHTTP.
  const remote = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:garden\r\nSUMMARY:Garden club (provider)\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
  const local = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:garden\r\nSUMMARY:Garden club (mine)\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
  const conflict = {
    id: 'sco_conflict', connection_id: 'syc_x', collection_id: 'syl_x', event_id: 'evt_x', summary: 'Garden club',
    reason: 'changed_remotely', local_op: 'put', created_at: '2027-03-01T10:00:00Z',
  };
  Object.assign(listed, { pending_changes: 2, failed_changes: 1, conflicts: 1 });
  await page.route('**/api/v1/sync/connections/*/conflicts*', (route) => route.fulfill({ json: { items: [conflict] } }));
  await page.route('**/api/v1/sync/conflicts/sco_conflict', (route) =>
    route.fulfill({ json: { ...conflict, local_icalendar: local, remote_icalendar: remote } }));
  let keptRemote = false;
  await page.route('**/api/v1/sync/conflicts/sco_conflict/keep-remote', async (route) => {
    expect(route.request().method()).toBe('POST');
    keptRemote = true;
    await route.fulfill({ status: 204 });
  });
  await page.reload();
  await expect(card).toContainText('2 changes waiting to send (1 retrying) · 1 conflict to review');
  const conflicts = card.getByRole('list', { name: /Conflicts in/ });
  await expect(conflicts).toContainText('Garden club · Changed on the provider first');
  await conflicts.getByRole('button', { name: 'Compare versions of Garden club' }).click();
  const compare = page.getByRole('dialog', { name: 'Garden club' });
  await expect(compare.getByLabel('Provider version')).toContainText('Garden club (provider)');
  await expect(compare.getByLabel('Your version')).toContainText('Garden club (mine)');
  await compare.getByRole('button', { name: 'Keep remote' }).click();
  await expect(compare).toHaveCount(0);
  expect(keptRemote).toBe(true);
  await page.unrouteAll({ behavior: 'wait' });

  await page.goto('/calendar');
  const sidebar = page.getByRole('heading', { name: 'caldav.example.invalid · jane@example.test' });
  await expect(sidebar).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Show Home' })).toBeChecked();
  // The real backend has not seen the provider grant write access yet.
  await expect(page.getByText('Read only · Following')).toBeVisible();

  await page.goto('/settings/sync-dav');
  await card.getByRole('button', { name: 'Disconnect' }).click();
  const dialog = page.getByRole('dialog', { name: /Disconnect/ });
  await expect(dialog).toContainText('0 events affected');
  await dialog.getByRole('radio', { name: 'Keep as local Calendars' }).check();
  await dialog.getByRole('button', { name: 'Disconnect' }).click();
  await expect(page.getByText('Kept 0 events as local Calendars.')).toBeVisible();
  await expect(card).toHaveCount(0);
});
