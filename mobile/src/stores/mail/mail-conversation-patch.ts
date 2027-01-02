import type { SqliteTransaction } from '../../storage/types';
import { dedupeMailIds, parseJsonStringArray, safeJsonParse } from './mail-sqlite';

export type CachedConversationPatchRow = {
  readonly thread_id: string;
  readonly account_id: string;
  readonly primary_folder_id: string;
  readonly folder_ids_json: string;
  readonly latest_at_ms: number;
  readonly summary_json: string | null;
  readonly detail_json: string | null;
};

export type ParentConversationAfterMessageDeleteOutcome =
  | {
      readonly action: 'deleted';
      readonly deletedConversations: number;
      readonly recentItemsRemoved: number;
    }
  | {
      readonly action: 'survived';
      readonly patched: boolean;
    };

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractMessageIdFromDetailEntry(entry: unknown): string | null {
  if (typeof entry === 'string') {
    const trimmed = entry.trim();
    return trimmed || null;
  }
  if (isPlainRecord(entry) && typeof entry.id === 'string') {
    const trimmed = entry.id.trim();
    return trimmed || null;
  }
  return null;
}

function extractFolderIdFromDetailEntry(entry: unknown): string | null {
  if (isPlainRecord(entry) && typeof entry.folder_id === 'string') {
    const trimmed = entry.folder_id.trim();
    return trimmed || null;
  }
  return null;
}

