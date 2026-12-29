import { hashKey, type Query, type QueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { getQuerySeq, parseLatestSeq, recordQuerySeqValue } from '../api/query-seq';
import { withoutQueryPersistence } from '../cache/active-store';
import { classifyQuerySnapshot } from '../cache/budget';
import type { CacheApp, QuerySnapshot, UserCacheStore } from '../cache/types';
import { mailAccountsKey } from '../mail/accounts-query';
import { mailFoldersKey, mailRulesKey } from '../mail/api';
import { mailIdentitiesKey } from '../mail/identities';
import { invalidateFollowUpQueries } from '../mail/follow-ups-api';
import { mailRuleRunsKey } from '../mail/rule-runs-query';
import {
  mailMessageDetailPrefixKey,
  mailUnsubscribesKey,
  notifyMailUnsubscribeEvent,
} from '../mail/unsubscribe-api';
import { invalidateMailViewQueries } from '../mail/views-api';
import {
  invalidateMailVIPQueries,
  invalidateMailVIPQueriesOnContactChange,
} from '../mail/vips-api';
import { notificationDismissalsQueryKey, requestOSSweep } from '../notifications/dismissals';
import { pushDevicesQueryKey, pushSubscriptionsQueryKey } from '../notifications/web-push';
import { syncConnectionsKey } from '../settings/sync-queries';
import type { CachePatchNotice, SerializedSyncChange } from './sync-leader';

export const MAX_SYNC_CHANGES_BACKLOG = 5_000;
export const SYNC_CHANGES_PAGE_LIMIT = 200;

export type SyncChangeOp = 'upsert' | 'delete';

export interface SyncChangeItem {
  readonly seq: bigint;
  readonly pillar: string;
  readonly resource_type: string;
  readonly resource_id: string;
  readonly parent_id?: string;
  readonly op: SyncChangeOp;
  readonly etag?: string;
}

export interface SyncChangesPage {
  readonly items: readonly SyncChangeItem[];
  readonly latestSeq: bigint;
  readonly hasMore: boolean;
}

export type FetchSyncChangesFn = (params: {
  readonly since: bigint;
  readonly limit: number;
  readonly signal?: AbortSignal;
}) => Promise<SyncChangesPage>;

export class SyncCursorExpiredError extends Error {
  readonly status = 410;
  readonly code: string;
  readonly latestSeq?: bigint;
  readonly prunedBeforeSeq?: bigint;

  constructor(options?: {
    readonly code?: string;
    readonly latestSeq?: bigint;
    readonly prunedBeforeSeq?: bigint;
    readonly message?: string;
  }) {
    super(options?.message ?? 'Sync cursor expired; full cache rebuild required');
    this.name = 'SyncCursorExpiredError';
    this.code = options?.code ?? 'sync_cursor_expired';
    this.latestSeq = options?.latestSeq;
    this.prunedBeforeSeq = options?.prunedBeforeSeq;
  }
}

export function parseSeqValue(raw: unknown): bigint | undefined {
  if (typeof raw === 'bigint') return raw >= 0n ? raw : undefined;
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 0 ? BigInt(raw) : undefined;
  }
  if (typeof raw === 'string') return parseLatestSeq(raw);
  return undefined;
}

function normalizeChangeItem(raw: unknown): SyncChangeItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const seq = parseSeqValue(obj.seq);
  if (
    seq === undefined ||
    typeof obj.pillar !== 'string' ||
    typeof obj.resource_type !== 'string' ||
    typeof obj.resource_id !== 'string'
  ) {
    return null;
  }
  const op: SyncChangeOp = obj.op === 'delete' ? 'delete' : 'upsert';
  return {
    seq,
    pillar: obj.pillar,
    resource_type: obj.resource_type,
    resource_id: obj.resource_id,
    ...(typeof obj.parent_id === 'string' && obj.parent_id ? { parent_id: obj.parent_id } : {}),
    op,
    ...(typeof obj.etag === 'string' && obj.etag ? { etag: obj.etag } : {}),
  };
}

