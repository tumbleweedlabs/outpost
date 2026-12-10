import { admin, expect, openAdminUser, post, regularUser, test } from './instance';

const second = { email: 'second@example.test', password: 'outpost second user password', display_name: 'Second Person' };

function decodeQuotedPrintable(raw: string) {
  const split = raw.indexOf('\r\n\r\n');
  const body = split >= 0 ? raw.slice(split + 4) : raw;
  return body
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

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

    // Add user → invite link ends on a copyable link with Email delivery off note.
    await page.getByRole('button', { name: 'Add user' }).click();
    const add = page.getByTestId('add-user-dialog');
    await expect(add.getByRole('radio', { name: /Create invite link/ })).toBeChecked();
    await expect(add.getByRole('checkbox', { name: 'Email invite link to user' })).toHaveCount(0);
    await expect(add.getByTestId('invite-email-off-note')).toContainText('Email delivery');
    await add.getByLabel('Their email').fill('invitee@example.test');
    await add.getByRole('button', { name: 'Create invite link' }).click();
    const result = page.getByTestId('invite-link-result');
    await expect(result).toContainText('Outpost doesn’t email it yet');
    await expect(result.getByLabel('Copy invite link')).toHaveValue(/\/invite#/);
    const firstLink = await result.getByLabel('Copy invite link').inputValue();
    await expect(result.getByRole('button', { name: 'Copy' })).toBeVisible();
    await result.getByRole('button', { name: 'Done' }).click();
    const invite = page.getByTestId('admin-invite-row').filter({ hasText: 'invitee@example.test' });
    await expect(invite).toContainText('Pending');

    // A lost link is renewed atomically through /renew, replacing the old invite.
    const renewResponse = page.waitForResponse(
      (res) => res.request().method() === 'POST' && /\/api\/v1\/admin\/invites\/[^/]+\/renew$/.test(new URL(res.url()).pathname),
    );
    await invite.getByRole('button', { name: 'New link' }).click();
    expect((await renewResponse).status()).toBe(201);
    await expect(page.getByTestId('invite-link-result').getByLabel('Copy invite link')).toHaveValue(/\/invite#/);
    const renewedLink = await page.getByTestId('invite-link-result').getByLabel('Copy invite link').inputValue();
    expect(renewedLink).not.toBe(firstLink);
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
    await expect(sheet.getByRole('checkbox', { name: `Email link to ${second.email}` })).toHaveCount(0);
    await expect(sheet.getByTestId('reset-email-off-note')).toContainText('Email delivery');
    await sheet.getByRole('button', { name: 'Password reset link' }).click();
    await expect(page.getByTestId('reset-link-result').getByLabel('Copy reset link')).toHaveValue(/\/reset\/password#/);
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

test.describe('Users & invites email delivery when SMTP is configured', () => {
  test.use({ fakeMailSMTPAllowNoAuth: true, viewport: { width: 1440, height: 900 } });

  test('emails invites, renewals, and password/2FA reset links while keeping copyable fallback', async ({ page, context, origin, fakeMail }) => {
    await post(context, origin, '/auth/setup', admin);
    await post(context, origin, '/admin/users', regularUser);
    const smtpRes = await context.request.patch(origin + '/api/v1/admin/settings/smtp', {
      headers: { Origin: origin },
      data: {
        host: fakeMail.smtpHost,
        port: fakeMail.smtpPort,
        security: 'local_bridge',
        from_address: 'outpost@example.test',
      },
    });
    await expect(smtpRes).toBeOK();

    await page.goto('/admin/users');

    // 1. Creating an invite emails the link by default when SMTP is on.
    await page.getByRole('button', { name: 'Add user' }).click();
    const add = page.getByTestId('add-user-dialog');
    const emailInviteCheck = add.getByRole('checkbox', { name: 'Email invite link to user' });
    await expect(emailInviteCheck).toBeVisible();
    await expect(emailInviteCheck).toBeChecked();
    await expect(add.getByTestId('invite-email-off-note')).toHaveCount(0);
    await add.getByLabel('Their email').fill('emailed@example.test');
    await add.getByRole('button', { name: 'Create invite link' }).click();

    const inviteResult = page.getByTestId('invite-link-result');
    await expect(inviteResult).toContainText('Invite created — email queued for emailed@example.test.');
    await expect(inviteResult).toContainText('Admin → Background jobs');
    const firstInviteInput = inviteResult.getByLabel('Copy invite link');
    await expect(firstInviteInput).toHaveValue(/\/invite#/);
    const firstInviteURL = await firstInviteInput.inputValue();
    await expect(inviteResult.getByRole('button', { name: 'Copy' })).toBeVisible();
    await inviteResult.getByRole('button', { name: 'Done' }).click();

    await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
    const afterFirstInvite = await fakeMail.smtpMessages();
    expect(afterFirstInvite[0]?.from).toBe('outpost@example.test');
    expect(afterFirstInvite[0]?.to).toEqual(['emailed@example.test']);
    expect(decodeQuotedPrintable(afterFirstInvite[0]!.data)).toContain(firstInviteURL);

    // 2. Unchecking "Email invite link to user" skips emailing.
    await page.getByRole('button', { name: 'Add user' }).click();
    await expect(emailInviteCheck).toBeChecked();
    await emailInviteCheck.uncheck();
    await add.getByLabel('Their email').fill('manual@example.test');
    const skippedInviteResp = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/v1/admin/invites',
    );
    await add.getByRole('button', { name: 'Create invite link' }).click();
    const skippedInviteBody = await (await skippedInviteResp).json() as { email_delivery: { status: string } };
    expect(skippedInviteBody.email_delivery.status).toBe('skipped');
    await expect(inviteResult).toContainText('No email was sent');
    await expect(inviteResult).not.toContainText('email queued');
    await expect(inviteResult.getByLabel('Copy invite link')).toHaveValue(/\/invite#/);
    await inviteResult.getByRole('button', { name: 'Done' }).click();

    // 3. "New link" calls /renew and emails a fresh link.
    const emailedRow = page.getByTestId('admin-invite-row').filter({ hasText: 'emailed@example.test' });
    const renewResp = page.waitForResponse(
      (res) => res.request().method() === 'POST' && /\/api\/v1\/admin\/invites\/[^/]+\/renew$/.test(new URL(res.url()).pathname),
    );
    await emailedRow.getByRole('button', { name: 'New link' }).click();
    expect((await renewResp).status()).toBe(201);
    await expect(inviteResult).toContainText('Invite created — email queued for emailed@example.test.');
    await expect(inviteResult).toContainText('Admin → Background jobs');
    const renewedInviteURL = await inviteResult.getByLabel('Copy invite link').inputValue();
    expect(renewedInviteURL).toMatch(/\/invite#/);
    expect(renewedInviteURL).not.toBe(firstInviteURL);
    await inviteResult.getByRole('button', { name: 'Done' }).click();

    await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(2);
    const afterRenew = await fakeMail.smtpMessages();
    expect(afterRenew[1]?.to).toEqual(['emailed@example.test']);
    expect(decodeQuotedPrintable(afterRenew[1]!.data)).toContain(renewedInviteURL);
    // Confirm the skipped invite never sent an email.
    expect(afterRenew.some((msg) => msg.to.includes('manual@example.test'))).toBe(false);

    // 4. Admin password & 2FA reset links email the User while keeping the copyable fallback link.
    const sheet = await openAdminUser(page, regularUser.email);
    const emailResetCheck = sheet.getByRole('checkbox', { name: `Email link to ${regularUser.email}` });
    await expect(emailResetCheck).toBeVisible();
    await expect(emailResetCheck).toBeChecked();
    await expect(sheet.getByTestId('reset-email-off-note')).toHaveCount(0);

    await sheet.getByRole('button', { name: 'Password reset link' }).click();
    const resetResult = page.getByTestId('reset-link-result');
    await expect(resetResult).toContainText(`Password reset link created — email queued for ${regularUser.email}.`);
    await expect(resetResult).toContainText('Admin → Background jobs');
    const pwResetURL = await resetResult.getByLabel('Copy reset link').inputValue();
    expect(pwResetURL).toMatch(/\/reset\/password#/);
    await expect(resetResult.getByRole('button', { name: 'Copy' })).toBeVisible();
    await resetResult.getByRole('button', { name: 'Done' }).click();

    await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(3);
    const afterPasswordReset = await fakeMail.smtpMessages();
    expect(afterPasswordReset[2]?.to).toEqual([regularUser.email]);
    expect(decodeQuotedPrintable(afterPasswordReset[2]!.data)).toContain(pwResetURL);

    await sheet.getByRole('button', { name: '2FA reset link' }).click();
    await expect(resetResult).toContainText(`2FA reset link created — email queued for ${regularUser.email}.`);
    await expect(resetResult).toContainText('Admin → Background jobs');
    const totpResetURL = await resetResult.getByLabel('Copy reset link').inputValue();
    expect(totpResetURL).toMatch(/\/reset\/totp#/);
    await resetResult.getByRole('button', { name: 'Done' }).click();

    await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(4);
    const afterTOTPReset = await fakeMail.smtpMessages();
    expect(afterTOTPReset[3]?.to).toEqual([regularUser.email]);
    expect(decodeQuotedPrintable(afterTOTPReset[3]!.data)).toContain(totpResetURL);

    // Unchecking "Email link to {email}" skips emailing on reset links too.
    await emailResetCheck.uncheck();
    const skippedResetResp = page.waitForResponse(
      (res) => res.request().method() === 'POST' && /\/api\/v1\/admin\/users\/[^/]+\/reset-links$/.test(new URL(res.url()).pathname),
    );
    await sheet.getByRole('button', { name: 'Password reset link' }).click();
    const skippedResetBody = await (await skippedResetResp).json() as { email_delivery: { status: string } };
    expect(skippedResetBody.email_delivery.status).toBe('skipped');
    await expect(resetResult).toContainText('No email was sent');
    await expect(resetResult).not.toContainText('email queued');
    const skippedResetURL = await resetResult.getByLabel('Copy reset link').inputValue();
    expect(skippedResetURL).toMatch(/\/reset\/password#/);
    await resetResult.getByRole('button', { name: 'Done' }).click();

    const finalMessages = await fakeMail.smtpMessages();
    expect(finalMessages).toHaveLength(4);
    expect(finalMessages.some((msg) => decodeQuotedPrintable(msg.data).includes(skippedResetURL))).toBe(false);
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
    const renewResp = page.waitForResponse(
      (res) => res.request().method() === 'POST' && /\/api\/v1\/admin\/invites\/[^/]+\/renew$/.test(new URL(res.url()).pathname),
    );
    await invite.getByRole('button', { name: 'New link' }).tap();
    expect((await renewResp).status()).toBe(201);
    const result = page.getByTestId('invite-link-result');
    await expect(result.getByLabel('Copy invite link')).toHaveValue(/\/invite#/);
    await result.getByRole('button', { name: 'Done' }).tap();
    await expect(result).toHaveCount(0);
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
