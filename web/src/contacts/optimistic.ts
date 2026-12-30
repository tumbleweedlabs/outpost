import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { withoutQueryPersistence } from '../session/query-persistence-suppression';
import { closeToast, showToast } from '../components/ui/toast';
import {
  claimSharedToastToken,
  contactsOptimisticScope,
  isLatestSharedToastToken,
  type OptimisticTransform,
} from '../lib/optimistic';
import type { AddressBook } from './contact-bulk-dialog';
import { displayName } from './contact-list';
import {
  contactsQueryRoot,
  isStale,
  type ContactDetailData,
  type ContactEdit,
  type ContactOutput,
  type ContactSummary,
} from './contacts-types';
import type { ContactWindowPage, ContactsIndex } from './use-contacts-window';

type AddressBookPage = {
  items: AddressBook[] | null;
  next_cursor?: string | null;
};
type GroupSummary = components['schemas']['GroupSummary'];
type GroupPage = components['schemas']['PageGroupSummary'];
type MembershipPage = {
  items: GroupSummary[] | null;
  inline_categories?: string[] | null;
  next_cursor?: string | null;
};
type SearchPage = components['schemas']['ContactSearchResults'];

export const OPTIMISTIC_CONTACT_ID_PREFIX = 'optimistic-contact-';

let optimisticContactSeq = 1;

export function createOptimisticContactID(): string {
  return `${OPTIMISTIC_CONTACT_ID_PREFIX}${Date.now()}-${optimisticContactSeq++}`;
}

export function isOptimisticContactID(id: string | undefined): boolean {
  return Boolean(id && id.startsWith(OPTIMISTIC_CONTACT_ID_PREFIX));
}

function isContactsTrashKey(queryKey: QueryKey, userID: string): boolean {
  return (
    queryKey[0] === 'contacts' &&
    queryKey[1] === userID &&
    (queryKey[2] === 'trash' || queryKey[2] === 'trash-books')
  );
}

function isContactCardKey(queryKey: QueryKey, userID: string, contactID: string): boolean {
  return (
    queryKey[0] === 'contacts' &&
    queryKey[1] === userID &&
    queryKey[2] === 'card' &&
    queryKey[3] === contactID
  );
}

function isContactsBooksKey(queryKey: QueryKey, userID: string): boolean {
  return queryKey[0] === 'contacts' && queryKey[1] === userID && queryKey[2] === 'books';
}

function isContactsWindowKey(queryKey: QueryKey, userID: string, bookID: string): boolean {
  return (
    queryKey[0] === 'contacts' &&
    queryKey[1] === userID &&
    queryKey[2] === 'list' &&
    queryKey[3] === bookID &&
    queryKey[4] === 'window'
  );
}

function isContactsIndexKey(queryKey: QueryKey, userID: string, bookID: string): boolean {
  return (
    queryKey[0] === 'contacts' &&
    queryKey[1] === userID &&
    queryKey[2] === 'list' &&
    queryKey[3] === bookID &&
    queryKey[4] === 'index'
  );
}

function isContactsSearchKey(queryKey: QueryKey, userID: string): boolean {
  return queryKey[0] === 'contacts' && queryKey[1] === userID && queryKey[2] === 'search';
}

function isContactGroupsKey(queryKey: QueryKey, userID: string, bookID: string): boolean {
  return (
    queryKey[0] === 'contacts' &&
    queryKey[1] === userID &&
    queryKey[2] === 'groups' &&
    queryKey[3] === bookID
  );
}

function isContactMembershipsKey(queryKey: QueryKey, userID: string, bookID: string): boolean {
  return (
    queryKey[0] === 'contacts' &&
    queryKey[1] === userID &&
    queryKey[2] === 'memberships' &&
    queryKey[3] === bookID
  );
}

