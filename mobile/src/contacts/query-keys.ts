import type { ContactSort } from './types';

/**
 * TanStack Query keys rooted under `['contacts', ...]` so `mobile/src/sync/invalidation.ts`
 * refreshes automatically via delta sync (`/api/v1/sync/changes`) and foreground SSE
 * (`item.changed`).
 *
 * Kept free of React, React Native, Expo, TanStack Query, and `screens/` imports so
 * stores, sync/prefetch adapters, and Node integration tests share one canonical key factory.
 */
export const contactsQueryKeys = {
  all: ['contacts'] as const,
  addressBooks: () => ['contacts', 'address-books'] as const,
  list: (
    scopeKey: string,
    sort: ContactSort,
    groupId: string | null,
    anchorCursor: string | null,
  ) => ['contacts', 'list', scopeKey, sort, groupId ?? '', anchorCursor ?? ''] as const,
  index: (scopeKey: string, sort: ContactSort, groupId: string | null) =>
    ['contacts', 'index', scopeKey, sort, groupId ?? ''] as const,
  groups: (bookIdsKey: string) => ['contacts', 'groups', bookIdsKey] as const,
  detail: (contactId: string) => ['contacts', 'detail', contactId] as const,
  memberships: (contactId: string) => ['contacts', 'memberships', contactId] as const,
  recentMail: (query: string) => ['contacts', 'recent-mail', query] as const,
  mailAccounts: () => ['contacts', 'mail-accounts'] as const,
  mailVips: () => ['mail', 'vips'] as const,
  syncConnections: () => ['contacts', 'sync-connections'] as const,
  trash: () => ['contacts', 'trash'] as const,
  trashDetail: (trashId: string) => ['contacts', 'trash', 'detail', trashId] as const,
  trashBooks: () => ['contacts', 'trash-books'] as const,
  trashBookDetail: (trashBookId: string) =>
    ['contacts', 'trash-books', 'detail', trashBookId] as const,
} as const;
