import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { admin, connectLocalBridgeMailAccount, expect, post, test } from './instance';

test.describe('Tasks Links picker, recent items, In Trash/Deleted chips & quick-add @/[[', () => {
  test.use({ driveSeed: admin });

  test('supports + Add link search, kind filters, recent items empty state, Browse Drive, resolve-on-click, In Trash/Deleted chips, and quick-add @contact / [[link]] chips', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const userRoot = join(dataDir, 'storage', 'users', 'drive-smoke');
    await mkdir(join(userRoot, 'Notes'), { recursive: true });
    await mkdir(join(userRoot, 'Docs'), { recursive: true });
    await writeFile(
      join(userRoot, 'Notes', 'Launch Plan.md'),
      '# Launch Plan\n\nCross-pillar release plan for Tasks links.\n',
    );
    await writeFile(
      join(userRoot, 'Docs', 'budget-report.txt'),
      'Q2 budget numbers and line items.\n',
    );

    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    // Wait for Drive/Notes indexing after rescan so both seeded items are searchable.
    let noteID = '';
    await expect
      .poll(async () => {
        const res = await context.request.get(`${origin}/api/v1/search?q=Launch&kinds=note`);
        if (!res.ok()) return '';
        const body = await res.json();
        noteID = body.notes?.[0]?.id ?? '';
        return noteID;
      })
      .not.toBe('');

    let fileID = '';
    await expect
      .poll(async () => {
        const res = await context.request.get(`${origin}/api/v1/search?q=budget-report&kinds=file`);
        if (!res.ok()) return '';
        const body = await res.json();
        fileID = body.drive?.[0]?.id ?? '';
        return fileID;
      })
      .not.toBe('');

    // Seed a Calendar event and two Contacts.
    const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
    const icalendar = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Test//EN',
      'BEGIN:VEVENT',
      'UID:q2-planning-sync@example.test',
      'DTSTAMP:20261206T000000Z',
      'DTSTART:20261215T160000Z',
      'DTEND:20261215T170000Z',
      'SUMMARY:Q2 Planning Sync',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n');
    const event = await post<{ id: string }>(context, origin, '/calendar/events', {
      calendar_id: calendar.id,
      icalendar,
    });

    const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'Team' });
    const dana = await post<{ id: string }>(context, origin, `/address-books/${book.id}/contacts`, {
      first_name: 'Dana',
      last_name: 'Whitfield',
      details: [{ kind: 'EMAIL', line: -1, label: 'Work', value: 'dana@example.test' }],
    });
    const alice = await post<{ id: string }>(context, origin, `/address-books/${book.id}/contacts`, {
      first_name: 'Alice',
      last_name: 'Mercer',
      details: [{ kind: 'EMAIL', line: -1, label: 'Work', value: 'alice@example.test' }],
    });

    // Seed two Tasks so we can test Task-to-Task links and resolve-on-click in-place navigation.
    const t1 = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
      title: 'Prepare launch deck',
    });
    const t2 = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
      title: 'Finalize press release',
    });

    await page.setViewportSize({ width: 1440, height: 900 });

    // 1. Open the Note first so localStorage MRU (recent-items.ts) records it across Pillars.
    await page.goto(`/notes/${noteID}`);
    await expect(page.locator('.cm-content')).toContainText('Cross-pillar release plan');

    // 2. Navigate to Tasks and open T-01 in the Task dialog.
    await page.goto('/tasks');
    const inboxCol = page.getByTestId('tasks-column-inbox');
    const card1 = inboxCol.getByTestId(`task-card-${t1.ref}`);
    await expect(card1).toBeVisible();
    await card1.dblclick();

    const dialog = page.getByTestId('task-dialog');
    await expect(dialog).toBeVisible();

    // 3. Click + Add link -> verify empty state shows "Recently opened" with Launch Plan.
    await dialog.getByTestId('task-add-link-button').click();
    const picker = dialog.getByTestId('task-link-picker');
    await expect(picker).toBeVisible();
    const recentList = picker.getByTestId('task-link-recent-list');
    await expect(recentList).toBeVisible();
    await expect(recentList).toContainText('Launch Plan');

    // Pick Launch Plan from recent items.
    await picker.getByTestId(`task-link-option-note-${noteID}`).click();
    await expect(dialog.getByTestId(`task-link-note-${noteID}`)).toContainText('Launch Plan');

    // 4. Open + Add link -> search & kind filter pills (Calendar event, Contact, Task).
    await dialog.getByTestId('task-add-link-button').click();
    await dialog.getByTestId('task-link-kind-event').click();
    await dialog.getByTestId('task-link-picker-input').fill('Q2 Planning');
    await expect(dialog.getByTestId('task-link-group-event')).toContainText('Q2 Planning Sync');
    await dialog.getByTestId(`task-link-option-event-${event.id}`).click();
    await expect(dialog.getByTestId(`task-link-event-${event.id}`)).toContainText('Q2 Planning Sync');

    await dialog.getByTestId('task-add-link-button').click();
    await dialog.getByTestId('task-link-kind-contact').click();
    await dialog.getByTestId('task-link-picker-input').fill('Dana');
    await expect(dialog.getByTestId('task-link-group-contact')).toContainText('Dana Whitfield');
    await dialog.getByTestId(`task-link-option-contact-${dana.id}`).click();
    await expect(dialog.getByTestId(`task-link-contact-${dana.id}`)).toContainText('Dana Whitfield');

    await dialog.getByTestId('task-add-link-button').click();
    await dialog.getByTestId('task-link-kind-task').click();
    await dialog.getByTestId('task-link-picker-input').fill(t2.ref);
    await expect(dialog.getByTestId('task-link-group-task')).toContainText('Finalize press release');
    await dialog.getByTestId(`task-link-option-task-${t2.id}`).click();
    await expect(dialog.getByTestId(`task-link-task-${t2.id}`)).toContainText('Finalize press release');

    // 5. Open + Add link -> click "Browse Drive…", verify dismissing Browse Drive keeps Task dialog open, then pick Docs/budget-report.txt.
    await dialog.getByTestId('task-add-link-button').click();
    await dialog.getByTestId('task-link-browse-drive').click();
    const driveDialog = page.getByTestId('task-link-drive-dialog');
    await expect(driveDialog).toBeVisible();
    await driveDialog.getByRole('button', { name: 'Close Browse Drive' }).click();
    await expect(driveDialog).toBeHidden();
    await expect(dialog).toBeVisible();

    await dialog.getByTestId('task-link-browse-drive').click();
    await expect(driveDialog).toBeVisible();
    await driveDialog.getByRole('button', { name: 'Docs' }).click();
    await driveDialog.getByRole('button', { name: /budget-report\.txt/ }).click();
    await driveDialog.getByRole('button', { name: 'Link file', exact: true }).click();
    await expect(driveDialog).toBeHidden();
    await expect(dialog.getByTestId(`task-link-file-${fileID}`)).toContainText('budget-report.txt');

    // Verify Board card link indicator shows count (5 links on T-01).
    await dialog.getByTestId('task-dialog-close').click();
    await expect(dialog).toBeHidden();
    await expect(card1.getByTestId(`task-links-indicator-${t1.ref}`)).toContainText('5');

    // 6. Resolve-on-click: clicking linked Task opens T-02 in-place; clicking linked Note navigates to /notes/<id>.
    await card1.dblclick();
    await expect(dialog).toBeVisible();
    const resolveTaskPromise = page.waitForResponse(
      (res) => res.url().includes(`/api/v1/tasks/${t1.id}/resolve-link`) && res.request().method() === 'POST',
    );
    await dialog.getByTestId(`task-link-open-task-${t2.id}`).click();
    expect((await resolveTaskPromise).ok()).toBe(true);
    await expect(dialog.getByTestId('task-dialog-ref')).toHaveText(t2.ref);
    await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Finalize press release');

    // Step back to T-01 and click the Note link -> navigates to /notes/<noteID>.
    await page.goto(`/tasks/${t1.ref}`);
    await expect(dialog).toBeVisible();
    const resolveNotePromise = page.waitForResponse(
      (res) => res.url().includes(`/api/v1/tasks/${t1.id}/resolve-link`) && res.request().method() === 'POST',
    );
    await dialog.getByTestId(`task-link-open-note-${noteID}`).click();
    expect((await resolveNotePromise).ok()).toBe(true);
    await expect(page).toHaveURL(new RegExp(`/notes/${noteID}$`));

    // 7. In Trash & Deleted chips (including greyed deleted Contact per Story 76) + × removal.
    const trashFileRes = await context.request.post(`${origin}/api/v1/drive/trash`, {
      headers: { Origin: origin },
      data: { item_ids: [fileID] },
    });
    expect(trashFileRes.ok()).toBe(true);

    const contactGet = await context.request.get(`${origin}/api/v1/contacts/${dana.id}`);
    expect(contactGet.ok()).toBe(true);
    const deleteContactRes = await context.request.delete(`${origin}/api/v1/contacts/${dana.id}`, {
      headers: { Origin: origin, 'If-Match': contactGet.headers().etag! },
    });
    expect(deleteContactRes.ok()).toBe(true);

    await page.goto(`/tasks/${t1.ref}`);
    await expect(dialog).toBeVisible();

    const trashedFileRow = dialog.getByTestId(`task-link-file-${fileID}`);
    await expect(trashedFileRow).toHaveAttribute('data-status', 'in_trash');
    await expect(trashedFileRow).toContainText('In Trash');

    const deletedContactRow = dialog.getByTestId(`task-link-contact-${dana.id}`);
    await expect(deletedContactRow).toHaveAttribute('data-kind', 'contact');
    await expect(deletedContactRow).toHaveAttribute('data-status', 'deleted');
    await expect(deletedContactRow).toContainText('Dana Whitfield');
    await expect(deletedContactRow).toContainText('Deleted');
    await expect(dialog.getByTestId(`task-link-open-contact-${dana.id}`)).toHaveCount(0);

    // Remove the deleted Contact chip via × and verify it stays removed across reload.
    await dialog.getByTestId(`task-link-remove-contact-${dana.id}`).click();
    await expect(deletedContactRow).toHaveCount(0);
    await page.reload();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId(`task-link-contact-${dana.id}`)).toHaveCount(0);
    await dialog.getByTestId('task-dialog-close').click();
    await expect(dialog).toBeHidden();

    // 8. Quick-add @contact & [[link]] chips, token-only rejection, and unknown @text plain-text preservation.
    await page.keyboard.press('c');
    const quickAdd = page.getByTestId('tasks-quick-add-input');
    await expect(quickAdd).toBeVisible();

    // Token-only @Alice and [[Launch Plan]] are rejected cleanly.
    await quickAdd.fill('@Alice');
    await expect(page.getByTestId('tasks-quick-add-contact-suggestions')).toBeVisible();
    await quickAdd.press('Escape');
    await expect(page.getByTestId('tasks-quick-add-contact-suggestions')).toHaveCount(0);
    await quickAdd.press('Enter');
    await expect(page.getByTestId('tasks-quick-add-token-only')).toBeVisible();
    await expect(inboxCol.locator('.task-card')).toHaveCount(2);

    await quickAdd.fill('[[Launch Plan]]');
    await quickAdd.press('Enter');
    await expect(page.getByTestId('tasks-quick-add-token-only')).toBeVisible();
    await expect(inboxCol.locator('.task-card')).toHaveCount(2);

    // Unknown @text stays plain text and never creates a Contact.
    const contactsBefore = (await (await context.request.get(`${origin}/api/v1/contacts/search?q=nobodyhere`)).json()).items?.length ?? 0;
    await quickAdd.fill('Email @nobodyhere about invoice');
    await quickAdd.press('Enter');
    const plainCard = inboxCol.getByTestId('task-card-T-03');
    await expect(plainCard).toBeVisible();
    await expect(plainCard.locator('.task-card-title')).toHaveText('Email @nobodyhere about invoice');
    await expect(plainCard.getByTestId('task-links-indicator-T-03')).toHaveCount(0);
    const contactsAfter = (await (await context.request.get(`${origin}/api/v1/contacts/search?q=nobodyhere`)).json()).items?.length ?? 0;
    expect(contactsAfter).toBe(contactsBefore);

    // Autocomplete [[Launch Plan]] and @Alice Mercer, verify preview chips, submit, and verify persisted links.
    await quickAdd.fill('Review [[Launch');
    const linkSuggest = page.getByTestId('tasks-quick-add-link-suggestions');
    await expect(linkSuggest).toBeVisible();
    await linkSuggest.getByRole('option', { name: /Launch Plan/ }).click();
    await expect(quickAdd).toHaveValue('Review [[Launch Plan]] ');

    await quickAdd.pressSequentially('with @Ali');
    const contactSuggest = page.getByTestId('tasks-quick-add-contact-suggestions');
    await expect(contactSuggest).toBeVisible();
    await expect(contactSuggest).not.toContainText('Create');
    await contactSuggest.getByRole('option', { name: /Alice Mercer/ }).click();

    const previewChips = page.getByTestId('tasks-quick-add-chips');
    await expect(previewChips).toContainText('Launch Plan');
    await expect(previewChips).toContainText('@Alice Mercer');

    await quickAdd.press('Enter');
    const linkedCard = inboxCol.getByTestId('task-card-T-04');
    await expect(linkedCard).toBeVisible();
    await expect(linkedCard.locator('.task-card-title')).toHaveText('Review with');
    await expect(linkedCard.getByTestId('task-links-indicator-T-04')).toContainText('2');
    await quickAdd.press('Escape');

    // Open T-04 dialog and verify both links persisted cleanly.
    await linkedCard.dblclick();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId(`task-link-note-${noteID}`)).toContainText('Launch Plan');
    await expect(dialog.getByTestId(`task-link-contact-${alice.id}`)).toContainText('Alice Mercer');
  });
});