function applyDetailPatches(
  original: ContactOutput | undefined,
  body: ContactEdit,
): components['schemas']['Detail'][] {
  const existing = original?.details ?? [];
  if (body.details === undefined) return existing;
  if (body.details === null) return [];

  // Mirror server PATCH semantics: `line >= 0` replaces/removes an existing line
  // (empty value/address deletes it), while `line < 0` appends a new detail.
  const next = [...existing];
  let syntheticLine = next.reduce((max, item) => Math.max(max, item.line), -1) + 1;
  for (const patch of body.details) {
    const isEmpty = !patch.value?.trim() && !patch.address;
    if (patch.line >= 0) {
      const idx = next.findIndex((item) => item.line === patch.line);
      if (isEmpty) {
        if (idx >= 0) next.splice(idx, 1);
      } else if (idx >= 0) {
        next[idx] = { ...patch };
      } else {
        next.push({ ...patch });
      }
    } else if (!isEmpty) {
      next.push({ ...patch, line: syntheticLine++ });
    }
  }
  return next;
}

export function buildOptimisticContactCard(
  original: ContactOutput | undefined,
  body: ContactEdit,
  bookID: string,
  fallbackID: string,
): ContactOutput {
  const details = applyDetailPatches(original, body);
  const first_name = body.first_name !== undefined ? body.first_name : (original?.first_name ?? '');
  const last_name = body.last_name !== undefined ? body.last_name : (original?.last_name ?? '');
  const middle_name = body.middle_name !== undefined ? body.middle_name : original?.middle_name;
  const name_prefix = body.name_prefix !== undefined ? body.name_prefix : original?.name_prefix;
  const name_suffix = body.name_suffix !== undefined ? body.name_suffix : original?.name_suffix;
  const organization =
    body.organization !== undefined ? body.organization : (original?.organization ?? '');
  const department = body.department !== undefined ? body.department : original?.department;
  const nickname = details.find((d) => d.kind === 'NICKNAME' && d.value.trim())?.value.trim();
  const primaryEmail = details.find((d) => d.kind === 'EMAIL' && d.value.trim())?.value.trim();
  const primaryPhone = details.find((d) => d.kind === 'TEL' && d.value.trim())?.value.trim();

  const fullName = [name_prefix, first_name, middle_name, last_name, name_suffix]
    .filter((part): part is string => Boolean(part?.trim()))
    .join(' ');
  const display_name = fullName || nickname || organization || primaryEmail || primaryPhone || '';

  const has_photo = body.photo !== undefined ? Boolean(body.photo) : original?.has_photo;
  const photo_url = body.photo !== undefined ? body.photo || undefined : original?.photo_url;

  return {
    ...(original ?? {}),
    id: original?.id ?? fallbackID,
    address_book_id: original?.address_book_id ?? bookID,
    etag: original?.etag ?? '',
    first_name,
    last_name,
    middle_name: middle_name || undefined,
    name_prefix: name_prefix || undefined,
    name_suffix: name_suffix || undefined,
    organization,
    department: department || undefined,
    display_name: display_name || undefined,
    email: primaryEmail || undefined,
    phone: primaryPhone || undefined,
    has_photo,
    photo_url,
    details,
  };
}

export function contactCardToSummary(card: ContactOutput, prev?: ContactSummary): ContactSummary {
  return {
    ...(prev ?? {}),
    id: card.id,
    address_book_id: card.address_book_id,
    etag: card.etag || prev?.etag || '',
    first_name: card.first_name,
    last_name: card.last_name,
    middle_name: card.middle_name,
    name_prefix: card.name_prefix,
    name_suffix: card.name_suffix,
    organization: card.organization,
    department: card.department,
    display_name: card.display_name,
    email: card.email,
    phone: card.phone,
    photo_url: card.photo_url,
  };
}

