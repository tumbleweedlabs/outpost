import type { Locator } from '@playwright/test';
import { admin, connectLocalBridgeMailAccount, expect, post, test } from './instance';

// Lines of the accessibility tree for controls a screen reader would announce
// with no name, such as an icon button without a label.
const controlRoles = 'button|link|checkbox|radio|switch|textbox|searchbox|combobox|menuitem|tab|slider|spinbutton|img';
const unnamedControl = new RegExp(`^\\s*- (?:${controlRoles})(?:$|:|\\s\\[)`, 'u');

async function unnamedControls(region: Locator): Promise<string[]> {
  return (await region.ariaSnapshot()).split('\n').filter((line) => unnamedControl.test(line));
}

test('renders Email screen in Right Split with synced Inbox, links to /settings/mail, and keeps shell slots across pillars', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);

  // Without any connected account, Email shows an onboarding empty state and links to Mail settings.
  await page.goto('/mail');
  await expect(page.getByTestId('workspace-shell')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Mail', level: 1, exact: true })).toBeVisible();
  await expect(page.getByTestId('mail-no-accounts')).toBeVisible();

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
  await expect(page.getByRole('heading', { name: 'Mail', level: 1, exact: true })).toBeVisible();

  // Connect a real Local bridge Mail Account with two messages and verify Right Split on /mail.
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [fakeMail.username],
    subject: 'Weekend cabin checklist & arrival times',
    body: 'Check-in opens at 4:00 PM on Friday.',
  });
  await fakeMail.deliverMessage({
    from: 'Northwind Billing <billing@northwind.example>',
    to: [fakeMail.username],
    subject: 'Your November domain renewal receipt',
    body: 'Renewal confirmed for example.com through November 2027.',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const sidebar = page.getByTestId('mail-sidebar');
  await expect(sidebar.getByRole('button', { name: /All Inboxes/ })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'Flagged', exact: true })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: /Personal/ })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: /Inbox/ }).last()).toBeVisible();

  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  await expect(listPane).toBeVisible();
  await expect(readingPane).toBeVisible();

  // Desktop viewport shows Right Split side-by-side.
  const listBox = await listPane.boundingBox();
  const readingBox = await readingPane.boundingBox();
  expect(listBox).not.toBeNull();
  expect(readingBox).not.toBeNull();
  expect(readingBox!.x).toBeGreaterThanOrEqual(listBox!.x + listBox!.width - 1);

  await listPane.getByRole('button', { name: /Your November domain renewal receipt/ }).click();
  await expect(readingPane.getByRole('heading', { name: 'Your November domain renewal receipt', exact: true })).toBeVisible();
  await expect(readingPane.getByTestId('mail-message-body')).toContainText('Renewal confirmed for example.com');
});

test('stacks Email list and reading pane below 768px', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [fakeMail.username],
    subject: 'Weekend cabin checklist & arrival times',
    body: 'Check-in opens at 4:00 PM on Friday.',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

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
  await readingPane.getByRole('button', { name: /^Back to / }).click();
  await expect(listPane).toBeVisible();
  await expect(readingPane).toBeHidden();
});

test('names the Email controls in the sidebar, list, message and composer, and opens a message from the keyboard alone', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [fakeMail.username],
    subject: 'Weekend cabin checklist & arrival times',
    body: 'Check-in opens at 4:00 PM on Friday.',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  await expect(page.locator('html')).toHaveAttribute('lang', /\S/u);
  const sidebar = page.getByTestId('mail-sidebar');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const row = listPane.getByRole('button', { name: /Weekend cabin checklist/ });
  await expect(row).toBeVisible();

  // The sidebar is a named landmark, and the Workspace Header search field is visible.
  await expect(sidebar.getByRole('navigation', { name: 'Mail Accounts' })).toBeVisible();
  const search = page.getByTestId('header-search-input');
  await expect(search).toBeVisible();

  // / focuses Workspace Header search pre-scoped to Email, Escape closes it, Tab reaches the message, and Enter opens it.
  await page.keyboard.press('/');
  await expect(search).toBeFocused();
  await expect(page.getByTestId('header-search-scope')).toContainText('In: Email');
  await search.press('Escape');
  await expect(page.getByTestId('header-search-dropdown')).toHaveCount(0);
  // The row comes after the sidebar, the folder list and the list toolbar.
  for (let presses = 0; presses < 60 && !(await row.evaluate((element) => element === document.activeElement)); presses += 1) {
    await page.keyboard.press('Tab');
  }
  await expect(row).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(readingPane.getByRole('heading', { name: 'Weekend cabin checklist & arrival times', exact: true })).toBeVisible();
  await expect(readingPane.getByTestId('mail-message-body')).toContainText('Check-in opens at 4:00 PM');

  // No button, link, field or other control in the sidebar, the list or the
  // open message is announced without a name.
  expect(await unnamedControls(sidebar)).toEqual([]);
  expect(await unnamedControls(listPane)).toEqual([]);
  expect(await unnamedControls(readingPane)).toEqual([]);

  // C opens the composer with focus inside it, and its controls are named too.
  await page.keyboard.press('c');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();
  await expect.poll(() => sheet.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await expect(sheet.getByLabel('Subject', { exact: true })).toBeVisible();
  expect(await unnamedControls(sheet)).toEqual([]);
});

