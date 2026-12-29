import type { InfiniteData } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { parseLatestSeq } from '../api/query-seq';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import type { CacheRecordInput } from './types';
import {
  hasFreshCachedQuery,
  throwIfAborted,
  type WarmupTask,
  type WarmupTaskContext,
} from './warmup-types';

type AddressBookPage = components['schemas']['PageAddressBook'];
type AddressBook = components['schemas']['AddressBook'];
type GroupPage = components['schemas']['PageGroupSummary'];
type ContactSummary = components['schemas']['ContactSummary'];
type ContactOutput = components['schemas']['ContactOutputBody'];

interface ContactWindowPage {
  items: ContactSummary[];
  next_cursor: string | null;
  has_more: boolean;
}

const MAX_BOOKS_PAGES = 20;
const MAX_GROUPS_PAGES = 20;
const MAX_DIRECTORY_PAGES = 200;
const BACKGROUND_HEADERS = { 'X-Outpost-Activity': 'background' } as const;

const trashedContactIDsByClient = new WeakMap<
  WarmupTaskContext['queryClient'],
  Map<string, Set<string>>
>();

/**
 * Tracks Contact IDs currently being moved to Trash so Zero-Wait warmup skips
 * background card fetches and avoids committing stale card records while the
 * directory refetch catches up.
 */
export function markContactsTrashedForWarmup(
  queryClient: WarmupTaskContext['queryClient'],
  userID: string,
  contactIDs: readonly string[],
  trashed: boolean,
): void {
  if (!userID || contactIDs.length === 0) return;
  if (trashed) {
    let byUser = trashedContactIDsByClient.get(queryClient);
    if (!byUser) {
      byUser = new Map();
      trashedContactIDsByClient.set(queryClient, byUser);
    }
    let ids = byUser.get(userID);
    if (!ids) {
      ids = new Set();
      byUser.set(userID, ids);
    }
    for (const id of contactIDs) {
      if (id) ids.add(id);
    }
    return;
  }

  const byUser = trashedContactIDsByClient.get(queryClient);
  const ids = byUser?.get(userID);
  if (!ids) return;
  for (const id of contactIDs) ids.delete(id);
  if (ids.size === 0) byUser?.delete(userID);
  if (byUser && byUser.size === 0) trashedContactIDsByClient.delete(queryClient);
}

export function isContactTrashedForWarmup(
  queryClient: WarmupTaskContext['queryClient'],
  userID: string,
  contactID: string,
): boolean {
  return trashedContactIDsByClient.get(queryClient)?.get(userID)?.has(contactID) ?? false;
}

function isBookStillPresent(
  queryClient: WarmupTaskContext['queryClient'],
  userID: string,
  bookID: string,
): boolean {
  const booksData = queryClient.getQueryData<InfiniteData<AddressBookPage, string | undefined>>(
    contactsBooksQueryKey(userID),
  );
  if (!booksData) return true;
  return booksData.pages.some((page) => (page.items ?? []).some((book) => book.id === bookID));
}

function isContactStillPresentInDirectory(
  queryClient: WarmupTaskContext['queryClient'],
  userID: string,
  bookID: string,
  contactID: string,
): boolean {
  if (isContactTrashedForWarmup(queryClient, userID, contactID)) return false;
  if (!isBookStillPresent(queryClient, userID, bookID)) return false;
  const windowData = queryClient.getQueryData<InfiniteData<ContactWindowPage, string | undefined>>(
    contactsWindowQueryKey(userID, bookID),
  );
  if (!windowData) return true;
  return windowData.pages.some((page) => (page.items ?? []).some((c) => c.id === contactID));
}

export const contactsBooksQueryKey = (userID: string) => ['contacts', userID, 'books'] as const;
export const contactsGroupsQueryKey = (userID: string, bookID: string) =>
  ['contacts', userID, 'groups', bookID] as const;
export const contactsIndexQueryKey = (userID: string, bookID: string) =>
  ['contacts', userID, 'list', bookID, 'index', 'first', ''] as const;
export const contactsWindowQueryKey = (userID: string, bookID: string) =>
  ['contacts', userID, 'list', bookID, 'window', 'first', '', '', 'after'] as const;
export const contactCardQueryKey = (userID: string, contactID: string) =>
  ['contacts', userID, 'card', contactID] as const;