export function createContactSaveTransform(
  userID: string,
  bookID: string,
  card: ContactOutput,
  etag: string,
  options: { isNew: boolean; replaceTempID?: string },
): OptimisticTransform {
  const matchID = options.replaceTempID ?? card.id;
  const emails = (card.details ?? [])
    .filter((d) => d.kind === 'EMAIL' && d.value.trim())
    .map((d) => d.value.trim());

  return (queryKey, data) => {
    if (!data || isContactsTrashKey(queryKey, userID)) return data;

    if (isContactCardKey(queryKey, userID, card.id)) {
      return { card, etag } satisfies ContactDetailData;
    }

    if (options.isNew && isContactsBooksKey(queryKey, userID)) {
      const inf = data as InfiniteData<AddressBookPage>;
      let changed = false;
      const pages = inf.pages.map((page) => {
        if (!page.items) return page;
        let pageChanged = false;
        const items = page.items.map((book) => {
          if (book.id !== bookID || typeof book.contact_count !== 'number') return book;
          pageChanged = true;
          return { ...book, contact_count: book.contact_count + 1 };
        });
        if (!pageChanged) return page;
        changed = true;
        return { ...page, items };
      });
      return changed ? { ...inf, pages } : inf;
    }

    if (options.isNew && isContactsIndexKey(queryKey, userID, bookID)) {
      const groupID = queryKey[6];
      if (groupID !== '') return data;
      const idx = data as ContactsIndex;
      return { ...idx, total_count: idx.total_count + 1 };
    }

    if (isContactsWindowKey(queryKey, userID, bookID)) {
      const groupID = queryKey[6];
      const anchorCursor = queryKey[7];
      const direction = queryKey[8];
      const inf = data as InfiniteData<ContactWindowPage>;
      let changed = false;
      let foundExisting = false;

      const pages = inf.pages.map((page) => {
        let pageChanged = false;
        const items = page.items.map((row) => {
          if (row.id !== matchID && row.id !== card.id) return row;
          foundExisting = true;
          pageChanged = true;
          return contactCardToSummary(card, row);
        });
        if (!pageChanged) return page;
        changed = true;
        return { ...page, items };
      });

      if (
        options.isNew &&
        !foundExisting &&
        groupID === '' &&
        anchorCursor === '' &&
        direction === 'after' &&
        pages.length > 0
      ) {
        changed = true;
        pages[0] = {
          ...pages[0]!,
          items: [contactCardToSummary(card), ...pages[0]!.items],
        };
      }

      return changed ? { ...inf, pages } : inf;
    }

    if (isContactsSearchKey(queryKey, userID)) {
      const inf = data as InfiniteData<SearchPage>;
      let changed = false;
      const pages = inf.pages.map((page) => {
        if (!page.items) return page;
        let pageChanged = false;
        const items = page.items.map((hit) => {
          if (hit.id !== matchID && hit.id !== card.id) return hit;
          pageChanged = true;
          const nextName = displayName(card);
          return {
            ...hit,
            id: card.id,
            organization: card.organization,
            photo_url: card.photo_url,
            emails: emails.length > 0 ? emails : hit.emails,
            name_highlight: { text: nextName, spans: [] },
          };
        });
        if (!pageChanged) return page;
        changed = true;
        return { ...page, items };
      });
      return changed ? { ...inf, pages } : inf;
    }

    return data;
  };
}

