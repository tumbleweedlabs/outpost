import { admin, expect, post, test } from './instance';

test('renders Email screen in Right Split, links to /settings/mail, and keeps shell slots across pillars', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);

  await page.goto('/mail');
  await expect(page.getByTestId('workspace-shell')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Mail', level: 1, exact: true })).toBeVisible();

  // Sidebar shows unified views and one placeholder account folder tree.
  const sidebar = page.getByTestId('mail-sidebar');
  await expect(sidebar.getByRole('button', { name: /All Inboxes/ })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'Flagged', exact: true })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: /Personal/ })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'Projects', exact: true })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: /Outpost/ })).toBeVisible();

  // Desktop viewport shows Right Split with both message list and reading pane visible side-by-side.
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  await expect(listPane).toBeVisible();
  await expect(readingPane).toBeVisible();

  const listBox = await listPane.boundingBox();
  const readingBox = await readingPane.boundingBox();
  expect(listBox).not.toBeNull();
  expect(readingBox).not.toBeNull();
  expect(readingBox!.x).toBeGreaterThanOrEqual(listBox!.x + listBox!.width - 1);

  // Clicking a message updates the reading pane.
  await listPane.getByRole('button', { name: /Your November domain renewal receipt/ }).click();
  await expect(readingPane.getByRole('heading', { name: 'Your November domain renewal receipt', exact: true })).toBeVisible();

  // Shell slots exist: rail badge slot inside Mail link and global docked-composer mount.
  await expect(page.getByTestId('nav-mail').getByTestId('mail-rail-badge-slot')).toBeAttached();
  await expect(page.getByTestId('mail-docked-composer-slot')).toBeAttached();

  // Docked-composer mount stays attached across pillar navigation.
  await page.getByTestId('nav-drive').click();
  await expect(page.getByRole('heading', { name: 'Drive', level: 1, exact: true })).toBeVisible();
  await expect(page.getByTestId('mail-docked-composer-slot')).toBeAttached();
  await expect(page.getByTestId('nav-mail').getByTestId('mail-rail-badge-slot')).toBeAttached();

  // Sidebar links directly to Settings -> Mail.
  await page.getByTestId('nav-mail').click();
  await page.getByTestId('mail-settings-link').click();
  await expect(page).toHaveURL(origin + '/settings/mail');
  await expect(page.getByTestId('mail-settings')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Mail', level: 2, exact: true })).toBeVisible();
});

test('stacks Email list and reading pane below 768px', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await page.setViewportSize({ width: 390, height: 844 });

  await page.goto('/mail');
  await expect(page.getByTestId('workspace-shell')).toBeVisible();

  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');

  // Narrow viewport opens on the message list with the reading pane hidden.
  await expect(listPane).toBeVisible();
  await expect(readingPane).toBeHidden();

  // Selecting a message transitions to the reading pane and hides the list.
  await listPane.getByRole('button', { name: /Weekend cabin checklist/ }).click();
  await expect(readingPane).toBeVisible();
  await expect(listPane).toBeHidden();
  await expect(readingPane.getByRole('heading', { name: 'Weekend cabin checklist & arrival times', exact: true })).toBeVisible();

  // Back button returns to the message list.
  await readingPane.getByRole('button', { name: 'Back to list', exact: true }).click();
  await expect(listPane).toBeVisible();
  await expect(readingPane).toBeHidden();
});
