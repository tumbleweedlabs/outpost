import { admin, expect, openAdminUser, post, regularUser, test } from './instance';

const second = { email: 'second@example.test', password: 'outpost second user password', display_name: 'Second Person' };

test.describe('Users & invites at desktop size', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('one table of users and invites, Add user dialog, and a details sheet', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await post(context, origin, '/admin/users', regularUser);
    await page.goto('/admin/users');

    const rows = page.getByTestId('admin-user-row');
    await expect(rows).toHaveCount(2);
    // No more than one row of controls per user: user rows carry none at all.
    await expect(rows.getByRole('button')).toHaveCount(0);

    // Search filters as you type.
    const search = page.getByRole('searchbox', { name: 'Find by name or email' });
    await search.fill('user@');
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText(regularUser.email);
    await search.fill('');
    await expect(rows).toHaveCount(2);

    // Add user → invite link ends on a copyable link.
    await page.getByRole('button', { name: 'Add user' }).click();
    const add = page.getByTestId('add-user-dialog');
    await expect(add.getByRole('radio', { name: /Create invite link/ })).toBeChecked();
    await add.getByLabel('Their email').fill('invitee@example.test');
    await add.getByRole('button', { name: 'Create invite link' }).click();
    const result = page.getByTestId('invite-link-result');
    await expect(result.getByLabel('Invite link')).toHaveValue(/\/invite#/);
    await expect(result.getByRole('button', { name: 'Copy' })).toBeVisible();
    await result.getByRole('button', { name: 'Done' }).click();
    const invite = page.getByTestId('admin-invite-row').filter({ hasText: 'invitee@example.test' });
    await expect(invite).toContainText('Pending');

    // A lost link is replaced with a new one, and the old invite is revoked.
    await invite.getByRole('button', { name: 'New link' }).click();
    await expect(page.getByTestId('invite-link-result').getByLabel('Invite link')).toHaveValue(/\/invite#/);
    await page.getByTestId('invite-link-result').getByRole('button', { name: 'Done' }).click();
    await expect(page.getByTestId('admin-invite-row')).toHaveCount(1);

    await invite.getByRole('button', { name: 'Revoke' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke invite' }).click();
    await expect(page.getByTestId('admin-invite-row')).toHaveCount(0);

    // Add user → with a password.
    await page.getByRole('button', { name: 'Add user' }).click();
    await add.getByRole('radio', { name: /Create with a password/ }).check();
    const form = add.getByTestId('create-user-form');
    await form.getByLabel('Email').fill(second.email);
    await form.getByLabel('Display name (optional)').fill(second.display_name);
    await form.getByLabel('Password').fill(second.password);
    await form.getByRole('button', { name: 'Create user' }).click();
    await expect(add).toHaveCount(0);
    await expect(rows).toHaveCount(3);

    // The details sheet has its own URL and groups the actions.
    const sheet = await openAdminUser(page, second.email);
    await expect(page).toHaveURL(/\/admin\/users\/usr_/);
    for (const group of ['Storage', 'Access', 'Sharing', 'Danger zone']) {
      await expect(sheet.getByRole('heading', { name: group, exact: true })).toBeVisible();
    }
    await sheet.getByRole('button', { name: 'Password reset link' }).click();
    await expect(page.getByTestId('reset-link-result').getByLabel('Reset link')).toHaveValue(/\/reset\/password#/);
    await page.getByTestId('reset-link-result').getByRole('button', { name: 'Done' }).click();

    await sheet.getByRole('button', { name: 'Suspend' }).click();
    const suspend = page.getByRole('alertdialog', { name: 'Suspend Second Person?' });
    await suspend.getByRole('button', { name: 'Suspend' }).click();
    await expect(sheet).toContainText('Suspended');
    await expect(rows.filter({ hasText: second.email })).toContainText('Suspended');

    // Delete is confirmed by typing the email.
    await sheet.getByRole('button', { name: 'Delete' }).click();
    const remove = page.getByRole('alertdialog', { name: 'Delete Second Person?' });
    const confirm = remove.getByRole('button', { name: 'Delete user' });
    await expect(confirm).toBeDisabled();
    await remove.getByLabel(/Type .* to confirm/).fill(second.email);
    await confirm.click();
    await expect(page).toHaveURL(origin + '/admin/users');
    await expect(rows).toHaveCount(2);
  });

  test('you cannot suspend, delete or demote yourself or the last admin', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await post(context, origin, '/admin/users', regularUser);
    await page.goto('/admin/users');

    const self = await openAdminUser(page, admin.email);
    await expect(self.getByRole('button', { name: 'Suspend' })).toBeDisabled();
    await expect(self.getByRole('button', { name: 'Delete' })).toBeDisabled();
    await expect(self.getByRole('button', { name: 'Revoke admin' })).toBeDisabled();
    await expect(self.getByTestId('admin-user-danger-locked')).toHaveText(/your account/);

    // Another user can be made an admin, and then demoted again.
    const other = await openAdminUser(page, regularUser.email);
    await expect(other.getByRole('button', { name: 'Suspend' })).toBeEnabled();
    await other.getByRole('button', { name: 'Make admin' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Make admin' }).click();
    await expect(other.getByRole('button', { name: 'Revoke admin' })).toBeEnabled();
  });
});

test.describe('Users & invites at phone size', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('two-line rows and a full-page user with its own URL', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await post(context, origin, '/admin/users', regularUser);
    await post(context, origin, '/admin/invites', { email: 'invitee@example.test' });
    await page.goto('/admin/users');

    const row = page.getByTestId('admin-user-row').filter({ hasText: regularUser.email });
    await expect(row).toBeVisible();
    await expect(row.getByText('Active')).toBeVisible();
    const box = await row.boundingBox();
    expect(box!.height).toBeLessThan(80);
    const invite = page.getByTestId('admin-invite-row');
    await expect(invite.getByRole('button', { name: 'New link' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    await row.getByRole('link').tap();
    const sheet = page.getByTestId('admin-user-sheet');
    await expect(sheet.getByRole('heading', { name: 'Danger zone' })).toBeVisible();
    const sheetBox = await sheet.boundingBox();
    expect(sheetBox!.width).toBeGreaterThanOrEqual(389);
    const url = page.url();
    await page.reload();
    await expect(page).toHaveURL(url);
    await expect(page.getByTestId('admin-user-sheet')).toContainText(regularUser.email);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });
});