test.describe('Tasks Email links lifecycle (resolve-on-click, In Trash, Deleted snapshot)', () => {
  test('links an email via + Add link, opens it on click, shows In Trash when trashed, and shows Deleted snapshot when purged', async ({
    page,
    context,
    origin,
    fakeMail,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    await fakeMail.deliverMessage({
      from: 'Dana Whitfield <dana@example.test>',
      to: [fakeMail.username],
      subject: 'Re: Invoice from Dana',
      body: 'Please review the attached invoice before Friday.',
      headers: { 'Message-ID': '<invoice-dana-596@example.test>' },
      date: '2026-12-03T15:04:00Z',
    });
    await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal', color: '#3b82f6' });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/mail');
    await expect(page.getByText('Re: Invoice from Dana')).toBeVisible();

    // Wait for the synced email to appear in search index.
    let msgID = '';
    await expect
      .poll(async () => {
        const res = await context.request.get(`${origin}/api/v1/search?q=Invoice&kinds=email`);
        if (!res.ok()) return '';
        const body = await res.json();
        msgID = body.mail?.[0]?.id ?? '';
        return msgID;
      })
      .not.toBe('');

    const task = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
      title: 'Pay vendor invoice',
    });

    await page.goto(`/tasks/${task.ref}`);
    const dialog = page.getByTestId('task-dialog');
    await expect(dialog).toBeVisible();

    // Link the email via + Add link -> Email kind filter.
    await dialog.getByTestId('task-add-link-button').click();
    await dialog.getByTestId('task-link-kind-email').click();
    await dialog.getByTestId('task-link-picker-input').fill('Invoice');
    await expect(dialog.getByTestId('task-link-group-email')).toContainText('Re: Invoice from Dana');
    await dialog.getByTestId(`task-link-option-email-${msgID}`).click();
    const emailRow = dialog.getByTestId(`task-link-email-${msgID}`);
    await expect(emailRow).toContainText('Re: Invoice from Dana');

    // Click the email link -> resolve-on-click navigates to /mail and opens the message.
    const resolvePromise = page.waitForResponse(
      (res) => res.url().includes(`/api/v1/tasks/${task.id}/resolve-link`) && res.request().method() === 'POST',
    );
    await dialog.getByTestId(`task-link-open-email-${msgID}`).click();
    expect((await resolvePromise).ok()).toBe(true);
    await expect(page).toHaveURL(/\/mail/);
    await expect(page.getByTestId('mail-message-body')).toContainText('Please review the attached invoice before Friday.');

    // Move message to Trash -> link shows "In Trash".
    const trashRes = await context.request.post(`${origin}/api/v1/mail/messages/actions`, {
      headers: { Origin: origin },
      data: { action: 'trash', message_ids: [msgID] },
    });
    expect(trashRes.ok()).toBe(true);

    await page.goto(`/tasks/${task.ref}`);
    await expect(dialog).toBeVisible();
    const trashedLink = dialog.locator('[data-kind="email"]');
    await expect(trashedLink).toHaveAttribute('data-status', 'in_trash');
    await expect(trashedLink).toContainText('In Trash');

    // Permanently delete the trashed message -> link shows Deleted snapshot with subject, sender, and date.
    const listTrashRes = await context.request.get(`${origin}/api/v1/tasks/${task.id}`);
    expect(listTrashRes.ok()).toBe(true);
    const currentTargetID = (await listTrashRes.json()).links[0].target_id as string;
    const deleteRes = await context.request.post(`${origin}/api/v1/mail/messages/actions`, {
      headers: { Origin: origin },
      data: { action: 'delete', message_ids: [currentTargetID] },
    });
    expect(deleteRes.ok()).toBe(true);

    await page.reload();
    await expect(dialog).toBeVisible();
    const deletedLink = dialog.locator('[data-kind="email"]');
    await expect(deletedLink).toHaveAttribute('data-status', 'deleted');
    await expect(deletedLink).toContainText('Deleted');
    await expect(deletedLink).toContainText('Re: Invoice from Dana');
    await expect(deletedLink).toContainText('Dana Whitfield');
    await expect(deletedLink).toContainText(/Dec\s*3/);
  });
});
