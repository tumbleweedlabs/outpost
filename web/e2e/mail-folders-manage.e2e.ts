import { admin, connectLocalBridgeMailAccount, expect, hoursAgo, post, setPreferences, test, type FakeMailServer } from './instance';
import type { Locator, Page } from '@playwright/test';

async function seedInbox(fakeMail: FakeMailServer, subjects: string[]) {
  for (const [index, subject] of subjects.entries()) {
    await fakeMail.deliverMessage({
      from: 'Rowan Park <rowan@grove.example>',
      to: [fakeMail.username],
      subject,
      body: `About the ${subject.toLowerCase()}.`,
      headers: { 'Message-ID': `<folders-manage-${index}@grove.example>` },
      date: hoursAgo(index + 1),
    });
  }
}

function sidebar(page: Page) {
  const nav = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' });
  return {
    nav,
    folder: (name: string) => nav.getByRole('button', { name: new RegExp(`^${name}\\b`) }),
    // Opens a folder's actions menu and returns it.
    actions: async (name: string) => {
      await nav
        .getByRole('button', {
          name: `Folder actions for ${name}`,
          exact: true,
        })
        .click();
      const menu = nav.getByRole('group', {
        name: `Folder actions for ${name}`,
        exact: true,
      });
      await expect(menu).toBeVisible();
      return menu;
    },
  };
}

// Drags a message row onto a folder with the events a browser sends, sharing
// one DataTransfer as a real drag does. Playwright's own mouse drag stalls
// once the pointer reaches the sidebar, so the events are sent directly.
async function dragOnto(page: Page, source: Locator, folder: Locator) {
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
  await source.dispatchEvent('dragstart', { dataTransfer });
  const label = folder.locator('.mail-nav-label');
  await folder.dispatchEvent('dragenter', { dataTransfer });
  await label.dispatchEvent('dragenter', { dataTransfer });
  await folder.dispatchEvent('dragleave', { dataTransfer });
  await label.dispatchEvent('dragover', { dataTransfer });
  // The folder lights up while the messages are over it.
  await expect(folder.locator('xpath=..')).toHaveAttribute('data-drop', 'true');
  // The moved rows leave the list, so no dragend reaches the page; the drop
  // itself ends the drag.
  await label.dispatchEvent('drop', { dataTransfer });
  await expect(folder.locator('xpath=..')).not.toHaveAttribute('data-drop');
}

