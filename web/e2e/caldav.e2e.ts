import { expect, post, test } from './instance';
import type { components } from '../src/api/schema';

test('shows persistent CalDAV calendar properties in the open Calendar', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', {
    email: 'caldav-admin@example.test',
    password: 'outpost CalDAV smoke password',
  });
  await post(context, origin, '/calendars', { name: 'Personal' });
  const work = await post<components['schemas']['CalendarResource']>(
    context,
    origin,
    '/calendars',
    { name: 'Work' },
  );
  const credential = await post<{ password: string }>(context, origin, '/me/app-passwords', {
    label: 'Native Calendar',
  });
  const setup = await context.request.get('/api/v1/me/dav');
  await expect(setup).toBeOK();
  const { server_url, username } = await setup.json();

  await page.goto('/calendar');
  const rows = page.locator('.calendar-collection-row');
  // The Workspace's starting Calendar comes first, then the two made here.
  await expect(rows.nth(0).getByRole('checkbox')).toHaveAccessibleName('Show Calendar');
  await expect(rows.nth(1).getByRole('checkbox')).toHaveAccessibleName('Show Personal');
  await expect(rows.nth(2).getByRole('checkbox')).toHaveAccessibleName('Show Work');

  const href = new URL(server_url).pathname + 'calendars/' + work.slug + '/';
  const response = await fetch(origin + href, {
    method: 'PROPPATCH',
    headers: {
      Authorization:
        'Basic ' + Buffer.from(username + ':' + credential.password).toString('base64'),
      'Content-Type': 'application/xml',
    },
    body: `<D:propertyupdate xmlns:D="DAV:" xmlns:A="http://apple.com/ns/ical/">
      <D:set><D:prop><D:displayname>Client Work</D:displayname>
      <A:calendar-color>#AB3400FF</A:calendar-color><A:calendar-order>-1</A:calendar-order>
      </D:prop></D:set></D:propertyupdate>`,
  });
  expect(response.status).toBe(207);
  expect(await response.text()).toContain('HTTP/1.1 200 OK');

  await expect(rows.nth(0).getByRole('checkbox')).toHaveAccessibleName('Show Client Work');
  await expect(rows.nth(1).getByRole('checkbox')).toHaveAccessibleName('Show Calendar');
  await expect(rows.nth(2).getByRole('checkbox')).toHaveAccessibleName('Show Personal');
  await expect(rows.nth(0).locator('.calendar-swatch')).toHaveCSS(
    'background-color',
    'rgb(171, 52, 0)',
  );

  await page.reload();
  await expect(rows.nth(0).getByRole('checkbox')).toHaveAccessibleName('Show Client Work');
  await expect(rows.nth(0).locator('.calendar-swatch')).toHaveCSS(
    'background-color',
    'rgb(171, 52, 0)',
  );
});

test('shows copyable Birthdays and Tasks CalDAV URLs and reflects Settings exposure toggles', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', {
    email: 'caldav-virtual@example.test',
    password: 'outpost CalDAV virtual password',
  });
  const credential = await post<{ password: string }>(context, origin, '/me/app-passwords', {
    label: 'Virtual CalDAV',
  });
  const setupResp = await context.request.get(origin + '/api/v1/me/dav');
  await expect(setupResp).toBeOK();
  const setupData = (await setupResp.json()) as components['schemas']['DavSetupOutputBody'];
  const birthdaysURL = setupData.virtual_calendars.find((c) => c.kind === 'birthdays')?.url;
  const tasksURL = setupData.virtual_calendars.find((c) => c.kind === 'tasks')?.url;
  expect(birthdaysURL).toBe(setupData.calendar_home_url + '_birthdays/');
  expect(tasksURL).toBe(setupData.calendar_home_url + '_tasks/');

  const davAuth =
    'Basic ' + Buffer.from(setupData.username + ':' + credential.password).toString('base64');
  const propfind = (url: string) =>
    fetch(origin + new URL(url).pathname, {
      method: 'PROPFIND',
      headers: { Authorization: davAuth, Depth: '0' },
    });

  // Both virtual calendars appear in Collection URLs and respond to CalDAV PROPFIND by default.
  await page.goto('/settings/calendar-contacts');
  const devices = page.getByRole('region', { name: 'Use on other devices' });
  await devices.getByText('Collection URLs for clients that ask for one').click();
  await expect(devices.getByRole('textbox', { name: 'Calendar URL for Birthdays' })).toHaveValue(
    birthdaysURL!,
  );
  await expect(devices.getByRole('textbox', { name: 'Calendar URL for Tasks' })).toHaveValue(
    tasksURL!,
  );
  expect((await propfind(birthdaysURL!)).status).toBe(207);
  expect((await propfind(tasksURL!)).status).toBe(207);

  // Follow the inline link to Settings -> Calendar and turn both CalDAV switches off.
  await devices.getByRole('link', { name: 'Calendar settings', exact: true }).click();
  await expect(page).toHaveURL(origin + '/settings/calendar');
  const birthdaysDav = page.getByRole('switch', {
    name: 'Show on other devices: Birthdays',
    exact: true,
  });
  const tasksDav = page.getByRole('switch', { name: 'Show on other devices: Tasks', exact: true });
  await expect(birthdaysDav).toBeEnabled();
  await expect(birthdaysDav).toBeChecked();
  await expect(tasksDav).toBeEnabled();
  await expect(tasksDav).toBeChecked();

  const waitPatch = () =>
    page.waitForResponse(
      (r) =>
        r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok(),
    );
  let patch = waitPatch();
  await birthdaysDav.uncheck();
  await patch;
  patch = waitPatch();
  await tasksDav.uncheck();
  await patch;

  await page.reload();
  await expect(birthdaysDav).toBeEnabled();
  await expect(birthdaysDav).not.toBeChecked();
  await expect(tasksDav).toBeEnabled();
  await expect(tasksDav).not.toBeChecked();

  // Both URLs disappear from Collection URLs and CalDAV returns 404.
  await page.goto('/settings/calendar-contacts');
  await devices.getByText('Collection URLs for clients that ask for one').click();
  await expect(devices.getByRole('textbox', { name: 'Calendars URL', exact: true })).toHaveValue(
    setupData.calendar_home_url,
  );
  await expect(devices.getByRole('textbox', { name: 'Calendar URL for Birthdays' })).toHaveCount(0);
  await expect(devices.getByRole('textbox', { name: 'Calendar URL for Tasks' })).toHaveCount(0);
  expect((await propfind(birthdaysURL!)).status).toBe(404);
  expect((await propfind(tasksURL!)).status).toBe(404);

  // Turning both back on restores the copyable URLs and CalDAV access.
  await page.goto('/settings/calendar');
  await expect(birthdaysDav).toBeEnabled();
  await expect(birthdaysDav).not.toBeChecked();
  await expect(tasksDav).toBeEnabled();
  await expect(tasksDav).not.toBeChecked();
  patch = waitPatch();
  await birthdaysDav.check();
  await patch;
  patch = waitPatch();
  await tasksDav.check();
  await patch;

  await page.goto('/settings/calendar-contacts');
  await devices.getByText('Collection URLs for clients that ask for one').click();
  await expect(devices.getByRole('textbox', { name: 'Calendar URL for Birthdays' })).toHaveValue(
    birthdaysURL!,
  );
  await expect(devices.getByRole('textbox', { name: 'Calendar URL for Tasks' })).toHaveValue(
    tasksURL!,
  );
  expect((await propfind(birthdaysURL!)).status).toBe(207);
  expect((await propfind(tasksURL!)).status).toBe(207);
});
