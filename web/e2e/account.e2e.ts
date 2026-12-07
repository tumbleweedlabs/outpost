import { admin, blockExternalRequests, expect, openUserMenu, post, profile, regularUser, test, timeStep, totp } from './instance';

test('first-run setup and TOTP sign-in through the embedded SPA', async ({ page, context, origin }) => {
  await page.goto('/setup');
  await expect(page.getByTestId('standalone-shell')).toBeVisible();
  await expect(page.getByTestId('workspace-shell')).toHaveCount(0);
  await page.getByLabel('Email', { exact: true }).fill(admin.email);
  await page.getByLabel('Password', { exact: true }).fill(admin.password);
  await page.getByRole('button', { name: 'Create admin', exact: true }).click();
  await expect(page.getByTestId('workspace-shell')).toBeVisible();
  expect(await profile(page)).toMatchObject({ email: admin.email, is_admin: true });

  const enrollment = await post<{ secret: string }>(context, origin, '/me/security/totp/enroll');
  const enrollmentStep = timeStep();
  await post(context, origin, '/me/security/totp/confirm', {
    code: totp(enrollment.secret, enrollmentStep),
  });

  await context.clearCookies();
  await page.goto('/notes');
  await expect(page).toHaveURL((url) => url.pathname === '/login' && url.searchParams.get('next') === '/notes');
  await expect(page.getByTestId('standalone-shell')).toBeVisible();
  await page.getByLabel('Email or username', { exact: true }).fill(admin.email);
  await page.getByLabel('Password', { exact: true }).fill(admin.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const codeField = page.getByLabel('Authenticator code', { exact: true });
  await expect(codeField).toBeVisible();
  expect((await page.request.get('/api/v1/me')).status()).toBe(401);
  const loginStep = Math.max(timeStep(), enrollmentStep + 1);
  await codeField.fill(totp(enrollment.secret, loginStep));
  await page.getByRole('button', { name: 'Verify code', exact: true }).click();
  await expect(page).toHaveURL(origin + '/notes');
  await expect(page.getByRole('heading', { level: 1, name: 'Notes', exact: true })).toBeVisible();
  expect(await profile(page)).toMatchObject({ email: admin.email, totp_enabled: true });
});

test('isolated Workspaces and shell behavior on deep-link reload', async ({ page, context, browser, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/admin/users', regularUser);

  // Give the second User a separate cookie jar and localStorage.
  const userContext = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
  try {
    const externalRequests = await blockExternalRequests(userContext, origin);
    await post(userContext, origin, '/auth/login', { identifier: regularUser.email, password: regularUser.password });

    await page.goto('/settings');
    await expect((await openUserMenu(page)).getByTestId('admin-nav')).toBeVisible();
    await page.keyboard.press('Escape');
    const appearance = { theme: 'cobalt', mode: 'dark', surface: 'flat' };
    for (const [key, value] of Object.entries(appearance)) {
      await page.getByTestId('appearance-' + key).locator(`input[value="${value}"]`).check();
      await expect(page.locator('html')).toHaveAttribute('data-' + key, value);
    }

    const adminProfile = await profile(page);
    const userPage = await userContext.newPage();
    await userPage.goto('/settings');
    await expect(userPage.getByTestId('appearance-theme').getByRole('radio', { name: 'Graphite' })).toBeChecked();
    await expect((await openUserMenu(userPage)).getByTestId('admin-nav')).toHaveCount(0);
    await userPage.keyboard.press('Escape');
    const otherUser = await profile(userPage);
    expect(adminProfile).toMatchObject({ email: admin.email, is_admin: true });
    expect(otherUser).toMatchObject({ email: regularUser.email, is_admin: false });
    expect(otherUser.workspace_id).not.toBe(adminProfile.workspace_id);

    const path = '/api/v1/me/app-passwords';
    const label = 'Private User App Password';
    const credential = await post<{ id: string }>(userContext, origin, '/me/app-passwords', { label });

    const adminList = await page.request.get(path);
    await expect(adminList).toBeOK();
    expect((await adminList.json()).items).toEqual([]);
    const crossWorkspace = await page.request.delete(path + '/' + credential.id, {
      headers: { Origin: origin },
    });
    expect(crossWorkspace.status()).toBe(404);
    const userAppPasswords = await userContext.request.get(path);
    await expect(userAppPasswords).toBeOK();
    expect((await userAppPasswords.json()).items).toEqual([expect.objectContaining({ id: credential.id, label })]);

    const preferences = await userContext.request.get('/api/v1/me/preferences');
    await expect(preferences).toBeOK();
    expect(await preferences.json()).toMatchObject({ theme: 'graphite', mode: 'system', surface: 'inset' });

    await page.goto('/notes');
    await expect(page.getByRole('heading', { level: 1, name: 'Notes', exact: true })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+k');
    await expect(page.getByTestId('header-search-dropdown')).toBeVisible();
    await expect(page.getByTestId('header-search-input')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('header-search-dropdown')).toHaveCount(0);

    await page.addInitScript(() => {
      document.addEventListener('DOMContentLoaded', () => {
        const { theme, mode, surface } = document.documentElement.dataset;
        Reflect.set(window, 'appearanceAtDOMContentLoaded', { theme, mode, surface });
      }, { once: true });
    });
    const documentResponse = await page.reload({ waitUntil: 'domcontentloaded' });
    expect(documentResponse?.status()).toBe(200);
    expect(documentResponse?.headers()['content-type']).toContain('text/html');
    expect(await page.evaluate(() => Reflect.get(window, 'appearanceAtDOMContentLoaded'))).toEqual(appearance);
    await expect(page).toHaveURL(origin + '/notes');
    await expect(page.getByRole('heading', { level: 1, name: 'Notes', exact: true })).toBeVisible();
    const adminPreferences = await page.request.get('/api/v1/me/preferences');
    await expect(adminPreferences).toBeOK();
    expect(await adminPreferences.json()).toMatchObject(appearance);
    expect(externalRequests, 'Second User browser requests must stay on the Outpost origin').toEqual([]);
  } finally {
    await userContext.close();
  }
});

test('DAV settings provide copyable credentials for live discovery', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const credential = await post<{ password: string }>(context, origin, '/me/app-passwords', { label: 'Calendar client' });

  await page.goto('/settings/calendar-contacts');
  const settings = page.getByRole('region', { name: 'Use on other devices' });
  const urlField = settings.getByRole('textbox', { name: 'Server URL' });
  const usernameField = settings.getByRole('textbox', { name: 'Username' });
  await expect(urlField).toHaveValue(/^http:\/\/127\.0\.0\.1\/dav\/admin-[a-f0-9]{12}\/$/);
  const serverURL = new URL(await urlField.inputValue());
  const username = await usernameField.inputValue();
  expect(serverURL.pathname).toBe('/dav/' + username + '/');

  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await urlField.locator('..').getByRole('button', { name: 'Copy' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(serverURL.href);
  await usernameField.locator('..').getByRole('button', { name: 'Copy' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(username);

  // The fixture's configured public URL has no port. Use the ephemeral
  // listener for the HTTP request while checking the advertised principal.
  const response = await context.request.fetch(origin + serverURL.pathname, {
    method: 'PROPFIND',
    headers: {
      Authorization: 'Basic ' + Buffer.from(username + ':' + credential.password).toString('base64'),
      Depth: '0',
    },
  });
  expect(response.status()).toBe(207);
  expect(await response.text()).toContain(serverURL.pathname + 'calendars/');
});

test('/login requests no Workspace or Pillar chunks', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await context.clearCookies();

  const assetRequests: string[] = [];
  page.on('request', (req) => {
    const pathname = new URL(req.url()).pathname;
    if (pathname.startsWith('/assets/')) assetRequests.push(pathname);
  });

  await page.goto('/login');
  await expect(page.getByTestId('standalone-shell')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();

  expect(assetRequests.some((path) => /^\/assets\/index-[^/]+\.js$/.test(path))).toBe(true);
  expect(assetRequests.some((path) => /^\/assets\/auth-[^/]+\.js$/.test(path))).toBe(true);
  expect(
    assetRequests.filter((path) =>
      /^\/assets\/(workspace|mail-page|mail|agenda|calendar|contacts-page|tasks-page|task-dialog|workbench-drawer|tasks|notes-page|notes|browser|drive|markdown-editor|compose|compose-sheet|compose-window|pdf|layout|users|general|system|jobs|logs|audit|backups|smtp|oidc|connected-accounts|sync-dav|security|shortcuts|notifications|storage|kit)-[^/]+\.(js|css)$/.test(path),
    ),
    'Unauthenticated /login must not fetch Workspace, Pillar, Settings, Admin, or heavy vendor chunks',
  ).toEqual([]);
  expect(
    assetRequests.filter((path) => path.endsWith('.css') && !/^\/assets\/(index|controls|icon-button|key-chips)-[^/]+\.css$/.test(path)),
    'Unauthenticated /login must not fetch Pillar, Settings, or Admin stylesheets',
  ).toEqual([]);
});

test('production binary does not serve Vite build manifests', async ({ context, origin }) => {
  for (const path of ['/.vite/manifest.json', '/.vite/bundle-modules.json']) {
    const response = await context.request.get(origin + path);
    const contentType = response.headers()['content-type'] ?? '';
    const body = await response.text();
    expect(contentType, `${path} must not be served as JSON`).not.toContain('json');
    expect([200, 404]).toContain(response.status());
    if (response.status() === 200) {
      expect(contentType, `${path} fallback must be SPA HTML`).toContain('text/html');
      expect(body.toLowerCase()).toContain('<!doctype html>');
    }
    expect(body).not.toContain('"index.html"');
    expect(body).not.toContain('"moduleIds"');
    expect(body).not.toContain('"isEntry"');
  }
});