export function createContactGroupToggleTransform(
  userID: string,
  bookID: string,
  group: GroupSummary,
  contactIDs: readonly string[],
  mode: 'add' | 'remove',
): OptimisticTransform {
  const idSet = new Set(contactIDs);
  const countDelta = mode === 'add' ? contactIDs.length : -contactIDs.length;

  return (queryKey, data) => {
    if (!data || isContactsTrashKey(queryKey, userID)) return data;

    if (isContactMembershipsKey(queryKey, userID, bookID)) {
      const contactID = queryKey[4];
      if (typeof contactID !== 'string' || !idSet.has(contactID)) return data;
      const inf = data as InfiniteData<MembershipPage>;
      const alreadyPresent = inf.pages.some((p) => (p.items ?? []).some((g) => g.id === group.id));

      if (mode === 'add') {
        if (alreadyPresent || inf.pages.length === 0) return data;
        const pages = inf.pages.map((page, index) => {
          if (index !== 0) return page;
          const items = [...(page.items ?? []), group].sort((a, b) => a.name.localeCompare(b.name));
          return { ...page, items };
        });
        return { ...inf, pages };
      }

      if (!alreadyPresent) return data;
      let changed = false;
      const pages = inf.pages.map((page) => {
        if (!page.items) return page;
        const items = page.items.filter((g) => g.id !== group.id);
        if (items.length === page.items.length) return page;
        changed = true;
        return { ...page, items };
      });
      return changed ? { ...inf, pages } : inf;
    }

    if (isContactGroupsKey(queryKey, userID, bookID)) {
      const inf = data as InfiniteData<GroupPage>;
      let changed = false;
      const pages = inf.pages.map((page) => {
        if (!page.items) return page;
        let pageChanged = false;
        const items = page.items.map((g) => {
          if (g.id !== group.id || typeof g.member_count !== 'number') return g;
          pageChanged = true;
          return { ...g, member_count: Math.max(0, g.member_count + countDelta) };
        });
        if (!pageChanged) return page;
        changed = true;
        return { ...page, items };
      });
      return changed ? { ...inf, pages } : inf;
    }

    if (mode === 'remove' && isContactsWindowKey(queryKey, userID, bookID)) {
      const groupID = queryKey[6];
      if (groupID !== group.id) return data;
      const inf = data as InfiniteData<ContactWindowPage>;
      let changed = false;
      const pages = inf.pages.map((page) => {
        const items = page.items.filter((row) => !idSet.has(row.id));
        if (items.length === page.items.length) return page;
        changed = true;
        return { ...page, items };
      });
      return changed ? { ...inf, pages } : inf;
    }

    if (mode === 'remove' && isContactsIndexKey(queryKey, userID, bookID)) {
      const groupID = queryKey[6];
      if (groupID !== group.id) return data;
      const idx = data as ContactsIndex;
      return { ...idx, total_count: Math.max(0, idx.total_count - contactIDs.length) };
    }

    return data;
  };
}

export function beginContactsOptimistic(
  queryClient: QueryClient,
  userID: string,
  apply: OptimisticTransform,
) {
  return contactsOptimisticScope(queryClient, userID).begin({
    prefixes: [['contacts', userID]],
    apply,
  });
}

function isGroupChangedError(error: unknown): boolean {
  return error instanceof APIError && (error.status === 404 || error.status === 412);
}

/**
 * Optimistically saves a Contact edit or new Contact, committing with server
 * data on success or rolling back with an error toast on rejection.
 */