function extractFiniteNumber(
  record: Readonly<Record<string, unknown>> | null,
  field: string,
): number | null {
  if (!record) {
    return null;
  }
  const value = record[field];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

async function deleteEmptyParentConversationTx(
  tx: SqliteTransaction,
  threadId: string,
): Promise<{ readonly deletedConversations: number; readonly recentItemsRemoved: number }> {
  const recentRes = await tx.run(
    `DELETE FROM recent_opened_items WHERE pillar = 'mail' AND item_id = ?`,
    [threadId],
  );
  await tx.run('DELETE FROM mail_cached_conversation_folders WHERE thread_id = ?', [threadId]);
  await tx.run('DELETE FROM mail_cached_conversation_views WHERE thread_id = ?', [threadId]);
  const convRes = await tx.run('DELETE FROM mail_cached_conversations WHERE thread_id = ?', [
    threadId,
  ]);
  return {
    deletedConversations: convRes.changes,
    recentItemsRemoved: recentRes.changes,
  };
}

async function computeNextConversationFoldersTx(
  tx: SqliteTransaction,
  convRow: CachedConversationPatchRow,
  deletedFolders: readonly string[],
  remainingDetailFolderIds: readonly string[],
  remainingCachedMessagesCount: number,
  preserveNonEmptyForUncachedSurvivors: boolean,
): Promise<{
  readonly foldersChanged: boolean;
  readonly nextPrimaryFolderId: string;
  readonly nextFolderIds: readonly string[];
}> {
  let remainingCachedFolderIds: string[] = [];
  if (remainingCachedMessagesCount > 0) {
    const folderRows = await tx.getAll<{ readonly folder_id: string }>(
      `SELECT DISTINCT folder_id
       FROM mail_cached_messages
       WHERE thread_id = ? AND folder_id <> ''
       ORDER BY folder_id ASC`,
      [convRow.thread_id],
    );
    remainingCachedFolderIds = folderRows.map((row) => row.folder_id);
  }

  let remainingSearchFolderIds: string[] = [];
  if (preserveNonEmptyForUncachedSurvivors || deletedFolders.length > 0) {
    const searchFolderRows = await tx.getAll<{ readonly folder_id: string }>(
      `SELECT DISTINCT folder_id
       FROM mail_search_items
       WHERE thread_id = ? AND folder_id <> ''
       ORDER BY folder_id ASC`,
      [convRow.thread_id],
    );
    remainingSearchFolderIds = searchFolderRows.map((row) => row.folder_id);
  }

  // Start from the conversation's current folder links so a newer list-level move
  // (e.g., Inbox -> Archive with stale detail_json) never reverts back to the old folder.
  // Remove ONLY the deleted message's folder(s), and ONLY when no remaining message uses them.
  const existingFolderIds = dedupeMailIds([
    ...parseJsonStringArray(convRow.folder_ids_json),
    convRow.primary_folder_id,
  ]);
  const remainingFolderSet = new Set<string>([
    ...remainingDetailFolderIds,
    ...remainingCachedFolderIds,
    ...remainingSearchFolderIds,
  ]);
  const foldersToRemove = new Set<string>(
    deletedFolders.filter((fid) => !remainingFolderSet.has(fid)),
  );

  let nextFolderIds = existingFolderIds.filter((fid) => !foldersToRemove.has(fid));
  if (nextFolderIds.length === 0) {
    if (remainingCachedFolderIds.length > 0) {
      nextFolderIds = dedupeMailIds(remainingCachedFolderIds);
    } else if (remainingSearchFolderIds.length > 0) {
      nextFolderIds = dedupeMailIds(remainingSearchFolderIds);
    } else if (preserveNonEmptyForUncachedSurvivors) {
      // List-only thread still has surviving uncached message(s) and no other known folder:
      // keep existing folder links rather than orphaning the surviving conversation.
      nextFolderIds = existingFolderIds;
    }
  }

  const existingPrimary = convRow.primary_folder_id.trim();
  const nextPrimaryFolderId =
    existingPrimary.length > 0 && nextFolderIds.includes(existingPrimary)
      ? existingPrimary
      : (nextFolderIds[0] ?? '');

  const foldersChanged =
    !areStringArraysEqual(existingFolderIds, nextFolderIds) ||
    nextPrimaryFolderId !== existingPrimary;

  return {
    foldersChanged,
    nextPrimaryFolderId,
    nextFolderIds,
  };
}

async function persistConversationPatchTx(
  tx: SqliteTransaction,
  convRow: CachedConversationPatchRow,
  update: {
    readonly foldersChanged: boolean;
    readonly nextPrimaryFolderId: string;
    readonly nextFolderIds: readonly string[];
    readonly nextSummaryJson: string | null;
    readonly nextDetailJson: string | null;
    readonly nowIso: string;
  },
): Promise<void> {
  if (update.foldersChanged) {
    await tx.run(
      `UPDATE mail_cached_conversations
       SET primary_folder_id = ?,
           folder_ids_json = ?,
           summary_json = ?,
           detail_json = ?,
           cached_at = ?
       WHERE thread_id = ?`,
      [
        update.nextPrimaryFolderId,
        JSON.stringify(update.nextFolderIds),
        update.nextSummaryJson,
        update.nextDetailJson,
        update.nowIso,
        convRow.thread_id,
      ],
    );

    await tx.run('DELETE FROM mail_cached_conversation_folders WHERE thread_id = ?', [
      convRow.thread_id,
    ]);
    for (const folderId of update.nextFolderIds) {
      await tx.run(
        `INSERT INTO mail_cached_conversation_folders (
          thread_id,
          folder_id,
          account_id,
          latest_at_ms
        ) VALUES (?, ?, ?, ?)
        ON CONFLICT(thread_id, folder_id) DO UPDATE SET
          account_id = excluded.account_id,
          latest_at_ms = excluded.latest_at_ms`,
        [convRow.thread_id, folderId, convRow.account_id, convRow.latest_at_ms],
      );
    }
  } else {
    await tx.run(
      `UPDATE mail_cached_conversations
       SET summary_json = ?,
           detail_json = ?,
           cached_at = ?
       WHERE thread_id = ?`,
      [update.nextSummaryJson, update.nextDetailJson, update.nowIso, convRow.thread_id],
    );
  }
}

/**
 * Strips a deleted message ID from a stale `detail_json.messages` array (when
 * the thread's write epoch was already advanced by a newer list-only summary
 * upsert, so we must not delete the row or decrement its fresh summary count).
 */
export async function patchStaleThreadDetailAfterMessageDeleteTx(
  tx: SqliteTransaction,
  threadId: string,
  deletedMessageId: string,
  nowIso: string,
): Promise<boolean> {
  const row = await tx.getFirst<{ readonly detail_json: string | null }>(
    'SELECT detail_json FROM mail_cached_conversations WHERE thread_id = ?',
    [threadId],
  );
  if (!row?.detail_json) {
    return false;
  }
  const parsedDetail = safeJsonParse<unknown>(row.detail_json);
  if (!isPlainRecord(parsedDetail) || !Array.isArray(parsedDetail.messages)) {
    return false;
  }
  const filteredMessages = parsedDetail.messages.filter(
    (entry) => extractMessageIdFromDetailEntry(entry) !== deletedMessageId,
  );
  if (filteredMessages.length === parsedDetail.messages.length) {
    return false;
  }

  const { views: _staleViews, ...detailWithoutStaleViews } = parsedDetail;
  const nextDetail: Record<string, unknown> = {
    ...detailWithoutStaleViews,
    messages: filteredMessages,
  };
  const existingDetailCount = extractFiniteNumber(parsedDetail, 'message_count');
  if (existingDetailCount !== null) {
    nextDetail.message_count = Math.max(
      filteredMessages.length,
      Math.floor(existingDetailCount) - 1,
    );
  }

  await tx.run(
    `UPDATE mail_cached_conversations
     SET detail_json = ?,
         cached_at = ?
     WHERE thread_id = ?`,
    [JSON.stringify(nextDetail), nowIso, threadId],
  );
  return true;
}

/**
 * Shared parent-conversation cleanup helper invoked after deleting/404-evicting
 * a single message (used by both `mail-reconcile.ts` and `mail-fetch.ts`):
 *
 * - Evicts the parent conversation row (plus folder/view/recent links) when
 *   zero cached messages remain AND zero remaining `detail.messages` (or
 *   summary/detail `message_count <= 0`).
 * - Otherwise strips stale `detail.views`, removes the deleted message from
 *   `detail.messages`, decrements `message_count` on `detail_json` and
 *   `summary_json`, and prunes unused folder links from `folder_ids_json`,
 *   `primary_folder_id`, and `mail_cached_conversation_folders` for both
 *   detail-hydrated and list-only threads.
 */
export async function patchOrDeleteParentConversationAfterMessageDeleteTx(
  tx: SqliteTransaction,
  convRow: CachedConversationPatchRow,
  deletedMessageId: string,
  deletedMessageFolderIds: readonly string[],
  remainingCachedMessagesCount: number,
  nowIso: string,
): Promise<ParentConversationAfterMessageDeleteOutcome> {
  const parsedDetail = safeJsonParse<unknown>(convRow.detail_json);
  const parsedSummary = safeJsonParse<unknown>(convRow.summary_json);
  const detailRecord = isPlainRecord(parsedDetail) ? parsedDetail : null;
  const summaryRecord = isPlainRecord(parsedSummary) ? parsedSummary : null;
  const detailMessages =
    detailRecord && Array.isArray(detailRecord.messages) ? detailRecord.messages : null;

  if (detailMessages !== null && detailRecord !== null) {
    const removedDetailFolderIds: string[] = [];
    const filteredMessages: unknown[] = [];
    for (const entry of detailMessages) {
      if (extractMessageIdFromDetailEntry(entry) === deletedMessageId) {
        const fid = extractFolderIdFromDetailEntry(entry);
        if (fid) {
          removedDetailFolderIds.push(fid);
        }
      } else {
        filteredMessages.push(entry);
      }
    }

    if (remainingCachedMessagesCount === 0 && filteredMessages.length === 0) {
      const deleted = await deleteEmptyParentConversationTx(tx, convRow.thread_id);
      return {
        action: 'deleted',
        deletedConversations: deleted.deletedConversations,
        recentItemsRemoved: deleted.recentItemsRemoved,
      };
    }

    const removedFromDetail = filteredMessages.length !== detailMessages.length;
    const filteredDetailFolderIds = filteredMessages
      .map((entry) => extractFolderIdFromDetailEntry(entry))
      .filter((fid): fid is string => fid !== null);
    const deletedFolders = dedupeMailIds([...deletedMessageFolderIds, ...removedDetailFolderIds]);

    const folderPatch = await computeNextConversationFoldersTx(
      tx,
      convRow,
      deletedFolders,
      filteredDetailFolderIds,
      remainingCachedMessagesCount,
      false,
    );

    if (!removedFromDetail) {
      const hasStaleViews = 'views' in detailRecord;
      if (!hasStaleViews && !folderPatch.foldersChanged) {
        return { action: 'survived', patched: false };
      }

      let nextDetailJson = convRow.detail_json;
      if (hasStaleViews) {
        const { views: _staleViews, ...detailWithoutStaleViews } = detailRecord;
        nextDetailJson = JSON.stringify(detailWithoutStaleViews);
      }

      await persistConversationPatchTx(tx, convRow, {
        foldersChanged: folderPatch.foldersChanged,
        nextPrimaryFolderId: folderPatch.nextPrimaryFolderId,
        nextFolderIds: folderPatch.nextFolderIds,
        nextSummaryJson: convRow.summary_json,
        nextDetailJson,
        nowIso,
      });
      return { action: 'survived', patched: true };
    }

    const minRemainingCount = Math.max(filteredMessages.length, remainingCachedMessagesCount);
    const { views: _staleViews, ...detailWithoutStaleViews } = detailRecord;
    const nextDetail: Record<string, unknown> = {
      ...detailWithoutStaleViews,
      messages: filteredMessages,
    };
    const existingDetailCount = extractFiniteNumber(detailRecord, 'message_count');
    if (existingDetailCount !== null) {
      nextDetail.message_count = Math.max(minRemainingCount, Math.floor(existingDetailCount) - 1);
    }

    let nextSummaryJson = convRow.summary_json;
    const existingSummaryCount = extractFiniteNumber(summaryRecord, 'message_count');
    if (summaryRecord && existingSummaryCount !== null) {
      nextSummaryJson = JSON.stringify({
        ...summaryRecord,
        message_count: Math.max(minRemainingCount, Math.floor(existingSummaryCount) - 1),
      });
    }

    await persistConversationPatchTx(tx, convRow, {
      foldersChanged: folderPatch.foldersChanged,
      nextPrimaryFolderId: folderPatch.nextPrimaryFolderId,
      nextFolderIds: folderPatch.nextFolderIds,
      nextSummaryJson,
      nextDetailJson: JSON.stringify(nextDetail),
      nowIso,
    });

    return { action: 'survived', patched: true };
  }

  // No `detail.messages` array (list-only or detail without messages): check summary
  // (or detail) `message_count` minus this deleted ID.
  const summaryCount = extractFiniteNumber(summaryRecord, 'message_count');
  const detailCount = extractFiniteNumber(detailRecord, 'message_count');
  const knownCount = summaryCount ?? detailCount;
  const nextCount = knownCount !== null ? Math.floor(knownCount) - 1 : 0;

  if (remainingCachedMessagesCount === 0 && nextCount <= 0) {
    const deleted = await deleteEmptyParentConversationTx(tx, convRow.thread_id);
    return {
      action: 'deleted',
      deletedConversations: deleted.deletedConversations,
      recentItemsRemoved: deleted.recentItemsRemoved,
    };
  }

  const effectiveCount = Math.max(remainingCachedMessagesCount, nextCount);
  let patched = false;
  let nextSummaryJson = convRow.summary_json;
  let nextDetailJson = convRow.detail_json;

  if (summaryRecord && summaryCount !== null) {
    nextSummaryJson = JSON.stringify({
      ...summaryRecord,
      message_count: effectiveCount,
    });
    patched = true;
  }
  if (detailRecord && (detailCount !== null || 'views' in detailRecord)) {
    const { views: _staleViews, ...detailWithoutStaleViews } = detailRecord;
    const nextDetail: Record<string, unknown> = { ...detailWithoutStaleViews };
    if (detailCount !== null) {
      nextDetail.message_count = effectiveCount;
    }
    nextDetailJson = JSON.stringify(nextDetail);
    patched = true;
  }

  const deletedFolders = dedupeMailIds(deletedMessageFolderIds);
  const folderPatch = await computeNextConversationFoldersTx(
    tx,
    convRow,
    deletedFolders,
    [],
    remainingCachedMessagesCount,
    true,
  );
  if (folderPatch.foldersChanged) {
    patched = true;
  }

  if (patched) {
    await persistConversationPatchTx(tx, convRow, {
      foldersChanged: folderPatch.foldersChanged,
      nextPrimaryFolderId: folderPatch.nextPrimaryFolderId,
      nextFolderIds: folderPatch.nextFolderIds,
      nextSummaryJson,
      nextDetailJson,
      nowIso,
    });
  }

  return { action: 'survived', patched };
}