function contactSummarySearchText(c: ContactSummary): string {
  return [
    c.display_name,
    c.first_name,
    c.middle_name,
    c.last_name,
    c.email,
    c.phone,
    c.organization,
    c.department,
  ]
    .filter(Boolean)
    .join(' ')
    .trim();
}

function contactCardSearchText(c: ContactOutput): string {
  const details = (c.details ?? []).map((d) => d.value);
  return [
    c.display_name,
    c.first_name,
    c.middle_name,
    c.last_name,
    c.email,
    c.phone,
    c.organization,
    c.department,
    ...details,
  ]
    .filter(Boolean)
    .join(' ')
    .trim();
}

export function createContactsWarmupTasks(): WarmupTask[] {
  return [
    {
      id: 'contacts:books',
      app: 'contacts',
      kind: 'metadata',
      order: 0,
      async run(ctx: WarmupTaskContext) {
        const { userID, queryClient, signal } = ctx;
        const booksKey = contactsBooksQueryKey(userID);
        let booksData =
          queryClient.getQueryData<InfiniteData<AddressBookPage, string | undefined>>(booksKey);

        if (!hasFreshCachedQuery(queryClient, booksKey) || !booksData) {
          const pages: AddressBookPage[] = [];
          const pageParams: Array<string | undefined> = [];
          let cursor: string | undefined;
          let count = 0;
          let maxSeq: bigint | undefined;
          do {
            throwIfAborted(signal);
            const pageParam = cursor;
            const page = await ctx.runRequest(async (reqSignal) => {
              const res = await apiClient.GET('/api/v1/address-books', {
                signal: reqSignal,
                headers: BACKGROUND_HEADERS,
                params: { query: { cursor: pageParam } },
              });
              const data = requireData(res);
              const seq = parseLatestSeq(res.response.headers.get('X-Outpost-Latest-Seq'));
              if (seq !== undefined && (maxSeq === undefined || seq > maxSeq)) maxSeq = seq;
              return data;
            });
            pages.push(page);
            pageParams.push(pageParam);
            cursor = page.next_cursor ?? undefined;
            count += 1;
          } while (cursor && count < MAX_BOOKS_PAGES);

          throwIfAborted(signal);
          booksData = { pages, pageParams };
          ctx.commitQueryData('contacts', booksKey, booksData, { responseSeq: maxSeq });
        }

        const books: AddressBook[] = booksData.pages.flatMap((p) => p.items ?? []);
        const store = ctx.getStore();
        if (store && !store.isDisabled() && books.length > 0) {
          const records: CacheRecordInput[] = books.map((book) => ({
            app: 'contacts',
            entityType: 'address_book',
            id: book.id,
            tier: 'core_metadata',
            data: book,
            searchText: book.name,
          }));
          await store.putRecords(records, store.getGeneration()).catch(() => undefined);
        }

        let order = 1;
        for (const book of books) {
          const bookID = book.id;
          const groupOrder = order++;
          const indexOrder = order++;
          const listOrder = order++;

          // Preserve pagination progress across navigation aborts so large
          // Address Books resume from the last completed page rather than restarting at page 1.
          const directoryProgress: {
            pages: ContactWindowPage[];
            pageParams: Array<string | undefined>;
            cursor: string | undefined;
            started: boolean;
            maxSeq: bigint | undefined;
          } = { pages: [], pageParams: [], cursor: undefined, started: false, maxSeq: undefined };

          ctx.enqueue({
            id: `contacts:groups:${bookID}`,
            app: 'contacts',
            kind: 'metadata',
            order: groupOrder,
            async run(subCtx) {
              await warmBookGroups(subCtx, bookID);
            },
          });

          ctx.enqueue({
            id: `contacts:index:${bookID}`,
            app: 'contacts',
            kind: 'metadata',
            order: indexOrder,
            async run(subCtx) {
              await warmBookIndex(subCtx, bookID);
            },
          });

          ctx.enqueue({
            id: `contacts:directory:${bookID}`,
            app: 'contacts',
            kind: 'metadata',
            order: listOrder,
            async run(subCtx) {
              await warmBookDirectoryAndScheduleCards(subCtx, bookID, directoryProgress);
            },
          });
        }
      },
    },
  ];
}