export async function executeOptimisticContactSave(
  queryClient: QueryClient,
  userID: string,
  options: {
    readonly mode: 'new' | 'edit';
    readonly bookID: string;
    readonly contactID: string;
    readonly body: ContactEdit;
    readonly idempotencyKey: string;
    readonly ifMatch: string;
    readonly original?: ContactOutput;
    readonly onOptimisticStart?: (optimisticID: string, bookID: string) => void;
    readonly onConfirmed?: (result: ContactDetailData, tempID?: string) => void;
    readonly onRollback?: (error: Error, tempID?: string) => void | Promise<void>;
  },
): Promise<ContactDetailData> {
  const {
    mode,
    bookID,
    contactID,
    body,
    idempotencyKey,
    ifMatch,
    original,
    onOptimisticStart,
    onConfirmed,
    onRollback,
  } = options;
  const root = contactsQueryRoot(userID);
  const isNew = mode === 'new';
  const cachedDetail =
    !isNew && contactID
      ? queryClient.getQueryData<ContactDetailData>([...root, 'card', contactID])
      : undefined;
  const baseCard = isNew ? undefined : (cachedDetail?.card ?? original);
  const tempID = isNew ? createOptimisticContactID() : undefined;
  const optimisticID = tempID ?? contactID;
  const optimisticCard = buildOptimisticContactCard(baseCard, body, bookID, optimisticID);
  const optimisticEtag = isNew ? '' : (cachedDetail?.etag ?? ifMatch);

  if (tempID) {
    withoutQueryPersistence(queryClient, () => {
      queryClient.setQueryData<ContactDetailData>([...root, 'card', tempID], {
        card: optimisticCard,
        etag: '',
      });
    });
  }

  const tx = beginContactsOptimistic(
    queryClient,
    userID,
    createContactSaveTransform(userID, bookID, optimisticCard, optimisticEtag, { isNew }),
  );
  onOptimisticStart?.(optimisticID, bookID);

  try {
    const response = isNew
      ? await apiClient.POST('/api/v1/address-books/{id}/contacts', {
          params: { path: { id: bookID } },
          headers: { 'Idempotency-Key': idempotencyKey },
          body,
        })
      : await apiClient.PATCH('/api/v1/contacts/{id}', {
          params: { path: { id: contactID } },
          headers: { 'If-Match': ifMatch },
          body,
        });
    const result: ContactDetailData = {
      card: requireData(response),
      etag: response.response.headers.get('ETag') ?? '',
    };
    tx.commit({
      confirmedApply: createContactSaveTransform(
        userID,
        result.card.address_book_id,
        result.card,
        result.etag,
        { isNew, replaceTempID: tempID },
      ),
      confirmedEntries: [{ queryKey: [...root, 'card', result.card.id], data: result }],
      onIdle: () => {
        void queryClient.invalidateQueries({ queryKey: [...root, 'books'] });
        void queryClient.invalidateQueries({
          queryKey: [...root, 'list', result.card.address_book_id],
        });
        void queryClient.invalidateQueries({ queryKey: [...root, 'search'] });
      },
    });
    if (tempID) {
      queryClient.removeQueries({ queryKey: [...root, 'card', tempID] });
    }
    onConfirmed?.(result, tempID);
    return result;
  } catch (failure) {
    const error = failure instanceof Error ? failure : new Error('Could not save contact');
    tx.rollback();
    if (tempID) {
      queryClient.removeQueries({ queryKey: [...root, 'card', tempID] });
    }
    showToast({
      tone: 'error',
      message: isStale(error) ? 'Contact changed elsewhere' : 'Could not save contact',
      detail: isStale(error)
        ? 'Reload the contact to see the latest version.'
        : error.message || undefined,
    });
    await onRollback?.(error, tempID);
    throw error;
  }
}

interface InFlightGroupEtagState {
  active: number;
  etag?: string;
}

const inFlightGroupEtagByClient = new WeakMap<QueryClient, Map<string, InFlightGroupEtagState>>();

function getInFlightGroupMap(queryClient: QueryClient): Map<string, InFlightGroupEtagState> {
  let map = inFlightGroupEtagByClient.get(queryClient);
  if (!map) {
    map = new Map();
    inFlightGroupEtagByClient.set(queryClient, map);
  }
  return map;
}

function getLatestGroupEtag(
  queryClient: QueryClient,
  userID: string,
  bookID: string,
  group: GroupSummary,
): string {
  const inFlight = inFlightGroupEtagByClient.get(queryClient)?.get(group.id)?.etag;
  if (inFlight) return inFlight;
  const cachedGroups = queryClient.getQueryData<InfiniteData<GroupPage>>([
    'contacts',
    userID,
    'groups',
    bookID,
  ]);
  const cached = cachedGroups?.pages.flatMap((p) => p.items ?? []).find((g) => g.id === group.id);
  if (cached?.etag) return cached.etag;
  for (const [, data] of queryClient.getQueriesData<InfiniteData<MembershipPage>>({
    queryKey: ['contacts', userID, 'memberships', bookID],
  })) {
    const memberGroup = data?.pages.flatMap((p) => p.items ?? []).find((g) => g.id === group.id);
    if (memberGroup?.etag) return memberGroup.etag;
  }
  return group.etag;
}

