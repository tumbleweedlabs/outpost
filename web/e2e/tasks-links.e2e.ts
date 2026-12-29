import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { admin, connectLocalBridgeMailAccount, expect, post, test } from './instance';

test.use({ preSeedAdmin: true });

async function waitForRecentItem(page: Page, kind: string, id: string) {
  await expect
    .poll(() =>
      page.evaluate(
        ({ targetKind, targetID }) => {
          for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (!key?.startsWith('outpost.recent.items.')) continue;
            const raw = localStorage.getItem(key);
            if (!raw) continue;
            try {
              const items = JSON.parse(raw) as Array<{ kind?: string; id?: string }>;
              if (items.some((item) => item.kind === targetKind && item.id === targetID)) {
                return true;
              }
            } catch {
              // Ignore malformed storage entries.
            }
          }
          return false;
        },
        { targetKind: kind, targetID: id },
      ),
    )
    .toBe(true);
}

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

    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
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
    const alice = await post<{ id: string }>(
      context,
      origin,
      `/address-books/${book.id}/contacts`,
      {
        first_name: 'Alice',
        last_name: 'Mercer',
        details: [{ kind: 'EMAIL', line: -1, label: 'Work', value: 'alice@example.test' }],
      },
    );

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
    await waitForRecentItem(page, 'note', noteID);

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
    await expect(dialog.getByTestId(`task-link-event-${event.id}`)).toContainText(
      'Q2 Planning Sync',
    );

    await dialog.getByTestId('task-add-link-button').click();
    await dialog.getByTestId('task-link-kind-contact').click();
    await dialog.getByTestId('task-link-picker-input').fill('Dana');
    await expect(dialog.getByTestId('task-link-group-contact')).toContainText('Dana Whitfield');
    await dialog.getByTestId(`task-link-option-contact-${dana.id}`).click();
    await expect(dialog.getByTestId(`task-link-contact-${dana.id}`)).toContainText(
      'Dana Whitfield',
    );

    await dialog.getByTestId('task-add-link-button').click();
    await dialog.getByTestId('task-link-kind-task').click();
    await dialog.getByTestId('task-link-picker-input').fill(t2.ref);
    await expect(dialog.getByTestId('task-link-group-task')).toContainText(
      'Finalize press release',
    );
    await dialog.getByTestId(`task-link-option-task-${t2.id}`).click();
    await expect(dialog.getByTestId(`task-link-task-${t2.id}`)).toContainText(
      'Finalize press release',
    );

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
      (res) =>
        res.url().includes(`/api/v1/tasks/${t1.id}/resolve-link`) &&
        res.request().method() === 'POST',
    );
    await dialog.getByTestId(`task-link-open-task-${t2.id}`).click();
    expect((await resolveTaskPromise).ok()).toBe(true);
    await expect(dialog.getByTestId('task-dialog-ref')).toHaveText(t2.ref);
    await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Finalize press release');

    // Step back to T-01 and click the Note link -> navigates to /notes/<noteID>.
    await page.goto(`/tasks/${t1.ref}`);
    await expect(dialog).toBeVisible();
    const resolveNotePromise = page.waitForResponse(
      (res) =>
        res.url().includes(`/api/v1/tasks/${t1.id}/resolve-link`) &&
        res.request().method() === 'POST',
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
    const removeContactPatch = page.waitForResponse(
      (res) => res.url().includes(`/api/v1/tasks/${t1.id}`) && res.request().method() === 'PATCH',
    );
    await dialog.getByTestId(`task-link-remove-contact-${dana.id}`).click();
    await expect(deletedContactRow).toHaveCount(0);
    expect((await removeContactPatch).ok()).toBe(true);
    await page.reload();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('task-dialog-title')).toHaveValue('Prepare launch deck');
    await expect(dialog.getByTestId(`task-link-file-${fileID}`)).toBeVisible();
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
    const contactsBefore =
      (await (await context.request.get(`${origin}/api/v1/contacts/search?q=nobodyhere`)).json())
        .items?.length ?? 0;
    await quickAdd.fill('Email @nobodyhere about invoice');
    await quickAdd.press('Enter');
    const plainCard = inboxCol.getByTestId('task-card-T-03');
    await expect(plainCard).toBeVisible();
    await expect(plainCard.locator('.task-card-title')).toHaveText(
      'Email @nobodyhere about invoice',
    );
    await expect(plainCard.getByTestId('task-links-indicator-T-03')).toHaveCount(0);
    const contactsAfter =
      (await (await context.request.get(`${origin}/api/v1/contacts/search?q=nobodyhere`)).json())
        .items?.length ?? 0;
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
    await connectLocalBridgeMailAccount(context, origin, fakeMail, {
      name: 'Personal',
      color: '#3b82f6',
    });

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
    await expect(dialog.getByTestId('task-link-group-email')).toContainText(
      'Re: Invoice from Dana',
    );
    await dialog.getByTestId(`task-link-option-email-${msgID}`).click();
    const emailRow = dialog.getByTestId(`task-link-email-${msgID}`);
    await expect(emailRow).toContainText('Re: Invoice from Dana');

    // Click the email link -> resolve-on-click navigates to /mail and opens the message.
    const resolvePromise = page.waitForResponse(
      (res) =>
        res.url().includes(`/api/v1/tasks/${task.id}/resolve-link`) &&
        res.request().method() === 'POST',
    );
    await dialog.getByTestId(`task-link-open-email-${msgID}`).click();
    expect((await resolvePromise).ok()).toBe(true);
    await expect(page).toHaveURL(/\/mail/);
    await expect(page.getByTestId('mail-message-body')).toContainText(
      'Please review the attached invoice before Friday.',
    );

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

  test('supports Mail Add to Tasks, Undo toast, conversation header linked tasks, and scroll-to-message click-through on multi-message threads', async ({
    page,
    context,
    origin,
    fakeMail,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    await fakeMail.deliverMessage({
      from: 'Dana Whitfield <dana@example.test>',
      to: [fakeMail.username],
      subject: 'Q4 Launch Thread',
      body: 'Kickoff notes — first message in thread.',
      headers: { 'Message-ID': '<launch-msg-1@example.test>' },
      date: '2026-12-01T10:00:00Z',
    });
    await fakeMail.deliverMessage({
      from: 'Dana Whitfield <dana@example.test>',
      to: [fakeMail.username],
      subject: 'Re: Q4 Launch Thread',
      body: 'Follow-up reply — latest message in thread.',
      headers: {
        'Message-ID': '<launch-msg-2@example.test>',
        'In-Reply-To': '<launch-msg-1@example.test>',
        References: '<launch-msg-1@example.test>',
      },
      date: '2026-12-05T15:00:00Z',
    });
    await connectLocalBridgeMailAccount(context, origin, fakeMail, {
      name: 'Personal',
      color: '#3b82f6',
    });

    // Seed an existing task to link via "Add to a task…".
    const existingTask = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
      title: 'Coordinate launch sign-off',
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/mail');
    const listPane = page.getByTestId('mail-list-pane');
    await expect(listPane).toContainText('Q4 Launch Thread');
    await listPane.getByRole('button', { name: /Q4 Launch Thread/ }).click();

    const readingPane = page.getByTestId('mail-reading-pane');
    const threadMessages = readingPane.locator('details.mail-conversation-message');
    await expect(threadMessages).toHaveCount(2);

    // Mark both messages read, and identify the older (second in newest-first order) message ID.
    const olderDetails = threadMessages.nth(1);
    const olderMsgID = (await olderDetails.getAttribute('data-message-id'))!;
    expect(olderMsgID).toMatch(/^msg_/);

    // Ensure the older message is expanded so we can click its message-level Add to Tasks trigger.
    if ((await olderDetails.getAttribute('open')) === null) {
      await olderDetails.locator('summary').click();
    }
    await expect(olderDetails).toContainText('Kickoff notes — first message in thread.');

    // 1. Add to Tasks -> New task on the older message prefills Workbench quick-add with subject + email link chip.
    await olderDetails.getByTestId(`mail-message-add-to-tasks-${olderMsgID}`).click();
    await page.getByTestId('add-to-tasks-new').click();
    const floatQuickAdd = page.getByTestId('workbench-quick-add');
    await expect(floatQuickAdd).toBeVisible();
    await expect(floatQuickAdd).toBeFocused();
    await expect(floatQuickAdd).toHaveValue('Q4 Launch Thread');
    await expect(page.getByTestId(`tasks-quick-add-link-email-${olderMsgID}`)).toBeVisible();
    await floatQuickAdd.fill('Follow up on kickoff notes');
    await floatQuickAdd.press('Enter');

    // Conversation header linked-tasks list immediately shows the new task (T-02).
    const mailLinked = readingPane.getByTestId('mail-linked-tasks');
    await expect(mailLinked).toBeVisible();
    await expect(mailLinked.getByTestId('linked-task-row-T-02')).toContainText(
      'Follow up on kickoff notes',
    );

    // 2. Conversation toolbar Add to Tasks -> Add to a task… + Undo removes link cleanly.
    await readingPane.getByTestId('mail-add-to-tasks').click();
    await page.getByTestId('add-to-tasks-existing').click();
    const pickerDialog = page.getByTestId('add-to-task-dialog');
    await expect(pickerDialog).toBeVisible();
    await pickerDialog.getByTestId('add-to-task-search-input').fill(existingTask.ref);
    await pickerDialog.getByTestId(`add-to-task-option-${existingTask.ref}`).click();
    await expect(pickerDialog).toBeHidden();

    const toast = page.getByTestId('toast').filter({ hasText: `Linked to ${existingTask.ref}` });
    await expect(toast).toBeVisible();
    await expect(mailLinked.getByTestId(`linked-task-row-${existingTask.ref}`)).toBeVisible();

    await toast.getByRole('button', { name: 'Undo' }).click();
    await expect(mailLinked.getByTestId(`linked-task-row-${existingTask.ref}`)).toHaveCount(0);

    // 3. Live check-off + Undo and click-to-open Task dialog over Mail without navigating away.
    const checkBox = mailLinked.getByTestId('linked-task-row-T-02').getByTestId('task-check-T-02');
    await checkBox.click();
    await expect(mailLinked.getByTestId('linked-task-row-T-02')).toHaveAttribute(
      'data-done',
      'true',
    );
    const checkToast = page.getByTestId('toast').filter({ hasText: 'Checked off T-02' });
    await expect(checkToast).toBeVisible();
    await checkToast.getByRole('button', { name: 'Undo' }).click();
    await expect(mailLinked.getByTestId('linked-task-row-T-02')).not.toHaveAttribute(
      'data-done',
      'true',
    );

    await mailLinked.getByTestId('linked-task-open-T-02').click();
    const taskDialog = page.getByTestId('task-dialog');
    await expect(taskDialog).toBeVisible();
    await expect(page).toHaveURL(/\/mail/);
    await expect(taskDialog.getByTestId('task-dialog-ref')).toHaveText('T-02');
    await taskDialog.getByTestId('task-dialog-close').click();
    await expect(taskDialog).toBeHidden();

    // 4. Mark the older message read so it would normally stay collapsed on open.
    const markReadRes = await context.request.patch(
      `${origin}/api/v1/mail/messages/${olderMsgID}`,
      {
        headers: { Origin: origin },
        data: { is_read: true },
      },
    );
    expect(markReadRes.ok()).toBe(true);

    // Navigate to /tasks/T-02 and click the email link -> opens the conversation with the older message expanded & focused.
    await page.goto('/tasks/T-02');
    await expect(taskDialog).toBeVisible();
    await taskDialog.getByTestId(`task-link-open-email-${olderMsgID}`).click();
    await expect(page).toHaveURL(/\/mail/);

    const focusedOlder = page.locator(
      `details.mail-conversation-message[data-message-id="${olderMsgID}"]`,
    );
    await expect(focusedOlder).toBeVisible();
    await expect(focusedOlder).toHaveAttribute('data-focused-message', 'true');
    await expect(focusedOlder).toHaveAttribute('open', '');
    await expect(focusedOlder).toContainText('Kickoff notes — first message in thread.');
  });
});

