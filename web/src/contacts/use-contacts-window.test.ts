import { InfiniteQueryObserver, QueryClient, type InfiniteData } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { buildLayout, indexLetter, letterHeight, rowHeight } from './contact-list';
import type { ContactSummary } from './contacts-types';
import {
  contactsIndexQueryKey,
  contactsWindowQueryKey,
  flattenWindowPages,
  getNextWindowPageParam,
  getPreviousWindowPageParam,
  resolveJumpAnchor,
  resolveWindowStartOffset,
  type ContactIndexSection,
  type ContactWindowPage,
  type WindowAnchor,
  type WindowPageParam,
} from './use-contacts-window';

function makeContact(i: number, firstName: string, lastName = ''): ContactSummary {
  return {
    id: `cnt_${String(i).padStart(3, '0')}`,
    etag: `"v1-${i}"`,
    first_name: firstName,
    last_name: lastName,
    display_name: lastName ? `${firstName} ${lastName}` : firstName,
    organization: '',
  };
}

describe('use-contacts-window', () => {
  it('keys index and window queries under the shared contacts list prefix for invalidation', async () => {
    const client = new QueryClient();
    const indexKey = contactsIndexQueryKey('usr_1', 'abk_1', 'first', 'grp_1');
    const windowKey = contactsWindowQueryKey('usr_1', 'abk_1', 'first', 'grp_1', 'cur_n');

    client.setQueryData(indexKey, { total_count: 1, sections: [] });
    client.setQueryData(windowKey, { pages: [], pageParams: [] });

    await client.invalidateQueries({ queryKey: ['contacts', 'usr_1', 'list', 'abk_1'] });
    expect(client.getQueryState(indexKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(windowKey)?.isInvalidated).toBe(true);

    client.setQueryData(indexKey, { total_count: 2, sections: [] });
    client.setQueryData(windowKey, { pages: [], pageParams: [] });
    await client.invalidateQueries({ queryKey: ['contacts', 'usr_1', 'list'] });
    expect(client.getQueryState(indexKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(windowKey)?.isInvalidated).toBe(true);
  });

  it('supports jumpTo anchor, bidirectional pagination, and exact windowStartOffset tracking', async () => {
    const allContacts = Array.from({ length: 20 }, (_, i) => makeContact(i, `Contact ${String(i).padStart(2, '0')}`));
    const pageSize = 5;
    const anchor: WindowAnchor = { offset: 10, cursor: 'at:10' };

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const observer = new InfiniteQueryObserver<
      ContactWindowPage,
      Error,
      InfiniteData<ContactWindowPage, WindowPageParam>,
      ReturnType<typeof contactsWindowQueryKey>,
      WindowPageParam
    >(client, {
      queryKey: contactsWindowQueryKey('usr_1', 'abk_1', 'first', '', anchor.cursor!),
      initialPageParam: { direction: 'after', cursor: anchor.cursor, initial: true },
      queryFn: async ({ pageParam }) => {
        if (pageParam.direction === 'after') {
          const start = pageParam.cursor?.startsWith('at:')
            ? Number(pageParam.cursor.slice(3))
            : pageParam.cursor
              ? Number(pageParam.cursor) + 1
              : 0;
          const items = allContacts.slice(start, start + pageSize);
          const hasMore = start + pageSize < allContacts.length;
          return {
            items,
            has_more: hasMore,
            next_cursor: hasMore ? String(start + pageSize - 1) : null,
            direction: 'after',
            initial: pageParam.initial,
          };
        }
        const end = pageParam.cursor.startsWith('at:')
          ? Number(pageParam.cursor.slice(3))
          : Number(pageParam.cursor);
        const start = Math.max(0, end - pageSize);
        const items = allContacts.slice(start, end);
        const hasMore = start > 0;
        return {
          items,
          has_more: hasMore,
          next_cursor: hasMore ? String(start) : null,
          direction: 'before',
        };
      },
      getNextPageParam: getNextWindowPageParam,
      getPreviousPageParam: (firstPage) => getPreviousWindowPageParam(firstPage, anchor),
    });

    await observer.refetch();
    const initial = observer.getCurrentResult();
    const initialFlat = flattenWindowPages(initial.data?.pages);
    expect(initialFlat.rawRows.map((c) => c.id)).toEqual(allContacts.slice(10, 15).map((c) => c.id));
    expect(resolveWindowStartOffset(initial.data?.pages, anchor, initialFlat.beforeCount, Boolean(initial.hasPreviousPage))).toBe(10);
    expect(initial.hasPreviousPage).toBe(true);
    expect(initial.hasNextPage).toBe(true);

    // Jumping to an offset already in [10, 15) keeps the current window.
    expect(resolveJumpAnchor({ offset: 12, cursor: 'at:12' }, { windowStartOffset: 10, rawLength: 5 })).toBeNull();
    // Jumping outside returns the new anchor; jumping to 0 clears cursor.
    expect(resolveJumpAnchor({ offset: 2, cursor: 'at:2' }, { windowStartOffset: 10, rawLength: 5 })).toEqual({ offset: 2, cursor: 'at:2' });
    expect(resolveJumpAnchor({ offset: 0, cursor: 'at:0' }, { windowStartOffset: 10, rawLength: 5 })).toEqual({ offset: 0 });

    // Scroll up: first previous page loads [5..9].
    const prev1 = await observer.fetchPreviousPage();
    const prev1Flat = flattenWindowPages(prev1.data?.pages);
    expect(prev1Flat.rawRows.map((c) => c.id)).toEqual(allContacts.slice(5, 15).map((c) => c.id));
    expect(resolveWindowStartOffset(prev1.data?.pages, anchor, prev1Flat.beforeCount, Boolean(prev1.hasPreviousPage))).toBe(5);
    expect(prev1.hasPreviousPage).toBe(true);

    // Scroll up again: second previous page loads [0..4] and reaches offset 0.
    const prev2 = await observer.fetchPreviousPage();
    const prev2Flat = flattenWindowPages(prev2.data?.pages);
    expect(prev2Flat.rawRows.map((c) => c.id)).toEqual(allContacts.slice(0, 15).map((c) => c.id));
    expect(resolveWindowStartOffset(prev2.data?.pages, anchor, prev2Flat.beforeCount, Boolean(prev2.hasPreviousPage))).toBe(0);
    expect(prev2.hasPreviousPage).toBe(false);

    // Scroll down: next page loads [15..19].
    const next1 = await observer.fetchNextPage();
    const next1Flat = flattenWindowPages(next1.data?.pages);
    expect(next1Flat.rawRows.map((c) => c.id)).toEqual(allContacts.map((c) => c.id));
    expect(resolveWindowStartOffset(next1.data?.pages, anchor, next1Flat.beforeCount, Boolean(next1.hasPreviousPage))).toBe(0);
    expect(next1.hasNextPage).toBe(false);
  });

  it('keeps row positions stable on upward prepend and compacts heldDeletes cleanly', () => {
    const sections: ContactIndexSection[] = [
      { letter: 'A', offset: 0, count: 2, start_cursor: 'at:0' },
      { letter: 'B', offset: 2, count: 2, start_cursor: 'at:2' },
      { letter: 'C', offset: 4, count: 2, start_cursor: 'at:4' },
    ];
    const allRows = [
      makeContact(0, 'Ada'),
      makeContact(1, 'Alan'),
      makeContact(2, 'Bea'),
      makeContact(3, 'Ben'),
      makeContact(4, 'Clara'),
      makeContact(5, 'Cy'),
    ];

    // Before prepending: only section C (offsets 4..5) is loaded.
    const before = buildLayout({
      rows: allRows.slice(4),
      rawRows: allRows.slice(4),
      heldDeletes: new Set(),
      windowStartOffset: 4,
      sections,
      totalCount: 6,
      hasNextPage: false,
      sort: 'first',
    });
    const claraTopBefore = before.rowTops[0];
    expect(claraTopBefore).toBe(letterHeight * 3 + rowHeight * 4);

    // After prepending section B (offsets 2..5 loaded): Clara's top is unchanged.
    const after = buildLayout({
      rows: allRows.slice(2),
      rawRows: allRows.slice(2),
      heldDeletes: new Set(),
      windowStartOffset: 2,
      sections,
      totalCount: 6,
      hasNextPage: false,
      sort: 'first',
    });
    const claraTopAfter = after.rowTops[2];
    expect(claraTopAfter).toBe(claraTopBefore);
    expect(after.height).toBe(before.height);

    // Holding both contacts in section B removes section B's header and compacts section C upward with no gap.
    const held = new Set([allRows[2]!.id, allRows[3]!.id]);
    const compacted = buildLayout({
      rows: allRows.slice(2).filter((r) => !held.has(r.id)),
      rawRows: allRows.slice(2),
      heldDeletes: held,
      windowStartOffset: 2,
      sections,
      totalCount: 6,
      hasNextPage: false,
      sort: 'first',
    });
    expect(compacted.letters.map((l) => l.letter)).toEqual(['A', 'C']);
    expect(compacted.rowTops[0]).toBe(letterHeight * 2 + rowHeight * 2);
    expect(compacted.height).toBe(letterHeight * 2 + rowHeight * 4);
  });

  it('matches server 27-bucket letter folding', () => {
    expect(indexLetter('Alice')).toBe('A');
    expect(indexLetter('Élodie')).toBe('E');
    expect(indexLetter('Åsa')).toBe('A');
    expect(indexLetter('Łukasz')).toBe('L');
    expect(indexLetter('Øyvind')).toBe('O');
    expect(indexLetter('Đorđe')).toBe('D');
    expect(indexLetter('Ægir')).toBe('A');
    expect(indexLetter('Œuvre')).toBe('O');
    expect(indexLetter('straße')).toBe('S');
    expect(indexLetter('Þór')).toBe('T');
    expect(indexLetter('ırmak')).toBe('I');
    expect(indexLetter('Ａlpha')).toBe('A');
    expect(indexLetter('411')).toBe('#');
    expect(indexLetter('東京')).toBe('#');
    expect(indexLetter('')).toBe('#');
  });
});