async function warmBookGroups(ctx: WarmupTaskContext, bookID: string): Promise<void> {
  const { userID, queryClient, signal } = ctx;
  if (!isBookStillPresent(queryClient, userID, bookID)) return;
  const key = contactsGroupsQueryKey(userID, bookID);
  if (hasFreshCachedQuery(queryClient, key)) return;

  const pages: GroupPage[] = [];
  const pageParams: Array<string | undefined> = [];
  let cursor: string | undefined;
  let count = 0;
  let maxSeq: bigint | undefined;
  do {
    throwIfAborted(signal);
    if (!isBookStillPresent(queryClient, userID, bookID)) return;
    const pageParam = cursor;
    const page = await ctx.runRequest(async (reqSignal) => {
      const res = await apiClient.GET('/api/v1/address-books/{id}/groups', {
        signal: reqSignal,
        headers: BACKGROUND_HEADERS,
        params: { path: { id: bookID }, query: { cursor: pageParam } },
      });
      if (res.response.status === 404) return null;
      const data = requireData(res);
      const seq = parseLatestSeq(res.response.headers.get('X-Outpost-Latest-Seq'));
      if (seq !== undefined && (maxSeq === undefined || seq > maxSeq)) maxSeq = seq;
      return data;
    });
    if (!page) return;
    pages.push(page);
    pageParams.push(pageParam);
    cursor = page.next_cursor ?? undefined;
    count += 1;
  } while (cursor && count < MAX_GROUPS_PAGES);

  throwIfAborted(signal);
  if (
    ctx.commitQueryData<InfiniteData<GroupPage, string | undefined>>(
      'contacts',
      key,
      { pages, pageParams },
      { responseSeq: maxSeq },
    )
  ) {
    const groups = pages.flatMap((p) => p.items ?? []);
    const store = ctx.getStore();
    if (store && !store.isDisabled() && groups.length > 0) {
      const records: CacheRecordInput[] = groups.map((g) => ({
        app: 'contacts',
        entityType: 'contact_group',
        id: g.id,
        tier: 'core_metadata',
        data: g,
        searchText: g.name,
      }));
      await store.putRecords(records, store.getGeneration()).catch(() => undefined);
    }
  }
}

async function warmBookIndex(ctx: WarmupTaskContext, bookID: string): Promise<void> {
  const { userID, queryClient, signal } = ctx;
  if (!isBookStillPresent(queryClient, userID, bookID)) return;
  const key = contactsIndexQueryKey(userID, bookID);
  if (hasFreshCachedQuery(queryClient, key)) return;

  const fetched = await ctx.runRequest(async (reqSignal) => {
    const res = await apiClient.GET('/api/v1/address-books/{id}/contacts/index', {
      signal: reqSignal,
      headers: BACKGROUND_HEADERS,
      params: { path: { id: bookID }, query: { sort: 'first' } },
    });
    if (res.response.status === 404) return null;
    return { data: requireData(res), response: res.response };
  });
  if (!fetched) return;

  throwIfAborted(signal);
  ctx.commitQueryData('contacts', key, fetched.data, { response: fetched.response });
}