test.describe('Cross-Pillar Add to Tasks & two-way linked tasks across Calendar, Birthdays, Notes, Drive & Contacts', () => {
  test.use({ driveSeed: admin });

  test('supports Add to Tasks (New task + Add to a task… + Undo) and live LinkedTasksList across Notes, Drive, Calendar events, Birthdays & Contacts', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const userRoot = join(dataDir, 'storage', 'users', 'drive-smoke');
    await mkdir(join(userRoot, 'Notes'), { recursive: true });
    await mkdir(join(userRoot, 'Docs'), { recursive: true });
    await writeFile(
      join(userRoot, 'Notes', 'Roadmap.md'),
      '# Roadmap\n\nCross-pillar tasks roadmap notes.\n',
    );
    await writeFile(
      join(userRoot, 'Docs', 'q3-forecast.txt'),
      'Q3 revenue forecast and assumptions.\n',
    );

    await post(context, origin, '/auth/login', {
      identifier: admin.email,
      password: admin.password,
    });
    await post(context, origin, '/drive/rescan');

    // Wait for seeded Note and Drive file indexing.
    let noteID = '';
    await expect
      .poll(async () => {
        const res = await context.request.get(`${origin}/api/v1/search?q=Roadmap&kinds=note`);
        if (!res.ok()) return '';
        const body = await res.json();
        noteID = body.notes?.[0]?.id ?? '';
        return noteID;
      })
      .not.toBe('');

    let fileID = '';
    await expect
      .poll(async () => {
        const res = await context.request.get(`${origin}/api/v1/search?q=q3-forecast&kinds=file`);
        if (!res.ok()) return '';
        const body = await res.json();
        fileID = body.drive?.[0]?.id ?? '';
        return fileID;
      })
      .not.toBe('');

    // Seed a Calendar event and a Contact with a birthday.
    const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
    const icalendar = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Test//EN',
      'BEGIN:VEVENT',
      'UID:quarterly-review-597@example.test',
      'DTSTAMP:20261206T000000Z',
      'DTSTART:20261215T170000Z',
      'DTEND:20261215T180000Z',
      'SUMMARY:Quarterly Review',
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
      details: [
        { kind: 'EMAIL', line: -1, label: 'Work', value: 'dana@example.test' },
        { kind: 'BDAY', line: -1, label: '', value: '--1216' },
      ],
    });

    // Pin calendar timezone to UTC so "today" and Dec 15–16 calendar dates are deterministic.
    const prefsRes = await context.request.get(`${origin}/api/v1/me/preferences`);
    const todayUTC = new Date().toISOString().slice(0, 10);
    await expect(
      await context.request.patch(`${origin}/api/v1/me/preferences`, {
        headers: { Origin: origin, 'If-Match': prefsRes.headers().etag! },
        data: { calendar_timezone: 'UTC' },
      }),
    ).toBeOK();

    // Seed Today task (T-01), Recent task (T-02), and Archived task (T-03).
    const todayTask = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
      title: 'Daily triage',
      due_date: todayUTC,
    });
    const recentTask = await post<{ id: string; ref: string }>(context, origin, '/tasks', {
      title: 'Quarterly deck review',
    });
    const archivedTask = await post<{ id: string; ref: string; etag: string }>(
      context,
      origin,
      '/tasks',
      {
        title: 'Archived legacy task',
      },
    );
    const archiveRes = await context.request.post(
      `${origin}/api/v1/tasks/${archivedTask.id}/archive`,
      {
        headers: { Origin: origin, 'If-Match': archivedTask.etag },
      },
    );
    expect(archiveRes.ok()).toBe(true);

    await page.setViewportSize({ width: 1440, height: 900 });

    // Open T-02 once and wait for its details to load and record into recent-items.ts before leaving.
    await page.goto(`/tasks/${recentTask.ref}`);
    const taskDialog = page.getByTestId('task-dialog');
    await expect(taskDialog).toBeVisible();
    await expect(taskDialog.getByTestId('task-dialog-title')).toHaveValue('Quarterly deck review');
    await waitForRecentItem(page, 'task', recentTask.id);

    // 1. NOTES: Add to Tasks -> New task, Add to a task… (Today + Recent empty state, excludes Archived, Undo), live LinkedTasksList.
    await page.goto(`/notes/${noteID}`);
    await expect(page.locator('.cm-content')).toContainText('Cross-pillar tasks roadmap notes.');

    await page.getByTestId('notes-add-to-tasks').click();
    await page.getByTestId('add-to-tasks-new').click();
    const floatInput = page.getByTestId('workbench-quick-add');
    await expect(floatInput).toBeVisible();
    await expect(floatInput).toBeFocused();
    await expect(floatInput).toHaveValue('Roadmap');
    await expect(page.getByTestId(`tasks-quick-add-link-note-${noteID}`)).toBeVisible();
    await floatInput.press('Enter');
    await expect(floatInput).toHaveValue('');
    await page.getByTestId('workbench-close').click();
    await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);

    // Open Note info popover and verify linked task appears next to related notes.
    await page.getByRole('button', { name: 'Note info' }).click();
    const noteInfo = page.getByTestId('note-info');
    const noteLinked = noteInfo.getByTestId('note-linked-tasks');
    await expect(noteLinked.getByTestId('linked-task-row-T-04')).toContainText('Roadmap');

    // Check off T-04 live from Note info, then undo (clicking Undo on the toast closes the popover, so reopen Note info to verify).
    await noteLinked.getByTestId('linked-task-row-T-04').getByTestId('task-check-T-04').click();
    await expect(noteLinked.getByTestId('linked-task-row-T-04')).toHaveAttribute(
      'data-done',
      'true',
    );
    const noteUndoToast = page.getByTestId('toast').filter({ hasText: 'Checked off T-04' });
    await expect(noteUndoToast).toBeVisible();
    await noteUndoToast.getByRole('button', { name: 'Undo' }).click();

    await expect(noteInfo).toBeHidden();
    await page.getByRole('button', { name: 'Note info' }).click();
    await expect(noteInfo).toBeVisible();
    await expect(noteLinked.getByTestId('linked-task-row-T-04')).not.toHaveAttribute(
      'data-done',
      'true',
    );

    // Click T-04 to open Task dialog over Notes without navigating away.
    await noteLinked.getByTestId('linked-task-open-T-04').click();
    await expect(taskDialog).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/notes/${noteID}$`));
    await expect(taskDialog.getByTestId(`task-link-note-${noteID}`)).toContainText('Roadmap');
    await taskDialog.getByTestId('task-dialog-close').click();
    await expect(taskDialog).toBeHidden();

    // Notes Add to a task…: verify Today + Recently opened groups and archived task exclusion, plus Undo.
    await page.getByTestId('notes-add-to-tasks').click();
    await page.getByTestId('add-to-tasks-existing').click();
    const picker = page.getByTestId('add-to-task-dialog');
    await expect(picker).toBeVisible();
    await expect(picker.getByTestId('add-to-task-group-today')).toContainText(todayTask.ref);
    await expect(picker.getByTestId('add-to-task-group-recent')).toContainText(recentTask.ref);
    await expect(picker).not.toContainText('Archived legacy task');
    await picker.getByTestId(`add-to-task-option-${recentTask.ref}`).click();
    await expect(picker).toBeHidden();

    const linkToast = page.getByTestId('toast').filter({ hasText: `Linked to ${recentTask.ref}` });
    await expect(linkToast).toBeVisible();
    const undoLinkPatch = page.waitForResponse(
      (res) =>
        res.url().includes(`/api/v1/tasks/${recentTask.id}`) && res.request().method() === 'PATCH',
    );
    await linkToast.getByRole('button', { name: 'Undo' }).click();
    expect((await undoLinkPatch).ok()).toBe(true);

    await page.getByRole('button', { name: 'Note info' }).click();
    await expect(
      page.getByTestId('note-linked-tasks').getByTestId('linked-task-row-T-04'),
    ).toBeVisible();
    await expect(
      page.getByTestId('note-linked-tasks').getByTestId(`linked-task-row-${recentTask.ref}`),
    ).toHaveCount(0);
    await page.keyboard.press('Escape');

    // 2. DRIVE: File context/row menu Add to a task…, Details aside LinkedTasksList, and Lightbox Add to Tasks + Details.
    await page.goto('/drive');
    await page.getByTestId('drive-folder-tree').getByRole('link', { name: 'Docs' }).click();
    await expect(page.getByText('q3-forecast.txt')).toBeVisible();

    const fileRow = page.getByRole('row', { name: /q3-forecast\.txt/ });
    await fileRow.click({ button: 'right' });
    await page.getByTestId('drive-menu-add-to-tasks-existing').click();
    await expect(picker).toBeVisible();
    await picker.getByTestId(`add-to-task-option-${todayTask.ref}`).click();
    await expect(picker).toBeHidden();
    await expect(
      page.getByTestId('toast').filter({ hasText: `Linked to ${todayTask.ref}` }),
    ).toBeVisible();

    // Open Drive Details aside and verify LinkedTasksList shows T-01 and opens dialog over Drive.
    await fileRow.getByRole('cell').nth(1).click();
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    const driveDetailsLinked = page.getByTestId('drive-details-linked-tasks');
    await expect(driveDetailsLinked.getByTestId(`linked-task-row-${todayTask.ref}`)).toContainText(
      'Daily triage',
    );

    // Open Drive Lightbox -> verify Details aside shows T-01, live check-off + Undo works inside Lightbox,
    // Add to a task… + Undo works inside Lightbox, then click Lightbox Add to Tasks -> New task.
    await fileRow.getByRole('cell').nth(1).dblclick();
    const lightbox = page.getByTestId('drive-lightbox');
    await expect(lightbox).toBeVisible();
    await lightbox.getByRole('button', { name: 'Details', exact: true }).click();
    const lightboxLinked = lightbox.getByTestId('drive-lightbox-linked-tasks');
    await expect(lightboxLinked.getByTestId(`linked-task-row-${todayTask.ref}`)).toBeVisible();

    // Live check-off + Undo inside Lightbox top-layer notice.
    await lightboxLinked
      .getByTestId(`linked-task-row-${todayTask.ref}`)
      .getByTestId(`task-check-${todayTask.ref}`)
      .click();
    await expect(lightboxLinked.getByTestId(`linked-task-row-${todayTask.ref}`)).toHaveAttribute(
      'data-done',
      'true',
    );
    const lightboxNotice = lightbox.getByTestId('drive-lightbox-task-notice');
    await expect(lightboxNotice).toContainText(`Checked off ${todayTask.ref}`);
    await lightboxNotice.getByRole('button', { name: 'Undo' }).click();
    await expect(
      lightboxLinked.getByTestId(`linked-task-row-${todayTask.ref}`),
    ).not.toHaveAttribute('data-done', 'true');

    // Add to a task… + Undo inside Lightbox top-layer notice.
    await lightbox.getByTestId('drive-lightbox-add-to-tasks').click();
    await lightbox.getByTestId('add-to-tasks-existing').click();
    await expect(picker).toBeVisible();
    await picker.getByTestId(`add-to-task-option-${recentTask.ref}`).click();
    await expect(picker).toBeHidden();
    await expect(lightboxLinked.getByTestId(`linked-task-row-${recentTask.ref}`)).toBeVisible();
    await expect(lightboxNotice).toContainText(`Linked to ${recentTask.ref}`);
    await lightboxNotice.getByRole('button', { name: 'Undo' }).click();
    await expect(lightboxLinked.getByTestId(`linked-task-row-${recentTask.ref}`)).toHaveCount(0);

    await lightbox.getByTestId('drive-lightbox-add-to-tasks').click();
    await lightbox.getByTestId('add-to-tasks-new').click();
    await expect(lightbox).toBeHidden();
    await expect(floatInput).toBeVisible();
    await expect(floatInput).toHaveValue('q3-forecast.txt');
    await expect(page.getByTestId(`tasks-quick-add-link-file-${fileID}`)).toBeVisible();
    await floatInput.press('Enter');
    await expect(floatInput).toHaveValue('');
    await page.getByTestId('workbench-close').click();
    await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);
    await expect(driveDetailsLinked.getByTestId('linked-task-row-T-05')).toContainText(
      'q3-forecast.txt',
    );

    // 3. CALENDAR: Event popover & Birthday popover Add to Tasks + LinkedTasksList.
    await page.goto('/calendar?view=agenda&date=2026-12-15');
    await page.getByRole('button', { name: 'Quarterly Review', exact: true }).click();
    const eventPopover = page.getByTestId('calendar-event-popover');
    await expect(eventPopover).toBeVisible();
    await eventPopover.getByTestId('calendar-event-add-to-tasks').click();
    await page.getByTestId('add-to-tasks-new').click();
    await expect(floatInput).toBeVisible();
    await expect(floatInput).toHaveValue('Quarterly Review');
    await expect(page.getByTestId(`tasks-quick-add-link-event-${event.id}`)).toBeVisible();
    await floatInput.fill('Prepare quarterly review slides');
    await floatInput.press('Enter');
    await expect(floatInput).toHaveValue('');
    await page.getByTestId('workbench-close').click();
    await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);

    // Reopen event popover -> verify linked task appears and opens dialog over Calendar.
    await page.getByRole('button', { name: 'Quarterly Review', exact: true }).click();
    const eventLinked = eventPopover.getByTestId('calendar-event-linked-tasks');
    await expect(eventLinked.getByTestId('linked-task-row-T-06')).toContainText(
      'Prepare quarterly review slides',
    );
    await eventLinked.getByTestId('linked-task-open-T-06').click();
    await expect(taskDialog).toBeVisible();
    await expect(page).toHaveURL(/\/calendar/);
    await taskDialog.getByTestId('task-dialog-close').click();
    await expect(taskDialog).toBeHidden();

    // Birthday popover -> Add to Tasks -> New task links to the Contact (not Waiting On) and shows on Birthday popover.
    const birthdayBtn = page.getByRole('button', {
      name: 'Dana Whitfield’s birthday',
      exact: true,
    });
    await expect(birthdayBtn).toBeVisible();
    await birthdayBtn.click();
    const birthdayPopover = page.getByTestId('calendar-birthday-popover');
    await expect(birthdayPopover).toBeVisible();
    await birthdayPopover.getByTestId('calendar-birthday-add-to-tasks').click();
    await page.getByTestId('add-to-tasks-new').click();
    await expect(floatInput).toBeVisible();
    await expect(floatInput).toHaveValue(/Dana Whitfield.*birthday/);
    await expect(page.getByTestId(`tasks-quick-add-link-contact-${dana.id}`)).toBeVisible();
    await floatInput.fill('Buy birthday gift for Dana');
    await floatInput.press('Enter');
    await expect(floatInput).toHaveValue('');
    await page.getByTestId('workbench-close').click();
    await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);

    await birthdayBtn.click();
    await expect(
      birthdayPopover
        .getByTestId('calendar-birthday-linked-tasks')
        .getByTestId('linked-task-row-T-07'),
    ).toContainText('Buy birthday gift for Dana');
    await page.keyboard.press('Escape');

    // 4. CONTACTS: New task prefills "Waiting on @Name" + Waiting On section, Add to a task… links Contact.
    await page.goto(`/contacts?contact=${dana.id}`);
    await expect(page.getByRole('heading', { name: 'Dana Whitfield', exact: true })).toBeVisible();

    await page.getByTestId('contact-add-to-tasks').click();
    await page.getByTestId('add-to-tasks-new').click();
    await expect(floatInput).toBeVisible();
    await expect(floatInput).toHaveValue('Waiting on @Dana Whitfield');
    await expect(page.getByTestId(`tasks-quick-add-waiting-contact-${dana.id}`)).toBeVisible();
    await floatInput.press('Enter');
    await expect(floatInput).toHaveValue('');
    await page.getByTestId('workbench-close').click();
    await expect(page.getByTestId('workbench-drawer')).toHaveCount(0);

    const contactTasks = page.getByTestId('contact-linked-tasks');
    const waitingGroup = contactTasks.getByTestId('contact-waiting-on-tasks');
    await expect(waitingGroup).toBeVisible();
    await expect(waitingGroup.getByTestId('linked-task-row-T-08')).toContainText(
      'Waiting on Dana Whitfield',
    );

    // Add to a task… on Contact adds Contact as a link in Linked tasks group.
    await page.getByTestId('contact-add-to-tasks').click();
    await page.getByTestId('add-to-tasks-existing').click();
    await expect(picker).toBeVisible();
    await picker.getByTestId(`add-to-task-option-${todayTask.ref}`).click();
    await expect(picker).toBeHidden();

    const linkedGroup = contactTasks.getByTestId('linked-tasks-list');
    await expect(linkedGroup.getByTestId(`linked-task-row-${todayTask.ref}`)).toContainText(
      'Daily triage',
    );
    await expect(linkedGroup.getByTestId('linked-task-row-T-07')).toContainText(
      'Buy birthday gift for Dana',
    );

    // Clicking the Waiting On task opens TaskDialogHost over Contacts without navigating away.
    await waitingGroup.getByTestId('linked-task-open-T-08').click();
    await expect(taskDialog).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/contacts\\?contact=${dana.id}$`));
    await expect(taskDialog.getByTestId('task-dialog-title')).toHaveValue(
      'Waiting on Dana Whitfield',
    );
    await taskDialog.getByTestId('task-dialog-close').click();
    await expect(taskDialog).toBeHidden();
  });
});
