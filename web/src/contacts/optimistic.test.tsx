import { QueryClient, type InfiniteData } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import type { components } from '../api/schema';
import { attachQueryPersistence } from '../cache/query-persistence';
import type { QuerySnapshot, UserCacheStore } from '../cache/types';
import * as toastMod from '../components/ui/toast';
import type { ContactDetailData, ContactOutput, ContactSummary } from './contacts-types';
import {
  executeContactGroupPermanentDelete,
  executeContactsBookPermanentDelete,
  executeContactsEmptyTrash,
  executeContactsPermanentDelete,
  executeOptimisticContactGroupToggle,
  executeOptimisticContactSave,
  isOptimisticContactID,
} from './optimistic';
import {
  contactsIndexQueryKey,
  contactsWindowQueryKey,
  type ContactWindowPage,
  type ContactsIndex,
} from './use-contacts-window';

type GroupSummary = components['schemas']['GroupSummary'];
type GroupPage = components['schemas']['PageGroupSummary'];

const userID = 'usr_contacts_opt';
const bookID = 'abk_1';

function makeCard(overrides: Partial<ContactOutput> = {}): ContactOutput {
  return {
    id: 'cnt_ada',
    address_book_id: bookID,
    etag: 'W/"cnt_ada:1"',
    first_name: 'Ada',
    last_name: 'Lovelace',
    display_name: 'Ada Lovelace',
    organization: 'Analytical Engine',
    email: 'ada@example.test',
    details: [{ kind: 'EMAIL', line: 0, label: 'Work', value: 'ada@example.test' }],
    ...overrides,
  };
}

function makeSummary(overrides: Partial<ContactSummary> = {}): ContactSummary {
  return {
    id: 'cnt_ada',
    address_book_id: bookID,
    etag: 'W/"cnt_ada:1"',
    first_name: 'Ada',
    last_name: 'Lovelace',
    display_name: 'Ada Lovelace',
    organization: 'Analytical Engine',
    email: 'ada@example.test',
    ...overrides,
  };
}

function makeGroup(overrides: Partial<GroupSummary> = {}): GroupSummary {
  return {
    id: 'grp_friends',
    address_book_id: bookID,
    etag: 'W/"grp_friends:1"',
    name: 'Friends',
    member_count: 3,
    ...overrides,
  };
}