export const defaultFetchSyncChanges: FetchSyncChangesFn = async ({ since, limit, signal }) => {
  const sinceParam =
    since <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(since)
      : (since.toString(10) as unknown as number);
  const { data, error, response } = await apiClient.GET('/api/v1/sync/changes', {
    signal,
    headers: { 'X-Outpost-Activity': 'background' },
    params: { query: { since: sinceParam, limit } },
  });

  if (response.status === 410) {
    const errObj = error && typeof error === 'object' ? (error as Record<string, unknown>) : null;
    throw new SyncCursorExpiredError({
      code: typeof errObj?.code === 'string' ? errObj.code : 'sync_cursor_expired',
      latestSeq: parseSeqValue(errObj?.latest_seq),
      prunedBeforeSeq: parseSeqValue(errObj?.pruned_before_seq),
    });
  }

  if (!response.ok || !data) {
    throw new Error(`Sync changes request failed with status ${response.status}`);
  }

  const items: SyncChangeItem[] = [];
  for (const raw of data.items ?? []) {
    const item = normalizeChangeItem(raw);
    if (item) items.push(item);
  }
  const latestSeq =
    parseSeqValue(data.latest_seq) ?? (items.length > 0 ? items[items.length - 1]!.seq : since);
  return {
    items,
    latestSeq,
    hasMore: Boolean(data.has_more),
  };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function adjustTotals(obj: Record<string, unknown>, removedCount: number): Record<string, unknown> {
  if (removedCount <= 0) return obj;
  let patched: Record<string, unknown> | null = null;
  if (typeof obj.total_count === 'number' && Number.isFinite(obj.total_count)) {
    patched = { ...obj, total_count: Math.max(0, obj.total_count - removedCount) };
  }
  if (typeof obj.total === 'number' && Number.isFinite(obj.total)) {
    patched = { ...(patched ?? obj), total: Math.max(0, obj.total - removedCount) };
  }
  return patched ?? obj;
}

export function removeItemFromQueryData(
  data: unknown,
  matches: (item: Record<string, unknown>) => boolean,
): { readonly changed: boolean; readonly next: unknown } {
  if (Array.isArray(data)) {
    const filtered = data.filter((entry) => !(isRecord(entry) && matches(entry)));
    if (filtered.length === data.length) return { changed: false, next: data };
    return { changed: true, next: filtered };
  }
  if (!isRecord(data)) return { changed: false, next: data };

  if (Array.isArray(data.pages)) {
    let totalRemoved = 0;
    const nextPages = data.pages.map((page) => {
      if (!isRecord(page) || !Array.isArray(page.items)) return page;
      const filtered = page.items.filter((entry) => !(isRecord(entry) && matches(entry)));
      const removed = page.items.length - filtered.length;
      if (removed === 0) return page;
      totalRemoved += removed;
      return adjustTotals({ ...page, items: filtered }, removed);
    });
    if (totalRemoved === 0) return { changed: false, next: data };
    return { changed: true, next: adjustTotals({ ...data, pages: nextPages }, totalRemoved) };
  }

  if (Array.isArray(data.items)) {
    const filtered = data.items.filter((entry) => !(isRecord(entry) && matches(entry)));
    const removed = data.items.length - filtered.length;
    if (removed === 0) return { changed: false, next: data };
    return { changed: true, next: adjustTotals({ ...data, items: filtered }, removed) };
  }

  return { changed: false, next: data };
}

export function containsItemInQueryData(
  data: unknown,
  matches: (item: Record<string, unknown>) => boolean,
): boolean {
  if (Array.isArray(data)) {
    return data.some((entry) => isRecord(entry) && matches(entry));
  }
  if (!isRecord(data)) return false;
  if (Array.isArray(data.pages)) {
    return data.pages.some(
      (page) =>
        isRecord(page) &&
        Array.isArray(page.items) &&
        page.items.some((entry) => isRecord(entry) && matches(entry)),
    );
  }
  if (Array.isArray(data.items)) {
    return data.items.some((entry) => isRecord(entry) && matches(entry));
  }
  return false;
}

function isQueryAtOrAfterSeq(
  queryClient: QueryClient,
  queryHash: string,
  seq: bigint | undefined,
): boolean {
  if (seq === undefined) return false;
  const observed = getQuerySeq(queryClient, queryHash);
  return observed !== undefined && observed >= seq;
}

function isSnapshotAtOrAfterSeq(snapSeq: string | undefined, seq: bigint | undefined): boolean {
  if (seq === undefined || !snapSeq) return false;
  const parsed = parseLatestSeq(snapSeq);
  return parsed !== undefined && parsed >= seq;
}

function keyHasPrefix(queryKey: readonly unknown[], prefix: readonly unknown[]): boolean {
  if (queryKey.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (queryKey[i] !== prefix[i]) return false;
  }
  return true;
}

function matchesAnyPrefix(
  queryKey: readonly unknown[],
  prefixes: ReadonlyArray<readonly unknown[]>,
): boolean {
  return prefixes.some((prefix) => keyHasPrefix(queryKey, prefix));
}

function isDriveListingKey(queryKey: readonly unknown[], userID: string): boolean {
  if (queryKey[0] !== 'drive' || queryKey[1] !== userID) return false;
  const k2 = queryKey[2];
  return (
    k2 === null ||
    typeof queryKey[3] === 'boolean' ||
    k2 === 'list' ||
    k2 === 'tags' ||
    k2 === 'search'
  );
}

function driveListingMatchesParentOrItem(
  queryKey: readonly unknown[],
  data: unknown,
  userID: string,
  resourceID: string,
  parentID?: string,
): boolean {
  if (!isDriveListingKey(queryKey, userID)) return false;
  const k2 = queryKey[2];
  if (k2 === 'list' || k2 === 'tags' || k2 === 'search') return true;
  if (parentID === undefined) return true;
  const normalizedParent = parentID || null;
  if (k2 === normalizedParent) return true;
  // Special Drive views (recent, starred, shared, etc.) live under queryKey[4].view.
  const opts = queryKey[4];
  if (isRecord(opts) && typeof opts.view === 'string' && opts.view !== 'folder') return true;
  // For moves out of a previously listed folder, match any cached listing still containing resourceID.
  if (resourceID && containsItemInQueryData(data, (item) => item.id === resourceID)) return true;
  // When a child is created/updated/deleted inside parentID, also refresh any cached listing
  // that displays parentID itself so its `has_subfolders` / `item_count` update live.
  if (parentID && containsItemInQueryData(data, (item) => item.id === parentID)) return true;
  return false;
}

export interface SurgicalSideEffects {
  readonly noteRefreshSignals: Array<{ readonly itemID?: string; readonly reconnect: boolean }>;
  readonly osSweepPillars: Set<'mail' | 'calendar' | 'task'>;
  readonly refreshStorageUsage: boolean;
  readonly refreshBirthdays: boolean;
  readonly refreshEventDeletedNotices: boolean;
  readonly refreshEventDeletedNoticesIfFlagged: boolean;
  readonly contactVIPResourceTypes: Set<string>;
  readonly noteAttachmentExcludeIDs: Set<string>;
  readonly noteAttachmentInvalidateAll: boolean;
}

export interface SurgicalPatchContext {
  readonly userID: string;
  readonly queryClient: QueryClient;
  readonly store: UserCacheStore | null;
  readonly isLeader: boolean;
  readonly broadcastCachePatch?: (patch: CachePatchNotice) => void;
  readonly now?: () => number;
}

export interface SurgicalPatchResult {
  readonly patchedQueryHashes: readonly string[];
  readonly removedQueryKeys: ReadonlyArray<readonly unknown[]>;
  readonly invalidatedQueryKeys: ReadonlyArray<readonly unknown[]>;
  readonly recordKeys: readonly string[];
  readonly maxSeq?: bigint;
  readonly sideEffects: SurgicalSideEffects;
}

interface DeleteSpec {
  readonly app: CacheApp;
  readonly entityType: string;
  readonly detailPrefixes: ReadonlyArray<readonly unknown[]>;
  readonly listPredicate: (queryKey: readonly unknown[]) => boolean;
  readonly itemMatches: (item: Record<string, unknown>) => boolean;
  readonly etagPaths: readonly string[];
  readonly extraInvalidatePrefixes?: ReadonlyArray<readonly unknown[]>;
}

function buildDeleteSpec(userID: string, change: SyncChangeItem): DeleteSpec | null {
  const { pillar, resource_type: rt, resource_id: id } = change;
  if (!id) return null;

  if (pillar === 'calendar') {
    if (rt === 'event') {
      return {
        app: 'calendar',
        entityType: 'event',
        detailPrefixes: [
          ['calendar', userID, 'event', id],
          ['calendar', userID, 'link', id],
        ],
        listPredicate: (qk) =>
          qk[0] === 'calendar' &&
          qk[1] === userID &&
          (qk[2] === 'occurrences' || qk[2] === 'search'),
        itemMatches: (item) =>
          item.event_id === id || item.id === id || (isRecord(item.event) && item.event.id === id),
        etagPaths: [`/api/v1/calendar/events/${id}`],
        extraInvalidatePrefixes: [['calendar', userID, 'reminders']],
      };
    }
    if (rt === 'calendar') {
      return {
        app: 'calendar',
        entityType: 'calendar',
        detailPrefixes: [],
        listPredicate: (qk) =>
          qk[0] === 'calendar' &&
          qk[1] === userID &&
          (qk[2] === 'calendars' || qk[2] === 'occurrences'),
        itemMatches: (item) => item.id === id || item.calendar_id === id,
        etagPaths: [],
        extraInvalidatePrefixes: [['calendar', userID, 'reminders']],
      };
    }
    if (rt === 'calendar_trash') {
      return {
        app: 'calendar',
        entityType: 'calendar_trash',
        detailPrefixes: [],
        listPredicate: (qk) => qk[0] === 'calendar' && qk[1] === userID && qk[2] === 'trash',
        itemMatches: (item) => item.id === id || item.event_id === id,
        etagPaths: [],
      };
    }
    if (rt === 'calendar_collection_trash') {
      return {
        app: 'calendar',
        entityType: 'calendar_collection_trash',
        detailPrefixes: [],
        listPredicate: (qk) =>
          qk[0] === 'calendar' && qk[1] === userID && qk[2] === 'calendar-trash',
        itemMatches: (item) => item.id === id || item.calendar_id === id,
        etagPaths: [],
      };
    }
  }

  if (pillar === 'tasks') {
    if (rt === 'task') {
      return {
        app: 'tasks',
        entityType: 'task',
        detailPrefixes: [['tasks', userID, 'detail', id]],
        listPredicate: (qk) =>
          qk[0] === 'tasks' &&
          qk[1] === userID &&
          (qk[2] === 'list' ||
            (qk[2] === 'paged' && qk[3] !== 'trash') ||
            qk[2] === 'calendar' ||
            qk[2] === 'linked'),
        itemMatches: (item) => item.id === id,
        etagPaths: [`/api/v1/tasks/${id}`],
        extraInvalidatePrefixes: [
          ['tasks', userID, 'paged', 'trash'],
          ['tasks', userID, 'counts'],
          ['tasks', userID, 'tags'],
          ['tasks', userID, 'reminders'],
          ['tags', userID],
        ],
      };
    }
    if (rt === 'column') {
      return {
        app: 'tasks',
        entityType: 'column',
        detailPrefixes: [],
        listPredicate: (qk) => qk[0] === 'tasks' && qk[1] === userID && qk[2] === 'columns',
        itemMatches: (item) => item.id === id,
        etagPaths: [],
        extraInvalidatePrefixes: [['tasks', userID, 'counts']],
      };
    }
  }

  if (pillar === 'drive') {
    if (rt === 'item') {
      return {
        app: 'drive',
        entityType: 'item',
        detailPrefixes: [
          ['drive', userID, 'item', id],
          ['drive', 'preview-metadata', userID, id],
          ['drive', 'details-metadata', userID, id],
          ['notes', userID, 'note', id],
          ['notes', userID, 'body', id],
          ['notes', userID, 'related', id],
        ],
        listPredicate: (qk) =>
          isDriveListingKey(qk, userID) ||
          (qk[0] === 'notes' && qk[1] === userID && (qk[2] === 'list' || qk[2] === 'folders')),
        itemMatches: (item) => item.id === id,
        etagPaths: [`/api/v1/drive/items/${id}`, `/api/v1/notes/${id}`],
        extraInvalidatePrefixes: [['tags', userID]],
      };
    }
    if (rt === 'trash_item') {
      return {
        app: 'drive',
        entityType: 'trash_item',
        detailPrefixes: [],
        listPredicate: (qk) => qk[0] === 'drive' && qk[1] === userID && qk[2] === 'trash',
        itemMatches: (item) => item.item_id === id || item.id === id,
        etagPaths: [],
      };
    }
  }

  if (pillar === 'notes' && (rt === 'note' || rt === 'note_metadata')) {
    return {
      app: 'notes',
      entityType: 'note',
      detailPrefixes: [
        ['notes', userID, 'note', id],
        ['notes', userID, 'body', id],
        ['notes', userID, 'related', id],
        ['drive', userID, 'item', id],
        ['drive', 'preview-metadata', userID, id],
      ],
      listPredicate: (qk) =>
        (qk[0] === 'notes' && qk[1] === userID && qk[2] === 'list') ||
        isDriveListingKey(qk, userID),
      itemMatches: (item) => item.id === id,
      etagPaths: [`/api/v1/notes/${id}`, `/api/v1/drive/items/${id}`],
      extraInvalidatePrefixes: [
        ['notes', userID, 'folders'],
        ['notes', userID, 'tags'],
        ['tags', userID],
      ],
    };
  }

  if (pillar === 'contacts') {
    if (rt === 'contact') {
      return {
        app: 'contacts',
        entityType: 'contact',
        detailPrefixes: [
          ['contacts', userID, 'card', id],
          ['contacts', userID, 'vcard', id],
        ],
        listPredicate: (qk) =>
          qk[0] === 'contacts' && qk[1] === userID && (qk[2] === 'list' || qk[2] === 'search'),
        itemMatches: (item) => item.id === id,
        etagPaths: [`/api/v1/contacts/${id}`],
        extraInvalidatePrefixes: [
          ['contacts', userID, 'books'],
          ['contacts', userID, 'groups'],
          ['contacts', userID, 'group-members'],
          ['contacts', userID, 'memberships'],
        ],
      };
    }
    if (rt === 'address_book') {
      return {
        app: 'contacts',
        entityType: 'address_book',
        detailPrefixes: [
          ['contacts', userID, 'list', id],
          ['contacts', userID, 'groups', id],
          ['contacts', userID, 'memberships', id],
        ],
        listPredicate: (qk) => qk[0] === 'contacts' && qk[1] === userID && qk[2] === 'books',
        itemMatches: (item) => item.id === id,
        etagPaths: [],
        extraInvalidatePrefixes: [['contacts', userID, 'dav-setup-books']],
      };
    }
  }

  if (pillar === 'mail' && rt === 'mail_message') {
    return {
      app: 'mail',
      entityType: 'mail_message',
      detailPrefixes: [
        ['mail', userID, 'message', id],
        ['mail', userID, 'message-html', id],
        ['mail', userID, 'message-source', id],
      ],
      listPredicate: (qk) =>
        qk[0] === 'mail' &&
        qk[1] === userID &&
        (qk[2] === 'messages' || (qk[2] === 'views' && qk[3] === 'messages')),
      itemMatches: (item) => item.id === id,
      etagPaths: [`/api/v1/mail/messages/${id}`, `/api/v1/mail/messages/${id}/html`],
      extraInvalidatePrefixes: [
        ...(change.parent_id ? [['mail', userID, 'conversation', change.parent_id]] : []),
        ['mail', userID, 'conversations'],
        ['mail', userID, 'views', 'conversations'],
        ['mail', userID, 'folders'],
        ['mail', userID, 'search'],
      ],
    };
  }

  return null;
}

function buildUpsertTargets(
  userID: string,
  change: SyncChangeItem,
): {
  readonly app?: CacheApp;
  readonly prefixes: Array<readonly unknown[]>;
  readonly staleDetailPrefixes?: Array<readonly unknown[]>;
  readonly staleEtagPaths?: string[];
  readonly driveParentCheck?: { readonly resourceID: string; readonly parentID?: string };
  readonly previewVersionResourceID?: string;
  readonly settingsUserScoped?: boolean;
} {
  const { pillar, resource_type: rt, resource_id: id, parent_id: parentID } = change;

  switch (pillar) {
    case 'calendar':
      if (rt === 'event') {
        return {
          app: 'calendar',
          prefixes: [
            ...(id
              ? [
                  ['calendar', userID, 'event', id],
                  ['calendar', userID, 'link', id],
                ]
              : []),
            ['calendar', userID, 'occurrences'],
            ['calendar', userID, 'search'],
            ['calendar', userID, 'reminders'],
          ],
          staleDetailPrefixes: id ? [['calendar', userID, 'event', id]] : undefined,
          staleEtagPaths: id ? [`/api/v1/calendar/events/${id}`] : undefined,
        };
      }
      if (rt === 'calendar') {
        return {
          app: 'calendar',
          prefixes: [
            ['calendar', userID, 'calendars'],
            ['calendar', userID, 'occurrences'],
            ['calendar', userID, 'reminders'],
          ],
          staleEtagPaths: ['/api/v1/calendars'],
        };
      }
      if (rt === 'calendar_trash') {
        return {
          app: 'calendar',
          prefixes: [
            ['calendar', userID, 'trash'],
            ['calendar', userID, 'search'],
          ],
        };
      }
      if (rt === 'calendar_collection_trash') {
        return {
          app: 'calendar',
          prefixes: [
            ['calendar', userID, 'calendar-trash'],
            ['calendar', userID, 'trash'],
          ],
        };
      }
      if (rt === 'sync_connection') {
        return { app: 'calendar', prefixes: [syncConnectionsKey(userID)] };
      }
      if (rt === 'preferences') {
        return {
          app: 'shared',
          prefixes: [
            ['settings', 'preferences', userID],
            ['calendar', userID, 'reminders'],
            ['tasks', userID, 'reminders'],
          ],
        };
      }
      return { app: 'calendar', prefixes: [['calendar', userID]] };

    case 'tasks':
      if (rt === 'column') {
        return {
          app: 'tasks',
          prefixes: [
            ['tasks', userID, 'columns'],
            ['tasks', userID, 'counts'],
          ],
        };
      }
      if (rt === 'task') {
        return {
          app: 'tasks',
          prefixes: [
            ...(id ? [['tasks', userID, 'detail', id]] : []),
            ['tasks', userID, 'list'],
            ['tasks', userID, 'paged'],
            ['tasks', userID, 'counts'],
            ['tasks', userID, 'calendar'],
            ['tasks', userID, 'linked'],
            ['tasks', userID, 'tags'],
            ['tasks', userID, 'reminders'],
            ['tags', userID],
          ],
          staleDetailPrefixes: id ? [['tasks', userID, 'detail', id]] : undefined,
          staleEtagPaths: id ? [`/api/v1/tasks/${id}`] : undefined,
        };
      }
      return {
        app: 'tasks',
        prefixes: [
          ['tasks', userID],
          ['tags', userID],
        ],
      };

    case 'drive':
      if (rt === 'storage_usage') return { app: 'drive', prefixes: [] };
      if (rt === 'trash_item') return { app: 'drive', prefixes: [['drive', userID, 'trash']] };
      if (rt === 'folder_layout') {
        return {
          app: 'drive',
          prefixes: [],
          driveParentCheck: { resourceID: id, parentID: id || parentID || '' },
        };
      }
      if (rt === 'storage') {
        return {
          app: 'drive',
          prefixes: [
            ['capabilities', userID],
            ['drive', userID],
            ['notes', userID],
          ],
        };
      }
      if (rt === 'item') {
        return {
          app: 'drive',
          prefixes: [
            ...(id
              ? [
                  ['drive', userID, 'item', id],
                  ['drive', 'preview-metadata', userID, id],
                  ['drive', 'details-metadata', userID, id],
                  ['notes', userID, 'note', id],
                  ['notes', userID, 'body', id],
                  ['notes', userID, 'related', id],
                ]
              : [['drive', 'preview-metadata', userID]]),
            ['notes', userID, 'list'],
            ['notes', userID, 'folders'],
            ['notes', userID, 'tags'],
            ['tags', userID],
          ],
          staleDetailPrefixes: id
            ? [
                ['drive', userID, 'item', id],
                ['notes', userID, 'note', id],
                ['notes', userID, 'body', id],
              ]
            : undefined,
          staleEtagPaths: id ? [`/api/v1/drive/items/${id}`, `/api/v1/notes/${id}`] : undefined,
          driveParentCheck: { resourceID: id, parentID },
          previewVersionResourceID: id || undefined,
        };
      }
      return {
        app: 'drive',
        prefixes: [
          ['drive', userID],
          ['drive', 'preview-metadata', userID],
          ['notes', userID, 'list'],
          ['notes', userID, 'folders'],
          ['notes', userID, 'tags'],
          ['tags', userID],
        ],
      };

    case 'notes':
      if (rt === 'scratchpad') return { app: 'notes', prefixes: [['notes', userID, 'scratchpad']] };
      if (rt === 'note_folder') {
        return {
          app: 'notes',
          prefixes: [
            ['notes', userID, 'folders'],
            ['notes', userID, 'list'],
            ['notes', userID, 'tags'],
            ['tags', userID],
          ],
          driveParentCheck: { resourceID: id },
        };
      }
      if (rt === 'note' || rt === 'note_metadata') {
        return {
          app: 'notes',
          prefixes: [
            ...(id
              ? [
                  ['notes', userID, 'note', id],
                  ['notes', userID, 'body', id],
                  ['notes', userID, 'related', id],
                  ['drive', userID, 'item', id],
                  ['drive', 'preview-metadata', userID, id],
                ]
              : [['drive', 'preview-metadata', userID]]),
            ['notes', userID, 'list'],
            ['notes', userID, 'tags'],
            ['notes', userID, 'property-suggestions'],
            ['tags', userID],
          ],
          staleDetailPrefixes: id
            ? [
                ['notes', userID, 'note', id],
                ['notes', userID, 'body', id],
              ]
            : undefined,
          staleEtagPaths: id ? [`/api/v1/notes/${id}`] : undefined,
          driveParentCheck: { resourceID: id, parentID },
          previewVersionResourceID: id || undefined,
        };
      }
      return {
        app: 'notes',
        prefixes: [
          ['notes', userID],
          ['tags', userID],
        ],
        driveParentCheck: { resourceID: id, parentID },
      };

    case 'contacts':
      if (rt === 'contact') {
        return {
          app: 'contacts',
          prefixes: [
            ...(id
              ? [
                  ['contacts', userID, 'card', id],
                  ['contacts', userID, 'vcard', id],
                ]
              : []),
            ['contacts', userID, 'list'],
            ['contacts', userID, 'books'],
            ['contacts', userID, 'groups'],
            ['contacts', userID, 'group-members'],
            ['contacts', userID, 'memberships'],
            ['contacts', userID, 'search'],
          ],
          staleDetailPrefixes: id ? [['contacts', userID, 'card', id]] : undefined,
          staleEtagPaths: id ? [`/api/v1/contacts/${id}`] : undefined,
        };
      }
      if (rt === 'address_book') {
        return {
          app: 'contacts',
          prefixes: [
            ['contacts', userID, 'books'],
            ['contacts', userID, 'dav-setup-books'],
            ...(id ? [['contacts', userID, 'list', id]] : [['contacts', userID, 'list']]),
          ],
        };
      }
      if (rt === 'contact_group') {
        return {
          app: 'contacts',
          prefixes: [
            ['contacts', userID, 'groups'],
            ['contacts', userID, 'group-members'],
            ['contacts', userID, 'memberships'],
            ['contacts', userID, 'list'],
          ],
        };
      }
      if (rt === 'contact_trash')
        return { app: 'contacts', prefixes: [['contacts', userID, 'trash']] };
      if (rt === 'address_book_trash') {
        return {
          app: 'contacts',
          prefixes: [
            ['contacts', userID, 'trash-books'],
            ['contacts', userID, 'trash'],
          ],
        };
      }
      return { app: 'contacts', prefixes: [['contacts', userID]] };

    case 'mail':
      if (rt === 'mail_rule') return { app: 'mail', prefixes: [['mail', userID, 'rules']] };
      if (rt === 'mail_rule_run')
        return {
          app: 'mail',
          prefixes: [
            ['mail', userID, 'rule-runs'],
            ['mail', userID, 'rules'],
          ],
        };
      if (rt === 'mail_unsubscribe')
        return {
          app: 'mail',
          prefixes: [
            ['mail', userID, 'unsubscribes'],
            ['mail', userID, 'message'],
          ],
        };
      if (rt === 'mail_follow_up') {
        return {
          app: 'mail',
          prefixes: [
            ['mail', userID, 'follow-ups'],
            ['mail', userID, 'conversation'],
            ['mail', userID, 'message'],
          ],
        };
      }
      if (rt === 'mail_view') {
        return {
          app: 'mail',
          prefixes: [
            ['mail', userID, 'views', 'list'],
            ...(id
              ? [
                  ['mail', userID, 'views', 'messages', id],
                  ['mail', userID, 'views', 'conversations', id],
                ]
              : [
                  ['mail', userID, 'views', 'messages'],
                  ['mail', userID, 'views', 'conversations'],
                ]),
            ['mail', userID, 'conversation'],
            ['mail', userID, 'message'],
          ],
        };
      }
      if (rt === 'mail_vip') {
        return {
          app: 'mail',
          prefixes: [
            ['mail', userID, 'vips'],
            ['mail', userID, 'views', 'list'],
            ['mail', userID, 'views', 'messages', 'vip'],
            ['mail', userID, 'views', 'conversations', 'vip'],
            ['mail', userID, 'conversation'],
          ],
        };
      }
      if (rt === 'mail_message') {
        return {
          app: 'mail',
          prefixes: [
            ...(id
              ? [
                  ['mail', userID, 'message', id],
                  ['mail', userID, 'message-html', id],
                  ['mail', userID, 'message-source', id],
                ]
              : []),
            ...(parentID
              ? [['mail', userID, 'conversation', parentID]]
              : [['mail', userID, 'conversation']]),
            ['mail', userID, 'messages'],
            ['mail', userID, 'conversations'],
            ['mail', userID, 'views'],
            ['mail', userID, 'folders'],
            ['mail', userID, 'search'],
          ],
          staleDetailPrefixes: id
            ? [
                ['mail', userID, 'message', id],
                ['mail', userID, 'message-html', id],
              ]
            : undefined,
          staleEtagPaths: id
            ? [`/api/v1/mail/messages/${id}`, `/api/v1/mail/messages/${id}/html`]
            : undefined,
        };
      }
      if (rt === 'mail_account')
        return {
          app: 'mail',
          prefixes: [
            ['mail', userID, 'accounts'],
            ['mail', userID, 'folders'],
          ],
        };
      if (rt === 'mail_folder') {
        return {
          app: 'mail',
          prefixes: [
            ['mail', userID, 'folders'],
            ['mail', userID, 'messages'],
            ['mail', userID, 'conversations'],
          ],
        };
      }
      if (rt === 'mail_draft') {
        return {
          app: 'mail',
          prefixes: [
            ['mail', userID, 'drafts-view'],
            ...(id ? [['mail', 'drafts', id]] : []),
            ...(parentID
              ? [['mail', userID, 'conversation', parentID]]
              : [['mail', userID, 'conversation']]),
            ['mail', userID, 'conversations'],
            ['mail', userID, 'messages'],
            ['mail', userID, 'message'],
            ['mail', userID, 'views'],
            ['mail', userID, 'folders'],
            ['mail', userID, 'search'],
          ],
        };
      }
      if (rt === 'mail_outbox') return { app: 'mail', prefixes: [['mail', userID, 'outbox']] };
      if (rt === 'mail_identity')
        return { app: 'mail', prefixes: [mailIdentitiesKey(userID), ['mail', userID, 'accounts']] };
      return { app: 'mail', prefixes: [['mail', userID]] };

    case 'notifications':
      return {
        app: 'shared',
        prefixes: [
          ['notifications', 'dismissals', userID],
          ['calendar', userID, 'reminders'],
          ['tasks', userID, 'reminders'],
        ],
      };

    case 'settings':
      if (rt === 'preferences') {
        return {
          app: 'shared',
          prefixes: [
            ['settings', 'preferences', userID],
            ['calendar', userID, 'reminders'],
            ['tasks', userID, 'reminders'],
          ],
        };
      }
      if (rt === 'push_device') {
        return {
          app: 'shared',
          prefixes: [
            ['notifications', 'web-push', 'devices', userID],
            ['notifications', 'web-push', 'subscriptions', userID],
          ],
        };
      }
      return { app: 'shared', prefixes: [], settingsUserScoped: true };

    case 'shares':
      return { app: 'shared', prefixes: [['shares', userID]] };

    default:
      return { prefixes: [[pillar, userID]] };
  }
}

function serializeChangesForBroadcast(changes: readonly SyncChangeItem[]): SerializedSyncChange[] {
  const deduped = new Map<string, SyncChangeItem>();
  for (const ch of changes) {
    const key = `${ch.pillar}\0${ch.resource_type}\0${ch.resource_id}\0${ch.parent_id ?? ''}\0${ch.op}`;
    const prev = deduped.get(key);
    if (!prev || ch.seq >= prev.seq) deduped.set(key, ch);
  }
  return [...deduped.values()]
    .sort((a, b) => (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0))
    .map((ch) => ({
      seq: ch.seq.toString(10),
      pillar: ch.pillar,
      resource_type: ch.resource_type,
      resource_id: ch.resource_id,
      ...(ch.parent_id ? { parent_id: ch.parent_id } : {}),
      op: ch.op,
    }));
}

function deserializeChangesFromBroadcast(raw: readonly SerializedSyncChange[]): SyncChangeItem[] {
  const out: SyncChangeItem[] = [];
  for (const item of raw) {
    const seq = parseLatestSeq(item.seq);
    if (seq === undefined) continue;
    out.push({
      seq,
      pillar: item.pillar,
      resource_type: item.resource_type,
      resource_id: item.resource_id,
      ...(item.parent_id ? { parent_id: item.parent_id } : {}),
      op: item.op === 'delete' ? 'delete' : 'upsert',
    });
  }
  return out;
}

const surgicalBatchQueues = new WeakMap<QueryClient, Promise<unknown>>();

export function applySurgicalChangesBatch(
  changes: readonly SyncChangeItem[],
  ctx: SurgicalPatchContext,
  options?: {
    readonly broadcast?: boolean;
    readonly broadcastChanges?: boolean;
    readonly syncSeq?: bigint;
    readonly advanceSyncSeq?: boolean;
  },
): Promise<SurgicalPatchResult> {
  const prev = surgicalBatchQueues.get(ctx.queryClient) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(() => runSurgicalChangesBatch(changes, ctx, options));
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  surgicalBatchQueues.set(ctx.queryClient, tail);
  return next;
}

async function runSurgicalChangesBatch(
  changes: readonly SyncChangeItem[],
  ctx: SurgicalPatchContext,
  options?: {
    readonly broadcast?: boolean;
    readonly broadcastChanges?: boolean;
    readonly syncSeq?: bigint;
    readonly advanceSyncSeq?: boolean;
  },
): Promise<SurgicalPatchResult> {
  const { userID, queryClient, store, isLeader, broadcastCachePatch, now = Date.now } = ctx;
  const patchedHashSet = new Set<string>();
  const removedKeyMap = new Map<string, readonly unknown[]>();
  const invalidatedKeyMap = new Map<string, readonly unknown[]>();
  const recordKeySet = new Set<string>();

  let refreshStorageUsage = false;
  let refreshBirthdays = false;
  let refreshEventDeletedNotices = false;
  let refreshEventDeletedNoticesIfFlagged = false;
  let noteAttachmentInvalidateAll = false;
  const noteRefreshSignals: Array<{ readonly itemID?: string; readonly reconnect: boolean }> = [];
  const osSweepPillars = new Set<'mail' | 'calendar' | 'task'>();
  const contactVIPResourceTypes = new Set<string>();
  const noteAttachmentExcludeIDs = new Set<string>();

  const canWriteStore = Boolean(
    isLeader && store && store.userID === userID && !store.isDisabled(),
  );
  const expectedGen = canWriteStore ? store!.getGeneration() : undefined;

  let maxSeq = options?.syncSeq;
  for (const ch of changes) {
    if (maxSeq === undefined || ch.seq > maxSeq) maxSeq = ch.seq;
  }

  // Group IndexedDB snapshots per app and keep the in-memory copy updated after every patch/delete
  // so multiple deletes in one catch-up never read stale pre-delete data and resurrect earlier items.
  const snapshotsByAppCache = new Map<CacheApp, QuerySnapshot[]>();
  const loadAppSnapshots = async (app: CacheApp): Promise<QuerySnapshot[]> => {
    if (!canWriteStore) return [];
    let cached = snapshotsByAppCache.get(app);
    if (!cached) {
      cached = [...(await store!.listSnapshots(app).catch(() => []))];
      snapshotsByAppCache.set(app, cached);
    }
    return cached;
  };
  const updateCachedSnapshot = (updated: QuerySnapshot) => {
    const list = snapshotsByAppCache.get(updated.app);
    if (!list) return;
    const idx = list.findIndex((s) => s.queryHash === updated.queryHash);
    if (idx >= 0) list[idx] = updated;
    else list.push(updated);
  };
  const removeCachedSnapshot = (queryHash: string) => {
    for (const list of snapshotsByAppCache.values()) {
      const idx = list.findIndex((s) => s.queryHash === queryHash);
      if (idx >= 0) list.splice(idx, 1);
    }
  };

  const upsertInvalidateKeys = new Map<string, { queryKey: readonly unknown[]; maxSeq: bigint }>();
  const addInvalidateKey = (queryKey: readonly unknown[], seq: bigint) => {
    const h = hashKey(queryKey);
    const prev = upsertInvalidateKeys.get(h);
    if (!prev || seq > prev.maxSeq) upsertInvalidateKeys.set(h, { queryKey, maxSeq: seq });
  };

  const touchedApps = new Set<CacheApp>();
  const driveParentChecks: Array<{ resourceID: string; parentID?: string; seq: bigint }> = [];
  const previewVersionChecks = new Map<string, bigint>();
  let settingsUserScopedSeq: bigint | undefined;

  for (const change of changes) {
    const { pillar, resource_type: rt, resource_id: id, seq, op } = change;

    // Collect pillar side effects.
    if (pillar === 'calendar') {
      if (rt === 'event' || rt === 'calendar' || !rt) {
        refreshEventDeletedNotices = true;
        osSweepPillars.add('calendar');
      }
    } else if (pillar === 'tasks') {
      if (rt !== 'column') {
        refreshEventDeletedNoticesIfFlagged = true;
        osSweepPillars.add('task');
      }
    } else if (pillar === 'contacts') {
      contactVIPResourceTypes.add(rt);
      if (rt === 'contact' || rt === 'address_book' || !rt) {
        refreshBirthdays = true;
        refreshEventDeletedNotices = true;
      }
    } else if (pillar === 'mail') {
      if (
        rt !== 'mail_rule' &&
        rt !== 'mail_rule_run' &&
        rt !== 'mail_unsubscribe' &&
        rt !== 'mail_view' &&
        rt !== 'mail_vip'
      ) {
        osSweepPillars.add('mail');
      }
    } else if (pillar === 'drive') {
      refreshStorageUsage = true;
      if (rt === 'storage') {
        noteRefreshSignals.push({ reconnect: true });
        noteAttachmentInvalidateAll = true;
      } else if (rt === 'item' && id) {
        noteRefreshSignals.push({ itemID: id, reconnect: false });
        noteAttachmentExcludeIDs.add(id);
      }
    } else if (pillar === 'notes') {
      if (rt === 'scratchpad') {
        noteRefreshSignals.push({ itemID: 'scratchpad', reconnect: false });
      }
      if (rt === 'note_folder') {
        noteRefreshSignals.push({ reconnect: false });
      }
    }

    if (op === 'delete') {
      const spec = buildDeleteSpec(userID, change);
      if (spec) {
        touchedApps.add(spec.app);
        const stamp = now();
        const handledHashes = new Set<string>();

        // 1. Surgically remove detail queries and filter cached lists in TanStack Query.
        // Never advance a list query's `seq` on an in-place delete so earlier/concurrent
        // upserts in the same list are never mistakenly skipped as already up to date.
        const appsToScan: CacheApp[] =
          spec.app === 'drive'
            ? ['drive', 'notes']
            : spec.app === 'notes'
              ? ['notes', 'drive']
              : [spec.app];
        const preloadedSnapsByHash = new Map<string, QuerySnapshot>();
        if (canWriteStore) {
          for (const scanApp of appsToScan) {
            for (const s of await loadAppSnapshots(scanApp)) {
              preloadedSnapsByHash.set(s.queryHash, s);
            }
          }
        }
        withoutQueryPersistence(queryClient, () => {
          for (const query of queryClient.getQueryCache().getAll()) {
            if (isQueryAtOrAfterSeq(queryClient, query.queryHash, seq)) continue;
            if (matchesAnyPrefix(query.queryKey, spec.detailPrefixes)) {
              handledHashes.add(query.queryHash);
              removedKeyMap.set(query.queryHash, query.queryKey);
              if (query.state.fetchStatus === 'fetching') {
                void queryClient.cancelQueries({ queryKey: query.queryKey, exact: true });
              }
              queryClient.removeQueries({ queryKey: query.queryKey, exact: true });
              continue;
            }
            if (!spec.listPredicate(query.queryKey)) continue;
            const isFetching = query.state.fetchStatus === 'fetching';
            const isFetchMore = Boolean(query.state.fetchMeta?.fetchMore);
            if (isFetching) {
              // An in-flight pre-delete fetch could resurrect the deleted item when it resolves.
              if (!isFetchMore) {
                void queryClient.cancelQueries({ queryKey: query.queryKey, exact: true });
                addInvalidateKey(query.queryKey, seq);
              } else {
                const targetKey = query.queryKey;
                void Promise.resolve(query.promise).finally(() => {
                  void queryClient.invalidateQueries({ queryKey: targetKey, exact: true });
                });
              }
            }
            if (query.state.data === undefined) continue;
            const { changed, next } = removeItemFromQueryData(query.state.data, spec.itemMatches);
            if (!changed) continue;
            handledHashes.add(query.queryHash);
            const wasInvalidated = query.state.isInvalidated;
            queryClient.setQueryData(query.queryKey, next, { updatedAt: stamp });
            if (wasInvalidated) {
              void queryClient.invalidateQueries({
                queryKey: query.queryKey,
                exact: true,
                refetchType: 'none',
              });
            }
            if (canWriteStore) {
              const cls = classifyQuerySnapshot(query.queryKey, userID, next);
              if (cls) {
                patchedHashSet.add(query.queryHash);
                const existingObs = getQuerySeq(queryClient, query.queryHash);
                const preservedSeq =
                  existingObs !== undefined
                    ? existingObs.toString(10)
                    : preloadedSnapsByHash.get(query.queryHash)?.seq;
                const updatedSnap: QuerySnapshot = {
                  queryHash: query.queryHash,
                  queryKey: query.queryKey,
                  app: cls.app,
                  tier: cls.tier,
                  data: next,
                  dataUpdatedAt: stamp,
                  byteSize: 0,
                  lastAccessedAt: stamp,
                  ...(preservedSeq !== undefined ? { seq: preservedSeq } : {}),
                };
                updateCachedSnapshot(updatedSnap);
                void store!.putSnapshot(
                  {
                    queryHash: query.queryHash,
                    queryKey: query.queryKey,
                    app: cls.app,
                    tier: cls.tier,
                    data: next,
                    dataUpdatedAt: stamp,
                    ...(preservedSeq !== undefined ? { seq: preservedSeq } : {}),
                  },
                  expectedGen,
                );
              }
            }
          }
        });

        // 2. Patch IndexedDB records, ETags, and any snapshots not currently in QueryClient.
        if (canWriteStore) {
          recordKeySet.add(`${spec.app}:${spec.entityType}:${id}`);
          void store!.deleteRecord(spec.app, spec.entityType, id, expectedGen);
          if (spec.app === 'mail' && spec.entityType === 'mail_message' && change.parent_id) {
            recordKeySet.add(`mail:mail_conversation:${change.parent_id}`);
            void store!.deleteRecord('mail', 'mail_conversation', change.parent_id, expectedGen);
          }
          for (const etagPath of spec.etagPaths) {
            void store!.deleteETag(etagPath, expectedGen);
          }
          for (const removedHash of removedKeyMap.keys()) {
            removeCachedSnapshot(removedHash);
            void store!.deleteSnapshot(removedHash, expectedGen);
          }

          for (const scanApp of appsToScan) {
            const snaps = await loadAppSnapshots(scanApp);
            for (let i = snaps.length - 1; i >= 0; i -= 1) {
              const snap = snaps[i]!;
              if (handledHashes.has(snap.queryHash)) continue;
              if (isSnapshotAtOrAfterSeq(snap.seq, seq)) continue;
              if (matchesAnyPrefix(snap.queryKey, spec.detailPrefixes)) {
                removedKeyMap.set(snap.queryHash, snap.queryKey);
                snaps.splice(i, 1);
                void store!.deleteSnapshot(snap.queryHash, expectedGen);
                continue;
              }
              if (!spec.listPredicate(snap.queryKey)) continue;
              const { changed, next } = removeItemFromQueryData(snap.data, spec.itemMatches);
              if (!changed) continue;
              patchedHashSet.add(snap.queryHash);
              // Keep existing snap.seq untouched so earlier upserts in the same list still refresh.
              const updatedSnap: QuerySnapshot = {
                ...snap,
                data: next,
                dataUpdatedAt: stamp,
                lastAccessedAt: stamp,
              };
              snaps[i] = updatedSnap;
              void store!.putSnapshot(
                {
                  queryHash: snap.queryHash,
                  queryKey: snap.queryKey,
                  app: snap.app,
                  tier: snap.tier,
                  data: next,
                  dataUpdatedAt: stamp,
                  ...(snap.seq !== undefined ? { seq: snap.seq } : {}),
                },
                expectedGen,
              );
            }
          }
        }

        // Queue any lightweight dependent prefixes (e.g. task counts/tags, calendar reminders)
        // and evict matching stale IndexedDB snapshots so off-screen apps don't hydrate pre-delete counts.
        const extraPrefixes = spec.extraInvalidatePrefixes ?? [];
        for (const extra of extraPrefixes) {
          addInvalidateKey(extra, seq);
        }
        if (canWriteStore && extraPrefixes.length > 0) {
          for (const scanApp of appsToScan) {
            const snaps = await loadAppSnapshots(scanApp);
            for (let i = snaps.length - 1; i >= 0; i -= 1) {
              const snap = snaps[i]!;
              if (isSnapshotAtOrAfterSeq(snap.seq, seq)) continue;
              if (matchesAnyPrefix(snap.queryKey, extraPrefixes)) {
                snaps.splice(i, 1);
                void store!.deleteSnapshot(snap.queryHash, expectedGen);
              }
            }
          }
        }
        continue;
      }
    }

    // Upsert (or delete for a resource without a dedicated in-place remover).
    const targets = buildUpsertTargets(userID, change);
    if (targets.app) touchedApps.add(targets.app);
    for (const prefix of targets.prefixes) addInvalidateKey(prefix, seq);
    if (targets.driveParentCheck) {
      driveParentChecks.push({ ...targets.driveParentCheck, seq });
    }
    if (targets.previewVersionResourceID) {
      const prev = previewVersionChecks.get(targets.previewVersionResourceID);
      if (prev === undefined || seq > prev)
        previewVersionChecks.set(targets.previewVersionResourceID, seq);
    }
    if (targets.settingsUserScoped) {
      if (settingsUserScopedSeq === undefined || seq > settingsUserScopedSeq)
        settingsUserScopedSeq = seq;
    }

    // Clear stale detail snapshots & detail ETags in IndexedDB so cold hydration never paints pre-edit detail.
    if (canWriteStore) {
      if (pillar === 'mail' && rt === 'mail_message') {
        if (id) {
          recordKeySet.add(`mail:mail_message:${id}`);
          void store!.deleteRecord('mail', 'mail_message', id, expectedGen);
        }
        if (change.parent_id) {
          recordKeySet.add(`mail:mail_conversation:${change.parent_id}`);
          void store!.deleteRecord('mail', 'mail_conversation', change.parent_id, expectedGen);
        }
      }
      for (const etagPath of targets.staleEtagPaths ?? []) {
        void store!.deleteETag(etagPath, expectedGen);
      }
      const prefixesToClear = [...targets.prefixes, ...(targets.staleDetailPrefixes ?? [])];
      if (
        (prefixesToClear.length > 0 || targets.driveParentCheck || targets.settingsUserScoped) &&
        targets.app
      ) {
        const appsToScan: CacheApp[] =
          targets.app === 'drive'
            ? ['drive', 'notes']
            : targets.app === 'notes'
              ? ['notes', 'drive']
              : [targets.app];
        for (const scanApp of appsToScan) {
          const snaps = await loadAppSnapshots(scanApp);
          for (let i = snaps.length - 1; i >= 0; i -= 1) {
            const snap = snaps[i]!;
            if (isSnapshotAtOrAfterSeq(snap.seq, seq)) continue;
            const matchesPrefix =
              prefixesToClear.length > 0 && matchesAnyPrefix(snap.queryKey, prefixesToClear);
            const matchesDriveParent = Boolean(
              targets.driveParentCheck &&
              driveListingMatchesParentOrItem(
                snap.queryKey,
                snap.data,
                userID,
                targets.driveParentCheck.resourceID,
                targets.driveParentCheck.parentID,
              ),
            );
            const matchesSettings = Boolean(
              targets.settingsUserScoped &&
              snap.queryKey[0] === 'settings' &&
              (snap.queryKey[1] === userID || snap.queryKey[2] === userID),
            );
            if (matchesPrefix || matchesDriveParent || matchesSettings) {
              snaps.splice(i, 1);
              void store!.deleteSnapshot(snap.queryHash, expectedGen);
            }
          }
        }
      }
    }
  }

  // Apply collected surgical invalidations in TanStack Query, respecting per-query seq monotonicity.
  const invalidateIfBehind = (
    queryKey: readonly unknown[],
    seq: bigint,
    extraPredicate?: (q: Query) => boolean,
  ) => {
    const h = hashKey(queryKey);
    invalidatedKeyMap.set(h, queryKey);
    void queryClient.invalidateQueries({
      queryKey,
      predicate: (query) =>
        !isQueryAtOrAfterSeq(queryClient, query.queryHash, seq) &&
        (extraPredicate ? extraPredicate(query) : true),
    });
  };

  for (const { queryKey, maxSeq: seq } of upsertInvalidateKeys.values()) {
    invalidateIfBehind(queryKey, seq);
  }

  // Surgical Drive parent/item listing invalidation.
  if (driveParentChecks.length > 0) {
    const matchedDriveHashes = new Set<string>();
    for (const query of queryClient.getQueryCache().findAll({ queryKey: ['drive', userID] })) {
      for (const check of driveParentChecks) {
        if (isQueryAtOrAfterSeq(queryClient, query.queryHash, check.seq)) continue;
        if (
          driveListingMatchesParentOrItem(
            query.queryKey,
            query.state.data,
            userID,
            check.resourceID,
            check.parentID,
          )
        ) {
          matchedDriveHashes.add(query.queryHash);
          invalidatedKeyMap.set(query.queryHash, query.queryKey);
          break;
        }
      }
    }
    if (matchedDriveHashes.size > 0) {
      void queryClient.invalidateQueries({
        queryKey: ['drive', userID],
        predicate: (query) => matchedDriveHashes.has(query.queryHash),
      });
    }
  }

  // Surgical preview-version-check invalidation matching resource_id in URL.
  if (previewVersionChecks.size > 0) {
    void queryClient.invalidateQueries({
      queryKey: ['drive', 'preview-version-check'],
      predicate: (query) => {
        const url = query.queryKey[2];
        if (typeof url !== 'string') return false;
        for (const [resID, seq] of previewVersionChecks) {
          if (url.includes(resID) && !isQueryAtOrAfterSeq(queryClient, query.queryHash, seq)) {
            return true;
          }
        }
        return false;
      },
    });
  }

  if (settingsUserScopedSeq !== undefined) {
    const seq = settingsUserScopedSeq;
    void queryClient.invalidateQueries({
      queryKey: ['settings'],
      predicate: (query) =>
        (query.queryKey[1] === userID || query.queryKey[2] === userID) &&
        !isQueryAtOrAfterSeq(queryClient, query.queryHash, seq),
    });
  }

  // Persist advanced sync_seq and wait for leader IDB writes before broadcasting to followers.
  if (canWriteStore) {
    if (maxSeq !== undefined && options?.advanceSyncSeq !== false) {
      void store!.setSyncSeq(maxSeq, expectedGen);
    }
    await store!.flush();
  }

  const patchedQueryHashes = [...patchedHashSet];
  const removedQueryKeys = [...removedKeyMap.values()];
  const invalidatedQueryKeys = [...invalidatedKeyMap.values()];
  const recordKeys = [...recordKeySet];
  const serializedChanges =
    options?.broadcastChanges && changes.length > 0
      ? serializeChangesForBroadcast(changes)
      : undefined;

  if (
    options?.broadcast &&
    isLeader &&
    broadcastCachePatch &&
    (patchedQueryHashes.length > 0 ||
      removedQueryKeys.length > 0 ||
      invalidatedQueryKeys.length > 0 ||
      recordKeys.length > 0 ||
      (serializedChanges && serializedChanges.length > 0))
  ) {
    const singleApp = touchedApps.size === 1 ? [...touchedApps][0] : undefined;
    broadcastCachePatch({
      ...(singleApp ? { app: singleApp } : {}),
      ...(patchedQueryHashes.length > 0 ? { queryHashes: patchedQueryHashes } : {}),
      ...(removedQueryKeys.length > 0 ? { removedQueryKeys } : {}),
      ...(invalidatedQueryKeys.length > 0 ? { queryKeys: invalidatedQueryKeys } : {}),
      ...(recordKeys.length > 0 ? { recordKeys } : {}),
      ...(serializedChanges && serializedChanges.length > 0 ? { changes: serializedChanges } : {}),
      ...(maxSeq !== undefined ? { syncSeq: maxSeq.toString(10) } : {}),
      kind: 'delta',
    });
  }

  return {
    patchedQueryHashes,
    removedQueryKeys,
    invalidatedQueryKeys,
    recordKeys,
    maxSeq,
    sideEffects: {
      noteRefreshSignals,
      osSweepPillars,
      refreshStorageUsage,
      refreshBirthdays,
      refreshEventDeletedNotices,
      refreshEventDeletedNoticesIfFlagged,
      contactVIPResourceTypes,
      noteAttachmentExcludeIDs,
      noteAttachmentInvalidateAll,
    },
  };
}

export interface CatchUpFromSyncChangesOptions extends SurgicalPatchContext {
  readonly since: bigint;
  readonly fetchSyncChanges?: FetchSyncChangesFn;
  readonly maxChanges?: number;
  readonly pageLimit?: number;
  readonly signal?: AbortSignal;
}

export type CatchUpResult =
  | {
      readonly outcome: 'patched';
      readonly appliedCount: number;
      readonly pageCount: number;
      readonly latestSeq: bigint;
      readonly result: SurgicalPatchResult;
    }
  | {
      readonly outcome: 'rebuild';
      readonly reason: 'cursor_expired' | 'backlog_too_large' | 'invalid_cursor';
      readonly latestSeq?: bigint;
      readonly pageCount: number;
    }
  | {
      readonly outcome: 'aborted';
      readonly pageCount: number;
    }
  | {
      readonly outcome: 'error';
      readonly error: unknown;
      readonly pageCount: number;
    };

/**
 * Paginates `GET /api/v1/sync/changes?since=<seq>` in the leader tab and
 * applies all changes surgically to IndexedDB + TanStack Query, returning
 * `{ outcome: 'rebuild' }` ONLY on HTTP 410 `cursor_expired`, backlogs
 * exceeding `maxChanges` (5,000), or a non-advancing cursor.
 */
export async function catchUpFromSyncChanges(
  options: CatchUpFromSyncChangesOptions,
): Promise<CatchUpResult> {
  const {
    since,
    fetchSyncChanges = defaultFetchSyncChanges,
    maxChanges = MAX_SYNC_CHANGES_BACKLOG,
    pageLimit = SYNC_CHANGES_PAGE_LIMIT,
    signal,
  } = options;

  let cursor = since;
  let latestSeq = since;
  let pageCount = 0;
  const collected: SyncChangeItem[] = [];

  for (;;) {
    if (signal?.aborted) return { outcome: 'aborted', pageCount };
    let page: SyncChangesPage;
    try {
      page = await fetchSyncChanges({ since: cursor, limit: pageLimit, signal });
    } catch (err) {
      if (signal?.aborted) return { outcome: 'aborted', pageCount };
      if (err instanceof SyncCursorExpiredError) {
        return {
          outcome: 'rebuild',
          reason: 'cursor_expired',
          latestSeq: err.latestSeq,
          pageCount,
        };
      }
      return { outcome: 'error', error: err, pageCount };
    }

    if (signal?.aborted) return { outcome: 'aborted', pageCount };
    pageCount += 1;
    if (page.latestSeq > latestSeq) latestSeq = page.latestSeq;

    const prevCursor = cursor;
    for (const item of page.items) {
      collected.push(item);
      if (item.seq > cursor) cursor = item.seq;
    }

    // Strictly rebuild when backlog exceeds 5,000 changes (5,000 exact with hasMore=false succeeds).
    if (collected.length > maxChanges || (collected.length === maxChanges && page.hasMore)) {
      return {
        outcome: 'rebuild',
        reason: 'backlog_too_large',
        latestSeq: page.latestSeq > latestSeq ? page.latestSeq : latestSeq,
        pageCount,
      };
    }

    if (!page.hasMore) break;

    // Guard against a broken server returning hasMore=true with empty or non-advancing cursor.
    if (page.items.length === 0 || cursor <= prevCursor) {
      return { outcome: 'rebuild', reason: 'invalid_cursor', latestSeq, pageCount };
    }
  }

  if (signal?.aborted) return { outcome: 'aborted', pageCount };

  const finalSeq = cursor > latestSeq ? cursor : latestSeq;
  const result = await applySurgicalChangesBatch(collected, options, {
    broadcast: true,
    broadcastChanges: true,
    syncSeq: finalSeq,
  });

  return {
    outcome: 'patched',
    appliedCount: collected.length,
    pageCount,
    latestSeq: finalSeq,
    result,
  };
}

export interface RebuildWorkspaceCacheOptions {
  readonly userID: string;
  readonly store: UserCacheStore | null;
  readonly isLeader: boolean;
  readonly latestSeq?: bigint;
  readonly refreshAll: () => void;
  readonly notifyNoteRefresh: (signal: {
    readonly itemID?: string;
    readonly reconnect: boolean;
  }) => void;
  readonly broadcastCachePatch?: (patch: CachePatchNotice) => void;
}

/**
 * Full cache rebuild fallback used ONLY on `410 cursor_expired`, SSE
 * `resync.required (cursor_expired)`, or delta backlogs exceeding 5,000 changes.
 * Wipes stale IndexedDB entries in place (preserving cache-enabled mode while
 * bumping generation), anchors `sync_seq`, refreshes active queries, and
 * broadcasts `kind: 'rebuild'` to follower tabs.
 */
export async function rebuildWorkspaceCache(options: RebuildWorkspaceCacheOptions): Promise<void> {
  const { userID, store, isLeader, latestSeq, refreshAll, notifyNoteRefresh, broadcastCachePatch } =
    options;

  if (isLeader && store && store.userID === userID && !store.isDisabled()) {
    const nextGen = await store.wipe({
      deleteDatabase: false,
      terminal: false,
      disableCache: false,
    });
    if (latestSeq !== undefined) {
      await store.setSyncSeq(latestSeq, nextGen);
    }
    await store.flush();
  }

  refreshAll();
  notifyNoteRefresh({ reconnect: true });

  if (isLeader && broadcastCachePatch) {
    broadcastCachePatch({
      kind: 'rebuild',
      ...(latestSeq !== undefined ? { syncSeq: latestSeq.toString(10) } : {}),
    });
  }
}

export interface LivePillarDispatchContext {
  readonly userID: string;
  readonly queryClient: QueryClient;
  readonly store: UserCacheStore | null;
  readonly isLeader: boolean;
  readonly suppressSyncSeqAdvance?: boolean;
  readonly queueDriveRefresh: (match?: (query: Query) => boolean) => void;
  readonly queueMailRefresh: (match?: (query: Query) => boolean) => void;
  readonly queueBirthdayRefresh: () => void;
  readonly queueTasksRefresh: (match?: (query: Query) => boolean) => void;
  readonly queueEventDeletedNoticesRefresh: () => void;
  readonly queueEventDeletedNoticesIfFlagged: () => void;
  readonly queuePreferencesRefresh: () => void;
  readonly invalidateStorageUsage: () => void;
  readonly notifyNoteRefresh: (signal: {
    readonly itemID?: string;
    readonly reconnect: boolean;
  }) => void;
  readonly broadcastCachePatch?: (patch: CachePatchNotice) => void;
}

export function applySurgicalSideEffects(
  fx: SurgicalSideEffects,
  ctx: Pick<
    LivePillarDispatchContext,
    | 'userID'
    | 'queryClient'
    | 'invalidateStorageUsage'
    | 'queueBirthdayRefresh'
    | 'queueEventDeletedNoticesRefresh'
    | 'queueEventDeletedNoticesIfFlagged'
    | 'notifyNoteRefresh'
  >,
): void {
  const { userID, queryClient } = ctx;
  if (fx.refreshStorageUsage) ctx.invalidateStorageUsage();
  if (fx.refreshBirthdays) ctx.queueBirthdayRefresh();
  if (fx.refreshEventDeletedNotices) ctx.queueEventDeletedNoticesRefresh();
  else if (fx.refreshEventDeletedNoticesIfFlagged) ctx.queueEventDeletedNoticesIfFlagged();
  if (fx.osSweepPillars.size > 0) requestOSSweep(userID, [...fx.osSweepPillars]);
  for (const rt of fx.contactVIPResourceTypes) {
    invalidateMailVIPQueriesOnContactChange(queryClient, userID, rt);
  }
  if (fx.noteAttachmentInvalidateAll) {
    void queryClient.invalidateQueries({ queryKey: ['note-attachments', userID] });
  } else if (fx.noteAttachmentExcludeIDs.size > 0) {
    void queryClient.invalidateQueries({
      queryKey: ['note-attachments', userID],
      predicate: ({ queryKey }) =>
        typeof queryKey[2] !== 'string' || !fx.noteAttachmentExcludeIDs.has(queryKey[2]),
    });
  }
  for (const sig of fx.noteRefreshSignals) ctx.notifyNoteRefresh(sig);
}

/**
 * Surgical per-resource handler for live SSE `item.changed` and `sync.status`
 * events. Replaces coarse root invalidations (`['calendar']`, `['tasks']`,
 * `['drive']` + `['notes']`, `['contacts']`, `['tags']`) with user-scoped,
 * resource-scoped, `workspace_changes` `seq`-gated updates.
 */
export function dispatchLivePillarEvent(
  eventName: 'item.changed' | 'sync.status',
  payload: Record<string, unknown>,
  eventSeq: bigint | undefined,
  ctx: LivePillarDispatchContext,
): void {
  const pillar = typeof payload.pillar === 'string' ? payload.pillar : '';
  if (!pillar) return;
  const { userID, queryClient, store, isLeader } = ctx;
  const rt = typeof payload.resource_type === 'string' ? payload.resource_type : undefined;
  const resID =
    typeof payload.resource_id === 'string' && payload.resource_id
      ? payload.resource_id
      : undefined;
  const parentID = typeof payload.parent_id === 'string' ? payload.parent_id : undefined;

  const invalidateScoped = (queryKey: readonly unknown[], extra?: (query: Query) => boolean) => {
    void queryClient.invalidateQueries({
      queryKey,
      predicate: (query) =>
        !isQueryAtOrAfterSeq(queryClient, query.queryHash, eventSeq) &&
        (extra ? extra(query) : true),
    });
  };

  const invalidatePreviewFor = (id: string | undefined) => {
    if (id) {
      invalidateScoped(['drive', 'preview-metadata', userID, id]);
      invalidateScoped(['drive', 'details-metadata', userID, id]);
      invalidateScoped(
        ['drive', 'preview-version-check'],
        ({ queryKey }) => typeof queryKey[2] === 'string' && queryKey[2].includes(id),
      );
    } else {
      invalidateScoped(['drive', 'preview-metadata', userID]);
      invalidateScoped(['drive', 'preview-version-check']);
    }
  };

  const driveMatcher = (id: string | undefined, parent: string | undefined) => (query: Query) => {
    if (isQueryAtOrAfterSeq(queryClient, query.queryHash, eventSeq)) return false;
    const qk = query.queryKey;
    if (qk[0] !== 'drive' || qk[1] !== userID) return false;
    if (qk[2] === 'item') return Boolean(id && qk[3] === id);
    if (qk[2] === 'trash') return false;
    return driveListingMatchesParentOrItem(qk, query.state.data, userID, id ?? '', parent);
  };

  // Surgical in-place delete patching for both TanStack Query and IndexedDB.
  if (eventName === 'item.changed' && payload.op === 'delete' && rt && resID) {
    const change: SyncChangeItem = {
      seq: eventSeq ?? 0n,
      pillar,
      resource_type: rt,
      resource_id: resID,
      ...(parentID ? { parent_id: parentID } : {}),
      op: 'delete',
    };
    const activeStore =
      isLeader && store && store.userID === userID && !store.isDisabled() ? store : null;
    void applySurgicalChangesBatch(
      [change],
      {
        userID,
        queryClient,
        store: activeStore,
        isLeader,
        broadcastCachePatch: ctx.broadcastCachePatch,
      },
      {
        broadcast: isLeader,
        broadcastChanges: isLeader,
        syncSeq: eventSeq,
        advanceSyncSeq: !ctx.suppressSyncSeqAdvance,
      },
    )
      .then((res) => applySurgicalSideEffects(res.sideEffects, ctx))
      .catch(() => {});
    return;
  }

  switch (pillar) {
    case 'mail':
      if (eventName === 'item.changed') {
        if (rt === 'mail_rule') {
          invalidateScoped(mailRulesKey(userID));
          break;
        }
        if (rt === 'mail_rule_run') {
          invalidateScoped(mailRuleRunsKey(userID));
          invalidateScoped(mailRulesKey(userID));
          break;
        }
        if (rt === 'mail_unsubscribe') {
          invalidateScoped(mailUnsubscribesKey(userID));
          invalidateScoped(mailMessageDetailPrefixKey(userID));
          notifyMailUnsubscribeEvent(userID, resID);
          break;
        }
        if (rt === 'mail_follow_up') {
          invalidateFollowUpQueries(queryClient, userID);
          requestOSSweep(userID, ['mail']);
          break;
        }
        if (rt === 'mail_view') {
          invalidateMailViewQueries(queryClient, userID, resID);
          break;
        }
        if (rt === 'mail_vip') {
          invalidateMailVIPQueries(queryClient, userID);
          break;
        }
        if (rt === 'mail_account') {
          invalidateScoped(mailAccountsKey(userID));
          invalidateScoped(mailFoldersKey(userID));
          break;
        }
        if (rt === 'mail_draft') {
          invalidateScoped(['mail', userID, 'drafts-view']);
          if (resID) invalidateScoped(['mail', 'drafts', resID]);
          invalidateScoped(
            parentID
              ? ['mail', userID, 'conversation', parentID]
              : ['mail', userID, 'conversation'],
          );
          invalidateScoped(['mail', userID, 'conversations']);
          invalidateScoped(['mail', userID, 'messages']);
          invalidateScoped(['mail', userID, 'message']);
          invalidateScoped(['mail', userID, 'views']);
          invalidateScoped(mailFoldersKey(userID));
          invalidateScoped(['mail', userID, 'search']);
          break;
        }
        if (rt === 'mail_outbox') {
          invalidateScoped(['mail', userID, 'outbox']);
          break;
        }
        if (rt === 'mail_identity') {
          invalidateScoped(mailIdentitiesKey(userID));
          invalidateScoped(mailAccountsKey(userID));
          break;
        }
        if (rt === 'mail_message' && resID) {
          ctx.queueMailRefresh((q) => {
            if (isQueryAtOrAfterSeq(queryClient, q.queryHash, eventSeq)) return false;
            const k2 = q.queryKey[2];
            if (k2 === 'message' || k2 === 'message-html' || k2 === 'message-source')
              return q.queryKey[3] === resID;
            if (k2 === 'conversation') return !parentID || q.queryKey[3] === parentID;
            return (
              k2 === 'messages' ||
              k2 === 'conversations' ||
              k2 === 'views' ||
              k2 === 'folders' ||
              k2 === 'search' ||
              k2 === 'list'
            );
          });
          requestOSSweep(userID, ['mail']);
          break;
        }
      }
      ctx.queueMailRefresh(
        eventSeq !== undefined
          ? (q) => !isQueryAtOrAfterSeq(queryClient, q.queryHash, eventSeq)
          : undefined,
      );
      requestOSSweep(userID, ['mail']);
      break;

    case 'calendar':
      if (eventName === 'item.changed') {
        if (rt === 'event') {
          if (resID) {
            invalidateScoped(['calendar', userID, 'event', resID]);
            invalidateScoped(['calendar', userID, 'link', resID]);
          }
          invalidateScoped(['calendar', userID, 'occurrences']);
          invalidateScoped(['calendar', userID, 'search']);
          invalidateScoped(['calendar', userID, 'reminders']);
          ctx.queueEventDeletedNoticesRefresh();
          requestOSSweep(userID, ['calendar']);
          break;
        }
        if (rt === 'calendar') {
          invalidateScoped(['calendar', userID, 'calendars']);
          invalidateScoped(['calendar', userID, 'occurrences']);
          invalidateScoped(['calendar', userID, 'reminders']);
          ctx.queueEventDeletedNoticesRefresh();
          requestOSSweep(userID, ['calendar']);
          break;
        }
        if (rt === 'calendar_trash') {
          invalidateScoped(['calendar', userID, 'trash']);
          invalidateScoped(['calendar', userID, 'search']);
          break;
        }
        if (rt === 'calendar_collection_trash') {
          invalidateScoped(['calendar', userID, 'calendar-trash']);
          invalidateScoped(['calendar', userID, 'trash']);
          break;
        }
        if (rt === 'sync_connection') {
          invalidateScoped(syncConnectionsKey(userID));
          break;
        }
        if (rt === 'preferences') {
          ctx.queuePreferencesRefresh();
          invalidateScoped(['calendar', userID, 'reminders']);
          invalidateScoped(['tasks', userID, 'reminders']);
          break;
        }
      }
      invalidateScoped(['calendar', userID]);
      ctx.queueEventDeletedNoticesRefresh();
      requestOSSweep(userID, ['calendar']);
      break;

    case 'contacts':
      if (eventName === 'item.changed') {
        if (rt === 'contact') {
          if (resID) {
            invalidateScoped(['contacts', userID, 'card', resID]);
            invalidateScoped(['contacts', userID, 'vcard', resID]);
          }
          invalidateScoped(['contacts', userID, 'list']);
          invalidateScoped(['contacts', userID, 'books']);
          invalidateScoped(['contacts', userID, 'groups']);
          invalidateScoped(['contacts', userID, 'group-members']);
          invalidateScoped(['contacts', userID, 'memberships']);
          invalidateScoped(['contacts', userID, 'search']);
          invalidateMailVIPQueriesOnContactChange(queryClient, userID, rt);
          ctx.queueBirthdayRefresh();
          ctx.queueEventDeletedNoticesRefresh();
          break;
        }
        if (rt === 'address_book') {
          invalidateScoped(['contacts', userID, 'books']);
          invalidateScoped(['contacts', userID, 'dav-setup-books']);
          invalidateScoped(
            resID ? ['contacts', userID, 'list', resID] : ['contacts', userID, 'list'],
          );
          invalidateMailVIPQueriesOnContactChange(queryClient, userID, rt);
          ctx.queueBirthdayRefresh();
          ctx.queueEventDeletedNoticesRefresh();
          break;
        }
        if (rt === 'contact_group') {
          invalidateScoped(['contacts', userID, 'groups']);
          invalidateScoped(['contacts', userID, 'group-members']);
          invalidateScoped(['contacts', userID, 'memberships']);
          invalidateScoped(['contacts', userID, 'list']);
          break;
        }
        if (rt === 'contact_trash') {
          invalidateScoped(['contacts', userID, 'trash']);
          invalidateMailVIPQueriesOnContactChange(queryClient, userID, rt);
          break;
        }
        if (rt === 'address_book_trash') {
          invalidateScoped(['contacts', userID, 'trash-books']);
          invalidateScoped(['contacts', userID, 'trash']);
          break;
        }
      }
      invalidateScoped(['contacts', userID]);
      invalidateMailVIPQueriesOnContactChange(queryClient, userID, rt);
      ctx.queueBirthdayRefresh();
      ctx.queueEventDeletedNoticesRefresh();
      break;

    case 'notifications':
      invalidateScoped(notificationDismissalsQueryKey(userID));
      invalidateScoped(['calendar', userID, 'reminders']);
      invalidateScoped(['tasks', userID, 'reminders']);
      break;

    case 'drive':
      if (eventName === 'item.changed') {
        if (rt === 'storage_usage') {
          ctx.invalidateStorageUsage();
          break;
        }
        if (rt === 'trash_item') {
          invalidateScoped(['drive', userID, 'trash']);
          ctx.invalidateStorageUsage();
          break;
        }
        if (rt === 'folder_layout') {
          ctx.queueDriveRefresh(driveMatcher(resID, resID ?? parentID ?? ''));
          break;
        }
        if (rt === 'storage') {
          ctx.queueDriveRefresh();
          invalidatePreviewFor(undefined);
          invalidateScoped(['notes', userID]);
          invalidateScoped(['tags', userID]);
          invalidateScoped(['capabilities', userID]);
          ctx.invalidateStorageUsage();
          invalidateScoped(['note-attachments', userID]);
          ctx.notifyNoteRefresh({ reconnect: true });
          break;
        }
        if (rt === 'item') {
          ctx.queueDriveRefresh(driveMatcher(resID, parentID));
          invalidatePreviewFor(resID);
          invalidateScoped(['notes', userID, 'list']);
          invalidateScoped(['notes', userID, 'folders']);
          invalidateScoped(['notes', userID, 'tags']);
          if (resID) {
            invalidateScoped(['notes', userID, 'note', resID]);
            invalidateScoped(['notes', userID, 'body', resID]);
            invalidateScoped(['notes', userID, 'related', resID]);
          }
          invalidateScoped(['tags', userID]);
          ctx.invalidateStorageUsage();
          invalidateScoped(
            ['note-attachments', userID],
            ({ queryKey }) => queryKey[2] !== payload.resource_id,
          );
          if (resID) ctx.notifyNoteRefresh({ itemID: resID, reconnect: false });
          break;
        }
      }
      ctx.queueDriveRefresh(
        eventSeq !== undefined
          ? (q) => !isQueryAtOrAfterSeq(queryClient, q.queryHash, eventSeq)
          : undefined,
      );
      invalidatePreviewFor(resID);
      invalidateScoped(['notes', userID, 'list']);
      invalidateScoped(['notes', userID, 'folders']);
      invalidateScoped(['notes', userID, 'tags']);
      invalidateScoped(['tags', userID]);
      if (eventName === 'item.changed') {
        ctx.invalidateStorageUsage();
        invalidateScoped(
          ['note-attachments', userID],
          ({ queryKey }) => queryKey[2] !== payload.resource_id,
        );
      }
      break;

    case 'notes':
      if (eventName === 'item.changed' && rt === 'scratchpad') {
        invalidateScoped(['notes', userID, 'scratchpad']);
        ctx.notifyNoteRefresh({ itemID: 'scratchpad', reconnect: false });
        break;
      }
      if (eventName === 'item.changed' && (rt === 'note' || rt === 'note_metadata')) {
        invalidateScoped(['notes', userID, 'list']);
        invalidateScoped(['notes', userID, 'tags']);
        invalidateScoped(['notes', userID, 'property-suggestions']);
        if (resID) {
          invalidateScoped(['notes', userID, 'note', resID]);
          invalidateScoped(['notes', userID, 'body', resID]);
          invalidateScoped(['notes', userID, 'related', resID]);
        }
        ctx.queueDriveRefresh(driveMatcher(resID, parentID));
        invalidatePreviewFor(resID);
        invalidateScoped(['tags', userID]);
        break;
      }
      invalidateScoped(['notes', userID, 'list']);
      invalidateScoped(['notes', userID, 'folders']);
      invalidateScoped(['notes', userID, 'tags']);
      ctx.queueDriveRefresh(driveMatcher(resID, parentID));
      invalidatePreviewFor(resID);
      invalidateScoped(['tags', userID]);
      if (eventName === 'item.changed' && rt === 'note_folder') {
        ctx.notifyNoteRefresh({ reconnect: false });
      }
      break;

    case 'tasks':
      if (eventName === 'item.changed' && rt === 'column') {
        ctx.queueTasksRefresh((q) => {
          if (isQueryAtOrAfterSeq(queryClient, q.queryHash, eventSeq)) return false;
          const k2 = q.queryKey[2];
          return k2 === 'columns' || k2 === 'counts';
        });
        break;
      }
      if (eventName === 'item.changed' && rt === 'task' && resID) {
        ctx.queueTasksRefresh((q) => {
          if (isQueryAtOrAfterSeq(queryClient, q.queryHash, eventSeq)) return false;
          const k2 = q.queryKey[2];
          if (k2 === 'detail') return q.queryKey[3] === resID;
          return k2 !== 'columns';
        });
        ctx.queueEventDeletedNoticesIfFlagged();
        invalidateScoped(['tags', userID]);
        requestOSSweep(userID, ['task']);
        break;
      }
      ctx.queueTasksRefresh(
        eventSeq !== undefined
          ? (q) => !isQueryAtOrAfterSeq(queryClient, q.queryHash, eventSeq)
          : undefined,
      );
      ctx.queueEventDeletedNoticesIfFlagged();
      invalidateScoped(['tags', userID]);
      requestOSSweep(userID, ['task']);
      break;

    case 'settings':
      if (eventName === 'item.changed' && rt === 'preferences') {
        ctx.queuePreferencesRefresh();
        invalidateScoped(['calendar', userID, 'reminders']);
        invalidateScoped(['tasks', userID, 'reminders']);
        break;
      }
      if (eventName === 'item.changed' && rt === 'push_device') {
        invalidateScoped(pushDevicesQueryKey(userID));
        invalidateScoped(pushSubscriptionsQueryKey(userID));
        break;
      }
      invalidateScoped(
        ['settings'],
        ({ queryKey }) => queryKey[1] === userID || queryKey[2] === userID,
      );
      break;

    case 'shares':
      invalidateScoped(['shares', userID]);
      break;

    default:
      invalidateScoped([pillar, userID]);
      break;
  }

  // Clear stale list/detail snapshots & detail ETags in IndexedDB on live upserts
  // BEFORE advancing sync_seq so a reload mid-eviction can never leave IndexedDB
  // with sync_seq >= eventSeq alongside an un-evicted pre-change snapshot.
  if (isLeader && store && store.userID === userID && !store.isDisabled()) {
    const gen = store.getGeneration();
    const shouldAdvanceSeq = eventSeq !== undefined && !ctx.suppressSyncSeqAdvance;
    const enqueueStoreUpdate = (work: () => Promise<void>) => {
      const prev = surgicalBatchQueues.get(queryClient) ?? Promise.resolve();
      const tail = prev
        .catch(() => {})
        .then(work)
        .catch(() => {});
      surgicalBatchQueues.set(queryClient, tail);
    };
    if (eventName === 'item.changed' && rt) {
      const targets = buildUpsertTargets(userID, {
        seq: eventSeq ?? 0n,
        pillar,
        resource_type: rt,
        resource_id: resID ?? '',
        ...(parentID ? { parent_id: parentID } : {}),
        op: 'upsert',
      });
      enqueueStoreUpdate(async () => {
        if (store.isDisabled() || store.getGeneration() !== gen) return;
        for (const etagPath of targets.staleEtagPaths ?? []) {
          void store.deleteETag(etagPath, gen);
        }
        const prefixesToClear = [...targets.prefixes, ...(targets.staleDetailPrefixes ?? [])];
        if ((prefixesToClear.length > 0 || targets.driveParentCheck) && targets.app) {
          const appsToScan: CacheApp[] =
            targets.app === 'drive'
              ? ['drive', 'notes']
              : targets.app === 'notes'
                ? ['notes', 'drive']
                : [targets.app];
          for (const scanApp of appsToScan) {
            const snaps = await store.listSnapshots(scanApp).catch(() => []);
            if (store.isDisabled() || store.getGeneration() !== gen) return;
            for (const snap of snaps) {
              if (isSnapshotAtOrAfterSeq(snap.seq, eventSeq)) continue;
              const matchesPrefix =
                prefixesToClear.length > 0 && matchesAnyPrefix(snap.queryKey, prefixesToClear);
              const matchesDriveParent = Boolean(
                targets.driveParentCheck &&
                driveListingMatchesParentOrItem(
                  snap.queryKey,
                  snap.data,
                  userID,
                  targets.driveParentCheck.resourceID,
                  targets.driveParentCheck.parentID,
                ),
              );
              if (matchesPrefix || matchesDriveParent) {
                void store.deleteSnapshot(snap.queryHash, gen);
              }
            }
          }
        }
        if (shouldAdvanceSeq && !store.isDisabled() && store.getGeneration() === gen) {
          void store.setSyncSeq(eventSeq, gen);
        }
      });
    } else if (shouldAdvanceSeq) {
      enqueueStoreUpdate(async () => {
        if (!store.isDisabled() && store.getGeneration() === gen) {
          void store.setSyncSeq(eventSeq, gen);
        }
      });
    }
  }
}

export async function applyFollowerPatchNotice(options: {
  readonly userID: string;
  readonly queryClient: QueryClient;
  readonly store: UserCacheStore | null;
  readonly patch: CachePatchNotice;
  readonly isActive: () => boolean;
  readonly refreshAll: () => void;
  readonly liveContext: LivePillarDispatchContext;
}): Promise<void> {
  const { userID, queryClient, store, patch, isActive, refreshAll, liveContext } = options;
  if (!isActive()) return;
  const patchSeq = parseLatestSeq(patch.syncSeq ?? null);

  if (patch.kind === 'rebuild') {
    withoutQueryPersistence(queryClient, () => {
      refreshAll();
    });
    liveContext.notifyNoteRefresh({ reconnect: true });
    return;
  }

  // When the leader broadcasts the actual resource-level deltas (from gap_too_large catch-up
  // or surgical deletes), apply them locally so the follower patches its own open queries
  // (even for folders/lists the leader doesn't hold) and runs side effects (Notes, storage, etc.).
  const hasResourceChanges = Boolean(patch.changes && patch.changes.length > 0);
  if (hasResourceChanges) {
    const deserialized = deserializeChangesFromBroadcast(patch.changes!);
    if (deserialized.length > 0) {
      const res = await applySurgicalChangesBatch(
        deserialized,
        {
          userID,
          queryClient,
          store: null,
          isLeader: false,
        },
        { broadcast: false, syncSeq: patchSeq, advanceSyncSeq: false },
      );
      if (!isActive()) return;
      withoutQueryPersistence(queryClient, () => {
        applySurgicalSideEffects(res.sideEffects, liveContext);
      });
    }
  }

  if (patch.removedQueryKeys && patch.removedQueryKeys.length > 0) {
    withoutQueryPersistence(queryClient, () => {
      for (const queryKey of patch.removedQueryKeys!) {
        const existing = queryClient.getQueryCache().find({ queryKey, exact: true });
        if (existing && isQueryAtOrAfterSeq(queryClient, existing.queryHash, patchSeq)) continue;
        queryClient.removeQueries({ queryKey, exact: true });
      }
    });
  }

  if (
    !hasResourceChanges &&
    patch.queryHashes &&
    patch.queryHashes.length > 0 &&
    store &&
    store.userID === userID &&
    !store.isDisabled()
  ) {
    const startGen = store.getGeneration();
    const snapshots = await Promise.all(
      patch.queryHashes.map((h) =>
        store.getSnapshot(h, { bypassRam: true }).catch(() => undefined),
      ),
    );
    if (isActive() && !store.isDisabled() && store.getGeneration() === startGen) {
      withoutQueryPersistence(queryClient, () => {
        for (const snap of snapshots) {
          if (!snap) continue;
          const existingSeq = getQuerySeq(queryClient, snap.queryHash);
          const incomingSeq = parseLatestSeq(snap.seq ?? null);
          if (existingSeq !== undefined && incomingSeq !== undefined && incomingSeq < existingSeq) {
            continue;
          }
          const existingState = queryClient.getQueryState(snap.queryKey);
          if (
            existingState &&
            existingState.dataUpdatedAt > snap.dataUpdatedAt &&
            (incomingSeq === undefined || existingSeq === undefined || incomingSeq <= existingSeq)
          ) {
            continue;
          }
          queryClient.setQueryData(snap.queryKey, snap.data, { updatedAt: snap.dataUpdatedAt });
          if (incomingSeq !== undefined) {
            recordQuerySeqValue(queryClient, snap.queryKey, incomingSeq);
          }
        }
      });
    }
  }

  if (
    isActive() &&
    !hasResourceChanges &&
    (patch.kind === 'invalidate' || patch.kind === 'delta') &&
    patch.queryKeys
  ) {
    withoutQueryPersistence(queryClient, () => {
      for (const queryKey of patch.queryKeys!) {
        void queryClient.invalidateQueries({
          queryKey,
          predicate: (query) => !isQueryAtOrAfterSeq(queryClient, query.queryHash, patchSeq),
        });
      }
    });
  }
}
