/** @jest-environment node */
import {
  MAIL_CACHED_ACCOUNTS_KEY,
  MAIL_CACHED_FOLDERS_KEY,
  MAIL_CACHED_VIEWS_KEY,
} from '../../mail/domain';
import { createTombstoneFenceRegistry } from '../core/tombstone-fence';
import {
  createMailWriteEpochTracker,
  isMailMessageFenced,
  resolveConversationFoldersWithFence,
} from './mail-write-epoch';

describe('MailWriteEpochTracker & parent-aware Mail fence evaluation (#1782)', () => {
  it('tracks bounded write-order epochs across messages, safe HTML, threads, folders, accounts, and metadata keys', () => {
    const tracker = createMailWriteEpochTracker({
      maxMessageEntries: 3,
      maxSafeHtmlEntries: 2,
      maxThreadEntries: 2,
      maxFolderEntries: 2,
      maxAccountEntries: 2,
      maxMetadataEntries: 2,
    });

    // Messages
    tracker.recordMessageCommitted('msg_1', 10);
    expect(tracker.getMessageCommittedToken('msg_1')).toBe(10);
    expect(tracker.isMessageStale('msg_1', 9)).toBe(true);
    expect(tracker.isMessageStale('msg_1', 10)).toBe(false);
    expect(tracker.isMessageStale('msg_1', 11)).toBe(false);
    // Never downgrades an existing higher committed token.
    tracker.recordMessageCommitted('msg_1', 5);
    expect(tracker.getMessageCommittedToken('msg_1')).toBe(10);

    // Safe HTML is tracked independently from message metadata epochs.
    tracker.recordSafeHtmlCommitted('msg_1', 20);
    expect(tracker.isSafeHtmlStale('msg_1', 19)).toBe(true);
    expect(tracker.isSafeHtmlStale('msg_1', 20)).toBe(false);
    expect(tracker.isMessageStale('msg_1', 15)).toBe(false);

    // Threads, folders, accounts, metadata
    tracker.recordThreadCommitted('thr_1', 12);
    expect(tracker.isThreadStale('thr_1', 11)).toBe(true);
    expect(tracker.isThreadStale('thr_1', 12)).toBe(false);

    tracker.recordFolderCommitted('fld_inbox', 14);
    expect(tracker.isFolderStale('fld_inbox', 13)).toBe(true);
    expect(tracker.isFolderStale('fld_inbox', 14)).toBe(false);

    tracker.recordAccountCommitted('acc_1', 16);
    expect(tracker.isAccountStale('acc_1', 15)).toBe(true);
    expect(tracker.isAccountStale('acc_1', 16)).toBe(false);

    tracker.recordMetadataCommitted(MAIL_CACHED_ACCOUNTS_KEY, 18);
    expect(tracker.isMetadataStale(MAIL_CACHED_ACCOUNTS_KEY, 17)).toBe(true);
    expect(tracker.isMetadataStale(MAIL_CACHED_ACCOUNTS_KEY, 18)).toBe(false);
    expect(tracker.isMetadataStale(MAIL_CACHED_FOLDERS_KEY, 17)).toBe(false);

    // Overflowing bounded caps establishes monotonic evicted-floor watermarks.
    tracker.recordMessagesCommitted(['msg_2', 'msg_3', 'msg_4'], 15);
    expect(tracker.sizes().messages).toBe(3);
    // `msg_1` (token 10) was evicted -> evictedFloorToken = 10.
    expect(tracker.getMessageCommittedToken('msg_1')).toBeUndefined();
    expect(tracker.isMessageStale('msg_1', 9)).toBe(true);
    expect(tracker.isMessageStale('msg_unseen', 9)).toBe(true);
    expect(tracker.isMessageStale('msg_unseen', 10)).toBe(false);
    expect(tracker.isMessageStale('msg_unseen', 15)).toBe(false);

    // Overflow metadata map as well.
    tracker.recordMetadataCommitted(MAIL_CACHED_FOLDERS_KEY, 19);
    tracker.recordMetadataCommitted(MAIL_CACHED_VIEWS_KEY, 20);
    expect(tracker.sizes().metadata).toBe(2);
    expect(tracker.isMetadataStale(MAIL_CACHED_ACCOUNTS_KEY, 17)).toBe(true);
    expect(tracker.isMetadataStale(MAIL_CACHED_ACCOUNTS_KEY, 18)).toBe(false);

    // `clear()` resets all maps and evicted floors cleanly.
    tracker.clear();
    expect(tracker.sizes()).toEqual({
      messages: 0,
      safeHtml: 0,
      threads: 0,
      folders: 0,
      accounts: 0,
      metadata: 0,
    });
    expect(tracker.isMessageStale('msg_unseen', 1)).toBe(false);
    expect(tracker.isMetadataStale(MAIL_CACHED_ACCOUNTS_KEY, 1)).toBe(false);
  });

  it('isolates epoch state per tracker instance (ADR-0036)', () => {
    const trackerA = createMailWriteEpochTracker();
    const trackerB = createMailWriteEpochTracker();

    trackerA.recordMessageCommitted('msg_1', 50);
    trackerA.recordAccountCommitted('acc_1', 50);

    expect(trackerA.isMessageStale('msg_1', 49)).toBe(true);
    expect(trackerB.isMessageStale('msg_1', 49)).toBe(false);
    expect(trackerB.isAccountStale('acc_1', 49)).toBe(false);
  });

  it('evaluates parent-aware Mail message fences across message, thread, folder, and account IDs', () => {
    const fences = createTombstoneFenceRegistry();
    const beforeToken = fences.captureFetchToken();

    expect(
      isMailMessageFenced(
        fences,
        {
          messageId: 'msg_1',
          threadId: 'thr_1',
          folderId: 'fld_inbox',
          accountId: 'acc_1',
        },
        beforeToken,
      ),
    ).toBe(false);

    // Fence folder only -> parent-aware check catches the message without per-message fencing.
    fences.fenceId('mail', 'fld_inbox');
    expect(
      isMailMessageFenced(
        fences,
        {
          messageId: 'msg_1',
          threadId: 'thr_1',
          folderId: 'fld_inbox',
          accountId: 'acc_1',
        },
        beforeToken,
      ),
    ).toBe(true);
    expect(
      isMailMessageFenced(
        fences,
        {
          messageId: 'msg_1',
          threadId: 'thr_1',
          folderId: 'fld_archive',
          extraFolderIds: ['fld_inbox'],
          accountId: 'acc_1',
        },
        beforeToken,
      ),
    ).toBe(true);
    // Unrelated folder stays unfenced.
    expect(
      isMailMessageFenced(
        fences,
        {
          messageId: 'msg_2',
          threadId: 'thr_2',
          folderId: 'fld_archive',
          accountId: 'acc_1',
        },
        beforeToken,
      ),
    ).toBe(false);

    // Post-fence token passes through cleanly.
    const afterFolderFence = fences.captureFetchToken();
    expect(
      isMailMessageFenced(
        fences,
        {
          messageId: 'msg_1',
          threadId: 'thr_1',
          folderId: 'fld_inbox',
          accountId: 'acc_1',
        },
        afterFolderFence,
      ),
    ).toBe(false);

    // Thread and account fences also block child messages.
    fences.fenceId('mail', 'thr_1');
    expect(
      isMailMessageFenced(
        fences,
        { messageId: 'msg_1', threadId: 'thr_1', folderId: 'fld_archive', accountId: 'acc_1' },
        afterFolderFence,
      ),
    ).toBe(true);

    const afterThreadFence = fences.captureFetchToken();
    fences.fenceId('mail', 'acc_1');
    expect(
      isMailMessageFenced(
        fences,
        { messageId: 'msg_9', threadId: 'thr_9', folderId: 'fld_archive', accountId: 'acc_1' },
        afterThreadFence,
      ),
    ).toBe(true);
  });

  it('enforces all three multi-folder conversation upsert survival rules', () => {
    const fences = createTombstoneFenceRegistry();
    const t0 = fences.captureFetchToken();

    fences.fenceId('mail', 'fld_deleted');

    // Rule 1: strip fenced folder from incoming links and promote primaryFolderId.
    const promoted = resolveConversationFoldersWithFence(
      fences,
      {
        threadId: 'thr_multi',
        accountId: 'acc_1',
        primaryFolderId: 'fld_deleted',
        folderIds: ['fld_deleted', 'fld_archive', 'fld_work'],
      },
      t0,
    );
    expect(promoted).toEqual({
      keep: true,
      hasFolderUpdate: true,
      forcePrimaryFolderUpdate: true,
      primaryFolderId: 'fld_archive',
      folderIds: ['fld_archive', 'fld_work'],
      strippedFolderIds: ['fld_deleted'],
    });

    // Rule 1 with mergeFolderIds: strips fenced folder across both existing and incoming links.
    const merged = resolveConversationFoldersWithFence(
      fences,
      {
        threadId: 'thr_merge',
        accountId: 'acc_1',
        primaryFolderId: 'fld_deleted',
        folderIds: ['fld_deleted'],
        mergeFolderIds: true,
        existingPrimaryFolderId: 'fld_deleted',
        existingFolderIds: ['fld_deleted', 'fld_inbox'],
      },
      t0,
    );
    expect(merged).toEqual({
      keep: true,
      hasFolderUpdate: true,
      forcePrimaryFolderUpdate: true,
      primaryFolderId: 'fld_inbox',
      folderIds: ['fld_inbox'],
      strippedFolderIds: ['fld_deleted'],
    });

    // Rule 2a: carried folders and zero unfenced folders remain -> skip.
    expect(
      resolveConversationFoldersWithFence(
        fences,
        {
          threadId: 'thr_only_deleted',
          accountId: 'acc_1',
          primaryFolderId: 'fld_deleted',
          folderIds: ['fld_deleted'],
        },
        t0,
      ),
    ).toEqual({ keep: false, reason: 'all_folders_fenced' });

    // Rule 3: folderless Mail View row (primaryFolderId = '', folderIds = []) is ALWAYS kept
    // even when a folder is fenced, unless thread_id or account_id is fenced.
    expect(
      resolveConversationFoldersWithFence(
        fences,
        {
          threadId: 'thr_view_only',
          accountId: 'acc_1',
          primaryFolderId: '',
          folderIds: [],
        },
        t0,
      ),
    ).toEqual({
      keep: true,
      hasFolderUpdate: true,
      forcePrimaryFolderUpdate: false,
      primaryFolderId: '',
      folderIds: [],
      strippedFolderIds: [],
    });

    // Rule 2b: thread_id or account_id fenced -> skip even folderless Mail View rows.
    fences.fenceId('mail', 'thr_view_only');
    expect(
      resolveConversationFoldersWithFence(
        fences,
        {
          threadId: 'thr_view_only',
          accountId: 'acc_1',
          primaryFolderId: '',
          folderIds: [],
        },
        t0,
      ),
    ).toEqual({ keep: false, reason: 'thread_fenced' });

    fences.fenceId('mail', 'acc_1');
    expect(
      resolveConversationFoldersWithFence(
        fences,
        {
          threadId: 'thr_other_view',
          accountId: 'acc_1',
          primaryFolderId: '',
          folderIds: [],
        },
        t0,
      ),
    ).toEqual({ keep: false, reason: 'account_fenced' });
  });
});