function makeFakeStore(uid: string): { store: UserCacheStore; puts: QuerySnapshot[] } {
  const puts: QuerySnapshot[] = [];
  const store = {
    userID: uid,
    isDisabled: () => false,
    getGeneration: () => 1,
    getMode: () => 'idb',
    putSnapshot: vi.fn(async (snap: QuerySnapshot) => {
      puts.push(snap);
    }),
  } as unknown as UserCacheStore;
  return { store, puts };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Contacts optimistic mutations with rollback and error toast', () => {
  it('optimistically applies Contact form edit save without polluting IndexedDB, and rolls back with error toast on rejection', async () => {
    const qc = new QueryClient();
    const { store, puts } = makeFakeStore(userID);
    const detach = attachQueryPersistence(qc, store);
    const toastSpy = vi.spyOn(toastMod, 'showToast').mockImplementation(() => 'toast-save');
    const onOptimisticStart = vi.fn();
    const onRollback = vi.fn();

    const original = makeCard();
    const cardKey = ['contacts', userID, 'card', 'cnt_ada'] as const;
    const windowKey = contactsWindowQueryKey(userID, bookID, 'first', '', '', 'after');

    qc.setQueryData<ContactDetailData>(cardKey, { card: original, etag: original.etag });
    qc.setQueryData<InfiniteData<ContactWindowPage>>(windowKey, {
      pages: [{ items: [makeSummary()], next_cursor: null, has_more: false }],
      pageParams: [undefined],
    });
    puts.length = 0;

    const req = deferred<{ data: undefined; error: unknown; response: Response }>();
    vi.spyOn(apiClient, 'PATCH').mockReturnValueOnce(req.promise as never);

    const pending = executeOptimisticContactSave(qc, userID, {
      mode: 'edit',
      bookID,
      contactID: 'cnt_ada',
      body: {
        first_name: 'Augusta',
        last_name: 'Byron',
        details: [
          { kind: 'EMAIL', line: 0, label: 'Work', value: 'augusta@example.test' },
          { kind: 'TEL', line: -1, label: 'Mobile', value: '+1-555-0100' },
        ],
      },
      idempotencyKey: 'idem-1',
      ifMatch: original.etag,
      original,
      onOptimisticStart,
      onRollback,
    });

    // Immediate optimistic update on card and list row BEFORE PATCH resolves, zero IDB writes.
    expect(onOptimisticStart).toHaveBeenCalledWith('cnt_ada', bookID);
    expect(qc.getQueryData<ContactDetailData>(cardKey)?.card.display_name).toBe('Augusta Byron');
    expect(qc.getQueryData<ContactDetailData>(cardKey)?.card.email).toBe('augusta@example.test');
    expect(qc.getQueryData<ContactDetailData>(cardKey)?.card.phone).toBe('+1-555-0100');
    expect(
      qc.getQueryData<InfiniteData<ContactWindowPage>>(windowKey)?.pages[0]?.items[0]?.display_name,
    ).toBe('Augusta Byron');
    expect(puts).toHaveLength(0);

    // Server rejects with 500 -> clean rollback + error toast + onRollback invoked.
    req.resolve({
      data: undefined,
      error: { detail: 'Temporary outage' },
      response: new Response(null, { status: 500 }),
    });
    await expect(pending).rejects.toThrow('Temporary outage');

    expect(qc.getQueryData<ContactDetailData>(cardKey)?.card.display_name).toBe('Ada Lovelace');
    expect(
      qc.getQueryData<InfiniteData<ContactWindowPage>>(windowKey)?.pages[0]?.items[0]?.display_name,
    ).toBe('Ada Lovelace');
    expect(puts).toHaveLength(0);
    expect(onRollback).toHaveBeenCalledTimes(1);
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        tone: 'error',
        message: 'Could not save contact',
        detail: 'Temporary outage',
      }),
    );

    detach();
  });

  it('optimistically inserts a new Contact and swaps temp ID on confirm, or removes temp ID on rejection', async () => {
    const qc = new QueryClient();
    const booksKey = ['contacts', userID, 'books'] as const;
    const indexKey = contactsIndexQueryKey(userID, bookID, 'first', '');
    const windowKey = contactsWindowQueryKey(userID, bookID, 'first', '', '', 'after');

    qc.setQueryData(booksKey, {
      pages: [
        {
          items: [{ id: bookID, name: 'Personal', contact_count: 1 }],
          next_cursor: null,
          has_more: false,
        },
      ],
      pageParams: [undefined],
    });
    qc.setQueryData<ContactsIndex>(indexKey, { total_count: 1, sections: [] });
    qc.setQueryData<InfiniteData<ContactWindowPage>>(windowKey, {
      pages: [{ items: [makeSummary()], next_cursor: null, has_more: false }],
      pageParams: [undefined],
    });

    const req = deferred<{ data: ContactOutput; error: undefined; response: Response }>();
    vi.spyOn(apiClient, 'POST').mockReturnValueOnce(req.promise as never);

    let assignedTempID = '';
    const onConfirmed = vi.fn();
    const pending = executeOptimisticContactSave(qc, userID, {
      mode: 'new',
      bookID,
      contactID: '',
      body: { first_name: 'Grace', last_name: 'Hopper', organization: 'US Navy' },
      idempotencyKey: 'idem-new-1',
      ifMatch: '',
      onOptimisticStart: (id) => {
        assignedTempID = id;
      },
      onConfirmed,
    });

    expect(isOptimisticContactID(assignedTempID)).toBe(true);
    expect(
      qc.getQueryData<InfiniteData<ContactWindowPage>>(windowKey)?.pages[0]?.items.map((r) => r.id),
    ).toEqual([assignedTempID, 'cnt_ada']);
    expect(qc.getQueryData<ContactsIndex>(indexKey)?.total_count).toBe(2);

    const confirmedCard = makeCard({
      id: 'cnt_grace',
      first_name: 'Grace',
      last_name: 'Hopper',
      display_name: 'Grace Hopper',
      organization: 'US Navy',
      etag: 'W/"cnt_grace:1"',
    });
    req.resolve({
      data: confirmedCard,
      error: undefined,
      response: new Response(null, { status: 201, headers: { ETag: confirmedCard.etag } }),
    });
    await pending;

    expect(onConfirmed).toHaveBeenCalledWith(
      { card: confirmedCard, etag: confirmedCard.etag },
      assignedTempID,
    );
    expect(
      qc.getQueryData<InfiniteData<ContactWindowPage>>(windowKey)?.pages[0]?.items.map((r) => r.id),
    ).toEqual(['cnt_grace', 'cnt_ada']);
    expect(qc.getQueryData(['contacts', userID, 'card', assignedTempID])).toBeUndefined();
    expect(
      qc.getQueryData<ContactDetailData>(['contacts', userID, 'card', 'cnt_grace'])?.card
        .display_name,
    ).toBe('Grace Hopper');
  });

  it('optimistically toggles Contact Group memberships concurrently so an older failure never clobbers a newer toggle', async () => {
    const qc = new QueryClient();
    const toastSpy = vi.spyOn(toastMod, 'showToast').mockImplementation(() => 'toast-grp');

    const friends = makeGroup({ id: 'grp_friends', name: 'Friends', member_count: 2 });
    const family = makeGroup({ id: 'grp_family', name: 'Family', member_count: 1 });

    const groupsKey = ['contacts', userID, 'groups', bookID] as const;
    const membershipsKey = ['contacts', userID, 'memberships', bookID, 'cnt_ada'] as const;
    const friendsWindowKey = contactsWindowQueryKey(
      userID,
      bookID,
      'first',
      'grp_friends',
      '',
      'after',
    );
    const friendsIndexKey = contactsIndexQueryKey(userID, bookID, 'first', 'grp_friends');

    qc.setQueryData<InfiniteData<GroupPage>>(groupsKey, {
      pages: [{ items: [family, friends], next_cursor: null, has_more: false }],
      pageParams: [undefined],
    });
    qc.setQueryData(membershipsKey, {
      pages: [{ items: [friends], inline_categories: [], next_cursor: null, has_more: false }],
      pageParams: [undefined],
    });
    qc.setQueryData<InfiniteData<ContactWindowPage>>(friendsWindowKey, {
      pages: [{ items: [makeSummary()], next_cursor: null, has_more: false }],
      pageParams: [undefined],
    });
    qc.setQueryData<ContactsIndex>(friendsIndexKey, { total_count: 1, sections: [] });

    const removeReq = deferred<{ data: undefined; error: unknown; response: Response }>();
    const addReq = deferred<{ data: GroupSummary; error: undefined; response: Response }>();
    vi.spyOn(apiClient, 'PATCH')
      .mockReturnValueOnce(removeReq.promise as never)
      .mockReturnValueOnce(addReq.promise as never);

    const removePending = executeOptimisticContactGroupToggle(qc, userID, {
      bookID,
      group: friends,
      contactIDs: ['cnt_ada'],
      mode: 'remove',
    });
    const addPending = executeOptimisticContactGroupToggle(qc, userID, {
      bookID,
      group: family,
      contactIDs: ['cnt_ada'],
      mode: 'add',
    });

    // Both toggles visible immediately.
    expect(
      qc
        .getQueryData<InfiniteData<{ items: GroupSummary[] }>>(membershipsKey)
        ?.pages[0]?.items.map((g) => g.id),
    ).toEqual(['grp_family']);
    expect(qc.getQueryData<InfiniteData<GroupPage>>(groupsKey)?.pages[0]?.items).toMatchObject([
      { id: 'grp_family', member_count: 2 },
      { id: 'grp_friends', member_count: 1 },
    ]);
    expect(
      qc.getQueryData<InfiniteData<ContactWindowPage>>(friendsWindowKey)?.pages[0]?.items,
    ).toEqual([]);
    expect(qc.getQueryData<ContactsIndex>(friendsIndexKey)?.total_count).toBe(0);

    // Add to Family confirms; Remove from Friends rejects -> only Friends rolls back + error toast!
    addReq.resolve({
      data: { ...family, member_count: 2 },
      error: undefined,
      response: new Response(null, { status: 200 }),
    });
    expect(await addPending).toBe(true);

    removeReq.resolve({
      data: undefined,
      error: { detail: 'Provider unreachable' },
      response: new Response(null, { status: 502 }),
    });
    expect(await removePending).toBe(false);

    expect(
      qc
        .getQueryData<InfiniteData<{ items: GroupSummary[] }>>(membershipsKey)
        ?.pages[0]?.items.map((g) => g.id),
    ).toEqual(['grp_family', 'grp_friends']);
    expect(qc.getQueryData<InfiniteData<GroupPage>>(groupsKey)?.pages[0]?.items).toMatchObject([
      { id: 'grp_family', member_count: 2 },
      { id: 'grp_friends', member_count: 2 },
    ]);
    expect(
      qc
        .getQueryData<InfiniteData<ContactWindowPage>>(friendsWindowKey)
        ?.pages[0]?.items.map((r) => r.id),
    ).toEqual(['cnt_ada']);
    expect(qc.getQueryData<ContactsIndex>(friendsIndexKey)?.total_count).toBe(1);
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        tone: 'error',
        message: 'Could not remove from Friends',
        detail: 'Provider unreachable',
      }),
    );
  });

  it('serializes rapid successive edits to the same Contact Group and propagates the fresh ETag', async () => {
    const qc = new QueryClient();
    const friends = makeGroup({
      id: 'grp_friends',
      name: 'Friends',
      etag: 'W/"grp_friends:1"',
      member_count: 1,
    });
    const groupsKey = ['contacts', userID, 'groups', bookID] as const;
    const adaMembershipsKey = ['contacts', userID, 'memberships', bookID, 'cnt_ada'] as const;
    const graceMembershipsKey = ['contacts', userID, 'memberships', bookID, 'cnt_grace'] as const;

    qc.setQueryData<InfiniteData<GroupPage>>(groupsKey, {
      pages: [{ items: [friends], next_cursor: null, has_more: false }],
      pageParams: [undefined],
    });
    qc.setQueryData(adaMembershipsKey, {
      pages: [{ items: [], inline_categories: [], next_cursor: null, has_more: false }],
      pageParams: [undefined],
    });
    qc.setQueryData(graceMembershipsKey, {
      pages: [{ items: [], inline_categories: [], next_cursor: null, has_more: false }],
      pageParams: [undefined],
    });

    const patch1 = deferred<{ data: { vcard: string }; error: undefined; response: Response }>();
    const patch2 = deferred<{ data: { vcard: string }; error: undefined; response: Response }>();
    const patchSpy = vi
      .spyOn(apiClient, 'PATCH')
      .mockReturnValueOnce(patch1.promise as never)
      .mockReturnValueOnce(patch2.promise as never);

    // Fire two edits against the same group back-to-back with the same initial snapshot.
    const addAda = executeOptimisticContactGroupToggle(qc, userID, {
      bookID,
      group: friends,
      contactIDs: ['cnt_ada'],
      mode: 'add',
    });
    const addGrace = executeOptimisticContactGroupToggle(qc, userID, {
      bookID,
      group: friends,
      contactIDs: ['cnt_grace'],
      mode: 'add',
    });

    // Both optimistic updates are visible right away, while only PATCH #1 has been sent.
    expect(
      qc.getQueryData<InfiniteData<GroupPage>>(groupsKey)?.pages[0]?.items?.[0]?.member_count,
    ).toBe(3);
    expect(patchSpy).toHaveBeenCalledTimes(1);
    expect(patchSpy.mock.calls[0]?.[1]).toMatchObject({
      headers: { 'If-Match': 'W/"grp_friends:1"' },
    });

    patch1.resolve({
      data: { vcard: 'BEGIN:VCARD\nEND:VCARD' },
      error: undefined,
      response: new Response(null, { status: 200, headers: { ETag: 'W/"grp_friends:2"' } }),
    });

    // PATCH #2 starts only after PATCH #1 settles, using the fresh ETag from PATCH #1!
    await vi.waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(2));
    expect(patchSpy.mock.calls[1]?.[1]).toMatchObject({
      headers: { 'If-Match': 'W/"grp_friends:2"' },
    });

    patch2.resolve({
      data: { vcard: 'BEGIN:VCARD\nEND:VCARD' },
      error: undefined,
      response: new Response(null, { status: 200, headers: { ETag: 'W/"grp_friends:3"' } }),
    });

    expect(await Promise.all([addAda, addGrace])).toEqual([true, true]);
    expect(qc.getQueryData<InfiniteData<GroupPage>>(groupsKey)?.pages[0]?.items?.[0]?.etag).toBe(
      'W/"grp_friends:3"',
    );

    // If an external rename/refetch later bumps the cached group ETag to :4, the next toggle uses :4.
    const renamed = { ...friends, name: 'Close Friends', etag: 'W/"grp_friends:4"' };
    qc.setQueryData<InfiniteData<GroupPage>>(groupsKey, {
      pages: [{ items: [renamed], next_cursor: null, has_more: false }],
      pageParams: [undefined],
    });
    const patch3 = deferred<{ data: { vcard: string }; error: undefined; response: Response }>();
    patchSpy.mockReturnValueOnce(patch3.promise as never);
    const removeAda = executeOptimisticContactGroupToggle(qc, userID, {
      bookID,
      group: renamed,
      contactIDs: ['cnt_ada'],
      mode: 'remove',
    });
    expect(patchSpy).toHaveBeenCalledTimes(3);
    expect(patchSpy.mock.calls[2]?.[1]).toMatchObject({
      headers: { 'If-Match': 'W/"grp_friends:4"' },
    });
    patch3.resolve({
      data: { vcard: 'BEGIN:VCARD\nEND:VCARD' },
      error: undefined,
      response: new Response(null, { status: 200, headers: { ETag: 'W/"grp_friends:5"' } }),
    });
    expect(await removeAda).toBe(true);
  });

  it('keeps Contacts permanent delete, Address Book permanent delete, Group delete, and Empty Trash strictly server-confirmed', async () => {
    const qc = new QueryClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const trashKey = ['contacts', userID, 'trash'] as const;
    const trashBooksKey = ['contacts', userID, 'trash-books'] as const;
    const groupsKey = ['contacts', userID, 'groups', bookID] as const;
    const friends = makeGroup();

    qc.setQueryData(trashKey, {
      pages: [
        {
          items: [
            { id: 'cnt_trashed', display_name: 'Old Contact', deleted_at: '2026-12-01T00:00:00Z' },
          ],
          next_cursor: null,
        },
      ],
      pageParams: [undefined],
    });
    qc.setQueryData(trashBooksKey, {
      pages: [
        {
          items: [{ id: 'abk_trashed', name: 'Archived Book', deleted_at: '2026-12-01T00:00:00Z' }],
          next_cursor: null,
        },
      ],
      pageParams: [undefined],
    });
    qc.setQueryData<InfiniteData<GroupPage>>(groupsKey, {
      pages: [{ items: [friends], next_cursor: null, has_more: false }],
      pageParams: [undefined],
    });

    // 1. Permanent delete of a trashed Contact.
    const delReq = deferred<{ data: undefined; error: undefined; response: Response }>();
    vi.spyOn(apiClient, 'DELETE').mockReturnValueOnce(delReq.promise as never);
    const delPromise = executeContactsPermanentDelete(qc, userID, 'cnt_trashed');
    expect(
      qc
        .getQueryData<{ pages: Array<{ items: Array<{ id: string }> }> }>(trashKey)
        ?.pages[0]?.items.map((i) => i.id),
    ).toEqual(['cnt_trashed']);
    expect(invalidateSpy).not.toHaveBeenCalled();
    delReq.resolve({
      data: undefined,
      error: undefined,
      response: new Response(null, { status: 204 }),
    });
    await expect(delPromise).resolves.toBe('cnt_trashed');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['contacts', userID, 'trash'] });

    // 2. Permanent delete of a trashed Address Book.
    invalidateSpy.mockClear();
    const delBookReq = deferred<{ data: undefined; error: undefined; response: Response }>();
    vi.spyOn(apiClient, 'DELETE').mockReturnValueOnce(delBookReq.promise as never);
    const delBookPromise = executeContactsBookPermanentDelete(qc, userID, 'abk_trashed');
    expect(
      qc
        .getQueryData<{ pages: Array<{ items: Array<{ id: string }> }> }>(trashBooksKey)
        ?.pages[0]?.items.map((i) => i.id),
    ).toEqual(['abk_trashed']);
    expect(invalidateSpy).not.toHaveBeenCalled();
    delBookReq.resolve({
      data: undefined,
      error: undefined,
      response: new Response(null, { status: 204 }),
    });
    await expect(delBookPromise).resolves.toBe('abk_trashed');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['contacts', userID, 'trash-books'] });

    // 3. Empty Contacts Trash.
    invalidateSpy.mockClear();
    const emptyReq = deferred<{
      data: { deleted_count: number };
      error: undefined;
      response: Response;
    }>();
    vi.spyOn(apiClient, 'POST').mockReturnValueOnce(emptyReq.promise as never);
    const emptyPromise = executeContactsEmptyTrash(qc, userID);
    expect(
      qc
        .getQueryData<{ pages: Array<{ items: Array<{ id: string }> }> }>(trashKey)
        ?.pages[0]?.items.map((i) => i.id),
    ).toEqual(['cnt_trashed']);
    expect(invalidateSpy).not.toHaveBeenCalled();
    emptyReq.resolve({
      data: { deleted_count: 1 },
      error: undefined,
      response: new Response(null, { status: 200 }),
    });
    await expect(emptyPromise).resolves.toEqual({ deleted_count: 1 });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['contacts', userID, 'trash'] });

    // 4. Permanent delete of a Contact Group.
    invalidateSpy.mockClear();
    const delGroupReq = deferred<{ data: undefined; error: undefined; response: Response }>();
    vi.spyOn(apiClient, 'DELETE').mockReturnValueOnce(delGroupReq.promise as never);
    const delGroupPromise = executeContactGroupPermanentDelete(qc, userID, bookID, friends);
    expect(
      qc.getQueryData<InfiniteData<GroupPage>>(groupsKey)?.pages[0]?.items?.map((g) => g.id),
    ).toEqual(['grp_friends']);
    expect(invalidateSpy).not.toHaveBeenCalled();
    delGroupReq.resolve({
      data: undefined,
      error: undefined,
      response: new Response(null, { status: 204 }),
    });
    await delGroupPromise;
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['contacts', userID, 'groups', bookID],
    });
  });
});
