import { expect, post, test } from './instance';
import type { components } from '../src/api/schema';

test('shows persistent CalDAV calendar properties in the open Calendar', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', {
    email: 'caldav-admin@example.test',
    password: 'outpost CalDAV smoke password',
  });
  await post(context, origin, '/calendars', { name: 'Personal' });
  const work = await post<components['schemas']['CalendarResource']>(context, origin, '/calendars', { name: 'Work' });
  const credential = await post<{ password: string }>(context, origin, '/me/app-passwords', { label: 'Native Calendar' });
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
      Authorization: 'Basic ' + Buffer.from(username + ':' + credential.password).toString('base64'),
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
  await expect(rows.nth(0).locator('.calendar-swatch')).toHaveCSS('background-color', 'rgb(171, 52, 0)');

  await page.reload();
  await expect(rows.nth(0).getByRole('checkbox')).toHaveAccessibleName('Show Client Work');
  await expect(rows.nth(0).locator('.calendar-swatch')).toHaveCSS('background-color', 'rgb(171, 52, 0)');
});