function createGroupEtagUpdateTransform(
  userID: string,
  bookID: string,
  groupID: string,
  nextEtag: string,
): OptimisticTransform {
  return (queryKey, data) => {
    if (!data || isContactsTrashKey(queryKey, userID)) return data;
    if (isContactGroupsKey(queryKey, userID, bookID)) {
      const inf = data as InfiniteData<GroupPage>;
      let changed = false;
      const pages = inf.pages.map((page) => {
        if (!page.items) return page;
        let pageChanged = false;
        const items = page.items.map((g) => {
          if (g.id !== groupID) return g;
          pageChanged = true;
          return {
            ...g,
            etag: nextEtag,
          };
        });
        if (!pageChanged) return page;
        changed = true;
        return { ...page, items };
      });
      return changed ? { ...inf, pages } : inf;
    }
    if (isContactMembershipsKey(queryKey, userID, bookID)) {
      const inf = data as InfiniteData<MembershipPage>;
      let changed = false;
      const pages = inf.pages.map((page) => {
        if (!page.items) return page;
        let pageChanged = false;
        const items = page.items.map((g) =>
          g.id === groupID ? ((pageChanged = true), { ...g, etag: nextEtag }) : g,
        );
        if (!pageChanged) return page;
        changed = true;
        return { ...page, items };
      });
      return changed ? { ...inf, pages } : inf;
    }
    return data;
  };
}

/**
 * Optimistically adds or removes Contacts from a Contact Group, serializing
 * edits per group and propagating fresh ETags so quick successive edits never
 * trigger spurious 412 conflicts. Rolls back with an error toast on rejection.
 */
export async function executeOptimisticContactGroupToggle(
  queryClient: QueryClient,
  userID: string,
  options: {
    readonly bookID: string;
    readonly group: GroupSummary;
    readonly contactIDs: readonly string[];
    readonly mode: 'add' | 'remove';
    readonly toastID?: string;
    readonly showSuccessToast?: boolean;
    readonly rethrow?: boolean;
    readonly onRefresh?: () => Promise<void>;
  },
): Promise<boolean> {
  const {
    bookID,
    group,
    contactIDs,
    mode,
    toastID,
    showSuccessToast = false,
    rethrow = false,
    onRefresh,
  } = options;
  const scope = contactsOptimisticScope(queryClient, userID);
  const toggleTransform = createContactGroupToggleTransform(
    userID,
    bookID,
    group,
    contactIDs,
    mode,
  );
  const tx = beginContactsOptimistic(queryClient, userID, toggleTransform);
  const toastToken =
    toastID && showSuccessToast && mode === 'add' ? claimSharedToastToken(toastID) : undefined;
  if (showSuccessToast && mode === 'add') {
    showToast({
      id: toastID,
      message: `Added ${contactIDs.length === 1 ? '1 contact' : `${contactIDs.length} contacts`} to ${group.name}`,
    });
  }

  const inFlightMap = getInFlightGroupMap(queryClient);
  const inFlightEntry = inFlightMap.get(group.id) ?? { active: 0 };
  inFlightEntry.active += 1;
  inFlightMap.set(group.id, inFlightEntry);

  try {
    const nextEtag = await scope.serialize(`contacts:group:${group.id}`, async () => {
      const ifMatch = getLatestGroupEtag(queryClient, userID, bookID, group);
      const res = await apiClient.PATCH('/api/v1/contact-groups/{id}', {
        params: { path: { id: group.id } },
        headers: { 'If-Match': ifMatch },
        body:
          mode === 'add'
            ? { add_contact_ids: [...contactIDs] }
            : { remove_contact_ids: [...contactIDs] },
      });
      const updated = requireData(res) as { etag?: unknown };
      const bodyEtag = typeof updated.etag === 'string' && updated.etag ? updated.etag : undefined;
      const freshEtag = res.response.headers.get('ETag') || bodyEtag || ifMatch;
      inFlightEntry.etag = freshEtag;
      return freshEtag;
    });

    const etagPatch = createGroupEtagUpdateTransform(userID, bookID, group.id, nextEtag);
    tx.commit({
      confirmedApply: (queryKey, data) => etagPatch(queryKey, toggleTransform(queryKey, data)),
      onIdle: onRefresh,
    });
    return true;
  } catch (error) {
    tx.rollback({ onIdle: onRefresh });
    if (toastID && toastToken !== undefined && isLatestSharedToastToken(toastID, toastToken)) {
      closeToast(toastID);
    }
    showToast({
      tone: 'error',
      message:
        mode === 'add' ? `Could not add to ${group.name}` : `Could not remove from ${group.name}`,
      detail: isGroupChangedError(error)
        ? 'The group changed somewhere else. Try again.'
        : error instanceof Error
          ? error.message
          : undefined,
    });
    if (rethrow) throw error;
    return false;
  } finally {
    inFlightEntry.active -= 1;
    if (inFlightEntry.active <= 0 && inFlightMap.get(group.id) === inFlightEntry) {
      inFlightMap.delete(group.id);
    }
  }
}