async function warmBookDirectoryAndScheduleCards(
  ctx: WarmupTaskContext,
  bookID: string,
  progress: {
    pages: ContactWindowPage[];
    pageParams: Array<string | undefined>;
    cursor: string | undefined;
    started: boolean;
    maxSeq: bigint | undefined;
  },
): Promise<void> {
  const { userID, queryClient, signal } = ctx;
  if (!isBookStillPresent(queryClient, userID, bookID)) return;
  const key = contactsWindowQueryKey(userID, bookID);
  let windowData =
    queryClient.getQueryData<InfiniteData<ContactWindowPage, string | undefined>>(key);
  const lastPage = windowData?.pages.at(-1);
  const alreadyComplete = Boolean(
    hasFreshCachedQuery(queryClient, key) && windowData && lastPage && !lastPage.has_more,
  );

  if (!alreadyComplete) {
    while ((!progress.started || progress.cursor) && progress.pages.length < MAX_DIRECTORY_PAGES) {
      throwIfAborted(signal);
      if (!isBookStillPresent(queryClient, userID, bookID)) return;
      const pageParam = progress.cursor;
      const page = await ctx.runRequest(async (reqSignal) => {
        const res = await apiClient.GET('/api/v1/address-books/{id}/contacts', {
          signal: reqSignal,
          headers: BACKGROUND_HEADERS,
          params: {
            path: { id: bookID },
            query: { cursor: pageParam, direction: 'after', sort: 'first' },
          },
        });
        if (res.response.status === 404) return null;
        const data = requireData(res);
        const seq = parseLatestSeq(res.response.headers.get('X-Outpost-Latest-Seq'));
        if (seq !== undefined && (progress.maxSeq === undefined || seq > progress.maxSeq)) {
          progress.maxSeq = seq;
        }
        return {
          items: data.items ?? [],
          next_cursor: data.next_cursor ?? null,
          has_more: data.has_more,
        };
      });
      if (!page) return;
      progress.started = true;
      progress.pages.push(page);
      progress.pageParams.push(pageParam);
      progress.cursor = page.has_more && page.next_cursor ? page.next_cursor : undefined;
    }

    throwIfAborted(signal);
    if (!isBookStillPresent(queryClient, userID, bookID)) return;
    // Strip contacts trashed in this tab while pages were fetched so resuming
    // or completing warmup never re-inserts a deleted row into the cached window.
    const filteredPages = progress.pages.map((p) => {
      const items = (p.items ?? []).filter(
        (c) => !isContactTrashedForWarmup(queryClient, userID, c.id),
      );
      return items.length === (p.items ?? []).length ? p : { ...p, items };
    });
    windowData = { pages: filteredPages, pageParams: [...progress.pageParams] };
    ctx.commitQueryData('contacts', key, windowData, { responseSeq: progress.maxSeq });
  }

  const summaries = (windowData?.pages.flatMap((p) => p.items ?? []) ?? []).filter(
    (c) => !isContactTrashedForWarmup(queryClient, userID, c.id),
  );
  const store = ctx.getStore();
  if (store && !store.isDisabled() && summaries.length > 0) {
    const records: CacheRecordInput[] = summaries.map((c) => ({
      app: 'contacts',
      entityType: 'contact',
      id: c.id,
      tier: 'core_metadata',
      data: c,
      searchText: contactSummarySearchText(c),
    }));
    await store.putRecords(records, store.getGeneration()).catch(() => undefined);
  }

  summaries.forEach((contact, idx) => {
    const contactID = contact.id;
    ctx.enqueue({
      id: `contacts:card:${contactID}`,
      app: 'contacts',
      kind: 'body',
      order: idx,
      async run(cardCtx) {
        if (
          !isContactStillPresentInDirectory(cardCtx.queryClient, cardCtx.userID, bookID, contactID)
        )
          return;
        const cardKey = contactCardQueryKey(cardCtx.userID, contactID);
        if (hasFreshCachedQuery(cardCtx.queryClient, cardKey)) return;
        const fetched = await cardCtx.runRequest(async (reqSignal) => {
          if (
            !isContactStillPresentInDirectory(
              cardCtx.queryClient,
              cardCtx.userID,
              bookID,
              contactID,
            )
          )
            return null;
          const res = await apiClient.GET('/api/v1/contacts/{id}', {
            signal: reqSignal,
            headers: BACKGROUND_HEADERS,
            params: { path: { id: contactID } },
          });
          if (res.response.status === 404) return null;
          const card = requireData(res);
          return {
            result: { card, etag: res.response.headers.get('ETag') ?? '' },
            response: res.response,
          };
        });
        if (!fetched) return;
        throwIfAborted(cardCtx.signal);
        if (
          !isContactStillPresentInDirectory(cardCtx.queryClient, cardCtx.userID, bookID, contactID)
        )
          return;
        if (
          cardCtx.commitQueryData('contacts', cardKey, fetched.result, {
            response: fetched.response,
          })
        ) {
          const cardStore = cardCtx.getStore();
          if (cardStore && !cardStore.isDisabled()) {
            await cardStore
              .putRecord(
                {
                  app: 'contacts',
                  entityType: 'contact',
                  id: fetched.result.card.id,
                  tier: 'detail',
                  data: fetched.result.card,
                  searchText: contactCardSearchText(fetched.result.card),
                },
                cardStore.getGeneration(),
              )
              .catch(() => undefined);
          }
        }
      },
    });
  });
}
