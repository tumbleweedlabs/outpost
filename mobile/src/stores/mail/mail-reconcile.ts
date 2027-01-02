import type { SqliteBindValue, SqliteTransaction } from '../../storage/types';
import type {
  StoreSyncReconcileDelegate,
  StoreSyncReconcileDelegateContext,
  StoreSyncReconcileDelegateResult,
} from '../core/reconcile-coordinator';
import type { StoreSyncChange } from '../core/types';
import {
  patchOrDeleteParentConversationAfterMessageDeleteTx,
  patchStaleThreadDetailAfterMessageDeleteTx,
  type CachedConversationPatchRow,
} from './mail-conversation-patch';
import { recordMailSearchItemsCommitted } from './mail-search-index';
import {
  dedupeMailIds,
  evictMailByAccountTx,
  evictMailByFolderTx,
  evictMailByThreadTx,
  evictMailMessagesTx,
  safeJsonParse,
} from './mail-sqlite';
import type { MailWriteEpochTracker } from './mail-write-epoch';

/** Safe bind-parameter batch size for SQLite `IN (...)` queries/deletes. */
const SQL_IN_CHUNK_LIMIT = 400;

export interface MailSyncReconcileDelegateDeps {
  readonly userId: string;
  readonly writeEpoch: MailWriteEpochTracker;
  readonly now?: () => string;
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMailMessageResourceType(resourceType: string, id: string): boolean {
  return (
    resourceType === 'mail_message' ||
    resourceType === 'message' ||
    (resourceType === '' && id.startsWith('msg_'))
  );
}

function isMailConversationResourceType(resourceType: string, id: string): boolean {
  return (
    resourceType === 'mail_conversation' ||
    resourceType === 'conversation' ||
    resourceType === 'thread' ||
    (resourceType === '' && id.startsWith('thr_'))
  );
}

function isMailFolderResourceType(resourceType: string, id: string): boolean {
  return (
    resourceType === 'mail_folder' ||
    resourceType === 'folder' ||
    (resourceType === '' && (id.startsWith('mfl_') || id.startsWith('fld_')))
  );
}

function isMailAccountResourceType(resourceType: string, id: string): boolean {
  return (
    resourceType === 'mail_account' ||
    resourceType === 'account' ||
    (resourceType === '' && (id.startsWith('mac_') || id.startsWith('acc_')))
  );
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

async function patchSurvivingFolderConversationsTx(
  tx: SqliteTransaction,
  survivingThreadIds: readonly string[],
  deletedFolderId: string,
  nowIso: string,
): Promise<void> {
  for (const threadId of survivingThreadIds) {
    const row = await tx.getFirst<{
      readonly summary_json: string | null;
      readonly detail_json: string | null;
    }>('SELECT summary_json, detail_json FROM mail_cached_conversations WHERE thread_id = ?', [
      threadId,
    ]);
    if (!row?.detail_json) {
      continue;
    }
    const parsedDetail = safeJsonParse<unknown>(row.detail_json);
    if (!isPlainRecord(parsedDetail) || !Array.isArray(parsedDetail.messages)) {
      continue;
    }
    const filteredMessages = parsedDetail.messages.filter(
      (entry) => extractFolderIdFromDetailEntry(entry) !== deletedFolderId,
    );
    if (filteredMessages.length === 0 || filteredMessages.length === parsedDetail.messages.length) {
      continue;
    }

    const { views: _staleViews, ...detailWithoutStaleViews } = parsedDetail;
    const nextDetail: Record<string, unknown> = {
      ...detailWithoutStaleViews,
      messages: filteredMessages,
    };
    if (extractFiniteNumber(parsedDetail, 'message_count') !== null) {
      nextDetail.message_count = filteredMessages.length;
    }

    let nextSummaryJson = row.summary_json;
    const parsedSummary = safeJsonParse<unknown>(row.summary_json);
    if (
      isPlainRecord(parsedSummary) &&
      extractFiniteNumber(parsedSummary, 'message_count') !== null
    ) {
      nextSummaryJson = JSON.stringify({
        ...parsedSummary,
        message_count: filteredMessages.length,
      });
    }

    await tx.run(
      `UPDATE mail_cached_conversations
       SET summary_json = ?,
           detail_json = ?,
           cached_at = ?
       WHERE thread_id = ?`,
      [nextSummaryJson, JSON.stringify(nextDetail), nowIso, threadId],
    );
  }
}

async function findEmptiedThreadIdsTx(
  tx: SqliteTransaction,
  candidateThreadIds: readonly string[],
): Promise<string[]> {
  const uniqueIds = dedupeMailIds(candidateThreadIds);
  if (uniqueIds.length === 0) {
    return [];
  }
  const surviving = new Set<string>();
  for (let offset = 0; offset < uniqueIds.length; offset += SQL_IN_CHUNK_LIMIT) {
    const chunk = uniqueIds.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
    const placeholders = chunk.map(() => '?').join(', ');
    const params = chunk as SqliteBindValue[];

    const convRows = await tx.getAll<{ readonly thread_id: string }>(
      `SELECT thread_id FROM mail_cached_conversations WHERE thread_id IN (${placeholders})`,
      params,
    );
    for (const row of convRows) {
      surviving.add(row.thread_id);
    }

    const msgRows = await tx.getAll<{ readonly thread_id: string }>(
      `SELECT DISTINCT thread_id FROM mail_cached_messages WHERE thread_id IN (${placeholders})`,
      params,
    );
    for (const row of msgRows) {
      surviving.add(row.thread_id);
    }

    const searchRows = await tx.getAll<{ readonly thread_id: string }>(
      `SELECT DISTINCT thread_id FROM mail_search_items WHERE thread_id IN (${placeholders})`,
      params,
    );
    for (const row of searchRows) {
      surviving.add(row.thread_id);
    }
  }
  return uniqueIds.filter((id) => !surviving.has(id));
}

async function deleteRecentMailItemsByIdsTx(
  tx: SqliteTransaction,
  itemIds: readonly string[],
): Promise<number> {
  const uniqueIds = dedupeMailIds(itemIds);
  if (uniqueIds.length === 0) {
    return 0;
  }
  let removed = 0;
  for (let offset = 0; offset < uniqueIds.length; offset += SQL_IN_CHUNK_LIMIT) {
    const chunk = uniqueIds.slice(offset, offset + SQL_IN_CHUNK_LIMIT);
    const placeholders = chunk.map(() => '?').join(', ');
    const res = await tx.run(
      `DELETE FROM recent_opened_items
       WHERE pillar = 'mail' AND item_id IN (${placeholders})`,
      chunk as SqliteBindValue[],
    );
    removed += res.changes;
  }
  return removed;
}

/**
 * Mail Phase 1 delta-sync reconciliation delegate
 * (`SyncReconcileStoreDelegates['mail']`) executed atomically inside
 * `SyncReconcileCoordinator`'s bounded `useFtsLane: true` SQLite chunk
 * transaction:
 *
 * - `mail_message` delete: snapshots parent `thread_id` from
 *   `mail_cached_messages` (falling back to `mail_search_items`), deletes
 *   `recent_opened_items` (`pillar = 'mail'`) before `mail_search_items`,
 *   `mail_cached_message_views`, `mail_cached_messages`, and exact legacy
 *   `mail:html:*` keys; deletes the parent `mail_cached_conversations` row
 *   only when truly empty (returning it in `mailEvictedThreadIds`), or patches
 *   `detail.messages`, `folderIds`, stale `detail.views`, and `message_count`
 *   while returning the thread in `mailAffectedThreadIds`.
 * - `mail_message` upsert with `parentId`: deletes stale `mail_search_items`
 *   strictly where `folder_id <> '' AND folder_id <> ?`, preserving empty-
 *   `folder_id` Unified View / Mail View rows.
 * - `mail_conversation`, `mail_folder`, and `mail_account` deletes: collect
 *   affected message IDs across `mail_cached_messages`, `mail_search_items`,
 *   and `detail.messages` (plus `summary.latest_message_id`) to delete exact
 *   legacy `mail:html:*` keys; cascade `recent_opened_items`, FTS5, and all
 *   bulk/view/folder tables; preserve multi-folder conversations on single-
 *   folder delete (promoting `primary_folder_id`); return fully evicted thread
 *   IDs in `mailEvictedThreadIds`; fence ONLY the deleted entity/folder/account
 *   ID (never expanding into per-message fences); and record post-commit write
 *   epochs strictly via `context.onChunkCommitted`.
 */
export async function reconcileMailSyncChangeInTx(
  change: StoreSyncChange,
  context: StoreSyncReconcileDelegateContext,
  deps: MailSyncReconcileDelegateDeps,
): Promise<StoreSyncReconcileDelegateResult | void> {
  if (change.pillar.trim().toLowerCase() !== 'mail') {
    return;
  }
  const resourceId = change.resource_id.trim();
  if (!resourceId) {
    return;
  }
  const resourceType = change.resource_type.trim().toLowerCase();
  const op = change.op.trim().toLowerCase();
  const parentId = (change.parent_id ?? '').trim();
  const { tx, fences, markEpoch, hasLaterLiveUpsert, onChunkCommitted } = context;
  const nowIso = deps.now ? deps.now() : new Date().toISOString();

  if (isMailMessageResourceType(resourceType, resourceId)) {
    if (op === 'delete') {
      if (deps.writeEpoch.isMessageStale(resourceId, markEpoch)) {
        return { evicted: 0, recentItemsRemoved: 0 };
      }

      // Snapshot parent `thread_id` (and folder_id) BEFORE deleting message or search rows.
      const bulkMsgRow = await tx.getFirst<{
        readonly thread_id: string;
        readonly folder_id: string;
      }>('SELECT thread_id, folder_id FROM mail_cached_messages WHERE message_id = ?', [
        resourceId,
      ]);
      let parentThreadId = (bulkMsgRow?.thread_id ?? '').trim();
      const searchMsgRow = await tx.getFirst<{
        readonly thread_id: string;
        readonly folder_id: string;
      }>('SELECT thread_id, folder_id FROM mail_search_items WHERE message_id = ?', [resourceId]);
      if (!parentThreadId) {
        parentThreadId = (searchMsgRow?.thread_id ?? '').trim();
      }
      const deletedMessageFolderIds = dedupeMailIds([
        bulkMsgRow?.folder_id,
        searchMsgRow?.folder_id,
      ]);

      // Delete `recent_opened_items` before `mail_search_items`, `mail_cached_message_views`,
      // `mail_cached_messages`, and exact legacy `mail:html:*` keys.
      const msgEvicted = await evictMailMessagesTx(tx, deps.userId, [resourceId], {
        clearSearch: true,
        clearRecents: true,
      });

      if (!hasLaterLiveUpsert('mail', resourceId)) {
        fences.fenceId('mail', resourceId, { atEpoch: markEpoch });
      }

      let totalEvicted = msgEvicted.deletedMessages + msgEvicted.searchDeleted;
      let totalRecents = msgEvicted.recentItemsRemoved;
      let affectedThreadId: string | null = null;
      let evictedThreadId: string | null = null;
      let recordThreadEpoch = false;

      if (parentThreadId) {
        if (deps.writeEpoch.isThreadStale(parentThreadId, markEpoch)) {
          // A newer list-only upsert keeps the old `detail_json` while advancing the thread epoch.
          // Never delete the row or decrement its fresh summary count, but still strip the deleted
          // message ID from stale `detail.messages` and mark the thread affected for detail refetch.
          const patchedStaleDetail = await patchStaleThreadDetailAfterMessageDeleteTx(
            tx,
            parentThreadId,
            resourceId,
            nowIso,
          );
          if (patchedStaleDetail) {
            affectedThreadId = parentThreadId;
          }
        } else {
          // Record the thread epoch whenever `parentThreadId` resolves and isn't stale — even if
          // no `mail_cached_conversations` row exists yet — so an older in-flight conversation
          // fetch cannot later write back the deleted message into `detail_json`.
          recordThreadEpoch = true;

          const remainingRow = await tx.getFirst<{ readonly count: number }>(
            'SELECT COUNT(*) AS count FROM mail_cached_messages WHERE thread_id = ?',
            [parentThreadId],
          );
          const remainingCachedMessagesCount = Number(remainingRow?.count ?? 0);

          const convRow = await tx.getFirst<CachedConversationPatchRow>(
            `SELECT thread_id, account_id, primary_folder_id, folder_ids_json,
                    latest_at_ms, summary_json, detail_json
             FROM mail_cached_conversations
             WHERE thread_id = ?`,
            [parentThreadId],
          );

          if (convRow) {
            const outcome = await patchOrDeleteParentConversationAfterMessageDeleteTx(
              tx,
              convRow,
              resourceId,
              deletedMessageFolderIds,
              remainingCachedMessagesCount,
              nowIso,
            );
            if (outcome.action === 'deleted') {
              totalEvicted += outcome.deletedConversations;
              totalRecents += outcome.recentItemsRemoved;
              evictedThreadId = parentThreadId;
            } else {
              affectedThreadId = parentThreadId;
            }
          } else if (remainingCachedMessagesCount > 0) {
            affectedThreadId = parentThreadId;
          } else {
            const remainingSearchRow = await tx.getFirst<{ readonly count: number }>(
              'SELECT COUNT(*) AS count FROM mail_search_items WHERE thread_id = ?',
              [parentThreadId],
            );
            if (Number(remainingSearchRow?.count ?? 0) > 0) {
              affectedThreadId = parentThreadId;
            } else {
              const recRes = await tx.run(
                `DELETE FROM recent_opened_items WHERE pillar = 'mail' AND item_id = ?`,
                [parentThreadId],
              );
              totalRecents += recRes.changes;
              evictedThreadId = parentThreadId;
            }
          }
        }
      }

      const threadIdForCommit = recordThreadEpoch ? parentThreadId : '';
      onChunkCommitted(() => {
        deps.writeEpoch.recordMessageCommitted(resourceId, markEpoch);
        deps.writeEpoch.recordSafeHtmlCommitted(resourceId, markEpoch);
        recordMailSearchItemsCommitted(deps.writeEpoch, [resourceId], markEpoch);
        if (threadIdForCommit) {
          deps.writeEpoch.recordThreadCommitted(threadIdForCommit, markEpoch);
        }
      });

      return {
        evicted: totalEvicted,
        recentItemsRemoved: totalRecents,
        ...(affectedThreadId ? { mailAffectedThreadIds: [affectedThreadId] } : {}),
        ...(evictedThreadId ? { mailEvictedThreadIds: [evictedThreadId] } : {}),
      };
    }

    if (op === 'upsert' && parentId) {
      // Folder change (move, archive, trash, spam): evict stale folder-scoped FTS5 rows
      // while preserving grouped Unified View / Mail View rows with empty `folder_id`.
      const del = await tx.run(
        "DELETE FROM mail_search_items WHERE message_id = ? AND folder_id <> '' AND folder_id <> ?",
        [resourceId, parentId],
      );
      onChunkCommitted(() => {
        recordMailSearchItemsCommitted(deps.writeEpoch, [resourceId], markEpoch);
      });
      return {
        evicted: del.changes,
        recentItemsRemoved: 0,
      };
    }

    return;
  }

  if (isMailConversationResourceType(resourceType, resourceId) && op === 'delete') {
    if (deps.writeEpoch.isThreadStale(resourceId, markEpoch)) {
      return { evicted: 0, recentItemsRemoved: 0 };
    }

    const evicted = await evictMailByThreadTx(tx, deps.userId, resourceId, {
      clearSearch: true,
      clearRecents: true,
    });

    // Fence ONLY the deleted conversation ID (never expanding into per-message fences).
    if (!hasLaterLiveUpsert('mail', resourceId)) {
      fences.fenceId('mail', resourceId, { atEpoch: markEpoch });
    }

    const affectedMessageIds = evicted.affectedMessageIds;
    onChunkCommitted(() => {
      deps.writeEpoch.recordThreadCommitted(resourceId, markEpoch);
      if (affectedMessageIds.length > 0) {
        deps.writeEpoch.recordMessagesCommitted(affectedMessageIds, markEpoch);
        deps.writeEpoch.recordSafeHtmlsCommitted(affectedMessageIds, markEpoch);
        recordMailSearchItemsCommitted(deps.writeEpoch, affectedMessageIds, markEpoch);
      }
    });

    return {
      evicted: evicted.deletedConversations + evicted.deletedMessages + evicted.searchDeleted,
      recentItemsRemoved: evicted.recentItemsRemoved,
      mailEvictedThreadIds: [resourceId],
    };
  }

  if (isMailFolderResourceType(resourceType, resourceId) && op === 'delete') {
    if (deps.writeEpoch.isFolderStale(resourceId, markEpoch)) {
      return { evicted: 0, recentItemsRemoved: 0 };
    }

    // Snapshot thread IDs from message/search rows in this folder so message-only
    // threads that become completely empty are also subtracted from `mailAffectedThreadIds`.
    const folderMsgThreadRows = await tx.getAll<{ readonly thread_id: string }>(
      `SELECT DISTINCT thread_id FROM mail_cached_messages WHERE folder_id = ?
       UNION
       SELECT DISTINCT thread_id FROM mail_search_items WHERE folder_id = ?`,
      [resourceId, resourceId],
    );

    const evicted = await evictMailByFolderTx(tx, deps.userId, resourceId, {
      clearSearch: true,
      clearRecents: true,
    });

    if (evicted.survivingThreadIds.length > 0) {
      await patchSurvivingFolderConversationsTx(tx, evicted.survivingThreadIds, resourceId, nowIso);
    }

    const survivingSet = new Set<string>(evicted.survivingThreadIds);
    const deletedConvSet = new Set<string>(evicted.deletedThreadIds);
    const extraCandidateThreads = folderMsgThreadRows
      .map((row) => row.thread_id.trim())
      .filter((id) => id.length > 0 && !deletedConvSet.has(id) && !survivingSet.has(id));

    // Verify ALL non-surviving candidate threads (including `evicted.deletedThreadIds`,
    // which may still have cached messages or search rows in another folder) before
    // marking them completely evicted.
    const allEvictionCandidates = dedupeMailIds([
      ...evicted.deletedThreadIds,
      ...extraCandidateThreads,
    ]);
    const trulyEmptiedThreads = await findEmptiedThreadIdsTx(tx, allEvictionCandidates);
    const trulyEmptiedSet = new Set<string>(trulyEmptiedThreads);

    // Threads whose single-folder conversation row was deleted by `evictMailByFolderTx`
    // yet still have surviving message/search rows in another folder stay alive as affected.
    const survivingDeletedConvThreads = evicted.deletedThreadIds.filter(
      (id) => !trulyEmptiedSet.has(id),
    );
    const newlyEmptiedExtraThreads = extraCandidateThreads.filter((id) => trulyEmptiedSet.has(id));

    let totalRecents = evicted.recentItemsRemoved;
    if (newlyEmptiedExtraThreads.length > 0) {
      totalRecents += await deleteRecentMailItemsByIdsTx(tx, newlyEmptiedExtraThreads);
    }

    // Fence ONLY the deleted folder ID (never expanding into per-message fences).
    if (!hasLaterLiveUpsert('mail', resourceId)) {
      fences.fenceId('mail', resourceId, { atEpoch: markEpoch });
    }

    // Record ONLY the folder epoch post-commit so large folder deletes never overflow
    // per-message/thread LRU caps and never stall unrelated folders.
    onChunkCommitted(() => {
      deps.writeEpoch.recordFolderCommitted(resourceId, markEpoch);
    });

    return {
      evicted: evicted.deletedConversations + evicted.deletedMessages + evicted.searchDeleted,
      recentItemsRemoved: totalRecents,
      ...(survivingDeletedConvThreads.length > 0
        ? { mailAffectedThreadIds: survivingDeletedConvThreads }
        : {}),
      ...(trulyEmptiedThreads.length > 0 ? { mailEvictedThreadIds: trulyEmptiedThreads } : {}),
    };
  }

  if (isMailAccountResourceType(resourceType, resourceId) && op === 'delete') {
    if (deps.writeEpoch.isAccountStale(resourceId, markEpoch)) {
      return { evicted: 0, recentItemsRemoved: 0 };
    }

    const evicted = await evictMailByAccountTx(tx, deps.userId, resourceId, {
      clearSearch: true,
      clearRecents: true,
    });

    // Fence ONLY the deleted account ID (never expanding into per-message fences).
    if (!hasLaterLiveUpsert('mail', resourceId)) {
      fences.fenceId('mail', resourceId, { atEpoch: markEpoch });
    }

    // Record ONLY the account epoch post-commit so large account deletes never overflow
    // per-message/thread LRU caps and never stall unrelated accounts.
    onChunkCommitted(() => {
      deps.writeEpoch.recordAccountCommitted(resourceId, markEpoch);
    });

    return {
      evicted: evicted.deletedConversations + evicted.deletedMessages + evicted.searchDeleted,
      recentItemsRemoved: evicted.recentItemsRemoved,
      ...(evicted.affectedThreadIds.length > 0
        ? { mailEvictedThreadIds: evicted.affectedThreadIds }
        : {}),
    };
  }
}

/**
 * Creates a bound `stores.mail` Phase 1 sync reconciliation delegate for
 * `SyncReconcileCoordinator`'s `storeDelegates.mail` slot.
 */
export function createMailSyncReconcileDelegate(
  deps: MailSyncReconcileDelegateDeps,
): StoreSyncReconcileDelegate {
  return (change, context) => reconcileMailSyncChangeInTx(change, context, deps);
}