/**
 * Strictly server-confirmed permanent deletion of a trashed Contact.
 * Never removes the Contact from Contacts Trash cache before server confirmation.
 */
export async function executeContactsPermanentDelete(
  queryClient: QueryClient,
  userID: string,
  id: string,
): Promise<string> {
  checkResponse(
    await apiClient.DELETE('/api/v1/contacts/trash/{id}', {
      params: { path: { id } },
    }),
  );
  const root = contactsQueryRoot(userID);
  queryClient.removeQueries({ queryKey: [...root, 'trash', 'detail', id] });
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: [...root, 'trash'] }),
    queryClient.invalidateQueries({ queryKey: [...root, 'search'] }),
  ]);
  return id;
}

/**
 * Strictly server-confirmed permanent deletion of a trashed Address Book.
 */
export async function executeContactsBookPermanentDelete(
  queryClient: QueryClient,
  userID: string,
  id: string,
): Promise<string> {
  checkResponse(
    await apiClient.DELETE('/api/v1/contacts/trash/address-books/{id}', {
      params: { path: { id } },
    }),
  );
  const root = contactsQueryRoot(userID);
  queryClient.removeQueries({ queryKey: [...root, 'trash-books', 'detail', id] });
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: [...root, 'trash-books'] }),
    queryClient.invalidateQueries({ queryKey: [...root, 'trash'] }),
    queryClient.invalidateQueries({ queryKey: [...root, 'search'] }),
  ]);
  return id;
}

/**
 * Strictly server-confirmed Empty Trash for Contacts Trash.
 */
export async function executeContactsEmptyTrash(queryClient: QueryClient, userID: string) {
  const result = requireData(await apiClient.POST('/api/v1/contacts/trash/empty', {}));
  const root = contactsQueryRoot(userID);
  queryClient.removeQueries({ queryKey: [...root, 'trash', 'detail'] });
  queryClient.removeQueries({ queryKey: [...root, 'trash-books', 'detail'] });
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: [...root, 'trash'] }),
    queryClient.invalidateQueries({ queryKey: [...root, 'trash-books'] }),
    queryClient.invalidateQueries({ queryKey: [...root, 'search'] }),
  ]);
  return result;
}

/**
 * Strictly server-confirmed permanent deletion of a Contact Group.
 */
export async function executeContactGroupPermanentDelete(
  queryClient: QueryClient,
  userID: string,
  bookID: string,
  group: Pick<GroupSummary, 'id' | 'etag'>,
): Promise<void> {
  checkResponse(
    await apiClient.DELETE('/api/v1/contact-groups/{id}', {
      params: { path: { id: group.id } },
      headers: { 'If-Match': group.etag },
    }),
  );
  inFlightGroupEtagByClient.get(queryClient)?.delete(group.id);
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ['contacts', userID, 'groups', bookID] }),
    queryClient.invalidateQueries({ queryKey: ['contacts', userID, 'memberships', bookID] }),
    queryClient.invalidateQueries({ queryKey: ['contacts', userID, 'list', bookID] }),
    queryClient.invalidateQueries({ queryKey: ['contacts', userID, 'search'] }),
  ]);
}