test('creates, renames and deletes folders from the sidebar', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.createMailbox('Projects');
  await fakeMail.deliverMessage({
    mailbox: 'Projects',
    subject: 'Kickoff',
    body: 'Agenda.',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
  });

  await page.goto('/mail');
  const side = sidebar(page);
  await expect(side.folder('Projects')).toBeVisible();

  // New folder at the top level.
  await side.nav.getByRole('button', { name: 'New folder', exact: true }).click();
  const dialog = page.getByTestId('mail-folder-dialog');
  await expect(dialog.getByRole('heading', { name: 'New folder' })).toBeVisible();
  const name = dialog.getByRole('textbox', { name: 'Folder name' });
  await expect(name).toBeFocused();
  await name.fill('Receipts');
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(side.folder('Receipts')).toBeVisible();

  // A name in use is refused inside the dialog.
  await side.nav.getByRole('button', { name: 'New folder', exact: true }).click();
  await name.fill('Receipts');
  await name.press('Enter');
  await expect(dialog.getByRole('alert')).toHaveText('A folder with that name already exists.');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);

  // A folder inside it, from the folder's own menu.
  await (await side.actions('Receipts')).getByRole('button', { name: 'New folder inside' }).click();
  await expect(dialog.getByRole('heading', { name: 'New folder in “Receipts”' })).toBeVisible();
  await name.fill('2026');
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(dialog).toHaveCount(0);
  await side.nav.getByRole('button', { name: 'Expand Receipts' }).click();
  await expect(side.folder('2026')).toBeVisible();

  // Rename keeps the folder inside it.
  await (await side.actions('Receipts')).getByRole('button', { name: 'Rename' }).click();
  await expect(name).toHaveValue('Receipts');
  await name.fill('Bills');
  await dialog.getByRole('button', { name: 'Rename' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(side.folder('Bills')).toBeVisible();
  await expect(side.folder('Receipts')).toHaveCount(0);
  await expect(side.folder('2026')).toBeVisible();

  // Delete refuses a folder with folders inside it, then takes the empty ones.
  await (await side.actions('Bills')).getByRole('button', { name: 'Delete' }).click();
  await expect(dialog).toHaveAttribute('role', 'alertdialog');
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await dialog.getByRole('button', { name: 'Delete folder' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('This folder has folders inside it. Delete or move those first.');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await (await side.actions('2026')).getByRole('button', { name: 'Delete' }).click();
  await dialog.getByRole('button', { name: 'Delete folder' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(side.folder('2026')).toHaveCount(0);
  await (await side.actions('Bills')).getByRole('button', { name: 'Delete' }).click();
  await dialog.getByRole('button', { name: 'Delete folder' }).click();
  await expect(side.folder('Bills')).toHaveCount(0);

  // A folder that holds mail explains instead of offering Delete.
  await (await side.actions('Projects')).getByRole('button', { name: 'Delete' }).click();
  await expect(dialog).toContainText('This folder has 1 message.');
  await expect(dialog.getByRole('button', { name: 'Delete folder' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(side.folder('Projects')).toBeVisible();

  // Inbox and the special-use folders can only have folders made inside them.
  for (const special of ['Inbox', 'Sent', 'Trash']) {
    const menu = await side.actions(special);
    await expect(menu.getByRole('button', { name: 'New folder inside' })).toBeVisible();
    await expect(menu.getByRole('button', { name: 'Rename' })).toHaveCount(0);
    await expect(menu.getByRole('button', { name: 'Delete' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
  }
});

test('moves messages by dragging them onto a folder, with the V picker and from a folder menu', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, {
    mail_mark_read_delay: 'manual',
    mail_conversation_grouping: false,
  });
  await fakeMail.createMailbox('Projects');
  await fakeMail.createMailbox('Receipts');
  await seedInbox(fakeMail, ['Alder report', 'Beech notes', 'Cedar invoice', 'Dogwood estimate']);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
  });

  await page.goto('/mail');
  const side = sidebar(page);
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  await expect(rows).toHaveCount(4);

  // Drag one message onto Projects: the folder lights up while it is over it.
  await dragOnto(page, row('Alder report'), side.folder('Projects'));
  await expect(row('Alder report')).toHaveCount(0);
  await expect(rows).toHaveCount(3);

  // Dragging a checked row carries every checked row.
  await listPane.getByRole('checkbox', { name: 'Select Beech notes' }).check();
  await listPane.getByRole('checkbox', { name: 'Select Cedar invoice' }).check();
  await dragOnto(page, row('Beech notes'), side.folder('Receipts'));
  await expect(rows).toHaveCount(1);
  await expect(row('Dogwood estimate')).toBeVisible();

  // V opens the picker for the open message: type to filter, Enter to move.
  await row('Dogwood estimate').click();
  await page.keyboard.press('v');
  const picker = page.getByTestId('mail-move-picker');
  await expect(picker.getByRole('heading', { name: 'Move to folder' })).toBeVisible();
  const combo = picker.getByRole('combobox', { name: 'Folder' });
  await expect(combo).toBeFocused();
  // The folders on offer; New folder… is always last.
  const options = picker.getByRole('option').filter({ hasNotText: /^New folder/ });
  // The Inbox the message is in is not offered.
  await expect(options.filter({ hasText: /^Inbox$/ })).toHaveCount(0);
  await combo.fill('rec');
  await expect(options).toHaveText(['Receipts']);
  await expect(options.first()).toHaveAttribute('aria-selected', 'true');
  await combo.press('Enter');
  await expect(picker).toHaveCount(0);
  await expect(rows).toHaveCount(0);

  // Each folder now holds what was moved there.
  await side.folder('Projects').click();
  await expect(row('Alder report')).toBeVisible();
  await expect(rows).toHaveCount(1);
  await side.folder('Receipts').click();
  await expect(rows).toHaveCount(3);

  // From the bulk bar, the picker moves the checked rows; arrow keys choose.
  await listPane.getByRole('checkbox', { name: 'Select all in view' }).check();
  await page.getByTestId('mail-bulk-bar').getByRole('button', { name: 'Move to folder' }).click();
  await expect(picker.getByRole('heading', { name: 'Move 3 selected to folder' })).toBeVisible();
  await combo.fill('proj');
  await expect(options).toHaveText(['Projects']);
  await combo.press('ArrowDown');
  await combo.press('ArrowUp');
  await combo.press('Enter');
  await expect(rows).toHaveCount(0);
  await side.folder('Projects').click();
  await expect(rows).toHaveCount(4);

  // Without a pointer, a folder's own menu takes the checked rows.
  await listPane.getByRole('checkbox', { name: 'Select Alder report' }).check();
  await listPane.getByRole('checkbox', { name: 'Select Beech notes' }).check();
  // The folder they are in does not offer to take them back.
  await expect((await side.actions('Projects')).getByRole('button', { name: /selected here/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await side.nav.getByRole('button', { name: 'Folder actions for Receipts', exact: true }).focus();
  await page.keyboard.press('Enter');
  const menu = side.nav.getByRole('group', { name: 'Folder actions for Receipts', exact: true });
  const moveHere = menu.getByRole('button', { name: 'Move 2 selected here' });
  await expect(moveHere).toBeVisible();
  await moveHere.focus();
  await page.keyboard.press('Enter');
  await expect(menu).toBeHidden();
  await expect(rows).toHaveCount(2);
  await expect(row('Alder report')).toHaveCount(0);
  await side.folder('Receipts').click();
  await expect(row('Alder report')).toBeVisible();
  await expect(row('Beech notes')).toBeVisible();
});

test('the Move picker offers only real targets, puts the last folder used first, and makes a new folder to move into', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });
  await fakeMail.createMailbox('Projects');
  await fakeMail.createMailbox('Receipts');
  await seedInbox(fakeMail, ['Alder report', 'Beech notes', 'Cedar invoice']);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const side = sidebar(page);
  const listPane = page.getByTestId('mail-list-pane');
  const rows = listPane.locator('.mail-message-row');
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });
  const picker = page.getByTestId('mail-move-picker');
  const combo = picker.getByRole('combobox', { name: 'Folder' });
  const folderOptions = picker.getByRole('option').filter({ hasNotText: /^New folder/ });
  await expect(rows).toHaveCount(3);

  // From Inbox: no Inbox, Drafts or Sent, though the account has them.
  // Folders read A to Z, then New folder….
  await expect(side.folder('Drafts')).toBeVisible();
  await expect(side.folder('Sent')).toBeVisible();
  await row('Alder report').click();
  await page.keyboard.press('v');
  await expect(combo).toBeFocused();
  await expect(folderOptions.first()).toBeVisible();
  for (const name of ['Inbox', 'Drafts', 'Sent', 'Snoozed']) {
    await expect(picker.getByRole('option', { name, exact: true })).toHaveCount(0);
  }
  const names = await folderOptions.allTextContents();
  expect(names.indexOf('Projects')).toBeLessThan(names.indexOf('Receipts'));
  await expect(picker.getByRole('option').last()).toHaveText('New folder…');
  await picker.getByRole('option', { name: 'Receipts' }).click();
  await expect(row('Alder report')).toHaveCount(0);

  // The folder used last leads the list, under Recent.
  await row('Beech notes').click();
  await page.keyboard.press('v');
  await expect(picker.getByRole('group', { name: 'Recent' }).getByRole('option')).toHaveText(['Receipts']);
  await expect(picker.getByRole('option').first()).toHaveText('Receipts');
  await expect(picker.getByRole('option').first()).toHaveAttribute('aria-selected', 'true');

  // New folder… takes the typed name, makes the folder and moves the mail in.
  await combo.fill('Taxes');
  await expect(folderOptions).toHaveCount(0);
  await expect(picker.getByRole('status')).toHaveText('No folder matches.');
  await expect(picker.getByRole('option')).toHaveText(['New folder “Taxes”…']);
  await combo.press('Enter');
  await expect(picker.getByRole('heading', { name: 'Move to a new folder' })).toBeVisible();
  const name = picker.getByRole('textbox', { name: 'Folder name' });
  await expect(name).toHaveValue('Taxes');
  await expect(name).toBeFocused();
  await picker.getByRole('button', { name: 'Create and move' }).click();
  await expect(picker).toHaveCount(0);
  await expect(row('Beech notes')).toHaveCount(0);
  await side.folder('Taxes').click();
  await expect(row('Beech notes')).toBeVisible();
  await expect(rows).toHaveCount(1);
});