test('aligns Email into one 44px Pillar bar, replaces it in place when selecting, shows icon tooltips, and returns from Mail settings on Back', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [fakeMail.username],
    subject: 'Weekend cabin checklist & arrival times',
    body: 'Check-in opens at 4:00 PM on Friday.',
  });
  await fakeMail.deliverMessage({
    from: 'Northwind Billing <billing@northwind.example>',
    to: [fakeMail.username],
    subject: 'Your November domain renewal receipt',
    body: 'Renewal confirmed for example.com through November 2027.',
  });
  await fakeMail.deliverMessage({
    from: 'Northwind Billing <billing@northwind.example>',
    to: [fakeMail.username],
    subject: 'Your October domain renewal receipt',
    body: 'Previous statement for example.com.',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const firstRow = listPane.getByRole('button', { name: /Your November domain renewal receipt/ });
  const secondRow = listPane.getByRole('button', { name: /Your October domain renewal receipt/ });
  await expect(firstRow).toBeVisible();
  await expect(secondRow).toBeVisible();
  await firstRow.click();
  await expect(readingPane.getByRole('heading', { name: 'Your November domain renewal receipt', exact: true })).toBeVisible();

  // Sidebar, list, and reader headers align on one ~44px Pillar bar row.
  const sidebarBar = (await page.locator('.pillar-sidebar-bar').boundingBox())!;
  const listBar = (await listPane.locator('.mail-list-header').boundingBox())!;
  const readerBar = (await readingPane.locator('.mail-reader-toolbar').boundingBox())!;
  expect(Math.round(sidebarBar.height)).toBe(44);
  expect(Math.round(listBar.height)).toBe(44);
  expect(Math.round(readerBar.height)).toBe(44);
  expect(Math.abs(listBar.y - sidebarBar.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(readerBar.y - sidebarBar.y)).toBeLessThanOrEqual(1);

  // Sidebar footer sits pinned to the bottom of the viewport with no dead upload-tray gap.
  const sidebarBox = (await page.getByTestId('pillar-sidebar').boundingBox())!;
  const footerLink = page.getByTestId('mail-settings-link');
  await expect(footerLink).toBeVisible();
  expect(Math.abs(sidebarBox.y + sidebarBox.height - 900)).toBeLessThanOrEqual(2);

  // Selection mode replaces the Pillar bar at the exact same height without shifting rows down.
  const rowTopBefore = (await firstRow.boundingBox())!.y;
  await secondRow.click({ modifiers: ['ControlOrMeta'] });
  const bulkBar = page.getByTestId('mail-bulk-bar');
  await expect(bulkBar).toContainText('2 selected');
  const bulkBox = (await bulkBar.boundingBox())!;
  expect(Math.round(bulkBox.height)).toBe(44);
  expect(Math.abs(bulkBox.y - listBar.y)).toBeLessThanOrEqual(1);
  expect(Math.abs((await firstRow.boundingBox())!.y - rowTopBefore)).toBeLessThanOrEqual(1);
  await bulkBar.getByRole('button', { name: 'Clear selection', exact: true }).click();
  await expect(bulkBar).toHaveCount(0);

  // Closing the sidebar keeps the toggle and Mail heading in the same 44px row.
  await page.getByTestId('sidebar-toggle').click();
  await expect(page.getByTestId('pillar-sidebar')).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Mail', level: 1, exact: true })).toBeVisible();
  expect(Math.round((await listPane.locator('.mail-list-header').boundingBox())!.height)).toBe(44);
  await page.getByTestId('sidebar-toggle').click();
  await expect(page.getByTestId('pillar-sidebar')).toBeVisible();

  // Icon-only buttons show hover-and-focus tooltips with existing shortcut badges.
  const tip = (text: string) => page.locator('.ui-tooltip').filter({ hasText: text });
  await readingPane.getByRole('button', { name: 'Snooze', exact: true }).hover();
  await expect(tip('Snooze')).toBeVisible();
  await expect(tip('Snooze').locator('kbd')).toHaveText('B');
  await listPane.getByRole('button', { name: 'Sync now', exact: true }).hover();
  await expect(tip('Sync now')).toBeVisible();
  await expect(tip('Sync now').locator('kbd')).toHaveCount(0);
  await page.keyboard.press('Tab');
  const flagBtn = readingPane.getByRole('button', { name: 'Flag', exact: true });
  await flagBtn.focus();
  await expect(tip('Flag')).toBeVisible();
  await expect(tip('Flag').locator('kbd')).toHaveText('S');

  // Bottom-of-sidebar Mail settings link opens /settings/mail and browser Back returns to the same view.
  await footerLink.click();
  await expect(page).toHaveURL(origin + '/settings/mail');
  await expect(page.getByTestId('mail-settings')).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(origin + '/mail');
  await expect(readingPane.getByRole('heading', { name: 'Your November domain renewal receipt', exact: true })).toBeVisible();
});
