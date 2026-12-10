import {
  admin,
  connectLocalBridgeMailAccount,
  expect,
  post,
  test,
} from './instance';
import type { Locator, Page } from '@playwright/test';

async function ruleNames(section: Locator): Promise<string[]> {
  return section.locator('[data-testid="mail-rule-item"] .mail-rule-name').allTextContents();
}

async function openMailRulesSection(page: Page): Promise<Locator> {
  await page.goto('/settings/mail');
  const section = page.getByTestId('mail-rules');
  await expect(section).toBeVisible();
  return section;
}

test('creates, validates, edits, toggles, reorders, detects missing folders, and deletes mail rules', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.addAccount('work@example.test', 'work-secret', ['Archive', 'Receipts']);
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Work',
    email: 'work@example.test',
    username: 'work@example.test',
    password: 'work-secret',
  });

  // Trigger a sync so folders (including Receipts, Sent, Drafts) are stored locally.
  const syncRes = await context.request.post(`${origin}/api/v1/mail/accounts/${account.id}/sync`, {
    headers: { Origin: origin },
  });
  expect(syncRes.status()).toBe(202);
  let receiptsFolderID = '';
  await expect
    .poll(async () => {
      const res = await context.request.get(`${origin}/api/v1/mail/folders`);
      const body = (await res.json()) as { items?: { id: string; display_name: string; account_id: string }[] };
      const match = (body.items ?? []).find(
        (f) => f.account_id === account.id && f.display_name === 'Receipts',
      );
      if (match) receiptsFolderID = match.id;
      return Boolean(match);
    })
    .toBe(true);

  const section = await openMailRulesSection(page);
  await expect(section.getByTestId('mail-rules-empty')).toContainText('No mail rules yet');

  // 1. Open Create mail rule dialog and verify action mutual-exclusion & validation UI.
  await section.getByTestId('mail-rule-new').click();
  const dialog = page.getByTestId('mail-rule-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('Rule name')).toBeFocused();

  // Checking Archive disables Move to folder, Move to Trash, and Pin to Inbox.
  await dialog.getByTestId('mail-rule-action-archive').check();
  await expect(dialog.getByTestId('mail-rule-action-move_to_folder')).toBeDisabled();
  await expect(dialog.getByTestId('mail-rule-action-trash')).toBeDisabled();
  await expect(dialog.getByTestId('mail-rule-action-pin')).toBeDisabled();
  await dialog.getByTestId('mail-rule-action-archive').uncheck();

  // Checking Pin to Inbox disables Move to folder, Archive, and Move to Trash.
  await dialog.getByTestId('mail-rule-action-pin').check();
  await expect(dialog.getByTestId('mail-rule-action-move_to_folder')).toBeDisabled();
  await expect(dialog.getByTestId('mail-rule-action-archive')).toBeDisabled();
  await expect(dialog.getByTestId('mail-rule-action-trash')).toBeDisabled();
  await dialog.getByTestId('mail-rule-action-pin').uncheck();

  // Move to folder requires a specific account and excludes Sent/Drafts/Snoozed.
  await dialog.getByTestId('mail-rule-action-move_to_folder').check();
  // Single account is auto-selected when Move to folder is checked; switching back to All accounts shows hint.
  await dialog.getByTestId('mail-rule-account-select').selectOption('');
  await expect(dialog.getByTestId('mail-rule-move-needs-account')).toBeVisible();
  await dialog.getByTestId('mail-rule-account-select').selectOption(account.id);
  const folderSelect = dialog.getByTestId('mail-rule-folder-select');
  await expect(folderSelect).toBeVisible();
  const folderOptions = await folderSelect.locator('option').allTextContents();
  expect(folderOptions).toContain('Receipts');
  expect(folderOptions).not.toContain('Sent');
  expect(folderOptions).not.toContain('Drafts');

  // Create Rule 1: File receipts (move_to_folder + mark_read + stop_processing).
  await dialog.getByLabel('Rule name').fill('File receipts');
  await dialog.getByLabel('Condition 1 field').selectOption('subject');
  await dialog.getByLabel('Condition 1 operator').selectOption('contains');
  await dialog.getByLabel('Condition 1 value').fill('receipt');
  await dialog.getByTestId('mail-rule-add-condition').click();
  await dialog.getByLabel('Condition 2 field').selectOption('has_attachment');
  await dialog.getByLabel('Condition 2 operator').selectOption('is_true');
  await folderSelect.selectOption(receiptsFolderID);
  await dialog.getByTestId('mail-rule-action-mark_read').check();
  await dialog.getByTestId('mail-rule-stop-processing').check();
  await dialog.getByRole('button', { name: 'Create rule' }).click();
  await expect(dialog).toBeHidden();

  await expect.poll(() => ruleNames(section)).toEqual(['File receipts']);
  const firstRow = section.getByTestId('mail-rule-item').first();
  await expect(firstRow).toContainText('Work');
  await expect(firstRow).toContainText('Stops processing');
  await expect(firstRow).toContainText('Move to Receipts');
  await expect(firstRow).toContainText('Mark as read');
  await expect(firstRow.getByTestId('mail-rule-stats')).toContainText('Never matched');

  // 2. Create Rule 2: Mailing list archive (All accounts).
  await section.getByTestId('mail-rule-new').click();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Rule name').fill('Archive newsletters');
  await dialog.getByTestId('mail-rule-match-mode').selectOption('any');
  await dialog.getByLabel('Condition 1 field').selectOption('mailing_list');
  await dialog.getByLabel('Condition 1 operator').selectOption('is_true');
  await dialog.getByTestId('mail-rule-action-archive').check();
  await dialog.getByRole('button', { name: 'Create rule' }).click();
  await expect(dialog).toBeHidden();

  // 3. Create Rule 3: Pin VIP (All accounts).
  await section.getByTestId('mail-rule-new').click();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Rule name').fill('Pin VIP');
  await dialog.getByLabel('Condition 1 field').selectOption('from');
  await dialog.getByLabel('Condition 1 operator').selectOption('ends_with');
  await dialog.getByLabel('Condition 1 value').fill('@vip.test');
  await dialog.getByTestId('mail-rule-action-pin').check();
  await dialog.getByTestId('mail-rule-action-star').check();
  await dialog.getByRole('button', { name: 'Create rule' }).click();
  await expect(dialog).toBeHidden();

  await expect.poll(() => ruleNames(section)).toEqual([
    'File receipts',
    'Archive newsletters',
    'Pin VIP',
  ]);

  // 4. Edit Rule 2 and verify changes persist.
  await section.getByRole('button', { name: 'Edit Archive newsletters' }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Rule name').fill('Archive mailing lists');
  await dialog.getByRole('button', { name: 'Save rule' }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => ruleNames(section)).toEqual([
    'File receipts',
    'Archive mailing lists',
    'Pin VIP',
  ]);

  // 5. Reorder using Move up button and verify persistence across reload.
  await section.getByRole('button', { name: 'Move Pin VIP up' }).click();
  await expect.poll(() => ruleNames(section)).toEqual([
    'File receipts',
    'Pin VIP',
    'Archive mailing lists',
  ]);

  // Reorder using Move up again to put Pin VIP first, then drag Archive mailing lists before Pin VIP.
  await section.getByRole('button', { name: 'Move Pin VIP up' }).click();
  await expect.poll(() => ruleNames(section)).toEqual([
    'Pin VIP',
    'File receipts',
    'Archive mailing lists',
  ]);

  // Drag Archive mailing lists above Pin VIP using its drag handle.
  const archiveHandle = section.getByRole('button', { name: 'Reorder Archive mailing lists' });
  const pinRow = section.locator('[data-testid="mail-rule-item"]', { hasText: 'Pin VIP' });
  const pinBox = await pinRow.boundingBox();
  expect(pinBox).not.toBeNull();
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
  try {
    await archiveHandle.dispatchEvent('dragstart', { dataTransfer });
    await pinRow.dispatchEvent('dragover', {
      dataTransfer,
      clientX: pinBox!.x + pinBox!.width / 2,
      clientY: pinBox!.y + 4,
    });
    await expect(pinRow).toHaveAttribute('data-drop-position', 'before');
    await Promise.all([
      page.waitForResponse(
        (res) =>
          res.url().endsWith('/api/v1/mail/rules/order') &&
          res.request().method() === 'PUT' &&
          res.status() === 200,
      ),
      pinRow.dispatchEvent('drop', {
        dataTransfer,
        clientX: pinBox!.x + pinBox!.width / 2,
        clientY: pinBox!.y + 4,
      }),
    ]);
    await archiveHandle.dispatchEvent('dragend', { dataTransfer });
  } finally {
    await dataTransfer.dispose();
  }
  await expect.poll(() => ruleNames(section)).toEqual([
    'Archive mailing lists',
    'Pin VIP',
    'File receipts',
  ]);

  // Reload to verify priority order persisted on server.
  await page.reload();
  await expect.poll(() => ruleNames(page.getByTestId('mail-rules'))).toEqual([
    'Archive mailing lists',
    'Pin VIP',
    'File receipts',
  ]);

  // 6. Toggle enabled switch off and verify persistence across reload.
  const pinSwitch = page.getByRole('switch', { name: 'Enable Pin VIP' });
  await expect(pinSwitch).toBeChecked();
  await pinSwitch.click();
  await expect(pinSwitch).not.toBeChecked();
  await page.reload();
  await expect(page.getByRole('switch', { name: 'Enable Pin VIP' })).not.toBeChecked();

  // 7. Delete the Receipts folder so File receipts surfaces the Missing folder badge.
  const delFolder = await context.request.delete(`${origin}/api/v1/mail/folders/${receiptsFolderID}`, {
    headers: { Origin: origin },
  });
  expect(delFolder.status()).toBe(204);

  await page.reload();
  const receiptsRow = page
    .getByTestId('mail-rules')
    .locator('[data-testid="mail-rule-item"]', { hasText: 'File receipts' });
  await expect(receiptsRow.getByTestId('mail-rule-missing-folder')).toContainText('Missing folder');

  // Disabling a rule with a missing folder still works cleanly.
  const receiptsSwitch = page.getByRole('switch', { name: 'Enable File receipts' });
  await expect(receiptsSwitch).toBeChecked();
  await receiptsSwitch.click();
  await expect(receiptsSwitch).not.toBeChecked();

  // Opening Edit on the missing-folder rule warns inside the dialog.
  await page.getByRole('button', { name: 'Edit File receipts' }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('mail-rule-dialog-missing-folder')).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();

  // 8. Delete a rule via ConfirmDialog and verify removal persists across reload.
  await page.getByRole('button', { name: 'Delete Archive mailing lists' }).click();
  const confirmDialog = page.getByTestId('confirm-dialog');
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole('button', { name: 'Delete rule' }).click();
  await expect(confirmDialog).toBeHidden();
  await expect.poll(() => ruleNames(page.getByTestId('mail-rules'))).toEqual([
    'Pin VIP',
    'File receipts',
  ]);

  await page.reload();
  await expect.poll(() => ruleNames(page.getByTestId('mail-rules'))).toEqual([
    'Pin VIP',
    'File receipts',
  ]);
});
